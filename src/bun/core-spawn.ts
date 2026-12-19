// The single spawn wrapper for every process the core launches
// (docs/plans/master-token-agent-read.md, §3 "Spawn wrapper", P2/P3).
//
// Why one wrapper. macOS TCC attributes a child's protected-data prompts to
// its "responsible process" — whoever spawned it, unless the spawn is routed
// through the disclaim helper (disclaim.ts). If only agent processes were
// disclaimed, a program an agent can plant (a repo-configured
// `core.fsmonitor`, a git/ssh config `Match exec`, a binary earlier on PATH)
// would still run with Agetor's TCC identity. So every non-exempt core spawn
// goes through `coreSpawn` / `coreSpawnSync`; the exemptions are marked
// `// spawn-exempt(<category>): <reason>` at the call site and pinned by a
// static test. Call sites must not call `disclaimArgv` themselves — this is
// the only place that wraps, so nothing is wrapped twice.
//
// What the wrapper guarantees:
//   1. The child's env is ALWAYS explicit, built from the live `process.env`
//      (never Bun's startup snapshot) and scrubbed of `SCRUBBED_ENV_KEYS`, so
//      the master API token cannot reach any child, whatever the caller forgot.
//   2. When disclaiming, `argv[0]` is resolved BEFORE the helper runs. The
//      helper does `posix_spawnp` and on failure prints `disclaim: exec … failed`
//      and exits 127 (native/disclaim/disclaim.c); callers instead rely on
//      `Bun.spawn` throwing a synchronous ENOENT for "binary not installed",
//      so an unresolved target (or missing cwd) throws that same error —
//      never an undisclaimed fall-through spawn.
//   3. When disclaim is off, unavailable or non-darwin, it is a plain
//      `Bun.spawn` / `spawnSync` with the scrubbed env.
//   4. A `git` target on macOS is wrapped through AgetorGit.app only when that
//      helper is available AND the caller has app Git-helper authority
//      (`git-helper.ts`, docs/architecture/security.md): TCC never prompts for
//      Apple's platform `/usr/bin/git`, so the signed third-party app bundle
//      becomes responsible for itself and forks git under its own identity.
//      Git hooks stay isolated from Agetor's TCC grants. The grant is opt-in
//      (default-denied): an explicit `{gitHelper:true}` policy, or an app
//      route's request-scoped authority from `wrapHandler`.

import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { disclaimEnabled, resolveDisclaimBin } from "./disclaim.ts";
import { gitHelperAvailable, isTrustedGitExecutable, resolveGitHelperBin } from "./git-helper.ts";
import { directWindowsArgv, resolveCmdShim } from "./windows-command.ts";

/** Env vars no child process may inherit. The API token is the core's master
 *  credential; a child (an agent, a probe, a git hook) that could read it
 *  could drive the whole API. */
export const SCRUBBED_ENV_KEYS: readonly string[] = ["AGETOR_API_TOKEN"];

/**
 * Request-scoped Git-helper authority. `wrapHandler` runs a route handler with
 * `true` only for the `app` caller (master token) and `false` for CLI, device,
 * step and public callers. Git spawns inside app-initiated work inherit it
 * across awaits; any spawn outside such a scope (dev/test direct calls,
 * background work started from a non-app request) defaults to false. An
 * explicit `policy.gitHelper` on `coreSpawn` overrides this context.
 */
const gitHelperAuthority = new AsyncLocalStorage<boolean>();

export function withGitHelperAuthority<T>(app: boolean, fn: () => T): T {
  return gitHelperAuthority.run(app, fn);
}

export function currentGitHelperAuthority(): boolean {
  return gitHelperAuthority.getStore() === true;
}

function allowsGitHelper(policy: { gitHelper?: boolean }): boolean {
  return policy.gitHelper ?? currentGitHelperAuthority();
}

/**
 * Environment for a spawned child: a NEW plain object holding `base` (the live
 * `process.env` by default) overlaid with `extra`, minus `SCRUBBED_ENV_KEYS`.
 * An `undefined` value in `extra` deletes the key. Never mutates `base`.
 *
 * It must be the LIVE `process.env`: `Bun.spawn` without an `env` option hands
 * the child the env snapshot Bun captured at process start, so the PATH that
 * `rehydratePath()` builds at boot never reached children when Agetor was
 * launched from Finder (launchd's minimal `/usr/bin:/bin`).
 */
