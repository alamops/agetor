/**
 * OpenCode 2.x on the agetor-owned server: the orchestrator's half
 * (docs/plans/opencode-server-driver.md, T11; docs/architecture/harness-opencode.md).
 *
 * The driver (opencode-driver.ts) owns the turn; this module is the part that
 * needs the orchestrator's run state: which server turns this core is driving
 * and the handles still lingering for background subagents, steering a message
 * into a running turn, the wake of a session the server runs on its own (D7,
 * R3, R4), boot reattach and linger, the server's idle sweep and quit stop (D6)
 * and its busy gate (I3). Everything it needs from `orchestrator.ts` comes in
 * through {@link initOpencodeServerOrchestrator}'s deps object, so this file
 * never imports the orchestrator.
 */
import { randomUUID } from "node:crypto";
import { harnesses, op, opencodeWatchTombstones, runs, subagents, tasks, type AppendedEvent } from "./db-async.ts";
import { forgetTodoRows } from "./todo-rows-cache.ts";
import { appendAndEmit } from "./run-emit-queue.ts";
import type { AgentKind, ColumnId, GlobalEvent, Harness, Run, RunEvent, Subagent, Task } from "../shared/types.ts";
import type { OpencodeTransport } from "../shared/opencode.ts";
import {
  attachOpencodeServerAgent,
  lingerOpencodeServerAgent,
  opencodeServerTurnOf,
  opencodeTransportOfTurn,
  type SpawnAgentArgs,
  type SpawnedAgent,
} from "./agents.ts";
import { peekCachedCliVersion } from "./agent-status.ts";
import { cancelPendingForTask, pendingCountsByTask, setCardRegisteredListener } from "./interactions.ts";
import { OPENCODE_SERVER_LOST_STATUS_PREFIX, opencodePromptLanded, setOpencodeSteerRequeueHandler, type OpencodeServerTurn } from "./opencode-driver.ts";
import { beginLagLabel } from "./event-loop-lag.ts";
import {
  classifyOpencodeServer,
  getOpencodeServer,
  opencodeIdleSweep,
  stopIdleOpencodeServersSync,
} from "./opencode-server.ts";
import {
  closeOpencodeHub,
  setOpencodeWakeHandler,
  setOpencodeWatchLostHandler,
  watchOpencodeSessionsForWake,
  type OpencodeWakeInput,
} from "./opencode-hub.ts";
import { createOpencodeClient, OpencodeHttpError, type OpencodeEnvelope } from "./opencode-http.ts";
import {
  isOpencodeSubagentRow,
  listOpenOpencodeChildSessions,
  noteOpencodeChildStoppedByAgetor,
  withdrawOpencodeChildStopNote,
  opencodeChildSessionOf,
  opencodeTurnOfRun,
  opencodeTurnsOfRuns,
  orphanRunningOpencodeChildrenOfTask,
  ANY_ORPHAN_AGE_SINCE_MS,
  wasOpencodeChildStoppedByAgetor,
} from "./opencode-subagents.ts";

/** A chunk sink for one run, as `makeChunkHandler` builds it. */
type ChunkHandler = (stream: RunEvent["stream"], data: string, lineUuid?: string) => void;

/** The part of an orchestrator `active` entry this module reads (and flags cancelled). */
interface OpencodeActiveRun {
  taskId: string;
  cancelled: boolean;
}

/** What this module borrows from `orchestrator.ts` (its private run state and helpers). */
export interface OpencodeServerOrchestratorDeps {
  /** runId -> the live run handles (`active`). Read, and `cancelled` flagged on a Stop. */
  active: ReadonlyMap<string, OpencodeActiveRun>;
  /** Tasks with a start or send in flight (`startingTaskIds`); a wake claims it too. */
  startingTaskIds: Set<string>;
  releaseStartingClaim(taskId: string): Promise<void>;
  /** True once this process is exiting (`freezeLaunches`). */
  launchesFrozen(): boolean;
  isTaskTearingDown(taskId: string): boolean;
  /** A `deleteTask` of the task is in progress (its row is about to go). */
  isTaskBeingDeleted(taskId: string): boolean;
  /** The run left `active` but its done handler has not drained the task's
   *  follow-up queues yet: a line queued now is still routed by that drain. */
  followUpDrainPending(runId: string): boolean;
  resolveHarness(harnessId: string): Promise<Harness | null>;
  /** Several harness ids resolved in one hop, in the order asked. */
  resolveHarnesses(harnessIds: string[]): Promise<(Harness | null)[]>;
  taskHarnessId(task: Pick<Task, "agent">): string;
  findLastSessionIdForHarness(taskId: string, column: "opencode_session_id", harnessId: string): string | null | Promise<string | null>;
  makeChunkHandler(runId: string, taskId: string, kind: AgentKind, mode: Task["mode"]): ChunkHandler;
  registerActiveRun(runId: string, taskId: string, task: Pick<Task, "agent" | "mode">, agent: SpawnedAgent): void;
  attachDoneHandler(runId: string, taskId: string, agent: SpawnedAgent): void;
  consumePendingCancel(
    runId: string,
    taskId: string,
    agent: SpawnedAgent,
    onChunk: (stream: "status", data: string) => void,
  ): Promise<boolean>;
  adoptPendingTaskCancel(taskId: string, runId: string): boolean;
  emit(e: RunEvent): void;
  /** Resolves once every subscriber has the event; never rejects. */
  emitGlobal(e: GlobalEvent): Promise<void>;
  /** Takes the row's place in the run's emit queue at the call. */
  saveAndEmit(args: { runId: string; taskId: string; stream: RunEvent["stream"]; data: string }): Promise<AppendedEvent | null>;
  /** Never rejects. */
  saveStatusLineQuietly(runId: string, taskId: string, data: string): Promise<AppendedEvent | null>;
  normalizeUserText(s: string): string;
  /** `spawnOpencodeTurnNow`: a new resume turn for `line` (`alreadyEchoed`: its bubble is on another run). */
  spawnFollowUpTurn(task: Task, taskId: string, line: string, alreadyEchoed: boolean): Promise<string | null>;
  /** How many follow-ups wait for the task's next OpenCode turn (`queued_inputs`). */
  waitingFollowUps(taskId: string): Promise<number>;
  /** Save a follow-up for the task's next OpenCode turn. `front`: ahead of what already waits (messages a Stop took back out of OpenCode's inbox, in the order they were sent). */
  queueFollowUp(taskId: string, line: string, o?: { front?: boolean }): Promise<boolean>;
  /** The queue pump: start the next queued follow-up of the task, if any. */
  drainFollowUpQueue(taskId: string): Promise<void>;
  isPipelineStepTaskId(taskId: string): Promise<boolean>;
  stashQueuedFollowUpsOfStoppedStep(taskId: string, runId: string): Promise<void>;
  opencodeTurnBreadcrumb(harness: Harness, task: Task, cliVersion: string | null, transport?: OpencodeTransport): string;
}

let deps!: OpencodeServerOrchestratorDeps;

/** Called once by `orchestrator.ts` at module load, before anything here runs. */
export function initOpencodeServerOrchestrator(d: OpencodeServerOrchestratorDeps): void {
  deps = d;
  // Every card registered from now on (a live one, or one a restarted core's driver raises again)
  // loads its task's harness for the synchronous busy gate.
  setCardRegisteredListener(loadHarnessOfCardTask);
}

/**
 * Why a task can't take the next turn for messages a Stop handed back, or null
 * when it can: archived, being torn down, or the run that held them was on
 * another harness than the task's now (a switch). A process that is exiting is
 * not a blocker: the messages are queued and left for the next owner's boot pump. A deleted
 * task is dropped before this is asked.
 */
async function opencodeRequeueBlocker(task: Task, runId: string): Promise<string | null> {
  if (task.archivedAt != null) return "the task was archived";
  if (deps.isTaskTearingDown(task.id)) return "the task is being archived";
  const run = await runs.get(runId);
  if (run && run.agent !== task.agent) return "the task switched harness";
  return null;
}

/**
 * Put messages back in the task's backlog tray (newest on top, so restashed
 * newest first; an identical draft already there is not added twice) and say
 * so on `runId`. Unlike a withheld paste, an archived task keeps them: the
 * tray is what an unarchive shows. A task that is gone keeps nothing, and then
 * no line is written. The status line is agetor's own (never sent to the
 * model). Never throws.
 */
async function stashOpencodeTextsInBacklog(taskId: string, runId: string | null, texts: string[], line: string): Promise<void> {
  try {
    if (texts.length === 0) return;
    // One transaction on the database worker: the duplicate check and the writes cannot interleave.
    const saved = await op("backlog.stashTexts", [taskId, texts]);
    if (saved && runId !== null) await deps.saveAndEmit({ runId, taskId, stream: "status", data: line });
  } catch (err) {
    console.warn(`[agetor] opencode: couldn't save the undelivered messages of task ${taskId} to its backlog:`, err);
  }
}

/**
 * A Stop took messages steered into the stopped turn back out of OpenCode's
 * inbox before they were delivered (OpenCode parks such input until the next
 * prompt rather than running it: docs/plans/opencode-server-driver-spikes.md).
 * `texts` are proven removed; `uncertain` ones the driver asked OpenCode to
 * remove without being able to confirm it (they may still run): never dropped
 * and never sent again by agetor, they go to the backlog tray.
 *
 * A deleted task (or one being deleted) keeps nothing: it is gone. A task that
 * can't take a turn for them ({@link opencodeRequeueBlocker}: archived, being
 * torn down, switched to another harness) gets all of
 * them in its backlog tray. Otherwise the proven ones go to the FRONT of the
 * task's follow-up queue, in order, and become the next turn the way a message
 * typed during a Stop does: the stopped run's done handler drains the queue.
 * When that drain is already over (the driver hands them back after its run
 * settled), they start now, unless another run or a start of the task took
 * over (it drains them when it settles), or the task is a stopped pipeline
 * step (nothing may run on its behalf: they go to its backlog). Never throws.
 */
function requeueUndeliveredOpencodeSteers(a: { taskId: string; runId: string; texts: string[]; uncertain: string[] }): void {
  // The driver's handler is synchronous; the work (never throws) runs on.
  trackWakeHandler(requeueUndeliveredOpencodeSteersAsync(a));
}

async function requeueUndeliveredOpencodeSteersAsync(a: { taskId: string; runId: string; texts: string[]; uncertain: string[] }): Promise<void> {
  try {
    const proven = a.texts ?? [];
    const uncertain = a.uncertain ?? [];
    if (proven.length === 0 && uncertain.length === 0) return;
    const task = await tasks.get(a.taskId);
    if (!task || deps.isTaskBeingDeleted(a.taskId)) return;
    const blocked = await opencodeRequeueBlocker(task, a.runId);
    if (blocked) {
      const all = [...proven, ...uncertain];
      await stashOpencodeTextsInBacklog(
        a.taskId,
        a.runId,
        all,
        `${all.length === 1 ? "undelivered message" : `${all.length} undelivered messages`} not sent — ${blocked}; saved to your backlog, resend from the tray`,
      );
      return;
    }
    if (uncertain.length > 0) {
      await stashOpencodeTextsInBacklog(
        a.taskId,
        a.runId,
        uncertain,
        `couldn't confirm OpenCode withdrew ${uncertain.length === 1 ? "a message" : `${uncertain.length} messages`} from the stopped turn — saved to your backlog, resend from the tray if it didn't run`,
      );
    }
    if (proven.length === 0) return;
    // Each goes in front of the one saved before it, so the first of them ends up first.
    for (const text of [...proven].reverse()) await deps.queueFollowUp(a.taskId, text, { front: true });
    // The process is exiting (`freezeLaunches`): the queued rows wait for the next owner's boot pump, no turn starts here.
    if (deps.launchesFrozen()) return;
    if (deps.active.has(a.runId) || deps.startingTaskIds.has(a.taskId) || hasHandleOfTask(a.taskId)) return;
    if (await deps.isPipelineStepTaskId(a.taskId) && (await runs.get(a.runId))?.status === "cancelled") {
      await deps.stashQueuedFollowUpsOfStoppedStep(a.taskId, a.runId);
      return;
    }
    trackWakeHandler(deps.drainFollowUpQueue(a.taskId).catch((err) =>
      console.warn(`[agetor] opencode: couldn't send the undelivered messages of task ${a.taskId}:`, err),
    ));
  } catch (err) {
    console.warn(`[agetor] opencode: couldn't requeue the undelivered messages of task ${a.taskId}:`, err);
  }
}

export interface OpencodeServerRun {
  taskId: string;
  harnessId: string;
  turn: OpencodeServerTurn;
}

/** runId -> the server-transport turn this core is driving. Entered when the turn registers, left by its done handler. */
const opencodeServerTurns = new Map<string, OpencodeServerRun>();

/**
 * After a server turn settles the driver may stay subscribed (child-only) while
 * background subagents it started are unsettled, answering their permissions
 * and raising their cards, until the root's next execution starts or the
 * children settle (`turn.lingering()`). `turn.dispose()` ends that.
 */
