// One live page: what it reports, and what can be done with it
// (docs/architecture/browser.md#a-page).

import { randomUUID } from "node:crypto";
import type { BrowserAsk, BrowserClientMessage, BrowserPicked, BrowserProblem, BrowserRect, BrowserSpot } from "../../shared/browser.ts";
import { browserUrl } from "../../shared/browser.ts";
import type { PageSpot } from "../../shared/page-comment.ts";
import type { Chrome, ChromePage, PageSender } from "./chrome.ts";
import type { CdpEvent } from "./cdp.ts";
import { COMPONENTS_OF, type Described, MAKE_POINTER } from "./pointer.ts";
import type { Recorder } from "./recorder.ts";
import { chooseExpression, IS_TYPING, PAGE_BINDING, PAGE_SCRIPT, PAGE_WORLD, type PageReport, SELECTED_TEXT } from "./page-script.ts";

type Input = Extract<BrowserClientMessage, { t: "mouse" | "wheel" | "key" | "compose" | "text" }> & { commands?: string[] };

export interface PageView {
  /** In the page's own pixels. */
  width: number;
  height: number;
  /** How many of the screen's pixels one of them has. */
  scale: number;
  /** Laid out as on a phone. */
  mobile?: boolean;
}

export interface PageState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  problem: BrowserProblem | null;
  /** The site shows a check that somebody is a person in place of the page. */
  checksHuman: boolean;
}

/** Something that went wrong while a page was open. */
export interface PageTrouble {
  kind: "error" | "warning" | "request";
  text: string;
}

/** The page asked something of its own before it answered. */
export class AskedMeanwhile extends Error {}

type PageHistory = { currentIndex: number; entries: { id: number; url: string; title: string }[] };

export interface PictureOf {
  view?: PageView;
  theme?: "light" | "dark";
  element?: number;
  whole?: boolean;
  longest?: number;
}
export interface PagePicture {
  png: Buffer;
  small: Buffer;
  width: number;
  height: number;
}

/** The newest that are kept. */
const TROUBLES = 100;

export interface PageHooks {
  onState: () => void;
  onFrame: (image: Uint8Array, width: number, height: number) => void;
  onCursor: (cursor: string) => void;
  onAsk: () => void;
  /** Each picture of a page that is only watched, also while it is not on the screen. */
  onWatched?: (jpeg: string, view: PageView) => void;
}

const CERTIFICATE = /^ERR_CERT_/;
const problemOf = (code: string): BrowserProblem => ({ kind: CERTIFICATE.test(code) ? "certificate" : "load", code });

/** Chrome gives what is behind the # by itself. */
const fullUrl = (of: { url: string; urlFragment?: string }): string => of.url + (of.urlFragment ?? "");
const withoutHash = (url: string): string => url.split("#", 1)[0]!;

