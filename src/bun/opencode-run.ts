// OpenCode 1.x over the agent host: the new driver beside `opencode-tmux.ts` (docs/plans/agent-host-claude-sdk.md
// T53, P14; T60 switches `spawnAgent` over and T70 deletes the tmux file). A turn is the same one-shot
// `opencode run --format json ...` the tmux driver runs, with the prompt on stdin, but a `oneshot` host owns the
// process instead of a tmux session and its log, not a tailed file, is the truth (`oneshot-host.ts`).
//
// What stays exactly as in `opencode-tmux.ts`, because it is that file's code:
//   - the argv `buildCommand` made (`opencode run --format json --thinking ... [-s <id>] [--title=<t>]`);
//   - the prompt on stdin, byte for byte (a positional prompt reaches the model wrapped in quotes);
//   - the environment: this process's environment (PATH included) with the harness env map on top;
//   - the parser: `createOpencodeLineProcessor` over every line of stdout and stderr (the tmux log held both),
//     the session id `ses_...` of the first line that carries one, an ANSI-stripped `Error: ...` line as the
//     failure message, "Session not found" as the resume failure;
//   - the verdict: exit 0 is success unless an `error` event was seen, there is no terminal event (the exit
//     ends the turn), a failure with no error line says `opencode: exited with code N`;
//   - v2 `opencode run` (the `AGETOR_OPENCODE_TRANSPORT=run` kill switch) reconciles a dropped final
//     `step_finish` from `session export` after a clean exit.
// What differs, on purpose:
//   - every row id is `opencode:<run id>:<record seq>:<index>` (F36: the error and exit ids repeated across
//     turns); a run that was relaunched (below) names its second attempt's rows `opencode:<run id>:a2:<line>:<index>`;
//   - one relaunch on "Session not found": a v1 resume of an id OpenCode does not know prints that and exits 1.
//     The first host has ended with that error, so the driver posts the breadcrumb and starts ONE new host with
//     the fresh argv and the same message id. It is not a loop: the second attempt is never relaunched;
//   - Stop is the host's: SIGINT to the process group, SIGTERM after 5 s, SIGKILL after 10 s (`pipe-mode.ts`).
//     OpenCode 1.x dies from SIGINT, so the exit record carries the signal and the run settles with 130;
//   - a reattach replays every host of the run, oldest first, so both attempts' rows come back.

