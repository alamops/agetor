/**
 * Finds the `codex.exe` that ships inside the OpenAI Codex desktop app on Windows (an MSIX package). Its folder is on nobody's
 * PATH, so `resolveBin` asks here once the PATH lookup has missed.
 *
 * `resolveBin` is synchronous and runs on the main thread, so the registry query never happens inside it: boot warms the
 * answer (`warmWindowsCodexBin`), and a stale answer is refreshed in the background while the last one is still served.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { coreSpawn } from "./core-spawn.ts";
import { IS_WINDOWS } from "./platform.ts";

/** Per-user list of installed app packages. Reading it needs no elevation. */
const APPX_PACKAGES_KEY =
  "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
const QUERY_TIMEOUT_MS = 10_000;
/** How long an answer is served before the next lookup refreshes it in the background. */
export const WINDOWS_CODEX_TTL_MS = 60_000;
/** The same, when the package it names is no longer on disk. */
const GONE_TTL_MS = 5_000;

/** The `codex.exe` candidates in the output of `reg.exe query <key> /s /v PackageRootFolder`, newest package version first. */
export function parseCodexPackages(stdout: string): string[] {
  const found: Array<{ key: string; root: string }> = [];
  let currentKey = "";
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("HKEY_")) {
      currentKey = line;
      continue;
    }
    if (!/\\OpenAI\.Codex_/i.test(currentKey)) continue;
    const match = line.match(/^PackageRootFolder\s+REG_\w+\s+(.+)$/i);
    if (match?.[1]) found.push({ key: currentKey, root: match[1].trim() });
  }
  found.sort((a, b) => b.key.localeCompare(a.key, undefined, { numeric: true }));
  return found.map((entry) => path.win32.join(entry.root, "app", "resources", "codex.exe"));
}

async function queryPackages(): Promise<string> {
  const proc = coreSpawn(["reg.exe", "query", APPX_PACKAGES_KEY, "/s", "/v", "PackageRootFolder"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    windowsHide: true,
  });
  const timer = setTimeout(() => proc.kill(), QUERY_TIMEOUT_MS);
  try {
    return await new Response(proc.stdout as ReadableStream<Uint8Array>).text();
  } finally {
    clearTimeout(timer);
  }
}

export interface CodexLookupDeps {
  query: () => Promise<string>;
  exists: (file: string) => boolean;
  /** The copy the Codex app keeps in the user's own folder; used when no package has one. */
  fallbackBin: string;
  now: () => number;
}

export function createCodexLookup(deps: CodexLookupDeps): { refresh: () => Promise<void>; find: () => string | null } {
  let candidates: string[] = [];
  let refreshedAt = Number.NEGATIVE_INFINITY;
  let inflight: Promise<void> | null = null;

  const refresh = (): Promise<void> => {
    inflight ??= deps
      .query()
      .then(
        (stdout) => {
          candidates = parseCodexPackages(stdout);
        },
        () => {
          /* the last answer stays */
        },
      )
      .finally(() => {
        refreshedAt = deps.now();
        inflight = null;
      });
    return inflight;
  };

  return {
    refresh,
    find() {
      const bin = [...candidates, deps.fallbackBin].find((file) => deps.exists(file)) ?? null;
      // A Codex update moves the package to a new folder, so a known package that is gone is looked up again sooner.
      const gone = candidates.length > 0 && !candidates.some((file) => deps.exists(file));
      if (deps.now() - refreshedAt >= (gone ? GONE_TTL_MS : WINDOWS_CODEX_TTL_MS)) void refresh();
      return bin;
    },
  };
}

const lookup = createCodexLookup({
  query: queryPackages,
  exists: existsSync,
  fallbackBin: path.join(homedir(), ".codex", ".sandbox-bin", "codex.exe"),
  now: () => Date.now(),
});

/** The desktop app's `codex.exe`, from the last registry answer. Null off Windows or when the app is not installed. */
export function findWindowsCodexBin(): string | null {
  return IS_WINDOWS ? lookup.find() : null;
}

/** Ask the registry once before the first harness check, so that check already sees the app. Bounded; never throws. */
export async function warmWindowsCodexBin(timeoutMs = 3_000): Promise<void> {
  if (!IS_WINDOWS || Bun.which("codex", { PATH: process.env.PATH })) return;
  await Promise.race([lookup.refresh(), Bun.sleep(timeoutMs)]);
}
