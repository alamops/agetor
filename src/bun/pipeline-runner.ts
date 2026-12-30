/**
 * The pipeline runner (T3, `docs/plans/pipelines.md` §3/§4). Turns a
 * {@link Pipeline} template into a running, hidden graph of **step tasks**
 * sharing the pipeline task's (the "parent"'s) worktree: `startPipelineRun`
 * launches the graph's start step, a `subscribeGlobal` listener registered
 * by `initPipelineRunner` watches every step task's settle/column events and
 * advances the graph — parsing each step's `<handoff>` (`src/shared/
 * pipeline.ts`), resolving fan-out/fan-in per the graph's edges, and either
 * launching the next step(s), recording the run done, or blocking with a
 * reason a human (or a retry) can act on. `advancePipeline`/
 * `retryPipelineStep`/`cancelPipelineRun` are the three manual interventions
 * `server.ts`'s routes expose; `cascadePipelineDelete`/`cascadePipelineArchive`
 * back `orchestrator.ts`'s `deleteTask`/`archiveTask` cascades (D1/D9);
 * `reconcilePipelineRuns` is the boot-time (or test-time) self-heal for a
 * step settle the runner's listener missed entirely (M16).
 *
 * A step task can have several runs in one attempt (the original turn, a
 * background-task continuation, a user follow-up, a reminder turn), so a
 * settle is not "the current run ended": `settleStepRun` waits while any run
 * of the step is live, then advances on the newest settled run of the attempt
 * window that holds a valid `<handoff>` (see its doc). The orchestrator
 * reports a displaced run's settle to this module only
 * (`setDisplacedStepRunSettledHandler`, installed by `initPipelineRunner`),
 * and a handoff reminder is only ever pasted into an idle session.
 *
 * A step with personas can also delegate: `requestDelegation` (the MCP tool)
 * or a `<delegate>` block in its reply launches hidden **helper tasks** into
 * the same worktree, recorded as rounds on the execution's history record;
 * once a round's helpers have all settled, one results message is sent to the
 * idle step (see the Delegation section below,
 * docs/plans/pipeline-subagents-v2.md).
 *
 * This module and `orchestrator.ts` reference each other's exports (the
 * runner needs `subscribeGlobal`/`startTask`/`cancelLiveRunOfTask`/`deleteTask`/
 * `archiveTask`/`defaultEffortFor`/`isTaskRunLive`/`pipelineUpdateColumn`;
 * `orchestrator.ts`'s `startTaskInner`/`deleteTask`/`archiveTask`/
 * `createTask` need `startPipelineRun`/`cascadePipelineDelete`/
 * `cascadePipelineArchive`/`withPipelineLock`/`initialPipelineRunState`) — a
 * static import cycle, but a safe one: every cross-reference on both sides
 * is used inside a function body, never at module top-level, so by the time
 * either side's code actually runs both modules have finished evaluating.
 * `initPipelineRunner` itself is never auto-invoked at module load (unlike,
 * say, `wireInteractionBroadcast()` in orchestrator.ts) — `index.ts`/
 * `headless.ts` call it explicitly, once, right before `reconcileOrphans()`.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commentsForStep, commentsOfHelpers, takeComments } from "./browser/pins.ts";
import { commentsChanged } from "./browser/tabs.ts";
import type { SavedPageComment } from "./db-core/browser.ts";
import { agentProfiles, crews, dataDir, harnesses, pipelines, runs, subagents, tasks } from "./db-async.ts";
import {
  appendRunStatusLine,
  archiveTask,
  cancelFxAutoResume,
  cancelHarnessRetryForTask,
  cancelLiveRunOfTask,
  cancelRun,
  defaultEffortFor,
  deleteTask,
  hiddenTaskNoun,
  isAnyRunOfTaskLive,
  isHeldByBackgroundAgents,
  mayContinueOnHarnessStack,
  isTaskRunCancelling,
  mayAutoResumeFx,
  isTaskRunLive,
  LAUNCHES_FROZEN_REASON,
  launchesFrozen,
  pipelineUpdateColumn,
  publishGlobalEvent,
  recordPreparedRepositoryCheckouts,
  sendInput,
  setDisplacedStepRunSettledHandler,
  setHeldStepStoppedHandler,
  startTask,
  subscribeGlobal,
} from "./orchestrator.ts";
import { cancelPendingForTask, listPendingForTask, notePipelineParent } from "./interactions.ts";
import { hasTurnToCome } from "./queued-inputs.ts";
import { prepareTaskWorkdir, recordableCheckout, repoRoot } from "./worktree.ts";
import { snapshotFromProfile } from "../shared/agent-profile.ts";
import {
  attemptWindowStart,
  classifyStepResponse,
  composeHandoffReminder,
  composeHelperPrompt,
  clipHelperSummary,
  composeHelperResultsMessage,
  HELPER_BLOCKED_ERROR_PREFIX,
  HELPER_NO_HANDOFF_ERROR,
  composeStepPrompt,
  delegationChannelFor,
  deriveRunStatus,
  effectiveStepCap,
  handoffFileName,
  handoffLookbackOrder,
  handoffScanIsCodeAware,
  handoffSourceStatusLine,
  isHumanStep,
  joinHasAllThatComes,
  joinSources,
  nextRunSeq,
  normalizeHandoff,
  outgoingSteps,
  executionHasRunningHelpers,
  parseDelegateBlock,
  pendingHumanSteps,
  randomHandoffNonce,
  renderHandoffFile,
  resolveNextSteps,
  reachableStepIds,
  resolveStartSteps,
  stepNameById,
  validatePipelineGraph,
  wasLeftOut,
  composeReviewReturnMessage,
  PIPELINE_CONTROL_CHAR_RE,
  type DelegationParseResult,
} from "../shared/pipeline.ts";
import type { PipelineMcpDeps } from "./pipeline-mcp.ts";
import { releasePipelineMcp, sweepPipelineMcpFiles } from "./pipeline-mcp-registration.ts";
import { promptByteOverage } from "../shared/prompt-limits.ts";
import { agentSteps } from "../shared/crew-steps.ts";
import { appendReferences } from "../shared/refs.ts";
import { composeRunPrompt, type PromptRepositorySet } from "../shared/launch-prompt.ts";
import { isMultiRepoTask } from "../shared/multi-repo.ts";
import type {
  AgentKind,
  AgentProfileSnapshot,
  ColumnId,
  DelegationHelper,
  DelegationRound,
  GlobalEvent,
  Handoff,
  Pipeline,
  PipelineActiveStep,
  PipelineBlock,
  PipelineGraph,
  PipelineJoinArrival,
  PipelinePendingLaunch,
  PipelineSendBack,
  PipelineRunSnapshot,
  PipelineRunState,
  PipelineRunStatus,
  PipelineStep,
  PipelineStepRecord,
  Run,
  Task,
  TaskReference,
  TaskRepository,
} from "../shared/types.ts";
import { CONTINUATION_STATUS_TEXT, PIPELINE_LIMITS, supportedModes } from "../shared/types.ts";

/** `dataDir/pipeline-runs/<parentId>` — where every step's handoff JSON
 *  (see D10) is written, and what `cascadePipelineDelete` removes wholesale. */
export function pipelineRunsDir(parentId: string): string {
  return join(dataDir, "pipeline-runs", parentId);
}

/** True for a hidden step task (`pipelineParentId` set) — the board, CLI
 *  `ls`/TUI, and every "can this be deleted/archived on its own?" guard use
 *  this to tell a step row apart from an ordinary (including pipeline
 *  parent) task. */
export function isPipelineStepTask(t: Task): boolean {
  return t.pipelineParentId != null;
}

/** Fresh, never-run state for a task just bound to `p` (`createTask`'s
 *  `pipelineId` path) — idle, no snapshot until the first Run. */
export function initialPipelineRunState(p: Pipeline): PipelineRunState {
  return {
    pipelineId: p.id,
    pipelineName: p.name,
    snapshot: null,
    status: "idle",
    active: [],
    joins: {},
    blocked: [],
    history: [],
    humanSteps: [],
    seqCounter: 0,
    stepCount: 0,
    startedAt: null,
    endedAt: null,
    stopRequestedAt: null,
  };
}

// ---------------------------------------------------------------------------
// Per-parent serialization
// ---------------------------------------------------------------------------

/**
 * Every mutation of a given parent's `pipelineRun` — a manual route call
 * (`startPipelineRun`/`advancePipeline`/`retryPipelineStep`/
 * `cancelPipelineRun`) or an async settle/column event for one of its step
 * tasks — is serialized through this per-parent chain, so two events for
 * sibling steps (a fan-out's two branches settling moments apart) or a
 * manual advance racing a settle can never read-modify-write the same
 * `pipelineRun` JSON blob concurrently. `fn`'s return value (and any thrown
 * error) propagates to the caller unchanged; the chain itself never breaks
 * on a rejection — the next queued `fn` still runs.
 */
const parentChains = new Map<string, Promise<unknown>>();
function runExclusive<T>(parentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = (parentChains.get(parentId) ?? Promise.resolve()) as Promise<unknown>;
  const chained = prev.then(fn, fn);
  const guard = chained.then(() => {}, () => {});
  parentChains.set(parentId, guard);
  // `guard` never rejects (both branches of its `then` swallow), and this
  // callback only touches a Map, so the derived promise cannot reject either.
  void guard.finally(() => {
    if (parentChains.get(parentId) === guard) parentChains.delete(parentId);
  });
  return chained;
}

/**
 * Exported alias of the per-parent serialization above (M7) — `orchestrator.ts`'s
 * `deleteTask`/`archiveTask` run their pipeline cascades (`cascadePipelineDelete`/
 * `cascadePipelineArchive`) through this so a cascade can never interleave
 * with an in-flight settle/manual-route mutation for the same parent.
 */
export function withPipelineLock<T>(parentId: string, fn: () => Promise<T>): Promise<T> {
  return runExclusive(parentId, fn);
}

/**
 * Parent ids whose delete cascade (`cascadePipelineDelete`) has started —
 * set FIRST, before any step is torn down (M7). `launchStep` re-checks this
 * (and that the parent row still exists) right before inserting a new step
 * row, and again right after `startTask` returns, so a launch that raced a
 * delete can't leave an orphaned step task (or a freshly-spawned agent)
 * behind. Never cleared — parent ids are uuids and never reused, so this is
 * bounded by "how many pipeline tasks this process has ever deleted", not
 * unbounded churn.
 */
export const tombstonedPipelineParents = new Set<string>();

// ---------------------------------------------------------------------------
// Pure-ish helpers over a live (mutable, in-memory) PipelineRunState
// ---------------------------------------------------------------------------

/** Replace any existing blocked entry for `entry.taskId` (there's at most
 *  one at a time per execution) and push `entry`. A run-level block
 *  (`taskId: null` — `step-cap`/`profile-missing`/`join-incomplete`, or a
 *  run-level `step-failed` hold) is deduped by `(kind, stepId)` instead
 *  (M-C5): the same pending launch re-recorded by a second settle, retry, or
 *  reconcile pass replaces the earlier entry in place rather than stacking a
 *  duplicate the UI would list twice and `retryPendingBlocks` would
 *  re-launch twice. */
function upsertBlocked(run: PipelineRunState, entry: PipelineBlock): void {
  if (entry.taskId !== null) {
    run.blocked = run.blocked.filter((b) => b.taskId !== entry.taskId);
  } else {
    run.blocked = run.blocked.filter((b) => !(b.taskId === null && b.kind === entry.kind && b.stepId === entry.stepId));
  }
  run.blocked.push(entry);
}

function removeBlockedFor(run: PipelineRunState, taskId: string): void {
  run.blocked = run.blocked.filter((b) => b.taskId !== taskId);
}

/** Add-or-replace a join arrival by `fromStepId` (m10) — a source step that
 *  hands off to the same join twice (a retry, a cycle revisiting the same
 *  join in a later generation while an earlier arrival was never cleared,
 *  …) must overwrite its previous arrival rather than duplicate it, since
 *  "one arrival per distinct incoming source" is exactly what the
 *  join-complete check (`incoming.every((i) => arrivedIds.has(...))`) counts
 *  on. */
function addJoinArrival(existing: PipelineJoinArrival[], entry: PipelineJoinArrival): PipelineJoinArrival[] {
  return [...existing.filter((a) => a.fromStepId !== entry.fromStepId), entry];
}

/**
 * Record that a source has come to a `join: "all"` step. Answers everything
 * the step then starts with, or null while it still waits for others. Work
 * sent back to a join that has run (`joinSources`) starts it at once.
 */
function arriveAtJoin(run: PipelineRunState, graph: PipelineGraph, stepId: string, entry: PipelineJoinArrival): PipelineJoinArrival[] | null {
  const waited = joinSources(graph, stepId);
  if (!waited.has(entry.fromStepId)) return [entry];
  const arrivals = addJoinArrival(run.joins[stepId]?.arrivals ?? [], entry);
  const arrivedIds = new Set(arrivals.map((a) => a.fromStepId));
  if ([...waited].every((id) => arrivedIds.has(id))) {
    delete run.joins[stepId];
    return arrivals;
  }
  run.joins[stepId] = { arrivals };
  return null;
}

/**
 * Start every `join: "all"` step that waits only for steps a `"choose-some"`
 * step left out ({@link joinHasAllThatComes}). Called when an execution or a
 * review is over and its next steps are started, since that is when a step can
 * become one that won't come. `start` launches or holds the join.
 */
async function startJoinsLeftWaiting(run: PipelineRunState, start: (step: PipelineStep, previous: PreviousArrival[]) => unknown): Promise<void> {
  const startJoin = async (stepId: string) => {
    const step = run.snapshot?.graph.steps.find((s) => s.id === stepId);
    if (!step) return;
    const { arrivals } = run.joins[stepId]!;
    delete run.joins[stepId];
    run.blocked = run.blocked.filter((b) => !(b.stepId === stepId && b.kind === "join-incomplete"));
    await start(step, arrivals.map(joinArrivalToPrevious));
  };
  let started = false;
  for (const stepId of Object.keys(run.joins)) {
    if (!joinHasAllThatComes(run, stepId)) continue;
    await startJoin(stepId);
    started = true;
  }
  if (started) return;
  // Two joins with a way back before both wait for each other when nothing
  // else is left to do. The first one goes on, and the other waits for it.
  const waiting = Object.keys(run.joins).filter((stepId) => !run.joins[stepId]!.arrivals.every((a) => a.carried));
  if (waiting[0] && waiting.every((stepId) => joinHasAllThatComes(run, stepId, false))) await startJoin(waiting[0]);
}

/** After every settle/advance, decide whether any `join: "all"` step is
 *  stuck forever: no execution is left active, but a partial arrival set is
 *  still sitting in `run.joins`. Idempotent — never adds a second entry for
 *  the same join step.
 *
 *  A pending human gate counts as outstanding work even though it is not in
 *  `run.active`: its later Accept hands the gate's own arrival to the join,
 *  so a scan that fired while it was pending would record a `join-incomplete`
 *  block for an arrival that is still on its way. Waiting is safe — the block
 *  is only recorded once nothing (agent or gate) can still deliver, and the
 *  accept path re-runs this check. */
function checkJoinIncomplete(run: PipelineRunState): void {
  if (run.active.length > 0 || pendingHumanSteps(run).length > 0 || !run.snapshot) return;
  const graph = run.snapshot.graph;
  for (const [stepId, joinState] of Object.entries(run.joins)) {
    // Nothing but arrivals carried over from a finished round: the run took
    // another path and never came to this join.
    if (joinState.arrivals.every((a) => a.carried)) continue;
    if (run.blocked.some((b) => b.stepId === stepId && b.kind === "join-incomplete")) continue;
    const stepName = stepNameById(graph, stepId);
    const arrivedIds = new Set(joinState.arrivals.map((a) => a.fromStepId));
    const missing = [...joinSources(graph, stepId)].filter((id) => !arrivedIds.has(id)).map((id) => stepNameById(graph, id));
    run.blocked.push({
      taskId: null,
      stepId,
      kind: "join-incomplete",
      message: missing.length > 0
        ? `step "${stepName}" is waiting on: ${missing.join(", ")} (no path there arrived)`
        : `step "${stepName}" never received all its incoming handoffs`,
      // M2: a manual advance/retry can re-launch this join with exactly the
      // arrivals it already has.
      pending: { stepId, arrivals: joinState.arrivals },
    });
  }
}

/**
 * The board column a run status mirrors. `undefined` (idle) has no column —
 * a never-started run leaves the card wherever the owner put it.
 */
const COLUMN_FOR_RUN_STATUS: Partial<Record<PipelineRunStatus, ColumnId>> = {
  running: "running",
  blocked: "blocked",
  done: "review",
  review: "review",
  cancelled: "ready",
};

/**
 * Persist `run` onto the parent task row, recompute its `status` (unless
 * `preserveStatus` — see `deriveRunStatus`'s doc for why a "cancelled, but
 * kept `active` for retry" state can't be re-derived), mirror the parent's
 * board column, and broadcast the `"pipeline"` GlobalEvent (D12) — UNLESS
 * the parent is archived (m8): an archived task is frozen everywhere else
 * (no board card, no live column), so a background settle must still update
 * the stored run state (reconcile, history, retries all read it) without
 * mirroring a column or firing an event nobody should react to. The single
 * choke point every mutator below ends on.
 */
async function persist(parentId: string, run: PipelineRunState, opts?: { preserveStatus?: boolean }): Promise<void> {
  // Always store the key: a stored row WITHOUT it is a pre-marker legacy row,
  // which `parsePipelineRunState` reads as stopped when it is `cancelled`.
  run.stopRequestedAt ??= null;
  run.humanSteps ??= [];
  run.seqCounter ??= 0;
  if (!opts?.preserveStatus) run.status = deriveRunStatus(run);
  if (run.status === "done" || run.status === "cancelled") {
    if (run.endedAt === null) run.endedAt = Date.now();
  } else {
    run.endedAt = null;
  }
  // L-R4: the status this parent's row held BEFORE this write — the column
  // below is mirrored only on an actual status TRANSITION, never on every
  // persist. A user who parked a finished (`status === "done"`) pipeline
  // card in the Done column must not have an unrelated persist (a join
  // bookkeeping write, a reminder stamp, a reconcile pass) snap the card
  // back to `review`. `server.ts` allows that one park (`column: "done"`
  // while status is already `done`) and 409s every other column change.
  // Atomic because every caller holds this parent's `withPipelineLock` (the
  // only writer of `pipeline_run`): nothing else reads-then-writes this row
  // between the read below and the write.
  const previousStatus = (await tasks.get(parentId))?.pipelineRun?.status ?? null;
  await tasks.setPipelineRun(parentId, run);
  const parent = await tasks.get(parentId);
  if (parent?.archivedAt != null) return; // m8
  const nextColumn = COLUMN_FOR_RUN_STATUS[run.status];
  if (nextColumn && parent && parent.column !== nextColumn && previousStatus !== run.status) {
    await pipelineUpdateColumn(parentId, null, nextColumn);
  }
  publishGlobalEvent({
    kind: "pipeline",
    taskId: parentId,
    status: run.status,
    activeStepIds: run.active.map((a) => a.stepId),
    stepCount: run.stepCount,
    humanStepSeqs: (run.humanSteps ?? []).map((g) => g.seq),
    runStartedAt: run.startedAt,
    ...(run.humanSteps?.length && (await crews.leadReviews(parentId)) ? { leadReviews: true as const } : {}),
    ts: Date.now(),
  } satisfies GlobalEvent);
  commentsChanged(parentId);
}

/**
 * Re-derive a pipeline parent's board column for a PENDING GATE after an
 * unarchive. `persist` skips the column mirror while the parent is archived
 * (m8), so a gate reached mid-archive leaves the run correct but the card on
 * whatever column it held before archiving. Only `review` is forced: the
 * owner must see the gate to act on it, while every other status may have
 * been parked deliberately (a finished pipeline left in Done, L-R4) and must
 * keep the owner's column. A no-op while still archived, for a non-pipeline
 * parent, or when the card already reads Review.
 */
export async function restorePipelineGateColumn(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  const run = task?.pipelineRun;
  if (!task || !run || task.archivedAt != null) return;
  if (run.status !== "review" || task.column === "review") return;
  await pipelineUpdateColumn(taskId, null, "review");
}

/**
 * Force `run.status = "cancelled"` and persist it that way — UNLESS
 * something is still genuinely blocked (Minor 6), in which case persisting
 * normally (letting `deriveRunStatus` recompute) keeps that blocked reason
 * visible instead of silently overwriting it with a bare, unexplained
 * "cancelled" — `deriveRunStatus` already treats `blocked` as
 * higher-priority than `cancelled`/`idle`, so this is a no-op change in
 * outcome for the "nothing blocked" case and a strict improvement for the
 * "something's blocked" one. Shared by `cancelPipelineRun` and
 * `handleRunStatus`'s cancelled/orphaned-with-nothing-else-live branch —
 * and, transitively, `reconcilePipelineRuns`, which drives missed settles
 * through that same `handleRunStatus` path at boot. It never records
 * `run.stopRequestedAt`: only the pipeline's own Stop (`cancelPipelineRun`)
 * is a whole-run stop. A Stop on the last live step's own panel is that
 * execution's `stoppedAt`, and an orphaned settle (agetor restarted mid-turn)
 * is not a user stop at all.
 */
async function finalizeCancelled(parentId: string, run: PipelineRunState): Promise<void> {
  if (run.blocked.length === 0) {
    run.status = "cancelled";
    await persist(parentId, run, { preserveStatus: true });
  } else {
    await persist(parentId, run);
  }
}

/**
 * Whether `run` is already mid a DELIBERATE whole-run stop as far as
 * `excludeTaskId`'s own execution is concerned — either the run carries the
 * durable `stopRequestedAt` marker (set only by `cancelPipelineRun`, BEFORE
 * it cancels anything, so every settle its cancels set off sees it; a later
 * persist can't lose it, unlike `run.status`), or every OTHER sibling the
 * pipeline is still working on is a live run mid-cancellation
 * (`isTaskRunCancelling` — e.g. each active execution was cancelled
 * individually rather than through the pipeline-level cancel route, so none
 * of them is a normally-running sibling worth waiting on; a sibling waiting
 * on a runner decision — {@link workingSiblings} — is not cancelling).
 * A bare `run.status === "cancelled"` no longer counts: the last live step's
 * own Stop and an orphaned settle force that status too, and neither stops
 * the pipeline for a turn the user starts on the step afterwards.
 * Shared by the cancelled/orphaned settle branch below and the succeeded
 * branch's handoff-reminder gate (round 4, Major 2): a step that finished
 * with a bad/ambiguous handoff while the whole run is being torn down must
 * not have its one automatic reminder revive the run back into `running`.
 */
async function isDeliberateWholeRunStop(run: PipelineRunState, excludeTaskId: string): Promise<boolean> {
  if (run.stopRequestedAt != null) return true;
  const working = await workingSiblings(run, excludeTaskId);
  if (working.length === 0) return false;
  for (const a of working) {
    if (!(await isTaskRunCancelling(a.taskId))) return false;
  }
  return true;
}

/** The active executions other than `excludeTaskId`'s that the pipeline is
 *  still working on: a run of them is live, or the runner itself still has a
 *  decision pending for them ({@link hasPendingStepDecision} — a release
 *  grace, a wait or busy recheck, a reminder mid-send, a Resume Return's send
 *  mid-flight). A Stop on one step must not end the run out from under such a
 *  sibling (M5). */
async function workingSiblings(run: PipelineRunState, excludeTaskId: string): Promise<PipelineActiveStep[]> {
  // One liveness read per active execution (a pipeline has a handful).
  const working: PipelineActiveStep[] = [];
  for (const a of run.active) {
    if (a.taskId === excludeTaskId) continue;
    if (await isAnyRunOfTaskLive(a.taskId) || hasPendingStepDecision(a.taskId) || isWaitingOnHelpers(run, a)) {
      working.push(a);
    }
  }
  return working;
}

/** Whether a settle of this execution must treat it as stopped: the whole
 *  run was stopped ({@link isDeliberateWholeRunStop}) or this execution was
 *  stopped on its own (`stoppedAt`). Such a settle gets no release grace,
 *  no automatic reminder and no block of its own. */
async function isStopApplied(
  run: PipelineRunState,
  taskId: string,
  historyEntry: PipelineStepRecord | undefined,
): Promise<boolean> {
  return historyEntry?.stoppedAt != null || await isDeliberateWholeRunStop(run, taskId);
}

/** Re-read a FRESH copy of the parent's run from the DB and record a
 *  `step-failed` block for `taskId`'s active execution with `err`'s message
 *  (M16) — the fallback every event handler below reaches for when its own
 *  body throws partway through mutating an in-memory `run` that was never
 *  persisted. Deliberately re-fetches rather than trusting whatever the
 *  caller's own (possibly half-mutated) `run` variable holds, since that
 *  object was never written to the DB if the throw happened before its own
 *  `await persist()` call — the actual DB row is untouched, so reading fresh here
 *  can't double-apply a partial mutation. A no-op when the parent, its run,
 *  or this specific active entry no longer exist. */
async function persistReconcileFailure(parentId: string, taskId: string, err: unknown): Promise<void> {
  try {
    const parent = await tasks.get(parentId);
    if (!parent || !parent.pipelineRun) return;
    const run = parent.pipelineRun;
    const activeEntry = run.active.find((a) => a.taskId === taskId);
    if (!activeEntry) return;
    const message = err instanceof Error ? err.message : String(err);
    upsertBlocked(run, {
      taskId,
      stepId: activeEntry.stepId,
      kind: "step-failed",
      message: `internal error while processing this step: ${message}`,
    });
    checkJoinIncomplete(run);
    await persist(parentId, run);
  } catch {
    // Best-effort — if even this fails, the step just stays `active` with
    // no block until the next event or `reconcilePipelineRuns` sweep.
  }
}

/** The step's current run (`task.runId`) when it is a different run from
 *  `settledRunId`; null when this settle is still the current run. */
async function differentCurrentRunId(taskId: string, settledRunId: string): Promise<string | null> {
  const currentId = (await tasks.get(taskId))?.runId;
  if (!currentId || currentId === settledRunId) return null;
  return currentId;
}

/** True when {@link differentCurrentRunId} names a run that is still
 *  `running`. Used by {@link deliverHandoffReminder}'s stamp lock: a user
 *  message or a continuation can become the step's current run in the gap
 *  after the reminder landed, and recording the reminder onto an execution
 *  that run now owns would be wrong. (Before the send, and right after it,
 *  {@link recheckReminder} handles liveness; this is the last check inside
 *  the stamp lock itself.)
 *  `ignoreRunId` is the reminder turn `sendInput` just started. That run
 *  is not a continuation; treating it as one skips the stamp and every
 *  later settle of the same execution queues another send. */
async function runningSuccessorSupersedes(taskId: string, settledRunId: string, ignoreRunId?: string): Promise<boolean> {
  const currentId = await differentCurrentRunId(taskId, settledRunId);
  if (!currentId || currentId === ignoreRunId) return false;
  return (await runs.get(currentId))?.status === "running";
}

/** A run's MAIN-stream text rows (assistant, status, stderr; `subagentId` null)
 *  in id order, loaded ONCE per settle (L-R6) — both derivations below read
 *  from this one array. `runs.mainTextEvents` filters in SQL, so the tool and
 *  thinking rows of a long run are never cloned across the database thread. */
type MainStreamEvent = { stream: string; data: string };
async function mainStreamEventsForRun(runId: string): Promise<MainStreamEvent[]> {
  return runs.mainTextEvents(runId);
}

/** The `assistant` rows of {@link mainStreamEventsForRun}'s output, one
 *  element per event — the segments `parseHandoff` scans for the step's
 *  trailing `<handoff>` block. Kept per event (not joined) so the shared
 *  locator can track code state per message and never let one message's
 *  backtick change how the next one reads. */
function assistantSegmentsFrom(events: MainStreamEvent[]): string[] {
  return events.filter((e) => e.stream === "assistant").map((e) => e.data);
}

// ---------------------------------------------------------------------------
// Handoff look-back (RC3) and the release grace (RC1)
// ---------------------------------------------------------------------------

type ClassifiedResponse = ReturnType<typeof classifyStepResponse>;

/** A settled run of a step task whose final response holds a valid handoff. */
interface HandoffSupplier {
  runId: string;
  /** `handoff-blocked` is a handoff too (D10) — it just doesn't advance. */
  kind: "handoff" | "handoff-blocked";
  handoff: Handoff;
  startedAt: number;
}

/** A finished run's parsed response, cached across settles (L4): the
 *  look-back re-reads up to {@link HANDOFF_LOOKBACK_MAX_RUNS} runs on every
 *  settle and every reminder recheck, and loading each run's whole event
 *  list again each time is the expensive part. Only the parse is cached —
 *  `classifyStepResponse` with no pending interactions — because a pending
 *  question can be answered between two reads; {@link classifyRunResponse}
 *  re-applies the live interaction count on a hit. `maxEventId` guards the
 *  entry: a run whose events grew since (a JSONL rebuild, a late tailer
 *  line) is parsed again. */
interface CachedRunParse<T> {
  maxEventId: number;
  parsed: T;
}

const PARSED_RESPONSE_CACHE_MAX = 256;
const parsedResponseCache = new Map<string, CachedRunParse<ClassifiedResponse>>();
/** The same cache for a finished run's `<delegate>` block (`null` = it wrote
 *  none), which every settle of a delegating step asks about again. */
const parsedDelegateCache = new Map<string, CachedRunParse<DelegationParseResult | null>>();

/** `parse` over `runId`'s events, from `cache` when the run has finished and
 *  gained no events since. `parse` gets the run row (null when it is gone). */
