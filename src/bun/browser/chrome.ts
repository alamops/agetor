// One running Chrome, without a window, for one profile
// (docs/architecture/browser.md#the-chrome-behind-it).

import { mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { connect, type NetConnectOpts, type Socket } from "node:net";
import path from "node:path";
import { coreSpawn } from "../core-spawn.ts";
import { descendantsOf, endVerified, isZombie, killOwnChild, type ProcInfo, systemProcessTable } from "../host/process-tree.ts";
import { closeWindowsOfProcess } from "../windows-desktop.ts";
import { type CdpAnswer, CdpConnection, type CdpEvent, messageSplitter } from "./cdp.ts";
import { findBrowser, type FoundBrowser, keepsDownloadsOut } from "./find.ts";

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
  /** What it tells sites it is. */
  userAgent: string;
  send: CdpConnection["send"];
  /** Make a page. It is attached and set up by `onPage` before it loads anything. */
  open(context?: string): Promise<ChromePage>;
  /** A place of its own for accounts and site data, kept in memory only. */
  makeContext(): Promise<string>;
  dropContext(context: string): void;
  /** A line of its own for a test: what it attaches to and hears of is its alone. `onEvent` gets that as Chrome says it. */
  share(onEvent: (e: CdpEvent) => void): Promise<SharedChrome>;
  close(): void;
  /** Resolves when it answers nothing any more, however that came. */
  gone: Promise<void>;
  /** Resolves when its program has ended too, and let go of its folder. On Windows that can be seconds later. */
  ended: Promise<void>;
}