import { opencodeResumeFailedStatusLine } from "../shared/opencode.ts";
import { FX_USAGE_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";
import { childEnv } from "./core-spawn.ts";
import { forEachLogFromAsync } from "./host/client.ts";
import { HostLaunchRefusedError } from "./host/launcher.ts";
import type { ProcId } from "./host/protocol.ts";
import {
  createOpencodeLineProcessor,
  opencodeUsagePayload,
  type OpencodeLineResult,
  type OpencodeSubagentNotice,
  type OpencodeUsageTotals,
} from "./opencode-tmux.ts";
import {
  attachOneshotOnHost,
  findHostsOfRun,
  startOneshotOnHost,
  type OneshotAdapter,
  type OneshotEmit,
  type OneshotHostAgent,
  type OneshotHostSeams,
  type OneshotParser,
} from "./oneshot-host.ts";

/** The first part of every row id of this driver. */
export const OPENCODE_RUN_KIND = "opencode";

/** `beforeSettle` (the turn-end subagent refresh) may delay the settle this long, never hang it (the tmux driver's bound). */
export const BEFORE_SETTLE_TIMEOUT_MS = 120_000;
/** Bound on the v2 missing-`step_finish` usage reconciliation export. */
const RECONCILE_EXPORT_TIMEOUT_MS = 10_000;
/** The relaunch waits this long, in all, for the first host to leave when `launchHost` still finds it alive. */
const RELAUNCH_WAIT_MS = 10_000;
const RELAUNCH_POLL_MS = 100;

// -- the parser -----------------------------------------------------------------------------------------------

/** What the parser knows once its host has ended; the driver reads it to decide on the relaunch and the usage reconciliation. */
export interface OpencodeRunParser extends OneshotParser {
  result(): OpencodeLineResult;
  stats(): { stepStarts: number; stepFinishes: number; usage: OpencodeUsageTotals };
}

export interface OpencodeParserOptions {
  major: 1 | 2;
  /** The turn's `provider/model` id for the 402 hint (null: unknown). */
  model: string | null;
  /** 1 for the first host of a run; 2 for the host the "Session not found" relaunch started. Names the row ids. */
  attempt: number;
  onSubagent?: (n: OpencodeSubagentNotice) => void;
}

/** How a process ended, for the status line a failure with no OpenCode error gets. */
function describeEnd(code: number | null, signal: string | null): string {
  return signal ? `was ended by ${signal}` : `exited with code ${code === null ? "unknown" : code}`;
}

/** The parser of one host's output: what `flushOpencodeLog` and `settle` do in `opencode-tmux.ts`, record by record. */
export function createOpencodeRunParser(opts: OpencodeParserOptions): OpencodeRunParser {
  let lineNo = 0;
  let current: OneshotEmit = () => {};
  let session: string | undefined;
  const proc = createOpencodeLineProcessor({
    // The mapper's own line uuid (`opencode:text:<part id>`) still dedupes inside this parser; the row id is positional.
    onChunk: (stream, data) => current(stream, data),
    onSessionId: (id) => {
      session = id;
    },
    onSubagent: opts.onSubagent,
    major: opts.major,
    model: opts.model,
  });
  /** The second attempt shares the run id with the first, so its rows are named by the line they come from. */
  const named = (emit: OneshotEmit, scope: string): OneshotEmit => {
    if (opts.attempt <= 1) return emit;
    let i = 0;
    return (stream, data) => emit(stream, data, `a${opts.attempt}:${scope}:${i++}`);
  };
  return {
    line(_stream, text, emit) {
      lineNo += 1;
      current = named(emit, String(lineNo));
      session = undefined;
      proc.feed(text);
      return session ? { sessionId: session } : undefined;
    },
    exit({ code, signal, stopped }, emit) {
      const r = proc.result();
      const out = named(emit, "exit");
      let settled: number;
      if (stopped) {
        // A Stop ends the turn on purpose: the orchestrator decides cancelled from its own flag. OpenCode 1.x dies
        // from SIGINT, so the usual record is a signal and no code; the tmux driver's `trap` made that 130.
        settled = code ?? 130;
      } else if (code === null) {
        // Killed by something other than our Stop: the tmux driver's "session ended unexpectedly" blocked card.
        out("status", `${SESSION_DIED_STATUS_PREFIX}opencode ended unexpectedly (${describeEnd(code, signal)}) — task blocked`);
        return 1;
      } else {
        settled = code;
      }
      if (settled === 0 && r.failed) settled = 1;
      // e.g. an unknown flag: OpenCode prints its help and exits 1 with no `Error:` line (spike Q5): say why the run failed.
      if (settled !== 0 && !stopped && !r.lastError) out("status", `opencode: exited with code ${settled}`);
      return settled;
    },
    result: () => proc.result(),
    stats: () => proc.stats(),
  };
}

/** The adapter the one-shot runner needs; `capture` is handed the parser of each run (the driver reads its verdict). */
export function opencodeAdapter(opts: Partial<OpencodeParserOptions> & { capture?: (p: OpencodeRunParser) => void } = {}): OneshotAdapter {
  return {
    kind: OPENCODE_RUN_KIND,
    createParser: () => {
      const p = createOpencodeRunParser({ major: opts.major ?? 1, model: opts.model ?? null, attempt: opts.attempt ?? 1, onSubagent: opts.onSubagent });
      opts.capture?.(p);
      return p;
    },
  };
}

// -- the launch: argv, environment and stdin exactly as opencode-tmux.ts makes them ----------------------------------------

/** The `-m` model of an `opencode run` argv, or null when it names none (the OpenCode default). The model without its `#effort` variant stays a valid provider prefix. */
export function opencodeModelFromArgv(argv: string[]): string | null {
  const i = argv.indexOf("-m");
  return i >= 0 && i + 1 < argv.length ? argv[i + 1]! : null;
}

/** The session id after `-s` in an `opencode run` argv, or "". */
function resumeIdFrom(argv: string[]): string {
  const i = argv.indexOf("-s");
  return i >= 0 && i + 1 < argv.length ? argv[i + 1]! : "";
}

/** The resume id of a launched command line (`launched.agent.cmd`): the reattach has no argv. */
function resumeIdFromCmd(cmd: string): string {
  return /(?:^|\s)-s\s+(ses_[A-Za-z0-9]+)/.exec(cmd)?.[1] ?? "";
}

/** What `OpencodeLaunchOptions` of `opencode-tmux.ts` carries, plus where the host lives. */
export interface OpencodeHostLaunchOptions {
  dataDir: string;
  taskId: string;
  runId: string;
  /** `opencode run` argv from `buildCommand`. */
  argv: string[];
  /** The same argv without `-s`, plus `--title`; used once, for the resume-not-found relaunch. */
  freshArgv?: string[] | null;
  /** The harness env map, as `buildCommand` returns it. */
  env: Record<string, string>;
  cwd: string;
  /** The prompt, delivered on stdin as is. */
  promptText: string;
  /** The `queued_inputs` row id of the prompt (P20); the relaunch carries the same one. */
  messageId: string;
  major: 1 | 2;
  /** The turn's `provider/model` id, for the 402 hint. Default: the `-m` value of `argv`. */
  model?: string | null;
  onChunk: ChunkHandler;
  /** Called with the session id whenever the stream shows one, replay included; save it idempotently. */
  onSessionId?: (id: string) => void;
  onSubagent?: (n: OpencodeSubagentNotice) => void;
  /** Called at each host's first `launched` record: the prompt was delivered. */
  onLaunched?: (agent: ProcId) => void;
  /** Called with each host id as soon as its launch returns; save the newest on the run. */
  onHostId?: (hostId: string) => void;
  /** Awaited before `done` resolves (the turn-end subagent refresh). */
  beforeSettle?: (info: { code: number; sessionId: string | null }) => Promise<void>;
  beforeSettleTimeoutMs?: number;
  host?: OneshotHostSeams;
}

/** What each host is launched with. */
export interface OpencodeHostLaunch {
  argv: string[];
  /** The agent's whole environment. */
  env: Record<string, string>;
  /** The text for the agent's stdin: the prompt, unchanged. */
  stdin: string;
}

/**
 * The argv, environment and stdin of an OpenCode turn on a host: `launchTmux` made the same ones into a tmux
 * `new-session` (argv inside `"$@" < prompt`, this process's PATH and the harness env map as `-e` pairs on top of
 * the tmux server's environment). `processEnv` is this process's environment (a test passes its own).
 */
export function buildOpencodeHostLaunch(
  opts: Pick<OpencodeHostLaunchOptions, "argv" | "env" | "promptText">,
  processEnv: Record<string, string | undefined> = process.env,
): OpencodeHostLaunch {
  const env = childEnv(opts.env, processEnv);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return { argv: [...opts.argv], env: out, stdin: opts.promptText };
}

// -- the driver --------------------------------------------------------------------------------------------------------

/** What a `SpawnedAgent` over OpenCode's hosts also offers its owner. `hostId` is the newest host of the run. */
export interface OpencodeRunAgent {
  readonly hostId: string;
  kill(): void;
  writeInput(line: string): boolean;
  readonly done: Promise<number>;
  stop(timeoutMs?: number): Promise<boolean>;
  detach(): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const t = setTimeout(() => resolve(undefined), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        console.error("[opencode-run] settle hook failed:", e);
        resolve(undefined);
      },
    );
  });
}

