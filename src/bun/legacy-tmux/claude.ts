// Old Claude runs after the update (T54, plan §7.5 rows 4 to 9).
//
// An earlier Agetor ran `claude` as a REPL in a tmux pane and read its transcript. The transcript is a file and
// the process is in the process table, so neither needs tmux:
//
//   turn running              follow the transcript through the same tailer a live run uses, settle at its end
//   waiting on a question     the open question is in the transcript: end claude, settle; the next message resumes
//   waiting on a permission   it was only on the screen and looks like a long tool call: never ended by a clock
//   turn over, background work follow until the process table and the subagent rows show nothing running, then end it
//   idle, no background work  end it, when its session id is in this database (`sweepIdleClaude`)
//   Stop, delete, ...         end the VERIFIED process (`LegacyClaudeSession.endNow`)
//
// No clock decides whether work is still going: the only timers here are short polls that stop when the process
// is gone, the session is ended, or nothing is left running.

import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { ChunkHandler, SpawnedAgent } from "../agent-types.ts";
import { toClaudeModeString } from "../claude-modes.ts";
import { jsonlPathFor } from "../claude-session-path.ts";
import {
  DETACHED_BACKEND,
  attachTailer,
  disposeTailerState,
  drainTranscript,
  firePendingEndTurn,
  makeTailerState,
  turnInFlight,
  type SessionBackend,
  type SessionLiveness,
  type TailerState,
} from "../claude-session-tailer.ts";
import { orphanRunningSubagents } from "../claude-subagents.ts";
import { isToolShellCommand } from "../claude-tool-shells.ts";
import { READ_NOFOLLOW } from "../no-follow.ts";
import { LineSplitter } from "./lines.ts";
import {
  ancestorsOf,
  endLegacyProcess,
  findClaudeSessions,
  findRunProcesses,
  noteFollowerFailure,
  snapshotOf,
  stillThere,
  type AgentMatch,
  type ProcessDeps,
} from "./processes.ts";

/** What the run keeps showing while an old Claude turn runs: a permission prompt was only on the screen and looks
 *  the same as a long tool call, so nothing here can tell them apart (plan §7.5). T63 renders it. */
export const LEGACY_STARTED_BEFORE_UPDATE_NOTE =
  "Started before the update. If it looks stuck, press Stop; your next message continues it.";

export interface ClaudeFollowOptions {
  deps: ProcessDeps;
  taskId: string;
  runId: string;
  cwd: string;
  sessionId: string;
  configDir: string | null;
  mode: string | null;
  onChunk: ChunkHandler;
  /** Every line id saved for this task (all its runs). */
  seenLineUuids: Set<string>;
  /** Line ids saved for THIS run: an end of turn of an earlier run never settles it. */
  currentRunLineUuids: Set<string>;
  /** Whether a `running` subagent row of the task is left. */
  hasRunningSubagents: (taskId: string) => Promise<boolean>;
  /** Called once claude is gone (the caller sweeps an idle tmux server). */
  afterSettle?: () => Promise<void>;
  /** How often the process table and the subagent rows are read once the turn is over. */
  pollMs?: number;
}

/** One old Claude session this core is still holding on to. */
export interface LegacyClaudeSession {
  taskId: string;
  runId: string;
  sessionId: string;
  /** True from the start until claude has been ended (or went by itself). */
  alive(): boolean;
  /** Resolves when claude is gone and the tailer is detached. */
  whenGone: Promise<void>;
  /** End the turn's follower and claude (Stop, delete, archive, harness switch, quit). */
  endNow(): Promise<void>;
}

export type ClaudeFollow =
  | { kind: "orphan"; reason: "gone-no-end" | "no-transcript" | "unreadable" }
  | {
      kind: "follow";
      agent: Pick<SpawnedAgent, "kill" | "writeInput" | "done">;
      session: LegacyClaudeSession;
    };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// -- the process as a session backend ------------------------------------------------------------------------------

/** The tailer's view of the agent: the process table, with the identity of the process it matched. */
function processBackend(getMatches: () => AgentMatch[], lookupCertain: () => boolean, deps: ProcessDeps): SessionBackend {
  return {
    kind: "legacy-process",
    describe: () => "session started before the update",
    async liveness(): Promise<SessionLiveness> {
      // Nothing matched because the process table could not be read is not "gone": a death watch counts only a
      // definite "gone", and a transient `ps` failure must never read as a death.
      if (getMatches().length === 0 && !lookupCertain()) return "unreachable";
      const alive = await stillThere(getMatches(), deps);
      return alive === "unknown" ? "unreachable" : alive ? "alive" : "gone";
    },
    agentPid: () => getMatches()[0]?.proc.pid ?? null,
    async interrupt() {
      for (const m of getMatches()) await endLegacyProcess(m.proc, deps);
    },
    async close() {
      for (const m of getMatches()) await endLegacyProcess(m.proc, deps);
    },
  };
}

