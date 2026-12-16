// The one-shot runner over the agent host (docs/plans/agent-host-claude-sdk.md T41, §3.1, §3.3 rows
// 4 to 8, F36, P3, P14). It is generic: a per-CLI adapter (`codex-exec.ts` first; Gemini, Copilot and
// OpenCode 1.x add theirs in T52 and T53) says how its line output becomes chunks; this file does the rest.
//
//   launch   `startOneshotOnHost` starts a `oneshot` host through `launchHost`: the adapter's argv,
//            environment and working directory exactly as given, the prompt as `first` (the host feeds it
//            on stdin and closes stdin, then records every output line and the exit code).
//   replay   `OneshotRun` is the ONE path every record takes, live or replayed: the client delivers the
//            log from record 1 and each record goes through `OneshotRun.feed`. A core that restarts runs the
//            same code over the same records and gets the same rows (P3).
//   ids      every chunk gets `<kind>:<run id>:<record seq>:<index>`: deterministic, unique across runs and
//            turns (F36: today's parsers repeat ids such as `item_0` on every turn), and non-JSON lines
//            have one too.
//   thread   the adapter reports a session or thread id whenever one appears in the stream, replay
//            included, so a crash before the id was saved loses nothing: a reattach finds it again.
//   settle   the adapter's terminal event settles the run at once (as the earlier drivers did) and the driver then
//            sends `stop` if the agent has not exited a moment later, so a CLI that prints its last event and lingers (a child holding its pipes, a hung
//            shutdown) still ends and its host leaves; lines that arrive until the `exit` record still become
//            rows. Otherwise the `exit` record settles it with the real exit code, and `fail` fails it with the message.
//            Losing the connection never settles anything (§7.1); a host that is gone with no end record
//            rejects `done` with `OneshotHostLostError` and the caller applies §3.3 rows 6 and 8.
//   stop     `kill()` sends the `stop` command; the host signals the agent's process group (SIGINT, SIGTERM
//            after 5 s, SIGKILL after 10 s, `host/pipe-mode.ts`) and records `exit`; `stop()` waits for it.

import { statSync } from "node:fs";
import type { RunEventStream } from "../shared/types.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import { HostClient, forEachLogFromAsync, type HostClientOptions } from "./host/client.ts";
import { launchHost, type LaunchHostOptions } from "./host/launcher.ts";
import { hostPaths } from "./host/paths.ts";
import type { HostRecord, ProcId } from "./host/protocol.ts";
import { classifyProcess, readProcId } from "./host/process-tree.ts";
import { listHosts, readHostState } from "./host/registry.ts";

/** After the agent's `exit` record the host still closes its socket and leaves: `done` waits for that, so the
 *  next turn of the task, started the moment `done` settles, never meets the old host (`launchHost` refuses a
 *  task whose host is alive). A host that has not gone by then is left to the registry (§3.2). */
export const HOST_EXIT_WAIT_MS = 3_000;
/** The wait for the host process to go starts with a short pause and doubles up to this one: a host that
 *  leaves at once costs one lookup, one that takes seconds costs a few. */
/** After the terminal event, how long the agent has to exit by itself before the driver sends `stop` for the agent's
 *  own process (`leaderOnly`: what it started stays running, and nothing of Agetor's ends it after the host leaves). A clean exit follows within
 *  moments, and a stop at that instant would turn its exit code into a signal. */
export const LINGER_STOP_GRACE_MS = 1_000;
const HOST_EXIT_POLL_MIN_MS = 40;
const HOST_EXIT_POLL_MAX_MS = 250;

// -- the adapter ------------------------------------------------------------------------------------------

/** Emit one chunk of the line being parsed. `rowKey` names a row that a later line updates in place; it is
 *  stored as `<kind>:<run id>:<rowKey>`, so it can never repeat across runs. Without it the id is
 *  `<kind>:<run id>:<record seq>:<index>`. */
export type OneshotEmit = (stream: RunEventStream, data: string, rowKey?: string) => void;

export interface OneshotLineResult {
  /** The agent's own conversation id (Codex `thread_id`). Reported again, it is a no-op unless it changed. */
  sessionId?: string;
}

/** What the `exit` record says, plus whether a stop was asked for in this run (a `cmd` record of type `stop`). */
export interface OneshotExit {
  code: number | null;
  signal: string | null;
  stopped: boolean;
}

/** The per-run parser of one CLI. It is fed the run's `out` and `err` lines in log order, whether live or
 *  replayed, and keeps whatever state it needs; it must be deterministic in its input. */