export function childEnv(
  extra?: Record<string, string | undefined>,
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  for (const key of SCRUBBED_ENV_KEYS) delete env[key];
  return env;
}

/** PATH `Bun.spawn` falls back to when the child env has none (measured: an
 *  empty env still finds `/bin/ls`). Mirrored so resolution agrees with it. */
const BUN_DEFAULT_PATH = process.platform === "win32"
  ? "C:\\Windows\\System32;C:\\Windows"
  : "/usr/local/bin:/usr/bin:/bin";

/** Whether `file` names a path rather than a bare command. Windows accepts
 *  both separators, including a drive-relative `C:foo`. */
function hasPathSeparator(file: string): boolean {
  return file.includes("/") || file.includes("\\");
}

/**
 * Resolve `file` to an absolute path the way `Bun.spawn` would, or `null` when
 * it does not resolve to an executable regular file.
 *
 *  - contains a `/`: absolute as-is, relative against `cwd` (the child's cwd)
 *  - bare name: searched on the CHILD env's PATH (not the core's)
 */
function resolveExecutable(
  file: string,
  env: Record<string, string | undefined>,
  cwd: string | undefined,
): string | null {
  if (hasPathSeparator(file)) {
    const abs = path.isAbsolute(file) ? file : path.resolve(cwd ?? process.cwd(), file);
    try {
      if (!statSync(abs).isFile()) return null;
      accessSync(abs, constants.X_OK);
      return abs;
    } catch {
      return null;
    }
  }
  const found = Bun.which(file, { PATH: env.PATH ?? BUN_DEFAULT_PATH, cwd });
  return found || null;
}

/**
 * Why a cwd can't be used, or null when it can (or when its state can't be
 * told from the core — EPERM/EACCES on a TCC-protected folder: the child is
 * still disclaimed and the kernel gives the real answer when it chdirs).
 */
function cwdProblem(cwd: string | undefined): "ENOENT" | null {
  if (cwd === undefined) return null;
  try {
    return statSync(cwd).isDirectory() ? null : "ENOENT";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "ENOENT" : null;
  }
}

type SpawnErrorCode = "ENOENT" | "EACCES";

/** Why `file` would not exec, mirroring Bun's own answer: a name that isn't
 *  found → ENOENT; an existing path that isn't an executable file → EACCES. */
function unresolvedCode(file: string, cwd: string | undefined): SpawnErrorCode {
  if (!hasPathSeparator(file)) return "ENOENT";
  const abs = path.isAbsolute(file) ? file : path.resolve(cwd ?? process.cwd(), file);
  try {
    statSync(abs);
    return "EACCES";
  } catch {
    return "ENOENT";
  }
}

const ERRNO: Record<SpawnErrorCode, number> = { ENOENT: -2, EACCES: -13 };

/**
 * The error a plain `Bun.spawn` / `spawnSync` raises for the same failure, so
 * "binary not installed" handling keeps working: same `code`, `errno`,
 * `syscall` and `path`, and the same message shapes Bun uses.
 */
function spawnError(
  file: string,
  code: SpawnErrorCode,
  cause: "exec" | "cwd",
  mode: "async" | "sync",
): NodeJS.ErrnoException {
  const pathMiss = cause === "exec" && code === "ENOENT" && !hasPathSeparator(file);
  const message = pathMiss
    ? `Executable not found in $PATH: "${file}"`
    : `${code}: ${code === "ENOENT" ? "no such file or directory" : "permission denied"}, posix_spawn '${file}'`;
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  err.errno = ERRNO[code];
  // Bun.spawn's PATH miss carries no `syscall`; spawnSync always names itself.
  if (mode === "sync") err.syscall = `spawnSync ${file}`;
  else if (!pathMiss) err.syscall = "posix_spawn";
  err.path = file;
  return err;
}

/** The command name each agent CLI is installed under. */
const AGENT_CLI_NAMES = new Set(["claude", "codex", "cursor-agent", "gemini", "fx", "agy", "opencode", "copilot", "rovo"]);

/**
 * Where a test's own stand-ins live: this process's temp folder, read when the CLI is started (N44: `/tmp` as a whole is
 * not it, other programs write there), and this repository's sources.
 */