/**
 * v2 often drops a turn's final `step_finish` (spike Q3b: 7 of 10 runs), so the chip would under-count the last
 * step. When a v2 turn exits 0 with fewer `step_finish` than `step_start` lines, re-read the turn's usage from
 * `session export` and emit it as the run's final usage sentinel. A reattached turn has no argv, so it skips this.
 */
async function reconcileUsage(a: {
  parser: OpencodeRunParser;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  runId: string;
  onChunk: ChunkHandler;
}): Promise<void> {
  const sessionId = a.parser.result().sessionId;
  if (!sessionId) return;
  const stats = a.parser.stats();
  if (stats.stepFinishes >= stats.stepStarts) return;
  const { runOpencodeExport, exportTurnUsage } = await import("./opencode-export.ts");
  const exp = await runOpencodeExport({
    sessionId,
    bin: a.argv[0] ?? "opencode",
    env: a.env,
    cwd: a.cwd,
    major: 2,
    standalone: a.argv.includes("--standalone"),
    timeoutMs: RECONCILE_EXPORT_TIMEOUT_MS,
  });
  if (!exp) return;
  const usage = exportTurnUsage(exp);
  if (!usage) return;
  const s = stats.usage;
  if (
    usage.input === s.input && usage.output === s.output && usage.reasoning === s.reasoning
    && usage.cacheRead === s.cacheRead && usage.cacheWrite === s.cacheWrite && usage.cost === s.cost
  ) return;
  a.onChunk("status", FX_USAGE_STATUS_PREFIX + JSON.stringify(opencodeUsagePayload(usage)), `${OPENCODE_RUN_KIND}:${a.runId}:usage-reconciled`);
}

