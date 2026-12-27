// Gemini over the agent host (docs/plans/agent-host-claude-sdk.md T52, P14; T70 removed the old tmux driver).
// A turn is the one-shot
// `gemini -m <model> --output-format stream-json [--session-id|--resume <uuid>] ...` the earlier
// driver ran, but a `oneshot` host owns the process instead of a terminal session, and its log, not a tailed
// file, is the truth (`oneshot-host.ts`).
//
// What the old tmux driver did and this keeps:
//   - the argv `buildCommand` made, which refuses a prompt longer than gemini reads (`GEMINI_PROMPT_MAX_BYTES`);
//   - the environment rules: this process's environment and PATH plus the harness env map
//     (`GEMINI_CLI_HOME`), minus the master API token (`childEnv`);
//   - the parser: `mapGeminiEvent` over each JSON line, a line that is not an event is a stderr chunk
//     (gemini prints banners and retry notices on the stream it shares with its JSON), `result` is the only
//     terminal event (0 on `status: "success"`, else 1), an exit with no `result` is a death with the shared
//     sentinel that blocks the card.
// What differs, on purpose:
//   - the prompt goes to stdin, byte for byte (`promptText`), where the earlier driver put it in argv (`-p`);
//   - every chunk id is `gemini:<run id>:<record seq>:<index>` (F36: the old ids were `message:<n>`, which
//     repeat on every turn), and a non-JSON line has one too;
//   - the session id: the stream's `init` event carries it, so it is reported whenever it appears, replay
//     included (the callback is idempotent). It is the id agetor passed in `--session-id` or `--resume`.
//
// `mapGeminiEvent` lives in `gemini-events.ts`.

import { SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";
import { childEnv } from "./core-spawn.ts";
import { mapGeminiEvent } from "./gemini-events.ts";
import type { ProcId } from "./host/protocol.ts";
import {
  attachOneshotOnHost,
  startOneshotOnHost,
  type OneshotAdapter,
  type OneshotEmit,
  type OneshotHostAgent,
  type OneshotHostSeams,
  type OneshotParser,
} from "./oneshot-host.ts";

type GeminiEventArg = Parameters<typeof mapGeminiEvent>[0];

/** The exit code of a run that ended with no `result` event: the real one when it is a failure, else 1. A
 *  `gemini` that left with code 0 and no `result` did not succeed. */
function failureCode(code: number | null): number {
  return code !== null && code > 0 ? code : 1;
}

/** How the process ended, for the sentinel the orchestrator turns into a blocked card. */
function describeEnd(code: number | null, signal: string | null): string {
  return signal ? `was ended by ${signal}` : `exited with code ${code === null ? "unknown" : code}`;
}

/** The parser of `gemini --output-format stream-json`, one per run (map each line, settle from the exit). Gemini streams an
 *  answer in pieces (`delta: true`): they become one row, when something else follows. */
export function createGeminiParser(): OneshotParser {
  const seq = { n: 0 };
  let terminalCode: number | null = null;
  let said = "";
  let texts = 0;
  const flush = (emit: OneshotEmit): void => {
    // A key of its own: a turn that began in Agetor 1.x has the rows of the other events under the ids they get here.
    if (said) emit("assistant", said, `text-${texts++}`);
    said = "";
  };
  return {
    line(_stream, text, emit) {
      const trimmed = text.trim();
      if (!trimmed) return;
      let evt: GeminiEventArg | null = null;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) evt = parsed as GeminiEventArg;
      } catch {
        /* not JSON */
      }
      if (!evt) {
        // Not an event: YOLO banners, ripgrep-fallback notices, trust warnings, retry backoff logs. Shown, never dropped.
        emit("stderr", trimmed);
        return;
      }
      if (evt.type === "message" && evt.role === "assistant" && evt.delta === true) {
        said += evt.content ?? "";
        return;
      }
      flush(emit);
      const result = mapGeminiEvent(evt, (stream, data) => emit(stream, data), seq);
      // The first terminal event is the turn's: a `result` is the only one gemini prints.
      if (typeof result.done === "number" && terminalCode === null) terminalCode = result.done;
      const sessionId = evt.type === "init" && typeof evt.session_id === "string" && evt.session_id.length > 0 ? evt.session_id : undefined;
      return sessionId === undefined ? undefined : { sessionId };
    },
    finished: () => terminalCode,
    lost(emit) {
      flush(emit);
      return null;
    },
    exit({ code, signal, stopped }, emit) {
      flush(emit);
      if (terminalCode !== null) return terminalCode;
      // A Stop ends the turn on purpose: the orchestrator decides cancelled from its own flag, so no sentinel is
      // added (as `killGeminiState` does). Otherwise the shared sentinel makes the orchestrator flip the card to
      // `blocked`, so the user sees why (a gemini that exits before any `result`, such as the untrusted-directory
      // refusal, exit 55).
      if (!stopped) emit("status", `${SESSION_DIED_STATUS_PREFIX}gemini ended unexpectedly (${describeEnd(code, signal)}) — task blocked`);
      return failureCode(code);
    },
  };
}

