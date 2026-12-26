/** Whether agents get the browser, and what they leave behind (docs/architecture/browser.md#agents). */
import { rm } from "node:fs/promises";
import path from "node:path";
import { AGENT_BROWSER_PREF } from "../../shared/browser-tools.ts";
import { preferences } from "../db-async.ts";
import { dataDir } from "../db-path.ts";
import { hasDevices } from "../devices/devices.ts";
import { findBrowser } from "./find.ts";

/** Where the pictures of a task are kept. */
export const shotsFolder = (taskId: string): string => path.join(dataDir, "browser", "pictures", taskId);

/** A video `browser_record` made. */
export const isBrowserVideo = (file: string): boolean =>
  file.endsWith(".mp4") && path.normalize(file) === file && path.dirname(path.dirname(file)) === path.join(dataDir, "browser", "pictures");

const gone = new Set<string>();

/** The pictures go with the task. */
export const dropShots = (taskId: string): Promise<void> => {
  gone.add(taskId);
  return rm(shotsFolder(taskId), { recursive: true, force: true }).catch((err: unknown) => console.warn(`[agetor] could not delete the pictures of task ${taskId}:`, err));
};

/** A video that was still being made when its task went leaves nothing either. */
export const unlessGone = <T>(taskId: string, make: Promise<T>): Promise<T> => make.finally(() => (gone.has(taskId) ? dropShots(taskId) : undefined));

const isAllowed = async (): Promise<boolean> => (await preferences.get(AGENT_BROWSER_PREF)) !== "off";

/** Not while the user switched it off, nor without a Chrome. A test names the one it wants. */
export async function agentsMayBrowse(): Promise<boolean> {
  if (process.env.NODE_ENV === "test" && !process.env.AGETOR_BROWSER_BIN) return false;
  return findBrowser() !== null && (await isAllowed());
}

/** The same for phones and tablets, with the same switch. A test plants its own. */
export async function agentsMayUseDevices(): Promise<boolean> {
  if (process.env.NODE_ENV === "test" && !process.env.AGETOR_XCRUN_BIN && !process.env.ANDROID_USER_HOME) return false;
  return (await isAllowed()) && hasDevices();
}