async function cachedRunParse<T>(
  cache: Map<string, CachedRunParse<T>>,
  runId: string,
  parse: (row: Run | null) => Promise<T>,
): Promise<T> {
  const row = await runs.get(runId);
  const finished = row != null && row.status !== "running" && row.endedAt != null;
  const maxEventId = finished ? await runs.maxEventIdForRun(runId) : -1;
  if (finished) {
    const hit = cache.get(runId);
    if (hit && hit.maxEventId === maxEventId) {
      // Refresh recency so the cap evicts the least recently read run.
      cache.delete(runId);
      cache.set(runId, hit);
      return hit.parsed;
    }
  }
  const parsed = await parse(row);
  if (finished) {
    cache.delete(runId);
    cache.set(runId, { maxEventId, parsed });
    while (cache.size > PARSED_RESPONSE_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  return parsed;
}

/** The parse of `runId`'s final response with no pending interactions. */
async function parsedRunResponse(runId: string): Promise<ClassifiedResponse> {
  return cachedRunParse(parsedResponseCache, runId, async (row) => classifyStepResponse({
    runStatus: "succeeded",
    assistantText: assistantSegmentsFrom(await mainStreamEventsForRun(runId)),
    codeAware: handoffScanIsCodeAware(row ? (await harnesses.getByIdOrKind(row.agent))?.kind : undefined),
    pendingInteractions: 0,
  }));
}

/** The `<delegate>` block `runId` ended on, or null. */
async function parsedRunDelegateBlock(runId: string): Promise<DelegationParseResult | null> {
  return cachedRunParse(parsedDelegateCache, runId, async (row) => parseDelegateBlock(
    assistantSegmentsFrom(await mainStreamEventsForRun(runId)),
    { codeAware: handoffScanIsCodeAware(row ? (await harnesses.getByIdOrKind(row.agent))?.kind : undefined) },
  ));
}

/** Classify a SUCCEEDED run's final response, at most once per `cache`. A
 *  parse without a handoff becomes `user-ask` while a question is pending on
 *  that run — the same precedence as `classifyStepResponse`. */
async function classifyRunResponse(taskId: string, runId: string, cache: Map<string, ClassifiedResponse>): Promise<ClassifiedResponse> {
  const hit = cache.get(runId);
  if (hit) return hit;
  const parsed = await parsedRunResponse(runId);
  // A `delegate` response launches its helpers even with a question pending
  // (`classifyStepResponse`'s precedence), so it is never rewritten.
  const classified: ClassifiedResponse =
    parsed.handoff === null && parsed.kind !== "delegate" && pendingInteractionsForRun(taskId, runId) > 0
      ? { kind: "user-ask", handoff: null, error: null }
      : parsed;
  cache.set(runId, classified);
  return classified;
}

/**
 * The run that supplies `historyEntry`'s handoff, if any: walk the step
 * task's runs in the execution's attempt window ({@link attemptWindowStart}),
 * newest settled first ({@link handoffLookbackOrder}), classifying lazily and
 * stopping at the first `handoff`/`handoff-blocked` (D10 — the newest settled
 * run wins, and a blocked handoff counts). A run that is still being written
 * is not a candidate (`handoffLookbackOrder` keeps only `succeeded` runs with
 * an `endedAt`); callers wait for those (D5) before looking back.
 * `succeededRunId` is the run whose `succeeded` settle brought us here: the
 * event is authoritative, so it competes even if its row has not caught up
 * (status, `endedAt`).
 *
 * A `status:"blocked"` handoff is a request for attention, not a result: it
 * holds only while it is the step's latest word. Once any newer run of the
 * attempt window has run — a user's reply to it, a continuation, a failed
 * turn — that blocked handoff is stale and supplies nothing, and the walk
 * stops there rather than reaching past it to an older `done` handoff the
 * step since withdrew. The step then settles on what the newer run did (a
 * reminder for a missing handoff, `step-failed` for a failed turn). A done
 * handoff is not superseded that way: a later run without one (a
 * continuation's acknowledgement) doesn't undo the step's result.
 *
 * Asking for helpers does. A handoff of a run that ended before the latest
 * delegation round never advanced the step, and the step has since asked for
 * more work: it supplies nothing. With `canDelegate`, neither does one older
 * than a run that ended on a `<delegate>` block no round has taken up yet.
 */
async function findHandoffSupplier(
  taskId: string,
  historyEntry: PipelineStepRecord | undefined,
  cache: Map<string, ClassifiedResponse>,
  succeededRunId?: string,
  canDelegate = false,
): Promise<HandoffSupplier | null> {
  const rows = await runs.listForTask(taskId);
  const windowStart = historyEntry ? attemptWindowStart(historyEntry) : 0;
  const candidates = rows.map((r) =>
    r.id === succeededRunId ? { ...r, status: "succeeded" as const, endedAt: r.endedAt ?? Date.now() } : r,
  );
  const delegatedAt = Math.max(0, ...(historyEntry?.delegations ?? []).map((r) => r.requestedAt));
  for (const id of handoffLookbackOrder(candidates, windowStart)) {
    if ((candidates.find((r) => r.id === id)!.endedAt as number) < delegatedAt) break;
    const classified = await classifyRunResponse(taskId, id, cache);
    if (canDelegate && classified.kind === "delegate") break;
    if ((classified.kind === "handoff" || classified.kind === "handoff-blocked") && classified.handoff) {
      const supplierRow = candidates.find((r) => r.id === id)!;
      // Newer = started after the blocked turn ended, i.e. ran after the
      // step said it was blocked. A run that overlapped it (a continuation
      // the blocked handoff landed beside) doesn't make it stale.
      const blockedEndedAt = supplierRow.endedAt as number;
      if (
        classified.kind === "handoff-blocked" &&
        rows.some((r) => r.id !== id && r.startedAt >= windowStart && r.startedAt >= blockedEndedAt)
      ) {
        return null;
      }
      return { runId: id, kind: classified.kind, handoff: classified.handoff, startedAt: supplierRow.startedAt };
    }
  }
  return null;
}

/**
 * Stamp `historyEntry` with the run that supplied the handoff it used (D7/
 * D8/D13): `responseKind` becomes the supplier's kind, `handoffRunId` its id,
 * and `handoffFromOtherRun` whether that run differs from the one whose
 * settle brought us here. When the handoff came from another run, that run
 * also gets a status line saying so (O2) — once per supplier, so a
 * re-settle of the same execution doesn't repeat it.
 */
async function recordHandoffSource(
  taskId: string,
  settlingRunId: string,
  historyEntry: PipelineStepRecord,
  supplier: HandoffSupplier,
  newerRun: boolean,
): Promise<void> {
  const fromOtherRun = supplier.runId !== settlingRunId;
  const alreadyRecorded = historyEntry.handoffFromOtherRun === true && historyEntry.handoffRunId === supplier.runId;
  historyEntry.responseKind = supplier.kind;
  historyEntry.handoffRunId = supplier.runId;
  historyEntry.handoffFromOtherRun = fromOtherRun;
  if (fromOtherRun && !alreadyRecorded) {
    try {
      await appendRunStatusLine(taskId, supplier.runId, handoffSourceStatusLine(newerRun));
    } catch (err) {
      console.warn(`[agetor] pipeline runner failed writing the handoff-source status line for run ${supplier.runId}:`, err);
    }
  }
}

/** Whether the step has a run in the attempt window opened after the
 *  supplier — the step's newest run, which by then ended without a handoff.
 *  Two continuations can open in the same millisecond, so a `startedAt` tie
 *  goes to the task's current run (the one opened last), as in
 *  {@link currentRunRow}. */
async function newerRunThanSupplier(
  taskId: string,
  historyEntry: PipelineStepRecord | undefined,
  supplier: HandoffSupplier,
): Promise<boolean> {
  const windowStart = historyEntry ? attemptWindowStart(historyEntry) : 0;
  const currentRunId = (await tasks.get(taskId))?.runId ?? null;
  return (await runs.listForTask(taskId)).some((r) =>
    r.id !== supplier.runId &&
    r.startedAt >= windowStart &&
    (r.startedAt > supplier.startedAt || (r.startedAt === supplier.startedAt && r.id === currentRunId)),
  );
}

/** How long after a held step's last background agent ended the runner still
 *  expects Claude's continuation before it sends the handoff reminder
 *  (D2b/D3). The watcher can release a hold before the tailer has read the
 *  task-notification line (`checkDone`/`checkStale` releases), so a
 *  handoff-less settle right after a release is usually the pre-continuation
 *  run, not a forgotten handoff. */
const RELEASE_CONTINUATION_GRACE_MS = 10_000;
let releaseGraceMs = RELEASE_CONTINUATION_GRACE_MS;

/** Step task id → its single pending grace timer. */
const releaseGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** The moment the release grace for `runId`'s settle ends, or `null` when
 *  that run was not held. "Held" is DB-derived — some background agent of the
 *  task was running when the run ended and finished after it — so it
 *  survives a restart and needs no bookkeeping to clear; the deadline is the
 *  last such `endedAt` plus the grace.
 *
 *  Matched by time overlap across ALL of the task's subagent rows, never by
 *  `subagent.runId`: that column is whichever run was current when the
 *  watcher discovered the agent (and may be null), while the hold covers the
 *  whole task. A hold that spans a later continuation — two background agents,
 *  the first one's notification starting a continuation while the second
 *  still runs — holds that continuation on an agent tagged with the earlier
 *  run. */
async function releaseGraceDeadline(taskId: string, runId: string): Promise<number | null> {
  const endedAt = (await runs.get(runId))?.endedAt;
  if (endedAt == null) return null;
  let releasedAt = 0;
  for (const s of await subagents.listForTask(taskId)) {
    if (s.endedAt == null || s.startedAt > endedAt || s.endedAt <= endedAt) continue;
    releasedAt = Math.max(releasedAt, s.endedAt);
  }
  return releasedAt > 0 ? releasedAt + releaseGraceMs : null;
}

function clearReleaseGraceTimer(taskId: string): void {
  const timer = releaseGraceTimers.get(taskId);
  if (timer === undefined) return;
  clearTimeout(timer);
  releaseGraceTimers.delete(taskId);
}

/** (Re-)arm the one grace timer for `taskId`: at `deadline` it re-settles the
 *  step's current run. An unref'd timer — it must never hold the process
 *  open. */
function armReleaseGraceTimer(taskId: string, deadline: number): void {
  clearReleaseGraceTimer(taskId);
  const timer = setTimeout(() => {
    resettleFromTimer(releaseGraceTimers, taskId, timer, "the release grace");
  }, Math.max(0, deadline - Date.now()));
  timer.unref?.();
  releaseGraceTimers.set(taskId, timer);
}

/**
 * A fired re-settle timer's callback. The map entry stays until the queued
 * re-settle holds the per-parent lock and claims it there: until then the
 * step still has a pending runner decision ({@link hasPendingStepDecision}),
 * so a Stop queued in that window still finds — and stops — it, and its
 * `clearStepTimers` then makes the claim fail, so the re-settle does
 * nothing. An entry the re-settle never claimed (it bailed before taking
 * the lock) is dropped once it is done.
 */
function resettleFromTimer(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  taskId: string,
  timer: ReturnType<typeof setTimeout>,
  what: string,
): void {
  if (timers.get(taskId) !== timer) return;
  const claim = (): boolean => {
    if (timers.get(taskId) !== timer) return false;
    timers.delete(taskId);
    return true;
  };
  void resettleCurrentRun(taskId, claim)
    .catch((err) => {
      console.warn(`[agetor] pipeline runner failed re-settling task ${taskId} after ${what}:`, err);
    })
    .finally(() => {
      if (timers.get(taskId) === timer) timers.delete(taskId);
    });
}

/** Task id → the pending timer of its {@link scheduleWaitRecheck}. */
const waitRechecks = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * A settle that waited (D5) because a run of the step is live is normally
 * re-entered by that run's own settle or the displaced-run report. The one
 * live state with no settle of its own is the orchestrator's short "starting"
 * claim: a spawn that fails (`spawnAgentOrFail`) emits its terminal
 * `run-status` while the claim is still held and releases it a moment later.
 * These few unref'd, backed-off probes re-settle once that claim is gone;
 * while a run is genuinely live they do nothing, and that run's settle decides.
 */
function scheduleWaitRecheck(taskId: string): void {
  if (waitRechecks.has(taskId)) return;
  // Backed off rather than a single probe: the claim is released once the
  // spawn's own `finally` runs, which under load can trail the failed
  // `run-status` by more than one short tick. Re-settling is idempotent (a
  // still-live run just waits again), so a few extra probes cost nothing.
  const probe = (attempt: number): void => {
    const timer = setTimeout(() => {
      void (async () => {
        if (waitRechecks.get(taskId) !== timer) return;
        const live = await isAnyRunOfTaskLive(taskId) || await hasTurnToCome(taskId);
        // The liveness read yielded: a cancel or a newer probe may own the slot now.
        if (waitRechecks.get(taskId) !== timer) return;
        if (live) {
          if (attempt + 1 < WAIT_RECHECK_DELAYS_MS.length) {
            probe(attempt + 1);
            return;
          }
          if (await isAnyRunOfTaskLive(taskId)) {
            if (waitRechecks.get(taskId) === timer) waitRechecks.delete(taskId);
            return;
          }
          // Nothing starts what waits for the step, so the settle decides without it.
          queueWaitedOut.add(taskId);
        }
        resettleFromTimer(waitRechecks, taskId, timer, "a wait");
      })().catch((err: unknown) => {
        console.warn(`[agetor] pipeline runner wait recheck failed for task ${taskId}:`, err);
      });
    }, WAIT_RECHECK_DELAYS_MS[attempt]);
    timer.unref?.();
    waitRechecks.set(taskId, timer);
  };
  probe(0);
}

/** Steps whose waiting message got no turn while {@link scheduleWaitRecheck} probed: their next settle waits for none. */
const queueWaitedOut = new Set<string>();

/** Delays between {@link scheduleWaitRecheck}'s probes (~7.5 s in total). */
const WAIT_RECHECK_DELAYS_MS = [25, 100, 400, 1_500, 5_500];

/** Whether the runner itself still has a pending decision for `taskId` with
 *  no run of it live: a release-grace timer, a wait or busy recheck, a
 *  reminder mid-send, or a Resume Return's `sendInput` mid-flight. The
 *  pipeline is still working on such a step, so Stop must be able to stop
 *  it. */
function hasPendingStepDecision(taskId: string): boolean {
  return (
    releaseGraceTimers.has(taskId) ||
    waitRechecks.has(taskId) ||
    busyRecheckTimers.has(taskId) ||
    remindersInFlight.has(taskId) ||
    reviewResumeSendsInFlight.has(taskId) ||
    deliveriesInFlight.has(taskId) ||
    deliveryRetries.get(taskId)?.timer != null
  );
}

/** Cancel every timer that would re-settle `taskId` later (release grace,
 *  wait recheck, busy recheck). A Stop calls it: nothing may decide the step
 *  again on the run's behalf. A reminder mid-send is not a timer — its
 *  {@link recheckReminder} sees the stop. */
function clearStepTimers(taskId: string): void {
  clearReleaseGraceTimer(taskId);
  const wait = waitRechecks.get(taskId);
  if (wait !== undefined) clearTimeout(wait);
  waitRechecks.delete(taskId);
  const busy = busyRecheckTimers.get(taskId);
  if (busy !== undefined) clearTimeout(busy);
  busyRecheckTimers.delete(taskId);
  busyRefusals.delete(taskId);
  clearDeliveryRetry(taskId);
  const resumeWait = selfResumeRechecks.get(taskId);
  if (resumeWait !== undefined) clearTimeout(resumeWait);
  selfResumeRechecks.delete(taskId);
}

/**
 * Clear a stopped run's `stopRequestedAt` because the user resumed it (Retry
 * or Advance). An execution the Stop left behind that the resume does not
 * re-run — not live, `cancelled`, no block — then gets the same retryable
 * "was stopped" block a one-step Stop records (M5), so the run reads
 * `blocked` instead of `running` with nothing behind it. `skipTaskIds` are
 * the executions this resume handles itself.
 */
async function resumeFromStop(run: PipelineRunState, skipTaskIds: ReadonlySet<string> = new Set()): Promise<void> {
  if (run.stopRequestedAt == null) return;
  clearStopMarker(run);
  await blockStoppedLeftovers(run, skipTaskIds);
}

/** Drop the stop marker, and the stored `cancelled` status with it —
 *  `deriveRunStatus` preserves a stored `cancelled`, so leaving it would
 *  keep a resumed run reading stopped (`running` lets it derive the real
 *  status: running, blocked or done). */
function clearStopMarker(run: PipelineRunState): void {
  run.stopRequestedAt = null;
  if (run.status === "cancelled") run.status = "running";
}

/** The block half of {@link resumeFromStop}. */
async function blockStoppedLeftovers(run: PipelineRunState, skipTaskIds: ReadonlySet<string>): Promise<void> {
  const graph = run.snapshot?.graph;
  for (const a of run.active) {
    if (skipTaskIds.has(a.taskId) || await isAnyRunOfTaskLive(a.taskId)) continue;
    if (run.blocked.some((b) => b.taskId === a.taskId)) continue;
    const h = run.history.find((r) => r.taskId === a.taskId && r.seq === a.seq);
    if (h?.outcome !== "cancelled") continue;
    const stepName = graph ? stepNameById(graph, a.stepId) : a.stepId;
    upsertBlocked(run, {
      taskId: a.taskId,
      stepId: a.stepId,
      kind: "step-failed",
      message: `step "${stepName}" was stopped — retry it or advance past it`,
    });
  }
}

/** Best-effort "why did it fail" tail for a `step-failed` blocked message —
 *  the last main-stream `status`/`stderr` row, capped so one giant stack
 *  trace doesn't blow up the blocked entry's `message`. `null` when the run
 *  has nothing of the sort (rare, but cheap to tolerate). */
function lastStatusLineFrom(events: MainStreamEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.stream !== "status" && e.stream !== "stderr") continue;
    return e.data.length > 240 ? `${e.data.slice(0, 240)}…` : e.data;
  }
  return null;
}

/** Copy for a step task's own `blocked`-column transition, keyed on the
 *  orchestrator's `column` event `reason`. Only `api-error`/`session-died`
 *  (and `undefined`) ever reach the `blocked` column
 *  today (L-R5) — an `approval` reason exists on the event type but no
 *  orchestrator path emits it with `blocked`; a pending question/permission
 *  card is surfaced by the settle path's `user-ask` classification instead,
 *  so there's deliberately no `approval` case here. */
function reasonMessage(reason: string | undefined, stepName: string): string {
  switch (reason) {
    case "api-error":
      return `step "${stepName}" hit an API error`;
    case "session-died":
      return `step "${stepName}" session ended unexpectedly`;
    case "harness-exhausted":
      return `step "${stepName}" is waiting for a stacked account's quota to reset`;
    case "harness-swap-failed":
      return `step "${stepName}" has no usable backup account`;
    default:
      return `step "${stepName}" is blocked`;
  }
}

// ---------------------------------------------------------------------------
// Snapshot capture (D8)
// ---------------------------------------------------------------------------

/**
 * Freeze `graph` plus every agent profile any step (or any step's
 * `subagents.profileIds`) references, at `now`. Fails — refusing to start
 * the run at all, per D8/Done-criteria #7 — when any step has no
 * `agentProfileId`, a referenced profile no longer exists, or that
 * profile's own harness no longer resolves. `graph` is expected to already
 * be the NORMALIZED output of {@link validatePipelineGraph} (Major 5) — the
 * caller runs that validation, since it also needs to decide what to do
 * with an invalid stored graph before ever reaching this far.
 */
export async function buildSnapshot(
  graph: PipelineGraph,
  maxSteps: number,
  now: number,
): Promise<{ snapshot: PipelineRunSnapshot } | { error: string }> {
  const neededIds = new Set<string>();
  for (const step of graph.steps) {
    // A human gate spawns nothing — it needs no profile, and requiring one
    // would refuse every graph that contains a pause.
    if (isHumanStep(step)) continue;
    if (!step.agentProfileId) return { error: `step "${step.name}" has no agent` };
    neededIds.add(step.agentProfileId);
    for (const id of step.subagents.profileIds) neededIds.add(id);
  }
  const profiles: Record<string, AgentProfileSnapshot> = {};
  for (const id of neededIds) {
    const profile = await agentProfiles.get(id);
    if (!profile) {
      const owner = graph.steps.find((s) => s.agentProfileId === id)?.name;
      return {
        error: owner
          ? `agent "${id}" for step "${owner}" no longer exists`
          : `agent "${id}" (a step's delegation list) no longer exists`,
      };
    }
    const harness = await harnesses.getByIdOrKind(profile.harness);
    if (!harness) return { error: `harness for agent "${profile.name}" no longer exists` };
    profiles[id] = snapshotFromProfile(profile, { kind: harness.kind, label: harness.label }, now);
  }
  return {
    snapshot: { graph, maxSteps, profiles, capturedAt: now },
  };
}

// ---------------------------------------------------------------------------
// Worktree upkeep (M6)
// ---------------------------------------------------------------------------

/** Re-materialize (or verify) the parent's shared worktree and persist any
 *  branch/worktreePath change onto its row. Shared by every manual entry
 *  point that might act on a parent whose worktree has gone stale (removed
 *  on disk, source repo moved) since the run last touched it. */
async function refreshParentWorktree(parent: Task, run: PipelineRunState): Promise<{ parent: Task } | { error: string }> {
  // M-R6: while ANY execution of this run is genuinely live (a fan-out
  // sibling mid-turn, a spawn still settling, a held step), `prepareWorkdir`
  // must not run against the shared worktree. Its reuse branch no longer
  // checks anything out (drift is tolerated and only reported), but its
  // materialize branch would `git worktree add` on top of a directory an
  // agent is actively writing to. Only VERIFY the worktree is still on disk
  // in that case; the full (re-)materialization is reserved for a run with
  // nothing live.
  // A running helper writes into the same worktree, so it counts too.
  let anyLive = (await liveHelperTasks(parent.id)).length > 0;
  for (const a of run.active) {
    if (anyLive) break;
    anyLive = await isAnyRunOfTaskLive(a.taskId);
  }
  if (anyLive) {
    const repos = parent.repositories ?? [];
    const multi = isMultiRepoTask(parent);
    const missingMulti = multi && repos.some((r) => !r.worktreePath || !existsSync(r.worktreePath));
    if (parent.isolation === "worktree" && (missingMulti || (!multi && (!parent.worktreePath || !existsSync(parent.worktreePath))))) {
      return { error: "the pipeline's worktree is missing while a step is still running — stop the run and retry" };
    }
    return { parent };
  }
  const { branchesPinnedByOtherTasks } = await import("./task-repos.ts");
  // Root keys are only read by the multi-repository prepare path; a single
  // parent folds every value into one set, so skip the `git rev-parse`
  // fan-out there (same rule as `startTask`).
  const parentMulti = isMultiRepoTask(parent);
  const prepared = await prepareTaskWorkdir(parent, {
    takenBranches: await branchesPinnedByOtherTasks(
      parent.id,
      await tasks.list(),
      parentMulti ? { resolveRoot: repoRoot } : {},
    ),
  });
  if ("error" in prepared) return { error: prepared.error };
  // `prepared.repositories` is present exactly when the multi path ran.
  if (prepared.repositories) {
    await tasks.setRepositories(parent.id, prepared.repositories);
    // setRepositories keeps a stored checkout (a concurrent settle/archive
    // write wins over this snapshot); the live reads from THIS prepare are
    // authoritative for the parent row, which is the pipeline's last-seen
    // checkout (D14).
    await recordPreparedRepositoryCheckouts(parent.id, prepared.repositories, prepared.unknownCheckouts);
  }
  // The parent carries the pipeline's last-seen checkout (D14); steps mirror
  // it. `setCheckoutBranch` is compare-then-write, so an unchanged value
  // touches nothing; an unknown read (`recordableCheckout` → undefined) keeps
  // the stored value instead of erasing it.
  const checkout = recordableCheckout(prepared);
  if (checkout !== undefined) await tasks.setCheckoutBranch(parent.id, checkout);
  if (prepared.warning) await noteParentWorktreeWarning(parent.id, prepared.warning);
  // Only write the row when something actually changed — an unconditional
  // `tasks.update` bumps `updated_at` on every refresh, which re-renders the
  // board card for a no-op and defeats `reconcileById`'s identity
  // preservation in the webview (same rationale as the watermark columns).
  if (parent.branch === prepared.branch && parent.worktreePath === prepared.worktreePath) {
    return { parent: (await tasks.get(parent.id)) ?? parent };
  }
  const updated = (await tasks.update(parent.id, { branch: prepared.branch, worktreePath: prepared.worktreePath })) ?? parent;
  return { parent: updated };
}

/** Surface a re-attach warning from `prepareWorkdir` (the recorded checkout
 *  couldn't be restored, so the shared worktree came back on the task
 *  branch). A pipeline parent never runs an agent of its own, so the line
 *  goes on the most recent run of any of its step tasks; console only when
 *  no step has run yet. */
async function noteParentWorktreeWarning(parentId: string, warning: string): Promise<void> {
  let latest: { taskId: string; runId: string; startedAt: number } | null = null;
  for (const step of await tasks.stepsForParent(parentId)) {
    if (step.helperOfTaskId) continue;
    const run = (await runs.listForTask(step.id))[0];
    if (run && (!latest || run.startedAt > latest.startedAt)) {
      latest = { taskId: step.id, runId: run.id, startedAt: run.startedAt };
    }
  }
  if (latest) await appendRunStatusLine(latest.taskId, latest.runId, warning);
  else console.warn(`[agetor] pipeline task ${parentId}: ${warning}`);
}

/** A parent's repository entries for a step row: same metadata, no PR history. */
function withoutPrs(repos: readonly TaskRepository[]): TaskRepository[] {
  return repos.map((r) => ({ ...r, prs: [], prUrl: null }));
}

/** Copy the parent's current `branch`/`worktreePath`/`checkoutBranch` onto every step row
 *  still `active` in `run`, so each step's own `startTask` → `prepareWorkdir`
 *  reuse-check sees the up-to-date path instead of whatever it was inserted
 *  with (M6). No-op for a row already in sync. */
async function propagateWorktreeToActiveSteps(parent: Task, run: PipelineRunState): Promise<void> {
  for (const a of run.active) {
    const step = await tasks.get(a.taskId);
    if (step && (step.worktreePath !== parent.worktreePath || step.branch !== parent.branch)) {
      await tasks.update(a.taskId, { worktreePath: parent.worktreePath, branch: parent.branch });
    }
    // A multi-repository parent's step must carry the same repository set so
    // its own read paths (diff/status/prompt) see every repository.
    if (step && isMultiRepoTask(parent) && parent.repositories && parent.repositories.length > 0) {
      const stepNames = (step.repositories ?? []).map((r) => `${r.name}:${r.worktreePath}:${r.branch}`).join("|");
      const parentNames = parent.repositories.map((r) => `${r.name}:${r.worktreePath}:${r.branch}`).join("|");
      // Without the parent's PRs: `setRepositories` falls back to the incoming
      // `prs` when the step has none yet, and the step's history is its own.
      if (stepNames !== parentNames) await tasks.setRepositories(a.taskId, withoutPrs(parent.repositories));
      // The step shares the parent's checkouts; mirror the parent's last-seen
      // values too (setRepositories alone keeps the step's older stored value).
      await recordPreparedRepositoryCheckouts(a.taskId, parent.repositories);
    }
    // Mirror the parent's last-seen checkout too (compare-then-write; the
    // step→parent mirror inside `setCheckoutBranch` writes the same value
    // back, a no-op).
    if (step && (step.checkoutBranch ?? null) !== (parent.checkoutBranch ?? null)) {
      await tasks.setCheckoutBranch(a.taskId, parent.checkoutBranch ?? null);
    }
  }
}

// ---------------------------------------------------------------------------
// Launching a step
// ---------------------------------------------------------------------------

type LaunchResult = { ok: true; runId: string | null; pending?: true } | { ok: false };

/** One arrival handed to a step launch: the source execution's identity, its
 *  handoff, and the owner's comment when the arrival came from a human gate's
 *  Accept (trusted feedback rendered by `composeStepPrompt`). */
type PreviousArrival = { stepId: string; seq: number; handoff: Handoff | null; comment?: string | null; commentBy?: "orchestrator" };

/** Options that shape ONE launch beyond its arrivals: fan-out sibling
 *  bookkeeping, a caller-already-refreshed worktree, and a human Return's
 *  forced edge + trusted feedback. Persisted inside a run-level hold's
 *  `pending` so a Retry re-applies the same launch. */
type LaunchOptions = {
  batchSiblingStepIds?: string[];
  skipWorktreeRefresh?: boolean;
  returnToStepId?: string;
  returned?: boolean;
  humanFeedback?: string | null;
  feedbackBy?: "orchestrator";
  sendBack?: PipelineSendBack;
};

/** `PreviousArrival` → the persisted join/pending-block shape, keeping the
 *  human comment (M1: every conversion in both directions must preserve it,
 *  or an Accept's feedback is silently dropped on a join/hold/retry). */
function previousToJoinArrival(p: PreviousArrival): PipelineJoinArrival {
  return {
    fromStepId: p.stepId,
    seq: p.seq,
    handoff: p.handoff,
    ...(p.comment ? { comment: p.comment, ...(p.commentBy ? { commentBy: p.commentBy } : {}) } : {}),
  };
}

/** Inverse of {@link previousToJoinArrival} — same comment-preserving rule. */
function joinArrivalToPrevious(a: PipelineJoinArrival): PreviousArrival {
  return {
    stepId: a.fromStepId,
    seq: a.seq,
    handoff: a.handoff,
    ...(a.comment ? { comment: a.comment, ...(a.commentBy ? { commentBy: a.commentBy } : {}) } : {}),
  };
}

/** Build a run-level hold's `pending` launch from the exact arrivals/options
 *  the original launch was given, so Retry re-attempts the same execution
 *  (including a human Return's forced edge and comment). */
function pendingLaunch(stepId: string, previous: PreviousArrival[], opts?: LaunchOptions): PipelinePendingLaunch {
  return {
    stepId,
    arrivals: previous.map(previousToJoinArrival),
    ...(opts?.returnToStepId ? { returnToStepId: opts.returnToStepId } : {}),
    ...(opts?.returned ? { returned: true } : {}),
    ...(opts?.humanFeedback ? { humanFeedback: opts.humanFeedback, ...(opts.feedbackBy ? { feedbackBy: opts.feedbackBy } : {}) } : {}),
    ...(opts?.sendBack ? { sendBack: opts.sendBack } : {}),
  };
}

/** Record a retryable run-level hold for `step` instead of launching it —
 *  used whenever the pipeline's parent task turns out to be archived (Major
 *  2): the settle/advance that would otherwise launch this step still has
 *  to land somewhere persistable, but must never insert a new step task or
 *  touch the parent's worktree while it's archived. `pending` carries
 *  `previous`'s arrivals so a later Retry (once the task is unarchived)
 *  re-attempts the exact same launch. Note `pending.stepId` (throughout this
 *  module) is always set — every call site that builds a `pending` block
 *  names the step the retry should re-launch; nothing ever constructs one
 *  without it. */
function holdForArchivedParent(
  run: PipelineRunState,
  step: PipelineStep,
  previous: PreviousArrival[],
  opts?: LaunchOptions,
): void {
  upsertBlocked(run, {
    taskId: null,
    stepId: step.id,
    kind: "step-failed",
    message: `step "${step.name}" is ready to launch, but the pipeline task is archived — unarchive it and retry`,
    pending: pendingLaunch(step.id, previous, opts),
  });
}

/**
 * Enter a human gate: record the pending gate and its open history record,
 * persist, and return. No worktree touch, no step-cap accounting, no task
 * row — a gate is data the owner decides on, not a launch. Called by
 * `launchStep`'s human branch (under the per-parent lock), so every existing
 * resolve/join/fan-out path reaches a gate through the same machinery as an
 * agent step.
 */
async function enterHumanGate(
  parentId: string,
  run: PipelineRunState,
  step: PipelineStep,
  arrivals: PipelineJoinArrival[],
): Promise<LaunchResult> {
  const seq = nextRunSeq(run);
  run.seqCounter = seq;
  const now = Date.now();
  run.humanSteps = [...(run.humanSteps ?? []), { stepId: step.id, seq, startedAt: now, arrivals }];
  run.history.push({
    seq,
    stepId: step.id,
    taskId: null,
    startedAt: now,
    endedAt: null,
    outcome: null,
    handoff: null,
    nextStepIds: [],
  });
  await persist(parentId, run);
  return { ok: true, runId: null };
}

/**
 * Whether a step prompt, wrapped exactly as `startTaskInner` will launch it,
 * is over what the step harness reads (gemini today; null for an uncapped
 * kind). The wrapping is `composeRunPrompt` — the profile's
 * instructions/skills preamble, then the `Repositories:` block a
 * multi-repository task adds (the step shares the parent's repository set,
 * D2/M6) — and then `appendReferences`. Measuring without the repository
 * block would let a multi-repository step fit here and then fail at spawn.
 * See docs/architecture/pipelines.md and docs/architecture/multi-repo-tasks.md.
 */
export function stepLaunchPromptOverage(
  profile: AgentProfileSnapshot,
  prompt: string,
  references: TaskReference[],
  repositories: PromptRepositorySet | null | undefined,
): { limit: number; bytes: number } | null {
  return promptByteOverage(
    profile.harnessKind,
    appendReferences(composeRunPrompt(profile, prompt, repositories), references),
  );
}

/**
 * Launch one step execution: re-verifies the shared worktree (M6), writes
 * every non-null `previous` handoff to `pipelineRunsDir(parent.id)` (via
 * {@link renderHandoffFile}, which wraps the JSON with the untrusted-content
 * warning), composes the step's prompt (D10 — `composeStepPrompt`, which
 * enforces its own 16 KB inline-handoff budget; re-composed with
 * `inlineHandoff: false` on top of that if gemini's limit would
 * otherwise be blown once wrapped for launch), inserts the hidden step task
 * (frozen profile fields copied straight from the snapshot — this task will
 * never go through `effectiveAgentProfile`'s "live" branch, see the guard
 * added there), records it in `run.active`/`run.history`, persists, and
 * calls the ordinary `startTask` on it. A worktree failure, step-cap, or
 * profile-missing failure (the latter only reachable if a profile vanished
 * between snapshot capture and this specific launch — buildSnapshot already
 * checked every step up front) records a blocked entry instead of ever
 * calling `startTask`; the worktree/step-cap/profile-missing blocks all
 * carry `pending` (M2) so a later Retry/Advance can re-attempt the exact
 * same launch. `opts.batchSiblingStepIds` (m9) names every OTHER step being
 * launched in the same fan-out batch as this one — passed by the caller
 * up front, before any of them have actually landed in `run.active` yet, so
 * every prompt in the batch sees the full sibling set instead of only
 * whichever ones happened to launch earlier in the loop. `opts.
 * skipWorktreeRefresh` (Minor 15) lets a caller that already refreshed the
 * parent's worktree ONCE for a whole batch of targets (a fan-out settle, or
 * `advancePipeline`'s own up-front refresh) skip this function's own
 * redundant per-call refresh — `parent` is then trusted to already be
 * current. Mutates `run` and calls `persist` itself — callers don't need to
 * persist again around this (though doing so is harmless/idempotent).
 */
