// One running Chrome, without a window, for one profile
// (docs/architecture/browser.md#the-chrome-behind-it).

import { mkdirSync } from "node:fs";
import { coreSpawn } from "../core-spawn.ts";
import { CdpConnection, type CdpEvent, messageSplitter } from "./cdp.ts";
import { findBrowser } from "./find.ts";

export class BrowserStartError extends Error {
  /** It ended at once, as it does while another one still has its folder. */
  busy = false;
}

export interface ChromePage {
  targetId: string;
  sessionId: string;
  /** Made with `open`. Otherwise another page opened it. */
  ours: boolean;
  /** That other page. */
  openerId: string | null;
}

export interface Chrome {
  /** Chrome's own version, like `159.0.8154.112`. */
  version: string;
  send: CdpConnection["send"];
  /** Make a page. It is attached and set up by `onPage` before it loads anything. */
  open(): Promise<ChromePage>;
  close(): void;
  /** Resolves when Chrome has ended, however it did. */
  ended: Promise<void>;
}

interface Hooks {
  /** What it sends before it first waits takes effect before the page loads anything. A page another page opened comes the same way. */
  onPage: (chrome: Pick<Chrome, "send" | "version">, page: ChromePage) => Promise<void>;
  onPageGone: (targetId: string) => void;
  onEvent: (e: CdpEvent) => void;
}

const FLAGS = [
  "--headless=new",
  "--remote-debugging-pipe",
  "--no-startup-window",
  "--no-first-run",
  "--no-default-browser-check",
  // Pictures can be as sharp as the sharpest screen. Each page sets its own scale.
  "--force-device-scale-factor=2",
  "--mute-audio",
  "--disable-sync",
  "--metrics-recording-only",
  "--no-pings",
  "--disable-background-networking",
  "--disable-component-update",
  // A page an agent tests is seldom the one on the screen.
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-features=Translate,MediaRouter",
];

/** Chrome refuses its sandbox to root, which only a container runs as. */
const asRoot = () => process.platform === "linux" && process.getuid?.() === 0;

/** The address of an empty page made here, which tells it from one a page opened. */
const OURS = "about:blank#ours";

const START_MS = 20_000;

export async function startChrome(profileDir: string, hooks: Hooks): Promise<Chrome> {
  const found = findBrowser();
  if (!found) throw new BrowserStartError("No Chrome or Edge was found on this computer.");
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  let proc: Bun.Subprocess;
  try {
    proc = coreSpawn(
      [found.bin, ...FLAGS, ...(asRoot() ? ["--no-sandbox", "--disable-dev-shm-usage"] : []), `--user-data-dir=${profileDir}`],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], cwd: profileDir },
    );
  } catch (e) {
    throw new BrowserStartError(`${found.name} did not start: ${(e as Error).message}`);
  }
  const [toChrome, fromChrome] = [proc.stdio[3], proc.stdio[4]] as unknown as [number, number];
  const sink = Bun.file(toChrome).writer();
  const pages = new Map<string, { page: ChromePage; ready: Promise<void> }>();
  const attached = new Map<string, () => void>();
  const conn = new CdpConnection(
    (text) => {
      void sink.write(text);
      void sink.flush();
    },
    (event) => {
      if (event.method === "Target.attachedToTarget") return onAttached(event.params as never);
      if (event.method === "Target.detachedFromTarget") {
        const { sessionId } = event.params as { sessionId: string };
        conn.endSession(sessionId);
        for (const [targetId, { page }] of pages) {
          if (page.sessionId !== sessionId) continue;
          pages.delete(targetId);
          hooks.onPageGone(targetId);
        }
        return;
      }
      hooks.onEvent(event);
    },
  );
  let version = "";
  const send: Chrome["send"] = (method, params, sessionId) => conn.send(method, params, sessionId);

  function onAttached({ sessionId, targetInfo }: { sessionId: string; targetInfo: { targetId: string; type: string; url: string; openerId?: string } }): void {
    const go = () => send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    if (targetInfo.type !== "page") {
      void go().then(() => send("Target.detachFromTarget", { sessionId }).catch(() => {}));
      return;
    }
    const page = { targetId: targetInfo.targetId, sessionId, ours: targetInfo.url.startsWith(OURS), openerId: targetInfo.openerId ?? null };
    const setUp = hooks.onPage({ send, version }, page);
    // Not after it is done: some of it is answered only once the page runs.
    void go();
    const ready = setUp.catch((e: Error) => console.warn(`[agetor:browser] a page was not set up: ${e.message}`));
    pages.set(page.targetId, { page, ready });
    attached.get(page.targetId)?.();
  }

  const ended = (async () => {
    try {
      const split = messageSplitter((text) => conn.receive(text));
      for await (const chunk of Bun.file(fromChrome).stream() as unknown as AsyncIterable<Uint8Array>) split(chunk);
    } catch {
      /* the pipe is gone: so is Chrome */
    }
    conn.end();
    try {
      await sink.end();
    } catch {
      /* closed by Chrome */
    }
    await proc.exited;
  })();

  const failed = ended.then(() => {
    throw Object.assign(new BrowserStartError(`${found.name} ended as it started${proc.exitCode ? ` (code ${proc.exitCode})` : ""}.`), { busy: true });
  });
  failed.catch(() => {});
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new BrowserStartError(`${found.name} did not answer.`)), START_MS);
  try {
    const got = await Promise.race([send<{ product: string }>("Browser.getVersion"), failed, late.promise]);
    version = got.product.split("/")[1] ?? "";
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await send("Browser.setDownloadBehavior", { behavior: "deny", eventsEnabled: true });
  } catch (e) {
    proc.kill();
    throw e instanceof BrowserStartError ? e : new BrowserStartError(`${found.name} did not start: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  return {
    version,
    send,
    ended,
    async open() {
      const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: OURS });
      if (!pages.has(targetId)) await new Promise<void>((resolve) => attached.set(targetId, resolve));
      attached.delete(targetId);
      const { page, ready } = pages.get(targetId)!;
      await ready;
      return page;
    },
    close() {
      void send("Browser.close").catch(() => {});
    },
  };
}
