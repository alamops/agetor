// Which browser Agetor's own one runs on: the Chrome or Edge that is
// installed (docs/architecture/browser.md#the-chrome-behind-it).

import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { downloadedBrowser } from "./download.ts";

export interface FoundBrowser {
  bin: string;
  name: string;
}

const MAC_APPS = ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"];
const WINDOWS_APPS: [string, string][] = [
  ["Google Chrome", "Google\\Chrome\\Application\\chrome.exe"],
  ["Microsoft Edge", "Microsoft\\Edge\\Application\\msedge.exe"],
  ["Chromium", "Chromium\\Application\\chrome.exe"],
  ["Brave Browser", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
];
const LINUX_COMMANDS: [string, string][] = [
  ["Google Chrome", "google-chrome-stable"],
  ["Google Chrome", "google-chrome"],
  ["Microsoft Edge", "microsoft-edge-stable"],
  ["Microsoft Edge", "microsoft-edge"],
  ["Chromium", "chromium"],
  ["Chromium", "chromium-browser"],
  ["Brave Browser", "brave-browser"],
];

const isFile = (file: string): boolean => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** A snap can't write to Agetor's folder, which starts with a dot. */
function isSnap(bin: string): boolean {
  try {
    return bin.startsWith("/snap/") || /\/snap(\/|$)/.test(realpathSync(bin));
  } catch {
    return true;
  }
}

export function browserCandidates(platform: NodeJS.Platform, env: Record<string, string | undefined>, home: string): FoundBrowser[] {
  if (platform === "darwin") {
    return MAC_APPS.flatMap((name) => ["/Applications", path.posix.join(home, "Applications")].map((dir) => ({ name, bin: `${dir}/${name}.app/Contents/MacOS/${name}` })));
  }
  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter((r): r is string => !!r);
    return WINDOWS_APPS.flatMap(([name, file]) => roots.map((root) => ({ name, bin: path.win32.join(root, file) })));
  }
  return LINUX_COMMANDS.flatMap(([name, command]) => {
    const bin = Bun.which(command, { PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin" });
    return bin && !isSnap(bin) ? [{ name, bin }] : [];
  });
}

/** One that somebody installed. `AGETOR_BROWSER_BIN` names another one, or, set to a file that isn't there, none. */
function installedBrowser(): FoundBrowser | null {
  const named = process.env.AGETOR_BROWSER_BIN;
  if (named) return isFile(named) ? { bin: named, name: path.basename(named) } : null;
  return browserCandidates(process.platform, process.env, homedir()).find((c) => isFile(c.bin)) ?? null;
}

/** Newer Ubuntus let a program make the sandbox Chrome needs only when it was installed: a downloaded one ends at once. */
export function keepsDownloadsOut(setting = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns"): boolean {
  try {
    return process.getuid?.() !== 0 && readFileSync(setting, "utf8").trim() === "1";
  } catch {
    return false;
  }
}

export const findBrowser = (): FoundBrowser | null => installedBrowser() ?? (keepsDownloadsOut() ? null : downloadedBrowser());

/** Whether a download would help. */
export const needsDownload = (): boolean => installedBrowser() === null && !keepsDownloadsOut();
