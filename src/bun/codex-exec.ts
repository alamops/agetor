// Codex over the agent host: the new driver beside `codex-tmux.ts` (docs/plans/agent-host-claude-sdk.md
// T41, P14; T60 switches `spawnAgent` over and T70 deletes the tmux file). A turn is the same one-shot
// `codex exec --json ... [resume <thread_id>] -` the tmux driver runs, with the prompt on stdin, but a
// `oneshot` host owns the process instead of a tmux session, and its log, not a tailed file, is the truth
// (`oneshot-host.ts`).
//
// What stays exactly as in `codex-tmux.ts`, because it is that file's code:
//   - the argv `buildCommand` made (GPT-6 floors, effort, full-access escalation in a worktree, model, resume);
//   - the prompt on stdin, byte for byte (`promptText`);
//   - the environment rules: this process's environment, PATH, the harness env map, `pinCodexHome`
//     (a harness pin wins; else this process's CODEX_HOME; else the variable is removed), and the pipeline
//     step token from its 0600 env file, which never reaches argv;
//   - the parser: `mapCodexEvent` over each JSON line, a non-JSON line is a stderr chunk and never an account
//     limit, a limit signal comes only from a terminal `turn.failed` or from an exit with a remembered error,
//     the thread id of `thread.started`.
// What differs, on purpose: every chunk id is `codex:<run id>:<record seq>:<index>` (F36: Codex repeats
// `item_0` on every turn, and a non-JSON line had no id), and the run settles from the host's records.
//
// `mapCodexEvent`, `pinCodexHome` and `codexExitLimitSignal` are imported from `codex-tmux.ts` so the two
// drivers cannot drift while both exist; when T70 deletes that file they move here.

import { rmSync } from "node:fs";
import { HARNESS_LIMIT_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";
import { codexExitLimitSignal, mapCodexEvent, pinCodexHome, type CodexMapSeq } from "./codex-tmux.ts";
import { childEnv } from "./core-spawn.ts";
import { readTextNoFollow } from "./no-follow.ts";
import {
  attachOneshotOnHost,
  startOneshotOnHost,
  type OneshotAdapter,
  type OneshotHostAgent,
  type OneshotHostSeams,
  type OneshotParser,
} from "./oneshot-host.ts";
import type { ProcId } from "./host/protocol.ts";

type CodexEventArg = Parameters<typeof mapCodexEvent>[0];

/** The exit code of a run that ended with no terminal event: the real one when it is a failure, else 1. A
 *  `codex exec` that left with code 0 and no `turn.completed` did not succeed. */
function failureCode(code: number | null): number {
  return code !== null && code > 0 ? code : 1;
}

/** How the process ended, for the sentinel the orchestrator turns into a blocked card. */
function describeEnd(code: number | null, signal: string | null): string {
  return signal ? `was ended by ${signal}` : `exited with code ${code === null ? "unknown" : code}`;
}

/** The parser of `codex exec --json`, one per run (what `flushCodexLog` and `settleCodexAfterExit` do in `codex-tmux.ts`). */
export function createCodexParser(): OneshotParser {
  const seq: CodexMapSeq = { n: 0 };
  let terminalCode: number | null = null;
  return {
    line(_stream, text, emit) {
      const trimmed = text.trim();
      if (!trimmed) return;
      let evt: CodexEventArg | null = null;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) evt = parsed as CodexEventArg;
      } catch {
        /* not JSON */
      }
      if (!evt) {
        // Not an event (codex logs on stderr, or a launch error such as "command not found"): shown, never
        // classified as an account limit, since codex's own log lines can mention a retried 429 on a turn
        // that then succeeds.
        emit("stderr", trimmed);
        return;
      }
      const result = mapCodexEvent(evt, (stream, data) => emit(stream, data), seq);
      if (typeof result.done === "number") terminalCode = result.done;
      return { sessionId: result.threadId };
    },
    finished: () => terminalCode,
    exit({ code, signal, stopped }, emit) {
      if (terminalCode !== null) return terminalCode;
      // A Stop ends the turn on purpose: the orchestrator decides cancelled from its own flag, so neither
      // a limit nor the "ended unexpectedly" sentinel is added (as `killCodexState` does).
      if (!stopped) {
        const limit = codexExitLimitSignal(seq);
        if (limit) {
          // Codex printed a usage-limit `error` and exited with no terminal event: the exit is the
          // terminal failure, so the limit is real and the cause is known.
          emit("status", `${HARNESS_LIMIT_STATUS_PREFIX}${JSON.stringify(limit)}`);
        } else {
          // The shared sentinel makes the orchestrator flip the card to `blocked`, so the user sees why.
          emit("status", `${SESSION_DIED_STATUS_PREFIX}codex ended unexpectedly (${describeEnd(code, signal)}) — task blocked`);
        }
      }
      return failureCode(code);
    },
  };
}

export const codexAdapter: OneshotAdapter = {
  kind: "codex",
  createParser: () => createCodexParser(),
};

// -- the launch: argv, environment and stdin exactly as codex-tmux.ts makes them ---------------------------------