export interface OneshotParser {
  /** One output line (never empty of meaning: the adapter drops what it ignores). */
  line(stream: "out" | "err", text: string, emit: OneshotEmit): OneshotLineResult | void;
  /** The agent has exited: emit what is left (a limit, the "ended unexpectedly" notice) and return the exit code to
   *  settle with, which is the code of the turn's own terminal event when there was one. */
  exit(info: OneshotExit, emit: OneshotEmit): number | Promise<number>;
  /** The code of the event that ended the turn, once one was seen. A run whose host is lost after it still
   *  settles with it; without it a lost host is an error for the caller to judge. */
  finished?(): number | null;
  /** The host is gone and the log holds no `exit`, but the turn did end in the stream (the adapter has no `finished` because it settles
   *  at the exit, where more is read). Emit what the exit would have and return the code to settle with; null when the turn did not end. */
  lost?(emit: OneshotEmit): number | Promise<number> | null;
  /** The agent never started. Default: a stderr chunk `failed to start <kind>: <message>` and code 1. */
  fail?(message: string, emit: OneshotEmit): number;
}

export interface OneshotAdapter {
  /** The CLI's name: the first part of every chunk id, and in the default failure text. */
  readonly kind: string;
  createParser(ctx: { runId: string }): OneshotParser;
}

/** `<kind>:<run>:<record seq>:<index>`. */
export function oneshotChunkId(kind: string, runId: string, seq: number, index: number): string {
  return `${kind}:${runId}:${seq}:${index}`;
}

// -- one run: the single path of every record ---------------------------------------------------------------

export interface OneshotRunOptions {
  adapter: OneshotAdapter;
  runId: string;
  onChunk: ChunkHandler;
  /** Called with the conversation id every time it first appears or changes, replay included. */
  onSessionId?: (id: string) => void;
  /** The first `launched` record: the agent is running, so its prompt was delivered (§3.3). */
  onLaunched?: (agent: ProcId) => void;
  /** The run settled at the adapter's terminal event, before the agent's `exit` record: the owner ends the
   *  agent (it may linger) and the host. Called once, with the code the run settled with. */
  onFinished?: (code: number) => void;
}

/** The host is gone and its log holds no end of the run. `sawStarting` and `sawLaunched` tell §3.3 row 6
 *  (`starting` without `launched`: a one-shot agent is not started again, the message is `uncertain`) from row 8. */
export class OneshotHostLostError extends Error {
  readonly hostId: string;
  readonly reason: string;
  readonly sawStarting: boolean;
  readonly sawLaunched: boolean;
  constructor(hostId: string, reason: string, sawStarting: boolean, sawLaunched: boolean) {
    super(`the agent host ${hostId} is gone with no end of the run in its log (${reason})`);
    this.name = "OneshotHostLostError";
    this.hostId = hostId;
    this.reason = reason;
    this.sawStarting = sawStarting;
    this.sawLaunched = sawLaunched;
  }
}

export interface OneshotRun {
  /** Take the next record. Records that do not concern a one-shot run are ignored. */
  feed(rec: HostRecord): void;
  /** Resolves with the exit code once the run settled; rejects when the host was lost (`lose`). */
  readonly done: Promise<number>;
  /** Resolves when the log holds the agent's `exit` (or `fail`), or when the host was lost. */
  readonly ended: Promise<void>;
  readonly settled: boolean;
  /** `exit` or `fail` has been seen. */
  readonly hasEnd: boolean;
  readonly sawStarting: boolean;
  readonly sawLaunched: boolean;
  /** The host is gone: reject `done` unless the run already settled. */
  lose(hostId: string, reason: string): void;
}