/** taskId -> settled-but-lingering turns. Not in `active`, so the task does not read as running. */
const lingeringOpencodeTurns = new Map<string, OpencodeServerRun[]>();

/** After a steer the server could not take: the line goes to the next turn. */
const OPENCODE_STEER_QUEUED_STATUS = "couldn't deliver to the running OpenCode turn — sending it next";

/** Stop: how long a delete/archive/agent switch waits for the driver to settle (it confirms or gives up within 10 s). */
const OPENCODE_SERVER_STOP_WAIT_MS = 12_000;

/** How often the idle sweep looks at the servers, and the budget of its "is anything executing" probe. */
const OPENCODE_SWEEP_INTERVAL_MS = 60_000;
const OPENCODE_ACTIVE_PROBE_MS = 5_000;

/**
 * taskId -> the OpenCode harness a server turn of the task last ran on, kept
 * after the turn ends (insertion-ordered, bounded). The busy gate
 * ({@link opencodeHarnessBusy}) must stay synchronous (a quit cannot await),
 * so the harness of a task with a card open comes from here instead of a
 * database read.
 */
const opencodeHarnessOfTask = new Map<string, string>();
const HARNESS_OF_TASK_MAX = 2000;
/** Recorded for a card whose task no longer exists: it matches no harness id, so it never holds a server. */
const NO_OPENCODE_HARNESS = "\u0000no-task";

function noteOpencodeHarnessOfTask(taskId: string, harnessId: string): void {
  opencodeHarnessOfTask.delete(taskId);
  opencodeHarnessOfTask.set(taskId, harnessId);
  if (opencodeHarnessOfTask.size > HARNESS_OF_TASK_MAX) pruneOpencodeHarnessOfTask();
}

/**
 * Drop entries until the map is back under its cap, oldest first, but never one
 * whose task still has an open card or a tracked / lingering turn: an entry
 * leaves only when the task has neither.
 */
function pruneOpencodeHarnessOfTask(): void {
  const pending = pendingCountsByTask();
  const tracked = new Set<string>();
  for (const t of opencodeServerTurns.values()) tracked.add(t.taskId);
  for (const id of lingeringOpencodeTurns.keys()) tracked.add(id);
  for (const id of [...opencodeHarnessOfTask.keys()]) {
    if (opencodeHarnessOfTask.size <= HARNESS_OF_TASK_MAX) break;
    if ((pending.get(id) ?? 0) > 0 || tracked.has(id)) continue;
    opencodeHarnessOfTask.delete(id);
  }
}

/** Cards registered while their task's harness is still being read: counted busy by {@link opencodeHarnessBusy} until it is known.
 *  A failed read is retried once. If the retry fails too, the harness stays
 *  unknown (nothing synchronous knows the task's agent here), so the card keeps
 *  counting busy, conservatively; that is logged once, and the next card
 *  registration or turn for the task records the harness. */
function loadHarnessOfCardTask(taskId: string): void {
  const read = async (): Promise<void> => {
    const task = await tasks.get(taskId);
    // A task that is gone has no OpenCode server to hold: record a sentinel so its card stops counting busy everywhere.
    noteOpencodeHarnessOfTask(taskId, task ? deps.taskHarnessId(task) : NO_OPENCODE_HARNESS);
  };
  void read().catch(() => read()).catch((err: unknown) => {
    console.warn(`[agetor] opencode: couldn't read the harness of task ${taskId} (retried once); its open card keeps counting as busy:`, err);
  });
}

export function trackOpencodeServerTurn(runId: string, taskId: string, task: Pick<Task, "agent">, agent: SpawnedAgent): void {
  const turn = opencodeServerTurnOf(agent);
  if (!turn) return;
  // Registered at once (the caller is synchronous and a later check must see the
  // turn): on the task's harness now, corrected below to the run's own.
  const entry: OpencodeServerRun = { taskId, harnessId: deps.taskHarnessId(task), turn };
  opencodeServerTurns.set(runId, entry);
  noteOpencodeHarnessOfTask(taskId, entry.harnessId);
  scheduleOpencodeWatchRefresh();
  // The run's own harness: the turn runs on that harness's server even if the
  // task has been pointed at another one since. Rarely different from the task's.
  void runs.get(runId).then((run) => {
    if (!run || opencodeServerTurns.get(runId) !== entry) return;
    const own = deps.taskHarnessId(run);
    if (own === entry.harnessId) return;
    entry.harnessId = own;
    noteOpencodeHarnessOfTask(taskId, own);
  }).catch((err: unknown) => {
    console.warn(`[agetor] opencode: couldn't read the harness of run ${runId}:`, err);
  });
}


/** Called by the run's done handler. True when the run was a server-transport turn. */
export async function forgetOpencodeServerTurn(runId: string): Promise<boolean> {
  // Everything before the first await runs at the call, so the turn stops counting at once.
  const entry = opencodeServerTurns.get(runId);
  if (!entry) return false;
  opencodeServerTurns.delete(runId);
  attachJoinRunIds.delete(runId);
  if (entry.turn.lingering()) {
    lingeringOpencodeTurns.set(entry.taskId, [...(lingeringOpencodeTurns.get(entry.taskId) ?? []), entry]);
  } else {
    noteOpencodeHarnessSettled(entry.harnessId);
    // The turn ended because the server went away: the subagents it was
    // following died with it, and nothing will ever settle their rows. Left
    // `running`, the next turn would adopt them and the task would stay held
    // (and its server up) until a Stop.
    try {
      if (await runs.hasPriorApiErrorStatus(runId, OPENCODE_SERVER_LOST_STATUS_PREFIX)) {
        await orphanRunningOpencodeChildrenOfTask(entry.taskId);
      }
    } catch (err) {
      console.warn(`[agetor] opencode: couldn't retire the subagents of task ${entry.taskId} after a lost server:`, err);
    }
  }
  scheduleOpencodeWatchRefresh();
  return true;
}

/** The task's handles that are still lingering; the ones that ended on their own are dropped. */
export function liveLingeringOpencodeTurns(taskId: string): OpencodeServerRun[] {
  const all = lingeringOpencodeTurns.get(taskId);
  if (!all) return [];
  const live = all.filter((e) => e.turn.lingering());
  if (live.length === 0) lingeringOpencodeTurns.delete(taskId);
  else if (live.length !== all.length) lingeringOpencodeTurns.set(taskId, live);
  for (const e of all) if (!live.includes(e)) noteOpencodeHarnessSettled(e.harnessId);
  return live;
}

/**
 * True while any task has a settled server turn still following background
 * children. The keep-awake activity signal counts these: the run has left
 * `active`, but agent work is still going on (docs/architecture/keep-awake.md).
 */
export function hasLingeringOpencodeTurns(): boolean {
  for (const taskId of [...lingeringOpencodeTurns.keys()]) {
    if (liveLingeringOpencodeTurns(taskId).length > 0) return true;
  }
  return false;
}

/** End the task's lingering handles (delete, archive, agent switch, Stop with no run active). Bounded; never throws. */
export async function disposeLingeringOpencodeTurns(taskId: string): Promise<void> {
  const entries = lingeringOpencodeTurns.get(taskId);
  lingeringOpencodeTurns.delete(taskId);
  if (!entries || entries.length === 0) return;
  for (const e of entries) noteOpencodeHarnessSettled(e.harnessId);
  await Promise.all(
    entries.map((e) =>
      boundedOpencodeWait(e.turn.dispose().catch(() => undefined), OPENCODE_SERVER_STOP_WAIT_MS),
    ),
  );
}

function boundedOpencodeWait(p: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([
    p,
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
    }),
  ]);
}

/** True while this core drives a server-transport turn of the task. */
export function hasOpencodeServerTurn(taskId: string): boolean {
  for (const t of opencodeServerTurns.values()) if (t.taskId === taskId) return true;
  return false;
}

/**
 * The server-restart gate and the idle gate (I3): a harness's server is busy
 * while a server-transport turn of one of its tasks is live here (or a settled
 * one still lingers for background subagents), or any task on that harness has
 * a card open (a permission or question waits on the server holding the
 * request). `exceptRunId` leaves the asking turn itself out, so the restart
 * gate of its own `ensure` doesn't count the turn that is only starting.
 */
function opencodeHarnessBusy(harnessId: string, opts: { exceptRunId?: string } = {}): boolean {
  for (const [runId, t] of opencodeServerTurns) {
    if (t.harnessId === harnessId && runId !== opts.exceptRunId) return true;
  }
  for (const taskId of [...lingeringOpencodeTurns.keys()]) {
    if (liveLingeringOpencodeTurns(taskId).some((e) => e.harnessId === harnessId)) return true;
  }
  for (const [taskId, n] of pendingCountsByTask()) {
    if (n <= 0) continue;
    const known = opencodeHarnessOfTask.get(taskId);
    // Harness not read yet (the card was just registered): it may be this one, so the server counts as busy.
    if (known === undefined || known === harnessId) return true;
  }
  // A wake waiting for its task's turn to settle: the server is running that
  // execution right now, with nobody attached to it yet.
  for (const w of deferredOpencodeWakes.values()) if (w.serverKey === harnessId) return true;
  // A wake whose input is being read, or whose run is being minted (it holds
  // the task's start claim, its turn not registered yet): the same.
  if ((classifyingOpencodeWakes.get(harnessId) ?? 0) > 0) return true;
  for (const h of mintingOpencodeWakes.values()) if (h === harnessId) return true;
  return false;
}

/** Overwrite a persisted tool_use whose name the mapper learned late, and re-broadcast it under its own row id. */
function replaceMainEvent(runId: string, taskId: string, lineUuid: string, data: string): void {
  // The mapper's hook is synchronous. The rewrite goes through the run's emit
  // queue, so it lands (and is sent live) behind the appends already queued for
  // the run, including the line it rewrites. Never throws.
  void appendAndEmit(
    runId,
    async () => {
      if (!(await runs.replaceMainEventDataByLineUuid(runId, lineUuid, data))) return null;
      forgetTodoRows(taskId);
      const callId = (JSON.parse(data) as { id?: unknown } | null)?.id;
      return typeof callId === "string" ? await runs.findToolUseEvent(runId, callId) : null;
    },
    (hit) => {
      if (hit) deps.emit({ id: hit.id, runId, taskId, stream: "tool_use", data, ts: Date.now() });
    },
  ).catch((err: unknown) => {
    console.warn(`[agetor] opencode: couldn't replace event ${lineUuid} of run ${runId}:`, err);
  });
}

/**
 * How a driver turn came to be: a fresh prompt (`spawn`), or joining an
 * execution that is already running on the server (`attach`: a boot reattach,
 * a server wake, a boot linger for background subagents).
 */
export type OpencodeTurnJoin = "spawn" | "attach";

/**
 * Runs whose server turn joined an execution already running (`attach`), so
 * their driver never saw it start: a Stop of one of them owns whatever
 * execution of the session the hub reports without having seen it start
 * either (`rememberStoppedOpencodeExecution`). Left by the done handler;
 * bounded (oldest first out).
 */
const attachJoinRunIds = new Set<string>();
const ATTACH_JOIN_RUNS_MAX = 1000;

export function opencodeTurnHooksFor(
  harnessId: string,
  runId: string,
  taskId: string,
  join: OpencodeTurnJoin,
): NonNullable<SpawnAgentArgs["opencodeTurnHooks"]> {
  if (join === "attach") {
    attachJoinRunIds.delete(runId);
    attachJoinRunIds.add(runId);
    while (attachJoinRunIds.size > ATTACH_JOIN_RUNS_MAX) {
      const oldest = attachJoinRunIds.values().next().value;
      if (oldest === undefined) break;
      attachJoinRunIds.delete(oldest);
    }
  }
  return {
    // The server's restart gate (I3). Only a fresh spawn leaves itself out: its
    // prompt has not reached the server yet, so a stale-settings restart of an
    // otherwise idle server loses nothing. An attach joins an execution the
    // server is running right now: restarting under it would kill that very
    // turn, so the gate is always closed for it.
    isBusy: () => (join === "spawn" ? opencodeHarnessBusy(harnessId, { exceptRunId: runId }) : true),
    onReplace: (lineUuid, data) => replaceMainEvent(runId, taskId, lineUuid, data),
    // Another client interrupted the root turn (not agetor): the run reads as
    // cancelled (task to ready, no failure), like a Stop here.
    onUserStop: () => {
      const handle = deps.active.get(runId);
      if (handle) handle.cancelled = true;
      deferredOpencodeWakes.delete(taskId);
    },
  };
}

/** A task whose last turn ran on the agetor-owned server (breadcrumb `server=agetor`). */
export async function isOpencodeServerTask(taskId: string): Promise<boolean> {
  const task = await tasks.get(taskId);
  if (!task || (await deps.resolveHarness(task.agent))?.kind !== "opencode") return false;
  return (await opencodeTurnOfRun(task.runId))?.server === "agetor";
}