// -- the open question ---------------------------------------------------------------------------------------------------

/** Reads a transcript from where it left off and says whether an `AskUserQuestion` call is still unanswered. */
export class QuestionScanner {
  private offset = 0;
  private readonly splitter = new LineSplitter();
  private readonly decoder = new StringDecoder("utf8");
  private readonly open = new Map<string, string>();

  constructor(private readonly file: string) {}

  private take(line: string): void {
    let evt: { type?: string; message?: { content?: unknown } };
    try {
      evt = JSON.parse(line) as typeof evt;
    } catch {
      return;
    }
    const content = evt.message?.content;
    if (!Array.isArray(content)) {
      // A person's own message after a question is its answer, whatever form it took.
      if (evt.type === "user" && typeof content === "string" && content.trim() !== "") this.open.clear();
      return;
    }
    for (const b of content as Array<Record<string, unknown>>) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_use" && b.name === "AskUserQuestion" && typeof b.id === "string") this.open.set(b.id, "ask");
      else if (b.type === "tool_result" && typeof b.tool_use_id === "string") this.open.delete(b.tool_use_id);
      else if (b.type === "text" && evt.type === "user" && typeof b.text === "string" && b.text.trim() !== "") this.open.clear();
    }
  }

  /** Read what was appended since the last call, cooperatively; true when a question is still open. */
  async scan(): Promise<boolean> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.file, READ_NOFOLLOW);
    } catch {
      return this.open.size > 0;
    }
    try {
      if (!(await handle.stat()).isFile()) return this.open.size > 0;
      const buf = Buffer.alloc(64 * 1024);
      let sliceStart = Date.now();
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, this.offset);
        if (bytesRead <= 0) break;
        this.offset += bytesRead;
        this.splitter.push(this.decoder.write(buf.subarray(0, bytesRead)), (line) => { if (line.trim() !== "") this.take(line); });
        if (Date.now() - sliceStart >= 20) {
          await new Promise<void>((r) => setImmediate(r));
          sliceStart = Date.now();
        }
      }
    } finally {
      await handle.close();
    }
    return this.open.size > 0;
  }
}

// -- is the transcript at rest ---------------------------------------------------------------------------------------------

/** How much of the end of a transcript is looked at to find its last records. */
const TAIL_BYTES = 512 * 1024;
/** Record types that say nothing about whether a turn is running. */
const NOT_A_TURN_RECORD = new Set(["system", "summary", "queue-operation", "last-prompt", "file-history-snapshot", "permission-mode"]);

/**
 * True only when the transcript PROVES the session is at rest: its last record that belongs to a conversation turn
 * is an assistant message that ended its turn (`end_turn`, or the API-error message claude writes in its place).
 * A later user line (a person typed, a tool answered) or an assistant line that stopped for a tool means a turn is
 * running, and an unreadable, empty or missing file proves nothing. How recently the file was written never
 * decides: a model can think for minutes between two writes.
 */
export async function transcriptIsAtRest(file: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, READ_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size === 0) return false;
    const from = Math.max(0, st.size - TAIL_BYTES);
    const buf = Buffer.alloc(st.size - from);
    const { bytesRead } = await handle.read(buf, 0, buf.length, from);
    const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
    if (from > 0) lines.shift(); // the first line of the tail may be cut
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (line === "") continue;
      let evt: { type?: string; isApiErrorMessage?: boolean; message?: { stop_reason?: string | null } };
      try {
        evt = JSON.parse(line) as typeof evt;
      } catch {
        continue; // a half-written last line: the record before it is what is known
      }
      if (typeof evt.type !== "string" || NOT_A_TURN_RECORD.has(evt.type)) continue;
      return evt.type === "assistant" && (evt.message?.stop_reason === "end_turn" || evt.isApiErrorMessage === true);
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

// -- background work ------------------------------------------------------------------------------------------------------

/** The Bash-tool shells that are direct children of `claudePid` (a foreground call counts: it is work too). */
export function toolShellsOf(claudePid: number, procs: ReadonlyArray<{ pid: number; ppid: number; cmd: string }>): number[] {
  return procs.filter((p) => p.ppid === claudePid && isToolShellCommand(p.cmd)).map((p) => p.pid);
}

// -- following ----------------------------------------------------------------------------------------------------------------

/**
 * Follow one old Claude run. Returns an orphan when claude is gone and its transcript holds no end of the turn
 * (the output is loaded either way), else a handle for the orchestrator's reattach path.
 */