function stubRoots(): string[] {
  const tmp = tmpdir();
  let real = tmp;
  try {
    real = realpathSync(tmp);
  } catch {
    /* no temp folder yet: the spelling is all there is */
  }
  return [tmp, real, path.resolve(import.meta.dir, ".."), path.resolve(import.meta.dir, "../../e2e")];
}

/**
 * The test guard (`src/test-preload.ts` and the e2e backend set `AGETOR_TEST_NO_REAL_AGENTS`): an agent CLI that is not a
 * test's own stand-in is never run. The CLIs on a developer's machine are signed in, and a test that unpins a binary or
 * names it bare would otherwise reach one. Every spawn passes through here, however the path was found.
 */
function refusedAgentCli(file: string, env: Record<string, string | undefined>, cwd: string | undefined): boolean {
  if (process.env.AGETOR_TEST_NO_REAL_AGENTS !== "1") return false;
  const resolved = resolveExecutable(file, env, cwd);
  if (!resolved) return false;
  if (!AGENT_CLI_NAMES.has(path.basename(resolved).replace(/\.(exe|cmd|bat)$/i, ""))) return false;
  return !stubRoots().some((root) => !path.relative(root, resolved).startsWith("..") && !path.isAbsolute(path.relative(root, resolved)));
}

type SpawnOpts = Parameters<typeof Bun.spawn>[1];

/**
 * Build the argv handed to the disclaim helper for an already-resolved target.
 * Apple's `/usr/bin/git` is routed through AgetorGit.app when that third-party
 * helper is available: macOS TCC refuses to prompt for platform binaries, so
 * a directly disclaimed git is silently denied on removable volumes. The
 * helper becomes TCC-responsible for itself (disclaim) and forks git as its
 * child, allowing the one-time prompt and keeping git's hooks under the
 * helper's identity instead of Agetor's. A different executable merely named
 * `git` (e.g. planted earlier on PATH) never receives the helper's grant and
 * stays on the direct disclaim form, as does everything else. Pure and
 * exported so the wrapping contract is unit-testable on every platform.
 */
export function disclaimedArgvFor(
  resolved: string,
  rest: readonly string[],
  opts?: { disclaimBin?: string; gitHelper?: string | null; allowGitHelper?: boolean },
): string[] {
  const disclaimBin = opts?.disclaimBin ?? resolveDisclaimBin();
  const gitHelper =
    opts?.allowGitHelper !== false && isTrustedGitExecutable(resolved)
      ? opts && "gitHelper" in opts
        ? opts.gitHelper
        : gitHelperAvailable()
          ? resolveGitHelperBin()
          : null
      : null;
  return gitHelper
    ? [disclaimBin, gitHelper, resolved, ...rest]
    : [disclaimBin, resolved, ...rest];
}

/**
 * Put a helper-wrapped spawn in its own process group and make its `kill`
 * stop the whole group. The tracked PID is the AgetorGit helper; Git is its
 * child, so a hard stop (SIGKILL) of only the helper would otherwise orphan
 * Git and leave it holding pipes / running repository I/O. Group signals
 * reach both helper and Git (and any hook/filter they started) for every
 * `proc.kill(...)`, matching the direct-disclaim case where the tracked PID
 * was Git itself.
 */
function withGitProcessGroup(proc: ReturnType<typeof Bun.spawn>): ReturnType<typeof Bun.spawn> {
  const originalKill = proc.kill.bind(proc);
  proc.kill = (signal?: NodeJS.Signals | number) => {
    if (typeof proc.pid === "number" && proc.pid > 0) {
      try {
        process.kill(-proc.pid, (signal ?? "SIGTERM") as NodeJS.Signals);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return;
      }
    }
    try {
      originalKill(signal);
    } catch {
      // already gone
    }
  };
  return proc;
}

/**
 * Spawn `argv` with the scrubbed live env, through the disclaim helper when
 * that is enabled.
 *
 * While disclaiming, nothing is ever spawned undisclaimed: when the target
 * does not resolve (or the cwd does not exist) this THROWS the error a plain
 * `Bun.spawn` would have thrown — `code` ENOENT/EACCES, `errno`, `syscall`,
 * `path` — instead of handing the helper a command it would fail on (exit
 * 127, blaming the wrong thing) or falling through to an undisclaimed spawn
 * (a binary planted between the check and the call would then run with
 * Agetor's identity).
 */
