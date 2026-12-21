// The only place an agent host is started (docs/plans/agent-host-claude-sdk.md §7.1 "Only one function
// starts a host", P3, P5, §3.1, §3.2, §3.5; `host-static.test.ts` and `launcher.test.ts` pin it).
//
// `launchHost`:
//  1. claims the per-task lock before its first await, and refuses when another launch for the task is
//     running or when a host of the task is alive or can't be told apart from alive (§3.2);
//  2. ends the leftovers of the task's dead hosts (§3.5) while still holding the lock, so a resume can
//     never run beside the old agent (§7.1 "at most one agent per conversation");
//  3. finds the host command (`resolveHostCommand`), which throws `HostCommandNotFoundError` before
//     anything is written or spawned, and on Windows copies the runtime (`prepareHostRuntime`, P5);
//     then works out the Claude options when they are given as a function, as the last step before 4;
//  4. writes `<dataDir>/hosts/<id>.launch` (0600, created exclusively and without following a link);
//     the random key lives only there and in the host's `.json`: never in argv, an environment
//     variable, a log or an error;
//  5. spawns the host through `coreSpawn`: detached, windows hidden, working directory in the data
//     folder (never the app folder, F20), environment scrubbed of Agetor's credentials;
//  6. waits up to 15 s for a `launched` or `fail` record. After that the host counts as unknown
//     (§3.2), never as failed: the caller keeps the run and the registry says when it is alive or dead.
//
// The agent is not started here: the host starts it, through the disclaim helper when the core uses it
// (`launch.disclaim` holds the resolved absolute path; the compiled CLI finds no helper, F29, and then
// `disclaim.on` is false).