/**
 * A message sent while a server-transport turn runs: the user bubble goes on
 * the active run and the text is steered into the turn (no new run, no queue
 * entry). When the server can't take it (unreachable, the turn ending, an
 * earlier message already waiting in the queue, or a Stop in progress) it
 * queues for the next turn like `opencode run` does, with a status line saying
 * so. A turn that ended while the steer was in flight starts the message as
 * its own turn at once, since nothing would drain a queue for it.
 */
export async function steerOpencodeServerTurn(
  taskId: string,
  runId: string,
  turn: OpencodeServerTurn,
  line: string,
): Promise<string | null> {
  const queueEmpty = (await deps.waitingFollowUps(taskId)) === 0;
  const stopping = deps.active.get(runId)?.cancelled === true;
  // The bubble takes its place in the run's queue now, ahead of anything the
  // steer below makes the turn write.
  // A failed insert is carried to the `await` below, never left unhandled.
  const echoed = deps.saveAndEmit({ runId, taskId, stream: "user", data: deps.normalizeUserText(line) })
    .then(() => null, (err: unknown) => ({ err }));
  let outcome: "accepted" | "unavailable" = "unavailable";
  const attempted = queueEmpty && !stopping;
  if (attempted) {
    try {
      outcome = await turn.steer(line);
    } catch (err) {
      console.warn(`[agetor] opencode steer failed for task ${taskId}:`, err);
    }
  }
  const echoFailure = await echoed;
  if (echoFailure) throw echoFailure.err;
  if (outcome === "accepted") return runId;
  if (attempted) await deps.saveStatusLineQuietly(runId, taskId, OPENCODE_STEER_QUEUED_STATUS);
  const queue = (): Promise<boolean> => deps.queueFollowUp(taskId, line);
  const task = await tasks.get(taskId);
  if (!task) return runId;
  // Still live (a Stop may be settling it), or settling with its queue not
  // drained yet: its done handler routes the queue — into the backlog on a
  // stopped pipeline step, else into the next turn.
  if (deps.active.has(runId) || deps.followUpDrainPending(runId)) {
    await queue();
    return runId;
  }
  // Settled while the steer was in flight (it can wait up to ~20 s for the
  // turn's first prompt): its done handler has run, so route the line the way
  // it would have. The Stop is read afresh: one that landed during the wait
  // counts as much as one already in progress.
  const stoppedNow = stopping || (await runs.get(runId))?.status === "cancelled";
  if (stoppedNow && await deps.isPipelineStepTaskId(taskId)) {
    // Nothing may run on a stopped step's behalf (`drainFollowUpQueues`).
    await queue();
    await deps.stashQueuedFollowUpsOfStoppedStep(taskId, runId);
    return runId;
  }
  // Nothing would drain a queue for this line: start it as its own turn,
  // unless another run of the task (or a start in flight) took over meanwhile:
  // that one drains the queue when it settles.
  const taken = deps.startingTaskIds.has(taskId) || [...deps.active.values()].some((h) => h.taskId === taskId);
  if (!taken) {
    const next = await deps.spawnFollowUpTurn(task, taskId, line, true);
    if (next !== null) return next;
    // Refused: the task is archived or being torn down meanwhile. Its bubble
    // is on this run; the text goes to the tray rather than nowhere.
    await stashOpencodeTextsInBacklog(
      taskId,
      runId,
      [line],
      "message not sent — the task can't start a turn right now; saved to your backlog, resend from the tray",
    );
    return runId;
  }
  await queue();
  return runId;
}

/** Stop every server-transport turn of the task and cancel its open cards; never waits past the driver's own confirm window. */
export async function stopOpencodeServerTurnsOfTask(taskId: string, reason: string): Promise<void> {
  noteOpencodeStopRequested(taskId);
  dropDeferredOpencodeWake(taskId);
  const mine = [...opencodeServerTurns].filter(([, t]) => t.taskId === taskId);
  if (mine.length > 0) {
    for (const [runId] of mine) {
      const handle = deps.active.get(runId);
      if (handle) handle.cancelled = true;
    }
    cancelPendingForTask(taskId, reason);
    for (const [, t] of mine) t.turn.kill();
    await Promise.all(mine.map(([, t]) => boundedOpencodeWait(t.turn.done.catch(() => 0), OPENCODE_SERVER_STOP_WAIT_MS)));
  }
  await disposeLingeringOpencodeTurns(taskId);
}

/* ── Boot reattach ─────────────────────────────────────────────────────── */

/**
 * Reattach to a server-transport turn that was running when agetor stopped
 * (boot reconcile). The server lives on its own agent host and keeps the
 * turn going, so this joins it: null (→ the run is orphaned) when no server
 * was adopted for the harness or it no longer has the session (`probe`, taken
 * for all runs at once by {@link probeOpencodeSessionsAtBoot}). An unreachable
 * server is not "gone": the driver tries and settles the run `failed` with a
 * status line if it can't.
 */
export function reattachOpencodeServerRun(
  row: { id: string; task_id: string; agent: string; opencode_session_id: string; started_at: number },
  task: Task,
  onChunk: ChunkHandler,
  probe: SessionProbe,
  harness: Harness | null,
): SpawnedAgent | null {
  // `harness` is the row's agent resolved (`deps.resolveHarness`), read by the
  // caller before this synchronous step.
  if (!harness || harness.kind !== "opencode") return null;
  if (!getOpencodeServer(harness.id) || probe === "gone") return null;
  return attachOpencodeServerAgent({
    taskId: row.task_id,
    runId: row.id,
    harness,
    cwd: task.worktreePath ?? task.workdir,
    task,
    sessionId: row.opencode_session_id,
    sinceMs: row.started_at,
    reason: "reattach",
    onChunk,
    hooks: opencodeTurnHooksFor(harness.id, row.id, row.task_id, "attach"),
  });
}

/** Whether an adopted server still has a session: `unknown` when it could not be asked in time. */
export type SessionProbe = "ok" | "gone" | "unknown";

const OPENCODE_BOOT_PROBE_MS = 5_000;

/**
 * Ask the adopted servers about many sessions at once, under one overall
 * budget (a slow server must not hold the boot for every run in turn). A
 * missing server or a 404 is `gone`; an answer is `ok`; no answer in time or a
 * failure is `unknown`.
 */
export async function probeOpencodeSessionsAtBoot(
  items: { key: string; harnessId: string; sessionId: string }[],
): Promise<Map<string, SessionProbe>> {
  const out = new Map<string, SessionProbe>();
  if (items.length === 0) return out;
  const all = Promise.all(
    items.map(async (it) => {
      const server = getOpencodeServer(it.harnessId);
      if (!server) {
        out.set(it.key, "gone");
        return;
      }
      try {
        const session = await createOpencodeClient(server, { timeoutMs: OPENCODE_BOOT_PROBE_MS }).getSession(it.sessionId);
        out.set(it.key, session === null ? "gone" : "ok");
      } catch {
        out.set(it.key, "unknown");
      }
    }),
  );
  await boundedOpencodeWait(all, OPENCODE_BOOT_PROBE_MS + 500);
  return out;
}

/**
 * Tasks to listen for again at boot: on the agetor-owned server, last turn over
 * (no run of theirs is `running`), with OpenCode child sessions still worth
 * following (`listOpenOpencodeChildSessions`: rows `running`, or `orphaned`,
 * whatever their age — a restart or a hand-over left them). No clock ends the
 * following (P21, §7.8): an orphan stops being a reason to listen only when
 * its export reports an outcome or the server no longer lists the child.
 */
export async function opencodeLingerCandidates(
  runningTaskIds: string[],
): Promise<{ taskId: string; runId: string; harnessId: string; sessionId: string }[]> {
  const ids = new Set<string>([
    ...(await subagents.taskIdsWithRunning()),
    ...(await subagents.opencodeOrphanedTaskIdsSince(ANY_ORPHAN_AGE_SINCE_MS)),
  ]);
  const live = new Set(runningTaskIds);
  const out: { taskId: string; runId: string; harnessId: string; sessionId: string }[] = [];
  for (const taskId of ids) {
    if (live.has(taskId)) continue;
    if ((await listOpenOpencodeChildSessions(taskId)).length === 0) continue;
    const task = await tasks.get(taskId);
    const harness = task && task.archivedAt == null ? await deps.resolveHarness(task.agent) : null;
    if (!task || !harness || harness.kind !== "opencode") continue;
    const last = await runs.latestForTask(taskId);
    if (!last?.opencodeSessionId || (await opencodeTurnOfRun(last.id))?.server !== "agetor") continue;
    out.push({ taskId, runId: last.id, harnessId: harness.id, sessionId: last.opencodeSessionId });
  }
  return out;
}

/** The columns of a boot-time `running` run row that the server-run reconcile reads. */
export interface OpencodeBootRunRow {
  id: string;
  task_id: string;
  agent: string;
  opencode_session_id: string | null;
  started_at: number;
}

/** What `reconcileOrphans` asks of the server-run reconcile, row by row and then once for the held tasks. */
export interface OpencodeServerReconcile {
  /**
   * A `running` run of a turn on the agetor-owned server (breadcrumb
   * `server=agetor`): reattach it over HTTP. True: reattached and registered;
   * false: orphan it; null: not such a run (or the task is gone, or a newer
   * run of the task was reattached already), for the caller's other paths.
   */
  reattach(row: OpencodeBootRunRow, task: Task | null, alreadyReattached: boolean): boolean | null;
  /** Whether the run is a turn on the agetor-owned server, whatever `reattach` answered: such a run never starts on an agent host. */
  isServerRun(row: OpencodeBootRunRow): boolean;
  /** Whether the run's session on the adopted server holds the message with this client id: `unknown` when the server can't be read. */
  promptLanded(row: OpencodeBootRunRow, clientMessageId: string): Promise<"present" | "absent" | "unknown">;
  /**
   * After the run pass: listen again for the background subagents of the
   * tasks whose last turn is over (a held task). Returns the task ids that got
   * a lingering handle.
   */
  lingerHeldTasks(reattachedTaskIds: ReadonlySet<string>): Promise<Set<string>>;
}

/**
 * The OpenCode-server part of the boot reconcile (`reconcileOrphans`): one
 * probe of the adopted servers for every server run and linger candidate,
 * under one budget, then the per-row reattach and the boot linger.
 */
export async function reconcileOpencodeServerRuns(stale: OpencodeBootRunRow[]): Promise<OpencodeServerReconcile> {
  // Every row's harness in one hop; the reattach below reads it synchronously.
  const rowHarnesses = new Map<string, Harness | null>();
  (await deps.resolveHarnesses(stale.map((r) => r.agent))).forEach((h, i) => rowHarnesses.set(stale[i]!.id, h));
  const harnessOfRow = (r: OpencodeBootRunRow): Harness | null => rowHarnesses.get(r.id) ?? null;
  // The rows that might be server runs (an OpenCode harness and a session id), looked up in one call.
  const maybeServerRuns = stale.filter((r) => harnessOfRow(r)?.kind === "opencode" && !!r.opencode_session_id);
  const serverRunIds = new Set<string>();
  (await opencodeTurnsOfRuns(maybeServerRuns.map((r) => r.id))).forEach((turn, i) => {
    if (turn?.server === "agetor") serverRunIds.add(maybeServerRuns[i]!.id);
  });
  const isServerRun = (r: OpencodeBootRunRow): boolean => serverRunIds.has(r.id);
  const lingerCandidates = await opencodeLingerCandidates(stale.map((r) => r.task_id));
  const sessionProbes = await probeOpencodeSessionsAtBoot([
    ...stale.flatMap((r) => {
      const harness = harnessOfRow(r);
      return harness && isServerRun(r) ? [{ key: r.id, harnessId: harness.id, sessionId: r.opencode_session_id! }] : [];
    }),
    ...lingerCandidates.map((c) => ({ key: `task:${c.taskId}`, harnessId: c.harnessId, sessionId: c.sessionId })),
  ]);
  return {
    isServerRun,
    async promptLanded(row, clientMessageId) {
      const harness = harnessOfRow(row);
      const server = harness ? getOpencodeServer(harness.id) : undefined;
      if (!server || !row.opencode_session_id) return "unknown";
      return await opencodePromptLanded(createOpencodeClient(server, { timeoutMs: OPENCODE_BOOT_PROBE_MS }), row.opencode_session_id, clientMessageId);
    },
    reattach(row, task, alreadyReattached) {
      // The turn lives on the server (its own agent host), not a per-run one
      // (plan D9), so it reattaches over HTTP. `shared`/`standalone` runs (a v2
      // turn from before this driver, or the kill switch) keep the caller's
      // reattach.
      if (task === null || alreadyReattached || !isServerRun(row)) return null;
      const endLag = beginLagLabel(`boot reattach · task ${row.task_id}`, { taskId: row.task_id, runId: row.id });
      try {
        const onChunk = deps.makeChunkHandler(row.id, row.task_id, "opencode", task.mode);
        const spawned = reattachOpencodeServerRun(
          { ...row, opencode_session_id: row.opencode_session_id! },
          task,
          onChunk,
          sessionProbes.get(row.id) ?? "unknown",
          harnessOfRow(row),
        );
        if (!spawned) return false;
        deps.registerActiveRun(row.id, row.task_id, task, spawned);
        deps.attachDoneHandler(row.id, row.task_id, spawned);
        onChunk("status", "reconnected to live session after agetor restart");
        return true;
      } finally {
        endLag();
      }
    },
    async lingerHeldTasks(reattachedTaskIds) {
      const lingered = new Set<string>();
      for (const c of lingerCandidates) {
        if (reattachedTaskIds.has(c.taskId) || sessionProbes.get(`task:${c.taskId}`) !== "ok") continue;
        const task = await tasks.get(c.taskId);
        const harness = task ? await deps.resolveHarness(task.agent) : null;
        if (!task || !harness || harness.id !== c.harnessId) continue;
        try {
          const turn = lingerOpencodeServerAgent({
            taskId: c.taskId,
            runId: c.runId,
            harness,
            cwd: task.worktreePath ?? task.workdir,
            task,
            sessionId: c.sessionId,
            onChunk: deps.makeChunkHandler(c.runId, c.taskId, "opencode", task.mode),
            hooks: opencodeTurnHooksFor(harness.id, c.runId, c.taskId, "attach"),
          });
          addLingeringOpencodeTurn({ taskId: c.taskId, harnessId: harness.id, turn });
          lingered.add(c.taskId);
        } catch (err) {
          console.warn(`[agetor] could not listen for the background subagents of task ${c.taskId}:`, err);
        }
      }
      return lingered;
    },
  };
}

