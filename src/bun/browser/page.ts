// One live page: what it reports, and what can be done with it
// (docs/architecture/browser.md#a-page).

import { randomUUID } from "node:crypto";
import type { BrowserAsk, BrowserClientMessage, BrowserProblem } from "../../shared/browser.ts";
import { browserUrl } from "../../shared/browser.ts";
import type { Chrome, ChromePage } from "./chrome.ts";
import type { CdpEvent } from "./cdp.ts";
import { chooseExpression, PAGE_BINDING, PAGE_SCRIPT, PAGE_WORLD, type PageReport, SELECTED_TEXT } from "./page-script.ts";

type Sender = Pick<Chrome, "send" | "version">;
type Input = Extract<BrowserClientMessage, { t: "mouse" | "wheel" | "key" | "compose" | "text" }>;

export interface PageView {
  /** In the page's own pixels. */
  width: number;
  height: number;
  /** How many of the screen's pixels one of them has. */
  scale: number;
}

export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  problem: BrowserProblem | null;
}

export interface PageHooks {
  onState: () => void;
  onFrame: (image: Uint8Array, width: number, height: number) => void;
  onCursor: (cursor: string) => void;
  onAsk: () => void;
}

const CERTIFICATE = /^ERR_CERT_/;
const problemOf = (code: string): BrowserProblem => ({ kind: CERTIFICATE.test(code) ? "certificate" : "load", code });