/** The id of the breadcrumb row; the same on a reattach, so a second post of it is the same row. */
function freshRetryRowId(runId: string): string {
  return `${OPENCODE_RUN_KIND}:${runId}:fresh-retry`;
}

/**
 * Start one OpenCode turn on a host and follow it. A first host that ends with "Session not found" (a v1 resume of
 * an id OpenCode does not know) is followed by exactly one more, started with `freshArgv` and the same message id.
 * `done` rejects with `OneshotHostLostError` when a host is gone with no end in its log (§3.3 rows 6 and 8).
 */
export async function spawnOpencodeOnHost(opts: OpencodeHostLaunchOptions): Promise<OpencodeRunAgent> {
  const model = opts.model ?? opencodeModelFromArgv(opts.argv);
  let stopped = false;
  let detached = false;
  /** How a Stop was asked for; applied to a second host that was still being launched when it was. */
  const stopWith: { how: { kind: "kill" } | { kind: "stop"; timeoutMs: number | undefined } | null } = { how: null };

  /** One attempt: the host, its parser, and what it was launched with. */
  interface Attempt {
    agent: OneshotHostAgent;
    parser: OpencodeRunParser;
    argv: string[];
    env: Record<string, string>;
  }
  const begin = async (attempt: number, argv: string[]): Promise<Attempt> => {
    const launch = buildOpencodeHostLaunch({ argv, env: opts.env, promptText: opts.promptText });
    let parser: OpencodeRunParser | null = null;
    const agent = await startOneshotOnHost(
      opencodeAdapter({ major: opts.major, model, attempt, onSubagent: opts.onSubagent, capture: (p) => (parser = p) }),
      {
        dataDir: opts.dataDir,
        taskId: opts.taskId,
        runId: opts.runId,
        argv: launch.argv,
        cwd: opts.cwd,
        env: launch.env,
        prompt: { msg: opts.messageId, text: launch.stdin },
        onChunk: opts.onChunk,
        onSessionId: opts.onSessionId,
        onLaunched: opts.onLaunched,
        onHostId: opts.onHostId,
        host: opts.host,
      },
    );
    // `createParser` runs while the run is made, before `startOneshotOnHost` returns.
    return { agent, parser: parser as unknown as OpencodeRunParser, argv: launch.argv, env: launch.env };
  };

  let current = await begin(1, opts.argv);

  /** The second host. A launch that is refused because the first host has not quite left yet is tried again for a few seconds. */
  const relaunch = async (freshArgv: string[]): Promise<Attempt | null> => {
    const deadline = Date.now() + RELAUNCH_WAIT_MS;
    for (;;) {
      if (stopped || detached) return null;
      try {
        return await begin(2, freshArgv);
      } catch (e) {
        if (e instanceof HostLaunchRefusedError && Date.now() < deadline) {
          await sleep(RELAUNCH_POLL_MS);
          continue;
        }
        opts.onChunk("stderr", `failed to start opencode session: ${e instanceof Error ? e.message : String(e)}`, `${OPENCODE_RUN_KIND}:${opts.runId}:a2:launch-failed`);
        return null;
      }
    }
  };

  const done = (async (): Promise<number> => {
    let code = await current.agent.done;
    const fresh = opts.freshArgv && opts.freshArgv.length > 0 ? opts.freshArgv : null;
    if (code !== 0 && fresh && !stopped && !detached && current.parser.result().resumeNotFound) {
      opts.onChunk("status", opencodeResumeFailedStatusLine(resumeIdFrom(opts.argv)), freshRetryRowId(opts.runId));
      const second = await relaunch(fresh);
      if (second) {
        current = second;
        // A Stop or a detach that came in while the second host was being launched found only the first, finished
        // host to act on: it is carried out on the second now (its launch cannot be called back).
        if (detached) second.agent.detach();
        else if (stopWith.how?.kind === "kill") second.agent.kill();
        else if (stopWith.how?.kind === "stop") void second.agent.stop(stopWith.how.timeoutMs);
        code = await second.agent.done;
      } else {
        code = 1;
      }
    }
    if (code === 0 && opts.major === 2 && !detached) {
      await withTimeout(
        reconcileUsage({ parser: current.parser, argv: current.argv, env: current.env, cwd: opts.cwd, runId: opts.runId, onChunk: opts.onChunk }),
        RECONCILE_EXPORT_TIMEOUT_MS + 2_000,
      );
    }
    if (opts.beforeSettle && !detached) {
      const hook = opts.beforeSettle;
      const sessionId = current.parser.result().sessionId;
      await withTimeout(Promise.resolve().then(() => hook({ code, sessionId })), opts.beforeSettleTimeoutMs ?? BEFORE_SETTLE_TIMEOUT_MS);
    }
    return code;
  })();
  done.catch(() => {}); // an owner that never awaits it must not cause an unhandled rejection

  return {
    get hostId() {
      return current.agent.hostId;
    },
    kill: () => {
      stopped = true;
      stopWith.how ??= { kind: "kill" };
      current.agent.kill();
    },
    // `opencode run` takes no input mid-turn; follow-ups are fresh `-s` turns (new run rows) queued by the orchestrator.
    writeInput: () => false,
    done,
    stop: (timeoutMs) => {
      stopped = true;
      stopWith.how = { kind: "stop", timeoutMs };
      return current.agent.stop(timeoutMs);
    },
    detach: () => {
      detached = true;
      current.agent.detach();
    },
  };
}