/* ── Server wake (D7) ──────────────────────────────────────────────────── */

/** harness id -> OpenCode session id -> task id: the sessions the hub watches for an execution the server starts by itself. */
let opencodeWakeTargets = new Map<string, Map<string, string>>();
let opencodeDriverStarted = false;
/** Bumped on every driver start: work begun under an earlier start (a wake input read) is dropped. */
let opencodeDriverGeneration = 0;
let opencodeWatchScheduled = false;
let opencodeWatchRefreshing = false;
let opencodeWatchDirty = false;
/** Completed watch refreshes (a test barrier). */
let opencodeWatchRefreshCount = 0;
let opencodeSweepTimer: ReturnType<typeof setInterval> | null = null;
let opencodeSweepInFlight = false;

interface DeferredOpencodeWake {
  serverKey: string;
  sessionId: string;
  envelope: OpencodeEnvelope;
  /** Known by now: the hub's, or rebuilt from the server (`blind`). */
  input: OpencodeWakeInput;
  /** The hub could not see this execution's input (its wake came `known: false`). */
  blind: boolean;
}

/** A wake the orchestrator could not act on yet (the task's own turn was still settling, or a start held it); retried once that is over. */
const deferredOpencodeWakes = new Map<string, DeferredOpencodeWake>();

/**
 * taskId -> the execution a Stop of the task was interrupting when its wake
 * came in (should-fix 2: OpenCode had not confirmed the stop, the driver
 * settled anyway and unsubscribed, and the hub reported the still-open
 * execution as a wake). The retry interrupts that execution instead of minting
 * a run for it. Bounded by the number of tasks; an entry expires.
 */
const stoppedOpencodeExecutions = new Map<string, { sessionId: string; key: string; runId: string; at: number }>();
const STOPPED_EXECUTION_TTL_MS = 10 * 60_000;

/** taskId -> when agetor last began stopping the task's OpenCode turn (a Stop, delete, archive or harness switch). */
const opencodeStopRequestedAt = new Map<string, number>();
const STOP_MARKS_MAX = 1000;

/**
 * How long the sessions of a deleted, archived or switched task stay watched
 * (mapped to "interrupt" while the task has no card for them). The sessions
 * themselves are named by persisted tombstones (`opencodeWatchTombstones`,
 * migration 083), so the watch outlives a core restart, bounded by
 * {@link OPENCODE_TOMBSTONES_MAX}.
 */
const OPENCODE_GONE_WATCH_MS = 24 * 60 * 60_000;
const OPENCODE_TOMBSTONES_MAX = 500;
/** The sessions one drop tombstones, newest first. */
const OPENCODE_TOMBSTONE_SESSIONS_PER_TASK = 16;

/** The last wake decisions, newest last (a test seam; bounded). */
const wakeLog: { taskId: string | null; sessionId: string; outcome: OpencodeWakeOutcome }[] = [];
type OpencodeWakeOutcome = "minted" | "deferred" | "refused" | "interrupted-no-card" | "interrupted-tail" | "interrupted-stopped" | "interrupted-dropped" | "skipped-tail";
const WAKE_LOG_MAX = 200;
function logWake(taskId: string | null, sessionId: string, outcome: OpencodeWakeOutcome): void {
  wakeLog.push({ taskId, sessionId, outcome });
  if (wakeLog.length > WAKE_LOG_MAX) wakeLog.splice(0, wakeLog.length - WAKE_LOG_MAX);
}

const WAKE_SLICE_MS = 15;

/** The hub's identity of an execution (`wakeKey` in opencode-hub.ts): its `execution.started` id, else session and time. */
function opencodeExecutionKey(sessionId: string, e: OpencodeEnvelope): string {
  return e.id ?? `${sessionId}:${e.created ?? ""}`;
}

/** A Stop (or a delete, archive or harness switch) of the task's OpenCode turn begins now. */
export function noteOpencodeStopRequested(taskId: string, now: number = Date.now()): void {
  opencodeStopRequestedAt.delete(taskId);
  opencodeStopRequestedAt.set(taskId, now);
  while (opencodeStopRequestedAt.size > STOP_MARKS_MAX) {
    const oldest = opencodeStopRequestedAt.keys().next().value;
    if (oldest === undefined) break;
    opencodeStopRequestedAt.delete(oldest);
  }
}

/**
 * Recompute what the hub watches (D7): the session of every non-archived
 * task on an OpenCode harness whose last run recorded `server=agetor`, plus,
 * for 24 h, those of archived and deleted tasks (a wake there is interrupted).
 * Cheap to call; calls coalesce, and the work is sliced. A no-op before
 * `startOpencodeServerDriver()` (the wake handler is installed only after the
 * boot restore).
 */
export function scheduleOpencodeWatchRefresh(): void {
  if (!opencodeDriverStarted) return;
  if (opencodeWatchRefreshing) {
    opencodeWatchDirty = true;
    return;
  }
  if (opencodeWatchScheduled) return;
  opencodeWatchScheduled = true;
  setImmediate(() => {
    opencodeWatchScheduled = false;
    void runOpencodeWatchRefresh();
  });
}

async function runOpencodeWatchRefresh(): Promise<void> {
  opencodeWatchRefreshing = true;
  try {
    do {
      opencodeWatchDirty = false;
      await refreshOpencodeWatchesOnce();
    } while (opencodeWatchDirty && opencodeDriverStarted);
  } catch (err) {
    console.warn("[agetor] opencode: refreshing the wake watch failed:", err);
  } finally {
    opencodeWatchRefreshing = false;
  }
}

async function refreshOpencodeWatchesOnce(): Promise<void> {
  // The last run (any status) of every task that ever had an OpenCode session,
  // when it has one: non-archived tasks, and those archived within the last
  // 24 h (their wakes are interrupted: `opencodeWakeBlocker`).
  const now = Date.now();
  const allRows = await runs.lastOpencodeSessionRunPerTask({ archivedSinceMs: now - OPENCODE_GONE_WATCH_MS });
  if (!opencodeDriverStarted) return;
  // Only the rows of OpenCode harnesses are asked about their turn, all in one
  // call rather than one round trip per task.
  const allHarnesses = await deps.resolveHarnesses(allRows.map((row) => row.agent));
  const rows = allRows.flatMap((row, i) => {
    const harness = allHarnesses[i];
    return harness?.kind === "opencode" ? [{ ...row, harness }] : [];
  });
  const turns = await opencodeTurnsOfRuns(rows.map((row) => row.runId));
  const next = new Map<string, Map<string, string>>();
  let sliceStart = Date.now();
  for (const [i, row] of rows.entries()) {
    if (Date.now() - sliceStart > WAKE_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = Date.now();
      if (!opencodeDriverStarted) return;
    }
    const harness = row.harness;
    if (turns[i]?.server !== "agetor") continue;
    let sessions = next.get(harness.id);
    if (!sessions) next.set(harness.id, (sessions = new Map()));
    sessions.set(row.sessionId, row.taskId);
  }
  // Sessions a task let go of (deleted, archived, switched): the last run of
  // the task no longer names them (a deleted task has no runs at all), so only
  // the persisted tombstone does.
  let tombstones: Awaited<ReturnType<typeof opencodeWatchTombstones.live>> = [];
  try {
    tombstones = await opencodeWatchTombstones.live(now, OPENCODE_TOMBSTONES_MAX);
  } catch (err) {
    console.warn("[agetor] opencode: couldn't read the watched sessions of dropped tasks:", err);
  }
  for (const t of tombstones) {
    let sessions = next.get(t.harnessId);
    if (!sessions) next.set(t.harnessId, (sessions = new Map()));
    if (!sessions.has(t.sessionId)) sessions.set(t.sessionId, t.taskId);
  }
  const previous = opencodeWakeTargets;
  opencodeWakeTargets = next;
  for (const harnessId of new Set([...previous.keys(), ...next.keys()])) {
    const server = getOpencodeServer(harnessId);
    // No server: nothing to watch. Every turn that starts one schedules a refresh again.
    if (!server) continue;
    watchOpencodeSessionsForWake(
      harnessId,
      { url: server.url, password: server.password, epoch: server.startedAt },
      [...(next.get(harnessId)?.keys() ?? [])],
    );
  }
  opencodeWatchRefreshCount += 1;
}

/** The task's OpenCode sessions, newest first: (harness, session) pairs, at most `max`. */
async function opencodeServerSessionsOfTask(taskId: string, max = 4): Promise<{ harnessId: string; sessionId: string }[]> {
  const out: { harnessId: string; sessionId: string }[] = [];
  const seen = new Set<string>();
  for (const r of await runs.sessionIdsForTask(taskId, "opencode_session_id")) {
    const harness = await deps.resolveHarness(r.agent);
    if (!harness || harness.kind !== "opencode") continue;
    const key = `${harness.id}\u0000${r.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ harnessId: harness.id, sessionId: r.sessionId });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * A task lets go of its OpenCode sessions (delete, archive, a harness switch):
 * keep watching every distinct one of them (newest first, bounded) for 24 h,
 * so an execution OpenCode starts on one later is interrupted instead of
 * running unattended. Persisted (migration 083): it outlives a restart, and
 * the runs of a deleted task, which is why it is called before they go. The
 * watch maps a session to its task; whether a wake there is interrupted is
 * decided from the task's state at the time (`opencodeWakeBlocker`), so a
 * task switched back keeps its own session. Never throws.
 */
export async function tombstoneOpencodeSessionsOfTask(taskId: string, now: number = Date.now()): Promise<void> {
  try {
    const sessions = await opencodeServerSessionsOfTask(taskId, OPENCODE_TOMBSTONE_SESSIONS_PER_TASK);
    if (sessions.length === 0) return;
    await opencodeWatchTombstones.put(
      sessions.map((x) => ({ sessionId: x.sessionId, harnessId: x.harnessId, taskId })),
      now + OPENCODE_GONE_WATCH_MS,
      now,
      OPENCODE_TOMBSTONES_MAX,
    );
  } catch (err) {
    console.warn(`[agetor] opencode: couldn't keep watching the sessions of task ${taskId}:`, err);
  }
}

/** Interrupt budget of one call at a drop, the children listed per session, and the drop's whole budget. */
const OPENCODE_DROP_CALL_MS = 3_000;
const OPENCODE_DROP_CHILDREN_MAX = 50;
const OPENCODE_DROP_BUDGET_MS = 8_000;

/**
 * Delete, archive or a harness switch: interrupt what the server is still
 * running for the task, over HTTP and with or without a local handle (a
 * linger may have ended, a child's interrupt may have failed, a boot may not
 * have lingered): each of its sessions on the agetor-owned server first, then
 * that session's executing children (listed from the server, capped, plus the
 * open child rows), each noted as stopped by agetor before its interrupt so its
 * "cancelled" wake reads as the tail of this stop (R4). Bounded, best effort,
 * never throws.
 */
