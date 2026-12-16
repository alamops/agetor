// Build-time choices that depend on the release channel and the target platform, read by
// electrobun.config.ts and checked by scripts/verify-release.ts (docs/plans/agent-host-claude-sdk.md
// T13, P23, P24). Pure functions, no side effects, so scripts/build-channel.test.ts covers them.

/** The Bun the Windows app bundles (P23): the newest one CI builds and tests the Windows app with, so in-app terminal tabs work there. macOS keeps Electrobun's own. */
export const WINDOWS_BUN_VERSION = "1.4.5";
/** The oldest Bun the Windows app may bundle; T02 proved the host and `Bun.Terminal` from this version up. */
export const MIN_WINDOWS_BUN_VERSION = "1.3.14";

/** GitHub Releases' "latest" download URL: where a stable build looks for updates. */
export const DEFAULT_UPDATE_BASE_URL = "https://github.com/alamops/agetor/releases/latest/download";

/** The marker comment the Electrobun patch (patches/electrobun@*.patch) puts in the Windows update script; the packaged app must contain it. */
export const UPDATE_SCRIPT_MARKER = "agetor-update-wait-by-app-folder";
/** The patched script's line that ends the wait when the PowerShell check says no program of this app runs; the lines after it are the fallback for a check that could not run. */
export const UPDATE_SCRIPT_FALLBACK_LINE = "if %errorlevel% EQU 0 goto waitdone";
/** A line of Electrobun's own update script that waits for any `bun.exe` on the machine; the patched app must not contain it. */
export const STOCK_BUN_WAIT_LINE = 'IMAGENAME eq bun.exe';

export type BuildChannel = "dev" | "canary" | "stable";

/** The channel `electrobun build --env=<channel>` was given, read the way Electrobun reads it (anything else is `dev`). */
export function buildChannelFromArgv(argv: readonly string[]): BuildChannel {
  const value = argv.find((a) => a.startsWith("--env="))?.split("=")[1] ?? "";
  return value === "canary" || value === "stable" ? value : "dev";
}

/** `1.4.5` against `1.3.14`: negative, zero or positive. Only dotted numbers are understood; anything else is NaN. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  const pb = b.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return Number.NaN;
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The Bun version Electrobun should bundle for a platform: the Windows app's newest tested Bun, never older than
 * `MIN_WINDOWS_BUN_VERSION`; `undefined` (Electrobun's own) elsewhere. `existing` is a version another change already set
 * (#330): the newer of the two wins.
 */
export function bunVersionFor(platform: NodeJS.Platform, existing?: string): string | undefined {
  if (platform !== "win32") return existing;
  const pinned = compareVersions(WINDOWS_BUN_VERSION, MIN_WINDOWS_BUN_VERSION) >= 0 ? WINDOWS_BUN_VERSION : MIN_WINDOWS_BUN_VERSION;
  if (existing && compareVersions(existing, pinned) > 0) return existing;
  return pinned;
}

/** A canary-only environment variable was set on a build that must not honour it. The build fails. */
export class UpdateBaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateBaseUrlError";
  }
}

export interface UpdateBaseUrlResult {
  url: string;
  /** Set when the variable was present and not used (a plain local dev build): the caller prints it. */
  warning?: string;
}

/**
 * Where the built app looks for updates (`release.baseUrl`). `AGETOR_UPDATE_BASE_URL` may move it at BUILD time for a canary
 * build only, so a canary can be tried against a test server. A stable or other release build (`AGETOR_RELEASE_BUILD=1`) that sees
 * the variable throws `UpdateBaseUrlError`: a release must never ship an update address a person typed. A plain local dev build
 * ignores it with a warning. The address must be https (http only for localhost) with no credentials, query or fragment.
 */
export function resolveUpdateBaseUrl(opts: { env: Record<string, string | undefined>; channel: BuildChannel }): UpdateBaseUrlResult {
  const raw = opts.env.AGETOR_UPDATE_BASE_URL?.trim();
  if (!raw) return { url: DEFAULT_UPDATE_BASE_URL };
  if (opts.channel !== "canary") {
    if (opts.channel === "stable" || opts.env.AGETOR_RELEASE_BUILD === "1") {
      throw new UpdateBaseUrlError(
        `AGETOR_UPDATE_BASE_URL is set, but this is a ${opts.channel === "stable" ? "stable" : "release"} build. Only a canary build (electrobun build --env=canary) may take its update address from it: ` +
          "unset the variable, or build the canary channel.",
      );
    }
    return { url: DEFAULT_UPDATE_BASE_URL, warning: "AGETOR_UPDATE_BASE_URL is ignored: only canary builds use it." };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UpdateBaseUrlError(`AGETOR_UPDATE_BASE_URL is not a URL: ${JSON.stringify(raw)}`);
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new UpdateBaseUrlError(`AGETOR_UPDATE_BASE_URL must be an https address (http only for localhost): ${JSON.stringify(raw)}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new UpdateBaseUrlError("AGETOR_UPDATE_BASE_URL must not hold credentials, a query or a fragment");
  }
  return { url: raw.replace(/\/+$/, "") };
}