import { randomBytes } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { link, open, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { BUILD_ID } from "../build-id.ts";
import { SCRUBBED_ENV_KEYS, childEnv, coreSpawn } from "../core-spawn.ts";
import { disclaimEnabled, resolveDisclaimBin } from "../disclaim.ts";
import { HostCommandNotFoundError, resolveHostCommand, type ResolveHostCommandOptions } from "./entry.ts";
import { forEachHostRecord } from "./log.ts";
import { scrubHostEnv } from "./host-env.ts";
import { ensureHostsDir, hostPaths, hostsDir, newHostId } from "./paths.ts";
import { type ProcessTable } from "./process-tree.ts";
import type { ClaudeLaunch, HostLaunch, HostMode, ProcId } from "./protocol.ts";
import { HostRuntimeCopyError, hostRuntimeDirName, pruneHostRuntimes, prepareHostRuntime, prepareHostScript, runtimeDiscriminator, type PruneResult, type RuntimeCopyFs } from "./runtime-copy.ts";
import { endHostLeftovers, findHostsOfTask, hostLiveness } from "./registry.ts";

export { HostCommandNotFoundError };

export type HostLaunchRefusal =
  /** Another launch for this task is running (or still ending the old agent's leftovers). */
  | "launch-in-progress"
  /** A host of this task is alive: use it, don't start a second agent for the conversation. */
  | "host-alive"
  /** A host of this task can't be told apart from alive (§3.2 "unknown"): keep retrying the connection instead. */
  | "host-unverified";

/** A second launch for a task with a launch in progress, or a live or unverified host, is refused. */
export class HostLaunchRefusedError extends Error {
  readonly reason: HostLaunchRefusal;
  /** The host that stands in the way, when there is one. */
  readonly hostId: string | null;
  constructor(reason: HostLaunchRefusal, hostId: string | null) {
    super(
      reason === "launch-in-progress"
        ? "another launch for this task is in progress"
        : `this task already has a host that is ${reason === "host-alive" ? "alive" : "not verified dead"}`,
    );
    this.name = "HostLaunchRefusedError";
    this.reason = reason;
    this.hostId = hostId;
  }
}

/** §3.2, §7.8: how long a launch waits for `launched` or `fail`; after it the host is unknown, not failed. */
export const LAUNCH_WAIT_MS = 15_000;
const LAUNCH_POLL_MS = 50;
const MODES: readonly HostMode[] = ["claude-sdk", "acp", "oneshot", "server"];

export interface LaunchHostOptions {
  dataDir: string;
  mode: HostMode;
  taskId: string | null;
  runId: string | null;
  /** The agent's command line. */
  argv: string[];
  /** The agent's working directory (the task's, not the host's). */
  cwd: string;
  /** The agent's whole environment: exactly this, and nothing else (§3.1 rule 8). Agetor's own tokens are removed. */
  env: Record<string, string | undefined>;
  /** The first prompt, its `queued_inputs` id, and whether the person typed it. */
  first?: { msg: string; text: string; typed?: boolean };
  /** Frozen launch options with a version; no secrets. */
  driver: unknown;
  acp?: HostLaunch["acp"];
  /**
   * As a function: asked once per launch, after every wait (an earlier host, the agent it left, the runtime copy) and right
   * before the host is started, so what it reads is not from before them. A refused launch does not ask. It runs under the
   * launch lock, which is this task's alone. What it throws ends the launch with nothing written or spawned.
   */
  claude?: ClaudeLaunch | (() => Promise<ClaudeLaunch>);
  /** `null`: the host never idles out. `claude-sdk` passes 30 s. */
  idleMs: number | null;

  // -- how the host itself is run (tests and special builds) -----------------------------------------------------
  /** An explicit command prefix for the host in place of discovery (`resolveHostCommand` step 1). */
  hostCommand?: readonly string[];
  /** Other inputs of `resolveHostCommand` (`execPath`, `mainPath`, `moduleDir`, `exists`). */
  hostCommandOptions?: Pick<ResolveHostCommandOptions, "execPath" | "mainPath" | "moduleDir" | "exists">;
  /** Extra environment for the host process itself (its own timers; `undefined` removes a key). */
  hostEnv?: Record<string, string | undefined>;
  /** The build id the Windows runtime copy is filed under. Default: the app's `BUILD_ID` ("dev" for a source run). */
  buildId?: string;
  platform?: NodeJS.Platform;
  launchWaitMs?: number;
  pollMs?: number;
  /** Seams. */
  table?: ProcessTable;
  spawn?: typeof coreSpawn;
}

export type LaunchHostOutcome =
  /** The agent is running: its identity. */
  | { outcome: "launched"; agent: ProcId }
  /** The agent never started (a `fail` record, or the host process ended before it could write one). */
  | { outcome: "failed"; message: string }
  /** 15 s passed with neither: the host may still be starting. Keep the run; the registry says when it is alive or dead. */
  | { outcome: "unknown" };

/** `pid` is the host process's, or null when nothing was spawned (the runtime copy failed). */
export type LaunchHostResult = { id: string; pid: number | null } & LaunchHostOutcome;

/** Tasks with a launch in progress. Claimed before the first await, released after §3.5 and the launch. */
const taskLocks = new Set<string>();

function validate(opts: LaunchHostOptions): void {
  if (!path.isAbsolute(opts.dataDir)) throw new TypeError("launchHost: dataDir must be an absolute path");
  if (!MODES.includes(opts.mode)) throw new TypeError(`launchHost: unknown host mode ${String(opts.mode)}`);
  if (opts.argv.length === 0 || !opts.argv.every((a) => typeof a === "string")) throw new TypeError("launchHost: the agent needs a command line");
  if (typeof opts.cwd !== "string" || opts.cwd === "") throw new TypeError("launchHost: the agent needs a working directory");
  if (opts.idleMs !== null && !(opts.idleMs > 0)) throw new TypeError("launchHost: idleMs is a positive number or null");
}

/** The agent's environment: the caller's, without values that are undefined and without Agetor's own credentials. */
function agentEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || SCRUBBED_ENV_KEYS.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Make sure `<dataDir>/hosts` is a real folder (a link planted there is refused), then create or tighten it. */
function prepareHostsDir(dataDir: string): void {
  try {
    const st = lstatSync(hostsDir(dataDir));
    if (!st.isDirectory()) throw new Error("the hosts folder is not a real directory");
    const uid = process.getuid?.();
    if (process.platform !== "win32" && uid !== undefined && st.uid !== uid) throw new Error("the hosts folder is not owned by this user");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  ensureHostsDir(dataDir);
}

/**
 * Write `<id>.launch`: new file only (a planted link or file at that name makes this fail), 0600. Exported for `security.test.ts`.
 *
 * The file appears whole or not at all: the launch is written to a temporary name no host scan matches, then hard-linked to
 * `<id>.launch` (a link never replaces a name that exists, and does not follow a link planted there). A scan that ran
 * while the file was half written would class it as a host of unknown task, and a zero-grace liveness check could
 * delete a sibling task's launch before its host read it.
 */
export async function writeLaunchFile(file: string, launch: HostLaunch): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  const fh = await open(tmp, flags, 0o600);
  try {
    try {
      await fh.writeFile(JSON.stringify(launch));
    } finally {
      await fh.close();
    }
    await link(tmp, file);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
}

async function removeLaunchFile(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch {
    /* the host read it and deleted it, or it was never written */
  }
}

/** The first of `launched` or `fail` in the log, null when there is neither (yet). */
function readOutcome(logPath: string): LaunchHostOutcome | null {
  const stop = new Error("found");
  let found: LaunchHostOutcome | null = null;
  try {
    forEachHostRecord(logPath, (rec) => {
      if (rec.k === "launched") found = { outcome: "launched", agent: rec.agent };
      else if (rec.k === "fail") found = { outcome: "failed", message: rec.message };
      if (found) throw stop; // the record is near the start of the log: don't read the rest
    });
  } catch (e) {
    if (e !== stop) return null; // no log yet, or not readable yet
  }
  return found;
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Start a host for one agent. Resolves with what was seen within `launchWaitMs` (15 s):
 * `launched` (with the agent's identity), `failed` (a `fail` record, the host ended without one, or the Windows runtime copy failed before anything was spawned) or
 * `unknown`. Rejects, before anything is spawned, with `HostLaunchRefusedError` when the task already
 * has a launch in progress or a live or unverified host, and with `HostCommandNotFoundError` when
 * there is no host program to run; it also rejects when the runtime copy or the spawn fails (the
 * `.launch` file is removed first).
 */
export async function launchHost(opts: LaunchHostOptions): Promise<LaunchHostResult> {
  // Claimed before the first await (CLAUDE.md "Claims are taken before the first await").
  const lockKey = opts.taskId;
  if (lockKey !== null) {
    if (taskLocks.has(lockKey)) throw new HostLaunchRefusedError("launch-in-progress", null);
    taskLocks.add(lockKey);
  }
  try {
    validate(opts);
    const id = newHostId();
    // A missing host program is found before anything is written or ended.
    const command = resolveHostCommand({
      dataDir: opts.dataDir,
      id,
      override: opts.hostCommand,
      ...opts.hostCommandOptions,
    });

    if (lockKey !== null) await refuseOrEndLeftovers(opts, lockKey);

    const argv = [...command.argv];
    if (command.copyRuntime) {
      try {
        // The returned path is used as it is: its folder name carries a discriminator beyond the build id.
        argv[0] = await prepareHostRuntime({ dataDir: opts.dataDir, runtimePath: argv[0]!, buildId: opts.buildId ?? BUILD_ID, platform: opts.platform });
        // The bundled script is copied beside the copied runtime: nothing the host runs stays open in the app folder (Q8).
        if (command.source === "bundled") argv[1] = await prepareHostScript({ runtimeCopy: argv[0], scriptPath: argv[1]!, platform: opts.platform });
      } catch (e) {
        if (!(e instanceof HostRuntimeCopyError)) throw e;
        // Nothing was written or spawned: the launch fails with the copy's own message (what to check).
        return { id, pid: null, outcome: "failed", message: e.message };
      }
    }

    const claude = typeof opts.claude === "function" ? await opts.claude() : opts.claude;

    const disclaimOn = disclaimEnabled();
    const launch: HostLaunch = {
      v: 1,
      id,
      key: randomBytes(32).toString("hex"),
      mode: opts.mode,
      taskId: opts.taskId,
      runId: opts.runId,
      argv: opts.argv,
      cwd: opts.cwd,
      env: agentEnv(opts.env),
      disclaim: { on: disclaimOn, bin: disclaimOn ? path.resolve(resolveDisclaimBin()) : null },
      ...(opts.first ? { first: opts.first } : {}),
      driver: opts.driver,
      ...(opts.acp ? { acp: opts.acp } : {}),
      ...(claude ? { claude } : {}),
      idleMs: opts.idleMs,
    };
    const paths = hostPaths(opts.dataDir, id);
    prepareHostsDir(opts.dataDir);
    await writeLaunchFile(paths.launch, launch);

    let child: ReturnType<typeof coreSpawn>;
    try {
      child = (opts.spawn ?? coreSpawn)(argv, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
        windowsHide: true,
        cwd: opts.dataDir, // the data folder, never the app folder (F20)
        env: scrubHostEnv(childEnv(opts.hostEnv)),
      });
    } catch (e) {
      await removeLaunchFile(paths.launch);
      throw e;
    }
    child.unref();
    let exitCode: number | null | undefined;
    void child.exited.then(
      (code) => {
        exitCode = code;
      },
      () => {
        exitCode = null;
      },
    );

    const deadline = Date.now() + (opts.launchWaitMs ?? LAUNCH_WAIT_MS);
    const poll = opts.pollMs ?? LAUNCH_POLL_MS;
    for (;;) {
      const outcome = readOutcome(paths.log);
      if (outcome) {
        if (outcome.outcome === "failed") await removeLaunchFile(paths.launch);
        return { id, pid: child.pid, ...outcome };
      }
      if (exitCode !== undefined) {
        // The host process is gone and its log has neither record: it never started the agent.
        await removeLaunchFile(paths.launch);
        const how = exitCode === null ? "was lost" : `exited with code ${exitCode}`;
        return { id, pid: child.pid, outcome: "failed", message: `the agent host ${how} before it started the agent` };
      }
      if (Date.now() >= deadline) return { id, pid: child.pid, outcome: "unknown" };
      await sleepMs(Math.min(poll, Math.max(1, deadline - Date.now())));
    }
  } finally {
    if (lockKey !== null) taskLocks.delete(lockKey);
  }
}

/**
 * §3.2 and §3.5 under the lock: refuse when a host of the task is alive or unverified; end the leftovers of its dead ones.
 *
 * A host whose task can't be told yet (`ambiguous`) is most often a SIBLING task's host that is starting: between
 * deleting its `.launch` and writing its `.json` (a few hundred milliseconds, longer under load) its log is fresh and
 * its process is alive. Refusing on it made simultaneous starts fail (T33 F-C), so the launch waits for the question to
 * answer itself (the state file appears and names its task, or the process goes), for at most `launchWaitMs`. Only a
 * host that is still unreadable after that, with a process alive, refuses the launch.
 */
async function refuseOrEndLeftovers(opts: LaunchHostOptions, taskId: string): Promise<void> {
  const deadline = Date.now() + (opts.launchWaitMs ?? LAUNCH_WAIT_MS);
  const poll = opts.pollMs ?? LAUNCH_POLL_MS;
  for (;;) {
    const hosts = await findHostsOfTask(opts.dataDir, taskId);
    const dead: string[] = [];
    for (const hostId of hosts.owned) {
      const live = await hostLiveness(opts.dataDir, hostId, { table: opts.table });
      if (live.kind === "alive") throw new HostLaunchRefusedError("host-alive", hostId);
      if (live.kind === "unknown") throw new HostLaunchRefusedError("host-unverified", hostId);
      dead.push(hostId);
    }
    // The process list is decisive for an ambiguous host, so the 30 s "starting" wait of §3.2 is not applied.
    let undecided: string | null = null;
    for (const hostId of hosts.ambiguous) {
      const live = await hostLiveness(opts.dataDir, hostId, { table: opts.table, startingGraceMs: 0 });
      if (live.kind !== "dead") {
        undecided = hostId;
        break;
      }
    }
    if (undecided === null) {
      for (const hostId of dead) await endHostLeftovers(opts.dataDir, hostId, { table: opts.table });
      return;
    }
    if (Date.now() >= deadline) throw new HostLaunchRefusedError("host-unverified", undecided);
    await sleepMs(Math.min(poll, Math.max(1, deadline - Date.now())));
  }
}

export interface PruneStaleHostRuntimesOptions {
  dataDir: string;
  /** Same meaning as in `LaunchHostOptions`: they decide which runtime copy this core would launch from. */
  hostCommand?: readonly string[];
  hostCommandOptions?: LaunchHostOptions["hostCommandOptions"];
  buildId?: string;
  platform?: NodeJS.Platform;
  fs?: RuntimeCopyFs;
}

/**
 * At boot, after the hosts are reconciled: delete the Windows runtime copies (`<dataDir>/host-runtime/<build>-<runtime>/`)
 * this core would not launch from. The copy of this build and runtime stays. A copy a live host still runs from is an open
 * file Windows cannot delete, so it stays too (`pruneHostRuntimes` reports it as kept and it is tried again at the next
 * boot); nothing here signals or looks for a process. Answers `null`, removing nothing, when this core's own copy cannot be
 * named (no host program found, an override command that is not copied, a runtime that cannot be read) and off Windows.
 * Asynchronous throughout and never rejects: boot does not wait for it.
 */
export async function pruneStaleHostRuntimes(opts: PruneStaleHostRuntimesOptions): Promise<PruneResult | null> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return null;
  try {
    const command = resolveHostCommand({ dataDir: opts.dataDir, id: "prune", override: opts.hostCommand, ...opts.hostCommandOptions });
    if (!command.copyRuntime) return null;
    const source = await (opts.fs?.stat ?? stat)(command.argv[0]!);
    const keep = hostRuntimeDirName(opts.buildId ?? BUILD_ID, runtimeDiscriminator(source));
    return await pruneHostRuntimes(opts.dataDir, keep, { platform, ...(opts.fs ? { fs: opts.fs } : {}) });
  } catch {
    return null;
  }
}