export async function interruptOpencodeSessionsOfDroppedTask(taskId: string): Promise<void> {
  try {
    const targets = await opencodeServerSessionsOfTask(taskId);
    if (targets.length === 0) return;
    const openRows = await listOpenOpencodeChildSessions(taskId);
    const work = Promise.allSettled(
      targets.map(async (t) => {
        const server = getOpencodeServer(t.harnessId);
        if (!server) return;
        const c = createOpencodeClient(server, { timeoutMs: OPENCODE_DROP_CALL_MS });
        // The root first, and waited for (as the driver's kill does): a child's
        // "cancelled" item then lands on a parent that is no longer executing.
        await c.interrupt(t.sessionId).catch(() => false);
        let listed: string[] = [];
        try {
          listed = (await c.listChildren(t.sessionId))
            .map((k) => (k && typeof k === "object" ? (k as { id?: unknown }).id : undefined))
            .filter((id): id is string => typeof id === "string");
        } catch {
          /* the open rows are enough */
        }
        let candidates = [...new Set([...listed, ...openRows])];
        // Only what is executing: a finished child is neither interrupted nor noted.
        try {
          const executing = await c.activeSessions();
          candidates = candidates.filter((id) => id in executing);
        } catch {
          /* can't tell: interrupt them all */
        }
        await Promise.allSettled(
          candidates.slice(0, OPENCODE_DROP_CHILDREN_MAX).map(async (id) => {
            await noteOpencodeChildStoppedByAgetor({ taskId, childSessionId: id });
            await c.interrupt(id);
          }),
        );
      }),
    );
    await boundedOpencodeWait(work, OPENCODE_DROP_BUDGET_MS);
  } catch (err) {
    console.warn(`[agetor] opencode: couldn't interrupt the sessions of task ${taskId}:`, err);
  }
}

/** The answer of `stopOpencodeSubagent`: the route's own shape (`stopSubagent` in orchestrator.ts returns it as is). */
export type OpencodeSubagentStopResult = { ok: true } | { ok: false; status: 404 | 409 | 502 | 503; error: string };

/**
 * Stop one OpenCode 2.x subagent tab (`POST /tasks/:id/subagents/:subId/stop`, docs/specs/session-survival.md, "Stop"): its
 * child session is interrupted through the agetor-owned server of the run's harness, and the main turn goes on. The child is
 * noted as stopped by agetor BEFORE the interrupt goes out, so the parent's "subagent cancelled" wake that follows is read as
 * the tail of this Stop (decision R4), not as a new turn; a Stop the server did not take withdraws the note again.
 * 409: the row is not running, belongs to an `opencode run` turn (1.x, or the `run` kill switch: no server holds it,
 * ever), is not a child session, or the server holds nothing executing there; 503: this core has no running server for
 * the harness (it is reconnecting); 502: the server did not answer the interrupt.
 */
export function stopOpencodeSubagent(taskId: string, row: Pick<Subagent, "runId" | "sourcePath" | "status" | "toolUseId">): Promise<OpencodeSubagentStopResult> {
  // One Stop per child at a time: a second press takes the first one's answer, so it never reads the first's note as an earlier Stop's.
  const inFlight = opencodeSubagentStops.get(row.sourcePath);
  if (inFlight) return inFlight;
  const stopping = stopOpencodeSubagentOnce(taskId, row).finally(() => opencodeSubagentStops.delete(row.sourcePath));
  opencodeSubagentStops.set(row.sourcePath, stopping);
  return stopping;
}

/** The subagent Stops being sent now, by the row's `sourcePath` (the child session). */
const opencodeSubagentStops = new Map<string, Promise<OpencodeSubagentStopResult>>();

async function stopOpencodeSubagentOnce(taskId: string, row: Pick<Subagent, "runId" | "sourcePath" | "status" | "toolUseId">): Promise<OpencodeSubagentStopResult> {
  if (row.status !== "running") return { ok: false, status: 409, error: "that subagent is not running" };
  // Only the `run` transport records the launching tool call on the row (`canStopSubagentTab` hides the button for it).
  if (row.toolUseId) return { ok: false, status: 409, error: "a subagent of an `opencode run` turn cannot be stopped on its own; Stop the task instead" };
  const child = opencodeChildSessionOf(row);
  if (!child) return { ok: false, status: 409, error: "this OpenCode run cannot stop one subagent on its own" };
  const task = await tasks.get(taskId);
  if (!task) return { ok: false, status: 404, error: "task not found" };
  const run = row.runId ? await runs.get(row.runId) : null;
  const harness = await deps.resolveHarness(run?.agent ?? task.agent);
  if (!harness || harness.kind !== "opencode") return { ok: false, status: 409, error: "this OpenCode run cannot stop one subagent on its own" };
  const server = getOpencodeServer(harness.id);
  if (!server) return { ok: false, status: 503, error: "the OpenCode server is being reconnected — try again in a moment" };
  const client = createOpencodeClient(server, { timeoutMs: OPENCODE_DROP_CALL_MS });
  // Noted before the interrupt goes out: the wake can arrive before the answer does.
  const notedBefore = await wasOpencodeChildStoppedByAgetor(child);
  const notedAt = Date.now();
  await noteOpencodeChildStoppedByAgetor({ taskId, childSessionId: child }, notedAt);
  // Only our own is withdrawn: not an earlier Stop's, and not one another path (a Stop of the run, a delete) made since.
  const withdraw = async (): Promise<void> => {
    if (!notedBefore) await withdrawOpencodeChildStopNote(child, notedAt);
  };
  let interrupted: boolean;
  try {
    interrupted = await client.interrupt(child);
  } catch (err) {
    console.warn(`[agetor] opencode: couldn't interrupt subagent session ${child} of task ${taskId}:`, err);
    // Only a refusal withdraws it. A timeout, a dropped connection or an answer that cannot be read may still have been
    // acted on, and then the note is what keeps the wake from opening a run.
    if (err instanceof OpencodeHttpError && err.status >= 400 && err.status < 500) await withdraw();
    return { ok: false, status: 502, error: "the OpenCode server did not take the stop" };
  }
  if (!interrupted) {
    await withdraw();
    return { ok: false, status: 409, error: "that subagent is not running" };
  }
  return { ok: true };
}

type OpencodeWakeDecision =
  | { kind: "go"; taskId: string; task: Task; harness: Harness }
  | { kind: "defer"; taskId: string }
  /** Nothing to do: not a session of ours, or the process is exiting. */
  | { kind: "refuse" }
  /** The session's task has no card to pull back (gone, archived, tearing down, moved to another harness, transport or session): stop the execution instead. */
  | { kind: "interrupt"; taskId: string };

/** How long the interrupt of an execution with no card waits for the server. */
const OPENCODE_WAKE_INTERRUPT_MS = 5_000;

/**
 * The checks a wake shares before and after the claim: whether the task a
 * watched session belongs to can still take a run on this server. The task
 * and its harness when it can; `"interrupt"` when it has no card to pull back.
 */
interface WakeSnapshot {
  task: Task | null;
  /** The task's agent resolved (`deps.resolveHarness`), for the synchronous gates. */
  harness: Harness | null;
  /** The task's newest session on the harness its agent resolves to. */
  lastSessionId: string | null;
  latestRun: Run | null;
}

/** The database reads a wake decision needs, taken before any of its (synchronous) gates and the claim. */
async function readWakeSnapshot(taskId: string): Promise<WakeSnapshot> {
  const task = await tasks.get(taskId);
  const harness = task ? await deps.resolveHarness(task.agent) : null;
  const lastSessionId = harness ? await deps.findLastSessionIdForHarness(taskId, "opencode_session_id", harness.id) : null;
  return { task, harness, lastSessionId, latestRun: await runs.latestForTask(taskId) };
}

function opencodeWakeBlocker(
  serverKey: string,
  sessionId: string,
  taskId: string,
  snap: WakeSnapshot,
): { task: Task; harness: Harness } | "interrupt" {
  const task = snap.task;
  if (!task || task.archivedAt != null || deps.isTaskTearingDown(taskId)) return "interrupt";
  const harness = snap.harness;
  if (!harness || harness.kind !== "opencode" || harness.id !== serverKey || !harness.enabled) return "interrupt";
  // The transport the harness's turns take now (an unknown version reads as
  // the server: only a known 1.x CLI or the kill switch says otherwise).
  if (opencodeTransportOfTurn(peekCachedCliVersion(harness)) !== "server") return "interrupt";
  if (snap.lastSessionId !== sessionId) return "interrupt";
  return { task, harness };
}

/** Any live handle of the task (one being stopped included). */
function hasHandleOfTask(taskId: string): boolean {
  for (const h of deps.active.values()) if (h.taskId === taskId) return true;
  return false;
}

/** A live handle of the task that is NOT being stopped: its driver owns what runs on the session. */
function hasLiveHandleOfTask(taskId: string): boolean {
  for (const h of deps.active.values()) if (h.taskId === taskId && !h.cancelled) return true;
  return false;
}

/**
 * Whether the server's own execution on `sessionId` becomes a run now (plan
 * D7, R3). The database reads come first ({@link readWakeSnapshot}); every gate
 * after them is synchronous, and the caller claims the task right after the
 * last gate with nothing awaited in between (the claim re-checks the database
 * state, {@link decideOpencodeWakeClaimed}). A wake is
 * never refused because the user stopped the task earlier or parked its card
 * (Done, Backlog, Blocked): the run pulls the card back to Running. It is
 * INTERRUPTED when the task has no card to pull back (gone, archived, tearing
 * down, moved to another harness, transport or session), so nothing runs
 * unattended. It is REFUSED only when the session is not one of ours or the
 * process is exiting. The tail of a child agetor stopped is interrupted
 * before this is asked (`isTailOfAgetorStop`, plan R4), and so is the
 * execution a Stop was interrupting (`stoppedOpencodeExecutions`). It DEFERS
 * when a start is in flight or one of the task's own runs is still live,
 * settling or being stopped.
 */
async function decideOpencodeWake(serverKey: string, sessionId: string): Promise<OpencodeWakeDecision> {
  if (deps.launchesFrozen()) return { kind: "refuse" };
  const watched = opencodeWakeTargets.get(serverKey)?.get(sessionId);
  if (!watched) return { kind: "refuse" };
  const snap = await readWakeSnapshot(watched);
  // Everything below is synchronous. The watch may have been recomputed, or the
  // process may have started exiting, while the reads were out.
  if (deps.launchesFrozen()) return { kind: "refuse" };
  const taskId = opencodeWakeTargets.get(serverKey)?.get(sessionId);
  if (!taskId || taskId !== watched) return { kind: "refuse" };
  const ok = opencodeWakeBlocker(serverKey, sessionId, taskId, snap);
  if (ok === "interrupt") return { kind: "interrupt", taskId };
  // A start or send holds the task: decide again when it releases the claim.
  if (deps.startingTaskIds.has(taskId)) return { kind: "defer", taskId };
  // The task's own turn is still live or settling. The execution is usually
  // that turn's tail (a background child's result starting the next one), and
  // the hub fires this in the same dispatch that settled the driver, before the
  // done handler has moved the run row. Wait for the settle, then decide
  // again. That includes a turn the user is stopping: the execution it was
  // running is remembered as the stopped one (`onOpencodeServerWake`), and the
  // retry interrupts it rather than minting a run; one OpenCode started after
  // the Stop (a background child that finished meanwhile) is new work, and the
  // retry makes it a run (plan R3). OpenCode 2.1.3 does not start an execution
  // for input left pending by an interrupt: it parks it until the next prompt
  // (docs/plans/opencode-server-driver-spikes.md).
  if (snap.latestRun?.status === "running") return { kind: "defer", taskId };
  if (hasHandleOfTask(taskId)) return { kind: "defer", taskId };
  return { kind: "go", taskId, task: ok.task, harness: ok.harness };
}

/**
 * Stop an execution the server started on a watched session that must not run
 * (no card to pull back, the tail of agetor's own Stop, the execution a Stop
 * was interrupting). Bounded and best effort: a server that can't be asked
 * keeps it, and nothing here throws. `guard` is re-checked right before the
 * call goes out: false sends nothing.
 */
function interruptOpencodeWakeExecution(
  serverKey: string,
  sessionId: string,
  taskId: string | null,
  outcome: Extract<OpencodeWakeOutcome, `interrupted-${string}`>,
  guard: () => boolean = () => true,
): void {
  const server = getOpencodeServer(serverKey);
  if (!server) return;
  const client = createOpencodeClient(server, { timeoutMs: OPENCODE_WAKE_INTERRUPT_MS });
  if (!guard()) {
    if (outcome === "interrupted-tail") logWake(taskId, sessionId, "skipped-tail");
    return;
  }
  logWake(taskId, sessionId, outcome);
  void client
    .interrupt(sessionId)
    .catch((err) => console.warn(`[agetor] opencode: couldn't stop the execution of session ${sessionId} (task ${taskId}):`, err));
}

/**
 * The execution is only OpenCode reporting background children that agetor
 * itself interrupted (a Stop, delete, archive or harness switch): it wakes the
 * parent with a synthetic `state="cancelled"` item for each (plan R4). That is
 * the tail of the user's Stop, not new work, so it never becomes a run. Every
 * input item must be such a notice: a user message, or any other synthetic
 * item (a child that completed or failed), makes it new work (R3).
 */
