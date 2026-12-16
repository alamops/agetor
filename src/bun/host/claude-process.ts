// The process side of `claude-sdk` mode (docs/plans/agent-host-claude-sdk.md §3.6, F30): the SDK's
// `spawnClaudeCodeProcess` hook, so the HOST starts `claude`, not the SDK. That makes three things the host's:
//
//   - the spawn goes through `coreSpawn` (the disclaim helper per `launch.disclaim`, the one spawn wrapper), with
//     an environment that is exactly `launch.env` (SDK `env` replaces the whole environment; the host's own
//     is never mixed in);
//   - `claude`'s stderr: the last 40 lines are kept and go into the `exit` or `fail` record;
//   - the identity of the process (`launched {agent}`, the id `process-tree.ts` reads), so the registry and the
//     leftovers logic can verify the pid before they signal it.
//
// It never passes `--bare` and never names a bundled `claude` binary: the SDK's JavaScript is all that ships.

import { EventEmitter } from "node:events";
import { PassThrough, Readable, Writable } from "node:stream";
import type { ReadableStream as NodeWebReadable } from "node:stream/web";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import { ENTRYPOINT_ENV_KEY, claudeLimits } from "../claude-sdk-options.ts";
import { coreSpawn } from "../core-spawn.ts";
import type { HostConfig } from "./host-config.ts";
import type { HostLog } from "./log.ts";
import { applyDisclaim, errText, readLines } from "./pipe-mode.ts";
import { endOwnChild, killOwnChild, readProcId, readProcIdRetry } from "./process-tree.ts";
import type { HostLaunch, ProcId } from "./protocol.ts";

/** A stderr line is cut to this many characters before it is kept. */
const MAX_STDERR_LINE_CHARS = 2000;

/** `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` (F33): the SDK's `session_state_changed` is the host's signal for a running turn. */
export const EMIT_SESSION_STATE_ENV = "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS";

/**
 * `CLAUDE_CODE_ARTIFACT=1`: Claude Code turns its Artifacts tools (the `claude-artifacts` MCP server: publish, read,
 * comment, resolve, ...) off by default under `claude -p` and the SDK (`artifact_tool_off (sdk_default_off)` in its
 * debug log) and on in the terminal. A task must have what the terminal has, so the host turns them on. Every other
 * gate still applies: the user's `enableArtifact: false` setting, their plan, their organization's policy and their
 * permission rules. A value the user's own environment gives (`0` included) is kept.
 */
export const ARTIFACT_ENV = "CLAUDE_CODE_ARTIFACT";

/**
 * The environment `claude` runs with: `launch.env`, minus the keys `ClaudeLaunch.unsetEnv` lists (the
 * `CLAUDE_CONFIG_DIR` rule, and the effort variable that would pin the effort), plus the variables the mode
 * needs. Never `process.env`, and never `CLAUDE_CODE_ENTRYPOINT`: Agetor does not set it.
 */
export function claudeAgentEnv(launch: HostLaunch): Record<string, string> {
  const env: Record<string, string> = { ...launch.env };
  for (const k of launch.claude?.unsetEnv ?? []) delete env[k];
  // The SDK sets "sdk-ts" only when the key is absent, so an inherited value would pass through: always dropped.
  delete env[ENTRYPOINT_ENV_KEY];
  env[EMIT_SESSION_STATE_ENV] = "1";
  if (env[ARTIFACT_ENV] === undefined || env[ARTIFACT_ENV].trim() === "") env[ARTIFACT_ENV] = "1";
  return env;
}

export interface ClaudeExit {
  code: number | null;
  signal: string | null;
}

export interface ClaudeProcessOptions {
  launch: HostLaunch;
  log: HostLog;
  config: Pick<HostConfig, "pipeDrainMs" | "termWaitMs" | "unverifiedWaitMs">;
  /** How many stderr lines to keep; default `claudeLimits.stderrTailLines`. */
  tailLines?: number;
  /** How the process identity is read (default: the system process table); a test makes it slow. */
  identify?: (pid: number) => ReturnType<typeof readProcIdRetry>;
}

