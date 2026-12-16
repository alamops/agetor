// GitHub Copilot over the agent host (docs/plans/agent-host-claude-sdk.md T52, P14; T70 removed the old tmux
// driver). A turn is the one-shot
// `copilot --output-format json --session-id <uuid> ... --usage-output-file <f>` the earlier driver ran, with the
// prompt on stdin, but a `oneshot` host owns the process instead of a terminal session, and its log, not a tailed
// file, is the truth (`oneshot-host.ts`).
//
// What the old tmux driver did and this keeps:
//   - the argv `buildCommand` made and the prompt on stdin, byte for byte;
//   - the environment rules: this process's environment and PATH plus the harness env map (`COPILOT_HOME` is
//     pinned there), minus the master API token (`childEnv`);
//   - the two guards the earlier driver's shell ran before `exec`, done here in the launch environment because
//     the host starts the agent with exactly that environment: a classic `ghp_` token in one of
//     `stripClassicTokens` is removed (Copilot refuses it and it would override the user's keychain login),
//     and `COPILOT_ALLOW_ALL` is removed outside Auto unless the harness env sets it (`shouldUnsetAllowAll`);
//   - the parser: `mapCopilotEvent` over each line (reasoning, tool rows, `auto picked`, the login line,
//     retry notices, `abort`, the subagent sink), a non-JSON line is a stderr chunk;
//   - the end of a turn (`finalizeCopilotTurn`'s order): the usage sentinel, in Plan mode on success the plan
//     chunk, then `sink.settleAll`. The usage file is read when the agent exits (the parser's async `exit`),
//     because Copilot writes it as it leaves.
// What differs, on purpose:
//   - every chunk id is `copilot:<run id>:<record seq>:<index>` (F36), a non-JSON line has one too, and the
//     two singletons of a turn have a fixed one: `copilot:<run>:usage` and `copilot:<run>:plan`. A subagent
//     event's id is `copilot:<run>:sub:<line>:<index>`, where `<line>` counts the non-empty lines of the run;
//   - the token and environment guards are in the launch environment, not a shell, and the values of the
//     GitHub token variables are handed to the host as strings to remove from every output line before it
//     is logged;
//   - the run is settled by the agent's `exit` record, with the code of `result` when there was one. A
//     Copilot that prints `result` and then lingers (a hung shutdown) is told to stop `lingerGraceMs` after
//     it (2 s, the time the earlier driver waited for its exit file), and the exit that follows settles the run
//     with `result`'s code, not the stop's. Settling at `result` itself is not done because the usage file
//     may not exist yet at that moment, and a replay would then differ from the live run.
//
// `mapCopilotEvent`, `finalizeCopilotTurn`'s helpers, `shouldUnsetAllowAll` and the usage reader live in `copilot-events.ts`.

import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { SESSION_DIED_STATUS_PREFIX, type RunEventStream } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";
import {
  copilotPlanChunk,
  copilotUsagePath,
  copilotUsageSentinel,
  createCopilotMapCtx,
  mapCopilotEvent,
  parseCopilotUsageFile,
  readCopilotPlanFile,
  shouldUnsetAllowAll,
  type CopilotMapCtx,
  type CopilotSubagentSink,
} from "./copilot-events.ts";
import { childEnv } from "./core-spawn.ts";
import type { ProcId } from "./host/protocol.ts";
import { readTextNoFollow } from "./no-follow.ts";
import {
  attachOneshotOnHost,
  startOneshotOnHost,
  type OneshotAdapter,
  type OneshotEmit,
  type OneshotHostAgent,
  type OneshotHostSeams,
  type OneshotParser,
} from "./oneshot-host.ts";

/** How long Copilot may stay after its `result` before the host is told to stop it: what the earlier driver waited for its exit file. */
export const COPILOT_EXIT_WAIT_MS = 2000;
/** A usage file is a few hundred bytes; anything bigger is not one. */
const USAGE_FILE_MAX_BYTES = 256 * 1024;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The GitHub token variables: their values never reach a host log. */
const TOKEN_ENV_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"] as const;
/** A shorter value is not a token, and replacing it would damage ordinary output. */
const MIN_REDACT_LENGTH = 8;