export interface OpencodeReattachOptions {
  dataDir: string;
  runId: string;
  major: 1 | 2;
  /** The run's `host_id` (the newest host); omitted, the hosts are found by run id. */
  hostId?: string;
  /** The run's `provider/model` id when known (a reattach has no argv), for the 402 hint. */
  model?: string | null;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  onSubagent?: (n: OpencodeSubagentNotice) => void;
  onLaunched?: (agent: ProcId) => void;
  beforeSettle?: OpencodeHostLaunchOptions["beforeSettle"];
  beforeSettleTimeoutMs?: number;
  client?: OneshotHostSeams["client"];
}

/** The time of the first record of a host's log. Infinity when its log cannot be read. Only a tie-break (see {@link hostsOldestFirst}). */
async function hostStartedAt(dataDir: string, hostId: string): Promise<number> {
  let at = Number.POSITIVE_INFINITY;
  let got = false;
  try {
    await forEachLogFromAsync(dataDir, hostId, 0, (rec) => {
      if (got) return;
      got = true;
      at = rec.at;
    }, { cancelled: () => got });
  } catch {
    /* no log: it sorts last */
  }
  return at;
}

/** Whether a host's output ends in the "Session not found" resume failure: the host that was followed by the relaunch. */
async function hostEndedWithResumeFailure(dataDir: string, hostId: string): Promise<boolean> {
  const parser = createOpencodeRunParser({ major: 1, model: null, attempt: 1 });
  try {
    await forEachLogFromAsync(dataDir, hostId, 0, (rec) => {
      if (rec.k === "out" || rec.k === "err") parser.line(rec.k, rec.line, () => {});
    });
  } catch {
    return false;
  }
  return parser.result().resumeNotFound;
}

