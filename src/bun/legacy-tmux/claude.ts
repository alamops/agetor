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
import { jsonlPathFor, rememberClaudeCwd } from "../claude-session-path.ts";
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
import type { ProcInfo } from "../host/process-tree.ts";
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
  "Started before the update. If it looks stuck, press Stop; a message you send waits until it ends.";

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
  | {
      kind: "orphan";
      reason: "gone-no-end" | "no-transcript" | "unreadable";
      /** `no-transcript` with the process still there: it is left alone (S17), and the caller keeps holding it (`followKeptClaude`) so no new host starts beside it. */
      leftRunning?: AgentMatch[];
      /** `no-transcript`, and whether a process is there could not be looked up: the caller holds the task until a lookup says it is gone (S16). */
      unsure?: true;
    }
  | {
      kind: "follow";
      agent: Pick<SpawnedAgent, "kill" | "done">;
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

/**
 * After an end that could not be confirmed: look at the process table every `pollMs` until the processes are not there
 * (pid AND start time) and nothing else matches, then `onGone`. The only timer here is this poll, and it stops when the
 * process is gone; nothing in it ends anything.
 */
async function watchUntilGone(
  watched: readonly AgentMatch[],
  deps: ProcessDeps,
  pollMs: number,
  onGone: () => void,
  refind: () => Promise<{ matches: AgentMatch[]; certain: boolean }>,
): Promise<void> {
  let current = watched;
  for (;;) {
    await sleep(pollMs);
    try {
      if (current.length > 0) {
        const there = await stillThere(current, deps);
        if (there !== false) continue; // still there, or the table could not say
      }
      const again = await refind();
      if (again.matches.length > 0) { current = again.matches; continue; }
      if (!again.certain) continue;
      onGone();
      return;
    } catch (err) {
      noteFollowerFailure("watching an old Claude session", err);
    }
  }
}

// -- following ----------------------------------------------------------------------------------------------------------------

/**
 * Follow one old Claude run. Returns an orphan when claude is gone and its transcript holds no end of the turn
 * (the output is loaded either way), else a handle for the orchestrator's reattach path.
 */
export async function followClaudeRun(opts: ClaudeFollowOptions): Promise<ClaudeFollow> {
  const { deps } = opts;
  const pollMs = opts.pollMs ?? 1_000;
  await rememberClaudeCwd(opts.cwd); // the folder is named after the real path (resolved disclaimed)
  const jsonlPath = jsonlPathFor(opts.cwd, opts.sessionId, opts.configDir);
  const found = await findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] });
  let matches = found.matches;
  let lookupCertain = found.certain;
  const processGone = matches.length === 0 && found.certain;

  if (!existsSync(jsonlPath)) {
    // Without its transcript there is nothing to follow, but that is not proof the turn is over: the file may simply not be
    // where THIS core looks (a `CLAUDE_CONFIG_DIR` that differs between the old core and this one). A process that is there
    // is never ended for it (S17); the run is orphaned and the caller holds the process so nothing starts beside it.
    await orphanRunningSubagents(opts.taskId);
    return { kind: "orphan", reason: "no-transcript", ...(matches.length > 0 ? { leftRunning: matches } : found.certain ? {} : { unsure: true as const }) };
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
      agent: { done: Promise.resolve(0), kill: () => undefined },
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
  /** Claude's process is confirmed gone (ended, or not in the table any more): only then does the task stop waiting for it. */
  let gone = false;
  let resolveGone: () => void = () => undefined;
  const whenGone = new Promise<void>((r) => { resolveGone = r; });
  const confirmGone = (): void => {
    gone = true;
    resolveGone();
  };
  let watching = false;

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
      const found = matches.length > 0 ? { matches, certain: true } : await findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] });
      const again = found.matches;
      const left: AgentMatch[] = [];
      for (const m of again) if ((await endLegacyProcess(m.proc, deps)) === "left-alone") left.push(m);
      // A process that could not be ended (its identity could not be confirmed) or that could not be looked for is not
      // gone: the task keeps waiting for it, and a later `endNow` tries again (S16).
      if (left.length === 0 && found.certain) confirmGone();
      else {
        endPromise = null;
        if (!watching) void watchUntilGone(left.length > 0 ? left : again, deps, pollMs, confirmGone, () => findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] }));
        watching = true;
      }
      try { await opts.afterSettle?.(); } catch { /* the sweep is best effort */ }
    })();
    return endPromise;
  };

  const session: LegacyClaudeSession = {
    taskId: opts.taskId,
    runId: opts.runId,
    sessionId: opts.sessionId,
    alive: () => !gone,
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
  // The first pass after the turn is settled comes at once: an idle claude is ended then, not a poll later (N46).
  const turnOver = done.then(() => undefined, () => undefined);
  let woken = false;
  const pause = async (): Promise<void> => {
    if (woken) return sleep(pollMs);
    await Promise.race([sleep(pollMs), turnOver]);
    woken = settled;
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
      await pause();
    }
  })();

  return {
    kind: "follow",
    agent: {
      done,
      // Stop: the run is cancelled and claude ended (verified). A message that follows resumes the conversation.
      kill: () => { void session.endNow(); },
      // A mid-turn message is queued by the orchestrator until `whenGone`: nothing is typed into the old session.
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
  /**
   * A session of this database that is NOT idle (a tool shell, a running subagent, a transcript not at rest), or one
   * that could not be ended: the caller turns it into a held follower (`followKeptClaude`), so the tasks wait for it
   * (§7.5 rows 7, 9 and 10) instead of a new host starting beside it (M17). Without it the session is only left alone.
   */
  adopt?: (session: { proc: ProcInfo; sessionId: string; server: ProcInfo | null }, taskIds: string[], o: { watchOnly: boolean }) => void;
}

export interface IdleSweepResult {
  ended: number;
  /** Left alone: not in this database, not idle, or failing a check. */
  kept: number;
  /** The sweep could not look (the process table, or whose a session is): it has to be run again (S16). */
  incomplete?: true;
}

/**
 * Claude sessions of an earlier Agetor that no run follows: each is ended when its session id is in this
 * database, it has no tool shell and no running subagent, AND its transcript shows its last turn ended (a session
 * a person is typing into, or that woke itself up, is working and is never ended). Any other is left alone.
 */
export async function sweepIdleClaude(opts: IdleSweepOptions): Promise<IdleSweepResult> {
  const listed = await opts.deps.table.list();
  if (listed === "lookup-failed") return { ended: 0, kept: 0, incomplete: true };
  const snap = snapshotOf(listed);
  const sessions = findClaudeSessions(listed, opts.deps.identity);
  const claudePids = new Set(sessions.map((s) => s.proc.pid));
  let ended = 0;
  let kept = 0;
  let incomplete = false;
  for (const found of sessions) {
    if (opts.followed.has(found.sessionId)) continue;
    // Only the topmost claude of a chain is a session of its own: ending it ends the claude below it.
    if (ancestorsOf(found.proc.pid, snap).some((a) => claudePids.has(a.pid))) continue;
    // A check that throws is one session's: it never aborts the sweep of the others (S16).
    let tasks: string[];
    try {
      tasks = await opts.taskIdsForSession(found.sessionId);
    } catch (err) {
      noteFollowerFailure("finding whose an old Claude session is", err);
      kept += 1;
      incomplete = true;
      continue;
    }
    if (tasks.length === 0) { kept += 1; continue; }
    // Ours, but at work: held and followed until nothing runs, never ended while it works.
    const keep = (watchOnly: boolean): void => {
      kept += 1;
      opts.adopt?.(found, tasks, { watchOnly });
    };
    if (toolShellsOf(found.proc.pid, listed).length > 0) { keep(false); continue; }
    let idle = false;
    try {
      let busy = false;
      for (const t of tasks) if (await opts.hasRunningSubagents(t)) busy = true;
      if (!busy) {
        const files = await opts.transcriptsOf(found.sessionId, tasks);
        idle = files.length > 0;
        for (const f of files) if (!(await transcriptIsAtRest(f))) idle = false;
      }
    } catch (err) {
      noteFollowerFailure("checking an old Claude session", err);
    }
    if (!idle) { keep(false); continue; }
    const outcome = await endLegacyProcess(found.proc, opts.deps);
    if (outcome === "left-alone") keep(true);
    else ended += 1;
  }
  return incomplete ? { ended, kept, incomplete: true } : { ended, kept };
}

// -- a session that is kept ---------------------------------------------------------------------------------------------------

export interface KeptSessionOptions {
  deps: ProcessDeps;
  proc: ProcInfo;
  server: ProcInfo | null;
  sessionId: string;
  taskIds: string[];
  hasRunningSubagents: (taskId: string) => Promise<boolean>;
  /** Where the session's transcript is now (read again at every look: the folder may appear late). */
  transcriptsOf: () => Promise<string[]>;
  /** Only wait for the process to go: ending it already failed its identity check once, so it is not tried again by itself. */
  watchOnly?: boolean;
  afterSettle?: () => Promise<void>;
  pollMs?: number;
}

/** One kept old Claude session: what the orchestrator's queue (`legacyBusy`, `whenLegacyGone`) and Stop, delete and archive (`endNow`) reach. */
export interface KeptClaudeSession {
  sessionId: string;
  alive(): boolean;
  whenGone: Promise<void>;
  endNow(): Promise<void>;
}

/**
 * Hold on to an old Claude session that has no run to follow but is still working (a background server or subagent left
 * running at the end of its turn, §7.5 row 7): look at the process table and the files until nothing runs any more, then
 * end it (verified). Idle means no tool shell below it, no running subagent row, and a transcript that shows its last
 * turn ended; a session whose transcript cannot be found is never ended by this, only by the user's Stop or delete, or
 * when it exits by itself. Meanwhile the task's new messages wait. No clock decides anything: the poll stops when the process
 * is gone, and a failed look is simply repeated.
 */
export function followKeptClaude(opts: KeptSessionOptions): KeptClaudeSession {
  const { deps } = opts;
  const pollMs = opts.pollMs ?? 1_000;
  const watched: AgentMatch[] = [{ proc: opts.proc, how: "session-id", server: opts.server }];
  let gone = false;
  let stopped = false;
  let resolveGone: () => void = () => undefined;
  const whenGone = new Promise<void>((r) => { resolveGone = r; });
  const confirmGone = (): void => {
    if (gone) return;
    gone = true;
    stopped = true;
    resolveGone();
  };
  const refind = (): Promise<{ matches: AgentMatch[]; certain: boolean }> =>
    findRunProcesses(deps, { sessionId: opts.sessionId, logPaths: [] });

  let ending: Promise<void> | null = null;
  const endIt = (): Promise<void> => {
    if (ending) return ending;
    ending = (async () => {
      const found = await refind();
      const targets = found.matches.length > 0 ? found.matches : watched;
      let left = false;
      for (const m of targets) if ((await endLegacyProcess(m.proc, deps)) === "left-alone") left = true;
      if (!left && found.certain) confirmGone();
      else opts.watchOnly = true; // not confirmed: wait for it to go, never signal it again by itself
      try { await opts.afterSettle?.(); } catch { /* the sweep is best effort */ }
    })().finally(() => { ending = null; });
    return ending;
  };

  const look = async (): Promise<void> => {
    const listed = await deps.table.list();
    if (listed === "lookup-failed") return;
    if ((await stillThere(watched, deps)) === false) {
      const again = await refind();
      if (again.matches.length > 0 || !again.certain) return;
      confirmGone(); // it went by itself
      return;
    }
    if (opts.watchOnly) return;
    if (toolShellsOf(opts.proc.pid, listed).length > 0) return;
    for (const t of opts.taskIds) if (await opts.hasRunningSubagents(t)) return;
    const files = await opts.transcriptsOf();
    if (files.length === 0) return; // nothing proves it is at rest
    for (const f of files) if (!(await transcriptIsAtRest(f))) return;
    await endIt();
  };

  void (async () => {
    while (!stopped) {
      await sleep(pollMs);
      if (stopped) return;
      try {
        await look();
      } catch (err) {
        noteFollowerFailure("following an old Claude session that is kept", err);
      }
    }
  })();

  return {
    sessionId: opts.sessionId,
    alive: () => !gone,
    whenGone,
    // Stop, delete, archive, a harness switch, Stop all: ended (verified) whatever it is doing.
    endNow: () => endIt(),
  };
}