/** How the process ended, for the sentinel the orchestrator turns into a blocked card. */
function describeEnd(code: number | null, signal: string | null): string {
  return signal ? `was ended by ${signal}` : `exited with code ${code === null ? "unknown" : code}`;
}

// -- the parser --------------------------------------------------------------------------------------------------

export interface CopilotParserOptions {
  runId: string;
  /** The task's model id (`auto` enables the "auto picked" line). */
  model: string | null;
  /** The agetor mode id (`auto` / `plan` / `ask`). */
  mode: string | null;
  /** The self-issued `--session-id`; the plan file's folder. */
  sessionId: string;
  /** Resolved `$COPILOT_HOME`, for the plan reader. */
  copilotHome: string;
  /** When the turn began (ms): a `plan.md` older than this is a previous turn's. */
  turnStartedAt: number;
  /** The `--usage-output-file` the argv names. Default `copilotUsagePath(runId)`. */
  usagePath?: string;
  /** Where subagent activity goes. Its methods are idempotent: a replay calls them again with the same ids. */
  sink?: CopilotSubagentSink;
  /** The first `result` event was read (live or replayed): the owner may start a linger timer. */
  onResult?: () => void;
  /** The agent exited or never started. */
  onEnd?: () => void;
}

/** Hand the mapper a sink whose event ids are the deterministic ones of this driver. */
function idSink(runId: string, sink: CopilotSubagentSink, position: { line: number; sub: number }): CopilotSubagentSink {
  const guard = (what: string, fn: () => unknown): void => {
    try {
      fn();
    } catch (e) {
      console.error(`[agetor] copilot subagent ${what} failed for run ${runId}:`, e);
    }
  };
  return {
    started: (info) => guard("start", () => sink.started(info)),
    event: (parent, stream, data) =>
      guard("event", () => sink.event(parent, stream, data, `copilot:${runId}:sub:${position.line}:${position.sub++}`)),
    settled: (id, status) => guard("settle", () => sink.settled(id, status)),
    settleAll: (status) => guard("settle-all", () => sink.settleAll(status)),
  };
}

function readUsageText(file: string): string | null {
  try {
    return readTextNoFollow(file, { maxBytes: USAGE_FILE_MAX_BYTES });
  } catch {
    return null; // missing, a link, too large: the turn has no usage chip
  }
}