async function isTailOfAgetorStop(input: Pick<OpencodeWakeInput, "items">): Promise<boolean> {
  if (input.items.length === 0) return false;
  for (const i of input.items) {
    if (!i.synthetic || i.source !== "subagent" || i.state !== "cancelled" || typeof i.childID !== "string") return false;
    if (!(await wasOpencodeChildStoppedByAgetor(i.childID))) return false;
  }
  return true;
}

/** Pages of the session's newest messages read to rebuild an execution's input. */
const UNKNOWN_INPUT_PAGE_LIMIT = 50;
const UNKNOWN_INPUT_MAX_PAGES = 3;
/** An empty rebuilt input is read once more, this much later, before it is called new work. */
const UNKNOWN_INPUT_RECHECK_MS = 250;

type OpencodeWakeItem = OpencodeWakeInput["items"][number];

function wakeItemOf(id: unknown, type: unknown, meta: unknown): OpencodeWakeItem | null {
  if (typeof id !== "string") return null;
  const m = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
  return {
    inboxId: id,
    synthetic: type === "synthetic",
    ...(typeof m.source === "string" ? { source: m.source } : {}),
    ...(typeof m.childID === "string" ? { childID: m.childID } : {}),
    ...(typeof m.state === "string" ? { state: m.state } : {}),
  };
}

/** A message record's `time.created`, or null when it has none. */
function createdAtOf(rec: { time?: unknown }): number | null {
  const t = rec.time && typeof rec.time === "object" ? (rec.time as { created?: unknown }).created : undefined;
  return typeof t === "number" && Number.isFinite(t) ? t : null;
}

/**
 * The input OpenCode delivered to the execution that started at `anchor`: the
 * session's `user` and `synthetic` messages after the `idle` record of the
 * execution before it (the newest one created no later than `anchor`; one
 * with no time counts too) and before the next `idle` record (this
 * execution's own end, when it is over). Position decides, not time: a user
 * message keeps its enqueue time, which can predate that idle record (r3 Q4).
 * Newest pages first, bounded; with no such idle record in them, everything
 * read before the first idle record counts.
 */
async function deliveredOpencodeInput(
  c: ReturnType<typeof createOpencodeClient>,
  sessionId: string,
  anchor: number,
): Promise<OpencodeWakeItem[]> {
  const newestFirst: { id?: unknown; type?: unknown; metadata?: unknown }[] = [];
  let cursor: string | undefined;
  let anchored = false;
  for (let page = 0; page < UNKNOWN_INPUT_MAX_PAGES && !anchored; page++) {
    const r = await c.listMessages(sessionId, cursor ? { limit: UNKNOWN_INPUT_PAGE_LIMIT, cursor } : { limit: UNKNOWN_INPUT_PAGE_LIMIT, order: "desc" });
    for (const m of r.data) {
      if (!m || typeof m !== "object") continue;
      const rec = m as { id?: unknown; type?: unknown; metadata?: unknown; time?: unknown };
      if (rec.type === "idle") {
        const at = createdAtOf(rec);
        if (at === null || at <= anchor) {
          anchored = true;
          break;
        }
      }
      newestFirst.push(rec);
    }
    cursor = r.cursor?.next;
    if (!cursor || r.data.length === 0) break;
  }
  const out: OpencodeWakeItem[] = [];
  for (const rec of newestFirst.reverse()) {
    if (rec.type === "idle") break;
    if (rec.type !== "user" && rec.type !== "synthetic") continue;
    const item = wakeItemOf(rec.id, rec.type, rec.metadata);
    if (item) out.push(item);
  }
  return out;
}

/**
 * The input of an execution the hub could not have seen enqueued (a wake after
 * a reconnect or a resync, an adopted or newly watched session, a trimmed
 * pending set), rebuilt from the server: what is still pending in the
 * session's inbox plus what OpenCode delivered to the execution that started
 * at `anchor` ({@link deliveredOpencodeInput}). The inbox is read FIRST: an
 * item delivered between the two reads is in the message list by then (r3
 * Q9), so it is seen in one of them. An empty answer is read once more before
 * it stands. Null when the server can't be asked.
 */
async function readOpencodeExecutionInput(
  serverKey: string,
  sessionId: string,
  anchor: number,
): Promise<OpencodeWakeItem[] | null> {
  const server = getOpencodeServer(serverKey);
  if (!server) return null;
  const c = createOpencodeClient(server, { timeoutMs: OPENCODE_WAKE_INTERRUPT_MS });
  const readOnce = async (): Promise<OpencodeWakeItem[]> => {
    const pending = await c.listInbox(sessionId);
    const items = new Map<string, OpencodeWakeItem>();
    for (const it of await deliveredOpencodeInput(c, sessionId, anchor)) items.set(it.inboxId, it);
    for (const it of pending) {
      const item = wakeItemOf(it.id, it.type, it.metadata);
      if (item && !items.has(item.inboxId)) items.set(item.inboxId, item);
    }
    return [...items.values()];
  };
  try {
    const first = await readOnce();
    if (first.length > 0) return first;
    await new Promise<void>((resolve) => setTimeout(resolve, UNKNOWN_INPUT_RECHECK_MS));
    return await readOnce();
  } catch {
    return null;
  }
}

/** Whether the execution started before the task's latest Stop: it is the one that Stop was interrupting. */
function startedBeforeStop(taskId: string, envelope: OpencodeEnvelope): boolean {
  const stopAt = opencodeStopRequestedAt.get(taskId);
  return stopAt !== undefined && typeof envelope.created === "number" && envelope.created < stopAt;
}

/**
 * A wake that comes in while a Stop of the task is settling may be for the
 * execution that Stop was interrupting (should-fix 2: OpenCode had not
 * confirmed the interrupt, the driver settled anyway and unsubscribed). It is
 * remembered as the stopped one when it started before the Stop, or when the
 * hub could not see it start (`blind`) and the stopped turn joined an
 * execution already running (a reattach or a wake: the driver never saw that
 * execution start either, so it is the one being stopped). The retry then
 * interrupts it instead of minting a run.
 */
function rememberStoppedOpencodeExecution(taskId: string, sessionId: string, envelope: OpencodeEnvelope, blind: boolean): void {
  let stoppingRunId: string | null = null;
  let attach = false;
  for (const [runId, h] of deps.active) {
    if (h.taskId !== taskId || !h.cancelled) continue;
    stoppingRunId ??= runId;
    if (attachJoinRunIds.has(runId)) {
      attach = true;
      stoppingRunId = runId;
    }
  }
  if (stoppingRunId === null) return;
  if (!startedBeforeStop(taskId, envelope) && !(blind && attach)) return;
  stoppedOpencodeExecutions.set(taskId, {
    sessionId,
    key: opencodeExecutionKey(sessionId, envelope),
    runId: stoppingRunId,
    at: Date.now(),
  });
}

/**
 * Wake handlers (and the steer requeue handler) in flight. The hub and the
 * driver call them synchronously, but a decision reads the database first, so
 * it finishes a moment later; this set lets a test (and nothing else) wait for
 * the ones started so far.
 */
const wakeHandlersInFlight = new Set<Promise<unknown>>();

function trackWakeHandler(p: Promise<unknown>): void {
  const tracked = p.finally(() => wakeHandlersInFlight.delete(tracked));
  wakeHandlersInFlight.add(tracked);
  // The handler never throws (it logs); this only keeps the tracked copy from being an unhandled rejection.
  tracked.catch(() => undefined);
}

/** Wake input reads in flight per harness (the server is running an execution nobody is attached to yet). */
const classifyingOpencodeWakes = new Map<string, number>();
/** Wake runs being minted (task id -> harness): the claim is held, the turn not registered yet. */
const mintingOpencodeWakes = new Map<string, string>();

/**
 * The hub's wake handler: OpenCode started an execution on a watched session
 * no agetor turn is listening to. A wake whose input the hub could not see
 * (`known: false`) has it rebuilt from the server first, at once and before
 * anything defers it ({@link readOpencodeExecutionInput}): later, the session
 * has moved on (the execution's own end is an idle record too) and a Stop's
 * tail would read as new work. A Stop settling right now is looked at before
 * that read, while its handle is still there.
 */
function onOpencodeServerWake(
  serverKey: string,
  sessionId: string,
  envelope: OpencodeEnvelope,
  input: OpencodeWakeInput,
): void {
  try {
    if (input.known) {
      trackWakeHandler(handleOpencodeWake(serverKey, sessionId, envelope, input, false));
      return;
    }
    const taskId = opencodeWakeTargets.get(serverKey)?.get(sessionId) ?? null;
    if (taskId !== null) rememberStoppedOpencodeExecution(taskId, sessionId, envelope, true);
    // No usable start time: the time the hub's snapshot answered, which is now.
    const anchor = typeof envelope.created === "number" ? envelope.created : Date.now();
    const generation = opencodeDriverGeneration;
    classifyingOpencodeWakes.set(serverKey, (classifyingOpencodeWakes.get(serverKey) ?? 0) + 1);
    trackWakeHandler(readOpencodeExecutionInput(serverKey, sessionId, anchor)
      .then((items) => {
        if (!opencodeDriverStarted || generation !== opencodeDriverGeneration) return;
        // A lookup that failed is new work; the ordinary gates still apply.
        return handleOpencodeWake(serverKey, sessionId, envelope, { items: items ?? [], known: true }, true);
      })
      .catch((err) => console.warn("[agetor] opencode: wake handler failed:", err))
      .finally(() => {
        const n = (classifyingOpencodeWakes.get(serverKey) ?? 1) - 1;
        if (n > 0) classifyingOpencodeWakes.set(serverKey, n);
        else classifyingOpencodeWakes.delete(serverKey);
      }));
  } catch (err) {
    console.warn("[agetor] opencode: wake handler failed:", err);
  }
}

/**
 * A wake whose input is known (from the hub, or rebuilt from the server:
 * `blind`). The database reads come first; the gates after the last one and the
 * claim that follows them are synchronous (nothing awaits between a gate and
 * the claim). Never throws.
 */
async function handleOpencodeWake(
  serverKey: string,
  sessionId: string,
  envelope: OpencodeEnvelope,
  input: OpencodeWakeInput,
  blind: boolean,
): Promise<void> {
  try {
    const generation = opencodeDriverGeneration;
    const taskId = opencodeWakeTargets.get(serverKey)?.get(sessionId) ?? null;
    // Whether this execution is the one a Stop of the task is interrupting is
    // read from the live handles at the instant the wake arrives: the stopping
    // handle leaves `deps.active` once its done handler runs, which can be
    // before the database reads below finish. (A blind wake was noted already.)
    if (taskId !== null && !blind) rememberStoppedOpencodeExecution(taskId, sessionId, envelope, false);
    const tail = await isTailOfAgetorStop(input);
    // A driver stop or restart while the notes were read: this wake is not this driver's to act on.
    if (!opencodeDriverStarted || generation !== opencodeDriverGeneration) return;
    if (tail) {
      if (taskId !== null) {
        // A follow-up is starting: interrupting now could land after its
        // message was steered into this execution, and its driver would read
        // that as a user stop. Decide again when its claim is released.
        if (deps.startingTaskIds.has(taskId)) {
          deferredOpencodeWakes.set(taskId, { serverKey, sessionId, envelope, input, blind });
          logWake(taskId, sessionId, "deferred");
          return;
        }
        // A live turn of the task (not one being stopped) listens to the
        // session: its driver owns what runs there.
        if (hasLiveHandleOfTask(taskId)) {
          logWake(taskId, sessionId, "skipped-tail");
          return;
        }
      }
      interruptOpencodeWakeExecution(
        serverKey,
        sessionId,
        taskId,
        "interrupted-tail",
        () => taskId === null || (!deps.startingTaskIds.has(taskId) && !hasLiveHandleOfTask(taskId)),
      );
      return;
    }
    if (taskId !== null && (await handleStoppedOpencodeExecution(serverKey, sessionId, envelope, input, taskId, blind))) return;
    const decision = await decideOpencodeWake(serverKey, sessionId);
    if (!opencodeDriverStarted || generation !== opencodeDriverGeneration) return;
    if (decision.kind === "refuse") {
      logWake(taskId, sessionId, "refused");
      return;
    }
    if (decision.kind === "interrupt") {
      deferredOpencodeWakes.delete(decision.taskId);
      interruptOpencodeWakeExecution(serverKey, sessionId, decision.taskId, "interrupted-no-card");
      return;
    }
    if (decision.kind === "defer") {
      // A Stop of the task is settling: this may be the execution it was
      // interrupting (OpenCode may not have confirmed the interrupt).
      // Remembered, so the retry stops it.
      rememberStoppedOpencodeExecution(decision.taskId, sessionId, envelope, blind);
      deferredOpencodeWakes.set(decision.taskId, { serverKey, sessionId, envelope, input, blind });
      logWake(decision.taskId, sessionId, "deferred");
      return;
    }
    // Claim in this same synchronous run: nothing between the checks above and
    // the claim awaits, so a concurrent start/send for the task sees it.
    const claimed = decision.taskId;
    deps.startingTaskIds.add(claimed);
    mintingOpencodeWakes.set(claimed, serverKey);
    queueMicrotask(() => {
      mintOpencodeWakeRun(claimed, serverKey, sessionId, envelope, input)
        .catch((err) => console.warn(`[agetor] opencode: wake of task ${claimed} failed:`, err))
        .finally(() => {
          mintingOpencodeWakes.delete(claimed);
          void deps.releaseStartingClaim(claimed).catch((err: unknown) => {
            console.warn(`[agetor] opencode: releasing the wake claim of task ${claimed} failed:`, err);
          });
        });
    });
  } catch (err) {
    console.warn("[agetor] opencode: wake handler failed:", err);
  }
}

