// The Chromes that run: one for each profile somebody uses, because a profile
// is Chrome's own folder on the disk, and one for all incognito tabs
// (docs/architecture/browser.md#profiles).

import { rm } from "node:fs/promises";
import path from "node:path";
import { INCOGNITO } from "../../shared/browser.ts";
import { dataDir } from "../db-path.ts";
import { BrowserStartError, type Chrome, chromeRuns, startChrome } from "./chrome.ts";
import { clearOldDownloads } from "./download.ts";

const running = new Map<string, Promise<Chrome>>();
/** Folders a Chrome that ends still has, or that are being emptied: nobody starts on them meanwhile. */
const taken = new Map<string, Promise<void>>();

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

export interface ChromeHooks extends Omit<Parameters<typeof startChrome>[1], "onPage"> {
  onPage: (profile: string, ...args: Parameters<Parameters<typeof startChrome>[1]["onPage"]>) => Promise<void>;
  onEnd: (profile: string) => void;
}

async function start(profile: string, hooks: ChromeHooks, self: Promise<Chrome>): Promise<Chrome> {
  await taken.get(profile);
  if (running.size <= 1 && taken.size === 0 && !chromeRuns()) await clearOldDownloads();
  // What a crash may have left.
  if (profile === INCOGNITO) await removeFolder(profile);
  for (let n = 1; ; n++) {
    try {
      const chrome = await startChrome(folderOf(profile), { ...hooks, onPage: (sender, page) => hooks.onPage(profile, sender, page) });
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

/** Sign out everywhere: end its Chrome and throw away all it kept. */
export function emptyProfile(profile: string): Promise<void> {
  const work = end(profile).then(() => removeFolder(profile));
  leave(profile, work);
  return work;
}

/** They end with this process anyway. Asked first, they also write down what their pages kept. */
export async function stopBrowser(): Promise<void> {
  for (const profile of running.keys()) void end(profile).catch(() => {});
  await Promise.race([Promise.all(taken.values()), Bun.sleep(2000)]);
}

/** Close the ones nobody uses. */
export function closeUnused(used: ReadonlySet<string>): void {
  for (const profile of running.keys()) if (!used.has(profile)) void end(profile).catch(() => {});
}