const isEmpty = (url: string): boolean => /^about:blank(#|$)/.test(url);

export const START_VIEW: PageView = { width: 1280, height: 800, scale: 1 };

/** Sites turn a browser away that says it runs without a window. This one has a person in front of it. */
function identity(version: string): Record<string, unknown> {
  const major = version.split(".")[0] ?? "";
  const [system, platform] =
    process.platform === "darwin" ? ["Macintosh; Intel Mac OS X 10_15_7", "macOS"] : process.platform === "win32" ? ["Windows NT 10.0; Win64; x64", "Windows"] : ["X11; Linux x86_64", "Linux"];
  return {
    userAgent: `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    userAgentMetadata: {
      brands: [{ brand: "Chromium", version: major }, { brand: "Not_A Brand", version: "24" }],
      fullVersion: version,
      platform,
      platformVersion: "",
      architecture: process.arch === "arm64" ? "arm" : "x86",
      model: "",
      mobile: false,
    },
  };
}

/** Sent all at once, so that it is in place before the page loads anything. */
export async function setUpPage({ send, version }: Sender, { sessionId }: ChromePage): Promise<void> {
  const ask = (method: string, params?: Record<string, unknown>) => send(method, params, sessionId);
  await Promise.all([
    ask("Emulation.setUserAgentOverride", identity(version)),
    ask("Emulation.setFocusEmulationEnabled", { enabled: true }),
    ask("Page.enable"),
    ask("Runtime.enable"),
    ask("Network.enable", { maxTotalBufferSize: 10_000_000, maxResourceBufferSize: 5_000_000 }),
    ask("Runtime.addBinding", { name: PAGE_BINDING, executionContextName: PAGE_WORLD }),
    ask("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_SCRIPT, worldName: PAGE_WORLD, runImmediately: true }),
    ask("Page.setInterceptFileChooserDialog", { enabled: true }),
    ask("Emulation.setDeviceMetricsOverride", metrics(START_VIEW)),
  ]);
}

const metrics = (v: PageView) => ({ width: v.width, height: v.height, deviceScaleFactor: v.scale, mobile: false });

export class LivePage {
  readonly state: PageState = { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, problem: null };
  ask: BrowserAsk | null = null;
  view = START_VIEW;
  readonly targetId: string;
  readonly #sessionId: string;
  readonly #send: Chrome["send"];
  readonly #hooks: PageHooks;
  #mainFrame: string | null = null;
  #failed = new Map<string, string>();
  #filming: PageView | null = null;
  #press = { x: 0, y: 0 };
  /** The world beside the page in which the open list was seen. */
  #listWorld: number | null = null;
  #fileField: number | null = null;

  constructor(chrome: Sender, page: ChromePage, hooks: PageHooks) {
    this.targetId = page.targetId;
    this.#sessionId = page.sessionId;
    this.#send = chrome.send;
    this.#hooks = hooks;
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.#send<T>(method, params, this.#sessionId);
  }

  owns(e: CdpEvent): boolean {
    return e.sessionId === this.#sessionId;
  }

  /** What it already shows, for a page another page opened. */
  async begin(): Promise<void> {
    const { frameTree } = await this.send<{ frameTree: { frame: { id: string; url: string } } }>("Page.getFrameTree");
    this.#mainFrame = frameTree.frame.id;
    this.#took(frameTree.frame.url);
    await this.#history();
  }

  handle({ method, params }: CdpEvent): void {
    switch (method) {
      case "Page.screencastFrame": {
        const { data, metadata, sessionId } = params as { data: string; metadata: { deviceWidth: number; deviceHeight: number }; sessionId: number };
        void this.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        if (this.#filming) this.#hooks.onFrame(Buffer.from(data, "base64"), Math.round(metadata.deviceWidth), Math.round(metadata.deviceHeight));
        return;
      }
      case "Page.frameNavigated": {
        const { frame } = params as { frame: { id: string; parentId?: string; url: string; unreachableUrl?: string; loaderId: string } };
        if (frame.parentId) return;
        this.#mainFrame = frame.id;
        const lost = frame.unreachableUrl;
        this.state.problem = lost ? problemOf(this.#failed.get(frame.loaderId) ?? "ERR_FAILED") : null;
        this.#failed.clear();
        this.#took(lost ?? frame.url);
        this.#setAsk(null);
        void this.#history();
        return;
      }
      case "Page.navigatedWithinDocument": {
        const { frameId, url } = params as { frameId: string; url: string };
        if (frameId !== this.#mainFrame) return;
        this.#took(url);
        void this.#history();
        return;
      }
      case "Page.frameStartedLoading":
      case "Page.frameStoppedLoading":
        if (params.frameId !== this.#mainFrame) return;
        this.state.loading = method === "Page.frameStartedLoading";
        this.#hooks.onState();
        if (!this.state.loading) void this.#history();
        return;
      case "Network.loadingFailed": {
        const { requestId, type, errorText } = params as { requestId: string; type?: string; errorText: string };
        // The request of a document has the id of what it loads.
        if (type === "Document") this.#failed.set(requestId, errorText.replace(/^net::/, ""));
        return;
      }
      case "Page.javascriptDialogOpening": {
        const { type, message, defaultPrompt } = params as { type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; defaultPrompt?: string };
        this.#setAsk({ kind: "dialog", id: randomUUID(), type, message: message.slice(0, 5000), value: defaultPrompt ?? "" });
        return;
      }
      case "Page.javascriptDialogClosed":
        if (this.ask?.kind === "dialog") this.#setAsk(null);
        return;
      case "Page.fileChooserOpened": {
        const { mode, backendNodeId } = params as { mode: string; backendNodeId?: number };
        if (backendNodeId === undefined) return;
        this.#fileField = backendNodeId;
        this.#setAsk({ kind: "files", id: randomUUID(), multiple: mode === "selectMultiple" });
        return;
      }
      case "Runtime.bindingCalled":
        if (params.name === PAGE_BINDING) this.#report(JSON.parse(params.payload as string) as PageReport, params.executionContextId as number);
        return;
      case "Inspector.targetCrashed":
        this.state.problem = { kind: "crashed" };
        this.state.loading = false;
        this.#setAsk(null);
        this.#hooks.onState();
    }
  }

  #setTitle(title: string): void {
    if (title === this.state.title) return;
    this.state.title = title;
    this.#hooks.onState();
  }

  #took(url: string): void {
    this.state.url = isEmpty(url) ? "" : url;
    this.#hooks.onState();
  }

  async #history(): Promise<void> {
    const got = await this.send<{ currentIndex: number; entries: { url: string; title: string }[] }>("Page.getNavigationHistory").catch(() => null);
    if (!got) return;
    // The empty page every tab begins with is nothing to go back to.
    const first = isEmpty(got.entries[0]?.url ?? "") ? 1 : 0;
    this.state.canGoBack = got.currentIndex > first;
    this.state.canGoForward = got.currentIndex < got.entries.length - 1;
    this.state.title = got.entries[got.currentIndex]?.title ?? "";
    this.#hooks.onState();
  }

  #setAsk(ask: BrowserAsk | null): void {
    if (ask === this.ask) return;
    this.ask = ask;
    this.#hooks.onAsk();
  }

  #report(r: PageReport, world: number): void {
    if (r.is === "cursor") return this.#hooks.onCursor(r.cursor);
    if (r.is === "title") return this.#setTitle(r.title);
    this.#listWorld = world;
    // A list in a frame says where it is in that frame: the press tells how far that is off.
    const [dx, dy] = r.press ? [this.#press.x - r.press.x, this.#press.y - r.press.y] : [0, 0];
    this.#setAsk({ kind: "choose", id: randomUUID(), rect: { ...r.rect, x: r.rect.x + dx, y: r.rect.y + dy }, options: r.options });
  }

  // ── doing ────────────────────────────────────────────────────────────────

  async go(url: string): Promise<void> {
    const to = browserUrl(url);
    if (!to) return;
    this.state.loading = true;
    this.state.url = to;
    this.state.problem = null;
    this.#hooks.onState();
    const { errorText } = await this.send<{ errorText?: string }>("Page.navigate", { url: to });
    // ERR_ABORTED: something else was opened meanwhile, or it is a download.
    if (errorText && errorText !== "net::ERR_ABORTED") this.state.problem = problemOf(errorText.replace(/^net::/, ""));
    if (errorText) {
      this.state.loading = false;
      this.#hooks.onState();
    }
  }

  async move(to: "back" | "forward" | "reload" | "stop"): Promise<void> {
    if (to === "stop") return void (await this.send("Page.stopLoading"));
    if (to === "reload") {
      // The page that says what is wrong would only load itself again.
      return this.state.problem ? this.go(this.state.url) : void (await this.send("Page.reload"));
    }
    const { currentIndex, entries } = await this.send<{ currentIndex: number; entries: { id: number; url: string }[] }>("Page.getNavigationHistory");
    const entry = entries[currentIndex + (to === "back" ? -1 : 1)];
    if (entry && !isEmpty(entry.url)) await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
  }

  async trustCertificate(): Promise<void> {
    await this.send("Security.enable");
    await this.send("Security.setIgnoreCertificateErrors", { ignore: true });
    await this.go(this.state.url);
  }

  async close(): Promise<void> {
    await this.#send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
  }

  /** Its size on the screen; null while nobody looks. */
  async show(view: PageView | null): Promise<void> {
    const was = this.#filming;
    if (view === null) {
      this.#filming = null;
      if (was) await this.send("Page.stopScreencast");
      return;
    }
    if (was && was.width === view.width && was.height === view.height && was.scale === view.scale) return;
    this.view = view;
    this.#filming = view;
    await this.send("Emulation.setDeviceMetricsOverride", metrics(view));
    if (was) await this.send("Page.stopScreencast");
    await this.send("Page.startScreencast", {
      format: "jpeg", quality: 85, maxWidth: Math.round(view.width * view.scale), maxHeight: Math.round(view.height * view.scale), everyNthFrame: 1,
    });
  }

  async input(m: Input): Promise<void> {
    switch (m.t) {
      case "mouse":
        if (m.type === "down") {
          this.#press = { x: m.x, y: m.y };
          if (this.ask?.kind === "choose") this.#setAsk(null);
        }
        await this.send("Input.dispatchMouseEvent", {
          type: m.type === "down" ? "mousePressed" : m.type === "up" ? "mouseReleased" : "mouseMoved",
          x: m.x, y: m.y, button: m.button, buttons: m.buttons, clickCount: m.clicks, modifiers: m.modifiers,
        });
        return;
      case "wheel":
        await this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: m.x, y: m.y, deltaX: m.dx, deltaY: m.dy, modifiers: m.modifiers });
        return;
      case "key":
        await this.send("Input.dispatchKeyEvent", {
          type: m.down ? (m.text ? "keyDown" : "rawKeyDown") : "keyUp",
          key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, modifiers: m.modifiers, location: m.location, autoRepeat: m.repeat,
          ...(m.down && m.text ? { text: m.text, unmodifiedText: m.text } : {}),
          ...(m.down ? { commands: editingCommands(m) } : {}),
        });
        return;
      case "compose":
        await this.send("Input.imeSetComposition", { text: m.text, selectionStart: m.start, selectionEnd: m.end });
        return;
      case "text":
        await this.send("Input.insertText", { text: m.text });
    }
  }

  async selectedText(cut: boolean): Promise<string> {
    const { result } = await this.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: SELECTED_TEXT, returnByValue: true });
    const text = typeof result.value === "string" ? result.value : "";
    if (cut && text) await this.input({ t: "key", down: true, key: "Delete", code: "Delete", keyCode: 46, text: "", modifiers: 0, location: 0, repeat: false });
    return text;
  }

  async answer(m: Extract<BrowserClientMessage, { t: "answer" }>): Promise<void> {
    const { ask } = this;
    if (!ask || ask.id !== m.ask) return;
    if (ask.kind === "dialog") return void (await this.send("Page.handleJavaScriptDialog", { accept: m.accept === true, promptText: m.text }));
    this.#setAsk(null);
    if (ask.kind === "files") {
      if (m.paths?.length) await this.send("DOM.setFileInputFiles", { files: m.paths, backendNodeId: this.#fileField });
      return;
    }
    const index = m.choice?.[0];
    if (index !== undefined && Number.isInteger(index) && this.#listWorld !== null) {
      await this.send("Runtime.evaluate", { expression: chooseExpression(index), contextId: this.#listWorld, userGesture: true });
    }
  }
}

/** On a Mac the system turns these keys into commands, and there is no system between the panel and the page. */
const MAC_COMMANDS: Record<string, string> = {
  "meta+a": "selectAll", "meta+z": "undo", "meta+shift+z": "redo",
  "meta+ArrowLeft": "moveToBeginningOfLine", "meta+ArrowRight": "moveToEndOfLine", "meta+ArrowUp": "moveToBeginningOfDocument", "meta+ArrowDown": "moveToEndOfDocument",
  "meta+shift+ArrowLeft": "moveToBeginningOfLineAndModifySelection", "meta+shift+ArrowRight": "moveToEndOfLineAndModifySelection",
  "meta+shift+ArrowUp": "moveToBeginningOfDocumentAndModifySelection", "meta+shift+ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "alt+ArrowLeft": "moveWordLeft", "alt+ArrowRight": "moveWordRight", "alt+shift+ArrowLeft": "moveWordLeftAndModifySelection", "alt+shift+ArrowRight": "moveWordRightAndModifySelection",
  "meta+Backspace": "deleteToBeginningOfLine", "alt+Backspace": "deleteWordBackward", "alt+Delete": "deleteWordForward",
};

export function editingCommands(m: { key: string; modifiers: number }, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== "darwin") return [];
  const chord = [m.modifiers & 4 && "meta", m.modifiers & 2 && "ctrl", m.modifiers & 1 && "alt", m.modifiers & 8 && "shift", m.key.length === 1 ? m.key.toLowerCase() : m.key];
  const command = MAC_COMMANDS[chord.filter(Boolean).join("+")];
  return command ? [command] : [];
}