async function launchStep(
  parent: Task,
  run: PipelineRunState,
  step: PipelineStep,
  previous: PreviousArrival[],
  opts?: LaunchOptions,
): Promise<LaunchResult> {
  const snapshot = run.snapshot;
  if (!snapshot) {
    upsertBlocked(run, { taskId: null, stepId: step.id, kind: "profile-missing", message: "pipeline run has no snapshot" });
    await persist(parent.id, run);
    return { ok: false };
  }

  const pendingArrivals: PipelineJoinArrival[] = previous.map(previousToJoinArrival);

  // Minor 7 / Major 2: check the parent still exists, isn't mid-delete, and
  // isn't archived BEFORE touching its worktree at all — a delete cascade or
  // an archive that raced this launch through the same per-parent lock (or,
  // belt-and-braces, landed outside it) must never have a step inserted, or
  // the worktree refreshed, behind its back.
  const currentParent = await tasks.get(parent.id);
  if (tombstonedPipelineParents.has(parent.id) || !currentParent) {
    return { ok: false };
  }
  // A human gate spawns nothing: no worktree, no step cap, no profile. It is
  // recorded even on an archived parent (`persist` stores the run but skips
  // the column write and event), because the gate is data, not a launch.
  if (isHumanStep(step)) {
    return await enterHumanGate(parent.id, run, step, pendingArrivals);
  }
  if (currentParent.archivedAt != null) {
    holdForArchivedParent(run, step, previous, opts);
    await persist(parent.id, run);
    return { ok: false };
  }
  parent = currentParent;

  // M6: re-verify the shared worktree right before materializing a new step
  // row against it — a run that's been sitting blocked for a while may have
  // had its worktree cleaned up out from under it.
  if (!opts?.skipWorktreeRefresh) {
    const prepared = await refreshParentWorktree(parent, run);
    if ("error" in prepared) {
      upsertBlocked(run, {
        taskId: null,
        stepId: step.id,
        kind: "step-failed",
        message: `could not prepare the pipeline's worktree: ${prepared.error}`,
        pending: pendingLaunch(step.id, previous, opts),
      });
      await persist(parent.id, run);
      return { ok: false };
    }
    parent = prepared.parent;
  }

  if (run.stepCount >= effectiveStepCap(run)) {
    upsertBlocked(run, {
      taskId: null,
      stepId: step.id,
      kind: "step-cap",
      message: `reached the ${effectiveStepCap(run)}-step cap for this run — retry to keep going, or stop here`,
      pending: pendingLaunch(step.id, previous, opts),
    });
    await persist(parent.id, run);
    return { ok: false };
  }
  const profile = step.agentProfileId ? snapshot.profiles[step.agentProfileId] : undefined;
  if (!profile) {
    upsertBlocked(run, {
      taskId: null,
      stepId: step.id,
      kind: "profile-missing",
      message: `step "${step.name}" has no agent`,
      pending: pendingLaunch(step.id, previous, opts),
    });
    await persist(parent.id, run);
    return { ok: false };
  }

  // `seq` is the run-wide history sequence (human gates share it);
  // `stepCount` stays the agent-execution count `maxSteps` caps.
  const seq = nextRunSeq(run);
  run.seqCounter = seq;
  run.stepCount += 1;

  const runDir = pipelineRunsDir(parent.id);
  mkdirSync(runDir, { recursive: true });
  const previousWithFiles: { stepName: string; handoff: Handoff | null; filePath: string | null }[] = [];
  const feedback: string[] = [];
  const leadFeedback: string[] = [];
  const handoffRefs: TaskReference[] = [];
  // M-R8: handoff files are namespaced by run GENERATION (`run.startedAt`,
  // base36 — set once per fresh run/restart, never per retry) so a restart's
  // seq 1..N never overwrites the replaced run's files, which the archived
  // old step rows' `references` still point at. Derived from an existing
  // field on purpose — no `PipelineRunState` schema change, nothing for the
  // sanitizer to learn.
  const generation = (run.startedAt ?? 0).toString(36);
  const written: string[] = [];
  try {
    for (const p of previous) {
      const fromStep = snapshot.graph.steps.find((s) => s.id === p.stepId);
      const stepName = fromStep?.name ?? p.stepId;
      let filePath: string | null = null;
      if (p.handoff) {
        filePath = join(runDir, handoffFileName(generation, seq, p.seq));
        writeFileSync(filePath, renderHandoffFile({ fromStepName: stepName, seq: p.seq, handoff: p.handoff }));
        written.push(filePath);
        handoffRefs.push({ path: filePath, isDirectory: false });
      }
      previousWithFiles.push({ stepName, handoff: p.handoff, filePath });
      const comment = p.comment?.trim() ?? "";
      if (comment.length > 0) (p.commentBy ? leadFeedback : feedback).push(comment);
    }
  } catch (err) {
    // L-R3: a write that fails partway is a PRE-insert throw — `launchTarget`
    // rolls `run.stepCount` back, so this `seq` is about to be reused by the
    // retry; a stale half-set of files under it must not survive. Remove
    // whatever this launch already wrote (best-effort), then let the throw
    // reach `launchTarget`.
    for (const f of written) {
      try {
        rmSync(f, { force: true });
      } catch {
        // best-effort
      }
    }
    throw err;
  }

  const returnedWith = opts?.humanFeedback?.trim() ?? "";
  if (returnedWith.length > 0) (opts?.feedbackBy ? leadFeedback : feedback).push(returnedWith);

  const outgoing = outgoingSteps(snapshot.graph, step.id).map((o) => ({ name: o.step.name, label: o.edge.label }));
  const siblingNames = new Set<string>();
  for (const a of run.active) {
    if (a.stepId !== step.id) siblingNames.add(stepNameById(snapshot.graph, a.stepId));
  }
  for (const id of opts?.batchSiblingStepIds ?? []) {
    if (id !== step.id) siblingNames.add(stepNameById(snapshot.graph, id));
  }
  const parallelSiblings = [...siblingNames];
  const subagentProfiles = step.subagents.profileIds
    .map((id) => snapshot.profiles[id])
    .filter((p): p is AgentProfileSnapshot => p !== undefined);

  const comments = await commentsForStep(parent.id, run, opts?.batchSiblingStepIds ?? []);

  const composeArgs = {
    pipelineName: run.pipelineName,
    step,
    stepIndex: run.stepCount,
    stepCap: effectiveStepCap(run),
    goal: parent.prompt,
    previous: previousWithFiles,
    outgoing,
    transition: step.transition,
    subagentProfiles,
    subagentCap: step.subagents.cap,
    delegationChannel: delegationChannelFor(profile.harnessKind),
    parallelSiblings,
    humanFeedback: feedback.join("\n\n") || null,
    leadFeedback: leadFeedback.join("\n\n") || null,
    returned: opts?.returned === true || opts?.returnToStepId != null,
    sendBack: opts?.sendBack ?? null,
    comments,
  };
  // M10: step tasks carry the parent's own references plus every handoff
  // file this launch just wrote.
  const references: TaskReference[] = [...(parent.references ?? []), ...handoffRefs];

  let composed = composeStepPrompt({ ...composeArgs, inlineHandoff: true });
  // m12/D10: measure the SAME wrapping `startTaskInner` will actually launch
  // with, not the raw step prompt on its own, since any wrapper can push a
  // borderline prompt over gemini's limit even when the unwrapped text
  // doesn't. See `stepLaunchPromptOverage`.
  if (stepLaunchPromptOverage(profile, composed, references, parent)) {
    composed = composeStepPrompt({ ...composeArgs, inlineHandoff: false });
  }

  const now = Date.now();
  const childId = randomUUID();
  // Before the row exists: no card can register for this step without its parent known.
  notePipelineParent(childId, parent.id);
  await tasks.insert({
    id: childId,
    title: `${run.pipelineName} · ${step.name}`,
    prompt: composed,
    column: "ready",
    agent: profile.harness,
    workdir: parent.workdir,
    isolation: parent.isolation,
    taskType: parent.taskType,
    branch: parent.branch,
    branchSource: parent.branchSource,
    worktreePath: parent.worktreePath,
    checkoutBranch: parent.checkoutBranch ?? null,
    baseRef: parent.baseRef,
    // The step opens its own PRs (`prs` starts empty) but targets the same base.
    baseBranch: parent.baseBranch ?? null,
    prs: [],
    // Step rows share the parent's workspace and repository set (D2/M6); the
    // parent owns teardown, so a step never tears a worktree down on its own.
    // Like the scalar `prs`, each entry's PR history starts empty.
    repositories: withoutPrs(parent.repositories ?? []),
    // A one-repository multi parent's step stays multi (it stores the entry).
    multiRepo: isMultiRepoTask(parent),
    issueRepoPath: parent.issueRepoPath ?? null,
    prUrl: null,
    issueUrl: null,
    mode: profile.mode,
    model: profile.model,
    effort: profile.effort ?? defaultEffortFor(profile.harnessKind, profile.model, profile.harness),
    speed: profile.speed,
    maxMode: profile.maxMode,
    opencodeServer: profile.opencodeServer ?? "shared",
    agentProfileId: profile.id,
    agentProfile: profile,
    references,
    backlog: [],
    draft: null,
    plans: [],
    todoProgress: null,
    runId: null,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    pipelineId: null,
    pipelineRun: null,
    pipelineParentId: parent.id,
    pipelineStepId: step.id,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  });

  run.active.push({ stepId: step.id, taskId: childId, seq });
  run.history.push({
    seq,
    stepId: step.id,
    taskId: childId,
    startedAt: now,
    endedAt: null,
    outcome: null,
    handoff: null,
    nextStepIds: [],
    ...(opts?.returnToStepId ? { returnToStepId: opts.returnToStepId } : {}),
    ...(opts?.sendBack ? { sendBack: opts.sendBack } : {}),
  });
  await takeComments(comments, childId);
  await persist(parent.id, run);

  const started = await startTask(childId);

  // M7: the parent may have been deleted WHILE `startTask` was in flight
  // (an unlocked, very-slow spawn racing a delete that queued behind this
  // same launch — belt-and-braces on top of the pre-insert check above).
  if (tombstonedPipelineParents.has(parent.id) || !(await tasks.get(parent.id))) {
    if (!("error" in started)) await deleteTask(childId, { fromPipeline: true });
    return { ok: false };
  }

  if ("error" in started) {
    upsertBlocked(run, { taskId: childId, stepId: step.id, kind: "step-failed", message: started.error });
    await persist(parent.id, run);
    return { ok: false };
  }
  return { ok: true, runId: started.runId, ...(started.pending ? { pending: true as const } : {}) };
}

/**
 * `launchStep` wrapped so a throw from the launch itself can never abort the
 * rest of a multi-target batch (Minor 14) — used by every loop that can
 * resolve to more than one next step from a single settle or manual advance
 * (a `transition: "all"` fan-out, several hand-picked `advancePipeline`
 * targets, or a join that just completed alongside other targets in the
 * same batch), and by `retryPendingBlocks` (Minor 7) for the exact same
 * throw-safety. Distinguishes WHERE the throw landed (Minor 6): if
 * `launchStep` had already inserted the step task (visible as a new entry
 * in `run.active` for `step.id` that wasn't there before this call), the
 * block is recorded against THAT task (`taskId: <inserted>`, no `pending`)
 * so Retry re-runs the already-inserted execution in place instead of
 * inserting a duplicate one on top of it; a throw before the insert instead
 * keeps the old run-level `pending` block (Retry re-attempts the same
 * launch from scratch), and — since `launchStep` bumps `run.stepCount`
 * before it ever reaches the insert — rolls that increment back so a
 * pre-insert throw can never leave the step-cap accounting inflated by a
 * step that was never actually created. Returns `launchStep`'s own result
 * on success (used by `retryPendingBlocks` to report the first successful
 * launch); most callers discard it, same as calling `launchStep` directly
 * in a loop.
 */