export interface ClaudeProcess {
  /** The SDK's `spawnClaudeCodeProcess`. Starts `claude` once; a second call throws. */
  readonly spawn: (options: SpawnOptions) => SpawnedProcess;
  /** The last lines `claude` wrote to stderr. */
  stderrTail(): string[];
  /** Resolves when `claude` has exited and its stderr has drained (bounded by `pipeDrainMs`); null when it was never started. Never rejects. */
  readonly exited: Promise<ClaudeExit | null>;
  /** A `fail` record was written: the process could not be started or identified. */
  failed(): boolean;
  /** No process will be started (the SDK failed before it called `spawn`). Resolves `exited` with null. */
  abandon(): void;
  /** Has the process exited? */
  hasExited(): boolean;
  /** End the process and everything under it through the one verified path (`endVerified`), and wait for the exit. */
  endNow(): Promise<void>;
}

export function createClaudeProcess(opts: ClaudeProcessOptions): ClaudeProcess {
  const { launch, log, config } = opts;
  const tailMax = opts.tailLines ?? claudeLimits.stderrTailLines;
  const tail: string[] = [];
  let started = false;
  let failedFlag = false;
  let exitedFlag = false;
  let procId: ProcId | null = null;
  let ender: (() => Promise<void>) | null = null;
  let resolveExited!: (e: ClaudeExit | null) => void;
  const exited = new Promise<ClaudeExit | null>((r) => {
    resolveExited = r;
  });

  const fail = (message: string): void => {
    failedFlag = true;
    try {
      log.append({ k: "fail", message, ...(tail.length > 0 ? { stderr: [...tail] } : {}) });
    } catch {
      /* the log is gone: nothing more can be recorded */
    }
  };

  const spawn = (options: SpawnOptions): SpawnedProcess => {
    if (started) throw new Error("the claude process was already started once for this host");
    started = true;
    const problem = applyDisclaim(launch);
    if (problem) {
      fail(problem);
      resolveExited(null);
      throw new Error(problem);
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.env)) if (v !== undefined) env[k] = v;
    for (const k of launch.claude?.unsetEnv ?? []) delete env[k];

    log.append({ k: "starting" });
    let proc: ReturnType<typeof coreSpawn>;
    try {
      proc = coreSpawn([options.command, ...options.args], {
        cwd: options.cwd ?? launch.cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (e) {
      fail(`could not start the agent: ${errText(e)}`);
      resolveExited(null);
      throw e;
    }

    // The pid is in the log before the identity is read: a host killed meanwhile leaves an agent that `endHostLeftovers` can still find.
    try {
      log.append({ k: "spawned", pid: proc.pid, cmd: [options.command, ...options.args].join(" ") });
    } catch {
      /* the log is gone: nothing more can be recorded */
    }

    const events = new EventEmitter();
    let killed = false;

    const err = readLines(proc.stderr as ReadableStream<Uint8Array>, (line) => {
      if (line === "") return;
      tail.push(line.length > MAX_STDERR_LINE_CHARS ? `${line.slice(0, MAX_STDERR_LINE_CHARS)}…` : line);
      if (tail.length > tailMax) tail.shift();
    });

    // The agent's identity is written to the log before anything it says reaches the SDK, so a record that
    // came from its output can never precede `launched`.
    const stdout = new PassThrough();
    let launchedRecorded!: () => void;
    const launchedGate = new Promise<void>((r) => {
      launchedRecorded = r;
    });
    void (async () => {
      const found = await (opts.identify ?? ((pid) => readProcIdRetry(pid, undefined, 8, 50)))(proc.pid);
      if (found === "lookup-failed") {
        // Without its identity the agent could not be ended safely later; it is our own child, so end it now.
        killOwnChild(proc);
        fail("could not read the agent's process identity");
      } else {
        // `null`: it left before we looked. The records that follow tell the rest.
        procId = found ?? { pid: proc.pid, start: "", cmd: [options.command, ...options.args].join(" ") };
        try {
          log.append({ k: "launched", agent: procId, ...(launch.claude?.transcriptStart ? { transcriptStart: launch.claude.transcriptStart } : {}) });
        } catch {
          /* the log is gone */
        }
      }
      launchedRecorded();
    })();
    void launchedGate.then(() => {
      Readable.fromWeb(proc.stdout as unknown as NodeWebReadable).pipe(stdout);
    });

    const sink = proc.stdin as unknown as { write(d: Uint8Array | string): number; flush(): number | Promise<number>; end(): number | Promise<number> };
    const stdin = new Writable({
      write(chunk: Buffer, _enc, cb) {
        try {
          sink.write(chunk);
          void Promise.resolve(sink.flush()).catch(() => {});
          cb();
        } catch (e) {
          cb(e as Error);
        }
      },
      final(cb) {
        try {
          void Promise.resolve(sink.end()).catch(() => {});
          cb();
        } catch (e) {
          cb(e as Error);
        }
      },
    });

    // The only way this host ends `claude` (§7.1: a process is signalled in process-tree.ts alone): through
    // the verified path, with its descendants. Before the identity is known it is our own child, ended directly.
    const endChild = async (): Promise<void> => {
      if (exitedFlag) return;
      if (!procId) {
        killOwnChild(proc);
        return;
      }
      // Our own unreaped child cannot have had its pid reused, so refresh the command line (a program may
      // rewrite its title) and end it through the one verified path.
      const fresh = procId.start === "" ? null : await readProcId(procId.pid);
      const expected = fresh && fresh !== "lookup-failed" && fresh.start === procId.start ? fresh : procId;
      await endOwnChild(proc, expected, { termWaitMs: config.termWaitMs, unverifiedWaitMs: config.unverifiedWaitMs });
    };
    ender = endChild;
    options.signal.addEventListener("abort", () => void endChild().catch(() => {}), { once: true });

    void (async () => {
      await proc.exited;
      // A background child can hold the pipe open after `claude` is gone: stderr is waited for, but not for long.
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([err.done, new Promise<void>((r) => (drainTimer = setTimeout(r, config.pipeDrainMs)))]);
      clearTimeout(drainTimer);
      err.cancel();
      exitedFlag = true;
      const code = proc.exitCode;
      const signal = proc.signalCode ?? null;
      events.emit("exit", code, signal);
      resolveExited({ code, signal });
    })().catch((e) => {
      events.emit("error", e instanceof Error ? e : new Error(errText(e)));
      resolveExited({ code: null, signal: null });
    });

    const on = (event: string, listener: (...a: never[]) => void): void => {
      events.on(event, listener as (...a: unknown[]) => void);
    };
    const off = (event: string, listener: (...a: never[]) => void): void => {
      events.off(event, listener as (...a: unknown[]) => void);
    };
    const once = (event: string, listener: (...a: never[]) => void): void => {
      events.once(event, listener as (...a: unknown[]) => void);
    };
    return {
      stdin,
      stdout,
      get killed() {
        return killed;
      },
      get exitCode() {
        return proc.exitCode;
      },
      get signalCode() {
        return (proc.signalCode ?? null) as NodeJS.Signals | null;
      },
      kill(signal: NodeJS.Signals) {
        // Whatever the signal, it ends through `endChild`: TERM, then KILL after the wait.
        void signal;
        if (exitedFlag) return false;
        killed = true;
        void endChild().catch(() => {});
        return true;
      },
      on: on as SpawnedProcess["on"],
      once: once as SpawnedProcess["once"],
      off: off as SpawnedProcess["off"],
    };
  };

  return {
    spawn,
    stderrTail: () => [...tail],
    exited,
    failed: () => failedFlag,
    abandon() {
      if (!started) resolveExited(null);
    },
    hasExited: () => exitedFlag,
    async endNow() {
      if (exitedFlag || !ender) return;
      await ender();
      await exited;
    },
  };
}
