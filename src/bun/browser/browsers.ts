// The Chromes that run: one for each profile somebody uses, because a profile
// is Chrome's own folder on the disk, and one for all incognito tabs
// (docs/architecture/browser.md#profiles).

import { rm } from "node:fs/promises";
import path from "node:path";
import { INCOGNITO } from "../../shared/browser.ts";
import { dataDir } from "../db-path.ts";
import { BrowserStartError, type Chrome, type ChromeWindow, chromeRuns, openChromeWindow, startBrowsing } from "./chrome.ts";
import { clearOldDownloads } from "./download.ts";

const running = new Map<string, Promise<Chrome>>();
/** Folders a Chrome that ends still has, or that are being emptied: nobody starts on them meanwhile. */
const taken = new Map<string, Promise<void>>();

/** Profiles that are open in a window of their own. It is null until the Chrome before it is gone. */
const windows = new Map<string, { window: ChromeWindow | null; unwanted: boolean; stopped: boolean; over: Promise<unknown> }>();

/** Its accounts can't be used here until the user is done in that window. */
export class ProfileInWindow extends Error {
  constructor() {
    super("The user has this profile open in a Chrome window. It can be used here again when they are done there.");
  }
}

export const isInWindow = (profile: string): boolean => windows.has(profile);

/** Something else can have the folder: another Agetor, or what is left of a Chrome that crashed. */
const START_TRIES = 4;

/** An id comes from the database, never from a request. */
const folderOf = (profile: string): string => (profile === INCOGNITO ? path.join(dataDir, "browser", INCOGNITO) : path.join(dataDir, "browser", "profiles", profile));

const removeFolder = (profile: string) => rm(folderOf(profile), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

/** From now on whoever wants this profile gets a new Chrome, which starts when `work` is done with the folder. */
function leave(profile: string, work: Promise<unknown>): void {
  running.delete(profile);
  const done = Promise.allSettled([taken.get(profile), work]).then(() => {
    if (taken.get(profile) === done) taken.delete(profile);
  });
  taken.set(profile, done);
}

/** Its program is gone, and what it must not keep. */
async function over(profile: string, chrome: Chrome): Promise<void> {
  await chrome.ended;
  if (profile === INCOGNITO) await removeFolder(profile);
}

/** Ask one that runs, or is about to, to end. */
function end(profile: string): Promise<void> {
  const last = runningChrome(profile);
  const work = last.then((chrome) => {
    chrome?.close();
    return chrome ? over(profile, chrome) : undefined;
  });
  leave(profile, work);
  return work;
}

type Hooks = Parameters<typeof startBrowsing>[1];
export interface ChromeHooks extends Omit<Hooks, "onPage"> {
  onPage: (profile: string, ...args: Parameters<Hooks["onPage"]>) => Promise<void>;
  onEnd: (profile: string) => void;
}

async function start(profile: string, hooks: ChromeHooks, self: Promise<Chrome>): Promise<Chrome> {
  await taken.get(profile);
  if (running.size <= 1 && taken.size === 0 && !chromeRuns()) await clearOldDownloads();
  // What a crash may have left.
  if (profile === INCOGNITO) await removeFolder(profile);
  for (let n = 1; ; n++) {
    try {
      const chrome = await startBrowsing(folderOf(profile), { ...hooks, onPage: (sender, page) => hooks.onPage(profile, sender, page) });
      void chrome.gone.then(() => {
        // Not when it was asked to: then somebody else may have the profile by now, or waits for it.
        if (running.get(profile) === self) leave(profile, over(profile, chrome));
        hooks.onEnd(profile);
      });
      return chrome;
    } catch (e) {
      if (n === START_TRIES || !(e instanceof BrowserStartError) || !e.busy) throw e;
      await Bun.sleep(400 * n);
    }
  }
}

/** The Chrome of a profile, started now when it doesn't run. */
export function chromeOf(profile: string, hooks: ChromeHooks): Promise<Chrome> {
  if (windows.has(profile)) return Promise.reject(new ProfileInWindow());
  let got = running.get(profile);
  if (!got) {
    const made = Promise.withResolvers<Chrome>();
    got = made.promise;
    running.set(profile, got);
    got.catch(() => {
      if (running.get(profile) === made.promise) running.delete(profile);
    });
    start(profile, hooks, got).then(made.resolve, made.reject);
  }
  return got;
}

const runningChrome = (profile: string): Promise<Chrome | null> => running.get(profile)?.catch(() => null) ?? Promise.resolve(null);

/**
 * Show a page of a profile in an ordinary Chrome window, with the profile's sign-ins. A folder has one Chrome at a time, so its
 * pages here end first. Resolves when the window is gone: `failed` when it ended with an error, `stopped` when Agetor quits.
 */
export function openWindow(profile: string, url: string): Promise<"done" | "failed" | "stopped"> {
  void end(profile).catch(() => {});
  const free = taken.get(profile);
  const own = { window: null as ChromeWindow | null, unwanted: false, stopped: false, over: Promise.resolve() as Promise<unknown> };
  const work = (async () => {
    await free;
    if (!own.unwanted) own.window = openChromeWindow(folderOf(profile), url);
    const well = (await own.window?.ended) ?? true;
    return own.stopped ? "stopped" : well ? "done" : "failed";
  })().finally(() => windows.delete(profile));
  own.over = work.catch(() => {});
  windows.set(profile, own);
  return work;
}

/** The user is done there, or the profile goes. */
export async function closeWindow(profile: string): Promise<void> {
  const own = windows.get(profile);
  if (!own) return;
  own.unwanted = true;
  own.window?.close();
  await own.over;
}

/** Sign out everywhere: end its Chrome and throw away all it kept. */
export function emptyProfile(profile: string): Promise<void> {
  const work = Promise.all([closeWindow(profile), end(profile)]).then(() => removeFolder(profile));
  leave(profile, work);
  return work;
}

/** They end with this process anyway. Asked first, they also write down what their pages kept. */
export async function stopBrowser(): Promise<void> {
  for (const profile of running.keys()) void end(profile).catch(() => {});
  for (const own of windows.values()) own.stopped = true;
  await Promise.race([Promise.all([...taken.values(), ...[...windows.keys()].map(closeWindow)]), Bun.sleep(2000)]);
}

/** Close the ones nobody uses. */
export function closeUnused(used: ReadonlySet<string>): void {
  for (const profile of running.keys()) if (!used.has(profile)) void end(profile).catch(() => {});
}