/** The parser of `copilot --output-format json`, one per run (map each line, then `finalizeCopilotTurn` at the settle). */
export function createCopilotParser(opts: CopilotParserOptions): OneshotParser {
  const position = { line: 0, sub: 0 };
  const ctx: CopilotMapCtx = createCopilotMapCtx({
    runId: opts.runId,
    model: opts.model,
    mode: opts.mode,
    turnStartedAt: opts.turnStartedAt,
    sink: opts.sink ? idSink(opts.runId, opts.sink, position) : undefined,
  });
  const usagePath = opts.usagePath ?? copilotUsagePath(opts.runId);
  let resultCode: number | null = null;

  /** The rows and subagent settling every ended turn gets, in `finalizeCopilotTurn`'s order. */
  async function finalize(code: number, emit: OneshotEmit): Promise<void> {
    try {
      const text = await Promise.resolve(readUsageText(usagePath));
      const payload = text === null ? null : parseCopilotUsageFile(text);
      if (payload) emit("status", copilotUsageSentinel(payload), "usage");
    } catch {
      /* usage is best-effort */
    }
    try {
      if (opts.mode === "plan" && code === 0) {
        const content = (ctx.planContent && ctx.planContent.trim() ? ctx.planContent : null) ?? readCopilotPlanFile(opts.copilotHome, opts.sessionId, opts.turnStartedAt);
        if (content) {
          const chunk = copilotPlanChunk(opts.runId, content);
          emit(chunk.stream, chunk.data, "plan");
        }
      }
    } catch {
      /* plan detection is best-effort */
    }
    try {
      opts.sink?.settleAll(code === 0 ? "completed" : "orphaned");
    } catch (e) {
      console.error(`[agetor] copilot subagent settle-all failed for run ${opts.runId}:`, e);
    }
  }

  return {
    line(_stream, text, emit) {
      const trimmed = text.trim();
      if (!trimmed) return;
      position.line += 1;
      position.sub = 0;
      if (resultCode !== null && isLateEvent(trimmed)) return; // see `isLateEvent`
      const res = mapCopilotEvent(trimmed, position.line, ctx);
      for (const chunk of res.chunks) emit(chunk.stream as RunEventStream, chunk.data);
      if (res.done !== undefined && resultCode === null) {
        resultCode = res.done;
        opts.onResult?.();
      }
      return res.sessionId ? { sessionId: res.sessionId } : undefined;
    },
    // No `finished`: the run settles at the agent's exit, where the usage file is (see the header). `lost` is the exit of a host that
    // died after `result` and before it wrote one: the same final rows and the same code, so the turn is not orphaned (S11).
    lost(emit) {
      if (resultCode === null) return null;
      opts.onEnd?.();
      const code = resultCode; // `result`'s own code, as `exit` takes it when there is no exit code to turn it into a failure
      return finalize(code, emit).then(() => code);
    },
    async exit({ code, signal, stopped }, emit) {
      opts.onEnd?.();
      // A Stop before any `result` ends the turn on purpose: the orchestrator decides cancelled from its own flag,
      // and no usage or plan is read (`killCopilotState` only settles the subagent rows).
      if (stopped && resultCode === null) {
        try {
          opts.sink?.settleAll("orphaned");
        } catch (e) {
          console.error(`[agetor] copilot subagent settle-all failed for run ${opts.runId}:`, e);
        }
        return code !== null && code > 0 ? code : 1;
      }
      if (resultCode === null && code === null && !stopped) {
        // Killed by a signal with no `result`: the shared sentinel makes the orchestrator flip the card to
        // `blocked`, so the user sees why (the earlier driver's "session vanished mid-turn").
        emit("status", `${SESSION_DIED_STATUS_PREFIX}GitHub Copilot ended unexpectedly (${describeEnd(code, signal)}) — task blocked`);
      }
      // `result`'s code wins; without one, the exit code (a missing exit code reads as a failure). A non-zero
      // exit turns a `result` of 0 into a failure, as in `finishCopilotTurn`.
      const exitCode = code !== null && code > 0 ? code : 1;
      const final = resultCode !== null ? (resultCode === 0 && code !== null && code !== 0 ? exitCode : resultCode) : code === 0 ? 0 : exitCode;
      await finalize(final, emit);
      return final;
    },
    fail(message, emit) {
      opts.onEnd?.();
      emit("stderr", `failed to start copilot: ${message}`);
      return 1;
    },
  };
}

/** After `result`, Copilot answers the stop that ends a lingering run with an `abort` and a second `result`: neither is part of the turn. */
function isLateEvent(trimmed: string): boolean {
  try {
    const evt: unknown = JSON.parse(trimmed);
    if (evt === null || typeof evt !== "object") return false;
    const type = (evt as { type?: unknown }).type;
    return type === "abort" || type === "result";
  } catch {
    return false;
  }
}

/** A per-run adapter: the parser needs the launch's mode, model and sink, which the generic one does not carry. */
export function createCopilotAdapter(opts: Omit<CopilotParserOptions, "runId">): OneshotAdapter {
  return { kind: "copilot", createParser: ({ runId }) => createCopilotParser({ ...opts, runId }) };
}

// -- the launch: argv, environment and stdin ----------------------------------------------------------------------

