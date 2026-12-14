/**
 * `--platforms` parsing for `scripts/release.ts`.
 *
 * The release script can build only its host platform locally (macOS builds
 * need Xcode/signing; Windows needs Electrobun on Windows). "windows" on a
 * macOS host means: after the macOS upload, push the `windows-build-<version>`
 * tag that runs the Release Windows workflow.
 *
 * Kept pure so the matrix is testable without running a release:
 * `scripts/release-platforms.test.ts`.
 */

export type ReleasePlatform = "macos" | "windows";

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
};

function parseList(raw: string): ReleasePlatform[] {
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (parts.length === 0) throw new Error("--platforms needs at least one of: macOS, windows");
  const picked = new Set<ReleasePlatform>();
  for (const part of parts) {
    const platform = ALIASES[part];
    if (!platform) throw new Error(`unknown platform "${part}" — expected macOS and/or windows`);
    picked.add(platform);
  }
  // Canonical order keeps the printed plan stable.
  return (["macos", "windows"] as const).filter((p) => picked.has(p));
}

/**
 * Parse argv + env. Default: both platforms. `AGETOR_RELEASE_WINDOWS=0`
 * (or false/off/no) narrows the default to the host only; `=1` keeps both.
 * An explicit `--platforms` always wins over the env toggle.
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
        throw new Error("--platforms needs a value, e.g. --platforms macOS,windows");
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

  const toggle = env.AGETOR_RELEASE_WINDOWS?.trim().toLowerCase();
  const disabled = toggle === "0" || toggle === "false" || toggle === "off" || toggle === "no";
  return { platforms: disabled ? [host] : ["macos", "windows"], explicit, positionals };
}