/**
 * The hosts of a run in the order they were launched, without trusting a wall clock (a step of it between the two
 * launches would swap them). The run's `host_id` (`newestHostId`) is the newest; what came before it, and the
 * order of all of them when it is not known, is the host that ended with the resume failure first (the relaunch
 * exists because of it), and only then, as a tie-break, the time of each host's first record.
 */
async function hostsOldestFirst(dataDir: string, ids: string[], newestHostId?: string): Promise<string[]> {
  if (ids.length < 2) return ids;
  const stamped = await Promise.all(
    ids.map(async (id) => ({ id, failed: await hostEndedWithResumeFailure(dataDir, id), at: await hostStartedAt(dataDir, id) })),
  );
  const rank = (h: { id: string; failed: boolean }): number => (h.id === newestHostId ? 2 : h.failed ? 0 : 1);
  return stamped.sort((a, b) => rank(a) - rank(b) || a.at - b.at || a.id.localeCompare(b.id)).map((h) => h.id);
}

/**
 * Follow an OpenCode turn whose hosts exist: replay the log of each host of the run from record 1, oldest first,
 * through the same parser (the session id is reported again), then go live on the newest. A run has two hosts
 * only after the "Session not found" relaunch; the first one's rows and the breadcrumb come back first. Null when
 * no host belongs to the run (§3.3 row 8). A reattached turn has no argv: it never relaunches and never reconciles usage.
 */
export async function reattachOpencodeOnHost(opts: OpencodeReattachOptions): Promise<OpencodeRunAgent | null> {
  const found = await findHostsOfRun(opts.dataDir, opts.runId);
  const all = opts.hostId && !found.includes(opts.hostId) ? [...found, opts.hostId] : found;
  if (all.length === 0) return null;
  const ids = await hostsOldestFirst(opts.dataDir, all, opts.hostId);
  let detached = false;
  /** A Stop asked for while an earlier host was still being replayed: it is applied to the newest host once it is attached. */
  let stopAsked = false;
  let resumeId = "";
  let parser: OpencodeRunParser | null = null;
  const attach = async (hostId: string, attempt: number): Promise<OneshotHostAgent> => {
    const agent = await attachOneshotOnHost(
      opencodeAdapter({ major: opts.major, model: opts.model ?? null, attempt, onSubagent: opts.onSubagent, capture: (p) => (parser = p) }),
      {
        dataDir: opts.dataDir,
        runId: opts.runId,
        hostId,
        onChunk: opts.onChunk,
        onSessionId: opts.onSessionId,
        onLaunched: (agentId) => {
          if (attempt === 1) resumeId = resumeIdFromCmd(agentId.cmd);
          opts.onLaunched?.(agentId);
        },
        client: opts.client,
      },
    );
    return agent!;
  };

  let current = await attach(ids[0]!, 1);
  const done = (async (): Promise<number> => {
    for (let i = 1; i < ids.length; i++) {
      // The earlier host was followed by another: it ended with the resume failure (or its log had no end and the
      // relaunch happened anyway). Its rows are replayed; its verdict is not the run's.
      await current.done.catch(() => {});
      if (detached) return new Promise<number>(() => {});
      if (i === 1) opts.onChunk("status", opencodeResumeFailedStatusLine(resumeId), freshRetryRowId(opts.runId));
      current = await attach(ids[i]!, i + 1);
      if (stopAsked) current.kill();
    }
    const code = await current.done;
    const last = parser as OpencodeRunParser | null;
    if (opts.beforeSettle && !detached && last) {
      const hook = opts.beforeSettle;
      const sessionId = last.result().sessionId;
      await withTimeout(Promise.resolve().then(() => hook({ code, sessionId })), opts.beforeSettleTimeoutMs ?? BEFORE_SETTLE_TIMEOUT_MS);
    }
    return code;
  })();
  done.catch(() => {});

  return {
    // The newest host of the run, also while an earlier one is still being replayed.
    get hostId() {
      return ids[ids.length - 1]!;
    },
    kill: () => {
      stopAsked = true;
      current.kill();
    },
    writeInput: () => false,
    done,
    stop: (timeoutMs) => {
      stopAsked = true;
      return current.stop(timeoutMs);
    },
    detach: () => {
      detached = true;
      current.detach();
    },
  };
}