/** What a Copilot turn needs to launch, plus where the host lives. */
export interface CopilotHostLaunchOptions {
  dataDir: string;
  taskId: string;
  runId: string;
  /** copilot argv from `buildCommand`, binary first. */
  argv: string[];
  /** The harness env map (`COPILOT_HOME` pin, harness env, ...), as `buildCommand` returns it. */
  env: Record<string, string>;
  cwd: string;
  /** The prompt, delivered on stdin as is. */
  promptText: string;
  /** The `queued_inputs` row id of the prompt (P20). */
  messageId: string;
  onChunk: ChunkHandler;
  /** The self-issued `--session-id`; also the plan-file lookup key. */
  sessionId: string;
  /** Resolved `$COPILOT_HOME` (`copilotHome()`), for the plan reader. */
  copilotHome: string;
  /** Agetor mode id (`auto` / `plan` / `ask`). Plan: the plan chunk. Anything but auto: `COPILOT_ALLOW_ALL` removed. */
  mode: string | null;
  /** The task's model id (`auto` enables the "auto picked" status line). */
  model: string | null;
  /** Env var names whose value is dropped from the agent's environment when it is a classic `ghp_` token. */
  stripClassicTokens: readonly string[];
  onSubagent?: CopilotSubagentSink;
  /** Called with the session id right after the launch (the self-issued one) and again whenever `result` reports one. Save it idempotently. */
  onSessionId?: (id: string) => void;
  /** Called at the first `launched` record: the prompt was delivered. */
  onLaunched?: (agent: ProcId) => void;
  /** Called with the host id as soon as the launch returns; save it on the run. */
  onHostId?: (hostId: string) => void;
  /** How long Copilot may stay after its `result` before the host is told to stop it. Default `COPILOT_EXIT_WAIT_MS`. */
  lingerGraceMs?: number;
  host?: OneshotHostSeams;
}

/** What the host is launched with. */
export interface CopilotHostLaunch {
  argv: string[];
  /** The agent's whole environment, the two guards applied. */
  env: Record<string, string>;
  /** The text for the agent's stdin: the prompt, unchanged. */
  stdin: string;
  /** The secrets the host must remove from every output line before it is logged. */
  redact: string[];
}

/**
 * The argv, environment and stdin of a Copilot turn on a host. The earlier driver made the same ones into a
 * shell command (`sh -c '<guards> "$@" < prompt > log'`, the environment as this process's plus PATH
 * and the harness env); the guards, which that shell ran, are applied to the
 * environment here. `processEnv` is this process's environment (a test passes its own).
 */
export function buildCopilotHostLaunch(
  opts: Pick<CopilotHostLaunchOptions, "argv" | "env" | "promptText" | "mode" | "stripClassicTokens">,
  processEnv: Record<string, string | undefined> = process.env,
): CopilotHostLaunch {
  if (opts.argv.length === 0) throw new Error("copilot argv is empty");
  for (const name of opts.stripClassicTokens) {
    if (!ENV_NAME_RE.test(name)) throw new Error(`invalid env var name for token guard: ${name}`);
  }
  const base = childEnv(opts.env, processEnv);
  // `case "${NAME-}" in ghp_*) unset NAME;; esac`: a classic personal access token is Copilot's to refuse and would
  // override the user's keychain login.
  for (const name of opts.stripClassicTokens) {
    if (base[name]?.startsWith("ghp_")) delete base[name];
  }
  // `unset COPILOT_ALLOW_ALL`: an ambient value must never turn Read-only into allow-all.
  if (shouldUnsetAllowAll(opts.mode, opts.env)) delete base.COPILOT_ALLOW_ALL;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  const redact = TOKEN_ENV_NAMES.map((n) => env[n]).filter((v): v is string => v !== undefined && v.length >= MIN_REDACT_LENGTH);
  return { argv: [...opts.argv], env, stdin: opts.promptText, redact: [...new Set(redact)] };
}

/** The `--usage-output-file` the argv names, if it does. */
function usagePathOf(argv: readonly string[]): string | undefined {
  const i = argv.indexOf("--usage-output-file");
  return i >= 0 ? argv[i + 1] : undefined;
}

/**
 * The stop that ends a Copilot which printed `result` and did not leave. The parser tells it when `result` is
 * read, live or replayed; the agent is told to stop `graceMs` later unless it has exited by then.
 */
