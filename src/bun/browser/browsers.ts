// The Chromes that run: one for each profile somebody uses, because a profile
// is Chrome's own folder on the disk, and one for all incognito tabs
// (docs/architecture/browser.md#profiles).

import { rm } from "node:fs/promises";
import path from "node:path";
import { INCOGNITO } from "../../shared/browser.ts";
import { dataDir } from "../db-path.ts";
import { BrowserStartError, type Chrome, startChrome } from "./chrome.ts";
import { clearOldDownloads } from "./download.ts";

const running = new Map<string, Promise<Chrome>>();
/** Folders that are being emptied: nobody starts on them meanwhile. */
const emptying = new Map<string, Promise<void>>();

/** Chrome lets go of its folder a moment after it was asked to end. */
const START_TRIES = 4;

/** An id comes from the database, never from a request. */
const folderOf = (profile: string): string => (profile === INCOGNITO ? path.join(dataDir, "browser", INCOGNITO) : path.join(dataDir, "browser", "profiles", profile));

const removeFolder = (profile: string) => rm(folderOf(profile), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

export interface ChromeHooks extends Omit<Parameters<typeof startChrome>[1], "onPage"> {
  onPage: (profile: string, ...args: Parameters<Parameters<typeof startChrome>[1]["onPage"]>) => Promise<void>;
  onEnd: (profile: string) => void;
}

async function start(profile: string, hooks: ChromeHooks, self: Promise<Chrome>): Promise<Chrome> {
  await emptying.get(profile);
  if (running.size <= 1) await clearOldDownloads();
  // What a crash may have left.
  if (profile === INCOGNITO) await removeFolder(profile);
  for (let n = 1; ; n++) {
    try {
      const chrome = await startChrome(folderOf(profile), { ...hooks, onPage: (sender, page) => hooks.onPage(profile, sender, page) });
      void chrome.ended.then(() => {
        if (running.get(profile) === self) running.delete(profile);
        hooks.onEnd(profile);
        if (profile === INCOGNITO) return removeFolder(profile).catch(() => {});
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
    got.catch(() => running.delete(profile));
    start(profile, hooks, got).then(made.resolve, made.reject);
  }
  return got;
}

export const runningChrome = (profile: string): Promise<Chrome | null> => running.get(profile)?.catch(() => null) ?? Promise.resolve(null);

/** Sign out everywhere: end its Chrome and throw away all it kept. */
export function emptyProfile(profile: string): Promise<void> {
  const last = runningChrome(profile);
  // Whoever wants it from now on waits for a new one.
  running.delete(profile);
  const work = (async () => {
    const chrome = await last;
    chrome?.close();
    await chrome?.ended;
    await removeFolder(profile);
  })();
  emptying.set(profile, work.catch(() => {}).then(() => void emptying.delete(profile)));
  return work;
}

/** They end with this process anyway. Asked first, they also write down what their pages kept. */
export async function stopBrowser(): Promise<void> {
  const all = await Promise.all([...running.keys()].map(runningChrome));
  for (const chrome of all) chrome?.close();
  await Promise.race([Promise.all(all.flatMap((chrome) => (chrome ? [chrome.ended] : []))), Bun.sleep(2000)]);
}

/** Close the ones nobody uses. */
export function closeUnused(used: ReadonlySet<string>): void {
  for (const profile of running.keys()) if (!used.has(profile)) void runningChrome(profile).then((chrome) => chrome?.close());
}