export const geminiAdapter: OneshotAdapter = {
  kind: "gemini",
  createParser: () => createGeminiParser(),
};

// -- the launch: argv and environment ---------------------------------------------------------------------------

/** What a Gemini turn needs to launch, plus where the host lives. */
export interface GeminiHostLaunchOptions {
  dataDir: string;
  taskId: string;
  runId: string;
  /** gemini argv from `buildCommand`: `[bin, "-m", ...flags]`. The prompt is not in it. */
  argv: string[];
  /** The harness env map (`GEMINI_CLI_HOME` and the harness env), as `buildCommand` returns it. */
  env: Record<string, string>;
  cwd: string;
  promptText: string;
  /** The `queued_inputs` id of the prompt. */
  messageId: string;
  onChunk: ChunkHandler;
  /** Called with the session id whenever the stream shows one, replay included; save it idempotently. */
  onSessionId?: (id: string) => void;
  /** Called at the first `launched` record: the agent is running with its prompt. */
  onLaunched?: (agent: ProcId) => void;
  /** Called with the host id as soon as the launch returns; save it on the run. */
  onHostId?: (hostId: string) => void;
  /** How long gemini may linger after its `result` before the host is told to stop it. Default `LINGER_STOP_GRACE_MS`. */
  lingerGraceMs?: number;
  host?: OneshotHostSeams;
}

/** What the host is launched with. */
export interface GeminiHostLaunch {
  argv: string[];
  /** The agent's whole environment. */
  env: Record<string, string>;
  /** The API-key values: the host replaces them in every `out`/`err` record, so an agent that echoes its environment never puts a key in `hosts/<id>.log`. */
  redact: string[];
}

/** The key variables whose values never reach a host log. */
const KEY_ENV_NAMES = ["GEMINI_API_KEY", "GOOGLE_API_KEY"] as const;
/** A shorter value is not a key, and replacing it would damage ordinary output. */
const MIN_REDACT_LENGTH = 8;

/**
 * The argv and environment of a Gemini turn on a host: what the old tmux driver handed tmux (the argv inside
 * `exec ... > log 2>&1`, the environment as this process's plus `-e` PATH and the harness env). `processEnv` is this process's environment (a test passes its own).
 */
export function buildGeminiHostLaunch(
  opts: Pick<GeminiHostLaunchOptions, "argv" | "env">,
  processEnv: Record<string, string | undefined> = process.env,
): GeminiHostLaunch {
  if (opts.argv.length === 0) throw new Error("gemini argv is empty");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(childEnv(opts.env, processEnv))) if (v !== undefined) env[k] = v;
  const redact = KEY_ENV_NAMES.map((n) => env[n]).filter((v): v is string => v !== undefined && v.length >= MIN_REDACT_LENGTH);
  return { argv: [...opts.argv], env, redact: [...new Set(redact)] };
}

/** Start one Gemini turn on a host and follow it; the `SpawnedAgent` plus `hostId`, `stop` and `detach`. */
export async function spawnGeminiOnHost(opts: GeminiHostLaunchOptions): Promise<OneshotHostAgent> {
  const launch = buildGeminiHostLaunch(opts);
  return startOneshotOnHost(geminiAdapter, {
    dataDir: opts.dataDir,
    taskId: opts.taskId,
    runId: opts.runId,
    argv: launch.argv,
    cwd: opts.cwd,
    env: launch.env,
    redact: launch.redact,
    prompt: { msg: opts.messageId, text: opts.promptText },
    onChunk: opts.onChunk,
    onSessionId: opts.onSessionId,
    onLaunched: opts.onLaunched,
    onHostId: opts.onHostId,
    lingerGraceMs: opts.lingerGraceMs,
    host: opts.host,
  });
}

export interface GeminiReattachOptions {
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
 * Follow a Gemini turn whose host exists: replay its log from record 1 through the parser (the session id is
 * reported again), then live. Null when no host belongs to the run (§3.3 row 8). `done` rejects with
 * `OneshotHostLostError` when the host is gone and its log holds no end.
 */
export function reattachGeminiOnHost(opts: GeminiReattachOptions): Promise<OneshotHostAgent | null> {
  return attachOneshotOnHost(geminiAdapter, {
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
