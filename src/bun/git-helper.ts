/**
 * Resolver for AgetorGit.app — our signed third-party helper bundle that stays
 * the TCC-responsible parent of `git` (native/git-helper/, built by
 * scripts/build-git-helper.ts).
 *
 * macOS TCC never prompts on behalf of an Apple platform binary such as
 * /usr/bin/git; a disclaimed `/usr/bin/git` is silently denied on a removable
 * volume. A third-party signed app bundle with usage descriptions can show
 * the one-time prompt and remember the grant under Privacy & Security ->
 * Files & Folders. coreSpawn therefore wraps Apple's `/usr/bin/git` (only that
 * trusted executable — a different binary named `git` keeps its own identity)
 * through this helper while permission isolation is on. The helper forks Git,
 * waits, and forwards signals, so Git runs under the helper's TCC identity —
 * not Agetor's.
 *
 * Pure and side-effect-free at import time so every function is trivially
 * unit-testable without spawning anything.
 */

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { launchedBy } from "./daemon-mode.ts";

/** Apple's SIP-protected Git shim: the only executable allowed to inherit AgetorGit's TCC grant. */
export const TRUSTED_MACOS_GIT_BIN = "/usr/bin/git";

/** Relative path inside a packaged app's Resources/app/bin or vendor/git-helper. */
export const GIT_HELPER_APP_SUFFIX = path.join(
  "AgetorGit.app",
  "Contents",
  "MacOS",
  "git-helper",
);

function packagedGitHelperPath(): string {
  return path.join(
    path.dirname(process.execPath),
    "..",
    "Resources",
    "app",
    "bin",
    GIT_HELPER_APP_SUFFIX,
  );
}

function devGitHelperPath(): string {
  return path.join(import.meta.dir, "..", "..", "vendor", "git-helper", GIT_HELPER_APP_SUFFIX);
}

/**
 * The installed app's helper bundle path. Allowed only by
 * `mayUseInstalledAppGitHelper` (login-item launch or explicit opt-in), so a
 * dev/worktree or test core cannot inherit the release app's TCC identity.
 */
export function installedAppGitHelperPath(): string {
  return path.join("/Applications/Agetor.app/Contents/Resources/app/bin", GIT_HELPER_APP_SUFFIX);
}

/**
 * Whether this process may borrow the installed app's helper bundle: only the
 * login-item background core (which is the installed app's host) or an explicit
 * `AGETOR_GIT_HELPER_USE_INSTALLED_APP=1` opt-in (the standalone CLI daemon).
 * A dev/worktree or test core resolves only its own packaged/vendor helper so
 * it cannot inherit the release app's TCC grant. Mirrors `mayUseInstalledAppNotifier`.
 */
export function mayUseInstalledAppGitHelper(env: NodeJS.ProcessEnv = process.env): boolean {
  return launchedBy(env) === "login-item" || env.AGETOR_GIT_HELPER_USE_INSTALLED_APP === "1";
}

function gitHelperCandidates(env: NodeJS.ProcessEnv): string[] {
  const candidates = [packagedGitHelperPath(), devGitHelperPath()];
  if (mayUseInstalledAppGitHelper(env)) candidates.push(installedAppGitHelperPath());
  return candidates;
}

/** Where the helper lives at runtime (packaged, dev vendor build, then installed app when allowed). */
export function bundledGitHelperPath(
  opts: { env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean } = {},
): string {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  return gitHelperCandidates(env).find((candidate) => exists(candidate)) ?? packagedGitHelperPath();
}

/**
 * Single source of truth for the Git helper path. Precedence:
 *   1. AGETOR_GIT_HELPER_BIN env override (tests + power users).
 *   2. The bundled helper (packaged path, else the dev vendor path).
 */
export function resolveGitHelperBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGETOR_GIT_HELPER_BIN || bundledGitHelperPath({ env });
}

/**
 * True when the resolved Git helper is present on disk. Like disclaimAvailable
 * (disclaim.ts), do not auto-discover the built helper under `bun test`: a
 * test run must not spawn the real helper unless it opts in through the
 * AGETOR_GIT_HELPER_BIN override.
 */
export function gitHelperAvailable(
  env: NodeJS.ProcessEnv = process.env,
  exists: (p: string) => boolean = existsSync,
): boolean {
  const override = env.AGETOR_GIT_HELPER_BIN;
  if (override) return exists(override);
  if (env.NODE_ENV === "test") return false;
  return gitHelperCandidates(env).some((candidate) => exists(candidate));
}

/** Whether a resolved executable is named `git`. */
export function isGitExecutable(resolvedPath: string): boolean {
  return path.basename(resolvedPath) === "git";
}

/**
 * Whether a resolved executable is the trusted Apple Git binary allowed to
 * inherit AgetorGit.app's TCC grant. A different executable merely named `git`
 * planted earlier on PATH must stay on the direct disclaim path (its own TCC
 * identity), never receive the helper's Files & Folders permissions.
 */
export function isTrustedGitExecutable(resolvedPath: string): boolean {
  if (!isGitExecutable(resolvedPath)) return false;
  if (resolvedPath === TRUSTED_MACOS_GIT_BIN) return true;
  try {
    return realpathSync(resolvedPath) === realpathSync(TRUSTED_MACOS_GIT_BIN);
  } catch {
    return false;
  }
}

/** The `.app` bundle path for the resolved helper, or null when it isn't a bundle. */
export function resolveGitHelperApp(env: NodeJS.ProcessEnv = process.env): string | null {
  const exe = resolveGitHelperBin(env);
  if (!exe.endsWith(`${path.sep}${GIT_HELPER_APP_SUFFIX}`)) return null;
  // <app>/Contents/MacOS/git-helper -> <app>
  return path.dirname(path.dirname(path.dirname(exe)));
}
