// Resolver + gating for the "disclaim" helper (native/disclaim/disclaim.c,
// built by scripts/build-disclaim.ts into vendor/disclaim/disclaim). See
// docs/plans/stop-agetor-tcc-appdata-spam.md for the full design: macOS's
// TCC attributes a spawned child's data-access prompts to whichever
// ancestor is the "responsible process" — by default, whoever spawned it.
// Agetor spawns agent hosts, which run claude/codex/cursor/gemini, so every one
// of those descendants inherits Agetor's responsibility, and a prompt like
// "Agetor would like to access data from other apps" never persists a grant
// (the responsible identity, Agetor, differs from the accessing binary).
// Running a child through `disclaim <cmd> [args...]` marks it responsible
// for itself instead, so any resulting prompt names the real accessor and
// its grant persists normally. This module only resolves the helper's path
// and decides whether to use it. Spawn sites do not call `disclaimArgv`
// themselves: every core spawn goes through `coreSpawn` / `coreSpawnSync`
// (core-spawn.ts), which is the only caller (docs/plans/master-token-agent-read.md,
// P2/P3).
//
// The on/off switch lives in MEMORY, not in SQLite (P4). It used to be read
// from the `preferences` table on every spawn, which meant anything able to
// write that row (an agent through the API, or the sqlite file itself) could
// turn the protection off between two spawns. Now the launch-time reader
// (disclaim-switch.ts) decides the value once and calls `setDisclaimSwitch`;
// this module deliberately does not import db.ts, so core-spawn.ts stays
// importable without opening the database.

import { existsSync } from "node:fs";
import path from "node:path";
import { launchedBy } from "./daemon-mode.ts";

/** Preference key the switch is persisted under (by disclaim-switch.ts and the
 *  Settings UI). Exported so every writer references the same string rather
 *  than duplicating the literal. */
export const DISCLAIM_PREF_KEY = "disclaimSpawnedAgents";

/** True for the one stored value that means "off". Anything else — unset,
 *  corrupt, "true" — reads as on (fail-open toward protection). */
export function isDisclaimOffValue(v: string | null | undefined): boolean {
  return v === "false";
}

/** In-memory switch, default ON. See the header comment for why it is not read
 *  from the DB on each call. */
let disclaimSwitchOn = true;

export function getDisclaimSwitch(): boolean {
  return disclaimSwitchOn;
}

export function setDisclaimSwitch(on: boolean): void {
  disclaimSwitchOn = on;
}

/**
 * The installed app's signed disclaim helper path. The fallback is gated by
 * `mayUseInstalledAppDisclaim` (login-item launch or explicit opt-in), used
 * by the compiled standalone CLI daemon but never a source/dev core.
 */
export function installedAppDisclaimPath(): string {
  return "/Applications/Agetor.app/Contents/Resources/app/bin/disclaim";
}

export function mayUseInstalledAppDisclaim(env: NodeJS.ProcessEnv = process.env): boolean {
  return launchedBy(env) === "login-item" || env.AGETOR_DISCLAIM_USE_INSTALLED_APP === "1";
}

/**
 * Where the bundled disclaim helper lives at runtime:
 *   - packaged: <bun>/../Resources/app/bin/disclaim (inside the .app)
 *   - dev:     <repo>/vendor/disclaim/disclaim
 *   - installed: /Applications/Agetor.app/Contents/Resources/app/bin/disclaim
 * The installed app fallback is allowed only for the installed app's
 * background host (`AGETOR_LAUNCHED_BY=login-item`) or an explicit
 * `AGETOR_DISCLAIM_USE_INSTALLED_APP=1` opt-in, mirroring the notifier so a
 * dev/worktree core does not borrow the release bundle's TCC identity. The
 * first match wins; if none exists we still return the packaged path so
 * callers get a deterministic, debuggable error.
 */
export function bundledDisclaimPath(
  opts: { env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean } = {},
): string {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const packaged = path.join(
    path.dirname(process.execPath),
    "..",
    "Resources",
    "app",
    "bin",
    "disclaim",
  );
  const candidates = [packaged, path.join(process.cwd(), "vendor", "disclaim", "disclaim")];
  if (mayUseInstalledAppDisclaim(env)) candidates.push(installedAppDisclaimPath());
  return candidates.find((p) => exists(p)) ?? packaged;
}

export function bundledDisclaimPathExists(env: NodeJS.ProcessEnv = process.env): boolean {
  return existsSync(bundledDisclaimPath({ env }));
}

/**
 * Single source of truth for the disclaim binary path. Precedence:
 *   1. AGETOR_DISCLAIM_BIN env override (tests + power users).
 *   2. The bundled helper (packaged path, else dev fallback).
 */
export function resolveDisclaimBin(): string {
  return process.env.AGETOR_DISCLAIM_BIN || bundledDisclaimPath();
}

/** True when the resolved disclaim binary is actually present on disk. */
export function disclaimAvailable(): boolean {
  const override = process.env.AGETOR_DISCLAIM_BIN;
  if (override) return existsSync(override);
  // Don't auto-discover the built helper under `bun test`: a test run must not
  // spawn `disclaim` as a side effect (Gatekeeper cold-exec timing flakes, a
  // stray disclaimed process). Tests that exercise the wrap opt in via the
  // AGETOR_DISCLAIM_BIN override (the branch above). Production/dev discovery is unaffected.
  if (process.env.NODE_ENV === "test") return false;
  return bundledDisclaimPathExists(process.env);
}

/**
 * Pure decision function — kept separate from disclaimEnabled() so the truth
 * table is unit-testable without touching process.platform / the switch /
 * the filesystem.
 */
export function computeDisclaimEnabled(opts: {
  platform: NodeJS.Platform;
  switchOn: boolean;
  available: boolean;
}): boolean {
  return opts.platform === "darwin" && opts.switchOn && opts.available;
}

/**
 * Whether core spawns should be run through the disclaim helper right now:
 * darwin && in-memory switch && helper present. The switch defaults ON, so a
 * non-darwin host or a missing helper binary resolve safely without throwing.
 */
export function disclaimEnabled(): boolean {
  return computeDisclaimEnabled({
    platform: process.platform,
    switchOn: disclaimSwitchOn,
    available: disclaimAvailable(),
  });
}

/**
 * Wrap a command argv with the disclaim helper when enabled, else return it
 * unchanged. Only core-spawn.ts (and tests) call this: it prepends the helper
 * but does NOT resolve `argv[0]`, and the helper exec-resolves bare names
 * itself, so a missing binary would exit 127 instead of throwing ENOENT the
 * way `Bun.spawn` does. `coreSpawn` resolves first; do not call this directly
 * from a spawn site.
 */
export function disclaimArgv(argv: string[]): string[] {
  if (!disclaimEnabled()) return argv;
  return [resolveDisclaimBin(), ...argv];
}