const isEmpty = (url: string): boolean => /^about:blank(#|$)/.test(url);

/** The next one before or after it. The empty page every tab begins with, or an agent went through (`go`), is nothing to go to. */
function nextIn({ entries }: PageHistory, at: number, by: 1 | -1): number | null {
  for (let next = at + by; entries[next]; next += by) if (!isEmpty(entries[next]!.url)) return next;
  return null;
}

/** How long a page has to take in who works on it. */
const TELL_MS = 1000;

export const START_VIEW: PageView = { width: 1280, height: 800, scale: 1 };

/** Sent all at once, so that it is in place before the page loads anything. */
export async function setUpPage({ send }: PageSender, { sessionId }: ChromePage): Promise<void> {
  const ask = (method: string, params?: Record<string, unknown>) => send(method, params, sessionId);
  await Promise.all([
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

/** One a test works on is only watched: nothing it could notice is set. */
export const setUpWatched = ({ send }: PageSender, { sessionId }: ChromePage): Promise<unknown> => send("Page.enable", {}, sessionId);

/** Its screen is as large as the page: the one of a Chrome without a window is smaller than most pages, and sites measure it. */
const metrics = (v: PageView) => ({ width: v.width, height: v.height, screenWidth: v.width, screenHeight: v.height, deviceScaleFactor: v.scale, mobile: v.mobile ?? false });
const sameView = (a: PageView, b: PageView) => a.width === b.width && a.height === b.height && a.scale === b.scale && a.mobile === b.mobile;

/** How long Chrome has for the first picture, and then for each time it is asked again. */
const PICTURE_MS = [500, 1000, 2000, 4000, 8000];
/** So often in a row a page gets its size back. */
const RESIZES = 5;
/** The longer side of the picture of a page whose size is a test's. */
const LONGEST_WATCHED = 1440;
/** Most of a page in one picture. */
const WHOLE_HEIGHT = 8000;

export class LivePage {
  readonly state: PageState = { url: "", title: "", loading: false, canGoBack: false, canGoForward: false, problem: null, checksHuman: false };
  ask: BrowserAsk | null = null;
  view = START_VIEW;
  readonly targetId: string;
  readonly #sessionId: string;
  readonly #send: Chrome["send"];
  readonly #drive: Chrome["drive"];
  readonly #hooks: PageHooks;
  #driven = false;
  /** Until it took that in: whether it did, for as long as anybody waits for it. */
  #telling: Promise<boolean> | null = null;
  /** A test has it: its size and the answers to its questions are the test's. */
  readonly #watched: boolean;
  #mainFrame: string | null = null;
  #failed = new Map<string, string>();
  /** The load Cloudflare answered with a check. */
  #check: string | null = null;
  /** The panel's size, while it shows this page. */
  #seen: PageView | null = null;
  /** Its pictures are wanted. */
  #filming = false;
  /** Chrome was told to make them. */
  #rolling = false;
  /** Sizes it does not have yet. */
  #sizing = 0;
  /** How often it got its size back since it last had it. */
  #resized = 0;
  /** Runs until the first picture is there. */
  #missing: ReturnType<typeof setTimeout> | null = null;
  #press = { x: 0, y: 0 };
  /** The world beside the page in which the open list was seen. */
  #listWorld: number | null = null;
  #fileField: number | null = null;
  /** The world the pointer is in, until the page shows another document. */
  #pointer: Promise<number> | null = null;
  /** So many pictures are being taken that aren't for the screen. */
  #hiding = 0;
  /** A size of its own, whatever the panel has. */
  #size: PageView | null = null;
  /** The short names an agent has for the elements of this document. */
  #refs = new Map<string, number>();
  #refOf = new Map<number, string>();
  /** What went wrong on this page since it was opened, the newest last. */
  problems: PageTrouble[] = [];
  /** Requests that are under way. */
  #requests = new Map<string, string>();
  #waiting = new Set<() => void>();
  /** The hosts the user opens although their certificate isn't trusted. */
  readonly #trusted = new Set<string>();
  /** What the page itself is loaded from, and which entry of the history that is; null when it makes a new one. */
  #document: { id: string; url: string; entry: number | null; loading: boolean } = { id: "", url: "", entry: null, loading: false };
  /** The entry that was asked for and has not begun to load. */
  #wanted: { entry: number; url: string } | null = null;
  /** Its certificate was refused here, over the page before, which is still there. */
  #refused: { url: string; entry: number | null } | null = null;
  /** The load Chrome was told to drop for that, until it did. */
  #dropping: { id: string; done: Promise<void>; dropped: () => void } | null = null;
  /** The title this document says it has. */
  #said: string | null = null;
  /** What is wrong with the page Chrome has there. */
  #failure: BrowserProblem | null = null;
  /** Chrome said what that is. */
  #knowsWhy = false;
  #visits = 0;
  /** An address that led to no page, such as that of a download. */
  loadedNothing: string | null = null;
  /** Makes a video of it. */
  #recorder: Recorder | null = null;

  constructor(chrome: PageSender, page: ChromePage, hooks: PageHooks, watched = false) {
    this.#watched = watched;
    this.targetId = page.targetId;
    this.#sessionId = page.sessionId;
    this.#send = chrome.send;
    this.#drive = chrome.drive;
    this.#hooks = hooks;
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.#send<T>(method, params, this.#sessionId);
  }

  /** Whether an agent works on it, which sites can ask. */
  async setDriven(on: boolean): Promise<void> {
    if (on === this.#driven) return void (await this.#telling);
    this.#driven = on;
    await this.#tell();
  }

  /** One that is stuck, crashed or asks something takes it in later or never, and nobody waits long for that. */
  #tell(): Promise<boolean> {
    const told = this.#drive(this.#sessionId, this.#driven).then(() => true, () => false);
    const telling = Promise.race([this.unlessAsking(told).then((is) => is === true), Bun.sleep(TELL_MS).then(() => false)]);
    this.#telling = telling;
    void told.then((is) => {
      if (is && this.#telling === telling) this.#telling = null;
    });
    return telling;
  }

  /** It crashed before it took in who works on it. What it loads next can still say the one before. */
  get isDeaf(): boolean {
    return this.state.problem?.kind === "crashed" && this.#telling !== null;
  }

  /** It was made just now, and nothing of its address is there. */
  get isNew(): boolean {
    return this.#mainFrame === null;
  }

  /** An agent works on it, and it didn't take that in. */
  async #isUntold(): Promise<boolean> {
    return this.#telling !== null && !(await this.#telling) && this.#driven;
  }

  owns(e: CdpEvent): boolean {
    return e.sessionId === this.#sessionId;
  }

  /** What it already shows, for a page another page opened. */
  async begin(): Promise<void> {
    const failed = await this.#reread();
    // Why, it says when it is asked again. Not when that is known or something else was asked meanwhile: of two loads
    // at once Chrome can drop the later one, such as that of a certificate the user just trusted.
    if (failed && this.#visits === 0 && !this.#knowsWhy) await this.go(failed);
  }

  /** What it shows now. Answers the address when that is Chrome's own page about one that failed. */
  async #reread(): Promise<string | null> {
    const { frame } = (await this.send<{ frameTree: { frame: { id: string; url: string; urlFragment?: string; unreachableUrl?: string } } }>("Page.getFrameTree")).frameTree;
    this.#mainFrame = frame.id;
    this.#took(frame.unreachableUrl ?? fullUrl(frame));
    await this.#history();
    return frame.unreachableUrl ?? null;
  }

  handle({ method, params }: CdpEvent): void {
    switch (method) {
      case "Page.screencastFrame": {
        const { data, metadata, sessionId } = params as { data: string; metadata: { deviceWidth: number; deviceHeight: number }; sessionId: number };
        void this.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
        if (this.#watched) this.view = { width: Math.round(metadata.deviceWidth), height: Math.round(metadata.deviceHeight), scale: 1 };
        if (!this.#filming || this.#hiding > 0) return;
        this.#keepSize(Math.round(metadata.deviceWidth), Math.round(metadata.deviceHeight));
        // Not one that was under way while it had another size.
        if (Math.round(metadata.deviceWidth) !== this.view.width) return;
        this.#gotPicture();
        this.#recorder?.frame(data, this.view);
        if (this.#watched && this.state.url) this.#hooks.onWatched?.(data, this.view);
        if (this.#seen) this.#hooks.onFrame(Buffer.from(data, "base64"), Math.round(metadata.deviceWidth), Math.round(metadata.deviceHeight));
        return;
      }
      case "Page.frameNavigated": {
        const { frame } = params as { frame: { id: string; parentId?: string; url: string; urlFragment?: string; unreachableUrl?: string; loaderId: string } };
        if (frame.parentId) return;
        this.#mainFrame = frame.id;
        this.#refused = null;
        this.#said = null;
        if (this.#document.id === frame.loaderId) this.#document.loading = false;
        this.#dropped();
        this.loadedNothing = null;
        this.#pointer = null;
        this.#refs.clear();
        this.#refOf.clear();
        const lost = frame.unreachableUrl;
        this.#knowsWhy = this.#failed.has(frame.loaderId);
        this.state.problem = this.#failure = lost ? problemOf(this.#failed.get(frame.loaderId) ?? "ERR_FAILED") : null;
        this.#failed.clear();
        this.state.checksHuman = this.#check === frame.loaderId;
        this.#took(lost ?? fullUrl(frame));
        this.#setAsk(null);
        void this.#history();
        return;
      }
      case "Page.navigatedWithinDocument": {
        const { frameId, url } = params as { frameId: string; url: string };
        if (frameId !== this.#mainFrame) return;
        // It got there without a load.
        if (this.#wanted?.url === url) this.#wanted = null;
        if (this.#refused) return;
        this.#took(url);
        void this.#history();
        return;
      }
      case "Page.frameStartedLoading":
      case "Page.frameStoppedLoading":
        if (params.frameId !== this.#mainFrame) return;
        this.state.loading = method === "Page.frameStartedLoading";
        if (this.state.loading) {
          this.problems = [];
          this.#requests.clear();
        }
        this.#poke();
        this.#hooks.onState();
        if (!this.state.loading) void this.#history();
        return;
      case "Network.loadingFailed": {
        const { requestId, type, errorText, canceled } = params as { requestId: string; type?: string; errorText: string; canceled?: boolean };
        const code = errorText.replace(/^net::/, "");
        // The request of a document has the id of what it loads.
        if (type === "Document") this.#failed.set(requestId, code);
        if (requestId === this.#document.id) this.#document.loading = false;
        if (requestId === this.#dropping?.id) this.#dropped();
        const asked = this.#requests.get(requestId);
        this.#requests.delete(requestId);
        if (asked && !canceled) this.#trouble("request", `${asked} failed: ${code}`);
        return this.#poke();
      }
      case "Network.requestWillBeSent": {
        const { requestId, request, type, frameId } = params as { requestId: string; request: { method: string; url: string; urlFragment?: string }; type?: string; frameId?: string };
        if (type === "Document" && frameId === this.#mainFrame) {
          // One that is sent on elsewhere keeps its id.
          const url = fullUrl(request);
          // A move the user took back, in the page's question whether to leave, is not what loads next.
          const wanted = this.#wanted && withoutHash(this.#wanted.url) === withoutHash(url) ? this.#wanted.entry : null;
          this.#wanted = null;
          this.#document = { id: requestId, url, entry: requestId === this.#document.id ? this.#document.entry : wanted, loading: true };
        }
        if (/^https?:/.test(request.url)) this.#requests.set(requestId, `${request.method} ${request.url.slice(0, 500)}`);
        return;
      }
      case "Network.responseReceived": {
        const { requestId, type, response } = params as { requestId: string; type?: string; response: { status: number; url: string; headers?: Record<string, string> } };
        // How Cloudflare marks the page that stands for the one asked for. The request of a document has the id of what it loads.
        if (type === "Document" && Object.entries(response.headers ?? {}).some(([name, value]) => name.toLowerCase() === "cf-mitigated" && value === "challenge")) this.#check = requestId;
        // Browsers ask every site for its icon.
        if (response.status >= 400 && !/\/favicon\.ico$/.test(response.url)) this.#trouble("request", `${this.#requests.get(requestId) ?? "a request"} answered ${response.status}`);
        return;
      }
      case "Network.loadingFinished":
        this.#requests.delete(params.requestId as string);
        return this.#poke();
      case "Security.certificateError": {
        const { eventId, errorType, requestURL } = params as { eventId: number; errorType: string; requestURL: string };
        if (this.#trusted.size > 0) this.#judge(eventId, errorType, requestURL);
        return;
      }
      case "Runtime.exceptionThrown": {
        const { exceptionDetails: d } = params as { exceptionDetails: { text: string; url?: string; lineNumber?: number; exception?: { description?: string } } };
        return this.#trouble("error", `${d.exception?.description ?? d.text}${d.url ? ` (${d.url}:${(d.lineNumber ?? 0) + 1})` : ""}`);
      }
      case "Runtime.consoleAPICalled": {
        const { type, args } = params as { type: string; args: { value?: unknown; description?: string }[] };
        if (type === "error" || type === "warning" || type === "assert") this.#trouble(type === "warning" ? "warning" : "error", args.map((a) => a.description ?? String(a.value)).join(" "));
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
      case "Inspector.targetReloadedAfterCrash":
        // What it was told while it was gone is lost.
        if (this.#telling) void this.#tell();
        return;
      case "Inspector.targetCrashed":
        this.state.problem = { kind: "crashed" };
        this.state.loading = false;
        this.#setAsk(null);
        this.#hooks.onState();
    }
  }

  #setTitle(title: string): void {
    this.#said = title;
    if (title === this.state.title || this.#refused) return;
    this.state.title = title;
    this.#hooks.onState();
  }

  #took(url: string): void {
    this.state.url = isEmpty(url) ? "" : url;
    this.#hooks.onState();
  }

  async #history(): Promise<void> {
    const got = await this.send<PageHistory>("Page.getNavigationHistory").catch(() => null);
    if (!got) return;
    const at = this.#placeIn(got);
    this.state.canGoBack = nextIn(got, at, -1) !== null;
    this.state.canGoForward = nextIn(got, at, 1) !== null;
    // Chrome's own list can still have the one from before a script changed it.
    this.state.title = this.#refused ? "" : this.#said || (got.entries[at]?.title ?? "");
    this.#hooks.onState();
  }

  /** Where in the history the user is: one that was refused is not in it yet, or Chrome is still at another entry. */
  #placeIn({ currentIndex, entries }: PageHistory): number {
    if (!this.#refused) return currentIndex;
    // The same address again makes no new entry.
    return this.#refused.entry ?? (entries[currentIndex]?.url === this.#refused.url ? currentIndex : currentIndex + 1);
  }

  #setAsk(ask: BrowserAsk | null): void {
    if (ask === this.ask || this.#watched) return;
    this.ask = ask;
    this.#hooks.onAsk();
    this.#poke();
  }

  /** The user isn't asked after all. */
  dropAsk(): void {
    this.#setAsk(null);
  }

  #trouble(kind: PageTrouble["kind"], text: string): void {
    this.problems.push({ kind, text: text.slice(0, 1000) });
    if (this.problems.length > TROUBLES) this.problems.shift();
  }

  // ── waiting ──────────────────────────────────────────────────────────────

  #poke(): void {
    for (const look of [...this.#waiting]) look();
  }

  /** Until `is`, which something the page reports makes true; false when it takes longer than `ms`. */
  #until(is: () => boolean, ms: number): Promise<boolean> {
    if (is()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (yes: boolean) => {
        clearTimeout(timer);
        this.#waiting.delete(look);
        resolve(yes);
      };
      const look = () => is() && done(true);
      const timer = setTimeout(done, ms, false);
      this.#waiting.add(look);
    });
  }

  /** It waits for an answer to a question of its own, and does nothing else until then. */
  get isAsking(): boolean {
    return this.ask?.kind === "dialog";
  }

  /** What was asked of the page; null when it first opened a question of its own, behind which nothing is answered. */
  async unlessAsking<T>(work: Promise<T>): Promise<T | null> {
    const asking = Promise.withResolvers<null>();
    const look = () => this.isAsking && asking.resolve(null);
    this.#waiting.add(look);
    look();
    try {
      return await Promise.race([work, asking.promise]);
    } finally {
      this.#waiting.delete(look);
      work.catch(() => {});
    }
  }

  /** Until it did what a click or a new address began, as far as one can tell. */
  async settled(): Promise<void> {
    const quiet = () => this.isAsking || (!this.state.loading && this.#requests.size === 0);
    await Bun.sleep(60);
    await this.#until(() => this.isAsking || !this.state.loading, 15_000);
    await this.#until(quiet, 2000);
    if (!this.isAsking) await this.unlessAsking(this.send("Runtime.evaluate", { expression: "new Promise((r) => requestAnimationFrame(() => setTimeout(r, 50)))", awaitPromise: true }).catch(() => null));
  }

  // ── the names of its elements ────────────────────────────────────────────

  refOf = (node: number): string => {
    let ref = this.#refOf.get(node);
    if (!ref) {
      ref = `e${this.#refOf.size + 1}`;
      this.#refOf.set(node, ref);
      this.#refs.set(ref, node);
    }
    return ref;
  };

  /** The element of a name, or the first one a CSS selector finds. */
  async find(on: string): Promise<number | null> {
    const named = this.#refs.get(on);
    if (named !== undefined || /^e\d+$/.test(on)) return named ?? null;
    const { root } = await this.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { nodeId } = await this.send<{ nodeId: number }>("DOM.querySelector", { nodeId: root.nodeId, selector: on });
    if (!nodeId) return null;
    return (await this.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { nodeId })).node.backendNodeId;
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
    const visit = ++this.#visits;
    this.#wanted = null;
    this.#refused = null;
    this.loadedNothing = null;
    this.state.loading = true;
    this.state.url = to;
    this.state.problem = null;
    this.#hooks.onState();
    if (this.#dropping) {
      // It would drop this one with the refused one.
      const { id, done } = this.#dropping;
      await Promise.race([done, Bun.sleep(2000)]);
      if (this.#dropping?.id === id) this.#dropped();
      if (visit !== this.#visits) return;
    }
    const load = async (address: string) => (await this.send<{ errorText?: string }>("Page.navigate", { url: address })).errorText;
    let errorText: string | undefined;
    // What it loads would not say it from the start. An empty page takes it in.
    if (await this.#isUntold()) {
      errorText = await load("about:blank");
      if (!errorText) {
        // While that loads, Chrome can drop the next one.
        await this.#until(() => !this.state.loading, 2000);
        await this.#tell();
        this.state.loading = true;
      }
      this.state.url = to;
    }
    if (visit !== this.#visits) return;
    errorText ||= await load(to);
    if (!errorText || visit !== this.#visits) return;
    if (errorText === "net::ERR_ABORTED") {
      this.state.loading = false;
      // A download, an answer without a page, or the user stayed on a page with changes: what was there still is.
      if (!this.#refused) {
        await this.#reread();
        this.loadedNothing = to;
      }
    } else this.state.problem = this.#failure = problemOf(errorText.replace(/^net::/, "")); // Chrome still loads its own page about it.
    this.#poke();
    this.#hooks.onState();
  }

  async move(to: "back" | "forward" | "reload" | "stop"): Promise<void> {
    if (to === "stop") return void (await this.send("Page.stopLoading"));
    const visit = this.#visits;
    const untold = await this.#isUntold();
    // A new address meanwhile is what the user wants now.
    if (visit !== this.#visits) return;
    if (to === "reload") {
      // The page that says what is wrong would only load itself again, and so would the empty one it begins with.
      return this.state.problem || untold || this.isNew ? this.go(this.state.url) : void (await this.send("Page.reload"));
    }
    let history = await this.send<PageHistory>("Page.getNavigationHistory");
    // For a moment after a refusal Chrome is still on the way to that entry. A move from there back to the page it shows does nothing.
    for (const end = Date.now() + 2000; this.#refused && this.#refused.entry === history.currentIndex && Date.now() < end; ) {
      await Bun.sleep(10);
      history = await this.send<PageHistory>("Page.getNavigationHistory");
    }
    if (visit !== this.#visits) return;
    const next = nextIn(history, this.#placeIn(history), to === "back" ? -1 : 1);
    if (next === null) return;
    const entry = history.entries[next]!;
    if (this.#refused && next === history.currentIndex) {
      this.#refused = null;
      this.state.problem = this.#failure;
      return void (await this.#reread());
    }
    if (untold) return this.go(entry.url);
    this.#wanted = { entry: next, url: entry.url };
    await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
  }

  /** Open the page although its certificate isn't trusted. That counts for its host alone, for as long as this page lives. */
  async trustCertificate(): Promise<void> {
    if (this.state.problem?.kind !== "certificate") return;
    const { url } = this.state;
    const visit = this.#visits;
    for (const end = Date.now() + 2000; ; await Bun.sleep(20)) {
      try {
        await this.send("Security.enable");
        // By now it can be another address: the first one sent Chrome on, to the one it refused. Unless the user went elsewhere.
        if (this.state.url !== url && (visit !== this.#visits || this.state.problem?.kind !== "certificate")) return;
        this.#trusted.add(new URL(this.state.url).hostname);
        // From here on Chrome asks about each one that isn't trusted.
        await this.send("Security.setOverrideCertificateErrors", { override: true });
        break;
      } catch (e) {
        // Chrome says so for a moment while its own page about the certificate comes to the screen.
        if (!/not attached to an active page/i.test(String(e)) || Date.now() > end) throw e;
      }
    }
    if (visit === this.#visits || this.state.url === url) await this.go(this.state.url);
  }

  #judge(eventId: number, code: string, url: string): void {
    const trusted = this.#trusted.has(new URL(url).hostname);
    void this.send("Security.handleCertificateError", { eventId, action: trusted ? "continue" : "cancel" }).catch(() => {});
    // Not one the page itself asks for something at the same address.
    if (trusted || !this.#document.loading || withoutHash(url) !== withoutHash(this.#document.url)) return;
    // Chrome leaves the page before on the screen, and says nothing.
    this.#refused = this.#document;
    const { promise: done, resolve: dropped } = Promise.withResolvers<void>();
    this.#dropping = { id: this.#document.id, done, dropped };
    this.state.problem = problemOf(code);
    this.state.loading = false;
    this.#setAsk(null);
    this.#took(this.#document.url);
    void this.#history();
    this.#poke();
  }

  /** Chrome is done with the refused load. */
  #dropped(): void {
    this.#dropping?.dropped();
    this.#dropping = null;
  }

  async close(): Promise<void> {
    await this.#send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
  }

  /** Its size on the screen; null while nobody looks, and then the size it is left at. */
  show(view: PageView | null, rest?: PageView): Promise<void> {
    this.#seen = view;
    return this.#look(rest);
  }

  /** Begin with the pictures of one that is watched, whoever looks. */
  film(): Promise<void> {
    return this.#look();
  }

  /** Keep it at a size of its own, or at that of the panel again. */
  setSize(size: PageView | null): Promise<void> {
    this.#size = size;
    return this.#look();
  }

  get size(): PageView | null {
    return this.#size;
  }

  async #look(rest = this.view): Promise<void> {
    const view = this.#watched ? this.view : this.#size ?? this.#seen ?? rest;
    const film = this.#seen !== null || this.#recorder !== null || this.#watched;
    const other = !sameView(view, this.view);
    this.view = view;
    this.#filming = film;
    const stopped = this.#rolling && (!film || other) ? this.send("Page.stopScreencast") : null;
    if (stopped) {
      this.#rolling = false;
      this.#gotPicture();
    }
    if (other) this.#sizing++;
    try {
      // One that asks something answers it only once that is answered.
      await this.unlessAsking(Promise.all([stopped, other && this.send("Emulation.setDeviceMetricsOverride", metrics(view))]));
    } finally {
      if (other) this.#sizing--;
    }
    await this.#begin();
  }

  /** What is wanted by now: it can have left the screen while it got its size, or be there again. Chrome refuses a second start, and sends no picture for it. */
  async #begin(): Promise<void> {
    // Not before it has its size: the user would click on a page that takes no click yet.
    if (!this.#filming || this.#rolling || this.#sizing > 0) return;
    this.#rolling = true;
    this.#awaitPicture();
    await this.#roll();
  }

  /** When a tab closes, Chrome on a Mac gives the one that comes forward the size of its own small window. */
  #keepSize(width: number, height: number): void {
    if (width === this.view.width && height === this.view.height) this.#resized = 0;
    else if (this.#sizing === 0 && this.#resized < RESIZES) {
      this.#resized++;
      this.#sizing++;
      const done = () => {
        this.#sizing--;
        return this.#begin();
      };
      this.unlessAsking(this.send("Emulation.setDeviceMetricsOverride", metrics(this.view))).then(done, done).catch(() => {});
    }
  }

  #roll(): Promise<unknown> {
    const { width, height, scale } = this.view;
    return this.send("Page.startScreencast", {
      format: "jpeg", quality: 85, everyNthFrame: 1,
      ...(this.#watched ? { maxWidth: LONGEST_WATCHED, maxHeight: LONGEST_WATCHED } : { maxWidth: Math.round(width * scale), maxHeight: Math.round(height * scale) }),
    });
  }

  #gotPicture(): void {
    if (this.#missing) clearTimeout(this.#missing);
    this.#missing = null;
  }

  /** A page that stands still has only the picture Chrome sends as it begins, and that one can fail to come, as on a Mac when the tabs beside it close in that moment. */
  #awaitPicture(asked = 0): void {
    this.#missing = asked === PICTURE_MS.length ? null : setTimeout(() => {
      this.#awaitPicture(asked + 1);
      this.send("Page.stopScreencast").catch(() => {});
      // Refused also for the moment in which it goes to another address: the next time does it.
      this.#roll().catch(() => {});
    }, PICTURE_MS[asked]);
  }

  get recorder(): Recorder | null {
    return this.#recorder;
  }

  /** Film it for a video, or stop that. */
  async record(recorder: Recorder | null): Promise<void> {
    this.#recorder = recorder;
    this.#hooks.onState();
    await this.#look();
    if (!recorder) return;
    // How it looks now: pictures come only when it changes.
    const now = await this.unlessAsking(this.send<{ data: string }>("Page.captureScreenshot", { format: "jpeg", quality: 85 }));
    if (now) recorder.frame(now.data, this.view);
  }

  /** For an agent, whose call may not wait for an answer that only its next call gives. */
  async sendUnlessAsking<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const got = await this.unlessAsking(this.send<T>(method, params));
    if (got === null) throw new AskedMeanwhile();
    return got;
  }

  /** What it looks like at another size, in light or dark, or as a whole, while the screen keeps what it shows.
   *  Null when it asks something. */
  async picture(as: PictureOf): Promise<PagePicture | null> {
    try {
      return await this.#shoot(as);
    } catch (e) {
      if (e instanceof AskedMeanwhile) return null;
      throw e;
    }
  }

  async #shoot(as: PictureOf): Promise<PagePicture | null> {
    const view = as.view ?? this.view;
    this.#hiding++;
    try {
      if (as.view) await this.sendUnlessAsking("Emulation.setDeviceMetricsOverride", metrics(view));
      if (as.theme) await this.sendUnlessAsking("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: as.theme }] });
      if (as.element !== undefined) await this.sendUnlessAsking("DOM.scrollIntoViewIfNeeded", { backendNodeId: as.element });
      await this.settled();
      if (this.isAsking) return null;
      const { cssVisualViewport: v, cssContentSize: all } = await this.sendUnlessAsking<{ cssVisualViewport: { pageX: number; pageY: number }; cssContentSize: { width: number; height: number } }>("Page.getLayoutMetrics");
      let clip = { x: v.pageX, y: v.pageY, width: view.width, height: view.height };
      if (as.whole) clip = { x: 0, y: 0, width: Math.min(all.width, 4000), height: Math.min(all.height, WHOLE_HEIGHT) };
      if (as.element !== undefined) {
        const { model } = await this.sendUnlessAsking<{ model: { border: number[] } }>("DOM.getBoxModel", { backendNodeId: as.element });
        const xs = model.border.filter((_, i) => i % 2 === 0), ys = model.border.filter((_, i) => i % 2 === 1);
        const [x, y] = [Math.min(...xs), Math.min(...ys)];
        clip = { x: x + v.pageX, y: y + v.pageY, width: Math.max(1, Math.max(...xs) - x), height: Math.max(1, Math.min(WHOLE_HEIGHT, Math.max(...ys) - y)) };
      }
      const shoot = async (format: "png" | "jpeg", scale: number) => {
        const { data } = await this.sendUnlessAsking<{ data: string }>("Page.captureScreenshot", { format, ...(format === "jpeg" ? { quality: 80 } : {}), clip: { ...clip, scale }, captureBeyondViewport: as.whole === true || as.element !== undefined });
        return Buffer.from(data, "base64");
      };
      const longest = Math.max(clip.width, clip.height) * view.scale;
      return { png: await shoot("png", 1), small: await shoot("jpeg", Math.min(1, (as.longest ?? longest) / longest)), width: Math.round(clip.width), height: Math.round(clip.height) };
    } finally {
      // Not waited for while it asks something: that is answered first.
      const back = Promise.all([
        as.theme && this.send("Emulation.setEmulatedMedia", { features: [] }).catch(() => {}),
        as.view && this.send("Emulation.setDeviceMetricsOverride", metrics(this.view)).catch(() => {}),
      ]).then(() => {
        this.#hiding--;
      });
      await this.unlessAsking(back);
    }
  }

  async input(m: Input): Promise<void> {
    // The page beneath isn't on the screen.
    if (this.#refused) return;
    switch (m.t) {
      case "mouse":
        this.#recorder?.moveTo(m.x, m.y);
        if (m.type === "down") this.#recorder?.press();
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
          ...(m.down ? { commands: m.commands ?? editingCommands(m) } : {}),
        });
        return;
      case "compose":
        await this.send("Input.imeSetComposition", { text: m.text, selectionStart: m.start, selectionEnd: m.end });
        return;
      case "text":
        await this.send("Input.insertText", { text: m.text });
    }
  }

  /** Whether what is typed now goes into a field. A frame of another site doesn't say. */
  async isTyping(): Promise<boolean> {
    if (this.isAsking) return false;
    const { result } = await this.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: IS_TYPING, returnByValue: true });
    return result.value === true;
  }

  async selectedText(cut: boolean): Promise<string> {
    const { result } = await this.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: SELECTED_TEXT, returnByValue: true });
    const text = typeof result.value === "string" ? result.value : "";
    if (cut && text) await this.input({ t: "key", down: true, key: "Delete", code: "Delete", keyCode: 46, text: "", modifiers: 0, location: 0, repeat: false });
    return text;
  }

  // ── pointing at something, to comment on it ──────────────────────────────

  #inWorld(): Promise<number> {
    return (this.#pointer ??= (async () => {
      const { executionContextId } = await this.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: this.#mainFrame, worldName: PAGE_WORLD });
      await this.send("Runtime.evaluate", { expression: MAKE_POINTER, contextId: executionContextId });
      return executionContextId;
    })());
  }

  async #inPointer<T>(expression: string): Promise<T | null> {
    const { result } = await this.send<{ result: { value?: T } }>("Runtime.evaluate", { expression: `pointer.${expression}`, contextId: await this.#inWorld(), returnByValue: true });
    return result.value ?? null;
  }

  point = (x: number, y: number): Promise<BrowserSpot | null> => this.#inPointer(`at(${Number(x)}, ${Number(y)})`);
  step = (to: "out" | "in" | "next" | "previous"): Promise<BrowserSpot | null> => this.#inPointer(`step(${JSON.stringify(to)})`);

  /** Null when what was pointed at is gone. */
  async pick(on: { x: number; y: number } | BrowserRect | null): Promise<BrowserPicked | null> {
    const { width, height } = this.view;
    const { url, title } = this.state;
    const got = await this.#inPointer<Described>(on && "width" in on ? `area(${JSON.stringify(inView(on, width, height))})` : `describe(${on ? `${Number(on.x)}, ${Number(on.y)}` : ""})`);
    if (!got) return null;
    const { rect, what, lines } = got;
    addComponents(lines, await this.#pointedNode().then((node) => (node === null ? [] : this.#components(node))).catch(() => []));
    return { rect, spot: { url, title, width, height, what, lines }, picture: await this.#pictureOf(rect).catch(() => null) };
  }

  async #pointedNode(): Promise<number | null> {
    const { result } = await this.send<{ result: { objectId?: string } }>("Runtime.evaluate", { expression: "pointer.element()", contextId: await this.#inWorld() });
    if (!result.objectId) return null;
    return (await this.send<{ node: { backendNodeId: number } }>("DOM.describeNode", { objectId: result.objectId })).node.backendNodeId;
  }

  /** What an agent comments on, told as what the user points at is, with a line around it in the picture. Null: the whole page. */
  async mark(node: number | null): Promise<{ spot: PageSpot; selector: string | null; png: string | null }> {
    const { width, height } = this.view;
    const { url, title } = this.state;
    const spot = { url, title, width, height };
    if (node === null) {
      const all = { x: 0, y: 0, width, height };
      return { spot: { ...spot, what: "the page", lines: [] }, selector: null, png: (await this.#pictureOf(all).catch(() => null))?.png ?? null };
    }
    await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node }).catch(() => {});
    const { object } = await this.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: node, executionContextId: await this.#inWorld() });
    const { result } = await this.send<{ result: { value: Described & { selector: string } } }>("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { return pointer.tell(this) }", returnByValue: true });
    const { rect, what, lines, selector } = result.value;
    addComponents(lines, await this.#components(node).catch(() => []));
    return { spot: { ...spot, what, lines }, selector, png: (await this.#pictureOf(rect, true).catch(() => null))?.png ?? null };
  }

  /** Where the elements of these selectors are now. */
  async rectsOf(selectors: string[]): Promise<(BrowserRect | null)[]> {
    return (await this.#inPointer<(BrowserRect | null)[]>(`rects(${JSON.stringify(selectors)})`)) ?? selectors.map(() => null);
  }

  /** The names are on the element as the page's own scripts see it. */
  async #components(node: number): Promise<string[]> {
    const { object } = await this.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: node });
    const { result: names } = await this.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: COMPONENTS_OF, returnByValue: true });
    return Array.isArray(names.value) ? names.value.filter((n): n is string => typeof n === "string").map((n) => n.slice(0, 200)) : [];
  }

  async #pictureOf(rect: BrowserRect, framed = false): Promise<BrowserPicked["picture"]> {
    const { width, height, scale } = this.view;
    // With enough around it to see where it is.
    const [dx, dy] = [Math.max(40, (480 - rect.width) / 2), Math.max(40, (320 - rect.height) / 2)];
    const shows = inView({ x: rect.x - dx, y: rect.y - dy, width: rect.width + 2 * dx, height: rect.height + 2 * dy }, width, height);
    if (shows.width < 1 || shows.height < 1) return null;
    this.#hiding++;
    try {
      await this.#inPointer("hide(true)");
      if (framed) await this.#inPointer(`frame(${JSON.stringify(rect)})`);
      const { cssVisualViewport: v } = await this.send<{ cssVisualViewport: { pageX: number; pageY: number } }>("Page.getLayoutMetrics");
      const { data } = await this.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip: { ...shows, x: shows.x + v.pageX, y: shows.y + v.pageY, scale: 1 } });
      return { png: data, shows };
    } finally {
      await this.#inPointer("hide(false)").catch(() => {});
      if (framed) await this.#inPointer("frame(null)").catch(() => {});
      this.#hiding--;
    }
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

function addComponents(lines: string[], names: string[]): void {
  if (names.length) lines.splice(-1, 0, `Component: ${names.join(", in ")}`);
}

function inView(r: BrowserRect, width: number, height: number): BrowserRect {
  const [x, y] = [Math.max(0, Math.round(r.x)), Math.max(0, Math.round(r.y))];
  return { x, y, width: Math.max(0, Math.min(width, Math.round(r.x + r.width)) - x), height: Math.max(0, Math.min(height, Math.round(r.y + r.height)) - y) };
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