async function launchTarget(
  parent: Task,
  run: PipelineRunState,
  step: PipelineStep,
  previous: PreviousArrival[],
  opts?: LaunchOptions,
): Promise<LaunchResult> {
  const activeIdsBefore = new Set(run.active.map((a) => a.taskId));
  const stepCountBefore = run.stepCount;
  try {
    return await launchStep(parent, run, step, previous, opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const inserted = run.active.find((a) => a.stepId === step.id && !activeIdsBefore.has(a.taskId));
    if (inserted) {
      upsertBlocked(run, {
        taskId: inserted.taskId,
        stepId: step.id,
        kind: "step-failed",
        message: `step "${step.name}" failed to launch: ${message}`,
      });
    } else {
      if (run.stepCount > stepCountBefore) run.stepCount = stepCountBefore;
      upsertBlocked(run, {
        taskId: null,
        stepId: step.id,
        kind: "step-failed",
        message: `step "${step.name}" failed to launch: ${message}`,
        pending: pendingLaunch(step.id, previous, opts),
      });
    }
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// Retry (shared by startPipelineRun's "retry a blocked/cancelled run" branch
// and retryPipelineStep)
// ---------------------------------------------------------------------------

/**
 * The current run of an execution whose only problem is that its finished
 * helper results never got through (a `delivery` block), or null when a Retry
 * has to re-run the step.
 */
async function undeliveredResultsRunId(run: PipelineRunState, execution: PipelineActiveStep): Promise<string | null> {
  if (!run.blocked.some((b) => b.taskId === execution.taskId && b.delivery)) return null;
  const historyEntry = run.history.find((h) => h.taskId === execution.taskId && h.seq === execution.seq);
  if (!historyEntry || historyEntry.outcome !== null || historyEntry.stoppedAt != null) return null;
  // Any finished open round can go out, as `claimDelivery` sends them: another
  // round still working does not hold it back.
  if (!openRounds(historyEntry).some(isRoundComplete)) return null;
  const row = await currentRunRow(execution.taskId);
  return row?.status === "succeeded" ? row.id : null;
}

/** `startTask`'s two "this task is busy" refusals (L-R2) — its own
 *  double-start guards, not failures: a retry that hits either must skip
 *  the execution as live rather than block on it. Matched on the exact
 *  strings `startTask` returns. */
function isStartTaskLiveRefusal(error: string): boolean {
  return error === "task is already starting" || error === "task already running";
}

async function retryActiveExecutions(
  parent: Task,
  run: PipelineRunState,
  onlyTaskId?: string,
): Promise<{ runId: string; pending?: true } | { error: string }> {
  // One liveness read per active execution (a pipeline has a handful).
  const live = new Set<string>();
  for (const a of run.active) {
    if (await isAnyRunOfTaskLive(a.taskId)) live.add(a.taskId);
  }
  const targets = run.active.filter((a) => {
    // M5: never re-`startTask` an execution whose task is genuinely still
    // live (a fan-out with one branch blocked and another still mid-turn,
    // or a spawn still settling) — `isAnyRunOfTaskLive` is the authoritative
    // "is this actually busy right now" check, not `column === "running"`,
    // which can lag a beat behind a just-started/just-settled spawn. It also
    // sees a displaced run (an older run of the step task that is no longer
    // `task.runId` but is still writing into the shared worktree).
    if (live.has(a.taskId)) return false;
    if (onlyTaskId) return a.taskId === onlyTaskId;
    // Minor 9: an un-targeted, RUN-LEVEL retry (no `onlyTaskId`) only
    // touches an execution that's actually stuck — one carrying its own
    // blocked entry, or whose latest history outcome recorded a failure or
    // a cancellation — never one quietly sitting in `review` awaiting a
    // human's manual Advance decision (no block, no failed/cancelled
    // outcome — there's nothing broken to retry). A specific `onlyTaskId`
    // retry (the per-step Retry button) is unaffected by this and still
    // fires on the named execution unconditionally, as before.
    if (run.blocked.some((b) => b.taskId === a.taskId)) return true;
    const historyEntry = run.history.find((h) => h.taskId === a.taskId && h.seq === a.seq);
    return historyEntry?.outcome === "failed" || historyEntry?.outcome === "cancelled";
  });
  if (targets.length === 0) return { error: "nothing to retry" };
  // As for Advance: the send is outside this lock and has no run yet, so a
  // relaunch now would race it. A run-level retry leaves that one execution
  // alone and retries the rest.
  const retryable = targets.filter((t) => !deliveriesInFlight.has(t.taskId));
  if (retryable.length === 0) return { error: RESULTS_SENDING_ERROR };

  let first: { runId: string; pending?: true } | null = null;
  let heldByOldSession: string | null = null;
  for (const t of retryable) {
    const owedRunId = await undeliveredResultsRunId(run, t);
    if (owedRunId !== null) {
      // Only the send failed: the round is finished, so send it again instead
      // of restarting the step and dropping what its helpers did. The settle
      // takes the parent lock once this retry releases it.
      removeBlockedFor(run, t.taskId);
      clearDeliveryRetry(t.taskId);
      void resettleCurrentRun(t.taskId).catch((err) => {
        console.warn(`[agetor] pipeline runner failed resending helper results to task ${t.taskId}:`, err);
      });
      first ??= { runId: owedRunId, pending: true };
      continue;
    }
    const blockedBefore = run.blocked;
    run.blocked = run.blocked.filter((b) => b.taskId !== t.taskId);
    // D11: the attempt window starts here. Taken just BEFORE `startTask` (the
    // new run's `startedAt` is therefore at or after it) and recorded only on
    // a successful start below, so a live-refusal skip never moves the window
    // past a run that is still live.
    const attemptAt = Date.now();
    const started = await startTask(t.taskId);
    if ("error" in started) {
      // L-R2: `startTask`'s own double-start guards ("task is already
      // starting" — a spawn claim still held, e.g. the bounded-pending
      // window; "task already running" — an `active` handle that landed
      // between our `isAnyRunOfTaskLive` filter above and this call) mean the
      // execution IS live, not broken — treat exactly like the live-skip
      // above (no block, left alone) rather than recording a step-failed
      // block against a turn that's actually in flight.
      if (isStartTaskLiveRefusal(started.error)) continue;
      // A session an earlier build left still works on the step: nothing failed. What was blocked stays, and the click says why.
      if (started.code === "legacy-session") {
        run.blocked = blockedBefore;
        heldByOldSession = started.error;
        continue;
      }
      upsertBlocked(run, { taskId: t.taskId, stepId: t.stepId, kind: "step-failed", message: started.error });
    } else {
      // The new attempt starts without the old one's helpers. Only now that it
      // did start: a refusal above must leave a live turn its results. Nothing
      // can reach the new turn meanwhile, as delivery takes this lock.
      await cancelHelpersOf(parent.id, run, t.taskId, "the step was retried");
      const retried = run.history.find((h) => h.taskId === t.taskId && h.seq === t.seq);
      if (retried) {
        retried.attemptStartedAt = attemptAt;
        // The user re-ran it: no longer stopped.
        retried.stoppedAt = null;
        retried.stoppedRunId = null;
      }
      if (!first) first = { runId: started.runId, ...(started.pending ? { pending: true as const } : {}) };
    }
  }
  checkJoinIncomplete(run);
  await persist(parent.id, run);
  return first ?? { error: heldByOldSession ?? "retry failed for every blocked step" };
}

/** Re-attempt every run-level `pending` block (`step-cap`/`profile-missing`/
 *  a worktree failure/`join-incomplete`) — M2's "dead-end" recovery: a block
 *  with nothing in `run.active` to retry via `retryActiveExecutions` would
 *  otherwise have no way forward at all besides a full restart. A `step-cap`
 *  block's retry first extends the run's allowance (`run.capExtensions`);
 *  a `join-incomplete` block's retry drops the now-redundant `run.joins`
 *  entry (the pending arrivals travel with the block itself) before
 *  re-launching. Returns the first successful launch's result, or `null`
 *  when there was nothing pending (or every pending launch itself re-blocked).
 *  Never persists itself — callers persist once after, alongside whatever
 *  else they touched. */
async function retryPendingBlocks(
  parent: Task,
  run: PipelineRunState,
): Promise<{ runId: string; pending?: true } | null> {
  const pendingBlocks = run.blocked.filter((b) => b.taskId === null && b.pending);
  let first: { runId: string; pending?: true } | null = null;
  // Minor 10: extend the cap ONCE per retry call, not once per pending
  // `step-cap` block found — the formula stays `maxSteps * (1 +
  // capExtensions)` either way, but a run that somehow queued more than one
  // `step-cap` block must not have this single Retry click silently apply
  // several extensions at once.
  let capExtended = false;
  for (const block of pendingBlocks) {
    const pending = block.pending;
    if (!pending) continue;
    if (block.kind === "step-cap" && !capExtended) {
      run.capExtensions = (run.capExtensions ?? 0) + 1;
      capExtended = true;
    }
    run.blocked = run.blocked.filter((b) => b !== block);
    if (block.kind === "join-incomplete") delete run.joins[pending.stepId];
    const step = run.snapshot?.graph.steps.find((s) => s.id === pending.stepId);
    if (!step) {
      // Nit: never silently drop a pending block whose step vanished from
      // the frozen snapshot (shouldn't normally happen — the snapshot is
      // captured once at first Run — but a corrupted/hand-edited row must
      // not lose the block outright with no trace left for a human to act
      // on) — re-record it, profile-missing-style, instead.
      upsertBlocked(run, {
        taskId: null,
        stepId: pending.stepId,
        kind: "profile-missing",
        message: `step "${pending.stepId}" no longer exists in this run's snapshot`,
        pending,
      });
      continue;
    }
    const previous = pending.arrivals.map(joinArrivalToPrevious);
    // M2: re-apply the exact launch the hold was created for. A fresh Return
    // held by the step cap (or a worktree/launch failure) must still carry its
    // forced edge and feedback, or the Retry would settle through the graph
    // and could bypass the gate entirely.
    const launchOpts: LaunchOptions = { skipWorktreeRefresh: true };
    if (pending.returnToStepId) launchOpts.returnToStepId = pending.returnToStepId;
    if (pending.returned) launchOpts.returned = true;
    if (pending.humanFeedback) launchOpts.humanFeedback = pending.humanFeedback;
    if (pending.feedbackBy) launchOpts.feedbackBy = pending.feedbackBy;
    if (pending.sendBack) launchOpts.sendBack = pending.sendBack;
    // Minor 15: `parent` here was already freshly refreshed once by this
    // call's sole caller, `performPipelineRetry` — skip `launchStep`'s own
    // redundant per-call refresh. Minor 7: go through `launchTarget`, not
    // `launchStep` directly, so a throw here is caught into a retryable
    // block instead of aborting the rest of this pending-block sweep.
    const launched = await launchTarget(parent, run, step, previous, launchOpts);
    if (launched.ok && launched.runId && !first) first = { runId: launched.runId, ...(launched.pending ? { pending: true as const } : {}) };
  }
  return first;
}

/**
 * Shared retry path for `startPipelineRun`'s "blocked/cancelled" branch and
 * `retryPipelineStep`: refuses an archived parent (M6), re-verifies the
 * shared worktree and propagates it onto every still-active step row, then
 * retries whatever's retryable — active executions first, and (unless a
 * specific `onlyTaskId` was given, which can only ever name an active
 * execution) every run-level pending block too (M2). Never starts a fresh
 * run — a blocked/cancelled pipeline is retried, not restarted.
 */
async function performPipelineRetry(
  parent: Task,
  run: PipelineRunState,
  onlyTaskId?: string,
): Promise<{ runId: string; pending?: true } | { error: string }> {
  // Minor 5: a delete cascade tombstones the parent (and removes its row)
  // before tearing down any step task — a retry racing in through this same
  // per-parent lock must bail before ever touching the worktree.
  if (tombstonedPipelineParents.has(parent.id) || !(await tasks.get(parent.id))) {
    return { error: "pipeline task no longer exists" };
  }
  if (parent.archivedAt != null) {
    return { error: "pipeline task is archived — unarchive it first" };
  }
  const refreshed = await refreshParentWorktree(parent, run);
  if ("error" in refreshed) return { error: refreshed.error };
  const parentRow = refreshed.parent;
  await propagateWorktreeToActiveSteps(parentRow, run);

  // A Retry resumes a stopped run: clear the marker before relaunching so
  // the relaunched steps' persists and settles see a live run. Restored if
  // nothing could be retried — the run is still stopped then.
  const stoppedAt = run.stopRequestedAt ?? null;
  const statusBefore = run.status;
  if (stoppedAt !== null) clearStopMarker(run);
  const retryStartedAt = Date.now();

  const activeResult = await retryActiveExecutions(parentRow, run, onlyTaskId);
  let result: { runId: string; pending?: true } | null = "error" in activeResult ? null : activeResult;

  if (!onlyTaskId) {
    // Nit: `retryPendingBlocks` can mutate `run` (clear/re-add blocks,
    // drop/re-add `run.joins` entries) even when it returns `null` — always
    // persist afterward rather than the old `pendingResult ||
    // pendingResult === null` check, which was vacuously true either way.
    const pendingResult = await retryPendingBlocks(parentRow, run);
    checkJoinIncomplete(run);
    await persist(parentRow.id, run);
    if (pendingResult && !result) result = pendingResult;
  }

  if (!result) {
    if (stoppedAt !== null) {
      run.stopRequestedAt = stoppedAt;
      run.status = statusBefore;
      await persist(parentRow.id, run);
    }
    return "error" in activeResult ? { error: activeResult.error } : { error: "nothing to retry" };
  }
  if (stoppedAt !== null) {
    // A one-step Retry leaves the run's other stopped executions behind.
    // The ones this Retry restarted carry the new attempt stamp.
    const restarted = new Set(
      run.history
        .filter((h) => (h.attemptStartedAt ?? 0) >= retryStartedAt && h.taskId !== null)
        .map((h) => h.taskId as string),
    );
    await blockStoppedLeftovers(run, restarted);
    checkJoinIncomplete(run);
    await persist(parentRow.id, run);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Public API — manual route entry points
// ---------------------------------------------------------------------------

/**
 * Run (or retry) a pipeline task. Called from `orchestrator.ts`'s
 * `startTaskInner` whenever `task.pipelineId` is set — the parent never
 * spawns an agent of its own, so this bypasses every harness/worktree/
 * prompt pre-flight `startTaskInner` normally runs (each hidden step task
 * gets its own, via the ordinary `startTask` call inside `launchStep`).
 *
 * A `blocked`/`cancelled` run is always retried in place (`performPipelineRetry`
 * — never a fresh run, M2); a `done` run refuses unless `opts.restart` is
 * set (the `POST /tasks/:id/pipeline/restart` route's explicit opt-in),
 * since re-running a finished pipeline from scratch is destructive to its
 * history and should never happen from a plain Run click.
 */
export async function startPipelineRun(
  parent: Task,
  opts?: { restart?: boolean },
): Promise<{ runId: string; pending?: true } | { error: string }> {
  if (launchesFrozen()) return { error: LAUNCHES_FROZEN_REASON };
  return runExclusive(parent.id, async () => {
    if (launchesFrozen()) return { error: LAUNCHES_FROZEN_REASON };
    // Minor 5: a delete cascade tombstones the parent (and removes its row)
    // before tearing down any step task — a start/restart racing in through
    // this same per-parent lock must bail before touching the worktree.
    if (tombstonedPipelineParents.has(parent.id) || !(await tasks.get(parent.id))) {
      return { error: "pipeline task no longer exists" };
    }
    const fresh = (await tasks.get(parent.id)) ?? parent;
    if (!fresh.pipelineId) return { error: "not a pipeline task" };
    if (fresh.archivedAt != null) return { error: "pipeline task is archived — unarchive it first" };

    let run: PipelineRunState = fresh.pipelineRun ?? {
      pipelineId: fresh.pipelineId,
      pipelineName: fresh.title,
      snapshot: null,
      status: "idle",
      active: [],
      joins: {},
      blocked: [],
      history: [],
      humanSteps: [],
      seqCounter: 0,
      stepCount: 0,
      startedAt: null,
      endedAt: null,
      stopRequestedAt: null,
    };

    if (run.status === "running") return { error: "pipeline is already running" };
    // A pending human gate is not something a plain Run may blow past: the
    // owner must Accept or Return it (Restart is the explicit "discard the
    // gate" action).
    if (run.status === "review" && !opts?.restart) {
      return { error: "pipeline is waiting for your review — accept or return it first" };
    }

    // Major 3 / Minor 3: `restart` means "fresh run from the start step,"
    // for ANY non-running status — blocked, cancelled, done, or even idle (a
    // harmless no-op request in that last case, since idle already falls
    // through to the very same fresh-run code below with nothing to
    // cancel). This used to only take effect for `done`; a restart requested
    // on a blocked/cancelled run fell into the M2 retry-in-place branch
    // below instead and silently became a retry, not a restart. Whatever's
    // still genuinely live from the run being replaced is cancelled further
    // down — only once the fresh run has been validated as startable
    // (Minor 3: a restart that turns out to fail — invalid graph, missing
    // profile, worktree failure — must never have killed the still-live
    // executions it would have replaced).
    if (!opts?.restart) {
      if (run.status === "blocked" || run.status === "cancelled") {
        // M2: absent an explicit restart, blocked/cancelled is ALWAYS a
        // retry-in-place, whether or not anything is currently sitting in
        // `run.active` — a run-level pending block (step-cap,
        // profile-missing, join-incomplete) with zero active executions used
        // to fall through to the "fresh run" branch below, silently
        // discarding history and re-snapshotting from scratch.
        return performPipelineRetry(fresh, run);
      } else if (run.status === "done") {
        return { error: "pipeline already finished — restart it explicitly" };
      }
    }

    // Fresh run (idle, or an explicit restart of any other status):
    // re-resolve the pipeline and (re-)snapshot it. Major 5: the stored
    // graph must be validated (and normalized) before it's ever captured
    // onto a run's frozen snapshot — an edited-in-place or otherwise
    // corrupted graph must fail the run start with a clear error instead of
    // reaching `buildSnapshot`/the runner with malformed shape.
    const pipeline = await pipelines.get(fresh.pipelineId);
    let snapshot: PipelineRunSnapshot;
    if (pipeline) {
      const validated = validatePipelineGraph(pipeline.graph);
      if (!validated.ok) return { error: `pipeline graph is invalid: ${validated.error}` };
      const built = await buildSnapshot(validated.graph, pipeline.maxSteps, Date.now());
      if ("error" in built) return { error: built.error };
      snapshot = built.snapshot;
    } else if (run.snapshot) {
      // The pipeline row itself is gone (deleted) — the only graph left to
      // run is the one already frozen on this task's previous snapshot.
      // Validate that too: it was built from a real pipeline once, but
      // nothing stops a hand-edited DB row (or a future schema slip) from
      // having corrupted it since.
      const validated = validatePipelineGraph(run.snapshot.graph);
      if (!validated.ok) return { error: `pipeline graph is invalid: ${validated.error}` };
      snapshot = { ...run.snapshot, graph: validated.graph };
    } else {
      return { error: "pipeline no longer exists, and this task has never run it" };
    }

    const startSteps = resolveStartSteps(snapshot.graph);
    if (startSteps.length === 0) return { error: "pipeline has no resolvable start step" };
    // Defensive: the validator already forbids it, but a hand-edited stored
    // snapshot must never open a run on a gate (there would be no owner
    // decision to reach it, and no work to review).
    if (startSteps.some(isHumanStep)) return { error: "a human step can't be the pipeline's start step" };

    // Materialize the shared worktree ONCE, here — every step task inserted
    // below copies `branch`/`worktreePath`/`baseRef` straight from the
    // parent, so `prepareWorkdir` on each step hits the reuse branch with no
    // further git calls (D2). `launchStep` re-verifies this itself too
    // (M6), but doing it up front also lets us flip the parent to `running`
    // before the first step lands.
    // `run` here is still the run being REPLACED (or the idle placeholder):
    // its `active` list is what `refreshParentWorktree` consults to decide
    // whether anything live forbids a full `prepareWorkdir` (M-R6) — a
    // restart with a step mid-turn only verifies the worktree, and that
    // step is stopped further down before anything new launches into it.
    const prepared = await refreshParentWorktree(fresh, run);
    if ("error" in prepared) return { error: prepared.error };
    let parentRow = prepared.parent;

    // Minor 3: only now — graph validated, snapshot built, start step
    // resolved, worktree prepared, so this restart is known startable —
    // stop and retire whatever the run being replaced left behind.
    // M-R8: EVERY step row of the replaced run is archived (not just the
    // still-live ones cancelled), via the same force/stopRun/fromPipeline
    // path `cascadePipelineArchive` uses — `stopRun` covers a live handle
    // AND a held step — after resolving its pending interactions, so an old
    // step's stale ask card can't keep feeding the parent's "waiting on
    // you" count, and the old rows drop out of the board/run view's
    // non-archived step listings. Their run/event history and handoff files
    // survive (archive, not delete); a later delete cascade removes all of
    // it. The explicit `cancelRun` on `restartTargets` is folded into this
    // — `archiveTask({stopRun})` is exactly the Stop button's own path.
    if (opts?.restart) {
      // First, so each working helper's transcript says why it stopped:
      // archiving alone would end its run without a word.
      await cancelHelpersOf(fresh.id, run, undefined, "the pipeline was restarted");
      for (const step of await tasks.list()) {
        if (step.pipelineParentId !== fresh.id || step.archivedAt != null) continue;
        // Helper rows are children too: archiving them stops them, and no
        // results retry of the replaced run may fire afterwards.
        clearStepTimers(step.id);
        cancelPendingForTask(step.id, "pipeline restarted");
        const archived = await archiveTask(step.id, { force: true, stopRun: true, fromPipeline: true });
        if ("error" in archived) {
          console.warn(`[agetor] pipeline restart: failed to archive replaced ${hiddenTaskNoun(step)} ${step.id}:`, archived.error);
        }
      }
    }

    run = {
      pipelineId: fresh.pipelineId,
      pipelineName: pipeline?.name ?? run.pipelineName,
      snapshot,
      status: "running",
      active: [],
      joins: {},
      blocked: [],
      history: [],
      humanSteps: [],
      seqCounter: 0,
      stepCount: 0,
      startedAt: Date.now(),
      endedAt: null,
      stopRequestedAt: null,
    };

    // M-R4: persist the fresh run BEFORE launching anything — `persist`'s
    // own idle/done/blocked/cancelled → running transition is what mirrors
    // the parent's column to `running` (L-R4: only on a status change), so
    // the column and the stored run can never disagree, and a launch that
    // throws below lands its block on a run that already exists in the DB.
    await persist(parentRow.id, run, { preserveStatus: true });
    parentRow = (await tasks.get(parentRow.id)) ?? parentRow;

    // Through `launchTarget`, not `launchStep` directly (M-R4): a throw
    // from the start step's own launch (an unwritable run dir, a DB error
    // on the insert) becomes a retryable pending block — with `stepCount`
    // rolled back for a pre-insert throw — instead of escaping this route
    // with the parent already flipped to `running` and no block to explain
    // it.
    let result: LaunchResult = { ok: false };
    for (const step of startSteps) {
      const launched = await launchTarget(parentRow, run, step, [], {
        batchSiblingStepIds: startSteps.map((s) => s.id),
        skipWorktreeRefresh: true,
      });
      // One that began is a start: what happened to the others is on the run.
      if (!result.ok) result = launched;
    }
    checkJoinIncomplete(run);
    await persist(parentRow.id, run);
    if (!result.ok) {
      return { error: "pipeline failed to start — see the run's blocked step for details" };
    }
    if (!result.runId) {
      return { error: "pipeline start step did not launch an agent" };
    }
    return { runId: result.runId, ...(result.pending ? { pending: true as const } : {}) };
  });
}

/**
 * Manually resolve whatever a pipeline run is currently waiting on: the
 * execution named by `opts.fromTaskId`, else the sole blocked-on-handoff
 * execution (`handoff-missing`/`handoff-invalid`, or a step that reported
 * `status:"blocked"` in its own handoff — M1), else the sole
 * `join-incomplete` run-level block (launches that join step now, with
 * whatever handoffs arrived), else the sole active execution sitting in
 * `review` — 409 otherwise. `opts.nextStepIds: null` ends that path
 * (terminal); a non-null array launches each named step (joins bypassed —
 * a manual advance into a join step runs it with whatever arrived).
 *
 * Refuses (409) an archived parent (M6) and a target execution whose task
 * still has a genuinely live run (M4 — `isAnyRunOfTaskLive`, not `column`;
 * a displaced run counts): you can't hand-pick the next step for a turn
 * that hasn't actually finished. Advancing a stopped run resumes it.
 */
export async function advancePipeline(
  parentId: string,
  opts: { nextStepIds: string[] | null; handoff?: Partial<Handoff>; fromTaskId?: string },
): Promise<{ task: Task } | { error: string; status: 400 | 404 | 409 }> {
  return runExclusive(parentId, async () => {
    if (launchesFrozen()) return { error: LAUNCHES_FROZEN_REASON, status: 409 as const };
    const parent = await tasks.get(parentId);
    if (!parent || !parent.pipelineId) return { error: "not a pipeline task", status: 404 as const };
    // Minor 5: a delete cascade tombstones the parent before tearing down
    // any step task — an advance racing in through this same per-parent
    // lock must bail before ever touching the worktree.
    if (tombstonedPipelineParents.has(parentId)) {
      return { error: "pipeline task no longer exists", status: 404 as const };
    }
    if (parent.archivedAt != null) {
      return { error: "pipeline task is archived — unarchive it first", status: 409 as const };
    }
    if (!parent.pipelineRun || !parent.pipelineRun.snapshot) {
      return { error: "pipeline has never run", status: 409 as const };
    }
    const run: PipelineRunState = parent.pipelineRun;
    const graph = run.snapshot!.graph;

    const refreshed = await refreshParentWorktree(parent, run);
    if ("error" in refreshed) return { error: refreshed.error, status: 409 as const };
    let parentRow = refreshed.parent;
    await propagateWorktreeToActiveSteps(parentRow, run);

    let targetTaskId: string | null = null;
    let joinStepId: string | null = null;

    if (opts.fromTaskId) {
      if (!run.active.some((a) => a.taskId === opts.fromTaskId)) {
        return { error: "no active execution for that task", status: 400 as const };
      }
      targetTaskId = opts.fromTaskId;
    } else {
      // M1: a step that reported `status:"blocked"` in its own (otherwise
      // valid) handoff is recorded as a `step-blocked` entry WITH a taskId —
      // fold it into the same auto-detect set as an unparsable handoff, so
      // a lone blocked-on-handoff execution resolves the same way regardless
      // of which of the three reasons produced it. Minor 8: a task-level
      // `step-failed` block (a step that failed its own turn, was stopped
      // while a fan-out sibling kept going, or hit a post-insert launch
      // throw) is folded in too, but ONLY once its task genuinely isn't
      // live any more — a `step-failed` block can in principle name a task
      // whose replacement turn is already running again (Retry re-sends,
      // the block just hasn't been cleared yet), and hand-picking a next
      // step for THAT would race the same turn `advancePipeline`'s own M4
      // check below refuses for an explicit `fromTaskId`.
      // The step-failed blocks' liveness, read first (one per block).
      const liveFailed = new Set<string>();
      for (const b of run.blocked) {
        if (b.taskId !== null && b.kind === "step-failed" && await isAnyRunOfTaskLive(b.taskId)) liveFailed.add(b.taskId);
      }
      const handoffBlocks = run.blocked.filter(
        (b) =>
          b.taskId !== null &&
          (b.kind === "handoff-missing" ||
            b.kind === "handoff-invalid" ||
            b.kind === "step-blocked" ||
            (b.kind === "step-failed" && !liveFailed.has(b.taskId))),
      );
      const joinBlocks = run.blocked.filter((b) => b.taskId === null && b.kind === "join-incomplete");
      if (handoffBlocks.length === 1 && joinBlocks.length === 0) {
        targetTaskId = handoffBlocks[0]!.taskId;
      } else if (joinBlocks.length === 1 && handoffBlocks.length === 0) {
        joinStepId = joinBlocks[0]!.stepId;
      } else {
        const reviewCandidates: PipelineActiveStep[] = [];
        for (const a of run.active) {
          if ((await tasks.get(a.taskId))?.column === "review") reviewCandidates.push(a);
        }
        if (reviewCandidates.length === 1) {
          targetTaskId = reviewCandidates[0]!.taskId;
        } else {
          return { error: "nothing to advance — specify fromTaskId", status: 409 as const };
        }
      }
    }

    if (joinStepId) {
      // M3: `nextStepIds: null` drops the partial join outright — it never
      // arrives, this path is over, and the run's status/blocked state is
      // simply recomputed (which may surface a DIFFERENT, still-pending
      // join elsewhere, or resolve the whole run to `done`). A non-null
      // list launches each named step; only the one that IS the join step
      // itself gets the accumulated arrivals as `previous` — any other
      // step named alongside it is an arbitrary manual choice unrelated to
      // this join and starts with no prior context.
      if (opts.nextStepIds !== null) {
        for (const id of opts.nextStepIds) {
          if (!graph.steps.some((s) => s.id === id)) return { error: `unknown step id "${id}"`, status: 400 as const };
        }
      }
      // An Advance resumes a stopped run (see `resumeFromStop`).
      await resumeFromStop(run);
      const arrivals = run.joins[joinStepId]?.arrivals ?? [];
      delete run.joins[joinStepId];
      run.blocked = run.blocked.filter((b) => !(b.stepId === joinStepId && b.kind === "join-incomplete"));

      const joinTargets = opts.nextStepIds === null ? [] : [...new Set(opts.nextStepIds)];
      for (const nid of joinTargets) {
        const targetStep = graph.steps.find((s) => s.id === nid);
        if (!targetStep) continue;
        const previous = nid === joinStepId
          ? arrivals.map(joinArrivalToPrevious)
          : [];
        // Minor 14/15: `launchTarget` catches a per-target throw into a
        // retryable block instead of aborting the rest of the batch;
        // `parentRow` was already freshly refreshed once, above, for this
        // whole call — skip `launchStep`'s own redundant per-call refresh.
        await launchTarget(parentRow, run, targetStep, previous, {
          batchSiblingStepIds: joinTargets,
          skipWorktreeRefresh: true,
        });
      }

      await startJoinsLeftWaiting(run, (step, previous) => launchTarget(parentRow, run, step, previous, { skipWorktreeRefresh: true }));
      checkJoinIncomplete(run);
      await persist(parentId, run);
      return { task: (await tasks.get(parentId))! };
    }

    if (!targetTaskId) return { error: "nothing to advance", status: 409 as const };
    const activeEntry = run.active.find((a) => a.taskId === targetTaskId);
    if (!activeEntry) return { error: "no active execution for that task", status: 400 as const };

    // M4: refuse to hand-pick a next step for a turn that's still actually
    // in flight — `isAnyRunOfTaskLive`, not the (laggier) task column; a
    // displaced run still writing into the shared worktree counts too.
    if (await isAnyRunOfTaskLive(targetTaskId)) {
      return { error: "step is still running — stop it before advancing", status: 409 as const };
    }
    // The send is outside this lock and has no run yet: advancing now would
    // let it restart the step that was just left behind.
    if (deliveriesInFlight.has(targetTaskId)) {
      return { error: RESULTS_SENDING_ERROR, status: 409 as const };
    }

    if (opts.nextStepIds !== null) {
      for (const id of opts.nextStepIds) {
        if (!graph.steps.some((s) => s.id === id)) return { error: `unknown step id "${id}"`, status: 400 as const };
      }
    }
    const nextStepIds = opts.nextStepIds === null ? [] : [...new Set(opts.nextStepIds)];

    // m13: a manual-advance handoff goes through the SAME normalize/cap
    // pipeline a parsed one does (`normalizeHandoff`); `next` defaults to
    // the target step's NAME, or the names of several (matching what
    // `resolveNextSteps` itself matches against), not its id — an explicit `opts.handoff.next` still
    // wins when given.
    const nextNames = nextStepIds.map((id) => stepNameById(graph, id));
    const handoffInput: Record<string, unknown> = { reason: "manually advanced", ...opts.handoff };
    if (!(typeof handoffInput.next === "string" && handoffInput.next.trim().length > 0)) {
      handoffInput.next = nextNames.length > 1 ? nextNames : nextNames[0] ?? null;
    }
    const handoff = normalizeHandoff(handoffInput);

    // An Advance resumes a stopped run (see `resumeFromStop`); the target
    // execution itself is resolved right here.
    await resumeFromStop(run, new Set([targetTaskId]));
    const historyEntry = run.history.find((h) => h.taskId === targetTaskId && h.seq === activeEntry.seq);
    clearStepTimers(targetTaskId);
    await cancelHelpersOf(parentId, run, targetTaskId, "the step was advanced past");
    await releasePipelineMcp(targetTaskId);
    run.active = run.active.filter((a) => a.taskId !== targetTaskId);
    removeBlockedFor(run, targetTaskId);
    if (historyEntry) {
      historyEntry.endedAt = Date.now();
      historyEntry.outcome = "advanced-manually";
      historyEntry.handoff = handoff;
      historyEntry.nextStepIds = nextStepIds;
      // D8: a manual Advance supplies its own handoff — no run did.
      historyEntry.handoffRunId = null;
      historyEntry.handoffFromOtherRun = false;
    }
    await pipelineUpdateColumn(targetTaskId, (await tasks.get(targetTaskId))?.runId ?? null, "done");

    // m9: every target launched in THIS batch counts as a parallel sibling
    // of every other one — computed up front so the first step launched
    // sees the last one too, not just whichever already landed in
    // `run.active` by the time its own turn in the loop comes up.
    for (const nid of nextStepIds) {
      const targetStep = graph.steps.find((s) => s.id === nid);
      if (!targetStep) continue;
      if (targetStep.join === "all") {
        const entry = { fromStepId: activeEntry.stepId, seq: activeEntry.seq, handoff };
        const waiting = run.joins[nid]?.arrivals ?? [];
        let arrivals = arriveAtJoin(run, graph, nid, entry);
        // Sent past the join's sources: it starts now, with what has come to
        // it. Left behind, that would start it a second time.
        if (arrivals && run.joins[nid]) {
          arrivals = addJoinArrival(waiting, entry);
          delete run.joins[nid];
        }
        if (arrivals) {
          await launchTarget(
            parentRow,
            run,
            targetStep,
            arrivals.map(joinArrivalToPrevious),
            { batchSiblingStepIds: nextStepIds, skipWorktreeRefresh: true },
          );
        }
      } else {
        await launchTarget(
          parentRow,
          run,
          targetStep,
          [{ stepId: activeEntry.stepId, seq: activeEntry.seq, handoff }],
          { batchSiblingStepIds: nextStepIds, skipWorktreeRefresh: true },
        );
      }
    }

    await startJoinsLeftWaiting(run, (step, previous) => launchTarget(parentRow, run, step, previous, { skipWorktreeRefresh: true }));
    checkJoinIncomplete(run);
    await persist(parentId, run);
    return { task: (await tasks.get(parentId))! };
  });
}

/** What a finished execution handed on: a review hands on what it reviewed. */
function handedOn(run: PipelineRunState, last: PipelineRunState["history"][number]): Handoff | null {
  if (!last.human) return last.handoff;
  const reviewed = run.history.findLast((h) => h.seq < last.seq && h.nextStepIds?.includes(last.stepId));
  return reviewed ? handedOn(run, reviewed) : null;
}

/**
 * The arrivals a sent-back run still needs at its joins. A `join: "all"` step
 * after `fromStepId` waits for every incoming source, but a source outside the
 * part that runs again never arrives, so its last finished result is carried
 * over from the round before. A source that never finished is left out: the
 * join then blocks as incomplete, which is true. So is one that the last pick
 * of a `"choose-some"` step left out, for which the join doesn't wait.
 */
function carriedJoins(run: PipelineRunState, graph: PipelineGraph, fromStepId: string): PipelineRunState["joins"] {
  const next = reachableStepIds(graph, fromStepId);
  const joins: PipelineRunState["joins"] = {};
  for (const step of graph.steps) {
    if (step.id === fromStepId || step.join !== "all" || !next.has(step.id)) continue;
    // What only comes round again after the join can't arrive before it.
    const again = reachableStepIds(graph, fromStepId, step.id);
    const arrivals: PipelineJoinArrival[] = [];
    for (const source of joinSources(graph, step.id)) {
      if (again.has(source) || wasLeftOut(run, graph, source, step.id)) continue;
      const last = run.history.findLast(
        (h) => h.stepId === source && (h.outcome === "succeeded" || h.outcome === "advanced-manually"),
      );
      if (!last) continue;
      const { human } = last;
      arrivals.push({
        fromStepId: source, seq: last.seq, handoff: handedOn(run, last), carried: true,
        ...(human?.comment ? { comment: human.comment, ...(human.by ? { commentBy: human.by } : {}) } : {}),
      });
    }
    if (arrivals.length > 0) joins[step.id] = { arrivals };
  }
  return joins;
}

/**
 * Run a FINISHED pipeline again from one of its steps, with a message saying
 * what to change. The run goes on in the same worktree with the same frozen
 * snapshot, and its history is kept: the step gets a new execution that reads
 * the last handoff and the message, and the run follows its edges from there.
 * Unlike Restart, nothing finished is discarded.
 *
 * Only for a `done` run: a blocked or stopped one has Retry and Advance, and
 * one waiting for a human step has that step's Accept and Return. The step cap
 * counts from here again, because it guards against a loop and a person or an
 * orchestrator asked for this round.
 */
export async function sendBackPipeline(
  parentId: string,
  input: { stepId: string; message: string; by: PipelineSendBack["by"] },
): Promise<{ task: Task } | { error: string; status: 400 | 404 | 409 }> {
  return runExclusive(parentId, async () => {
    if (launchesFrozen()) return { error: LAUNCHES_FROZEN_REASON, status: 409 as const };
    const parent = await tasks.get(parentId);
    if (!parent || !parent.pipelineId) return { error: "not a pipeline task", status: 404 as const };
    if (tombstonedPipelineParents.has(parentId)) {
      return { error: "pipeline task no longer exists", status: 404 as const };
    }
    if (parent.archivedAt != null) {
      return { error: "pipeline task is archived — unarchive it first", status: 409 as const };
    }
    const run = parent.pipelineRun;
    if (!run?.snapshot) return { error: "pipeline has never run", status: 409 as const };
    if (run.status !== "done") return { error: "pipeline has not finished", status: 409 as const };

    const graph = run.snapshot.graph;
    const step = graph.steps.find((s) => s.id === input.stepId);
    if (!step) return { error: `unknown step id "${input.stepId}"`, status: 400 as const };
    if (isHumanStep(step)) return { error: "a human step can't be sent work", status: 400 as const };
    const message = normalizeHumanComment(input.message);
    if ("error" in message) return { error: message.error, status: 400 as const };
    if (!message.value) return { error: "say what the step should change", status: 400 as const };

    // A finished step's session still answers follow-ups, and one of those may
    // be writing in the worktree this round is about to use.
    for (const child of await tasks.stepsForParent(parentId)) {
      if (child.archivedAt == null && await isAnyRunOfTaskLive(child.id)) {
        return { error: `${hiddenTaskNoun(child)} "${child.title}" is still running — wait or stop it first`, status: 409 as const };
      }
    }

    const refreshed = await refreshParentWorktree(parent, run);
    if ("error" in refreshed) return { error: refreshed.error, status: 409 as const };

    const last = run.history.findLast((h) => h.handoff !== null);
    run.joins = carriedJoins(run, graph, step.id);
    run.stepCount = 0;
    run.capExtensions = undefined;
    await launchTarget(
      refreshed.parent,
      run,
      step,
      last ? [{ stepId: last.stepId, seq: last.seq, handoff: last.handoff }] : [],
      { sendBack: { message: message.value, by: input.by }, skipWorktreeRefresh: true },
    );
    await persist(parentId, run);
    return { task: (await tasks.get(parentId))! };
  });
}

/**
 * Retry every currently-blocked (or, for a stopped run, every non-live)
 * active execution — or just `opts.taskId`'s, when given — plus (when no
 * specific `opts.taskId` was given) every run-level pending block (M2).
 * 409 unless the run is `blocked`/`cancelled`, or the parent is archived.
 */
export async function retryPipelineStep(
  parentId: string,
  opts?: { taskId?: string },
): Promise<{ task: Task } | { error: string; status: 400 | 404 | 409 }> {
  return runExclusive(parentId, async () => {
    if (launchesFrozen()) return { error: LAUNCHES_FROZEN_REASON, status: 409 as const };
    const parent = await tasks.get(parentId);
    if (!parent || !parent.pipelineId) return { error: "not a pipeline task", status: 404 as const };
    if (!parent.pipelineRun) return { error: "pipeline has never run", status: 409 as const };
    const run = parent.pipelineRun;
    if (run.status !== "blocked" && run.status !== "cancelled") {
      return { error: "pipeline is not blocked or cancelled", status: 409 as const };
    }
    const result = await performPipelineRetry(parent, run, opts?.taskId);
    if ("error" in result) return { error: result.error, status: 409 as const };
    return { task: (await tasks.get(parentId))! };
  });
}

/**
 * Stop every currently-running active execution (D9: "Stop on the parent
 * cancels every active execution and returns the parent to ready … active
 * set kept so Run retries them"). Also stops an execution the runner itself
 * is still deciding with no run of it live — a release grace, a wait or busy
 * recheck, a reminder mid-send, a Resume Return's send mid-flight
 * ({@link hasPendingStepDecision}): its timers are cancelled and it is
 * recorded `cancelled`, so Retry re-runs it. 409 when there is nothing of
 * either kind (M5 — `isAnyRunOfTaskLive`, not `column`).
 *
 * Records `run.stopRequestedAt` BEFORE cancelling anything, so every settle
 * the cancels set off — and every re-settle a timer or a displaced run would
 * otherwise trigger later — sees the stop.
 */
export async function cancelPipelineRun(parentId: string): Promise<{ task: Task } | { error: string; status: 404 | 409 }> {
  return runExclusive(parentId, async () => {
    const parent = await tasks.get(parentId);
    if (!parent || !parent.pipelineId) return { error: "not a pipeline task", status: 404 as const };
    if (!parent.pipelineRun) return { error: "pipeline has never run", status: 409 as const };
    const run = parent.pipelineRun;

    // Any live run of a step counts, a displaced one included: while the
    // runner waits on it (D5) the pipeline is running, and Stop must stop it.
    // One liveness read (and, for an idle one, one retry read) per active
    // execution; a pipeline has a handful.
    const runningTargets: PipelineActiveStep[] = [];
    const decidingTargets: PipelineActiveStep[] = [];
    for (const a of run.active) {
      if (await isAnyRunOfTaskLive(a.taskId)) runningTargets.push(a);
      else if (
        hasPendingStepDecision(a.taskId)
        || isWaitingOnHelpers(run, a)
        // A failed step keeps its helpers, paused ones included, until a Stop.
        || executionHasRunningHelpers(run, a)
        || await mayContinueOnHarnessStack(a.taskId)
      ) decidingTargets.push(a);
    }
    // A pending human gate is something to stop too: there is no live work,
    // but the run is parked in Review waiting for the owner.
    const gates = run.humanSteps ?? [];
    if (
      runningTargets.length === 0 && decidingTargets.length === 0 && gates.length === 0
      && (await liveHelperTasks(parentId)).length === 0
    ) {
      return { error: "pipeline is not running", status: 409 as const };
    }

    run.stopRequestedAt = Date.now();
    // Stop wins over a gate: dismiss every pending gate, record its history
    // entry cancelled, and drop any blocked siblings so the run reads
    // `cancelled` and the card moves to Ready (the owner's Stop decision —
    // see the plan's §8 inference).
    if (gates.length > 0) {
      const gateSeqs = new Set(gates.map((g) => g.seq));
      run.humanSteps = [];
      for (const h of run.history) {
        if (h.taskId !== null || !gateSeqs.has(h.seq)) continue;
        h.endedAt = Date.now();
        h.outcome = "cancelled";
      }
      run.blocked = [];
    }
    for (const a of run.active) {
      // The run this Stop applies to, per execution: a `running` event for
      // that same run later (its row before the kill lands, a parked card
      // pulled back) is not a new turn — see `isTurnSinceStop`.
      const historyEntry = run.history.find((h) => h.taskId === a.taskId && h.seq === a.seq);
      if (historyEntry) historyEntry.stoppedRunId = (await tasks.get(a.taskId))?.runId ?? null;
    }
    await persist(parentId, run);
    // Every helper goes with the run, its round closed: nothing is delivered
    // to a stopped step.
    await cancelHelpersOf(parentId, run, undefined, "the pipeline run was stopped");
    for (const a of run.active) {
      clearStepTimers(a.taskId);
      await releasePipelineMcp(a.taskId);
      // A step that is neither live nor deciding can still have work queued
      // on its behalf: an fx step whose run paused on a provider limit holds
      // a pending auto-resume timer. Nothing may run on a stopped run's
      // behalf, so drop it (a no-op for every other step).
      await cancelFxAutoResume(a.taskId, "stopped");
      // Same for a harness-stack retry: nothing may spawn on a stopped run's
      // behalf. `cancelLiveRunOfTask` above already stops an in-flight retry
      // spawn; this clears the armed timer and the exhausted state.
      await cancelHarnessRetryForTask(a.taskId);
    }
    for (const a of decidingTargets) {
      const historyEntry = run.history.find((h) => h.taskId === a.taskId && h.seq === a.seq);
      if (!historyEntry || historyEntry.outcome !== null) continue;
      // The grace and the busy backstop clear `responseKind` while they
      // wait; keep what the step's last turn actually answered.
      if (historyEntry.responseKind == null) {
        const currentRunId = (await tasks.get(a.taskId))?.runId;
        if (currentRunId && (await runs.get(currentRunId))?.status === "succeeded") {
          historyEntry.responseKind = (await classifyRunResponse(a.taskId, currentRunId, new Map())).kind;
        }
      }
      historyEntry.endedAt = Date.now();
      historyEntry.outcome = "cancelled";
    }

    for (const t of runningTargets) await cancelLiveRunOfTask(t.taskId);

    await finalizeCancelled(parentId, run);
    return { task: (await tasks.get(parentId))! };
  });
}

// ---------------------------------------------------------------------------
// Human gate decision (POST /tasks/:id/pipeline/review)
// ---------------------------------------------------------------------------

/** Normalize a human comment: `\r\n`/`\r` → `\n`, reject other C0 controls
 *  and DEL, trim, and cap at `PIPELINE_LIMITS.handoffField`. `null`/absent
 *  and a whitespace-only value both read as "no comment". */
function normalizeHumanComment(raw: unknown): { value: string | null } | { error: string } {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== "string") return { error: "comment must be a string" };
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (PIPELINE_CONTROL_CHAR_RE.test(normalized.replace(/[\n\t]/g, ""))) {
    return { error: "comment must not contain control characters" };
  }
  const trimmed = normalized.trim();
  if (trimmed.length === 0) return { value: null };
  if (trimmed.length > PIPELINE_LIMITS.handoffField) {
    return { error: `comment exceeds ${PIPELINE_LIMITS.handoffField} characters` };
  }
  return { value: trimmed };
}

/**
 * What the locked half of {@link reviewHumanStep} hands back when a Resume
 * Return needs its `sendInput` delivered outside the per-parent lock (L-R7):
 * the re-arm record is already persisted, so the settle cannot miss it.
 */
interface ResumeDispatch {
  parentId: string;
  taskId: string;
  runId: string;
  message: string;
  seq: number;
  gate: NonNullable<PipelineRunState["humanSteps"]>[number];
}

type ReviewHumanStepResult =
  | { task: Task }
  | { error: string; status: 400 | 404 | 409 }
  | { resume: ResumeDispatch };

/**
 * Step task id → how many Resume Return sends for it are mid-flight outside
 * the per-parent lock. The re-armed `active` entry is neither live nor a
 * timer, so without this marker `cancelPipelineRun` would read the run as
 * "not running" and 409 while the card plainly shows Running and offers
 * Stop. While a send is in flight this makes the entry a
 * {@link hasPendingStepDecision} decision, so Stop wins: the cancel marks the
 * execution cancelled, and the post-send confirm (or the refused-send
 * rollback) re-acquires the lock, sees `stopRequestedAt`, and cancels the
 * turn the send just started. A count (not a set) because two gates could
 * theoretically address the same source task and must not clear each other's
 * marker.
 */
const reviewResumeSendsInFlight = new Map<string, number>();

function beginReviewResumeSend(taskId: string): void {
  reviewResumeSendsInFlight.set(taskId, (reviewResumeSendsInFlight.get(taskId) ?? 0) + 1);
}

function endReviewResumeSend(taskId: string): void {
  const remaining = (reviewResumeSendsInFlight.get(taskId) ?? 0) - 1;
  if (remaining > 0) reviewResumeSendsInFlight.set(taskId, remaining);
  else reviewResumeSendsInFlight.delete(taskId);
}

/** Test seam (`__forTest.setReviewResumeSend`): stubs the Resume Return's
 *  out-of-lock `sendInput`, so a test can hold the send open and observe the
 *  lock staying free (and a Stop winning) while it is in flight. */
let reviewResumeSend: typeof sendInput | null = null;

/**
 * Decide a pending human gate — the one mutator behind
 * `POST /tasks/:id/pipeline/review`. Under the per-parent lock it removes the
 * gate and records the decision in the same critical section (so a second
 * submit finds no gate → 409), then either launches the accepted targets
 * through the ordinary resolve/join machinery or re-runs the gate's sole
 * incoming source (fresh, or resumed on its existing task). Every path that
 * surfaces a run id (a fresh start, a retry) can never reach a human gate, so
 * the route's returned shape is unchanged.
 *
 * A Resume Return's `sendInput` is the one send deliberately made OUTSIDE the
 * lock (L-R7, same rationale as `deliverHandoffReminder`): the re-arm record
 * is persisted first, the lock is released, and a refused send re-acquires it
 * to roll the re-arm back and restore the gate. The re-armed execution is
 * marked as a pending runner decision for the duration of the send, so a Stop
 * still wins while no run of it is live yet.
 * Holding the lock across a
 * claude paste / one-shot spawn would stall every other settle and route
 * mutation for the same parent for seconds.
 */
export async function reviewHumanStep(
  parentId: string,
  input: {
    stepId: string;
    seq: number;
    decision: "accept" | "return";
    comment?: string | null;
    nextStepIds?: string[];
    mode?: "fresh" | "resume";
    /** The orchestrator of the project decides, and not the user. */
    by?: "orchestrator";
  },
): Promise<{ task: Task } | { error: string; status: 400 | 404 | 409 }> {
  const by = input.by ? { by: input.by } : {};
  const outcome = await runExclusive(parentId, async (): Promise<ReviewHumanStepResult> => {
    if (launchesFrozen()) return { error: LAUNCHES_FROZEN_REASON, status: 409 as const };
    const parent = await tasks.get(parentId);
    if (!parent || !parent.pipelineId) return { error: "not a pipeline task", status: 404 as const };
    if (tombstonedPipelineParents.has(parentId)) {
      return { error: "pipeline task no longer exists", status: 404 as const };
    }
    if (parent.archivedAt != null) {
      return { error: "pipeline task is archived — unarchive it first", status: 409 as const };
    }
    if (!parent.pipelineRun || !parent.pipelineRun.snapshot) {
      return { error: "pipeline has never run", status: 409 as const };
    }
    const run = parent.pipelineRun;
    const graph = run.snapshot!.graph;

    const gate = (run.humanSteps ?? []).find((g) => g.stepId === input.stepId && g.seq === input.seq);
    if (!gate) {
      const decided = run.history.some(
        (h) => h.taskId === null && h.stepId === input.stepId && h.seq === input.seq && h.human != null,
      );
      return {
        error: decided ? "this review was already decided" : "no pending review for that step",
        status: 409 as const,
      };
    }
    const step = graph.steps.find((s) => s.id === input.stepId);
    if (!step) return { error: "no pending review for that step", status: 409 as const };

    if (input.decision !== "accept" && input.decision !== "return") {
      return { error: "decision must be \"accept\" or \"return\"", status: 400 as const };
    }
    const commentResult = normalizeHumanComment(input.comment);
    if ("error" in commentResult) return { error: commentResult.error, status: 400 as const };
    const comment = commentResult.value;

    if (input.decision === "return") {
      if (!comment) return { error: "a return needs a comment explaining what to change", status: 400 as const };
      if (input.nextStepIds !== undefined) {
        return { error: "nextStepIds is only valid for accept", status: 400 as const };
      }
    } else {
      if (input.mode !== undefined) return { error: "mode is only valid for return", status: 400 as const };
    }
    if (input.mode !== undefined && input.mode !== "fresh" && input.mode !== "resume") {
      return { error: "mode must be \"fresh\" or \"resume\"", status: 400 as const };
    }

    // Accept target resolution — the graph's own transition rules. A
    // supplied `nextStepIds` may only narrow a `choose` or `choose-some` gate
    // with several outgoing edges; on a single-edge or `all` gate it cannot be honored, so
    // reject it rather than silently launching every outgoing step (S3).
    const outgoing = outgoingSteps(graph, step.id);
    if (input.nextStepIds !== undefined && !(step.transition !== "all" && outgoing.length > 1)) {
      return {
        error: "nextStepIds is only valid for a gate with several outgoing choices",
        status: 400 as const,
      };
    }
    let targetIds: string[] = [];
    if (input.decision === "accept") {
      if (outgoing.length === 0) {
        targetIds = [];
      } else if (step.transition === "all") {
        targetIds = [...new Set(outgoing.map((o) => o.step.id))];
      } else if (outgoing.length === 1) {
        targetIds = [outgoing[0]!.step.id];
      } else {
        if (!input.nextStepIds || input.nextStepIds.length === 0) {
          return { error: "choose which step comes next", status: 400 as const };
        }
        const allowed = new Set(outgoing.map((o) => o.step.id));
        for (const id of input.nextStepIds) {
          if (!allowed.has(id)) return { error: `step "${id}" isn't an outgoing target of this gate`, status: 400 as const };
        }
        targetIds = [...new Set(input.nextStepIds)];
      }
    }

    // The return target is the gate's sole incoming source — the arrival it
    // was entered with (a manual Advance records the step it came from).
    const sourceArrival = gate.arrivals[0];
    const targetStep = input.decision === "return"
      ? graph.steps.find((s) => s.id === sourceArrival?.fromStepId)
      : null;
    if (input.decision === "return" && (!sourceArrival || !targetStep)) {
      return { error: "can't tell which step to return to", status: 409 as const };
    }

    // Re-read the parent fresh — an archive may have raced this decision.
    const parentRow = (await tasks.get(parentId)) ?? parent;
    if (parentRow.archivedAt != null) {
      return { error: "pipeline task is archived — unarchive it first", status: 409 as const };
    }

    // Remove the gate and record the decision in the same critical section:
    // a second submit of this seq finds no gate and 409s.
    run.humanSteps = (run.humanSteps ?? []).filter((g) => g !== gate);
    const humanRecord = run.history.find(
      (h) => h.taskId === null && h.stepId === step.id && h.seq === gate.seq,
    );
    const decidedAt = Date.now();

    if (input.decision === "accept") {
      if (humanRecord) {
        humanRecord.endedAt = decidedAt;
        humanRecord.outcome = "succeeded";
        humanRecord.nextStepIds = targetIds;
        humanRecord.human = { decision: "accept", comment, ...by };
      }
      if (targetIds.length > 0) {
        const refreshed = await refreshParentWorktree(parentRow, run);
        if ("error" in refreshed) return { error: refreshed.error, status: 409 as const };
        const batchParent = refreshed.parent;
        const previous: PreviousArrival[] = gate.arrivals.map((a) => ({
          ...joinArrivalToPrevious(a),
          ...(comment ? { comment, ...(input.by ? { commentBy: input.by } : {}) } : {}),
        }));
        for (const nid of targetIds) {
          const target = graph.steps.find((s) => s.id === nid);
          if (!target) continue;
          if (target.join === "all") {
            // The join is waiting for the GATE as an incoming source, so the
            // arrival must be keyed by the gate's own step id — the gate's
            // incoming arrival belongs to the source step it reviewed and
            // would never satisfy the join. Carry the reviewed
            // handoff forward on the gate's arrival so the join target still
            // sees what the owner just reviewed.
            const gateArrival: PipelineJoinArrival = {
              fromStepId: step.id,
              seq: gate.seq,
              handoff: gate.arrivals[gate.arrivals.length - 1]?.handoff ?? null,
              ...(comment ? { comment, ...(input.by ? { commentBy: input.by } : {}) } : {}),
            };
            const arrivals = arriveAtJoin(run, graph, nid, gateArrival);
            if (arrivals) {
              await launchTarget(
                batchParent,
                run,
                target,
                arrivals.map(joinArrivalToPrevious),
                { batchSiblingStepIds: targetIds, skipWorktreeRefresh: true },
              );
            }
          } else {
            await launchTarget(batchParent, run, target, previous, {
              batchSiblingStepIds: targetIds,
              skipWorktreeRefresh: true,
            });
          }
        }
      }
      await startJoinsLeftWaiting(run, (join, previous) => launchTarget(parentRow, run, join, previous));
      checkJoinIncomplete(run);
      await persist(parentId, run);
      return { task: (await tasks.get(parentId))! };
    }

    // Return.
    const mode = input.mode ?? "fresh";
    const returnTarget = targetStep!;
    const returnComment = comment;
    if (returnComment === null) {
      return { error: "a return needs a comment explaining what to change", status: 400 as const };
    }
    if (humanRecord) {
      humanRecord.endedAt = decidedAt;
      humanRecord.outcome = "returned";
      humanRecord.nextStepIds = [];
      humanRecord.human = { decision: "return", comment: returnComment, mode, returnToStepId: returnTarget.id, ...by };
    }

    if (mode === "fresh") {
      await launchTarget(parentRow, run, returnTarget, [], {
        returnToStepId: step.id,
        returned: true,
        humanFeedback: returnComment,
        ...(input.by ? { feedbackBy: input.by } : {}),
      });
      checkJoinIncomplete(run);
      await persist(parentId, run);
      return { task: (await tasks.get(parentId))! };
    }

    // Resume: re-arm the previous step's settled execution as a new turn on
    // its existing task. The record is created under the lock BEFORE the
    // send, so the settle cannot miss it.
    const previousRecord = run.history.find(
      (h) => h.taskId !== null && h.stepId === returnTarget.id && h.seq === sourceArrival!.seq,
    );
    const previousTaskId = previousRecord?.taskId ?? null;
    if (!previousTaskId) {
      return { error: "resume is unavailable for this step — run it fresh instead", status: 409 as const };
    }
    if (await isAnyRunOfTaskLive(previousTaskId)) {
      return { error: "the previous step is still running — wait, or run it fresh", status: 409 as const };
    }
    // Two gates can name the same source step (a fan-out to two gates), and a
    // resume send runs outside the lock: without this, both would re-arm the
    // same task and race two sends at it.
    if (reviewResumeSendsInFlight.has(previousTaskId)) {
      return { error: "the previous step is already resuming — wait", status: 409 as const };
    }
    const previousTask = (await tasks.get(previousTaskId));
    if (!previousTask) {
      return { error: "resume is unavailable for this step — run it fresh instead", status: 409 as const };
    }
    const currentRunId = previousTask.runId ?? (await runs.listForTask(previousTaskId))[0]?.id ?? null;
    if (!currentRunId) {
      return { error: "resume is unavailable for this step — run it fresh instead", status: 409 as const };
    }

    const seq = nextRunSeq(run);
    run.seqCounter = seq;
    const startedAt = Date.now();
    run.active.push({ stepId: returnTarget.id, taskId: previousTaskId, seq });
    run.history.push({
      seq,
      stepId: returnTarget.id,
      taskId: previousTaskId,
      startedAt,
      endedAt: null,
      outcome: null,
      handoff: null,
      nextStepIds: [],
      returnToStepId: step.id,
    });
    await persist(parentId, run);

    const message = composeReviewReturnMessage({
      stepName: returnTarget.name,
      comment: returnComment,
      outgoing: outgoingSteps(graph, returnTarget.id).map((o) => ({ name: o.step.name, label: o.edge.label })),
      transition: returnTarget.transition,
    });
    // L-R7: deliver the send OUTSIDE the per-parent lock. The re-arm record
    // is already persisted above, so the settle has something to land on.
    // Mark the send in flight under the lock: until it returns, the re-armed
    // entry is neither live nor a timer, and Stop must still be able to win
    // (`hasPendingStepDecision`).
    beginReviewResumeSend(previousTaskId);
    return {
      resume: {
        parentId,
        taskId: previousTaskId,
        runId: currentRunId,
        message,
        seq,
        gate,
      },
    };
  });

  if (!("resume" in outcome)) return outcome;

  const { parentId: lockedId, taskId, runId, message, seq, gate } = outcome.resume;
  let sent: { delivered: boolean; reason?: string; runId?: string };
  try {
    sent = await (reviewResumeSend ?? sendInput)(runId, message, { onlyIfIdle: true });
  } catch (err) {
    sent = { delivered: false, reason: err instanceof Error ? err.message : String(err) };
  }
  try {
    if (sent.delivered) {
      // Confirm under the lock: a Stop that raced the send owns the run now.
      // Cancel the turn this send just started and report the stop rather than
      // reviving a cancelled run.
      return await runExclusive(lockedId, async () => {
        const task = (await tasks.get(lockedId));
        if (!task) return { error: "pipeline task no longer exists", status: 404 as const };
        const run = task.pipelineRun;
        if (run && (run.stopRequestedAt != null || run.status === "cancelled")) {
          // This turn is the runner's own resume, not a user turn: name it as
          // the run the Stop applied to, so a late `running` event can never
          // read it as "the user resumed the stopped step" (isTurnSinceStop).
          const execution = run.history.find((h) => h.taskId === taskId && h.seq === seq);
          if (execution && sent.runId) {
            execution.stoppedRunId = sent.runId;
            await persist(lockedId, run);
          }
          await cancelLiveRunOfTask(taskId).catch(() => {});
          return { error: "the pipeline run was stopped while the review was resuming", status: 409 as const };
        }
        return { task };
      });
    }

    // A refused send rolls the re-arm back so the gate stays pending. Re-acquire
    // the lock and only undo the record if it is still ours: a Stop, a settle or
    // another decision that raced the send owns the run now and must win.
    await runExclusive(lockedId, async () => {
      const run = (await tasks.get(lockedId))?.pipelineRun;
      if (!run || run.stopRequestedAt != null || run.status === "cancelled") return;
      if (!run.active.some((a) => a.taskId === taskId && a.seq === seq)) return;
      const record = run.history.find((h) => h.taskId === taskId && h.seq === seq);
      if (record && record.outcome !== null) return;
      run.active = run.active.filter((a) => !(a.taskId === taskId && a.seq === seq));
      run.history = run.history.filter((h) => !(h.taskId === taskId && h.seq === seq));
      if (!(run.humanSteps ?? []).some((g) => g.stepId === gate.stepId && g.seq === gate.seq)) {
        run.humanSteps = [...(run.humanSteps ?? []), gate].sort((a, b) => a.seq - b.seq);
      }
      const humanRecord = run.history.find(
        (h) => h.taskId === null && h.stepId === gate.stepId && h.seq === gate.seq,
      );
      if (humanRecord) {
        humanRecord.endedAt = null;
        humanRecord.outcome = null;
        humanRecord.human = null;
        humanRecord.nextStepIds = [];
      }
      await persist(lockedId, run);
    });
    return {
      error: `couldn't resume the previous step: ${sent.reason ?? "the agent refused the message"}`,
      status: 409 as const,
    };
  } finally {
    // The send is over: the re-armed entry is live now (delivered), gone
    // (rolled back), or the run was stopped. Either way Stop no longer needs
    // the marker to see it.
    endReviewResumeSend(taskId);
  }
}

// ---------------------------------------------------------------------------
// Cascades (orchestrator.ts's deleteTask/archiveTask call into these)
// ---------------------------------------------------------------------------

/** Delete every step task of pipeline task `parentId`, then remove its
 *  `pipeline-runs` directory (handoff JSON files). Best-effort per step —
 *  `deleteTask` itself already swallows teardown errors internally.
 *  Tombstones `parentId` FIRST (M7) so any launch still in flight (racing
 *  in via the same `withPipelineLock`-serialized chain, or — belt-and-braces
 *  — landing outside it) bails instead of inserting a step behind this
 *  cascade's back. */
export async function cascadePipelineDelete(parentId: string): Promise<void> {
  tombstonedPipelineParents.add(parentId);
  try {
    // Every step row — archived ones included (`(await tasks.list())` carries
    // archived rows; don't depend on `stepsForParent`'s own filtering, which
    // may exclude them — a restart archives the replaced run's steps, M-R8).
    for (const step of (await tasks.list())) {
      if (step.pipelineParentId !== parentId) continue;
      clearStepTimers(step.id);
      await deleteTask(step.id, { fromPipeline: true });
    }
  } catch (err) {
    // M-R7: the parent row still exists — a tombstone left behind here would
    // make it permanently un-runnable ("pipeline task no longer exists")
    // while its card is still on the board. Undo it and let the caller's
    // own throw surface; the user can simply retry the delete.
    tombstonedPipelineParents.delete(parentId);
    throw err;
  }
  try {
    rmSync(pipelineRunsDir(parentId), { recursive: true, force: true });
  } catch (e) {
    console.warn(`[agetor] failed to remove pipeline run dir for ${parentId}:`, e);
  }
}

/** Archive every not-yet-archived step task of pipeline task `parentId`.
 *  Best-effort — a step that refuses to archive (logged) doesn't block the
 *  rest, or the parent's own subsequent archive. */
export async function cascadePipelineArchive(parentId: string): Promise<void> {
  const run = (await tasks.get(parentId))?.pipelineRun;
  if (run && run.history.some((h) => h.delegations?.length)) {
    // A step waiting on helpers has no run of its own to stop below, and
    // nothing will resume it once its round is closed: record it stopped, so
    // an unarchived pipeline reads cancelled and offers Retry.
    for (const a of run.active) {
      if (!isWaitingOnHelpers(run, a) || await isAnyRunOfTaskLive(a.taskId)) continue;
      const historyEntry = run.history.find((h) => h.taskId === a.taskId && h.seq === a.seq)!;
      historyEntry.stoppedAt = Date.now();
      historyEntry.stoppedRunId = (await tasks.get(a.taskId))?.runId ?? null;
      historyEntry.endedAt = Date.now();
      historyEntry.outcome = "cancelled";
    }
    await cancelHelpersOf(parentId, run, undefined, "the pipeline task was archived");
    await persist(parentId, run);
  }
  for (const step of (await tasks.stepsForParent(parentId))) {
    clearStepTimers(step.id);
    if (step.archivedAt != null) continue;
    const result = await archiveTask(step.id, { force: true, stopRun: true, fromPipeline: true });
    if ("error" in result) {
      console.warn(`[agetor] failed to archive pipeline ${hiddenTaskNoun(step)} ${step.id}:`, result.error);
    }
  }
}

// ---------------------------------------------------------------------------
// Settle/column event handling
// ---------------------------------------------------------------------------

/** Count of pending interactions registered against THIS settled run only,
 *  not the whole task. `countPendingForTask` would include stale/unrelated
 *  entries from an earlier run of the same step (a retry, or — in tests — a
 *  fixture registered under a synthetic runId and never cleared), which
 *  would misclassify a valid handoff as `user-ask` forever since nothing
 *  ever removes those leftovers. Scoping to `runId` means only an
 *  interaction actually raised by the run that just settled can suppress
 *  its handoff classification. */
function pendingInteractionsForRun(taskId: string, runId: string): number {
  return listPendingForTask(taskId).filter((r) => r.runId === runId).length;
}

/** Reasons `attemptHandoffReminderOrBlock` can be asked to send the one
 *  automatic reminder for — mirrors {@link PipelineStepReminder}'s own
 *  `reason` union. */
type HandoffReminderReason = "handoff-missing" | "handoff-invalid" | "handoff-next-unknown";

/** The status line appended to the step's run (and broadcast live via
 *  {@link appendRunStatusLine}) once a reminder is actually delivered — one
 *  per {@link HandoffReminderReason}. */
function reminderSentStatusLine(reason: HandoffReminderReason): string {
  switch (reason) {
    case "handoff-missing":
      return "handoff missing — sent one automatic reminder; the next reply must contain the <handoff> block";
    case "handoff-invalid":
      return "handoff invalid — sent one automatic reminder; the next reply must contain a valid <handoff> block";
    case "handoff-next-unknown":
      return "handoff next-step unclear — sent one automatic reminder; the next reply must name exactly one outgoing step";
  }
}

/** The `PipelineBlock.kind` a reminder-eligible response falls back to
 *  whenever no reminder actually goes out (never attempted, already used
 *  once, or delivery failed). `"handoff-next-unknown"` isn't itself a block
 *  kind — a `next` that didn't resolve to a real outgoing step is really a
 *  malformed/ambiguous handoff — so it maps onto `"handoff-invalid"`, the
 *  same kind `resolveNextSteps`'s ambiguous/unknown outcomes blocked with
 *  before this reminder existed (round 4, Low finding). */
function reminderBlockKind(reason: HandoffReminderReason): "handoff-missing" | "handoff-invalid" {
  return reason === "handoff-missing" ? "handoff-missing" : "handoff-invalid";
}

/**
 * A reminder the locked settle body decided to send but deliberately did
 * NOT send under the per-parent lock (L-R7): `sendInput` can hold for
 * several seconds (a claude paste awaits its outcome, bounded by a 5 s
 * race; a one-shot harness's spawn is raced against
 * `SPAWN_RESPONSE_BUDGET_MS`), and every other settle/route mutation for
 * the same parent would otherwise queue behind it. The locked body records
 * the intent in-memory (`remindersInFlight`), persists the run with the
 * execution still active and unblocked, and hands this back;
 * {@link deliverHandoffReminder} then sends OUTSIDE the lock — only into an
 * idle session (`sendInput`'s `onlyIfIdle`), after re-checking under the lock
 * that no run of the step is live and no run of the attempt window already
 * holds a handoff ({@link recheckReminder}) — and re-acquires the lock to
 * stamp the outcome: `reminder` on the history entry only when `sendInput`
 * reports `delivered: true` (the "record only delivered" contract is
 * unchanged), an ordinary block for a real send failure. A reminder that is
 * refused because the session is busy, or abandoned because a live or
 * handoff-carrying run turned up, records nothing and blocks nothing: that
 * run's own settle decides the step.
 */
interface PendingReminder {
  parentId: string;
  taskId: string;
  runId: string;
  seq: number;
  stepId: string;
  reason: HandoffReminderReason;
  detail: string;
  baseMessage: string;
  reminderText: string;
}

/** Step task id → the run id whose reminder is mid-send outside the lock.
 *  A second settle of THAT run arriving in the window — the `review`
 *  column event and the `run-status` event for one turn both reach the
 *  settle body, see `handleColumnChange` — must not classify and send
 *  again. A settle of a *different* run is classified; it must not queue a
 *  second reminder while this one is still in flight
 *  (`attemptHandoffReminderOrBlock`). Cleared by `deliverHandoffReminder`
 *  once it re-acquires the lock, or sooner when the send is abandoned
 *  ({@link releaseReminderOwnership}). */
const remindersInFlight = new Map<string, string>();

/** Test seam. Invoked once at the start of {@link deliverHandoffReminder}
 *  (then cleared) so a test can settle a successor while the reminder is
 *  queued. Production never sets it. */
let beforeReminderSend: (() => Promise<void> | void) | null = null;

/** Test seam. Invoked once between the pre-send {@link recheckReminder} and
 *  `sendInput` (then cleared), so a test can make a run live in exactly the
 *  window the idle-only send must refuse. Production never sets it. */
let beforeReminderDispatch: (() => Promise<void> | void) | null = null;

/** Test seam. Replaces `sendInput` for the reminder send, so a test can
 *  produce an outcome the fake drivers can't (an idle-only refusal while no
 *  run is live). Production never sets it. */
let reminderSend: typeof sendInput | null = null;

/** Test seam. Invoked once inside the stamp lock, before the ownership
 *  check (then cleared), so a test can make a successor the current run
 *  after `sendInput` has returned and before the reminder is recorded.
 *  Must not take the per-parent lock — the caller already holds it.
 *  Production never sets it. */
let beforeReminderStamp: (() => Promise<void> | void) | null = null;

/**
 * Decide whether the single automatic handoff-format reminder for `taskId`'s
 * just-succeeded (but not yet resolvable) execution should go out, falling
 * back to an ordinary retryable block whenever a reminder either isn't
 * warranted right now or has already been used. Runs UNDER the per-parent
 * lock and never sends itself (L-R7) — it returns a {@link PendingReminder}
 * for the caller to deliver once the lock is released, or `null` when it
 * recorded a block instead. Handles its own `checkJoinIncomplete` +
 * `persist` on every path.
 *
 * Only reached with no supplier: `settleStepRun` already looked back over
 * every settled run of the attempt window and found no valid handoff, and
 * already waited for any live run of the step (D5), so a continuation that is
 * still writing never lands here.
 *
 * Order of checks (round 4 review fixes):
 *  - Release grace (D2b/D3), `handoff-missing`/`handoff-invalid` only: the
 *    settling run was held by background agents that finished moments ago,
 *    and Claude's continuation has not been adopted yet. The execution stays
 *    active and unblocked until the grace ends ({@link releaseGraceDeadline});
 *    a timer then re-settles the step's current run. It comes BEFORE the
 *    already-reminded check so a released held step never blocks inside its
 *    grace window.
 *  - Already reminded once for this execution (`historyEntry.reminder` set,
 *    for ANY reason — one reminder max per execution) blocks immediately,
 *    ahead of every other check below: there's nothing left to attempt.
 *  - Major 1: re-reads the parent AND the step task fresh — the copies
 *    `settleStepRun` captured at the top of its turn can be stale, since
 *    an `archiveTask`/delete cascade races in through this exact same
 *    per-parent lock (`archiveTask` sets `archivedAt` on the parent row
 *    BEFORE it ever acquires the lock, per `persist`'s "m8" doc). A
 *    tombstoned/missing/archived parent, or an archived step task, must
 *    never reach `sendInput` — it falls straight to the ordinary block.
 *  - A stopped run or execution (Major 2, {@link isStopApplied}) never gets here:
 *    `settleStepRun` records the execution as stopped instead
 *    ({@link settleStoppedExecution}), so neither the grace nor the reminder
 *    can revive it.
 *  - Otherwise: hand the send back to the caller. Medium 3 — the reminder
 *    is recorded onto `historyEntry.reminder` ONLY when `sendInput` reports
 *    `delivered: true` (see `deliverHandoffReminder`); a failed
 *    send records NOTHING there, so the NEXT settle may still try once, and
 *    folds the failure reason into the ordinary block's message instead.
 */
async function attemptHandoffReminderOrBlock(input: {
  parentId: string;
  run: PipelineRunState;
  taskId: string;
  runId: string;
  activeEntry: PipelineActiveStep;
  historyEntry: PipelineStepRecord | undefined;
  graph: PipelineGraph;
  stepName: string;
  reason: HandoffReminderReason;
  detail: string;
  baseMessage: string;
}): Promise<PendingReminder | null> {
  const { parentId, run, taskId, runId, activeEntry, historyEntry, graph, stepName, reason, detail, baseMessage } = input;
  const blockKind = reminderBlockKind(reason);

  // D2b/D3: a held step released a moment ago may still be about to continue.
  // `handoff-next-unknown` never waits — a parsed handoff exists, so no
  // continuation is expected to supply a better one.
  if (reason !== "handoff-next-unknown") {
    const deadline = await releaseGraceDeadline(taskId, runId);
    if (deadline !== null && Date.now() < deadline) {
      if (historyEntry && historyEntry.outcome === null) historyEntry.responseKind = null;
      armReleaseGraceTimer(taskId, deadline);
      await persist(parentId, run);
      return null;
    }
  }

  if (historyEntry?.reminder) {
    // Already reminded once for this execution (retries don't reset it —
    // see `PipelineStepReminder`'s doc) — a second bad response blocks
    // instead of reminding again.
    upsertBlocked(run, {
      taskId,
      stepId: activeEntry.stepId,
      kind: blockKind,
      message: `still no valid handoff after one reminder — ${baseMessage}`,
    });
    checkJoinIncomplete(run);
    await persist(parentId, run);
    return null;
  }

  // Major 1: re-read fresh — see this function's doc for why the top-of-turn
  // copies can be stale.
  const parentFresh = await tasks.get(parentId);
  const parentGone = tombstonedPipelineParents.has(parentId) || !parentFresh;
  const parentArchived = !parentGone && parentFresh!.archivedAt != null;
  const stepFresh = await tasks.get(taskId);
  const stepArchived = stepFresh != null && stepFresh.archivedAt != null;

  const skipReason = parentGone
    ? "the pipeline task no longer exists"
    : parentArchived
      ? "the pipeline task is archived"
      : stepArchived
        ? "the step task is archived"
        : null;

  if (skipReason) {
    upsertBlocked(run, {
      taskId,
      stepId: activeEntry.stepId,
      kind: blockKind,
      message: `${baseMessage} (automatic reminder skipped — ${skipReason})`,
    });
    checkJoinIncomplete(run);
    await persist(parentId, run);
    return null;
  }

  // A reminder for the previous run of this same execution is already
  // mid-send. This settle is the continuation. One reminder per execution:
  // don't queue another and don't block. A real handoff never reaches
  // here — the caller advances on it. `deliverHandoffReminder` stamps the
  // in-flight send only when this run also has no handoff.
  const inFlightRunId = remindersInFlight.get(taskId);
  if (inFlightRunId && inFlightRunId !== runId) {
    await persist(parentId, run);
    return null;
  }

  const stepObj = graph.steps.find((s) => s.id === activeEntry.stepId);
  const outgoing = outgoingSteps(graph, activeEntry.stepId).map((o) => ({ name: o.step.name, label: o.edge.label }));
  const transition = stepObj?.transition ?? "choose";
  const reminderText = composeHandoffReminder({ stepName, reason, detail, outgoing, transition });

  // No block recorded — the execution stays `active`; the send itself
  // happens once the caller has released the lock (L-R7).
  remindersInFlight.set(taskId, runId);
  checkJoinIncomplete(run);
  await persist(parentId, run);
  return {
    parentId,
    taskId,
    runId,
    seq: activeEntry.seq,
    stepId: activeEntry.stepId,
    reason,
    detail,
    baseMessage,
    reminderText,
  };
}

/** Drop this queued reminder under the caller's lock. No-op when a newer
 *  send already owns `remindersInFlight`. A settle that already recorded an
 *  outcome owns `responseKind`; clearing it here would wipe a handoff that
 *  was classified while this reminder was queued. The execution is left
 *  active and unblocked, and `reminder` unset, so the run that made this
 *  reminder moot (a live turn, or one carrying the handoff) decides the
 *  step, and a later reply that still lacks a handoff can still be
 *  reminded once. */
async function releaseReminderOwnership(p: PendingReminder): Promise<void> {
  if (remindersInFlight.get(p.taskId) !== p.runId) return;
  remindersInFlight.delete(p.taskId);
  const parent = await tasks.get(p.parentId);
  const run = parent?.pipelineRun;
  if (!run) return;
  const historyEntry = run.history.find((h) => h.taskId === p.taskId && h.seq === p.seq);
  if (historyEntry && !historyEntry.reminder && historyEntry.outcome == null) historyEntry.responseKind = null;
  await persist(p.parentId, run);
}

async function abandonReminderForSuccessor(p: PendingReminder): Promise<void> {
  await runExclusive(p.parentId, async () => {
    await releaseReminderOwnership(p);
  });
}

function terminalRunStatus(status: string): "succeeded" | "failed" | "cancelled" | "orphaned" | null {
  if (status === "succeeded" || status === "failed" || status === "cancelled" || status === "orphaned") return status;
  return null;
}

/** Whether a run of `taskId` other than `ignoreRunId` is live. Without an
 *  ignored run this is the in-memory, authoritative {@link isAnyRunOfTaskLive}.
 *  With one — the reminder turn `sendInput` just started, which is that
 *  reminder, not a continuation — the question is answered from the run rows
 *  (`running` and not the ignored one), since the orchestrator's `active`
 *  map cannot exclude a single run. */
async function otherRunOfTaskLive(taskId: string, ignoreRunId?: string): Promise<boolean> {
  if (!ignoreRunId) return isAnyRunOfTaskLive(taskId);
  return (await runs.listForTask(taskId)).some((r) => r.id !== ignoreRunId && r.status === "running");
}

/** True when settling `supplier`'s handoff would resolve or block the step
 *  rather than ask for a reminder: a `status:"blocked"` handoff, or one whose
 *  `next` resolves against the frozen graph. */
function handoffSettlesStep(run: PipelineRunState, stepId: string, supplier: HandoffSupplier): boolean {
  if (supplier.kind === "handoff-blocked") return true;
  if (!run.snapshot) return false;
  const resolved = resolveNextSteps(run.snapshot.graph, stepId, supplier.handoff);
  return resolved.kind === "terminal" || resolved.kind === "steps";
}

/** What {@link recheckReminder} decided. `{ resettle: true }` means the
 *  caller must re-run the settle of `p.runId` OUTSIDE the lock. `"stopped"`
 *  means the user stopped the run meanwhile: before the send the caller
 *  re-settles `p.runId` (which records the stop); after a delivered one it
 *  cancels the reminder turn. */
type ReminderRecheck = "send" | "abandon" | "stopped" | { resettle: true };

/**
 * Re-validate a queued reminder under the per-parent lock, before the send
 * and again after a delivered one (`ignoreRunId` = the run `sendInput`
 * started). `deliverHandoffReminder` is not atomic with the settle that
 * queued the reminder, so by now:
 *  - the send may have lost ownership (`remindersInFlight`), or (before the
 *    send) the execution may have been retried/advanced → `"abandon"`;
 *  - a run of the step may be live (a continuation, a follow-up) → release
 *    ownership and `"abandon"`: that run's own settle decides, and pasting
 *    into it would be the false "handoff missing" warning;
 *  - a settled run of the attempt window may already hold a valid handoff
 *    (including one that is no longer `task.runId`) → release ownership and
 *    `{ resettle: true }`, so the caller advances on it through the ordinary
 *    settle instead of waiting for the next boot reconcile;
 *  - the user may have stopped the whole run → release ownership and
 *    `"stopped"`: no reminder may go out (or stay running) after a Stop.
 * Otherwise `"send"`.
 */
async function recheckReminder(p: PendingReminder, ignoreRunId?: string): Promise<ReminderRecheck> {
  return runExclusive(p.parentId, async (): Promise<ReminderRecheck> => {
    if (remindersInFlight.get(p.taskId) !== p.runId) return "abandon";
    const run = (await tasks.get(p.parentId))?.pipelineRun;
    const historyEntry = run?.history.find((h) => h.taskId === p.taskId && h.seq === p.seq);
    const stillActive = !!run && run.active.some((a) => a.taskId === p.taskId && a.seq === p.seq);
    if (!run || !historyEntry) {
      remindersInFlight.delete(p.taskId);
      return "abandon";
    }
    if (!stillActive) {
      // Retried/advanced meanwhile. Before the send there is nothing left to
      // remind; after a delivered one the reminder is still a fact, and the
      // stamp lock below records it.
      if (ignoreRunId === undefined) {
        remindersInFlight.delete(p.taskId);
        return "abandon";
      }
      return "send";
    }
    if (await isStopApplied(run, p.taskId, historyEntry)) {
      await releaseReminderOwnership(p);
      return "stopped";
    }
    if (await otherRunOfTaskLive(p.taskId, ignoreRunId)) {
      await releaseReminderOwnership(p);
      return "abandon";
    }
    // The step delegated meanwhile: its results turn is what comes next.
    if (ignoreRunId === undefined && openRounds(historyEntry).length > 0) {
      await releaseReminderOwnership(p);
      return "abandon";
    }
    // A supplier is only a reason to settle again when that settle would act
    // on it. A handoff whose `next` doesn't resolve is exactly what this
    // reminder is FOR (`handoff-next-unknown`): settling it again would just
    // queue this same reminder, forever.
    const supplier = await findHandoffSupplier(
      p.taskId, historyEntry, new Map(), undefined, stepPersonas(run, p.stepId).length > 0,
    );
    if (supplier && handoffSettlesStep(run, p.stepId, supplier)) {
      await releaseReminderOwnership(p);
      return { resettle: true };
    }
    return "send";
  });
}

/**
 * Second half of the reminder (L-R7): send `p.reminderText` as an ordinary
 * follow-up turn on the step's own run with NO lock held, then re-acquire
 * the per-parent lock to stamp the outcome. The send is idle-only, so it
 * always starts a fresh turn with its own run row (claude pastes into its
 * idle session; codex/cursor/gemini/fx spawn a one-shot turn) — which
 * settles through the same settle path again, which is what carries
 * the execution to its next classification once the reminder turn
 * finishes. Nothing here revives an execution that was retried/advanced
 * while the send was in flight: a delivered reminder is still stamped on
 * its history entry (it's a fact) unless a newer run now owns the step, in
 * which case that run is classified and the stamp is skipped. A failed
 * send only records its block if the execution is still the active one.
 *
 * The send is idle-only (D6): `sendInput(…, { onlyIfIdle: true })` refuses —
 * with no run row, user event, queue entry or steer — when any run of the
 * step is live, for every harness. A refusal (`busy`) records nothing and
 * blocks nothing: the live turn's own settle classifies the step, and may
 * still send the one reminder if it also ends without a handoff.
 *
 * Before sending, and again after `sendInput` returns, {@link recheckReminder}
 * re-validates: a continuation that starts or finishes in the gap after the
 * settle released the lock must not get this reminder pasted onto the old
 * run, and a handoff it already wrote must be classified instead of waiting
 * for the next boot reconcile. The stamp re-checks under the lock: if this
 * send no longer owns `remindersInFlight`, or a different run is now
 * `running`, the reminder is not recorded. The run `sendInput` just started
 * is excluded from that running check — it is the reminder turn, not a
 * continuation.
 */
async function deliverHandoffReminder(p: PendingReminder): Promise<void> {
  if (beforeReminderSend) {
    const hook = beforeReminderSend;
    beforeReminderSend = null;
    await hook();
  }
  const before = await recheckReminder(p);
  if (before === "abandon") return;
  if (before !== "send") {
    // A handoff to act on, or a Stop to record: the ordinary settle decides.
    await handleRunStatus(p.taskId, p.runId, "succeeded");
    return;
  }
  if (beforeReminderDispatch) {
    const hook = beforeReminderDispatch;
    beforeReminderDispatch = null;
    await hook();
  }
  let sent: Awaited<ReturnType<typeof sendInput>>;
  try {
    sent = await (reminderSend ?? sendInput)(p.runId, p.reminderText, { onlyIfIdle: true });
  } catch (err) {
    sent = { delivered: false, reason: err instanceof Error ? err.message : String(err) };
  }
  // D6: refused because a run of the step is live. Nothing was sent, so
  // nothing is recorded or blocked; that run's settle decides the step.
  if (!sent.delivered && sent.busy) {
    await abandonReminderForSuccessor(p);
    // With no live run there is no settle coming (claude's session can
    // still track turn activity — a queued slot, a continuation awaiting
    // content — that never becomes a run): back off and decide again.
    if (!await isAnyRunOfTaskLive(p.taskId)) scheduleBusyRecheck(p);
    return;
  }
  busyRefusals.delete(p.taskId);
  // The continuation can start and finish during `sendInput`. A handoff
  // on that run is classified and this reminder is not stamped over it.
  // No handoff leaves the stamp in place: the paste above is the one
  // reminder, on the run that was queued. The run `sendInput` just
  // started is that reminder, not a continuation.
  const after = await recheckReminder(p, sent.delivered ? sent.runId : undefined);
  if (after === "abandon") return;
  if (after === "stopped") {
    // Stopped while the reminder was being sent. A delivered reminder started
    // a turn the Stop never saw: cancel it, and its own settle records the
    // stop. Otherwise re-settle the queued run, which records it.
    if (sent.delivered && await isAnyRunOfTaskLive(p.taskId)) await cancelLiveRunOfTask(p.taskId);
    else await handleRunStatus(p.taskId, p.runId, "succeeded");
    return;
  }
  if (after !== "send") {
    await handleRunStatus(p.taskId, p.runId, "succeeded");
    return;
  }
  // L1: the run the reminder started can settle before the stamp below
  // acquires the lock. That settle saw the reminder still in flight and left
  // the execution active and unblocked, so once the stamp lands nothing
  // would decide the step again — re-settle that run afterwards.
  let resettleReminderRun = false;
  await runExclusive(p.parentId, async () => {
    if (beforeReminderStamp) {
      const hook = beforeReminderStamp;
      beforeReminderStamp = null;
      await hook();
    }
    // `sendInput` released the lock. A successor settle may have abandoned
    // this send, or a continuation may have become the current run, before
    // this callback acquired it. Recording either way would stamp a reminder
    // onto an execution a newer run now owns.
    if (remindersInFlight.get(p.taskId) !== p.runId) return;
    if (await runningSuccessorSupersedes(p.taskId, p.runId, sent.delivered ? sent.runId : undefined)) {
      await releaseReminderOwnership(p);
      return;
    }
    remindersInFlight.delete(p.taskId);
    try {
      const parent = (await tasks.get(p.parentId));
      if (!parent || !parent.pipelineRun) return;
      const run = parent.pipelineRun;
      const historyEntry = run.history.find((h) => h.taskId === p.taskId && h.seq === p.seq);

      if (sent.delivered) {
        if (historyEntry) {
          historyEntry.reminder = {
            at: Date.now(),
            reason: p.reason,
            // The run this reminder actually landed on: the FRESH run row
            // `sendInput` minted for the reminder turn (idle-only, D6 — a
            // claude reminder never folds into a live turn any more), which
            // may itself already be busy again by the time anything reads
            // this back (Medium 5).
            runId: sent.runId,
            detail: p.detail,
            delivered: true,
          };
        }
        await appendRunStatusLine(p.taskId, p.runId, reminderSentStatusLine(p.reason));
        checkJoinIncomplete(run);
        await persist(p.parentId, run);
        const reminderRun = sent.runId !== p.runId ? (await runs.get(sent.runId)) : null;
        resettleReminderRun = reminderRun != null && terminalRunStatus(reminderRun.status) !== null;
        return;
      }

      // Could not deliver the reminder — fall straight through to the
      // ordinary blocked path, folding the send failure into the message so
      // a human can see why no reminder went out. Medium 3: nothing is
      // recorded onto `historyEntry.reminder` here, so the NEXT settle may
      // still try once. Only if this execution is still the active one —
      // a Retry/Advance that landed while the send was in flight already
      // decided its fate.
      const stillActive = run.active.some((a) => a.taskId === p.taskId && a.seq === p.seq);
      if (!stillActive) return;
      upsertBlocked(run, {
        taskId: p.taskId,
        stepId: p.stepId,
        kind: reminderBlockKind(p.reason),
        message: `${p.baseMessage} (automatic reminder could not be sent: ${sent.reason})`,
      });
      checkJoinIncomplete(run);
      await persist(p.parentId, run);
    } catch (err) {
      await persistReconcileFailure(p.parentId, p.taskId, err);
    }
  }).catch((err) => {
    console.warn(`[agetor] pipeline runner failed stamping reminder outcome for task ${p.taskId}:`, err);
  });
  if (resettleReminderRun && sent.delivered) {
    const row = (await runs.get(sent.runId));
    const status = row ? terminalRunStatus(row.status) : null;
    if (status) await handleRunStatus(p.taskId, sent.runId, status);
  }
}

/** Delays between {@link scheduleBusyRecheck}'s re-settles (~52 s in all). */
const BUSY_RECHECK_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
let busyRecheckDelaysMs: readonly number[] = BUSY_RECHECK_DELAYS_MS;

/** Step task id → how many idle-only refusals with no live run the current
 *  run's reminder has had in a row ({@link scheduleBusyRecheck}). */
const busyRefusals = new Map<string, { runId: string; attempts: number }>();

/** Step task id → its pending {@link scheduleBusyRecheck} timer. */
const busyRecheckTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * L3: an idle-only reminder was refused (`busy`) while no run of the step is
 * live. That happens when claude's session still tracks turn activity that
 * isn't a run — a queued slot, a continuation awaiting content — and it may
 * never become one, so no settle would ever decide the step. Re-settle the
 * step's current run a few times, backed off (each re-settle queues the
 * reminder again); a run that is live by then decides instead. After the
 * last attempt the execution blocks with the reason, so it is never left
 * stuck active and unblocked.
 */
function scheduleBusyRecheck(p: PendingReminder): void {
  const prev = busyRefusals.get(p.taskId);
  const attempts = prev && prev.runId === p.runId ? prev.attempts : 0;
  if (attempts >= busyRecheckDelaysMs.length) {
    busyRefusals.delete(p.taskId);
    void runExclusive(p.parentId, async () => {
      const run = (await tasks.get(p.parentId))?.pipelineRun;
      if (!run || !run.active.some((a) => a.taskId === p.taskId && a.seq === p.seq)) return;
      if (await isAnyRunOfTaskLive(p.taskId) || remindersInFlight.has(p.taskId)) return;
      const historyEntry = run.history.find((h) => h.taskId === p.taskId && h.seq === p.seq);
      if (await isStopApplied(run, p.taskId, historyEntry)) {
        await settleStoppedExecution(p.parentId, run, p.taskId, historyEntry);
        return;
      }
      // `releaseReminderOwnership` cleared the classification while the
      // reminder was queued; the block states what the turn answered.
      if (historyEntry && historyEntry.outcome === null && historyEntry.responseKind == null) {
        historyEntry.responseKind = p.reason === "handoff-next-unknown" ? "handoff-invalid" : p.reason;
      }
      upsertBlocked(run, {
        taskId: p.taskId,
        stepId: p.stepId,
        kind: reminderBlockKind(p.reason),
        message: `${p.baseMessage} (automatic reminder not sent: the agent session still reports a turn in progress)`,
      });
      checkJoinIncomplete(run);
      await persist(p.parentId, run);
    }).catch((err) => {
      console.warn(`[agetor] pipeline runner failed blocking task ${p.taskId} after busy refusals:`, err);
    });
    return;
  }
  busyRefusals.set(p.taskId, { runId: p.runId, attempts: attempts + 1 });
  const previous = busyRecheckTimers.get(p.taskId);
  if (previous !== undefined) clearTimeout(previous);
  const timer = setTimeout(() => {
    void (async () => {
      if (busyRecheckTimers.get(p.taskId) !== timer) return;
      const live = await isAnyRunOfTaskLive(p.taskId);
      // The liveness read yielded: a cancel or a newer recheck may own the slot now.
      if (busyRecheckTimers.get(p.taskId) !== timer) return;
      // A run went live meanwhile: its own settle decides the step.
      if (live) {
        busyRecheckTimers.delete(p.taskId);
        busyRefusals.delete(p.taskId);
        return;
      }
      resettleFromTimer(busyRecheckTimers, p.taskId, timer, "a busy refusal");
    })().catch((err: unknown) => {
      console.warn(`[agetor] pipeline runner busy recheck failed for task ${p.taskId}:`, err);
    });
  }, busyRecheckDelaysMs[attempts]);
  timer.unref?.();
  busyRecheckTimers.set(p.taskId, timer);
}

/** Record a retryable run-level hold for `step` instead of launching it —
 *  the whole-run-stop twin of {@link holdForArchivedParent} (M-R2): a step
 *  that finished cleanly (valid handoff, resolvable next steps) AFTER the
 *  user pressed Stop on the whole pipeline must have its outcome recorded,
 *  but must never launch the next step into a run that's being torn down.
 *  The hold carries the exact launch so a later Retry continues from here. */
function holdForStoppedRun(
  run: PipelineRunState,
  step: PipelineStep,
  previous: PreviousArrival[],
): void {
  upsertBlocked(run, {
    taskId: null,
    stepId: step.id,
    kind: "step-failed",
    message: `step "${step.name}" is ready to launch, but the pipeline run was stopped — retry to continue`,
    pending: pendingLaunch(step.id, previous),
  });
}

/**
 * Advance a step execution on the handoff `handoff` (resolved to `resolved`'s
 * next steps): remove it from `run.active`, record the history outcome
 * `"succeeded"` — even when the run whose settle got us here itself failed or
 * was orphaned, because a different run supplied a valid handoff — move the
 * step task to `done`, then either hold the successors (the run was
 * deliberately stopped, or the parent is archived) or launch them. Shared by
 * every settle that found a handoff; MUST run under `runExclusive(parentId)`
 * with `activeEntry` still in `run.active`.
 */
async function advanceOnHandoff(input: {
  parentId: string;
  parent: Task;
  run: PipelineRunState;
  graph: PipelineGraph;
  taskId: string;
  /** The run whose settle triggered this — only used for the step task's
   *  `done` column write, like the pre-look-back code. */
  runId: string;
  activeEntry: PipelineActiveStep;
  historyEntry: PipelineStepRecord | undefined;
  handoff: Handoff | null;
  resolved: { kind: "terminal" } | { kind: "steps"; stepIds: string[] };
}): Promise<void> {
  const { parentId, parent, run, graph, taskId, runId, activeEntry, historyEntry, handoff, resolved } = input;
  // M-R2: decided BEFORE this execution is removed from `active` —
  // `isDeliberateWholeRunStop` counts the OTHER live siblings, so the
  // answer is the same either way, but the stop marker on entry is the
  // load-bearing half: `cancelPipelineRun` records it before any sibling's
  // own settle can land here.
  const wholeRunStop = await isDeliberateWholeRunStop(run, taskId);

  // Resolved (terminal or a real set of next steps) — this execution is
  // done. Remove it, mark history, move the step task to `done`.
  run.active.splice(run.active.indexOf(activeEntry), 1);
  removeBlockedFor(run, taskId);
  await releasePipelineMcp(taskId);
  const nextStepIds = resolved.kind === "steps" ? resolved.stepIds : [];
  if (historyEntry) {
    historyEntry.endedAt = Date.now();
    historyEntry.outcome = "succeeded";
    historyEntry.handoff = handoff;
    historyEntry.nextStepIds = nextStepIds;
  }
  await pipelineUpdateColumn(taskId, runId, "done");

  if (wholeRunStop) {
    // M-R2: a step that finished cleanly AFTER the user stopped the
    // whole run — its own settle raced the Stop — must never launch its
    // successors into a run being torn down (which would silently
    // revive the run back to `running`). Its outcome is recorded above
    // exactly as a normal success; every resolved next step becomes a
    // run-level pending hold (a completed join launches as one hold
    // carrying its full arrival set; an incomplete join just keeps its
    // arrival in `run.joins` for whatever the retry of its other
    // sources brings), and the run finalizes as stopped. Retry picks the
    // holds back up via `retryPendingBlocks`.
    for (const nid of nextStepIds) {
      const targetStep = graph.steps.find((s) => s.id === nid);
      if (!targetStep) continue;
      if (targetStep.join === "all") {
        const arrivals = arriveAtJoin(run, graph, nid, { fromStepId: activeEntry.stepId, seq: activeEntry.seq, handoff });
        if (arrivals) holdForStoppedRun(run, targetStep, arrivals.map(joinArrivalToPrevious));
      } else {
        holdForStoppedRun(run, targetStep, [{ stepId: activeEntry.stepId, seq: activeEntry.seq, handoff }]);
      }
    }
    await startJoinsLeftWaiting(run, (step, previous) => holdForStoppedRun(run, step, previous));
    await finalizeCancelled(parentId, run);
    return;
  }

  // Major 2: re-read the parent fresh — it may have been archived
  // between this settle firing and this handler acquiring the
  // per-parent lock (an `archiveTask` cascade races through the same
  // lock, but sets `archivedAt` on the row BEFORE it ever acquires
  // it). An archived parent must never have this settle spawn a new
  // step task or touch its worktree — every resolved next step is
  // recorded as a retryable pending hold instead of launched.
  const parentForLaunch = (await tasks.get(parentId)) ?? parent;
  const parentArchived = parentForLaunch.archivedAt != null;
  // Minor 5: same tombstone/existence guard as every other locked body
  // that refreshes the worktree — a delete cascade racing in through
  // this same per-parent lock must never have this settle's batch
  // refresh touch the worktree (`launchStep`/`launchTarget` below
  // still bail on this independently, this just skips the redundant
  // refresh call).
  const parentGone = tombstonedPipelineParents.has(parentId) || !(await tasks.get(parentId));
  // Minor 15: refresh the shared worktree ONCE for this whole batch (a
  // fan-out can resolve several next steps from one settle) instead of
  // once per `launchStep` call — a failed batch refresh here just
  // falls back to `launchStep`'s own per-call refresh (and its own
  // per-target error handling) for every target in the loop below.
  let batchParent = parentForLaunch;
  let worktreeReady = false;
  if (!parentArchived && !parentGone && nextStepIds.length > 0) {
    const refreshedBatch = await refreshParentWorktree(parentForLaunch, run);
    if (!("error" in refreshedBatch)) {
      batchParent = refreshedBatch.parent;
      worktreeReady = true;
    }
  }

  for (const nid of nextStepIds) {
    const targetStep = graph.steps.find((s) => s.id === nid);
    if (!targetStep) continue;
    if (targetStep.join === "all") {
      const arrivals = arriveAtJoin(run, graph, nid, { fromStepId: activeEntry.stepId, seq: activeEntry.seq, handoff });
      if (arrivals) {
        const previousArr = arrivals.map(joinArrivalToPrevious);
        if (parentArchived) {
          holdForArchivedParent(run, targetStep, previousArr);
        } else {
          // Minor 14: a per-target throw is caught and recorded as its
          // own retryable block instead of aborting the rest of this
          // fan-out batch.
          await launchTarget(batchParent, run, targetStep, previousArr, {
            batchSiblingStepIds: nextStepIds,
            skipWorktreeRefresh: worktreeReady,
          });
        }
      }
    } else {
      const previousArr = [{ stepId: activeEntry.stepId, seq: activeEntry.seq, handoff }];
      // A human gate spawns nothing, so it must still be RECORDED on an
      // archived parent (R21) — `launchStep`'s human branch runs before its
      // own archived guard and `persist` skips the column/event. Only a real
      // agent launch is held.
      if (parentArchived && !isHumanStep(targetStep)) {
        holdForArchivedParent(run, targetStep, previousArr);
      } else {
        await launchTarget(batchParent, run, targetStep, previousArr, {
          batchSiblingStepIds: nextStepIds,
          skipWorktreeRefresh: worktreeReady,
        });
      }
    }
  }

  await startJoinsLeftWaiting(run, (step, previous) => parentArchived
    ? holdForArchivedParent(run, step, previous)
    : launchTarget(batchParent, run, step, previous, { skipWorktreeRefresh: worktreeReady }));
  checkJoinIncomplete(run);
  await persist(parentId, run);
}

/**
 * Record a step execution whose run SUCCEEDED, but without a handoff the
 * runner can act on, after the user stopped it ({@link isStopApplied} — the
 * whole run, or this one execution): no grace, no reminder — the user asked
 * to stop. The execution stays in `run.active` with outcome `cancelled`
 * (Retry re-runs it) and keeps the `responseKind` its turn classified as;
 * then {@link closeStoppedExecution} decides the run. Idempotent: a later
 * re-settle of the same run lands here again.
 */
async function settleStoppedExecution(
  parentId: string,
  run: PipelineRunState,
  taskId: string,
  historyEntry: PipelineStepRecord | undefined,
): Promise<void> {
  clearStepTimers(taskId);
  removeBlockedFor(run, taskId);
  await cancelHelpersOf(parentId, run, taskId, "the step was stopped");
  await releasePipelineMcp(taskId);
  if (historyEntry && historyEntry.outcome === null) {
    historyEntry.endedAt = Date.now();
    historyEntry.outcome = "cancelled";
  }
  checkJoinIncomplete(run);
  await closeStoppedExecution(parentId, run, taskId);
}

/**
 * Decide the run after `taskId`'s execution stopped (or orphaned) and its
 * outcome was recorded. M5: a Stop pressed on one step's own panel while a
 * sibling is still being worked on ({@link workingSiblings} — a live run, or
 * a runner decision such as a release grace) must not end the run out from
 * under that sibling: the stopped execution gets a retryable "was stopped"
 * block, so the run reads `blocked` now and still does once the sibling
 * finishes. Otherwise — nothing else is being worked on, or this is part of
 * a deliberate whole-run stop — `finalizeCancelled` (idempotent) is the
 * whole story, and never records a block of its own.
 */
async function closeStoppedExecution(parentId: string, run: PipelineRunState, taskId: string): Promise<void> {
  const activeEntry = run.active.find((a) => a.taskId === taskId);
  if (activeEntry && (await workingSiblings(run, taskId)).length > 0 && !(await isDeliberateWholeRunStop(run, taskId))) {
    const stepName = run.snapshot ? stepNameById(run.snapshot.graph, activeEntry.stepId) : activeEntry.stepId;
    upsertBlocked(run, {
      taskId,
      stepId: activeEntry.stepId,
      kind: "step-failed",
      message: `step "${stepName}" was stopped — retry it or advance past it`,
    });
    await persist(parentId, run);
    return;
  }
  await finalizeCancelled(parentId, run);
}

/**
 * The settle body — ONE implementation for every way a step execution's
 * terminal outcome reaches this module: the orchestrator's `run-status`
 * event (`handleRunStatus`), a step task's own `ready`/`review` column
 * transition re-read against its latest run row (`handleColumnChange`,
 * H1b/M-R3), a displaced run's settle (`resettleCurrentRun`, the
 * orchestrator's runner-only report), the release-grace timer, and the
 * boot-time missed-settle sweep (`reconcilePipelineRuns`, via
 * `handleRunStatus`). MUST be called under `runExclusive(parentId)`.
 * Returns a {@link PendingReminder} the caller delivers once it has released
 * the lock (L-R7), else `null`. Idempotent against the same settle arriving
 * twice (a `review` column event and its `run-status` twin): a succeeded
 * execution that already advanced is no longer `active`; a failed/
 * cancelled one already carries its `outcome`; a reminder mid-send owns its
 * execution (`remindersInFlight`); a held step just stays held.
 *
 * A step task can have several runs in one attempt (the original turn, a
 * background-task continuation, a user follow-up, a reminder turn), and the
 * `<handoff>` is not always on the one that settled. Decision order:
 *  1. A succeeded run held by background agents: stamp `responseKind`, stay
 *     active (M-R3). `maybeReleaseHeldTask`'s release re-enters here.
 *  2. Any other run of the step still live (`isAnyRunOfTaskLive`, not just
 *     `task.runId`) and this settle isn't a Stop: WAIT (D5). The next step
 *     shares the worktree, so the step never advances under a live turn; that
 *     run's own settle (or the displaced-run report) decides.
 *  3. `cancelled`: a deliberate Stop never looks back (branch below).
 *  4. `failed`/`orphaned` whose outcome is already recorded: done.
 *  5. The settling run's own response is classified; a `user-ask` on it wins
 *     over any older handoff (a live question isn't orphaned by advancing).
 *  6. LOOK-BACK ({@link findHandoffSupplier}): the newest settled run of the
 *     attempt window with a valid handoff — `handoff-blocked` counts — is the
 *     supplier; the settling run competes if it succeeded. `orphaned`
 *     settles skip it during a whole-run stop.
 *  7. Supplier found: record which run supplied it
 *     ({@link recordHandoffSource}) and run the ordinary blocked/resolve/
 *     advance code with it — so a stamped reminder no longer blocks (D14),
 *     and a failed settling run still advances.
 *  8. No supplier: a succeeded response without a handoff gets the release
 *     grace and the one reminder (`attemptHandoffReminderOrBlock`); `failed`
 *     blocks `step-failed`; `orphaned` takes the cancelled/orphaned branch.
 */
async function settleStepRun(
  parentId: string,
  taskId: string,
  runId: string,
  status: "succeeded" | "failed" | "cancelled" | "orphaned",
): Promise<PendingReminder | null> {
  // This process is exiting (`freezeLaunches`): deciding now could launch the
  // next step only for the exit to cut it off. The step stays in `run.active`
  // over its settled run row, so the next owner's `reconcilePipelineRuns`
  // settles it from scratch.
  if (launchesFrozen()) return null;
  try {
    const parent = (await tasks.get(parentId));
    if (!parent || !parent.pipelineRun || !parent.pipelineRun.snapshot) return null;
    const run = parent.pipelineRun;
    const activeIdx = run.active.findIndex((a) => a.taskId === taskId);
    if (activeIdx === -1) return null;
    const activeEntry = run.active[activeIdx]!;
    const graph = run.snapshot!.graph;
    const stepName = stepNameById(graph, activeEntry.stepId);
    const historyEntry = run.history.find((h) => h.taskId === taskId && h.seq === activeEntry.seq);

    // An automatic reminder for this very run is mid-send outside the lock.
    // Its outcome (stamp, or block) decides that run, not a second
    // classification of the same turn. A different runId is the
    // continuation and must be classified — dropping it here left the
    // handoff unread until the next boot reconcile.
    if (remindersInFlight.get(taskId) === runId) return null;

    // Each run's response is classified at most once per settle (L-R6): the
    // look-back reuses the settling run's classification.
    const responses = new Map<string, ClassifiedResponse>();

    // (1) One-shot handoff reminder (owner request, `docs/plans/pipelines.md`):
    // `classifyStepResponse` is the single decision point for what a run's
    // final response actually was. M-R3: the turn succeeded but the step
    // task is HELD — background subagents it spawned are still running, and
    // the orchestrator has parked the card in `running` rather than
    // advancing it. That's not a settled step: record what the response
    // classified as and keep the execution active, unblocked.
    // `maybeReleaseHeldTask`'s release (column → `review`) re-enters this
    // body through `handleColumnChange`'s `review` branch once the last
    // helper finishes, and THAT settle advances the graph.
    if (status === "succeeded" && await isHeldByBackgroundAgents(taskId)) {
      if (historyEntry) historyEntry.responseKind = (await classifyRunResponse(taskId, runId, responses)).kind;
      await persist(parentId, run);
      return null;
    }

    // (2) D5: never advance — or remind, or block — while any run of this
    // step is still live. A continuation or follow-up that is still writing
    // usually carries the `<handoff>` this settle doesn't have yet; its own
    // settle (or the displaced-run report, if it is no longer `task.runId`)
    // re-enters here and decides. A message that waits for the step's next
    // turn is such a follow-up too: the queue starts it a moment after this
    // settle, and it would work beside the next step. A Stop never waits.
    const waitedOut = queueWaitedOut.delete(taskId);
    if (status !== "cancelled" && (await isAnyRunOfTaskLive(taskId) || (!waitedOut && await hasTurnToCome(taskId)))) {
      if (historyEntry && historyEntry.outcome === null) historyEntry.responseKind = null;
      await persist(parentId, run);
      scheduleWaitRecheck(taskId);
      return null;
    }
    // Past the wait: any pending release-grace timer is superseded (the
    // attempt branch re-arms it when the grace still applies).
    clearReleaseGraceTimer(taskId);

    // (3)/(4) An execution whose history entry already carries an outcome
    // was settled by an earlier arrival of this same event (the `ready`
    // column event and the `run-status` event for one turn both land here —
    // H1b) — nothing left to record. A retry resets `outcome` to `null`
    // through the `running` column branch before the next settle, so this
    // never masks a genuinely new outcome. (A succeeded run is exempt: the
    // execution is still `active`, so it hasn't advanced.)
    if (status !== "succeeded" && historyEntry && historyEntry.outcome !== null) return null;

    // (5) A pending question on the settling run is the step's state — an
    // older run's handoff must not override it.
    const settlingResponse = status === "succeeded" ? await classifyRunResponse(taskId, runId, responses) : null;
    const canDelegate = stepPersonas(run, activeEntry.stepId).length > 0;
    // A `<delegate>` from a step with no personas launches nothing, so a
    // question pending beside it is still the step's state.
    const asking = settlingResponse?.kind === "user-ask"
      || (settlingResponse?.kind === "delegate" && !canDelegate && pendingInteractionsForRun(taskId, runId) > 0);
    if (asking) {
      // Medium 4: the step's task already reflects a pending interaction
      // through the ordinary interactions/column machinery — but a
      // pending card must still surface as a retryable block on the
      // RUN, not just on the task, so `deriveRunStatus` reads `blocked`
      // (not a silent `running` with an execution nothing will ever
      // advance on its own) until the user answers. The "running"-column
      // handler already clears ANY block naming this task the moment the
      // step task genuinely runs again (m11) — including this one —
      // which is what happens once the user answers the card and the
      // step's own turn resumes.
      if (historyEntry) historyEntry.responseKind = "user-ask";
      upsertBlocked(run, {
        taskId,
        stepId: activeEntry.stepId,
        kind: "step-blocked",
        message: `step "${stepName}" is waiting for you`,
      });
      checkJoinIncomplete(run);
      await persist(parentId, run);
      return null;
    }

    // (6) Look-back. A deliberate Stop (`cancelled`, or an `orphaned` settle
    // during a whole-run stop) never looks back: the user's Stop wins.
    const mayLookBack =
      status === "succeeded" ||
      status === "failed" ||
      (status === "orphaned" && !(await isDeliberateWholeRunStop(run, taskId)));
    const supplier = mayLookBack
      ? await findHandoffSupplier(
        taskId, historyEntry, responses, status === "succeeded" ? runId : undefined, canDelegate,
      )
      : null;

    // (7) A run of the attempt window holds a valid handoff.
    if (supplier) {
      // The supplier's status line is worded against the step's newest run
      // in the attempt window, not the run whose settle got here: which
      // settle wins the lock is timing, and a late settle of an older run
      // must not turn "the step's newer run had none" into "another run".
      const newerRun = await newerRunThanSupplier(taskId, historyEntry, supplier);
      // The step finished (or gave up) on its own: whatever it delegated and
      // has not heard back from is stopped.
      if (historyEntry?.delegations?.length) await cancelHelpersOf(parentId, run, taskId, "the step handed off");

      // A returned execution is forced back to its gate regardless of its
      // transition or the handoff's `next` (a stale or adversarial handoff
      // must not route the loop elsewhere) — one override, one place.
      const forcedGateId = historyEntry?.returnToStepId ?? null;

      // M1: a step can emit a perfectly valid handoff and still report it
      // could not finish (`status:"blocked"`) — record it on the history
      // entry (so the blocked reason and the step's own summary/artifacts
      // are visible), but do NOT resolve/advance: the execution stays in
      // `run.active` exactly like an unresolved handoff, waiting on a
      // Retry (re-run the step) or a manual Advance. A forced return wins
      // over this: the owner asked for the gate, and the gate shows the
      // blocked report.
      if (supplier.kind === "handoff-blocked" && !forcedGateId) {
        const handoff = supplier.handoff;
        const oq = handoff.openQuestions.length > 0
          ? ` (open questions: ${handoff.openQuestions.join("; ")})`
          : "";
        const reasonText = handoff.reason.trim().length > 0 ? handoff.reason : "no reason given";
        if (historyEntry) await recordHandoffSource(taskId, runId, historyEntry, supplier, newerRun);
        upsertBlocked(run, {
          taskId,
          stepId: activeEntry.stepId,
          kind: "step-blocked",
          message: `step "${stepName}" reported it is blocked: ${reasonText}${oq}`,
        });
        if (historyEntry) historyEntry.handoff = handoff;
        checkJoinIncomplete(run);
        await persist(parentId, run);
        return null;
      }

      const forcedResolved: { kind: "steps"; stepIds: string[] } | null = forcedGateId
        ? { kind: "steps", stepIds: [forcedGateId] }
        : null;
      const resolved = forcedResolved ?? resolveNextSteps(graph, activeEntry.stepId, supplier.handoff);
      if (resolved.kind === "ambiguous" || resolved.kind === "unknown") {
        // Low: a parsed handoff whose `next` didn't resolve to a real
        // outgoing step is a malformed handoff, not a valid one — override
        // the `"handoff"` stamp `classifyStepResponse` gave it (it can't
        // have known about the graph), and record no supplying run: nothing
        // advanced on it. Gets the same one automatic reminder as
        // handoff-missing/invalid (round 4).
        if (historyEntry) {
          historyEntry.responseKind = "handoff-invalid";
          historyEntry.handoffRunId = null;
          historyEntry.handoffFromOtherRun = false;
        }
        if (await isStopApplied(run, taskId, historyEntry)) {
          await settleStoppedExecution(parentId, run, taskId, historyEntry);
          return null;
        }
        const candidates = resolved.candidates.join(", ") || "(no outgoing steps)";
        const baseMessage = resolved.kind === "ambiguous"
          ? `step "${stepName}" finished but didn't say which step comes next — choices: ${candidates}`
          : `step "${stepName}" asked for step "${resolved.next}", which doesn't match any of: ${candidates}`;
        return await attemptHandoffReminderOrBlock({
          parentId,
          run,
          taskId,
          runId,
          activeEntry,
          historyEntry,
          graph,
          stepName,
          reason: "handoff-next-unknown",
          detail: `${graph.steps.find((s) => s.id === activeEntry.stepId)?.transition === "choose-some" ? "choose one or more" : "choose exactly one"} of: ${candidates}`,
          baseMessage,
        });
      }

      if (historyEntry) await recordHandoffSource(taskId, runId, historyEntry, supplier, newerRun);
      await advanceOnHandoff({
        parentId, parent, run, graph, taskId, runId, activeEntry, historyEntry, handoff: supplier.handoff, resolved,
      });
      return null;
    }

    // (8) No supplier. A step that delegated waits for its helpers: a new
    // `<delegate>` block opens a round, and an undelivered round keeps the
    // execution active. Neither is reminded.
    if (status === "succeeded" && historyEntry) {
      // An archived parent launches nothing: its block gets the ordinary
      // blocked path below.
      const block = canDelegate && parent.archivedAt == null
        ? await pendingDelegateBlock(taskId, historyEntry, runId)
        : null;
      if (block || openRounds(historyEntry).length > 0) {
        if (await isStopApplied(run, taskId, historyEntry)) {
          await settleStoppedExecution(parentId, run, taskId, historyEntry);
          return null;
        }
        historyEntry.responseKind = "delegate";
        removeBlockedFor(run, taskId);
        if (block) {
          const opened = await openDelegationRound(parent, run, activeEntry, historyEntry, "block", block);
          if (!opened.ok) {
            upsertBlocked(run, {
              taskId,
              stepId: activeEntry.stepId,
              kind: "step-blocked",
              message: `step "${stepName}" could not delegate: ${opened.error}`,
            });
          }
        }
        await persist(parentId, run);
        queueDelivery(parentId, taskId);
        return null;
      }
    }

    if (status === "succeeded") {
      const classified = settlingResponse!;
      if (historyEntry) historyEntry.responseKind = classified.kind;

      // A returned execution goes back to its gate even when its turn ended
      // without a usable handoff: the owner's loop must not dead-end on a
      // reminder. The gate shows the step's last handoff (none here), which
      // is exactly the "entered manually" state the panel renders.
      const forcedGateId = historyEntry?.returnToStepId ?? null;
      if (forcedGateId) {
        await advanceOnHandoff({
          parentId, parent, run, graph, taskId, runId, activeEntry, historyEntry,
          handoff: null,
          resolved: { kind: "steps", stepIds: [forcedGateId] },
        });
        return null;
      }

      // `delegate` here is a step with no personas (or a block already taken
      // up by an earlier round): no handoff, like any other reply.
      if (classified.kind === "handoff-missing" || classified.kind === "handoff-invalid" || classified.kind === "delegate") {
        // The user stopped the run, or this step: no grace, no reminder —
        // see `settleStoppedExecution`.
        if (await isStopApplied(run, taskId, historyEntry)) {
          await settleStoppedExecution(parentId, run, taskId, historyEntry);
          return null;
        }
        // Not blocked yet — attempt the ONE automatic reminder as an
        // ordinary follow-up turn on the step's own run, rather than
        // blocking the run over a step that may simply have forgotten the
        // handoff format. See `attemptHandoffReminderOrBlock` for the
        // grace and the round-4 review-fix conditions (archived/tombstoned
        // parent or step, already reminded) that instead fall straight to an
        // ordinary block; the send itself happens outside the lock
        // (`deliverHandoffReminder`).
        const reason = classified.kind === "handoff-invalid" ? "handoff-invalid" : "handoff-missing";
        const baseMessage = reason === "handoff-missing"
          ? `step "${stepName}" finished but never emitted a <handoff> block`
          : `step "${stepName}" emitted a <handoff> block agetor couldn't parse: ${classified.error}`;
        const detail = classified.error ?? (reason === "handoff-missing"
          ? "no <handoff> block was found"
          : "the handoff JSON could not be parsed");
        return await attemptHandoffReminderOrBlock({
          parentId, run, taskId, runId, activeEntry, historyEntry, graph, stepName, reason, detail, baseMessage,
        });
      }

      // The settling run carries a handoff but fell outside the attempt
      // window (it started before the last Retry): it can't satisfy this
      // attempt. Nothing to record; the attempt's own run settles later.
      await persist(parentId, run);
      return null;
    }

    // failed / cancelled / orphaned with no handoff to advance on (the
    // outcome-already-recorded idempotency check ran above).
    if (status === "failed") {
      if (historyEntry) {
        historyEntry.responseKind = classifyStepResponse({
          runStatus: status,
          assistantText: "",
          pendingInteractions: pendingInteractionsForRun(taskId, runId),
        }).kind;
      }
      const tail = lastStatusLineFrom(await mainStreamEventsForRun(runId));
      upsertBlocked(run, {
        taskId,
        stepId: activeEntry.stepId,
        kind: "step-failed",
        message: tail ? `step "${stepName}" failed — ${tail}` : `step "${stepName}" failed`,
      });
      if (historyEntry) {
        historyEntry.endedAt = Date.now();
        historyEntry.outcome = "failed";
      }
      await releasePipelineMcp(taskId);
      await persist(parentId, run);
      return null;
    }

    // cancelled / orphaned: clean up any blocked entry for this execution,
    // keep it in `active` (retry finds it there), and mark its history
    // outcome. A `cancelled` settle is a Stop — the pipeline's, or one on
    // this step's own panel — so the execution is marked stopped
    // (`stoppedAt`): a later settle of it (a held step's release, a
    // continuation) must not grace or remind. An `orphaned` settle (agetor
    // restarted mid-turn) is not a stop. Whether this also ends the WHOLE
    // run is {@link closeStoppedExecution}'s call (M5, Major 1 round 3).
    removeBlockedFor(run, taskId);
    clearStepTimers(taskId);
    await cancelHelpersOf(parentId, run, taskId, status === "cancelled" ? "the step was stopped" : "the step was interrupted");
    await releasePipelineMcp(taskId);
    if (historyEntry) {
      historyEntry.endedAt = Date.now();
      historyEntry.outcome = "cancelled";
      historyEntry.responseKind = classifyStepResponse({
        runStatus: status,
        assistantText: "",
        pendingInteractions: pendingInteractionsForRun(taskId, runId),
      }).kind;
      if (status === "cancelled") {
        historyEntry.stoppedAt ??= Date.now();
        historyEntry.stoppedRunId = runId;
      }
    }
    await closeStoppedExecution(parentId, run, taskId);
  } catch (err) {
    await persistReconcileFailure(parentId, taskId, err);
  }
  return null;
}


async function handleRunStatus(
  taskId: string,
  runId: string,
  status: "succeeded" | "failed" | "cancelled" | "orphaned",
  /** A timer-driven re-settle's claim ({@link resettleFromTimer}), checked
   *  once the lock is held: `false` means a Stop (or a newer timer) took the
   *  decision away meanwhile, and nothing is settled. */
  claim?: () => boolean,
): Promise<void> {
  const task = (await tasks.get(taskId));
  const parentId = task?.pipelineParentId;
  if (!task || !parentId) return;
  // L-R1: a delete cascade already owns this parent — nothing here may
  // touch its run (or its worktree) again.
  if (tombstonedPipelineParents.has(parentId)) return;
  if (task.helperOfTaskId) return settleHelper(parentId, taskId, claim);

  const pending = await runExclusive(parentId, async () => {
    if (claim && !claim()) return null;
    return settleStepRun(parentId, taskId, runId, status);
  }).catch((err) => {
    console.warn(`[agetor] pipeline runner failed handling run-status for task ${taskId}:`, err);
    return null;
  });
  // L-R7: the reminder's send happens with the lock RELEASED.
  if (pending) await deliverHandoffReminder(pending);
}

type ColumnGlobalEvent = Extract<GlobalEvent, { kind: "column" }>;

async function handleColumnChange(
  taskId: string,
  column: ColumnId,
  reason: ColumnGlobalEvent["reason"],
): Promise<void> {
  // "pipeline"-reasoned transitions are the runner's OWN column writes
  // (`pipelineUpdateColumn`) — reprocessing them here would be at best
  // redundant, at worst a feedback loop.
  if (reason === "pipeline") return;
  const task = (await tasks.get(taskId));
  const parentId = task?.pipelineParentId;
  if (!task || !parentId) return;
  // L-R1: same bail as `handleRunStatus`.
  if (tombstonedPipelineParents.has(parentId)) return;
  // `blocked` settles too: a stack that runs out of accounts reports no other
  // status the runner takes (`harness-exhausted`), and `settleHelper` waits on
  // its own while a turn or a retry is still pending.
  if (task.helperOfTaskId) {
    if (column === "running") await handleHelperRunning(parentId, taskId);
    else if (column === "ready" || column === "review" || column === "blocked") await settleHelper(parentId, taskId);
    return;
  }

  let pending: PendingReminder | null = null;
  await runExclusive(parentId, async () => {
    try {
      // Major 2: re-read the parent fresh (same rationale as
      // `settleStepRun`) — an archive can race this event through the
      // same per-parent lock. The `blocked`/`running` branches only ever
      // record/clear a block or reset a history entry, so an archived
      // parent still gets its state recorded correctly with no extra
      // guard; the `ready`/`review` branches route into `settleStepRun`,
      // which carries its own archived/tombstoned guards.
      const parent = (await tasks.get(parentId));
      if (!parent || !parent.pipelineRun) return;
      const run = parent.pipelineRun;
      const activeEntry = run.active.find((a) => a.taskId === taskId);
      if (!activeEntry) return;

      if (column === "blocked") {
        const stepName = run.snapshot ? stepNameById(run.snapshot.graph, activeEntry.stepId) : activeEntry.stepId;
        upsertBlocked(run, {
          taskId,
          stepId: activeEntry.stepId,
          kind: "step-blocked",
          message: reasonMessage(reason, stepName),
        });
        await persist(parentId, run);
      } else if (column === "running") {
        const historyEntry = run.history.find((h) => h.taskId === taskId && h.seq === activeEntry.seq);
        let changed = false;
        // A turn starting on a stopped step — the whole run stopped, or this
        // execution stopped on its own. One the user started (a message
        // from the panel, a turn typed in the terminal) resumes it: the
        // user is redirecting the step, and its result continues the
        // pipeline like a one-step Retry would. Anything else (Claude's
        // automatic continuation after a background task, a reminder that
        // raced the Stop) is stopped again — nothing runs on a stopped
        // step's behalf — and the step keeps reading stopped.
        if (run.stopRequestedAt != null || historyEntry?.stoppedAt != null) {
          // The Stop is still landing: every live run of the step is already
          // flagged cancelled, even if a row still reads `running`. Nothing
          // here resumes anything.
          if (await isTaskRunCancelling(taskId)) return;
          // A Resume Return's own out-of-lock send may have started this
          // turn: the runner owns it, not the user. The post-send confirm
          // sees the Stop and cancels it; this event must never resume.
          if (reviewResumeSendsInFlight.has(taskId) || deliveriesInFlight.has(taskId)) return;
          const latest = await currentRunRow(taskId);
          // No turn started since the Stop: the card moved without a new run
          // — the orchestrator's `pullBackParkedTask` pulls a `review` card
          // back to `running`, its current run still `succeeded`, when a
          // background agent of a (possibly stopped, held) step writes
          // again — or this is the stopped run's own event. That is nobody
          // resuming the step: keep the stop, and keep the recorded outcome
          // (no m11 reset) so the settle after the hold's release still
          // reads it as stopped.
          if (!latest || !isTurnSinceStop(latest, historyEntry)) return;
          // Already cancelled by the time this event got the lock — e.g. a
          // Stop that landed while the turn's spawn still held its claim
          // (`consumePendingCancel` killed it before it registered), or the
          // user stopping the turn they had just sent. Nothing ran on the
          // step's behalf: the stop stands, and that run's own `cancelled`
          // settle follows this event. A failed run counts only while it is
          // still the task's current run: `currentRunRow` falls back to the
          // newest listed run when the task points at none, and a failed run
          // the task has moved off is not a turn the user is running.
          if (latest.status === "cancelled") return;
          if (latest.status === "failed" && (await tasks.get(taskId))?.runId !== latest.id) return;
          if (!await turnStartedByUser(taskId, latest, historyEntry)) {
            // Decided by run identity, so the turn may already have ended
            // while this event waited for the lock: only a live one has
            // anything to cancel. Its settle is still recorded as stopped.
            if (latest.status === "running") await cancelLiveRunOfTask(taskId);
            return;
          }
          // A turn the user started — possibly already finished by now (the
          // per-parent lock can be held a while); its settle follows this
          // event and is handled as an ordinary settle of a resumed step.
          if (run.stopRequestedAt != null) await resumeFromStop(run, new Set([taskId]));
          if (historyEntry) {
            historyEntry.stoppedAt = null;
            historyEntry.stoppedRunId = null;
          }
          changed = true;
        }
        // m11: a step task genuinely running again (a manual resend from
        // its own panel, or a retry) clears ANY block that named it —
        // not just a column-reasoned `step-blocked` one, since a
        // handoff-missing/invalid/step-cap-adjacent block naming this task
        // is equally stale the moment it's actually running again — and
        // resets its history record's outcome/endedAt/responseKind (Low,
        // round 4: `responseKind` is stamped fresh by the next settle's own
        // `classifyStepResponse` call — a stale value from the PREVIOUS
        // attempt must not linger and read as this attempt's outcome; the
        // same goes for `handoffRunId`/`handoffFromOtherRun`) so it reads as
        // in-flight, not as whatever it last settled as.
        const beforeLen = run.blocked.length;
        run.blocked = run.blocked.filter((b) => b.taskId !== taskId);
        if (run.blocked.length !== beforeLen) changed = true;
        if (
          historyEntry &&
          (historyEntry.outcome !== null ||
            historyEntry.endedAt !== null ||
            (historyEntry.responseKind ?? null) !== null ||
            (historyEntry.handoffRunId ?? null) !== null ||
            historyEntry.handoffFromOtherRun === true)
        ) {
          historyEntry.outcome = null;
          historyEntry.endedAt = null;
          historyEntry.responseKind = null;
          // Like `responseKind`, the supplying-run breadcrumb describes the
          // latest settle only.
          historyEntry.handoffRunId = null;
          historyEntry.handoffFromOtherRun = false;
          changed = true;
        }
        if (changed) await persist(parentId, run);
      } else if (column === "ready" || column === "review") {
        // H1b (`ready`) / M-R3 (`review`): belt-and-braces settle off the
        // step task's own column transition, so an execution never sits
        // `running` on a settle whose `run-status` event this listener
        // never saw (or that fired before anything was listening). `ready`
        // is where a failed/cancelled/orphaned run lands its task (the done
        // handler, `consumePendingCancel`, the bounded-spawn continuation,
        // boot reconciliation); `review` is where a succeeded run lands it
        // — including `maybeReleaseHeldTask`'s release of a step held by
        // background subagents, which is the ONLY settle a held execution
        // ever gets (its `run-status` event arrived while it was still held
        // and deliberately left it active). The step's current run row is
        // the ground truth ({@link currentRunRow}); the settle body itself is
        // idempotent against the same outcome arriving twice.
        if (await isTaskRunLive(taskId)) return;
        const historyEntry = run.history.find((h) => h.taskId === taskId && h.seq === activeEntry.seq);
        if (historyEntry && historyEntry.outcome !== null) return;
        const latest = await currentRunRow(taskId);
        if (!latest || latest.status === "running") return;
        // The in-flight reminder owns the settle of its own run. A newer
        // run (the continuation) is `latest` once it exists and still has
        // to be classified.
        if (remindersInFlight.get(taskId) === latest.id) return;
        if (column === "review" ? latest.status !== "succeeded" : latest.status === "succeeded") return;
        pending = await settleStepRun(parentId, taskId, latest.id, latest.status);
      }
    } catch (err) {
      await persistReconcileFailure(parentId, taskId, err);
    }
  }).catch((err) => {
    console.warn(`[agetor] pipeline runner failed handling column change for task ${taskId}:`, err);
  });
  // L-R7: the reminder's send happens with the lock RELEASED.
  if (pending) await deliverHandoffReminder(pending);
}

// ---------------------------------------------------------------------------
// Delegation: helper rounds (docs/plans/pipeline-subagents-v2.md,
// docs/architecture/pipelines.md)
//
// A round lives on the execution's history record and is written only under
// the parent's `withPipelineLock`. `deliveredAt: null` means the step is still
// owed its results message; closing a round (cancelHelpersOf) stamps it too,
// meaning nothing more will be sent.
// ---------------------------------------------------------------------------

/** What one round stores of agent-written text: it all lives inside the
 *  parent's `pipeline_run`, which every poll reads. */
const ROUND_LIMITS = {
  taskChars: 2_000,
  summaryChars: 8_000,
  listItems: 30,
  listItemChars: 500,
  errorChars: 500,
  rejected: 8,
  personaChars: 200,
  reasonChars: 300,
  /** Summaries, artifacts and open questions of one execution's helpers. */
  executionResultBytes: 512 * 1024,
} as const;

/** Delegation's own wording for a launch freeze: the reply goes to the step's
 *  agent, so it must not be {@link LAUNCHES_FROZEN_REASON}, which names the
 *  product. */
const DELEGATION_FROZEN_REASON = "no new helpers can start right now: try again in a moment";

/** The last message of a helper that ended without a handoff (D16). */
const HELPER_LAST_MESSAGE_MAX = 2_048;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function clipList(items: string[]): string[] {
  return items.slice(0, ROUND_LIMITS.listItems).map((item) => clip(item, ROUND_LIMITS.listItemChars));
}

function openRounds(historyEntry: PipelineStepRecord | undefined): DelegationRound[] {
  return (historyEntry?.delegations ?? []).filter((r) => r.deliveredAt === null);
}

/** Every helper of the round has ended, so its results can be sent. */
function isRoundComplete(round: DelegationRound): boolean {
  return round.helpers.every((h) => h.status !== "running");
}

/** An active execution that is owed a results message: its helpers are still
 *  working, or the message has not reached it yet. Nothing of the step itself
 *  is live then, yet Stop must find it. */
function isWaitingOnHelpers(run: PipelineRunState, entry: PipelineActiveStep): boolean {
  const historyEntry = run.history.find((h) => h.taskId === entry.taskId && h.seq === entry.seq);
  return historyEntry != null && historyEntry.outcome === null && openRounds(historyEntry).length > 0;
}

function findHelper(
  run: PipelineRunState,
  helperTaskId: string,
): { historyEntry: PipelineStepRecord; round: DelegationRound; helper: DelegationHelper } | null {
  for (const historyEntry of run.history) {
    for (const round of historyEntry.delegations ?? []) {
      const helper = round.helpers.find((h) => h.taskId === helperTaskId);
      if (helper) return { historyEntry, round, helper };
    }
  }
  return null;
}

async function liveHelperTasks(parentId: string): Promise<Task[]> {
  const live: Task[] = [];
  for (const t of await tasks.stepsForParent(parentId)) {
    if (t.helperOfTaskId && t.archivedAt == null && await isAnyRunOfTaskLive(t.id)) live.push(t);
  }
  return live;
}

/**
 * Stop every helper of the pipeline run, or of one step, and close their
 * rounds. Mutates `run`; the caller holds the parent lock and persists. The
 * records are closed first, so a settle arriving for one of these cancels
 * finds nothing left to record or deliver.
 */
async function cancelHelpersOf(
  parentId: string,
  run: PipelineRunState,
  stepTaskId: string | undefined,
  why: string,
): Promise<void> {
  for (const historyEntry of run.history) {
    if (historyEntry.taskId === null || (stepTaskId && historyEntry.taskId !== stepTaskId)) continue;
    for (const round of historyEntry.delegations ?? []) {
      for (const helper of round.helpers) {
        if (helper.status !== "running") continue;
        helper.status = "cancelled";
        helper.error = why;
      }
      round.deliveredAt ??= Date.now();
    }
    clearDeliveryRetry(historyEntry.taskId);
  }
  // By row, not by record: a helper the user resumed after it settled, or one
  // whose record a crash lost, is stopped too.
  for (const t of await tasks.stepsForParent(parentId)) {
    if (!t.helperOfTaskId || t.archivedAt != null) continue;
    if (stepTaskId && t.helperOfTaskId !== stepTaskId) continue;
    clearStepTimers(t.id);
    cancelPendingForTask(t.id, why);
    await cancelFxAutoResume(t.id, "stopped");
    await cancelHarnessRetryForTask(t.id);
    if (!await isAnyRunOfTaskLive(t.id) && !await isHeldByBackgroundAgents(t.id)) continue;
    const runId = (await tasks.get(t.id))?.runId;
    if (runId) await appendRunStatusLine(t.id, runId, `helper stopped: ${why}`);
    await cancelLiveRunOfTask(t.id);
  }
}

// --- Opening a round -------------------------------------------------------

type DelegationOutcome = Awaited<ReturnType<PipelineMcpDeps["requestDelegation"]>>;

function stepPersonas(run: PipelineRunState, stepId: string): AgentProfileSnapshot[] {
  const snapshot = run.snapshot;
  const step = snapshot?.graph.steps.find((s) => s.id === stepId);
  return (step?.subagents.profileIds ?? [])
    .map((id) => snapshot!.profiles[id])
    .filter((p): p is AgentProfileSnapshot => p !== undefined);
}

/** A profile id first, then a case-folded name (D18). A string is the reason
 *  it matched nothing. */
function resolvePersona(personas: AgentProfileSnapshot[], wanted: string): AgentProfileSnapshot | string {
  const byId = personas.find((p) => p.id === wanted);
  if (byId) return byId;
  const name = wanted.trim().toLowerCase();
  const byName = personas.filter((p) => p.name.trim().toLowerCase() === name);
  if (byName.length > 1) return "ambiguous persona name: use the persona id";
  return byName[0] ?? "unknown persona";
}

/** Insert and start one helper into the step's own worktree. A launch that
 *  fails settles the record here: no run event may ever follow. */
async function launchHelper(
  parent: Task,
  run: PipelineRunState,
  stepTask: Task,
  stepName: string,
  roundSeq: number,
  helper: DelegationHelper,
  profile: AgentProfileSnapshot,
  prompt: string,
): Promise<void> {
  try {
    const now = Date.now();
    // Before the row exists: no card can register for the helper without its
    // parent known.
    notePipelineParent(helper.taskId, parent.id);
    await tasks.insert({
      id: helper.taskId,
      title: `${run.pipelineName} · ${stepName} · ${profile.name}`,
      prompt,
      column: "ready",
      agent: profile.harness,
      workdir: stepTask.workdir,
      isolation: stepTask.isolation,
      taskType: stepTask.taskType,
      branch: stepTask.branch,
      branchSource: stepTask.branchSource,
      worktreePath: stepTask.worktreePath,
      checkoutBranch: stepTask.checkoutBranch ?? null,
      baseRef: stepTask.baseRef,
      baseBranch: stepTask.baseBranch ?? null,
      prs: [],
      repositories: withoutPrs(stepTask.repositories ?? []),
      multiRepo: isMultiRepoTask(stepTask),
      issueRepoPath: stepTask.issueRepoPath ?? null,
      prUrl: null,
      issueUrl: null,
      mode: profile.mode,
      model: profile.model,
      effort: profile.effort ?? defaultEffortFor(profile.harnessKind, profile.model, profile.harness),
      speed: profile.speed,
      maxMode: profile.maxMode,
      opencodeServer: profile.opencodeServer ?? "shared",
      agentProfileId: profile.id,
      agentProfile: profile,
      references: parent.references ?? [],
      backlog: [],
      draft: null,
      plans: [],
      todoProgress: null,
      runId: null,
      hasOpenableRun: false,
      pendingInteractionCount: 0,
      openTerminalCount: 0,
      pipelineId: null,
      pipelineRun: null,
      pipelineParentId: parent.id,
      pipelineStepId: null,
      helperOfTaskId: stepTask.id,
      helperRound: roundSeq,
      helperProfileId: profile.id,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    });
    const started = await startTask(helper.taskId);
    if (tombstonedPipelineParents.has(parent.id) || !(await tasks.get(parent.id))) {
      await deleteTask(helper.taskId, { fromPipeline: true });
      return;
    }
    if ("error" in started) {
      helper.status = "failed";
      helper.error = clip(started.error, ROUND_LIMITS.errorChars);
    }
  } catch (err) {
    helper.status = "failed";
    helper.error = clip(err instanceof Error ? err.message : String(err), ROUND_LIMITS.errorChars);
  }
}

/**
 * Record one round on the execution and launch its helpers. The caller holds
 * the parent lock, so a Stop, delete or archive queues behind every launch.
 * Persona and cap checks live here alone. `parsed.ok === false` is a
 * `<delegate>` block that didn't parse: it becomes a round of one rejection,
 * which the results message reports.
 */
async function openDelegationRound(
  parent: Task,
  run: PipelineRunState,
  activeEntry: PipelineActiveStep,
  historyEntry: PipelineStepRecord,
  source: DelegationRound["source"],
  parsed: DelegationParseResult,
): Promise<DelegationOutcome> {
  const stepTask = await tasks.get(activeEntry.taskId);
  const step = run.snapshot?.graph.steps.find((s) => s.id === activeEntry.stepId);
  if (!stepTask || !step) return { ok: false, error: "this step is not active" };
  const personas = stepPersonas(run, step.id);
  if (personas.length === 0) return { ok: false, error: "this step has no helpers to delegate to" };
  const rounds = historyEntry.delegations ?? [];
  // The cap is the execution's (D18, owner decision): a Retry does not reset
  // it, and the refusal says so once one has happened. There is no limit on
  // rounds or on helpers running at once (owner decision, 2026-12-03).
  const sinceRetry = historyEntry.attemptStartedAt;

  const roundSeq = (rounds.at(-1)?.seq ?? 0) + 1;
  // Every helper ever launched for this execution counts, ended ones included.
  const launched = rounds.reduce((n, r) => n + r.helpers.length, 0);
  const cap = step.subagents.cap;
  // The project's limit is the task's: its steps, and every helper of any of them.
  const maxAgents = parent.crewId ? ((await crews.get(parent.crewId))?.maxAgents ?? null) : null;
  const used = agentSteps(run.snapshot!.graph) + run.history.reduce((n, h) => n + (h.delegations ?? []).reduce((m, r) => m + r.helpers.length, 0), 0);
  const capReason = sinceRetry && rounds.some((r) => r.requestedAt < sinceRetry && r.helpers.length > 0)
    ? "cap reached (it counts helpers launched before the Retry)"
    : "cap reached";
  const rejected: DelegationRound["rejected"] = parsed.ok ? [] : [{ persona: "", reason: parsed.error }];
  const accepted: { helper: DelegationHelper; profile: AgentProfileSnapshot; prompt: string }[] = [];
  for (const request of parsed.ok ? parsed.requests : []) {
    const profile = resolvePersona(personas, request.persona);
    if (typeof profile === "string") {
      rejected.push({ persona: request.persona, reason: profile });
      continue;
    }
    // A helper runs in its persona's own mode, whatever the step's is (owner
    // decision), as long as its agent offers it. A mode it doesn't offer is
    // refused: falling back to a default could be the more permissive one.
    if (profile.mode !== null && !supportedModes(profile.harnessKind, profile.model).some((m) => m.id === profile.mode)) {
      rejected.push({ persona: request.persona, reason: "this persona's mode isn't offered by its agent: edit the agent's mode" });
      continue;
    }
    if (cap !== null && launched + accepted.length >= cap) {
      rejected.push({ persona: request.persona, reason: capReason });
      continue;
    }
    if (maxAgents !== null && used + accepted.length >= maxAgents) {
      rejected.push({ persona: request.persona, reason: `the project allows ${maxAgents} Agents in one task, and this one uses that many` });
      continue;
    }
    const prompt = composeHelperPrompt({
      pipelineName: run.pipelineName,
      stepName: step.name,
      personaName: profile.name,
      task: request.task,
      context: request.context,
    });
    const overage = stepLaunchPromptOverage(profile, prompt, parent.references ?? [], stepTask);
    if (overage) {
      rejected.push({
        persona: request.persona,
        reason: `the task is too long for this persona's agent (${overage.bytes} bytes, limit ${overage.limit})`,
      });
      continue;
    }
    accepted.push({
      helper: {
        taskId: randomUUID(),
        profileId: profile.id,
        persona: profile.name,
        task: clip(request.task, ROUND_LIMITS.taskChars),
        status: "running",
      },
      profile,
      prompt,
    });
  }

  const round: DelegationRound = {
    seq: roundSeq,
    requestedAt: Date.now(),
    source,
    nonce: randomHandoffNonce(),
    helpers: accepted.map((a) => a.helper),
    rejected: rejected.slice(0, ROUND_LIMITS.rejected).map((r) => ({
      persona: clip(r.persona, ROUND_LIMITS.personaChars),
      reason: clip(r.reason, ROUND_LIMITS.reasonChars),
    })),
    // The tool's caller reads a wholly rejected request in the reply itself;
    // a block's author only ever sees the results message.
    deliveredAt: source === "mcp" && accepted.length === 0 ? Date.now() : null,
  };
  historyEntry.delegations = [...rounds, round];
  // Recorded before any launch: a crash in between leaves a record that boot
  // reconcile fails, never a helper nothing knows about.
  await persist(parent.id, run);
  for (const a of accepted) {
    if (tombstonedPipelineParents.has(parent.id)) break;
    await launchHelper(parent, run, stepTask, step.name, roundSeq, a.helper, a.profile, a.prompt);
  }
  if (!tombstonedPipelineParents.has(parent.id)) await persist(parent.id, run);
  return {
    ok: true,
    round: roundSeq,
    accepted: accepted.map((a) => ({ helperId: a.helper.taskId, persona: a.helper.persona })),
    rejected: round.rejected,
  };
}

/** A step's own task: never a helper (helpers don't delegate), never the
 *  pipeline parent or an ordinary task. */
function isDelegatingStepTask(task: Task | null): task is Task & { pipelineParentId: string } {
  return task != null && task.pipelineParentId != null && task.pipelineStepId != null && !task.helperOfTaskId;
}

const NOT_A_STEP = "only a pipeline step can delegate";

/** The `delegate` tool (`PipelineMcpDeps`). Returns once the helpers are
 *  launched; their results arrive as a later message to the step. */
export const requestDelegation: PipelineMcpDeps["requestDelegation"] = async (stepTaskId, requests, source) => {
  const step = await tasks.get(stepTaskId);
  if (!isDelegatingStepTask(step)) return { ok: false, error: NOT_A_STEP };
  const parentId = step.pipelineParentId;
  const outcome = await runExclusive(parentId, async (): Promise<DelegationOutcome> => {
    if (launchesFrozen()) return { ok: false, error: DELEGATION_FROZEN_REASON };
    const parent = await tasks.get(parentId);
    const run = parent?.pipelineRun;
    if (tombstonedPipelineParents.has(parentId) || !parent || parent.archivedAt != null || !run) {
      return { ok: false, error: "this step is not active" };
    }
    const activeEntry = run.active.find((a) => a.taskId === stepTaskId);
    const historyEntry = activeEntry
      && run.history.find((h) => h.taskId === stepTaskId && h.seq === activeEntry.seq);
    if (!activeEntry || !historyEntry || historyEntry.outcome !== null) {
      return { ok: false, error: "this step is not active" };
    }
    if (run.stopRequestedAt != null || historyEntry.stoppedAt != null || await isTaskRunCancelling(stepTaskId)) {
      return { ok: false, error: "this step was stopped" };
    }
    // A tool call comes from a running turn; anything else is a stale caller.
    if (source === "mcp" && !await isAnyRunOfTaskLive(stepTaskId)) return { ok: false, error: "this step is not running" };
    return openDelegationRound(parent, run, activeEntry, historyEntry, source, { ok: true, requests });
  });
  // Nothing may be left running to trigger it (every request rejected or
  // failed to launch).
  if (outcome.ok) queueDelivery(parentId, stepTaskId);
  return outcome;
};

/** The `helper_status` tool: this step's own helpers. */
export const helperStatus: PipelineMcpDeps["helperStatus"] = async (stepTaskId, helperIds) => {
  const step = await tasks.get(stepTaskId);
  if (!isDelegatingStepTask(step)) return { error: NOT_A_STEP };
  const run = (await tasks.get(step.pipelineParentId))?.pipelineRun;
  const helpers = (run?.history ?? [])
    .filter((h) => h.taskId === stepTaskId)
    .flatMap((h) => h.delegations ?? [])
    .flatMap((r) => r.helpers);
  return helperIds && helperIds.length > 0 ? helpers.filter((h) => helperIds.includes(h.taskId)) : helpers;
};

/**
 * The `<delegate>` block of this attempt that no round has taken up yet: the
 * newest one among the runs that ended after the latest round was asked for.
 * Looking past the settling run covers a block whose turn a continuation
 * overlapped; the time bound keeps the second settle of one turn from
 * launching its block twice. A run that opened a round through the tool has
 * delegated already: a block it wrote as well is the same request.
 */
async function pendingDelegateBlock(
  taskId: string,
  historyEntry: PipelineStepRecord,
  succeededRunId: string,
): Promise<DelegationParseResult | null> {
  const rounds = historyEntry.delegations ?? [];
  const since = Math.max(0, ...rounds.map((r) => r.requestedAt));
  const candidates = (await runs.listForTask(taskId)).map((r) =>
    r.id === succeededRunId ? { ...r, status: "succeeded" as const, endedAt: r.endedAt ?? Date.now() } : r,
  );
  for (const id of handoffLookbackOrder(candidates, attemptWindowStart(historyEntry))) {
    const row = candidates.find((r) => r.id === id)!;
    if ((row.endedAt as number) <= since) continue;
    const usedTool = rounds.some((r) =>
      r.source === "mcp" && r.requestedAt >= row.startedAt && r.requestedAt <= (row.endedAt as number));
    if (usedTool) continue;
    const parsed = await parsedRunDelegateBlock(id);
    if (parsed) return parsed;
  }
  return null;
}

// --- Helper settles ---------------------------------------------------------

/** What a helper's ended run says about it (D16), or null while it is waiting
 *  for the user's answer. */
async function helperOutcome(
  helperTaskId: string,
  runId: string,
  status: "succeeded" | "failed" | "cancelled" | "orphaned",
): Promise<Pick<DelegationHelper, "status" | "summary" | "artifacts" | "openQuestions" | "error"> | null> {
  if (status === "cancelled") return { status: "cancelled" };
  if (status === "orphaned") return { status: "failed", error: "interrupted" };
  if (status === "failed") {
    const tail = lastStatusLineFrom(await mainStreamEventsForRun(runId));
    return { status: "failed", error: clip(tail ?? "the helper's run failed", ROUND_LIMITS.errorChars) };
  }
  const supplier = await findHandoffSupplier(helperTaskId, undefined, new Map(), runId);
  if (supplier) {
    const { handoff } = supplier;
    const blocked = supplier.kind === "handoff-blocked";
    return {
      status: blocked ? "failed" : "succeeded",
      summary: clip(handoff.summary, ROUND_LIMITS.summaryChars),
      artifacts: clipList(handoff.artifacts),
      openQuestions: clipList(handoff.openQuestions),
      ...(blocked
        ? { error: clip(`${HELPER_BLOCKED_ERROR_PREFIX}${handoff.reason.trim() || "no reason given"}`, ROUND_LIMITS.errorChars) }
        : {}),
    };
  }
  if (pendingInteractionsForRun(helperTaskId, runId) > 0) return null;
  const last = assistantSegmentsFrom(await mainStreamEventsForRun(runId)).at(-1);
  return {
    status: "failed",
    error: HELPER_NO_HANDOFF_ERROR,
    ...(last ? { summary: clipHelperSummary(last, HELPER_NO_HANDOFF_ERROR, HELPER_LAST_MESSAGE_MAX) } : {}),
  };
}

/** `outcome` cut to what the execution's other helper results left of its
 *  budget: they all live in the parent's `pipeline_run`. */
function withinResultBudget<T extends Pick<DelegationHelper, "summary" | "error" | "artifacts" | "openQuestions">>(
  historyEntry: PipelineStepRecord,
  outcome: T,
): T {
  const bytes = (h: Pick<DelegationHelper, "summary" | "artifacts" | "openQuestions">) =>
    Buffer.byteLength(JSON.stringify([h.summary, h.artifacts, h.openQuestions]));
  const used = (historyEntry.delegations ?? [])
    .flatMap((r) => r.helpers)
    .filter((h) => h.summary || h.artifacts?.length || h.openQuestions?.length)
    .reduce((n, h) => n + bytes(h), 0);
  const left = ROUND_LIMITS.executionResultBytes - used;
  if (bytes(outcome) <= left) return outcome;
  return {
    ...outcome,
    ...(outcome.summary
      ? { summary: clipHelperSummary(outcome.summary, outcome.error, Math.max(0, Math.floor(left / 3))) }
      : {}),
    ...(outcome.artifacts ? { artifacts: [] } : {}),
    ...(outcome.openQuestions ? { openQuestions: [] } : {}),
  };
}

/** Helper task id → the pending look at whether it is still going to continue
 *  by itself (an fx auto-resume, a harness-stack retry). One that is cancelled,
 *  capped or cannot start reports nothing the runner hears. */
const selfResumeRechecks = new Map<string, ReturnType<typeof setTimeout>>();
/** The gaps between looks: a continuation can be hours away, so they widen
 *  to the last one. */
const SELF_RESUME_RECHECK_DELAYS_MS = [500, 1_000, 2_000, 5_000];

/** The look itself runs outside the parent lock (it only reads the helper's
 *  row); the lock is taken once the schedule is gone, to settle. */
function scheduleSelfResumeRecheck(parentId: string, helperTaskId: string): void {
  if (selfResumeRechecks.has(helperTaskId)) return;
  const probe = (attempt: number): void => {
    const delay = SELF_RESUME_RECHECK_DELAYS_MS[Math.min(attempt, SELF_RESUME_RECHECK_DELAYS_MS.length - 1)]!;
    const timer = setTimeout(() => {
      void (async () => {
        const pending = await mayAutoResumeFx(helperTaskId) || await mayContinueOnHarnessStack(helperTaskId);
        // The read yielded: a cancel or a newer probe may own the slot now.
        if (selfResumeRechecks.get(helperTaskId) !== timer) return;
        if (pending) {
          probe(attempt + 1);
          return;
        }
        selfResumeRechecks.delete(helperTaskId);
        await settleHelper(parentId, helperTaskId);
      })().catch((err: unknown) => {
        selfResumeRechecks.delete(helperTaskId);
        console.warn(`[agetor] pipeline runner resume recheck failed for helper task ${helperTaskId}:`, err);
      });
    }, delay);
    timer.unref?.();
    selfResumeRechecks.set(helperTaskId, timer);
  };
  probe(0);
}

/**
 * A helper's turn ended (or its card moved): record how it did on its round
 * and offer the round for delivery. Helpers get no reminder. Reads the
 * helper's CURRENT run, so the event that led here may be about an older one.
 */
async function settleHelper(parentId: string, helperTaskId: string, claim?: () => boolean): Promise<void> {
  await runExclusive(parentId, async () => {
    if (claim && !claim()) return;
    if (launchesFrozen() || tombstonedPipelineParents.has(parentId)) return;
    const run = (await tasks.get(parentId))?.pipelineRun;
    const found = run && findHelper(run, helperTaskId);
    if (!run || !found) return;
    const { historyEntry, helper } = found;
    if (helper.status !== "running") return;
    if (await isHeldByBackgroundAgents(helperTaskId)) return;
    if (await isAnyRunOfTaskLive(helperTaskId)) {
      scheduleWaitRecheck(helperTaskId);
      return;
    }
    // The run row is read BEFORE the stack is asked (see
    // `mayContinueOnHarnessStack`): a `blocked` card can be handled before the
    // retry is armed. Nothing is emitted if that retry is then cancelled or
    // given up, so look again.
    const row = await currentRunRow(helperTaskId);
    if (await mayContinueOnHarnessStack(helperTaskId)) {
      scheduleSelfResumeRecheck(parentId, helperTaskId);
      return;
    }
    const status = row ? terminalRunStatus(row.status) : null;
    if (!row || !status) return;
    // A paused fx response that continues itself is not over either.
    if (status === "failed" && await mayAutoResumeFx(helperTaskId)) {
      scheduleSelfResumeRecheck(parentId, helperTaskId);
      return;
    }
    const outcome = await helperOutcome(helperTaskId, row.id, status);
    if (!outcome) return;
    Object.assign(helper, withinResultBudget(historyEntry, outcome));
    await persist(parentId, run);
    queueDelivery(parentId, historyEntry.taskId!);
  }).catch((err) => {
    console.warn(`[agetor] pipeline runner failed settling helper task ${helperTaskId}:`, err);
  });
}

/** A turn starting on a helper whose result is already recorded (or whose step
 *  is over or stopped) runs only if the user asked for it; its result is
 *  never collected either way. */
async function handleHelperRunning(parentId: string, helperTaskId: string): Promise<void> {
  await runExclusive(parentId, async () => {
    const run = (await tasks.get(parentId))?.pipelineRun;
    if (!run) return;
    const found = findHelper(run, helperTaskId);
    const wanted = found
      && found.helper.status === "running"
      && found.historyEntry.outcome === null
      && found.historyEntry.stoppedAt == null
      && run.stopRequestedAt == null;
    if (wanted || await isTaskRunCancelling(helperTaskId)) return;
    const latest = await currentRunRow(helperTaskId);
    if (latest?.status !== "running" || await turnStartedByUser(helperTaskId, latest, undefined)) return;
    await cancelLiveRunOfTask(helperTaskId);
  }).catch((err) => {
    console.warn(`[agetor] pipeline runner failed handling a turn of helper task ${helperTaskId}:`, err);
  });
}

/** Stop on a held helper (its turn had succeeded): that helper alone is
 *  cancelled, and the rest of its round still delivers. */
async function handleHeldHelperStopped(parentId: string, helperTaskId: string): Promise<void> {
  await runExclusive(parentId, async () => {
    const run = (await tasks.get(parentId))?.pipelineRun;
    const found = run && findHelper(run, helperTaskId);
    if (!run || !found || found.helper.status !== "running") return;
    found.helper.status = "cancelled";
    await persist(parentId, run);
    queueDelivery(parentId, found.historyEntry.taskId!);
  });
}

// --- Delivery (D14) ----------------------------------------------------------

/** A results message claimed under the parent lock and sent outside it, like
 *  the handoff reminder. */
interface PendingDelivery {
  parentId: string;
  taskId: string;
  seq: number;
  roundSeq: number;
  runId: string;
  text: string;
  comments: SavedPageComment[];
}

/** Step tasks with a results message being sent: the claim that keeps a round
 *  from being delivered twice. */
const deliveriesInFlight = new Set<string>();
/** Why Advance and Retry refuse a step whose results message is on its way. */
const RESULTS_SENDING_ERROR = "helper results are being sent to this step — try again in a moment";
/** Backoff of a results message that didn't get through, by step task id. */
const deliveryRetries = new Map<string, { attempts: number; timer: ReturnType<typeof setTimeout> | null }>();
let resultsSend: typeof sendInput | null = null;

function clearDeliveryRetry(taskId: string): void {
  const retry = deliveryRetries.get(taskId);
  if (retry?.timer) clearTimeout(retry.timer);
  deliveryRetries.delete(taskId);
}

/** Arm the next attempt; false once the backoff is spent (the next settle of
 *  the step starts it over). */
function scheduleDeliveryRetry(parentId: string, taskId: string): boolean {
  const retry = deliveryRetries.get(taskId) ?? { attempts: 0, timer: null };
  if (retry.timer) return true;
  const delay = busyRecheckDelaysMs[retry.attempts];
  if (delay === undefined) {
    deliveryRetries.delete(taskId);
    return false;
  }
  retry.attempts += 1;
  retry.timer = setTimeout(() => {
    retry.timer = null;
    if (deliveryRetries.get(taskId) === retry) queueDelivery(parentId, taskId);
  }, delay);
  retry.timer.unref?.();
  deliveryRetries.set(taskId, retry);
  return true;
}

/**
 * Under the parent lock: the oldest complete round the idle step is owed, if
 * one can go out now. Whatever makes it wait (the step is live, held or asking
 * the user; a helper still works) ends in a settle that asks again.
 */
async function claimDelivery(parentId: string, taskId: string): Promise<PendingDelivery | null> {
  if (launchesFrozen() || tombstonedPipelineParents.has(parentId)) return null;
  if (deliveriesInFlight.has(taskId) || remindersInFlight.has(taskId) || deliveryRetries.get(taskId)?.timer) return null;
  const parent = await tasks.get(parentId);
  const run = parent?.pipelineRun;
  if (!parent || parent.archivedAt != null || !run?.snapshot || run.stopRequestedAt != null) return null;
  const activeEntry = run.active.find((a) => a.taskId === taskId);
  const historyEntry = activeEntry && run.history.find((h) => h.taskId === taskId && h.seq === activeEntry.seq);
  if (!activeEntry || !historyEntry || historyEntry.outcome !== null || historyEntry.stoppedAt != null) return null;
  const round = openRounds(historyEntry).find(isRoundComplete);
  if (!round) return null;
  if (await isAnyRunOfTaskLive(taskId) || await isHeldByBackgroundAgents(taskId)) return null;
  if (listPendingForTask(taskId).length > 0) return null;
  // Only on top of a turn that succeeded: a stopped or failed one is the
  // settle's to record first (it may not have been yet after a restart).
  const row = await currentRunRow(taskId);
  if (row?.status !== "succeeded" || await isTaskRunCancelling(taskId)) return null;
  // The step already handed off: its settle takes that, not more results.
  const canDelegate = stepPersonas(run, activeEntry.stepId).length > 0;
  if (await findHandoffSupplier(taskId, historyEntry, new Map(), undefined, canDelegate)) return null;
  const comments = await commentsOfHelpers(parentId, run, round.helpers.map((h) => h.taskId));
  const text = composeHelperResultsMessage(round, stepNameById(run.snapshot.graph, activeEntry.stepId), comments);
  deliveriesInFlight.add(taskId);
  return { parentId, taskId, seq: activeEntry.seq, roundSeq: round.seq, runId: row.id, text, comments };
}

/** Send outside the lock, then record under it. `deliveredAt` is stamped only
 *  for a message that got through. The send is verbatim: the message carries
 *  agent-written text, so nothing in it is expanded and a refused one is left
 *  nowhere but here, to be sent again. */
/** Test seam: runs just before a delivered turn with nothing to work for is
 *  cancelled. */
let beforeStaleCancel: (() => Promise<void>) | null = null;

async function sendDelivery(p: PendingDelivery): Promise<void> {
  let sent: Awaited<ReturnType<typeof sendInput>>;
  try {
    sent = await (resultsSend ?? sendInput)(p.runId, p.text, { onlyIfIdle: true, verbatim: true });
  } catch (err) {
    sent = { delivered: false, reason: err instanceof Error ? err.message : String(err) };
  }
  let stopRun: string | null = null;
  let resettleRun: string | null = null;
  const record = () => runExclusive(p.parentId, async () => {
    const run = tombstonedPipelineParents.has(p.parentId) ? null : (await tasks.get(p.parentId))?.pipelineRun;
    const historyEntry = run?.history.find((h) => h.taskId === p.taskId && h.seq === p.seq);
    const round = historyEntry?.delegations?.find((r) => r.seq === p.roundSeq);
    // Closed while the message was on its way (Stop, Retry, Advance, delete):
    // the turn it started has nothing to work for.
    if (!run || !historyEntry || !round || round.deliveredAt !== null) {
      if (sent.delivered) stopRun = sent.runId;
      return;
    }
    if (sent.delivered) {
      round.deliveredAt = Date.now();
      clearDeliveryRetry(p.taskId);
      await takeComments(p.comments, p.taskId);
      await persist(p.parentId, run);
      resettleRun = sent.runId;
      return;
    }
    // A live run settles, and that settle sends again.
    if (await isAnyRunOfTaskLive(p.taskId) || scheduleDeliveryRetry(p.parentId, p.taskId)) return;
    const activeEntry = run.active.find((a) => a.taskId === p.taskId && a.seq === p.seq);
    if (!activeEntry || !run.snapshot) return;
    upsertBlocked(run, {
      taskId: p.taskId,
      stepId: activeEntry.stepId,
      kind: "step-blocked",
      message: `could not send the helper results to step "${stepNameById(run.snapshot.graph, activeEntry.stepId)}"`
        + (sent.reason ? `: ${sent.reason}` : "") + " — retry to send them again",
      delivery: true,
    });
    await persist(p.parentId, run);
  });
  // The claim marks the results turn as the runner's own (`turnStartedByUser`
  // and the running-column handler), so it is held until a turn that has
  // nothing to work for is cancelled: released earlier, that turn would read as
  // the user resuming a stopped step.
  try {
    await record();
    const stale = stopRun ? await runs.get(stopRun) : null;
    // Only that run: a newer turn of the step must not be caught by this.
    if (stale?.status === "running") {
      await beforeStaleCancel?.();
      await cancelRun(stale.id);
    }
  } finally {
    deliveriesInFlight.delete(p.taskId);
  }
  // The results turn can end before the stamp; its settle then saw the round
  // still open and left the step waiting.
  const row = resettleRun ? await runs.get(resettleRun) : null;
  const status = row ? terminalRunStatus(row.status) : null;
  if (row && status) await handleRunStatus(p.taskId, row.id, status);
}

async function attemptDelivery(parentId: string, taskId: string): Promise<void> {
  const pending = await runExclusive(parentId, () => claimDelivery(parentId, taskId));
  if (pending) await sendDelivery(pending);
}

function queueDelivery(parentId: string, taskId: string): void {
  void attemptDelivery(parentId, taskId).catch((err) => {
    console.warn(`[agetor] pipeline runner failed delivering helper results to task ${taskId}:`, err);
  });
}

/**
 * Boot (or missed-event) self-heal for helpers: one that isn't live is settled
 * from its run, or failed as interrupted when it has none to read; helpers of
 * a stopped step are stopped. `owed` names the steps with a round still open:
 * the caller offers delivery once it has recorded their own runs' outcomes.
 */
async function reconcileHelpers(parentId: string): Promise<{ count: number; owed: string[] }> {
  return runExclusive(parentId, async () => {
    const owed: string[] = [];
    const run = (await tasks.get(parentId))?.pipelineRun;
    if (!run) return { count: 0, owed };
    let count = 0;
    for (const historyEntry of run.history) {
      const rounds = openRounds(historyEntry);
      if (historyEntry.taskId === null || rounds.length === 0) continue;
      if (run.stopRequestedAt != null || historyEntry.stoppedAt != null) {
        await cancelHelpersOf(parentId, run, historyEntry.taskId, "the step was stopped");
        count++;
        continue;
      }
      for (const helper of rounds.flatMap((r) => r.helpers)) {
        if (helper.status !== "running") continue;
        if (await isAnyRunOfTaskLive(helper.taskId) || await isHeldByBackgroundAgents(helper.taskId)) continue;
        const row = await currentRunRow(helper.taskId);
        if (await mayContinueOnHarnessStack(helper.taskId)) {
          scheduleSelfResumeRecheck(parentId, helper.taskId);
          continue;
        }
        const status = row ? terminalRunStatus(row.status) : null;
        if (status === "failed" && await mayAutoResumeFx(helper.taskId)) {
          scheduleSelfResumeRecheck(parentId, helper.taskId);
          continue;
        }
        const outcome = row && status
          ? await helperOutcome(helper.taskId, row.id, status)
          : { status: "failed" as const, error: "interrupted" };
        if (!outcome) continue;
        Object.assign(helper, withinResultBudget(historyEntry, outcome));
        count++;
      }
      owed.push(historyEntry.taskId);
    }
    if (count > 0) await persist(parentId, run);
    return { count, owed };
  });
}

// ---------------------------------------------------------------------------
// Boot-time (or test-time) self-heal for a missed settle (M16)
// ---------------------------------------------------------------------------

/** Record `taskId`'s active execution as failed with "step never started" —
 *  used by {@link reconcilePipelineRuns} for an active entry whose task has
 *  no run row at all (the insert landed but `startTask` itself never
 *  actually produced a run, e.g. a crash between the two). */
async function markStepNeverStarted(parentId: string, taskId: string): Promise<void> {
  const parent = (await tasks.get(parentId));
  if (!parent || !parent.pipelineRun) return;
  const run = parent.pipelineRun;
  const idx = run.active.findIndex((a) => a.taskId === taskId);
  if (idx === -1) return;
  const entry = run.active[idx]!;
  const stepName = run.snapshot ? stepNameById(run.snapshot.graph, entry.stepId) : entry.stepId;
  upsertBlocked(run, { taskId, stepId: entry.stepId, kind: "step-failed", message: `step "${stepName}" never started` });
  const h = run.history.find((x) => x.taskId === taskId && x.seq === entry.seq);
  if (h) {
    h.endedAt = Date.now();
    h.outcome = "failed";
  }
  checkJoinIncomplete(run);
  await persist(parentId, run);
}

/**
 * Self-heal pass for a step settle the runner's `subscribeGlobal` listener
 * never saw — the boot-time case (`index.ts`/`headless.ts` call this right
 * after `reconcileOrphans()`, per the module doc) where `reconcileOrphans`
 * itself already re-emitted `run-status`/`column` events for anything it
 * touched (so most cases are already handled by the time this runs), plus
 * any edge case where a step's run genuinely resolved with nobody listening
 * (e.g. in tests, or a process crash between the run settling and this
 * runner's own handler completing).
 *
 * For every non-archived pipeline parent whose run is `running` (or
 * `blocked` with at least one still-`active` execution), walks every active
 * entry: skips it if `isAnyRunOfTaskLive` says it's genuinely still busy;
 * otherwise reads that step task's latest run row and feeds it through the
 * exact same settle path `handleRunStatus` uses for a live event
 * (`succeeded`/`failed`/`cancelled`/`orphaned`), or — no run row at all —
 * marks it `step-failed` "never started". Each entry's own handling is
 * wrapped so a throw records a `step-failed` block (via
 * `persistReconcileFailure`) instead of silently leaving that one execution
 * stuck forever while the rest of the sweep continues. Returns how many
 * entries this pass actually reconciled.
 */
export async function reconcilePipelineRuns(): Promise<number> {
  let count = 0;
  const parents = (await tasks.list()).filter((t) => {
    if (t.pipelineId == null || t.pipelineParentId != null || t.archivedAt != null || !t.pipelineRun) return false;
    const status = t.pipelineRun.status;
    return (
      status === "running"
      || (status === "blocked" && t.pipelineRun.active.length > 0)
      // A review run with a live sibling: a settle the listener missed must
      // still be swept. A gate-only run has nothing to sweep and must never
      // be flipped to done.
      || (status === "review" && t.pipelineRun.active.length > 0)
    );
  });

  for (const parent of parents) {
    // One unreadable record must not leave every later pipeline unswept.
    let owed: string[] = [];
    try {
      const helpers = await reconcileHelpers(parent.id);
      count += helpers.count;
      owed = helpers.owed;
    } catch (err) {
      console.warn(`[agetor] pipeline runner failed reconciling the helpers of task ${parent.id}:`, err);
    }
    const activeSnapshot = parent.pipelineRun!.active.slice();
    for (const a of activeSnapshot) {
      if (await isAnyRunOfTaskLive(a.taskId)) continue;
      try {
        const latest = await currentRunRow(a.taskId);
        if (!latest) {
          await runExclusive(parent.id, async () => markStepNeverStarted(parent.id, a.taskId));
          count++;
        } else if (latest.status !== "running") {
          await handleRunStatus(a.taskId, latest.id, latest.status);
          count++;
        }
      } catch (err) {
        await runExclusive(parent.id, async () => await persistReconcileFailure(parent.id, a.taskId, err)).catch(() => {});
      }
    }
    for (const taskId of owed) queueDelivery(parent.id, taskId);
  }
  await sweepPipelineMcpFiles(isAnyRunOfTaskLive);
  return count;
}

/**
 * Whether `latest` (the step task's current run) began after the latest Stop
 * of this execution — decided by run identity: any run other than the one the
 * Stop applied to ({@link PipelineStepRecord.stoppedRunId}) is new, whatever
 * its status by now. Without a recorded run (a row written before the field,
 * or a step with no run when the pipeline's Stop was pressed) the current run
 * still `running` is the best evidence of a new turn.
 */
function isTurnSinceStop(latest: Run, historyEntry: PipelineStepRecord | undefined): boolean {
  const stoppedRunId = historyEntry?.stoppedRunId ?? null;
  if (stoppedRunId !== null) return latest.id !== stoppedRunId;
  return latest.status === "running";
}

/**
 * Whether `latest`, a run of step task `taskId` that just started, is a turn
 * the user started: a message sent from the panel (or a Retry) — a run with
 * no `origin` that is not this execution's automatic handoff reminder — or a
 * continuation run Claude opened for text typed in the attached terminal
 * (its opening status line, `CONTINUATION_STATUS_TEXT.user`). A continuation
 * after a background task, Claude continuing on its own, an fx
 * auto-resume (`origin: "auto-resume"`), or a harness-stack successor
 * (`origin: "harness-swap"`) is not.
 * An OpenCode server wake (`origin: "agent"`) is not either.
 */
async function turnStartedByUser(taskId: string, latest: Run, historyEntry: PipelineStepRecord | undefined): Promise<boolean> {
  if (remindersInFlight.has(taskId) || deliveriesInFlight.has(taskId) || historyEntry?.reminder?.runId === latest.id) return false;
  if (latest.origin === "auto-resume") return false;
  // A harness-stack successor (or its all-exhausted retry) is the SAME
  // execution continuing on another account, never a user resuming a stopped
  // step. If it arrives after Stop it must be stopped again, not read as a
  // fresh user turn that silently clears the stop.
  if (latest.origin === "harness-swap") return false;
  // OpenCode started this execution by itself (a background subagent finished):
  // nobody asked for it, so on a stopped step it is stopped again like Claude's
  // own continuation. A wake on a step that already handed off is inert here
  // already: its settle finds the step gone from `run.active` and returns.
  if (latest.origin === "agent") return false;
  if (latest.origin !== "continuation") return true;
  // `startContinuationRun` writes the opening status line before it emits
  // the `running` column event that brings us here.
  const opening = await runs.firstMainStatusData(latest.id);
  return opening === CONTINUATION_STATUS_TEXT.user;
}

/**
 * The orchestrator's runner-only report that a Stop was pressed on a HELD
 * step task (`setHeldStepStoppedHandler`): its turn already succeeded, so no
 * `cancelled` settle will ever say it was stopped. Mark the execution stopped
 * (`stoppedAt`) and cancel its pending timers, so the settle that follows the
 * hold's release gets no release grace and no reminder. When the release
 * already settled it (that settle armed the grace), settle it again now.
 */
async function handleHeldStepStopped(taskId: string, stoppedRunId: string | null): Promise<void> {
  if (!listenerEnabled) return;
  const task = await tasks.get(taskId);
  const parentId = task?.pipelineParentId;
  if (!parentId || tombstonedPipelineParents.has(parentId)) return;
  if (task.helperOfTaskId) return handleHeldHelperStopped(parentId, taskId);
  await runExclusive(parentId, async (): Promise<PendingReminder | null> => {
    const run = (await tasks.get(parentId))?.pipelineRun;
    const activeEntry = run?.active.find((a) => a.taskId === taskId);
    if (!run || !activeEntry) return null;
    const historyEntry = run.history.find((h) => h.taskId === taskId && h.seq === activeEntry.seq);
    if (!historyEntry || historyEntry.outcome !== null) return null;
    historyEntry.stoppedAt ??= Date.now();
    // The run current when Stop was pressed (the orchestrator captures it
    // before the interrupt). Reading `task.runId` here instead would stamp a
    // continuation Claude adopted while this body waited for the lock, and
    // that NEW turn's own `running` event would then never be cancelled.
    historyEntry.stoppedRunId = stoppedRunId;
    clearStepTimers(taskId);
    await cancelHelpersOf(parentId, run, taskId, "the step was stopped");
    if (!await isAnyRunOfTaskLive(taskId) && remindersInFlight.get(taskId) == null) {
      const row = await currentRunRow(taskId);
      const status = row ? terminalRunStatus(row.status) : null;
      if (row && status) return settleStepRun(parentId, taskId, row.id, status);
    }
    await persist(parentId, run);
    return null;
  })
    .then((pending) => (pending ? deliverHandoffReminder(pending) : undefined))
    .catch((err) => {
      console.warn(`[agetor] pipeline runner failed recording a stop of held task ${taskId}:`, err);
    });
}

/**
 * Re-run the settle of the step's CURRENT run (`task.runId`), when it has
 * already ended. Every "something changed, decide again" trigger funnels
 * through this one body: a displaced run's settle (the older run is done —
 * the current run's settle may have been waiting on it, D5), and the release
 * grace's timer. A current run that is still live is left alone: its own
 * settle is coming. With no current run (a spawn that failed cleared it) the
 * step's newest run stands in.
 */
async function resettleCurrentRun(taskId: string, claim?: () => boolean): Promise<void> {
  const row = await currentRunRow(taskId);
  const status = row ? terminalRunStatus(row.status) : null;
  if (!row || !status) return;
  await handleRunStatus(taskId, row.id, status, claim);
}

/** The step task's current run row: `task.runId`'s, else (a failed spawn
 *  clears `task.runId`) the newest one. Never just "the newest started": a
 *  continuation and a run that displaces it can start in the same
 *  millisecond, and settling the displaced one as if it were current would
 *  misattribute which run supplied the handoff. */
async function currentRunRow(taskId: string): Promise<Run | null> {
  const task = (await tasks.get(taskId));
  if (!task) return null;
  return (task.runId ? (await runs.get(task.runId)) : null) ?? (await runs.listForTask(taskId))[0] ?? null;
}

/** The orchestrator's runner-only report that a run of a step task which is
 *  no longer `task.runId` has settled (`setDisplacedStepRunSettledHandler`).
 *  Not a `GlobalEvent`: no toast, notification, TUI or CLI consumer ever sees
 *  it. */
function handleDisplacedRunSettle(taskId: string, _runId: string, _status: "succeeded" | "failed" | "cancelled"): void {
  if (!listenerEnabled) return;
  void resettleCurrentRun(taskId).catch((err) => {
    console.warn(`[agetor] pipeline runner failed re-settling task ${taskId} after a displaced run settled:`, err);
  });
}

let runnerInitialized = false;

/** Test-only kill switch for the subscribed listener below — lets a test
 *  simulate a step settle the runner's listener never saw at all (M16: "a
 *  process crash between the run settling and this runner's own handler
 *  completing", or simply this process never having been subscribed for
 *  that event), so `reconcilePipelineRuns` has something real to catch.
 *  Defaults to enabled; production code never touches this. */
let listenerEnabled = true;

/**
 * Subscribe the runner to the orchestrator's global lifecycle stream.
 * Idempotent — safe to call more than once (a second call is a no-op).
 * `index.ts`/`headless.ts` call this once, at boot, immediately BEFORE
 * `reconcileOrphans()` — so a step task's own boot-time orphan→ready
 * transition (fired by `reconcileOrphans` as an ordinary `run-status`
 * "orphaned" event) reaches this listener and flips its pipeline parent
 * back to `ready`/`cancelled`-with-retry, the same as a live cancellation.
 */
export function initPipelineRunner(): void {
  if (runnerInitialized) return;
  runnerInitialized = true;
  setDisplacedStepRunSettledHandler(handleDisplacedRunSettle);
  // The orchestrator's hook is synchronous: run the async handler detached,
  // with its failure logged (it holds no state the orchestrator waits on).
  setHeldStepStoppedHandler((taskId, stoppedRunId) => {
    void handleHeldStepStopped(taskId, stoppedRunId).catch((err) => {
      console.warn(`[agetor] pipeline runner failed handling a stop of held task ${taskId}:`, err);
    });
  });
  subscribeGlobal((e: GlobalEvent) => {
    if (!listenerEnabled) return;
    if (e.kind === "run-status") {
      // A harness-stack failover marks the OLD run failed while the task keeps
      // running on the backup, or blocks with a retry timer when the whole
      // train is exhausted. Neither is the step's outcome — the successor's
      // terminal status is. Treating them as failure would fail the step and
      // strand the pipeline before the automatic retry can continue it.
      if (e.reason === "harness-swap" || e.reason === "harness-exhausted") return;
      // A synchronous listener: the handler logs its own lock-body failures;
      // this catch covers the lookup before the lock.
      void handleRunStatus(e.taskId, e.runId, e.status).catch((err) => {
        console.warn(`[agetor] pipeline runner failed handling run-status for task ${e.taskId}:`, err);
      });
    } else if (e.kind === "column") {
      void handleColumnChange(e.taskId, e.column, e.reason).catch((err) => {
        console.warn(`[agetor] pipeline runner failed handling column change for task ${e.taskId}:`, err);
      });
    }
  });
}

/** Test-only seam (`pipeline-runner.test.ts`) — see `listenerEnabled`'s doc
 *  above and `handleRunStatus`'s own doc for why a test needs to call it
 *  directly to simulate a missed settle. `persist` is here so a test can
 *  replay a same-status bookkeeping write and check a parked Done card is
 *  not snapped back to Review. `setBeforeReminderSend` lets a test inject a
 *  successor between the reminder being queued and `sendInput`.
 *  `setBeforeReminderStamp` lets a test inject one after `sendInput`
 *  returns and before the reminder is recorded. `setBeforeReminderDispatch`
 *  lets a test make a run live between the pre-send recheck and `sendInput`.
 *  `setReleaseGraceMs` shrinks the release grace (returns the previous
 *  value). `setBusyRecheckDelaysMs` shortens the busy-refusal backstop
 *  (`null` restores it). `setReminderSend` stubs the reminder's `sendInput`;
 *  `setReviewResumeSend` stubs the Resume Return's (so a test can hold it
 *  open and prove the per-parent lock is free meanwhile);
 *  `parsedRunResponse` reads the cached parse of a run's final response.
 *  `handleDisplacedRunSettle` / `resettleCurrentRun` drive the
 *  displaced-run report and the "decide again" body directly.
 *  `refreshParentWorktree` /
 *  `propagateWorktreeToActiveSteps` let a test drive the shared-worktree
 *  upkeep (and its last-seen-checkout mirroring) directly. Never imported
 *  outside this module's own test files. */
export const __forTest = {
  setListenerEnabled(enabled: boolean): void {
    listenerEnabled = enabled;
  },
  handleRunStatus,
  handleColumnChange,
  setBeforeReminderSend(hook: (() => Promise<void> | void) | null): void {
    beforeReminderSend = hook;
  },
  setBeforeReminderStamp(hook: (() => Promise<void> | void) | null): void {
    beforeReminderStamp = hook;
  },
  setBeforeReminderDispatch(hook: (() => Promise<void> | void) | null): void {
    beforeReminderDispatch = hook;
  },
  setReleaseGraceMs(ms: number): number {
    const previous = releaseGraceMs;
    releaseGraceMs = ms;
    return previous;
  },
  setReminderSend(fn: typeof sendInput | null): void {
    reminderSend = fn;
  },
  /** Stubs the Resume Return's out-of-lock `sendInput` (`reviewHumanStep`).
   *  `null` restores the real one. */
  setReviewResumeSend(fn: typeof sendInput | null): void {
    reviewResumeSend = fn;
  },
  parsedRunResponse,
  helperOutcome,
  setBeforeStaleCancel(hook: (() => Promise<void>) | null): void {
    beforeStaleCancel = hook;
  },
  /** Stubs the helper results' `sendInput`. `null` restores the real one. */
  setResultsSend(fn: typeof sendInput | null): void {
    resultsSend = fn;
  },
  setBusyRecheckDelaysMs(delays: readonly number[] | null): void {
    busyRecheckDelaysMs = delays ?? BUSY_RECHECK_DELAYS_MS;
    for (const taskId of [...deliveryRetries.keys()]) clearDeliveryRetry(taskId);
    busyRefusals.clear();
    for (const t of busyRecheckTimers.values()) clearTimeout(t);
    busyRecheckTimers.clear();
  },
  handleDisplacedRunSettle,
  handleHeldStepStopped,
  resettleCurrentRun,
  persist,
  refreshParentWorktree,
  propagateWorktreeToActiveSteps,
};