export async function followClaudeRun(opts: ClaudeFollowOptions): Promise<ClaudeFollow> {
  const { deps } = opts;
  const pollMs = opts.pollMs ?? 1_000;
  const jsonlPath = jsonlPathFor(opts.cwd, opts.sessionId, opts.configDir);
  const found = await findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] });
  let matches = found.matches;
  let lookupCertain = found.certain;
  const processGone = matches.length === 0 && found.certain;

  if (!existsSync(jsonlPath)) {
    // Without its transcript there is nothing to follow: end what is running (verified) and orphan the run.
    for (const m of matches) await endLegacyProcess(m.proc, deps);
    await orphanRunningSubagents(opts.taskId);
    return { kind: "orphan", reason: "no-transcript" };
  }

  const baseState = (backend: SessionBackend, onEndOfTurn: () => void): TailerState =>
    makeTailerState({
      taskId: opts.taskId,
      jsonlPath,
      lastChunk: opts.onChunk,
      seenLineUuids: opts.seenLineUuids,
      currentRunLineUuids: opts.currentRunLineUuids,
      onEndOfTurn,
      // The permission-mode lines carry no id, so the replay would announce the mode again.
      lastAnnouncedPermissionMode: opts.mode ? toClaudeModeString(opts.mode) : null,
      backend,
      sessionId: opts.sessionId,
    });

  // -- claude is gone: what the transcript holds decides ------------------------------------------------------------
  if (processGone) {
    let ended = false;
    const state = baseState(DETACHED_BACKEND, () => { ended = true; });
    const drained = await drainTranscript(state);
    const over = ended || state.pendingEndTurn !== null;
    if (state.pendingEndTurn) firePendingEndTurn(state);
    disposeTailerState(state);
    // Nothing writes to the task's subagent folder any more: a row still `running` would hold the task for good.
    await orphanRunningSubagents(opts.taskId);
    if (drained.unreadable) return { kind: "orphan", reason: "unreadable" };
    if (!over) return { kind: "orphan", reason: "gone-no-end" };
    const session = settledSession(opts);
    void (async () => { try { await opts.afterSettle?.(); } catch { /* the sweep is best effort */ } })();
    return {
      kind: "follow",
      agent: { done: Promise.resolve(0), kill: () => undefined, writeInput: () => false },
      session,
    };
  }

  // -- claude is there (or the table could not say): follow ------------------------------------------------------
  let resolveDone: (code: number) => void = () => undefined;
  let rejectDone: (err: Error) => void = () => undefined;
  const done = new Promise<number>((res, rej) => { resolveDone = res; rejectDone = rej; });
  let settled = false;
  const settle = (code: number): void => {
    if (settled) return;
    settled = true;
    resolveDone(code);
  };
  let ended = false;
  let resolveGone: () => void = () => undefined;
  const whenGone = new Promise<void>((r) => { resolveGone = r; });

  const state = baseState(processBackend(() => matches, () => lookupCertain, deps), () => settle(0));
  const scanner = new QuestionScanner(jsonlPath);
  await attachTailer(state);
  // What the transcript holds now is loaded before this returns (attach starts that read, it does not wait for it).
  await drainTranscript(state);

  /** Detach the tailer, end claude (verified), and let everything waiting on it go. */
  let endPromise: Promise<void> | null = null;
  const endClaude = (): Promise<void> => {
    if (endPromise) return endPromise;
    endPromise = (async () => {
      ended = true;
      disposeTailerState(state, true);
      const again = matches.length > 0 ? matches : (await findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] })).matches;
      for (const m of again) await endLegacyProcess(m.proc, deps);
      resolveGone();
      try { await opts.afterSettle?.(); } catch { /* the sweep is best effort */ }
    })();
    return endPromise;
  };

  const session: LegacyClaudeSession = {
    taskId: opts.taskId,
    runId: opts.runId,
    sessionId: opts.sessionId,
    alive: () => !ended,
    whenGone,
    async endNow() {
      if (!settled) {
        settled = true;
        state.pendingEndTurn = null;
        state.onEndOfTurn = null;
        rejectDone(new Error("cancelled"));
      }
      await endClaude();
    },
  };

  // The loop after the first read: a question left open, then (the turn being over) what is still running. One
  // failed pass (a read error, a database error) is tried again; a second in a row ends the follow the safe way:
  // the run is settled as failed and claude is ended (verified), so nothing is left holding the task's queue.
  const step = async (): Promise<"again" | "over"> => {
    if (matches.length === 0) {
      // The table could not say at the start (or the match was lost): look again before anything is decided.
      const refound = await findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] });
      lookupCertain = refound.certain;
      if (refound.matches.length > 0) matches = refound.matches;
      else if (refound.certain) {
        if (settled) { await endClaude(); return "over"; } // claude went by itself and its turn was settled
        // Gone mid-turn: the tailer's death watch settles the turn; keep looking until it has.
      }
    } else if (!settled) {
      if (await scanner.scan()) {
        // A question only a person could answer: the transcript holds it, so end claude. The next message
        // resumes the conversation with the answer.
        await drainTranscript(state).catch(() => undefined);
        settle(0);
        await endClaude();
        return "over";
      }
    } else if (!turnInFlight(state)) {
      const listed = await deps.table.list();
      if (listed !== "lookup-failed") {
        if ((await stillThere(matches, deps)) === false) { await endClaude(); return "over"; } // claude went by itself
        const shells = matches.flatMap((m) => toolShellsOf(m.proc.pid, listed));
        if (shells.length === 0 && !(await opts.hasRunningSubagents(opts.taskId))) {
          await endClaude();
          return "over";
        }
      }
    }
    return "again";
  };
  void (async () => {
    let failures = 0;
    while (!ended) {
      try {
        if ((await step()) === "over") return;
        failures = 0;
      } catch (err) {
        failures += 1;
        if (failures >= 2) {
          noteFollowerFailure("following an old Claude session", err);
          if (!settled) settle(1);
          await endClaude().catch(() => undefined);
          return;
        }
      }
      await sleep(pollMs);
    }
  })();

  return {
    kind: "follow",
    agent: {
      done,
      // Stop: the run is cancelled and claude ended (verified). A message that follows resumes the conversation.
      kill: () => { void session.endNow(); },
      // A mid-turn message is queued by the orchestrator until `whenGone`: nothing is typed into the old session.
      writeInput: () => false,
    },
    session,
  };
}