/**
 * The wake is for the execution a Stop of the task was interrupting
 * (should-fix 2): while that Stop still settles (or a start holds the task) it
 * waits again; after, it is interrupted, never minted. A run that began after
 * the execution did (other than the stopped run itself) took the session
 * over: its driver owns it, and the wake goes down the ordinary path. True
 * when handled here.
 */
async function handleStoppedOpencodeExecution(
  serverKey: string,
  sessionId: string,
  envelope: OpencodeEnvelope,
  input: OpencodeWakeInput,
  taskId: string,
  blind: boolean,
): Promise<boolean> {
  const stopped = stoppedOpencodeExecutions.get(taskId);
  if (!stopped) return false;
  if (Date.now() - stopped.at > STOPPED_EXECUTION_TTL_MS) {
    stoppedOpencodeExecutions.delete(taskId);
    return false;
  }
  if (stopped.sessionId !== sessionId || stopped.key !== opencodeExecutionKey(sessionId, envelope)) return false;
  const latest = await runs.latestForTask(taskId);
  // Another wake handler may have settled this stopped execution while the read was out.
  if (stoppedOpencodeExecutions.get(taskId) !== stopped) return false;
  if (deps.startingTaskIds.has(taskId) || hasHandleOfTask(taskId) || latest?.status === "running") {
    deferredOpencodeWakes.set(taskId, { serverKey, sessionId, envelope, input, blind });
    logWake(taskId, sessionId, "deferred");
    return true;
  }
  stoppedOpencodeExecutions.delete(taskId);
  const created = typeof envelope.created === "number" ? envelope.created : null;
  if (latest && latest.id !== stopped.runId && created !== null && latest.startedAt > created) return false;
  interruptOpencodeWakeExecution(
    serverKey,
    sessionId,
    taskId,
    "interrupted-stopped",
    () => !deps.startingTaskIds.has(taskId) && !hasLiveHandleOfTask(taskId),
  );
  return true;
}

/** The status line of a wake run: OpenCode ran on its own (a background result), or ran a message it had queued. */
export const OPENCODE_WAKE_ON_ITS_OWN_STATUS = "OpenCode continued this session on its own";
export const OPENCODE_WAKE_QUEUED_MESSAGE_STATUS = "OpenCode picked up a message it had queued";

/** Mint the run for a server-started execution (`origin: "agent"`), pull the card to Running from any column, and attach the driver to it. */
async function mintOpencodeWakeRun(
  taskId: string,
  serverKey: string,
  sessionId: string,
  envelope: OpencodeEnvelope,
  input: OpencodeWakeInput,
): Promise<void> {
  // The claim is held; re-check what could have changed since the handler ran.
  const decision = await decideOpencodeWakeClaimed(serverKey, sessionId, taskId);
  if (decision === "interrupt") {
    deferredOpencodeWakes.delete(taskId);
    interruptOpencodeWakeExecution(serverKey, sessionId, taskId, "interrupted-no-card");
    return;
  }
  if (!decision) return;
  const { task, harness } = decision;
  const newRunId = randomUUID();
  const now = Date.now();
  await runs.insert({
    id: newRunId,
    taskId,
    agent: task.agent,
    status: "running",
    startedAt: now,
    endedAt: null,
    exitCode: null,
    // The execution runs on the server's own host, not one of its own.
    tmuxSession: null,
    claudeSessionId: null,
    codexSessionId: null,
    cursorSessionId: null,
    geminiSessionId: null,
    fxSessionId: null,
    antigravitySessionId: null,
    opencodeSessionId: sessionId,
    origin: "agent",
  });
  logWake(taskId, sessionId, "minted");
  const prevColumn: ColumnId = task.column;
  await tasks.update(taskId, { column: "running", runId: newRunId });
  deps.adoptPendingTaskCancel(taskId, newRunId);
  if (prevColumn !== "running") {
    await deps.emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
  }
  const onChunk = deps.makeChunkHandler(newRunId, taskId, "opencode", task.mode);
  onChunk("status", deps.opencodeTurnBreadcrumb(harness, task, null, "server"));
  // Agetor's own status line (never sent to the model): a user item among the
  // input means OpenCode ran a message that waited in its queue.
  onChunk(
    "status",
    input.items.some((i) => !i.synthetic) ? OPENCODE_WAKE_QUEUED_MESSAGE_STATUS : OPENCODE_WAKE_ON_ITS_OWN_STATUS,
  );
  const agent = attachOpencodeServerAgent({
    taskId,
    runId: newRunId,
    harness,
    cwd: task.worktreePath ?? task.workdir,
    task,
    sessionId,
    sinceMs: typeof envelope.created === "number" ? envelope.created : now,
    reason: "wake",
    onChunk,
    hooks: opencodeTurnHooksFor(harness.id, newRunId, taskId, "attach"),
  });
  if (await deps.consumePendingCancel(newRunId, taskId, agent, onChunk)) return;
  deps.registerActiveRun(newRunId, taskId, task, agent);
  deps.attachDoneHandler(newRunId, taskId, agent);
}

/**
 * {@link decideOpencodeWake} again once the claim is held: the start/send
 * guards now see our own claim, so it only re-checks what the claim does not
 * cover. Null: a run of the task took over (it listens to the session), or the
 * session is no longer watched for this task.
 */
async function decideOpencodeWakeClaimed(
  serverKey: string,
  sessionId: string,
  taskId: string,
): Promise<{ task: Task; harness: Harness } | "interrupt" | null> {
  if (deps.launchesFrozen()) return null;
  if (opencodeWakeTargets.get(serverKey)?.get(sessionId) !== taskId) return null;
  const snap = await readWakeSnapshot(taskId);
  // The gates below run after the reads, synchronously (the claim is held, so
  // nothing else of this task starts meanwhile).
  if (deps.launchesFrozen()) return null;
  if (opencodeWakeTargets.get(serverKey)?.get(sessionId) !== taskId) return null;
  const ok = opencodeWakeBlocker(serverKey, sessionId, taskId, snap);
  if (ok === "interrupt") return "interrupt";
  if (snap.latestRun?.status === "running") return null;
  if (hasHandleOfTask(taskId)) return null;
  return ok;
}

/**
 * After a server-transport run settled (its done handler finished, queue
 * drained), or a start claim was released: decide again on a wake that arrived
 * meanwhile. The gates run afresh, so a run the drain just started still
 * defers it. After a Stop, the wake still waiting here is either the execution
 * the Stop was interrupting (interrupted now: `handleStoppedOpencodeExecution`)
 * or one OpenCode started after it (a run). The driver's attach catches up
 * from the message snapshot since the execution started, so an execution that
 * already ended by now still lands as a run with its reply.
 */
export function retryDeferredOpencodeWake(taskId: string): void {
  const wake = deferredOpencodeWakes.get(taskId);
  if (!wake) return;
  // Taken out at the call: a second retry of the same wake finds nothing.
  deferredOpencodeWakes.delete(taskId);
  trackWakeHandler((async () => {
    const created = typeof wake.envelope.created === "number" ? wake.envelope.created : 0;
    const latest = await runs.latestForTask(taskId);
    if (latest && latest.startedAt > created) {
      // A run began after the execution did. The tail of a Stop is that run's
      // now (its driver listens to the session; an interrupt could cut its own
      // message off). Anything else: wake only if the server still has the
      // session executing (a drained queue turn may have taken it over).
      if (await isTailOfAgetorStop(wake.input)) return;
      const server = getOpencodeServer(wake.serverKey);
      if (!server) return;
      try {
        const running = await createOpencodeClient(server, { timeoutMs: OPENCODE_ACTIVE_PROBE_MS }).activeSessions();
        if (!(wake.sessionId in running)) return;
      } catch {
        return;
      }
    }
    await handleOpencodeWake(wake.serverKey, wake.sessionId, wake.envelope, wake.input, wake.blind);
  })().catch((err) => console.warn(`[agetor] opencode: retrying the wake of task ${taskId} failed:`, err)));
}

/* ── Server lifecycle (D6) ─────────────────────────────────────────────── */

/**
 * What the last look at each harness's server found, kept for a quit, which
 * cannot await a probe of its own: whether a session was executing (or the
 * server could not be asked: counted busy), and when that look STARTED.
 * `null` until the first probe: nothing is known, so a quit stops nothing.
 */
let lastOpencodeProbe: Map<string, { executing: boolean; at: number }> | null = null;

/**
 * When a server turn or lingering handle on a harness last ended here. A probe
 * that started before it saw that turn's own execution, so it no longer says
 * anything about the server (see {@link opencodeExecutingAtLastProbe}).
 */
const lastOpencodeSettleAt = new Map<string, number>();

/** Re-probes already scheduled after a settle, one per harness. */
const opencodeReprobing = new Set<string>();

/**
 * A server turn or lingering handle on `harnessId` ended: the last probe's
 * "executing" may only have been that turn, so it stops counting, and a fresh
 * look is taken in the background for the quit to use.
 */
function noteOpencodeHarnessSettled(harnessId: string, now: number = Date.now()): void {
  lastOpencodeSettleAt.set(harnessId, now);
  if (!opencodeDriverStarted || opencodeReprobing.has(harnessId)) return;
  opencodeReprobing.add(harnessId);
  setImmediate(() => {
    void (async () => {
      try {
        // Looked at again while a settle lands during the look (that look may
        // only have seen the turn that just ended); bounded.
        for (let i = 0; i < 3 && opencodeDriverStarted; i++) {
          const probe = await probeOpencodeServer(harnessId, OPENCODE_ACTIVE_PROBE_MS);
          if (probe === null) return;
          recordOpencodeProbe(harnessId, { executing: probe.executing, at: probe.at });
          if ((lastOpencodeSettleAt.get(harnessId) ?? 0) <= probe.at) return;
        }
      } finally {
        opencodeReprobing.delete(harnessId);
      }
    })().catch((err) => console.warn(`[agetor] opencode: re-probing the server of harness ${harnessId} failed:`, err));
  });
}

/** Keep a harness's newest look: an older one finishing late never overwrites a fresher one. */
function recordOpencodeProbe(harnessId: string, mark: { executing: boolean; at: number }): void {
  if (!lastOpencodeProbe) return;
  const cur = lastOpencodeProbe.get(harnessId);
  if (!cur || mark.at >= cur.at) lastOpencodeProbe.set(harnessId, mark);
}

/**
 * Whether the last probe of a harness's server, taken after its last settle
 * here, saw something executing. A probe older than the settle is stale (it
 * may only have seen the turn that has ended since); no probe at all means
 * "not executing" once a first probe has run (a server started since then).
 */
function opencodeExecutingAtLastProbe(harnessId: string): boolean {
  const mark = lastOpencodeProbe?.get(harnessId);
  if (!mark?.executing) return false;
  return mark.at >= (lastOpencodeSettleAt.get(harnessId) ?? 0);
}

/**
 * One look at a harness's server: `{executing}` (an unreachable server counts
 * as executing) stamped with the time the look started, or null when the
 * harness has no server.
 */
async function probeOpencodeServer(
  harnessId: string,
  timeoutMs: number,
): Promise<{ executing: boolean; reachable: boolean; at: number } | null> {
  const server = getOpencodeServer(harnessId);
  if (!server) return null;
  const at = Date.now();
  try {
    const running = await createOpencodeClient(server, { timeoutMs }).activeSessions();
    return { executing: Object.keys(running).length > 0, reachable: true, at };
  } catch {
    return { executing: true, reachable: false, at };
  }
}

/**
 * One look at every OpenCode harness's server, in parallel; recorded for the
 * quit. A harness on which a turn settled while its look was out is looked at
 * once more (the first look may only have seen that turn). Merged per harness
 * into what the quit reads, keeping the newer look: a re-probe taken after a
 * settle meanwhile is never overwritten by this older one.
 */