function lingerGuard(graceMs: number): { onResult: () => void; onEnd: () => void; bind: (agent: OneshotHostAgent) => void } {
  let agent: OneshotHostAgent | null = null;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (timer || ended) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (ended) return;
      if (!agent) return arm(); // the replay finished before the agent was handed back
      agent.stopLeader(); // the agent alone: a dev server it started in the background keeps running, and nothing of Agetor's ends it
    }, graceMs);
    timer.unref?.();
  };
  return {
    onResult: arm,
    onEnd: () => {
      ended = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    bind: (a) => {
      agent = a;
    },
  };
}

/** Start one Copilot turn on a host and follow it; the `SpawnedAgent` plus `hostId`, `stop` and `detach`. */
export async function spawnCopilotOnHost(opts: CopilotHostLaunchOptions): Promise<OneshotHostAgent> {
  // Captured BEFORE the launch so a plan.md a fast turn writes immediately is never older than the reader's gate.
  const turnStartedAt = Date.now();
  const launch = buildCopilotHostLaunch(opts);
  const usagePath = usagePathOf(launch.argv) ?? copilotUsagePath(opts.runId);
  // Copilot writes its usage where the argv says; its folder must exist, and a file of an earlier launch of this run must not be read.
  mkdirSync(path.dirname(usagePath), { recursive: true, mode: 0o700 });
  rmSync(usagePath, { force: true });
  const guard = lingerGuard(opts.lingerGraceMs ?? COPILOT_EXIT_WAIT_MS);
  const adapter = createCopilotAdapter({
    model: opts.model,
    mode: opts.mode,
    sessionId: opts.sessionId,
    copilotHome: opts.copilotHome,
    turnStartedAt,
    usagePath,
    sink: opts.onSubagent,
    onResult: guard.onResult,
    onEnd: guard.onEnd,
  });
  const agent = await startOneshotOnHost(adapter, {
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
    host: opts.host,
  });
  guard.bind(agent);
  if (opts.onSessionId) {
    try {
      opts.onSessionId(opts.sessionId);
    } catch {
      /* a failing save must not end the turn */
    }
  }
  return agent;
}

export interface CopilotReattachOptions {
  dataDir: string;
  runId: string;
  /** The run's `host_id`; omitted, the host is found by run id. */
  hostId?: string;
  onChunk: ChunkHandler;
  /** The run's `--session-id` (the plan file's folder). */
  sessionId: string;
  copilotHome: string;
  mode: string | null;
  model: string | null;
  /** When the run began (ms), the plan file's gate: the run's `started_at`. */
  turnStartedAt: number;
  /** The `--usage-output-file` of the run. Default `copilotUsagePath(runId)`. */
  usagePath?: string;
  onSubagent?: CopilotSubagentSink;
  onSessionId?: (id: string) => void;
  onLaunched?: (agent: ProcId) => void;
  lingerGraceMs?: number;
  host?: Pick<OneshotHostSeams, "client">;
}

/**
 * Follow a Copilot turn whose host exists: replay its log from record 1 through the parser (subagent calls and
 * the session id are made again, with the same ids), then live. Null when no host belongs to the run (§3.3 row 8).
 * `done` rejects with `OneshotHostLostError` when the host is gone and its log holds no end.
 */
export async function reattachCopilotOnHost(opts: CopilotReattachOptions): Promise<OneshotHostAgent | null> {
  const guard = lingerGuard(opts.lingerGraceMs ?? COPILOT_EXIT_WAIT_MS);
  const adapter = createCopilotAdapter({
    model: opts.model,
    mode: opts.mode,
    sessionId: opts.sessionId,
    copilotHome: opts.copilotHome,
    turnStartedAt: opts.turnStartedAt,
    usagePath: opts.usagePath,
    sink: opts.onSubagent,
    onResult: guard.onResult,
    onEnd: guard.onEnd,
  });
  const agent = await attachOneshotOnHost(adapter, {
    dataDir: opts.dataDir,
    runId: opts.runId,
    hostId: opts.hostId,
    onChunk: opts.onChunk,
    onSessionId: opts.onSessionId,
    onLaunched: opts.onLaunched,
    client: opts.host?.client,
  });
  if (agent) guard.bind(agent);
  return agent;
}