/** A session whose claude was already gone at the start and whose turn had ended: nothing left to hold. */
function settledSession(opts: ClaudeFollowOptions): LegacyClaudeSession {
  return {
    taskId: opts.taskId,
    runId: opts.runId,
    sessionId: opts.sessionId,
    alive: () => false,
    whenGone: Promise.resolve(),
    endNow: async () => undefined,
  };
}

// -- the idle sweep ---------------------------------------------------------------------------------------------------------------

export interface IdleSweepOptions {
  deps: ProcessDeps;
  /** Session ids of the sessions this core already follows. */
  followed: ReadonlySet<string>;
  /** The tasks of this database that have a run with this session id (none: not ours). */
  taskIdsForSession: (sessionId: string) => Promise<string[]>;
  hasRunningSubagents: (taskId: string) => Promise<boolean>;
  /** Where the session's transcript is, for each task that has it (none: nothing proves it is at rest). */
  transcriptsOf: (sessionId: string, taskIds: string[]) => Promise<string[]>;
}

export interface IdleSweepResult {
  ended: number;
  /** Left alone: not in this database, not idle, or failing a check. */
  kept: number;
}

/**
 * Claude sessions of an earlier Agetor that no run follows: each is ended when its session id is in this
 * database, it has no tool shell and no running subagent, AND its transcript shows its last turn ended (a session
 * a person is typing into, or that woke itself up, is working and is never ended). Any other is left alone.
 */
export async function sweepIdleClaude(opts: IdleSweepOptions): Promise<IdleSweepResult> {
  const listed = await opts.deps.table.list();
  if (listed === "lookup-failed") return { ended: 0, kept: 0 };
  const snap = snapshotOf(listed);
  const sessions = findClaudeSessions(listed, opts.deps.identity);
  const claudePids = new Set(sessions.map((s) => s.proc.pid));
  let ended = 0;
  let kept = 0;
  for (const found of sessions) {
    if (opts.followed.has(found.sessionId)) continue;
    // Only the topmost claude of a chain is a session of its own: ending it ends the claude below it.
    if (ancestorsOf(found.proc.pid, snap).some((a) => claudePids.has(a.pid))) continue;
    const tasks = await opts.taskIdsForSession(found.sessionId);
    if (tasks.length === 0) { kept += 1; continue; }
    if (toolShellsOf(found.proc.pid, listed).length > 0) { kept += 1; continue; }
    let busy = false;
    for (const t of tasks) if (await opts.hasRunningSubagents(t)) busy = true;
    if (busy) { kept += 1; continue; }
    const files = await opts.transcriptsOf(found.sessionId, tasks);
    let atRest = files.length > 0;
    for (const f of files) if (!(await transcriptIsAtRest(f))) atRest = false;
    if (!atRest) { kept += 1; continue; }
    const outcome = await endLegacyProcess(found.proc, opts.deps);
    if (outcome === "left-alone") kept += 1;
    else ended += 1;
  }
  return { ended, kept };
}
