/**
 * Resolver for AgetorGit.app — our signed third-party helper bundle that stays
 * the TCC-responsible parent of `git` (native/git-helper/, built by
 * scripts/build-git-helper.ts).
 *
 * macOS TCC never prompts on behalf of an Apple platform binary such as
 * /usr/bin/git; a disclaimed `/usr/bin/git` is silently denied on a removable
 * volume. A third-party signed app bundle with usage descriptions can show
 * the one-time prompt and remember the grant under Privacy & Security ->
 * Files & Folders. coreSpawn therefore wraps `git` spawns through this helper
 * while permission isolation is on: `disclaim AgetorGit git ...`. The helper
 * forks Git, waits, and forwards signals, so Git runs under the helper's TCC
 * identity — not Agetor's.
 *
 * Pure and side-effect-free at import time so every function is trivially
 * unit-testable without spawning anything.
 */

import { existsSync } from "node:fs";
import path from "node:path";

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
 * A standalone CLI daemon (`agetor __daemon`) runs from `~/.local/bin/agetor`,
 * not from inside Agetor.app, but can still use the installed app's signed
 * helper so its git calls share the same TCC grant as the desktop app.
 */
export function installedAppGitHelperPath(): string {
  return path.join("/Applications/Agetor.app/Contents/Resources/app/bin", GIT_HELPER_APP_SUFFIX);
}

/** Where the helper lives at runtime (packaged, dev vendor build, then installed app). */
export function bundledGitHelperPath(exists: (p: string) => boolean = existsSync): string {
  for (const candidate of [packagedGitHelperPath(), devGitHelperPath(), installedAppGitHelperPath()]) {
    if (exists(candidate)) return candidate;
  }
  return packagedGitHelperPath();
}

/**
 * Single source of truth for the Git helper path. Precedence:
 *   1. AGETOR_GIT_HELPER_BIN env override (tests + power users).
 *   2. The bundled helper (packaged path, else the dev vendor path).
 */
export function resolveGitHelperBin(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGETOR_GIT_HELPER_BIN || bundledGitHelperPath();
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
  return (
    exists(packagedGitHelperPath()) ||
    exists(devGitHelperPath()) ||
    exists(installedAppGitHelperPath())
  );
}

/** Whether a resolved executable is the `git` binary (the one wrapped by the helper). */
export function isGitExecutable(resolvedPath: string): boolean {
  return path.basename(resolvedPath) === "git";
}

/** The `.app` bundle path for the resolved helper, or null when it isn't a bundle. */
export function resolveGitHelperApp(env: NodeJS.ProcessEnv = process.env): string | null {
  const exe = resolveGitHelperBin(env);
  if (!exe.endsWith(`${path.sep}${GIT_HELPER_APP_SUFFIX}`)) return null;
  // <app>/Contents/MacOS/git-helper -> <app>
  return path.dirname(path.dirname(path.dirname(exe)));
}