export interface SharedChrome {
  ask(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<Omit<CdpAnswer, "id">>;
  close(): void;
}

interface Hooks {
  /** What it sends before it first waits takes effect before the page loads anything. A page another page opened comes the same way. */
  onPage: (chrome: Pick<Chrome, "send" | "version">, page: ChromePage) => Promise<void>;
  onPageGone: (targetId: string) => void;
  onEvent: (e: CdpEvent) => void;
}

/** For everyone that works on a profile: with other keys for its cookies, one could not read what the other kept. */
const PROFILE_FLAGS = [
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-sync",
  // Its own key for the cookies it keeps, not one of the Mac's or the desktop's key store: that one can ask for a password, in a
  // window nobody expects, and every page waits for the answer.
  "--use-mock-keychain",
  "--password-store=basic",
];

const FLAGS = [
  ...PROFILE_FLAGS,
  "--headless=new",
  "--remote-debugging-pipe",
  "--no-startup-window",
  // Pictures can be as sharp as the sharpest screen. Each page sets its own scale.
  "--force-device-scale-factor=2",
  "--mute-audio",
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
const rootFlags = () => (asRoot() ? ["--no-sandbox", "--disable-dev-shm-usage"] : []);

/** The address of an empty page made here, which tells it from one a page opened. */
const OURS = "about:blank#ours";

const NO_DOWNLOADS = { behavior: "deny", eventsEnabled: true };

const START_MS = 20_000;
/** One that was asked to close, or says nothing any more, and is still there after this long is ended. */
const END_MS = 10_000;
/** What its helpers get after it, to write down what they still have. */
const HELPERS_MS = 1000;

/**
 * Every Chrome that was started, also after it ended. When Bun 1.3 throws away a process, it closes the numbers of its pipes
 * once more. The sockets below have closed them long before, and by then they are often those of another file: the pipe of the
 * next Chrome, which then never answers again.
 */
const kept: Bun.Subprocess[] = [];

/** Whether any still runs, that of a test too. */
export const chromeRuns = (): boolean => kept.some((proc) => proc.exitCode === null && proc.signalCode === null);

/** The two pipes that carry the protocol. As sockets, because on Windows they are named pipes, which open no other way. */
function pipesOf(proc: Bun.Subprocess): [to: Socket, from: Socket] {
  return [3, 4].map((i) => {
    const pipe = connect({ fd: proc.stdio[i] as number } as unknown as NetConnectOpts);
    // One that breaks ends the reading below, and with it this Chrome.
    pipe.on("error", () => {});
    return pipe;
  }) as [Socket, Socket];
}

const zzLog = (what: string): string[] => ["--enable-logging", "--v=0", "--vmodule=*cookie*=3,*os_crypt*=3,*sqlite*=3,*network_context*=2,*browser_process*=1,*shutdown*=2", `--log-file=/tmp/zzlog/${Date.now()}-${what}.log`];

const isRunning = (proc: Bun.Subprocess): boolean => proc.exitCode === null && proc.signalCode === null;

/** What a Chrome has started. Asked before it is told to close: afterwards nothing says any more whose they were. */
async function helpersOf(proc: Bun.Subprocess): Promise<ProcInfo[]> {
  if (process.platform === "win32" || process.env.ZZ_HELPERS === "0") return [];
  const all = await systemProcessTable().list();
  // Its number is its own as long as it runs.
  return all === "lookup-failed" || !isRunning(proc) ? [] : descendantsOf(proc.pid, all);
}

/**
 * Wait until they are gone too, and end those that stay. The network process can outlive its Chrome, on a Mac for minutes, and keeps
 * the file of the cookies: what starts on the folder next, a window too, then finds no cookie and keeps none.
 */
async function endHelpers(helpers: ProcInfo[]): Promise<void> {
  for (const end = Date.now() + HELPERS_MS; helpers.length > 0; await Bun.sleep(50)) {
    const all = await systemProcessTable().list();
    if (all !== "lookup-failed") helpers = helpers.filter((h) => all.some((p) => p.pid === h.pid && p.start === h.start && !isZombie(p)));
    if (Date.now() > end) break;
  }
  await Promise.all(helpers.map((h) => endVerified(h, { termWaitMs: 300, unverifiedWaitMs: 1000 })));
}

function foundBrowser(): FoundBrowser {
  const found = findBrowser();
  if (!found) throw new BrowserStartError(`No Chrome or Edge was found on this computer.${keepsDownloadsOut() ? " Install one from its maker's site: this Linux lets no other one start, and the one of the Snap store can't be used." : ""}`);
  return found;
}

interface BrowserName {
  major: string;
  userAgent: string;
}

/** What each program that ran here calls itself with a window. */
const names = new Map<string, BrowserName>();
const majorOf = (version: string): string => version.split(".")[0]!;

/** The version of the program as its files say it, or on Linux the program. Null when they don't. */
async function versionOf(bin: string): Promise<string | null> {
  try {
    if (process.platform === "darwin") return /<key>CFBundleShortVersionString<\/key>\s*<string>(\d+\.[\d.]+)</.exec(await Bun.file(path.join(path.dirname(bin), "../Info.plist")).text())?.[1] ?? null;
    // Beside it is a folder for each version, or a file. After an update that waits for a restart there are two.
    if (process.platform === "win32") return (await readdir(path.dirname(bin))).flatMap((f) => /^\d+\.\d+\.\d+\.\d+/.exec(f) ?? []).sort((a, b) => parseInt(a) - parseInt(b)).at(-1) ?? null;
    const proc = coreSpawn([bin, "--version"], { stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL" });
    // It can be a script, and what that started can hold the output open after it.
    const said = await Promise.race([new Response(proc.stdout as ReadableStream<Uint8Array>).text(), Bun.sleep(5000).then(() => "")]);
    return /\d+\.\d+\.\d+\.\d+/.exec(said)?.[0] ?? null;
  } catch {
    return null;
  }
}

/** The name of that version with a window, which holds no more of it and of the system than this. */
function nameOf(bin: string, major: string): BrowserName {
  const system = process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : process.platform === "win32" ? "Windows NT 10.0; Win64; x64" : "X11; Linux x86_64";
  const edge = /edge/i.test(path.basename(bin)) ? ` Edg/${major}.0.0.0` : "";
  return { major, userAgent: `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36${edge}` };
}

export async function expectedName(bin: string): Promise<BrowserName | null> {
  const version = await versionOf(bin);
  return version ? nameOf(bin, majorOf(version)) : null;
}

/** What it says without a window, but for the word that says so. */
export const nameWithWindow = (userAgent: string): string => userAgent.replaceAll("Headless", "");

/**
 * One the user browses in. It gives every site, frame and worker the name it has with a window. Said to a page alone, a frame of
 * another site and a service worker would still hear "HeadlessChrome", and a site that hears two names takes the user for a program.
 * Chrome takes the name only as it starts. When its files don't tell the version, or told another one, it is started a second
 * time with what the first start told.
 */
export async function startBrowsing(profileDir: string, hooks: Hooks): Promise<Chrome> {
  const { bin } = foundBrowser();
  let name = names.get(bin) ?? (await expectedName(bin));
  for (;;) {
    const chrome = await startChrome(profileDir, hooks, name?.userAgent);
    const major = majorOf(chrome.version);
    if (name?.major === major) {
      names.set(bin, name);
      return chrome;
    }
    names.delete(bin);
    // With a name given, it says that one, and only its version is its own.
    name = name ? nameOf(bin, major) : { major, userAgent: nameWithWindow(chrome.userAgent) };
    chrome.close();
    await chrome.ended;
  }
}

export interface ChromeWindow {
  /** Resolves when its program has ended: whether it ended in good order. */
  ended: Promise<boolean>;
  close(): void;
}

/** The same browser as an ordinary window on a profile's folder, which nothing but the user drives. No other may run on that folder. */
export function openChromeWindow(profileDir: string, url: string): ChromeWindow {
  const { bin } = foundBrowser();
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const proc = coreSpawn([bin, ...PROFILE_FLAGS, "--disable-background-mode", ...rootFlags(), `--user-data-dir=${profileDir}`, ...zzLog("window"), "--enable-features=NetworkServiceInProcess2", "--new-window", url], {
    stdio: ["ignore", "ignore", "ignore"],
    cwd: profileDir,
    // Windows ends what a program started together with it: a window that is asked to close as Agetor quits has to finish that.
    detached: process.platform === "win32",
  });
  kept.push(proc);
  let closing: ReturnType<typeof setTimeout> | null = null;
  let asking: ReturnType<typeof setInterval> | null = null;
  let forced = false;
  let helpers: Promise<ProcInfo[]> = Promise.resolve([]);
  return {
    ended: proc.exited.then(async (code) => {
      if (closing) clearTimeout(closing);
      if (asking) clearInterval(asking);
      await endHelpers(await helpers);
      return !forced && (closing !== null || code === 0);
    }),
    close() {
      if (closing) return;
      closing = setTimeout(() => {
        forced = true;
        killOwnChild(proc);
      }, END_MS);
      closing.unref();
      helpers = helpersOf(proc);
      if (process.platform !== "win32") return void helpers.then(() => proc.kill("SIGTERM"));
      // A signal ends it at once there, before it wrote down its newest cookies. Its windows are asked to close instead, again while
      // it is there: one that just started has none yet.
      closeWindowsOfProcess(proc.pid);
      asking = setInterval(() => closeWindowsOfProcess(proc.pid), 300);
      asking.unref();
    },
  };
}

/** With `userAgent`, it tells every site that this is what it is. */
export async function startChrome(profileDir: string, hooks: Hooks, userAgent?: string): Promise<Chrome> {
  const found = foundBrowser();
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  let proc: Bun.Subprocess;
  try {
    proc = coreSpawn(
      [found.bin, ...FLAGS, ...rootFlags(), ...zzLog("headless"), ...(userAgent ? [`--user-agent=${userAgent}`] : []), `--user-data-dir=${profileDir}`],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], cwd: profileDir },
    );
  } catch (e) {
    throw new BrowserStartError(`${found.name} did not start: ${(e as Error).message}`);
  }
  kept.push(proc);
  const [toChrome, fromChrome] = pipesOf(proc);
  const pages = new Map<string, { page: ChromePage; ready: Promise<void> }>();
  const attached = new Map<string, () => void>();
  const conn = new CdpConnection(
    (text) => void toChrome.write(text),
    (event) => {
      for (const line of shared) if (line(event)) return;
      if (event.method === "Target.attachedToTarget") return onAttached(event.params as never);
      if (event.method === "Target.detachedFromTarget") {
        const { sessionId } = event.params as { sessionId: string };
        conn.endSession(sessionId);
        for (const [targetId, { page }] of pages) {
          if (page.sessionId !== sessionId) continue;
          pages.delete(targetId);
          // All of them go when Chrome was asked to close. That closes nobody's tab.
          if (!closing) hooks.onPageGone(targetId);
        }
        return;
      }
      hooks.onEvent(event);
    },
  );
  /** Those take the events of their own sessions. */
  const shared = new Set<(e: CdpEvent) => boolean>();
  let version = "";
  let agent = "";
  let closing = false;
  const send: Chrome["send"] = (method, params, sessionId) => conn.send(method, params, sessionId);

  function onAttached({ sessionId, targetInfo }: { sessionId: string; targetInfo: { targetId: string; type: string; url: string; openerId?: string } }): void {
    const go = () => send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
    // Asked for by `share`.
    if (targetInfo.type === "browser") return;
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

  const gone = (async () => {
    try {
      const split = messageSplitter((text) => conn.receive(text));
      for await (const chunk of fromChrome) split(chunk as Uint8Array);
    } catch {
      /* the pipe is gone: so is Chrome */
    }
    conn.end();
    toChrome.destroy();
  })();
  let helpers: Promise<ProcInfo[]> | null = null;
  const ended = gone.then(() => proc.exited).then(async () => endHelpers((await helpers) ?? []));
  let lastWait: ReturnType<typeof setTimeout> | null = null;
  const endSoon = (): void => {
    helpers ??= helpersOf(proc);
    lastWait ??= setTimeout(() => killOwnChild(proc), END_MS);
    lastWait.unref();
  };
  void gone.then(endSoon);
  void ended.then(() => clearTimeout(lastWait ?? undefined));

  const failed = ended.then(() => {
    throw Object.assign(new BrowserStartError(`${found.name} ended as it started${proc.exitCode ? ` (code ${proc.exitCode})` : ""}. If a Chrome window that was opened from here is still there, close it and try again.`), { busy: true });
  });
  failed.catch(() => {});
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new BrowserStartError(`${found.name} did not answer.`)), START_MS);
  try {
    const got = await Promise.race([send<{ product: string; userAgent: string }>("Browser.getVersion"), failed, late.promise]);
    version = got.product.split("/")[1] ?? "";
    agent = got.userAgent;
    await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    await send("Browser.setDownloadBehavior", NO_DOWNLOADS);
  } catch (e) {
    proc.kill();
    throw e instanceof BrowserStartError ? e : new BrowserStartError(`${found.name} did not start: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  return {
    version,
    userAgent: agent,
    send,
    gone,
    ended,
    async makeContext() {
      const { browserContextId } = await send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
      await send("Browser.setDownloadBehavior", { ...NO_DOWNLOADS, browserContextId });
      return browserContextId;
    },
    dropContext(browserContextId) {
      void send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
    },
    async open(browserContextId) {
      const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: OURS, browserContextId });
      if (!pages.has(targetId)) await new Promise<void>((resolve) => attached.set(targetId, resolve));
      attached.delete(targetId);
      const { page, ready } = pages.get(targetId)!;
      await ready;
      return page;
    },
    async share(onEvent) {
      const { sessionId: root } = await send<{ sessionId: string }>("Target.attachToBrowserTarget");
      const sessions = new Set([root]);
      const line = (e: CdpEvent): boolean => {
        if (!e.sessionId || !sessions.has(e.sessionId)) return false;
        const { sessionId, targetInfo } = e.params as { sessionId?: string; targetInfo?: { targetId: string; url: string } };
        if (e.method === "Target.attachedToTarget") {
          // A page made here, such as the one that makes a video, is none of its business.
          if (targetInfo!.url.startsWith(OURS) || pages.get(targetInfo!.targetId)?.page.ours) {
            void send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
            void send("Target.detachFromTarget", { sessionId }, e.sessionId).catch(() => {});
            return true;
          }
          sessions.add(sessionId!);
        }
        if (e.method === "Target.detachedFromTarget") {
          conn.endSession(sessionId!);
          if (!sessions.delete(sessionId!)) return true;
        }
        onEvent(e.sessionId === root ? { method: e.method, params: e.params } : e);
        return true;
      };
      shared.add(line);
      return {
        ask: (method, params, sessionId = root) => conn.relay(method, params, sessionId),
        close() {
          shared.delete(line);
          void send("Target.detachFromTarget", { sessionId: root }).catch(() => {});
        },
      };
    },
    close() {
      closing = true;
      endSoon();
      void helpers!.then(() => send("Browser.close")).catch(() => {});
    },
  };
}
