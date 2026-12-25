// A Chrome for a computer that has none: Google's own "Chrome for Testing",
// fetched when the user presses Download and never before
// (docs/architecture/browser.md#the-chrome-behind-it).

import { createWriteStream, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserDownload } from "../../shared/browser.ts";
import { dataDir } from "../db-path.ts";
import { unzip } from "./unzip.ts";

const VERSIONS = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
const FROM = "https://storage.googleapis.com/chrome-for-testing-public/";
/** It doesn't update itself. */
const OLD_AFTER_MS = 45 * 24 * 60 * 60_000;
/** Nothing came for this long. */
const STALLED_MS = 60_000;

const home = path.join(dataDir, "browser", "chrome");
const note = path.join(home, "current.json");

interface Downloaded {
  version: string;
  bin: string;
  at: number;
}

export function platformName(platform: NodeJS.Platform, arch: string): string | null {
  const names: Record<string, string> = { "darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64", "win32-x64": "win64", "win32-arm64": "win64", "linux-x64": "linux64", "linux-arm64": "linux-arm64" };
  return names[`${platform}-${arch}`] ?? null;
}

function programIn(folder: string, platform: NodeJS.Platform): string {
  if (platform === "darwin") return path.join(folder, "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing");
  return path.join(folder, platform === "win32" ? "chrome.exe" : "chrome");
}

function downloaded(): Downloaded | null {
  try {
    const got = JSON.parse(readFileSync(note, "utf8")) as Downloaded;
    return statSync(got.bin).isFile() ? got : null;
  } catch {
    return null;
  }
}

export const downloadedBrowser = (): { bin: string; name: string } | null => {
  const got = downloaded();
  return got && { bin: got.bin, name: "Chrome" };
};

/** Copies an update left behind. Only while no Chrome runs. */
export async function clearOldDownloads(): Promise<void> {
  if (running) return;
  const current = downloaded()?.version;
  let names: string[] = [];
  try {
    names = readdirSync(home);
  } catch {
    /* none */
  }
  for (const name of names) if (name !== current && name !== path.basename(note)) await rm(path.join(home, name), { recursive: true, force: true }).catch(() => {});
}

let running = false;
let progress: BrowserDownload["progress"] = null;
let failed: string | null = null;

/** `needed`: there is no browser on this computer that somebody installed. */
export function downloadState(needed: boolean): BrowserDownload {
  const can = needed && platformName(process.platform, process.arch) !== null;
  const got = can ? downloaded() : null;
  const old = got !== null && Date.now() - got.at > OLD_AFTER_MS;
  return { offer: !can ? null : got === null ? "missing" : old ? "old" : null, progress, failed };
}

interface Source {
  versions: string;
  from: string;
}

/** Get the newest one. `onChange` is told as it goes. True once it is there. */
export async function downloadBrowser(onChange: () => void, source: Source = { versions: VERSIONS, from: FROM }): Promise<boolean> {
  if (running) return false;
  running = true;
  failed = null;
  progress = { got: 0, total: 0 };
  onChange();
  try {
    await get(onChange, source);
    return true;
  } catch (e) {
    failed = `Chrome could not be downloaded: ${(e as Error).message}`;
    return false;
  } finally {
    running = false;
    progress = null;
    onChange();
  }
}

async function get(onChange: () => void, source: Source): Promise<void> {
  const platform = platformName(process.platform, process.arch)!;
  const versions = await fetch(source.versions, { signal: AbortSignal.timeout(STALLED_MS) });
  if (!versions.ok) throw new Error(`the list of versions answered ${versions.status}`);
  const { version, downloads } = ((await versions.json()) as { channels: { Stable: { version: string; downloads: { chrome: { platform: string; url: string }[] } } } }).channels.Stable;
  const url = downloads.chrome.find((d) => d.platform === platform)?.url;
  if (!url?.startsWith(source.from) || !/^[\d.]+$/.test(version)) throw new Error("there is none for this computer");

  mkdirSync(home, { recursive: true, mode: 0o700 });
  const zip = path.join(home, "download.zip");
  const stop = new AbortController();
  let stalled = setTimeout(() => {}, 0);
  const alive = () => {
    clearTimeout(stalled);
    stalled = setTimeout(() => stop.abort(new Error("nothing came any more")), STALLED_MS);
  };
  try {
    alive();
    const res = await fetch(url, { signal: stop.signal });
    if (!res.ok || !res.body) throw new Error(`the download answered ${res.status}`);
    const total = Number(res.headers.get("content-length")) || 0;
    const md5 = /md5=([^,\s]+)/.exec(res.headers.get("x-goog-hash") ?? "")?.[1];
    const hash = new Bun.CryptoHasher("md5");
    const out = createWriteStream(zip);
    const broke = Promise.withResolvers<never>();
    broke.promise.catch(() => {});
    out.on("error", broke.reject);
    let told = 0;
    let got = 0;
    for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
      alive();
      hash.update(part);
      got += part.length;
      if (!out.write(part)) await Promise.race([new Promise((resolve) => out.once("drain", resolve)), broke.promise]);
      if (Date.now() - told > 250) {
        told = Date.now();
        progress = { got, total };
        onChange();
      }
    }
    clearTimeout(stalled);
    await Promise.race([new Promise((resolve) => out.end(resolve as () => void)), broke.promise]);
    if ((total && got !== total) || (md5 && hash.digest("base64") !== md5)) throw new Error("it did not come whole");

    progress = { got, total: got };
    onChange();
    const unpacked = path.join(home, "unpacked");
    await rm(unpacked, { recursive: true, force: true });
    await unzip(zip, unpacked);
    const dir = path.join(home, version);
    // The same version again: the one that is there may be the one that runs.
    if (downloaded()?.version !== version) {
      await rm(dir, { recursive: true, force: true });
      await rename(unpacked, dir);
    }
    const bin = programIn(path.join(dir, `chrome-${platform}`), process.platform);
    if (!statSync(bin, { throwIfNoEntry: false })?.isFile()) throw new Error("the browser is not in it");
    await writeFile(`${note}.new`, JSON.stringify({ version, bin, at: Date.now() } satisfies Downloaded));
    await rename(`${note}.new`, note);
  } finally {
    clearTimeout(stalled);
    await rm(zip, { force: true }).catch(() => {});
    await rm(path.join(home, "unpacked"), { recursive: true, force: true }).catch(() => {});
  }
}