/** What `codex-tmux.ts`'s `CodexLaunchOptions` carries, plus where the host lives. */
export interface CodexHostLaunchOptions {
  dataDir: string;
  taskId: string;
  runId: string;
  /** codex argv from `buildCommand`: `[bin, "exec", ...flags, ("resume" sid)?, "-"]`. */
  argv: string[];
  /** The harness env map (CODEX_HOME / HOME / ...), as `buildCommand` returns it. */
  env: Record<string, string>;
  cwd: string;
  /** The prompt, delivered on stdin as is. */
  promptText: string;
  /** The `queued_inputs` row id of the prompt (P20). */
  messageId: string;
  onChunk: ChunkHandler;
  /** Called with the thread id whenever the stream shows one, replay included; save it idempotently. */
  onSessionId?: (id: string) => void;
  /** Called at the first `launched` record: the prompt was delivered. */
  onLaunched?: (agent: ProcId) => void;
  /** Called with the host id as soon as the launch returns; save it on the run. */
  onHostId?: (hostId: string) => void;
  /** A 0600 file of `export NAME='value'` lines (the pipeline step token). Read and deleted here. */
  envFile?: string;
  /** How long codex may linger after its terminal event before the host is told to stop it. Default `LINGER_STOP_GRACE_MS`. */
  lingerGraceMs?: number;
  host?: OneshotHostSeams;
}

/** What the host is launched with. */
export interface CodexHostLaunch {
  argv: string[];
  /** The agent's whole environment. */
  env: Record<string, string>;
  /** The text for the agent's stdin: the prompt, unchanged. */
  stdin: string;
  /** The secrets the host must remove from every output line before it is logged. */
  redact: string[];
}

/**
 * Parse the `export NAME='value'` lines `pipelineMcpRegistration` writes (a `'` inside a value is `'\''`).
 * Only that shape is read: the file is data, not a script.
 */
export function parseEnvExports(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const line = /^export ([A-Za-z_][A-Za-z0-9_]*)=((?:'(?:[^']|'\\'')*'))$/;
  for (const raw of text.split("\n")) {
    const m = line.exec(raw);
    if (!m) continue;
    out[m[1]!] = m[2]!.slice(1, -1).replace(/'\\''/g, "'");
  }
  return out;
}

/** The variables of the env file. It is deleted whatever happens, as the tmux driver's `sh` (or a failed launch) does. */
function takeEnvFile(file: string | undefined): Record<string, string> {
  if (!file) return {};
  try {
    return parseEnvExports(readTextNoFollow(file, { maxBytes: 64 * 1024 }));
  } catch {
    return {}; // missing, a link, too large: codex still runs, and only what needed the file's variables is unavailable
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * The argv, environment and stdin of a Codex turn on a host: `spawnCodexViaTmux` made the same ones into a
 * tmux `new-session` (argv inside `exec ... < prompt`, the environment as this process's plus `-e` PATH and
 * the pinned harness env, `unset CODEX_HOME` when nothing pins it, the env file sourced before the exec).
 * `processEnv` is this process's environment (a test passes its own).
 */
export function buildCodexHostLaunch(
  opts: Pick<CodexHostLaunchOptions, "argv" | "env" | "promptText" | "envFile">,
  processEnv: Record<string, string | undefined> = process.env,
): CodexHostLaunch {
  const pinned = pinCodexHome(opts.env, processEnv);
  // The tmux driver forwards PATH explicitly (`-e`) so codex's own shell tool resolves dev binaries; here it
  // is part of this process's environment, which `childEnv` copies (minus the API token).
  const env = childEnv(pinned.env, processEnv);
  if (pinned.unset) delete env.CODEX_HOME;
  const secrets = takeEnvFile(opts.envFile);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...env, ...secrets })) if (v !== undefined) out[k] = v;
  return { argv: [...opts.argv], env: out, stdin: opts.promptText, redact: Object.values(secrets).filter((v) => v.length > 0) };
}

/** Start one Codex turn on a host and follow it; the `SpawnedAgent` `spawnCodexViaTmux` returns, plus `hostId`, `stop` and `detach`. */
export async function spawnCodexOnHost(opts: CodexHostLaunchOptions): Promise<OneshotHostAgent> {
  const launch = buildCodexHostLaunch(opts);
  return startOneshotOnHost(codexAdapter, {
    dataDir: opts.dataDir,
    taskId: opts.taskId,
    runId: opts.runId,
    argv: launch.argv,
    cwd: opts.cwd,
    env: launch.env,
    prompt: { msg: opts.messageId, text: launch.stdin },
    redact: launch.redact,
    onChunk: opts.onChunk,
    onSessionId: opts.onSessionId,
    onLaunched: opts.onLaunched,
    onHostId: opts.onHostId,
    lingerGraceMs: opts.lingerGraceMs,
    host: opts.host,
  });
}

export interface CodexReattachOptions {
  dataDir: string;
  runId: string;
  /** The run's `host_id`; omitted, the host is found by run id. */
  hostId?: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  onLaunched?: (agent: ProcId) => void;
  lingerGraceMs?: number;
  host?: Pick<OneshotHostSeams, "client">;
}

/**
 * Follow a Codex turn whose host exists: replay its log from record 1 through the parser (the thread id is
 * reported again), then live. Null when no host belongs to the run (§3.3 row 8). `done` rejects with
 * `OneshotHostLostError` when the host is gone and its log holds no end.
 */
export function reattachCodexOnHost(opts: CodexReattachOptions): Promise<OneshotHostAgent | null> {
  return attachOneshotOnHost(codexAdapter, {
    dataDir: opts.dataDir,
    runId: opts.runId,
    hostId: opts.hostId,
    onChunk: opts.onChunk,
    onSessionId: opts.onSessionId,
    onLaunched: opts.onLaunched,
    lingerGraceMs: opts.lingerGraceMs,
    client: opts.host?.client,
  });
}