export function createOneshotRun(opts: OneshotRunOptions): OneshotRun {
  const { adapter, runId } = opts;
  const parser = adapter.createParser({ runId });
  let resolveDone!: (code: number) => void;
  let rejectDone!: (e: Error) => void;
  const done = new Promise<number>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });
  done.catch(() => {}); // a caller that never awaits it must not cause an unhandled rejection
  let resolveEnded!: () => void;
  const ended = new Promise<void>((res) => {
    resolveEnded = res;
  });
  let settled = false;
  let hasEnd = false;
  let sawStarting = false;
  let sawLaunched = false;
  let stopped = false;
  let lastSession: string | null = null;
  let lastSeq = 0;

  const emitFor = (seq: number): OneshotEmit => {
    let index = 0;
    return (stream, data, rowKey) => {
      const id = rowKey === undefined ? oneshotChunkId(adapter.kind, runId, seq, index++) : `${adapter.kind}:${runId}:${rowKey}`;
      opts.onChunk(stream, data, id);
    };
  };
  const settle = (code: number): void => {
    if (settled) return;
    settled = true;
    resolveDone(code);
  };
  const end = (): void => {
    hasEnd = true;
    resolveEnded();
  };

  const onLine = (rec: HostRecord & { k: "out" | "err" }): void => {
    lastSeq = Math.max(lastSeq, rec.seq);
    const emit = emitFor(rec.seq);
    let result: OneshotLineResult | void;
    try {
      result = parser.line(rec.k, rec.line, emit);
    } catch (e) {
      emit("stderr", `could not read a line of ${adapter.kind} output: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (result?.sessionId && result.sessionId !== lastSession) {
      lastSession = result.sessionId;
      opts.onSessionId?.(result.sessionId);
    }
    if (settled) return;
    const finishedCode = parser.finished?.() ?? null;
    if (finishedCode === null) return;
    // The turn ended in the stream. Whatever the process does now is not part of the answer: settle, and let the
    // owner end it. Later lines are still fed (they become rows) until the `exit` record.
    settle(finishedCode);
    opts.onFinished?.(finishedCode);
  };

  const onExit = (rec: HostRecord & { k: "exit" }): void => {
    end();
    if (settled) return;
    const emit = emitFor(rec.seq);
    let code: number | Promise<number>;
    try {
      code = parser.exit({ code: rec.code, signal: rec.signal, stopped }, emit);
    } catch (e) {
      emit("stderr", `could not settle the ${adapter.kind} run: ${e instanceof Error ? e.message : String(e)}`);
      code = rec.code !== null && rec.code > 0 ? rec.code : 1;
    }
    void Promise.resolve(code).then(settle, (e: unknown) => {
      if (settled) return;
      settled = true;
      rejectDone(e instanceof Error ? e : new Error(String(e)));
    });
  };

  const onFail = (rec: HostRecord & { k: "fail" }): void => {
    end();
    if (settled) return;
    const emit = emitFor(rec.seq);
    if (parser.fail) {
      settle(parser.fail(rec.message, emit));
      return;
    }
    emit("stderr", `failed to start ${adapter.kind}: ${rec.message}`);
    settle(1);
  };

  return {
    feed(rec) {
      switch (rec.k) {
        case "starting":
          sawStarting = true;
          return;
        case "launched":
          if (!sawLaunched) {
            sawLaunched = true;
            opts.onLaunched?.(rec.agent);
          }
          return;
        case "cmd":
          if (rec.type === "stop") stopped = true;
          return;
        case "out":
        case "err":
          onLine(rec);
          return;
        case "exit":
          onExit(rec);
          return;
        case "fail":
          onFail(rec);
          return;
        default:
          return;
      }
    },
    done,
    ended,
    get settled() {
      return settled;
    },
    get hasEnd() {
      return hasEnd;
    },
    get sawStarting() {
      return sawStarting;
    },
    get sawLaunched() {
      return sawLaunched;
    },
    lose(hostId, reason) {
      if (hasEnd) return;
      resolveEnded();
      if (settled) return;
      const finishedCode = parser.finished?.() ?? null;
      if (finishedCode !== null) {
        // The turn ended in the stream; only the exit record is missing. That is an answer, not a loss.
        settle(finishedCode);
        return;
      }
      if (parser.lost) {
        // An adapter that settles at the exit: the same answer, finished here with what the exit would have read.
        let lostCode: number | Promise<number> | null = null;
        try {
          lostCode = parser.lost(emitFor(lastSeq + 1));
        } catch {
          lostCode = null;
        }
        if (lostCode !== null) {
          settled = true;
          void Promise.resolve(lostCode).then(resolveDone, (e: unknown) => rejectDone(e instanceof Error ? e : new Error(String(e))));
          return;
        }
      }
      settled = true;
      rejectDone(new OneshotHostLostError(hostId, reason, sawStarting, sawLaunched));
    },
  };
}

// -- the driver ----------------------------------------------------------------------------------------------------

/** What a `SpawnedAgent` over a host also offers its owner. */
export interface OneshotHostAgent extends SpawnedAgent {
  readonly hostId: string;
  /** Send `stop` and wait for the agent's `exit` record. True when it was seen (or the run was over), false
   *  when `timeoutMs` passed first (the host may be unreachable: the stop stays queued and is sent on reconnect). */
  stop(timeoutMs?: number): Promise<boolean>;
  /** Ask the host to end the agent's own process and nothing it started (`leaderOnly`): the stop of a lingering agent. Its background
   *  commands keep running, and nothing of Agetor's ends them afterwards (the user does, by other means). A no-op once the run has ended. */
  stopLeader(): void;
  /** Close the connection and nothing else: the run goes on in its host (a core that quits and keeps its agents). */
  detach(): void;
}

/** How a test or a special build changes the host launch. */
export type OneshotHostSeams = Pick<
  LaunchHostOptions,
  "hostCommand" | "hostCommandOptions" | "hostEnv" | "buildId" | "platform" | "launchWaitMs" | "pollMs" | "table" | "spawn"
> & { client?: Partial<HostClientOptions> };

export interface OneshotAttachOptions {
  dataDir: string;
  runId: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  onLaunched?: (agent: ProcId) => void;
  client?: Partial<HostClientOptions>;
  /** How long the agent may linger after its terminal event before `stop` is sent. Default `LINGER_STOP_GRACE_MS`. */
  lingerGraceMs?: number;
}

export interface OneshotStartOptions extends Omit<OneshotAttachOptions, "client"> {
  taskId: string;
  argv: string[];
  cwd: string;
  /** The agent's whole environment: exactly this. */
  env: Record<string, string | undefined>;
  /** The prompt and its `queued_inputs` id (P20); the host feeds `text` on stdin and closes it. Omit for an agent that reads no prompt. */
  prompt?: { msg: string; text: string };
  /** Exact strings the host replaces with `[redacted]` in every output line before it is logged. */
  redact?: string[];
  /** Told the host id as soon as the launch returns, to be saved on the run (`runs.host_id`). */
  onHostId?: (hostId: string) => void;
  host?: OneshotHostSeams;
}

export interface HostGoneSeams {
  readProc?: typeof readProcId;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Resolve when the host process recorded in `<id>.json` is gone, or after `maxMs`. No state file: nothing to wait for. */
export async function hostProcessGone(dataDir: string, hostId: string, maxMs: number, seams: HostGoneSeams = {}): Promise<void> {
  const st = readHostState(dataDir, hostId);
  if (st.kind !== "ok") return;
  const readProc = seams.readProc ?? readProcId;
  const sleep = seams.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = seams.now ?? Date.now;
  const deadline = now() + maxMs;
  let pause = HOST_EXIT_POLL_MIN_MS;
  for (;;) {
    const verdict = classifyProcess(st.state.host, await readProc(st.state.host.pid));
    const left = deadline - now();
    if (verdict === "gone" || verdict === "reused" || left <= 0) return;
    await sleep(Math.min(pause, left));
    pause = Math.min(pause * 2, HOST_EXIT_POLL_MAX_MS);
  }
}

/** Where a run's `onFinished` goes: the run is made before the client it must end exists, so `wire` fills this in. */
interface FinishedHook {
  fire: () => void;
  readonly graceMs: number;
}

function wire(dataDir: string, hostId: string, client: HostClient | null, run: OneshotRun, stopId: string, finished: FinishedHook): OneshotHostAgent {
  // The turn ended in the stream (the run settled). An agent that has not exited a moment later lingers: ask the
  // host to end that process (and only it: a background command the agent started keeps running, and nothing of Agetor's ends it
  // afterwards, agent-host.md "No clock ends work").
  // A host that cannot be reached keeps the command queued for the reconnect.
  const stopLeader = (): void => {
    if (!client || run.hasEnd) return;
    client.send({ id: `${stopId}-linger`, type: "stop", leaderOnly: true }).catch(() => {});
  };
  finished.fire = () => {
    const timer = setTimeout(stopLeader, finished.graceMs);
    timer.unref?.();
  };
  if (client) {
    client.on("record", (rec) => {
      run.feed(rec);
      // The agent's end is the last thing the log holds: no more records to wait for. Closed after this
      // delivery has finished, so a caller that is handing us several records is not cut off.
      if (run.hasEnd) queueMicrotask(() => client.close());
    });
    client.on("gone", ({ reason }) => run.lose(hostId, reason));
    void client.connect(0);
  }
  const done = run.done.then(async (code) => {
    await hostProcessGone(dataDir, hostId, HOST_EXIT_WAIT_MS);
    return code;
  });
  done.catch(() => {}); // as for `run.done`: an owner that never awaits it must not cause an unhandled rejection
  const stop = async (timeoutMs?: number): Promise<boolean> => {
    if (run.hasEnd) return true;
    if (client) client.send({ id: stopId, type: "stop" }).catch(() => {}); // refused, closed or gone: the wait below decides
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = timeoutMs === undefined ? new Promise<boolean>(() => {}) : new Promise<boolean>((r) => (timer = setTimeout(() => r(false), timeoutMs)));
      return await Promise.race([run.ended.then(() => true), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  return {
    hostId,
    kill: () => {
      void stop();
    },
    stopLeader,
    // `codex exec` and its kin take no input mid-turn: a follow-up is a fresh run with its own host.
    done,
    stop,
    detach: () => client?.close(),
  };
}

/** Every host whose state file names `runId` as its run, newest first. A run has more than one only when
 *  §3.3 row 6 started it again after a first host that never launched its agent. */
export async function findHostsOfRun(dataDir: string, runId: string): Promise<string[]> {
  const found: Array<{ id: string; mtime: number }> = [];
  for (const h of await listHosts(dataDir)) {
    if (!h.hasState) continue;
    const st = readHostState(dataDir, h.id);
    if (st.kind !== "ok" || st.state.runId !== runId || st.state.mode !== "oneshot") continue;
    let mtime = 0;
    try {
      mtime = statSync(hostPaths(dataDir, h.id).state).mtimeMs;
    } catch {
      /* gone meanwhile: sorts last */
    }
    found.push({ id: h.id, mtime });
  }
  found.sort((a, b) => b.mtime - a.mtime || a.id.localeCompare(b.id));
  return found.map((f) => f.id);
}

/**
 * Follow a run whose host exists already: a core that restarted, or one that found the host by run id.
 * The whole log is replayed through the same parser from record 1 (P3), so the rows and the conversation id
 * come out as in an uninterrupted run, then the run goes live. `hostId` omitted: looked up by run id;
 * null when there is no host for it (the caller applies §3.3 row 8). For a host that is dead and whose log
 * holds the end, `done` settles from the log alone.
 */
export async function attachOneshotOnHost(
  adapter: OneshotAdapter,
  opts: OneshotAttachOptions & { hostId?: string },
): Promise<OneshotHostAgent | null> {
  const hostId = opts.hostId ?? (await findHostsOfRun(opts.dataDir, opts.runId))[0];
  if (!hostId) return null;
  const finished: FinishedHook = { fire: () => {}, graceMs: opts.lingerGraceMs ?? LINGER_STOP_GRACE_MS };
  const run = createOneshotRun({ adapter, runId: opts.runId, onChunk: opts.onChunk, onSessionId: opts.onSessionId, onLaunched: opts.onLaunched, onFinished: () => finished.fire() });
  const client = new HostClient({ dataDir: opts.dataDir, id: hostId, ...opts.client });
  return wire(opts.dataDir, hostId, client, run, `stop-${opts.runId}`, finished);
}

/**
 * Start one turn on a new host and follow it. Rejects, before an agent exists, when `launchHost` refuses
 * (the task has a live host, or a launch is in progress) or cannot start a host. A host that starts but
 * never starts its agent (`fail`, or the host ended with no record) settles the run with code 1 and the
 * message in a stderr chunk, like the earlier driver did when its session could not start.
 */
export async function startOneshotOnHost(adapter: OneshotAdapter, opts: OneshotStartOptions): Promise<OneshotHostAgent> {
  const launched = await launchHost({
    dataDir: opts.dataDir,
    mode: "oneshot",
    taskId: opts.taskId,
    runId: opts.runId,
    argv: opts.argv,
    cwd: opts.cwd,
    env: opts.env,
    ...(opts.prompt ? { first: opts.prompt } : {}),
    driver: { v: 1, kind: adapter.kind },
    ...(opts.redact && opts.redact.length > 0 ? { acp: { autoReply: { kind: "none" as const }, redact: opts.redact } } : {}),
    idleMs: null,
    ...opts.host,
  });
  opts.onHostId?.(launched.id);
  const finished: FinishedHook = { fire: () => {}, graceMs: opts.lingerGraceMs ?? LINGER_STOP_GRACE_MS };
  const run = createOneshotRun({ adapter, runId: opts.runId, onChunk: opts.onChunk, onSessionId: opts.onSessionId, onLaunched: opts.onLaunched, onFinished: () => finished.fire() });
  const stopId = `stop-${opts.runId}`;
  if (launched.outcome === "failed") {
    // No agent was started. What the host managed to write is replayed through the same path; a host that
    // wrote nothing (it never ran, or the runtime copy failed) gets the failure as one record of its own.
    try {
      await forEachLogFromAsync(opts.dataDir, launched.id, 0, (rec) => run.feed(rec));
    } catch {
      /* no log */
    }
    if (!run.hasEnd) run.feed({ seq: 0, at: Date.now(), k: "fail", message: launched.message });
    return wire(opts.dataDir, launched.id, null, run, stopId, finished);
  }
  return wire(opts.dataDir, launched.id, new HostClient({ dataDir: opts.dataDir, id: launched.id, ...opts.host?.client }), run, stopId, finished);
}