export function coreSpawn(
  argv: string[],
  opts: SpawnOpts = {},
  policy: { gitHelper?: boolean } = {},
): ReturnType<typeof Bun.spawn> {
  const env = childEnv(undefined, opts.env ?? process.env);
  const options = { ...opts, env } as NonNullable<SpawnOpts>;
  // Windows npm/bun CLIs are `.cmd` shims. Run the executable behind the shim
  // so an argument with `"`/`%`/`&` never reaches cmd.exe parsing (and never
  // trips Bun's .cmd metacharacter guard).
  const command = directWindowsArgv(argv);
  // Asked about what was named and about what runs: a `.cmd` shim's own name is the agent's, its interpreter's is not (S76).
  const refused = [argv[0], command[0]].find((f) => f !== undefined && refusedAgentCli(f, env, opts.cwd));
  if (refused !== undefined) throw spawnError(refused, "ENOENT", "exec", "async");
  if (disclaimEnabled() && command.length > 0) {
    const file = command[0]!;
    if (cwdProblem(opts.cwd)) throw spawnError(file, "ENOENT", "cwd", "async");
    const resolved = resolveExecutable(file, env, opts.cwd);
    if (!resolved) throw spawnError(file, unresolvedCode(file, opts.cwd), "exec", "async");
    const wrapped = disclaimedArgvFor(
      resolved,
      command.slice(1),
      { allowGitHelper: allowsGitHelper(policy) },
    );
    if (wrapped[1] !== resolved) {
      // AgetorGit helper: own process group so a forced stop reaps helper and Git together.
      return withGitProcessGroup(Bun.spawn(wrapped, { ...options, detached: true }));
    }
    return Bun.spawn(wrapped, options);
  }
  return Bun.spawn(command, options);
}

/**
 * Synchronous variant for the few callers that cannot be async (`login-path.ts`,
 * `git-provider.ts`). Same env and disclaim rules as `coreSpawn`; for a target
 * or cwd that does not resolve it returns what `spawnSync` returns for that
 * failure (it does not throw: `error` is set, `status`/`pid` undefined,
 * `output` null) without spawning anything.
 */
export function coreSpawnSync(
  file: string,
  args: string[],
  opts: SpawnSyncOptions = {},
  policy: { gitHelper?: boolean } = {},
): SpawnSyncReturns<string | Buffer> {
  const env = childEnv(undefined, (opts.env ?? process.env) as Record<string, string | undefined>);
  const options = { ...opts, env } as SpawnSyncOptions;
  const cwd = opts.cwd === undefined ? undefined : String(opts.cwd);
  const named = file;
  const shim = resolveCmdShim(file);
  if (shim) {
    file = shim[0]!;
    args = [...shim.slice(1), ...args];
  }
  const failed = (error: NodeJS.ErrnoException): SpawnSyncReturns<string | Buffer> => {
    (error as NodeJS.ErrnoException & { spawnargs?: string[] }).spawnargs = args;
    return {
      pid: undefined as unknown as number,
      output: null as unknown as Array<string | Buffer | null>,
      stdout: null as unknown as string | Buffer,
      stderr: null as unknown as string | Buffer,
      status: undefined as unknown as null,
      signal: null,
      error,
    };
  };
  // The refusal names the CLI that was refused: a `.cmd` shim's own name, not the interpreter it runs through (N53).
  const refused = [named, file].find((f) => refusedAgentCli(f, env, cwd));
  if (refused !== undefined) return failed(spawnError(refused, "ENOENT", "exec", "sync"));
  if (disclaimEnabled()) {
    if (cwdProblem(cwd)) return failed(spawnError(file, "ENOENT", "cwd", "sync"));
    const resolved = resolveExecutable(file, env, cwd);
    if (!resolved) return failed(spawnError(file, unresolvedCode(file, cwd), "exec", "sync"));
    const wrapped = disclaimedArgvFor(
      resolved,
      args,
      { allowGitHelper: allowsGitHelper(policy) },
    );
    return spawnSync(wrapped[0]!, wrapped.slice(1), options);
  }
  return spawnSync(file, args, options);
}