async function probeOpencodeServers(timeoutMs: number): Promise<{ executing: Set<string>; unreachable: Set<string> }> {
  const out = { executing: new Set<string>(), unreachable: new Set<string>() };
  const ids = (await harnesses.list()).filter((h) => h.kind === "opencode").map((h) => h.id);
  const lookAll = (list: string[]) =>
    Promise.all(list.map(async (id) => [id, await probeOpencodeServer(id, timeoutMs)] as const));
  const results = new Map(await lookAll(ids));
  const again = [...results].filter(([id, p]) => p !== null && (lastOpencodeSettleAt.get(id) ?? 0) > p.at).map(([id]) => id);
  if (again.length > 0) for (const [id, p] of await lookAll(again)) results.set(id, p);
  const merged = new Map(lastOpencodeProbe ?? []);
  for (const id of [...merged.keys()]) if (!results.has(id)) merged.delete(id); // a harness that no longer exists
  for (const [id, p] of results) {
    if (!p) {
      merged.delete(id); // no server
      continue;
    }
    const cur = merged.get(id);
    if (!cur || p.at >= cur.at) merged.set(id, { executing: p.executing, at: p.at });
    if (p.executing) out.executing.add(id);
    if (!p.reachable) out.unreachable.add(id);
  }
  lastOpencodeProbe = merged;
  return out;
}

/**
 * One idle sweep: stop the servers idle for 30 minutes unless a turn or card is
 * using them OR the server reports an executing session (a background subagent
 * may be running with no agetor run). The async probe runs first, so the
 * predicate `opencodeIdleSweep` takes stays synchronous. A server that can't be
 * asked anything is stopped and forgotten (so nothing keeps reconnecting to it)
 * only when the manager has positive proof it is dead (`classifyOpencodeServer`:
 * refused, a persistent 401, or its host gone; a timeout alone never is), and
 * then only through the same idle window, start guard and busy re-check as any
 * other stop. Each harness's hub stream closes right after its own stop, and
 * only after a stop the manager confirmed (`opencodeIdleSweep` leaves out a
 * kill it could not confirm: that server may still run, so its hub and its
 * record stay for the next sweep). Single-flight; a sweep still going when the
 * driver is stopped (a hand-over) stops at its next step.
 */
export async function runOpencodeIdleSweep(now: number = Date.now()): Promise<string[]> {
  if (opencodeSweepInFlight) return [];
  opencodeSweepInFlight = true;
  const stopped: string[] = [];
  try {
    const probe = await probeOpencodeServers(OPENCODE_ACTIVE_PROBE_MS);
    if (!opencodeDriverStarted) return stopped;
    for (const id of probe.unreachable) {
      if (opencodeHarnessBusy(id)) continue;
      const verdict = await classifyOpencodeServer(id, OPENCODE_ACTIVE_PROBE_MS);
      if (!opencodeDriverStarted) return stopped;
      if (verdict !== "dead") continue;
      // Re-checked after the await: a turn or card may have started meanwhile.
      const done = await opencodeIdleSweep(now, (hid) => hid !== id || opencodeHarnessBusy(hid));
      if (!done.includes(id)) continue;
      closeOpencodeHub(id);
      probe.executing.delete(id);
      stopped.push(id);
      if (!opencodeDriverStarted) return stopped;
    }
    const known = (await harnesses.list()).filter((h) => h.kind === "opencode" && getOpencodeServer(h.id)).map((h) => h.id);
    const inUse = (id: string): boolean => probe.executing.has(id) || opencodeHarnessBusy(id);
    for (const id of known) {
      // One server per pass, so its stream closes before the next stop starts.
      const done = await opencodeIdleSweep(now, (hid) => hid !== id || inUse(hid));
      if (done.includes(id)) {
        closeOpencodeHub(id);
        stopped.push(id);
      }
      if (!opencodeDriverStarted) return stopped;
    }
    // Servers of harnesses that no longer exist: nothing to probe, only the plain gate.
    for (const id of await opencodeIdleSweep(now, (hid) => known.includes(hid) || inUse(hid))) {
      closeOpencodeHub(id);
      stopped.push(id);
    }
    if (stopped.length > 0) scheduleOpencodeWatchRefresh();
    return stopped;
  } catch (err) {
    console.warn("[agetor] opencode: idle sweep failed:", err);
    return stopped;
  } finally {
    opencodeSweepInFlight = false;
  }
}

/**
 * Start the server driver's background parts, once the boot restore is done
 * (after `markBootReady()`): the wake handler and its watch, and the idle sweep.
 */
export function startOpencodeServerDriver(): void {
  if (opencodeDriverStarted) return;
  opencodeDriverStarted = true;
  opencodeDriverGeneration += 1;
  setOpencodeWakeHandler(onOpencodeServerWake);
  setOpencodeWatchLostHandler(() => scheduleOpencodeWatchRefresh());
  setOpencodeSteerRequeueHandler(requeueUndeliveredOpencodeSteers);
  scheduleOpencodeWatchRefresh();
  // A quit can't await a probe: know what is executing from the start.
  void probeOpencodeServers(OPENCODE_ACTIVE_PROBE_MS).catch(() => {});
  opencodeSweepTimer = setInterval(() => {
    void runOpencodeIdleSweep();
  }, OPENCODE_SWEEP_INTERVAL_MS);
  (opencodeSweepTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * The process is going away or handing over: stop the driver's background
 * parts and close the hub's streams. The servers are left running (they live on
 * their own agent hosts; the next core adopts them), and so are the turns.
 */
export function stopOpencodeServerDriver(): void {
  opencodeDriverStarted = false;
  // Detach, don't settle: closing the hub tells a live subscriber its server was
  // lost, which would fail a run that is still going fine on the server. The
  // next core reattaches the turns, and listens again for the background
  // subagents a lingering handle was following (its `detach` works on a settled
  // turn too: the linger just stops, the children keep running).
  for (const t of opencodeServerTurns.values()) t.turn.detach();
  for (const entries of lingeringOpencodeTurns.values()) for (const e of entries) e.turn.detach();
  // A detached turn is inert: it is no longer a turn this core drives.
  opencodeServerTurns.clear();
  lingeringOpencodeTurns.clear();
  if (opencodeSweepTimer) clearInterval(opencodeSweepTimer);
  opencodeSweepTimer = null;
  setOpencodeWakeHandler(null);
  setOpencodeWatchLostHandler(null);
  setOpencodeSteerRequeueHandler(null);
  opencodeWakeTargets = new Map();
  deferredOpencodeWakes.clear();
  stoppedOpencodeExecutions.clear();
  classifyingOpencodeWakes.clear();
  attachJoinRunIds.clear();
  lastOpencodeProbe = null;
  lastOpencodeSettleAt.clear();
  closeOpencodeHub();
}

/**
 * A real stop of this core (a real quit of the app, `agetor daemon stop`, a CLI
 * daemon's idle exit): stop every OpenCode server nothing is using, fully
 * synchronously, because the process dies right after the hook that calls this
 * (Electrobun's `quit()` runs a synchronous forced exit). "Nothing is using" =
 * no turn, lingering handle or open card here, and no executing session at the
 * last probe taken since a turn on that harness last ended here (the re-probe
 * after each settle keeps it fresh); with no probe yet, nothing is stopped.
 * Returns the stopped ids.
 */
export function stopIdleOpencodeServersOnRealStop(): string[] {
  if (lastOpencodeProbe === null) return [];
  // Busy first: it also drops lingering handles that ended, noting their settle.
  return stopIdleOpencodeServersSync((id) => opencodeHarnessBusy(id) || opencodeExecutingAtLastProbe(id));
}

/**
 * The app's before-quit decision for the servers: a quit that hands the port to
 * the background host (armed, not "quit completely") leaves them for it to
 * adopt; any other quit is a real stop. Returns the stopped ids.
 */
export function stopOpencodeServersOnQuit(quit: { completely: boolean; backgroundArmed: boolean }): string[] {
  if (!quit.completely && quit.backgroundArmed) return [];
  return stopIdleOpencodeServersOnRealStop();
}

/** Test seam for the server driver's wake and watch state; production code never calls it. */
export const __opencodeServerForTest = {
  /**
   * Feed the hub's wake handler directly (what the hub does when OpenCode starts an
   * execution by itself). Resolves once the wake handlers started so far have decided.
   */
  async wake(serverKey: string, sessionId: string, envelope: OpencodeEnvelope, input: OpencodeWakeInput = { items: [], known: true }): Promise<void> {
    onOpencodeServerWake(serverKey, sessionId, envelope, input);
    await this.settleWakes();
  },
  /** Resolves once every wake handler (and deferred-wake retry) started so far has finished deciding. */
  async settleWakes(): Promise<void> {
    while (wakeHandlersInFlight.size > 0) await Promise.allSettled([...wakeHandlersInFlight]);
  },
  /** The last wake decisions, oldest first (bounded). */
  wakeLog(): { taskId: string | null; sessionId: string; outcome: string }[] {
    return wakeLog.map((w) => ({ ...w }));
  },
  /** Watch refreshes completed so far, and whether one is running or scheduled (a barrier). */
  watchRefreshes(): { count: number; pending: boolean } {
    return { count: opencodeWatchRefreshCount, pending: opencodeWatchRefreshing || opencodeWatchScheduled || opencodeWatchDirty };
  },
  /** Run a watch refresh now and resolve once one that started after this call has finished. */
  async refreshWatchNow(): Promise<void> {
    const before = opencodeWatchRefreshCount;
    scheduleOpencodeWatchRefresh();
    const t0 = Date.now();
    while (opencodeWatchRefreshCount <= before || opencodeWatchRefreshing || opencodeWatchScheduled || opencodeWatchDirty) {
      if (Date.now() - t0 > 10_000) throw new Error("the watch refresh did not finish");
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  },
  /** The input classification a wake the hub could not see enqueued gets. */
  async classifyUnknown(serverKey: string, sessionId: string, anchor: number = Date.now()): Promise<"tail" | "unknown"> {
    const items = await readOpencodeExecutionInput(serverKey, sessionId, anchor);
    return items !== null && (await isTailOfAgetorStop({ items })) ? "tail" : "unknown";
  },
  /** The synchronous busy gate (the server restart and idle-stop gate) for a harness. */
  harnessBusy(harnessId: string): boolean {
    return opencodeHarnessBusy(harnessId);
  },
  /** Wakes waiting for their task's own run to settle. */
  deferredWakes(): number {
    return deferredOpencodeWakes.size;
  },
  /** Watch `sessionId` for `taskId` until the next refresh recomputes the targets (a wake racing that refresh). */
  pinWatch(serverKey: string, sessionId: string, taskId: string): void {
    let sessions = opencodeWakeTargets.get(serverKey);
    if (!sessions) opencodeWakeTargets.set(serverKey, (sessions = new Map()));
    sessions.set(sessionId, taskId);
  },
  /** The tasks a boot would listen for again (background subagents still worth following). */
  lingerCandidates(runningTaskIds: string[] = []): Promise<{ taskId: string; runId: string; harnessId: string; sessionId: string }[]> {
    return opencodeLingerCandidates(runningTaskIds);
  },
  /** Follow-ups queued for the task's next OpenCode turn. */
  queuedFollowUps(taskId: string): Promise<number> {
    return deps.waitingFollowUps(taskId);
  },
  /** The task a watched session belongs to, or null when the session is not watched. */
  watchedTask(serverKey: string, sessionId: string): string | null {
    return opencodeWakeTargets.get(serverKey)?.get(sessionId) ?? null;
  },
  /** The hooks a turn of `runId` gets (its `isBusy` is the server's restart gate). */
  turnHooks(harnessId: string, runId: string, taskId: string, join: OpencodeTurnJoin = "spawn"): NonNullable<SpawnAgentArgs["opencodeTurnHooks"]> {
    return opencodeTurnHooksFor(harnessId, runId, taskId, join);
  },
  /** Server-transport turns this core drives, and settled turns still lingering for children. */
  liveTurns(): { driving: number; lingering: number } {
    let lingering = 0;
    for (const taskId of [...lingeringOpencodeTurns.keys()]) lingering += liveLingeringOpencodeTurns(taskId).length;
    return { driving: opencodeServerTurns.size, lingering };
  },
};


/** The server-transport turn this core drives for `runId`, if any (a message to it steers). */
export function opencodeServerTurnForRun(runId: string): OpencodeServerRun | null {
  return opencodeServerTurns.get(runId) ?? null;
}

/** Keep a handle that only listens for a settled session's background subagents (the boot linger). */
export function addLingeringOpencodeTurn(entry: OpencodeServerRun): void {
  noteOpencodeHarnessOfTask(entry.taskId, entry.harnessId);
  lingeringOpencodeTurns.set(entry.taskId, [...(lingeringOpencodeTurns.get(entry.taskId) ?? []), entry]);
}

/**
 * A Stop (or a delete) found a wake waiting on the task: the user stopped the
 * run it was seen during, or the task is going away. A wake only waits while no
 * driver listens to its session, so nothing else would stop that execution:
 * it is interrupted (bounded, best effort), not just forgotten.
 */
export function dropDeferredOpencodeWake(taskId: string): void {
  const wake = deferredOpencodeWakes.get(taskId);
  if (!wake) return;
  deferredOpencodeWakes.delete(taskId);
  interruptOpencodeWakeExecution(wake.serverKey, wake.sessionId, taskId, "interrupted-dropped");
}

/** Whether a wake is waiting on the task (retried when its start claim is released). */
export function hasDeferredOpencodeWake(taskId: string): boolean {
  return deferredOpencodeWakes.has(taskId);
}
