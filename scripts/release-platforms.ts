/**
 * `--platforms` parsing for `scripts/release.ts`.
 *
 * The release script can build only its host platform locally (macOS builds
 * need Xcode/signing; Windows needs Electrobun on Windows; Linux needs
 * Electrobun on Linux). Any other platform selected means: after the host's
 * upload, push that platform's trigger tag (`windows-build-<version>`,
 * `linux-build-<version>`), which runs its Release workflow.
 *
 * Kept pure so the matrix is testable without running a release:
 * `scripts/release-platforms.test.ts`.
 */

export type ReleasePlatform = "macos" | "windows" | "linux";

/** Canonical order: keeps the printed plan stable. */
export const RELEASE_PLATFORMS: readonly ReleasePlatform[] = ["macos", "windows", "linux"];

export interface ReleasePlatformSelection {
  platforms: ReleasePlatform[];
  /** True when `--platforms` was passed (an env default is not explicit). */
  explicit: boolean;
  /** Non-flag argv, in order: the version argument comes first. */
  positionals: string[];
}

const ALIASES: Record<string, ReleasePlatform> = {
  macos: "macos",
  mac: "macos",
  osx: "macos",
  darwin: "macos",
  windows: "windows",
  win: "windows",
  win32: "windows",
  linux: "linux",
};

/** The env toggle that drops a platform (other than the host) from the default selection. */
const TOGGLES: Record<ReleasePlatform, string> = {
  macos: "AGETOR_RELEASE_MACOS",
  windows: "AGETOR_RELEASE_WINDOWS",
  linux: "AGETOR_RELEASE_LINUX",
};

function parseList(raw: string): ReleasePlatform[] {
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error("--platforms needs at least one of: macOS, windows, linux");
  const picked = new Set<ReleasePlatform>();
  for (const part of parts) {
    const platform = ALIASES[part];
    if (!platform) throw new Error(`unknown platform "${part}" — expected macOS, windows and/or linux`);
    picked.add(platform);
  }
  return RELEASE_PLATFORMS.filter((p) => picked.has(p));
}

function isOff(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

/**
 * Parse argv + env. Default: every platform. `AGETOR_RELEASE_MACOS=0`,
 * `AGETOR_RELEASE_WINDOWS=0` and `AGETOR_RELEASE_LINUX=0` (or false/off/no)
 * drop that platform from the default, except the host's own; `=1` keeps it.
 * An explicit `--platforms` always wins over the env toggles.
 */
export function parseReleasePlatforms(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  host: ReleasePlatform,
): ReleasePlatformSelection {
  let raw: string | null = null;
  let explicit = false;
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--platforms") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--platforms needs a value, e.g. --platforms macOS,windows,linux");
      }
      raw = value;
      explicit = true;
    } else if (arg.startsWith("--platforms=")) {
      raw = arg.slice("--platforms=".length);
      explicit = true;
    } else {
      positionals.push(arg);
    }
  }

  if (explicit) {
    return { platforms: parseList(raw ?? ""), explicit, positionals };
  }

  const platforms = RELEASE_PLATFORMS.filter((p) => p === host || !isOff(env[TOGGLES[p]]));
  return { platforms, explicit, positionals };
}

/** The tag that starts a platform's Release workflow, for the platforms a host cannot build. */
export function triggerTagFor(platform: Exclude<ReleasePlatform, "macos">, version: string): string {
  return `${platform}-build-${version}`;
}
