import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  op,
  tasks,
  runs,
  harnesses,
  projects,
  subagents,
  backlog,
  dataDir,
  preferences,
  agentProfiles,
  pipelines,
  harnessSessionHandoffs,
  queuedInputs,
  IMPORTED_CLAUDE_HELD_ELSEWHERE,
  IMPORTED_OPENCODE_HELD_ELSEWHERE,
  type SessionIdColumn,
  type AppendedEvent,
  isHiddenContinuationUserText as dbIsHiddenContinuationUserText,
} from "./db-async.ts";
import { appendAndEmit, appendAndEmitBatched } from "./run-emit-queue.ts";
import type { ColumnMoveGuard, TaskSnapshot } from "./db-core/ops/orchestrator-ops.ts";
import { markStalled, clearStalled } from "./stall-registry.ts";
// File READERS (JSONL paths, tailers, watchers) resolve the account's config
// dir through `claudeConfigDirFor`; only the spawn pins the override (CR1).
import { claudeConfigDirFor, codexHomeFor } from "./harness-config-root.ts";
import {
  spawnAgent,
  toClaudeModelArg,
  claudeModelPickerFamily,
  opencodeDriverHooks,
  opencodeEffectiveServerFor,
  opencodeTransportOfTurn,
  OPENCODE_ASK_DRIVER_OFF_STATUS,
  OPENCODE_ASK_NEEDS_V2_STATUS,
  type LaunchedAgent,
  type SpawnAgentArgs,
  type SpawnedAgent,
} from "./agents.ts";
import { cachedCliVersion, checkHarness, peekCachedCliVersion, upgradeHintFor } from "./agent-status.ts";
import { getDiscoveredEfforts, getDiscoveredModels, getHarnessDiscoveredModels, getPreflightCatalog } from "./agent-discovery.ts";
import { preflightCatalogFor } from "./model-discovery.ts";
import { OPENCODE_DEFAULT_MODEL, formatOpencodeTurnBreadcrumb, opencodeMajor, type OpencodeTransport } from "../shared/opencode.ts";
import { importedSessionOf } from "../shared/imported-session.ts";
import { deriveTodoProgress, summarizeTodoProgress } from "../shared/todo-progress.ts";
import { ISSUE_SNAPSHOT_FILENAME, normalizeIssueUrl, parseIssueUrl } from "../shared/issue-task.ts";
import { providerRepoForDir } from "./git-provider.ts";
import {
  AGENT_OPTIONS,
  DEFAULT_BRANCH_CONFIG,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  DEFAULT_TASK_TYPE,
  FX_AUTO_RESUME_MAX,
  FX_RECOVERY_STATUS_PREFIX,
  IDLE_SESSION_REAP_MS,
  MAX_WARM_IDLE_CLAUDE_SESSIONS,
  POST_TURN_HIBERNATE_DELAY_MS,
  WARM_IDLE_MIN_AGE_MS,
  MODEL_MIN_CLI_VERSION,
  OPENCODE_SERVER_MODES,
  SESSION_DIED_STATUS_PREFIX,
  SPAWN_RESPONSE_BUDGET_MS,
  TURN_STALLED_STATUS_PREFIX,
  TURN_STALL_RESUMED_STATUS_PREFIX,
  TASK_TYPES,
  branchPattern,
  defaultModeFor,
  defaultModeForHarness,
  renderBranchTemplate,
  retainableEfforts,
  supportedEfforts,
  validateBranchName,
  type AgentKind,
  type Harness,
  type HarnessStatus,
  type OpencodeServerMode,
  type TaskType,
  type TaskRepository,
  type RepoTeardownPlan,
  type TaskRepositoryInput,
} from "../shared/types.ts";
import { cliVersionSatisfies, formatMinCliVersionError, formatModelNotOfferedError } from "../shared/cli-version.ts";
import { buildModelOptions, CLI_AUTHORITATIVE_CATALOG_KINDS, modelCatalogVerdict, resolveDefaultModel } from "../shared/model-catalog.ts";
import { modelDisplayName } from "../shared/model-display.ts";
import {
  FX_RESUME_UNSUPPORTED_TEXT,
  fxSupportsContinueRecovery,
  isFxRecoveryResumable,
  parseFxAutoResumePrefs,
  parseFxRecoveryPayload,
} from "../shared/fx-recovery.ts";
import { delegationChannelFor, PIPELINE_MCP_SERVER_NAME, resolveStartStep, validatePipelineGraph } from "../shared/pipeline.ts";
import { stepTokenFor } from "./pipeline-mcp.ts";
import {
  codexConfigDefinesPipelineServer,
  PIPELINE_MCP_MIN_CLI_VERSION,
  PIPELINE_MCP_SETUP_FAILED_STATUS,
  pipelineMcpRegistration,
  pipelineMcpUrl,
  releasePipelineMcp,
} from "./pipeline-mcp-registration.ts";
import { HARNESS_LIMIT_STATUS_PREFIX, HARNESS_SWAP_STATUS_PREFIX, type HarnessLimitSignal, type HarnessMemberReason, type HarnessStack, type HarnessStackMember, type HarnessSwapEvent, type HarnessSwapNotice, type SwitchAccountRefusal, type SwitchAccountResult, type TaskHarnessState } from "../shared/types.ts";
import { classifyHarnessLimitSignal, parseHarnessLimitSignal } from "../shared/harness-limits.ts";
import {
  composeHarnessStackContinuationPrompt,
  formatStackExhausted,
  formatStackUnusable,
  isHarnessStackContinuation,
  neutralizeHarnessStackContinuationTags,
  stripHarnessStackContinuation,
  wrapHarnessStackContinuation,
} from "../shared/harness-stack.ts";
import { harnessStacks } from "./harness-stacks.ts";
import { canonicalizeUserText, cleanRetryParts as cleanRetryPartsFromRows, composeCleanRetryText, normalizeDeliveredUserText } from "../shared/user-message.ts";
import {
  cleanupHarnessSessionCopies,
  findSessionIdForHarness,
  hasPriorSessionForHarness,
  sweepOrphanedHandoffCopiesAtBoot,
} from "./harness-session-transfer.ts";
import {
  HARNESS_STACK_RETRY_MAX,
  KEEP_TASK_STATE,
  armAutoRetry,
  cancelAutoRetry,
  clearFailoverState,
  cooldownModelFor,
  deferAutoRetryNow,
  loggedOutSkipLines,
  memberReasonsFor,
  memberUnusableReason,
  moveTaskToMember,
  patchTaskState,
  planExhausted,
  planManualSwitchTarget,
  planNextMember,
  planRetryMember,
  prepareTaskHarness,
  reconcilePendingSwaps,
  recordHarnessSwapEvent,
  recordLimitSignal,
  recordTried,
  rearmAutoRetries,
  resetLap,
  retryMinMs,
  setHarnessFailoverHooks,
  stopAllAutoRetryTimers,
  updateTaskState,
  warmStackLogins,
} from "./harness-failover.ts";
import {
  cascadePipelineArchive,
  cascadePipelineDelete,
  initialPipelineRunState,
  restorePipelineGateColumn,
  startPipelineRun,
  tombstonedPipelineParents,
  withPipelineLock,
} from "./pipeline-runner.ts";

/**
 * Resolve a task's harness id to its full row (falling back to a synthetic
 * built-in via `getByIdOrKind` so legacy `"claude-code"` / `"codex"` rows
 * still work even before the migration seed lands). Returns null for
 * dangling alias references — callers must surface a clear error rather
 * than silently picking a kind.
 */
async function resolveHarness(harnessId: string): Promise<Harness | null> {
  return await harnesses.getByIdOrKind(harnessId);
}
import {
  answerTmuxPrompt,
  cancelPendingForTask,
  countPendingForTask,
  findTmuxPromptById,
  pendingCountsByTask,
  registerAntigravityAskQuestions,
  registerTmuxPrompt,
  setBroadcaster,
  setResolvedBroadcaster,
  setRunEventEmitter,
  type AnyRequest,
  type InteractionResolved,
  forgetPipelineParent,
} from "./interactions.ts";
import {
  cycleToMode,
  type CycleResult,
  dropSession as dropTmuxSession,
  killSessionByName,
  reattachSession,
  pasteFollowUp,
  sendTurn,
  mirrorModelViaPicker,
  getSessionLaunchEffort,
  hasSessionState,
  drainSessionJsonl,
  sessionHasTurn,
  sessionExists,
  sessionExistsByName,
  sessionIdleInfo,
  sessionLiveness,
  sessionNameFor,
  probeSessionActivity,
  probeAllSessionActivities,
  interruptTaskSession,
  setContinuationRunFactory,
  setHeldSessionProbe,
  setActiveRunProbe,
  setBackgroundTaskSettledHandler,
  setLocalSettingChangedHandler,
  claudeBootsInFlight,
  claudeTmuxOpsInFlight,
  CLAUDE_BOOT_TIMEOUT_MS,
} from "./claude-tmux.ts";
import { CLAUDE_API_ERROR_STATUS_PREFIX, CLAUDE_UNKNOWN_COMMAND_STATUS_PREFIX } from "./claude-transcript.ts";
import { type ContinuationHooks, type LocalSettingInfo } from "./agent-types.ts";
import { jsonlPathFor } from "./claude-session-path.ts";
import {
  parseClaudeLocalSetting,
  describeLocalSettingSync,
  describeUnrepresentableLocalSetting,
  describeKeptModelNotSynced,
} from "./claude-local-setting.ts";
import {
  dropCodexSession,
  reattachCodexSession,
} from "./codex-tmux.ts";
import {
  dropCursorSession,
} from "./cursor-tmux.ts";
import { rebuildOpenCursorAsks } from "./cursor-acp.ts";
import {
  dropGeminiSession,
  reattachGeminiSession,
} from "./gemini-tmux.ts";
import {
  dropAntigravitySession,
  sweepAntigravityLogs,
  type AntigravitySubagentEvent,
} from "./antigravity-acp.ts";
import { noteAntigravityTier } from "./usage/antigravity-usage.ts";
import { noteRateLimitEvent, refreshOne } from "./usage/poller.ts";
import { claudeLimits } from "./claude-sdk-options.ts";
import {
  dropOpencodeSession,
  opencodeSessionActive,
  reattachOpencodeSession,
} from "./opencode-tmux.ts";
import {
  disposeLingeringOpencodeTurns,
  dropDeferredOpencodeWake,
  forgetOpencodeServerTurn,
  hasDeferredOpencodeWake,
  hasOpencodeServerTurn,
  initOpencodeServerOrchestrator,
  interruptOpencodeSessionsOfDroppedTask,
  isOpencodeServerTask,
  liveLingeringOpencodeTurns,
  noteOpencodeStopRequested,
  opencodeServerTurnForRun,
  opencodeTurnHooksFor,
  reconcileOpencodeServerRuns,
  retryDeferredOpencodeWake,
  scheduleOpencodeWatchRefresh,
  steerOpencodeServerTurn,
  stopOpencodeServerTurnsOfTask,
  tombstoneOpencodeSessionsOfTask,
  trackOpencodeServerTurn,
} from "./orchestrator-opencode-server.ts";
export {
  __opencodeServerForTest,
  runOpencodeIdleSweep,
  startOpencodeServerDriver,
  stopIdleOpencodeServersOnRealStop,
  stopOpencodeServerDriver,
  stopOpencodeServersOnQuit,
} from "./orchestrator-opencode-server.ts";
import {
  opencodeTurnOfRun,
  orphanRunningOpencodeSubagents,
  setOpencodeSubagentEmitter,
  setOpencodeSubagentSettleHook,
} from "./opencode-subagents.ts";
import {
  COPILOT_PLAN_TOOL_NAME,
  dropCopilotSession,
  reattachCopilotSession,
  type CopilotSubagentSink,
} from "./copilot-tmux.ts";
import { copilotHome } from "./copilot-home.ts";
import {
  dropFxSession,
  FX_STEER_DROPPED_STATUS,
} from "./fx-acp.ts";
import { beginLagLabel, setLagStallSink } from "./event-loop-lag.ts";
import {
  attachSubagentWatcher,
  handleBackgroundTaskNotification,
  orphanRunningSubagents,
  pumpWatcherForHoldCheck,
  setParkedDiscoveryHandler,
  setSubagentEmitter,
  setSdkOwnedTaskPredicate,
  setSubagentSettleHook,
} from "./claude-subagents.ts";
import { hasLiveToolShells, probeClaudeToolShells } from "./claude-tool-shells.ts";
import {
  prepareWorkdir,
  prepareTaskWorkdir,
  pinMissingRepositoryBaseRefs,
  shouldLazyPinBaseRef,
  workspacePathFor,
  worktreeIdForRepo,
  resolveWorktreeRef,
  removeWorktree,
  detachWorktree,
  findUncommittedCheckouts,
  repoRoot,
  resolveRef,
  resolveBaseRefAndBranch,
  branchName,
  ensureUniqueBranch,
  fetchBranch,
  WORKTREES_DIR,
  parseWorktreeGitPointer,
  pruneWorktrees,
  hasUncommittedChanges,
  getAheadCount,
  isMergedIntoDefaultBranch,
  readCheckoutBranch,
  recordableCheckout,
  planTeardownBranches,
  resolveDefaultBranchName,
  removeWorkspaceIfEmpty,
  workspaceHasOnlyAgetorScratch,
  MULTI_REPO_CONCURRENCY,
  detachRepositoryForRemoval,
  withTaskPrepareLock,
  type PreparedWorkdir,
} from "./worktree.ts";
import {
  resolveRepositorySet,
  branchesPinnedByOtherTasks,
  pinnedBranchesFor,
} from "./task-repos.ts";
import { composeRunPrompt } from "../shared/launch-prompt.ts";
import { isMultiRepoTask } from "../shared/multi-repo.ts";
import { trustCardId } from "./claude-cards.ts";
import {
  answerClaudeTrust,
  CLAUDE_TRUST_CHOICES,
  claudeTrustPromptText,
  ensureClaudeTrust,
  trustAnswerForLabel,
  withdrawClaudeTrust,
  withdrawClaudeTrustForTask,
  type ClaudeTrustGrant,
} from "./claude-trust.ts";
import { killTerminalsForTask } from "./terminals.ts";
import { ensureInstalledForCwd } from "./hook-installer.ts";
import type {
  AgentProfile,
  AgentProfileSnapshot,
  ColumnId,
  ContinuationTrigger,
  FxRecoveryPayload,
  GlobalEvent,
  Pipeline,
  Run,
  RunEvent,
  RunStatus,
  SentFileEntry,
  Subagent,
  SubagentEvent,
  Task,
  TaskFxRecovery,
  WorktreeGitStatus,
  TaskTeardownPreview,
  WorktreeInfo,
  WorktreeStaleReason,
  WorktreeTeardownResult,
  ArchiveUncommittedChanges,
} from "../shared/types.ts";
import { ARCHIVE_UNCOMMITTED_CHANGES_CODE, CONTINUATION_STATUS_TEXT, TMUX_MISSING_REASON, WORKTREE_STALE_AFTER_MS } from "../shared/types.ts";
import {
  attachIdleSdkHost,
  attachSdkRun,
  applySdkSettings,
  drainSdkTranscript,
  sdkBackgroundTasks,
  sdkHoldOf,
  stopSdkBackgroundTask,
  stopSdkHeldWork,
  beginSdkAgent,
  foldIntoSdkRun,
  hasSdkSession,
  holdSdkBegins,
  liveSdkSession,
  openSdkRunOf,
  releaseSdkBegins,
  sdkDriverEnabled,
  sdkHostIdOfTask,
  sdkSendGate,
  sdkSessionOpen,
  setSdkDriverHooks,
  startRunOnLiveHost,
  stopSdkTask,
} from "./claude-sdk-driver.ts";
import { endHostLeftovers, findHostsOfTask, listHosts, readHostState, stopHost, cleanupHostFiles, hostLiveness } from "./host/registry.ts";
import { hostPaths } from "./host/paths.ts";
import { readTextNoFollow } from "./no-follow.ts";
import { claimForRun, enqueueMessage, listForTask, moveToTray, removeQueued, requeue, startRunForMessage } from "./queued-inputs.ts";
import type { RunStartWrite } from "./db-core/ops/orchestrator-ops.ts";
import { CLAUDE_AUTO_TRUST_PREF, isClaudeAutoTrustOn } from "../shared/claude-auto-trust.ts";
import type { AutoTrustDirectory } from "./claude-prompt-screens.ts";
import {
  SENT_FILES_DELIVERED_RE,
  parseSentFilesToolResult,
  parseSentFilesToolUse,
  sanitizeToolResultAttachments,
  toolResultText,
  type SentFilesRequest,
} from "../shared/sent-files.ts";
import { appendReferences } from "../shared/refs.ts";
import { promptByteOverage } from "../shared/prompt-limits.ts";
import { expandAtReferencesDetailedAsync } from "./project-files.ts";
import { readTaskDirFile, resolveAtPathsInTaskDir } from "./task-dir-fs.ts";
import { snapshotFromProfile } from "../shared/agent-profile.ts";
import { isSpeed } from "../shared/speed.ts";

type Listener = (e: RunEvent) => void;
const listeners = new Set<Listener>();
/** Task-indexed event listeners so `emit()` delivers to task streams in O(1)
 *  instead of scanning every open task subscription on every chunk. */
const taskListeners = new Map<string, Set<Listener>>();

type GlobalListener = (e: GlobalEvent) => void;
const globalListeners = new Set<GlobalListener>();

interface ActiveRun {
  taskId: string;
  agent: Task["agent"];
  kill: () => void;
  cancelled: boolean;
  /**
   * Send a follow-up user message. For claude-code this routes through tmux
   * (paste-buffer + Enter) and creates a brand-new run row in `sendInput`.
   * For codex it writes to the spawned process's stdin and stays within the
   * same run row.
   */
  writeInput: (line: string) => boolean;
  /**
   * fx-only (steering, fx 0.0.13 or later): fold a follow-up into the turn
   * that is running right now instead of queueing it for the next one.
   * Returns true only when the steer was actually sent; `sendFxTurn` queues
   * on false.
   * Absent for every other kind and for an fx turn that can't steer.
   */
  steer?: (line: string) => boolean;
  /**
   * antigravity-only: send a follow-up into the running turn and answer once
   * `agy` has taken it. `false` means it didn't and `sendAntigravityTurn`'s
   * caller must queue the text. Settles before the run's `done` resolves.
   */
  steerAcked?: (line: string) => Promise<boolean>;
  /** Set when claude code emitted an `isApiErrorMessage` line during this
   *  run (e.g. 529 Overloaded). The chunk handler flips the column to
   *  `blocked` immediately; the done handler reads this on resolution to
   *  keep the column at `blocked` (instead of bouncing to `ready`) and
   *  record the run as `failed`. */
  apiError: boolean;
  /** Set when a driver reported a conservative provider limit (quota, 429,
   *  402/credits). The done handler hands the whole settlement to
   *  `handleHarnessLimitSettlement` when the task is on a stack; otherwise the
   *  run settles normally and only the account cooldown was recorded. */
  limitHit: HarnessLimitSignal | null;
  /** The exact cooldown row the chunk handler stored for `limitHit`. A Codex
   *  turn that still completed (exit 0) dismisses its own signal; the settle
   *  then clears exactly that row, and nothing another task wrote since. */
  limitRecorded: { harnessId: string; model: string | null; updatedAt: number } | null;
  /** Set when the run's tmux session died unexpectedly mid-turn (the driver
   *  emitted the `SESSION_DIED_STATUS_PREFIX` sentinel). Like `apiError`, the
   *  chunk handler flips the column to `blocked` immediately and the done
   *  handler reads this on resolution to keep it there (record the run as
   *  `failed`, not bounce to `ready`). */
  sessionDied: boolean;
  /** Set when claude's TUI rejected the pasted message as an unknown slash
   *  command (the driver emitted the `CLAUDE_UNKNOWN_COMMAND_STATUS_PREFIX`
   *  sentinel — no JSONL line was ever written for that turn). Like
   *  `apiError`/`sessionDied`, the chunk handler flips the column to
   *  `blocked` immediately and the done handler reads this on resolution to
   *  keep it there (record the run as `failed`, not bounce to `ready`). */
  unknownCommand: boolean;
  /** Chunk-handler work that needs the database (recording a limit signal,
   *  asking whether a stacked task fails over). The handler is synchronous, so
   *  it chains that work here in order and the done handler waits for it
   *  (`settleChunkWork`) before it reads `apiError`, `limitHit` or
   *  `limitRecorded`. `chunkWorkPending` counts the unfinished steps so a
   *  handle with none costs the done handler no await. */
  chunkWork: Promise<void>;
  chunkWorkPending: number;
}
const active = new Map<string, ActiveRun>(); // runId -> handle

/** Test seam: resolves once the database-backed chunk-handler work queued so
 *  far on `runId` (a recorded limit signal, an API-error classification) has
 *  landed. */
export async function __settleChunkWorkForTest(runId: string): Promise<void> {
  await settleChunkWork(active.get(runId));
  await runChunksSettled(runId);
}

/** Queue database-backed chunk-handler work on a run, in call order. */
function queueChunkWork(handle: ActiveRun, what: string, work: () => Promise<void>): void {
  handle.chunkWorkPending++;
  handle.chunkWork = handle.chunkWork
    .then(work)
    .catch((err) => {
      console.warn(`[agetor] ${what} failed:`, err);
    })
    .finally(() => {
      handle.chunkWorkPending--;
    });
}

/** Wait for the chunk-handler work queued so far (a no-op when none). */
async function settleChunkWork(handle: ActiveRun | undefined): Promise<void> {
  if (handle && handle.chunkWorkPending > 0) await handle.chunkWork;
}

// Guards `reapIdleSessions` against overlapping sweeps — the boot one-shot
// and the recurring `setInterval` in index.ts could otherwise both be
// in-flight if a sweep ever ran long (many candidate tasks, a slow tmux
// probe). A simple boolean is enough: sweeps are infrequent (every
// `SESSION_REAP_SWEEP_MS`) and idempotent, so skipping one entirely when
// another is still running just means its candidates get picked up next tick.
let reapInFlight = false;

// Archive/delete teardown (tmux session kill, terminal teardown, worktree
// detach/remove) is deferred onto a per-source-workdir FIFO queue so
// `archiveTask` can flip the DB column and respond in milliseconds instead of
// blocking on tmux kills (async `Bun.spawn` since the fix-task-details-load-
// delay conversion, but still real wall-clock latency, not free) and `git
// worktree remove --force`/`prune`. The serialization is deliberate, not
// incidental: concurrent `git
// worktree remove`/`prune` invocations against the SAME source repo contend
// on git's internal locks (`.git/worktrees/.lock` etc.), so archiving several
// tasks that share a workdir must still tear them down one at a time — just
// not on the request's critical path. Tasks in *different* source repos have
// no such lock contention, so they get independent chains and never wait on
// each other — a big worktree removal for repo A must not stall a DELETE in
// unrelated repo B. `teardownTails` keys the chain by `task.workdir` (the raw
// string, not a resolved repo root — two tasks pointed at different subdirs
// of the same repo would therefore get separate chains and could still
// contend on git's locks; accepted as rare, and best-effort teardown plus the
// boot sweep heal any resulting strand). `teardowns` is unchanged: it lets
// callers (unarchive/start/delete, plus the boot-time sweep) await a specific
// task's in-flight teardown before touching the same worktree, keyed by task
// id as before — this still works under per-workdir chains because a task's
// workdir can't change while a teardown is pending (archived tasks are
// PATCH-frozen, and every materializing path awaits `pendingTeardown` first).
const teardownTails = new Map<string, Promise<void>>();
const teardowns = new Map<string, Promise<void>>();

/**
 * Chain `job` onto the teardown FIFO for `key` (the task's source `workdir`)
 * and track it per-task so `pendingTeardown` can be awaited by callers that
 * must not race a deferred teardown (unarchive, start, delete, the orphan
 * sweep). Errors from `job` are caught and logged — a single misbehaving
 * teardown must never break the chain for every task queued behind it on the
 * same workdir.
 */
function enqueueTeardown(taskId: string, key: string, job: () => Promise<void>): Promise<void> {
  const tail = teardownTails.get(key) ?? Promise.resolve();
  const p = tail
    .then(job)
    .catch((err) => {
      console.warn(`[agetor] deferred teardown failed for task ${taskId}:`, err);
    });
  teardownTails.set(key, p);
  // `p` never rejects (the job's failure is caught above), so a plain `then`
  // is its settle hook.
  void p.then(() => {
    // Only clear the entry if it's still the current tail for this key — a
    // later enqueue for the same workdir must not have its chain slot
    // clobbered by this settle, and this also bounds the map's size (an idle
    // workdir's entry is removed once its chain drains).
    if (teardownTails.get(key) === p) teardownTails.delete(key);
    // Only clear the entry if it's still ours — a later enqueue for the same
    // task (e.g. delete right after archive) must not have its promise
    // clobbered by this settle.
    if (teardowns.get(taskId) === p) teardowns.delete(taskId);
  });
  teardowns.set(taskId, p);
  return p;
}

/**
 * The teardown-FIFO keys a task's teardown must acquire: the source repo of a
 * single-repository task, or every selected repository's path for a
 * multi-repository task (issue #291). The workspace root itself is unique per
 * task, so it needs no FIFO key.
 */
function teardownKeysForTask(task: Task): string[] {
  const repos = task.repositories ?? [];
  if (isMultiRepoTask(task) && repos.length > 0) return repos.map((r) => r.path);
  return [task.workdir];
}

/**
 * Chain `job` onto the teardown FIFO for EVERY key at once — the multi-repo
 * counterpart of {@link enqueueTeardown}. Keys are acquired in sorted order so
 * two jobs with overlapping key sets can never deadlock; the combined promise
 * becomes the tail of each key, so a later single-key job on any of those
 * repositories waits for this whole job to finish. A job only ever touches
 * its own repositories, so serializing it behind another task's job in the
 * same repo is exactly what prevents concurrent `git worktree` lock
 * contention.
 */
function enqueueTeardownMany(taskId: string, keys: string[], job: () => Promise<void>): Promise<void> {
  const unique = [...new Set(keys)].sort();
  if (unique.length <= 1) return enqueueTeardown(taskId, unique[0] ?? taskId, job);
  const tails = unique.map((k) => teardownTails.get(k) ?? Promise.resolve());
  const p = Promise.all(tails)
    .then(job)
    .catch((err) => {
      console.warn(`[agetor] deferred teardown failed for task ${taskId}:`, err);
    });
  for (const k of unique) teardownTails.set(k, p);
  teardowns.set(taskId, p);
  // `p` never rejects (the job's failure is caught above).
  void p.then(() => {
    for (const k of unique) if (teardownTails.get(k) === p) teardownTails.delete(k);
    if (teardowns.get(taskId) === p) teardowns.delete(taskId);
  });
  return p;
}

/**
 * Await any deferred teardown currently in flight (or queued) for `taskId`.
 * Resolves immediately when nothing is pending. Exported so `unarchiveTask`,
 * `startTask`, terminal open (`createTerminal`), and the boot-time sweep can serialize against a still-running
 * archive/delete teardown before touching the same worktree, and so tests can
 * drain the queue deterministically.
 */
export function pendingTeardown(taskId: string): Promise<void> {
  const removal = repositoryRemovals.get(taskId);
  const teardown = teardowns.get(taskId);
  if (!removal) return teardown ?? Promise.resolve();
  return Promise.all([teardown, removal]).then(() => undefined);
}

/**
 * In-flight `removeTaskRepository` jobs, per task id. Kept apart from
 * `teardowns` on purpose: `isTaskTearingDown` means "archive/delete is taking
 * this task away", and a repository removal must not make a terminal open or
 * a queued OpenCode/fx turn read as that. `pendingTeardown` awaits both, so
 * every materializing path (start, follow-up, unarchive, terminal open) waits
 * for a removal to settle before it reads the row's repository set.
 */
const repositoryRemovals = new Map<string, Promise<unknown>>();

/**
 * Run `job` after any teardown already queued on `keys` (the task's selected
 * repository paths, the same FIFO `enqueueTeardownMany` uses) and after this
 * task's own pending teardown/removal, and make it the tail of every key, so a
 * later archive/delete teardown on those repositories waits for it. Unlike the
 * teardown FIFO it hands the job's result back (the route answers with it),
 * and its failure rejects only this call — the chain itself never rejects.
 */
function enqueueRepositoryRemoval<T>(taskId: string, keys: string[], job: () => Promise<T>): Promise<T> {
  const unique = [...new Set(keys)].sort();
  const waits = [
    ...unique.map((k) => teardownTails.get(k) ?? Promise.resolve()),
    teardowns.get(taskId) ?? Promise.resolve(),
    repositoryRemovals.get(taskId) ?? Promise.resolve(),
  ];
  const result = Promise.all(waits).then(job);
  const settled = result.then(() => undefined, () => undefined);
  for (const k of unique) teardownTails.set(k, settled);
  repositoryRemovals.set(taskId, settled);
  // `settled` never rejects.
  void settled.then(() => {
    for (const k of unique) if (teardownTails.get(k) === settled) teardownTails.delete(k);
    if (repositoryRemovals.get(taskId) === settled) repositoryRemovals.delete(taskId);
  });
  return result;
}

/** Tasks whose `deleteTask` is in progress. A pipeline parent's delete awaits
 *  its step cascade before it ever enqueues a teardown, so `teardowns` alone
 *  can't tell that the task is on its way out during that window. */
const deletingTaskIds = new Set<string>();

/**
 * Synchronous "is this task being torn down right now" — an archive/delete
 * teardown is queued or running, or a delete has started. For a caller that
 * has already awaited `pendingTeardown` and then did async work of its own
 * (terminal open's `prepareWorkdir`): a teardown that landed meanwhile has
 * killed, or is about to kill, what the caller is about to start, so the
 * caller must re-check this in the same synchronous run as its spawn.
 */
export function isTaskTearingDown(taskId: string): boolean {
  return teardowns.has(taskId) || deletingTaskIds.has(taskId);
}

/** Test hook: queue `job` on the teardown FIFO for `key` under `taskId`, so a
 *  test can hold that queue open (and make `pendingTeardown(taskId)` wait)
 *  until it releases a gate. Not part of the public surface. */
export function __enqueueTeardownForTest(taskId: string, key: string, job: () => Promise<void>): Promise<void> {
  return enqueueTeardown(taskId, key, job);
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Task-scoped variant of {@link subscribe}: O(1) dispatch by `taskId`. */
export function subscribeTask(taskId: string, fn: Listener): () => void {
  let set = taskListeners.get(taskId);
  if (!set) {
    set = new Set();
    taskListeners.set(taskId, set);
  }
  set.add(fn);
  return () => {
    set.delete(fn);
    if (set.size === 0 && taskListeners.get(taskId) === set) {
      taskListeners.delete(taskId);
    }
  };
}

/**
 * Fan an event out to the `/tasks/:id/events` subscribers.
 *
 * Ordering invariant (the SSE resume cursor relies on it): a SAVED row is
 * sent right after its insert, with its stored `{id, ts}`, and the sends of
 * one run leave here in the order of their `run_events.id`s. Go through
 * {@link saveAndEmit} for that: it rides the run's queue in
 * `run-emit-queue.ts` (`appendAndEmit`), which runs a run's inserts one at a
 * time in call order and sends each row as soon as its own insert lands.
 * Never send a saved row any other way, or a client could see id N+1 before
 * id N and a resume from N+1 would skip it. Unsaved (live-only) events carry
 * no `id`.
 */
function emit(e: RunEvent) {
  for (const fn of listeners) fn(e);
  const scoped = taskListeners.get(e.taskId);
  if (scoped) {
    for (const fn of scoped) fn(e);
  }
}

type SaveAndEmitArgs = {
  runId: string;
  taskId: string;
  stream: RunEvent["stream"];
  data: string;
  lineUuid?: string | null;
  subagentId?: string | null;
};

/**
 * Persist an event and send it to live subscribers with the row's stored
 * `id` and `ts` (so a live frame and its replayed copy are identical).
 * Sends nothing on a `(run_id, line_uuid)` dedup hit — that row was already
 * delivered when it was first saved. Rejects like `runs.appendEvent` (e.g. a
 * cascade-deleted run); use {@link saveStatusLineQuietly} on settle paths.
 *
 * The call takes its place in the run's queue synchronously, so a caller that
 * cannot wait (a driver's chunk callback) still gets its rows saved and sent
 * in the order it called: it uses {@link queueSaveAndEmit}.
 */
function saveAndEmit(
  args: SaveAndEmitArgs,
  onlyIf?: () => Promise<boolean>,
): Promise<AppendedEvent | null> {
  const { runId, taskId, stream, data, lineUuid, subagentId } = args;
  // Unconditional live appends ride `appendAndEmitBatched` so bursts of chunks
  // coalesce into a single `runs.appendEvents` worker hop and SQLite commit
  // while preserving strict per-run id/emit ordering.
  if (!onlyIf) {
    return appendAndEmitBatched(
      runId,
      { stream, data, lineUuid: lineUuid ?? null, subagentId: subagentId ?? null },
      (items) => runs.appendEvents(runId, items),
      (row) => {
        if (!row) return;
        emit({
          runId,
          taskId,
          stream,
          data,
          ts: row.ts,
          id: row.id,
          ...(subagentId ? { subagentId } : {}),
        });
      },
      (it) => runs.appendEvent(runId, it.stream, it.data, it.lineUuid, it.subagentId),
    );
  }
  // Conditional writes keep their own slot via `appendAndEmit` (sealing any
  // open batch ahead of them) so `onlyIf` observes every prior write.
  type Outcome = { row: AppendedEvent | null } | { error: unknown };
  const queued = appendAndEmit<Outcome>(
    runId,
    async () => {
      try {
        if (!(await onlyIf())) return { row: null };
        return { row: await runs.appendEvent(runId, stream, data, lineUuid, subagentId) };
      } catch (error) {
        return { error };
      }
    },
    (outcome) => {
      if (!("row" in outcome) || !outcome.row) return;
      emit({
        runId,
        taskId,
        stream,
        data,
        ts: outcome.row.ts,
        id: outcome.row.id,
        ...(subagentId ? { subagentId } : {}),
      });
    },
  );
  return queued.then((outcome) => {
    if ("error" in outcome) throw outcome.error;
    return outcome.row;
  });
}

/**
 * {@link saveAndEmit} for a synchronous caller (a driver's chunk callback, a
 * timer): the row takes its place in the run's queue now, and a failure is
 * logged instead of rejecting into nobody.
 */
function queueSaveAndEmit(args: SaveAndEmitArgs): void {
  saveAndEmit(args).catch((err: unknown) => {
    console.warn(`[agetor] failed to persist ${args.stream} event for run ${args.runId}:`, err);
  });
}

/**
 * Resolves once every row queued on `runId` so far has been saved and sent.
 * A run's final status write waits on this, so it never lands before the
 * run's last event.
 */
function runEventsSettled(runId: string): Promise<void> {
  return appendAndEmit(runId, () => Promise.resolve(null), () => undefined).then(() => undefined);
}

/**
 * {@link saveAndEmit} for status/stderr lines written on settle paths
 * (`started —`, the hold line, `exit:N`, a rejected spawn). Never throws: a
 * run deleted under a settling turn drops the line silently (there is
 * nothing left to record it on), anything else is logged — losing a
 * breadcrumb must not stop `attachDoneHandler` from draining queues and
 * moving the card.
 */
async function saveStatusLineQuietly(
  runId: string,
  taskId: string,
  data: string,
  stream: "status" | "stderr" = "status",
): Promise<AppendedEvent | null> {
  try {
    return await saveAndEmit({ runId, taskId, stream, data });
  } catch (err) {
    const run = await runs.get(runId).catch(() => null);
    if (run) console.warn(`[agetor] failed to persist ${stream} line for run ${runId}:`, err);
    return null;
  }
}

/** Fan a persisted event out to `/tasks/:id/events` subscribers. History
 *  backfill writes through `runs.appendEvent` outside `makeChunkHandler`, so
 *  it has to emit itself or a panel opened mid-import never sees the rest. */
export function emitRunEvent(e: RunEvent): void {
  emit(e);
}

// The subagent watcher (armed inside the claude-tmux tailer) persists its
// tagged events itself but needs the orchestrator's SSE fan-out to reach the
// run panel. Register `emit` as its sink once, at module load — there's exactly
// one listener set and the subagent stream rides the same `/tasks/:id/events`
// channel the UI already subscribes to.
setSubagentEmitter(emit);
// OpenCode subagent tabs (opencode-subagents.ts, D-11) fill from `session
// export` at turn end rather than a live watcher, but their events ride the
// same `/tasks/:id/events` channel — same sink.
setOpencodeSubagentEmitter(emit);

// A held task's terminal run is already `succeeded`, so nothing in the run
// lifecycle will ever move it out of `running` — the release has to be driven
// by the background agents themselves. Register the release as the subagent
// settle hook so the last-agent-finishing edge lands the card in `review`.
setSubagentSettleHook(maybeReleaseHeldTask);
// OpenCode subagent rows settle outside the claude watcher (turn-end export
// refresh, teardown, boot) — same release, so a refresh that lands after the
// driver's `beforeSettle` budget still frees a held task.
setOpencodeSubagentSettleHook(maybeReleaseHeldTask);

// Parked-discovery: a subagent newly (or once again) `running` should pull a
// `review` card back to `running` — the mirror-image of the settle hook
// above. Registered here (not inline) so it's visible alongside the other
// claude-subagents.ts seams; see `pullBackParkedTask` below for the policy
// (only from `review`, only when the terminal run actually succeeded).
setParkedDiscoveryHandler(pullBackParkedTask);
// A task on an agent host is held by the host's own task list: none of the watcher's quiet-period or ceiling clocks
// (10, 30 or 60 minutes) may end a row for it (§7.8, P21).
setSdkOwnedTaskPredicate((taskId) => sdkDriverEnabled() && sdkHoldOf(taskId) !== null);

// Continuation-run adoption: claude-tmux calls this when a genuinely-new
// content line arrives on a task's session with no turn in flight — the case
// a post-`end_turn` background-task auto-continuation produces. See
// `startContinuationRun` below.
setContinuationRunFactory(startContinuationRun);

// Event-loop stall attribution (non-blocking session restore, plan §2.2): the
// lag monitor (started by index.ts / headless.ts) already `console.warn`s every
// stall, so this sink only adds the user-visible half — a status line on the
// run the stalled work was labelled with, so a transcript explains why the app
// froze. A stall with no run in its label context (or whose run/task has since
// vanished) is logged by the monitor alone.
setLagStallSink((stall) => {
  const ctx = stall.ctx;
  if (!ctx?.runId) return;
  appendRunStatusLine(
    ctx.taskId,
    ctx.runId,
    `core was unresponsive for ${(stall.lagMs / 1000).toFixed(1)} s during ${stall.label ?? "unlabelled work"}`,
  ).catch(() => {
    // The run or task is gone (deleted mid-stall) — nothing to annotate.
  });
});

// Death-watch during a #92 hold: keep polling `tmux has-session` even though
// no turn is in flight, so a session dying mid-hold is caught instead of
// silently stranding the card in `running` until the next boot. Reuses the
// existing DB-derived hold predicate — no new state to track. A turn that
// failed while its background agents kept running is watched too: if that
// REPL dies, nothing else would ever settle their rows, and they would block
// every account switch on the task (`backgroundAgentsHoldTask`) for good.
//
// The death watch asks synchronously on every poll tick, and the predicate
// reads the database, so the probe answers from the last completed read and
// starts the next one (one in flight per task): a hold is seen one tick (400 ms)
// after it begins, and an idle task costs the same one indexed lookup per tick
// it always did. Only "held" answers are kept, so the set holds held tasks only.
// Negative answers (`held === false`, the steady state of every idle session)
// are cached for `HELD_PROBE_FALSE_TTL_MS` and invalidated immediately on turn
// settle, column changes, and background-task notifications — eliminating the
// 2.5 DB worker RPCs/s per idle Claude session while keeping `held === true`
// polling live so release transitions are still observed on the next tick.
const HELD_PROBE_FALSE_TTL_MS = 15_000;
const heldProbeAnswers = new Set<string>();
const heldProbeFalseAt = new Map<string, number>();
const heldProbeInFlight = new Map<string, Promise<void>>();

function invalidateHeldProbe(taskId: string): void {
  heldProbeFalseAt.delete(taskId);
}

function heldSessionProbe(taskId: string): boolean {
  const cachedHeld = heldProbeAnswers.has(taskId);
  if (!cachedHeld) {
    const falseAt = heldProbeFalseAt.get(taskId);
    if (falseAt !== undefined && Date.now() - falseAt < HELD_PROBE_FALSE_TTL_MS) {
      return false;
    }
  }
  if (!heldProbeInFlight.has(taskId)) {
    const refresh = backgroundAgentsHoldTask(taskId)
      .then((held) => {
        if (held) {
          heldProbeAnswers.add(taskId);
          heldProbeFalseAt.delete(taskId);
        } else {
          heldProbeAnswers.delete(taskId);
          heldProbeFalseAt.set(taskId, Date.now());
        }
      }, (err: unknown) => {
        heldProbeAnswers.delete(taskId);
        console.warn(`[agetor] held-task probe failed for task ${taskId}:`, err);
      })
      .then(() => {
        heldProbeInFlight.delete(taskId);
      });
    heldProbeInFlight.set(taskId, refresh);
  }
  return cachedHeld;
}
setHeldSessionProbe(heldSessionProbe);

/** Test hook: resolves once the held-session probe's read in flight for
 *  `taskId` (if any) has updated its answer. Not part of the public surface. */
export async function __heldProbeSettledForTest(taskId: string): Promise<void> {
  await (heldProbeInFlight.get(taskId) ?? Promise.resolve());
}

// Run association for `signalSubagentApiError` (#93): answers "what run id
// is currently in flight for this task, per the orchestrator's OWN `active`
// map?" so a stale async subagent from an older run can't abort a newer
// run's turn. `task.runId` alone isn't enough — it's set the instant
// `startTask` inserts the run row, before `spawnAgent` returns and
// `registerActiveRun` populates `active`, and it's also left stale after a
// run resolves — so the extra `active.has` check (the exact idiom used
// throughout this file, e.g. the busy/idle branch in `sendInput`) is what
// actually answers "in flight right now."
//
// The probe is synchronous and `task.runId` is a database read, so the answer
// comes from the `active` map alone: the most recently registered live run of
// the task. Every path that registers a run first points `task.runId` at it, so
// this is the task's current run whenever that run is live; while a newer run
// is still spawning (not yet registered) it names the older live one, which is
// the turn actually running on the session.
setActiveRunProbe((taskId) => {
  let current: string | null = null;
  for (const [runId, handle] of active) {
    if (handle.taskId === taskId) current = runId;
  }
  return current;
});

// Local-command setting sync (§10 of the model/effort local-command plan):
// claude answers `/model` and `/effort` inside its own TUI and never writes
// an `assistant`/`end_turn` for them — the driver parses the
// `<local-command-stdout>` outcome and fires this regardless of whether the
// change came from the dropdown mirror, a typed command, a picker/slider
// card answer, or a terminal-side edit. `applyClaudeLocalSetting` syncs
// `task.model`/`task.effort` from that outcome WITHOUT re-mirroring back
// into the session (that would be `reconcileTaskSession`'s job, and calling
// it here would bounce a spurious second confirm off the very update we're
// recording).
//
// Applied one at a time per task, in the order claude reported them, so a
// quick `/model a` then `/model b` can't land as `a`.
const localSettingTails = new Map<string, Promise<void>>();
setLocalSettingChangedHandler((taskId, info) => {
  const prev = localSettingTails.get(taskId) ?? Promise.resolve();
  const tail = prev
    .then(() => applyClaudeLocalSetting(taskId, info))
    .then(() => undefined, (err: unknown) => {
      console.warn(`[agetor] syncing a local /model or /effort change for task ${taskId} failed:`, err);
    });
  localSettingTails.set(taskId, tail);
  void tail.then(() => {
    if (localSettingTails.get(taskId) === tail) localSettingTails.delete(taskId);
  });
});

// Background-task notification signal: a parent task-notification JSONL line
// named a background agent/task id. The raw payload is handed to
// claude-subagents, which owns the receipt rule: for ordinary rows ANY
// notification naming the id is the harness's authoritative completion
// receipt (DB flip → lifecycle emit → settle hook → `maybeReleaseHeldTask`,
// `source: "receipt"` so a trailing assistant/attachment flush can't resurrect
// the row the way an inferred settle would allow) — but a Claude Code
// Monitor's ordinary events ride the SAME `<task-notification>` envelope as
// its completion, so a `monitor` row settles only on a terminal receipt and
// records everything else as activity. Tolerant by design: an id matching no
// row, or a duplicate fired again on reattach replay, is a no-op.
setBackgroundTaskSettledHandler((taskId, agentId, body, lineTimestampMs) =>
  // Returns the promise: the claude-tmux dispatch does not wait for it but logs
  // a rejection, and tests await it.
  handleBackgroundTaskNotification(taskId, agentId, body, lineTimestampMs),
);

/**
 * Subscribe to the app-wide lifecycle stream — terminal run-status
 * transitions and column changes. Live-only: subscribers see events from the
 * moment they connect, never a replay. Drives the toast hook in the webview.
 */
export function subscribeGlobal(fn: GlobalListener): () => void {
  globalListeners.add(fn);
  return () => globalListeners.delete(fn);
}

/**
 * Pipeline-runner-only report of a settle the global bus deliberately never
 * carries: a STEP task's run that finished after it was displaced as the
 * task's current run (`task.runId !== runId` — e.g. a continuation a
 * reminder run overwrote). `attachDoneHandler` suppresses the column move and
 * the `run-status` event for such a run, so the runner would otherwise never
 * learn that a handoff may have landed on it (docs/plans/handoff-
 * identification-fix.md RC3). This is a module-level setter, NOT a
 * `GlobalEvent`: no SSE client, toast, OS notification, TUI or `logs --notify`
 * consumer can see it (O6). Same setter pattern as the claude-tmux seams;
 * it also avoids an orchestrator ↔ pipeline-runner import cycle.
 */
export type DisplacedStepRunSettledHandler = (
  taskId: string,
  runId: string,
  status: "succeeded" | "failed" | "cancelled",
) => void;
let displacedStepRunSettledHandler: DisplacedStepRunSettledHandler | null = null;
export function setDisplacedStepRunSettledHandler(
  fn: DisplacedStepRunSettledHandler | null,
): DisplacedStepRunSettledHandler | null {
  const prev = displacedStepRunSettledHandler;
  displacedStepRunSettledHandler = fn;
  return prev;
}

/**
 * Pipeline-runner-only report that the Stop button was pressed on a HELD step
 * task (`cancelRun` → `stopHeldTask`). Its turn already succeeded, so no
 * `cancelled` settle will tell the runner the step was stopped, and the
 * settle that follows the hold's release would otherwise get the release
 * grace and paste the handoff reminder into the session the user just
 * stopped. Same setter pattern as {@link setDisplacedStepRunSettledHandler},
 * and likewise never a `GlobalEvent`.
 */
export type HeldStepStoppedHandler = (taskId: string, runId: string | null) => void;
let heldStepStoppedHandler: HeldStepStoppedHandler | null = null;
export function setHeldStepStoppedHandler(fn: HeldStepStoppedHandler | null): HeldStepStoppedHandler | null {
  const prev = heldStepStoppedHandler;
  heldStepStoppedHandler = fn;
  return prev;
}

/** Report a Stop on a held step task to the pipeline runner (if one is
 *  installed), with the run current when Stop was pressed — the runner's
 *  record of the stop runs later, under its per-parent lock, by which time
 *  Claude may have adopted a continuation that is a NEW turn, not the stopped
 *  one. Never throws — a runner bug must not break Stop. */
async function reportHeldStepStopped(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task?.pipelineParentId) return;
  try {
    heldStepStoppedHandler?.(taskId, task.runId ?? null);
  } catch (err) {
    console.warn(`[agetor] held step stop report failed for task ${taskId}:`, err);
  }
}

/** {@link reportHeldStepStopped} for a pipeline helper only: a Stop that ends
 *  its pending continuation is its outcome, while a step in the same state has
 *  already settled. */
async function reportHelperStopped(taskId: string): Promise<void> {
  if ((await tasks.get(taskId))?.helperOfTaskId) await reportHeldStepStopped(taskId);
}

/** Report a displaced step run's settle to the pipeline runner (if one is
 *  installed). Never throws — a runner bug must not break run settlement. */
function reportDisplacedStepRunSettled(
  task: Task | null | undefined,
  taskId: string,
  runId: string,
  status: RunStatus,
): void {
  if (!task?.pipelineParentId) return;
  if (status !== "succeeded" && status !== "failed" && status !== "cancelled") return;
  try {
    displacedStepRunSettledHandler?.(taskId, runId, status);
  } catch (err) {
    console.warn(`[agetor] displaced step run settle report failed for task ${taskId}:`, err);
  }
}

/** `GlobalEvent` kinds that carry a per-task `taskId` and get stamped with
 *  the task's `pipelineParentId` (when it's a hidden pipeline step row) so
 *  consumers — the webview's toast/notification gates, the CLI's `--notify`,
 *  the TUI — can scope a step's own lifecycle noise to its parent without a
 *  DB round-trip of their own. `pipeline` events already name the parent as
 *  their `taskId`, and `update` carries no task at all. */
const PIPELINE_PARENT_STAMPED_KINDS = new Set<GlobalEvent["kind"]>([
  "run-status",
  "column",
  "interaction",
  "files-sent",
  "fx-auto-resume",
  "send-failed",
  "harness-swap",
]);

/**
 * The pipeline stamp of a per-task event: `pipelineParentId` (when the task is
 * a hidden step row, or the emitter already named it) and the parent's title.
 * One read in the database worker (`orchestrator.pipelineStamp`); an ordinary
 * task, a pipeline PARENT included, gets none. `pipelineParentId` is written
 * once, at insert, so there's nothing to invalidate. Built with
 * `Object.assign` rather than an object-literal spread so this compiles the
 * same whether or not the union member declares the optional fields.
 */
async function stampPipelineParent(e: GlobalEvent): Promise<GlobalEvent> {
  if (!needsPipelineStamp(e)) return e;
  const stamped = e as { taskId: string; pipelineParentId?: string };
  const stamp = await op("orchestrator.pipelineStamp", [stamped.taskId, stamped.pipelineParentId ?? null]);
  if (!stamp) return e;
  return Object.assign(
    {},
    e,
    { pipelineParentId: stamp.parentId },
    stamp.parentTitle ? { pipelineParentTitle: stamp.parentTitle } : {},
  ) as GlobalEvent;
}

/** Whether {@link stampPipelineParent} has anything to look up for `e`: a
 *  per-task kind (see {@link PIPELINE_PARENT_STAMPED_KINDS}) the emitter did
 *  not already stamp with a title (interactions.ts stamps its own
 *  `interaction` events with the parent id only). */
function needsPipelineStamp(e: GlobalEvent): boolean {
  if (!PIPELINE_PARENT_STAMPED_KINDS.has(e.kind) || !("taskId" in e)) return false;
  const stamped = e as { pipelineParentId?: string; pipelineParentTitle?: string };
  if (stamped.pipelineParentTitle !== undefined) return false;
  // interactions.ts stamps its own events from its registry of step parents
  // (every live step is noted at creation and preloaded at boot): one with no
  // parent id is an ordinary task's, with nothing to look up, so it reaches
  // the subscribers at once, while the interaction counts it was raised with
  // still hold.
  if (e.kind === "interaction" && stamped.pipelineParentId === undefined) return false;
  return true;
}

/** Fan a (stamped) global event out to every subscriber, each isolated. */
function fanOutGlobal(stamped: GlobalEvent): void {
  for (const fn of globalListeners) {
    try {
      fn(stamped);
    } catch (err) {
      console.error(`[agetor] global event listener threw on ${stamped.kind}:`, err);
    }
  }
}

/** The tail of the global emit chain while an event is waiting on its stamp
 *  lookup; null when idle. */
let globalEmitTail: Promise<void> | null = null;

/** Fan an app-wide lifecycle event out to every subscriber. Each listener
 *  is isolated (L-R8): a throw inside one — the pipeline runner's own
 *  `handleRunStatus`/`handleColumnChange` dispatch, the SSE bridge, a test
 *  hook — is logged and must never skip the listeners after it, nor unwind
 *  into the emitter.
 *
 *  A per-task event is stamped with its pipeline parent first, which takes a
 *  database read, so events go out through one chain: subscribers see them in
 *  the order they were emitted, and an event with nothing to look up still
 *  waits behind a stamped one emitted before it. With the chain idle such an
 *  event goes out synchronously. The returned promise resolves once the event
 *  reached every subscriber and never rejects (a failed lookup sends the event
 *  unstamped): an async caller awaits it to keep "the listeners have run"
 *  ordering, a synchronous one may drop it. */
function emitGlobal(e: GlobalEvent): Promise<void> {
  const lookup = needsPipelineStamp(e);
  if (!lookup && globalEmitTail === null) {
    fanOutGlobal(e);
    return Promise.resolve();
  }
  const prev = globalEmitTail ?? Promise.resolve();
  const p = prev.then(async () => {
    let stamped = e;
    if (lookup) {
      try {
        stamped = await stampPipelineParent(e);
      } catch (err) {
        console.warn(`[agetor] pipeline stamp lookup failed for a ${e.kind} event:`, err);
      }
    }
    fanOutGlobal(stamped);
  });
  globalEmitTail = p;
  void p.then(() => {
    if (globalEmitTail === p) globalEmitTail = null;
  });
  return p;
}

/** Test hook: resolves once every global event emitted so far has reached
 *  the subscribers (a per-task kind waits for its pipeline stamp read). Not
 *  part of the public surface. */
export async function __globalEventsSettledForTest(): Promise<void> {
  while (globalEmitTail !== null) await globalEmitTail;
}

/**
 * Publish an app-wide lifecycle event from outside the orchestrator (e.g.
 * the auto-updater). Exported so subsystems with their own lifecycle don't
 * have to re-implement the listener set — there's exactly one
 * `subscribeGlobal` channel and the SSE endpoint that feeds the UI is wired
 * to it once. Delivery may finish after this returns (see {@link emitGlobal});
 * it never fails.
 */
export function publishGlobalEvent(e: GlobalEvent): void {
  void emitGlobal(e);
}

/** Canonicalize CR/LF in user-supplied text before it's emitted as a
 *  `user` stream event. The JSONL emit path in claude-tmux.ts does the
 *  same — keeping both sides symmetric guarantees the panel's dedup
 *  (keyed on `data.slice(0,200)`) collapses live + JSONL into one
 *  bubble even when the input arrived with Windows line endings
 *  (`\r\n`) from a clipboard paste. */
function normalizeUserText(s: string): string {
  return s.replace(/\r\n?/g, "\n");
}

/**
 * Update a task's column and broadcast the transition. The row's current
 * column is read in the same transaction as the write (op
 * `orchestrator.setColumn`) so the global event carries the true `prev` —
 * saves the UI from keeping its own diff state. Pass `null` for `runId` when
 * the change isn't tied to a specific run (e.g. orphan reconciliation).
 *
 * `guard` makes the move conditional on the stored rows, checked inside that
 * transaction: a caller that decided from an earlier read (the run is still
 * the task's current one, the card is still in `running`, …) passes the
 * condition here so the move can't land on a task that changed meanwhile.
 * Returns whether the column was written.
 */
async function updateColumn(
  taskId: string,
  runId: string | null,
  next: ColumnId,
  reason?: "api-error" | "approval" | "session-died" | "unknown-command" | "pipeline" | "harness-exhausted" | "harness-swap-failed",
  guard?: ColumnMoveGuard,
): Promise<boolean> {
  const { prev, applied } = await op("orchestrator.setColumn", [taskId, next, guard ?? null]);
  // An unguarded move on a task that no longer exists still reports the
  // transition (prev null), as it always has.
  if ((applied || (!guard && prev === null)) && prev !== next) {
    await emitGlobal({ kind: "column", taskId, runId, column: next, prev, ts: Date.now(), reason });
  }
  return applied;
}

/**
 * Thin export of `updateColumn` (module-private otherwise) for
 * `pipeline-runner.ts` — every column transition the runner drives (a step
 * task settling to `done`, the parent mirroring running/blocked/review/
 * ready) rides the `"pipeline"` reason so the UI/CLI can tell a
 * runner-driven transition apart from an ordinary one (docs/plans/pipelines.md
 * D12).
 */
export async function pipelineUpdateColumn(taskId: string, runId: string | null, next: ColumnId): Promise<void> {
  await updateColumn(taskId, runId, next, "pipeline");
}

/**
 * M7: true when `task` is a pipeline step row (`pipelineParentId` set) whose
 * parent pipeline task no longer exists — the parent row was itself deleted
 * (`deleteTask` cascades every step first, but a step can also be left
 * behind by a bug, a partial cascade failure, or on-disk state predating
 * this fix) with no legitimate way left to "act on the pipeline task
 * instead". The ordinary step-task guards on `deleteTask`/`archiveTask` (and
 * `server.ts`'s matching route checks) exempt exactly this case: routing the
 * user at a parent that's already gone would leave the orphaned step
 * permanently undeletable/unarchivable.
 */
export async function isOrphanedPipelineStep(task: Task): Promise<boolean> {
  return task.pipelineParentId != null && await tasks.get(task.pipelineParentId) == null;
}

/** What a refusal calls a pipeline's hidden task: a helper a step delegated to
 *  carries `pipelineParentId` like a step does, but is not one. */
export function hiddenTaskNoun(task: Pick<Task, "helperOfTaskId">): "helper task" | "step task" {
  return task.helperOfTaskId ? "helper task" : "step task";
}

/**
 * A task is "held" when its terminal run already succeeded but background
 * agents are still running. Derived purely from the DB (not the in-memory
 * `active` map) so the answer survives a restart and doesn't depend on
 * whether the subagent's settle fired before or after the run's completion
 * landed — either interleaving reads the same committed rows.
 *
 * Split into a pure `(task) => boolean` predicate plus a taskId-keyed
 * wrapper so callers that already hold a freshly-fetched `Task` row (e.g.
 * `reapIdleSessions`'s per-candidate guard) can reuse it without a second,
 * redundant `tasks.get`.
 */
async function isTaskHeldByBackgroundAgents(task: Task): Promise<boolean> {
  if (task.column !== "running" || task.runId == null) return false;
  if ((await runs.get(task.runId))?.status !== "succeeded") return false;
  const host = hostHoldOf(task.id);
  if (host !== undefined) return host;
  return await subagents.hasRunning(task.id);
}

/**
 * What an agent host says about a task's background work: `true` when it holds some (a task of its own `tasks` list
 * that is not ambient, or a wake-up Claude scheduled), `false` when it holds none, `undefined` when no host serves the
 * task in this process, so the transcript's subagent rows answer as they do for every other driver (P21: a host's own
 * list is the whole truth of its task, and no clock decides).
 */
function hostHoldOf(taskId: string): boolean | undefined {
  if (!sdkDriverEnabled()) return undefined;
  const hold = sdkHoldOf(taskId);
  if (!hold) return undefined;
  // The log of a host is still being replayed after a restart: until it is read to its end nothing is known to be over.
  return hold.known ? hold.holding : true;
}

/** Exported for `pipeline-runner.ts` (M-R3): a step task whose turn
 *  succeeded but whose background subagents are still running has NOT
 *  settled as far as the pipeline is concerned — the runner keeps that
 *  execution active until `maybeReleaseHeldTask` releases it. */
export async function isHeldByBackgroundAgents(taskId: string): Promise<boolean> {
  const task = await tasks.get(taskId);
  return task ? await isTaskHeldByBackgroundAgents(task) : false;
}

/**
 * Whether running background agents hold the task against an account move:
 * a turn that succeeded and is held in `running` ({@link
 * isHeldByBackgroundAgents}), or a turn that FAILED (an API error) while its
 * background agents kept running, which is never held in `running` but whose
 * REPL hosts those agents all the same. Moving accounts drops that REPL, so
 * every account-switch path (the turn end, the release edge, a claim release,
 * boot, "Switch to next account", a same-stack PATCH) asks this one question
 * and treats both cases alike. A live turn is not "held": it owns the task,
 * and its own end decides.
 *
 * The failed case is exactly a `blocked` card whose current run `failed`: the
 * two states that still show a Stop for the agents (the card's and the run
 * panel's controls are offered on `running` and `blocked` cards only). A
 * running agent row on any other card (a turn the user stopped, which leaves
 * a background shell or a persistent monitor running, or a card the user moved
 * on) holds nothing: such rows may never finish, and with no Stop on the card
 * the switch would wait for them forever.
 */
export async function backgroundAgentsHoldTask(taskId: string): Promise<boolean> {
  // Polled by the claude death watch on every tick of an idle session: one
  // worker op, a boolean-sized reply, never a Task row.
  const { held, failedRunId } = await op("orchestrator.backgroundHold", [taskId, hostHoldOf(taskId)]);
  if (held) return true;
  return failedRunId != null && !active.has(failedRunId);
}

/**
 * Flip a held task to `review` once its last subagent finishes. Called on
 * every subagent completion (via the settle hook), so it must be cheap and
 * safe to call repeatedly — it no-ops unless the task is still held-and-clear:
 * the user hasn't moved the card, the terminal run still succeeded, and no
 * subagent is left running. A newer in-flight run (status !== succeeded) also
 * bails, so a held release can't stomp a follow-up turn's `running` state.
 *
 * Drains the session's JSONL FIRST (docs/plans/handoff-identification-fix.md,
 * RC1). The subagent watcher scans the same JSONL independently of the
 * session tailer, so it can settle the last subagent — and reach this hook —
 * a few hundred ms before the tailer has dispatched the very
 * `<task-notification>` line that starts Claude's auto-continuation. Without
 * the drain the release would flip the card to `review` (and a pipeline step
 * would settle the pre-continuation run) a beat before the continuation is
 * adopted. With it, a line that is already on disk is dispatched now:
 * `maybeAdoptContinuation` points `task.runId` at a `running` continuation run
 * and the fresh read below bails on the `!== "succeeded"` check. The drain is
 * a no-op when this hook is reached from inside the tailer's own dispatch
 * (re-entry guard) — there the tailer already adopted ahead of the settle —
 * and it never fires a staged end_turn. A release whose notification line is
 * not on disk yet (the `checkDone`/`checkStale` paths) still releases; the
 * pipeline runner's release grace covers that case.
 */
/** Held tasks whose Stop is being carried out: the host's own exit can release the card before `stopHeldTask` does, and that
 *  release is as much "the user's Stop" as the other one (no "succeeded" for work they stopped). */
const userStoppedHeldTasks = new Set<string>();

async function maybeReleaseHeldTask(taskId: string, optsIn: { stopped?: boolean } = {}): Promise<void> {
  const opts = { stopped: optsIn.stopped === true || userStoppedHeldTasks.has(taskId) };
  // A delete or archive tearing the task's session down settles its subagent
  // rows on the way out; moving the card to `review` then would fire a column
  // event, a toast, an OS notification and the pipeline runner's column
  // listener for a task that is going away (or already frozen).
  if (deletingTaskIds.has(taskId)) return;
  drainSessionJsonl(taskId);
  if (sdkDriverEnabled()) drainSdkTranscript(taskId);
  // A continuation the drain just adopted writes its run row and points
  // `task.runId` at it through the run's queue: wait for that write, so the
  // read below sees the new running run (and releases nothing), as it did when
  // the adoption wrote synchronously.
  await awaitContinuationOpen(taskId);
  const task = await tasks.get(taskId);
  if (!task || task.archivedAt != null) return;
  if (task.column === "running" && task.runId != null) {
    // The whole hold predicate is re-checked in the write's transaction: a
    // follow-up minted meanwhile (a new `runId`), a subagent that started
    // again or a user move must not be overwritten by this release.
    const hostHolds = hostHoldOf(taskId);
    // Claude is in a turn on the host (the answer to a task that just finished, say): that turn's own end settles the card.
    if (hostHolds !== undefined && sdkHoldOf(taskId)?.turnRunning === true) return;
    const releasedRunId = task.runId;
    const released = await updateColumn(taskId, releasedRunId, "review", undefined, {
      columnIn: ["running"],
      runId: releasedRunId,
      runStatus: "succeeded",
      noRunningSubagents: true,
      notArchived: true,
      ...(hostHolds !== undefined ? { hostHolds } : {}),
    });
    // A task on an agent host posted its turn's "succeeded" as `held` (nothing says done while work goes on): this is the
    // moment the work ended with no continuation turn to say so, so the notification is posted now, once.
    if (released && hostHolds === false && hostHoldOf(taskId) === true) {
      // The host's list grew between the read above and the write: the `tasks` event that said so pulled back a card that was
      // still Running (nothing to do), and this release landed after it. Work is running, so the card goes back and nothing
      // says "succeeded".
      await pullBackParkedTask(taskId);
    } else if (released && hostHolds !== undefined && opts.stopped !== true) {
      // Not after the user's own Stop: they asked for it to end, and a "succeeded" for work they stopped is no news.
      await emitGlobal({ kind: "run-status", taskId, runId: releasedRunId, status: "succeeded", ts: Date.now() });
    }
  }
  // A "switch to next account" deferred behind the background agents runs now.
  // Not only on the release above: a turn that FAILED with background agents
  // still running (an API error) is never held in `running`, yet its switch
  // waited for the same agents, and this edge is the only one left to apply it.
  settleWaitingScheduledSwitch(taskId);
  // Once background agents have settled and no new turn took over, schedule
  // post-turn hibernation so the idle Claude REPL + MCP tree isn't left resident.
  if (hasSessionState(taskId)) schedulePostTurnHibernate(taskId);
}

/**
 * Pull a `review` card back to `running` when a background agent is
 * discovered (newly, or once again) `running` for its task — the mirror
 * image of `maybeReleaseHeldTask` above. Fired from claude-subagents.ts'
 * `setParkedDiscoveryHandler` on every fresh-insert or resumed-running edge,
 * so it must be cheap and idempotent (a no-op call is the common case: most
 * discoveries happen while the card is already `running`, not `review`).
 *
 * Deliberately narrow — only `review → running`, and only when the card's
 * own terminal run actually `succeeded` (i.e. this looks like the #92 hold
 * shape: the visible turn finished, background work continued after it).
 * Never pulls from `done`/`blocked`/`ready`/`backlog` — those encode user
 * intent or an error state the discovery of a background agent must not
 * override.
 */
async function pullBackParkedTask(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task || task.column !== "review" || task.runId == null) return;
  // A task on an agent host is pulled back by its host's task list alone: a transcript row that says running while the
  // host reports nothing is not work (P21).
  const hostHold = sdkDriverEnabled() ? sdkHoldOf(taskId) : null;
  if (hostHold && (!hostHold.known || !hostHold.holding)) return;
  const runId = task.runId;
  // Re-checked in the write's transaction, so a user move or a new run since
  // the read above is never overwritten.
  const moved = await updateColumn(taskId, runId, "running", undefined, {
    columnIn: ["review"],
    runId,
    runStatus: "succeeded",
  });
  if (!moved) return;
  const data = "background agent active — task pulled back to running";
  await saveAndEmit({ runId, taskId, stream: "status", data });
}

/** Test hook: drive the event bus directly to verify SSE routing without
 *  needing a live agent. Not part of the public surface. */
export function __emitForTest(e: RunEvent): void {
  emit(e);
}

/** Test hook: drive the global event bus directly to verify the `/events`
 *  SSE wiring without orchestrating a real run. Not part of the public
 *  surface. */
export async function __emitGlobalForTest(e: GlobalEvent): Promise<void> {
  await emitGlobal(e);
}

/**
 * Test hook: build and immediately fire a `makeChunkHandler` chunk for a
 * given run/task — the SAME handler real runs use (`runs.appendEvent` +
 * SSE emit + todo-progress/claude-plan detection + the api-error/
 * session-died/unknown-command sentinel checks). Lets orchestrator-level
 * tests (e.g. `orchestrator-claude-plan.test.ts`) drive synthetic
 * `tool_use`/`tool_result` chunks through the real detection pipeline
 * without a canned fake-driver scenario for every shape under test. Not
 * part of the public surface. */
export async function __dispatchChunkForTest(
  runId: string,
  taskId: string,
  kind: AgentKind,
  stream: RunEvent["stream"],
  data: string,
  lineUuid?: string,
): Promise<void> {
  makeChunkHandler(runId, taskId, kind, null)(stream, data, lineUuid);
  await runChunksSettled(runId);
}

/**
 * Bridge: interactions.ts publishes new/resolved entries here so they ride the
 * same SSE stream the UI is already subscribed to (the UI distinguishes them
 * from regular log events via `stream === "interaction"`) AND the app-level
 * global bus so the notification hook can alert the user.
 *
 * Both bridges are installed exactly once, at module load (below). The
 * resolved bridge emits the per-task `interaction_resolved` SSE event AND the
 * global `interaction`/`resolved` event, which the webview tracker and the
 * native-notification removal hooks rely on.
 *
 * `setBroadcaster`/`setResolvedBroadcaster` install a single process-wide
 * callback and return the one they replaced, so a test that overrides them to
 * capture raw broadcasts must restore the returned fn when done. Exported and
 * idempotent so a test can also re-install the real wiring outright.
 */
export function wireInteractionBroadcast(): void {
  setRunEventEmitter(emit);
  setBroadcaster((req: AnyRequest, reason) => {
    emit({
      runId: req.runId,
      taskId: req.taskId,
      stream: "interaction",
      data: JSON.stringify(req),
      ts: req.createdAt,
    });
    // A delivery change republishes the same card. The panel needs that
    // payload; a second app-level "pending" event would alert again and
    // bump the board's pending count for a prompt that is already showing.
    if (reason === "update") return;
    // Also ride the app-level bus so the notification hook can alert the user
    // even when no panel for this task is open (or it's open but the window is
    // backgrounded and can't repaint the card). The per-task `interaction`
    // event above only reaches the RunPanel subscribed to this task.
    void emitGlobal({
      kind: "interaction",
      taskId: req.taskId,
      runId: req.runId,
      state: "pending",
      interactionId: req.id,
      ts: req.createdAt,
      // Forwarded off the request itself (interactions.ts stamps it at
      // registration); `emitGlobal`'s own stamp only fills it when absent.
      ...(req.pipelineParentId ? { pipelineParentId: req.pipelineParentId } : {}),
    });
  });

  // Companion bridge for the *removal* side. Every answer*/cancel* path in
  // interactions.ts calls into this, so the run panel can drop the card
  // immediately instead of waiting for a refresh poll. Without this, scraper
  // auto-cancel and run-cancellation leave stale cards in the panel (the
  // existing additions-only SSE plumbing has no way to signal "this is gone").
  setResolvedBroadcaster((res: InteractionResolved) => {
    emit({
      runId: res.runId,
      taskId: res.taskId,
      stream: "interaction_resolved",
      data: JSON.stringify({ id: res.id, kind: res.kind }),
      ts: Date.now(),
    });
    // App-level companion to the pending emit above — lets the notification
    // hook clear its "Waiting on you" alert once the last prompt is gone.
    void emitGlobal({
      kind: "interaction",
      taskId: res.taskId,
      runId: res.runId,
      state: "resolved",
      interactionId: res.id,
      ts: Date.now(),
      ...(res.pipelineParentId ? { pipelineParentId: res.pipelineParentId } : {}),
    });
  });
}

// The single install of both bridges. Nothing else in production may call
// setBroadcaster/setResolvedBroadcaster: a second install REPLACES the first,
// which is how the global `interaction`/`resolved` event once went missing
// (a per-task-only resolved bridge used to be installed right after this).
wireInteractionBroadcast();

/**
 * Decide what to do with runs left in `status='running'` from a previous
 * agetor process. For claude-code runs whose tmux session is still alive
 * (the REPL is detached — it survives our exit), we *reattach* and resume
 * tailing claude's JSONL; the run stays in `running` and the user picks up
 * where they left off. Anything else (tmux gone, JSONL missing, codex run
 * whose child process died with us) is flipped to `orphaned`.
 *
 * We never enumerate-and-kill `agetor-*` sessions here. Agetor runs on the
 * user's *shared* default tmux socket, so a blind sweep would reap sessions
 * belonging to a different agetor instance (dev vs release DB) or to a
 * `bun test` run — the bug this deliberately avoids. Every kill agetor issues
 * is keyed to a specific task id from *this* instance's own DB (see the
 * per-row `killSessionByName` below, `killTaskSession` on delete/archive, and
 * codex's own teardown), so it can never touch a foreign instance's sessions.
 * A genuinely-leaked session (crash artifact, or a task deleted while agetor
 * was offline) is simply left alive rather than risk killing a live one.
 *
 * Called once at boot from `src/bun/index.ts`.
 */
/** How long after a claude run started its session JSONL may still be missing
 *  without that meaning the session is broken: claude writes the file when it
 *  takes the first prompt, a few seconds after the spawn — or, on a big
 *  project, as late as the spawner's own boot timeout. Sized past
 *  `CLAUDE_BOOT_TIMEOUT_MS` so a slow boot whose previous owner handed off
 *  mid-launch is never killed as "JSONL missing" while it is still healthy.
 *  It does not cover the spawner's busy-pane extension
 *  (`CLAUDE_BOOT_WORKING_MAX_MS`): `reconcileOrphans` holds the boot gate while
 *  it waits, so a session still inside slow startup hooks past this grace is
 *  orphaned on a restore. */
export const CLAUDE_JSONL_APPEAR_GRACE_MS = CLAUDE_BOOT_TIMEOUT_MS + 5_000;

export async function reconcileOrphans(): Promise<number> {
  // Sort newest-first so the at-most-one-reattach-per-task rule below keeps
  // the latest run row. If agetor crashed in the narrow window between
  // `sendTurnInExistingSession` inserting Run2 and `attachDoneHandler`
  // marking Run1 succeeded, the DB has two `running` rows for the same
  // task; only the latest reflects the user's current intent. Older
  // siblings get flipped to orphaned so we never have two SessionState
  // objects fighting for the same tmux session.
  const stale = await op("orchestrator.runningRuns", []);

  const reattachedTaskIds = new Set<string>();
  const orphaned: { id: string; task_id: string; prevColumn: ColumnId | null; kind: AgentKind | null }[] = [];
  // Runs whose limit settlement had already persisted an automatic
  // `pendingSwap` before the crash: the swap is resumed by the boot swap
  // reconcile, so these are recorded `failed` (reason `harness-swap`) and the
  // task keeps its column and `run_id`. Orphaning them would emit `orphaned`
  // (settling a pipeline step), flip the card to `ready` and null `run_id`,
  // and the reconcile would block instead of resuming.
  const swapInterrupted: { id: string; task_id: string }[] = [];

  // OpenCode 2.x server runs (orchestrator-opencode-server.ts): the adopted
  // servers are asked, all at once under one budget, which sessions they still
  // have; the loop below and the held-task pass read the answers.
  const opencodeServer = await reconcileOpencodeServerRuns(stale);

  // Runs an agent host serves (§3.3): the rows that name one, and the hosts they claim for the second pass below.
  const hostRows = new Map((await runs.listRunningWithHost()).map((r) => [r.id, r]));
  const claimedHosts = new Set<string>([...hostRows.values()].flatMap((r) => (r.hostId ? [r.hostId] : [])));

  // Every row's task and harness in two hops, not two per row.
  const staleTasks = await op("orchestrator.getTasks", [stale.map((row) => row.task_id)]);
  const staleHarnesses = await op("orchestrator.resolveHarnesses", [stale.map((row) => row.agent)]);

  // Every run of a host's task is added to its session before the first replay starts (N5).
  holdSdkBegins();
  const hostTaskIds = new Set<string>();
  for (const [index, row] of stale.entries()) {
    const task = staleTasks[index] ?? null;
    const prevColumn: ColumnId | null = task?.column ?? null;
    const kind = staleHarnesses[index]?.kind ?? null;
    const interruptedSwap = task?.harnessState?.pendingSwap;
    if (task && interruptedSwap && !interruptedSwap.manual && interruptedSwap.runId === row.id) {
      swapInterrupted.push({ id: row.id, task_id: row.task_id });
      continue;
    }
    // A run an agent host serves, or a Claude run of this switch that never got to name its host (T60 removes the
    // switch): replayed from the host's log, or started again, or orphaned (§3.3 rows 2 and 4 to 8).
    const hostRow = hostRows.get(row.id);
    if (kind === "claude-code" && (hostRow !== undefined || (sdkDriverEnabled() && row.tmux_session === null))) {
      let handled = false;
      try {
        // A run that waited for the folder-trust card has no host yet: its flag is on the run's own row.
        const awaiting = hostRow !== undefined ? hostRow.awaitingTrust === true : ((await runs.get(row.id)) as { awaitingTrust?: boolean } | null)?.awaitingTrust === true;
        handled = await bootSdkRun(row, hostRow?.hostId ?? null, awaiting, task, (r) => orphanSdkRun(r, prevColumn));
      } catch (err) {
        console.warn(`[agetor] reconnecting run ${row.id} to its agent host failed:`, err);
      }
      if (handled) {
        reattachedTaskIds.add(row.task_id);
        hostTaskIds.add(row.task_id);
        const id = sdkHostIdOfTask(row.task_id);
        if (id) claimedHosts.add(id);
        continue;
      }
      orphaned.push({ id: row.id, task_id: row.task_id, prevColumn, kind });
      continue;
    }
    // claude-code, codex, gemini, opencode and copilot runs can be reattached
    // when their detached tmux session is still alive. Cursor, antigravity and
    // fx are ACP over stdio: a `running` row is orphaned (cursor also kills a
    // leftover tmux name from the old driver, then rebuilds open questions from
    // `cursor_asks`; antigravity kills the `agy -p` session of an older build
    // the same way, keyed to the task id). The reattach key differs by kind:
    // claude needs its JSONL session uuid (`claude_session_id`), codex needs
    // its thread id (`codex_session_id`), gemini needs its self-issued uuid
    // (`gemini_session_id`), opencode needs its discovered `ses_…` id
    // (`opencode_session_id`), copilot needs its self-issued uuid
    // (`copilot_session_id`). Codex, gemini, opencode and copilot
    // sessions only live while their turn is in flight, so a reattachable one
    // was still running when agetor restarted. If we already reattached a
    // newer sibling for this task, orphan the older one — only one
    // SessionState can drive a given tmux session at a time.
    if (kind === "cursor") {
      // ACP has no mid-turn reattach. A name left from the old tmux driver
      // is this task's own session; kill that one, then orphan the row.
      if (row.tmux_session) {
        try {
          await killSessionByName(row.tmux_session);
        } catch (err) {
          console.warn(`[agetor] could not kill leftover cursor tmux ${row.tmux_session}:`, err);
        }
      }
      orphaned.push({ id: row.id, task_id: row.task_id, prevColumn, kind });
      continue;
    }
    if (kind === "antigravity") {
      // `agy acp` is a piped child that died with the core: nothing to reattach.
      // A run row that still names a tmux session is from the retired `agy -p`
      // driver; kill that session by this task's own id (I8), never enumerate.
      if (row.tmux_session) {
        try {
          await dropAntigravitySession(row.task_id);
        } catch (err) {
          console.warn(`[agetor] could not kill leftover antigravity tmux ${row.tmux_session}:`, err);
        }
      }
      orphaned.push({ id: row.id, task_id: row.task_id, prevColumn, kind });
      continue;
    }

    // OpenCode 2.x on the agetor-owned server (plan D9, breadcrumb
    // `server=agetor`): reattached over HTTP, or orphaned. Any other run
    // (`shared`/`standalone`, or not OpenCode) gets null and the paths below.
    const serverReattach = kind === "opencode" ? opencodeServer.reattach(row, task, reattachedTaskIds.has(row.task_id)) : null;
    if (serverReattach === true) {
      reattachedTaskIds.add(row.task_id);
      continue;
    }
    if (serverReattach === false) {
      orphaned.push({ id: row.id, task_id: row.task_id, prevColumn, kind });
      continue;
    }

    const reattachKey =
      kind === "claude-code" ? row.claude_session_id
      : kind === "codex" ? row.codex_session_id
      : kind === "gemini" ? row.gemini_session_id
      : kind === "opencode" ? row.opencode_session_id
      : kind === "copilot" ? row.copilot_session_id
      : null;
    // fx is driven over ACP/stdio, not tmux — nothing to reattach to, so a
    // `running` fx row at boot always takes the orphaned→ready path.
    // Split into a cheap sync pre-check and a separate async liveness probe
    // (rather than one `&&` chain) — `sessionExistsByName` is genuinely async
    // now (wave 1), and a boolean-context `&&` with an un-awaited Promise
    // operand would evaluate to always-truthy (the Promise object itself),
    // silently skipping the actual liveness check. The `if` guard preserves
    // the original short-circuit (never probes tmux for a row that can't
    // possibly reattach) and keeps TS's narrowing of `row.tmux_session` to
    // `string` for everything below.
    let canTryReattach = false;
    if (
      (kind === "claude-code" || kind === "codex" || kind === "gemini" || kind === "opencode" || kind === "copilot")
      && task !== null
      && row.tmux_session !== null
      && reattachKey !== null
      && !reattachedTaskIds.has(row.task_id)
    ) {
      canTryReattach = await sessionExistsByName(row.tmux_session);
    }

    if (canTryReattach && task) {
      // Attribute any event-loop stall during this reattach (JSONL re-tail,
      // tmux probes, DB seeding) to the task, so the lag monitor names it in
      // the log and on the run instead of reporting an anonymous stall.
      const endLag = beginLagLabel(`boot reattach · task ${row.task_id}`, { taskId: row.task_id, runId: row.id });
      try {
        const cwd = task.worktreePath ?? task.workdir;
        const harness = await resolveHarness(task.agent);
        const onChunk = makeChunkHandler(row.id, row.task_id, kind as AgentKind, task.mode);
        const spawned = kind === "claude-code"
          ? await reattachSession({
              taskId: row.task_id,
              cwd,
              sessionId: row.claude_session_id as string,
              // Reattach only TAILS the JSONL (no spawn, no pin), so it reads
              // where the live claude actually writes: an env-map-HOME-only
              // account writes under `<HOME>/.claude`, which the spawn-pin
              // value (null there) would miss (CR1).
              configDir: harness ? claudeConfigDirFor(harness) : null,
              onChunk,
              seenLineUuids: await runs.seenLineUuidsForTask(row.task_id),
              mode: task.mode,
              harnessFailover: await harnessFailoverEnabledFor(task),
              // A session spawned moments before the previous owner exited (an
              // app taking the port over from a live background core) may not
              // have written its JSONL yet: wait for it rather than killing a
              // healthy session as "JSONL missing".
              jsonlWaitUntil: row.started_at + CLAUDE_JSONL_APPEAR_GRACE_MS,
            })
          : kind === "codex"
          ? await reattachCodexSession({
              taskId: row.task_id,
              runId: row.id,
              sessionName: row.tmux_session as string,
              onChunk,
              seenLineUuids: await runs.seenLineUuidsForTask(row.task_id),
            })
          : kind === "gemini"
          ? await reattachGeminiSession({
              taskId: row.task_id,
              runId: row.id,
              sessionName: row.tmux_session as string,
              onChunk,
              seenLineUuids: await runs.seenLineUuidsForTask(row.task_id),
            })
          : kind === "opencode"
          ? await reattachOpencodeTurn(row.id, row.task_id, row.agent, row.tmux_session as string, cwd, onChunk)
          : await reattachCopilotSession({
              taskId: row.task_id,
              runId: row.id,
              sessionName: row.tmux_session as string,
              onChunk,
              seenLineUuids: await runs.seenLineUuidsForTask(row.task_id),
              sessionId: row.copilot_session_id as string,
              copilotHome: copilotHome({ harnessHome: harness?.home ?? null, harnessEnv: harness?.env ?? null }),
              mode: task.mode ?? defaultModeFor("copilot"),
              model: task.model ?? DEFAULT_MODEL.copilot,
              onSubagent: makeCopilotSubagentSink(row.id, row.task_id),
            });
        if (spawned) {
          // Pre-seed `handle.apiError` when the prior process had already
          // emitted the api-error status to run_events for this run. The
          // reattach replay can't re-emit it — the assistant-line uuid is in
          // seenLineUuids, so `dispatchLine` short-circuits before the
          // mapper runs — so without this seed `attachDoneHandler` would
          // resolve with `wasApiError=false` and bounce the column from the
          // (correctly-persisted) `blocked` back to `review` on the first
          // pending-end-turn fire. `hasPriorApiErrorStatus` pins the
          // `(run_id)` index (a bare EXISTS let the planner walk the whole
          // `status` stream) and ignores subagent tailers' own transient
          // api-error rows (`subagent_id IS NULL`, since #81), which must not
          // seed the main run's apiError. Read before the run registers, so
          // registering, seeding and attaching the done handler happen with
          // nothing awaited in between.
          const priorApiError = await runs.hasPriorApiErrorStatus(row.id, CLAUDE_API_ERROR_STATUS_PREFIX);
          registerActiveRun(row.id, row.task_id, task, spawned);
          if (priorApiError) {
            const handle = active.get(row.id);
            if (handle) handle.apiError = true;
          }
          attachDoneHandler(row.id, row.task_id, spawned);
          reattachedTaskIds.add(row.task_id);
          // Visible seam in the run panel so the user can tell where the
          // process boundary is. Non-JSONL chunk → no dedup key needed.
          onChunk("status", "reconnected to live session after agetor restart");
          continue;
        }
        // JSONL missing despite live tmux — can't safely resume; kill the
        // session and fall through to orphan marking.
        await killSessionByName(row.tmux_session as string);
      } finally {
        endLag();
      }
    }
    orphaned.push({ id: row.id, task_id: row.task_id, prevColumn, kind });
  }

  const now = Date.now();
  for (const row of swapInterrupted) {
    await runs.update(row.id, { status: "failed", endedAt: now, exitCode: -1 });
    await saveStatusLineQuietly(row.id, row.task_id, "the core restarted during the account switch — finishing it");
    await emitGlobal({ kind: "run-status", taskId: row.task_id, runId: row.id, status: "failed", ts: now, reason: "harness-swap" });
  }
  if (orphaned.length > 0) {
    // One transaction (op `orchestrator.orphanRuns`) for every orphan: the run
    // `orphaned` with its status line, its task back to `ready` when it still
    // sits in `running`. Copilot owns its subagent rows (the claude watcher is
    // the only other writer, and its rows are retired by the held-task pass
    // below): a dead copilot run can never settle its tabs, and a row left
    // `running` would read as a live background agent forever, so the op
    // settles them too.
    await op("orchestrator.orphanRuns", [
      orphaned.map((row) => ({ id: row.id, task_id: row.task_id, copilot: row.kind === "copilot" })),
      now,
    ]);
    for (const row of orphaned) {
      await emitGlobal({
        kind: "run-status",
        taskId: row.task_id,
        runId: row.id,
        status: "orphaned",
        ts: now,
      });
      if (row.prevColumn === "running") {
        await emitGlobal({ kind: "column", taskId: row.task_id, runId: null, column: "ready", prev: row.prevColumn, ts: now });
      }
    }
  }

  // §3.3 second pass: the host files no running run claimed.
  try {
    if (sdkDriverEnabled() || hostRows.size > 0) await reconcileSdkHostFiles(claimedHosts);
  } finally {
    releaseSdkBegins(); // the replays start now, every run registered
  }

  // Deliberately NO straggler sweep here. Sessions live on the shared default
  // tmux socket, so enumerating + killing every un-reattached `agetor-*`
  // session would reap a sibling instance's (dev vs release DB) or a test
  // run's live sessions. We reattach what we can, orphan the rest in the DB,
  // and leave any unaccounted-for session alive.
  const tmuxReattached = reattachedTaskIds.size - hostTaskIds.size;
  if (tmuxReattached > 0) {
    console.log(`[agetor] reattached to ${tmuxReattached} live tmux session(s)`);
  }
  if (hostTaskIds.size > 0) {
    console.log(`[agetor] reconnected to the agent host of ${hostTaskIds.size} task(s)`);
  }
  if (orphaned.length > 0) {
    console.log(`[agetor] orphaned ${orphaned.length} run(s) with no recoverable session`);
  }

  // Open Cursor questions survive the process. Rebuild them from cursor_asks
  // after the orphan writes, so a card's follow-up
  // addresses a task that is no longer `running`.
  try {
    await rebuildOpenCursorAsks();
  } catch (err) {
    console.warn("[agetor] could not rebuild open cursor questions:", err);
  }

  // Held tasks — and, more generally, ANY task with a stuck `running`
  // subagents row — are invisible to the pass above: their terminal run is
  // already `succeeded`, so it never appears in the `status='running'` scan
  // and nothing re-arms the subagent watcher that would eventually release
  // the card. Left alone, a restart strands them forever. This used to only
  // scan `tasks WHERE column = 'running'`, which covers the classic
  // held-in-running case but has a blind spot: a `review`/`done`-column task
  // whose subagents row is still `running` after a restart (the terminal run
  // resolved and moved the card out of `running` *before* the crash, so the
  // old scan skipped it entirely) was invisible here too — nothing ever
  // re-armed its watcher or orphaned its rows, and the badge/tab dot stayed
  // stuck forever. Source the wider set instead: every task with at least
  // one `running` subagents row, regardless of column.
  let reArmed = 0;
  let released = 0;
  const heldTaskIds = await subagents.taskIdsWithRunning();
  // A server=agetor task whose last turn is over but whose background subagents
  // still run on the server (after a restart or a hand-over): listen for them
  // again instead of orphaning their rows.
  const lingeredTaskIds = await opencodeServer.lingerHeldTasks(reattachedTaskIds);
  // Every held task and its harness in two hops, not two per task.
  const heldTasks = await op("orchestrator.getTasks", [heldTaskIds]);
  const heldHarnesses = await op("orchestrator.resolveHarnesses", [heldTasks.map((t) => t?.agent ?? "")]);
  for (const [index, heldId] of heldTaskIds.entries()) {
    const task = heldTasks[index] ?? null;
    if (!task) continue;
    const heldKind = heldHarnesses[index]?.kind ?? null;
    // OpenCode rows are settled by whatever drives the session: on the
    // agetor-owned server the driver settles each child live (and a lingering
    // handle keeps doing so after the root turn ends); on `opencode run` the
    // export refresh in the tmux driver's `beforeSettle` does it at turn end.
    // Only a reattached tmux tail, a reattached server turn or a boot linger
    // (above) will still settle them; with none — the turn died with the
    // restart, or the task has since switched harness — nothing ever will, so
    // orphan them now. The settle hook then releases a held card. Runs before
    // the claude branch so a claude task's leftover OpenCode rows can't hold it
    // either.
    const openCodeTailLive =
      heldKind === "opencode" && (opencodeSessionActive(heldId) || hasOpencodeServerTurn(heldId) || lingeredTaskIds.has(heldId));
    if (!openCodeTailLive) {
      released += await orphanRunningOpencodeSubagents(heldId, "agetor restarted while it was running");
    }
    if (heldKind !== "claude-code") {
      // A live OpenCode tail owns its own rows (its `beforeSettle` retires
      // them); the generic orphaning below would pull them out from under it.
      if (openCodeTailLive) continue;
      // Copilot and antigravity write subagent rows only through a per-turn
      // sink: no watcher ever re-arms for them, so a row still `running`
      // outside a live turn (its run's in-turn `settleAll` write failed, or
      // the task's harness changed) can never settle. A reattached copilot
      // turn owns its OWN run's rows — leave those to its sink — and every
      // other run's rows are retired through that run's sink, so the
      // lifecycle events and the held-task release fire exactly as on a
      // normal settle. An antigravity turn is never reattached, so the
      // generic orphaning retires all of its rows; any other kind (claude
      // rows left behind by a harness switch) has nothing that could ever
      // settle them either.
      const liveRunId = heldKind === "copilot" && reattachedTaskIds.has(heldId) ? task.runId : null;
      if (liveRunId) {
        const staleRunIds = new Set(
          (await subagents
            .listForTask(heldId))
            .flatMap((r) => (r.status === "running" && r.runId && r.runId !== liveRunId ? [r.runId] : [])),
        );
        for (const staleRunId of staleRunIds) {
          await makeCopilotSubagentSink(staleRunId, heldId).settleAll("orphaned");
          released++;
        }
      } else {
        await orphanRunningSubagents(heldId);
        released++;
      }
      continue;
    }
    // A task on an agent host: the host's own task list decides, and its log is replayed in a pass of its own
    // (`releaseSdkBegins`), after which `holdChanged` releases or keeps the card. No terminal session exists to look for.
    if (sdkDriverEnabled() && await isHostTask(heldId)) {
      if (!hasSdkSession(heldId)) {
        // No session of the host in this process. Only a host that is DEAD holds nothing any more: one that is alive, or that
        // cannot be told from alive (its state unreadable, the attach failed), still runs the task's commands, so the card
        // stays held and the host is attached again with a growing pause (`retryHeldHostAttach`).
        if (await taskHostIsDead(heldId)) {
          await orphanRunningSubagents(heldId);
          released++;
        } else {
          retryHeldHostAttach(heldId, 1);
        }
      }
      continue;
    }
    if (!await subagents.hasRunning(heldId)) continue;

    if (task.column === "running") {
      // Classic held-task path, unchanged: only proceed when the terminal run
      // has actually succeeded (i.e. this is a genuinely stuck "held for
      // background agents" task, not an ordinary run still legitimately in
      // progress that just happens to also have live subagent rows).
      if (!await isHeldByBackgroundAgents(heldId)) continue;
      if (await sessionExistsByName(sessionNameFor(heldId))) {
        const run = task.runId ? await runs.get(task.runId) : null;
        // No JSONL session id means no watch directory to derive, so nothing will
        // ever observe these agents finishing. Treat it exactly like a dead
        // session and release, rather than leaving the card held forever.
        if (!run?.claudeSessionId) {
          await orphanRunningSubagents(heldId);
          released++;
          continue;
        }
        const cwd = task.worktreePath ?? task.workdir;
        const harness = await resolveHarness(task.agent);
        // `.ready` = the seed finished: the boot path waits for each watcher's
        // seed (so the held-task decision below sees a consistent view) but
        // the seed itself is cooperative and yields to the event loop.
        await attachSubagentWatcher({
          taskId: heldId,
          runId: run.id,
          jsonlPath: jsonlPathFor(cwd, run.claudeSessionId, harness ? claudeConfigDirFor(harness) : null),
        }).ready;
        reArmed++;
      } else {
        // Session gone: no watcher could ever observe these agents finishing, so
        // flip the rows now. `orphanRunningSubagents` fires the settle hook →
        // `maybeReleaseHeldTask` → the card advances to `review`.
        await orphanRunningSubagents(heldId);
        released++;
      }
      continue;
    }

    // Blind-spot path: any column other than `running` (review, done, ready,
    // blocked, archived or not). `isHeldByBackgroundAgents` doesn't apply
    // here — it only ever looks at `column === 'running'` rows — but the
    // task's terminal run resolved normally (that's how the card got out of
    // `running` before the crash), so `task.runId` still reliably points at
    // that succeeded run and its `claudeSessionId`. Mirror the exact same
    // session-alive / session-id-recoverable branch structure as above.
    // HARD INVARIANT: never kill or create tmux sessions here — only re-arm
    // watchers and flip DB rows.
    if (await sessionExistsByName(sessionNameFor(heldId))) {
      const run = task.runId ? await runs.get(task.runId) : null;
      if (!run?.claudeSessionId) {
        await orphanRunningSubagents(heldId);
        released++;
        continue;
      }
      const cwd = task.worktreePath ?? task.workdir;
      const harness = await resolveHarness(task.agent);
      await attachSubagentWatcher({
        taskId: heldId,
        runId: run.id,
        jsonlPath: jsonlPathFor(cwd, run.claudeSessionId, harness ? claudeConfigDirFor(harness) : null),
      }).ready;
      reArmed++;
    } else {
      // Session gone: orphan the rows. Unlike the held-in-running case, the
      // settle hook's `maybeReleaseHeldTask` safely bails here (task.column
      // isn't `running`), so this only clears the stale subagent rows — it
      // does not move the card, which is already sitting wherever the user
      // (or the earlier normal completion) left it.
      await orphanRunningSubagents(heldId);
      released++;
    }
  }
  if (reArmed > 0 || released > 0) {
    console.log(`[agetor] held tasks: re-armed ${reArmed} watcher(s), released ${released} background-agent row(s)`);
  }

  // Harness-stack handoff copies no row can clean up any more (re-keyed
  // sessions, deleted tasks; migration 088). Cooperative, never rejects, and
  // not awaited: boot must not wait on file removal.
  void sweepOrphanedHandoffCopiesAtBoot();

  // The log directory of the retired `agy -p` driver. Not awaited, never rejects.
  void sweepAntigravityLogs();

  return orphaned.length;
}

/**
 * Whether a worktree-isolated pipeline step row is missing any checkout it
 * shares with its parent (docs/architecture/pipelines.md,
 * docs/architecture/multi-repo-tasks.md). A step never materializes its own:
 * the prepare would re-create the parent's checkout and record it only on the
 * step row. For a multi-repository step the workspace root existing is not
 * enough, since one repository's checkout can be gone while the root stays;
 * every entry's checkout must be there too.
 */
function stepCheckoutMissing(task: Task): boolean {
  if (!task.worktreePath || !existsSync(task.worktreePath)) return true;
  if (!isMultiRepoTask(task)) return false;
  return (task.repositories ?? []).some((r) => !r.worktreePath || !existsSync(r.worktreePath));
}

/**
 * Adds a multi-repository task's repository checkouts to a spawn's options
 * (docs/architecture/multi-repo-tasks.md). The agent's cwd is the workspace
 * root, and every checkout sits inside it, so the agent can already reach
 * each one. But the workspace root itself is not a git repository, and some
 * CLIs scope their working roots per git repository rather than per
 * directory tree, so each checkout is also named explicitly:
 *
 * - `extraDirectories` becomes `--add-dir <checkout>` for the kinds whose CLI
 *   takes it (claude-code, codex, copilot, antigravity); the rest ignore it.
 * - `codexWorkspaceRepos` pairs each checkout with the source repository it
 *   was created from. A checkout's commits land in that source repository's
 *   `.git`, outside the workspace, and codex's sandbox decides from these
 *   pairs which external git dirs it may write (`gitWritableRoots`).
 *
 * Called from `spawnAgentOrFail`, so every spawn path (first launch,
 * follow-up, swap, retry) gets the same roots. A checkout that isn't on disk
 * at spawn time is left out of both. A multi task is decided by
 * `isMultiRepoTask` (one repository left after removals included). A
 * single-repository task gets the very same `opts` object back, so its argv
 * stays byte-identical. Exported for its unit test.
 */
export async function withTaskRepositoryRoots(
  taskId: string,
  opts: SpawnAgentArgs["opts"],
): Promise<SpawnAgentArgs["opts"]> {
  const task = await tasks.get(taskId);
  if (!task || !isMultiRepoTask(task)) return opts;
  // Only checkouts that exist right now: a repository whose checkout is gone
  // (its source repository was deleted, a hand-removed directory) would make
  // `--add-dir` name a missing path, which some CLIs refuse outright.
  const materialized = (task.repositories ?? []).filter(
    (r): r is TaskRepository & { worktreePath: string } => Boolean(r.worktreePath) && existsSync(r.worktreePath!),
  );
  if (materialized.length === 0) return opts;
  const autoTrust = isClaudeAutoTrustOn(await preferences.get(CLAUDE_AUTO_TRUST_PREF))
    ? autoTrustDirectoriesFor(materialized)
    : undefined;
  return {
    ...opts,
    extraDirectories: materialized.map((r) => r.worktreePath),
    codexWorkspaceRepos: materialized.map((r) => ({ worktreePath: r.worktreePath, repoPath: r.path })),
    ...(autoTrust ? { autoTrustDirectories: autoTrust } : {}),
  };
}

/**
 * The directories claude's startup `Adding a new directory:` dialog may be
 * auto-confirmed for: the task's own checkouts, exactly as `--add-dir` passes
 * them, plus the same path under the REAL path of agetor's worktrees root (the
 * dialog prints the path claude resolved, so a symlinked data dir — `/tmp` is
 * `/private/tmp` on macOS — must not defeat the equality). Only the
 * agetor-owned root is resolved; nothing inside a checkout is stat-ed here.
 * Pure data, so every spawn path (start, follow-up, swap, retry) gets the same
 * list through `withTaskRepositoryRoots`.
 */
function autoTrustDirectoriesFor(
  materialized: Array<TaskRepository & { worktreePath: string }>,
): AutoTrustDirectory[] {
  let realRoot: string | null = null;
  try {
    realRoot = realpathSync(WORKTREES_DIR);
  } catch {
    /* the root is missing: only the as-passed spelling can match */
  }
  return materialized.map((r) => {
    const paths = [r.worktreePath];
    if (realRoot) {
      const rel = relative(WORKTREES_DIR, r.worktreePath);
      if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
        const real = join(realRoot, rel);
        if (!paths.includes(real)) paths.push(real);
      }
    }
    return { name: r.name, paths };
  });
}

/** Largest codex `config.toml` read to look for a server-name clash. */
const CODEX_CONFIG_MAX_BYTES = 1024 * 1024;

/**
 * Why this launch must not register the `pipeline` server, or null. Fails open:
 * an unreadable version or config says nothing (codex itself reads the same
 * files and reports its own errors). The config text is only parsed, never
 * logged: it can hold other servers' secrets.
 */
async function pipelineMcpBlocker(args: SpawnAgentArgs): Promise<string | null> {
  const { harness } = args;
  const floor = PIPELINE_MCP_MIN_CLI_VERSION[harness.kind];
  if (floor && cliVersionSatisfies(await cachedCliVersion(harness).catch(() => null), floor) === false) {
    return `the pipeline tool needs version ${floor} or later of this agent's CLI`;
  }
  if (harness.kind !== "codex") return null;
  // Both through `readTaskDirFile`: either file can be a symlink (a user's own
  // dotfile, or one an agent planted), which only a disclaimed child may follow.
  for (const dir of [codexHomeFor(harness), join(args.cwd, ".codex")]) {
    const config = await readTaskDirFile(join(dir, "config.toml"), CODEX_CONFIG_MAX_BYTES);
    if (config.kind === "ok" && codexConfigDefinesPipelineServer(config.text)) {
      return `the codex config already defines an MCP server named "${PIPELINE_MCP_SERVER_NAME}", so the pipeline tool wasn't added`;
    }
  }
  return null;
}

/**
 * The `pipeline` MCP registration of one spawn, or undefined when it gets none.
 * Only a pipeline step's own task gets one — never a helper, which can't
 * delegate — and only when its frozen step lists a persona and the harness
 * being spawned delegates over MCP (`delegationChannelFor`, the function the
 * step prompt is composed from). The step token is minted and its file written
 * here, on every launch.
 *
 * A registration that fails, or that {@link pipelineMcpBlocker} refuses, leaves
 * the launch without the tool and says so in the transcript: the step prompt
 * also names the `<delegate>` block.
 */
async function pipelineMcpFor(
  args: SpawnAgentArgs,
): Promise<NonNullable<SpawnAgentArgs["opts"]>["pipelineMcp"]> {
  const kind = args.harness.kind;
  if (delegationChannelFor(kind) !== "mcp") return undefined;
  const task = await tasks.get(args.taskId);
  if (!task?.pipelineParentId || !task.pipelineStepId || task.helperOfTaskId) return undefined;
  const snapshot = (await tasks.get(task.pipelineParentId))?.pipelineRun?.snapshot;
  const step = snapshot?.graph.steps.find((s) => s.id === task.pipelineStepId);
  if (!step?.subagents.profileIds.some((id) => snapshot?.profiles[id])) return undefined;
  const blocker = await pipelineMcpBlocker(args);
  if (blocker) {
    args.onChunk("status", `${blocker}; delegate with a block instead`);
    return undefined;
  }
  try {
    const mcp = { url: pipelineMcpUrl(task.id), token: stepTokenFor(task.id), stepTaskId: task.id };
    return { ...mcp, ...pipelineMcpRegistration(kind, mcp) };
  } catch (err) {
    console.warn(`[agetor] could not register the pipeline server for step task ${task.id}:`, err);
    args.onChunk("status", PIPELINE_MCP_SETUP_FAILED_STATUS);
    return undefined;
  }
}

/**
 * Wraps `spawnAgent` so a failure inside it — either a *synchronous* throw
 * before a process is ever spawned (`buildCommand` can throw on gemini's
 * argv-size cap, "model is required", …) or an *async rejection* partway
 * through spawning (e.g. a `git` failure inside `buildCodexCommand`'s
 * external-git escalation check, or any other awaited step of `spawnAgent`
 * that rejects) — can't strand the run row it was called for. `await
 * spawnAgent(args)` inside the `try` catches both shapes identically; the
 * catch block below doesn't need to know which one fired. Every call site
 * below has already inserted the run row and flipped the task to `running`
 * by the time it calls this, so on a throw/rejection there's persisted state
 * to unwind: emit the error as a stderr chunk, fail the run, and bounce the
 * task back to `ready` — the same recovery each call site already does for a
 * missing harness (see the neighboring `if (!harness)` branches). Returns
 * `{ agent: null, message }` on failure so callers can early-return exactly
 * the way they already did when this returned a bare `null` (`if (!agent)`
 * still works unchanged after destructuring), while `startTask` — the one
 * call site that needs to surface *why* — can report `message` instead of a
 * generic "check the run log" string. `args` carries `runId`/`taskId`/
 * `onChunk` itself (see `SpawnAgentArgs`), so there's no separate parameter
 * for them.
 */
interface SpawnAgentOrFailOptions {
  /**
   * The caller owns the visible failure settlement for this run (a harness
   * swap's successor — `spawnSwapContinuation` writes the reason-tagged
   * `harness-swap` status and the blocked column itself). Suppress the
   * generic terminal `run-status` emit here, or a single failed spawn reaches
   * every consumer twice: once untagged (the webview's "Task failed" toast,
   * the pipeline runner's `step-failed` settle) and once tagged (the swap
   * notice). The run row is still recorded failed and the column reset still
   * happens; only the duplicate terminal event is skipped.
   */
  suppressFailureStatus?: boolean;
}

async function spawnAgentOrFail(
  args: SpawnAgentArgs,
  opts: SpawnAgentOrFailOptions = {},
): Promise<{ agent: LaunchedAgent; message?: undefined } | { agent: null; message: string }> {
  try {
    const rootedOpts = await withTaskRepositoryRoots(args.taskId, args.opts);
    const pipelineMcp = await pipelineMcpFor(args);
    const baseOpts = pipelineMcp ? { ...rootedOpts, pipelineMcp } : rootedOpts;
    // Claude's pane usage-limit notice only settles a turn when the task is
    // on a stack WITH a backup; a lone account keeps claude's own
    // auto-continue (plan §2.2). One central injection keeps every spawn path
    // (start, resume, swap, retry) consistent.
    const spawnArgs: SpawnAgentArgs = args.harness.kind === "claude-code"
      ? {
          ...args,
          opts: { ...baseOpts, harnessFailover: await harnessFailoverEnabledFor(await tasks.get(args.taskId)) },
        }
      : { ...args, opts: baseOpts };
    // Claude on an agent host never starts in a folder the user has not trusted (§7.3): the grant is the proof.
    if (args.harness.kind === "claude-code" && sdkDriverEnabled() && process.env.AGETOR_CLAUDE_DRIVER !== "fake") {
      spawnArgs.trustGrant = await claudeTrustGrantFor(args.taskId, args.runId);
    }
    return { agent: await spawnAgent(spawnArgs) };
  } catch (err) {
    const { runId, taskId, onChunk } = args;
    if (err instanceof ClaudeTrustWithdrawnError) {
      // Stop, delete, archive or a harness switch took the run away while the trust card was open: nothing started.
      pendingCancelRunIds.delete(runId);
      onChunk("status", err.message);
      const wasCurrent = (await tasks.get(taskId))?.runId === runId;
      await runs.update(runId, { status: "cancelled", endedAt: Date.now(), exitCode: 130 });
      // Only a card this run still owns goes back to Ready: a run started meanwhile (the user moved on while the card was
      // open) is not undone by the end of this one.
      if (wasCurrent) await tasks.update(taskId, { column: "ready", runId: null });
      // The message that waited to start is not delivered and nothing will read it: it goes to the tray with the rest (what
      // a newer run of the task has queued is not this run's to move).
      if (wasCurrent) await moveToTray(taskId, { hostMayRead: false }).catch(() => undefined);
      if (wasCurrent && !opts.suppressFailureStatus) await emitGlobal({ kind: "run-status", taskId, runId, status: "cancelled", ts: Date.now() });
      return { agent: null, message: err.message };
    }
    const message = err instanceof Error ? err.message : String(err);
    onChunk("stderr", `failed to start agent: ${message}`);
    // H1: capture "was this the task's current run" BEFORE the row update
    // below clears `runId`, so the terminal `run-status` emit can be gated on
    // exactly the condition the done handler's own `isTerminalRun` uses. No
    // done handler will ever fire for this run (the agent never registered),
    // so this is the ONLY terminal signal a subscriber — the pipeline
    // runner, the UI's toasts — gets for a spawn that never started; without
    // it a pipeline step whose spawn threw sat `running` forever.
    const wasCurrentRun = (await tasks.get(taskId))?.runId === runId;
    await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
    await tasks.update(taskId, { column: "ready", runId: null });
    if (wasCurrentRun && !opts.suppressFailureStatus) {
      await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now() });
    }
    return { agent: null, message };
  }
}

/**
 * Race a spawn-in-progress continuation promise against
 * `SPAWN_RESPONSE_BUDGET_MS` (see that constant's doc) so a slow agent
 * launch never holds an HTTP response open. Clears its timer on whichever
 * side wins — the same discipline `resolveClaudeTurnOutcome` uses below for
 * `PASTE_OUTCOME_TIMEOUT_MS` — so a settled-early spawn doesn't leave a
 * timer running (which would otherwise hold the Bun test runner open for up
 * to `ms` past the real settle on every test exercising this path).
 *
 * `p` must never reject — every caller here builds it from a continuation
 * that already catches its own errors (mirroring `spawnAgentOrFail`, which
 * never throws either), so a rejection reaching this helper would be a bug
 * upstream, not something this helper papers over.
 */
async function raceSpawnBudget<T>(
  p: Promise<T>,
  ms: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  // Defensive, belt-and-braces: `p` is documented above to never reject, but
  // if that invariant is ever broken by a bug upstream, this attaches a
  // rejection handler directly to `p` — separate from the `.then()`
  // derivation below that `Promise.race` actually consumes — so a rejection
  // arriving after the timeout has already won the race can never surface as
  // a process-level unhandledRejection; it only logs. This handler is
  // fire-and-forget and never rethrows, so it can't itself produce a
  // rejection to go unhandled. Race semantics are unchanged: if `p` rejects
  // BEFORE the timeout, `settled` below still rejects and `Promise.race`
  // still rejects this function's own promise, exactly as before — every
  // caller already wraps that.
  p.catch((err) => {
    console.error("[agetor] spawn continuation rejected:", err);
  });
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<{ settled: false }>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), ms);
  });
  const settled = p.then((value): { settled: true; value: T } => ({ settled: true, value }));
  const result = await Promise.race([settled, timeout]);
  clearTimeout(timer!);
  return result;
}

/**
 * Guards against two overlapping "mint a fresh run for this task" calls
 * racing each other. The same failure shape shows up at every entry point
 * that (a) reads `task.runId && active.has(task.runId)` (or, for claude,
 * the `sessionLiveness`/`hasSessionState` equivalent) as "nothing in flight
 * for this task", then (b) walks a chain of awaits — `pendingTeardown`,
 * `checkHarness`, `prepareWorkdir`, `resolveRef`, `sessionLiveness`, the
 * async `spawnAgentOrFail` itself — before it has registered the new run in
 * `active` or (for codex/cursor/gemini/fx) even written `task.runId` via
 * `tasks.update`. A second overlapping call can read that same stale "idle"
 * snapshot before the first call's DB write lands, race in behind it, and
 * reach its own mint path too: two run rows, two spawned agents — or worse,
 * the second spawn's unconditional tmux pre-kill (`spawnClaudeViaTmux` et
 * al.) tearing down the first turn's session mid-spawn — for one task.
 *
 * ONE module-level set closes this window for every caller that mints a
 * fresh run without an existing one to fold into:
 *   - `startTask`'s wrapper directly below (double clicks / rapid re-POSTs
 *     to `/tasks/:id/start`);
 *   - claude's idle/dead-session mint paths (`sendClaudeTurn`'s fresh-spawn
 *     branch and `sendTurnInExistingSession`'s idle branch) — these used to
 *     share a separate `startingClaudeIdleTurns` set; unified here so a
 *     `startTask` and a claude idle-send can't each claim their own
 *     disjoint keyspace and both mint against the same task;
 *   - the four one-shot `spawn{Codex,Cursor,Gemini,Fx}TurnNow` functions,
 *     which claim at entry (before `runs.insert`) and release in `finally`.
 *
 * Deliberately NOT claimed by claude's fold-while-busy path (`pasteFollowUp`,
 * inside `sendTurnInExistingSession`, above its idle branch) — folding a
 * message into an already-active run is safe under any amount of
 * concurrency by design, and serializing it here would only add latency
 * with no correctness benefit.
 *
 * Whichever call claims a taskId first proceeds through its whole function;
 * every other overlapping call for the same taskId is rejected immediately
 * with a friendly "try again" result instead of racing through the awaits
 * behind it. Trade-off, accepted: a permanently wedged tmux op (its owner
 * declined to add a timeout) leaves the claim held and that task un-startable
 * / un-sendable for the remaining lifetime of the process — strictly better
 * than the old app-wide synchronous hang this replaced, and scoped to one
 * task rather than the whole app. Revisit if/when that op grows a timeout.
 *
 * `SPAWN_RESPONSE_BUDGET_MS` (see that constant's doc) does NOT shrink the
 * window this claim closes: `startTaskInner` and `spawnResumedSession`
 * (claude's fresh-spawn path) both respond to their HTTP caller once the
 * budget elapses, before the underlying `spawnAgentOrFail` has necessarily
 * settled, but the claim itself is released by the detached continuation's
 * own `finally` once the spawn actually settles — not by the wrapper that
 * took the claim returning early. A second overlapping call during that
 * still-pending stretch keeps hitting the "already starting" guard above for
 * as long as the real spawn takes, exactly as it did before the budget was
 * bounded.
 */
const startingTaskIds = new Set<string>();

/**
 * How many agent runs this process is driving right now: registered runs
 * (`active`) plus spawns that have claimed a task but not yet registered
 * (`startingTaskIds` — a claim is held through the whole bounded-spawn
 * pending window, so a launch the HTTP response already answered `pending`
 * for still counts). The database Compact gate (plan §8 A4) refuses to
 * `VACUUM` while this is non-zero: a VACUUM holds the single writer for
 * seconds-to-minutes, which would stall every streaming `run_events` append.
 * A claude run held open only by background subagents is still in `active`
 * until it settles, so it counts too.
 */
export function activeRunCount(): number {
  return active.size + startingTaskIds.size;
}

/**
 * Ids of the tasks this process is driving a run for (`active`) or still
 * starting one for (`startingTaskIds`, held through the whole bounded-spawn
 * pending window), each once. Synchronous on purpose: the desktop app's
 * `before-quit` hook cannot await, and it unions this with its database
 * snapshot (index.ts, `quitRunningTasks`), which can trail a fresh start by a
 * read. Like `activeRunCount`, a claude run held open by background subagents
 * is still in `active`, so it counts.
 */
export function liveRunTaskIds(): string[] {
  const ids = new Set(startingTaskIds);
  for (const run of active.values()) ids.add(run.taskId);
  return [...ids];
}

/**
 * How many launches this process is still in the middle of: spawns that hold
 * a task's start claim (`startingTaskIds`, which covers the codex/cursor/…
 * one-shot launches and claude's own pre-JSONL spawn), claude sessions that
 * haven't written their JSONL yet (`claudeBootsInFlight` — the deferred
 * > 4 KB first-prompt paste and the startup-dialog confirm both run in this
 * process), and claude tmux op chains still running (`claudeTmuxOpsInFlight` —
 * a follow-up paste between its text and its Enter, an ask-card drive). A
 * launch interrupted by the process exiting leaves a session the next owner
 * can't reattach or a composer holding half a message, so a core handing the
 * port off — and the app before it lets a quit through — waits for these.
 */
export function launchesInFlight(): number {
  return startingTaskIds.size + claudeBootsInFlight() + claudeTmuxOpsInFlight();
}

/** Poll cadence of `waitForLaunchesToSettle`. */
const LAUNCH_SETTLE_POLL_MS = 100;

/**
 * Resolves `true` once `launchesInFlight()` is zero, or `false` after
 * `timeoutMs` with launches still pending. Never rejects.
 */
export async function waitForLaunchesToSettle(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (launchesInFlight() === 0) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(Math.min(LAUNCH_SETTLE_POLL_MS, Math.max(0, deadline - Date.now())));
  }
}

/** Why a launch was refused once this process stopped taking new work. */
export const LAUNCHES_FROZEN_REASON =
  "Agetor is handing its work over to another process — try again in a moment";

/** True once `freezeLaunches` ran: this process is about to exit. */
let launchesFrozenFlag = false;

/**
 * Stop taking new work because this process is about to exit — a headless core
 * handing the port to the app (or stopping), or the app letting a quit through.
 * Called right before the bounded `waitForLaunchesToSettle`, so nothing new
 * starts that the wait would then cut off at its deadline. Terminal and
 * idempotent: the process exits once the wait ends.
 *
 * - `startTask`, `sendInput` and `resumeFxRecovery` refuse with
 *   {@link LAUNCHES_FROZEN_REASON} (an idle-only send also reads `busy`, so
 *   the pipeline runner's reminder is retried by the next owner instead of
 *   blocking the step);
 * - fx auto-resume timers and harness-stack retry timers stop (the next owner
 *   re-arms both from the DB);
 * - follow-ups queued behind a running one-shot turn, and messages held during
 *   a harness-stack swap/retry window — memory-only, so they would die with
 *   the process — move to their task's backlog tray now, and a turn that
 *   settles during the wait stashes its queue instead of draining it;
 * - a harness-stack swap that has not spawned its successor yet stops and
 *   leaves its persisted `pendingSwap` for the next owner's boot reconcile;
 * - the pipeline runner leaves step settles to the next owner's
 *   `reconcilePipelineRuns` (`launchesFrozen()`).
 *
 * Runs already in flight keep going: their tmux sessions outlive the process
 * and the next owner reattaches them.
 */
export async function freezeLaunches(): Promise<void> {
  if (launchesFrozenFlag) return;
  launchesFrozenFlag = true;
  try {
    stopFxAutoResumeTimers();
  } catch (err) {
    console.warn("[agetor] stopping fx auto-resume timers failed:", err);
  }
  stopPostTurnHibernateTimers();
  try {
    stopAllAutoRetryTimers();
  } catch (err) {
    console.warn("[agetor] stopping harness retry timers failed:", err);
  }
  for (const taskId of [...swapFollowUps.keys()]) {
    try {
      await stashSwapFollowUps(taskId);
    } catch (err) {
      console.warn(`[agetor] stashing held follow-ups for task ${taskId} failed:`, err);
    }
  }
  for (const taskId of tasksWithQueuedFollowUps()) {
    try {
      await stashQueuedFollowUps(taskId, (await tasks.get(taskId))?.runId ?? null, "Agetor stopped before it could run");
    } catch (err) {
      console.warn(`[agetor] stashing queued follow-ups for task ${taskId} failed:`, err);
    }
  }
}

/** True once {@link freezeLaunches} ran. */
export function launchesFrozen(): boolean {
  return launchesFrozenFlag;
}

/** Test-only: undo {@link freezeLaunches} (it is terminal in production). */
export function __resetLaunchFreezeForTest(): void {
  launchesFrozenFlag = false;
}
/**
 * Runs the user asked to Stop while their spawn was still in flight (the
 * bounded-spawn pending window, docs/architecture/core-responsiveness.md): the run row exists and
 * is the task's current run, but no `active` handle is registered yet, so
 * `cancelRun` has nothing to kill. It records the intent here instead and
 * the detached continuation honors it on settle — kills the just-spawned
 * agent, drops the claude session, records the run `cancelled` and returns
 * the task to `ready` — rather than registering a run the user already
 * stopped. Consumed (deleted) by the continuation on every settle path.
 */
const pendingCancelRunIds = new Set<string>();

/**
 * Tasks the user asked to Stop while a spawn path held their
 * `startingTaskIds` claim but had not minted its run row yet (codex's
 * per-model CLI floor probe, `startTask`'s pre-flight): there is no run for
 * `cancelRun` to record in {@link pendingCancelRunIds}, so
 * {@link cancelLiveRunOfTask} records the task here. The spawn path converts
 * it into a run-level pending cancel the moment it mints the run
 * ({@link adoptPendingTaskCancel}), and `consumePendingCancel` then kills the
 * turn instead of registering it. Released with the claim
 * ({@link releaseStartingClaim}), so a claim that ends without a run (a floor
 * decline, a failed pre-flight) never carries a Stop into a later turn.
 */
const pendingCancelTaskIds = new Set<string>();

/**
 * Hand a Stop recorded against `taskId`'s claim ({@link pendingCancelTaskIds})
 * to the run the claim just minted. Every spawn path that mints a run under a
 * `startingTaskIds` claim calls this right after pointing `task.runId` at it,
 * before it emits the `running` column event, so the pipeline runner already
 * sees the run as cancelling ({@link isTaskRunCancelling}). Returns whether a
 * Stop was adopted.
 */
function adoptPendingTaskCancel(taskId: string, runId: string): boolean {
  if (!pendingCancelTaskIds.delete(taskId)) return false;
  pendingCancelRunIds.add(runId);
  return true;
}

/** Release `taskId`'s `startingTaskIds` claim, dropping any Stop recorded
 *  against the claim that no minted run adopted. */
async function releaseStartingClaim(taskId: string): Promise<void> {
  startingTaskIds.delete(taskId);
  const stopped = pendingCancelTaskIds.delete(taskId);
  // An OpenCode wake that arrived while the claim was held waits for this edge.
  if (hasDeferredOpencodeWake(taskId)) queueMicrotask(() => retryDeferredOpencodeWake(taskId));
  // A turn that ended while this claim was held left its scheduled switch to
  // the claim holder (`settleScheduledSwitchAtTurnEnd`). A holder that minted a
  // run hands it to that run's turn end; one that ended without a live run (a
  // failed pre-flight, a failed spawn) must settle it here, or it would fire at
  // some unrelated later turn end. The claim itself is already released
  // above (synchronously); this read never rejects into the claim holder's
  // `finally`, a failure is logged like `endTurnSettle` does.
  let scheduled = false;
  try {
    scheduled = Boolean((await tasks.get(taskId))?.harnessState?.scheduledSwitch);
  } catch (err) {
    console.warn(`[agetor] checking a waiting account switch for ${taskId} failed:`, err);
  }
  if (scheduled) settleWaitingScheduledSwitch(taskId, { stopped });
}

/**
 * Consume a Stop recorded in `pendingCancelRunIds` right before a run would
 * register — the one hook every spawn path that inserts a run row BEFORE an
 * `await` must call (`startTaskInner`/`spawnResumedSessionInner` do it
 * inline, `spawnCodexTurnNow`/`spawnCursorTurnNow`/`spawnGeminiTurnNow`/
 * `spawnFxRun` and the claude idle mint in `sendTurnInExistingSession` call
 * this). Returns `false` — nothing consumed — in the common case. When a
 * Stop was recorded: kills the just-spawned agent (`dropClaudeSession`
 * additionally tears down a claude tmux session that was created for this
 * run only — NOT for a turn pasted into a pre-existing live session, where
 * Stop means "interrupt", same as `stopActiveHandle`), records the run
 * `cancelled`, and — when the run is still the task's current one — returns
 * the task to `ready` with a status line. The caller must then skip
 * `registerActiveRun`/`attachDoneHandler` and settle its own follow-up queue
 * exactly as it does for a failed spawn.
 */
async function consumePendingCancel(
  runId: string,
  taskId: string,
  agent: SpawnedAgent,
  onChunk: (stream: "status", data: string) => void,
  opts: { dropClaudeSession: boolean },
): Promise<boolean> {
  if (!pendingCancelRunIds.delete(runId)) return false;
  // Nothing will ever attach a handler to this agent's `done` — swallow the
  // rejection a kill/drop may produce so it can't become an unhandledRejection.
  agent.done.catch(() => {});
  agent.kill();
  if (opts.dropClaudeSession) await dropSession(taskId);
  await runs.update(runId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
  if ((await tasks.get(taskId))?.runId === runId) {
    onChunk("status", "cancelled by user before the agent launched");
    // H1: no done handler will ever fire for this run (it never registered),
    // so emit the terminal transition here — gated exactly like the done
    // handler's `isTerminalRun` (re-checked with the move, in one
    // transaction) — or a pipeline step stopped mid-spawn would never reach
    // the runner and its run would sit `running` forever.
    if (await updateColumn(taskId, runId, "ready", undefined, { runId })) {
      await emitGlobal({ kind: "run-status", taskId, runId, status: "cancelled", ts: Date.now() });
    }
  }
  return true;
}

/**
 * Resolve which {@link AgentProfileSnapshot} a task should actually launch
 * with right now — "live" (follows edits to the profile) before the task's
 * first run, "snapshot" (frozen at whatever it captured) from the first run
 * on, per the freeze-at-first-run rule (docs/plans/agent-profiles.md D2).
 * Returns `null` when the task has never been bound to a profile at all
 * (`agentProfileId` unset AND no stored snapshot — the common "no agent"
 * case).
 *
 * "Live" requires both that `task.agentProfileId` still resolves to a real
 * row (`agentProfiles.get`) AND that the task has never run
 * (`runs.countForTask(task.id) === 0`) — a task that ran even once, or whose
 * profile has since been deleted, falls back to the stored snapshot instead.
 * The live profile is converted to a snapshot shape via
 * {@link snapshotFromProfile} using the harness resolved right now
 * (`resolveHarness(profile.harness)`) so a harness rename/relabel is
 * reflected — if that harness no longer resolves (deleted out from under an
 * otherwise-live profile), the stored snapshot is used instead, since there's
 * no live harness identity left to capture.
 *
 * Callers needing to know whether they're looking at a live or frozen value
 * (`startTaskInner`'s pre-first-run refresh) get that via `source`; callers
 * that only want "the profile to inject/display right now" (the CLI, the
 * webview) can just read `.profile`.
 */
export async function effectiveAgentProfile(
  task: Task,
): Promise<{ profile: AgentProfileSnapshot; source: "live" | "snapshot" } | null> {
  // A pipeline helper runs one of its step's personas, frozen: the copy on its
  // own row, else that persona in the parent's run snapshot. Never the live
  // profile.
  if (task.helperOfTaskId && task.helperProfileId) {
    const frozen = task.agentProfile
      ?? (task.pipelineParentId
        ? (await tasks.get(task.pipelineParentId))?.pipelineRun?.snapshot?.profiles[task.helperProfileId]
        : undefined);
    return frozen ? { profile: frozen, source: "snapshot" } : null;
  }

  if (!task.agentProfileId && !task.agentProfile) return null;

  // Pipeline step tasks are frozen at launch (D8, docs/plans/pipelines.md):
  // the parent's run snapshot already captured the profile as it was when
  // the run started, and a step task's `agentProfile` is that exact frozen
  // copy. Step tasks never enter the "live until first run" window below —
  // even a fresh step task's very first run must launch with the snapshot,
  // not a possibly-since-edited live profile.
  if (task.pipelineParentId) {
    if (!task.agentProfile) return null;
    return { profile: task.agentProfile, source: "snapshot" };
  }

  if (task.agentProfileId && await runs.countForTask(task.id) === 0) {
    const profile: AgentProfile | null = await agentProfiles.get(task.agentProfileId);
    if (profile) {
      const harness = await resolveHarness(profile.harness);
      if (harness) {
        return {
          profile: snapshotFromProfile(profile, { kind: harness.kind, label: harness.label }, Date.now()),
          source: "live",
        };
      }
    }
  }

  if (!task.agentProfile) return null;
  return { profile: task.agentProfile, source: "snapshot" };
}

/**
 * Whether `next` (the live profile, converted to snapshot shape) differs
 * meaningfully from `prior` (whatever's stored on the task row already) —
 * "meaningfully" excluding `capturedAt`, which is stamped fresh on every call
 * to {@link effectiveAgentProfile} and would otherwise make this always
 * `true`, forcing `startTaskInner`'s live-refresh block to `tasks.update`
 * (bumping `updated_at`) on every single Run click even when the bound
 * profile hasn't changed at all. `prior === null` (never captured before)
 * always counts as drifted.
 */
export function agentProfileSnapshotDrifted(
  prior: AgentProfileSnapshot | null,
  next: AgentProfileSnapshot,
): boolean {
  if (!prior) return true;
  // `opencodeServer` is a retired option (plan D2): stored, exported, ignored.
  // An edit to it alone is not drift worth rewriting the task row for.
  const { capturedAt: _priorCapturedAt, opencodeServer: _priorServer, ...priorRest } = prior;
  const { capturedAt: _nextCapturedAt, opencodeServer: _nextServer, ...nextRest } = next;
  return JSON.stringify(priorRest) !== JSON.stringify(nextRest);
}

/**
 * True when `taskId` currently has a live run in flight — mirrors the exact
 * check `startTask` itself uses to refuse a double-start: either an
 * `active`-registered handle for the task's current `runId`, or a spawn
 * claim still held in `startingTaskIds` (the window between `startTask`
 * minting the claim and the spawn actually registering — including the
 * bounded-pending continuation described in `startingTaskIds`'s own doc,
 * where the HTTP response has already returned but the real spawn hasn't
 * settled yet). Callers that need "is this task actually busy right now" —
 * as opposed to `task.column === 'running'`, which can lag a beat behind a
 * just-started or just-settled spawn — should use this instead of
 * re-deriving the same check inline.
 */
export async function isTaskRunLive(taskId: string): Promise<boolean> {
  if (startingTaskIds.has(taskId)) return true;
  return taskRunLiveFrom(taskId, await readTaskSnapshot(taskId));
}

/** One consistent read of a task, its harness and its background-agent hold
 *  (op `orchestrator.taskSnapshot`): a busy/idle decision made from it and
 *  the in-memory run state with nothing awaited in between sees one view. */
function readTaskSnapshot(taskId: string): Promise<TaskSnapshot> {
  return op("orchestrator.taskSnapshot", [taskId, hostHoldOf(taskId)]);
}

/** {@link isTaskRunLive} decided synchronously from a snapshot. */
function taskRunLiveFrom(taskId: string, snap: TaskSnapshot): boolean {
  if (startingTaskIds.has(taskId)) return true;
  const task = snap.task;
  if (!task) return false;
  // The current run, or a continuation adopted but not yet on the row.
  if (currentClaudeRunOf(task) !== null) return true;
  // M-R3: a HELD task (terminal run succeeded, background subagents still
  // running, card parked in `running` by the done handler) has no `active`
  // handle, but its work genuinely isn't finished — `cancelRun` still has
  // something to stop (`stopHeldTask`), and the pipeline runner must not
  // Retry/Advance past it or advance the graph off its handoff until
  // `maybeReleaseHeldTask` lets it go. Same DB-derived predicate the done
  // handler and `cancelRun` already agree on.
  return snap.held;
}

/** {@link isAnyRunOfTaskLive} decided synchronously from a snapshot. */
function anyRunOfTaskLiveFrom(taskId: string, snap: TaskSnapshot): boolean {
  if (taskRunLiveFrom(taskId, snap)) return true;
  for (const handle of active.values()) {
    if (handle.taskId === taskId) return true;
  }
  return false;
}

/**
 * Whether ANY run of `taskId` is live in this process: everything
 * {@link isTaskRunLive} counts (current run active, a spawn claim, a held
 * task) plus every other run registered in `active` for the task — a run
 * that was displaced as `task.runId` (a continuation a reminder run
 * overwrote, a stranded slot) is still running and still writing to the
 * shared worktree. In-memory and authoritative: a stale `running` DB row
 * with no `active` handle (what boot reconcile would orphan) does not count,
 * so it can never freeze a pipeline step forever. Backs the runner's "never
 * advance a step while any of its runs is live" rule and the idle-only send
 * gate (docs/plans/handoff-identification-fix.md D5/D6).
 */
export async function isAnyRunOfTaskLive(taskId: string): Promise<boolean> {
  return anyRunOfTaskLiveFrom(taskId, await readTaskSnapshot(taskId));
}

/**
 * True when `taskId`'s current run has been stopped (`stopActiveHandle`
 * flagged its `active` handle `cancelled`) but the handle hasn't been
 * removed from `active` yet — the async window between `kill()` being
 * called and the exit handler's `active.delete` actually running (see the
 * "live-run check keys on `cancelled`, NOT on `active.has`" note near
 * `enqueueArchiveTeardown`'s worktree-removal guard for the same window
 * from the other side). A handle that's absent, or present but not
 * cancelled, is not "cancelling" — it's either idle or a genuinely live run.
 */
export async function isTaskRunCancelling(taskId: string): Promise<boolean> {
  // Every live handle of the task counts, a displaced one included: a task
  // whose current run is cancelling but whose displaced continuation is still
  // running genuinely is not stopping.
  let any = false;
  for (const handle of active.values()) {
    if (handle.taskId !== taskId) continue;
    if (!handle.cancelled) return false;
    any = true;
  }
  if (any) return true;
  // A Stop that landed before the current run's agent registered
  // (`pendingCancelRunIds`): its spawn path will kill it instead of
  // registering it, so the run is going down even though its row still
  // reads `running` and no handle exists yet.
  const currentRunId = (await tasks.get(taskId))?.runId;
  return currentRunId != null && pendingCancelRunIds.has(currentRunId) && (await runs.get(currentRunId))?.status === "running";
}

/**
 * Start (or restart) a task's agent. Bounded per `SPAWN_RESPONSE_BUDGET_MS`
 * (see that constant's doc): once the run row exists, the task has flipped
 * to `running`, and the initial prompt has been echoed as a `user` event,
 * this responds as soon as either the spawn settles OR the budget elapses —
 * whichever comes first. On the fast path (spawn settles within budget) the
 * result is byte-identical to before this bound existed. On the slow path
 * the result additionally carries `pending: true`: the spawn is still
 * running detached, and the caller learns the real outcome (success,
 * failure, session-died, …) from the task's normal event stream rather than
 * from this HTTP response. See `startingTaskIds`'s doc above for how the
 * "already starting" claim survives past this function returning early.
 */
export async function startTask(
  taskId: string,
): Promise<{ runId: string; unresolvedRefs?: string[]; pending?: true } | { error: string; code?: string }> {
  // The claim is checked and taken before the first await: two starts landing
  // together (a double click, a re-POST) must not both pass the checks while
  // the task row is being read. Each refusal below releases it again.
  if (launchesFrozenFlag) return { error: LAUNCHES_FROZEN_REASON, code: "launches-frozen" };
  if (accountSwitchTaskIds.has(taskId)) return { error: "switching accounts — try again in a moment" };
  if (startingTaskIds.has(taskId)) return { error: "task is already starting" };
  startingTaskIds.add(taskId);
  const refuse = async (
    result: { error: string; code?: string },
  ): Promise<{ error: string; code?: string }> => {
    await releaseStartingClaim(taskId);
    return result;
  };
  let task: Task | null;
  try {
    task = await tasks.get(taskId);
  } catch (err) {
    await releaseStartingClaim(taskId);
    throw err;
  }
  if (!task) return refuse({ error: "task not found" });
  if (task.runId && active.has(task.runId)) return refuse({ error: "task already running" });
  // The prompt becomes the run's first user message: one that is exactly the
  // hidden swap wrapper would be acted on by the agent while every renderer
  // hides it (review S1).
  if (!task.pipelineId && isHiddenContinuationUserText(task.prompt)) {
    return refuse({ error: HIDDEN_CONTINUATION_REFUSAL, code: "hidden-continuation" });
  }
  return startTaskInner(taskId, task);
}

/**
 * Status lines a run start writes about the worktree's checkout. Drift is
 * tolerated, never corrected (`prepareWorkdir` no longer checks out on reuse),
 * so when the worktree is on a different named branch than `task.branch` the
 * run log says so — and, for a PR-head task (`branchSource: "existing"`),
 * warns that commits there won't reach the pull request. A re-attach that
 * couldn't restore the recorded checkout adds its own `warning` line.
 */
function worktreeDriftStatusLines(task: Task, prepared: PreparedWorkdir): string[] {
  const lines: string[] = [];
  // `prepared.repositories` is present exactly when the multi path ran.
  if (prepared.repositories) {
    for (const repo of prepared.repositories) {
      if (repo.worktreePath && repo.branch && repo.checkoutBranch && repo.checkoutBranch !== repo.branch) {
        lines.push(`${repo.name}: worktree is on ${repo.checkoutBranch} (task branch ${repo.branch}) — running there`);
      }
    }
    if (prepared.warning) lines.push(prepared.warning);
    return lines;
  }
  const live = prepared.checkoutBranch;
  if (prepared.worktreePath && prepared.branch && live && live !== prepared.branch) {
    lines.push(
      task.branchSource === "existing"
        ? `⚠ worktree is on ${live}, not the PR head branch ${prepared.branch} — commits here will not land on the pull request`
        : `worktree is on ${live} (task branch ${prepared.branch}) — running there`,
    );
  }
  if (prepared.warning) lines.push(prepared.warning);
  return lines;
}

async function startTaskInner(
  taskId: string,
  task: Task,
): Promise<{ runId: string; unresolvedRefs?: string[]; pending?: true } | { error: string; code?: string }> {
  // Whether ownership of releasing the `startingTaskIds` claim (added by
  // `startTask` above) has been handed off to the detached spawn
  // continuation created further down (see its own `finally`). Every return
  // path ABOVE that point (harness checks, worktree prep, prompt budget, …)
  // still owns the release itself, via the `finally` below.
  let claimTransferred = false;
  try {
  // An imported Claude Code / OpenCode session already has its transcript.
  // Run would mint a fresh session and re-execute the prompt in the user's
  // checkout.
  const imported = importedSessionOf(task);
  if (imported) {
    return {
      error: imported.kind === "opencode"
        ? "imported OpenCode session — send a message to continue"
        : "imported Claude session — send a message to continue",
      code: "imported-session",
    };
  }
  // startTask auto-unarchives and materializes the worktree below — it must
  // not race a teardown archiveTask (or deleteTask) deferred for this task,
  // or a `detachWorktree`/`removeWorktree` still in flight could yank the
  // directory out from under the freshly-prepared one.
  await pendingTeardown(taskId);
  // A multi task's repository set may have changed while that wait ran (a
  // `removeTaskRepository` settles through the same wait), and the prepare
  // below must not re-create a checkout that was just removed. A single
  // task's row is used exactly as before.
  if (isMultiRepoTask(task)) task = await tasks.get(taskId) ?? task;

  // Starting an archived task auto-unarchives it — otherwise the card would
  // move through columns (running → review/ready) while hidden behind the
  // archive filter, which is confusing at best.
  if (task.archivedAt != null) {
    task = await tasks.update(taskId, { archivedAt: null }) ?? task;
  }

  // Pipeline tasks never spawn an agent themselves — Run instead kicks off
  // the pipeline runner, which materializes the shared worktree once and
  // launches the graph's start step (or retries whatever's blocked/
  // cancelled) as a hidden step task (D1/D9, docs/plans/pipelines.md).
  // Placed after the pendingTeardown wait and auto-unarchive above (a
  // pipeline task can be archived/unarchived like any other task) but
  // before every harness/profile pre-flight below, none of which apply to
  // the parent row itself — the runner does its own pre-flight per step via
  // the ordinary `startTask` path for each child.
  if (task.pipelineId) {
    return startPipelineRun(task);
  }

  // Freeze-at-first-run (docs/plans/agent-profiles.md D2): resolve the
  // task's agent profile — if any — BEFORE the harness pre-flight below, so
  // a live profile edit (including a harness swap) is what actually gets
  // resolved/checked/spawned, not whatever the task row was last left with.
  // Only a "live" result (profile still exists AND the task has never run)
  // triggers a copy-down; a "snapshot" result means the task already ran at
  // least once and must launch with exactly what it launched with before —
  // nothing to refresh, `effective` below just carries it through unchanged.
  const resolvedProfile = await effectiveAgentProfile(task);
  if (resolvedProfile?.source === "live") {
    const { profile } = resolvedProfile;
    // A profile's own `effort: null` means "no opinion" — but a model that
    // requires an effort flag (`buildCommand`'s "effort is required for …"
    // throw) must still get a real default here, same as the no-profile path
    // in `createTask`. Only the resolved task-row `effort` gets this
    // treatment; the stored snapshot (`profile`, and `task.agentProfile`
    // below) keeps the profile's raw `null`.
    const resolvedEffort = profile.effort ?? defaultEffortFor(profile.harnessKind, profile.model, profile.harness);
    // A snapshot captured before the field existed reads as "shared".
    const profileOpencodeServer = profile.opencodeServer ?? "shared";
    const driftedFromRow =
      task.agent !== profile.harness ||
      task.model !== profile.model ||
      task.effort !== resolvedEffort ||
      task.mode !== profile.mode ||
      task.speed !== profile.speed ||
      task.maxMode !== profile.maxMode ||
      agentProfileSnapshotDrifted(task.agentProfile ?? null, profile);
    if (driftedFromRow) {
      // A guarded write: a Detach that landed since `effectiveAgentProfile`
      // read the binding must not be undone by this copy-down (it returns
      // null and writes nothing); the task is then re-read as it now stands.
      await op("orchestrator.copyDownProfile", [taskId, {
        agent: profile.harness,
        model: profile.model,
        effort: resolvedEffort,
        mode: profile.mode,
        speed: profile.speed,
        maxMode: profile.maxMode,
        opencodeServer: profileOpencodeServer,
      }, profile]);
      // (Read through the facade, which carries the badge counts an op result lacks.)
      task = await tasks.get(taskId) ?? task;
    }
  }
  const effective: AgentProfileSnapshot | null = resolvedProfile?.profile ?? null;

  // Harness-stack prepare: a Run on an account removed/disabled/logged out of
  // its stack moves to the next usable account and transfers the
  // conversation. A no-op for every non-stack task.
  //
  // `manual: true` also covers automatic pipeline step launches (they share
  // this entry point). That is deliberate: forcing a still-cooling current
  // account keeps the step inside the failover loop — it hits the limit, the
  // settlement arms/joins the all-exhausted retry, and the pipeline stays
  // running. A non-forcing prepare that found every member cooling would have
  // to return "no usable account" here, which the runner would record as a
  // hard `step-failed` block with no timer behind it.
  //
  // The start claim (`startTask`) is held for the whole prepare, so an
  // all-exhausted retry timer firing during the move's mirror/transfer defers
  // instead of minting a successor the move would overwrite (review S8).
  // Mirror/transfer warnings of a move land on the new run (review S11).
  const accountMoveNotes: string[] = [];
  {
    const prepared = await prepareTaskHarnessForUser(taskId, { manual: true });
    if (!prepared.ok) {
      return { error: prepared.error ?? "no usable account in this stack" };
    }
    if (prepared.moved) {
      await dropSessionAfterAccountMove(taskId, prepared.moved.from);
      task = await tasks.get(taskId) ?? task;
      accountMoveNotes.push(...(prepared.warnings ?? []));
    }
  }

  // Harness pre-flight. A fresh-auth probe and the per-model CLI floor can
  // fail on the current account even when the cached stack snapshot said it
  // was usable (the status cache is up to 60 s old). When this task
  // is on a real stack, move to a usable backup once instead of refusing the
  // Run — the whole point of the train. A non-stack task keeps the exact same
  // error it always had.
  let harness: Harness | null = await resolveHarness(task.agent);
  let status: HarnessStatus | null = null;
  let preflightMoved = false;
  for (;;) {
    if (!harness) {
      return { error: `harness "${task.agent}" not found — pick another in the task's settings` };
    }
    // Soft-delete gate: disabled harnesses still resolve (so historical rows
    // and currently-running children stay attributable), but new runs are
    // blocked. The user re-enables in Settings to recover.
    if (!harness.enabled) {
      return { error: `${harness.label} is disabled — re-enable it in Settings to start new runs.` };
    }
    // `freshAuth: true` bypasses agent-status.ts's fx status-cache (60s TTL) —
    // a Start click must never be refused by a stale cached "logged out" from
    // before the user ran `fx login`. The 15s `/harnesses` poll that paints the
    // header status dots is the only caller that tolerates the cached value.
    status = await checkHarness(harness, { freshAuth: true });
    let failure: string | null = null;
    // An agent host runs a Claude task with no terminal (T60 removes this switch): a missing tmux is not a failure.
    const tmuxOnlyMissing = harness.kind === "claude-code" && sdkDriverEnabled() && status.reason === TMUX_MISSING_REASON;
    if (!status.available && !tmuxOnlyMissing) {
      const hint = status.installHint ? ` Install it with: ${status.installHint}` : "";
      failure = `${harness.label} is not available — ${status.reason}.${hint}`;
    } else if (status.loggedIn === false) {
      // Fail-open: only an explicit `false` means the CLI positively reported
      // it's logged out. `null` (not probed / unknown) must never block a run.
      // Empirically (real fx v0.0.6, v0.0.7, v0.0.8, v0.0.9, and v0.0.10 — 0.0.8
      // re-verified 2026-09-08, 0.0.9 and 0.0.10 re-verified 2026-09-14, HOME
      // pointed at an empty dir): env-var auth IS reflected by
      // the probe (AI_GATEWAY_API_KEY / VERCEL_OIDC_TOKEN both report a
      // non-"missing" `auth` value) — since the probe runs with the same
      // harnessEnv(harness) a real spawn uses, a key-authenticated user is never
      // gated out here. As of 0.0.7 (unchanged through 0.0.10 — the credential
      // re-check BEHAVIOUR and its `-32600` texts are unchanged 0.0.7→0.0.10;
      // 0.0.10's only change is a `verified_recently` short-circuit inside
      // `refreshModelCredential` (`server.zig`, `auth_runtime.requestPathCredentialVerifiedRecently`)
      // that skips redundant refreshes and has no observable effect here), that same explicit
      // `false` can also come from an expired login that can't self-refresh
      // (`auth_expired === true && auth_refreshable === false`) — but that gate
      // explicitly exempts the env-key `auth` values above (see agent-status.ts's
      // probeStatus doc comment for the full rationale), so the "never gated
      // out" guarantee holds with no exception.
      failure = `${harness.label} isn't logged in — ${status.authHelp ?? "run its login command"}`;
    } else {
      // Pre-flight 1b — per-model minimum CLI version. See `minCliVersionError`
      // (below) for the rationale and the fail-open contract; this is the
      // first-run half, reusing the status the availability gate just probed.
      // The follow-up-turn half lives in `spawnCodexTurnNow`.
      failure = await minCliVersionError(harness, task.model ?? DEFAULT_MODEL[harness.kind], status);
    }
    if (failure === null) break;

    // The current account genuinely cannot serve this Run. A stack with a
    // backup gets one forced move off it (the cached member snapshot said it
    // was usable, so a normal prepare was a no-op). The destination is
    // re-probed by the next loop iteration; if it also fails, refuse.
    if (preflightMoved || !(await harnessFailoverEnabledFor(task))) return { error: failure };
    preflightMoved = true;
    const moved = await prepareTaskHarnessForUser(taskId, {
      manual: true,
      forceOffCurrent: true,
      forceReason: "pre-flight failed",
    });
    if (!moved.ok || !moved.moved) return { error: moved.error ?? failure };
    await dropSessionAfterAccountMove(taskId, moved.moved.from);
    task = await tasks.get(taskId) ?? task;
    // Say why the account was left: the failure that forced the move.
    accountMoveNotes.push(failure, ...(moved.warnings ?? []));
    harness = await resolveHarness(task.agent);
  }
  if (!harness || !status) {
    return { error: `harness "${task.agent}" not found — pick another in the task's settings` };
  }

  // M6: a worktree-isolated pipeline step task shares its parent's worktree
  // (D2, docs/plans/pipelines.md) — `launchStep` copies `worktreePath`/
  // `branch` straight from the parent row at insert time, and the parent's
  // own `startPipelineRun` is what materializes that worktree, once, up
  // front. Such a step task must NEVER fall through to `prepareWorkdir`
  // below on its own: `prepareWorkdir`'s reuse branch only fires when
  // `worktreePath` is both set AND present on disk — anything else (a step
  // row inserted with no worktree yet, or one whose directory has since
  // been removed, e.g. a stray retry racing the parent's own teardown)
  // falls through to its "materialize a brand-new worktree" path, which
  // would silently give this ONE step its own private checkout instead of
  // the shared one every other step (and the parent) is using. Refuse
  // instead — the pipeline task itself is what re-materializes the shared
  // worktree on Run/Retry. Gated on `isolation === "worktree"`: an
  // `isolation: "none"` step legitimately carries a `null` `worktreePath`
  // forever (copied from an equally `null` parent) and `prepareWorkdir`
  // never reaches the worktree-creation branch for it at all — that's not
  // a missing worktree, it's the correct shape for that isolation mode.
  if (task.pipelineParentId && task.isolation === "worktree" && stepCheckoutMissing(task)) {
    return { error: `${hiddenTaskNoun(task)}'s worktree is missing — run the pipeline task instead` };
  }

  // Pass the branches other tasks have pinned. If materializing this task's
  // branch hits a create-time uniqueness race, the recovery re-pins to a name
  // that's free of both existing refs AND those not-yet-started pins. The
  // git-root keys are only read by the multi-repository path
  // (`prepareTaskWorkdir`'s per-repository `pinnedBranchesFor` lookups); a
  // single-repository prepare folds every value into one flat set, so asking
  // for root keys there would spawn a `git rev-parse` per pinned path for
  // nothing.
  const multiRepo = isMultiRepoTask(task);
  const prepared = await prepareTaskWorkdir(task, {
    takenBranches: await branchesPinnedByOtherTasks(
      taskId,
      await tasks.pinnedBranches(),
      multiRepo ? { resolveRoot: repoRoot } : {},
    ),
  });
  if ("error" in prepared) return { error: prepared.error };
  // A multi-repository prepare has just created (or re-attached) a checkout
  // per repository. Record them now, not only in the `persist` transaction
  // below: every return or throw between here and there (the @-expansion
  // budget refusal, a failing expansion) would otherwise leave checkouts on
  // disk that the row doesn't name, and delete/archive teardown only removes
  // the repositories the row records. `persist` writes them again, with the
  // pinned base refs. (`prepared.repositories` is present exactly when the
  // multi path ran, one entry included.)
  if (prepared.repositories) {
    await op("orchestrator.recordRepositories", [taskId, prepared.repositories, [...(prepared.unknownCheckouts ?? [])]]);
  }

  // Expand `@`-tokens into absolute paths now, right after `prepareWorkdir`
  // returns — this is the EARLIEST point in the whole flow that knows the
  // agent's real cwd: `prepared.cwd` is the worktree root once it has just
  // been materialized (isolation "worktree"), or the raw workdir otherwise.
  // No code before this line could have resolved a token correctly. Only
  // `expandedPrompt` (a local) carries the expansion — `task.prompt` itself
  // is left untouched in the DB, so editing the task or re-running it later
  // keeps the `@tokens` and re-resolves them against whatever cwd that next
  // run gets (a fresh worktree, a moved workdir, etc).
  //
  // The stat/realpath work behind each token runs in a disclaimed child when
  // the disclaim switch is on (`resolveAtPathsInTaskDir`, D25): the core never
  // touches the task directory itself, so an agent that planted a symlink in
  // its own cwd can't use `@x` to make the core probe a protected path under
  // the core's TCC identity. Injected as a parameter (rather than imported by
  // project-files.ts) to avoid an import cycle.
  // A pipeline helper's prompt is never expanded: it carries another agent's
  // task text, whose `@` tokens must not make the core resolve paths.
  const { text: expandedPrompt, unresolved: unresolvedRefs } = task.helperOfTaskId
    ? { text: task.prompt, unresolved: [] as string[] }
    : await expandAtReferencesDetailedAsync(task.prompt, prepared.cwd, resolveAtPathsInTaskDir);
  // Budget-check the fully expanded + reffed prompt against what the RAW
  // (pre-expansion) prompt would already have needed. Expansion can turn a
  // handful of short `@tokens` into long absolute paths and push a prompt
  // over an agent's argv-launch cap (gemini today, see prompt-limits.ts)
  // even though the raw text the user typed comfortably fit under it —
  // that's the ONLY case this pre-check exists to catch early, before any
  // run row is inserted or the task flips to `running`. A prompt that was
  // ALREADY over budget with no `@` tokens involved (`rawOverage` truthy
  // too) is deliberately left alone here and falls through to the
  // pre-existing hardening below — `buildCommand`'s own throw inside
  // `spawnAgentOrFail`'s catch, exercised (with a run row landing `failed`)
  // by orchestrator-fx.test.ts's "spawn-throw hardening (gemini)" test —
  // so that pre-existing behavior/error text is unchanged by this feature.
  // Both budgets now include the agent-instructions preamble (`effective`,
  // resolved above — null for a task with no bound profile, in which case
  // `composeLaunchPrompt` is a no-op passthrough): the preamble is authored
  // text that ships with every launch, so a profile whose instructions push
  // an otherwise-fine prompt over budget must be caught by this same rule,
  // and — since it's added identically to both sides — the
  // `expandedOverage && !rawOverage` semantics (only the @-expansion itself
  // pushed things over) are unchanged either way.
  // The `Repositories:` block is the only machine-added text for a
  // multi-repository task (issue #291). It sits after the user prompt and
  // before the references block, and a single-repository launch is
  // byte-identical to before because the block is null there. The pipeline
  // runner's step budget composes through the same shared helper.
  const composeForRun = (text: string): string =>
    composeRunPrompt(effective, text, { multiRepo, repositories: prepared.repositories });
  const expandedOverage = promptByteOverage(
    harness.kind,
    appendReferences(composeForRun(expandedPrompt), task.references),
  );
  // Skip re-encoding the same text twice (R19, code review) when expansion
  // was a no-op — a prompt with no `@` tokens at all (or none that resolved)
  // has `expandedPrompt === task.prompt`, so `expandedOverage` already IS
  // what re-running `promptByteOverage` on the raw prompt would compute
  // (composing the same `effective` preamble around the same text again
  // would only reproduce it).
  const rawOverage = expandedPrompt === task.prompt
    ? expandedOverage
    : promptByteOverage(
      harness.kind,
      appendReferences(composeForRun(task.prompt), task.references),
    );
  if (expandedOverage && !rawOverage) {
    return {
      error:
        `prompt is ${expandedOverage.bytes - expandedOverage.limit} bytes over ${harness.label}'s `
        + `${expandedOverage.limit}-byte launch limit after expanding @ file references — shorten it or `
        + `reference fewer files`,
    };
  }

  // Lazy-pin baseRef: workdir wasn't a git repo when the task was created but
  // is one now. Pin the sha actually used so re-runs stay reproducible. A
  // multi-repository task has no scalar baseRef (create stores null) and its
  // `worktreePath` is the workspace root — not a git checkout — so this would
  // spawn a doomed `git rev-parse` there and discard the result on every
  // start/retry; the per-repository block below is the real pin.
  const multiPrepared = Boolean(prepared.repositories);
  if (shouldLazyPinBaseRef(task.baseRef, prepared)) {
    const sha = await resolveRef(task.workdir, "HEAD");
    if (sha) await tasks.update(taskId, { baseRef: sha });
  }
  // A multi-repository row has no scalar baseRef: pin every entry that is
  // missing one against its own repository, before the persist transaction
  // below writes them back.
  if (multiPrepared) {
    prepared.repositories = await pinMissingRepositoryBaseRefs(prepared.repositories!);
  }

  // A fresh `startTask` (as opposed to `resumeFxRecovery`'s continue-recovery
  // spawn) begins a brand-new turn, not a continuation of any pause — clear
  // any leftover fx auto-resume schedule/row so it can't linger past the
  // point it stopped being relevant (plan §3 T2 item 7). Deliberately placed
  // here, past every early `return { error }` above (harness availability,
  // worktree prep, prompt budget) rather than at the top of the function
  // (Phase 8 review #2): a pre-flight failure means no new turn ever started,
  // so a paused row (and its still-resumable checkpoint / pending auto-resume
  // timer) must survive an aborted Start — clearing it there would silently
  // strand the user's only path back to the paused response. From this point
  // on a run row WILL be inserted below, so the old pause is genuinely
  // superseded regardless of whether the spawn itself goes on to succeed.
  if (harness.kind === "fx") await clearFxRecovery(taskId);

  const runId = randomUUID();
  const now = Date.now();
  const prevColumn: ColumnId = task.column;

  // Single transaction (op `orchestrator.persistRunStart`): flip the task into
  // running with the new run id, branch, worktree path; insert the run row.
  // Either everything sticks or nothing does.
  //
  // Multi-repository materialization persists every entry's worktree path,
  // branch (possibly a per-repo fallback) and last-seen checkout in the same
  // transaction as the workspace mirror; the prepare's live reads are the
  // freshest checkout values, recorded through the dedicated setter (see
  // `setRepositories`' merge rule). Run start is one of the four
  // last-seen-checkout refresh points (start, settle, terminal open, archive).
  // Isolation "none", or a reuse whose branch read failed, has nothing to
  // record — keep whatever was recorded rather than erasing it
  // (`recordableCheckout`).
  // T60 removes this switch: a Claude run on an agent host starts through its first message (P20).
  const sdkRun = harness.kind === "claude-code" && sdkDriverEnabled();
  const promptWithRefs = appendReferences(composeForRun(expandedPrompt), task.references);
  let launchMessageId: string | null = null;
  const runStartWrite: RunStartWrite = {
    taskId,
    taskPatch: {
      column: "running",
      branch: prepared.branch,
      worktreePath: prepared.worktreePath,
      runId,
    },
    ...(prepared.repositories
      ? { repositories: prepared.repositories, unknownCheckouts: [...(prepared.unknownCheckouts ?? [])] }
      : {}),
    checkout: recordableCheckout(prepared),
    run: {
      id: runId,
      taskId,
      agent: task.agent,
      status: "running",
      startedAt: now,
      endedAt: null,
      exitCode: null,
      // All four kinds now run in a per-task tmux session. fx is the
      // exception — it's driven over ACP/stdio, not tmux — but it still
      // gets a `tmuxSession` name here for symmetry with the run row shape;
      // `spawnFxViaAcp` simply doesn't use it. An OpenCode 2.x turn on the
      // agetor-owned server has no tmux session of its own (it runs inside
      // the server's): null, so nothing offers to attach to one.
      // OpenCode 2.x runs on its own server and Antigravity is `agy acp` over stdio:
      // neither has a per-task tmux session to name.
      tmuxSession:
        sdkRun ||
        harness.kind === "antigravity" || (harness.kind === "opencode" && opencodeTransportOfTurn(status.version) === "server")
          ? null
          : sessionNameFor(taskId),
      // Filled in by spawnAgent's onSessionId callback once the session id is
      // known: claude's JSONL uuid → claudeSessionId, codex's thread_id →
      // codexSessionId, cursor's session_id → cursorSessionId, gemini's
      // self-issued uuid → geminiSessionId, fx's ACP session id →
      // fxSessionId. Exactly one is non-null per run.
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
      copilotSessionId: null,
    },
  };
  let persistedPrev: ColumnId | null;
  if (sdkRun) {
    const started = await sdkStartRunForPrompt(task, harness.id, promptWithRefs, runStartWrite);
    persistedPrev = started.prev;
    launchMessageId = started.messageId;
  } else {
    persistedPrev = await op("orchestrator.persistRunStart", [runStartWrite]);
  }
  adoptPendingTaskCancel(taskId, runId);
  // The column the row had when the start wrote it (read in that transaction);
  // the snapshot's is the fallback for a row that vanished meanwhile.
  const startPrevColumn = persistedPrev ?? prevColumn;
  if (startPrevColumn !== "running") {
    await emitGlobal({ kind: "column", taskId, runId, column: "running", prev: startPrevColumn, ts: now });
  }

  // The agent-instructions preamble (from `effective`, if this task is bound
  // to a profile) wraps the expanded prompt BEFORE references are appended —
  // skills/instructions are authored text, references are file pointers, and
  // the existing convention keeps references last (docs/plans/agent-profiles.md
  // D3/D11). `composeLaunchPrompt` is a no-op passthrough when `effective` is
  // null, so an unbound task's launch prompt is byte-identical to before this
  // feature.

  const onChunk = makeChunkHandler(runId, taskId, harness.kind, task.mode);
  // Echo the initial prompt as a "user" event so the panel renders a
  // bubble for it right away — claude won't transcribe the prompt into
  // its JSONL until it boots (can take a few seconds). The JSONL-flush
  // path will emit the same line again once claude writes it; the run
  // panel's dedup keys user events on (runId, data) so we don't double
  // up.
  // A prompt on an agent host is saved once: the echo and the transcript's own line of the same message share the
  // message's id (it is the SDK uuid, P10), so the second save is ignored (`run_events (run_id, line_uuid)`).
  onChunk("user", normalizeUserText(promptWithRefs), launchMessageId ?? undefined);

  const spawnArgs: SpawnAgentArgs = {
    taskId,
    runId,
    harness,
    prompt: promptWithRefs,
    cwd: prepared.cwd,
    onChunk,
    ...(launchMessageId ? { messageId: launchMessageId } : {}),
    onSessionId: (sessionId) => recordRunSessionId(runId, harness.kind, sessionId),
    // copilot: the driver reports subagents inline in its JSON stream; the
    // sink turns each into a `subagents` row (a tab) + tagged events.
    ...(harness.kind === "copilot" ? { copilotSubagents: makeCopilotSubagentSink(runId, taskId) } : {}),
    // fx: a mid-turn steer fx didn't take comes back here as the next turn.
    ...(harness.kind === "fx" ? { onSteerDropped: fxSteerDroppedHandler(taskId, runId, harness.id) } : {}),
    // antigravity: its question cards, tier, subagents and dropped steers.
    ...(harness.kind === "antigravity" ? { antigravityHooks: antigravityHooksFor(taskId, runId, harness.id) } : {}),
    // opencode on OpenCode 2.x: what the server driver needs from this module.
    ...(harness.kind === "opencode" ? { opencodeTurnHooks: opencodeTurnHooksFor(harness.id, runId, taskId, "spawn") } : {}),
    opts: {
      mode: task.mode,
      model: task.model ?? DEFAULT_MODEL[harness.kind],
      effort: task.effort,
      speed: task.speed,
      maxMode: task.maxMode,
      // antigravity: only a default the user did not pick may fall back to the
      // session's own model.
      ...(harness.kind === "antigravity" ? { modelIsDefault: task.model == null } : {}),
      // opencode: the version the pre-flight above already probed picks the
      // CLI line (D-2); the server mode and title ride along (D-3/D-4).
      ...(harness.kind === "opencode"
        ? { cliVersion: status.version, opencodeServer: task.opencodeServer, title: task.title }
        : {}),
    },
  };
  // D-19: an OpenCode turn opens with a persisted breadcrumb naming the CLI
  // line, server mode, model, effort and mode it actually launches with.
  if (harness.kind === "opencode") writeOpencodeTurnOpening(onChunk, harness, task, status.version);

  // Everything from here on — the actual spawn and everything that depends
  // on its result — runs as a detached continuation raced against
  // `SPAWN_RESPONSE_BUDGET_MS` (see that constant's doc). The run row, the
  // `running` column flip and the `user` echo above are already persisted,
  // which is all a caller needs to render this task — a slow spawn (claude
  // `--resume` alone can take 5-30s in practice) no longer holds this HTTP
  // response open waiting for it. Ownership of releasing the
  // `startingTaskIds` claim moves to the continuation's own `finally` right
  // here — NOT when this function returns, and NOT when the race below
  // resolves via the budget timing out — so a second overlapping start for
  // this task keeps hitting the "already starting" guard for as long as the
  // real spawn takes.
  claimTransferred = true;
  const continuation: Promise<{ ok: true } | { ok: false; message: string }> = (async () => {
    try {
      const { agent, message } = await spawnAgentOrFail(spawnArgs);
      if (!agent) {
        // Consume a Stop that landed while the spawn was in flight (see
        // `pendingCancelRunIds`) on every settle path, agent or not.
        pendingCancelRunIds.delete(runId);
        return { ok: false as const, message: message ?? "unknown error" };
      }

      // Ownership guard: by the time the spawn settles the task may have
      // been deleted, archived, or this run may no longer be the task's
      // current run (replaced by a later send/start, or cancelled) while the
      // spawn was still in flight. Registering against a stale or archived
      // task would leak a live session nothing else knows about — a
      // force-archive (`archiveTask`'s `active.has(task.runId)` guard is
      // false during this exact pending window, since `registerActiveRun`
      // hasn't run yet) must be treated the same as delete/replace here.
      const fresh = await tasks.get(taskId);
      // Consumed after the read, in the same synchronous step as the
      // registration below: a Stop recorded during the read is seen here.
      const cancelledWhilePending = pendingCancelRunIds.delete(runId);
      if (!fresh || fresh.archivedAt != null || fresh.runId !== runId || cancelledWhilePending) {
        agent.kill();
        if (harness.kind === "claude-code") await dropSession(taskId);
        await runs.update(runId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
        if (cancelledWhilePending && fresh && fresh.runId === runId) {
          // A user Stop, not a delete/replace: settle the task like the done
          // handler would for a cancelled run (`ready`, this run stays its
          // latest) and say why nothing ran.
          spawnArgs.onChunk("status", "cancelled by user before the agent launched");
          await updateColumn(taskId, runId, "ready", undefined, { runId });
        } else if (fresh?.archivedAt != null && fresh.runId === runId) {
          // Force-archive in this window does not move the column, and this
          // run never registers, so the done handler will not pull it to
          // `ready` either. Left on `running`, unarchive shows Stop for a
          // process that is already gone.
          spawnArgs.onChunk("status", "task archived before the agent launched");
          await updateColumn(taskId, runId, "ready", undefined, { runId });
        }
        // H1: this run never registers, so no done handler will ever emit
        // its terminal transition — do it here whenever the run is still the
        // task's current one (a user Stop, or a force-archive during the
        // pending window), gated exactly like the done handler's
        // `isTerminalRun`. A delete/replace (`fresh.runId !== runId`) is not
        // terminal for the task and stays silent, as before.
        if (fresh && fresh.runId === runId) {
          await emitGlobal({ kind: "run-status", taskId, runId, status: "cancelled", ts: Date.now() });
        }
        return { ok: true as const };
      }

      registerActiveRun(runId, taskId, fresh, agent);
      // A stored `null` mode doesn't spawn as a literal "auto" for every
      // kind (Phase 8 review #3) — `buildCommand` resolves it to the default:
      // `yolo` for fx, since `AGENT_OPTIONS.fx.modes[0]` is "Full access", and
      // for antigravity the default of the harness's sign-in class. Mirror
      // that same resolution here (`defaultModeForHarness`) so the opening
      // breadcrumb reports what actually launched. Persisted (and sent with
      // its row id) so a stream resumed after a reconnect sees it exactly
      // once, like the drift lines below. Each line takes its place in the
      // run's queue right here, so they land in this order ahead of anything
      // the run writes later, and the done handler is attached with nothing
      // awaited since the run registered.
      const opening = [
        saveStatusLineQuietly(
          runId,
          taskId,
          `started — ${prepared.note} — agent=${task.agent}, model=${task.model ?? "—"}, mode=${task.mode ?? defaultModeForHarness(harness)}`,
        ),
        ...worktreeDriftStatusLines(task, prepared).map((line) => saveStatusLineQuietly(runId, taskId, line)),
        ...accountMoveNotes.map((line) => saveStatusLineQuietly(runId, taskId, line)),
      ];
      attachDoneHandler(runId, taskId, agent);
      await Promise.all(opening);
      return { ok: true as const };
    } catch (err) {
      // `spawnAgentOrFail` never throws (it catches internally and already
      // records the run failed / bounces the task to `ready`) — this is
      // belt-and-braces against a throw anywhere else in this continuation,
      // e.g. the ownership-guard cleanup above.
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[agetor] detached spawn continuation failed for task ${taskId} run ${runId}:`, err);
      return { ok: false as const, message };
    } finally {
      await releaseStartingClaim(taskId);
    }
  })();

  const raced = await raceSpawnBudget(continuation, SPAWN_RESPONSE_BUDGET_MS);
  if (!raced.settled) {
    // Spawn is still running detached — `spawnAgentOrFail`'s existing
    // failure handling (run `failed`, task back to `ready`, stderr chunk)
    // simply happens after this response now, same as the ownership-guard
    // cleanup above; the caller learns either outcome from the task's event
    // stream / column, not from this result.
    return { runId, pending: true, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) };
  }
  if (!raced.value.ok) return { error: `failed to start agent: ${raced.value.message}` };
  return { runId, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) };
  } finally {
    if (!claimTransferred) {
      // No run was minted (a pre-flight or worktree error): messages typed
      // while the claim was held go back to the backlog rather than being
      // replayed onto some later, unrelated run.
      await stashSwapFollowUps(taskId);
      await releaseStartingClaim(taskId);
    }
  }
}

/** Cheap pre-filter before doing the more expensive JSON-parse + DB query a
 *  todo-family chunk triggers below — TodoWrite/TaskCreate/TaskUpdate chunks
 *  are rare (most chunks are assistant text, thinking, or unrelated tool
 *  calls), so a plain substring check keeps the hot path a single `includes`
 *  away from a no-op. Markers are the literal serialized `"name":"<Tool>"`
 *  envelope form (see `claude-tmux.ts`'s `JSON.stringify` of `tool_use`
 *  blocks — no spaces), not a bare tool name substring: agetor dogfoods
 *  itself, so an assistant/tool_result chunk quoting "TaskCreate" in prose
 *  (e.g. describing this very code) is a real false positive with the bare
 *  form, not a theoretical one.
 *
 *  Split by stream, mirroring `runs.todoRelevantEventsForTask`'s SQL LIKE
 *  filter in db.ts (same split, same reason): a `tool_use` row carries
 *  `"name":"<Tool>"`, but a `tool_result` row never does (`{toolUseId,
 *  content, isError}`) — its ONLY todo-family shape `deriveTodoProgress`
 *  ever consults is a `TaskCreate` result's `"Task #N created successfully"`
 *  text, so that's the marker for the `tool_result` side. Without this
 *  separate check, `tool_result` rows would never re-trigger the board
 *  summary, and a TaskCreate's claude-assigned number wouldn't be reflected
 *  until some unrelated LATER tool_use chunk happened to fire the recompute. */
const TODO_FAMILY_TOOL_USE_MARKERS = ['"name":"TodoWrite"', '"name":"TaskCreate"', '"name":"TaskUpdate"'];
const TODO_FAMILY_TOOL_RESULT_MARKER = "created successfully";

function isTodoFamilyChunk(stream: RunEvent["stream"], data: string): boolean {
  if (stream === "tool_use") return TODO_FAMILY_TOOL_USE_MARKERS.some((m) => data.includes(m));
  if (stream === "tool_result") return data.includes(TODO_FAMILY_TOOL_RESULT_MARKER);
  return false;
}

/**
 * Re-derive and persist the board-level `tasks.todo_progress` summary after a
 * todo-family `tool_use`/`tool_result` chunk lands. Works for every agent
 * kind — chunks are a generic `{stream,data}` shape, and gating this on
 * `kind` would be one more thing to keep in sync with whichever harnesses
 * grow Task-tools-style tools next (plan §3).
 *
 * Must be called AFTER `runs.appendEvent` has persisted the chunk that
 * triggered it (see the call site in `makeChunkHandler`, which appends
 * before running any detection): `runs.todoRelevantEventsForTask` re-reads
 * `run_events` synchronously via `bun:sqlite`, so the just-arrived chunk is
 * already in the result set — there is no separate "append the current
 * chunk in memory" step needed, and none is done here.
 *
 * Writes only when the derived summary actually changed (by value, not
 * reference — `deriveTodoProgress` re-parses the whole history every call),
 * so a `TaskUpdate` that round-trips to an unchanged summary (e.g. an
 * unknown taskId, tolerated as a no-op by `deriveTodoProgress`) doesn't
 * churn the row. Never throws — same "detection bugs must not break run
 * settlement" contract as `detectCursorPlan` (plan §7); the caller wraps
 * this in try/catch too, belt-and-braces.
 */
async function maybeUpdateTodoProgress(taskId: string): Promise<void> {
  const events = await runs.todoRelevantEventsForTask(taskId);
  const summary = summarizeTodoProgress(deriveTodoProgress(events));
  // Compared with the stored summary and written in one transaction.
  await op("orchestrator.setTodoProgress", [taskId, summary]);
}

/**
 * Claude-code-only: detect and persist `ExitPlanMode` plan history from the
 * generic chunk stream, mirroring `detectCursorPlan`'s "pure helper in
 * task-plans.ts + thin DB-touching wrapper here" split. Unlike cursor's
 * detection (run-settlement only), this runs on every `tool_use`/
 * `tool_result` chunk as it arrives — claude's plan-approval loop is a live
 * keystroke-driven flow the run panel needs to reflect in near-real-time
 * (plan §3/§6), not just after the run resolves.
 *
 * - `tool_use` chunk with `name === "ExitPlanMode"` → `upsertClaudePlanFromExitPlanMode`
 *   records a `pending` plan keyed by the tool_use's `id`, superseding any
 *   prior pending claude plan.
 * - `tool_result` chunk whose `toolUseId` matches a `pending` claude plan →
 *   `resolveClaudePlan` transitions it to `approved` (capturing an edited
 *   plan when present) or `rejected`.
 *
 * Re-reads `tasks.get` rather than trusting a snapshot, same race-avoidance
 * rationale as `detectCursorPlan`: `plans` can be mutated concurrently (e.g.
 * a PATCH edit path on some other plan kind, or two chunks for the same task
 * landing in close succession), and both `task-plans.ts` helpers are pure
 * transforms over whatever array they're handed. Never throws — same
 * try/catch-at-call-site contract as `detectCursorPlan`.
 *
 * Two cheap pre-filters keep `JSON.parse` off the common-case chunk (this
 * runs on EVERY `tool_use`/`tool_result` chunk of every claude-code run —
 * assistant text/thinking chunks never reach here at all, but tool chunks
 * for ordinary tools like Read/Write/Bash are still the overwhelming
 * majority, and a large `tool_result` — a big file read, a long command's
 * output — is exactly the case where an unconditional parse is wasteful):
 *  - `tool_use`: skip unless `data` contains the literal `"name":"ExitPlanMode"`
 *    envelope substring (see `claude-tmux.ts`'s unspaced `JSON.stringify`).
 *  - `tool_result`: skip unless the task already has a `pending` claude plan
 *    — `resolveClaudePlan` only ever acts on a `tool_result` whose
 *    `toolUseId` matches an existing pending plan, so with none pending
 *    there is nothing this chunk could possibly resolve. This read is cheap
 *    relative to parsing a potentially large result body, and results in
 *    exactly one `tasks.get` either way (reused below, not re-fetched).
 */
/**
 * Per-task in-memory cache of whether `task.plans` currently has a `pending`
 * Claude plan. Avoids calling `await tasks.get(taskId)` (DB worker hop +
 * `TASKS_SELECT` join + 14 JSON column parses + structured clone) on every
 * single `tool_result` chunk during a Claude run.
 *
 * Three states:
 *   - absent (`undefined`): cold — check DB once on the first `tool_result`
 *     and cache the boolean;
 *   - `false`: confirmed no pending plan — return immediately in O(1);
 *   - `true`: pending plan exists — parse the `tool_result` and run
 *     `orchestrator.applyPlanChange`, invalidating on resolution.
 *
 * Cleared on turn settle, archive, delete, and HTTP plan approval.
 */
const pendingClaudePlanCache = new Map<string, boolean>();

export function invalidatePendingClaudePlanCache(taskId: string): void {
  pendingClaudePlanCache.delete(taskId);
}

/**
 * Coalesces `tasks.noteAssistantEvent` writes during rapid streaming so
 * 50 chunks/s per task doesn't execute 50 `UPDATE tasks` commits and 50
 * `task_revs` trigger storms per second.
 *
 * The FIRST assistant chunk of a run (or first after `markSeen`) writes
 * immediately (0 ms delay for flipping `unread` from false -> true). Further
 * chunks within `ASSISTANT_NOTE_COALESCE_MS` buffer only the highest eventId
 * and flush when the window expires, on turn settle, or right before
 * `POST /tasks/:id/seen` / `DELETE /tasks/:id/seen`.
 */
const ASSISTANT_NOTE_COALESCE_MS = 2_500;
interface AssistantNoteState {
  lastWrittenAt: number;
  pendingId: number | null;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
}
const assistantNoteState = new Map<string, AssistantNoteState>();

async function writeAssistantNote(taskId: string, state: AssistantNoteState, eventId: number): Promise<void> {
  const prev = state.inFlight ?? Promise.resolve();
  const next = prev.then(async () => {
    try {
      await tasks.noteAssistantEvent(taskId, eventId);
    } catch {
      // Never let unread-watermark tracking break run settlement.
    }
  });
  state.inFlight = next;
  try {
    await next;
  } finally {
    if (state.inFlight === next) state.inFlight = null;
  }
}

async function noteAssistantEventCoalesced(taskId: string, eventId: number): Promise<void> {
  let state = assistantNoteState.get(taskId);
  if (!state) {
    state = { lastWrittenAt: 0, pendingId: null, timer: null, inFlight: null };
    assistantNoteState.set(taskId, state);
  }
  const now = Date.now();
  if (state.lastWrittenAt === 0 || now - state.lastWrittenAt >= ASSISTANT_NOTE_COALESCE_MS) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const idToWrite = Math.max(state.pendingId ?? 0, eventId);
    state.pendingId = null;
    state.lastWrittenAt = now;
    await writeAssistantNote(taskId, state, idToWrite);
    return;
  }
  state.pendingId = Math.max(state.pendingId ?? 0, eventId);
  if (!state.timer) {
    const delay = Math.max(10, ASSISTANT_NOTE_COALESCE_MS - (now - state.lastWrittenAt));
    const timer = setTimeout(() => {
      const cur = assistantNoteState.get(taskId);
      if (!cur || cur.timer !== timer) return;
      cur.timer = null;
      const pending = cur.pendingId;
      if (pending == null) return;
      cur.pendingId = null;
      cur.lastWrittenAt = Date.now();
      void writeAssistantNote(taskId, cur, pending);
    }, delay);
    timer.unref?.();
    state.timer = timer;
  }
}

export async function flushPendingAssistantNote(
  taskId: string,
  opts?: { markedSeen?: boolean; cleanup?: boolean },
): Promise<void> {
  const state = assistantNoteState.get(taskId);
  if (!state) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  const pending = state.pendingId;
  state.pendingId = null;
  if (pending != null) {
    state.lastWrittenAt = Date.now();
    await writeAssistantNote(taskId, state, pending);
  } else if (state.inFlight) {
    await state.inFlight;
  }
  if (opts?.markedSeen) {
    state.lastWrittenAt = 0;
  }
  if (opts?.cleanup && state.pendingId === null && state.timer === null && state.inFlight === null) {
    assistantNoteState.delete(taskId);
  }
}

function dropPendingAssistantNote(taskId: string): void {
  const state = assistantNoteState.get(taskId);
  if (!state) return;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  state.pendingId = null;
  assistantNoteState.delete(taskId);
}

async function maybeTrackClaudePlan(taskId: string, runId: string, stream: RunEvent["stream"], data: string): Promise<void> {
  if (stream === "tool_use") {
    if (!data.includes('"name":"ExitPlanMode"')) return;
  } else if (stream === "tool_result") {
    let hasPending = pendingClaudePlanCache.get(taskId);
    if (hasPending === undefined) {
      const task = await tasks.get(taskId);
      hasPending = Boolean(task?.plans.some((p) => p.status === "pending"));
      pendingClaudePlanCache.set(taskId, hasPending);
    }
    if (!hasPending) return;
  } else {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const chunk = parsed as Record<string, unknown>;

  if (stream === "tool_use") {
    if (chunk.name !== "ExitPlanMode") return;
    const toolCallId = chunk.id;
    if (typeof toolCallId !== "string" || toolCallId.length === 0) return;
    const input = chunk.input;
    if (!input || typeof input !== "object") return;
    const plan = (input as Record<string, unknown>).plan;
    if (typeof plan !== "string" || plan.trim() === "") return;

    // Read, transform and written in one transaction (a concurrent edit is
    // never overwritten with a stale array).
    const changed = await op("orchestrator.applyPlanChange", [taskId, { kind: "exit-plan-mode", toolCallId, runId, content: plan, now: Date.now() }]);
    if (changed) pendingClaudePlanCache.set(taskId, true);
    else pendingClaudePlanCache.delete(taskId);
    return;
  }

  const toolUseId = chunk.toolUseId;
  if (typeof toolUseId !== "string" || toolUseId.length === 0) return;
  const content = chunk.content;
  const resultText = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
        .map((x) => (x && typeof x === "object" && (x as { type?: string }).type === "text" ? (x as { text?: string }).text ?? "" : ""))
        .join("")
      : "";
  if (!resultText) return;

  const changed = await op("orchestrator.applyPlanChange", [taskId, { kind: "resolve-claude", toolUseId, resultText, now: Date.now() }]);
  if (changed) pendingClaudePlanCache.delete(taskId);
}

/** Literal envelope substring for a `SendUserFile` tool_use chunk (see
 *  `claude-tmux.ts`'s unspaced `JSON.stringify({ id, name, input, … })`) —
 *  same cheap-prefilter idea as `TODO_FAMILY_TOOL_USE_MARKERS`, keeping the
 *  common case (every other tool) a single `includes` away from a no-op. */
const SENT_FILES_TOOL_USE_MARKER = '"name":"SendUserFile"';

/** Loose substring pre-check on a `tool_result` chunk's raw JSON, cheaper
 *  than `JSON.parse` + `toolResultText` — a real delivery message always
 *  contains this phrase (`SENT_FILES_DELIVERED_RE` anchors on it), so a
 *  `tool_result` chunk lacking it can only matter when a `tool_use` for the
 *  SAME run is still pending in {@link pendingSentFilesByRun} (checked
 *  first, and cheaply, in `maybeTrackSentFiles` below). */
const SENT_FILES_RESULT_TEXT_MARKER = "delivered to user";

/** Per-run, in-memory `toolUseId → SentFilesRequest` scratch space — plan §3
 *  decision 4. Populated from a `SendUserFile` `tool_use` chunk, consumed
 *  (and removed) by its confirming `tool_result`. Capped at
 *  {@link MAX_PENDING_SENT_FILES_PER_RUN} entries per run (oldest evicted
 *  first via `Map`'s insertion-order iteration) so a pathological run that
 *  never gets a matching result can't grow this unbounded; cleared entirely
 *  once the run leaves `active` (both `attachDoneHandler` settle branches
 *  below) since nothing can arrive for a run that's no longer running. */
const pendingSentFilesByRun = new Map<string, Map<string, SentFilesRequest>>();
const MAX_PENDING_SENT_FILES_PER_RUN = 64;

function rememberSentFilesRequest(runId: string, toolUseId: string, req: SentFilesRequest): void {
  let stash = pendingSentFilesByRun.get(runId);
  if (!stash) {
    stash = new Map();
    pendingSentFilesByRun.set(runId, stash);
  }
  // A repeat tool_use id (shouldn't happen — ids are unique per call — but
  // cheap to guard) re-inserts at the END of Map's iteration order, which is
  // fine: it's still the same entry being tracked, just refreshed.
  stash.delete(toolUseId);
  stash.set(toolUseId, req);
  if (stash.size > MAX_PENDING_SENT_FILES_PER_RUN) {
    const oldestKey = stash.keys().next().value;
    if (oldestKey !== undefined) stash.delete(oldestKey);
  }
}

/**
 * Detect and persist delivered `SendUserFile` files from the generic chunk
 * stream — plan §3 decision 4, `docs/plans/send-files-to-user.md`. Runs for
 * EVERY agent kind (unlike claude-only plan tracking): the fx driver emits
 * a synthetic `SendUserFile` tool_use/tool_result pair in the exact same
 * wire shape claude-tmux uses (`fx-acp.ts`'s dormant `resource_link`
 * mapping), so gating this on `kind` would silently drop fx's sends.
 *
 * - `tool_use` whose data matches {@link SENT_FILES_TOOL_USE_MARKER} and
 *   parses via `parseSentFilesToolUse` is stashed in
 *   {@link pendingSentFilesByRun} keyed by its tool_use id — nothing is
 *   persisted yet (persisting on request, not delivery, would count files
 *   that were never actually delivered).
 * - `tool_result` looks up its `toolUseId` in the stash first (the common
 *   case — same run, no restart in between). On a miss, falls back to
 *   `runs.findToolUseEvent` (a restart or reattach-replay dropped the
 *   in-memory stash) — re-parsing the original tool_use from `run_events` —
 *   but only when the result text itself looks like a delivery
 *   confirmation ({@link SENT_FILES_DELIVERED_RE}), so an ordinary
 *   tool_result for some unrelated tool never pays for the DB lookup. A
 *   still-unresolved `toolUseId` (map miss + fallback miss, e.g. a
 *   coincidental "delivered to user" phrase in some other tool's output
 *   with no matching `SendUserFile` request) is a silent no-op.
 * - A delivered (non-error, {@link parseSentFilesToolResult}'s content-aware
 *   `delivered` check) result persists one {@link SentFileEntry} per
 *   ENTRY IN `res.attachments` when that array is non-empty — claude's own
 *   structured, authoritative record of what actually went out — and falls
 *   back to one entry per `req.files` path only when `res.attachments` is
 *   empty (an unrecognized-but-attachment-less success shape). This means a
 *   request for N files whose attachments only confirm M < N of them
 *   persists M entries, not N — attachments are the ground truth for "what
 *   was delivered", the request is only "what was asked for". Persistence
 *   goes through `tasks.mergeSentFiles` (dedupes by path — a replayed pair,
 *   or the same file delivered twice, is idempotent) and fires the
 *   live-only `files-sent` `GlobalEvent` with `count = entries.length`
 *   (reflecting whichever source produced the entries). A non-delivered
 *   result (`is_error`, or a non-error result that still didn't deliver —
 *   e.g. a declined/interrupted call, see `sent-files.ts`) persists nothing
 *   and fires nothing — it shouldn't inflate the badge.
 *
 * Relative paths (in `res.attachments` paths, or in `req.files` on the
 * fallback) resolve against the run's cwd (`task.worktreePath ??
 * task.workdir` — the same precedence `/open-path` uses); an already-
 * absolute path passes through unchanged. When sourced from attachments,
 * `size`/`mediaType`/`isImage` come straight off that attachment; on the
 * `req.files` fallback (no attachments at all) they're `null`.
 *
 * Gated on `eventId !== null` at the very top: `null` means
 * `runs.appendEvent`'s dedup path found the row already persisted (a
 * reattach replay re-delivering a line this process already streamed
 * before a restart) — that pair was already handled the first time
 * through, so re-running detection here would be redundant work at best
 * and, for the `tool_use` stash, would re-add an entry nothing will ever
 * consume (its `tool_result` was already deduped away too, on the same
 * replay). Never throws — the caller wraps this in try/catch, same
 * "detection bugs must never break run settlement" contract as
 * `maybeUpdateTodoProgress`/`maybeTrackClaudePlan` above.
 */
async function maybeTrackSentFiles(
  taskId: string,
  runId: string,
  stream: RunEvent["stream"],
  data: string,
  eventId: number | null,
): Promise<void> {
  if (eventId === null) return;

  if (stream === "tool_use") {
    if (!data.includes(SENT_FILES_TOOL_USE_MARKER)) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;
    const chunk = parsed as Record<string, unknown>;
    const toolUseId = chunk.id;
    const name = chunk.name;
    if (typeof toolUseId !== "string" || toolUseId.length === 0) return;
    if (typeof name !== "string") return;

    const req = parseSentFilesToolUse(name, chunk.input);
    if (!req) return;
    rememberSentFilesRequest(runId, toolUseId, req);
    return;
  }

  if (stream !== "tool_result") return;

  const stash = pendingSentFilesByRun.get(runId);
  const hasPending = !!stash && stash.size > 0;
  if (!hasPending && !data.includes(SENT_FILES_RESULT_TEXT_MARKER)) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const chunk = parsed as Record<string, unknown>;
  const toolUseId = chunk.toolUseId;
  if (typeof toolUseId !== "string" || toolUseId.length === 0) return;

  let req: SentFilesRequest | null = stash?.get(toolUseId) ?? null;
  if (req) {
    stash!.delete(toolUseId);
  } else {
    if (!SENT_FILES_DELIVERED_RE.test(toolResultText(chunk.content))) return;
    const fallback = await runs.findToolUseEvent(runId, toolUseId);
    if (!fallback) return;

    let fallbackParsed: unknown;
    try {
      fallbackParsed = JSON.parse(fallback.data);
    } catch {
      return;
    }
    if (!fallbackParsed || typeof fallbackParsed !== "object") return;
    const fallbackChunk = fallbackParsed as Record<string, unknown>;
    const fallbackName = fallbackChunk.name;
    if (typeof fallbackName !== "string") return;
    req = parseSentFilesToolUse(fallbackName, fallbackChunk.input);
    if (!req) return;
  }

  const isError = chunk.isError === true;
  const attachments = sanitizeToolResultAttachments(chunk.attachments) ?? [];
  const res = parseSentFilesToolResult(chunk.content, isError, attachments);
  if (!res.delivered) return;

  const task = await tasks.get(taskId);
  if (!task) return;
  const cwd = task.worktreePath ?? task.workdir;

  const now = Date.now();
  const resolveAgainstCwd = (rawPath: string): string =>
    isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);

  // res.attachments is claude's own structured, authoritative record of what
  // was actually delivered — prefer it over the request whenever it's
  // non-empty: a request for N files whose attachments only confirm M < N
  // of them persists M entries, carrying each attachment's real size/type,
  // not N entries padded with nulls for files that may never have gone out.
  // Fall back to req.files (no metadata) only when the result reports no
  // attachments at all.
  const entries: SentFileEntry[] = res.attachments.length > 0
    ? res.attachments.map((a) => ({
        path: resolveAgainstCwd(a.path),
        size: a.size,
        mediaType: a.mediaType,
        isImage: a.isImage,
        sentAt: now,
        runId,
      }))
    : req.files.map((rawPath) => ({
        path: resolveAgainstCwd(rawPath),
        size: null,
        mediaType: null,
        isImage: null,
        sentAt: now,
        runId,
      }));

  await tasks.mergeSentFiles(taskId, entries);
  await emitGlobal({
    kind: "files-sent",
    taskId,
    runId,
    count: entries.length,
    caption: req.caption,
    proactive: req.status === "proactive",
    ts: now,
  });
}

/**
 * Which chunks may be classified as a provider limit from their raw TEXT
 * alone (the structured `harness-limit:` sentinel is parsed separately and is
 * always authoritative).
 *
 * Claude is deliberately limited to the synthetic `api error:` sentinel: every
 * other status line is arbitrary driver/UI text — a compaction notice, a
 * background-agent summary, even an account label such as "Rate Limit Test" —
 * and classifying it would turn a healthy turn into a fake limit and swap or
 * duplicate real work.
 *
 * Codex is never classified from raw text (contract C1, review M1): its
 * stderr/status carry retried transport errors, MCP tool errors ("github:
 * 429") and the CLI's own log lines, any of which can mention 429 on a turn
 * that then completes. `codex-tmux.ts` emits the structured signal only for a
 * terminal turn failure.
 */
export function isRawTextLimitChunk(
  kind: AgentKind,
  stream: RunEvent["stream"],
  data: string,
): boolean {
  return kind === "claude-code"
    && stream === "status"
    && data.startsWith(CLAUDE_API_ERROR_STATUS_PREFIX);
}

/**
 * Per-run chunk handler. Appends every event to `run_events`, fans out to
 * SSE listeners, and runs the claude API-error → `blocked` flip.
 *
 * Note: there is no longer a codex approval-prompt heuristic. Codex now runs
 * non-interactively via `codex exec --json` (`--full-auto` auto-approves;
 * `ask` falls back to a read-only sandbox), so it never emits an interactive
 * "waiting on approval" prompt to its output stream — the old raw-stdout
 * heuristic had no signal to match. `mode` is retained on the signature for
 * symmetry with the claude path and possible future use.
 */
/** A run's chunk handler, as the driver receives it. */
type RunChunkHandler = (stream: RunEvent["stream"], data: string, lineUuid?: string) => void;

/**
 * Test seam: observe every per-run chunk handler as it is created, so an
 * orchestrator-level test can feed a live fake run a chunk its driver has no
 * marker for (e.g. a Codex limit signal on a turn that then completes) and
 * exercise the real chunk handler and done handler together.
 */
type ChunkHandlerTap = (runId: string, taskId: string, handler: RunChunkHandler) => void;
let chunkHandlerTap: ChunkHandlerTap | null = null;

/** Test-only: install/clear {@link chunkHandlerTap}. Returns the previous tap. */
export function __setChunkHandlerTapForTest(tap: ChunkHandlerTap | null): ChunkHandlerTap | null {
  const prev = chunkHandlerTap;
  chunkHandlerTap = tap;
  return prev;
}

function makeChunkHandler(
  runId: string,
  taskId: string,
  kind: AgentKind,
  mode: Task["mode"],
): RunChunkHandler {
  const handler = makeChunkHandlerInner(runId, taskId, kind, mode);
  chunkHandlerTap?.(runId, taskId, handler);
  return handler;
}

/**
 * Per-run chain of the chunk handler's database follow-up work (the unread
 * watermark, todo/plan/sent-files tracking, the chunk-time column flips). A
 * driver calls the handler synchronously, chunk after chunk; each chunk's
 * insert takes its place in the run's emit queue at once (`saveAndEmit`), and
 * its follow-up runs here after that insert landed and after the previous
 * chunk's follow-up, so the work happens in arrival order exactly as when it
 * was synchronous. Different runs never wait on each other. An entry is
 * dropped as soon as its chain goes idle.
 */
const chunkTails = new Map<string, Promise<void>>();

function queueRunChunkWork(runId: string, work: () => Promise<void>): void {
  const prev = chunkTails.get(runId) ?? Promise.resolve();
  const tail = prev.then(work).catch((err: unknown) => {
    console.warn(`[agetor] chunk follow-up for run ${runId} failed:`, err);
  });
  chunkTails.set(runId, tail);
  void tail.then(() => {
    if (chunkTails.get(runId) === tail) chunkTails.delete(runId);
  });
}

/**
 * Resolves once every chunk handed to `runId`'s handler so far has been saved
 * and sent and its follow-up work has finished, along with every other row
 * queued on the run. The done handler waits on this before it reads the run's
 * state or writes its final status, so a chunk-time `blocked` flip lands before
 * the settle and the final status never lands before the run's last event.
 */
async function runChunksSettled(runId: string): Promise<void> {
  await (chunkTails.get(runId) ?? Promise.resolve());
  await runEventsSettled(runId);
}

function makeChunkHandlerInner(
  runId: string,
  taskId: string,
  kind: AgentKind,
  _mode: Task["mode"],
): RunChunkHandler {
  return (stream: RunEvent["stream"], data: string, lineUuid?: string) => {
    // Taken synchronously, so this chunk's row is saved and sent in the order
    // the driver delivered it.
    const saved = saveAndEmit({ runId, taskId, stream, data, lineUuid });
    // Harness-stack limit signal. The structured sentinel is authoritative;
    // raw text is a conservative backstop for Claude's synthetic API-error
    // line only (`isRawTextLimitChunk`). A limit never flips the column here —
    // the done handler owns the whole settlement, so a non-stack task still
    // settles normally while the account cooldown is recorded for the future.
    //
    // Claude's backstop is gated on the synthetic API-error sentinel: every
    // OTHER status line is arbitrary driver/UI text (a compaction notice, a
    // background-agent summary, even an account label such as "Rate Limit
    // Test"), so classifying it would turn a healthy turn into a fake limit
    // and swap/duplicate real work. The pane notice has its own structured
    // writer (`signalHarnessLimit`); Codex emits the structured signal only
    // for a terminal turn failure (contract C1), never from raw text.
    {
      const handle = active.get(runId);
      if (handle && !handle.limitHit) {
        let signal: HarnessLimitSignal | null = null;
        if (stream === "status" && data.startsWith(HARNESS_LIMIT_STATUS_PREFIX)) {
          try {
            signal = parseHarnessLimitSignal(JSON.parse(data.slice(HARNESS_LIMIT_STATUS_PREFIX.length)));
          } catch {
            signal = null;
          }
        } else if (isRawTextLimitChunk(kind, stream, data)) {
          signal = classifyHarnessLimitSignal(kind, { text: data });
        }
        if (signal) {
          handle.limitHit = signal;
          // The cooldown write is a database hop; the done handler waits for
          // it (`settleChunkWork`) before it reads `limitRecorded`.
          const hit = signal;
          queueChunkWork(handle, `recording the limit signal for task ${taskId}`, async () => {
            // Account identity comes from the run, never `task.agent`: a swap
            // or manual move may already point the task at the next account.
            const task = await tasks.get(taskId);
            const harnessId = (await runs.get(runId))?.agent ?? (task ? taskHarnessId(task) : null);
            if (!harnessId) return;
            const stored = await recordLimitSignal(harnessId, hit);
            handle.limitRecorded = { harnessId, model: stored.model ?? null, updatedAt: stored.updatedAt };
          });
        }
      }
    }
    // Claude API-error path: claude-tmux emits a sentinel status chunk on
    // synthetic `isApiErrorMessage` lines (529, 400, …) and resolves the
    // turn. Flip to `blocked` so the card stops sitting in `running`, and
    // mark the handle so `attachDoneHandler` doesn't bounce it back to
    // `ready` when the resolution lands a moment later. Exception: when the
    // same sentinel was classified as a provider limit on a real stack, the
    // swap settlement owns the turn (see below).
    if (
      kind === "claude-code"
      && stream === "status"
      && data.startsWith(CLAUDE_API_ERROR_STATUS_PREFIX)
    ) {
      const handle = active.get(runId);
      if (handle && !handle.apiError) {
        // A stacked Claude API error that IS a provider limit (429/402) is
        // owned by the swap settlement, which keeps the card `running` while
        // it mirrors + transfers + spawns the successor. Flipping to
        // `blocked` here would fire the sticky "API error — retry" toast/OS
        // notification and drop the card out of `running` before the swap
        // starts — contradicting the "the card never leaves running"
        // invariant. The settlement still records the old run `failed`.
        // The failover lookup is a database read, so the decision is queued
        // on the run and the done handler waits for it (`settleChunkWork`)
        // before it reads `apiError`.
        queueChunkWork(handle, `classifying the API error for task ${taskId}`, async () => {
          if (handle.apiError) return;
          const task = await tasks.get(taskId);
          const swapOwnsIt = handle.limitHit !== null && await harnessFailoverEnabledFor(task);
          if (!swapOwnsIt) {
            handle.apiError = true;
            if (task && task.runId === runId) {
              await updateColumn(taskId, runId, "blocked", "api-error", { runId });
            }
          }
        });
      }
    }
    // Session-died and unknown-command sentinels mark the handle now, so a
    // done handler that runs right after reads them; their `blocked` column
    // flip is chunk follow-up work below.
    let flipSessionDied = false;
    if (stream === "status" && data.startsWith(SESSION_DIED_STATUS_PREFIX)) {
      const handle = active.get(runId);
      if (handle && !handle.sessionDied) {
        handle.sessionDied = true;
        flipSessionDied = true;
      }
    }
    let flipUnknownCommand = false;
    if (
      kind === "claude-code"
      && stream === "status"
      && data.startsWith(CLAUDE_UNKNOWN_COMMAND_STATUS_PREFIX)
    ) {
      const handle = active.get(runId);
      if (handle && !handle.unknownCommand) {
        handle.unknownCommand = true;
        flipUnknownCommand = true;
      }
    }
    queueRunChunkWork(runId, async () => {
      let eventId: number | null;
      try {
        // A dedup hit (`null`) sends nothing: the row was delivered when it
        // was first saved (e.g. a reattach replay re-delivering a line).
        eventId = (await saved)?.id ?? null;
      } catch (err) {
        // A chunk can still arrive after deleteTask cascade-deleted this run
        // (e.g. claude's boot-timeout stderr lines, 30 s after the spawn), and
        // the insert then fails its run_events foreign key. There is nothing
        // left to record it on, so drop it; any other failure is logged.
        if (!(await runs.get(runId))) return;
        throw err;
      }
      // Todo/task-tools board summary: re-derive + persist on any
      // TodoWrite/TaskCreate/TaskUpdate chunk, for every agent kind. Cheap
      // substring pre-filter keeps the common case (unrelated chunks) a no-op.
      if (isTodoFamilyChunk(stream, data)) {
        try {
          await maybeUpdateTodoProgress(taskId);
        } catch {
          // Never let todo-progress derivation break run settlement.
        }
      }
      // Unread-indicator watermark: bump on every top-level assistant event.
      // `makeChunkHandler`'s closure has no `subagentId` — every call site that
      // builds one (see the `onChunk` call sites above) is the MAIN-stream
      // dispatcher for a task's own run. Subagent transcript lines never reach
      // here at all: they're appended via a completely separate call site
      // (claude-subagents.ts) with their own `emitFn`, and the live-only
      // `"subagent"` stream (lifecycle deltas) is explicitly never persisted
      // (see `RunEventStream`'s doc comment in shared/types.ts) — so it can't
      // reach `appendEvent` either. That makes every `stream === "assistant"`
      // chunk seen here unconditionally "no subagent attribution" by
      // construction. `eventId` is `null` when `appendEvent`'s dedup
      // (`INSERT OR IGNORE` on `line_uuid`) found the row already persisted —
      // e.g. a reattach replay re-delivering a line this process already
      // streamed before restart — in which case the watermark was already
      // bumped by the original insert and must not be bumped again here. The
      // write itself is monotonic (one guarded UPDATE), so no ordering of
      // these calls can move it backwards.
      if (stream === "assistant" && eventId != null) {
        await noteAssistantEventCoalesced(taskId, eventId);
      }
      // Claude plan history: ExitPlanMode tool_use/tool_result pairs, claude
      // only — cursor's plan detection stays exclusively in `detectCursorPlan`
      // at run settlement.
      if (kind === "claude-code") {
        try {
          await maybeTrackClaudePlan(taskId, runId, stream, data);
        } catch {
          // Never let plan-history tracking break run settlement.
        }
      }
      // Sent-files ("Files sent to you" cards): SendUserFile tool_use/
      // tool_result pairs, every agent kind (fx synthesizes the same pair).
      try {
        await maybeTrackSentFiles(taskId, runId, stream, data, eventId);
      } catch {
        // Never let sent-files detection break run settlement.
      }
      // Session-died path (both agents): the driver emits this sentinel when a
      // running turn's tmux session vanished. Flip to `blocked` so the card
      // stops sitting in `running`; the handle (marked above) keeps it there
      // (and records `failed`) when the run settles a beat later. Guarded on
      // the run still being the task's current one at the write.
      if (flipSessionDied) {
        await updateColumn(taskId, runId, "blocked", "session-died", { runId });
      }
      // Turn-stall watchdog path (claude-code only today — codex/gemini turns
      // are headless one-shots with no TUI to wedge on): the driver flags an
      // in-flight turn whose transcript has gone silent past the stall
      // threshold. Soft signal only — the session is alive, so no column flip,
      // no handle flag, no settle; just mark/unmark the task so the API can
      // decorate `stalledSince`. In this chain, so a resume never lands before
      // the stall it ends.
      if (stream === "status" && data.startsWith(TURN_STALLED_STATUS_PREFIX)) {
        const task = await tasks.get(taskId);
        if (task && task.runId === runId) markStalled(taskId, Date.now());
      }
      if (stream === "status" && data.startsWith(TURN_STALL_RESUMED_STATUS_PREFIX)) {
        clearStalled(taskId);
      }
      // Unknown-slash-command path (claude-code only): claude's TUI rejected
      // the pasted message as an unknown slash command — no JSONL line was
      // ever written for it, so claude-tmux's pane scraper is the only source
      // of this sentinel. Flip to `blocked` so the card stops sitting in
      // `running`; the handle (marked above) keeps `attachDoneHandler` from
      // bouncing it back to `ready` when the resolution lands a moment later.
      if (flipUnknownCommand) {
        await updateColumn(taskId, runId, "blocked", "unknown-command", { runId });
      }
    });
  };
}

/**
 * What {@link startContinuationRun} needs to know synchronously about a task
 * whose run registered in this process (the harness and mode it ran with):
 * claude-tmux only asks for a continuation on a session such a run started or
 * reattached. One entry per task, replaced on every registration and dropped
 * when the task is archived or deleted.
 */
const registeredRunTasks = new Map<string, RegisteredRunTask>();

/** What a run registration records about its task (see {@link registeredRunTasks}). */
type RegisteredRunTask = Pick<Task, "agent" | "mode">;

/**
 * Continuation runs whose row and `task.run_id` are still being written
 * (taskId -> runId): from the factory's synchronous adoption until the write
 * landed. A send deciding fold-vs-mint from a read taken in that window sees
 * the previous run id, so {@link currentClaudeRunOf} counts this one.
 */
const openingContinuationRuns = new Map<string, string>();

/** The live run a claude send folds into: the task's current run when it is
 *  registered, else a continuation adopted but not yet written to the row. */
function currentClaudeRunOf(task: Pick<Task, "id" | "runId">): string | null {
  if (task.runId && active.has(task.runId)) return task.runId;
  const opening = openingContinuationRuns.get(task.id);
  return opening && active.has(opening) ? opening : null;
}

/** taskId -> the write of the continuation run opened last (run row, column,
 *  opening line); dropped once it landed. Tests await it. */
const continuationOpens = new Map<string, Promise<void>>();

/** Test hook: resolves once the continuation run the factory opened last for
 *  `taskId` has its row, column move and opening line written (or was
 *  declined). Not part of the public surface. */
export async function __continuationOpenedForTest(taskId: string): Promise<void> {
  await awaitContinuationOpen(taskId);
}

/** Wait until the continuation run opened last for `taskId` (if one is still
 *  being written) has its row, column move and opening line in place. Never
 *  rejects. */
async function awaitContinuationOpen(taskId: string): Promise<void> {
  await (continuationOpens.get(taskId) ?? Promise.resolve());
}

/** Test hook: record that a run of `taskId` registered in this process, as a
 *  spawn or reattach does (what the continuation factory requires before it
 *  adopts a turn), for a test that seeds the rows directly. Not part of the
 *  public surface. */
export function __noteRegisteredRunTaskForTest(taskId: string, task: RegisteredRunTask): void {
  registeredRunTasks.set(taskId, { agent: task.agent, mode: task.mode });
}

/** Continuation runs whose row was never written (the task was gone, archived
 *  or no longer Claude Code by the time it was checked): their chunks are
 *  dropped and their done handler does nothing. Consumed by the done handler. */
const declinedContinuationRuns = new Set<string>();

function registerActiveRun(
  runId: string,
  taskId: string,
  task: RegisteredRunTask,
  // NOT `ReturnType<typeof spawnAgent>` — `spawnAgent` itself resolves to
  // `Promise<SpawnedAgent>` (wave 1 async contract); every caller here
  // already passes the awaited value. Using the raw ReturnType would
  // silently retype this as `Promise<SpawnedAgent>` the moment agents.ts
  // lands its own async conversion, breaking every call site with no
  // typecheck signal in THIS file (the mismatch would only surface as a
  // runtime `.kill is not a function` once a Promise is stored and later
  // used as if it were the resolved agent).
  agent: LaunchedAgent,
): void {
  cancelPostTurnHibernate(taskId);
  registeredRunTasks.set(taskId, { agent: task.agent, mode: task.mode });
  active.set(runId, {
    taskId,
    agent: task.agent,
    kill: () => agent.kill(),
    cancelled: false,
    apiError: false,
    limitHit: null,
    limitRecorded: null,
    sessionDied: false,
    unknownCommand: false,
    chunkWork: Promise.resolve(),
    chunkWorkPending: 0,
    writeInput: (line) => agent.writeInput(line),
    ...(agent.steer ? { steer: (line: string) => agent.steer?.(line) === true } : {}),
    ...(agent.steerAcked ? { steerAcked: agent.steerAcked } : {}),
  });
  trackOpencodeServerTurn(runId, taskId, task, agent);
}

/**
 * Write a patch to a run row from a synchronous driver callback (a reported
 * session id). The write rides the run's emit queue, so it lands in order with
 * the run's events, and the done handler (which waits for that queue) reads
 * and settles the run only after it. `after` runs once the write landed.
 */
function queueRunPatch(runId: string, patch: Partial<Run>, after?: () => void): void {
  appendAndEmit(runId, () => runs.update(runId, patch), () => after?.()).catch((err: unknown) => {
    console.warn(`[agetor] recording a session id on run ${runId} failed:`, err);
  });
}

/** {@link queueRunPatch} with the session-id column of `kind`. The patch is
 *  built synchronously, so an unknown kind still throws into the spawn. */
function recordRunSessionId(runId: string, kind: AgentKind, sessionId: string): void {
  // opencode: a new session is a new wake-watch target (server driver only; a
  // no-op before boot).
  queueRunPatch(runId, sessionIdPatchFor(kind, sessionId), kind === "opencode" ? scheduleOpencodeWatchRefresh : undefined);
}

/**
 * The run-row patch that records an agent's session id, per harness kind. An
 * exhaustive switch (docs/plans/github-copilot-harness.md §3.8): the old
 * ternary chain fell through to `fxSessionId` for any kind it didn't name, so
 * a new kind silently wrote its id into fx's column. Adding a kind to
 * `AgentKind` now fails the `never` assignment at compile time; a retired kind
 * that reaches here at runtime (a `grok`/`kimi` harness row) throws, and the
 * launch path's `spawnAgentOrFail` turns that into a failed run.
 */
function sessionIdPatchFor(kind: AgentKind, sessionId: string): Partial<Run> {
  switch (kind) {
    case "claude-code": return { claudeSessionId: sessionId };
    case "codex": return { codexSessionId: sessionId };
    case "cursor": return { cursorSessionId: sessionId };
    case "gemini": return { geminiSessionId: sessionId };
    case "antigravity": return { antigravitySessionId: sessionId };
    case "opencode": return { opencodeSessionId: sessionId };
    case "copilot": return { copilotSessionId: sessionId };
    case "fx": return { fxSessionId: sessionId };
    default: {
      const unreachable: never = kind;
      throw new Error(`unknown harness kind: ${String(unreachable)}`);
    }
  }
}

/**
 * The sink behind subagents a driver reports inline in its own turn (Copilot's
 * JSON stream, Antigravity's ACP tool calls). Mirrors what the claude subagent
 * watcher does for its own rows — a `subagents` row (one tab),
 * `runs.appendEvent` tagged with the row's id, the same `emit` fan-out, a
 * `stream: "subagent"` lifecycle event — with a globally unique row id
 * (`<prefix>-<runId>-<toolCallId>`; tool call ids are only unique within a
 * session). Every method is idempotent: a copilot reattach replays the log from
 * offset 0 and a driver may call any of them twice.
 *
 * `settled`/`settleAll` fire `maybeReleaseHeldTask`, the same release edge the
 * claude watcher drives through `setSubagentSettleHook`, so a card held in
 * `running` for a still-open subagent advances the moment the last one closes.
 */
interface InlineSubagentSource {
  harness: "copilot" | "antigravity";
  /** A dedicated kind (never "subagent") so the Claude watcher's seed skips the
   *  row — see `seedRow` in claude-subagents.ts. */
  parentKind: "copilot_subagent" | "antigravity_subagent";
  idPrefix: "cp" | "ag";
}

/** The orchestrator's inline sink: every method takes its place in the run's
 *  emit queue synchronously (the driver calls them in stream order) and
 *  returns a promise that settles when its work is done and never rejects. */
type OrchestratorSubagentSink = {
  [K in keyof CopilotSubagentSink]: (...args: Parameters<CopilotSubagentSink[K]>) => Promise<void>;
};

/** Copilot-only: the sink `spawnCopilotViaTmux` (and the fake driver, and the
 *  reattach path) feed. */
function makeCopilotSubagentSink(runId: string, taskId: string): OrchestratorSubagentSink {
  return makeInlineSubagentSink({ harness: "copilot", parentKind: "copilot_subagent", idPrefix: "cp" }, runId, taskId);
}

const ANTIGRAVITY_SUBAGENTS: InlineSubagentSource = {
  harness: "antigravity",
  parentKind: "antigravity_subagent",
  idPrefix: "ag",
};

/**
 * Antigravity-only: the driver's `onSubagent`. `agy` reports a subagent's
 * launch and nothing of its work, so the tab holds the prompt it was given and
 * its lifecycle.
 */
function antigravitySubagentHandler(runId: string, taskId: string): (event: AntigravitySubagentEvent) => void {
  const sink = makeInlineSubagentSink(ANTIGRAVITY_SUBAGENTS, runId, taskId);
  // The sink's promises never reject.
  return (event) => {
    if (event.phase === "finished") {
      void sink.settled(event.toolCallId, event.status);
      return;
    }
    void sink.started({ toolCallId: event.toolCallId, name: event.title, description: event.title });
    if (event.prompt) {
      void sink.event(event.toolCallId, "user", event.prompt, `antigravity:subagent:${event.toolCallId}`);
    }
  };
}

/** What `spawnAgent` forwards to the antigravity ACP driver for one run. */
function antigravityHooksFor(
  taskId: string,
  runId: string,
  harnessId: string,
): NonNullable<SpawnAgentArgs["antigravityHooks"]> {
  return {
    // `async` so a card that can't be registered rejects instead of throwing
    // into the driver's message loop.
    onQuestion: async (elicitation) => await registerAntigravityAskQuestions({ taskId, runId, elicitation }).answer,
    onTier: (tier) => noteAntigravityTier(harnessId, tier),
    onSubagent: antigravitySubagentHandler(runId, taskId),
    // Steers `agy` took and then lost with the turn (Stop, an error).
    onSteerDropped: (texts) => stashUnfinishedAntigravitySteers(taskId, runId, texts),
  };
}

/**
 * End of an Antigravity turn. A subagent row the turn left open can never
 * settle on its own (nothing outlives the `agy acp` child), so it is retired
 * here, which also releases a card held for it. Then the account's usage is
 * read again: not forced, so the poller's freshness floor applies, and not
 * awaited, because the read spawns `agy`.
 */
async function noteAntigravityRunSettled(taskId: string, runId: string): Promise<void> {
  try {
    const run = await runs.get(runId);
    if (!run || (await resolveHarness(run.agent))?.kind !== "antigravity") return;
    await makeInlineSubagentSink(ANTIGRAVITY_SUBAGENTS, runId, taskId).settleAll("orphaned");
    void refreshOne(run.agent, { force: false }).catch((err: unknown) => {
      console.warn(`[agetor] reading antigravity usage after run ${runId} failed:`, err);
    });
  } catch (err) {
    console.warn(`[agetor] antigravity end-of-turn work for run ${runId} failed:`, err);
  }
}

function makeInlineSubagentSink(source: InlineSubagentSource, runId: string, taskId: string): OrchestratorSubagentSink {
  const subagentIdFor = (toolCallId: string): string => `${source.idPrefix}-${runId}-${toolCallId}`;
  const emitLifecycle = (sub: Subagent, phase: SubagentEvent["phase"]): void => {
    const payload: SubagentEvent = { phase, subagent: sub };
    emit({
      runId,
      taskId,
      stream: "subagent",
      data: JSON.stringify(payload),
      ts: Date.now(),
      subagentId: sub.id,
    });
  };
  // A row write and its lifecycle send ride the run's emit queue, so they keep
  // their place among the run's saved events (a tab is announced before its
  // first event, and finished after its last). A settle then runs the held
  // release (`after`), and the returned promise covers that too.
  const queued = <Row>(
    what: string,
    write: () => Promise<Row>,
    send: (row: Row) => void,
    after?: (row: Row) => Promise<void>,
  ): Promise<void> =>
    appendAndEmit(runId, write, send)
      .then(async (row) => {
        if (after) await after(row);
      })
      .catch((e: unknown) => {
        console.error(`[agetor] ${source.harness} subagent ${what} failed for run ${runId}:`, e);
      });
  return {
    started(info) {
      const id = subagentIdFor(info.toolCallId);
      return queued(
        "start",
        async (): Promise<Subagent | null> => {
          // A replayed `started` (reattach) finds the row already there — keep
          // its status/timing and don't announce it a second time.
          if (await subagents.get(id)) return null;
          const sub: Subagent = {
            id,
            taskId,
            runId,
            // No source file of its own: whatever events it has are persisted
            // by this sink, so `sourcePath` stays empty (which also keeps
            // `subagentActivityWithin` from stat'ing a log for it).
            parentKind: source.parentKind,
            agentType: info.agentType ?? info.name ?? null,
            description: info.description || info.name || null,
            spawnDepth: 1,
            sourcePath: "",
            toolUseId: info.toolCallId,
            status: "running",
            startedAt: Date.now(),
            endedAt: null,
          };
          await subagents.insertIfAbsent(sub);
          return sub;
        },
        (sub) => {
          if (sub) emitLifecycle(sub, "started");
        },
      );
    },
    event(parentToolCallId, stream, data, lineUuid) {
      const id = subagentIdFor(parentToolCallId);
      // Sends nothing for a replayed line (dedup hit).
      return saveAndEmit({ runId, taskId, stream, data, lineUuid, subagentId: id }).then(() => undefined, (e: unknown) => {
        // The run row cascade-deleted under a live tail: cost one event, not
        // the rest of the batch.
        console.error(`[agetor] failed to persist ${source.harness} subagent event for ${id}:`, e);
      });
    },
    settled(toolCallId, status) {
      const id = subagentIdFor(toolCallId);
      return queued(
        "settle",
        async (): Promise<Subagent | null> => {
          const row = await subagents.get(id);
          if (!row || row.status !== "running") return null;
          const endedAt = Date.now();
          await subagents.setStatus(id, status, endedAt);
          return { ...row, status, endedAt };
        },
        (row) => {
          if (row) emitLifecycle(row, "finished");
        },
        async (row) => {
          if (row) await maybeReleaseHeldTask(taskId);
        },
      );
    },
    settleAll(status) {
      return queued(
        "settle-all",
        async (): Promise<Subagent[]> => {
          const open = (await subagents.listForTask(taskId)).filter((r) => r.runId === runId && r.status === "running");
          if (open.length === 0) return [];
          const endedAt = Date.now();
          await subagents.settleRunningForRun(runId, status, endedAt);
          return open.map((row) => ({ ...row, status, endedAt }));
        },
        (rows) => {
          for (const row of rows) emitLifecycle(row, "finished");
        },
        async (rows) => {
          if (rows.length > 0) await maybeReleaseHeldTask(taskId);
        },
      );
    },
  };
}

/**
 * Copilot-only: when a run resolves `succeeded`, check whether its LAST
 * `tool_use` event is the synthetic `copilot_plan` the driver emits at the end
 * of a successful Plan-mode turn (docs/plans/github-copilot-harness.md §3.3)
 * and, if so, persist a `pending` `TaskPlan`. The plan's `toolCallId` is the
 * synthetic tool_use's own id (`copilot-plan:<runId>`), which is the key
 * RunPanel's `PlanCard` substitution matches on. Same contract as
 * `detectCursorPlan`: re-reads the task fresh, idempotent by `toolCallId`,
 * never throws.
 */
async function detectCopilotPlan(task: Task, runId: string): Promise<void> {
  if ((await resolveHarness(task.agent))?.kind !== "copilot") return;

  const lastToolUse = await runs.lastToolUseData(runId);
  if (lastToolUse === null) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastToolUse);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const chunk = parsed as Record<string, unknown>;
  if (chunk.name !== COPILOT_PLAN_TOOL_NAME) return;

  const callId = chunk.id;
  if (typeof callId !== "string" || callId.length === 0) return;
  const input = chunk.input;
  if (!input || typeof input !== "object") return;
  const plan = (input as Record<string, unknown>).plan;
  if (typeof plan !== "string" || plan.trim() === "") return;

  // Re-read, transformed and written in one transaction.
  await op("orchestrator.applyPlanChange", [task.id, { kind: "detected", toolCallId: callId, runId, name: null, content: plan, now: Date.now() }]);
}

/**
 * Cursor-only: when a run resolves `succeeded`, check whether its LAST
 * `tool_use` event is `createPlanToolCall` — cursor's "finished after
 * planning" signature (plan §2, confirmed 5/5 on real runs) — and if so,
 * persist a `TaskPlan` record on the task. Kind is resolved the same way
 * `sendInput`'s cursor branch resolves it (`resolveHarness(task.agent)?.kind`)
 * so an aliased harness (multi-account) is still recognized as cursor.
 *
 * Re-reads `tasks.get` rather than trusting the `task` snapshot the caller
 * already has — `attachDoneHandler`'s two call sites for a given task can in
 * principle race a concurrent `plans` write (e.g. a PATCH edit landing
 * between the caller's fetch and this running), and `upsertDetectedPlan` is
 * a pure transform over whatever `plans` array it's given, so reading fresh
 * avoids clobbering that write.
 *
 * Never throws — the caller wraps this in try/catch too (belt-and-braces),
 * but every internal failure mode (malformed JSON, missing/empty plan text,
 * unexpected shapes) already resolves to a silent no-op here, matching plan
 * §7: a detection failure must never break run settlement.
 */
async function detectCursorPlan(task: Task, runId: string): Promise<void> {
  if ((await resolveHarness(task.agent))?.kind !== "cursor") return;

  const lastToolUse = await runs.lastToolUseData(runId);
  if (lastToolUse === null) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastToolUse);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object") return;
  const chunk = parsed as Record<string, unknown>;
  if (chunk.name !== "createPlanToolCall") return;

  const callId = chunk.id;
  if (typeof callId !== "string" || callId.length === 0) return;
  const input = chunk.input;
  if (!input || typeof input !== "object") return;
  const createPlanToolCall = (input as Record<string, unknown>).createPlanToolCall;
  if (!createPlanToolCall || typeof createPlanToolCall !== "object") return;
  const args = (createPlanToolCall as Record<string, unknown>).args;
  if (!args || typeof args !== "object") return;
  const plan = (args as Record<string, unknown>).plan;
  if (typeof plan !== "string" || plan.trim() === "") return;
  const nameRaw = (args as Record<string, unknown>).name;
  const name = typeof nameRaw === "string" ? nameRaw : null;

  // Re-read, transformed and written in one transaction.
  await op("orchestrator.applyPlanChange", [task.id, { kind: "detected", toolCallId: callId, runId, name, content: plan, now: Date.now() }]);
}

/**
 * Wire the per-run `done` promise to its terminal DB / event side-effects.
 * Pulled out so `startTask` and `sendInput` (which also creates run rows for
 * claude-code) can share the lifecycle handling.
 */
/**
 * Refresh a worktree task's last-seen checkout after one of its runs settled
 * (`tasks.setCheckoutBranch`, compare-then-write). Only a readable checkout is
 * recorded — `null` on a detached HEAD — while an unreadable one (dir gone,
 * git failed) leaves the stored value alone. Never throws: it runs
 * fire-and-forget off `attachDoneHandler`.
 */
/** Per-task chain of {@link noteRunSettledCheckout}: off the settle path (a
 *  `git symbolic-ref` per checkout), but one at a time per task, in settle
 *  order, so an older settle's reading never lands after a newer one's. The
 *  note logs its own failures; an entry is dropped once its chain is idle. */
const checkoutNoteTails = new Map<string, Promise<void>>();

function queueRunSettledCheckout(taskId: string): void {
  const prev = checkoutNoteTails.get(taskId) ?? Promise.resolve();
  const tail = prev.then(() => noteRunSettledCheckout(taskId));
  checkoutNoteTails.set(taskId, tail);
  void tail.then(() => {
    if (checkoutNoteTails.get(taskId) === tail) checkoutNoteTails.delete(taskId);
  });
}

async function noteRunSettledCheckout(taskId: string): Promise<void> {
  try {
    const task = await tasks.get(taskId);
    if (!task || task.isolation !== "worktree" || !task.worktreePath) return;
    const repos = task.repositories ?? [];
    if (isMultiRepoTask(task)) {
      // Multi-repository: the scalar worktreePath is the non-git workspace
      // root, so a single read there always failed and every repository's
      // recorded checkout went stale after a turn that switched branches.
      // Refresh each entry compare-then-write (an unreadable child leaves its
      // stored value alone, same contract as the single path).
      for (const repo of repos) {
        if (!repo.worktreePath || !existsSync(repo.worktreePath)) continue;
        const live = await readCheckoutBranch(repo.worktreePath);
        if (live.ok) await tasks.setRepositoryCheckout(taskId, repo.name, live.branch);
      }
      return;
    }
    if (!existsSync(task.worktreePath)) return;
    const live = await readCheckoutBranch(task.worktreePath);
    if (live.ok) await tasks.setCheckoutBranch(taskId, live.branch);
  } catch (err) {
    console.warn(`[agetor] could not record checkout branch for task ${taskId}:`, err);
  }
}

/**
 * Follow-ups typed while a run start / swap holds the task's start claim.
 * `startingTaskIds` blocks a competing run, so the message waits here and is
 * replayed (in order) once the new run settles. Never dropped: a Stop,
 * archive or delete re-stashes it to the task's backlog.
 */
const swapFollowUps = new Map<string, HeldFollowUp[]>();

/**
 * One message held during a start/swap window. `hidden` marks agetor's own
 * clean-retry remainder (review N2: the folded follow-ups that ride after a
 * slash command sent alone); its `text` is the user's own words, wrapped in
 * the hidden continuation only when it is delivered, so a stash puts the
 * plain words back in the tray (a wrapper there would be refused on resend).
 */
interface HeldFollowUp {
  text: string;
  at: number;
  hidden?: boolean;
}

/**
 * A Stop pressed while a swap has failed the old run but not yet spawned the
 * successor. `cancelRun` has no active handle for the old run, so it records
 * the intent here and `spawnSwapContinuation` cancels the successor before it
 * launches.
 */
const swapCancelRequested = new Set<string>();

/**
 * Tasks whose failover settlement currently holds the start claim. A message
 * typed in this window is held (not rejected) and drained on the successor,
 * unlike an ordinary start where the existing "already starting" refusal
 * stands (a non-stack task must not change behavior).
 */
const swapWindowTaskIds = new Set<string>();
/** Tasks whose explicit same-stack account switch is in flight. The switch
 *  copies the conversation onto the new account and then drops the old
 *  session, so a Run or a message that lands mid-copy must not touch the old
 *  account's still-live REPL (its turn would be dropped when the transfer
 *  hands off) and must not mint a fresh session the later handoff then
 *  displaces (review S3). The PATCH route holds this together with the
 *  ordinary `startingTaskIds` start claim so `startTask` refuses and
 *  `sendInput` declines with a clear reason; a follow-up sent after the swap
 *  settles is accepted normally. */
const accountSwitchTaskIds = new Set<string>();
/** Tasks whose account-switch claim is a "Switch to next account" move (idle,
 *  or applied at turn end): a message arriving meanwhile is held and delivered
 *  after the move, not refused. */
const switchNowTaskIds = new Set<string>();
/** A Stop pressed while an account switch was copying the conversation. The
 *  copy finishes; queued and held follow-ups go to the tray. Cleared with the
 *  switch's claim. */
const switchStopRequested = new Set<string>();

/**
 * Claim a task for an explicit same-stack account switch. Returns false when
 * another start/switch already owns the task, in which case the caller must
 * not touch the session. The claim is the ordinary start claim plus the
 * switch marker: `startTask`, the per-kind spawn paths and `isTaskRunLive`
 * all see it, and `sendInput` declines with the switch-specific reason.
 */
export async function claimTaskForAccountSwitch(taskId: string): Promise<boolean> {
  if (startingTaskIds.has(taskId)) return false;
  // A freeze admits no new account move (the next owner's boot decides).
  if (launchesFrozenFlag) return false;
  // A held task's REPL (or a failed turn's) is still hosting background
  // agents: the switch would drop it and abandon them (review N3). The PATCH
  // route refuses with its own 409 first; this keeps every other caller out too.
  if (await backgroundAgentsHoldTask(taskId)) return false;
  // The hold read yielded: check again and claim in one synchronous step, so
  // a start (or another switch) that claimed meanwhile is never shared.
  if (startingTaskIds.has(taskId) || launchesFrozenFlag) return false;
  // A run that registered since the caller's `hasRunning` read (its spawn
  // finished and released its start claim during the awaits above) is live
  // now: switching under it would drop the session mid-turn.
  for (const run of active.values()) if (run.taskId === taskId) return false;
  startingTaskIds.add(taskId);
  accountSwitchTaskIds.add(taskId);
  return true;
}

/** Whether an account switch (a PATCH, a "Switch to next account" move, a
 *  scheduled one being applied, or a boot completion) is copying the task's
 *  conversation right now. */
export function isAccountSwitchUnderway(taskId: string): boolean {
  return accountSwitchTaskIds.has(taskId);
}

/**
 * Whether the account move holding the task's claim is one that settles a
 * scheduled "switch to next account" itself: a "Switch to next account" move
 * (the scheduled one being applied, or one the user started on an idle task),
 * whose end always consumes the request (`moveTaskForSwitchNow`), or the boot
 * completion of such a move. A Cancel then has nothing left to cancel, and the
 * route answers 409 `busy`. Any other claim (a same-stack PATCH, the boot
 * completion of one) may still be refused or fail and leave the request
 * behind, so a Cancel then drops the request as usual.
 */
export async function isScheduledSwitchUnderway(taskId: string): Promise<boolean> {
  if (!accountSwitchTaskIds.has(taskId)) return false;
  if (switchNowTaskIds.has(taskId)) return true;
  const pending = (await tasks.get(taskId))?.harnessState?.pendingSwap;
  return bootSwapClaims.has(taskId) && pending?.manual === true && pending.switchNow != null;
}

/** Release a claim taken by {@link claimTaskForAccountSwitch}. Safe to call
 *  when the switch threw: the claim must never outlive the copy. */
export async function releaseTaskAccountSwitch(taskId: string): Promise<void> {
  accountSwitchTaskIds.delete(taskId);
  switchNowTaskIds.delete(taskId);
  switchStopRequested.delete(taskId);
  await releaseStartingClaim(taskId);
}

/**
 * Persist the intent of a user-initiated same-stack switch BEFORE the task row
 * changes accounts, so a crash between `tasks.update` and the transcript copy
 * is recoverable instead of silently losing continuity (review R15-S3). The
 * automatic swap is protected by its own `pendingSwap`; the manual path had
 * none. Returns false when the task or its stack no longer resolves.
 */
export async function beginManualAccountSwitch(
  taskId: string,
  from: string,
  to: string,
  opts: { switchNow?: "manual" | "scheduled" } = {},
): Promise<boolean> {
  const task = await tasks.get(taskId);
  if (!task) return false;
  const stack = await harnessStacks.getByMember(from);
  if (!stack) return false;
  const position = stack.members.findIndex((m) => m.harnessId === from);
  await updateTaskState(taskId, (state) => ({
    stackId: stack.id,
    position: position < 0 ? 0 : position,
    count: stack.members.length,
    tried: state?.tried ?? [],
    pendingSwap: {
      from,
      to,
      // The type is the limit-reason union; `manual` is what distinguishes
      // this from a provider-limit swap.
      reason: "quota",
      runId: task.runId ?? "",
      startedAt: Date.now(),
      manual: true,
      ...(opts.switchNow ? { switchNow: opts.switchNow } : {}),
    },
    allExhausted: state?.allExhausted ?? null,
    lastMove: state?.lastMove ?? null,
    // A scheduled "switch to next account" stays recorded until the move's
    // final state write consumes it: a move that throws drops it with the
    // error, and one a crash interrupts before the row changed accounts is
    // retried by the boot reconcile instead of being lost.
    ...(state?.scheduledSwitch ? { scheduledSwitch: state.scheduledSwitch } : {}),
  }));
  return true;
}

/** Clear `pendingSwap` only while it still satisfies `matches`: the check and
 *  the write are one atomic step on the state read inside it, so a newer swap
 *  that was persisted meanwhile is never cleared. */
async function clearPendingSwapIf(
  taskId: string,
  matches: (pending: NonNullable<TaskHarnessState["pendingSwap"]>) => boolean,
): Promise<void> {
  await updateTaskState(taskId, (state) => (
    state?.pendingSwap && matches(state.pendingSwap) ? { ...state, pendingSwap: null } : KEEP_TASK_STATE
  ));
}

/** Drop a manual-switch intent that never became a real move (the PATCH was
 *  refused, or its reconcile threw before writing the final state). */
export async function clearManualAccountSwitch(taskId: string): Promise<void> {
  // The check and the clear are one atomic step on the state read inside it.
  await updateTaskState(taskId, (state) => (
    state?.pendingSwap?.manual ? { ...state, pendingSwap: null } : KEEP_TASK_STATE
  ));
}

// ---------------------------------------------------------------------------
// Switch to the next account (docs/plans/harness-stacks-fix-round.md D12)
// ---------------------------------------------------------------------------

/** A "Switch to next account" the task cannot take. Maps to HTTP 409; the
 *  message is `body.error`. */
export class SwitchAccountRefusedError extends Error {
  constructor(readonly body: SwitchAccountRefusal) {
    super(body.error);
    this.name = "SwitchAccountRefusedError";
  }
}

/** "Label: reason; Label: reason" for a status line or a refusal message. */
function memberReasonsText(reasons: readonly HarnessMemberReason[]): string {
  return reasons.map((r) => `${r.label}: ${r.reason}`).join("; ");
}

/** The run a task-level status line should land on. */
async function noteRunIdOf(taskId: string): Promise<string | null> {
  return (await tasks.get(taskId))?.runId ?? (await runs.latestForTask(taskId))?.id ?? null;
}

/** True while a turn, a start/swap claim or a persisted swap owns the task, so
 *  an account move now would race it. */
async function accountSwitchMustWait(task: Task): Promise<boolean> {
  return (
    (task.runId != null && active.has(task.runId))
    || isTurnSettling(task.id)
    || await runs.hasRunning(task.id)
    || startingTaskIds.has(task.id)
    || swapWindowTaskIds.has(task.id)
    || Boolean(task.harnessState?.pendingSwap)
  );
}

/** Drop a scheduled switch and say why on the task's latest run. */
async function dropScheduledSwitch(taskId: string, line: string): Promise<void> {
  let dropped = false;
  await updateTaskState(taskId, (state) => {
    if (!state?.scheduledSwitch) return KEEP_TASK_STATE;
    dropped = true;
    return { ...state, scheduledSwitch: null };
  });
  if (!dropped) return;
  const runId = await noteRunIdOf(taskId);
  if (runId) await saveStatusLineQuietly(runId, taskId, line);
}

/**
 * Move an idle task to `toId` through the same path a same-stack PATCH takes
 * (`reconcileTaskSession` -> `moveTaskToMember`). The caller holds the account
 * switch claim. Never cools the old account and never adds it to `tried`.
 */
async function moveTaskForSwitchNow(taskId: string, toId: string, trigger: "manual" | "scheduled"): Promise<void> {
  const before = await tasks.get(taskId);
  if (!before) return;
  switchNowTaskIds.add(taskId);
  await beginManualAccountSwitch(taskId, before.agent, toId, { switchNow: trigger });
  let threw = false;
  try {
    // Awaited only when a test hook returns a promise: no yield in production.
    const heldByTest = scheduledSwitchTestHooks.afterIntent?.(taskId);
    if (heldByTest) await heldByTest;
    const updated = await tasks.update(taskId, { agent: toId });
    if (!updated) {
      await clearManualAccountSwitch(taskId);
      return;
    }
    await reconcileTaskSession(taskId, before, updated, { switchNow: trigger });
  } catch (err) {
    threw = true;
    await clearManualAccountSwitch(taskId);
    throw err;
  } finally {
    // The final state write clears it; a path that bailed early must not
    // leave a request nobody will honour. A scheduled move that threw keeps
    // it for its caller, which drops it with the error
    // (`applyScheduledSwitch`).
    if (!(threw && trigger === "scheduled") && (await tasks.get(taskId))?.harnessState?.scheduledSwitch) {
      await patchTaskState(taskId, { scheduledSwitch: null });
    }
  }
}

/** Release a switch-now claim, then deliver the messages held during the move
 *  through the ordinary path (or re-stash them when the user pressed Stop). */
/** Tasks whose held messages wait for the turn-end follow-up queues to drain
 *  first (see {@link finishSwitchNow}); {@link drainFollowUpQueues} delivers
 *  them right behind the queue. */
const heldAfterQueueTaskIds = new Set<string>();

/** Deliver (or, when the drain cannot run, stash) the messages
 *  {@link finishSwitchNow} left behind the turn's queued follow-ups. */
async function drainHeldBehindQueue(taskId: string, stash: boolean): Promise<void> {
  if (!heldAfterQueueTaskIds.delete(taskId)) return;
  try {
    if (stash) await stashSwapFollowUps(taskId);
    else await drainSwapFollowUps(taskId);
  } catch (err) {
    console.warn(`[agetor] delivering messages held during the account switch for ${taskId} failed:`, err);
    await stashSwapFollowUps(taskId);
  }
}

/** `behindQueue`: the move ran at a turn end, whose queued follow-ups are
 *  older than the held messages and drain next. The held messages then go out
 *  after them (through the ordinary send, which queues behind a live turn), so
 *  the order stays oldest first. */
async function finishSwitchNow(taskId: string, behindQueue = false): Promise<void> {
  const stopped = switchStopRequested.has(taskId);
  await releaseTaskAccountSwitch(taskId);
  if (behindQueue && !stopped) {
    heldAfterQueueTaskIds.add(taskId);
    return;
  }
  try {
    if (stopped) await stashSwapFollowUps(taskId);
    else await drainSwapFollowUps(taskId);
  } catch (err) {
    console.warn(`[agetor] delivering messages held during the account switch for ${taskId} failed:`, err);
    await stashSwapFollowUps(taskId);
  }
}

/**
 * "Switch to next account" for one task. An idle task moves now to the next
 * usable member; a task with a live turn persists
 * `harnessState.scheduledSwitch` and moves when the turn ends (unless the user
 * pressed Stop). The target is planned up front so a hopeless request is
 * refused immediately, with the per-member reasons.
 *
 * Throws {@link SwitchAccountRefusedError}. The caller checks the task exists.
 */
export async function switchTaskAccountNow(taskId: string): Promise<SwitchAccountResult> {
  // An idle task takes the account-switch claim BEFORE the target is planned
  // (planning reads the database, so it yields): a message arriving meanwhile
  // is then held behind the move, exactly as it is once the move runs, instead
  // of starting a turn that makes this switch refuse as busy. A refusal, or a
  // request that is scheduled behind a live turn instead, gives the claim back
  // (`finishSwitchNow` also delivers what was held).
  //
  // The claim is taken synchronously, before the task row is read, whenever
  // what this process knows allows it (no start or switch claim, no live
  // handle, not frozen); the database half of the idle check (a `running` run
  // row, background agents holding the task) is read right after, and a task
  // that fails it gives the claim back before anything else happens.
  const tentative = !accountSwitchTaskIds.has(taskId)
    && !startingTaskIds.has(taskId)
    && !launchesFrozenFlag
    && ![...active.values()].some((h) => h.taskId === taskId);
  if (tentative) {
    startingTaskIds.add(taskId);
    accountSwitchTaskIds.add(taskId);
    // The switch-now marker rides with the claim from here, so a message that
    // arrives while the target is planned is held (`sendInput`) and a Cancel
    // of a scheduled switch answers busy, as they do once the move itself runs.
    switchNowTaskIds.add(taskId);
  }
  const claimState = { preClaimed: tentative, released: false };
  try {
    const task = await tasks.get(taskId);
    if (!task) throw new Error(`task not found: ${taskId}`);
    if (tentative) {
      const idleAtCall = !((task.runId != null && active.has(task.runId)) || await runs.hasRunning(taskId));
      if (!idleAtCall || await backgroundAgentsHoldTask(taskId)) {
        // Not idle after all: no claim (the request is scheduled behind the
        // live turn, or refused for the agents), and whatever was held in the
        // meantime goes out through the ordinary path.
        claimState.preClaimed = false;
        await finishSwitchNow(taskId);
      }
    }
    return await switchTaskAccountNowClaimed(taskId, task, claimState);
  } finally {
    if (claimState.preClaimed && !claimState.released) await finishSwitchNow(taskId);
  }
}

async function switchTaskAccountNowClaimed(
  taskId: string,
  task: Task,
  claimState: { preClaimed: boolean; released: boolean },
): Promise<SwitchAccountResult> {
  // Not awaited: the login probe can take seconds, and the claim above is held
  // until this switch settles. The `/harnesses` poll keeps the login cache warm
  // in the app; this refresh only helps the next plan, and a cold cache fails
  // open.
  void warmStackLogins(task).catch(() => {});
  const plan = await planManualSwitchTarget(task);
  if (plan.kind === "refused") {
    throw new SwitchAccountRefusedError({
      error: plan.code === "not-in-stack"
        ? "this task's account is not in a stack with a backup account"
        : `no other account in the stack can take this task right now (${memberReasonsText(plan.reasons)})`,
      code: plan.code,
      reasons: plan.reasons,
    });
  }
  if (task.archivedAt != null) {
    throw new SwitchAccountRefusedError({
      error: "this task is archived",
      code: "archived",
    });
  }
  // The same check the PATCH route makes: the switch drops the REPL that hosts
  // the background agents, whether the turn that left them running succeeded
  // or failed.
  if (await backgroundAgentsHoldTask(taskId)) {
    throw new SwitchAccountRefusedError({
      error: "stop the background agents before switching accounts",
      code: "background-agents",
    });
  }
  if (!claimState.preClaimed && accountSwitchTaskIds.has(taskId)) {
    throw new SwitchAccountRefusedError({ error: "switching accounts — try again in a moment", code: "busy" });
  }
  // A claim alone (a start that has not minted its run yet) is not a turn the
  // request can wait for: if that start fails the request would be stranded.
  // A swap, a retry or the boot swap rewrites the task's state wholesale, so a
  // request scheduled inside that window would vanish: refuse it instead.
  const pending = task.harnessState?.pendingSwap;
  if (
    swapWindowTaskIds.has(taskId)
    || bootSwapClaims.has(taskId)
    || (pending != null && !pending.manual)
    || Boolean(task.harnessState?.allExhausted?.inFlight)
  ) {
    throw new SwitchAccountRefusedError({
      error: "an account switch is already in progress — try again when it finishes",
      code: "busy",
    });
  }
  // Only a genuinely live run can be waited for.
  const liveTurn = (task.runId != null && active.has(task.runId)) || await runs.hasRunning(taskId);
  if (launchesFrozenFlag && !liveTurn) {
    throw new SwitchAccountRefusedError({ error: LAUNCHES_FROZEN_REASON, code: "launches-frozen" });
  }
  if (!claimState.preClaimed && !liveTurn && startingTaskIds.has(taskId)) {
    throw new SwitchAccountRefusedError({ error: "task is busy starting a turn — try again in a moment", code: "busy" });
  }
  if (liveTurn) {
    if (!task.harnessState?.scheduledSwitch) {
      const requestedAt = Date.now();
      await updateTaskState(taskId, async (state, current) => {
        const resolved = await harnessStacks.resolveForTask(current);
        const base: TaskHarnessState = state ?? {
          stackId: plan.stack.id,
          position: resolved?.position ?? 0,
          count: plan.stack.members.length,
          tried: [],
          pendingSwap: null,
          allExhausted: null,
          lastMove: null,
        };
        return { ...base, scheduledSwitch: { requestedAt } };
      });
      const runId = await noteRunIdOf(taskId);
      if (runId) await saveStatusLineQuietly(runId, taskId, "switch to the next account scheduled for the end of this turn");
    }
    return { status: "scheduled", task: await tasks.get(taskId) ?? task };
  }
  if (!claimState.preClaimed && !await claimTaskForAccountSwitch(taskId)) {
    throw new SwitchAccountRefusedError({ error: "task is busy starting a turn — try again in a moment", code: "busy" });
  }
  claimState.preClaimed = true;
  try {
    await moveTaskForSwitchNow(taskId, plan.member.harnessId, "manual");
  } finally {
    claimState.released = true;
    await finishSwitchNow(taskId);
  }
  const after = await tasks.get(taskId);
  if (!after || after.agent !== plan.member.harnessId) {
    // `reconcileTaskSession` put the row back: background agents appeared
    // between the check and the claim.
    throw new SwitchAccountRefusedError({ error: "the account switch did not go through — try again", code: "busy" });
  }
  return { status: "switched", task: after };
}

/** Clear a scheduled switch (the user cancelled it). A no-op returning the task
 *  when nothing is scheduled. The caller checks the task exists. */
export async function cancelScheduledAccountSwitch(taskId: string, line = "scheduled account switch cancelled"): Promise<Task> {
  const task = await tasks.get(taskId);
  if (!task) throw new Error(`task not found: ${taskId}`);
  if (!task.harnessState?.scheduledSwitch) return task;
  await dropScheduledSwitch(taskId, line);
  return await tasks.get(taskId) ?? task;
}

/**
 * Perform a scheduled switch now that the task is idle: re-plan the target,
 * drop the request with the member reasons when none is usable, otherwise hold
 * the account-switch claim for the move. Leaves the request persisted when
 * another start already owns the task (its own turn end decides) or launches
 * are frozen (the next owner's boot performs it).
 */
async function applyScheduledSwitch(taskId: string, behindQueue = false): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task?.harnessState?.scheduledSwitch) return;
  if (launchesFrozenFlag) return;
  // Background agents hold the task, or a turn is live: the request stays
  // persisted and is applied when they finish (`maybeReleaseHeldTask`) or the
  // turn ends. `reconcileTaskSession` must never see a live run, or it would
  // take its "start fresh" branch.
  if (await backgroundAgentsHoldTask(taskId) || await runs.hasRunning(taskId)) return;
  // Not awaited, for the reason `switchTaskAccountNowClaimed` gives.
  void warmStackLogins(task).catch(() => {});
  const plan = await planManualSwitchTarget(task);
  if (plan.kind === "refused") {
    await dropScheduledSwitch(
      taskId,
      plan.code === "not-in-stack"
        ? "scheduled account switch dropped: the task is no longer in a stack with a backup account"
        : `scheduled account switch dropped: no other account can take the task (${memberReasonsText(plan.reasons)})`,
    );
    return;
  }
  if (!await claimTaskForAccountSwitch(taskId)) return;
  try {
    await moveTaskForSwitchNow(taskId, plan.member.harnessId, "scheduled");
  } catch (err) {
    console.warn(`[agetor] scheduled account switch for ${taskId} failed:`, err);
    await dropScheduledSwitch(taskId, `scheduled account switch failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await finishSwitchNow(taskId, behindQueue);
  }
}

/**
 * Turn-end hook of the settle paths, called BEFORE the queued follow-ups
 * drain so they run on the new account. A provider limit never reaches here
 * (the swap path moves the task and clears the request itself).
 */
async function settleScheduledSwitchAtTurnEnd(
  taskId: string,
  runId: string,
  status: RunStatus,
  wasCancelled: boolean,
): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task?.harnessState?.scheduledSwitch) return;
  // A newer turn already owns the task: its end decides.
  if (task.runId !== runId) return;
  if (wasCancelled || status === "cancelled") {
    await dropScheduledSwitch(taskId, "scheduled account switch cancelled (stopped)");
    return;
  }
  // Another start holds the task: its run's turn end decides, or, when it ends
  // without a live run, the claim release does (`releaseStartingClaim`).
  if (startingTaskIds.has(taskId)) return;
  if (await backgroundAgentsHoldTask(taskId)) {
    // Dropping the REPL would abandon the background agents: wait for them
    // (`maybeReleaseHeldTask` applies it; a Stop drops it).
    const noteRunId = await noteRunIdOf(taskId);
    if (noteRunId) await saveStatusLineQuietly(noteRunId, taskId, "will switch to the next account once the background agents finish");
    return;
  }
  await applyScheduledSwitch(taskId, true);
}

/**
 * A scheduled switch whose turn already ended but had to wait (for background
 * agents, or for another start's claim): apply it now that the task is idle,
 * the same as at a turn end. `stopped`: the user pressed Stop on the claim
 * that held the task, which drops the request like a Stop on the turn. A
 * request on an archived task is dropped, as at boot. Anything still owning
 * the task (a live turn, a claim, a swap, background agents) keeps it for its
 * own end. Fire-and-forget.
 */
function settleWaitingScheduledSwitch(taskId: string, opts: { stopped?: boolean } = {}): void {
  // Fire-and-forget, as ever: the synchronous prefix (the test hook, the reads)
  // runs before this returns, the harness-state writes follow.
  void settleWaitingScheduledSwitchNow(taskId, opts).catch((err) => {
    console.warn(`[agetor] settling a waiting account switch for ${taskId} failed:`, err);
  });
}

async function settleWaitingScheduledSwitchNow(taskId: string, opts: { stopped?: boolean } = {}): Promise<void> {
  scheduledSwitchTestHooks.waitingSettle?.(taskId);
  const task = await tasks.get(taskId);
  const scheduled = task?.harnessState?.scheduledSwitch;
  if (!task || !scheduled) return;
  if (task.archivedAt != null) {
    await patchTaskState(taskId, { scheduledSwitch: null });
    return;
  }
  // A Stop that landed on the start holding the task: either recorded on the
  // claim with no run to adopt it, or adopted by a run that was cancelled
  // before it registered (no done handler ever settles that run).
  const latest = task.runId ? await runs.get(task.runId) : null;
  if (opts.stopped || (latest?.status === "cancelled" && (latest.endedAt ?? 0) >= scheduled.requestedAt)) {
    await dropScheduledSwitch(taskId, "scheduled account switch cancelled (stopped)");
    return;
  }
  if (launchesFrozenFlag) return;
  if (await accountSwitchMustWait(task) || await backgroundAgentsHoldTask(taskId)) return;
  void applyScheduledSwitch(taskId).catch((err) => {
    console.warn(`[agetor] deferred account switch for ${taskId} failed:`, err);
  });
}

/** A limit settlement that threw supersedes a scheduled switch exactly as one
 *  that moved or blocked the task does (it is consumed there); the throw can
 *  land before that point, and the task is blocked either way. */
function dropScheduledSwitchAfterFailedLimitMove(taskId: string): Promise<void> {
  return dropScheduledSwitch(taskId, "scheduled account switch dropped: the account switch after the limit failed");
}

/**
 * Boot: a scheduled switch whose turn ended during downtime (the run was
 * orphaned) is performed now. A task with a live run keeps it for its own turn
 * end; a pending swap's reconcile owns its state.
 */
async function reconcileScheduledSwitchesAtBoot(): Promise<void> {
  for (const task of await tasks.list()) {
    if (!task.harnessState?.scheduledSwitch) continue;
    if (launchesFrozenFlag) return;
    if (task.archivedAt != null) {
      await patchTaskState(task.id, { scheduledSwitch: null });
      continue;
    }
    // Background agents still running after the restart (the subagent
    // watcher is re-armed at boot) hold the request whether the turn that
    // left them succeeded or failed; their release edge applies it.
    if (await accountSwitchMustWait(task) || await backgroundAgentsHoldTask(task.id)) continue;
    try {
      await applyScheduledSwitch(task.id);
    } catch (err) {
      console.warn(`[agetor] boot scheduled account switch for ${task.id} failed:`, err);
    }
  }
}
/**
 * Test seam: runs synchronously in a done handler right where it pumps the
 * subagent watcher (`pumpWatcherForHoldCheck`), after the run left `active`
 * and its status was written, before the turn-end account switch. A test can
 * settle the last background agent here, exactly as a pump that reads its
 * completion line would.
 */
type TurnSettlePumpHook = (taskId: string, runId: string) => void;
let turnSettlePumpHook: TurnSettlePumpHook | null = null;

/** Test-only: install/clear {@link turnSettlePumpHook}. Returns the previous
 *  hook so a test can restore it. */
export function __setTurnSettlePumpHookForTest(hook: TurnSettlePumpHook | null): TurnSettlePumpHook | null {
  const prev = turnSettlePumpHook;
  turnSettlePumpHook = hook;
  return prev;
}

/**
 * Test seams for the scheduled-switch edges, all no-ops in production:
 * - `afterIntent`: inside a switch-now move, right after the intent
 *   (`pendingSwap`) is persisted and before the row changes accounts. A throw
 *   there is a move that failed after its first write; the state read there is
 *   what a crash would leave. A returned promise holds the move there (with
 *   its claim) until it settles.
 * - `waitingSettle`: at the top of `settleWaitingScheduledSwitch`.
 * - `turnDrain`: in a done handler right after the turn-end switch decision,
 *   before the follow-up drain (inside the settling window).
 */
interface ScheduledSwitchTestHooks {
  afterIntent?: (taskId: string) => void | Promise<void>;
  waitingSettle?: (taskId: string) => void;
  turnDrain?: (taskId: string, runId: string) => void;
}
let scheduledSwitchTestHooks: ScheduledSwitchTestHooks = {};

/** Test-only: install/clear {@link scheduledSwitchTestHooks}. Returns the
 *  previous hooks so a test can restore them. */
export function __setScheduledSwitchHooksForTest(hooks: ScheduledSwitchTestHooks): ScheduledSwitchTestHooks {
  const prev = scheduledSwitchTestHooks;
  scheduledSwitchTestHooks = hooks;
  return prev;
}

/** Tasks whose all-exhausted retry is currently starting a successor. A
 *  duplicate timer callback must not mint a second run. */
const harnessRetriesInFlight = new Set<string>();

/**
 * Test seam for the settlement's user-control windows: `"settle"` runs right
 * after the start claim is taken, before any target is chosen (so it also
 * fires on the no-swap-target passthrough branches), `"after-transfer"` runs
 * after the mirror/transfer awaits and before the spawn decision, and
 * `"before-block"` runs just before the all-exhausted branch writes its
 * blocked column / arms a retry. `"retry-after-warm"` runs right after the
 * all-exhausted retry's login warm-up, before it plans. `"retry-before-commit"` runs inside the
 * all-exhausted retry's `beforeCommit`, after its mirror/transfer and before
 * the move is committed. The hook receives the task and old run id,
 * so a test can Stop or archive at exactly that point.
 */
type HarnessSwapSettlePhase = "settle" | "after-transfer" | "before-block" | "retry-after-warm" | "retry-before-commit";
let harnessSwapSettleHook:
  | ((taskId: string, runId: string, phase: HarnessSwapSettlePhase) => void | Promise<void>)
  | null = null;

/** Test-only: install/clear {@link harnessSwapSettleHook}. Returns the
 *  previous hook so a test can restore it. */
export function __setHarnessSwapSettleHookForTest(
  hook: ((taskId: string, runId: string, phase: HarnessSwapSettlePhase) => void | Promise<void>) | null,
): typeof harnessSwapSettleHook {
  const prev = harnessSwapSettleHook;
  harnessSwapSettleHook = hook;
  return prev;
}

/**
 * Test seam for the instant between "this run hit a provider limit" and "the
 * settlement resolved its swap target". A test can delete the stack here and
 * prove the turn is still recorded failed (M1) rather than succeeding because
 * `resolveForTask` became null.
 */
type HarnessLimitObservedHook = (taskId: string, runId: string) => void | Promise<void>;
let harnessLimitObservedHook: HarnessLimitObservedHook | null = null;

/** Test-only: install/clear {@link harnessLimitObservedHook}. Returns the
 *  previous hook so a test can restore it. */
export function __setHarnessLimitObservedHookForTest(
  hook: HarnessLimitObservedHook | null,
): HarnessLimitObservedHook | null {
  const prev = harnessLimitObservedHook;
  harnessLimitObservedHook = hook;
  return prev;
}

/**
 * Test seam for the instant before a swap/retry successor's run row is
 * minted. Throwing here models an unexpected failure in the successor launch
 * (before any run exists) so a test can prove the auto-retry loop recovers
 * instead of wedging on a persisted `inFlight` marker with no timer
 * (review R8-S2). The hook is deliberately before `spawnSwapContinuation`'s
 * run insert: a throw then cannot strand a `running` row no done handler owns.
 */
type HarnessSwapSpawnHook = (taskId: string, from: string, to: string) => void | Promise<void>;
let harnessSwapSpawnHook: HarnessSwapSpawnHook | null = null;

/** Test-only: install/clear {@link harnessSwapSpawnHook}. Returns the
 *  previous hook so a test can restore it. */
export function __setHarnessSwapSpawnHookForTest(
  hook: HarnessSwapSpawnHook | null,
): HarnessSwapSpawnHook | null {
  const prev = harnessSwapSpawnHook;
  harnessSwapSpawnHook = hook;
  return prev;
}

/**
 * Test seam: observe the exact prompt a swap/retry successor is spawned with,
 * before the run row exists. The clean-retry branch has no transfer and the
 * fake driver does not echo its input, so without this there is nothing a test
 * can assert the successor was asked to redo.
 */
type HarnessSwapPromptHook = (taskId: string, prompt: string) => void;
let harnessSwapPromptHook: HarnessSwapPromptHook | null = null;

/** Test-only: install/clear {@link harnessSwapPromptHook}. Returns the
 *  previous hook so a test can restore it. */
export function __setHarnessSwapPromptHookForTest(
  hook: HarnessSwapPromptHook | null,
): HarnessSwapPromptHook | null {
  const prev = harnessSwapPromptHook;
  harnessSwapPromptHook = hook;
  return prev;
}

function pushSwapFollowUp(taskId: string, text: string, hidden = false): void {
  const q = swapFollowUps.get(taskId) ?? [];
  q.push({ text, at: Date.now(), ...(hidden ? { hidden: true } : {}) });
  swapFollowUps.set(taskId, q);
}

/** Send one held message on `runId` through the normal follow-up path (fold
 *  into a live Claude turn, queue behind a live Codex turn, …). A `hidden`
 *  item goes out as the hidden continuation, which only agetor may send. */
function sendHeldFollowUp(runId: string, item: HeldFollowUp, bypassSwapHold: boolean): Promise<SendInputResult> {
  if (item.hidden) {
    return sendInputWith(
      runId,
      wrapHarnessStackContinuation(neutralizeHarnessStackContinuationTags(item.text)),
      {},
      { allowHiddenContinuation: true, bypassSwapHold },
    );
  }
  return sendInputWith(runId, item.text, {}, { bypassSwapHold });
}

/** Deliver the follow-ups held during a start/swap, one turn at a time. The
 *  settle-time fallback: {@link deliverHeldFollowUpsToSuccessor} normally
 *  hands them to the live successor long before this runs. */
async function drainSwapFollowUps(taskId: string): Promise<void> {
  const q = swapFollowUps.get(taskId);
  if (!q || q.length === 0) return;
  swapFollowUps.delete(taskId);
  for (let i = 0; i < q.length; i++) {
    const item = q[i]!;
    const task = await tasks.get(taskId);
    if (!task?.runId) {
      await stashFollowUpBatch(taskId, q.slice(i).map((rest) => rest.text));
      return;
    }
    const result = await sendHeldFollowUp(task.runId, item, false);
    if (!result.delivered) {
      await stashFollowUpBatch(taskId, q.slice(i).map((rest) => rest.text));
      return;
    }
  }
}

/**
 * Hand the messages held during a swap/retry window to the successor the
 * moment it is registered (review R-S13), in the order they were typed,
 * through the same path a mid-turn message takes: Claude folds them into the
 * live turn, Codex queues them behind it. Waiting for the successor's whole
 * turn to settle inverted their order against a message typed after the
 * window closed, and a crash in that turn lost text the sender was told was
 * delivered.
 *
 * Runs while the window is still open (the caller holds the claim), so a
 * message typed meanwhile is held and delivered by the next iteration rather
 * than racing ahead. Delivery bypasses the hold (`bypassSwapHold`) — sending
 * through `sendInput` would only put it back in the queue. When the successor
 * is no longer live the rest stay queued for the settle-time drain or the
 * window-close stash (the existing fallback); a refused send puts the rest in
 * the backlog tray.
 */
async function deliverHeldFollowUpsToSuccessor(taskId: string, runId: string): Promise<void> {
  for (;;) {
    const q = swapFollowUps.get(taskId);
    if (!q || q.length === 0) {
      swapFollowUps.delete(taskId);
      return;
    }
    // An archive in between must not be undone by a send (`sendInput`
    // un-archives); the window-close stash puts the rest in the tray.
    const current = await tasks.get(taskId);
    if (!active.has(runId) || current?.runId !== runId || current.archivedAt != null || launchesFrozenFlag) return;
    const item = q.shift()!;
    if (q.length === 0) swapFollowUps.delete(taskId);
    const result = await sendHeldFollowUp(runId, item, true);
    if (!result.delivered) {
      // Back at the head, then everything goes to the tray in typed order.
      const rest = swapFollowUps.get(taskId) ?? [];
      swapFollowUps.set(taskId, [item, ...rest]);
      await stashSwapFollowUps(taskId);
      return;
    }
  }
}

/** Re-stash every held follow-up (Stop/archive/delete during the window). */
async function stashSwapFollowUps(taskId: string): Promise<void> {
  const q = swapFollowUps.get(taskId);
  if (!q || q.length === 0) return;
  swapFollowUps.delete(taskId);
  await stashFollowUpBatch(taskId, [...q].reverse().map((item) => item.text));
}

/**
 * A swap/retry window closed without a live successor (blocked — with or
 * without a retry timer —, aborted, or left for the next owner): nothing will
 * drain the held messages, so they go to the backlog tray right away and run
 * as normal messages once the user acts (review M6). Holding them in memory
 * for the hours a retry timer can wait answered `{delivered: true}` for text
 * a restart would silently lose.
 */
async function stashHeldFollowUpsUnlessLive(taskId: string): Promise<void> {
  const runId = (await tasks.get(taskId))?.runId;
  if (runId && active.has(runId)) return;
  await stashSwapFollowUps(taskId);
}

/** Delete the cooldown row a run stored itself, only while it is still the
 *  row it stored (same key and `updatedAt`): a newer overwrite survives. */
async function clearOwnLimitState(own: { harnessId: string; model: string | null; updatedAt: number }): Promise<void> {
  const still = (await harnessStacks.listLimitStates()).some(
    (row) => row.harnessId === own.harnessId && (row.model ?? null) === own.model && row.updatedAt === own.updatedAt,
  );
  if (!still) return;
  if (own.model) await harnessStacks.clearLimitState(own.harnessId, { model: own.model });
  else await harnessStacks.clearLimitState(own.harnessId, { startedAtMs: own.updatedAt });
}

/**
 * A settlement ended WITHOUT a started successor (blocked, aborted, stopped, a
 * failed or cancelled spawn): nothing will drain what the account switch left
 * behind, so all of it goes to the task's backlog tray in typed order — the
 * mid-turn follow-ups Claude never read (when `midTurnRunId` names the limited
 * run), whatever sits in the per-kind turn queues (Codex queues a live-turn
 * follow-up as its own later turn) and the messages held during the swap
 * window. A started successor drains these itself, so it never calls this.
 */
async function stashFollowUpsWithoutSuccessor(taskId: string, statusRunId: string | null, midTurnRunId?: string | null): Promise<void> {
  // `backlog.add` prepends, so the newest group goes in first and the tray
  // reads oldest to newest from the top: held (newest), queued, mid-turn.
  await stashSwapFollowUps(taskId);
  await stashQueuedFollowUps(taskId, statusRunId || null, "no new turn started after the account switch");
  if (midTurnRunId) await stashUndeliveredMidTurnFollowUps(taskId, midTurnRunId);
}

/**
 * The limited run an armed (not yet running) CLEAN retry would replay, or
 * undefined. An `inFlight` retry already started its successor, which carries
 * the follow-ups itself.
 */
async function unrunCleanRetryOf(taskId: string): Promise<string | undefined> {
  const ex = (await tasks.get(taskId))?.harnessState?.allExhausted;
  return ex && !ex.inFlight ? ex.cleanRetryOf : undefined;
}

/**
 * Every user message a clean retry of `retryOfRunId` re-sends, in send order
 * (the first one included): the ORIGINAL run's tagged rows, then whatever the
 * swap-origin runs started after it received after their first row. A second
 * consecutive clean retry replays the first one as ONE hidden wrapper row
 * (original prompt plus follow-ups), so those later runs' first rows are not
 * new messages; the rest is newer and is kept in order without repeating a
 * message. A sequential-turn harness (Codex) replays only the first row.
 */
async function cleanRetryChainParts(taskId: string, retryOfRunId: string): Promise<string[]> {
  const firstOnly = await runHarnessKind(retryOfRunId) !== "claude-code";
  const parts = cleanRetryPartsFromRows(await runs.mainUserRows(retryOfRunId), { firstOnly });
  const original = await runs.get(retryOfRunId);
  if (original && !firstOnly) {
    const later = (await runs
      .listForTask(taskId))
      .filter((r) => r.origin === "harness-swap" && r.startedAt > original.startedAt)
      .sort((a, b) => a.startedAt - b.startedAt);
    for (const run of later) {
      for (const part of cleanRetryPartsFromRows(await runs.mainUserRows(run.id), {}).slice(1)) {
        if (!parts.includes(part)) parts.push(part);
      }
    }
  }
  return parts;
}

/**
 * A clean retry ended without running: put the follow-ups after the original
 * prompt (what its replay would have re-sent) into the backlog tray. Rebuilt
 * from the persisted rows of `retryOfRunId`, so it survives a restart. A
 * sequential-turn harness (Codex) replays only the first row: its follow-ups
 * were queued turns, already stashed when the retry blocked.
 */
async function stashCleanRetryFollowUps(taskId: string, retryOfRunId: string): Promise<void> {
  const chain = await cleanRetryChainParts(taskId, retryOfRunId);
  // Drop the first part only when it is the task prompt (what the replay would
  // have re-sent anyway). A fresh start on another account whose first message
  // was something else keeps every part: none of them is the prompt.
  const prompt = canonicalizeUserText(((await tasks.get(taskId))?.prompt ?? "").replace(/\r\n?/g, "\n")).trim();
  const parts = chain.length > 0 && chain[0] === prompt ? chain.slice(1) : chain;
  if (parts.length === 0) return;
  // `backlog.add` PREPENDS: restash newest first so the tray reads in send order.
  const saved = await stashFollowUpBatch(taskId, [...parts].reverse());
  if (saved === 0) return;
  await saveStatusLineQuietly(
    retryOfRunId,
    taskId,
    `${saved === 1 ? "a message" : `${saved} messages`} sent before the account retry — saved to your backlog, resend from the tray`,
  );
}

/** End an armed clean retry's claim on its follow-ups: clear the marker first
 *  (a stash happens at most once) and stash them. */
async function endCleanRetry(taskId: string, alsoStash?: () => Promise<void>): Promise<void> {
  const retryOf = await unrunCleanRetryOf(taskId);
  if (retryOf) {
    await patchTaskState(taskId, (state) => (
      state.allExhausted ? { allExhausted: { ...state.allExhausted, cleanRetryOf: undefined } } : {}
    ));
  }
  // The retry's follow-ups precede everything queued or held after them, so
  // they are stashed last (the tray prepends).
  if (alsoStash) await alsoStash();
  if (retryOf) await stashCleanRetryFollowUps(taskId, retryOf);
}

/** `planExhausted` for the re-arm paths (a retry that found nothing usable, a
 *  failed retry spawn): when the new state no longer holds an armed clean retry
 *  (the cap was reached, or nothing can reset by itself), the retry ended
 *  without running and its follow-ups go back to the tray. */
async function planExhaustedTracked(
  taskId: string,
  plan: Parameters<typeof planExhausted>[1],
  now = Date.now(),
  opts: Parameters<typeof planExhausted>[3] = {},
): ReturnType<typeof planExhausted> {
  const priorOf = await unrunCleanRetryOf(taskId);
  const persisted = await planExhausted(taskId, plan, now, opts);
  if (priorOf && persisted?.allExhausted?.cleanRetryOf !== priorOf) await stashCleanRetryFollowUps(taskId, priorOf);
  return persisted;
}

/** `prepareTaskHarness` for a user-driven Run/message: a manual prepare resets
 *  `allExhausted`, ending an armed clean retry without running it. */
async function prepareTaskHarnessForUser(
  taskId: string,
  opts: Parameters<typeof prepareTaskHarness>[1],
): ReturnType<typeof prepareTaskHarness> {
  const retryOf = await unrunCleanRetryOf(taskId);
  const result = await prepareTaskHarness(taskId, opts);
  if (retryOf && (await tasks.get(taskId))?.harnessState?.allExhausted?.cleanRetryOf !== retryOf) {
    await stashCleanRetryFollowUps(taskId, retryOf);
  }
  return result;
}

/** The stack a task's history row belongs to, or null (no row is written). */
async function historyStackIdOf(task: Task, accountId: string): Promise<string | null> {
  return (await harnessStacks.getByMember(accountId))?.id ?? (await harnessStacks.resolveForTask(task))?.stack.id ?? task.harnessState?.stackId ?? null;
}

/** One history row for a blocked outcome (no move). Never throws. */
async function recordBlockedHistory(
  taskId: string,
  runId: string | null,
  reason: NonNullable<HarnessSwapEvent["reason"]>,
  signal: HarnessLimitSignal | null,
): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task) return;
  const from = (runId ? (await runs.get(runId))?.agent : null) ?? task.agent;
  try {
    const stackId = await historyStackIdOf(task, from);
    if (!stackId) return;
    await recordHarnessSwapEvent({
      task,
      stackId,
      trigger: "blocked",
      fromHarnessId: from,
      toHarnessId: null,
      reason,
      signal,
      fromRunId: runId || null,
    });
  } catch (err) {
    console.warn(`[agetor] harness swap history write failed for task ${taskId}:`, err);
  }
}

/**
 * Limit signals of successors that hit a provider limit while the task's own
 * swap window / boot swap claim was still held (a held follow-up was being
 * delivered, or the boot reconcile owned the task). The run is left `running`
 * until the claim is released and the settlement re-runs, so its column is
 * decided exactly once and no second successor is minted.
 */
const deferredLimitSettlements = new Map<string, { runId: string; signal: HarnessLimitSignal }>();

/** Re-run a deferred limit settlement. Call right after the claim that
 *  deferred it is released. Fire-and-forget; failures are logged. */
function runDeferredLimitSettlement(taskId: string): void {
  const deferred = deferredLimitSettlements.get(taskId);
  if (!deferred) return;
  deferredLimitSettlements.delete(taskId);
  void settleDeferredLimit(taskId, deferred.runId, deferred.signal).catch((err) => {
    console.warn(`[agetor] deferred limit settlement failed for task ${taskId}:`, err);
  });
}

async function settleDeferredLimit(taskId: string, runId: string, signal: HarnessLimitSignal): Promise<void> {
  // Something else (boot orphaning, a delete) already ended the run.
  if ((await runs.get(runId))?.status !== "running") return;
  const task = await tasks.get(taskId);
  if (task && task.runId === runId) {
    try {
      if (await handleHarnessLimitSettlement({ task, runId, signal }) === "handled") return;
    } catch (err) {
      console.warn(`[agetor] harness swap settlement failed for task ${taskId}:`, err);
      await clearPendingSwapIf(taskId, (pending) => pending.runId === runId);
      swapCancelRequested.delete(taskId);
      await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      await saveStatusLineQuietly(runId, taskId, `switching accounts failed: ${err instanceof Error ? err.message : String(err)}`);
      await dropScheduledSwitchAfterFailedLimitMove(taskId);
      await updateColumn(taskId, runId, "blocked", "harness-swap-failed");
      await recordBlockedHistory(taskId, runId, signal.reason, { ...signal, message: `the account switch failed: ${err instanceof Error ? err.message : String(err)}` });
      await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });
      return;
    }
  }
  // No swap target (or the task moved on): the normal failed settle.
  await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  const current = await tasks.get(taskId);
  const isTerminalRun = !!current && current.runId === runId;
  if (isTerminalRun) await updateColumn(taskId, runId, "ready", undefined, { runId });
  await saveStatusLineQuietly(runId, taskId, "exit:-1");
  if (isTerminalRun) {
    await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now() });
  } else {
    reportDisplacedStepRunSettled(current, taskId, runId, "failed");
  }
  await settleScheduledSwitchAtTurnEnd(taskId, runId, "failed", false);
  await drainFollowUpQueues(taskId, runId, false);
  await settleHarnessStateAndFollowUps(taskId, runId, "failed", false);
}

/**
 * Follow-ups pasted into a Claude REPL while its turn was running, per run.
 * Claude queues such a paste in its input box and only writes it to the
 * session JSONL when it processes it. If the account then hits its limit, the
 * transfer swap copies the transcript WITHOUT that text and drops the REPL, so
 * the message was lost (review S16). The transfer branch reads the ones that
 * never got a JSONL twin and hands them to the successor. In memory only:
 * a swap settles in the same process as the turn it continues.
 */
const midTurnFollowUps = new Map<string, string[]>();

function noteMidTurnFollowUp(runId: string, text: string): void {
  const list = midTurnFollowUps.get(runId) ?? [];
  list.push(text);
  midTurnFollowUps.set(runId, list);
}

/**
 * The mid-turn follow-ups of `runId` that never reached the transcript: a
 * delivered one is paired by claude's JSONL twin row (`twin: true`) with its
 * live echo, an undelivered one has only the echo. Pairing is by multiset per
 * canonical text, as `cleanRetryParts` does: the echoes that are not
 * follow-ups (the run's own prompt) take their twins first, and the twins left
 * over mark the oldest noted follow-ups of that text as delivered, so two
 * identical unread sends are never counted as one delivered pair.
 */
async function undeliveredMidTurnFollowUps(runId: string): Promise<string[]> {
  const noted = midTurnFollowUps.get(runId);
  if (!noted || noted.length === 0) return [];
  const echoes = new Map<string, number>();
  const twins = new Map<string, number>();
  for (const row of await runs.mainUserRows(runId)) {
    const key = composeCleanRetryText([row.data]);
    if (key === null) continue;
    const m = row.twin ? twins : echoes;
    m.set(key, (m.get(key) ?? 0) + 1);
  }
  const notedCounts = new Map<string, number>();
  for (const text of noted) {
    const key = composeCleanRetryText([text]);
    if (key !== null) notedCounts.set(key, (notedCounts.get(key) ?? 0) + 1);
  }
  // Delivered follow-ups per text still to be consumed, oldest first.
  const delivered = new Map<string, number>();
  for (const [key, n] of notedCounts) {
    const otherEchoes = Math.max(0, (echoes.get(key) ?? 0) - n);
    delivered.set(key, Math.min(n, Math.max(0, (twins.get(key) ?? 0) - otherEchoes)));
  }
  const out: string[] = [];
  for (const text of noted) {
    const key = composeCleanRetryText([text]);
    if (key === null) continue;
    const left = delivered.get(key) ?? 0;
    if (left > 0) {
      delivered.set(key, left - 1);
      continue;
    }
    // A hidden clean-retry remainder (N2) carries the user's own words inside
    // the wrapper; hand on (or stash) the words, never the wrapper.
    out.push(isHarnessStackContinuation(text) ? stripHarnessStackContinuation(text) : text);
  }
  return out;
}

/**
 * Put the mid-turn follow-ups of `runId` that Claude never read into the
 * task's backlog tray, then forget them (review R-S12). Called whenever a
 * limit settlement ends without a successor that carries them — a block (all
 * exhausted, transfer failed, the destination vanished), a Stop, a superseded
 * or frozen swap, a successor that never started, a paused REPL dropped on the
 * passthrough branch. Without it the REPL that held them in its input box was
 * dropped and the text was gone although the sender saw it as sent.
 */
async function stashUndeliveredMidTurnFollowUps(taskId: string, runId: string): Promise<void> {
  const texts = await undeliveredMidTurnFollowUps(runId);
  midTurnFollowUps.delete(runId);
  if (texts.length === 0) return;
  // `backlog.add` PREPENDS: restash newest first so the tray reads in send order.
  const saved = await stashFollowUpBatch(taskId, [...texts].reverse());
  if (saved === 0) return;
  await saveStatusLineQuietly(
    runId,
    taskId,
    `${saved === 1 ? "a message claude had not read yet" : `${saved} messages claude had not read yet`} — saved to your backlog, resend from the tray`,
  );
}

/** Why a user text is refused when it would become a hidden prompt. */
export const HIDDEN_CONTINUATION_REFUSAL =
  "this message is exactly the hidden account-switch wrapper (<harness-stack-continuation>…</harness-stack-continuation>), "
  + "which the agent would act on but no transcript shows — remove the tags or rephrase it";

/**
 * True when user-supplied text is exactly the hidden harness-stack
 * continuation wrapper — checked the way every renderer checks it (raw, and
 * after `normalizeDeliveredUserText`). Only agetor's own swap sends may
 * produce that value; a user (or a CLI-token caller) sending it would get an
 * instruction the agent obeys while the transcript shows nothing (review S1).
 * A message that merely mentions the tag stays allowed.
 */
export const isHiddenContinuationUserText: (text: string) => boolean = dbIsHiddenContinuationUserText;

/**
 * The account a task's run should be attributed to for a cooldown/selection.
 * `Task.agent` may already have moved to the backup when the old run settles,
 * so callers pass the run's own `agent`.
 */
async function harnessLineFor(taskId: string, runId: string): Promise<string> {
  return (await runs.get(runId))?.agent ?? taskHarnessId(await tasks.get(taskId) ?? { agent: "" });
}

/**
 * True when the task's account is in a harness stack with at least one
 * backup. A 0/1-member stack is deliberately inert (plan assumption 6): it
 * must behave exactly like a lone account — no failover, no retry loop.
 */
async function harnessFailoverEnabledFor(task: Pick<Task, "id" | "agent" | "harnessState"> | null | undefined): Promise<boolean> {
  if (!task) return false;
  const resolved = await harnessStacks.resolveForTask(task);
  return resolved !== null && resolved.stack.members.length >= 2;
}

/**
 * The limit signal a run's normal (resolved) settle acts on. A Codex turn
 * that exited 0 completed, so whatever its stream carried is not a limit
 * (contract C1, review M1); every other kind keeps its signal, because the
 * Claude drivers resolve a limited turn with code 0 on purpose.
 */
export function limitSignalForSettle(
  kind: AgentKind | null,
  exitCode: number,
  signal: HarnessLimitSignal | null,
): HarnessLimitSignal | null {
  if (!signal) return null;
  if (kind === "codex" && exitCode === 0) return null;
  return signal;
}

/** Test-only: record a mid-turn Claude follow-up exactly as the busy-session
 *  paste path does (see `midTurnFollowUps`). */
export function __noteMidTurnFollowUpForTest(runId: string, text: string): void {
  noteMidTurnFollowUp(runId, text);
}

/** The harness kind of the account a run executed on (not `task.agent`,
 *  which a swap may already have moved). */
async function runHarnessKind(runId: string): Promise<AgentKind | null> {
  const agent = (await runs.get(runId))?.agent;
  return agent ? (await resolveHarness(agent))?.kind ?? null : null;
}

async function harnessLabelOf(harnessId: string): Promise<string> {
  return (await resolveHarness(harnessId))?.label ?? harnessId;
}

function harnessSessionColumnFor(kind: AgentKind): SessionIdColumn | null {
  if (kind === "claude-code") return "claude_session_id";
  if (kind === "codex") return "codex_session_id";
  return null;
}

/**
 * A manual stack move (or a prepare-time move) changed the account behind a
 * persistent CLI session. The old tmux/REPL session belongs to the previous
 * account's config dir; leaving it alive would make the next turn reuse it
 * and silently stay on the limited/unavailable account. Drop it after the
 * transfer so the spawn starts on the new account.
 */
async function dropSessionAfterAccountMove(taskId: string, fromHarnessId: string): Promise<void> {
  const kind = (await resolveHarness(fromHarnessId))?.kind;
  try {
    if (kind === "claude-code") await dropSession(taskId);
    else if (kind === "codex") await dropCodexSession(taskId);
  } catch (err) {
    console.warn(`[agetor] dropping the previous account's session for ${taskId} failed:`, err);
  }
}

/**
 * A Claude pane limit leaves the REPL parked on the notice: no input runs until
 * something continues it. When the settlement cannot swap (the stack was
 * deleted mid-turn, the task was archived, or the stack has no backup) it
 * returns `"passthrough"` and the normal settle owns the turn, so the paused
 * session must be dropped here — otherwise the next message is sent into a
 * REPL still waiting on a limit that nobody will continue.
 *
 * Only `claude-pane` needs this: an API-error or Codex limit ends the turn
 * without leaving a reusable session paused on a notice. A Claude agent host
 * (`claude-sdk`) is bound to the account it started with, so a limit there ends
 * the host before the next account takes the conversation.
 */
async function dropPausedLimitedSession(
  taskId: string,
  runId: string,
  signal: HarnessLimitSignal,
): Promise<void> {
  if (signal.source !== "claude-pane" && signal.source !== "claude-sdk") return;
  const harnessId = (await runs.get(runId))?.agent ?? (await tasks.get(taskId))?.agent ?? "";
  if ((await resolveHarness(harnessId))?.kind !== "claude-code") return;
  try {
    await dropSession(taskId);
  } catch (err) {
    console.warn(`[agetor] dropping the paused limited session for ${taskId} failed:`, err);
  }
  // Whatever sat in the dropped REPL's input box is gone with it (R-S12).
  await stashUndeliveredMidTurnFollowUps(taskId, runId);
}

/**
 * What the limit settlement did with the run. `"handled"` means it owns the
 * whole settle (the done handler must return without touching the run again);
 * `"passthrough"` means there is no swap target at all (a deleted stack, an
 * archived task, or a 0/1-member inert stack), so the NORMAL settle must run
 * its bookkeeping — status/column, checkout note, follow-up drain and the
 * harness-state settle. Forcing `ready` here used to skip all of that and
 * strand queued follow-ups.
 */
type HarnessLimitSettlementOutcome = "handled" | "passthrough";

/**
 * Settle an old run whose account hit a provider limit.
 *
 * This owns EVERYTHING for a stack task: it marks the old run `failed` with
 * `reason: "harness-swap"` (the failure toast is suppressed), keeps the task
 * `running`, optionally mirrors + transfers the conversation, spawns the
 * successor run on the next account, or blocks the task when the train is
 * exhausted. `attachDoneHandler` returns immediately after a `"handled"`
 * outcome. Without a swap target it returns `"passthrough"` so the normal
 * settle runs — the same path a lone account takes.
 */
async function handleHarnessLimitSettlement(args: {
  task: Task;
  runId: string;
  signal: HarnessLimitSignal;
}): Promise<HarnessLimitSettlementOutcome> {
  const { task, runId, signal } = args;
  const taskId = task.id;
  if (bootLimitHold.has(runId)) {
    // A limit the boot replay of an agent host's log found (§3.3): the run settles with the limit recorded, and the
    // account switch waits for `releaseBootLimitSettlements` (right after `markBootReady()`), so no route waits on it.
    deferredLimitSettlements.set(taskId, { runId, signal });
    await saveStatusLineQuietly(runId, taskId, `account limit reached (${limitReasonText(signal.reason)}) — switching once agetor is ready`);
    return "handled";
  }
  if (startingTaskIds.has(taskId)) {
    if (swapWindowTaskIds.has(taskId) || bootSwapClaims.has(taskId)) {
      // The claim is this task's own swap window or boot swap claim: a
      // successor limited while its held follow-ups were still being
      // delivered (or the boot reconcile owns the task). The limit is settled
      // as soon as the claim is released (`runDeferredLimitSettlement`), so
      // the run is never failed with its column undecided and no second
      // successor is minted next to the one this window is finishing.
      deferredLimitSettlements.set(taskId, { runId, signal });
      await saveStatusLineQuietly(runId, taskId, `account limit reached (${limitReasonText(signal.reason)}) — switching once the current switch settles`);
      return "handled";
    }
    // A manual start or an account switch holds the claim: it owns the next
    // turn, so this run takes the normal failed settle (status, column,
    // follow-up drain) like a lone account's limit.
    return "passthrough";
  }
  startingTaskIds.add(taskId);
  swapWindowTaskIds.add(taskId);
  let outcome: HarnessLimitSettlementOutcome = "handled";
  try {
    outcome = await settleHarnessLimitInClaim(task, runId, signal);
    return outcome;
  } finally {
    try {
      swapWindowTaskIds.delete(taskId);
      // A Stop recorded in this window but never consumed (one pressed after
      // the settlement's last check, as the card turns blocked and the
      // countdown arms, or on a path that does not spawn) must not leak into a
      // later, unrelated swap, nor be lost: it is replayed once the claim is
      // released. A successor's limit deferred behind this window consumes
      // the Stop itself.
      const stopLeft = takeLeftoverWindowStop(taskId);
      const stopTarget = stopLeft ? await leftoverStopTarget(taskId) : null;
      await releaseStartingClaim(taskId);
      await replayLeftoverWindowStop(taskId, stopTarget);
      // A passthrough hands the held messages to the normal settle's drain;
      // every handled ending without a live successor stashes them now (M6).
      // Mid-turn follow-ups Claude never read go to the tray too unless the
      // successor carried them (it then already forgot them) — R-S12.
      if (outcome === "handled") {
        await stashHeldFollowUpsUnlessLive(taskId);
        await stashUndeliveredMidTurnFollowUps(taskId, runId);
      }
    } finally {
      runDeferredLimitSettlement(taskId);
    }
  }
}

/** The body of {@link handleHarnessLimitSettlement}, run under its claim. */
async function settleHarnessLimitInClaim(
  task: Task,
  runId: string,
  signal: HarnessLimitSignal,
): Promise<HarnessLimitSettlementOutcome> {
  const taskId = task.id;
  // Test seam for the user-control window: fires for EVERY settlement,
  // including the no-swap-target passthrough branches, so a test can act
  // before any target is chosen. (The `"after-transfer"` / `"before-block"`
  // phases still fire only on the swap path.)
  await harnessSwapSettleHook?.(taskId, runId, "settle");

  const fetched = await tasks.get(taskId);
  if (!fetched) {
    await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
    return "handled";
  }
  const resolved = await harnessStacks.resolveForTask(fetched);
  if (!resolved) {
    // No stack (a lone account, or a stack deleted mid-run): no swap is
    // possible. Say what happened in plain words, then let the normal settle
    // own the run (status/column, checkout note, drained follow-ups). A pane
    // limit parked the REPL, so drop that session first.
    await dropPausedLimitedSession(taskId, runId, signal);
    await saveStatusLineQuietly(runId, taskId, `account limit reached (${limitReasonText(signal.reason)})`);
    return "passthrough";
  }
  if (fetched.archivedAt != null) {
    // The archive already owns the teardown; the normal settle records the
    // visible failure without touching the archived card.
    await dropPausedLimitedSession(taskId, runId, signal);
    await saveStatusLineQuietly(runId, taskId, "account limit reached — task archived, no failover");
    return "passthrough";
  }

  const { stack } = resolved;
  if (stack.members.length < 2) {
    // A 0/1-member stack is inert (plan assumption 6): behave exactly like
    // a lone account — visible failure, no swap and no retry loop. The
    // chunk handler already recorded the account cooldown; the normal
    // settle applies the same column/queue bookkeeping as any failure.
    await dropPausedLimitedSession(taskId, runId, signal);
    await saveStatusLineQuietly(runId, taskId, `account limit reached (${limitReasonText(signal.reason)})`);
    return "passthrough";
  }

  // A Stop that landed between `active.delete` and the pendingSwap write
  // has no active handle and no persisted swap to target, so `cancelRun`
  // records it on the task (`swapCancelRequested`). It must win over the
  // swap about to start. (The `"settle"` test hook already ran at the top of
  // this settlement, before the target checks.)
  if (swapCancelRequested.delete(taskId)) {
    await abortSwapForUserStop(taskId, runId);
    return "handled";
  }
  // The account that actually hit the limit is the run's own agent. A
  // displaced/manual move can make `task.agent` point elsewhere by the time
  // this settle runs; recording the limit against the wrong account would
  // cool the backup and leave the offending one usable.
  const runHarnessId = (await runs.get(runId))?.agent ?? fetched.agent;
  const current = stack.members.some((m) => m.harnessId === runHarnessId)
    ? runHarnessId
    : resolved.current;
  const fromHarness = await resolveHarness(current);
  const fromLabel = fromHarness?.label ?? current;
  const fromKind = fromHarness?.kind ?? null;
  // The limited run was itself an all-exhausted retry attempt (or a swap
  // successor inside one): its attempt count must survive a move to the next
  // member, or alternating accounts whose cooldowns expire reset the cap
  // forever (review M8).
  const priorExhausted = fetched.harnessState?.allExhausted ?? null;
  await recordTried(taskId, current);
  await harnessStacks.setLimitState(current, signal);
  await saveStatusLineQuietly(runId, taskId, `account limit reached: ${signal.reason} — switching`);
  // The turn ended in a provider limit: failover moves (or blocks) the task
  // anyway, so a requested "switch to next account" is consumed here, without
  // a second move.
  if (fetched.harnessState?.scheduledSwitch) await patchTaskState(taskId, { scheduledSwitch: null });

  // The limit notice leaves Claude's REPL paused and the codex turn is over;
  // drop the session either way. Cards for this run can never be answered.
  try {
    cancelPendingForTask(taskId, "harness limit reached");
  } catch (err) {
    console.warn(`[agetor] cancelling cards for ${taskId} failed:`, err);
  }
  try {
    if (fromKind === "claude-code") await dropSession(taskId);
    else if (fromKind === "codex") await dropCodexSession(taskId);
  } catch (err) {
    console.warn(`[agetor] dropping the limited session for ${taskId} failed:`, err);
  }
  const abandoned = await subagents.runningCountForTask(taskId);
  if (abandoned > 0) {
    await orphanRunningSubagents(taskId);
    await saveStatusLineQuietly(
      runId,
      taskId,
      `abandoned ${abandoned} background agent${abandoned === 1 ? "" : "s"} on ${fromLabel}`,
    );
  }

  // Dropping the limited session/abandoning background agents await; a Stop
  // can land in that window too. The session is already gone, so honor the
  // stop here instead of mirroring/spawning onto the backup.
  if (swapCancelRequested.delete(taskId)) {
    await abortSwapForUserStop(taskId, runId);
    return "handled";
  }

  await warmStackLogins(fetched);
  const plan = await planNextMember(await tasks.get(taskId) ?? fetched, { currentId: current });
  if (plan.kind === "next") {
    // A logged-out backup is skipped like an exhausted one; say so on the run.
    for (const line of await loggedOutSkipLines(plan.skipped)) await saveStatusLineQuietly(runId, taskId, line);
    const toHarness = await resolveHarness(plan.member.harnessId);
    if (!toHarness) {
      await blockStackTask(taskId, runId, "harness-swap-failed", "the backup account no longer exists", signal);
      return "handled";
    }
    await executeStackSwap({
      taskId,
      runId,
      task: fetched,
      stack,
      current,
      fromHarness,
      toHarness,
      member: plan.member,
      signal,
      priorExhausted,
    });
    return "handled";
  }

  // A Stop that landed while the mirror/transfer took the train to
  // exhausted must not block the card, arm a retry or spend an attempt.
  await harnessSwapSettleHook?.(taskId, runId, "before-block");
  if (swapCancelRequested.delete(taskId)) {
    await abortSwapForUserStop(taskId, runId);
    return "handled";
  }

  // All exhausted / no usable member: block with a countdown and arm a
  // retry (or leave it manual when nothing can reset by itself).
  // The members' labels in one hop, not one per member.
  const message =
    plan.kind === "all-exhausted"
      ? `every account in this stack is out of quota`
      : await (async () => {
        const labels = await op("orchestrator.resolveHarnesses", [plan.reasons.map((r) => r.harnessId)]);
        return formatStackUnusable(plan.reasons.map((r, i) => ({ ...r, label: labels[i]?.label })));
      })();
  await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  await saveStatusLineQuietly(runId, taskId, message);
  await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-exhausted" });
  await updateColumn(taskId, runId, "blocked", plan.kind === "all-exhausted" ? "harness-exhausted" : "harness-swap-failed");
  // The initial exhaustion does not spend a retry attempt: `attempts`
  // counts retries that actually started, so the promised three-attempt
  // cap is three retry runs, not two. A settlement of a run that was
  // itself a retry (or a swap successor inside one — the marker is carried
  // through the next-member branch) does increment.
  // A first turn on this account with no tool call is replayed by the retry as
  // a clean restart: the run it replays is persisted so a retry that ends
  // without running can still hand the follow-ups after the original prompt
  // back (`allExhausted.cleanRetryOf`).
  const cleanRetry = !(await conversationToPreserve(taskId, runId, current, harnessSessionColumnFor(fromKind ?? "claude-code") ?? "claude_session_id"));
  const persisted = await planExhausted(taskId, plan, Date.now(), {
    startedThisAttempt: priorExhausted != null,
    // Chain to the ORIGINAL run (a retry that limited again): its rows are
    // tagged, while a successor holds the whole request as one wrapper row.
    cleanRetryOf: cleanRetry ? (priorExhausted?.cleanRetryOf ?? runId) : null,
  });
  await recordBlockedHistory(
    taskId,
    runId,
    persisted?.allExhausted?.reason ?? (plan.kind === "all-exhausted" ? signal.reason : "no-usable-member"),
    signal,
  );
  if (persisted?.allExhausted) {
    const ex = persisted.allExhausted;
    // Only claim a scheduled retry when a timer was actually armed. A
    // `no-usable-member` block with no reset to wait for is a manual fix,
    // not a quota retry — the initial status line above already says so.
    const copy = ex.reason === "no-usable-member" && ex.nextAttemptAt <= 0
      ? null
      : formatStackExhausted({
        nextAttemptAt: ex.nextAttemptAt || Date.now(),
        attempts: ex.attempts,
        max: ex.max,
      });
    if (copy) await saveStatusLineQuietly(runId, taskId, copy);
  }
  // Mid-turn follow-ups Claude never read: a clean retry re-sends every
  // user text of this run (they are its persisted bubbles), so it carries
  // them; a transfer retry resumes the copied transcript, which does not
  // hold them, and no retry at all leaves them nowhere. Only the first case
  // may skip the tray (the settlement's `finally` stashes the rest, R-S12).
  const retryArmed = (persisted?.allExhausted?.nextAttemptAt ?? 0) > 0;
  const retryCarriesThem = retryArmed && fromKind === "claude-code" && cleanRetry;
  if (retryCarriesThem) midTurnFollowUps.delete(runId);
  // Messages typed during the swap are put back in the tray now, timer or
  // not: a retry can be hours away and the in-memory hold would die with the
  // process while the sender was told `delivered` (review M6). They then run
  // as normal messages once the user acts. Follow-ups a clean retry replays
  // are covered by `cleanRetryOf` if it never runs.
  await stashFollowUpsWithoutSuccessor(taskId, runId, runId);
  return "handled";
}

/** Plain wording of a limit reason for a status line. */
function limitReasonText(reason: HarnessLimitSignal["reason"]): string {
  if (reason === "rate_limit") return "rate limit";
  if (reason === "insufficient_credits") return "out of credits";
  return "usage limit";
}

/**
 * Settle a swap the user stopped before a successor existed. The limit
 * happened, but the user's Stop is the outcome: the old run is recorded
 * `cancelled` (so a pipeline step settles `cancelled` like any user Stop —
 * review Q5 — instead of reading the `ready` fallback as a failure), the card
 * returns to `ready` with no retry armed and any follow-ups typed during the
 * window are re-stashed.
 */
async function abortSwapForUserStop(taskId: string, runId: string): Promise<void> {
  swapCancelRequested.delete(taskId);
  await runs.update(runId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
  await saveStatusLineQuietly(runId, taskId, "cancelled by user during the account switch");
  await endCleanRetry(taskId, () => stashFollowUpsWithoutSuccessor(taskId, runId));
  await patchTaskState(taskId, { pendingSwap: null, allExhausted: null });
  await dropScheduledSwitch(taskId, "scheduled account switch cancelled (stopped)");
  cancelAutoRetry(taskId);
  await updateColumn(taskId, runId, "ready", undefined, { runId });
  await emitGlobal({ kind: "run-status", taskId, runId, status: "cancelled", ts: Date.now() });
}

/**
 * This process is exiting (`freezeLaunches`) in the middle of a swap: stop
 * before the spawn and leave the persisted `pendingSwap` for the next owner,
 * whose boot reconcile re-runs it (the mirror and the transfer are
 * idempotent). The old run really ended in a limit, so it is recorded failed
 * with the swap reason (no failure toast); the card stays `running`.
 */
async function leaveSwapForNextOwner(taskId: string, runId: string): Promise<void> {
  await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  await saveStatusLineQuietly(runId, taskId, "the account switch will finish after the restart");
  await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });
  await stashFollowUpsWithoutSuccessor(taskId, runId);
}

type AllExhaustedState = NonNullable<TaskHarnessState["allExhausted"]>;

/**
 * Move a limited task to `member` and spawn its successor — the swap half of
 * the settlement, shared with the boot completion of a swap interrupted by a
 * restart (`resumeInterruptedSwap`). The caller holds the task's start claim
 * and the swap window.
 */
async function executeStackSwap(args: {
  taskId: string;
  /** The limited run. */
  runId: string;
  task: Task;
  stack: HarnessStack;
  /** The account that hit the limit (the conversation's source). */
  current: string;
  fromHarness: Harness | null;
  toHarness: Harness;
  member: HarnessStackMember;
  signal: HarnessLimitSignal;
  /** The retry marker the limited run carried, if it was a retry attempt. */
  priorExhausted: AllExhaustedState | null;
  /** Why the swap runs: a live limit, or the boot completion of one. */
  trigger?: "limit" | "boot-resume";
}): Promise<void> {
  const { taskId, runId, task: fetched, stack, current, fromHarness, toHarness, member, signal } = args;
  const fromLabel = fromHarness?.label ?? current;
  const fromKind = fromHarness?.kind ?? null;
  const toLabel = toHarness.label;
  const count = stack.members.length;
  // M8: a retry attempt's count rides along to the successor. No timer and no
  // in-flight marker yet — the successor stamps `inFlight`/`attemptRunId`
  // once its run row exists, and boot skips a marker with neither (the
  // persisted `pendingSwap` owns recovery in this window).
  const carried: AllExhaustedState | null = args.priorExhausted
    ? { ...args.priorExhausted, inFlight: false, nextAttemptAt: 0, attemptRunId: undefined }
    : null;
  const pendingSwap = { from: current, to: toHarness.id, reason: signal.reason, runId, startedAt: Date.now() };
  const swapState = (state: TaskHarnessState | null): TaskHarnessState => ({
    stackId: stack.id,
    position: member.position,
    count,
    tried: state?.tried ?? [current],
    pendingSwap,
    allExhausted: carried,
    lastMove: null,
    // A request scheduled before this state write must survive it; it is
    // consumed by the limit settle (or the successor's turn end), never lost.
    ...(state?.scheduledSwitch ? { scheduledSwitch: state.scheduledSwitch } : {}),
  });

  // Persist the intent before the mirror/transfer awaits (the first
  // crash-sensitive stretch) so boot can finish or visibly block it. The
  // teardown awaits before this are idempotent and already complete.
  await updateTaskState(taskId, swapState);
  if (launchesFrozenFlag) {
    // The process is handing off: do not start a mirror/transfer the exit
    // would cut off. The persisted intent is the next owner's (review S7).
    await leaveSwapForNextOwner(taskId, runId);
    return;
  }

  const column = harnessSessionColumnFor(fromKind ?? "claude-code");
  const preserveConversation = await conversationToPreserve(taskId, runId, current, column ?? "claude_session_id");
  // No recorded session id at all (a clean turn with no transcript yet) is
  // the clean-retry branch — nothing is lost.
  const sessionId = preserveConversation && column ? await findLastSessionIdForHarness(taskId, column, current) : null;
  let abort: "stop" | "superseded" | "frozen" | null = null;
  const moved = await moveTaskToMember({
    taskId,
    stack,
    from: current,
    to: toHarness.id,
    sessionId,
    cwd: fetched.worktreePath ?? fetched.workdir,
    // The mirror/transfer awaits must not resurrect a swap the user ended in
    // the meantime: archive, delete and stack-delete clear `harnessState`, so
    // only our own persisted intent may continue. A Stop recorded in this
    // window aborts before the spawn; a freeze leaves the intent for the next
    // owner.
    beforeCommit: async () => {
      await harnessSwapSettleHook?.(taskId, runId, "after-transfer");
      if (swapCancelRequested.delete(taskId)) {
        abort = "stop";
        return false;
      }
      const after = await tasks.get(taskId);
      if (!after || after.archivedAt != null || after.harnessState?.pendingSwap?.runId !== runId) {
        abort = "superseded";
        return false;
      }
      if (launchesFrozenFlag) {
        abort = "frozen";
        return false;
      }
      return true;
    },
    state: swapState,
  });
  // Best-effort mirror/transfer warnings must not vanish: surface them on the
  // run that started the swap.
  for (const warning of moved.warnings) await saveStatusLineQuietly(runId, taskId, warning);
  if (moved.kind === "transfer-failed") {
    // The account has a recorded conversation, so "no-session" (the file is
    // gone) is not nothing-to-lose: never silently start fresh on the backup.
    await blockStackTask(taskId, runId, "harness-swap-failed", `could not move the conversation to ${toLabel}: ${moved.message}`, signal);
    return;
  }
  if (moved.kind === "aborted") {
    if (abort === "stop") {
      await abortSwapForUserStop(taskId, runId);
      return;
    }
    if (abort === "frozen") {
      await leaveSwapForNextOwner(taskId, runId);
      return;
    }
    await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
    await saveStatusLineQuietly(runId, taskId, "the account switch was cancelled before it started");
    await stashFollowUpsWithoutSuccessor(taskId, runId);
    // The archive/delete may have landed before our own `pendingSwap` write,
    // so this settlement owns clearing it or boot reconcile would later
    // resurrect the swap.
    await patchTaskState(taskId, { pendingSwap: null, allExhausted: null });
    const afterAbort = await tasks.get(taskId);
    if (afterAbort?.runId === runId && afterAbort.archivedAt == null) {
      await updateColumn(taskId, runId, "ready", undefined, { runId, notArchived: true });
    }
    await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });
    return;
  }

  await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  await saveStatusLineQuietly(runId, taskId, `switched from ${fromLabel} to ${toLabel}`);
  await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });

  const cleanRetryParts = cleanRetryPartsFromRows(await runs.mainUserRows(runId), {
    // Codex queues a follow-up typed during a live turn as its own later
    // run; only Claude folds it into this one. Replaying a queued Codex
    // row here would duplicate it.
    firstOnly: fromKind !== "claude-code",
  });
  const cleanRetryText = cleanRetryParts.length > 0 ? cleanRetryParts.join("\n\n") : fetched.prompt;
  const transferredSessionId = moved.transferredSessionId;
  const hasToolUse = preserveConversation && transferredSessionId !== null;
  const spawned = await spawnSwapContinuation({
    taskId,
    task: await tasks.get(taskId) ?? fetched,
    from: current,
    fromLabel,
    to: toHarness.id,
    toLabel,
    oldRunId: runId,
    signal,
    transferredSessionId,
    hasToolUse,
    cleanRetryText,
    cleanRetryParts,
    historyTrigger: args.trigger ?? "limit",
    // Follow-ups Claude never wrote to the copied transcript (review S16).
    undelivered: hasToolUse && fromKind === "claude-code" ? await undeliveredMidTurnFollowUps(runId) : [],
    position: member.position + 1,
    count,
  });
  // A started successor carried this run's unread mid-turn follow-ups (the
  // transfer prompt lists them, a clean retry re-sends every user text), so
  // the settlement must not also stash them (R-S12). Any other outcome leaves
  // them for the settlement's stash.
  if (spawned === "started") midTurnFollowUps.delete(runId);
  if (spawned === "failed" && carried) {
    // The carried retry marker has no retry behind it here (only the
    // all-exhausted handler re-arms after a failed spawn): the blocked card
    // is a manual fix, not "Retrying…" with no timer.
    await endCleanRetry(taskId);
    await patchTaskState(taskId, { allExhausted: null });
    cancelAutoRetry(taskId);
  }
  // Clear only the swap we just completed. A successor that already
  // settled into its own next swap must keep that newer pending state.
  await clearPendingSwapIf(taskId, (pending) => pending.to === toHarness.id && pending.runId === runId);
}

/** True when there is a conversation worth transferring: this run did work (a
 *  tool call), the account already holds a conversation a previous swap copied
 *  onto it, or an earlier turn on this same account recorded a provider
 *  session. None of these may be dropped: a follow-up turn can hit its limit
 *  before its own first tool call, and resending only the last user text on a
 *  fresh session would throw away every earlier turn (R11-M1). Only a task
 *  whose FIRST turn on this account produced no tool call takes the documented
 *  clean retry — the run being settled is excluded from the "prior" check
 *  because its own session id is not a conversation yet. */
async function conversationToPreserve(
  taskId: string,
  runId: string,
  harnessId: string,
  column: SessionIdColumn,
): Promise<boolean> {
  if (await runs.hasToolUse(runId)) return true;
  if (await harnessSessionHandoffs.get(taskId, harnessId, column) !== null) return true;
  return hasPriorSessionForHarness(taskId, column, harnessId, runId);
}

/** Block a stack task after a swap could not complete. */
async function blockStackTask(
  taskId: string,
  runId: string,
  reason: "harness-swap-failed" | "harness-exhausted",
  message: string,
  /** The limit that triggered the move, when one did. A failed move after a
   *  limit is recorded with that limit's reason and source; only a block with
   *  no limit behind it reads `no-usable-member`. */
  limit: HarnessLimitSignal | null = null,
): Promise<void> {
  await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  await saveStatusLineQuietly(runId, taskId, message);
  // The retry this block ends will never run: its follow-ups go back to the
  // tray together with everything queued or held.
  await endCleanRetry(taskId, () => stashFollowUpsWithoutSuccessor(taskId, runId || null));
  // A hard block is a manual intervention: clear the retry marker entirely.
  // Keeping `allExhausted` with `nextAttemptAt: 0` made RunPanel, StackBadge
  // and `agetor show` claim "Retrying…" with no timer armed — the blocked
  // column and this status line are the truth until the user acts.
  await patchTaskState(taskId, { pendingSwap: null, allExhausted: null });
  cancelAutoRetry(taskId);
  // This is a terminal settle for the swap/retry: a Stop recorded during the
  // window must not leak into a later, unrelated swap (the retry path has no
  // `handleHarnessLimitSettlement` finally to clear it).
  swapCancelRequested.delete(taskId);
  if (limit) {
    await recordBlockedHistory(taskId, runId || null, limit.reason, { ...limit, message: `the account switch failed: ${message}` });
  } else {
    await recordBlockedHistory(taskId, runId || null, "no-usable-member", null);
  }
  await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });
  await updateColumn(taskId, runId, "blocked", reason);
}

/** What happened to the successor run a swap tried to start. */
export type SwapSpawnOutcome = "started" | "stopped" | "failed";

/**
 * Spawn the successor run for a swap. Owns the new run row, the visible swap
 * notice (as the run's first `status` event), the global event and the spawn.
 * Never emits an untagged user bubble: the old run's bubble stays, and the
 * hidden continuation prompt is filtered by every renderer.
 *
 * The spawn window is a user-control boundary exactly like `startTaskInner`'s:
 * a Stop recorded against the claim is adopted onto the new run, and a Stop or
 * force-archive that lands while the spawn is still in flight is honoured
 * afterwards. Without that, the Stop was lost (the successor registered and
 * ran) and the task could be left `running` with a run nothing owned.
 */
async function spawnSwapContinuation(args: {
  taskId: string;
  task: Task;
  from: string;
  fromLabel: string;
  to: string;
  toLabel: string;
  oldRunId: string;
  signal: HarnessLimitSignal;
  transferredSessionId: string | null;
  hasToolUse: boolean;
  cleanRetryText: string;
  /** The clean-retry text's separate user messages, in send order
   *  (`cleanRetryParts` over the run's `mainUserRows`); `cleanRetryText` is their join (or the task
   *  prompt when there are none). Lets a leading slash command go out alone
   *  (review N2). */
  cleanRetryParts?: readonly string[];
  position: number;
  count: number;
  /** Best-effort pre-swap warnings (mirror/transfer) to persist as status
   *  lines on the successor so the user sees them, not only the log. */
  notes?: readonly string[];
  /** A retry on the SAME account after its reset: no "Switched to" notice. */
  sameAccount?: boolean;
  /** What caused this move, for the stack's swap history (one row, written
   *  here where both run ids are known). */
  historyTrigger: "limit" | "retry" | "boot-resume";
  /** Transfer branch only: follow-ups typed into the limited turn that never
   *  reached the copied transcript, appended to the hidden prompt. */
  undelivered?: readonly string[];
}): Promise<SwapSpawnOutcome> {
  const { taskId, from, fromLabel, to, toLabel, signal } = args;
  const harness = await resolveHarness(to);
  if (!harness) {
    await blockStackTask(taskId, args.oldRunId, "harness-swap-failed", `${toLabel} no longer exists`, signal);
    return "failed";
  }
  // See `harnessSwapSpawnHook`: before the run row exists, so a throw here is
  // recoverable as "the successor never started".
  await harnessSwapSpawnHook?.(taskId, from, to);
  const kind = harness.kind;
  const resumeSessionId = args.hasToolUse ? args.transferredSessionId : null;
  // A second consecutive clean retry re-sends text that is already the
  // wrapper. Strip before wrapping, or the nested tag stops being recognised
  // as the machine prompt and becomes a visible bubble.
  const retryParts = (args.cleanRetryParts && args.cleanRetryParts.length > 0 ? args.cleanRetryParts : [args.cleanRetryText])
    .map((part) => stripHarnessStackContinuation(part));
  const retryBody = retryParts.join("\n\n");
  // Folded follow-ups that ride after a slash command sent alone (N2).
  let slashRemainder: string | null = null;
  let prompt: string;
  if (args.hasToolUse) {
    prompt = composeHarnessStackContinuationPrompt(args.undelivered ?? []);
  } else if (kind === "claude-code" && retryParts[0]!.trimStart().startsWith("/")) {
    // A slash command must reach the CLI as typed: wrapped in the hidden tag
    // it is plain text Claude never runs (review Q4). It stays a visible
    // bubble; the divider already says "Restarting the request on this
    // account." It goes out ALONE: the follow-ups folded into the limited
    // turn would otherwise become its arguments (review N2). They follow it
    // as a queued hidden continuation — the same wrapping every other clean
    // retry uses — once the successor is live.
    prompt = retryParts[0]!.trimStart();
    const rest = retryParts.slice(1).join("\n\n").trim();
    slashRemainder = rest === "" ? null : rest;
  } else {
    // User text quoting the tag is defused so the value stays exactly one
    // wrapper (review N5), as the transfer branch's prompt does.
    prompt = wrapHarnessStackContinuation(neutralizeHarnessStackContinuationTags(retryBody));
  }
  harnessSwapPromptHook?.(taskId, prompt);
  const newRunId = randomUUID();
  const now = Date.now();
  // One transaction (op `orchestrator.insertRunAndPoint`): the successor run
  // row, the task pointed at it in `running`, and the column it had before.
  const prevColumn = (await op("orchestrator.insertRunAndPoint", [{
    id: newRunId,
    taskId,
    agent: to,
    status: "running",
    startedAt: now,
    endedAt: null,
    exitCode: null,
    tmuxSession: kind === "opencode" ? null : sessionNameFor(taskId),
    // Keeps its pre-stamp (docs/plans/claude-enter-to-confirm-prompts.md T7/P-3):
    // `resumeSessionId` is the destination account's TRANSFERRED session, whose
    // file was copied before this insert, so it names a real session; boot
    // reconcile's reattach key and `lastSessionIdForTask` need it from the start.
    // An id an older build stamped without a file heals in `spawnAgent`
    // (`resolveClaudeResume`: fresh under the same id) and is re-stamped by
    // `onSessionFileReady`.
    claudeSessionId: kind === "claude-code" ? resumeSessionId : null,
    codexSessionId: kind === "codex" ? resumeSessionId : null,
    cursorSessionId: null,
    geminiSessionId: null,
    fxSessionId: null,
    antigravitySessionId: null,
    origin: "harness-swap",
  }])) ?? "running";
  // Stamp the retry marker with the run it belongs to so boot can tell a
  // settled-for-a-non-limit-reason retry (stop retrying) from a crash
  // mid-spawn (re-arm). A user swap has no `allExhausted` marker.
  const retryMarker = (await tasks.get(taskId))?.harnessState?.allExhausted;
  if (retryMarker) {
    await patchTaskState(taskId, (state) => (
      state.allExhausted ? { allExhausted: { ...state.allExhausted, inFlight: true, attemptRunId: newRunId } } : {}
    ));
  }
  // The move committed and its successor run exists: one history row, with both
  // run ids. (`moveTaskToMember` was called without `history` for these moves.)
  {
    const moved = await tasks.get(taskId);
    const stackId = moved ? await historyStackIdOf(moved, to) : null;
    if (moved && stackId) {
      await recordHarnessSwapEvent({
        task: moved,
        stackId,
        trigger: args.historyTrigger,
        fromHarnessId: from,
        toHarnessId: to,
        signal,
        fromRunId: args.oldRunId || null,
        toRunId: newRunId,
        continuation: args.hasToolUse ? "transferred" : "restarted",
      });
    }
  }
  // A Stop recorded against the swap claim before this run existed becomes a
  // run-level pending cancel (`pendingCancelRunIds`), consumed below.
  const stoppedDuringClaim = adoptPendingTaskCancel(taskId, newRunId);
  if (prevColumn !== "running") {
    await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
  }

  /** Settle the freshly minted successor as cancelled: kill what was spawned,
   *  end the retry loop and tell the user why nothing ran. */
  let agentHandle: SpawnedAgent | null = null;
  const settleSuccessorCancelled = async (statusLine: string): Promise<void> => {
    agentHandle?.done.catch(() => {});
    agentHandle?.kill();
    if (kind === "claude-code") await dropSession(taskId);
    else if (kind === "codex") await dropCodexSession(taskId);
    await runs.update(newRunId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
    await saveStatusLineQuietly(newRunId, taskId, statusLine);
    // The successor never ran: the retry's follow-ups and everything queued or
    // held for it go back to the tray.
    await endCleanRetry(taskId, () => stashFollowUpsWithoutSuccessor(taskId, newRunId));
    await patchTaskState(taskId, { pendingSwap: null, allExhausted: null });
    cancelAutoRetry(taskId);
    await updateColumn(taskId, newRunId, "ready", undefined, { runId: newRunId });
    await emitGlobal({ kind: "run-status", taskId, runId: newRunId, status: "cancelled", ts: Date.now() });
  };

  if (stoppedDuringClaim || swapCancelRequested.delete(taskId)) {
    pendingCancelRunIds.delete(newRunId);
    await settleSuccessorCancelled("cancelled by user during the account switch");
    return "stopped";
  }

  const notice: HarnessSwapNotice = {
    from,
    fromLabel,
    to,
    toLabel,
    reason: signal.reason,
    position: args.position,
    count: args.count,
    resetsAtMs: signal.resetAtMs,
    at: now,
    // Never claim a transferred conversation on the clean-retry branch.
    continuation: args.hasToolUse ? "transferred" : "restarted",
  };
  // The visible divider is the new run's FIRST status event, before the
  // spawn, so it is present even if the spawn fails. A same-account retry is
  // not a switch and must not claim one.
  if (args.sameAccount) {
    await saveAndEmit({
      runId: newRunId,
      taskId,
      stream: "status",
      data: `Retrying on ${toLabel} after the quota reset…`,
    });
  } else {
    await saveAndEmit({
      runId: newRunId,
      taskId,
      stream: "status",
      data: `${HARNESS_SWAP_STATUS_PREFIX}${JSON.stringify(notice)}`,
    });
    await emitGlobal({
      kind: "harness-swap",
      taskId,
      from,
      to,
      fromLabel,
      toLabel,
      reason: signal.reason,
      position: args.position,
      count: args.count,
      ts: now,
    });
  }

  const onChunk = makeChunkHandler(newRunId, taskId, kind, args.task.mode);
  // The mirror/transfer warnings the caller carried forward land right after
  // the divider, in the same message stream, so a partially mirrored stack is
  // visible to the user (review R13-M2).
  for (const note of args.notes ?? []) {
    await saveStatusLineQuietly(newRunId, taskId, note);
  }
  if (args.hasToolUse) {
    onChunk("status", `continuing the transferred conversation on ${toLabel}`);
  } else {
    onChunk("status", `retrying the request on ${toLabel}`);
  }
  const cwd = args.task.worktreePath ?? args.task.workdir;
  const { agent } = await spawnAgentOrFail(
    {
      taskId,
      runId: newRunId,
      harness,
      prompt,
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, sessionIdPatchFor(kind, sessionId)),
      opts: {
        mode: args.task.mode,
        model: args.task.model ?? DEFAULT_MODEL[kind],
        effort: args.task.effort,
        speed: args.task.speed,
        maxMode: args.task.maxMode,
        resumeSessionId,
      },
    },
    // The swap owns the successor's visible failure settlement below: its own
    // reason-tagged `run-status` is the only terminal event a consumer may see
    // for a spawn that never started.
    { suppressFailureStatus: true },
  );
  agentHandle = agent;
  if (!agent) {
    pendingCancelRunIds.delete(newRunId);
    // A Stop that landed during the failed spawn still belongs to THIS swap;
    // leaving it in the set would cancel the next, unrelated swap. A firing
    // retry replays it once its window closes.
    if (!harnessRetriesInFlight.has(taskId)) swapCancelRequested.delete(taskId);
    // Keep the retry marker for `fireHarnessAutoRetryInner`: a failed retry
    // spawn spends its attempt and re-arms through `planExhausted` right
    // after this returns. `blockStackTask` (a terminal hard block) and the
    // limit settlement (which has no retry behind it) clear it outright.
    await patchTaskState(taskId, (state) => ({
      pendingSwap: null,
      ...(state.allExhausted ? { allExhausted: { ...state.allExhausted, inFlight: false, nextAttemptAt: 0 } } : {}),
    }));
    await saveStatusLineQuietly(newRunId, taskId, `${toLabel} could not start the turn`);
    await updateColumn(taskId, newRunId, "blocked", "harness-swap-failed");
    await emitGlobal({ kind: "run-status", taskId, runId: newRunId, status: "failed", ts: Date.now(), reason: "harness-swap" });
    // Nothing will run these now, and the successor never registered; put
    // them back in the tray instead of leaving them in memory.
    await stashFollowUpsWithoutSuccessor(taskId, newRunId);
    return "failed";
  }
  const fresh = await tasks.get(taskId);
  // Stop landed while the spawn was in flight: `cancelRun` records it either
  // against the swap (`swapCancelRequested`) or the run/claim
  // (`pendingCancelRunIds`). Both must win over registering the successor.
  // Checked after the read, in the same synchronous step as the registration
  // below, so a Stop recorded during the read is not missed.
  if (swapCancelRequested.delete(taskId) || pendingCancelRunIds.delete(newRunId)) {
    await settleSuccessorCancelled("cancelled by user during the account switch");
    return "stopped";
  }
  if (!fresh || fresh.archivedAt != null || fresh.runId !== newRunId) {
    // A force-archive or delete/replace in this pending window. The run never
    // registers, so no done handler will ever settle it or pull the column
    // back: do both here when it is still the task's current run.
    pendingCancelRunIds.delete(newRunId);
    swapCancelRequested.delete(taskId);
    agent.kill();
    if (kind === "claude-code") await dropSession(taskId);
    else if (kind === "codex") await dropCodexSession(taskId);
    await runs.update(newRunId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
    // A replacement run that is live owns the queues; otherwise nothing will
    // drain what was queued or held for this successor.
    if (!fresh || fresh.archivedAt != null || !fresh.runId || !active.has(fresh.runId)) {
      await stashFollowUpsWithoutSuccessor(taskId, newRunId);
    }
    if (fresh && fresh.runId === newRunId) {
      await saveStatusLineQuietly(
        newRunId,
        taskId,
        fresh.archivedAt != null ? "task archived before the account switch finished" : "the account switch was superseded",
      );
      await updateColumn(taskId, newRunId, "ready", undefined, { runId: newRunId });
      await emitGlobal({ kind: "run-status", taskId, runId: newRunId, status: "cancelled", ts: Date.now() });
    }
    return "stopped";
  }
  registerActiveRun(newRunId, taskId, fresh, agent);
  attachDoneHandler(newRunId, taskId, agent);
  // The folded follow-ups of a slash command sent alone go first: they were
  // typed before anything held during this window (N2).
  if (slashRemainder !== null) {
    swapFollowUps.set(taskId, [{ text: slashRemainder, at: now, hidden: true }, ...(swapFollowUps.get(taskId) ?? [])]);
  }
  // Messages held during the window reach the live successor now, through
  // the ordinary mid-turn path, not when its whole turn settles (R-S13).
  await deliverHeldFollowUpsToSuccessor(taskId, newRunId);
  return "started";
}

function attachDoneHandler(
  runId: string,
  taskId: string,
  // See `registerActiveRun`'s doc: `SpawnedAgent`, not
  // `ReturnType<typeof spawnAgent>` — every caller passes the already-awaited
  // agent handle, never the promise `spawnAgent` itself returns.
  agent: SpawnedAgent,
): void {
  // A run on an agent host reads nothing from its log until it is registered (so every record finds its run).
  beginSdkAgent(agent);
  // The settle chain is per run (one `done` per agent) and ordered; its own
  // failures are logged at the end of the chain, never left unhandled.
  void agent.done
    // Async: `drainCodexQueue`/`drainCursorQueue`/`drainGeminiQueue`/
    // `drainFxQueue` below now await their own spawn (wave 1's async
    // `spawnAgentOrFail`). This callback is never itself awaited by anything
    // (attachDoneHandler returns void; the `.then()`/`.catch()` chain is
    // fire-and-forget from every caller's perspective, same as before), so
    // making it `async` only changes how ITS OWN internal steps are
    // sequenced — still strictly sequential, matching the pre-wave-1
    // back-to-back synchronous calls exactly. A throw here still flows into
    // the `.catch()` below exactly as a synchronous throw always did.
    .then(async (code) => {
      const handle = active.get(runId);
      await settleChunkWork(handle);
      const wasCancelled = handle?.cancelled ?? false;
      const wasApiError = handle?.apiError ?? false;
      const wasSessionDied = handle?.sessionDied ?? false;
      const wasUnknownCommand = handle?.unknownCommand ?? false;
      // Out of `active` as soon as `done` resolved (the run is no longer live
      // for any busy check), exactly as before the database moved threads.
      active.delete(runId);
      settlingTurnRuns.set(runId, taskId);
      followUpDrainPendingRuns.add(runId);
      // Every chunk the driver delivered is saved and its follow-up (a
      // `blocked` flip, the unread watermark) has landed before this settle
      // reads the run's state or writes its final status.
      await runChunksSettled(runId);
      await flushPendingAssistantNote(taskId, { cleanup: true });
      pendingClaudePlanCache.delete(taskId);
      clearStalled(taskId);
      invalidateHeldProbe(taskId);
      if (declinedContinuationRuns.delete(runId)) {
        // A continuation whose task was gone or archived when its row was
        // due: no row was written, so there is nothing to settle.
        return;
      }
      // First thing, so nothing below can leave a settled server turn counted as busy.
      const wasOpencodeServerRun = await forgetOpencodeServerTurn(runId);
      // Nothing can arrive for a run that's no longer running — drop its
      // sent-files scratch space (plan §3 decision 4) so it can't leak.
      pendingSentFilesByRun.delete(runId);

      // Harness-stack limit: the swap settlement owns the old run. A lone
      // account settles normally below (the chunk handler already recorded the
      // account cooldown, which a later stack will read). A settlement with no
      // swap target returns "passthrough": the normal settle below still runs,
      // so queued follow-ups and the checkout note are never skipped.
      //
      // A Codex turn that COMPLETED (exit 0) is never a limit, whatever its
      // stream mentioned (contract C1): the driver signals only a terminal
      // turn failure, and a retried 429 inside a successful turn must not
      // fail the run or swap the task (review M1). The cooldown the chunk
      // handler may have recorded is cleared by the successful settle below.
      const limitSignal = limitSignalForSettle(await runHarnessKind(runId), code, handle?.limitHit ?? null);
      if (handle?.limitHit && !limitSignal && handle.limitRecorded) {
        // The turn completed, so the signal its own chunk handler recorded was
        // not a limit (a retried 429 inside a successful turn): take back that
        // exact row, never one another task wrote or overwrote meanwhile.
        await clearOwnLimitState(handle.limitRecorded);
      }
      let limitFailed = false;
      if (limitSignal && !wasCancelled) {
        // Test seam: a limit observed on the current run, before any swap
        // target is resolved. Lets a test delete the stack at exactly this
        // point (M1: a deleted stack must still fail the run).
        await harnessLimitObservedHook?.(taskId, runId);
        const limitTask = await tasks.get(taskId);
        // Only the task's CURRENT run may fail over. A displaced run that
        // settles late has already been replaced; swapping the task from its
        // stale account would abandon the live conversation.
        if (limitTask && limitTask.runId === runId) {
          // Always let the settlement decide: it owns the no-stack (deleted
          // mid-turn), archived and 0/1-member "passthrough" branches too.
          // Gating this on `resolveForTask` used to record a deleted-stack
          // limit as a clean success.
          try {
            const outcome = await handleHarnessLimitSettlement({ task: limitTask, runId, signal: limitSignal });
            if (outcome === "handled") return;
            limitFailed = true;
          } catch (err) {
            console.warn(`[agetor] harness swap settlement failed for task ${taskId}:`, err);
            const message = err instanceof Error ? err.message : String(err);
            // Drop the persisted swap intent on a hard failure so a later Stop
            // cannot be attributed to this already-dead swap.
            await clearPendingSwapIf(taskId, (pending) => pending.runId === runId);
            swapCancelRequested.delete(taskId);
            await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
            await saveStatusLineQuietly(runId, taskId, `switching accounts failed: ${message}`);
            await dropScheduledSwitchAfterFailedLimitMove(taskId);
            await updateColumn(taskId, runId, "blocked", "harness-swap-failed");
            await recordBlockedHistory(taskId, runId, limitSignal.reason, { ...limitSignal, message: `the account switch failed: ${message}` });
            await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });
            return;
          }
        } else {
          // A displaced run that hit a limit is still a failed turn — its
          // exit code is 0 because the driver resolved the pause "cleanly".
          // Never swap from it (the task moved on) and never call it a
          // success.
          limitFailed = true;
        }
      }

      // API error / session-death / unknown-command override the exit-code
      // mapping: the driver resolves the turn with code 0 (a clean end_turn
      // was staged), but the run really failed — record it as such so the
      // badge and history are honest. A limit that did not produce a swap is
      // a failure too, even when the driver resolved the turn "cleanly".
      const newStatus: RunStatus = wasCancelled
        ? "cancelled"
        : limitFailed ? "failed"
        : (wasApiError || wasSessionDied || wasUnknownCommand) ? "failed"
        : code === 0 ? "succeeded" : "failed";
      await runs.update(runId, { status: newStatus, endedAt: Date.now(), exitCode: code });
      /** Whether the card is held in `running` by the work an agent host still runs (set below, read by the `run-status` emit). */
      let heldOnHost = false;
      // Run settle is a last-seen-checkout refresh point for every harness
      // kind (the agent may have switched branches during the turn).
      // Fire-and-forget: one `git symbolic-ref`, never on the settle path.
      queueRunSettledCheckout(taskId);
      // Only flip the task's column when the run that just resolved is
      // still the latest one. If the user pipelined a follow-up while
      // this run was in flight, `task.runId` already points at the
      // queued run — leave the task in `running` so the UI doesn't
      // briefly bounce to `review`/`ready` between turns. The global
      // run-status emit is gated on the same condition so the toast
      // hook doesn't fire "succeeded" mid-conversation for a turn the
      // user has already moved past.
      const task = await tasks.get(taskId);
      // Cursor plan detection: runs whenever THIS run resolved `succeeded`,
      // not gated on `isTerminalRun` — a folded/superseded run's tool_use
      // history is just as real, and `upsertDetectedPlan`'s supersede
      // transition already handles a newer plan landing while an older one
      // is still pending. Wrapped so a detection bug can never break run
      // settlement (plan §7 blast radius).
      if (newStatus === "succeeded" && task) {
        try {
          await detectCursorPlan(task, runId);
          await detectCopilotPlan(task, runId);
        } catch {
          // Never let plan detection break run settlement.
        }
      }
      const isTerminalRun = !!task && task.runId === runId;
      if (isTerminalRun) {
        // A clean success with background agents still in flight is HELD in
        // `running` rather than advanced to `review` — the run finished but the
        // task's work hasn't. `runs.update(..., "succeeded")` already landed
        // above, so the concurrent-settle path (`maybeReleaseHeldTask`) reads
        // the correct terminal status; whichever of the two fires last wins and
        // both interleavings converge on the right column, so no lock is needed.
        // Give the subagent watcher one synchronous cycle before asking it
        // whether anything is still running. The rows that answer that
        // question are created by the watcher's own poll, and a task that has
        // not discovered a background agent yet polls on the SLOW/DEEP_IDLE
        // tier (4-10s) — while this runs ~END_TURN_IDLE_FIRE_MS after the
        // turn's end_turn. So an agent (or a `/workflow`) launched in the
        // closing moments of a turn is usually NOT in the DB yet at this
        // point, and the card would flip to `review` only to be dragged back
        // by `pullBackParkedTask` a few seconds later — a visible bounce and a
        // misleading breadcrumb. Pumping here reads the launch line that is
        // already on disk and makes the hold decision deterministic.
        try {
          turnSettlePumpHook?.(taskId, runId);
          await pumpWatcherForHoldCheck(taskId);
        } catch {
          // Belt-and-braces: the callee already swallows its own errors, but a
          // watcher problem must never derail run settlement.
        }
        // A task on an agent host answers from the host's own task list and wake-ups (P21, §7.8): no transcript row and no
        // clock has a say, so a command moved to the background after two minutes holds the card for as long as it runs.
        const hostHold = sdkDriverEnabled() ? sdkHoldOf(taskId) : null;
        const hostHolding = hostHold !== null && (hostHold.known ? hostHold.holding : true);
        const cleanSuccess = newStatus === "succeeded" && !wasCancelled && !wasApiError && !wasSessionDied && !wasUnknownCommand;
        heldOnHost = cleanSuccess && hostHolding;
        const holdForSubagents = cleanSuccess && (hostHold !== null ? hostHolding : await subagents.hasRunning(taskId));
        if (holdForSubagents) {
          const runningCount = hostHold !== null ? hostHold.count : await subagents.runningCountForTask(taskId);
          await saveStatusLineQuietly(
            runId,
            taskId,
            `background agents still running (${runningCount}) — holding in running`,
          );
        } else {
          // Cancellation wins over api-error here, matching the newStatus
          // resolution above — a user-cancelled run shouldn't land in
          // `blocked` just because it had previously hit an API error.
          const nextColumn: ColumnId = wasCancelled
            ? "ready"
            : (wasApiError || wasSessionDied || wasUnknownCommand) ? "blocked"
            : newStatus === "succeeded" ? "review" : "ready";
          // Only while this run is still the task's current one: a follow-up
          // minted during the awaits above owns the column now.
          await updateColumn(taskId, runId, nextColumn, undefined, { runId });
        }
      }
      await saveStatusLineQuietly(runId, taskId, wasCancelled ? `cancelled (exit:${code})` : `exit:${code}`);
      if (isTerminalRun) {
        // `held`: the turn is over but the host's background work goes on, so nothing may say the task is done. The
        // toast and the OS notification skip this event; the end of the work posts the one that counts.
        await emitGlobal({ kind: "run-status", taskId, runId, status: newStatus, ts: Date.now(), ...(heldOnHost ? { reason: "held" as const } : {}) });
      } else {
        reportDisplacedStepRunSettled(task, taskId, runId, newStatus);
      }
      // fx-only: record/schedule an auto-resume for a fresh resumable pause,
      // or clear a stale row — must run BEFORE drainFxQueue (plan §3 T2 item
      // 4), since a queued follow-up's own spawn is what actually clears the
      // row once it drains, and `recordFxPause` needs to see the queue as it
      // stands right now to decide whether to skip scheduling.
      await noteFxRunSettled(task, runId, newStatus);
      await noteAntigravityRunSettled(taskId, runId);
      // A requested "switch to next account" runs BEFORE the queued follow-ups
      // drain, so they start on the new account.
      await settleScheduledSwitchAtTurnEnd(taskId, runId, newStatus, wasCancelled);
      scheduledSwitchTestHooks.turnDrain?.(taskId, runId);
      await drainFollowUpQueues(taskId, runId, wasCancelled);
      followUpDrainPendingRuns.delete(runId);
      await settleHarnessStateAndFollowUps(taskId, runId, newStatus, wasCancelled);
      if (wasOpencodeServerRun) retryDeferredOpencodeWake(taskId);
    })
    .catch(async (err) => {
      const handle = active.get(runId);
      await settleChunkWork(handle);
      const wasCancelled = handle?.cancelled ?? false;
      const wasSessionDied = handle?.sessionDied ?? false;
      const wasUnknownCommand = handle?.unknownCommand ?? false;
      active.delete(runId);
      settlingTurnRuns.set(runId, taskId);
      followUpDrainPendingRuns.add(runId);
      await runChunksSettled(runId);
      await flushPendingAssistantNote(taskId, { cleanup: true });
      pendingClaudePlanCache.delete(taskId);
      clearStalled(taskId);
      invalidateHeldProbe(taskId);
      if (declinedContinuationRuns.delete(runId)) return;
      const wasOpencodeServerRun = await forgetOpencodeServerTurn(runId);
      pendingSentFilesByRun.delete(runId);
      // A driver that rejects after emitting a limit signal still has a stack
      // settlement to run (e.g. the CLI exits non-zero on the limit notice).
      const limitSignal = handle?.limitHit ?? null;
      if (limitSignal && !wasCancelled) {
        // Let the settlement resolve the target (or its no-stack/archived/
        // 0-1 member passthrough); a reject is already a failed run.
        await harnessLimitObservedHook?.(taskId, runId);
        const limitTask = await tasks.get(taskId);
        if (limitTask && limitTask.runId === runId) {
          try {
            // `"passthrough"` (no swap target) falls through to the normal
            // reject settle below, which is already `failed`.
            if (await handleHarnessLimitSettlement({ task: limitTask, runId, signal: limitSignal }) === "handled") return;
          } catch (settleErr) {
            console.warn(`[agetor] harness swap settlement failed for task ${taskId}:`, settleErr);
            const message = settleErr instanceof Error ? settleErr.message : String(settleErr);
            // The swap is over (hard failure): drop its persisted intent so a
            // later Stop cannot be mistaken for this swap's cancellation and
            // poison the next one.
            await clearPendingSwapIf(taskId, (pending) => pending.runId === runId);
            swapCancelRequested.delete(taskId);
            await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
            await saveStatusLineQuietly(runId, taskId, `switching accounts failed: ${message}`);
            await dropScheduledSwitchAfterFailedLimitMove(taskId);
            await updateColumn(taskId, runId, "blocked", "harness-swap-failed");
            await recordBlockedHistory(taskId, runId, limitSignal.reason, { ...limitSignal, message: `the account switch failed: ${message}` });
            await emitGlobal({ kind: "run-status", taskId, runId, status: "failed", ts: Date.now(), reason: "harness-swap" });
            return;
          }
        }
      }
      const newStatus: RunStatus = wasCancelled ? "cancelled" : "failed";
      await runs.update(runId, { status: newStatus, endedAt: Date.now(), exitCode: -1 });
      queueRunSettledCheckout(taskId);
      const task = await tasks.get(taskId);
      const isTerminalRun = !!task && task.runId === runId;
      if (isTerminalRun) {
        // A session-death / unknown-command that reaches the reject path (not
        // the case today — both drivers resolve on these — but keep the
        // column consistent with the resolve path if a future refactor ever
        // rejects instead).
        await updateColumn(taskId, runId, (wasSessionDied || wasUnknownCommand) ? "blocked" : "ready", undefined, { runId });
      }
      await saveStatusLineQuietly(
        runId,
        taskId,
        wasCancelled ? "cancelled" : String(err),
        wasCancelled ? "status" : "stderr",
      );
      if (isTerminalRun) {
        await emitGlobal({ kind: "run-status", taskId, runId, status: newStatus, ts: Date.now() });
      } else {
        reportDisplacedStepRunSettled(task, taskId, runId, newStatus);
      }
      // fx-only settlement hook — see the matching call/comment in the
      // `.then` branch above.
      await noteFxRunSettled(task, runId, newStatus);
      await noteAntigravityRunSettled(taskId, runId);
      // A requested "switch to next account" runs BEFORE the queued follow-ups
      // drain, so they start on the new account.
      await settleScheduledSwitchAtTurnEnd(taskId, runId, newStatus, wasCancelled);
      scheduledSwitchTestHooks.turnDrain?.(taskId, runId);
      await drainFollowUpQueues(taskId, runId, wasCancelled);
      followUpDrainPendingRuns.delete(runId);
      await settleHarnessStateAndFollowUps(taskId, runId, newStatus, wasCancelled);
      if (wasOpencodeServerRun) retryDeferredOpencodeWake(taskId);
    })
    .catch((err: unknown) => {
      console.error(`[agetor] settling run ${runId} of task ${taskId} failed:`, err);
    })
    .finally(() => {
      // A settle that returned before its drain (a limit handled by a swap)
      // drains nothing for this run.
      followUpDrainPendingRuns.delete(runId);
      return endTurnSettle(runId, taskId);
    });
}

/**
 * Runs whose done handler has taken them out of `active` but has not drained
 * the task's follow-up queues yet. A message that lands in that window (its
 * check found no live handle) is still queued, and the drain picks it up; once
 * the drain ran, the run's final status is written and the message is routed
 * as for a settled run.
 */
const followUpDrainPendingRuns = new Set<string>();

/**
 * Runs whose done handler is settling (`runId` -> `taskId`): from the moment
 * the run leaves `active` until its whole settle chain (turn-end switch,
 * follow-up drain, harness-state settle) is over. Between those points the
 * task has no live run and no claim, yet the settle path still owns it: a
 * scheduled switch applied from another edge then (the last background agent
 * settling inside `pumpWatcherForHoldCheck`, or during any await of the
 * chain) would take the account-switch claim without `behindQueue`, the
 * turn-end call would fail to claim, and the queue would drain under the held
 * claim with the held messages ahead of the turn's own follow-ups. So
 * {@link accountSwitchMustWait} counts a settling turn, and the turn-end path
 * is the one that applies it.
 */
const settlingTurnRuns = new Map<string, string>();

function isTurnSettling(taskId: string): boolean {
  for (const settling of settlingTurnRuns.values()) if (settling === taskId) return true;
  return false;
}

/** End of a done handler's settle chain: a scheduled switch that became
 *  applicable meanwhile (its background agents finished after the turn end
 *  deferred it) and that every edge skipped while the turn was settling is
 *  applied now. */
async function endTurnSettle(runId: string, taskId: string): Promise<void> {
  settlingTurnRuns.delete(runId);
  if (isTurnSettling(taskId)) return;
  try {
    if ((await tasks.get(taskId))?.harnessState?.scheduledSwitch) settleWaitingScheduledSwitch(taskId);
  } catch (err) {
    console.warn(`[agetor] settling a waiting account switch for ${taskId} failed:`, err);
  }
  if (hasSessionState(taskId)) schedulePostTurnHibernate(taskId);
}

/**
 * Terminal-settle bookkeeping for a stacked task: a successful (or
 * cancelled) turn ends the lap and clears the account cooldown on success;
 * held follow-ups typed during the swap drain once nothing is live.
 */
async function settleHarnessStateAndFollowUps(
  taskId: string,
  runId: string,
  status: RunStatus,
  wasCancelled: boolean,
): Promise<void> {
  const task = await tasks.get(taskId);
  // A successful turn is proof the account is serving again, even when the
  // task is not (or no longer) in a stack. It clears only what was recorded
  // before the turn started (a limit another task recorded while this turn ran
  // is newer evidence), for the account-wide row and the model the turn ran.
  if (status === "succeeded") {
    const run = await runs.get(runId);
    if (run) {
      await harnessStacks.clearLimitState(await harnessLineFor(taskId, runId), {
        startedAtMs: run.startedAt,
        model: await cooldownModelFor({ model: task?.model ?? null }, run.agent),
      });
    }
  }
  // The run is over: its mid-turn follow-up bookkeeping (S16) has no reader.
  midTurnFollowUps.delete(runId);
  if (task?.harnessState) {
    const exhausted = task.harnessState.allExhausted;
    if (status === "succeeded" || wasCancelled) {
      // A clean retry still armed (not running) ends here: hand its
      // follow-ups back before `resetLap` drops the marker.
      await endCleanRetry(taskId);
      // `resetLap` also ends the all-exhausted loop (attempts included).
      await resetLap(taskId);
      cancelAutoRetry(taskId);
    } else if (exhausted?.inFlight) {
      // The retry run itself ended for a reason that is not a provider limit
      // (spawn error, session death, an ordinary failure). Re-arming would
      // loop on the same error, so end the failover loop and leave the normal
      // settle's visible failure in place.
      cancelAutoRetry(taskId);
      await patchTaskState(taskId, { allExhausted: null });
    }
  }
  const current = await tasks.get(taskId);
  if (!current?.runId || !active.has(current.runId)) {
    await drainSwapFollowUps(taskId);
  }
}

/**
 * After a run settles: spawn the next queued codex/cursor/gemini/antigravity/
 * opencode/copilot/fx follow-up, if any (each drain is a no-op for a task of a different
 * kind) — except when the run was stopped on a pipeline step task. Nothing
 * may run on a stopped step's behalf, and a turn the queue started would read
 * as the user resuming the step (a run with no `origin`), silently undoing
 * the Stop the user pressed AFTER typing the message. Those follow-ups go to
 * the step's backlog tray instead ({@link stashQueuedFollowUpsOfStoppedStep}).
 * A Stop on an ordinary task keeps draining, as before.
 */
async function drainFollowUpQueues(
  taskId: string,
  runId: string,
  wasCancelled: boolean,
): Promise<void> {
  if (launchesFrozenFlag) {
    // This process is exiting (`freezeLaunches`): a drained turn would be cut
    // off, and an undrained queue dies with the process — keep the text.
    pendingSteers.delete(runId);
    // The tray prepends: the newer held messages go in first.
    await drainHeldBehindQueue(taskId, true);
    await stashQueuedFollowUps(taskId, runId, "Agetor stopped before it could run");
    return;
  }
  if (wasCancelled && await isPipelineStepTaskId(taskId)) {
    // Dropped steers (fx, antigravity) were re-queued in send order before
    // `done` resolved.
    pendingSteers.delete(runId);
    await drainHeldBehindQueue(taskId, true);
    await stashQueuedFollowUpsOfStoppedStep(taskId, runId);
    return;
  }
  await drainCodexQueue(taskId);
  await drainCursorQueue(taskId);
  await drainGeminiQueue(taskId);
  await drainAntigravityQueue(taskId);
  await drainOpencodeQueue(taskId);
  await drainCopilotQueue(taskId);
  // Every steer this run accepted has now been reported (dropped ones before
  // `done` resolved) or absorbed — forget the bookkeeping.
  pendingSteers.delete(runId);
  await drainFxQueue(taskId);
  // The messages held during a turn-end account move come last: they are newer
  // than everything the turn had queued.
  await drainHeldBehindQueue(taskId, false);
}

async function isPipelineStepTaskId(taskId: string): Promise<boolean> {
  return (await tasks.get(taskId))?.pipelineParentId != null;
}

/**
 * Remove and return every follow-up still queued for `taskId`, oldest first,
 * as the text to put back in the backlog tray. Only one queue is ever
 * non-empty for a task (one harness kind). Codex and Copilot keep the raw
 * pre-`@`-expansion text (see `QueuedCodexLine`, `QueuedCopilotLine`); the
 * other queues only hold the text the turn would have executed.
 */
function takeQueuedFollowUps(taskId: string): string[] {
  const lines = [
    ...(codexTurnQueue.get(taskId) ?? []).map((q) => q.raw),
    ...(cursorTurnQueue.get(taskId) ?? []),
    ...(geminiTurnQueue.get(taskId) ?? []),
    ...(antigravityTurnQueue.get(taskId) ?? []).map((q) => q.line),
    ...(opencodeTurnQueue.get(taskId) ?? []),
    ...(copilotTurnQueue.get(taskId) ?? []).map((q) => q.raw),
    ...(fxTurnQueue.get(taskId) ?? []).map((q) => q.line),
  ];
  codexTurnQueue.delete(taskId);
  cursorTurnQueue.delete(taskId);
  geminiTurnQueue.delete(taskId);
  antigravityTurnQueue.delete(taskId);
  opencodeTurnQueue.delete(taskId);
  copilotTurnQueue.delete(taskId);
  fxTurnQueue.delete(taskId);
  return lines;
}

/**
 * A pipeline step task's run was stopped: move its queued follow-ups (and the
 * steers the cancelled turn dropped, which `requeueDroppedSteer` put back in
 * the queue in send order) into the step's backlog tray, in send order,
 * and say so on the stopped run. Their `user` bubbles were written when they
 * were sent, so nothing is lost; resending one from the tray resumes the
 * step. A task gone or archived meanwhile keeps nothing
 * (`restashPasteWithheldText`), and then no line is written.
 */
async function stashQueuedFollowUpsOfStoppedStep(taskId: string, runId: string): Promise<void> {
  await stashQueuedFollowUps(taskId, runId, "this pipeline step was stopped", "to continue it");
}

/**
 * Move every follow-up queued for `taskId` into its backlog tray, in send
 * order, and say why on `runId` (when given): `<n> queued message(s) not sent
 * — <why>; saved to your backlog, resend from the tray<tail>`. A task gone or
 * archived keeps nothing (`restashPasteWithheldText`), and then no line is
 * written.
 */
async function stashQueuedFollowUps(taskId: string, runId: string | null, why: string, tail = ""): Promise<void> {
  const lines = takeQueuedFollowUps(taskId);
  if (lines.length === 0) return;
  // `backlog.add` PREPENDS, so restash newest first (see `drainCodexQueue`).
  const saved = await stashFollowUpBatch(taskId, [...lines].reverse()) > 0;
  if (!saved || runId === null) return;
  const what = lines.length === 1 ? "queued message not sent" : `${lines.length} queued messages not sent`;
  const data = `${what} — ${why}; saved to your backlog, resend from the tray${tail ? ` ${tail}` : ""}`;
  await saveAndEmit({ runId, taskId, stream: "status", data });
}

/** Every task id with at least one queued follow-up, any harness. */
function tasksWithQueuedFollowUps(): string[] {
  const ids = new Set<string>();
  for (const q of [
    codexTurnQueue,
    cursorTurnQueue,
    geminiTurnQueue,
    antigravityTurnQueue,
    opencodeTurnQueue,
    copilotTurnQueue,
    fxTurnQueue,
  ] as Map<string, unknown[]>[]) {
    for (const [taskId, lines] of q) if (lines.length > 0) ids.add(taskId);
  }
  return [...ids];
}

/**
 * The follow-ups queued behind a turn whose Stop landed before its agent
 * launched (`consumePendingCancel`): `attachDoneHandler` never runs for that
 * run, so they are dropped — or, on a pipeline step task, kept in its backlog
 * tray like any other stopped step's queue
 * ({@link stashQueuedFollowUpsOfStoppedStep}).
 */
async function dropQueuedFollowUpsAfterPendingCancel(taskId: string, runId: string): Promise<void> {
  if (await isPipelineStepTaskId(taskId)) await stashQueuedFollowUpsOfStoppedStep(taskId, runId);
  else takeQueuedFollowUps(taskId);
}

/**
 * What a move to another agent kind resets: the mode, model and effort ids
 * belong to the old kind's option set. The mode is the DESTINATION harness's
 * default (an Antigravity account's follows its sign-in class), and the
 * OpenCode server option goes back to its default too (D-4).
 * `PATCH /tasks/:id` writes these in the same update as `agent`, for every
 * field its body doesn't name.
 */
export function crossKindPickReset(to: Pick<Harness, "kind" | "home" | "env">): Pick<Task, "mode" | "model" | "effort" | "speed" | "maxMode" | "opencodeServer"> {
  return {
    mode: defaultModeForHarness(to),
    model: null,
    effort: null,
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
  };
}

/**
 * Apply inline config edits to a live tmux session where possible — keeps
 * the claude conversation alive (and its accumulated context) across
 * mode/model/effort changes. Called by the PATCH /tasks/:id route after the
 * DB row is updated.
 *
 *   • Agent change (claude ↔ codex ↔ cursor ↔ gemini): kills any claude tmux
 *     session we had for this task. The new agent will spawn fresh on next Run.
 *     EXCEPTION — an explicit switch to another account of the SAME stack:
 *     the provider conversation is copied onto the new account (handoff) and
 *     the old session dropped, so the task continues where it left off. The
 *     switch holds the task's start claim for the whole copy; a Run/message
 *     that lands mid-copy is refused instead of reaching the old REPL or
 *     minting a session the handoff would displace (review S3).
 *   • Same-agent mode / model / effort change on a live claude session: the
 *     permission mode has no slash command, so we call `cycleToMode` which
 *     sends Shift+Tab keystrokes (or `/plan` when the target is plan). Model
 *     is mirrored via claude 2.1.246's `/model` PICKER, confirmed with `s`
 *     (session-only — see `mirrorModelViaPicker` in claude-tmux.ts), never a
 *     typed `/model <id>` (that rewrites the user's global claude default).
 *     Effort is NEVER mirrored into the live session at all — a smoke test on
 *     2.1.246 showed `CLAUDE_CODE_EFFORT_LEVEL` (the env var agetor pins at
 *     spawn) takes precedence over every `/effort` form, so the old
 *     slash-command mirror just desynced the row instead of changing
 *     anything; only a breadcrumb records that the new value takes effect on
 *     the NEXT run (docs/plans/model-effort-local-command-turns.md §10, owner
 *     decisions 1 & 2). The session keeps running with the new posture in
 *     every case.
 *   • Anything else (codex, cursor, gemini; no live session): no-op — the
 *     change just persists for the next spawn.
 */
export function reconcileTaskSession(
  ...args: Parameters<typeof reconcileTaskSessionNow>
): Promise<void> {
  const done = reconcileTaskSessionNow(...args);
  pendingReconciles.add(done);
  const forget = () => { pendingReconciles.delete(done); };
  void done.then(forget, forget);
  return done;
}

/** Reconciles in flight. `PATCH /tasks/:id` answers before its own ends, so a
 *  test that asserts what it left alone waits here. */
const pendingReconciles = new Set<Promise<void>>();

async function reconcilesSettledForTest(): Promise<void> {
  await Promise.allSettled([...pendingReconciles]);
}

async function reconcileTaskSessionNow(
  taskId: string,
  before: Task,
  after: Task,
  /** `switchNow`: this same-stack switch is the "Switch to next account"
   *  action (`manual` = idle request, `scheduled` = applied at turn end), not a
   *  picker/CLI edit: it records `lastMove.reason = "switch-now"` and the
   *  matching history trigger. */
  opts: {
    switchNow?: "manual" | "scheduled";
    /** The caller wrote {@link crossKindPickReset} with the move itself: don't
     *  reset again over a pick it named. */
    picksReset?: boolean;
  } = {},
): Promise<void> {
  const beforeKind = (await resolveHarness(before.agent))?.kind ?? null;
  const afterHarness = await resolveHarness(after.agent);
  const afterKind = afterHarness?.kind ?? null;
  // Treat any harness id change as a session-killing event for claude — the
  // alias's HOME/env block changes, so the on-disk JSONL & login differ. Even
  // same-kind alias swaps (claude-work → claude-personal) need a fresh tmux.
  if (before.agent !== after.agent) {
    // A manual switch BETWEEN accounts of the same stack is a failover by
    // hand: preserve the conversation (handoff) and keep the queued
    // follow-ups. The route refuses this while a run is live, so a live run
    // here means an internal/older caller — fall through to today's behavior.
    const beforeStack = await harnessStacks.getByMember(before.agent);
    const afterStack = await harnessStacks.getByMember(after.agent);
    const sameStack = Boolean(beforeStack && afterStack && beforeStack.id === afterStack.id);
    if (sameStack && await backgroundAgentsHoldTask(taskId)) {
      // The REPL still hosts background agents: the switch would drop it and
      // abandon them mid-work (review N3). The PATCH route refuses this with a
      // 409 before writing; a direct caller that got here anyway is refused
      // too — the row goes back to its account and the session is untouched.
      await tasks.update(taskId, { agent: before.agent });
      await clearManualAccountSwitch(taskId);
      const fromLabel = (await resolveHarness(before.agent))?.label ?? before.agent;
      await saveStatusLineQuietly(
        after.runId ?? before.runId ?? "",
        taskId,
        `account switch refused: background agents are still running on ${fromLabel} — switch once they finish or after Stop`,
      );
      return;
    }
    const sameStackSwitch = sameStack && !await runs.hasRunning(taskId);
    // Hold the start claim + switch marker for the whole switch: the transfer,
    // the successful state write AND the fallback teardown. The route normally
    // takes it before `tasks.update`; a direct caller (tests, an older path)
    // gets it here. If someone else already owns the task we must not touch its
    // live session — leave the switch to that owner.
    let releaseSwitchClaim = false;
    if (sameStackSwitch) {
      const ownsClaim = !accountSwitchTaskIds.has(taskId);
      if (ownsClaim) {
        if (!await claimTaskForAccountSwitch(taskId)) {
          console.warn(`[agetor] deferred account switch for ${taskId}: another start owns the task`);
          return;
        }
        releaseSwitchClaim = true;
      }
    }
    try {
      if (sameStackSwitch) {
        const sameStack = afterStack as NonNullable<typeof afterStack>;
        const beforeKind = (await resolveHarness(before.agent))?.kind;
        const column = beforeKind ? harnessSessionColumnFor(beforeKind) : null;
        const sessionId = column ? await findLastSessionIdForHarness(taskId, column, taskHarnessId(before)) : null;
        const statusRunId = after.runId ?? before.runId ?? "";
        // A manual move inside the stack is a hand-driven failover: record the
        // move even when there is no provider session to copy (a task that
        // never ran on the old account, or a run whose id was never stamped).
        // The boot reconcile already wrote `manual-switch` in that case, so the
        // live path must not silently drop the note (review S2). The PATCH
        // already wrote `agent`; the move mirrors the destination's config
        // (contract C4) and copies the conversation.
        const position = sameStack.members.findIndex((m) => m.harnessId === after.agent);
        // The move clears `allExhausted`: a clean retry that was still armed
        // ends here without running, so its unread follow-ups go to the tray.
        const armedCleanRetry = await unrunCleanRetryOf(taskId);
        const moved = await moveTaskToMember({
          taskId,
          stack: sameStack,
          from: before.agent,
          to: after.agent,
          sessionId,
          cwd: after.worktreePath ?? after.workdir,
          writeAgent: false,
          // One history row per move, recorded by the shared move itself.
          history: { trigger: opts.switchNow ?? "manual", reason: "user" },
          state: () => ({
            stackId: sameStack.id,
            position: position < 0 ? 0 : position,
            count: sameStack.members.length,
            tried: [],
            pendingSwap: null,
            allExhausted: null,
            lastMove: { from: before.agent, to: after.agent, at: Date.now(), reason: opts.switchNow ? "switch-now" : "manual-switch" },
          }),
        });
        for (const warning of moved.warnings) await saveStatusLineQuietly(statusRunId, taskId, warning);
        if (moved.kind === "moved") {
          if (armedCleanRetry) await stashCleanRetryFollowUps(taskId, armedCleanRetry);
          // A Stop pressed while the conversation was copying: the move
          // finished, but nothing queued for the task drains onto the new
          // account (held messages are re-stashed when the claim is released).
          if (switchStopRequested.has(taskId)) {
            await stashQueuedFollowUps(taskId, statusRunId, "stopped during the account switch");
          }
          await dropSessionAfterAccountMove(taskId, before.agent);
          cancelAutoRetry(taskId);
          const toLabel = (await resolveHarness(after.agent))?.label ?? after.agent;
          await saveStatusLineQuietly(statusRunId, taskId, `switched to ${toLabel} — continuing this conversation`);
          return;
        }
        // The account changed but its conversation could not be copied. Fall
        // through to the reset path; never pretend continuity. The source
        // account's files are only read by a transfer, never removed.
        const toLabel = (await resolveHarness(after.agent))?.label ?? after.agent;
        await saveStatusLineQuietly(
          statusRunId,
          taskId,
          `could not move the conversation to ${toLabel} (${moved.kind === "transfer-failed" ? moved.message : "cancelled"}) — starting fresh there`,
        );
        // The account did change (the row was written first), so the move gets
        // its history row; nothing was transferred.
        const rowNow = await tasks.get(taskId);
        if (rowNow && rowNow.agent === after.agent) {
          await recordHarnessSwapEvent({
            task: rowNow,
            stackId: sameStack.id,
            trigger: opts.switchNow ?? "manual",
            fromHarnessId: before.agent,
            toHarnessId: after.agent,
            reason: "user",
            continuation: "restarted",
          });
        }
        // The reset below would delete the queued follow-ups of a
        // switch-now (or stopped) move; they go to the tray instead.
        if (opts.switchNow || switchStopRequested.has(taskId)) {
          await stashQueuedFollowUps(taskId, statusRunId, "the conversation could not be moved to the new account");
        }
      }
      // Any queued codex/cursor/gemini/antigravity/opencode/copilot/fx follow-ups
      // belong to the old agent — drop them so a later drain doesn't spawn
      // them against the new harness. Cleared BEFORE the session teardown
      // below: OpenCode's graceful drop waits up to 5 s, and an in-flight
      // turn settling inside that window would otherwise drain the queue
      // onto the new harness.
      //
      // Failover state ends here, but the copied provider-session files and
      // their handoff rows stay (review M3). After a swap the copy on the
      // backup IS the live conversation (the successor resumed it), so
      // deleting it on an agent switch destroyed the transcript the task
      // returns to when switched back. The handoff row resumes only on the
      // account it was copied onto, so it never steers another account's
      // resume; the files go with task delete, archived-history retention
      // and harness delete.
      const endedCleanRetry = await unrunCleanRetryOf(taskId);
      await clearFailoverState(taskId);
      if (endedCleanRetry) await stashCleanRetryFollowUps(taskId, endedCleanRetry);
      codexTurnQueue.delete(taskId);
      cursorTurnQueue.delete(taskId);
      geminiTurnQueue.delete(taskId);
      antigravityTurnQueue.delete(taskId);
      opencodeTurnQueue.delete(taskId);
      copilotTurnQueue.delete(taskId);
      fxTurnQueue.delete(taskId);
      if (beforeKind === "claude-code") await dropSession(taskId);
      else if (beforeKind === "codex") await dropCodexSession(taskId);
      else if (beforeKind === "cursor") await dropCursorSession(taskId);
      else if (beforeKind === "gemini") await dropGeminiSession(taskId);
      else if (beforeKind === "antigravity") {
        await dropAntigravitySession(taskId);
        // As for copilot below: only this driver settles its subagent rows.
        await orphanRunningSubagents(taskId);
      }
      else if (beforeKind === "opencode") await dropOpencodeTask(taskId, "the task switched harness"); // graceful C-c, then kill (D-10)
      else if (beforeKind === "copilot") {
        await dropCopilotSession(taskId);
        // Copilot subagent rows are settled only by the copilot driver's own
        // sink. A row left `running` (e.g. by a run whose in-turn settleAll
        // never landed) would otherwise hold the card forever under the next
        // harness: the claude watcher skips `copilot_subagent` rows and
        // `subagents.hasRunning` is task-wide.
        await orphanRunningSubagents(taskId);
      }
      else if (beforeKind === "fx") dropFxSession(taskId); // fx has no tmux session — stays sync
      // Same reasoning for a pending fx auto-resume schedule: it belongs to
      // the old fx session, and the new agent (fx or otherwise) has nothing to
      // resume (plan §3 T2 item 8). Harmless no-op when there was none.
      await clearFxRecovery(taskId);
      // Cross-kind switches (e.g. claude-code → codex alias) leave ids the
      // next spawn would reject or pass through verbatim. Same-kind alias
      // swaps keep the picks — those ids stay valid.
      if (afterHarness && beforeKind !== afterKind && !opts.picksReset) {
        await tasks.update(taskId, crossKindPickReset(afterHarness));
      }
      return;
    } finally {
      if (releaseSwitchClaim) await releaseTaskAccountSwitch(taskId);
    }
  }
  if (afterKind !== "claude-code") return;
  // A task on an agent host takes the change live: the host keeps its conversation and Claude Code applies the new mode,
  // model or effort from its next step (§7.4). Nothing is typed into a terminal, so there is no picker or Shift+Tab.
  if (sdkDriverEnabled() && sdkSessionOpen(taskId)) {
    await applyLiveSettingsOnHost(taskId, before, after);
    return;
  }
  if (!(await sessionExists(taskId))) return;

  // `after.mode` guard: a PATCH that clears the mode (mode → null) leaves
  // the live session alone — the UI doesn't expose a "clear mode" control
  // and there's no canonical "unset" mode to dial claude back to, so
  // silently keeping the current posture is the least-surprising option.
  if (before.mode !== after.mode && after.mode) {
    const result = await cycleToMode(taskId, after.mode);
    await emitModeChangeStatus(taskId, after.mode, result);
    // Only refresh the PreToolUse matcher when the mode change actually
    // took effect. Otherwise we'd narrow the matcher (e.g. to bypass's
    // narrow-no-mcp scope) while claude is still in the old mode — the
    // hook stops firing for routine Bash but claude's own permission
    // modal still pops inside tmux, deadlocking the run. The matcher is
    // set at spawn-time by `ensureInstalledForCwd` (narrow for auto/
    // bypass, full for everything else); leaving it in place on a
    // failed cycle preserves the existing intercept-and-surface flow,
    // which is the right fallback for "we couldn't switch modes."
    if (result.ok) {
      const cwd = after.worktreePath ?? after.workdir;
      const refreshed = await ensureInstalledForCwd(cwd, after.mode);
      if (!refreshed) await emitMatcherRefreshFailure(taskId, cwd);
    }
  }
  // Model mirror: claude 2.1.246's `/model` PICKER, confirmed with `s`
  // (session-only), not a typed `/model <id>` — that writes the user's
  // GLOBAL claude default, which a card click inside agetor must never do
  // (docs/plans/model-effort-local-command-turns.md §10, owner decision 2,
  // smoke-tested on claude 2.1.246). `claudeModelPickerFamily` maps the
  // agetor id to the coarse family the picker actually offers as a row
  // (`Opus`/`Sonnet`/`Fable`/`Haiku`); an id the 2.1.246 picker can't select
  // exactly (an older pinned version within a family the picker only offers
  // the CURRENT release of — `fable-5.1` and `fable-5`, both demoted once
  // claude 2.1.321's alias table took `fable` to `claude-fable-5-2`, and
  // `opus-5`, demoted once
  // `opus-5.5` took over the "Opus" row on claude 2.1.280 — `mythos-5.2`,
  // `mythos-5.1`, `mythos-5`, or
  // an unknown id) is a live-session no-op — the row already has the new id,
  // only the mirror into the running session is skipped.
  // `mirrorModelViaPicker`'s own resolved result already
  // carries a `reason` for every `ok:false` outcome (no live session, a turn
  // already in flight, a withheld keystroke, the picker never rendering, the
  // target not being offered, or a keystroke itself failing), so
  // `onPasteFailure` here has nothing further to report — a second
  // breadcrumb from it would just duplicate the one below.
  if (before.model !== after.model && after.model) {
    const modelId = after.model;
    const family = claudeModelPickerFamily(modelId);
    if (!family) {
      await emitModelMirrorUnsupportedStatus(taskId, modelId);
    } else {
      const result = await mirrorModelViaPicker(taskId, family, { onPasteFailure: () => {} });
      if (!result.ok) {
        // `"no live session"` and `"turn in flight"` are not failures — they
        // mean the mirror never got a chance to run at all (there is no
        // session to drive, or the picker can't be opened without stepping
        // on an in-progress turn), not that it tried and something broke.
        // Route those to the same next-run wording `emitModelMirrorUnsupportedStatus`
        // uses for a picker-incompatible id, rather than the ⚠️ failure
        // framing, which is reserved for a mirror that actually attempted
        // and failed (a withheld keystroke, the picker not appearing, the
        // target family not offered, or a keystroke itself failing) — see
        // finding #4, §10 re-review. Checked via a membership test rather
        // than `result.reason === "no live session" || result.reason ===
        // "turn in flight"` directly so this compiles independent of
        // whether claude-tmux.ts's `MirrorModelFailureReason` union has
        // landed `"turn in flight"` yet — the two files are being edited
        // concurrently.
        if (MODEL_MIRROR_NEXT_RUN_REASONS.has(result.reason)) {
          await emitModelMirrorNextRunStatus(taskId, modelId, result.reason);
        } else {
          await emitModelMirrorFailureStatus(taskId, modelId, result.reason);
        }
      }
    }
  }
  // Effort mirror: NONE. A smoke test on claude 2.1.246 showed
  // `CLAUDE_CODE_EFFORT_LEVEL` (the env var agetor pins on the spawned
  // process — see agents.ts) takes precedence over every `/effort` form —
  // the old slash-command mirror printed "Not applied:
  // CLAUDE_CODE_EFFORT_LEVEL=high overrides effort this session…" and
  // desynced the row from the (unchanged) live session. So unlike model,
  // effort is never pushed into a live session at all; only a breadcrumb
  // records that the new value takes effect on the NEXT run
  // (docs/plans/model-effort-local-command-turns.md §10, owner decision 1).
  if (before.effort !== after.effort && after.effort) {
    await emitEffortPinnedStatus(taskId, after.effort, before.effort);
  }
}

/** `reconcileTaskSession` for a task an agent host serves: the changed mode, model and effort go to the host, and a breadcrumb says so. */
async function applyLiveSettingsOnHost(taskId: string, before: Task, after: Task): Promise<void> {
  const change: { mode?: string; model?: string; effort?: string } = {};
  if (before.mode !== after.mode && after.mode) change.mode = after.mode;
  if (before.model !== after.model && after.model) change.model = toClaudeModelArg(after.model);
  if (before.effort !== after.effort && after.effort) change.effort = after.effort;
  if (Object.keys(change).length === 0) return;
  const recent = (await runs.listForTask(taskId))[0];
  const note = async (data: string): Promise<void> => {
    if (recent) await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
  };
  try {
    const res = await applySdkSettings(taskId, change);
    if (res === "no-session") return;
    // What the host said of each setting, not what it acknowledged: a refused mode (bypass in a session not launched in it) or
    // an unknown model comes back as a record after the acknowledgement, and a partial failure is told as one.
    const applied: string[] = [];
    const refused: string[] = [];
    const unconfirmed: string[] = [];
    for (const [which, value] of [["mode", after.mode], ["model", after.model], ["effort", after.effort]] as const) {
      const r = res[which];
      if (!r) continue;
      if (r.state === "applied") applied.push(`${which} → ${value}`);
      else if (r.state === "refused") refused.push(`${which} → ${value}: ${r.reason}`);
      else unconfirmed.push(`${which} → ${value}`);
    }
    const sentences: string[] = [];
    if (applied.length > 0) sentences.push(`${applied.join(", ")} (applied to the running session)`);
    if (unconfirmed.length > 0) sentences.push(`${unconfirmed.join(", ")} (sent to the running session; Claude has not confirmed it)`);
    if (refused.length > 0) sentences.push(`could not apply ${refused.join("; ")} — it takes effect on the next run`);
    await note(sentences.join("; "));
  } catch (err) {
    await note(`could not apply the change to the running session: ${err instanceof Error ? err.message : String(err)} — it takes effect on the next run`);
  }
}

/**
 * Surface a live-session model mirror that claude 2.1.246's `/model` picker
 * can't perform exactly for this id (see `claudeModelPickerFamily`'s doc).
 * The task row already has the new value — the PATCH that triggered this
 * reconcile already committed — this is purely informational: the NEXT spawn
 * (or a later change that lands on a picker-representable id) will pick it
 * up. Mirrors `emitModeChangeStatus`'s append+emit pattern.
 */
async function emitModelMirrorUnsupportedStatus(taskId: string, modelId: string): Promise<void> {
  const recent = (await runs.listForTask(taskId))[0];
  if (!recent) return;
  const data = `model ${modelId} applies on the next run — claude's picker can't select it for this session`;
  await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
}

/**
 * `mirrorModelViaPicker` reasons that mean "the mirror never got a chance to
 * run at all" rather than "it ran and failed" (finding #4, §10 re-review):
 * there was no live session to drive, or claude was mid-turn and opening the
 * picker would have stepped on it. Both get the same informational
 * next-run wording `emitModelMirrorNextRunStatus` gives a picker-
 * incompatible id, NOT the ⚠️ framing `emitModelMirrorFailureStatus` reserves
 * for an attempt that actually broke (a withheld keystroke, the picker never
 * appearing, the target family not offered, or a keystroke itself failing).
 *
 * Deliberately a runtime `Set<string>` membership check rather than a
 * `result.reason === "no live session" || result.reason === "turn in
 * flight"` literal comparison: claude-tmux.ts (owned by a different agent in
 * this same review pass) is concurrently adding `"turn in flight"` to
 * `MirrorModelFailureReason`. A literal comparison against a string not yet
 * in that union is a TS2367 compile error until that lands; `.has()` takes a
 * plain `string` argument, so it type-checks either way and needs no
 * follow-up edit once the union catches up.
 */
const MODEL_MIRROR_NEXT_RUN_REASONS = new Set(["no live session", "turn in flight"]);

/**
 * Surface a `mirrorModelViaPicker` outcome where the mirror never ran at all
 * — see `MODEL_MIRROR_NEXT_RUN_REASONS`'s doc for which reasons land here vs.
 * `emitModelMirrorFailureStatus`. The task row already has the new value;
 * this is purely informational, mirroring `emitModelMirrorUnsupportedStatus`'s
 * "applies on the next run" framing for a picker-incompatible id. Mirrors
 * `emitModeChangeStatus`'s append+emit pattern.
 */
async function emitModelMirrorNextRunStatus(taskId: string, modelId: string, reason: string): Promise<void> {
  const recent = (await runs.listForTask(taskId))[0];
  if (!recent) return;
  const detail = reason === "turn in flight" ? "claude is mid-turn" : reason;
  const data = `model ${modelId} applies on the next run — ${detail}`;
  await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
}

/**
 * Surface a `mirrorModelViaPicker` failure that actually attempted and broke
 * — a withheld keystroke (a blocking claude modal was still on the pane),
 * the picker never rendering, the target family not being offered, or a
 * keystroke itself failing. (`"no live session"` / `"turn in flight"` route
 * to `emitModelMirrorNextRunStatus` instead — see
 * `MODEL_MIRROR_NEXT_RUN_REASONS`.) The task row already has the new value;
 * the live session kept its previous one until the user (or a later
 * successful mirror) fixes it. Mirrors `emitModeChangeStatus`'s append+emit
 * pattern.
 */
async function emitModelMirrorFailureStatus(taskId: string, modelId: string, reason: string): Promise<void> {
  const recent = (await runs.listForTask(taskId))[0];
  if (!recent) return;
  const data = `⚠️ model change not applied — ${reason}; the task's model is ${modelId} but the session kept its previous one`;
  await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
}

/**
 * Surface that an `after.effort` change was recorded on the task row but
 * deliberately never pushed into the live session — see this function's call
 * site in `reconcileTaskSession` for why (`CLAUDE_CODE_EFFORT_LEVEL` always
 * wins over every `/effort` form on claude 2.1.246). `getSessionLaunchEffort`
 * reports what the live session was ACTUALLY pinned to at spawn;
 * `beforeEffort` is only a fallback for the (shouldn't-happen) case where the
 * in-memory session state has already been disposed. Mirrors
 * `emitModeChangeStatus`'s append+emit pattern.
 */
async function emitEffortPinnedStatus(taskId: string, effortId: string, beforeEffort: string | null): Promise<void> {
  const recent = (await runs.listForTask(taskId))[0];
  if (!recent) return;
  const pinned = getSessionLaunchEffort(taskId) ?? beforeEffort ?? "its launch effort";
  const data = `effort ${effortId} applies on the next run — this session is pinned to ${pinned} by CLAUDE_CODE_EFFORT_LEVEL`;
  await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
}

/**
 * Mirrors kanban/RunPanel.tsx's own effort-fallback effect (~4917-4928)
 * EXACTLY, INCLUDING the retain rule (see plan §3 "Cascade rule" in
 * docs/plans/add-gpt-6-astra.md): when a task's model changes, the
 * previously-saved effort may no longer be valid for the new model (Haiku
 * 4.5 takes no effort param at all; Sonnet 4.6 has no `xhigh`) — but an
 * effort either the discovered or the curated set still supports
 * (`retainableEfforts`, the union of both) is kept as-is; only an effort
 * neither source supports triggers a fallback. This is deliberate: a
 * discovery refresh that happens to omit an id the curated table still
 * lists (e.g. `none` on GPT-5.6 Sol, which Codex's own catalog never lists
 * but the API accepts) must not silently PATCH away an effort the user
 * already chose. `undefined` means "no change needed" — the current effort
 * (even `null`) is already retainable for `model`. Otherwise this is the
 * value the effort column should be patched to alongside the model
 * (including `null`, for the "model accepts no effort at all" case); the
 * fallback itself narrows to the discovered-wins set (`supportedEfforts`),
 * not the wider retainable union — new intent should reflect what's
 * actually offered.
 */
function effortFallbackForModelChange(
  kind: AgentKind,
  model: string,
  currentEffort: string | null,
  discoveredEfforts?: readonly string[] | null,
): string | null | undefined {
  const offered = supportedEfforts(kind, model, discoveredEfforts);
  if (currentEffort && retainableEfforts(kind, model, discoveredEfforts).has(currentEffort)) return undefined;
  if (offered.length === 0) {
    return currentEffort !== null ? null : undefined;
  }
  const fallback = offered.some((o) => o.id === DEFAULT_EFFORT[kind]) ? DEFAULT_EFFORT[kind] : offered[0]!.id;
  return currentEffort !== fallback ? fallback : undefined;
}

/**
 * Sync `task.model` / `task.effort` from claude's OWN `/model` / `/effort`
 * outcome (a typed command, a picker/slider card answer, or a terminal-side
 * change — see `docs/plans/model-effort-local-command-turns.md` §10). This
 * is the mirror image of `reconcileTaskSession`'s `/model`/`/effort`
 * branch: that path takes an agetor-side change and pushes it INTO the
 * session; this path takes a session-side change and pulls it back onto the
 * task row. It must never call `reconcileTaskSession` / `sendSlashCommand`
 * — the change already happened in the live session, so re-mirroring it
 * would pop a spurious second "Switch model?"/"Change effort level?"
 * confirm off the very update we're recording.
 *
 * No-op (returns false) when: the task doesn't exist, its agent isn't
 * claude-code, the stdout doesn't parse to a known setting, the parsed
 * value is unchanged, claude landed on a value agetor can't represent
 * (`kind: "unrepresentable"` — a breadcrumb is still emitted so the drift
 * isn't silent), or — for an effort outcome — the parsed id isn't supported
 * by the task's current model (`supportedEfforts`, discovered-then-curated,
 * the same contract the RunPanel picker filters against). Model equality is
 * checked both by raw id AND via `toClaudeModelArg` so an alias (e.g. claude
 * reporting "sonnet" resolved to agetor id `sonnet-5.5`) can never flip the
 * stored id against an already-equivalent one. A `null` `task.model` (the
 * row has never had an explicit model written to it — the task simply runs
 * on claude's/agetor's default) is compared as if it already held
 * `DEFAULT_MODEL["claude-code"]`: a bare `/model` immediately followed by Esc
 * reports `Kept model as <the default's display name>`, which resolves to
 * that same default id — without this, the row would get pinned to an
 * explicit id it never asked for, just because the user opened and closed
 * the picker without changing anything.
 *
 * A `Kept model as <X>` outcome (`ClaudeLocalModelOutcome.kept`) that DOES
 * differ from the row is additionally gated on `info.viaMirror`: it only
 * writes the row when agetor's own `mirrorModelViaPicker` provoked the
 * `Switch model?` the user then declined. A user's own bare `/model` + Esc
 * reports the same line but must NOT overwrite a next-run model the user
 * deliberately chose in the dropdown (typically one the installed picker
 * can't select at all) — that case emits a breadcrumb naming both values and
 * returns false. See `SessionState.lastModelMirrorAt` in claude-tmux.ts for
 * how the attribution is established, and `ClaudeLocalModelOutcome` for why
 * the parse can't make this call itself.
 *
 * A model sync that lands on a model which no longer supports the task's
 * saved effort adjusts the effort in the SAME `tasks.update` — mirroring
 * `effortFallbackForModelChange` above (itself a mirror of the RunPanel's
 * own effect) — rather than leaving a row with an impossible (model,
 * effort) pair until the next unrelated PATCH happens to fix it. This
 * cascaded effort adjustment is, like every other write this function makes,
 * NEVER mirrored into the live session via `sendSlashCommand` — claude's own
 * live model/effort pair is left exactly as claude set it; the row-side
 * adjustment only governs what the model dropdown shows and what the NEXT
 * spawn (or the next explicit `/effort` from the dropdown) will use. The
 * breadcrumb says so explicitly ("for the next run") so the user doesn't
 * read it as "agetor just changed your live effort".
 *
 * Returns true when a row actually changed (and a status breadcrumb was
 * attempted on the task's most recent run, if one exists).
 */
export async function applyClaudeLocalSetting(taskId: string, info: LocalSettingInfo): Promise<boolean> {
  const task = await tasks.get(taskId);
  if (!task) return false;
  if (((await resolveHarness(task.agent))?.kind ?? null) !== "claude-code") return false;

  const outcome = parseClaudeLocalSetting(info);
  if (!outcome) return false;

  const recent = (await runs.listForTask(taskId))[0];
  const announce = async (data: string): Promise<void> => {
    if (!recent) return;
    await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
  };

  if (outcome.kind === "unrepresentable") {
    const current = outcome.setting === "model" ? task.model : task.effort;
    await announce(describeUnrepresentableLocalSetting(outcome, current));
    return false;
  }

  let patch: Partial<Task>;
  let breadcrumb: string;

  if (outcome.kind === "model") {
    // A never-set row (`task.model === null`) runs on the default model, so
    // compare against DEFAULT_MODEL rather than `null`/"" — otherwise a bare
    // `/model` + Esc ("Kept model as <default>") would pin an explicit id
    // onto a task that never asked for one (see the function doc).
    const effectiveCurrentModel = task.model ?? DEFAULT_MODEL["claude-code"];
    const unchanged =
      outcome.id === effectiveCurrentModel
      || toClaudeModelArg(outcome.id) === toClaudeModelArg(effectiveCurrentModel);
    if (unchanged) return false;

    // `Kept model as <X>` is claude RESTATING the live session's model, not
    // changing it (`ClaudeLocalModelOutcome.kept`). Two different events
    // produce that line and only `info.viaMirror` tells them apart:
    //
    //   - viaMirror TRUE — agetor's own dropdown mirror
    //     (`mirrorModelViaPicker`) popped `Switch model?` and the user
    //     declined it. The row was already written optimistically by the
    //     PATCH that triggered the mirror, so it is genuinely drifted and
    //     falls through to the normal sync below.
    //   - viaMirror FALSE — the user opened a bare `/model` themselves and
    //     dismissed it (Esc). Syncing here DISCARDS a deliberate next-run
    //     model choice: the live smoke had a row pinned to a model the
    //     2.1.246 picker cannot select ("applies on the next run"), and a
    //     later bare `/model` + Esc reported `Kept model as Sonnet 5`, which
    //     silently overwrote it. Leave the row alone and explain the split.
    //
    // Reached only when the two genuinely differ (the `unchanged` early
    // return above already covered the agree case), so the breadcrumb never
    // fires on an ordinary open-and-dismiss of a row that matches the
    // session. A `Set model to` outcome is a real change and is never gated.
    if (outcome.kept && !info.viaMirror) {
      await announce(describeKeptModelNotSynced(outcome.id, effectiveCurrentModel));
      return false;
    }

    patch = { model: outcome.id };
    breadcrumb = describeLocalSettingSync(outcome);

    const effortFallback = effortFallbackForModelChange(
      "claude-code",
      outcome.id,
      task.effort,
      getDiscoveredEfforts("claude-code", outcome.id, task.agent),
    );
    if (effortFallback !== undefined) {
      patch.effort = effortFallback;
      // "for the next run" — this cascaded adjustment is NEVER mirrored into
      // the live session (see the function doc); it only governs the next
      // spawn, so the wording must not read as "your live effort changed".
      breadcrumb += effortFallback === null
        ? `; effort cleared for the next run (not supported on ${outcome.id})`
        : `; effort adjusted to ${effortFallback} for the next run (not supported on ${outcome.id})`;
    }
  } else {
    // outcome.kind === "effort" — validate against the (agent, model) pair
    // before writing, same discovered-wins-then-curated contract the
    // RunPanel picker filters against (claude-code reports no discovered
    // efforts today, so this is curated-only in practice — but it keeps one
    // contract with every other `supportedEfforts` call site). A
    // representable-but-unsupported id (claude accepted `/effort xhigh` on
    // a model whose agetor entry doesn't list it) must not silently widen
    // the task row past what the picker would ever allow.
    const allowed = new Set(
      supportedEfforts(
        "claude-code",
        task.model,
        getDiscoveredEfforts("claude-code", task.model, task.agent),
      ).map((o) => o.id),
    );
    if (!allowed.has(outcome.id)) {
      const modelLabel = task.model ?? DEFAULT_MODEL["claude-code"];
      await announce(
        `effort "${outcome.id}" isn't supported on ${modelLabel} in agetor — left as ${task.effort ?? "unset"}`,
      );
      return false;
    }
    if (outcome.id === task.effort) return false;
    patch = { effort: outcome.id };
    breadcrumb = describeLocalSettingSync(outcome);
  }

  // Direct DB update — deliberately NOT `reconcileTaskSession` /
  // `sendSlashCommand`. The change came FROM claude; pushing it back in
  // would re-trigger the very confirm modal we just resolved.
  const updated = await tasks.update(taskId, patch);
  if (!updated) return false;

  await announce(breadcrumb);
  return true;
}

/**
 * Surface a `cycleToMode` outcome on the task's most recent run so the user
 * sees it in the run panel. Both success and skip ride the `status` stream
 * — skipping is an orchestrator-side decision (e.g. asking for `bypass` on
 * a session that wasn't launched with the flag), not an agent error, so
 * `stderr` would mislead the user into thinking claude crashed. We
 * disambiguate with a "⚠️" prefix on the skip case. Silent when there's no
 * run row to attach to (shouldn't happen — a live tmux session implies at
 * least one prior run — but defensive).
 */
async function emitModeChangeStatus(
  taskId: string,
  agetorMode: string,
  result: CycleResult,
): Promise<void> {
  const recent = (await runs.listForTask(taskId))[0];
  if (!recent) return;
  const runId = recent.id;
  const data = result.ok
    ? (result.via === "noop"
      ? null
      : `mode → ${agetorMode} (${result.via === "slash-plan" ? "via /plan" : `via Shift+Tab ×${result.presses}`})`)
    : formatModeChangeFailure(agetorMode, result);
  if (!data) return;
  await saveAndEmit({ runId, taskId, stream: "status", data });
}

/**
 * Tell the user when the PreToolUse hook matcher couldn't be rewritten
 * after a successful mode change. The mode itself did take effect on the
 * live session, so the user sees claude responding to the new posture —
 * but the on-disk matcher is stale, which on the next spawn (or on a
 * mid-session settings-reread, if claude does that) would surface routine
 * tools as approvals (or, in the other direction, swallow ones the user
 * wanted prompts for). The most common cause is the user having
 * hand-edited `.claude/settings.local.json` into malformed JSON — point
 * them at the file so they can fix it.
 */
async function emitMatcherRefreshFailure(taskId: string, cwd: string): Promise<void> {
  const recent = (await runs.listForTask(taskId))[0];
  if (!recent) return;
  const data = `⚠️ mode took effect but the hook matcher couldn't be refreshed — check ${cwd}/.claude/settings.local.json for malformed JSON. The matcher will sync on the next session start.`;
  await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
}

/**
 * Build the user-facing warning string for an unsuccessful `cycleToMode`
 * outcome. Switch is exhaustive on `result.reason` (a literal union); the
 * TS compiler flags any future reason that isn't handled here. The
 * verification-* reasons carry the most diagnostic value — we surface
 * the observed mode so the user can see exactly where claude landed.
 */
function formatModeChangeFailure(agetorMode: string, result: Extract<CycleResult, { ok: false }>): string {
  const seen = result.lastObserved ?? "unknown";
  switch (result.reason) {
    case "verification timed out": {
      // The auto opt-in modal is by far the most common reason a press
      // produces no JSONL event, but only when the target is `auto`. For
      // any other target the modal advice is misleading, so we drop it.
      const tail = agetorMode === "auto"
        ? " If this is the first time cycling to auto on this account, accept the opt-in prompt in the run panel and try again."
        : "";
      return `⚠️ mode change to ${agetorMode}: claude didn't acknowledge after ${result.attempts ?? "?"} attempt(s) (last seen: ${seen}).${tail}`;
    }
    case "verification mismatch":
      return `⚠️ mode change to ${agetorMode} failed after ${result.attempts ?? "?"} attempt(s) (claude landed on ${seen}). Your account may not have access to this mode — pick a different one in the task details.`;
    case "mode not in cycle":
      return `⚠️ mode change to ${agetorMode} skipped: '${result.target ?? agetorMode}' isn't in this session's Shift+Tab cycle — stop the run and start again with that mode at launch.`;
    case "no live session":
    case "current mode unknown":
      return `⚠️ mode change to ${agetorMode} skipped: ${result.reason} — stop the run and start again to apply.`;
    // T7's paste guard (docs/plans/model-effort-local-command-turns.md §10):
    // `cycleToMode`'s `/plan` path withheld its own paste because a blocking
    // claude modal (permission prompt, AskUserQuestion, another confirm) was
    // still on the pane when the grace window elapsed — no keystrokes were
    // sent at all, so the mode never changed. `ensureInstalledForCwd` is
    // correctly skipped for this case too: it only runs under `result.ok`
    // above, and this branch is exclusively reachable via `result.ok === false`.
    case "paste withheld":
      return `⚠️ ${agetorMode} mode not applied — claude is waiting on a prompt; answer it (or the terminal), then change the mode again.`;
  }
}

/**
 * Stop the active handle `h`'s task. `kill()` sends Ctrl+C to the tmux
 * session, which also clears claude's queued-input buffer, so every queued
 * run in this task is going down too. Mark each active handle as cancelled
 * so their done handlers record "cancelled" (not "failed") when their
 * slot's reject fires. Resolve any in-flight approval / question for this
 * task BEFORE the interrupt — otherwise the hook script's curl and the MCP
 * server's fetch would sit on a doomed HTTP response until their own
 * timeouts. Shared by `cancelRun` (Stop button) and `archiveTask`
 * (`stopRun`) so the two can't drift.
 */
async function stopActiveHandle(h: ActiveRun, reason: string): Promise<void> {
  // Messages typed during a swap/start window are re-stashed, never dropped.
  // They are taken off the hold at once (the stash's synchronous start); the
  // write is awaited after the handle is stopped, so the kill below is not
  // delayed by a database hop.
  const stashed = stashSwapFollowUps(h.taskId);
  // OpenCode: a wake for an execution that started before this moment is the
  // one this Stop interrupts (`orchestrator-opencode-server.ts`).
  noteOpencodeStopRequested(h.taskId);
  for (const [, handle] of active) {
    if (handle.taskId === h.taskId) handle.cancelled = true;
  }
  // An OpenCode wake seen during this run: nobody listens to its execution,
  // so the Stop interrupts it too.
  dropDeferredOpencodeWake(h.taskId);
  cancelPendingForTask(h.taskId, reason);
  h.kill();
  // An earlier OpenCode turn of the task may still linger for its background
  // subagents (a follow-up registered, its prompt not sent yet: the linger
  // ends only on the root's next execution). The Stop reaches them too.
  if (liveLingeringOpencodeTurns(h.taskId).length > 0) void disposeLingeringOpencodeTurns(h.taskId);
  await stashed;
}

/**
 * Boot reconcile for harness failover (called after `reconcileOrphans` in
 * `index.ts`/`headless.ts`): prune expired account cooldowns, re-arm persisted
 * all-exhausted retries, and complete or visibly block swaps interrupted by
 * the restart.
 *
 * `includeSwaps: false` stops after the cheap part. The boot paths use it
 * before `markBootReady()` and then run {@link reconcilePendingHarnessSwaps}
 * once the routes are open: completing a swap mirrors config and copies a
 * transcript, which must not hold every route behind the boot gate. Each such
 * task is claimed first, so a Run or message that arrives meanwhile cannot
 * race the completion.
 */
export async function reconcileHarnessFailover(opts: { includeSwaps?: boolean } = {}): Promise<void> {
  try {
    await harnessStacks.pruneExpired();
  } catch (err) {
    console.warn("[agetor] pruning expired harness cooldowns failed:", err);
  }
  try {
    await rearmAutoRetries();
    await restoreBlockedRetryColumns();
  } catch (err) {
    console.warn("[agetor] re-arming harness retries failed:", err);
  }
  if (opts.includeSwaps === false) return;
  await reconcilePendingHarnessSwaps();
}

/**
 * A retry the restart interrupted mid-attempt is re-armed by
 * `rearmAutoRetries`, but `reconcileOrphans` already sent its orphaned run's
 * card to `ready`. The timer only fires on a `blocked` card (a card the user
 * moved off `blocked` cancels its retry), so put such a card back where the
 * countdown belongs.
 */
async function restoreBlockedRetryColumns(): Promise<void> {
  for (const task of await tasks.list()) {
    const ex = task.harnessState?.allExhausted;
    if (!ex || ex.nextAttemptAt <= 0 || task.archivedAt != null) continue;
    if (task.column !== "ready" || await runs.hasRunning(task.id)) continue;
    await updateColumn(task.id, task.runId ?? null, "blocked", "harness-exhausted", { columnIn: ["ready"] });
  }
}

/** Tasks claimed by {@link reconcilePendingHarnessSwaps} before their swap is
 *  reconciled; `reconcileHarnessSwap` releases each one. */
const bootSwapClaims = new Set<string>();

/**
 * Complete or visibly block every swap persisted before a crash/handoff. Every
 * task with a pending swap is claimed synchronously up front (the start claim,
 * plus the swap window for an automatic swap — a message is held and drained
 * on the successor — or the switch marker for a manual one — a message is
 * declined, as during a live switch), so nothing races the completion.
 */
export async function reconcilePendingHarnessSwaps(): Promise<number> {
  for (const task of await tasks.list()) {
    const pending = task.harnessState?.pendingSwap;
    if (!pending || startingTaskIds.has(task.id)) continue;
    startingTaskIds.add(task.id);
    if (pending.manual) accountSwitchTaskIds.add(task.id);
    else swapWindowTaskIds.add(task.id);
    bootSwapClaims.add(task.id);
  }
  let reconciled = 0;
  try {
    reconciled = await reconcilePendingSwaps();
  } catch (err) {
    console.warn("[agetor] reconciling pending harness swaps failed:", err);
  } finally {
    // A task whose reconcile never ran (it was cleared meanwhile) keeps no
    // claim.
    for (const taskId of [...bootSwapClaims]) await releaseBootSwapClaim(taskId);
  }
  // A "switch to next account" requested during a turn that ended while the
  // core was down is performed now, after the swaps (they own those tasks).
  try {
    await reconcileScheduledSwitchesAtBoot();
  } catch (err) {
    console.warn("[agetor] reconciling scheduled account switches failed:", err);
  }
  return reconciled;
}

async function releaseBootSwapClaim(taskId: string): Promise<void> {
  if (!bootSwapClaims.delete(taskId)) return;
  try {
    accountSwitchTaskIds.delete(taskId);
    switchStopRequested.delete(taskId);
    swapWindowTaskIds.delete(taskId);
    const stopLeft = takeLeftoverWindowStop(taskId);
    const stopTarget = stopLeft ? await leftoverStopTarget(taskId) : null;
    await releaseStartingClaim(taskId);
    await replayLeftoverWindowStop(taskId, stopTarget);
    await stashHeldFollowUpsUnlessLive(taskId);
  } finally {
    // A successor that limited while this claim was held settles now.
    runDeferredLimitSettlement(taskId);
  }
}

/**
 * A swap that was persisted but never completed (crash, port handoff, or a
 * launch freeze that left it for this owner on purpose):
 *
 *  - no successor was ever minted (`task.runId` is still the limited run —
 *    the successor's insert and the `runId` update are one transaction) →
 *    re-run the swap: the mirror and the transfer are idempotent (review S7);
 *  - the successor registered and is live → its done handler owns it;
 *  - the successor already settled → its visible outcome is authoritative;
 *  - anything else → the task is visibly blocked rather than blindly
 *    re-spawned: a second spawn next to an unknown successor could duplicate
 *    work.
 *
 * Runs under the task's start claim (taken by
 * {@link reconcilePendingHarnessSwaps}, or here for a direct call).
 */
async function reconcileHarnessSwap(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task) {
    await releaseBootSwapClaim(taskId);
    return;
  }
  const pending = task.harnessState?.pendingSwap;
  if (!pending) {
    await releaseBootSwapClaim(taskId);
    return;
  }
  if (!bootSwapClaims.has(taskId)) {
    // Another start owns the task: a manual Run clears the stale intent
    // itself (`prepareTaskHarness`), so leave it to that owner.
    if (startingTaskIds.has(taskId)) return;
    startingTaskIds.add(taskId);
    if (pending.manual) accountSwitchTaskIds.add(taskId);
    else swapWindowTaskIds.add(taskId);
    bootSwapClaims.add(taskId);
  }
  try {
    await reconcileHarnessSwapInClaim(task, pending);
  } finally {
    await releaseBootSwapClaim(taskId);
  }
}

type PendingSwapState = NonNullable<TaskHarnessState["pendingSwap"]>;

async function reconcileHarnessSwapInClaim(task: Task, pending: PendingSwapState): Promise<void> {
  const taskId = task.id;
  if (task.archivedAt != null) {
    await patchTaskState(taskId, { pendingSwap: null });
    return;
  }
  if (pending.manual) {
    await reconcileManualAccountSwitch(task, pending);
    return;
  }
  const oldRun = await runs.get(pending.runId);
  if (oldRun && oldRun.status === "running") {
    await runs.update(pending.runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  }
  const liveRunId = task.runId;
  // No successor was minted when the task still points at the limited run, or
  // (defensively, e.g. a run whose pointer an older orphan pass cleared) points
  // at nothing and the limited run is the task's latest.
  if (
    (liveRunId && liveRunId === pending.runId)
    || (!liveRunId && (await runs.latestForTask(taskId))?.id === pending.runId)
  ) {
    await resumeInterruptedSwap(task, pending);
    return;
  }
  if (liveRunId && (active.has(liveRunId) || deferredLimitSettlements.get(taskId)?.runId === liveRunId)) {
    // The successor registered before the restart: let its done handler settle.
    // One that already hit a limit while this claim was held has left `active`
    // but is still owned: its deferred settlement swaps (or blocks) it as soon
    // as the claim is released, so blocking it here first would write a
    // blocked row and a "run the task" line the swap then contradicts.
    await patchTaskState(taskId, { pendingSwap: null });
    return;
  }
  const successor = liveRunId ? await runs.get(liveRunId) : null;
  if (successor && successor.status !== "running") {
    // The successor ran and settled before the restart, but the post-spawn
    // clear never landed. Its own visible outcome is authoritative; blocking
    // here would overwrite a successful swap with "restarted mid-switch".
    await patchTaskState(taskId, { pendingSwap: null });
    return;
  }
  await blockInterruptedSwap(task, pending, "the core restarted during the account switch — run the task to continue on the next account");
}

async function blockInterruptedSwap(task: Task, pending: PendingSwapState, line: string): Promise<void> {
  const taskId = task.id;
  await endCleanRetry(taskId);
  await patchTaskState(taskId, { pendingSwap: null, allExhausted: null });
  await recordBlockedHistory(taskId, pending.runId, "no-usable-member", null);
  cancelAutoRetry(taskId);
  await saveStatusLineQuietly(pending.runId, taskId, line);
  const column = (await tasks.get(taskId))?.column ?? task.column;
  if (column === "running" || column === "ready") {
    await updateColumn(taskId, pending.runId, "blocked", "harness-swap-failed");
  }
}

/**
 * Re-run an automatic swap no successor was ever minted for (review S7): the
 * limited run is still the task's current run, so nothing can be duplicated.
 * The destination is re-validated first; one that left the stack or can no
 * longer serve the task blocks visibly instead.
 */
async function resumeInterruptedSwap(task: Task, pending: PendingSwapState): Promise<void> {
  const taskId = task.id;
  const stack = (await harnessStacks.getByMember(pending.from))
    ?? (await harnessStacks.getByMember(pending.to))
    ?? (task.harnessState?.stackId ? await harnessStacks.get(task.harnessState.stackId) : null);
  const toHarness = await resolveHarness(pending.to);
  const member = stack?.members.find((m) => m.harnessId === pending.to) ?? null;
  const unusable = !stack || stack.members.length < 2
    ? "the stack no longer has a backup"
    : !toHarness || !member
      ? "the backup account is no longer in the stack"
      : await memberUnusableReason(member, task);
  if (unusable || !stack || !toHarness || !member) {
    await blockInterruptedSwap(
      task,
      pending,
      `the core restarted during the account switch and it cannot finish (${unusable ?? "unavailable"}) — run the task to continue`,
    );
    return;
  }
  const fromHarness = await resolveHarness(pending.from);
  try {
    await executeStackSwap({
      taskId,
      runId: pending.runId,
      task,
      stack,
      current: pending.from,
      fromHarness,
      toHarness,
      member,
      signal: {
        reason: pending.reason,
        resetAtMs: null,
        message: "resuming the account switch after a restart",
        source: (fromHarness ?? toHarness).kind === "codex" ? "codex-error" : "claude-api-error",
      },
      priorExhausted: task.harnessState?.allExhausted ?? null,
      trigger: "boot-resume",
    });
  } catch (err) {
    // The mirror or transfer threw (EACCES, ENOSPC, …). The limited run is
    // already failed and the column is still `running`: decide it now, or the
    // card stays stuck and the persisted swap rethrows on every boot.
    console.warn(`[agetor] resuming the account switch for ${taskId} failed:`, err);
    if ((await tasks.get(taskId))?.runId === pending.runId) {
      await blockInterruptedSwap(
        task,
        pending,
        `the account switch could not be finished after the restart (${err instanceof Error ? err.message : String(err)}) — run the task to continue`,
      );
      await stashFollowUpsWithoutSuccessor(taskId, pending.runId, pending.runId);
    }
  }
}

/**
 * Finish a user-initiated same-stack switch that a crash/handoff interrupted
 * (review R15-S3). Unlike the automatic swap there is nothing to re-spawn: the
 * transcript is still on the source account, so the boot reconcile can copy it
 * onto the destination and record the move. If the task never actually changed
 * accounts, the intent is simply dropped — no continuity was lost.
 */
async function reconcileManualAccountSwitch(task: Task, pending: PendingSwapState): Promise<void> {
  const taskId = task.id;
  const clear = () => clearManualAccountSwitch(taskId);
  // Once the row has left the source account (every branch after the first),
  // a scheduled "switch to next account" the intent carried is consumed by
  // this move (the final state write below omits it) or by its failure, and
  // never re-applied by the scheduled-switch reconcile that runs next.
  const clearWithScheduled = async (): Promise<void> => {
    await clear();
    if ((await tasks.get(taskId))?.harnessState?.scheduledSwitch) await patchTaskState(taskId, { scheduledSwitch: null });
  };
  if (task.agent === pending.from) {
    // The row update never landed; the task is still on the source account.
    // A scheduled switch is still recorded (`beginManualAccountSwitch` carries
    // it, whichever move wrote the intent), and
    // `reconcileScheduledSwitchesAtBoot` retries it right after, so the line
    // says so whenever one is recorded.
    await clear();
    const stillScheduled = (await tasks.get(taskId))?.harnessState?.scheduledSwitch != null;
    await saveStatusLineQuietly(
      pending.runId,
      taskId,
      pending.switchNow === "scheduled"
        ? stillScheduled
          ? "the core restarted before the scheduled account switch started — it stays scheduled"
          : "the core restarted before the scheduled account switch started — switch again to move the task"
        : stillScheduled
          ? "the core restarted before the account switch started — the switch to the next account scheduled for this task stays scheduled"
          : "the core restarted before the account switch started — run the task to switch",
    );
    return;
  }
  if (task.agent !== pending.to) {
    // Edited to a third account before the restart; this intent is stale.
    await clearWithScheduled();
    return;
  }
  const fromHarness = await resolveHarness(pending.from);
  const toHarness = await resolveHarness(pending.to);
  const stack = await harnessStacks.getByMember(pending.to);
  if (!fromHarness || !toHarness || !stack) {
    await clearWithScheduled();
    return;
  }
  const column = harnessSessionColumnFor(fromHarness.kind);
  const sessionId = column ? await findLastSessionIdForHarness(taskId, column, pending.from) : null;
  const position = stack.members.findIndex((m) => m.harnessId === pending.to);
  const moved = await moveTaskToMember({
    taskId,
    stack,
    from: pending.from,
    to: pending.to,
    sessionId,
    cwd: task.worktreePath ?? task.workdir,
    writeAgent: false,
    history: { trigger: "boot-resume", reason: "user" },
    state: () => ({
      stackId: stack.id,
      position: position < 0 ? 0 : position,
      count: stack.members.length,
      tried: [],
      pendingSwap: null,
      allExhausted: null,
      // A "Switch to next account" the restart interrupted keeps its label.
      lastMove: { from: pending.from, to: pending.to, at: Date.now(), reason: pending.switchNow ? "switch-now" : "manual-switch" },
    }),
  });
  for (const warning of moved.warnings) await saveStatusLineQuietly(pending.runId, taskId, warning);
  if (moved.kind !== "moved") {
    // The account changed but its conversation could not be copied. Surface
    // it exactly like the live fallback path does; never pretend continuity.
    await clearWithScheduled();
    const rowNow = await tasks.get(taskId);
    if (rowNow) {
      await recordHarnessSwapEvent({
        task: rowNow,
        stackId: stack.id,
        trigger: "boot-resume",
        fromHarnessId: pending.from,
        toHarnessId: pending.to,
        reason: "user",
        continuation: "restarted",
      });
    }
    await saveStatusLineQuietly(
      pending.runId,
      taskId,
      `could not move the conversation to ${toHarness.label} (${moved.kind === "transfer-failed" ? moved.message : "cancelled"}) — starting fresh there`,
    );
    if (task.column === "running") {
      await updateColumn(taskId, pending.runId, "blocked", "harness-swap-failed");
    }
    return;
  }
  cancelAutoRetry(taskId);
  await saveStatusLineQuietly(
    pending.runId,
    taskId,
    `switched to ${toHarness.label} — continuing this conversation`,
  );
}

/**
 * Recover the persisted all-exhausted state after `fireHarnessAutoRetryInner`
 * threw unexpectedly. Without this the task keeps `allExhausted.inFlight:
 * true` with `nextAttemptAt: 0` and no timer: the card reads "Retrying…"
 * forever while only the log-only `.catch` in `harness-failover.ts` saw the
 * error (review R8-S2).
 *
 * A live successor is left alone (its settle ends or re-arms the loop). For a
 * throw before any run existed, spend one attempt exactly like a handled
 * spawn failure — an unexpected throw is still a retry that did not start, and
 * not spending one would let a persistent failure loop without ever reaching
 * the visible cap — then re-arm through the normal `planExhausted` path.
 */
async function recoverFailedHarnessAutoRetry(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task || task.archivedAt != null) {
    cancelAutoRetry(taskId);
    return;
  }
  // A run row already minted for the successor: if it registered, its own
  // settle owns the loop; if it did not (the throw landed between the insert
  // and `registerActiveRun`), no done handler will ever settle it, so record
  // it failed here or the next retry would be refused by `runs.hasRunning`.
  const currentRunId = task.runId;
  if (currentRunId) {
    const current = await runs.get(currentRunId);
    if (current?.status === "running") {
      if (active.has(currentRunId)) return;
      await runs.update(currentRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      await tasks.update(taskId, { column: "blocked", runId: null });
    }
  }
  // Read, spend the attempt and write in one atomic step on the state read
  // inside it; `exhausted` is the marker as it stood before the spend.
  let exhausted: NonNullable<TaskHarnessState["allExhausted"]> | null = null;
  let attempts = 0;
  await updateTaskState(taskId, (state) => {
    const live = state?.allExhausted;
    if (!state || !live) return KEEP_TASK_STATE;
    exhausted = live;
    attempts = Math.min(live.attempts + 1, HARNESS_STACK_RETRY_MAX);
    return { ...state, allExhausted: { ...live, attempts, inFlight: false, nextAttemptAt: 0 } };
  });
  if (!exhausted) return;
  const spent = exhausted as NonNullable<TaskHarnessState["allExhausted"]>;
  if (attempts >= HARNESS_STACK_RETRY_MAX) {
    await endCleanRetry(taskId);
    cancelAutoRetry(taskId);
    return;
  }
  await planExhaustedTracked(
    taskId,
    {
      kind: "all-exhausted",
      earliestResetAtMs: spent.earliestResetAtMs,
      skipped: [],
    },
    Date.now(),
    // The attempt was already spent above; `planExhausted` must not add a
    // second one.
    { startedThisAttempt: false },
  );
}

/**
 * A Stop recorded on a swap or retry window (`swapCancelRequested`, because
 * `cancelRun` saw the window) that no exit of that window read. It must not
 * outlive the window: a later, unrelated limit would read it as "cancelled by
 * user" and skip its failover (review R-S14). It is not dropped either: the
 * exits that never read it (a deferral for live background agents, a
 * successor that failed to launch, a re-plan or a limit settlement that armed
 * a countdown, a failed move) would leave the task as if the Stop had never
 * been pressed (review R-S28). Taken while the claim is still held, call
 * after `swapWindowTaskIds.delete` and before `releaseStartingClaim`: the
 * Stop is marked on the claim too, so the release drops a waiting scheduled
 * account switch as stopped, as a Stop anywhere else does (review R-S2). A
 * deferred limit settlement consumes its own Stop. Returns whether one was
 * taken; {@link leftoverStopTarget} then names its run and
 * {@link replayLeftoverWindowStop} applies it.
 */
function takeLeftoverWindowStop(taskId: string): boolean {
  if (deferredLimitSettlements.has(taskId) || !swapCancelRequested.delete(taskId)) return false;
  pendingCancelTaskIds.add(taskId);
  return true;
}

/** The run a leftover window Stop was pressed against, read while the claim
 *  is still held so a start that follows the release cannot become it. */
async function leftoverStopTarget(taskId: string): Promise<string | null> {
  return (await tasks.get(taskId))?.runId ?? (await runs.latestForTask(taskId))?.id ?? null;
}

/**
 * After the claim's release: apply a leftover window Stop as if it were
 * pressed now (it ends an armed countdown, stops held background agents).
 * Skipped when something claimed the task or minted a new run after the
 * release: that start came after the Stop and is not what the user stopped
 * (review R-S1).
 */
async function replayLeftoverWindowStop(taskId: string, target: string | null): Promise<void> {
  if (!target) return;
  const current = (await tasks.get(taskId))?.runId ?? null;
  if (startingTaskIds.has(taskId) || (current != null && current !== target)) return;
  await cancelRun(target);
}

/**
 * The all-exhausted timer's handler. Re-picks a usable account (the current
 * one when its reset has expired), transfers the conversation when needed and
 * starts the retry run. The attempt cap counts only runs that actually start.
 */
async function fireHarnessAutoRetry(taskId: string): Promise<void> {
  if (harnessRetriesInFlight.has(taskId)) return;
  // A start/swap already owns the task; the timer must not mint a second
  // turn while that claim is live.
  if (startingTaskIds.has(taskId)) return;
  harnessRetriesInFlight.add(taskId);
  startingTaskIds.add(taskId);
  swapWindowTaskIds.add(taskId);
  try {
    await fireHarnessAutoRetryInner(taskId);
  } catch (err) {
    // The timer callback's own `.catch` only logs; recover the persisted
    // in-flight marker here or the task never retries again (R8-S2).
    console.warn(`[agetor] harness auto-retry failed for task ${taskId}:`, err);
    await recoverFailedHarnessAutoRetry(taskId);
  } finally {
    swapWindowTaskIds.delete(taskId);
    // A Stop recorded against this retry's window that nothing consumed is
    // replayed once the claim is released (review R-S14, R-S28).
    const stopLeft = takeLeftoverWindowStop(taskId);
    harnessRetriesInFlight.delete(taskId);
    try {
      const stopTarget = stopLeft ? await leftoverStopTarget(taskId) : null;
      await releaseStartingClaim(taskId);
      await replayLeftoverWindowStop(taskId, stopTarget);
      // Messages typed during the retry window drain on a live successor;
      // otherwise (re-armed, blocked, capped, stopped) they go to the tray now
      // (review M6).
      await stashHeldFollowUpsUnlessLive(taskId);
    } finally {
      // A retry successor that limited while this window was open settles now.
      runDeferredLimitSettlement(taskId);
    }
  }
}

/** A Stop the firing retry consumed before it had a successor: the countdown
 *  ends and the card stays where it is. No run will settle `cancelled` for it,
 *  so a pipeline helper is told here, before the countdown goes. */
async function endFiringRetryForStop(taskId: string, runId: string | undefined): Promise<void> {
  await reportHelperStopped(taskId);
  await cancelHarnessRetryForTask(taskId);
  if (runId) await saveStatusLineQuietly(runId, taskId, "cancelled by user during the account retry");
}

async function fireHarnessAutoRetryInner(taskId: string): Promise<void> {
  const task = await tasks.get(taskId);
  if (!task || task.archivedAt != null) {
    cancelAutoRetry(taskId);
    return;
  }
  const exhausted = task.harnessState?.allExhausted;
  if (!exhausted) return;
  if (exhausted.attempts >= HARNESS_STACK_RETRY_MAX) return;
  if (await runs.hasRunning(taskId) || await backgroundAgentsHoldTask(taskId)) {
    // A turn is live (an adopted continuation, a reattached run), or background
    // agents (after a succeeded or a failed turn) still run in the REPL a
    // retry on another account would drop: never mint
    // a second one, but do not consume the timer either — push it a short
    // backoff out so the countdown is still owned by a timer (review Q7). The
    // live run's own settle clears or re-plans the state.
    await deferAutoRetryNow(taskId);
    return;
  }
  if (task.column !== "blocked") {
    // The user moved the card out of `blocked` (contract C3, review M5): the
    // countdown no longer describes it. Never pull it back to `running`.
    await cancelHarnessRetryForTask(taskId);
    return;
  }
  const resolved = await harnessStacks.resolveForTask(task);
  if (!resolved) {
    // The stack is gone: this retry will never run.
    await endCleanRetry(taskId);
    await patchTaskState(taskId, { allExhausted: null });
    return;
  }
  await warmStackLogins(task);
  await harnessSwapSettleHook?.(taskId, task.runId ?? "", "retry-after-warm");
  // A plain Stop during the probe is recorded on this retry's window
  // (`swapCancelRequested`) and nothing else clears the countdown, so planning
  // on would re-arm it (a wait or none-usable plan). Settle it like the Stop
  // `beforeCommit` catches: the countdown ends, the card stays blocked.
  if (swapCancelRequested.delete(taskId)) {
    await endFiringRetryForStop(taskId, (await runs.latestForTask(taskId))?.id);
    return;
  }
  // The login probe awaited: a Stop, a column move, an archive or a manual
  // start may have cleared the countdown meanwhile. Plan from the live row, and
  // never re-arm a retry the user already ended.
  const live = await tasks.get(taskId);
  if (!live || live.archivedAt != null || live.column !== "blocked" || !live.harnessState?.allExhausted) return;
  if (await runs.hasRunning(taskId) || await backgroundAgentsHoldTask(taskId)) {
    await deferAutoRetryNow(taskId);
    return;
  }
  const liveResolved = await harnessStacks.resolveForTask(live);
  if (!liveResolved) {
    await endCleanRetry(taskId);
    await patchTaskState(taskId, { allExhausted: null });
    return;
  }
  const { stack, current } = liveResolved;
  const now = Date.now();
  const plan = await planRetryMember(live, { now });
  if (plan.kind !== "next") {
    await planExhaustedTracked(taskId, plan, now, { startedThisAttempt: false });
    return;
  }
  const toHarness = await resolveHarness(plan.member.harnessId);
  if (!toHarness) {
    await planExhaustedTracked(taskId, { kind: "none-usable", reasons: [{ harnessId: plan.member.harnessId, reason: "account no longer exists" }], earliestResetAtMs: null, skipped: [] }, Date.now(), { startedThisAttempt: false });
    return;
  }
  const fromHarness = await resolveHarness(current);
  const sameAccount = plan.member.harnessId === current;
  const fromKind = fromHarness?.kind ?? null;
  const column = fromKind ? harnessSessionColumnFor(fromKind) : null;
  const lastRun = await runs.latestForTask(taskId);
  // Same rule as the limit settlement: a conversation exists when this run
  // did work, a previous swap already copied one onto the current account, or
  // an earlier turn on this account recorded a session (a follow-up turn that
  // limits before its first tool call still has all its history).
  const preserveConversation = lastRun
    ? await conversationToPreserve(taskId, lastRun.id, current, column ?? (toHarness.kind === "codex" ? "codex_session_id" : "claude_session_id"))
    : false;
  const sessionId = preserveConversation && column ? await findLastSessionIdForHarness(taskId, column, current) : null;
  const position = stack.members.findIndex((m) => m.harnessId === toHarness.id);
  // Set by `beforeCommit` when a Stop recorded during the move aborted it.
  let retryStopped = false as boolean;

  // The retry is a swap too: the move refreshes the destination's config
  // before moving the conversation (a mirror failure is a warning, never a
  // block); a same-account retry resumes the existing session in place —
  // sending the original prompt on a fresh session would throw the
  // conversation away. Warnings become status lines on the successor run
  // (review R13-M2).
  const moved = await moveTaskToMember({
    taskId,
    stack,
    from: current,
    to: toHarness.id,
    sessionId,
    cwd: live.worktreePath ?? live.workdir,
    // A pipeline Stop, an archive or a column move during the mirror/transfer
    // awaits clears the exhausted state. Do not resurrect it: no retry may
    // start on a stopped run's behalf. A plain Stop in that window is
    // recorded on the swap (`swapCancelRequested`) and must stop the account
    // move itself, not only the successor spawned after it (R-S14). A freeze
    // leaves the schedule to the next owner's boot re-arm.
    beforeCommit: async () => {
      await harnessSwapSettleHook?.(taskId, lastRun?.id ?? "", "retry-before-commit");
      if (swapCancelRequested.delete(taskId)) {
        retryStopped = true;
        return false;
      }
      const beforeSpawn = await tasks.get(taskId);
      return Boolean(
        beforeSpawn
        && beforeSpawn.archivedAt == null
        && beforeSpawn.column === "blocked"
        && beforeSpawn.harnessState?.allExhausted
        && !launchesFrozenFlag,
      );
    },
    state: (state) => ({
      stackId: stack.id,
      position: position < 0 ? 0 : position,
      count: stack.members.length,
      tried: [],
      pendingSwap: null,
      // `inFlight` is persisted before the spawn so a crash here is
      // recoverable (`rearmAutoRetries`). `attempts` is NOT incremented:
      // `planExhausted` increments when this retry run itself returns to
      // exhausted, so the cap counts started retries rather than timer
      // firings. No `attemptRunId` yet — the successor stamps it right after
      // its run row exists, and a crash before that is a mid-spawn
      // interruption to re-arm, not a settle.
      allExhausted: { ...(state?.allExhausted ?? exhausted), inFlight: true, attemptRunId: undefined, nextAttemptAt: 0 },
      lastMove: null,
      ...(state?.scheduledSwitch ? { scheduledSwitch: state.scheduledSwitch } : {}),
    }),
  });
  if (moved.kind === "transfer-failed") {
    // The account has a recorded conversation, so "no-session" (the file is
    // gone) is not nothing-to-lose: never silently start fresh on the backup.
    // Same rule as the limit settlement and the manual swap.
    await blockStackTask(
      taskId,
      lastRun?.id ?? "",
      "harness-swap-failed",
      `could not move the conversation to ${toHarness.label}: ${moved.message}`,
      exhausted.reason === "no-usable-member"
        ? null
        : {
          reason: exhausted.reason,
          resetAtMs: null,
          message: "retrying after the quota reset",
          source: toHarness.kind === "codex" ? "codex-error" : "claude-api-error",
        },
    );
    return;
  }
  if (moved.kind === "aborted") {
    if (retryStopped) {
      // Settle like a user Stop on a blocked card with an armed retry: the
      // countdown and its exhausted state end, held messages go to the tray,
      // the card stays where it is and the task keeps its account.
      await endFiringRetryForStop(taskId, lastRun?.id);
      return;
    }
    if (!launchesFrozenFlag) cancelAutoRetry(taskId);
    return;
  }

  // The cooldown stays account-global: this account proved usable by being
  // selected, but another task may still be probing it. It clears on a
  // successful turn or its own reset.
  const transferredSessionId = moved.transferredSessionId;
  // See the limit settlement: Codex's live-turn follow-ups are queued as
  // their own turns, so only the first user text belongs to this retry.
  // After a failed retry spawn the latest run is the empty failed successor,
  // so a marked clean retry rebuilds its parts from the chain of the ORIGINAL
  // run instead (the follow-ups would be lost otherwise).
  const retryParts = exhausted.cleanRetryOf
    ? await cleanRetryChainParts(taskId, exhausted.cleanRetryOf)
    : cleanRetryPartsFromRows(lastRun ? await runs.mainUserRows(lastRun.id) : [], {
      firstOnly: fromKind !== "claude-code",
    });
  const outcome = await spawnSwapContinuation({
    taskId,
    task: await tasks.get(taskId) ?? task,
    from: current,
    fromLabel: await harnessLabelOf(current),
    to: toHarness.id,
    toLabel: toHarness.label,
    oldRunId: lastRun?.id ?? "",
    signal: {
      reason: exhausted.reason === "no-usable-member" ? "quota" : exhausted.reason,
      resetAtMs: null,
      message: "retrying after the quota reset",
      source: toHarness.kind === "codex" ? "codex-error" : "claude-api-error",
    },
    transferredSessionId,
    hasToolUse: preserveConversation && transferredSessionId !== null,
    notes: moved.warnings,
    cleanRetryText: retryParts.length > 0 ? retryParts.join("\n\n") : live.prompt,
    cleanRetryParts: retryParts,
    position: position + 1,
    count: stack.members.length,
    sameAccount,
    historyTrigger: "retry",
  });
  const after = (await tasks.get(taskId))?.harnessState;
  if (!after) return;
  if (outcome === "started") {
    // Keep `inFlight` true for the whole life of the successor run. It is the
    // only marker `settleHarnessStateAndFollowUps` reads to end the loop when
    // the retry itself fails for a non-limit reason (spawn error, session
    // death, an ordinary failure). Clearing it here disarmed that guard and
    // left the task on "Retrying…" with `nextAttemptAt: 0` and no timer. The
    // successor's own settle clears `allExhausted` on success/cancel and
    // re-arms it through `planExhausted` when it hits another limit, so the
    // marker is always owned by a real run.
    return;
  }
  if (outcome === "stopped") {
    // A user Stop (or an archive/replace) ended the retry loop; the successor
    // helper already cleared `allExhausted`. Nothing more to schedule.
    return;
  }
  // A hard block from `blockStackTask` (the destination account vanished)
  // clears `allExhausted` outright. That is terminal: re-arming here would
  // reset the attempt count and loop against a stack that cannot serve the
  // task.
  if (!after.allExhausted) {
    cancelAutoRetry(taskId);
    return;
  }
  // The spawn failed. Spend the attempt so a permanently broken destination
  // reaches the visible cap instead of retrying forever, then re-arm.
  const retryAttempts = after.allExhausted.attempts + 1;
  if (retryAttempts >= HARNESS_STACK_RETRY_MAX) {
    // The cap ends the retry without running it: its follow-ups go to the tray.
    await endCleanRetry(taskId);
    await patchTaskState(taskId, (state) => (
      state.allExhausted
        ? { allExhausted: { ...state.allExhausted, attempts: HARNESS_STACK_RETRY_MAX, inFlight: false, nextAttemptAt: 0, cleanRetryOf: undefined } }
        : {}
    ));
    if (lastRun) await saveStatusLineQuietly(lastRun.id, taskId, formatStackExhausted({ nextAttemptAt: 0, attempts: HARNESS_STACK_RETRY_MAX, max: HARNESS_STACK_RETRY_MAX }));
    return;
  }
  await planExhaustedTracked(
    taskId,
    { kind: "all-exhausted", earliestResetAtMs: after.allExhausted.earliestResetAtMs ?? null, skipped: [] },
    Date.now(),
    { startedThisAttempt: true },
  );
}

setHarnessFailoverHooks({
  onAutoRetry: fireHarnessAutoRetry,
  onReconcileSwap: reconcileHarnessSwap,
  // The timer must not be consumed while an ordinary start or another swap
  // holds the task's start claim (R17-S3): the failover engine re-arms a
  // short backoff instead, so a prepare that then fails cannot strand the
  // persisted countdown with no timer.
  canAutoRetry: (taskId) => !startingTaskIds.has(taskId) && !harnessRetriesInFlight.has(taskId),
  // A REPL hosting background agents is live, whether the turn that left
  // them succeeded or failed; a manual prepare must not move it (Q6).
  isTaskHeld: (taskId) => backgroundAgentsHoldTask(taskId),
  onScheduledSwitchDropped: async (taskId, line) => {
    const runId = await noteRunIdOf(taskId);
    if (runId) await saveStatusLineQuietly(runId, taskId, line);
  },
});

/**
 * A cooldown row of `harnessId` was cleared by the user: every blocked stack
 * task waiting on a limit gets its member reasons refreshed and its retry
 * countdown re-armed a short backoff out, so the cleared account is tried
 * soon instead of at the old reset time. An attempt is not spent. A task that
 * is mid-retry, blocked for lack of any usable member (nothing a cooldown
 * clear fixes), past the attempt cap, or archived is left alone. Returns how
 * many tasks were re-armed.
 */
export async function rearmRetriesAfterCooldownClear(harnessId: string): Promise<number> {
  let count = 0;
  for (const task of await tasks.list()) {
    const ex = task.harnessState?.allExhausted;
    if (!ex || ex.inFlight || ex.reason === "no-usable-member") continue;
    if (task.archivedAt != null || ex.attempts >= HARNESS_STACK_RETRY_MAX) continue;
    const resolved = await harnessStacks.resolveForTask(task);
    if (!resolved || !resolved.stack.members.some((m) => m.harnessId === harnessId)) continue;
    const now = Date.now();
    const at = now + retryMinMs();
    const memberReasons = await memberReasonsFor(resolved.stack, task, now, { includeCurrent: true });
    await patchTaskState(task.id, (state) => (
      state.allExhausted
        ? {
          allExhausted: {
            ...state.allExhausted,
            nextAttemptAt: at,
            ...(memberReasons.length > 0 ? { memberReasons } : {}),
          },
        }
        : {}
    ));
    armAutoRetry(task.id, at);
    const label = (await harnesses.getByIdOrKind(harnessId))?.label ?? harnessId;
    const runId = await noteRunIdOf(task.id);
    if (runId) await saveStatusLineQuietly(runId, task.id, `cooldown cleared on ${label} — retrying soon`);
    count++;
  }
  return count;
}

/**
 * Stop a task whose background agents still run with no turn in flight (see
 * `backgroundAgentsHoldTask`): its terminal run succeeded (held in `running`)
 * or failed (an API error left the card `blocked`), so there's no
 * `active` handle to kill. Interrupt the live session and orphan the agents'
 * rows. Nothing here moves the card or touches the run: the settle hook's
 * `maybeReleaseHeldTask` advances only a held `running` card to `review`, and
 * a failed card stays where its turn end put it. Shared by `cancelRun` (Stop
 * button) and `archiveTask` (`stopRun`).
 */
async function stopHeldTask(taskId: string, reason: string): Promise<void> {
  await stashSwapFollowUps(taskId);
  await dropScheduledSwitch(taskId, "scheduled account switch cancelled (stopped)");
  cancelPendingForTask(taskId, reason);
  // An OpenCode task on the agetor-owned server has no claude session to
  // interrupt: Stop ends the handle still listening for its background
  // subagents (which interrupts them) and retires their rows to release the
  // hold. Whatever the server runs on the session afterwards is a wake like
  // any other (plan R3): it becomes a run and pulls the card back.
  if (await isOpencodeServerTask(taskId)) {
    noteOpencodeStopRequested(taskId);
    dropDeferredOpencodeWake(taskId);
    await disposeLingeringOpencodeTurns(taskId);
    await orphanRunningOpencodeSubagents(taskId, reason);
    return;
  }
  // Ordering rule (§7 of the async-warmup plan): the interrupt must complete
  // — not fire-and-forget — before this returns, matching `deleteTask`'s and
  // `enqueueArchiveTeardown`'s kill-before-teardown discipline. Awaited here
  // rather than left as a bare call now that `interruptTaskSession` is async.
  // A task on an agent host: Stop asks the host to stop its background tasks and end the session (P19), and waits for it.
  // `interruptTaskSession` only knows the terminal's session and would leave the host and its commands running (T33 F-A).
  if (sdkDriverEnabled()) {
    userStoppedHeldTasks.add(taskId);
    try {
      if (await stopSdkHeldWork(taskId)) {
        await orphanRunningSubagents(taskId);
        // The host is gone, and so is its hold: release a held card now, whichever of its exit and this call came first.
        await maybeReleaseHeldTask(taskId, { stopped: true });
        return;
      }
    } finally {
      userStoppedHeldTasks.delete(taskId);
    }
  }
  await interruptTaskSession(taskId);
  await orphanRunningSubagents(taskId);
}

export async function cancelRun(runId: string): Promise<boolean> {
  const h = active.get(runId);
  if (!h) {
    // A held task (turn succeeded, background agents still running) has no
    // `active` handle — `attachDoneHandler` dropped it before parking the card
    // in `running`. Its Stop button must still do something, or a background
    // agent that wedges without dying leaves the user no way out short of a
    // restart. Interrupt the live session and release the hold; the run itself
    // already succeeded, so the card advances to `review`. A turn that FAILED
    // with its background agents still running is stopped the same way (the
    // card stays where its failure put it).
    const taskId = (await runs.get(runId))?.taskId;
    if (!taskId) return false;
    // A run still waiting for the user's answer about a folder (§7.3): its card goes and the spawn ends as cancelled.
    if (sdkDriverEnabled() && await withdrawClaudeTrust(runId)) {
      cancelPendingForTask(taskId, "cancelled by user");
      return true;
    }
    // This process is handing off (`freezeLaunches`) and the settlement
    // already left its persisted swap for the next owner (no claim holds the
    // task any more): nothing here would ever read a recorded Stop, and the
    // next owner's boot would finish the swap the user just stopped. Settle
    // the Stop now, as a Stop before the successor existed (review N1).
    const leftSwap = (await tasks.get(taskId))?.harnessState?.pendingSwap;
    if (leftSwap && !leftSwap.manual && launchesFrozenFlag && !startingTaskIds.has(taskId)) {
      cancelPendingForTask(taskId, "cancelled by user");
      await abortSwapForUserStop(taskId, leftSwap.runId);
      return true;
    }
    // A swap between the old run's failure and the successor's spawn: record
    // the stop so `spawnSwapContinuation` cancels the successor instead of
    // launching it on the backup account.
    //
    // `swapWindowTaskIds` also covers the first stretch of the settlement —
    // after `active.delete`, before `pendingSwap` is persisted — where
    // `pendingCancelRunIds.add(oldRunId)` below would target a run nothing
    // ever spawns again and silently lose the Stop.
    const pendingSwapOfTask = (await tasks.get(taskId))?.harnessState?.pendingSwap;
    if ((pendingSwapOfTask && !pendingSwapOfTask.manual) || swapWindowTaskIds.has(taskId)) {
      swapCancelRequested.add(taskId);
      await stashSwapFollowUps(taskId);
      cancelPendingForTask(taskId, "cancelled by user");
      return true;
    }
    // A manual / scheduled / switch-now account switch is copying the
    // conversation. It is not aborted mid-copy (the move finishes), but what
    // was queued or held for the task goes to the tray instead of draining
    // onto the new account; the flag dies with the switch's claim.
    if (accountSwitchTaskIds.has(taskId)) {
      switchStopRequested.add(taskId);
      await stashSwapFollowUps(taskId);
      cancelPendingForTask(taskId, "cancelled by user");
      return true;
    }
    if (await backgroundAgentsHoldTask(taskId)) {
      // A start holds the task's claim and has not minted its run yet (a
      // Run's pre-flight, a follow-up's spawn): the Stop is meant for the turn
      // it is about to start. Record it against the claim, as
      // `cancelLiveRunOfTask` does, so that turn is killed instead of
      // registering. Interrupting the REPL here would land a Ctrl+C just
      // before the new turn's paste and let the turn go ahead.
      if (startingTaskIds.has(taskId)) {
        pendingCancelTaskIds.add(taskId);
        cancelPendingForTask(taskId, "cancelled by user");
        return true;
      }
      // Before the interrupt: the runner queues its record of the stop
      // ahead of the settle the hold's release triggers. A held SUCCEEDED
      // step is still unsettled for the runner. A failed turn already settled
      // its step, but not a helper whose continuation is still pending: this
      // Stop is that helper's outcome, as in the branches below.
      if (await isHeldByBackgroundAgents(taskId)) {
        await reportHeldStepStopped(taskId);
      } else if (fxAutoResumeTimers.has(taskId)
        || (await hasPendingHarnessRetry(taskId) && !await runs.hasRunning(taskId))) {
        await reportHelperStopped(taskId);
      }
      await stopHeldTask(taskId, "cancelled by user");
      // A failed turn can also have left an armed all-exhausted retry or an
      // fx auto-resume: the Stop ends those too, as it would without agents.
      if (await hasPendingHarnessRetry(taskId) && !await runs.hasRunning(taskId)) await cancelHarnessRetryForTask(taskId);
      if (fxAutoResumeTimers.has(taskId)) await cancelFxAutoResume(taskId, "stopped");
      return true;
    }
    // A settled OpenCode turn may still be listening for its background
    // subagents with the task not held: Stop with no run active ends that too,
    // then goes on to the checks below: the Stop may also be meant for a
    // follow-up turn whose spawn is still pending (its run row is minted
    // before it registers). Awaited only when there is a linger, so any other
    // harness reaches `pendingCancelRunIds.add` below without yielding first.
    let endedLinger = false;
    if (liveLingeringOpencodeTurns(taskId).length > 0) {
      noteOpencodeStopRequested(taskId);
      await disposeLingeringOpencodeTurns(taskId);
      endedLinger = true;
      // The pending spawn may have registered while the dispose was awaited.
      const registered = active.get(runId);
      if (registered) {
        await stopActiveHandle(registered, "cancelled by user");
        return true;
      }
    }
    // A paused fx task has no `active` handle either — there's no live
    // process to interrupt — but Stop should still do something when a
    // pending auto-resume timer is what's left to act on (plan §3 T2 item 8):
    // cancel the schedule rather than reporting failure.
    if (fxAutoResumeTimers.has(taskId)) {
      // A pipeline helper has no run left to settle `cancelled`: tell the
      // runner it was stopped, before the schedule goes, so that is what its
      // round records.
      await reportHelperStopped(taskId);
      return await cancelFxAutoResume(taskId, "stopped") || endedLinger;
    }
    // A blocked stack task waiting on an armed all-exhausted retry has no run
    // to kill either: Stop cancels the countdown, so nothing starts after the
    // user asked for silence (review M5). The card stays where it is.
    if (await hasPendingHarnessRetry(taskId) && !await runs.hasRunning(taskId)) {
      // As for the fx schedule above, before the countdown goes.
      await reportHelperStopped(taskId);
      return (await cancelHarnessRetryForTask(taskId)) || endedLinger;
    }
    // Bounded-spawn pending window: the run is the task's current run and
    // still `running`, but its agent hasn't registered yet. Record the
    // cancel for the continuation (see `pendingCancelRunIds`) instead of
    // reporting "nothing to stop".
    const run = await runs.get(runId);
    const currentRunId = (await tasks.get(taskId))?.runId;
    // The spawn may have registered during the reads above: stop it now. The
    // registration and the spawn's consumption of a recorded Stop happen with
    // nothing awaited in between, so either this sees the handle or the spawn
    // sees the record below.
    const registeredNow = active.get(runId);
    if (registeredNow) {
      await stopActiveHandle(registeredNow, "cancelled by user");
      return true;
    }
    if (run && run.status === "running" && currentRunId === runId) {
      pendingCancelRunIds.add(runId);
      dropDeferredOpencodeWake(taskId);
      cancelPendingForTask(taskId, "cancelled by user");
      return true;
    }
    return endedLinger;
  }
  // Stop targets the whole task, not just one run.
  await stopActiveHandle(h, "cancelled by user");
  return true;
}

/**
 * Stop whatever run of `taskId` is live — the pipeline Stop's counterpart of
 * {@link isAnyRunOfTaskLive}. Tries the task's current run first (which also
 * covers a held task and a bounded-spawn pending window, see `cancelRun`);
 * when that has nothing to stop, the newest run still registered in `active`
 * (a displaced continuation). Only ONE run is cancelled: `stopActiveHandle`
 * already flags every handle of the task cancelled, and for claude every run
 * of a task shares one tmux session, where a second Ctrl+C on an idle prompt
 * would exit the REPL. When the task only holds a spawn claim (no run minted
 * yet), the Stop is recorded against the claim instead
 * ({@link pendingCancelTaskIds}). Returns whether anything was stopped.
 */
export async function cancelLiveRunOfTask(taskId: string): Promise<boolean> {
  const currentRunId = (await tasks.get(taskId))?.runId;
  if (currentRunId && (await cancelRun(currentRunId))) return true;
  let newest: string | null = null;
  // `active` is a Map: insertion order is registration order, newest last.
  for (const [runId, handle] of active) {
    if (handle.taskId === taskId && runId !== currentRunId) newest = runId;
  }
  if (newest && (await cancelRun(newest))) return true;
  // A spawn holds the task's claim but hasn't minted its run yet (codex's
  // per-model CLI floor probe runs inside the claim, before the insert):
  // there is no run to cancel, so record the Stop against the claim. The
  // spawn path hands it to the run it mints (`adoptPendingTaskCancel`).
  if (startingTaskIds.has(taskId)) {
    pendingCancelTaskIds.add(taskId);
    cancelPendingForTask(taskId, "cancelled by user");
    return true;
  }
  return false;
}

/**
 * `delivered: false` normally means dispatch never happened at all (task/run
 * not found, worktree restore failed, unknown agent kind). For claude-code,
 * `sendTurnInExistingSession` now AWAITS the paste's real `PasteOutcome`
 * (docs/plans/model-effort-local-command-turns.md §10, "withheld sends
 * surface at the HTTP layer") before resolving, so a THIRD case reaches this
 * type: the message WAS recorded (the optimistic "user" bubble is already in
 * the transcript, and — for an idle send — a new run row exists and the task
 * moved to `running`) but the actual paste never reached claude because a
 * blocking modal was still on the pane. That case sets `withheld: true`, and
 * `handlePasteWithheld` has already tried to re-stash the text into the
 * task's backlog tray and left its own status breadcrumb on the run by the
 * time this resolves, so the caller doesn't need to do anything further with
 * the text itself, just tell the user their message didn't reach the agent.
 * `savedToBacklog` reports that re-stash truthfully: `false` when it was
 * skipped because the task was deleted or archived underneath the send, and
 * always for a verbatim send, which is never stashed ({@link SendInputOptions}).
 * A genuine tmux subprocess failure (not a modal
 * withhold) keeps this plain `{ delivered: false, reason }` shape with no
 * `withheld`/`savedToBacklog` flags.
 *
 * `unresolvedRefs` (delivered variant only, omitted when empty): the raw
 * `@`-tokens (`token.raw` — e.g. `@nope.md`, `@"my file.md"`) the send-time
 * expansion left verbatim because they didn't resolve against this task's
 * cwd — a typo, a file not present in this cwd's tree, or an `@name`
 * extension mention (`@github`) are all indistinguishable here; the server
 * reports the fact, callers decide what's noise.
 *
 * `pending` (delivered variant only, omitted whenever falsy): set when the
 * send hadn't finished within `SPAWN_RESPONSE_BUDGET_MS` — see that
 * constant's doc. Two producers:
 *   - claude's dead/no-session mint path (`sendClaudeTurn` →
 *     `spawnResumedSession`) responded before its underlying `claude
 *     --resume` spawn settled: the run row, the `running` column flip and
 *     the `user` event are already persisted, `runId` names the new run, and
 *     the spawn keeps running detached;
 *   - `sendInput` itself, for ANY slow pre-dispatch work (the codex CLI
 *     floor probe, waiting out a deferred archive teardown, restoring a
 *     detached worktree, `@`-expansion, the dispatch). Here nothing is
 *     promised to be persisted yet and `runId` is the run the message was
 *     ADDRESSED to, not necessarily a new turn's run.
 * Either way this is still `delivered: true`, not a new outcome kind. A
 * pending answer cannot carry a later failure, so if the detached work ends
 * in a refusal the raw (pre-expansion) message is re-stashed into the task's
 * backlog tray and a live-only `send-failed` event is emitted — the CLI's
 * `send` cannot observe that. A send that settles inside the budget never
 * sets `pending` unless the claude mint path did.
 */
export type SendInputResult =
  | { delivered: true; runId: string; unresolvedRefs?: string[]; pending?: true }
  | { delivered: false; reason: string; withheld?: true; savedToBacklog?: boolean; busy?: true };

/**
 * `SendInputResult.busy` — set ONLY by an idle-only send (`opts.onlyIfIdle`
 * or `opts.verbatim` on {@link sendInput}) that was refused because the task
 * still had a live run (or, for claude, a turn in flight / queued / awaiting a
 * continuation's content), or, verbatim only, because an account switch would
 * have held it. A busy refusal has no side effects: no run row, no `user` event,
 * no queue entry, no steer, no backlog stash, no un-archive. The pipeline
 * runner asks for this for its handoff reminder (a reminder pasted into a
 * working session is folded into a turn that would have produced the handoff
 * anyway, or splits it), its Resume Return and its helper results; every other
 * caller omits the option and keeps its fold/queue/steer behavior.
 */
const IDLE_ONLY_BUSY_REASON = "the agent is busy with a turn — not sent";
function idleOnlyBusyResult(): SendInputResult {
  return { delivered: false, busy: true, reason: IDLE_ONLY_BUSY_REASON };
}

/**
 * What a send answers once launches are frozen ({@link freezeLaunches}). An
 * idle-only send also reads `busy`, so the pipeline runner retries its
 * reminder with the next owner instead of blocking the step. Shared by
 * `sendInput`'s entry check and the re-checks that follow its awaits.
 */
function frozenSendResult(onlyIfIdle: boolean): SendInputResult {
  return onlyIfIdle
    ? { delivered: false, busy: true, reason: LAUNCHES_FROZEN_REASON }
    : { delivered: false, reason: LAUNCHES_FROZEN_REASON };
}

/** A send's answer when the task was archived while it was still awaiting. */
const SEND_ARCHIVED_REASON = "task was archived before the message could be sent";

/** What a per-kind `send*Turn` helper returns for an idle-only send it
 *  refused (see {@link SendInputResult}'s `busy`). */
interface IdleOnlyBusy {
  busy: true;
}
function isIdleOnlyBusy(value: unknown): value is IdleOnlyBusy {
  return typeof value === "object" && value !== null && (value as { busy?: unknown }).busy === true;
}

/** A cursor follow-up minted a run and then killed it before the child
 *  was registered. Distinct from a `null` start-claim conflict. */
type CursorTurnMiss = { declined: string };

function isCursorTurnMiss(value: unknown): value is CursorTurnMiss {
  return typeof value === "object" && value !== null && typeof (value as { declined?: unknown }).declined === "string"
    && (value as { busy?: unknown }).busy !== true;
}

/**
 * Forward a line of user-supplied input to the agent. Behavior depends on
 * agent kind:
 *
 *   • claude-code: when the session is idle, each user message is its own
 *     turn → its own run row (paste into the live tmux session + a new turn
 *     slot via `sendTurn`). When a turn is already in flight, the message is
 *     *folded* into the active run instead (`pasteFollowUp` — paste into the
 *     session, record a user event on the current run, no new row/slot). This
 *     keeps at most one in-flight run per task so claude coalescing queued
 *     messages can't strand surplus run rows in `running`. See
 *     `sendTurnInExistingSession`.
 *
 *   • codex: each follow-up is queued and spawned as its own `codex exec
 *     resume <thread_id>` turn once the active turn resolves — codex `exec`
 *     is a one-shot process, not a REPL, so there's no live stdin to write
 *     to mid-turn. See `sendCodexTurn`/`drainCodexQueue`.
 *
 *   • cursor: same queue-and-resume shape as codex (`sendCursorTurn`/
 *     `drainCursorQueue`). Each queued follow-up is a new `cursor-agent acp`
 *     child that resumes with `session/load` of the stored session id.
 *     Cursor is one-shot per turn.
 *
 *   • gemini: same queue-and-resume shape as codex (`sendGeminiTurn`/
 *     `drainGeminiQueue`), spawning `gemini --resume <session-id>` for each
 *     queued follow-up — gemini's CLI is one-shot per turn too.
 *
 *   • fx: same queue-and-resume shape as codex/cursor/gemini (`sendFxTurn`/
 *     `drainFxQueue`), resuming via fx's ACP session id for each queued
 *     follow-up — fx has no persistent REPL either (see fx-acp.ts). On fx
 *     0.0.13 or later a message sent while a turn runs steers that turn
 *     instead (`ActiveRun.steer`, no new run row) when nothing is queued
 *     ahead of it; a steer fx drops is re-queued in send order
 *     (`fxSteerDroppedHandler`).
 *
 *   • antigravity: the fx shape (`sendAntigravityTurn`/
 *     `drainAntigravityQueue`): a message sent while a turn runs steers it
 *     (`ActiveRun.steerAcked`) when nothing is queued ahead of it; one `agy`
 *     doesn't take is re-queued in send order (`requeueAntigravitySteer`), and
 *     one it takes and then loses with the turn goes to the backlog tray, never
 *     sent again (`stashUnfinishedAntigravitySteers`). Each queued follow-up is
 *     a new `agy acp` child that resumes the session.
 *
 * Archived / detached-worktree restore: a message to an archived task
 * auto-unarchives it (sending is an unambiguous signal of continued
 * interest), and if the task's worktree was detached (by archive) or is
 * otherwise missing on disk, it's rematerialized via `prepareWorkdir` before
 * dispatch — same deterministic path, branch, and history, so the resumed
 * turn lands in the same place the agent left off. A hard restore failure
 * (e.g. the branch was deleted or checked out elsewhere) is surfaced as a
 * `delivered: false` result rather than silently falling back to an
 * unisolated cwd.
 *
 * Bounded wait (opt-in, `opts.bounded`): only the HTTP route
 * (`POST /runs/:id/input`) passes it, because only there is a held promise a
 * held connection out of the webview's ~6-per-host budget. Internal callers
 * (the pipeline handoff reminder, cursor plan approval, the ask-card
 * fallback message) await the REAL outcome: they act on `delivered`, and a
 * budget-expired `{ delivered: true, pending: true }` would read as success
 * for a send that is about to be withheld (`PASTE_MODAL_GRACE_MS` equals the
 * budget, so every withheld claude paste would) or refused. When bounded,
 * this promise never stays open past `SPAWN_RESPONSE_BUDGET_MS`
 * (measured from the call). Only the cheap `run not found` / `task not found`
 * refusals are answered synchronously; everything after them — the codex CLI
 * floor check, `pendingTeardown`, the pipeline-step guard, the worktree
 * restore, `@`-expansion, the argv-overage re-check and the per-kind dispatch
 * (including claude's `claude --resume` mint, which has taken 5-30s in
 * practice) — runs as `sendInputInner`, raced against the budget. Settled in
 * time → its result is returned unchanged. Otherwise this resolves
 * `{ delivered: true, runId, pending: true }` and the work continues
 * detached. `runId` is the run this message minted when the dispatch got as
 * far as minting one (claude's idle mint persists the run row and points
 * `task.runId` at it before the spawn), else the run the message was
 * addressed to — see `pendingRunIdFor`. A late refusal is
 * handled by `settleLateSend` (raw message re-stashed into the backlog +
 * `send-failed` event).
 *
 * Ordering guarantee kept from before the split: the codex floor check runs
 * BEFORE the archived-task auto-unarchive (both inside `sendInputInner`, in
 * that order), so a send the CLI floor refuses — even a late-refused one —
 * never un-archives the task or re-creates its worktree.
 *
 * Idle-only (opt-in, `opts.onlyIfIdle`): refuse with `{ delivered: false,
 * busy: true }` instead of folding/queueing/steering when the task still has
 * a live run — see {@link SendInputResult}. Only the pipeline runner passes it
 * (docs/plans/handoff-identification-fix.md RC4/D6); the HTTP route, cursor
 * plan approval and the ask-card fallback do not.
 * Checked twice: a cheap early pre-check at the top of `sendInputInner`
 * (before the un-archive, teardown wait and worktree restore, so a refusal
 * never causes those side effects), and the authoritative one inside each
 * kind's `send*Turn` helper, in the same synchronous section as its busy/idle
 * decision.
 *
 * Verbatim (`opts.verbatim`): the text reaches the agent exactly as given,
 * with no `@`-token expansion — see {@link SendInputOptions}.
 */
export async function sendInput(
  runId: string,
  line: string,
  opts: SendInputOptions = {},
): Promise<SendInputResult> {
  return sendInputWith(runId, line, opts, {});
}

/** Options of {@link sendInput}. Set by code in this process only: no route
 *  forwards any of them from a request. */
export interface SendInputOptions {
  /** Answer within `SPAWN_RESPONSE_BUDGET_MS`, with `pending: true`. */
  bounded?: boolean;
  /** Refuse (`busy`) instead of folding into, queueing behind or steering a
   *  live turn. */
  onlyIfIdle?: boolean;
  /**
   * For a message composed from agent-written text (the pipeline runner's
   * helper results): nothing in it may be resolved on the agent's behalf, so
   * no `@`-token is expanded. A copy kept for later would come back through an
   * ordinary send, which does expand, so a verbatim send is also idle-only,
   * never held through an account switch and never stashed in the backlog
   * tray. Its sender sends it again. It skips the `bounded` race, but a send
   * that has to start a new claude session can still answer `pending` (that
   * spawn is always bounded); a spawn that then fails settles its run failed
   * like any turn's.
   */
  verbatim?: boolean;
}

/**
 * Agetor-internal capabilities of {@link sendInputWith}, never reachable from
 * a caller of the exported `sendInput` (the HTTP route, the CLI, the tray):
 *  - `allowHiddenContinuation`: agetor's own clean-retry remainder (N2) goes
 *    out as the hidden wrapper the S1 refusal keeps every user path from
 *    sending;
 *  - `bypassSwapHold`: delivering a held message to the live successor while
 *    the swap window is still open (R-S13) — through the hold it would only be
 *    queued again.
 */
interface SendInputInternal {
  allowHiddenContinuation?: boolean;
  bypassSwapHold?: boolean;
}

async function sendInputWith(
  runId: string,
  line: string,
  opts: SendInputOptions,
  internal: SendInputInternal,
): Promise<SendInputResult> {
  const verbatim = opts.verbatim === true;
  const onlyIfIdle = opts.onlyIfIdle === true || verbatim;
  const run = await runs.get(runId);
  if (!run) return { delivered: false, reason: "run not found" };
  const row = { task_id: run.taskId, agent: run.agent };

  const task = await tasks.get(row.task_id);
  if (!task) return { delivered: false, reason: "task not found" };
  if (launchesFrozenFlag) return frozenSendResult(onlyIfIdle);
  // Only agetor's own swap sends may produce the hidden continuation value;
  // every follow-up path (webview, CLI, tray, ask-card answers) funnels here
  // (review S1).
  if (!internal.allowHiddenContinuation && isHiddenContinuationUserText(line)) {
    return { delivered: false, reason: HIDDEN_CONTINUATION_REFUSAL };
  }

  // Everything past the two cheap lookups above — the codex floor probe, the
  // teardown wait, the worktree restore, `@`-expansion and the per-kind
  // dispatch — can take seconds on a cold or contended machine, and the HTTP
  // request that carries this call must not be held open for any of it (the
  // webview's connection budget is ~6 per host; see
  // `SPAWN_RESPONSE_BUDGET_MS`). So the whole tail runs as `sendInputInner`,
  // raced against that budget measured from here. Settled in time → its
  // result is returned byte-for-byte (including an inner `pending: true` the
  // claude mint path produced on its own). Not settled → the caller is told
  // `{ delivered: true, runId, pending: true }` NOW and the inner keeps
  // running detached; `settleLateSend` then turns a late failure into a
  // backlog re-stash plus a `send-failed` event so the message is never lost
  // silently. `rawLine` is the pre-expansion text — the same text a draft or
  // tray item was saved with, which is what the re-stash dedupes against.
  const rawLine = line;
  const sendStartedAt = Date.now();
  const inner = sendInputInner(row, task, line, { onlyIfIdle, verbatim, bypassSwapHold: internal.bypassSwapHold === true }).catch(
    (err): SendInputResult => ({
      delivered: false,
      reason: err instanceof Error ? err.message : String(err),
    }),
  );
  if (!opts.bounded || verbatim) return inner;
  const raced = await raceSpawnBudget(inner, SPAWN_RESPONSE_BUDGET_MS);
  if (raced.settled) return raced.value;
  void inner.then((result) => settleLateSend(row.task_id, rawLine, result)).catch((err) => {
    console.error(`[agetor] late send settle failed for task ${row.task_id}:`, err);
  });
  return { delivered: true, runId: await pendingRunIdFor(row.task_id, runId, sendStartedAt), pending: true };
}

/**
 * The `runId` a budget-expired `sendInput` reports. Claude's idle mint
 * (`spawnResumedSession`) persists the new run row and points `task.runId`
 * at it BEFORE its own (inner) budget race starts — and that inner race only
 * begins after the pre-dispatch awaits, so the outer race usually fires
 * first even though a new run already exists. Reporting the addressed run in
 * that case would hide the turn the caller's message just started, so: when
 * the task's current run is a different run created during this send, that
 * run is the answer; otherwise (nothing minted yet — still waiting on a
 * teardown, a restore, a floor probe — or a fold/queue path that never mints
 * synchronously) it is the run the message was addressed to.
 */
async function pendingRunIdFor(taskId: string, addressedRunId: string, sendStartedAt: number): Promise<string> {
  try {
    const current = (await tasks.get(taskId))?.runId;
    if (current && current !== addressedRunId) {
      const run = await runs.get(current);
      if (run && run.startedAt >= sendStartedAt) return current;
    }
  } catch (err) {
    console.warn(`[agetor] pending runId lookup failed for task ${taskId}:`, err);
  }
  return addressedRunId;
}

/**
 * Outcome handling for a `sendInput` that already answered `pending: true`
 * (see there): the HTTP response that could have carried a failure is gone,
 * so a refusal is converted into the two durable signals the sender can still
 * see — the message back in the task's backlog tray (unless the dispatch
 * itself already re-stashed it) and a live-only `send-failed` event the
 * webview toasts. A delivered result needs nothing; a withheld one already
 * went through `handlePasteWithheld`'s re-stash, whose outcome it carries as
 * `savedToBacklog`. That flag is reported truthfully either way:
 * `restashPasteWithheldText` skips a task that is gone or archived, in which
 * case the toast says the text was NOT saved.
 */
async function settleLateSend(taskId: string, rawLine: string, result: SendInputResult): Promise<void> {
  if (result.delivered) return;
  const savedToBacklog = result.withheld === true
    ? result.savedToBacklog === true
    : await restashPasteWithheldText(taskId, rawLine);
  await emitGlobal({ kind: "send-failed", taskId, reason: result.reason, savedToBacklog, ts: Date.now() });
}

/**
 * The budgeted tail of {@link sendInput}: everything after the cheap
 * `run not found` / `task not found` refusals. `row` and `task` are the
 * caller's lookups (the task snapshot is only used for the pre-flight checks;
 * later steps re-read it where a stale view would matter).
 */
async function sendInputInner(
  row: { task_id: string; agent: string },
  task: Task,
  line: string,
  { onlyIfIdle, verbatim, bypassSwapHold }: { onlyIfIdle: boolean; verbatim: boolean; bypassSwapHold: boolean },
): Promise<SendInputResult> {
  // The claim column, not the JSON blob. Migration 070 (and 078 for
  // OpenCode) leaves a duplicate's losing row with the provenance set and
  // the claim column NULL; Send would otherwise resume the winner's session.
  const imported = importedSessionOf(task);
  if (imported) {
    const heldElsewhere = imported.kind === "opencode"
      ? await tasks.importedOpencodeSessionHeldElsewhere(row.task_id, imported.sessionId)
      : await tasks.importedSessionHeldElsewhere(row.task_id, imported.sessionId);
    if (heldElsewhere) {
      return {
        delivered: false,
        reason: imported.kind === "opencode" ? IMPORTED_OPENCODE_HELD_ELSEWHERE : IMPORTED_CLAUDE_HELD_ELSEWHERE,
      };
    }
    if (imported.status === "importing") {
      return {
        delivered: false,
        reason: imported.kind === "opencode"
          ? "OpenCode history is still importing"
          : "still importing this session's history",
      };
    }
    if (imported.status === "failed") {
      return { delivered: false, reason: imported.error ?? "import failed" };
    }
  }

  // A same-stack account switch is copying the conversation or tearing the
  // old session down. Neither the old REPL (its turn is about to be dropped)
  // nor a fresh session (the handoff would displace it) may receive this
  // message. Declining is honest: nothing was delivered and the send can be
  // retried once the switch settles (review S3).
  if (switchNowTaskIds.has(row.task_id) && !bypassSwapHold) {
    // A held message is delivered, or stashed, as a typed one.
    if (verbatim) return idleOnlyBusyResult();
    // The claim belongs to "Switch to next account" (idle or at turn end):
    // hold the message like a swap window does and deliver it after the move
    // (a pipeline handoff reminder must not be refused and block its step).
    const heldRunId = (await tasks.get(row.task_id))?.runId ?? task.runId;
    if (!heldRunId) return { delivered: false, reason: "the task is starting" };
    const hidden = isHiddenContinuationUserText(line);
    pushSwapFollowUp(row.task_id, hidden ? stripHarnessStackContinuation(line) : line, hidden);
    return { delivered: true, runId: heldRunId };
  }
  if (accountSwitchTaskIds.has(row.task_id)) {
    return { delivered: false, reason: "switching accounts — try again in a moment" };
  }

  // Idle-only early pre-check, BEFORE every side effect below (the archivedAt
  // clear, the teardown wait, the worktree restore). It is a cheap fast path,
  // not the decision: each kind's `send*Turn` re-checks in the same
  // synchronous section as its busy/idle decision, because a continuation can
  // still be adopted (or a turn started) during the awaits in between.
  if (onlyIfIdle && await isAnyRunOfTaskLive(row.task_id)) return idleOnlyBusyResult();

  // A run start or a harness-stack swap holds the task's claim: no competing
  // turn may be minted. Hold the text; `attachDoneHandler` drains it onto the
  // run that will actually execute it, so exactly one user bubble exists.
  // Writing one here too (on the OLD/displaced run) duplicated the message
  // once the drain sent it on the successor.
  if (swapWindowTaskIds.has(row.task_id) && !bypassSwapHold) {
    if (verbatim) return idleOnlyBusyResult();
    const heldRunId = (await tasks.get(row.task_id))?.runId ?? task.runId;
    if (!heldRunId) return { delivered: false, reason: "the task is starting" };
    // Only agetor's own hidden remainder can arrive here wrapped (the S1
    // refusal stops every user path): hold its words with the flag, so a
    // later stash restores plain text and a delivery re-wraps it once.
    const hidden = isHiddenContinuationUserText(line);
    pushSwapFollowUp(row.task_id, hidden ? stripHarnessStackContinuation(line) : line, hidden);
    // The response contract still names the run the message is addressed to;
    // it only becomes the successor's own bubble when the drain sends it.
    return { delivered: true, runId: heldRunId };
  }

  // Harness-stack prepare: a manual message on an account that left its stack
  // moves to a usable one first (a no-op for non-stack tasks and live runs).
  // The move awaits a mirror and a transcript copy, so it holds the task's
  // start claim throughout: an all-exhausted retry timer firing meanwhile
  // defers instead of minting a successor this move would then overwrite
  // (review S8). A claim someone else holds means a start/swap owns the task
  // and runs its own prepare; the per-kind dispatch below handles the message
  // against that owner as before.
  // The claim is re-checked after the stack lookup's await and taken in the
  // same synchronous step, so a start that claimed meanwhile is never shared
  // (and then released by this path's `finally`).
  if (
    !startingTaskIds.has(row.task_id)
    && (await harnessStacks.resolveForTask(task))
    && !startingTaskIds.has(row.task_id)
  ) {
    startingTaskIds.add(row.task_id);
    let prepared: Awaited<ReturnType<typeof prepareTaskHarness>>;
    try {
      prepared = await prepareTaskHarnessForUser(row.task_id, { manual: true });
      if (prepared.ok && prepared.moved) await dropSessionAfterAccountMove(row.task_id, prepared.moved.from);
    } finally {
      await releaseStartingClaim(row.task_id);
    }
    if (!prepared.ok) return { delivered: false, reason: prepared.error ?? "no usable account in this stack" };
    if (prepared.moved) {
      task = await tasks.get(row.task_id) ?? task;
      const noteRunId = task.runId;
      if (noteRunId) for (const warning of prepared.warnings ?? []) await saveStatusLineQuietly(noteRunId, row.task_id, warning);
    }
  }

  // Pre-flight 1b for a floored one-shot kind (codex, copilot) BEFORE any side effect
  // below — the archivedAt clear and the worktree restore both mutate state,
  // and a follow-up the CLI floor is going to refuse must not un-archive the
  // task or re-create its worktree on the way to that refusal.
  // `spawnCodexTurnNow` re-checks right before minting the run (the model is
  // PATCH-able while a message sits in the queue), so this is the early
  // gate, not the only one.
  {
    const taskHarness = await resolveHarness(task.agent);
    if (taskHarness?.kind === "codex" || taskHarness?.kind === "copilot") {
      const floorError = await minCliVersionError(taskHarness, task.model ?? DEFAULT_MODEL[taskHarness.kind]);
      if (floorError !== null) return { delivered: false, reason: floorError };
    }
  }

  if (task.archivedAt != null) {
    await tasks.update(row.task_id, { archivedAt: null });
  }

  // Same race as unarchiveTask/startTask: a deferred archive teardown may
  // still be removing this task's worktree — let it finish before the
  // existsSync check decides whether a restore is needed.
  await pendingTeardown(row.task_id);

  // M-R5: a worktree-isolated pipeline step task shares its parent's worktree
  // (D2) — the same refusal `startTaskInner`'s M6 guard makes. Restoring it
  // from a follow-up send would hand this ONE step a private checkout
  // (`prepareWorkdir`'s materialize branch) instead of the shared one; only
  // the pipeline task's own Run/Retry re-materializes it.
  if (task.pipelineParentId && task.isolation === "worktree" && stepCheckoutMissing(task)) {
    return { delivered: false, reason: `${hiddenTaskNoun(task)}'s worktree is missing — run the pipeline task instead` };
  }

  // A follow-up only reaches a task that already has a run, so its
  // repositories are expected on disk: unlike unarchive, a multi task with
  // no recorded checkout is restored here too rather than spawned into a
  // workspace that doesn't exist.
  if (workdirNeedsRestore(task) || repositoriesNeverMaterialized(task)) {
    // Re-fetch so the restore sees the just-cleared archivedAt (prepareWorkdir
    // doesn't care about it, but keeping the object fresh avoids acting on a
    // stale snapshot).
    const fresh = await tasks.get(row.task_id) ?? task;
    try {
      const restored = await prepareTaskWorkdir(fresh);
      if ("error" in restored) {
        return { delivered: false, reason: `worktree restore failed: ${restored.error}` };
      }
      await noteRestoredCheckout(fresh.id, restored);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { delivered: false, reason: `worktree restore failed: ${msg}` };
    }
  }

  // Single choke point for `@`-token expansion on every follow-up path:
  // webview sends, the backlog tray, the diff composer, ask-card free-text
  // answers, and the CLI all funnel through `sendInput`, so expanding here
  // once — rather than in each per-kind `send*Turn` below — covers all of
  // them with no per-caller change. A verbatim send is the one that is not
  // expanded. Re-read the task (rather than reuse the
  // `task` fetched above) because the worktree-restore branch just above may
  // have materialized `worktreePath` for the first time; a stale read would
  // expand against a cwd that didn't exist yet.
  const cwdTask = await tasks.get(row.task_id) ?? task;
  // Keep the pre-expansion text around: a claude paste that gets withheld by
  // the modal guard re-stashes into the task's backlog tray (see
  // `handlePasteWithheld`/`restashPasteWithheldText`), and that re-stash must
  // dedupe against the RAW `@token` text a draft/tray item was saved with
  // (plan §3.2) — re-stashing the EXPANDED absolute-path text would never
  // match, producing a duplicate backlog entry every time the same message is
  // retried (R2, code review).
  const rawLine = line;
  // Resolved through the disclaimed task-dir helper (D25), same as `startTask`.
  const expanded = verbatim
    ? { text: line, unresolved: [] }
    : await expandAtReferencesDetailedAsync(line, cwdTask.worktreePath ?? cwdTask.workdir, resolveAtPathsInTaskDir);
  line = expanded.text;
  const unresolvedRefs = expanded.unresolved;

  const harness = await resolveHarness(row.agent);
  const kind = harness?.kind;

  // Re-check the argv-launch budget AFTER expansion, mirroring `startTask`'s
  // pre-check (R5, code review): expanding a handful of short `@tokens` into
  // long absolute paths can push a follow-up over gemini's one-shot argv cap
  // even though the raw text the user typed comfortably fit under it. Must
  // run before the per-kind dispatch below — once a kind's `send*Turn` is
  // called it may already queue behind (or fold into) a live session with no
  // way to un-send. A prompt that was ALREADY over budget with no `@` tokens
  // involved (`rawOverage` truthy too) is left alone here, same as
  // `startTask`'s identical carve-out.
  if (kind) {
    const expandedOverage = promptByteOverage(kind, line);
    const rawOverage = line === rawLine ? expandedOverage : promptByteOverage(kind, rawLine);
    if (expandedOverage && !rawOverage) {
      return {
        delivered: false,
        reason:
          `message is ${expandedOverage.bytes - expandedOverage.limit} bytes over `
          + `${harness?.label ?? row.agent}'s ${expandedOverage.limit}-byte launch limit after expanding `
          + `@ file references — shorten it or reference fewer files`,
      };
    }
  }

  // Archive can land while this send is already inside an await —
  // `pendingTeardown`, the missing-worktree restore, or `@` expansion.
  // The unarchive above already ran, and `pendingTeardown` only waits on
  // the promise it captured, so a later archive's stamp is invisible
  // unless we read the row again in the same turn as the spawn. Spawning
  // anyway leaves an archived task with a live agent; the restart-followup
  // answer route then reports a failed delivery with no reason of its own.
  const readyToSpawn = await tasks.get(row.task_id);
  if (!readyToSpawn) return { delivered: false, reason: "task not found" };
  if (readyToSpawn.archivedAt != null) {
    return { delivered: false, reason: SEND_ARCHIVED_REASON };
  }
  // `sendInput` checked the freeze on entry, before every await above (the
  // codex floor probe, the teardown wait, the worktree restore, `@`
  // expansion). `freezeLaunches` may have landed during any of them, and a
  // claim taken after it is exactly what the exit would cut off. Checked here
  // in the same synchronous section as the dispatch — which, for every kind
  // but claude, goes straight on to its `startingTaskIds` claim; claude
  // re-checks after its own `has-session` await (`claudeSendRefusal`).
  if (launchesFrozenFlag) return frozenSendResult(onlyIfIdle);

  if (kind === "claude-code") {
    const result = await sendClaudeTurn(row.task_id, line, rawLine, onlyIfIdle, verbatim);
    if (!result) return { delivered: false, reason: "internal: task lookup failed" };
    if (!result.delivered) {
      if ("busy" in result) return idleOnlyBusyResult();
      if (result.withheld) {
        return {
          delivered: false,
          withheld: true,
          savedToBacklog: result.savedToBacklog,
          reason: verbatim
            ? "claude is waiting on a prompt"
            : result.savedToBacklog
            ? "claude is waiting on a prompt — your message was saved to the backlog tray"
            : "claude is waiting on a prompt — your message was not delivered, and the task was archived or deleted before it could be saved to the backlog tray",
        };
      }
      return { delivered: false, reason: result.reason };
    }
    return {
      delivered: true,
      runId: result.runId,
      ...(unresolvedRefs.length ? { unresolvedRefs } : {}),
      ...(result.pending ? { pending: true as const } : {}),
    };
  }
  // The four `send*Turn` helpers below return `null` in two cases: the task
  // vanished between `sendInput`'s own lookup above and their internal
  // re-fetch (a genuine, rare lookup race), or their `spawn*TurnNow` call
  // found `startingTaskIds` already claimed for this task and declined to
  // mint a second run rather than risk the double-mint race `startingTaskIds`
  // exists to close (see that set's doc, near `startTask`). The second case
  // is overwhelmingly the common one in practice, so the message leads with
  // it — matching the wording claude's own idle-mint guard already uses —
  // while still being accurate ("try again") for the rare lookup race too.
  if (kind === "codex") {
    const result = await sendCodexTurn(row.task_id, line, rawLine, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    // Pre-flight 1b refused the turn before any run row was minted (see
    // `minCliVersionError`) — surface its message as the decline reason.
    if (result !== null && typeof result === "object") return { delivered: false, reason: result.declined };
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  if (kind === "cursor") {
    const result = await sendCursorTurn(row.task_id, line, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    if (isCursorTurnMiss(result)) return { delivered: false, reason: result.declined };
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  if (kind === "gemini") {
    const result = await sendGeminiTurn(row.task_id, line, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  if (kind === "antigravity") {
    const result = await sendAntigravityTurn(row.task_id, line, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  if (kind === "opencode") {
    const result = await sendOpencodeTurn(row.task_id, line, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  if (kind === "copilot") {
    const result = await sendCopilotTurn(row.task_id, line, rawLine, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    // Pre-flight 1b refused the turn before any run row was minted.
    if (result !== null && typeof result === "object") return { delivered: false, reason: result.declined };
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  if (kind === "fx") {
    const result = await sendFxTurn(row.task_id, line, onlyIfIdle);
    if (isIdleOnlyBusy(result)) return idleOnlyBusyResult();
    return result
      ? { delivered: true, runId: result, ...(unresolvedRefs.length ? { unresolvedRefs } : {}) }
      : {
          delivered: false,
          reason: "another message is already starting a new turn for this task — try again in a moment",
        };
  }
  return { delivered: false, reason: `unknown agent kind for "${row.agent}"` };
}

/**
 * Per-task queue of follow-up lines received while a codex turn is in flight.
 * codex `exec` can't take conversational input mid-turn (it's not a REPL), so
 * we hold the message and spawn a fresh `codex exec resume` turn for it once
 * the active turn resolves (`drainCodexQueue`, called from
 * `attachDoneHandler`). This is the codex analogue of claude's fold-while-busy
 * — but codex turns are discrete processes, so it's a real FIFO, not a
 * paste-into-the-live-session fold.
 */
const codexTurnQueue = new Map<string, QueuedCodexLine[]>();

/**
 * One queued codex follow-up. `expanded` is what the turn executes (the
 * `@`-token-expanded text `sendInput` produced); `raw` is the pre-expansion
 * text the user typed, kept so a refused queued turn can be restashed into
 * the backlog tray under the exact text a draft/tray item was saved with —
 * `restashPasteWithheldText` dedupes on byte equality, and the expanded
 * absolute paths would never match (same rule as claude's withheld pastes,
 * see `sendInput`'s `rawLine`).
 */
interface QueuedCodexLine {
  raw: string;
  expanded: string;
}

/**
 * `spawnCodexTurnNow`'s "refused before minting a run" result — today only
 * Pre-flight 1b (`minCliVersionError`): the task's model needs a newer codex
 * CLI than the one installed. `declined` is the user-facing message.
 * Distinct from the `null` "another turn is already starting" decline so
 * `sendInput` can report the real reason.
 */
interface CodexTurnDecline {
  declined: string;
}

/**
 * Send a follow-up to a codex task. Each follow-up is its own run row + its own
 * `codex exec resume <thread_id>` turn (sequential-turn model). When a turn is
 * already running, the message is queued; otherwise it spawns immediately.
 * Returns the run id the message was attached to, or null on lookup failure —
 * or when `spawnCodexTurnNow` declined to mint a run because `startingTaskIds`
 * was already claimed for this task (see that set's doc, near `startTask`).
 * Returns a `CodexTurnDecline` when Pre-flight 1b refused the turn (no run
 * row, no user event — the caller's draft is untouched).
 */
async function sendCodexTurn(
  taskId: string,
  line: string,
  rawLine: string = line,
  onlyIfIdle = false,
): Promise<string | CodexTurnDecline | IdleOnlyBusy | null> {
  // One read (task, harness, background-agent hold), then the idle-only check
  // and the busy/idle decision below with nothing awaited in between, so both
  // see the run state exactly as it stood at that read.
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send (`sendInput`'s `onlyIfIdle`): refuse BEFORE the queue push,
  // the user event or a spawn — same synchronous section as the busy check.
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  if (task.runId && active.has(task.runId)) {
    const q = codexTurnQueue.get(taskId) ?? [];
    q.push({ raw: rawLine, expanded: line });
    codexTurnQueue.set(taskId, q);
    // Record the user bubble on the active run so the panel reflects it right
    // away; the queued turn that answers it lands as a later run row.
    const runId = task.runId;
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  return spawnCodexTurnNow(task, taskId, line);
}

/** Env escape hatch for `minCliVersionError` — see its doc. */
const SKIP_CLI_VERSION_FLOOR_ENV = "AGETOR_SKIP_CLI_VERSION_FLOOR";


/**
 * Pre-flight 1b — per-model minimum CLI version (`MODEL_MIN_CLI_VERSION` in
 * `shared/types.ts`, today only codex's GPT-6 rows). OpenAI's codex model
 * catalog is `client_version`-gated (NousResearch/hermes-agent#119412) and an
 * old CLI answers a 400 whose text blames the ChatGPT account, so codex's own
 * error can't be trusted as a diagnosis — and it would arrive only after the
 * run row (and, on a first run, the worktree) already exist. Callers refuse
 * the launch up front with this message instead: the installed version, the
 * floor, and an upgrade command (`status.installHint` when the probe offered
 * one, else `upgradeHintFor(kind, status.path)`). See
 * docs/plans/add-gpt-6-sol-and-luna.md §3 D4.
 *
 * Resolves the model's minimum-CLI-version verdict for a harness. Returns the
 * user-facing error string when the probed CLI version parses AND is below
 * `MODEL_MIN_CLI_VERSION[kind][model]`; null otherwise (no floor, unparseable
 * version, or the `AGETOR_SKIP_CLI_VERSION_FLOOR` escape hatch). Never throws.
 *
 * Strictly FAIL-OPEN: `cliVersionSatisfies` returns null when the probed
 * version doesn't parse (every `/bin/echo` test override, a stub binary), and
 * null never blocks; a probe that throws is treated the same way.
 * `AGETOR_SKIP_CLI_VERSION_FLOOR` set to `1`/`true`/`on`/`yes`
 * (case-insensitive, read at call time) disables the check outright — the
 * floors were verified on a ChatGPT-plan account, and an API-key codex
 * account on an older CLI may not be gated the same way.
 *
 * Discovery first: for codex and copilot, a model the harness's own CLI
 * catalog lists passes, and one a non-empty, trusted catalog lacks is refused
 * with `formatModelNotOfferedError` (`modelCatalogVerdict`); the version
 * table above is consulted only when discovery has nothing to say.
 *
 * `status` is the caller's already-probed `checkHarness` result; when omitted
 * this probes itself — but only when the model actually has a floor (the
 * version probe is cheap and isn't cached for codex) or a catalog to judge by.
 *
 * Callers — every path that can launch a floored model must call this before
 * minting a run row: `startTaskInner` (a task's first run and every re-run),
 * `spawnCodexTurnNow` (every follow-up codex turn — codex is one-shot per
 * turn and the model is PATCH-able between turns with no live session to
 * reconcile), and `POST /projects/clone` (the explainer launch, validated
 * before the clone side effect). Only codex carries floors today, so only
 * codex's one-shot spawn path is wired; a future floor for another kind
 * (cursor/gemini/fx are one-shot per turn too) must wire that kind's own
 * `spawn*TurnNow`/`spawnFxRun` the same way. claude-code's follow-ups paste
 * into a live REPL whose model was fixed at spawn, so they'd need no check.
 */
export async function minCliVersionError(
  harness: Harness,
  modelId: string,
  status?: HarnessStatus,
): Promise<string | null> {
  try {
    const skip = process.env[SKIP_CLI_VERSION_FLOOR_ENV]?.trim().toLowerCase();
    if (skip === "1" || skip === "true" || skip === "on" || skip === "yes") return null;

    // Discovery first (dynamic-model-catalog #14): for the kinds whose CLI
    // catalog is authoritative (codex, copilot), a model the installed CLI
    // lists is allowed whatever the frozen table says, and one a non-empty,
    // trusted catalog lacks is refused with a "pick another model or update the
    // CLI" message (`formatModelNotOfferedError`). Only
    // when discovery has nothing to say does the version table below decide.
    let probedForCatalog: HarnessStatus | undefined = status;
    if (CLI_AUTHORITATIVE_CATALOG_KINDS.has(harness.kind)) {
      if (getPreflightCatalog(harness).length > 0) {
        probedForCatalog = status ?? await checkHarness(harness, { freshVersion: true });
        // Judged only when the catalog was probed under the CLI version that is
        // installed now; after an upgrade it says nothing until the refresh lands.
        const catalog = preflightCatalogFor(harness, probedForCatalog.version ?? null);
        const verdict = modelCatalogVerdict(harness.kind, modelId, catalog, probedForCatalog.loggedIn);
        if (verdict === "offered") return null;
        if (verdict === "missing") {
          const rows = buildModelOptions(harness.kind, { discovered: catalog, loggedIn: probedForCatalog.loggedIn });
          return formatModelNotOfferedError({
            harnessLabel: harness.label,
            installedRaw: probedForCatalog.version,
            modelLabel: modelDisplayName(harness.kind, modelId, rows),
            installHint: probedForCatalog.installHint ?? upgradeHintFor(harness.kind, probedForCatalog.path),
          });
        }
      }
    }
    const floor = MODEL_MIN_CLI_VERSION[harness.kind]?.[modelId];
    if (floor === undefined) return null;
    const probed = probedForCatalog ?? await checkHarness(harness, { freshVersion: true });
    if (cliVersionSatisfies(probed.version, floor) !== false) return null;
    const modelLabel = AGENT_OPTIONS[harness.kind]?.models.find((m) => m.id === modelId)?.label ?? modelId;
    return formatMinCliVersionError({
      harnessLabel: harness.label,
      installedRaw: probed.version ?? "",
      modelLabel,
      kind: harness.kind,
      floor,
      // `installHint` is null for an available harness, so this is normally
      // the path-aware upgrade command (brew vs npm vs self-update).
      installHint: probed.installHint ?? upgradeHintFor(harness.kind, probed.path),
    });
  } catch (err) {
    console.warn(`[agetor] minimum-CLI-version pre-flight failed open for ${harness.id}:`, err);
    return null;
  }
}

/**
 * Spawn a fresh codex turn that resumes the task's prior conversation via
 * `codex exec resume <thread_id>`. New run row, new tmux session (the previous
 * turn's exited), same `thread_id` carried forward.
 *
 * Re-runs Pre-flight 1b (`minCliVersionError`) before minting the run row:
 * codex is one-shot per turn, so every follow-up spawns `codex exec --model
 * <task.model>` afresh — and the model is PATCH-able between turns with no
 * live session to reconcile — so a too-old CLI would otherwise hit codex's
 * misleading ChatGPT-account 400 after the run row exists. A refusal returns
 * a `CodexTurnDecline` with nothing written.
 *
 * `drained` is the queued follow-up `drainCodexQueue` took off the queue to
 * spawn this turn. When a pipeline Stop recorded against this call's claim
 * (during the floor probe) cancels the turn before it launches, the message
 * never reached the agent, so it goes back to the head of the queue and on
 * to the step's backlog tray with the rest
 * ({@link dropQueuedFollowUpsAfterPendingCancel}). A user send passes none.
 */
async function spawnCodexTurnNow(
  task: Task,
  taskId: string,
  line: string,
  drained?: QueuedCodexLine,
): Promise<string | CodexTurnDecline | null> {
  // Claim the unified "starting" slot before touching the DB — see
  // `startingTaskIds`'s doc (near `startTask`) for the double-mint race this
  // closes: a second overlapping call could otherwise race in behind
  // `tasks.update` below and reach `spawnAgentOrFail` too, minting a second
  // run row and (via the driver's own session pre-kill) tearing down this
  // turn's tmux session mid-spawn. `null` is unambiguous here — every other
  // return path below yields `newRunId`, so a caller seeing `null` knows
  // this call never touched the DB and should treat it as "try again".
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const priorThreadId = await lastSessionIdForTask(task, "codex_session_id");
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);

    // Pre-flight 1b — before any state mutation (see this function's doc).
    // The `startingTaskIds` claim above is in-memory only and released by the
    // `finally`, so an overlapping send still gets the "already starting"
    // decline while the version probe runs.
    if (harness) {
      const floorError = await minCliVersionError(harness, task.model ?? DEFAULT_MODEL[harness.kind]);
      if (floorError !== null) return { declined: floorError };
    }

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
      tmuxSession: sessionNameFor(taskId),
      claudeSessionId: null,
      // Carry the thread id forward up front so a reattach mid-turn finds it even
      // before this run's own `thread.started` re-emits it. onSessionId below
      // re-stamps the same value (idempotent).
      codexSessionId: priorThreadId,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    const stoppedDuringClaim = adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "codex";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    onChunk("user", normalizeUserText(line));
    onChunk(
      "status",
      priorThreadId
        ? `resuming codex thread ${priorThreadId.slice(0, 8)}…`
        : "no prior codex thread — starting fresh",
    );

    if (!harness) {
      onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return newRunId;
    }

    const { agent } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: line,
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, { codexSessionId: sessionId }),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        resumeSessionId: priorThreadId,
      },
    });
    if (!agent) {
      // spawnAgentOrFail already failed this run row and bounced the task to
      // `ready` — attachDoneHandler (the only caller of drainCodexQueue) never
      // runs, so any follow-ups queued behind this one would otherwise be
      // stranded and resurface out of order on a later, unrelated turn. The
      // dropped messages were already recorded as `user` events on their
      // originating run, so dropping the queue here is more honest than
      // re-delivering them later.
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      codexTurnQueue.delete(taskId);
      return newRunId;
    }
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      // Stop landed while the spawn was in flight (see `pendingCancelRunIds`):
      // the run is settled `cancelled` and attachDoneHandler never runs, so
      // the queue is dropped here (kept in the backlog on a pipeline step).
      // A drained follow-up stopped during the claim goes first, in send
      // order (see this function's doc).
      if (stoppedDuringClaim && drained && await isPipelineStepTaskId(taskId)) {
        codexTurnQueue.set(taskId, [drained, ...(codexTurnQueue.get(taskId) ?? [])]);
      }
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return newRunId;
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return newRunId;
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After a codex turn resolves, spawn the next queued follow-up (if any) as a
 * fresh resume turn. No-op for claude tasks (their queue is always empty) and
 * while a run is still active for the task.
 */
async function drainCodexQueue(taskId: string): Promise<void> {
  const q = codexTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  // Task vanished, or its agent was switched away from codex while a turn was
  // in flight — abandon the stale queue. Without this guard, draining after a
  // codex→claude switch would spawn the follow-up against the new claude
  // harness with a codex thread id (`claude --resume <codexThreadId>`), which
  // claude rejects.
  if (!task || (await resolveHarness(task.agent))?.kind !== "codex") {
    codexTurnQueue.delete(taskId);
    return;
  }
  if (task.runId && active.has(task.runId)) return;
  const next = q.shift();
  if (q.length === 0) codexTurnQueue.delete(taskId);
  if (next === undefined) return;
  const result = await spawnCodexTurnNow(task, taskId, next.expanded, next);
  if (result === null || typeof result !== "object") return;
  // Pre-flight 1b refused the queued follow-up (the task's model needs a
  // newer codex CLI — e.g. the model was changed to a GPT-6 row while the
  // previous turn ran). Every message still queued behind it would be
  // refused the same way, so move them all — the refused one first — to the
  // backlog tray (they were already shown as `user` bubbles when queued, so
  // nothing is lost and they can be resent after upgrading) and explain why
  // on the task's most recent run.
  const stranded = [next, ...(codexTurnQueue.get(taskId) ?? [])];
  codexTurnQueue.delete(taskId);
  // `backlog.add` PREPENDS (newest draft on top), so restash in reverse send
  // order: the refused line lands on top and the tray reads chronologically.
  // Restash the RAW text (see `QueuedCodexLine`) so the tray's dedupe matches
  // a draft saved with the same `@token`s.
  for (const item of [...stranded].reverse()) await restashPasteWithheldText(taskId, item.raw);
  const lastRunId = (await runs.listForTask(taskId))[0]?.id;
  if (lastRunId) {
    const what = stranded.length === 1 ? "queued message not sent" : `${stranded.length} queued messages not sent`;
    const data = `${what} — saved to your backlog; resend from the tray after upgrading. ${result.declined}`;
    await saveAndEmit({ runId: lastRunId, taskId, stream: "status", data });
  }
}


/**
 * Per-task queue of follow-up lines received while a cursor turn is in
 * flight. Each turn is one `cursor-agent acp` child (not a REPL), so we
 * hold the message and spawn the next turn once the active one resolves
 * (`drainCursorQueue`, called from `attachDoneHandler`). That turn resumes
 * with ACP `session/load` of the stored session id. Structural clone of
 * `codexTurnQueue` — see that comment for the full rationale.
 */
const cursorTurnQueue = new Map<string, string[]>();

/**
 * Send a follow-up to a cursor task. Each follow-up is its own run row and
 * its own `cursor-agent acp` turn, resumed with `session/load` of the stored
 * session id (sequential-turn model). When a turn is already running, the
 * message is queued; otherwise it spawns immediately. Returns the run id
 * the message was attached to, or null on lookup failure — or when
 * `spawnCursorTurnNow` declined to mint a run
 * because `startingTaskIds` was already claimed for this task (see that
 * set's doc, near `startTask`). A `{ declined }` result means the run was
 * minted and then killed before the child registered, so the line was
 * not written as a user message.
 */
async function sendCursorTurn(
  taskId: string,
  line: string,
  onlyIfIdle = false,
): Promise<string | IdleOnlyBusy | CursorTurnMiss | null> {
  // One read, then the idle-only check and the busy/idle decision with
  // nothing awaited in between (see `sendCodexTurn`).
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send: refuse before the queue push / user event / spawn (see
  // `sendCodexTurn`).
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  if (task.runId && active.has(task.runId)) {
    const q = cursorTurnQueue.get(taskId) ?? [];
    q.push(line);
    cursorTurnQueue.set(taskId, q);
    // Record the user bubble on the active run so the panel reflects it right
    // away; the queued turn that answers it lands as a later run row.
    const runId = task.runId;
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  return spawnCursorTurnNow(task, taskId, line);
}

/**
 * Spawn a fresh cursor turn that resumes the task's prior conversation.
 * New run row; the previous turn's child has exited. The stored session id
 * is carried forward as `resumeSessionId`, and the ACP driver resumes with
 * `session/load`.
 */
async function spawnCursorTurnNow(task: Task, taskId: string, line: string): Promise<string | CursorTurnMiss | null> {
  // Claim the unified "starting" slot before touching the DB — see
  // `startingTaskIds`'s doc (near `startTask`) and the matching comment in
  // `spawnCodexTurnNow` for the double-mint race this closes. `null` is
  // unambiguous: other paths return a run id or a decline reason.
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const priorSessionId = await lastSessionIdForTask(task, "cursor_session_id");
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);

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
      tmuxSession: sessionNameFor(taskId),
      claudeSessionId: null,
      codexSessionId: null,
      // Carry the session id forward up front so a reattach mid-turn finds it
      // even before this run's own first event re-emits it. onSessionId below
      // re-stamps the same value (idempotent).
      cursorSessionId: priorSessionId,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "cursor";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    // The user line is written only after the child is registered. Archive,
    // delete, and Stop during the handshake must not leave the answer on a
    // cancelled run that the ask card can no longer retry.
    onChunk(
      "status",
      priorSessionId
        ? `resuming cursor session ${priorSessionId.slice(0, 8)}…`
        : "no prior cursor session — starting fresh",
    );

    if (!harness) {
      onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return newRunId;
    }

    const { agent, message } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: line,
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, { cursorSessionId: sessionId }),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        // Same generic resume-session field claude-code and codex already
        // thread through `spawnAgent`. Cursor does not put it on argv: the
        // ACP driver reads `resumeSessionId` and calls `session/load`.
        resumeSessionId: priorSessionId,
      },
    });
    if (!agent) {
      // See the matching comment in spawnCodexTurnNow: spawnAgentOrFail already
      // failed this run and attachDoneHandler (the only caller of
      // drainCursorQueue) never runs, so drop the queue rather than let queued
      // follow-ups resurface out of order on a later turn.
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      cursorTurnQueue.delete(taskId);
      return { declined: message };
    }
    // Ownership guard, the same rule as `startTaskInner`'s continuation.
    // The ACP handshake is the slow part of this spawn: the run row exists
    // and the child is already up, but `registerActiveRun` has not run, so
    // delete and force-archive (whose `active.has(task.runId)` check is
    // false in this window) do not see a handle to kill. Registering
    // afterwards would leave that child running on a task that is gone,
    // archived, or no longer on this run. Read before the pending Stop is
    // consumed, so consuming it and registering happen with nothing awaited
    // in between (a Stop recorded during the read is not missed).
    const fresh = await tasks.get(taskId);
    if (pendingCancelRunIds.has(newRunId)) {
      await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false });
      // Stop landed while the spawn was in flight (see `pendingCancelRunIds`):
      // the run is settled `cancelled` and attachDoneHandler never runs, so
      // the queue is dropped here (kept in the backlog on a pipeline step).
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return { declined: "the turn was cancelled before Cursor started" };
    }
    if (!fresh || fresh.archivedAt != null || fresh.runId !== newRunId) {
      agent.done.catch(() => {});
      agent.kill();
      await runs.update(newRunId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
      // This run never registers, so nothing will drain the follow-up queue.
      // Delete and archive already dropped it; a runId mismatch means a
      // newer turn owns the task and must keep whatever it queued.
      if (!fresh || fresh.archivedAt != null) cursorTurnQueue.delete(taskId);
      if (fresh && fresh.runId === newRunId) {
        // This run never registers, so `attachDoneHandler` — which is what
        // moves a cancelled terminal run to `ready` — will not run. Archive
        // itself does not touch the column. Left on `running`, unarchive
        // shows Stop for a process that is already gone and has no handle.
        onChunk("status", "task archived before the agent launched");
        await updateColumn(taskId, newRunId, "ready", undefined, { runId: newRunId });
        await emitGlobal({ kind: "run-status", taskId, runId: newRunId, status: "cancelled", ts: Date.now() });
      }
      return { declined: "the turn was cancelled before Cursor started" };
    }
    onChunk("user", normalizeUserText(line));
    registerActiveRun(newRunId, taskId, fresh, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return newRunId;
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After a cursor turn resolves, spawn the next queued follow-up (if any) as a
 * fresh resume turn. No-op for claude/codex/gemini tasks (their queue is
 * always empty) and while a run is still active for the task.
 */
async function drainCursorQueue(taskId: string): Promise<void> {
  const q = cursorTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  // Task vanished, or its agent was switched away from cursor while a turn
  // was in flight — abandon the stale queue. Without this guard, draining
  // after a cursor→claude/codex/gemini switch would spawn the follow-up
  // against the new harness with a cursor session id, which the new harness
  // rejects.
  if (!task || (await resolveHarness(task.agent))?.kind !== "cursor") {
    cursorTurnQueue.delete(taskId);
    return;
  }
  if (task.runId && active.has(task.runId)) return;
  const next = q.shift();
  if (q.length === 0) cursorTurnQueue.delete(taskId);
  if (next !== undefined) await spawnCursorTurnNow(task, taskId, next);
}


/**
 * Per-task queue of follow-up lines received while a gemini turn is in
 * flight. Gemini's CLI is one-shot per turn (not a REPL), so — exactly like
 * codex — we hold the message and spawn a fresh `--resume <uuid>` turn for it
 * once the active turn resolves (`drainGeminiQueue`, called from
 * `attachDoneHandler`).
 */
const geminiTurnQueue = new Map<string, string[]>();

/**
 * Send a follow-up to a gemini task. Each follow-up is its own run row + its
 * own `gemini --resume <uuid>` turn (sequential-turn model, same as codex).
 * When a turn is already running, the message is queued; otherwise it spawns
 * immediately. Returns the run id the message was attached to, or null on
 * lookup failure — or when `spawnGeminiTurnNow` declined to mint a run
 * because `startingTaskIds` was already claimed for this task (see that
 * set's doc, near `startTask`).
 */
async function sendGeminiTurn(
  taskId: string,
  line: string,
  onlyIfIdle = false,
): Promise<string | IdleOnlyBusy | null> {
  // One read, then the idle-only check and the busy/idle decision with
  // nothing awaited in between (see `sendCodexTurn`).
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send: refuse before the queue push / user event / spawn (see
  // `sendCodexTurn`).
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  if (task.runId && active.has(task.runId)) {
    const q = geminiTurnQueue.get(taskId) ?? [];
    q.push(line);
    geminiTurnQueue.set(taskId, q);
    // Record the user bubble on the active run so the panel reflects it right
    // away; the queued turn that answers it lands as a later run row.
    const runId = task.runId;
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  return spawnGeminiTurnNow(task, taskId, line);
}

/**
 * Spawn a fresh gemini turn that resumes the task's prior conversation via
 * `gemini --resume <uuid>`. New run row, new tmux session (the previous
 * turn's exited), same self-issued session uuid carried forward — unlike
 * codex's thread id (discovered post-hoc from `thread.started`), gemini's
 * session id is already known synchronously, so it's stamped on the new run
 * row directly rather than via an `onSessionId` re-stamp.
 */
async function spawnGeminiTurnNow(task: Task, taskId: string, line: string): Promise<string | null> {
  // Claim the unified "starting" slot before touching the DB — see
  // `startingTaskIds`'s doc (near `startTask`) and the matching comment in
  // `spawnCodexTurnNow` for the double-mint race this closes. `null` is
  // unambiguous: every other return path below yields `newRunId`.
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const priorSessionId = await lastSessionIdForTask(task, "gemini_session_id");
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);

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
      tmuxSession: sessionNameFor(taskId),
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: priorSessionId,
      fxSessionId: null,
      antigravitySessionId: null,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "gemini";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    onChunk("user", normalizeUserText(line));
    onChunk(
      "status",
      priorSessionId
        ? `resuming gemini session ${priorSessionId.slice(0, 8)}…`
        : "no prior gemini session — starting fresh",
    );

    if (!harness) {
      onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return newRunId;
    }

    const { agent } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: line,
      cwd,
      onChunk,
      // Normally re-stamps the same `priorSessionId` already written above
      // (idempotent) — kept for the edge case where a task somehow has no
      // prior session id yet (spawnAgent mints a fresh uuid via
      // crypto.randomUUID() when resumeSessionId is absent, and this is the
      // only way that freshly-minted id gets persisted).
      onSessionId: (sessionId) => queueRunPatch(newRunId, { geminiSessionId: sessionId }),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        resumeSessionId: priorSessionId,
      },
    });
    if (!agent) {
      // See the matching comment in spawnCodexTurnNow: spawnAgentOrFail already
      // failed this run and attachDoneHandler (the only caller of
      // drainGeminiQueue) never runs, so drop the queue rather than let queued
      // follow-ups resurface out of order on a later turn. Reachable in
      // practice via GEMINI_PROMPT_ARGV_MAX_BYTES on a long follow-up.
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      geminiTurnQueue.delete(taskId);
      return newRunId;
    }
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      // Stop landed while the spawn was in flight (see `pendingCancelRunIds`):
      // the run is settled `cancelled` and attachDoneHandler never runs, so
      // the queue is dropped here (kept in the backlog on a pipeline step).
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return newRunId;
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return newRunId;
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After a gemini turn resolves, spawn the next queued follow-up (if any) as a
 * fresh resume turn. No-op while a run is still active for the task, or if
 * the task's agent was switched away from gemini mid-flight.
 */
async function drainGeminiQueue(taskId: string): Promise<void> {
  const q = geminiTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  // Task vanished, or its agent was switched away from gemini while a turn
  // was in flight — abandon the stale queue. Without this guard, draining
  // after a gemini→claude switch would spawn the follow-up against the new
  // claude harness with a gemini session id, which claude rejects.
  if (!task || (await resolveHarness(task.agent))?.kind !== "gemini") {
    geminiTurnQueue.delete(taskId);
    return;
  }
  if (task.runId && active.has(task.runId)) return;
  const next = q.shift();
  if (q.length === 0) geminiTurnQueue.delete(taskId);
  if (next !== undefined) await spawnGeminiTurnNow(task, taskId, next);
}


/**
 * Per-task queue of follow-up lines received while an antigravity turn is in
 * flight and could not join it. A follow-up usually steers the running turn
 * (`ActiveRun.steerAcked`); it lands here when an earlier one is already
 * waiting (a later message never steers past it), when the turn can't be
 * steered, or when `agy` didn't take the steer (`requeueDroppedSteer`). One
 * `agy` took and then lost with the turn never lands here
 * (`stashUnfinishedAntigravitySteers`). Each turn is its own short-lived
 * `agy acp` child, so a queued line becomes a fresh turn that resumes the
 * session once the active one resolves (`drainAntigravityQueue`, called from
 * `attachDoneHandler`).
 */
const antigravityTurnQueue = new Map<string, QueuedSteerLine[]>();

/** The line written when a message sent mid-turn didn't make it into the turn. */
const ANTIGRAVITY_STEER_DROPPED_STATUS =
  "Antigravity didn't take your message into the running turn — sending it as the next turn";

/** Put a steer `agy` never took back on the queue, in send order. */
function requeueAntigravitySteer(taskId: string, runId: string, harnessId: string, text: string): void {
  requeueDroppedSteer(
    { kind: "antigravity", queue: antigravityTurnQueue, status: ANTIGRAVITY_STEER_DROPPED_STATUS },
    { taskId, runId, harnessId },
    text,
  );
}

/**
 * Steers `agy` had taken, on a turn that then failed or was stopped. Part of
 * one may already have run, so sending it again could repeat its work ("also
 * commit and push"): they go to the backlog tray, for the user to decide, and
 * the run says so. A task being torn down, or already archived or gone, keeps
 * nothing. The driver calls this before `done` resolves, and the save takes the
 * status line's place in the run's event queue, which the done handler waits
 * for.
 */
function stashUnfinishedAntigravitySteers(taskId: string, runId: string, texts: string[]): void {
  if (texts.length === 0 || isTaskTearingDown(taskId)) return;
  const what = texts.length === 1 ? "your message" : `${texts.length} of your messages`;
  const data = `Antigravity took ${what} into a turn that ended before finishing — not sent again, `
    + "because part of it may already have run; saved to your backlog, resend from the tray";
  saveAndEmit({ runId, taskId, stream: "status", data }, async () => {
    // `backlog.add` PREPENDS, so the newest goes in first.
    await stashFollowUpBatch(taskId, [...texts].reverse());
    // Also true when the tray already held the same text.
    const task = await tasks.get(taskId);
    return task != null && task.archivedAt == null;
  }).catch((err: unknown) => {
    console.warn(`[agetor] saving unfinished antigravity steers of task ${taskId} to the backlog failed:`, err);
  });
}

/**
 * Send a follow-up to an antigravity task. Each follow-up is its own run row + its
 * own `agy acp` turn (sequential-turn model, same as gemini/codex).
 * When a turn is already running, the message steers it (no new run row), or is
 * queued when something is already waiting or the turn can't be steered;
 * otherwise it spawns immediately. Returns the run id the message was attached to, or null on
 * lookup failure — or when `spawnAntigravityTurnNow` declined to mint a run
 * because `startingTaskIds` was already claimed for this task.
 */
async function sendAntigravityTurn(
  taskId: string,
  line: string,
  onlyIfIdle = false,
): Promise<string | IdleOnlyBusy | null> {
  // One read, then the idle-only check and the busy/idle decision with
  // nothing awaited in between (see `sendCodexTurn`).
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send: refuse before the queue push / user event / spawn (see
  // `sendCodexTurn`).
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  const activeHandle = task.runId ? active.get(task.runId) : undefined;
  if (task.runId && activeHandle) {
    const seq = ++steerSendSeq;
    // Never steer past a non-empty queue: an earlier message that had to wait
    // must reach the model before this one does.
    if (activeHandle.steerAcked && (antigravityTurnQueue.get(taskId)?.length ?? 0) === 0) {
      const steeredRunId = task.runId;
      const harnessId = task.agent;
      const pending = pendingSteers.get(steeredRunId) ?? [];
      pending.push({ text: line, seq });
      pendingSteers.set(steeredRunId, pending);
      // Not awaited: the send answers now, and the driver settles this before
      // the run's `done`, so a refused line is queued ahead of the drain.
      activeHandle.steerAcked(line).then(
        (taken) => {
          if (!taken) requeueAntigravitySteer(taskId, steeredRunId, harnessId, line);
        },
        (err: unknown) => {
          console.warn(`[agetor] steering the antigravity turn of task ${taskId} failed:`, err);
          requeueAntigravitySteer(taskId, steeredRunId, harnessId, line);
        },
      ).catch((err: unknown) => {
        console.warn(`[agetor] re-queueing an antigravity steer for task ${taskId} failed:`, err);
      });
    } else {
      const q = antigravityTurnQueue.get(taskId) ?? [];
      q.push({ line, seq });
      antigravityTurnQueue.set(taskId, q);
    }
    // Record the user bubble on the active run so the panel reflects it right
    // away; a queued turn that answers it lands as a later run row. Queued on
    // the run's events here, so it precedes any "didn't take it" line.
    const runId = task.runId;
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  return spawnAntigravityTurnNow(task, taskId, line);
}

/**
 * Spawn a fresh antigravity turn: a new run row and a new `agy acp` child (the
 * previous turn's exited, and ACP has no tmux session), carrying the prior
 * session id forward so the driver resumes the conversation over ACP.
 */
async function spawnAntigravityTurnNow(
  task: Task,
  taskId: string,
  line: string,
  /** A dropped steer: its `user` bubble was written on the run it steered. */
  echoed = false,
): Promise<string | null> {
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const priorSessionId = await lastSessionIdForTask(task, "antigravity_session_id");
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);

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
      // ACP, no tmux: the next boot has nothing to reattach.
      tmuxSession: null,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: priorSessionId,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "antigravity";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    if (!echoed) onChunk("user", normalizeUserText(line));
    onChunk(
      "status",
      priorSessionId
        ? `resuming antigravity conversation ${priorSessionId.slice(0, 8)}…`
        : "no prior antigravity conversation — starting fresh",
    );

    if (!harness) {
      onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return newRunId;
    }

    const { agent } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: line,
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, { antigravitySessionId: sessionId }),
      antigravityHooks: antigravityHooksFor(taskId, newRunId, harness.id),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        modelIsDefault: task.model == null,
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        resumeSessionId: priorSessionId,
      },
    });
    if (!agent) {
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      antigravityTurnQueue.delete(taskId);
      return newRunId;
    }
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return newRunId;
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return newRunId;
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After an antigravity turn resolves, spawn the next queued follow-up (if any) as a
 * fresh resume turn. No-op while a run is still active for the task, or if
 * the task's agent was switched away from antigravity mid-flight.
 */
async function drainAntigravityQueue(taskId: string): Promise<void> {
  const q = antigravityTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  if (!task || (await resolveHarness(task.agent))?.kind !== "antigravity") {
    antigravityTurnQueue.delete(taskId);
    return;
  }
  // A send that claimed the start while this turn was settling would make
  // `spawnAntigravityTurnNow` return without sending: the line stays queued and
  // drains when that send's turn ends. Checked with nothing awaited before the
  // claim.
  if ((task.runId && active.has(task.runId)) || startingTaskIds.has(taskId)) return;
  const next = q.shift();
  if (q.length === 0) antigravityTurnQueue.delete(taskId);
  if (next !== undefined) await spawnAntigravityTurnNow(task, taskId, next.line, next.echoed);
}

/**
 * Per-task queue of follow-up lines received while an OpenCode turn is in
 * flight and could not join it. On the legacy `opencode run` transport (1.x,
 * or the kill switch) every mid-turn message lands here: the turn is one-shot,
 * so — like antigravity/gemini/codex — the line waits for a fresh resume turn
 * once the active one resolves (`drainOpencodeQueue`, called from
 * `attachDoneHandler`). On the agetor-owned server (2.x) a message steers into
 * the running turn instead, and queues here only when the server could not
 * take it (`steerOpencodeServerTurn`). Cleared on delete, archive and agent
 * switch.
 */
const opencodeTurnQueue = new Map<string, string[]>();

/**
 * Send a follow-up to an OpenCode task. With no turn running it spawns at once
 * as a new run that resumes the task's session. With a turn running: on the
 * agetor-owned server the message steers into that turn (no new run); on
 * `opencode run` it is queued (its user bubble recorded on the active run) for
 * the next turn. Returns the run id the message was attached to, or null on
 * lookup failure — or when `spawnOpencodeTurnNow` declined to mint a run
 * because `startingTaskIds` was already claimed for this task.
 */
async function sendOpencodeTurn(
  taskId: string,
  line: string,
  onlyIfIdle = false,
): Promise<string | IdleOnlyBusy | null> {
  // One read, then the idle-only check and the busy/idle decision with
  // nothing awaited in between (see `sendCodexTurn`).
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send: refuse before the queue push / user event / spawn (see
  // `sendCodexTurn`).
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  if (task.runId && active.has(task.runId)) {
    const runId = task.runId;
    // OpenCode 2.x on the agetor-owned server: the message joins the turn that
    // is running (a steer). No queue entry and no run row unless the server
    // can't take it right now.
    const serverRun = opencodeServerTurnForRun(runId);
    if (serverRun) return steerOpencodeServerTurn(taskId, runId, serverRun.turn, line);
    const q = opencodeTurnQueue.get(taskId) ?? [];
    q.push(line);
    opencodeTurnQueue.set(taskId, q);
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  return spawnOpencodeTurnNow(task, taskId, line);
}

/**
 * Spawn a fresh OpenCode turn that resumes the task's prior session — the
 * newest `opencode_session_id` recorded by THIS harness (D-15): a prompt on
 * the agetor-owned server (2.x), or `opencode run -s <id>` in a new tmux
 * session. Always a new run row. The CLI line, and with it the transport,
 * comes from the cached `--version` probe (D-2: a follow-up must not pay a
 * 2 s probe per message).
 */
async function spawnOpencodeTurnNow(task: Task, taskId: string, line: string, alreadyEchoed = false): Promise<string | null> {
  if (startingTaskIds.has(taskId)) return null;
  // Defence in depth: nothing starts a turn on a task that is archived, being
  // torn down or being deleted (a Stop that is part of the archive, delete or
  // switch hands undelivered messages back while it settles). A send to an
  // archived task un-archives it, and waits out its teardown, before this.
  if (!await canTakeOpencodeTurn(taskId)) return null;
  // The read yielded: check the claim again and take it in the same step.
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const priorSessionId = await lastSessionIdForTask(task, "opencode_session_id");
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);
    // A server-transport turn has no tmux session of its own. The transport is
    // only certain once the version below is in; the last one known decides
    // the row now, and a different answer corrects it.
    const tmuxNameFor = (transport: OpencodeTransport): string | null => (transport === "server" ? null : sessionNameFor(taskId));
    const guessedTmux = tmuxNameFor(opencodeTransportOfTurn(harness ? peekCachedCliVersion(harness) : null));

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
      tmuxSession: guessedTmux,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
      opencodeSessionId: priorSessionId,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "opencode";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    // A steer that found the turn gone already left its bubble on that run.
    if (!alreadyEchoed) onChunk("user", normalizeUserText(line));

    if (!harness) {
      onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return newRunId;
    }

    const cliVersion = await cachedCliVersion(harness);
    const transport = writeOpencodeTurnOpening(onChunk, harness, task, cliVersion);
    if (tmuxNameFor(transport) !== guessedTmux) await runs.setTmuxSession(newRunId, tmuxNameFor(transport));
    onChunk(
      "status",
      priorSessionId
        ? `resuming OpenCode session ${priorSessionId.slice(0, 8)}…`
        : "no prior OpenCode session — starting fresh",
    );

    const { agent } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: line,
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, { opencodeSessionId: sessionId }, scheduleOpencodeWatchRefresh),
      opencodeTurnHooks: opencodeTurnHooksFor(harness.id, newRunId, taskId, "spawn"),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        resumeSessionId: priorSessionId,
        cliVersion,
        opencodeServer: task.opencodeServer,
        title: task.title,
      },
    });
    if (!agent) {
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      opencodeTurnQueue.delete(taskId);
      return newRunId;
    }
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      // Stop landed while the spawn was in flight (see `pendingCancelRunIds`):
      // the queue is dropped here (kept in the backlog on a pipeline step).
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return newRunId;
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return newRunId;
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After an OpenCode turn resolves, spawn the next queued follow-up (if any)
 * as a fresh resume turn. No-op while a run is still active for the task, or
 * if the task's agent was switched away from opencode mid-flight.
 */
async function drainOpencodeQueue(taskId: string): Promise<void> {
  const q = opencodeTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  if (!task || deletingTaskIds.has(taskId) || (await resolveHarness(task.agent))?.kind !== "opencode") {
    opencodeTurnQueue.delete(taskId);
    return;
  }
  if (launchesFrozenFlag) {
    // This process is exiting (`freezeLaunches`), as in `drainFollowUpQueues`:
    // the queue goes to the tray instead of a turn that would be cut off.
    await stashQueuedFollowUps(taskId, task.runId, "Agetor stopped before it could run");
    return;
  }
  if (!await canTakeOpencodeTurn(taskId)) {
    // Archived or being torn down: keep the text in the tray (an unarchive
    // shows it), never run it on a card the user put away.
    await keepQueuedOpencodeFollowUps(taskId, task.runId, task.archivedAt != null ? "the task was archived" : "the task is being archived");
    return;
  }
  if (task.runId && active.has(task.runId)) return;
  const next = q.shift();
  if (q.length === 0) opencodeTurnQueue.delete(taskId);
  if (next !== undefined) await spawnOpencodeTurnNow(task, taskId, next);
}


/** Whether an OpenCode follow-up turn may start on the task now: it exists, and is not archived, torn down or being deleted. */
async function canTakeOpencodeTurn(taskId: string): Promise<boolean> {
  const task = await tasks.get(taskId);
  return task != null && task.archivedAt == null && !isTaskTearingDown(taskId);
}

/**
 * Move the task's queued OpenCode follow-ups into its backlog tray, keeping
 * them on an archived task too (`stashQueuedFollowUps` keeps nothing there):
 * newest restashed first, an identical draft not added twice, and a status
 * line on `runId` saying why.
 */
async function keepQueuedOpencodeFollowUps(taskId: string, runId: string | null, why: string): Promise<void> {
  const lines = opencodeTurnQueue.get(taskId) ?? [];
  opencodeTurnQueue.delete(taskId);
  if (lines.length === 0) return;
  // The dedupe and the writes are one transaction (op `backlog.stashTexts`,
  // same rules: newest restashed first, an identical draft not added twice,
  // nothing kept for a task that is gone).
  const saved = await op("backlog.stashTexts", [taskId, lines]);
  if (!saved || runId === null) return;
  const what = lines.length === 1 ? "queued message not sent" : `${lines.length} queued messages not sent`;
  await saveAndEmit({ runId, taskId, stream: "status", data: `${what} — ${why}; saved to your backlog, resend from the tray` });
}

/*
 * OpenCode 2.x on the agetor-owned server: the orchestrator's half lives in
 * orchestrator-opencode-server.ts. It borrows this module's run state and
 * helpers through the deps object below; everything it needs is defined by
 * now (function declarations are hoisted, and `active`, `startingTaskIds` and
 * `opencodeTurnQueue` are initialised above).
 */
initOpencodeServerOrchestrator({
  active,
  startingTaskIds,
  releaseStartingClaim,
  launchesFrozen: () => launchesFrozenFlag,
  isTaskTearingDown,
  isTaskBeingDeleted: (taskId) => deletingTaskIds.has(taskId),
  followUpDrainPending: (runId) => followUpDrainPendingRuns.has(runId),
  resolveHarness,
  resolveHarnesses: (ids) => op("orchestrator.resolveHarnesses", [ids]),
  taskHarnessId,
  findLastSessionIdForHarness,
  makeChunkHandler,
  registerActiveRun,
  attachDoneHandler,
  consumePendingCancel,
  adoptPendingTaskCancel,
  emit,
  emitGlobal,
  saveAndEmit,
  saveStatusLineQuietly,
  normalizeUserText,
  spawnFollowUpTurn: spawnOpencodeTurnNow,
  followUpQueue: opencodeTurnQueue,
  drainFollowUpQueue: drainOpencodeQueue,
  isPipelineStepTaskId,
  stashQueuedFollowUpsOfStoppedStep,
  opencodeTurnBreadcrumb,
});

/**
 * Tear down a task's OpenCode session (D-10) and orphan any subagent row the
 * killed turn left `running`: the drop resolves the tail WITHOUT
 * `beforeSettle`, so no final refresh will ever settle those rows, and a
 * `running` row would hold the task's next turn — on any harness — in
 * `running` forever (`isTaskHeldByBackgroundAgents`).
 */
async function dropOpencodeTask(taskId: string, reason: string): Promise<void> {
  // A server-transport turn has no tmux session: it is stopped over HTTP
  // (the driver's `kill` interrupts the session) and its open cards cancelled.
  // Delete, archive and an agent switch leave no card for this session: an
  // execution the server starts on it later is interrupted, not woken
  // (`decideOpencodeWake`). Every session of the task stays watched for 24 h
  // through a persisted tombstone (migration 083): a deleted task's runs are
  // about to go, and the watch otherwise names only a task's last session (an
  // archived task's older ones, or the old harness's after a switch).
  await tombstoneOpencodeSessionsOfTask(taskId);
  await stopOpencodeServerTurnsOfTask(taskId, reason);
  // With or without a local handle: what the server still runs for the task
  // (its sessions, then their executing subagents) is interrupted over HTTP.
  await interruptOpencodeSessionsOfDroppedTask(taskId);
  await dropOpencodeSession(taskId);
  await orphanRunningOpencodeSubagents(taskId, reason);
  scheduleOpencodeWatchRefresh();
}

/**
 * Reattach to an OpenCode turn whose tmux session survived an agetor restart
 * (boot reconcile). Wires the same subagent hooks `spawnAgent` does, with the
 * CLI line and server mode the turn launched with, read back from its own
 * D-19 status line (`task.opencodeServer` may have changed since, and the
 * installed CLI may have been upgraded under the live turn). With no such
 * line the turn is treated as v2 Shared: a child left unfinished at settle
 * is then orphaned and re-checked (spike A6), never called stopped.
 */
async function reattachOpencodeTurn(
  runId: string,
  taskId: string,
  harnessId: string,
  sessionName: string,
  cwd: string,
  onChunk: ReturnType<typeof makeChunkHandler>,
): Promise<SpawnedAgent | null> {
  const harness = await resolveHarness(harnessId);
  if (!harness) return null;
  const turn = await opencodeTurnOfRun(runId);
  const major = turn?.major ?? opencodeMajor(await cachedCliVersion(harness));
  const standalone = turn?.server === "standalone";
  const { onSubagent, beforeSettle } = opencodeDriverHooks({ taskId, runId, harness, cwd, major, standalone });
  return reattachOpencodeSession({
    taskId,
    runId,
    sessionName,
    onChunk,
    seenLineUuids: await runs.seenLineUuidsForTask(taskId),
    major,
    onSubagent,
    beforeSettle,
  });
}

/** Display label for an OpenCode model id: the sentinel's "OpenCode
 *  default", a curated row's label, a discovered label, else the id. */
function opencodeModelLabel(harness: Harness, model: string | null): string {
  const id = model ?? OPENCODE_DEFAULT_MODEL;
  const curated = AGENT_OPTIONS.opencode.models.find((m) => m.id === id);
  if (curated) return curated.label;
  const discovered = getHarnessDiscoveredModels(harness.id).find((m) => m.id === id)
    ?? getDiscoveredModels("opencode").find((m) => m.id === id);
  return discovered?.label ?? id;
}

/**
 * D-19: the opening status line of every OpenCode turn
 * (`formatOpencodeTurnBreadcrumb`). The server is the one the turn really
 * uses: `agetor` for a turn on the agetor-owned server (plan D9); on `opencode
 * run` (1.x has none → `n/a`; 2.x under the kill switch) the legacy
 * effective mode `opencodeEffectiveServerFor` picks. The effort is the one
 * actually passed (the sentinel model carries no variant → `auto`). The line is
 * also the run's durable record of its server mode, read back by
 * `opencodeTurnOfRun` (teardown, boot, reattach).
 */
function opencodeTurnBreadcrumb(
  harness: Harness,
  task: Task,
  cliVersion: string | null,
  transport: OpencodeTransport = opencodeTransportOfTurn(cliVersion),
): string {
  const major = opencodeMajor(cliVersion);
  // A server-transport turn records `agetor` (plan D9): reattach routes by it.
  const server = transport === "server" ? "agetor" : opencodeEffectiveServerFor(harness, task, cliVersion);
  const model = task.model ?? DEFAULT_MODEL.opencode;
  const effort = model === OPENCODE_DEFAULT_MODEL ? "auto" : (task.effort?.trim() || "auto");
  const mode = task.mode ?? defaultModeFor("opencode");
  return formatOpencodeTurnBreadcrumb({ major, server, modelLabel: opencodeModelLabel(harness, model), effort, mode });
}

/**
 * The opening status lines of an OpenCode turn that is about to launch: the
 * D-19 breadcrumb, and — on `opencode run`, which has no approval channel —
 * the note that Ask mode denies every request (plan D4). Returns the
 * transport the breadcrumb recorded.
 */
function writeOpencodeTurnOpening(
  onChunk: ReturnType<typeof makeChunkHandler>,
  harness: Harness,
  task: Task,
  cliVersion: string | null,
): OpencodeTransport {
  const transport = opencodeTransportOfTurn(cliVersion);
  onChunk("status", opencodeTurnBreadcrumb(harness, task, cliVersion, transport));
  if (transport === "run" && (task.mode ?? defaultModeFor("opencode")) === "ask") {
    // OpenCode 1.x can't show approvals at all; on 2.x only the (switched-off) server driver can.
    onChunk("status", opencodeMajor(cliVersion) === 1 ? OPENCODE_ASK_NEEDS_V2_STATUS : OPENCODE_ASK_DRIVER_OFF_STATUS);
  }
  return transport;
}

/**
 * The task's current harness id — `task.agent` resolved, so a legacy row
 * that stores a bare kind reads as that kind's built-in id.
 */
function taskHarnessId(task: Pick<Task, "agent">): string {
  // `harnesses.getByIdOrKind(id)` returns the row with that id, or a
  // synthetic built-in whose id is the same string, or null, so the lookup
  // this used to make (`?.id ?? task.agent`) always yielded `task.agent`
  // itself. Answered without a database hop: callers in synchronous gates
  // (the OpenCode server's turn registry) need it at once.
  return task.agent;
}

/**
 * Harness-scoped resume (D-15, docs/plans/add-opencode-harness.md): the
 * newest session id recorded in `column` across the task's runs **by the
 * harness `harnessId`**. A same-kind harness switch (the built-in → an
 * additional account of the same kind) therefore starts fresh instead of
 * resuming the other account's session, and switching back resumes the
 * original. A run row's `agent` resolves through `resolveHarness`, so a
 * legacy row that stored a bare kind matches that kind's built-in id; a row
 * whose harness no longer exists matches only its raw stored id. Iterates
 * across runs (not just the latest) because a row may not have had its id
 * stamped — the prior conversation still resumes from any earlier run.
 */
export async function findLastSessionIdForHarness(taskId: string, column: SessionIdColumn, harnessId: string): Promise<string | null> {
  // Single source of the rule (handoff exception + per-account run scoping):
  // `findSessionIdForHarness` in `harness-session-transfer.ts`, built on its
  // pure `handoffSessionWins` / `sessionFromRuns` and shared with the
  // manual-move path in `harness-failover.ts`, so the two cannot drift.
  return await findSessionIdForHarness(taskId, column, harnessId);
}

/** {@link findLastSessionIdForHarness} for the task's current harness. */
async function lastSessionIdForTask(task: Task, column: SessionIdColumn): Promise<string | null> {
  return await findLastSessionIdForHarness(task.id, column, taskHarnessId(task));
}

/**
 * One queued copilot follow-up — same raw/expanded split as
 * `QueuedCodexLine`: `expanded` is what the turn executes, `raw` is the text
 * the user typed, kept so a floor-refused queued turn restashes under the
 * exact text a draft/tray item was saved with.
 */
interface QueuedCopilotLine {
  raw: string;
  expanded: string;
}

/**
 * `spawnCopilotTurnNow`'s "refused before minting a run" result — Pre-flight
 * 1b (`minCliVersionError`): the task's model needs a newer Copilot CLI than
 * the one installed. Distinct from the `null` "another turn is already
 * starting" decline so `sendInput` can report the real reason.
 */
interface CopilotTurnDecline {
  declined: string;
}

/**
 * Per-task queue of follow-up lines received while a copilot turn is in
 * flight. `copilot -p` is one-shot per invocation (not a REPL), so — queue
 * semantics modelled on codex's, incl. the per-model CLI-floor re-check and
 * `declined` handling — the message is held and a fresh `copilot --session-id
 * <id>` turn is spawned for it once the active turn resolves
 * (`drainCopilotQueue`, called from `attachDoneHandler`).
 */
const copilotTurnQueue = new Map<string, QueuedCopilotLine[]>();

/**
 * Send a follow-up to a copilot task. Each follow-up is its own run row + its
 * own `copilot --session-id <id>` turn (sequential-turn model). When a turn is
 * already running the message is queued; otherwise it spawns immediately.
 * Returns the run id the message was attached to, a `CopilotTurnDecline` when
 * Pre-flight 1b refused the turn (no run row, no user event), or null on a
 * lookup failure / when `spawnCopilotTurnNow` declined because
 * `startingTaskIds` was already claimed for this task.
 */
async function sendCopilotTurn(
  taskId: string,
  line: string,
  rawLine: string = line,
  onlyIfIdle = false,
): Promise<string | CopilotTurnDecline | IdleOnlyBusy | null> {
  // One read, then the idle-only check and the busy/idle decision with
  // nothing awaited in between (see `sendCodexTurn`).
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send: refuse before the queue push / user event / spawn (see
  // `sendCodexTurn`).
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  if (task.runId && active.has(task.runId)) {
    const q = copilotTurnQueue.get(taskId) ?? [];
    q.push({ raw: rawLine, expanded: line });
    copilotTurnQueue.set(taskId, q);
    // Record the user bubble on the active run so the panel reflects it right
    // away; the queued turn that answers it lands as a later run row.
    const runId = task.runId;
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  return spawnCopilotTurnNow(task, taskId, line);
}

/** Most-recent copilot session id the task has on THIS harness (a different
 *  harness has a different `COPILOT_HOME`, which can't see it). The shared
 *  harness-scoped lookup, so a legacy bare-kind `agent` value still matches. */
async function findLastCopilotSessionId(taskId: string, harnessId: string): Promise<string | null> {
  return await findLastSessionIdForHarness(taskId, "copilot_session_id", harnessId);
}

/** Harness id of the task's most recent copilot session recorded on a harness
 *  OTHER than `harnessId`, or null. Only used to explain why nothing resumes. */
async function findCopilotSessionHarnessElsewhere(taskId: string, harnessId: string): Promise<string | null> {
  return await op("orchestrator.copilotSessionAgentElsewhere", [taskId, harnessId]);
}

/** Test seam: under `AGETOR_COPILOT_DRIVER=fake` nothing writes
 *  `<COPILOT_HOME>/session-state/<id>/`, so the existence check is skipped
 *  unless this is `1` (lets a test drive the "session not found" path). */
const COPILOT_FAKE_REQUIRE_SESSION_DIR_ENV = "AGETOR_COPILOT_FAKE_REQUIRE_SESSION_DIR";

function copilotSessionDirExists(harness: Harness, sessionId: string): boolean {
  if (
    process.env.AGETOR_COPILOT_DRIVER === "fake"
    && process.env[COPILOT_FAKE_REQUIRE_SESSION_DIR_ENV] !== "1"
  ) {
    return true;
  }
  try {
    const home = copilotHome({ harnessHome: harness.home, harnessEnv: harness.env });
    return existsSync(join(home, "session-state", sessionId));
  } catch {
    return false;
  }
}

/**
 * Decide which Copilot session (if any) a follow-up turn resumes, plus the
 * status line explaining it. The id is scoped to the task's CURRENT harness
 * (`runs.agent`): switching to another Copilot harness — a different
 * `COPILOT_HOME`, possibly a different account — can't carry the context, so
 * it starts fresh and says so; likewise when the id's session dir is gone
 * from this account's `COPILOT_HOME`. Copilot always gets a `--session-id`
 * (the prior id when resuming, else a fresh uuid minted by `spawnAgent`).
 */
async function resolveCopilotResume(taskId: string, harness: Harness): Promise<{ sessionId: string | null; note: string }> {
  const own = await findLastCopilotSessionId(taskId, harness.id);
  if (own) {
    if (copilotSessionDirExists(harness, own)) {
      return { sessionId: own, note: `resuming GitHub Copilot session ${own.slice(0, 8)}…` };
    }
    return {
      sessionId: null,
      note: `previous Copilot session ${own.slice(0, 8)}… not found for this account — starting fresh`,
    };
  }
  const elsewhere = await findCopilotSessionHarnessElsewhere(taskId, harness.id);
  if (elsewhere) {
    return {
      sessionId: null,
      note: `previous GitHub Copilot context is on harness "${elsewhere}" — starting a fresh session (context didn't carry over)`,
    };
  }
  return { sessionId: null, note: "no prior GitHub Copilot session — starting fresh" };
}

/**
 * Spawn a fresh copilot turn that resumes the task's prior session via
 * `--session-id <prior>` (see `resolveCopilotResume`). New run row, new tmux
 * session (the previous turn's exited). Re-runs Pre-flight 1b before minting
 * the run row — the model is PATCH-able between turns — and returns a
 * `CopilotTurnDecline` with nothing written on a refusal.
 */
async function spawnCopilotTurnNow(task: Task, taskId: string, line: string): Promise<string | CopilotTurnDecline | null> {
  // Claim the unified "starting" slot — see `spawnCodexTurnNow`.
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);

    // Pre-flight 1b — before any state mutation.
    if (harness) {
      const floorError = await minCliVersionError(harness, task.model ?? DEFAULT_MODEL[harness.kind]);
      if (floorError !== null) return { declined: floorError };
    }

    const resume = harness ? await resolveCopilotResume(taskId, harness) : { sessionId: null, note: "no prior GitHub Copilot session — starting fresh" };
    const priorSessionId = resume.sessionId;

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
      tmuxSession: sessionNameFor(taskId),
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
      // Carry the id forward up front so a reattach mid-turn finds it before
      // the driver's own `onSessionId` re-stamps it (idempotent). Null when
      // this turn starts fresh — `onSessionId` fills in the minted uuid.
      copilotSessionId: priorSessionId,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "copilot";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    onChunk("user", normalizeUserText(line));
    onChunk("status", resume.note);

    if (!harness) {
      onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return newRunId;
    }

    const { agent } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: line,
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, sessionIdPatchFor(harness.kind, sessionId)),
      copilotSubagents: makeCopilotSubagentSink(newRunId, taskId),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        resumeSessionId: priorSessionId,
      },
    });
    if (!agent) {
      // spawnAgentOrFail already failed this run row and bounced the task to
      // `ready` (a tmux launch failure surfaces here too). attachDoneHandler —
      // the only drain caller — never runs, so drop the queue rather than
      // strand follow-ups that would resurface out of order on a later turn.
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      copilotTurnQueue.delete(taskId);
      return newRunId;
    }
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      // Stop landed while the spawn was in flight (see `pendingCancelRunIds`):
      // the queue is dropped here (kept in the backlog on a pipeline step).
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return newRunId;
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return newRunId;
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After a copilot turn resolves, spawn the next queued follow-up (if any) as a
 * fresh resume turn. No-op while a run is still active for the task, and the
 * stale queue is abandoned if the task's agent was switched away from copilot
 * mid-flight. A queued follow-up Pre-flight 1b refuses moves — with everything
 * queued behind it — to the backlog tray with a status line, as codex's does.
 */
async function drainCopilotQueue(taskId: string): Promise<void> {
  const q = copilotTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  if (!task || (await resolveHarness(task.agent))?.kind !== "copilot") {
    copilotTurnQueue.delete(taskId);
    return;
  }
  if (task.runId && active.has(task.runId)) return;
  const next = q.shift();
  if (q.length === 0) copilotTurnQueue.delete(taskId);
  if (next === undefined) return;
  const result = await spawnCopilotTurnNow(task, taskId, next.expanded);
  if (result === null) {
    // Another spawn holds the `startingTaskIds` claim; its own done handler
    // drains the queue, so put the line back at the front instead of losing it.
    const rest = copilotTurnQueue.get(taskId) ?? [];
    copilotTurnQueue.set(taskId, [next, ...rest]);
    return;
  }
  if (typeof result !== "object") return;
  const stranded = [next, ...(copilotTurnQueue.get(taskId) ?? [])];
  copilotTurnQueue.delete(taskId);
  // `backlog.add` PREPENDS, so restash in reverse send order: the refused line
  // lands on top and the tray reads chronologically. RAW text, so the tray's
  // dedupe matches a draft saved with the same `@token`s.
  for (const item of [...stranded].reverse()) await restashPasteWithheldText(taskId, item.raw);
  const lastRunId = (await runs.listForTask(taskId))[0]?.id;
  if (lastRunId) {
    const what = stranded.length === 1 ? "queued message not sent" : `${stranded.length} queued messages not sent`;
    const data = `${what} — saved to your backlog; resend from the tray after upgrading. ${result.declined}`;
    await saveAndEmit({ runId: lastRunId, taskId, stream: "status", data });
  }
}

/**
 * Per-task queue of follow-up lines received while an fx turn is in flight.
 * fx is driven over ACP/stdio (`fx-acp.ts`), one turn per spawn — no
 * persistent REPL, no tmux session — so exactly like codex/cursor/gemini we
 * hold the message and spawn a fresh resumed turn once the active turn
 * resolves (`drainFxQueue`, called from `attachDoneHandler`). On fx 0.0.13 or
 * later a follow-up usually steers the running turn instead
 * (`ActiveRun.steer`) and only lands here when steering isn't possible (older
 * fx, still in the handshake, over 64 KiB), when an earlier follow-up is
 * already waiting here (a later message never steers past it) — or when fx
 * didn't take the steer before the turn ended (`fxSteerDroppedHandler`,
 * re-queued in send order unless the task was torn down or moved to another
 * fx harness).
 */
const fxTurnQueue = new Map<string, QueuedSteerLine[]>();

/** One queued follow-up of a kind that steers (fx, antigravity). `echoed` marks
 *  a dropped steer: its `user` bubble was already written on the run it
 *  steered, so the turn that sends it must not write a second one. `seq` is the
 *  order the user sent it in (`steerSendSeq`) — a dropped steer re-enters the
 *  queue at the position it was sent, not behind follow-ups queued after it. */
interface QueuedSteerLine {
  line: string;
  seq: number;
  echoed?: boolean;
}

/** Monotonic send order across every such follow-up (queued or steered). */
let steerSendSeq = 0;

/** Steers sent into a still-running run, keyed by that run's id, with the send
 *  order each was given — so `requeueDroppedSteer` can re-queue a dropped one
 *  in place. Absorbed steers are never reported back; the run's entry is
 *  forgotten once it settles (`drainFollowUpQueues`). */
const pendingSteers = new Map<string, { text: string; seq: number }[]>();

/** Inserts `item` into `q` keeping it ordered by `seq`. */
function insertBySendOrder(q: QueuedSteerLine[], item: QueuedSteerLine): void {
  const at = q.findIndex((existing) => existing.seq > item.seq);
  if (at === -1) q.push(item);
  else q.splice(at, 0, item);
}

/**
 * Put a steer the turn didn't take back on `spec.queue` as the task's next turn
 * (no second `user` bubble), and say so with `spec.status`. Called before the
 * run's `done` resolves, so the drain `attachDoneHandler` runs after every
 * settle (cancelled included) picks it up. Dropped instead when the task is
 * gone, archived, being deleted, or no longer on the harness the run was
 * spawned with (`harnessId`) — the teardowns that clear the queue outright. A
 * switch to ANOTHER account of the same kind counts as a teardown too: the
 * queued turn would resume the old account's session id under the new one. A
 * Stop is not a teardown: its dropped steers re-queue and drain like any other
 * queued follow-up — except on a pipeline step task, whose queue a Stop moves
 * into the backlog tray (`drainFollowUpQueues`): the steer is still queued in
 * send order so it lands there with the rest, and no line is written.
 *
 * Callers can't wait, so the task row is not read here: a delete or archive in
 * progress is known in memory (`isTaskTearingDown`), and the entry is queued at
 * once, in send order. Whether the task still exists, is unarchived and is
 * still on `harnessId` is then read in the run's event queue (the done handler
 * waits for that queue before its drain); an entry that fails it is taken back
 * out of the queue.
 */
function requeueDroppedSteer(
  spec: { kind: "fx" | "antigravity"; queue: Map<string, QueuedSteerLine[]>; status: string },
  run: { taskId: string; runId: string; harnessId: string },
  text: string,
): void {
  const { taskId, runId, harnessId } = run;
  // Recover the send order this steer was given when it was sent.
  const pending = pendingSteers.get(runId);
  const idx = pending?.findIndex((p) => p.text === text) ?? -1;
  const seq = idx >= 0 ? pending!.splice(idx, 1)[0]!.seq : ++steerSendSeq;
  // `isTaskTearingDown` covers the window where a delete has started (its
  // queue clear already ran) but the row still exists — `deleteTask` kills
  // the run and drops its session before `tasks.delete`.
  if (isTaskTearingDown(taskId)) return;
  const entry: QueuedSteerLine = { line: text, seq, echoed: true };
  const q = spec.queue.get(taskId) ?? [];
  insertBySendOrder(q, entry);
  spec.queue.set(taskId, q);
  // The handle is still registered here: a stopped step's queue goes to the
  // backlog, not a turn.
  const cancelled = active.get(runId)?.cancelled === true;
  // Exiting (`freezeLaunches`): the drain stashes it into the backlog
  // instead of sending it as the next turn, so it is not announced.
  const frozen = launchesFrozenFlag;
  saveAndEmit(
    { runId, taskId, stream: "status", data: spec.status },
    async () => {
      const snap = await readTaskSnapshot(taskId);
      const task = snap.task;
      const valid = task != null && task.archivedAt == null && snap.harness?.kind === spec.kind && snap.harness.id === harnessId;
      if (!valid) {
        const queued = spec.queue.get(taskId);
        const at = queued?.indexOf(entry) ?? -1;
        if (queued && at >= 0) {
          queued.splice(at, 1);
          if (queued.length === 0) spec.queue.delete(taskId);
        }
        return false;
      }
      if (frozen) return false;
      return !(cancelled && task.pipelineParentId != null);
    },
  ).catch((err: unknown) => {
    console.warn(`[agetor] checking a dropped ${spec.kind} steer for task ${taskId} failed:`, err);
  });
}

/**
 * The `onSteerDropped` callback an fx spawn carries: a steer fx didn't take
 * before its turn ended is queued as the task's next turn
 * ({@link requeueDroppedSteer}). The driver calls it BEFORE the run's `done`
 * resolves, and asks synchronously whether to say "sending it as the next
 * turn": that isn't known without reading the task, so the answer is always
 * `false` and the line (`FX_STEER_DROPPED_STATUS`) is written here, in the slot
 * the driver would have written it, only when the check passed.
 */
function fxSteerDroppedHandler(taskId: string, runId: string, harnessId: string): (text: string) => boolean {
  return (text) => {
    requeueDroppedSteer(
      { kind: "fx", queue: fxTurnQueue, status: FX_STEER_DROPPED_STATUS },
      { taskId, runId, harnessId },
      text,
    );
    return false;
  };
}

/**
 * Pending auto-resume timer for a paused fx task, one per task id (plan
 * `docs/plans/fx-recovery-follow-ups.md` §3.2, T2). Every timer stored here
 * is `.unref()`'d (never what keeps the process alive) and identity-checked
 * on fire — the callback compares itself against whatever is CURRENTLY in
 * this map for the task id before acting, so a stale callback from a timer
 * that was already cancelled-and-replaced (or cancelled outright, if
 * `clearTimeout` itself somehow didn't prevent the fire) can never double-act.
 * See `armFxAutoResumeTimer`/`cancelFxAutoResumeTimer`.
 */
const fxAutoResumeTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Synchronous double-resume guard for `resumeFxRecovery` (moved here from
 * the route's own `fxResumesInFlight` set — see that function's doc): claimed
 * before any `await`, so two POSTs (or a POST racing the auto-resume timer)
 * landing on the same task can't both pass the function's internal gating and
 * both spawn a continue-recovery run against fx's single checkpoint.
 */
const resumingTaskIds = new Set<string>();
/** Tasks whose auto-resume timer has claimed its schedule and not yet started
 *  (or failed to start) the resume. */
const fxFiringTaskIds = new Set<string>();

/**
 * Whether a paused fx response of this task may still be continued on its own:
 * a turn is settling (that is when a resume gets scheduled), or one is
 * scheduled or starting. The pipeline runner asks before it reads a failed
 * helper run as the helper's result.
 */
export async function mayAutoResumeFx(taskId: string): Promise<boolean> {
  const task = await tasks.get(taskId);
  if (!task || (await resolveHarness(task.agent))?.kind !== "fx") return false;
  if (isTurnSettling(taskId) || fxFiringTaskIds.has(taskId) || resumingTaskIds.has(taskId)) return true;
  return (await tasks.get(taskId))?.fxRecovery?.autoResume != null;
}

/**
 * Read the fx auto-resume preference pair, with the `AGETOR_FX_AUTO_RESUME_
 * DELAY_MS` env var (test seam — an integer number of milliseconds, `>= 0`)
 * overriding the preference-derived delay when set. Preferences are read
 * fresh on every call (no caching) — this only ever runs at pause-record time
 * and re-arm time, not on any hot path.
 */
async function fxAutoResumePrefs(): Promise<{ enabled: boolean; delayMs: number }> {
  const { enabled, delaySec } = parseFxAutoResumePrefs(await preferences.list());
  let delayMs = delaySec * 1000;
  const envOverride = process.env.AGETOR_FX_AUTO_RESUME_DELAY_MS;
  if (envOverride !== undefined) {
    const parsed = Number.parseInt(envOverride, 10);
    if (Number.isFinite(parsed) && parsed >= 0) delayMs = parsed;
  }
  return { enabled, delayMs };
}

/**
 * Arm (or re-arm) the auto-resume timer for `taskId` to fire at `at` (ms
 * epoch) — shared by `recordFxPause` (fresh schedule) and `rearmFxAutoResumes`
 * (boot re-arm). Any existing timer for the task is cleared first, so calling
 * this twice for the same task never leaves two timers racing. The armed
 * timer identity-checks itself against the map before acting (see
 * `fxAutoResumeTimers`'s doc) and is `.unref()`'d.
 */
function armFxAutoResumeTimer(taskId: string, at: number): void {
  const existing = fxAutoResumeTimers.get(taskId);
  if (existing) clearTimeout(existing);
  const delayMs = Math.max(0, at - Date.now());
  const handle = setTimeout(() => {
    if (fxAutoResumeTimers.get(taskId) !== handle) return;
    fxAutoResumeTimers.delete(taskId);
    fireFxAutoResume(taskId, at).catch((err: unknown) => {
      console.warn(`[agetor] fx auto-resume for task ${taskId} failed:`, err);
    });
  }, delayMs);
  handle.unref();
  fxAutoResumeTimers.set(taskId, handle);
}

/** Cancel any pending auto-resume timer for `taskId` — timer bookkeeping
 *  only, never touches the persisted `fxRecovery` row. See `clearFxRecovery`
 *  for the DB-clearing counterpart, and `cancelFxAutoResume` for the
 *  user-facing cancel (which does both, plus a status line and event). */
function cancelFxAutoResumeTimer(taskId: string): void {
  const existing = fxAutoResumeTimers.get(taskId);
  if (existing) {
    clearTimeout(existing);
    fxAutoResumeTimers.delete(taskId);
  }
}

/** Cancel the task's auto-resume timer AND clear its persisted `fxRecovery`
 *  row outright — no status line, no `autoResumeStopped` reason, no event:
 *  this is the "the pause chain is over, full stop" reset used by
 *  `spawnFxRun`'s `{line}` row lifecycle, `startTask` (starting an fx task
 *  fresh), `reconcileTaskSession` (agent switch), `archiveTask`, and
 *  `deleteTask`. Contrast `cancelFxAutoResume`, the user-facing cancel that
 *  keeps the row (just nulls its schedule) and leaves a breadcrumb. */
async function clearFxRecovery(taskId: string): Promise<void> {
  cancelFxAutoResumeTimer(taskId);
  await tasks.setFxRecovery(taskId, null);
}

/** Append a plain status line to an already-settled (or otherwise
 *  not-currently-spawning) run and broadcast it live over the run's SSE
 *  channel — the same `runs.appendEvent` + `emit` pair used post-hoc
 *  elsewhere (e.g. `pullBackParkedTask`, fx's auto-resume breadcrumbs) for a
 *  status line landing on a run with no active `onChunk` handler in scope.
 *  Exported for `pipeline-runner.ts`'s handoff-reminder status lines, which
 *  land on a step task's run from outside any spawn — `runs.appendEvent`
 *  alone would persist the line but never reach a live SSE subscriber. */
export async function appendRunStatusLine(taskId: string, runId: string, data: string): Promise<void> {
  await saveAndEmit({ runId, taskId, stream: "status", data });
}

/** @deprecated thin fx-named alias of {@link appendRunStatusLine} — kept so
 *  every existing fx call site reads unchanged; new callers should use the
 *  generic export directly. */
async function appendFxStatusLine(taskId: string, runId: string, data: string): Promise<void> {
  await appendRunStatusLine(taskId, runId, data);
}

/**
 * Send a follow-up to an fx task. Each follow-up is its own run row + its own
 * resumed ACP turn (sequential-turn model, same as codex/cursor/gemini). When
 * a turn is already running, the message steers it (fx 0.0.13 or later, no
 * new run row) or, when it can't, is queued; otherwise it spawns
 * immediately. Returns the run id the message was attached to, or null on
 * lookup failure — or when `spawnFxRun` declined to mint a run because
 * `startingTaskIds` was already claimed for this task (see that set's doc,
 * near `startTask`).
 */
async function sendFxTurn(
  taskId: string,
  line: string,
  onlyIfIdle = false,
): Promise<string | IdleOnlyBusy | null> {
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // Idle-only send: refuse before ANY side effect — including the auto-resume
  // timer cancel below, the steer attempt and the queue push (see
  // `sendCodexTurn`). Decided from one read with nothing awaited before the
  // busy/idle decision.
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) return { busy: true };
  // A follow-up message is an implicit cancel of any pending auto-resume
  // schedule (plan §3.4 / T2 item 8) — whichever branch below runs, the
  // pause chain is over. The full row clear happens once the turn actually
  // spawns, via `spawnFxRun`'s `{ line }` row lifecycle (immediately below
  // for the idle branch, or later via `drainFxQueue` for the queued one) —
  // here it's just the timer, so a still-in-flight schedule can't fire while
  // this follow-up is in transit.
  cancelFxAutoResumeTimer(taskId);
  const activeHandle = task.runId ? active.get(task.runId) : undefined;
  if (task.runId && activeHandle) {
    // fx 0.0.13 or later: steer the running turn first — the message joins
    // this turn and gets no run row of its own. `steer` is absent (older fx,
    // other fakes) or returns false (no capability, still in the handshake,
    // over 64 KiB) when that isn't possible; then queue exactly as before. A
    // steer fx later drops comes back through `fxSteerDroppedHandler`. Never
    // steer past a non-empty queue: an earlier message that had to queue
    // (sent during the handshake, over 64 KiB, or still waiting behind a turn
    // the queue started) must reach the model before this one does.
    const seq = ++steerSendSeq;
    const queueEmpty = (fxTurnQueue.get(taskId)?.length ?? 0) === 0;
    if (queueEmpty && activeHandle.steer?.(line) === true) {
      const pending = pendingSteers.get(task.runId) ?? [];
      pending.push({ text: line, seq });
      pendingSteers.set(task.runId, pending);
    } else {
      const q = fxTurnQueue.get(taskId) ?? [];
      q.push({ line, seq });
      fxTurnQueue.set(taskId, q);
    }
    // Record the user bubble on the active run so the panel reflects it right
    // away; a queued turn that answers it lands as a later run row.
    const runId = task.runId;
    const data = normalizeUserText(line);
    await saveAndEmit({ runId, taskId, stream: "user", data });
    return runId;
  }
  // `spawnFxRun` now returns `{ runId, spawned, error? }` (Phase 8 review
  // #10) so `resumeFxRecovery` can tell a real spawn from a run row that's
  // already `failed`; a follow-up send has no separate "spawn failed" status
  // to report through — the failure is already visible on the run row and
  // its `stderr`/status chunks, same as before this change — so this caller
  // keeps returning the bare run id string, mapping `null` (already
  // starting) through unchanged.
  const result = await spawnFxRun(task, taskId, { line });
  return result ? result.runId : null;
}

/**
 * The two shapes `spawnFxRun` can start: an ordinary follow-up carrying a
 * user-typed `line` (echoed as a `user` bubble, sent as the turn's prompt),
 * or a `continueRecovery` turn that resumes a PAUSED model response (see
 * `resumeFxRecovery`, plan §3.5) with no new prompt at all — fx's own
 * checkpoint supplies the continuation. `origin`/`attempt`/`max` are set only
 * when `resumeFxRecovery` was itself invoked by the auto-resume engine
 * (`fireFxAutoResume`) — they change nothing about the spawn itself, only the
 * opening status line text (plan §3 T2 item 6), so a transcript reader can
 * tell an automatic resume apart from a manual click.
 */
type FxTurn =
  | { line: string; echoed?: boolean }
  | { continueRecovery: true; origin?: "manual" | "auto"; attempt?: number; max?: number };

/**
 * Spawn a fresh fx turn that resumes the task's prior conversation via fx's
 * ACP session id. New run row, new spawn — fx has no persistent tmux session
 * to reuse (see fx-acp.ts) — same session id carried forward. Like codex's
 * thread id, fx's session id is DISCOVERED post-hoc (from ACP's `session/new`
 * response), so it's carried forward on the insert below and re-stamped
 * (idempotently) once `onSessionId` fires again for this turn.
 *
 * Handles both {@link FxTurn} variants; everything (the `startingTaskIds`
 * claim, the run-row insert, the column flip/emit, `spawnAgentOrFail` /
 * `registerActiveRun` / `attachDoneHandler`, and the queue-drop-on-spawn-
 * failure) is identical between them. They differ only in: whether a `user`
 * bubble is echoed (never for `continueRecovery` — nothing was typed — nor
 * for a dropped steer, `echoed: true`, whose bubble already exists), the
 * status line, the prompt text handed to the driver (`""` for
 * `continueRecovery`; fx-acp.ts sends an empty `prompt` content array
 * downstream when `continueRecovery` is set, per ACP's continue-recovery
 * shape), and `opts.continueRecovery`.
 *
 * Return shape (Phase 8 review #10 fix): `null` still means "declined to
 * mint a run because `startingTaskIds` was already claimed for this task" —
 * the pre-existing "already starting" signal every caller already checks
 * for. Every OTHER path now returns `{ runId, spawned, error? }` instead of
 * a bare `runId` string, because the two failure branches below (missing
 * harness; `spawnAgentOrFail` throw) used to return the SAME `newRunId` a
 * successful spawn does, even though the run row they just wrote is already
 * `failed` and no agent process is running. `resumeFxRecovery` used to take
 * that truthy `runId` at face value and report `{ ok: true, runId }` for a
 * resume that never started — see that function's doc for the HTTP-layer
 * fallout. `spawned: false` carries a human-readable `error` (the harness
 * text, or `spawnAgentOrFail`'s own `message`) so callers can surface real
 * failure text instead of pretending the turn is running.
 */
async function spawnFxRun(
  task: Task,
  taskId: string,
  turn: FxTurn,
): Promise<{ runId: string; spawned: boolean; error?: string } | null> {
  // Claim the unified "starting" slot before touching the DB — see
  // `startingTaskIds`'s doc (near `startTask`) and the matching comment in
  // `spawnCodexTurnNow` for the double-mint race this closes. `null` is
  // unambiguous: every other return path below yields `newRunId`.
  if (startingTaskIds.has(taskId)) return null;
  startingTaskIds.add(taskId);
  try {
    const priorSessionId = await lastSessionIdForTask(task, "fx_session_id");
    const cwd = task.worktreePath ?? task.workdir;
    const harness = await resolveHarness(task.agent);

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
      tmuxSession: sessionNameFor(taskId),
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: priorSessionId,
      antigravitySessionId: null,
      // Durable "nobody asked for this turn" marker — the pipeline runner
      // reads it to tell an automatic resume from a user-started turn.
      origin: "continueRecovery" in turn && turn.origin === "auto" ? "auto-resume" : null,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const kind: AgentKind = harness?.kind ?? "fx";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    if ("line" in turn) {
      // A dropped steer's bubble already sits on the run it steered.
      if (turn.echoed !== true) onChunk("user", normalizeUserText(turn.line));
      onChunk(
        "status",
        priorSessionId
          ? `resuming fx session ${priorSessionId.slice(0, 8)}…`
          : "no prior fx session — starting fresh",
      );
      // A fresh follow-up turn is spawning — the pause chain (if any) is
      // over: whatever checkpoint fx had, this new prompt supersedes it, and
      // there's nothing left to auto-resume (plan §3 T2 item 7).
      await clearFxRecovery(taskId);
    } else {
      // `resumeFxRecovery` already checked `lastSessionIdForTask(task, "fx_session_id")` is
      // non-null before ever calling this — `priorSessionId` here is a
      // fresh re-read of the same query, not the value that check saw, so
      // the `?? ""` stays purely defensive against a same-instant race
      // rather than a case this path expects to hit.
      const sessionPrefix = (priorSessionId ?? "").slice(0, 8);
      onChunk(
        "status",
        turn.origin === "auto"
          ? `auto-resuming paused fx response (${turn.attempt}/${turn.max}) in session ${sessionPrefix}…`
          : `resuming paused fx response in session ${sessionPrefix}…`,
      );
      // A continue-recovery turn is now in flight for this pause — cancel
      // any pending timer (the resume is happening right now, manually or
      // automatically) but KEEP the row (just clear its schedule) rather than
      // wipe it outright: `noteFxRunSettled`/`recordFxPause` read the row's
      // `autoResumeCount` when this run settles, and if it pauses again that
      // read is what continues the chain's count instead of restarting it at
      // 0. Re-read fresh rather than trusting `task.fxRecovery` — a manual
      // resume may have just mutated the row moments ago in `resumeFxRecovery`
      // (plan §3 T2 item 7).
      cancelFxAutoResumeTimer(taskId);
      const currentRec = (await tasks.get(taskId))?.fxRecovery;
      if (currentRec) {
        await tasks.setFxRecovery(taskId, { ...currentRec, autoResume: null, autoResumeStopped: undefined });
      }
    }

    if (!harness) {
      const error = `harness "${task.agent}" not found — cannot resume`;
      onChunk("stderr", error);
      await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      await tasks.update(taskId, { column: "ready", runId: null });
      return { runId: newRunId, spawned: false, error };
    }

    const { agent, message } = await spawnAgentOrFail({
      taskId,
      runId: newRunId,
      harness,
      prompt: "line" in turn ? turn.line : "",
      cwd,
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(newRunId, { fxSessionId: sessionId }),
      onSteerDropped: fxSteerDroppedHandler(taskId, newRunId, harness.id),
      opts: {
        mode: task.mode,
        model: task.model ?? DEFAULT_MODEL[harness.kind],
        effort: task.effort,
        speed: task.speed,
        maxMode: task.maxMode,
        resumeSessionId: priorSessionId,
        ...("continueRecovery" in turn ? { continueRecovery: true } : {}),
      },
    });
    if (!agent) {
      // See the matching comment in spawnCodexTurnNow: spawnAgentOrFail already
      // failed this run and attachDoneHandler (the only caller of
      // drainFxQueue) never runs, so drop the queue rather than let queued
      // follow-ups resurface out of order on a later turn.
      pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
      fxTurnQueue.delete(taskId);
      return {
        runId: newRunId,
        spawned: false,
        error: message || "fx could not be started — see the run's status line",
      };
    }
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      // Stop landed while the spawn was in flight (see `pendingCancelRunIds`):
      // the run is settled `cancelled` and attachDoneHandler never runs, so
      // the queue is dropped here (kept in the backlog on a pipeline step).
      await dropQueuedFollowUpsAfterPendingCancel(taskId, newRunId);
      return { runId: newRunId, spawned: false, error: "cancelled by user before the agent launched" };
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return { runId: newRunId, spawned: true };
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * After an fx turn resolves, spawn the next queued follow-up (if any) as a
 * fresh resume turn. No-op while a run is still active for the task, or if
 * the task's agent was switched away from fx mid-flight.
 */
async function drainFxQueue(taskId: string): Promise<void> {
  const q = fxTurnQueue.get(taskId);
  if (!q || q.length === 0) return;
  const task = await tasks.get(taskId);
  // Task vanished, or its agent was switched away from fx while a turn was
  // in flight — abandon the stale queue. Without this guard, draining after
  // an fx→claude switch would spawn the follow-up against the new claude
  // harness with an fx session id, which claude rejects.
  if (!task || (await resolveHarness(task.agent))?.kind !== "fx") {
    fxTurnQueue.delete(taskId);
    return;
  }
  if (task.runId && active.has(task.runId)) return;
  const next = q.shift();
  if (q.length === 0) fxTurnQueue.delete(taskId);
  if (next !== undefined) {
    await spawnFxRun(task, taskId, next.echoed ? { line: next.line, echoed: true } : { line: next.line });
  }
}


/**
 * The single source of truth for "does this task have a resumable fx pause
 * right now, and which run/payload is it?" — extracted from what used to be
 * `resumeFxRecovery`'s own inline gating (plan §3 T2 item 3) so
 * `noteFxRunSettled`/`recordFxPause` (deciding whether to schedule an
 * auto-resume) and `rearmFxAutoResumes` (deciding whether a persisted
 * schedule still points at something real) can mirror the exact same check
 * `resumeFxRecovery` itself uses, without duplicating the run/sentinel
 * lookup. Returns `null` when the task's latest run isn't `failed`, or its
 * last `FX_RECOVERY_STATUS_PREFIX` sentinel isn't resumable
 * (`isFxRecoveryResumable`) — same two SQL lookups `resumeFxRecovery` always
 * ran, just named and reusable now.
 */
async function latestResumableFxPause(taskId: string): Promise<{ runId: string; payload: FxRecoveryPayload } | null> {
  const latestRun = await op("orchestrator.latestRunById", [taskId]);
  if (!latestRun || latestRun.status !== "failed") return null;
  // Harness-scoped (D-15): a pause recorded by another fx harness belongs to
  // that account's session, which this harness can't continue — the resume
  // would pick this harness's own session id (or none).
  const task = await tasks.get(taskId);
  if (!task || ((await resolveHarness(latestRun.agent))?.id ?? latestRun.agent) !== taskHarnessId(task)) return null;

  const sentinel = await runs.lastStatusDataWithPrefix(latestRun.id, FX_RECOVERY_STATUS_PREFIX);
  const payload = sentinel ? parseFxRecoveryPayload(sentinel.slice(FX_RECOVERY_STATUS_PREFIX.length)) : null;
  if (!payload || !isFxRecoveryResumable(payload)) return null;

  return { runId: latestRun.id, payload };
}

/** The task's fx `--version` line through the 60 s probe cache, or `null`
 *  (also for a task whose harness isn't fx: no other CLI's version counts).
 *  A probe that throws (the spawn itself failing, e.g. EACCES) reads as
 *  unknown too, so the boot sweep, a detached auto-resume and a manual
 *  Resume keep today's behaviour instead of rejecting. */
async function fxCliVersion(task: Task): Promise<string | null> {
  const harness = await resolveHarness(task.agent);
  if (harness?.kind !== "fx") return null;
  try {
    return await cachedCliVersion(harness);
  } catch {
    return null;
  }
}

/** Same, without probing: the last version `checkHarness` saw, or `null`. */
async function peekFxCliVersion(task: Task): Promise<string | null> {
  const harness = await resolveHarness(task.agent);
  return harness?.kind === "fx" ? peekCachedCliVersion(harness) : null;
}

/**
 * fx-only settlement hook (plan §3 T2 item 4) — called from BOTH
 * `attachDoneHandler` branches (`.then` and `.catch`) right after the run's
 * status/column are persisted and BEFORE `drainFxQueue` runs, so a queued
 * follow-up (whose own spawn clears this row — see `spawnFxRun`'s `{ line }`
 * row lifecycle) always sees this hook's decision land first. A no-op for
 * every non-fx task.
 *
 * Takes the already-fetched `task` from the caller (Phase 8 review #4) rather
 * than re-reading by id — `attachDoneHandler` already has it in scope at both
 * call sites, and a second unconditional `tasks.get` here was a redundant
 * query on every single run settlement, fx or not. The kind check below reads
 * from that (possibly a beat stale by the time earlier settlement steps ran)
 * object — `task.agent`/its harness kind cannot change mid-settlement, so
 * staleness there is harmless. Freshness only actually matters for the
 * decision that follows, so THAT re-reads explicitly, right where it's used.
 *
 * Two outcomes: the run that just settled IS the task's latest resumable
 * pause (`newStatus === "failed"` and `latestResumableFxPause` names this
 * exact `runId`) → `recordFxPause` records/schedules it. Otherwise, if the
 * task was carrying a stale `fxRecovery` row from an earlier pause in this
 * chain, it's cleared via `clearFxRecovery` (not a bare `tasks.setFxRecovery(
 * taskId, null)` — Phase 8 review #5: a bare DB clear left the in-memory
 * `fxAutoResumeTimers` entry armed, so a run that settled for an unrelated
 * reason while an auto-resume timer from an earlier pause was still pending
 * could let that timer fire later against a row that no longer says
 * `autoResume`, doing nothing useful but leaking the timer past this task's
 * own settlement) — a run that recovered, or failed for an unrelated reason,
 * or succeeded outright, all end the chain the same way.
 */
async function noteFxRunSettled(task: Task | null, runId: string, newStatus: RunStatus): Promise<void> {
  if (!task || (await resolveHarness(task.agent))?.kind !== "fx") return;
  const taskId = task.id;
  const pause = newStatus === "failed" ? await latestResumableFxPause(taskId) : null;
  if (pause && pause.runId === runId) {
    // fx 0.0.15+ can't continue the pause, so record nothing: no badge, no
    // auto-resume, and RunPanel drops its Resume button on the same version.
    // Synchronous, so it reads the last probed version (the start pre-flight
    // primed it); unknown keeps today's behaviour.
    if (!fxSupportsContinueRecovery(await peekFxCliVersion(task))) {
      await appendFxStatusLine(taskId, runId, FX_RESUME_UNSUPPORTED_TEXT);
      if ((await tasks.get(taskId))?.fxRecovery != null) await clearFxRecovery(taskId);
      return;
    }
    await recordFxPause(taskId, runId, pause.payload);
    return;
  }
  // Freshness matters here: `task.fxRecovery` may already be behind by the
  // time this runs (earlier settlement steps in the same handler — column
  // update, plan detection — could have touched the row), so re-read before
  // deciding whether a stale row needs clearing.
  const fresh = await tasks.get(taskId);
  if (fresh?.fxRecovery != null) await clearFxRecovery(taskId);
}

/**
 * Record a freshly-paused fx run and, unless auto-resume is disabled, the
 * chain has hit its cap, or a follow-up is already queued (see below),
 * schedule the next auto-resume attempt. Called only from `noteFxRunSettled`
 * once it has confirmed `runId` IS the task's current resumable pause.
 *
 * `autoResumeCount` carries forward from the task's PRIOR `fxRecovery` row
 * when one exists — a non-null `prev` means this run was itself a
 * continue-recovery turn that paused again, so the chain continues counting
 * rather than resetting to 0 (only a full `clearFxRecovery` — a normal turn,
 * recovery, archive/delete/switch — resets the count, by clearing the row
 * entirely).
 *
 * `attempt` convention (Phase 8 review #6) — every `fx-auto-resume`
 * `GlobalEvent` and every `TaskFxRecovery.autoResume` row carries an
 * `attempt` field, but what it COUNTS differs by state, so read it against
 * the state it's attached to, not in isolation:
 *   - `scheduled` / `fired` → the ordinal of the attempt being armed (here)
 *     or fired (`fireFxAutoResume`) — i.e. `autoResumeCount + 1` at the
 *     moment the timer is set, echoed back unchanged when it fires.
 *   - `disabled` → the ordinal that WOULD have been scheduled had the
 *     preference been on (`autoResumeCount + 1`) — there is no real attempt
 *     to number, so this reports what was skipped.
 *   - `exhausted` → always `FX_AUTO_RESUME_MAX` (the cap itself, same value
 *     as `max`), not `autoResumeCount` — the row only reaches this branch
 *     once `autoResumeCount` has already climbed to the cap, so the two are
 *     numerically identical today, but pinning it to the named constant
 *     documents the intent ("we stopped AT the cap") instead of leaning on
 *     an incidental equality between a counter and a constant.
 */
async function recordFxPause(taskId: string, runId: string, payload: FxRecoveryPayload): Promise<void> {
  const prev = (await tasks.get(taskId))?.fxRecovery ?? null;
  const autoResumeCount = prev?.autoResumeCount ?? 0;

  const base: TaskFxRecovery = {
    state: "paused",
    runId,
    pausedAt: Date.now(),
    autoResume: null,
    autoResumeCount,
  };
  if (payload.cause !== undefined) base.cause = payload.cause;
  if (payload.attempt !== undefined) base.attempt = payload.attempt;
  if (payload.attemptLimit !== undefined) base.attemptLimit = payload.attemptLimit;
  if (payload.message !== undefined) base.message = payload.message;

  // A follow-up is already queued for this task — it will consume the
  // checkpoint (and clear this row via `spawnFxRun`'s `{ line }` row
  // lifecycle) a beat from now, via `drainFxQueue` right after this hook
  // returns. Persist the row so `autoResumeCount` still carries forward if
  // THAT turn also pauses, but skip the schedule/status-line/event — there's
  // nothing here for the user to act on (plan §3 T2 item 4).
  if ((fxTurnQueue.get(taskId)?.length ?? 0) > 0) {
    await tasks.setFxRecovery(taskId, base);
    return;
  }

  const prefs = await fxAutoResumePrefs();
  if (!prefs.enabled) {
    // `disabled`: the ordinal that would have run — see this function's
    // "attempt convention" doc.
    const attempt = autoResumeCount + 1;
    await tasks.setFxRecovery(taskId, { ...base, autoResumeStopped: "disabled" });
    await appendFxStatusLine(taskId, runId, "auto-resume disabled in Settings — resume manually");
    await emitGlobal({ kind: "fx-auto-resume", taskId, state: "disabled", attempt, max: FX_AUTO_RESUME_MAX, ts: Date.now() });
    return;
  }

  if (autoResumeCount >= FX_AUTO_RESUME_MAX) {
    await tasks.setFxRecovery(taskId, { ...base, autoResumeStopped: "exhausted" });
    await appendFxStatusLine(
      taskId,
      runId,
      `auto-resume gave up after ${FX_AUTO_RESUME_MAX} attempts — resume manually once the limit clears`,
    );
    await emitGlobal({
      kind: "fx-auto-resume",
      taskId,
      state: "exhausted",
      // `exhausted`: the cap itself, not `autoResumeCount` — see this
      // function's "attempt convention" doc.
      attempt: FX_AUTO_RESUME_MAX,
      max: FX_AUTO_RESUME_MAX,
      ts: Date.now(),
    });
    return;
  }

  const { delayMs } = prefs;
  const at = Date.now() + delayMs;
  const delaySec = Math.round(delayMs / 1000);
  // `scheduled`: the ordinal being armed — see this function's "attempt
  // convention" doc.
  const attempt = autoResumeCount + 1;
  await tasks.setFxRecovery(taskId, { ...base, autoResume: { at, attempt, max: FX_AUTO_RESUME_MAX, delaySec } });
  await appendFxStatusLine(taskId, runId, `auto-resume scheduled in ${delaySec} s (${attempt}/${FX_AUTO_RESUME_MAX})`);
  await emitGlobal({ kind: "fx-auto-resume", taskId, state: "scheduled", at, attempt, max: FX_AUTO_RESUME_MAX, ts: Date.now() });
  armFxAutoResumeTimer(taskId, at);
}

/**
 * Fire one auto-resume attempt (plan §3 T2 item 5). Identity-checking and
 * removing the timer entry itself is the caller's job (`armFxAutoResumeTimer`'s
 * `setTimeout` callback) — by the time this runs, the timer that scheduled it
 * is already gone from `fxAutoResumeTimers`. Re-validates against a fresh
 * read before acting: the persisted schedule must still name this exact `at`
 * (a cancel, a manual resume, or a re-arm since this timer was set would have
 * changed or nulled it), the task must not be archived, and no turn may
 * already be in flight — all of which can legitimately have changed in the
 * time between arming and firing.
 *
 * The `attempt` this emits/persists is "the ordinal being fired" — see the
 * convention note on `recordFxPause`. If `resumeFxRecovery` itself rejects
 * the attempt (a gate flipped between arming and firing, or the spawn threw),
 * that's a genuine failure of THIS auto-resume attempt, not a user cancel —
 * the row is marked `autoResumeStopped: "failed"` (not `"cancelled"`, which
 * is reserved for an explicit user/Stop cancel via `cancelFxAutoResume`) so
 * the notice/badge can tell the two apart.
 */
async function fireFxAutoResume(taskId: string, at: number): Promise<void> {
  const before = await tasks.get(taskId);
  if (!before) return;
  // Probed before the re-validation below, so nothing can change between
  // those checks and acting on them.
  const supported = fxSupportsContinueRecovery(await fxCliVersion(before));
  const task = await tasks.get(taskId);
  const rec = task?.fxRecovery ?? null;
  if (!task || !rec?.autoResume || rec.autoResume.at !== at) return;
  if (task.archivedAt != null) return;
  if (task.runId && active.has(task.runId)) return;
  if (!supported) {
    // fx was upgraded to 0.0.15+ after this pause was scheduled.
    await clearFxRecovery(taskId);
    await appendFxStatusLine(taskId, rec.runId, `auto-resume skipped — ${FX_RESUME_UNSUPPORTED_TEXT}`);
    return;
  }

  const { max } = rec.autoResume;
  const attempt = rec.autoResumeCount + 1;
  // Compare-and-set against the state just validated: a Cancel (or anything
  // else) that changed the schedule since that read wins, and this firing
  // stands down instead of resuming a pause the user cancelled.
  fxFiringTaskIds.add(taskId);
  try {
    await resumeClaimedFxPause(taskId, rec, attempt, max);
  } finally {
    fxFiringTaskIds.delete(taskId);
  }
}

/** The rest of {@link fireFxAutoResume}, while its firing mark is held. */
async function resumeClaimedFxPause(
  taskId: string,
  rec: TaskFxRecovery,
  attempt: number,
  max: number,
): Promise<void> {
  const claimed = await op("orchestrator.fxRecoveryCas", [
    taskId,
    JSON.stringify(rec),
    { ...rec, autoResume: null, autoResumeCount: attempt },
  ]);
  if (!claimed) return;
  await emitGlobal({ kind: "fx-auto-resume", taskId, state: "fired", attempt, max, ts: Date.now() });

  const result = await resumeFxRecovery(taskId, { origin: "auto", attempt, max });
  if (!result.ok) {
    await appendFxStatusLine(taskId, rec.runId, `auto-resume could not start: ${result.error}`);
    const latest = (await tasks.get(taskId))?.fxRecovery;
    if (latest) await tasks.setFxRecovery(taskId, { ...latest, autoResumeStopped: "failed" });
  }
}

/**
 * User-facing cancel of a pending auto-resume schedule (plan §3 T2 item 8) —
 * used by the `DELETE /tasks/:id/fx-auto-resume` route (notice button,
 * context-menu entry, `agetor resume <id> --cancel`) and by `cancelRun` when
 * Stop targets a paused task with a pending timer instead of a live run.
 * `reason` distinguishes an explicit cancel from a Stop-triggered one at the
 * call site; both persist the same `autoResumeStopped: "cancelled"` value —
 * `TaskFxRecovery`'s reason union has no separate "stopped" state, since
 * "cancelled" already answers "why isn't a timer pending" either way.
 * Returns `false` (no-op, nothing touched) when the task has no pending
 * schedule — the caller (`DELETE` route) maps that to 400.
 *
 * `reason` is intentionally not threaded into the persisted value or event —
 * both call sites mean the same thing to the schedule itself ("no timer is
 * pending because the user acted"), it just documents at the call site
 * *which* user action did it.
 *
 * Cancel semantics (Phase 8 review #8): this only cancels the ONE pending
 * timer — it is not a durable "never auto-resume this task again" switch. If
 * the same pause chain later produces another failed-and-resumable run (e.g.
 * a manual Resume that itself re-pauses), `recordFxPause` schedules again
 * from scratch, same as it would after any other terminal reason
 * (`exhausted`/`disabled`) clears. The Settings `fxAutoResume` preference is
 * the actual off switch — toggling it off is what stops every future
 * schedule from being armed at all, on this task and every other one.
 */
export async function cancelFxAutoResume(taskId: string, reason: "cancelled" | "stopped"): Promise<boolean> {
  cancelFxAutoResumeTimer(taskId);
  // Compare-and-set against the state read: a firing that claimed the
  // schedule first (or any other write since the read) is re-read, and a
  // schedule that is no longer pending is nothing to cancel.
  let rec: TaskFxRecovery | null = null;
  for (let attempt = 0; ; attempt++) {
    rec = (await tasks.get(taskId))?.fxRecovery ?? null;
    if (!rec?.autoResume) return false;
    const written = await op("orchestrator.fxRecoveryCas", [
      taskId,
      JSON.stringify(rec),
      { ...rec, autoResume: null, autoResumeStopped: "cancelled" },
    ]);
    if (written) break;
    if (attempt >= 4) return false;
  }

  const { attempt, max } = rec.autoResume;
  await appendFxStatusLine(taskId, rec.runId, "auto-resume cancelled");
  await emitGlobal({ kind: "fx-auto-resume", taskId, state: "cancelled", attempt, max, ts: Date.now() });
  return true;
}

/**
 * True when a harness-stack retry is pending for this task: a timer is armed
 * (`nextAttemptAt > 0`) or a retry spawn is in flight. Such a step has no live
 * run, so the pipeline Stop must count it as something it can stop — otherwise
 * the Stop 409s and the retry fires after the user asked for silence.
 */
export async function hasPendingHarnessRetry(taskId: string): Promise<boolean> {
  const exhausted = (await tasks.get(taskId))?.harnessState?.allExhausted;
  if (!exhausted) return false;
  return exhausted.inFlight === true || exhausted.nextAttemptAt > 0;
}

/**
 * True while the task may still continue on its harness stack: a limit
 * settlement, account swap or retry window still owns it, or a retry is armed
 * ({@link hasPendingHarnessRetry}). The window counts because its outcome is
 * not written yet: an exhausted train marks the run `failed` and moves the card
 * to `blocked` BEFORE it arms the retry. So a caller must read the run row
 * first and ask here second: a limit's `failed` row is written from inside the
 * window, so by then either the window is still open or its state is saved.
 *
 * Whatever raises the window also holds the start claim, so a caller that has
 * already asked {@link isAnyRunOfTaskLive} waits through it there. The window
 * check here is a second layer, for the answer to stand on its own.
 */
export async function mayContinueOnHarnessStack(taskId: string): Promise<boolean> {
  return swapWindowTaskIds.has(taskId) || await hasPendingHarnessRetry(taskId);
}

/**
 * Cancel a pending harness-stack retry: a pipeline Stop, a Stop on the task
 * itself (`cancelRun`), the card moved off `blocked` (`PATCH /tasks/:id`,
 * contract C3) or the retry timer finding the card no longer blocked. Drops
 * the schedule and the exhausted state (the attempt count with it — the next
 * limit starts a fresh cap); the retry spawn's own outcome handling sees the
 * run cancelled and clears anything left. Returns whether there was one.
 */
export async function cancelHarnessRetryForTask(taskId: string, line = "automatic account retry cancelled"): Promise<boolean> {
  const task = await tasks.get(taskId);
  cancelAutoRetry(taskId);
  const exhausted = task?.harnessState?.allExhausted;
  if (!task || !exhausted) return false;
  // A retry whose successor run is still live is not cancelled by this: only
  // the loop marker goes, with no "retry cancelled" claim and no stash (the
  // live successor carries the follow-ups).
  if (exhausted.inFlight && exhausted.attemptRunId && active.has(exhausted.attemptRunId)) {
    await patchTaskState(taskId, { allExhausted: null });
    return true;
  }
  // The retry will never run: the follow-ups it would have replayed after the
  // original prompt go back to the tray (once — the marker is cleared first),
  // together with messages typed while it was armed, which would otherwise be
  // stranded in memory until a later, unrelated turn.
  await endCleanRetry(taskId, () => stashSwapFollowUps(taskId));
  await patchTaskState(taskId, { allExhausted: null });
  if (task.runId) await saveStatusLineQuietly(task.runId, taskId, line);
  return true;
}

/**
 * Re-arm in-memory auto-resume timers for every task that still has one
 * pending, at boot (plan §3 T2 item 9) — in-memory `setTimeout` handles never
 * survive a process restart, so without this a pause recorded in a prior
 * process would sit forever with a persisted `autoResume.at` that nothing
 * will ever fire. Called right after `reconcileOrphans()` in both boot paths
 * (`index.ts`, `headless.ts`), so reattach/orphan resolution — which can
 * itself flip a run's status — settles first.
 *
 * For each pending row: if the task's CURRENT latest resumable pause no
 * longer matches the `runId` the schedule was recorded for (recovered,
 * superseded by a newer pause some other way, or otherwise stale), the row
 * is cleared outright rather than re-armed for a pause that's gone. A
 * schedule whose `at` has already passed (agetor was down through it) is
 * re-armed with a short, staggered delay — `now + 5000 + i * 2000` per
 * overdue entry, persisted back onto the row so its countdown reads
 * correctly — rather than firing every overdue task in the same tick.
 * Returns the count actually armed (clears don't count).
 *
 * Every persisted pause — scheduled or not — is cleared once the task's fx is
 * 0.0.15 or later, which can't continue it (`fxSupportsContinueRecovery`), so
 * an upgrade doesn't leave a paused badge and a Resume that can only fail.
 */
export async function rearmFxAutoResumes(): Promise<number> {
  const rows = await tasks.listFxRecovery();
  const now = Date.now();
  let armed = 0;
  let staggerIndex = 0;
  for (const { id: taskId, fxRecovery: rec } of rows) {
    const task = await tasks.get(taskId);
    if (task && !fxSupportsContinueRecovery(await fxCliVersion(task))) {
      await clearFxRecovery(taskId);
      if (rec.autoResume) {
        await appendFxStatusLine(taskId, rec.runId, `auto-resume cancelled — ${FX_RESUME_UNSUPPORTED_TEXT}`);
      }
      continue;
    }
    if (!rec.autoResume) continue;
    const pause = await latestResumableFxPause(taskId);
    if (!pause || pause.runId !== rec.runId) {
      await tasks.setFxRecovery(taskId, null);
      continue;
    }
    const schedule = rec.autoResume;
    if (!schedule) continue; // checked above — narrows the type only.
    let at = schedule.at;
    if (at <= now) {
      at = now + 5000 + staggerIndex * 2000;
      staggerIndex++;
      await tasks.setFxRecovery(taskId, { ...rec, autoResume: { ...schedule, at } });
    }
    armFxAutoResumeTimer(taskId, at);
    armed++;
  }
  return armed;
}

/** Test/shutdown hook: clear every in-memory auto-resume timer without
 *  touching any persisted `fxRecovery` row. Mirrors the "stop timers, leave
 *  the DB alone" shape tests need to reset module state between runs. */
export function stopFxAutoResumeTimers(): void {
  for (const timer of fxAutoResumeTimers.values()) clearTimeout(timer);
  fxAutoResumeTimers.clear();
}

/**
 * Continue a PAUSED fx model response (plan `docs/plans/fix-fx-harness-rate-
 * limit.md` §2 "Resume evidence", §3 decision 5) — the Vercel AI Gateway hit
 * its free-tier rate limit, fx retried up to its attempt cap, and gave up
 * with a durable, resumable checkpoint (`FxRecoveryPayload.state ===
 * "paused"`, `requiredAction === "continue_later"`). Resuming replays that
 * checkpoint via a fresh `session/resume` + `session/prompt {..,
 * _meta:{fx:{continueRecovery:true}}}` turn (see `spawnFxRun`'s
 * `continueRecovery` variant and fx-acp.ts) — no new prompt is sent, so the
 * user's next real message still lands on the same conversation.
 *
 * Called from two places: a manual resume (`opts.origin` omitted or
 * `"manual"` — the `/tasks/:id/fx-resume` route, `agetor resume`, the
 * webview's Resume button) and the auto-resume engine's own timer
 * (`fireFxAutoResume`, `opts.origin: "auto"` with `attempt`/`max` naming
 * which attempt this is — plan `docs/plans/fx-recovery-follow-ups.md` §3 T2
 * item 6). The two differ only in: a manual resume additionally cancels any
 * pending auto-resume timer up front (the user acting IS an implicit
 * cancel — a scheduled auto-resume must not also fire later and double-spawn
 * a turn against the checkpoint this manual resume is about to consume) with
 * no status line of its own (`spawnFxRun`'s own row lifecycle for the
 * `continueRecovery` branch already leaves the row in the right shape); and
 * the opening status line `spawnFxRun` writes differs (see `FxTurn`'s doc).
 *
 * Claims the module-level `resumingTaskIds` set synchronously, before any
 * `await` — this is what used to be the `/fx-resume` route's own
 * `fxResumesInFlight` claim, moved here so the auto-resume timer and every
 * HTTP caller share ONE guard against a double-resume race (two POSTs, or a
 * POST racing the timer, landing on the same task). Released in `finally`.
 *
 * Every OTHER gating check below runs BEFORE `spawnFxRun` is ever called,
 * because an ungated call would spawn a real run row (flipping the card to
 * `running`, opening a live fx ACP process) only to have fx's own
 * `session/prompt` answer `-32602 "No paused model response to continue"` —
 * a run failing for a reason agetor could have caught synchronously against
 * data it already has. Order matters: existence and archival first (cheap,
 * no DB scan), then the harness-kind check (a non-fx task can never have a
 * recovery sentinel, but checking first gives a clearer error than "no
 * paused response"), then in-flight (nothing to gate against once a turn is
 * already running), then the run/sentinel/session-id lookups that actually
 * decide resumability (`latestResumableFxPause`, extracted from what used to
 * be this function's own inline lookup — see that function's doc).
 *
 * `spawnFxRun` can still fail AFTER all of the above passes (missing
 * harness — effectively unreachable here since the `kind !== "fx"` check
 * just above resolves the identical harness synchronously, with no `await`
 * in between for it to vanish; or `spawnAgentOrFail` throwing, e.g. a
 * transient spawn error) — Phase 8 review #10: that failure used to be
 * invisible, because `spawnFxRun` returned the SAME truthy `runId` a real
 * spawn does even on those branches, so this function reported `{ ok: true,
 * runId }` for a resume that never started. The caller (`POST
 * /tasks/:id/fx-resume`, `agetor resume`, the webview's Resume button,
 * `fireFxAutoResume`) has no way to see the run row's own `failed` status the
 * way a live run panel does, so a `spawned: false` result is now surfaced as
 * a real HTTP failure (500 — the request was well-formed and passed every
 * gate, but the server genuinely couldn't start the turn) rather than a
 * false 200. The run row `spawnFxRun` already wrote (status `failed`, with
 * the failure reason on its `stderr`/status chunks) is kept as-is — it's the
 * durable record of the failed resume attempt, not rolled back or deleted
 * here.
 */
export async function resumeFxRecovery(
  taskId: string,
  opts?: { origin?: "manual" | "auto"; attempt?: number; max?: number },
): Promise<
  { ok: true; runId: string } | { ok: false; status: 400 | 404 | 409 | 500; error: string }
> {
  if (launchesFrozenFlag) return { ok: false, status: 409, error: LAUNCHES_FROZEN_REASON };
  if (resumingTaskIds.has(taskId)) {
    return { ok: false, status: 409, error: "a resume is already in flight for this task" };
  }
  resumingTaskIds.add(taskId);
  try {
    let task = await tasks.get(taskId);
    if (!task) return { ok: false, status: 404, error: "not found" };
    if (task.archivedAt != null) return { ok: false, status: 400, error: "task is archived" };
    if ((await resolveHarness(task.agent))?.kind !== "fx") {
      return { ok: false, status: 400, error: "only fx tasks can resume a paused response" };
    }
    // fx 0.0.15+ answers `continueRecovery` with -32602 on every ACP session
    // agetor opens, so refuse before minting a run row, and drop the pause so
    // the badge and menu entry go too. Re-read after the probe's await.
    const supported = fxSupportsContinueRecovery(await fxCliVersion(task));
    task = await tasks.get(taskId);
    if (!task) return { ok: false, status: 404, error: "not found" };
    if (task.archivedAt != null) return { ok: false, status: 400, error: "task is archived" };
    // The entry check above ran before the probe's await; a freeze can land
    // during it. Nothing awaits between here and `spawnFxRun`'s claim, so this
    // is the last point a refusal can still be clean (it also keeps the
    // manual-resume side effects below from running on a core that is exiting).
    if (launchesFrozenFlag) return { ok: false, status: 409, error: LAUNCHES_FROZEN_REASON };
    if (!supported) {
      if (task.fxRecovery != null) await clearFxRecovery(taskId);
      return { ok: false, status: 400, error: FX_RESUME_UNSUPPORTED_TEXT };
    }
    if ((task.runId && active.has(task.runId)) || startingTaskIds.has(taskId)) {
      return { ok: false, status: 409, error: "a turn is already in flight for this task" };
    }

    if (!await latestResumableFxPause(taskId)) {
      return { ok: false, status: 400, error: "no paused fx response to resume" };
    }

    if (await lastSessionIdForTask(task, "fx_session_id") === null) {
      return { ok: false, status: 400, error: "no fx session to resume" };
    }

    const origin = opts?.origin ?? "manual";
    if (origin === "manual") {
      // The user acting is an implicit cancel of any pending auto-resume
      // schedule — see this function's doc. No status line: `spawnFxRun`'s
      // own `continueRecovery` row lifecycle (below) already leaves the row
      // in the post-cancel shape once the run actually starts; this just
      // closes the window between "gating passed" and "spawnFxRun runs" so
      // a timer can't fire in between.
      cancelFxAutoResumeTimer(taskId);
      const rec = task.fxRecovery;
      if (rec?.autoResume) {
        await tasks.setFxRecovery(taskId, { ...rec, autoResume: null, autoResumeStopped: undefined });
        task = await tasks.get(taskId) ?? task;
      }
    }

    const result = await spawnFxRun(task, taskId, {
      continueRecovery: true,
      ...(origin === "auto" ? { origin, attempt: opts?.attempt, max: opts?.max } : {}),
    });
    if (result === null) {
      return { ok: false, status: 409, error: "a turn is already starting for this task" };
    }
    if (!result.spawned) {
      return {
        ok: false,
        status: 500,
        error: result.error ?? "fx could not be started — see the run's status line",
      };
    }
    return { ok: true, runId: result.runId };
  } finally {
    resumingTaskIds.delete(taskId);
  }
}

/**
 * Outcome of dispatching one claude-code follow-up turn (`sendClaudeTurn` /
 * `sendTurnInExistingSession`). Both now AWAIT the paste's real
 * `PasteOutcome` before resolving (docs/plans/model-effort-local-command-
 * turns.md §10, "withheld sends surface at the HTTP layer") instead of
 * reporting success purely optimistically. `runId` always names the run the
 * message was recorded against — the folded run for a busy session, or the
 * freshly-created row for an idle send/respawn — even when the paste itself
 * never reached the pane: the optimistic "user" bubble (and, for an idle
 * send, the whole run-row-insert + column-flip) has already happened by the
 * time this resolves, and is never rolled back.
 *
 *   • `delivered: true` — the paste landed (or no `pasteOutcome` was offered
 *     to await, e.g. `spawnResumedSession`'s fresh-spawn path, which has no
 *     live modal to withhold against). `pending: true` rides along on this
 *     variant only, and only from `spawnResumedSession`'s fresh-spawn path:
 *     the message WAS recorded (run row inserted, task flipped to `running`,
 *     `user` event appended) but the actual `claude --resume` process spawn
 *     is still running detached past `SPAWN_RESPONSE_BUDGET_MS` — see that
 *     constant's doc. Omitted (never `false`) whenever the spawn settled
 *     within budget, so this result stays byte-identical to before the
 *     budget existed on the fast path.
 *   • `delivered: false; withheld: true` — the underlying `PasteOutcome` was
 *     specifically the modal-guard withhold (a blocking claude modal was
 *     still on the pane when the paste's grace window elapsed). This is the
 *     ONLY case `sendInput` reports as `{ withheld: true, savedToBacklog,
 *     ... }` rather than a plain failure — `handlePasteWithheld` (wired as
 *     `onPasteFailure` below) has already tried the backlog re-stash and left
 *     its own status breadcrumb on the run by the time this resolves;
 *     `savedToBacklog` is what that re-stash returned (`false` when the task
 *     was gone or archived).
 *   • `delivered: false; reason` — a genuine tmux subprocess failure
 *     (`load-buffer`/`paste-buffer`/`send-keys` exiting non-zero), not a
 *     modal withhold. `handlePasteWithheld` still re-stashes and leaves its
 *     own breadcrumb for this case too; this result just doesn't get the
 *     withheld/savedToBacklog framing.
 */
type ClaudeTurnResult =
  | { runId: string; delivered: true; pending?: true }
  | { runId: string; delivered: false; busy: true }
  | { runId: string; delivered: false; withheld: true; savedToBacklog: boolean }
  | { runId: string; delivered: false; withheld: false; reason: string };

/**
 * Whether a claude send must stop before it pastes into the session or claims
 * the task's "starting" slot, or `null` to go on. Called with a task row read
 * in the SAME synchronous section as that paste/claim, after the awaits that
 * precede it (`sessionLiveness`'s `has-session` fork, `pasteFollowUp`): a
 * freeze ({@link freezeLaunches}) or an archive can land during either, and
 * `sendInputInner`'s own checks ran before them. A frozen idle-only send reads
 * `busy`, like `sendInput`'s entry check; an archived task gets the same
 * non-delivered answer `sendInputInner` gives, with no paste and no run row.
 */
function claudeSendRefusal(task: Task, onlyIfIdle: boolean): ClaudeTurnResult | null {
  const runId = task.runId ?? "";
  if (launchesFrozenFlag) {
    return onlyIfIdle
      ? { runId, delivered: false, busy: true }
      : { runId, delivered: false, withheld: false, reason: LAUNCHES_FROZEN_REASON };
  }
  if (task.archivedAt != null) {
    return { runId, delivered: false, withheld: false, reason: SEND_ARCHIVED_REASON };
  }
  return null;
}

/**
 * Bound how long `sendTurnInExistingSession` waits for a paste's real
 * `PasteOutcome` before treating it as delivered. This is a driver-bug
 * backstop, not a latency budget — a normal send resolves within the paste
 * guard's own grace window (`PASTE_MODAL_GRACE_MS`, 1.5s) plus at most one
 * poll tick, comfortably under even the old 5s bound. But the same per-task
 * tmux op chain (`queueTmuxOp`) can queue a `/model` picker mirror
 * (`mirrorModelViaPicker`) AHEAD of this paste — its own poll-for-the-picker
 * window plus arrow-walk plus confirm can run ~4.7s before this paste's op
 * even starts, and THEN this paste still has to clear its own 1.5s modal
 * grace on top of that. A 5s bound could time out on that ordinary
 * (non-buggy) queueing delay and report a real withhold as delivered — the
 * worst possible outcome, a lost message the user is told was sent. 15s
 * gives that queueing headroom while still bounding a genuinely stuck
 * driver. If a driver-side bug ever left it unsettled even past that,
 * hanging every claude follow-up send would be far worse than the rare case
 * of reporting an actually-withheld paste as delivered, so a timeout
 * resolves to `undefined` ("no answer") rather than rejecting —
 * `resolveClaudeTurnOutcome` treats that identically to a genuine
 * `{ ok: true }`.
 */
const PASTE_OUTCOME_TIMEOUT_MS = 15_000;

/**
 * Claude's idle/dead-session mint paths (`sendClaudeTurn`'s fresh-spawn
 * branch, via `spawnResumedSession`, and `sendTurnInExistingSession`'s idle
 * branch) claim the unified `startingTaskIds` set declared near `startTask`
 * above — see that doc comment for the full double-mint race this closes.
 * Before wave 1, `sendClaudeTurn` read `sessionLiveness` (and
 * `sessionExists`) SYNCHRONOUSLY, so the whole stretch from that read through
 * the new run row's `tasks.update` executed as one uninterrupted tick of JS;
 * `sessionLiveness` becoming genuinely async (a real tmux probe) opened a
 * real event-loop gap that made this claim necessary. Scoped to ONLY the
 * idle/dead-session paths — the fold-while-busy path (`pasteFollowUp`, above
 * the idle branch in `sendTurnInExistingSession`) is unaffected and still
 * allows any number of concurrent follow-ups to fold onto the one active
 * run. (This used to be a claude-only `startingClaudeIdleTurns` set; it was
 * folded into `startingTaskIds` so a `startTask` and a claude idle-send can't
 * each claim their own disjoint keyspace and both mint.)
 */

/**
 * Await a paste's `pasteOutcome` (from `sendTurn`/`pasteFollowUp`, §10
 * "withheld sends surface at the HTTP layer") and translate it into the
 * `ClaudeTurnResult` `sendInput`'s caller sees. `handlePasteWithheld` (passed
 * as `onPasteFailure` at both `sendTurnInExistingSession` call sites) has
 * ALREADY done the backlog re-stash + run status breadcrumb by the time this
 * resolves — this helper only shapes the HTTP-facing result; it never
 * stashes anything itself, so there's no double-stash. `stashed` reads what
 * that re-stash returned: claude-tmux fires `onPasteOutcome` (which settles
 * `pasteOutcome`) and then `onPasteFailure` in the same synchronous call, so
 * the hook has started the re-stash by the time this `await` resumes, and its
 * promise is awaited here; `null` (it never ran) reads as not saved.
 */
async function resolveClaudeTurnOutcome(
  runId: string,
  pasteOutcome: Promise<{ ok: boolean; op?: string; stderr?: string }> | undefined,
  stashed: () => Promise<boolean> | null = () => null,
): Promise<ClaudeTurnResult> {
  if (!pasteOutcome) return { runId, delivered: true };
  // `clearTimeout` once the race settles — whichever side wins, the loser's
  // timer must not linger. Left running it would (a) hold the Bun test
  // runner open for up to `PASTE_OUTCOME_TIMEOUT_MS` past the real outcome on
  // every test that exercises this path, and (b) is simply wasted work once
  // the real answer is already in hand.
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), PASTE_OUTCOME_TIMEOUT_MS);
  });
  const outcome = await Promise.race([pasteOutcome, timeout]);
  clearTimeout(timer!);
  if (!outcome || outcome.ok) return { runId, delivered: true };
  if (outcome.op === "modal-guard") {
    return { runId, delivered: false, withheld: true, savedToBacklog: (await stashed()) === true };
  }
  // Prefer the driver's own descriptive `stderr` (finding #5, §10 re-review)
  // — e.g. "paste dropped: the session was torn down or replaced before the
  // keystrokes went out" for a dropped queued op, which reads correctly
  // rather than the generic `tmux <op>` framing implying a real tmux
  // subprocess failure. Falls back to the op-based message for an older/
  // synthesized outcome with no `stderr`.
  return {
    runId,
    delivered: false,
    withheld: false,
    reason: outcome.stderr || `paste failed: tmux ${outcome.op ?? "unknown"}`,
  };}

/**
 * Send a follow-up prompt to a claude task. Always creates a new run row so
 * the run history shows each user message as its own entry.
 *
 *   • If we hold live in-memory session state AND the tmux session is not
 *     unambiguously gone, we paste the prompt into it as a fresh turn
 *     (`sendTurn`).
 *   • Otherwise (session gone, or a tmux session that outlived our process
 *     after a restart with no in-memory state) we spawn a brand-new session
 *     resuming via `claude --resume <sessionId>` so claude reloads the prior
 *     conversation from its JSONL and keeps going.
 *
 * Returns null only on internal lookup failure (missing task row). Sessions
 * are always recoverable as long as the task itself still exists.
 *
 * `rawLine` is `line` BEFORE `sendInput` expanded its `@tokens` into absolute
 * paths — threaded through so a withheld paste (see `sendTurnInExistingSession`
 * → `handlePasteWithheld`) re-stashes the RAW text into the task's backlog,
 * matching the `@token` form a draft/tray item was saved with (plan §3.2).
 * Optional and defaults to `line` for callers with nothing to distinguish
 * (there are none in production — `sendInput` always passes it — but keeping
 * it optional avoids forcing every test/helper caller to thread a value that
 * happens to equal `line` anyway).
 *
 * The dead/no-session mint branch (`spawnResumedSession`) may resolve before
 * its underlying `claude --resume` spawn has actually settled — bounded by
 * `SPAWN_RESPONSE_BUDGET_MS` — in which case the returned `ClaudeTurnResult`
 * carries `pending: true` alongside `delivered: true`. The fold-while-busy
 * paste path (`pasteFollowUp`, above) never does this — a live-session paste
 * is fast and has no comparable spawn to bound.
 */
async function sendClaudeTurn(
  taskId: string,
  line: string,
  rawLine?: string,
  onlyIfIdle = false,
  verbatim = false,
): Promise<ClaudeTurnResult | null> {
  // Admission is marked before the first await (see `claudeSendsInFlight`).
  claudeSendsInFlight.set(taskId, (claudeSendsInFlight.get(taskId) ?? 0) + 1);
  try {
    cancelPostTurnHibernate(taskId);
    // A teardown that committed before this send was admitted finishes first;
    // the route below then sees the session gone and resumes it.
    const teardown = claudeSessionTeardowns.get(taskId);
    if (teardown) await teardown.catch(() => {});
    return await sendClaudeTurnAdmitted(taskId, line, rawLine, onlyIfIdle, verbatim);
  } finally {
    const n = (claudeSendsInFlight.get(taskId) ?? 1) - 1;
    if (n > 0) claudeSendsInFlight.set(taskId, n);
    else claudeSendsInFlight.delete(taskId);
  }
}

async function sendClaudeTurnAdmitted(
  taskId: string,
  line: string,
  rawLine: string | undefined,
  onlyIfIdle: boolean,
  verbatim: boolean,
): Promise<ClaudeTurnResult | null> {
  if (!await tasks.get(taskId)) return null;

  // A task an agent host serves (T60 removes this switch): the host takes the message, not a pasted pane.
  if (sdkDriverEnabled() && await isHostTask(taskId)) return sendSdkTurn(taskId, line, rawLine, onlyIfIdle, verbatim);

  // Route to the live-session paste path unless we're SURE the session is
  // dead. `sessionLiveness` (not the raw `sessionExists` boolean it replaces
  // here) distinguishes an unambiguous `gone` from an `unreachable` probe —
  // the same tri-state #88 introduced for the death watch, because a bare
  // `.ok` boolean conflates "session absent" with "tmux hiccuped" (busy-server
  // EAGAIN under load). Boot reconciliation no longer sweeps idle sessions, so
  // a tmux session can outlive our process with no SessionState — in which
  // case `sendTurn` would reject with "no live session" — so we also require
  // in-memory state. `unreachable` (inconclusive) deliberately still takes the
  // non-destructive paste path: if the session really is dead the paste fails
  // gracefully and the death-watch/boot-reconcile recovers it later; routing
  // it to `spawnResumedSession` instead would risk its unconditional
  // pre-kill (`spawnClaudeViaTmux`) tearing down a live, possibly mid-turn
  // session over a transient probe failure. Only an unambiguous `gone` (or no
  // in-memory state at all) reaches the destructive respawn path.
  //
  // No task snapshot crosses that await (docs/plans/handoff-identification-
  // fix.md RC2): `sendTurnInExistingSession` drains the JSONL and re-reads the
  // task itself, in the same synchronous section as its fold/mint decision,
  // so a continuation adopted DURING the `has-session` fork is seen.
  if (hasSessionState(taskId) && (await sessionLiveness(sessionNameFor(taskId))) !== "gone") {
    return sendTurnInExistingSession(taskId, line, rawLine, { onlyIfIdle, verbatim });
  }
  // Dead/no session: about to mint a brand-new run. Re-read the task (the
  // liveness await above may have let it change) and claim the unified
  // per-task "starting" slot first — see `startingTaskIds`'s doc (near
  // `startTask`) for why this is needed now that `sessionLiveness` above is
  // a genuine await.
  // One read, then the refusals, the idle-only check and the claim with
  // nothing awaited in between.
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  // The `has-session` await above is where a freeze or an archive can land.
  const refusal = claudeSendRefusal(task, onlyIfIdle);
  if (refusal) return refusal;
  // Idle-only send: a fake-driver or no-state task can still have an active
  // run here (`hasSessionState` is false for it), and minting would create a
  // second concurrent run. Refuse before the claim and any run-row insert.
  if (onlyIfIdle && anyRunOfTaskLiveFrom(taskId, snap)) {
    return { runId: task.runId ?? "", delivered: false, busy: true };
  }
  if (startingTaskIds.has(taskId)) {
    return {
      runId: task.runId ?? "",
      delivered: false,
      withheld: false,
      reason: "another message is already starting a new turn for this task — try again in a moment",
    };
  }
  startingTaskIds.add(taskId);
  // A fresh spawn has no live modal to withhold a keystroke against, so
  // there's no `pasteOutcome` to await here — always delivered. Unlike
  // before `SPAWN_RESPONSE_BUDGET_MS` existed, this call is NOT wrapped in a
  // `try/finally` that releases the `startingTaskIds` claim once it returns:
  // `spawnResumedSession` may now return before its underlying spawn has
  // settled (see `pending` below), and releasing the claim here would let a
  // second overlapping send start racing behind a spawn that's still in
  // flight. `spawnResumedSession` itself owns releasing the claim — via its
  // detached continuation's own `finally` on the slow path, or synchronously
  // before returning on every path that never reaches that continuation
  // (missing harness, a synchronous throw during its own setup).
  const { runId, pending } = await spawnResumedSession(task, taskId, line);
  return { runId, delivered: true, ...(pending ? { pending: true as const } : {}) };
}

/**
 * `rawLine` is `line` before `@token` expansion — see `sendClaudeTurn`'s doc
 * for why a withheld paste must re-stash that raw form, not the expanded one.
 */
async function sendTurnInExistingSession(
  taskId: string,
  line: string,
  rawLine?: string,
  opts: { onlyIfIdle?: boolean; verbatim?: boolean } = {},
): Promise<ClaudeTurnResult> {
  // What a withheld paste puts in the backlog tray; a verbatim send keeps nothing.
  const stashText = opts.verbatim ? null : rawLine ?? line;
  // The fold-vs-mint decision below is ONE synchronous section (no `await`
  // until `pasteFollowUp` / the claim + run insert): drain whatever the
  // session's JSONL has gained that the tailer hasn't dispatched yet, THEN
  // read the task fresh. Draining first matters because a
  // `<task-notification>` line that is already on disk but untailed would
  // otherwise be adopted as a continuation only after this send had decided
  // "idle" and minted a second concurrent run (RC2); reading fresh matters
  // because `sendClaudeTurn` awaits a `has-session` fork before getting here
  // and a continuation adopted during it (`startContinuationRun` sets
  // `task.runId` and registers `active` synchronously) is invisible to any
  // snapshot taken before the await. `drainSessionJsonl` is a no-op without a
  // live session and never fires a staged end_turn.
  //
  // With the database on another thread the task row is one read; the
  // decision below runs synchronously after it. A continuation the drain
  // just adopted registers in `active` at once, but its run row and the
  // task's `run_id` are written through the run's queue, so the read can
  // still name the previous run: `currentClaudeRunOf` falls back to that
  // adopted run, and the message folds into it as before.
  drainSessionJsonl(taskId);
  await awaitContinuationOpen(taskId);
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) {
    return { runId: "", delivered: false, withheld: false, reason: "internal: task lookup failed" };
  }
  // Same section as the paste/claim below, after `sendClaudeTurn`'s await.
  const refusal = claudeSendRefusal(task, opts.onlyIfIdle === true);
  if (refusal) return refusal;
  // Fold-while-busy: if a turn is already in flight, paste the message into
  // the live session and record it on the ACTIVE run — no new run row, no new
  // turn slot. Claude's TUI queues the keystrokes and replays them as part of
  // the current response. This keeps at most one in-flight run per task, which
  // is what prevents the stranding bug: claude can coalesce several queued
  // messages into fewer `end_turn` events than messages, and one slot per
  // message would leave the surplus slots (and their run rows) stuck `running`
  // forever. `active.has(task.runId)` is true iff the latest run hasn't
  // resolved yet (registerActiveRun adds; attachDoneHandler deletes on done) —
  // a more reliable "in flight" signal than the polled `task.column`.
  const currentRunId = currentClaudeRunOf(task);
  const busy = currentRunId !== null;
  // Idle-only send (the pipeline handoff reminder): never fold into, queue
  // behind or interleave with a working session. Any live run of the task
  // (including one displaced as `task.runId`), or turn activity the session
  // itself still tracks (in flight, a queued slot, a continuation awaiting
  // content), refuses with no side effects — nothing below has run yet.
  if (opts.onlyIfIdle && (anyRunOfTaskLiveFrom(taskId, snap) || sessionHasTurn(taskId))) {
    return { runId: task.runId ?? "", delivered: false, busy: true };
  }
  if (busy && currentRunId) {
    const activeRunId = currentRunId;
    // What `handlePasteWithheld` reported, for `savedToBacklog`.
    let stashed: Promise<boolean> | null = null;
    // `onPasteFailure` covers T7's paste guard (docs/plans/model-effort-
    // local-command-turns.md §10): a blocking claude modal was still on the
    // pane when the queued paste's grace window elapsed, so this follow-up
    // was never actually delivered to the live session — re-stash it into
    // the task's backlog tray (rather than lose it outright) and say so on
    // the run, since the "user" bubble below is appended optimistically
    // before the paste's real outcome is known.
    const pasted = await pasteFollowUp(taskId, line, {
      onPasteFailure: (outcome) => {
        stashed = handlePasteWithheldQuietly(taskId, activeRunId, stashText, outcome);
      },
    });
    // `pasteFollowUp` returns `false` only when no live session exists (falls
    // through to the idle/respawn path below); otherwise `{ delivered: true;
    // pasteOutcome }` — `pasted` is truthy in that branch, so a plain
    // truthiness check narrows away the `false` case without needing to read
    // a `.delivered` field off it.
    if (pasted) {
      const data = normalizeUserText(line);
      // A mid-turn paste Claude has not processed yet lives only in its input
      // box: remember it so a transfer swap can hand it to the successor
      // (review S16).
      noteMidTurnFollowUp(activeRunId, data);
      // Record the user bubble optimistically — `pasteFollowUp` only confirms a
      // live session exists, not that claude consumed the keystrokes. If the
      // user hits Stop before claude drains its input buffer, Ctrl+C clears the
      // queued message (see `cancelRun`) and this bubble has no reply. That's the
      // same optimism `sendTurn` already runs with; the bubble correctly reflects
      // that the user did send the message.
      await saveAndEmit({ runId: activeRunId, taskId, stream: "user", data });
      return resolveClaudeTurnOutcome(activeRunId, pasted.pasteOutcome, () => stashed);
    }
  }

  // Idle (or the paste raced a vanishing session): about to mint a brand-new
  // run row. Claim the unified per-task "starting" slot first — see
  // `startingTaskIds`'s doc (near `startTask`) for why this is needed now
  // that `sendClaudeTurn`'s `sessionLiveness` read is a genuine await: two
  // overlapping sends can both arrive here having each independently
  // observed "idle" from their own stale snapshot.
  //
  // When the busy branch above fell through, `pasteFollowUp` was awaited: a
  // freeze or an archive may have landed during it, so look again — freshly —
  // before claiming. (With no await since the check at the top this is the
  // same answer, read again.)
  const latest = await tasks.get(taskId);
  if (!latest) {
    return { runId: task.runId ?? "", delivered: false, withheld: false, reason: "internal: task lookup failed" };
  }
  const lateRefusal = claudeSendRefusal(latest, opts.onlyIfIdle === true);
  if (lateRefusal) return lateRefusal;
  if (startingTaskIds.has(taskId)) {
    return {
      runId: task.runId ?? "",
      delivered: false,
      withheld: false,
      reason: "another message is already starting a new turn for this task — try again in a moment",
    };
  }
  startingTaskIds.add(taskId);
  try {
    // One run row per user turn — the runs list mirrors the conversation
    // history at turn granularity. The race that used to make a fast claude
    // reply land the new row as "succeeded" before the UI ever observed the
    // "running" transition no longer matters: the unified task-level event
    // stream surfaces the new user/assistant messages live regardless of
    // which run row they belong to.
    const newRunId = randomUUID();
    const now = Date.now();
    const inheritedSessionId = await lastSessionIdForTask(task, "claude_session_id");
    await runs.insert({
      id: newRunId,
      taskId,
      agent: task.agent,
      status: "running",
      startedAt: now,
      endedAt: null,
      exitCode: null,
      tmuxSession: sessionNameFor(taskId),
      // Keeps its pre-stamp (T7/P-3): the inherited id was recorded only once its
      // session file existed (`onSessionFileReady`), so it names a real session, and
      // the reattach key / `lastSessionIdForTask` read it from the start. A legacy id
      // with no file heals in `spawnAgent` (`resolveClaudeResume`).
      claudeSessionId: inheritedSessionId,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
    });
    const prevColumn: ColumnId = task.column;
    await tasks.update(taskId, { column: "running", runId: newRunId });
    adoptPendingTaskCancel(taskId, newRunId);
    if (prevColumn !== "running") {
      await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
    }

    const harness = await resolveHarness(task.agent);
    const kind: AgentKind = harness?.kind ?? "claude-code";
    const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
    onChunk("user", normalizeUserText(line));

    // What `handlePasteWithheld` reported, for `savedToBacklog`.
    let stashed: Promise<boolean> | null = null;
    const agent = await sendTurn(taskId, line, onChunk, {
      onPasteFailure: (outcome) => {
        stashed = handlePasteWithheldQuietly(taskId, newRunId, stashText, outcome);
      },
      harnessFailover: await harnessFailoverEnabledFor(await tasks.get(taskId)),
    });
    // Stop landed while the paste was in flight (see `pendingCancelRunIds`):
    // interrupt the turn (Ctrl+C, the session stays alive — same as a normal
    // Stop) and settle the run `cancelled` instead of registering it. The
    // message was already pasted, so `delivered` stays truthful.
    if (await consumePendingCancel(newRunId, taskId, agent, onChunk, { dropClaudeSession: false })) {
      return { runId: newRunId, delivered: true };
    }
    registerActiveRun(newRunId, taskId, task, agent);
    attachDoneHandler(newRunId, taskId, agent);
    return resolveClaudeTurnOutcome(newRunId, agent.pasteOutcome, () => stashed);
  } finally {
    await releaseStartingClaim(taskId);
  }
}

/**
 * Shared `onPasteFailure` hook for BOTH claude paste paths in
 * `sendTurnInExistingSession` above — the fold-while-busy follow-up (via
 * `pasteFollowUp`) and a fresh idle turn (via `sendTurn`): a blocking claude
 * modal (T7's paste guard, docs/plans/model-effort-local-command-turns.md
 * §10) was still on the pane when the queued paste's grace window elapsed,
 * so `text` was never actually delivered to the live session as intended.
 * The optimistic "user" bubble the caller already appended stays in the
 * transcript (matching every other optimistic-paste case), but `text` itself
 * would otherwise be lost. `outcome.op`/`outcome.phase` say WHERE the
 * withhold happened:
 *
 *   - `outcome.op !== "modal-guard"` (finding #5, §10 re-review): a REAL
 *     tmux subprocess failure — `load-buffer`/`paste-buffer`/`send-keys`
 *     exited non-zero (dead server, socket gone, session vanished mid-op) —
 *     forwarded verbatim by `sendTurn`/`pasteFollowUp` with no `phase` at
 *     all (only the driver's own synthesized `"modal-guard"` outcomes carry
 *     one). Falling through to the phase-based branches below used to
 *     mislabel this as "claude is waiting on a prompt", which it isn't. The
 *     driver's `reportPasteFailure` already emitted a `"paste failed: tmux
 *     <op> — …"` status chunk on this run before calling `onPasteFailure`,
 *     so this branch does NOT repeat that wording — it re-stashes `text`
 *     and adds a separate, backlog-focused status.
 *   - `"pre-enter"`: the bracketed paste itself landed — `text` is already
 *     sitting in claude's input box, just missing its trailing Enter. Also
 *     re-stashed (finding #3, §10 re-review): the driver's composer-clear
 *     flow now actively CLEARS this leftover text with `Escape Escape`
 *     before the session's next paste (finding #2, §10 re-review), so
 *     leaving it un-stashed here would mean it's silently wiped with no
 *     record once that clear runs. `restashPasteWithheldText`'s dedupe
 *     (a scan of the WHOLE backlog, not just its most-recent item — finding
 *     #3, §10 re-review) still prevents pile-up across repeated pre-enter
 *     withholds of the same message.
 *   - `"composer-dirty"`: an EARLIER withheld message is still sitting in
 *     claude's input box (mid-turn there's no safe way to clear it), so this
 *     NEW paste was withheld before ever reaching the pane. Re-stashed like
 *     `"pre-paste"`, with its own status wording naming the earlier message.
 *   - `"pre-paste"` (or a missing `phase` on an otherwise-`"modal-guard"`
 *     outcome, which shouldn't happen in practice): nothing reached the pane
 *     at all — re-stash `text` into the task's backlog tray so it isn't
 *     lost outright.
 *
 * Re-stashing dedupes against every existing backlog item (not just the
 * most-recently-added one at `task.backlog[0]` — items are unshifted onto
 * the front, see `backlog.add` in db.ts), so a paste that keeps failing
 * across retries with the same text doesn't pile up duplicate drafts, AND so
 * resending a withheld message straight from the tray (`sendBacklogItem` in
 * RunPanel.tsx) doesn't leave a duplicate sitting behind the original
 * (finding #3, §10 re-review) — that item is very often NOT at index 0 by
 * the time its resend is withheld again, since other drafts may have been
 * added or reordered since.
 *
 * `backlog.add` is called directly rather than through the server's
 * `backlogGuard` (an HTTP-route-level check, not something this internal
 * plumbing goes through) — that's safe ONLY because every caller of this
 * function is reachable exclusively through `sendInput`, which auto-
 * unarchives the task before dispatching a turn. This function still
 * re-checks `tasks.get(taskId)?.archivedAt == null` immediately before
 * adding, in case a concurrent `archiveTask` raced the unarchive between
 * `sendInput`'s check and this callback (`onPasteFailure` fires
 * synchronously inside the tmux call chain, not on the same tick as
 * `sendInput`'s own unarchive) — skip + log rather than resurrect an
 * archived task's backlog out from under an in-flight archive.
 *
 * `text` is already the fully-composed message (references, if any, are
 * flattened into it client-side before it ever reaches `sendInput` — see
 * the `/runs/:id/input` route), so there's nothing further to pass through —
 * except that both call sites in `sendTurnInExistingSession` deliberately
 * pass the PRE-expansion (`rawLine ?? line`) text, not the `@token`-expanded
 * one `sendInput` actually hands to claude (R2, code review): a draft/tray
 * backlog item is saved with the raw `@token` form, and this function's own
 * dedupe (`restashPasteWithheldText`'s `item.text === text` scan) would never
 * match an expanded absolute-path re-stash against it, producing a duplicate
 * entry every time the same withheld message is retried.
 *
 * A null `text` (a verbatim send, {@link SendInputOptions}) is never stashed:
 * the run only says the message wasn't delivered.
 *
 * Returns whether the text is now in the backlog tray (`false` for a null
 * `text`, or when the re-stash was skipped for a gone/archived task) —
 * threaded into `SendInputResult.savedToBacklog` so no surface claims a save
 * that didn't happen.
 */
/** {@link handlePasteWithheld} from claude-tmux's synchronous `onPasteFailure`
 *  hook: the re-stash starts at once, its promise is what the send's outcome
 *  awaits, and a failure is logged and reads as not saved. */
function handlePasteWithheldQuietly(
  taskId: string,
  runId: string,
  text: string | null,
  outcome: { ok: false; op: string; phase?: "pre-paste" | "pre-enter" | "composer-dirty"; stderr: string },
): Promise<boolean> {
  return handlePasteWithheld(taskId, runId, text, outcome).catch((err: unknown) => {
    console.warn(`[agetor] re-stashing a withheld paste for task ${taskId} failed:`, err);
    return false;
  });
}

async function handlePasteWithheld(
  taskId: string,
  runId: string,
  text: string | null,
  outcome: { ok: false; op: string; phase?: "pre-paste" | "pre-enter" | "composer-dirty"; stderr: string },
): Promise<boolean> {
  if (text === null) {
    const why = outcome.op !== "modal-guard"
      ? outcome.stderr || "the paste to claude's session failed"
      : outcome.phase === "composer-dirty"
      ? "claude's input box still holds an earlier message"
      : "claude is waiting on a prompt";
    await saveAndEmit({ runId, taskId, stream: "status", data: `message not delivered — ${why}` });
    return false;
  }
  let data: string;
  let saved: boolean;
  if (outcome.op !== "modal-guard") {
    // A genuine tmux subprocess failure, not a modal withhold (finding #5,
    // §10 re-review) — see this function's doc for why this must be checked
    // BEFORE the phase-based branches below. Prefers the driver's own
    // descriptive `stderr` — e.g. "paste dropped: the session was torn down
    // or replaced before the keystrokes went out" for a dropped queued op —
    // over a generic "the paste … failed" line that would otherwise misread
    // a dropped op (session disposed/respawned mid-flight) as an ordinary
    // tmux subprocess failure.
    saved = await restashPasteWithheldText(taskId, text);
    data = `message saved to your backlog — ${outcome.stderr || "the paste to claude's session failed"}; resend from the tray`;
  } else if (outcome.phase === "pre-enter") {
    // Re-stashed (finding #3, §10 re-review) — see this function's doc.
    saved = await restashPasteWithheldText(taskId, text);
    data =
      "paste withheld: claude opened a prompt before your message was sent — it's saved to your backlog (claude's input box will be cleared before your next send); resend from the tray";
  } else if (outcome.phase === "composer-dirty") {
    saved = await restashPasteWithheldText(taskId, text);
    data = "paste withheld: claude's input box still holds an earlier message — saved this one to your backlog; resend from the tray once claude is idle";
  } else {
    // "pre-paste", or a missing phase (an older/synthesized outcome) —
    // nothing reached the pane at all.
    saved = await restashPasteWithheldText(taskId, text);
    data = "message saved to your backlog — claude is waiting on a prompt; answer it and send the message from the tray";
  }
  // The re-stash is skipped for a task archived (or deleted) underneath the
  // send — never claim a save that didn't happen.
  if (!saved) data = "message not delivered — the task was archived before it could be saved to your backlog";
  await saveAndEmit({ runId, taskId, stream: "status", data });
  return saved;
}

/** Re-stash a withheld paste's text into the task's backlog tray, deduping
 *  against the most-recently-added item so retries of the same failed paste
 *  don't pile up duplicate drafts. Skips (and logs) rather than adding when
 *  the task is gone or archived — see `handlePasteWithheld`'s doc for why
 *  that race is possible despite `sendInput` auto-unarchiving up front.
 *  Returns whether the text is now in the tray (freshly added, or already
 *  there); `false` when it was skipped — `settleLateSend` reports that
 *  truthfully in `send-failed.savedToBacklog`. */
async function restashPasteWithheldText(taskId: string, text: string): Promise<boolean> {
  // Scan the WHOLE backlog, not just `task.backlog[0]` (finding #3, §10
  // re-review) — a repeated withhold of the same message is the common case
  // this dedupes, but the item can easily have moved off the front by then
  // (another draft added in between, or a manual reorder), and checking only
  // the front would silently let a duplicate through in exactly that case.
  // The scan and the add are one transaction (op `orchestrator.restashText`).
  const outcome = await op("orchestrator.restashText", [taskId, text]);
  if (outcome === "skipped") {
    console.warn(`[agetor] handlePasteWithheld: task ${taskId} not found or archived — skipping backlog re-stash`);
    return false;
  }
  return true;
}

/**
 * Stash a batch of follow-ups to the backlog tray, in the given ADD order
 * (`backlog.add` prepends, so callers pass newest first). Unlike
 * {@link restashPasteWithheldText}, two identical texts inside one batch are
 * two separate sends and are both kept; only a text already in the tray
 * before this batch is skipped (an overlapping stash path re-stashing the
 * same message). Returns how many were added.
 */
async function stashFollowUpBatch(taskId: string, textsInAddOrder: readonly string[]): Promise<number> {
  if (textsInAddOrder.length === 0) return 0;
  // The dedupe read and the writes are one transaction (op
  // `orchestrator.stashBatch`), so two overlapping stashes can't both add.
  return await op("orchestrator.stashBatch", [taskId, [...textsInAddOrder]]);
}

/** Test hook: exercise `handlePasteWithheld` directly against a real task
 *  row without driving a full tmux paste-failure scenario. Not part of the
 *  public surface. */
export async function __handlePasteWithheldForTest(
  taskId: string,
  runId: string,
  text: string,
  outcome: { ok: false; op: string; phase?: "pre-paste" | "pre-enter" | "composer-dirty"; stderr: string },
): Promise<boolean> {
  return await handlePasteWithheld(taskId, runId, text, outcome);
}

/**
 * Factory installed via `setContinuationRunFactory` (module init, above).
 * claude-tmux's `dispatchLine` calls this when a genuinely-new content line
 * arrives on a task's session with no turn in flight and nothing queued to
 * receive it — the case a post-`end_turn` background-task auto-continuation
 * produces (claude legitimately resolved the visible turn, then kept talking
 * once the delegated work finished). Mirrors the idle branch of
 * `sendTurnInExistingSession` above (run-row insert with an inherited
 * `claudeSessionId`, column pull-back to `running`, chunk handler, active-run
 * registration) minus the `sendTurn`/keystroke-paste step — claude is already
 * mid-response, so there's no prompt to send, only a new run row to listen
 * with.
 *
 * Returns `null` for a task the caller can't safely adopt a run for, which
 * falls back to claude-tmux's pre-existing `lastChunk` routing:
 *   - the synthetic `"__rebuild__"` taskId `rebuildEventsFromJsonl` uses for
 *     its local, DB-detached synthetic SessionState — that id can never
 *     resolve to a real task row via `tasks.get` either, but the check is
 *     spelled out explicitly so it's visible here (and testable) rather than
 *     relying on that incidental fact alone;
 *   - an unknown task (deleted out from under a live session); or
 *   - an archived task (no new run should reopen the card).
 *   - a non-claude-code task: continuations are a claude-JSONL concept (a
 *     background-task auto-continuation observed via `dispatchLine`'s tail of
 *     the session's own JSONL); codex is one-shot per turn and has no
 *     equivalent notion of "kept talking after end_turn", so there's nothing
 *     to adopt a run for. Only claude-tmux's `dispatchLine` calls this
 *     factory today, so this is defense in depth rather than a live path.
 *
 * `trigger` names what started the turn, so the run's opening status line
 * says what actually happened (`CONTINUATION_STATUS_TEXT`):
 *   - `"notification"` (default) — a `<task-notification>` line, a
 *     background task finishing → `auto-continued after background task`.
 *     Also the fake driver's / pipeline-handoff adoption path
 *     (`openContinuationRun`).
 *   - `"user"` — a `user` line agetor didn't paste, i.e. typed in the
 *     attached terminal → `turn started from the terminal`.
 *   - `"assistant"` — an `assistant` line with no turn open → `Claude
 *     continued on its own`.
 * Claude's compaction-summary `user` lines never reach here: claude-tmux's
 * `isContinuationContentEvent` excludes them.
 */
function startContinuationRun(
  taskId: string,
  trigger: ContinuationTrigger = "notification",
): ContinuationHooks | null {
  if (taskId === "__rebuild__") return null;
  // D12 (docs/plans/handoff-identification-fix.md): an agetor-initiated turn
  // that is being minted right now (`startingTaskIds` is held across
  // `sendTurnInExistingSession`'s `sendTurn`, whose `flushSync` can dispatch
  // a notification line, and across fresh/`--resume` spawns) OWNS the content
  // that arrives in that window. Adopting a continuation here would overwrite
  // the `task.runId` the mint just pointed at its own run and leave two
  // in-flight runs for one Claude turn. Decline: the line falls to the
  // tailer's `lastChunk` routing, then `sendTurn` pushes its slot and the
  // rest of the (folded) turn lands on the minted run.
  if (startingTaskIds.has(taskId)) return null;
  // claude-tmux asks synchronously and dispatches the triggering line right
  // after, so the decision is made from what this process knows now: the task
  // is not being archived or deleted, and a run of it registered in this
  // process (the session being tailed is that run's). Whether the row still
  // exists, is unarchived and is still a Claude Code task is checked again
  // when the run row is written (below); a task that fails that check gets no
  // run, and the adopted turn is dropped quietly (`declinedContinuationRuns`).
  if (isTaskTearingDown(taskId)) return null;
  const known = registeredRunTasks.get(taskId);
  if (!known) return null;

  const newRunId = randomUUID();
  const now = Date.now();
  // A continuation of a task an agent host serves belongs to that host (T60 removes this switch).
  const sdkHostId = sdkDriverEnabled() ? sdkHostIdOfTask(taskId) : null;
  openingContinuationRuns.set(taskId, newRunId);
  const onChunk = makeChunkHandler(newRunId, taskId, "claude-code", known.mode);
  // The run row and the column flip are the first entry on the run's queue,
  // so every chunk the hooks receive is saved after the row exists, and the
  // opening status line lands before the `running` column event goes out (the
  // pipeline runner's `running` listener reads it to tell a turn typed in the
  // terminal from an automatic one).
  const opened = appendAndEmit(
    newRunId,
    async (): Promise<{ prevColumn: ColumnId | null } | null> => {
      const task = await tasks.get(taskId);
      if (!task || task.archivedAt != null) return null;
      if ((await resolveHarness(task.agent))?.kind !== "claude-code") return null;
      const inheritedSessionId = await lastSessionIdForTask(task, "claude_session_id");
      // Continuation turns always pull the card to `running`, regardless of
      // prior column (mirrors the idle branch above, and matches the owner
      // decision in the plan: the session genuinely resumed talking, so the
      // card must reflect that live activity).
      const prevColumn = await op("orchestrator.insertRunAndPoint", [{
        id: newRunId,
        taskId,
        agent: task.agent,
        status: "running",
        startedAt: now,
        endedAt: null,
        exitCode: null,
        tmuxSession: sdkHostId ? null : sessionNameFor(taskId),
        // Keeps its pre-stamp (T7/P-3): see the sibling insert above (a real, recorded
        // session id; a legacy one heals in `spawnAgent`).
        claudeSessionId: inheritedSessionId,
        codexSessionId: null,
        cursorSessionId: null,
        geminiSessionId: null,
        fxSessionId: null,
        antigravitySessionId: null,
        origin: "continuation",
      }]);
      if (sdkHostId) await runs.setHostId(newRunId, sdkHostId);
      return { prevColumn };
    },
    (outcome) => {
      if (openingContinuationRuns.get(taskId) === newRunId) openingContinuationRuns.delete(taskId);
      if (!outcome) declinedContinuationRuns.add(newRunId);
    },
  ).catch((err: unknown) => {
    if (openingContinuationRuns.get(taskId) === newRunId) openingContinuationRuns.delete(taskId);
    declinedContinuationRuns.add(newRunId);
    console.warn(`[agetor] opening a continuation run for task ${taskId} failed:`, err);
    return null;
  });
  onChunk("status", CONTINUATION_STATUS_TEXT[trigger] ?? CONTINUATION_STATUS_TEXT.notification);
  const announced = appendAndEmit(newRunId, () => opened, (outcome) => {
    if (outcome && outcome.prevColumn !== "running") {
      void emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: outcome.prevColumn, ts: now });
    }
  }).then(() => undefined, () => undefined);
  continuationOpens.set(taskId, announced);
  void announced.then(() => {
    if (continuationOpens.get(taskId) === announced) continuationOpens.delete(taskId);
  });

  return {
    onChunk,
    onAdopted: (handle) => {
      registerActiveRun(newRunId, taskId, known, handle);
      attachDoneHandler(newRunId, taskId, handle);
    },
  };
}

/**
 * Spawn a brand-new tmux session for the task, resuming the previous run's
 * claude conversation via `claude --resume <sessionId>`. claude loads the
 * full prior conversation from its own JSONL (text + thinking + tool_use +
 * tool_result history) so we don't have to prepend any context text to the
 * new prompt — the next message is just the user's new line.
 *
 * Falls back to a fresh session (no --resume) when we don't have a tracked
 * sessionId on any prior run — that path exists for legacy rows created
 * before the claude_session_id column was added.
 *
 * Reuses the existing worktree (`task.worktreePath`) so the agent operates
 * on the same checkout as before.
 *
 * Only the run-row insert, the column flip and the `user`/`status` echoes
 * are synchronous. The actual `claude --resume` spawn — which in practice
 * has taken 5-30s in the packaged app (see
 * `docs/plans/task-details-blank-while-session-restores.md` §2) — runs as a
 * detached continuation raced against `SPAWN_RESPONSE_BUDGET_MS`: this
 * function returns as soon as either the spawn settles or the budget
 * elapses, whichever comes first. `sendClaudeTurn` (this function's only
 * caller) has already claimed `startingTaskIds` for `taskId` before calling
 * in; releasing that claim is THIS function's responsibility on every
 * return path — either synchronously (missing-harness branch) or via the
 * continuation's own `finally` once the real spawn settles, never merely
 * once this promise resolves. See `startingTaskIds`'s doc (near `startTask`)
 * for why the claim must outlive a budget-triggered early return.
 */
async function spawnResumedSession(
  task: Task,
  taskId: string,
  line: string,
  messageId?: string,
): Promise<{ runId: string; pending?: true }> {
  try {
    return await spawnResumedSessionInner(task, taskId, line, messageId);
  } catch (err) {
    // A synchronous throw anywhere before the continuation was created
    // (below) means no continuation exists to release the claim in its own
    // `finally` — release it here instead, matching this function's
    // pre-budget behavior, where any such throw propagated straight through
    // `sendClaudeTurn`'s old `finally { startingTaskIds.delete(taskId) }`.
    // Once the continuation exists, `raceSpawnBudget` never rejects (it
    // never throws itself, and the continuation catches its own errors), so
    // this catch can't fire for anything the continuation is responsible
    // for — no double-delete risk.
    await releaseStartingClaim(taskId);
    throw err;
  }
}

async function spawnResumedSessionInner(
  task: Task,
  taskId: string,
  line: string,
  messageId?: string,
): Promise<{ runId: string; pending?: true }> {
  const priorSessionId = await lastSessionIdForTask(task, "claude_session_id");
  const cwd = task.worktreePath ?? task.workdir;

  const newRunId = randomUUID();
  const now = Date.now();
  const prevColumn: ColumnId = task.column;
  const resumedRun: Run = {
    id: newRunId,
    taskId,
    agent: task.agent,
    status: "running",
    startedAt: now,
    endedAt: null,
    exitCode: null,
    tmuxSession: messageId ? null : sessionNameFor(taskId),
    // Keeps its pre-stamp (T7/P-3): `priorSessionId` was recorded only once its file
    // existed. If it names none (a row an older build stamped before the file),
    // `spawnAgent` starts fresh under the same id and `onSessionFileReady` re-stamps.
    claudeSessionId: priorSessionId,
    codexSessionId: null,
    cursorSessionId: null,
    geminiSessionId: null,
    fxSessionId: null,
    antigravitySessionId: null,
  };
  if (messageId) {
    // An agent host (T60 removes this switch): the run row and the message's move to `sending` are one write (P20).
    const started = await startRunForMessage(messageId, { taskId, taskPatch: { column: "running", runId: newRunId }, run: resumedRun });
    if (!started.started) {
      await releaseStartingClaim(taskId);
      return { runId: task.runId ?? "" };
    }
  } else {
    await runs.insert(resumedRun);
    await tasks.update(taskId, { column: "running", runId: newRunId });
  }
  adoptPendingTaskCancel(taskId, newRunId);
  if (prevColumn !== "running") {
    await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: prevColumn, ts: now });
  }

  const harness = await resolveHarness(task.agent);
  const kind: AgentKind = harness?.kind ?? "claude-code";
  const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
  onChunk("user", normalizeUserText(line));
  onChunk(
    "status",
    priorSessionId
      ? `resuming claude session ${priorSessionId.slice(0, 8)}…`
      : "no prior claude session — starting fresh",
  );

  if (!harness) {
    onChunk("stderr", `harness "${task.agent}" not found — cannot resume`);
    await runs.update(newRunId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
    pendingCancelRunIds.delete(newRunId); // an adopted Stop has nothing left to cancel
    await tasks.update(taskId, { column: "ready", runId: null });
    // No continuation was ever created for this run — release the claim
    // `sendClaudeTurn` took before calling in, right here.
    await releaseStartingClaim(taskId);
    return { runId: newRunId };
  }

  // Everything past this point — the spawn itself and everything that
  // depends on its result — is the detached continuation raced below.
  const continuation: Promise<void> = (async () => {
    try {
      const { agent } = await spawnAgentOrFail({
        taskId,
        runId: newRunId,
        harness,
        prompt: line,
        ...(messageId ? { messageId } : {}),
        cwd,
        onChunk,
        onSessionId: (sessionId) => queueRunPatch(newRunId, { claudeSessionId: sessionId }),
        opts: {
          mode: task.mode,
          model: task.model ?? DEFAULT_MODEL[harness.kind],
          effort: task.effort,
          speed: task.speed,
          maxMode: task.maxMode,
          resumeSessionId: priorSessionId,
        },
      });
      // claude has no turn queue (spawnResumedSession is only reached from
      // the idle branch of sendInput) — nothing to drop on failure here;
      // `spawnAgentOrFail`'s own catch already recorded the run failed and
      // bounced the task back to `ready`.
      if (!agent) {
        // Consume a Stop that landed while the spawn was in flight (see
        // `pendingCancelRunIds`) on every settle path, agent or not.
        pendingCancelRunIds.delete(newRunId);
        return;
      }

      // Ownership guard: by the time the spawn settles the task may have
      // been deleted, archived, or this run may no longer be the task's
      // current run (replaced by a later send/start, or cancelled) while the
      // spawn was still in flight. Registering against a stale or archived
      // task would leak a live tmux session nothing else knows about — a
      // force-archive (`archiveTask`'s `active.has(task.runId)` guard is
      // false during this exact pending window, since `registerActiveRun`
      // hasn't run yet) must be treated the same as delete/replace here.
      const fresh = await tasks.get(taskId);
      // Consumed after the read, in the same synchronous step as the
      // registration below: a Stop recorded during the read is seen here.
      const cancelledWhilePending = pendingCancelRunIds.delete(newRunId);
      if (!fresh || fresh.archivedAt != null || fresh.runId !== newRunId || cancelledWhilePending) {
        agent.kill();
        await dropSession(taskId);
        await runs.update(newRunId, { status: "cancelled", endedAt: Date.now(), exitCode: -1 });
        if (cancelledWhilePending && fresh && fresh.runId === newRunId) {
          onChunk("status", "cancelled by user before the agent launched");
          await updateColumn(taskId, newRunId, "ready", undefined, { runId: newRunId });
        } else if (fresh?.archivedAt != null && fresh.runId === newRunId) {
          // Same settlement as `startTaskInner`: archive does not move the
          // column, and this run never registers, so nothing else will.
          onChunk("status", "task archived before the agent launched");
          await updateColumn(taskId, newRunId, "ready", undefined, { runId: newRunId });
        }
        // H1: same terminal emit as `startTaskInner`'s continuation — this
        // run never registers, so nothing else will ever announce it.
        if (fresh && fresh.runId === newRunId) {
          await emitGlobal({ kind: "run-status", taskId, runId: newRunId, status: "cancelled", ts: Date.now() });
        }
        return;
      }

      registerActiveRun(newRunId, taskId, fresh, agent);
      attachDoneHandler(newRunId, taskId, agent);
    } catch (err) {
      // `spawnAgentOrFail` never throws (it catches internally) — this is
      // belt-and-braces against a throw anywhere else in this continuation,
      // e.g. the ownership-guard cleanup above.
      console.warn(`[agetor] detached claude resume spawn failed for task ${taskId} run ${newRunId}:`, err);
    } finally {
      await releaseStartingClaim(taskId);
    }
  })();

  const raced = await raceSpawnBudget(continuation, SPAWN_RESPONSE_BUDGET_MS);
  return raced.settled ? { runId: newRunId } : { runId: newRunId, pending: true };
}


export interface CreateTaskInput extends Omit<Partial<Task>, "repositories" | "issueRepoPath"> {
  title: string;
  prompt: string;
  /**
   * The repositories this task works on (issue #291). Two or more make it a
   * multi-repository task: each gets its own worktree/branch inside a
   * per-task workspace root, and the agent runs at that root. One entry (or
   * two paths deduped to one git root) uses the ordinary single-repository
   * layout. Requires `isolation: "worktree"` for 2+ and is incompatible with
   * `existingBranch`. Only `path` and `baseRef` are read — every
   * server-managed field is recomputed.
   */
  repositories?: TaskRepositoryInput[];
  /** Optional ref name (branch / tag / sha). Defaults to "HEAD". Resolved to a sha at create time. */
  baseRef?: string;
  /**
   * Check the worktree out on this pre-existing branch (e.g. a PR's head
   * branch) instead of minting a fresh one. Requires worktree isolation and
   * a git `workdir`; sets `task.branchSource = "existing"` and pins `baseRef`
   * to the branch's current sha rather than resolving `baseRef`/`branch`
   * from a template.
   */
  existingBranch?: string;
  /**
   * Issue URL this task is created from — validated with `parseIssueUrl` and
   * same-repo-checked against `workdir`'s remote (see `createTask`'s body).
   * Also settable via the inherited `Partial<Task>` field; listed here too
   * so its doc comment lives next to `issueSnapshot`, which only makes sense
   * alongside it.
   */
  issueUrl?: string | null;
  /**
   * Full markdown snapshot of the issue + its comment thread
   * (`renderIssueThreadMarkdown`). When present (and `issueUrl` validates),
   * written to `dataDir/issue-threads/<taskId>/<ISSUE_SNAPSHOT_FILENAME>`
   * and appended to the task's references so the agent can read the full
   * thread regardless of the prompt's inline cap. Ignored (no-op, not an
   * error) when `issueUrl` is absent or fails validation.
   */
  issueSnapshot?: string;
  /**
   * Bind this task to a reusable {@link AgentProfile} at create time
   * (docs/plans/agent-profiles.md). When set to a resolvable profile id,
   * `createTask` overrides the effective `agent`/`model`/`effort`/`mode`/
   * `speed`/`maxMode`/`opencodeServer` from the profile — any of those seven
   * fields also present in the body are ignored — and stores both the id and a point-in-time
   * `AgentProfileSnapshot` on the new row. Also settable via the inherited
   * `Partial<Task>` field; listed here too so its doc comment lives next to
   * the override it triggers. An unresolvable id fails the whole create with
   * `{ error }` rather than silently falling back to "no agent".
   */
  agentProfileId?: string | null;
  /**
   * The OpenCode server mode (D-4). Ignored when a profile (or a pipeline's
   * start step) supplies one; otherwise a valid value is stored and anything
   * else reads as `"shared"`. The routes validate it with
   * `parseOpencodeServerInput` and 400 junk before calling. Stored, and
   * ignored, on a task of another kind — like `maxMode`.
   */
  opencodeServer?: OpencodeServerMode;
  /**
   * Bind this task to a {@link Pipeline} at create time (docs/plans/pipelines.md
   * D1) — mutually exclusive with `agentProfileId` (`{ error }` when both are
   * set). The created row is a **pipeline task**: `startTask` routes it to
   * `startPipelineRun` instead of spawning an agent, and its own
   * agent/model/effort/mode/speed/maxMode fields are cosmetic, mirroring the
   * graph's start step (A1). Also settable via the inherited `Partial<Task>`
   * field; listed here too so its doc comment lives next to the validation it
   * triggers. An unresolvable id, a graph with no resolvable start step, or
   * any step with no resolvable agent fails the whole create with `{ error }`.
   */
  pipelineId?: string | null;
}

/**
 * Server-internal knobs for {@link createTask} that must never be reachable
 * from a request body — `POST /tasks` spreads its JSON body straight into
 * `CreateTaskInput`, so anything on that type is client-supplied.
 */
export interface CreateTaskInternal {
  /**
   * A profile the caller has ALREADY resolved and validated (e.g.
   * `POST /projects/clone`, which checks the profile's harness and the
   * model's CLI floor BEFORE the multi-second `cloneRepo` side effect). When
   * present it is used as-is and the bound `agentProfileId` is taken from
   * it, so the task binds to exactly the profile that was validated even if
   * the row was edited or deleted in the meantime — otherwise `createTask`
   * would re-read `agentProfiles.get(agentProfileId)` after the side effect
   * and could bind a different profile (or fail) after the clone already
   * happened. Absent it, `input.agentProfileId` is looked up as before and
   * an unknown id still fails the create.
   */
  resolvedAgentProfile?: AgentProfile;
}

/**
 * The kind-default effort id for `model` — "kind default if offered, else
 * strongest offered id, else null" (mirrors the picker's own rule). Shared by
 * `createTask` (no-profile, no-explicit-effort path) and by
 * `startTaskInner`'s live-profile refresh, which both need to fill in an
 * effort when neither the caller nor a bound {@link AgentProfile} supplied
 * one — a profile's own `effort: null` means "no opinion", not "no effort
 * flag", so a model that requires one (see `buildCommand`'s
 * "effort is required for …" throw) must still get a real default here.
 * Discovered efforts (e.g. Codex's own app-server catalog) win over the
 * curated `MODEL_EFFORT_SUPPORT` table when the harness reported a non-empty
 * list for this model — see `supportedEfforts`/`getDiscoveredEfforts`.
 */
export function defaultEffortFor(kind: AgentKind, model: string, harnessId: string): string | null {
  const support = supportedEfforts(kind, model, getDiscoveredEfforts(kind, model, harnessId));
  if (support.length === 0) return null;
  if (support.some((o) => o.id === DEFAULT_EFFORT[kind])) return DEFAULT_EFFORT[kind];
  // The owner's pick is not offered: the CLI's own default effort for this
  // model (codex `defaultReasoningEffort`) is the next best, then the first row.
  const rows = getHarnessDiscoveredModels(harnessId);
  const row = (rows.length > 0 ? rows : getDiscoveredModels(kind)).find((m) => m.id === model);
  if (row?.defaultEffort && support.some((o) => o.id === row.defaultEffort)) return row.defaultEffort;
  return support[0]!.id;
}

/**
 * Create a task. When `isolation === "worktree"` and `workdir` is a git repo,
 * resolves the requested base (default "HEAD") to a concrete sha now, so re-runs
 * always start from the same commit even after the source repo moves. Returns
 * `{ error }` if a non-default base ref was specified but can't be resolved
 * (typo, deleted branch, etc.).
 */
export async function createTask(
  input: CreateTaskInput,
  internal: CreateTaskInternal = {},
): Promise<{ task: Task } | { error: string }> {
  // The prompt becomes the first run's user message: refuse the exact hidden
  // swap wrapper before any side effect (review S1).
  if (typeof input.prompt === "string" && isHiddenContinuationUserText(input.prompt)) {
    return { error: HIDDEN_CONTINUATION_REFUSAL };
  }
  const now = Date.now();
  // Only the trimmed, explicitly-provided workdir counts as user intent. We
  // still fall back to process.cwd() for the task itself so direct API
  // callers don't break, but we DON'T register that fallback as a project —
  // the projects list should only contain folders the user actually chose.
  const explicitWorkdir = input.workdir?.trim() ? input.workdir.trim() : null;
  let workdir = explicitWorkdir ?? process.cwd();
  const isolation = input.isolation ?? "worktree";
  const existingBranch = input.existingBranch?.trim() || null;

  // Repository set (issue #291). Validated before any side effect: every bad
  // entry is named at once, and two paths under one git root collapse to the
  // first selected path (the ordinary single-repository layout). Only 2+ kept
  // entries make this a multi-repository task.
  const repoInputs: TaskRepositoryInput[] = Array.isArray(input.repositories) ? input.repositories : [];
  // Task-level base ref (CLI `--base-ref`, or a direct `POST /tasks` body).
  // It is the default for every selected repository without its own pin, so
  // `agetor add --repo a --repo b --base-ref release/next` starts both from
  // `release/next` instead of silently dropping the flag. A per-entry
  // `repositories[].baseRef` (`--repo <path>=<ref>`) wins for that entry.
  const defaultBaseRef = input.baseRef?.trim() || null;
  // The same path twice with different base refs is ambiguous: the set keeps
  // the first entry, while a path → ref lookup would take the last one, so the
  // task could start from neither ref the caller meant. Refuse it, naming the
  // path. A repeat that resolves to the same ref (its own, else the task-level
  // default, else HEAD) is a harmless duplicate.
  {
    const refByPath = new Map<string, string>();
    const conflicting = new Set<string>();
    for (const r of repoInputs) {
      const p = typeof r?.path === "string" ? r.path.trim() : "";
      if (!p) continue;
      const ref = (typeof r?.baseRef === "string" ? r.baseRef.trim() : "") || defaultBaseRef || "HEAD";
      if (!refByPath.has(p)) refByPath.set(p, ref);
      else if (refByPath.get(p) !== ref) conflicting.add(p);
    }
    if (conflicting.size > 0) {
      return {
        error: [...conflicting]
          .map((p) => `repository ${p} is selected more than once with different base refs — pick one`)
          .join("\n"),
      };
    }
  }
  const resolvedSet = repoInputs.length > 0
    ? await resolveRepositorySet(repoInputs, { resolveRoot: repoRoot })
    : null;
  if (resolvedSet && !resolvedSet.ok) {
    // Keep validating the entries that did resolve, so one response names
    // every problem (a non-git path AND a bad base ref in another repo).
    const errors = [...resolvedSet.errors];
    const requestedByPath = new Map(
      repoInputs.map((r) => [typeof r.path === "string" ? r.path.trim() : "", r.baseRef]),
    );
    for (const entry of resolvedSet.repositories) {
      const requested = requestedByPath.get(entry.path)?.trim() || defaultBaseRef || "HEAD";
      if (requested === "HEAD") continue;
      const sha = await resolveRef(entry.path, requested);
      if (!sha) errors.push(`base ref "${requested}" not found in ${entry.name} (${entry.path})`);
    }
    return { error: errors.join("\n") };
  }
  const keptRepositories = resolvedSet && resolvedSet.ok ? resolvedSet.repositories : [];
  const multiRepo = keptRepositories.length > 1;
  if (multiRepo && isolation !== "worktree") {
    return { error: `multi-repository tasks require worktree isolation — isolation is "${isolation}"` };
  }
  if (multiRepo && existingBranch) {
    return { error: "existingBranch isn't supported with multiple repositories — create the task on a fresh branch" };
  }
  if (keptRepositories.length === 1) {
    // Dedupe collapsed the selection (or the caller sent one path): use that
    // path as the task's workdir, matching what the user selected. This is the
    // documented precedence — the repository set owns `workdir`, so an
    // `input.workdir` alongside `repositories` never survives (the CLI sends
    // this same anchor). For 2+ the workspace root is assigned further below.
    workdir = keptRepositories[0]!.path;
  }

  // A `repositories` selection that collapses to one entry (a single path, or
  // two paths under one git root) is created through the ordinary
  // single-repository path, so it must still honor that entry's per-repository
  // base ref: the CLI's `--repo <path>=<ref>` puts its ref there, not in the
  // top-level `baseRef`, and ignoring it silently branched from HEAD. The
  // precedence matches the multi path and the documented rule: an entry pin
  // wins, then the task-level default, then HEAD. (Top-level-wins here would
  // make `--repo <path>=<ref>` silently override `--base-ref` only when the
  // selection happened to collapse.)
  const singleRepoInput = keptRepositories.length === 1
    ? repoInputs.find((r) => typeof r.path === "string" && r.path.trim() === keptRepositories[0]!.path)
    : undefined;
  const requestedRef = singleRepoInput?.baseRef?.trim() || defaultBaseRef || "HEAD";

  // The directory whose git root the BRANCH PLAN is resolved against. For a
  // multi-repository task `workdir` is still the daemon cwd (or an explicit
  // `--workdir`) at this point — the real workspace root doesn't exist yet —
  // so anchoring on it either ignored the caller's `branch` override entirely
  // (cwd not a git repo) or read another repo's refs/branch config (cwd a git
  // repo). The first selected repository is the workspace's anchor, which is
  // also the path the per-repository loop below resolves each name against.
  const branchScopeDir = multiRepo ? keptRepositories[0]!.path : workdir;
  const workdirRoot = isolation === "worktree" ? await repoRoot(branchScopeDir) : null;

  let baseRef: string | null = null;
  // The branch NAME `baseRef` was resolved from (`Task.baseBranch`), so Create
  // all PRs can target it. Null for a tag/sha pick, isolation `none`,
  // `existingBranch`, or a non-git directory.
  let baseBranch: string | null = null;
  let plannedBranch: string | null = null;
  let branchSource: Task["branchSource"] = "created";
  let repositories: TaskRepository[] = [];

  if (multiRepo) {
    // Per-repository base refs resolved now, so a re-run starts from the same
    // commit in every repository. An entry's own pin (`--repo <path>=<ref>`)
    // wins; otherwise the task-level `baseRef` applies; otherwise HEAD. The
    // shared desired branch name is resolved per repository below (against
    // each repository's own refs at create time), so a name an archived task
    // left behind gets the `-N` fallback before anything is materialized.
    const requestedByPath = new Map(
      repoInputs.map((r) => [typeof r.path === "string" ? r.path.trim() : "", r.baseRef]),
    );
    const errors: string[] = [];
    for (const entry of keptRepositories) {
      const requested = requestedByPath.get(entry.path)?.trim() || defaultBaseRef || "HEAD";
      const { sha, baseBranch: entryBaseBranch } = await resolveBaseRefAndBranch(entry.path, requested);
      if (!sha && requested !== "HEAD") {
        errors.push(`base ref "${requested}" not found in ${entry.name} (${entry.path})`);
        continue;
      }
      repositories.push({
        ...entry,
        baseRef: sha ?? null,
        baseBranch: entryBaseBranch,
        prs: [],
      });
    }
    if (errors.length > 0) return { error: errors.join("\n") };
  } else if (existingBranch) {
    if (isolation !== "worktree" || !workdirRoot) {
      return {
        error: `existingBranch requires worktree isolation and a git repo — "${workdir}" isn't one, or isolation is "${isolation}"`,
      };
    }
    if (existingBranch.startsWith("-")) {
      return { error: `invalid branch name: ${existingBranch}` };
    }
    const validated = validateBranchName(existingBranch);
    if (!validated.ok) {
      return { error: `invalid branch name "${existingBranch}": ${validated.reason}` };
    }
    // A multi-repository row keeps its branches in `repositories[]` (its
    // scalar `branch` is null and its `workdir` is the workspace root), so an
    // entry in this repository holding the branch is a collision too.
    const entryRootOf = memoAsync(repoRoot);
    let collision = false;
    for (const t of await tasks.list()) {
      if (t.archivedAt) continue;
      if (t.workdir === workdir && t.branch === existingBranch) {
        collision = true;
        break;
      }
      for (const r of t.repositories ?? []) {
        if (r.branch !== existingBranch) continue;
        if (r.path === workdir || (await entryRootOf(r.path)) === workdirRoot) {
          collision = true;
          break;
        }
      }
      if (collision) break;
    }
    if (collision) {
      return { error: `another task already has "${existingBranch}" checked out in ${workdir}` };
    }
    await fetchBranch(workdir, existingBranch);
    const sha =
      (await resolveRef(workdir, `refs/remotes/origin/${existingBranch}`)) ??
      (await resolveRef(workdir, `refs/heads/${existingBranch}`));
    if (!sha) {
      return { error: `branch not found: "${existingBranch}" (checked origin and local refs)` };
    }
    baseRef = sha;
    plannedBranch = existingBranch;
    branchSource = "existing";
  } else if (workdirRoot) {
    const resolved = await resolveBaseRefAndBranch(workdir, requestedRef);
    if (!resolved.sha) {
      if (requestedRef !== "HEAD") {
        return { error: `base ref "${requestedRef}" not found in ${workdir}` };
      }
    } else {
      baseRef = resolved.sha;
      baseBranch = resolved.baseBranch;
    }
  }

  // Projects table is populated EXCLUSIVELY through the explicit folder
  // picker (POST /projects/pick) — never auto-added from a task's workdir.
  // Previously we upserted on every task create, which silently surfaced
  // worktree temp paths and stray ad-hoc dirs in the sidebar.

  const id = randomUUID();

  // Pipeline binding (D1, docs/plans/pipelines.md): mutually exclusive with
  // `agentProfileId` — a pipeline task never launches an agent of its own
  // (the runner drives hidden step tasks instead), but its own
  // agent/model/effort/mode/speed/maxMode fields still cosmetically mirror
  // the graph's start step (A1) so every existing per-task surface that
  // reads those fields (board filters, badges, CLI `ls`) keeps working
  // unchanged. Validated up front, before `profile` below, so a bad
  // pipeline id (or a step with no resolvable agent) fails the create
  // outright, the same way a bad `agentProfileId` already does.
  let pipeline: Pipeline | null = null;
  const requestedPipelineId = input.pipelineId?.trim();
  if (requestedPipelineId) {
    if (input.agentProfileId?.trim()) {
      return { error: "a task can't bind both a pipeline and an agent" };
    }
    pipeline = await pipelines.get(requestedPipelineId);
    if (!pipeline) return { error: "unknown pipeline" };
    // Validate the stored graph here too (the table's read path returns a
    // hand-edited/corrupted graph unmodified when it is only shape-safe) —
    // this is the acceptance point for "a human step has no agent and is
    // never the start step".
    const validatedGraph = validatePipelineGraph(pipeline.graph);
    if (!validatedGraph.ok) return { error: `pipeline graph is invalid: ${validatedGraph.error}` };
    pipeline = { ...pipeline, graph: validatedGraph.graph };
    const start = resolveStartStep(pipeline.graph);
    if (!start) return { error: "pipeline has no resolvable start step" };
    for (const step of pipeline.graph.steps) {
      // A human gate legitimately has no agent; it spawns nothing.
      if (step.type === "human") continue;
      if (!step.agentProfileId) return { error: `step "${step.name}" has no agent` };
      if (!await agentProfiles.get(step.agentProfileId)) {
        return { error: `agent for step "${step.name}" no longer exists` };
      }
    }
  }

  // Agent profile override (docs/plans/agent-profiles.md D2/D3): resolved
  // BEFORE the harness/model/effort defaulting below, since a bound profile
  // wins outright over any of those six body-provided fields. An
  // unresolvable id fails the whole create rather than silently degrading to
  // "no agent" — the caller explicitly asked for a profile that doesn't
  // exist (deleted between the picker fetching the list and the submit
  // landing, or a typo'd CLI `--profile` id that bypassed `matchAgentProfileRef`).
  let profile: AgentProfile | null = null;
  const requestedProfileId = input.agentProfileId?.trim();
  if (internal.resolvedAgentProfile) {
    // Caller-validated snapshot wins over a re-read (see CreateTaskInternal).
    profile = internal.resolvedAgentProfile;
  } else if (requestedProfileId) {
    profile = await agentProfiles.get(requestedProfileId);
    if (!profile) {
      return { error: `unknown agent profile "${requestedProfileId}"` };
    }
  }
  // Cosmetic defaults source for agent/model/effort/mode/speed/maxMode: a
  // bound profile wins as before; otherwise a pipeline task's start-step
  // profile fills the same role (A1) — but `profile` itself stays null
  // below, so the task row is never recorded as BOUND to that profile
  // (`agentProfileId`/`agentProfile` stay null; only `pipelineId` marks
  // this row as a pipeline task). Every step above already validated that
  // `pipeline`'s start step has an `agentProfileId` that resolves, so the
  // `agentProfiles.get` here can't fail.
  const pipelineStartProfile: AgentProfile | null = pipeline
    ? await agentProfiles.get(resolveStartStep(pipeline.graph)!.agentProfileId!)
    : null;
  const defaultsProfile: AgentProfile | null = profile ?? pipelineStartProfile;

  // Resolve the harness so we can default model/effort by kind. A bad alias
  // id is rejected up-front rather than persisted and surfacing as a launch
  // failure later. Falls back to the built-in claude-code id when the caller
  // omits `agent` entirely. A bound profile's own harness always wins over
  // `input.agent`.
  const agentId = defaultsProfile ? defaultsProfile.harness : (input.agent ?? "claude-code");
  const harness = await resolveHarness(agentId);
  if (!harness) {
    return { error: `unknown harness "${agentId}"` };
  }
  const kind = harness.kind;
  const model = defaultsProfile
    ? defaultsProfile.model
    : (input.model ?? resolveDefaultModel(kind, getPreflightCatalog(harness), null));
  // Discovered efforts (e.g. Codex's own app-server catalog) win when the
  // harness reported a non-empty list for this model; the curated
  // MODEL_EFFORT_SUPPORT table is only the fallback (see
  // `supportedEfforts`/`getDiscoveredEfforts`). The default effort is the
  // kind default (`DEFAULT_EFFORT[kind]`) when it's among the offered ids,
  // else the strongest offered id — mirroring the picker's own "kind default
  // if offered, else first row" rule. Haiku 4.5 (and any future model whose
  // effort support list is empty either way) sends null effort.
  //
  // Deliberate side effect versus the old direct-table read: an *unlisted*
  // gemini model id used to store `high` here (`MODEL_EFFORT_SUPPORT[kind][model]`
  // read `undefined` for an unknown key, which failed the `Array.isArray`
  // check and fell through to `DEFAULT_EFFORT[kind]`), while a *listed*
  // gemini model (whose curated set is `[]`) stored `null`. Routing through
  // `supportedEfforts` makes both cases resolve to `null` for gemini — that's
  // what the PATCH null-clear guard and every picker already compute for an
  // unknown id, so this closes a known inconsistency, on purpose. fx is
  // different: 41 of its 43 curated models advertise real efforts
  // (`MODEL_EFFORT_SUPPORT.fx`, refreshed against fx 0.0.14's
  // `models[].efforts` on 2026-10-22 and extended 2026-10-26 and 2026-11-09),
  // so both a
  // listed and an unlisted fx model resolve through `supportedEfforts` to
  // `DEFAULT_EFFORT.fx` (`"auto"`) whenever the model — or the
  // `DEFAULT_MODEL.fx` fallback used for an unlisted id — is one of those
  // 41; only the remaining 2 no-effort fx models (`minimax/minimax-m3`,
  // `anthropic/claude-haiku-4.5`) resolve to `null`. That whole computation
  // is `defaultEffortFor` below.
  //
  // A bound profile's `effort` is passthrough instead (D3/A5 in the plan) —
  // the Settings form only ever offers `supportedEfforts` rows, so a stored
  // value is already sane, and re-validating here would just re-litigate the
  // same "discovered can understate the live API" problem the PATCH route's
  // null-clear guard already carves an exception for. A profile whose own
  // `effort` is `null` ("no opinion") still needs a real default when the
  // model requires one — `buildCommand` throws "effort is required for …"
  // otherwise — so it falls through to the same `defaultEffortFor` the
  // no-profile path uses. Only the resolved task-row `effort` gets this
  // treatment; `agentProfileSnapshot` below is built straight from `profile`
  // and keeps the raw `null`.
  let effort: string | null;
  if (defaultsProfile) {
    effort = defaultsProfile.effort ?? defaultEffortFor(kind, model, harness.id);
  } else if (input.effort !== undefined && input.effort !== null) {
    effort = input.effort;
  } else {
    effort = defaultEffortFor(kind, model, harness.id);
  }

  // Validate taskType against the known set so a bogus value can't poison
  // the row (the picker only ever sends one of the canonical ids, but
  // direct API callers don't have that constraint).
  const requestedType = input.taskType;
  const taskType: TaskType =
    requestedType && TASK_TYPES.some((t) => t.id === requestedType)
      ? requestedType
      : DEFAULT_TASK_TYPE;

  // Pin the branch name now so renaming the task later (before the first run)
  // doesn't produce a different name on each start attempt. Only set when the
  // workdir is a git repo. An explicit override (from the New Task sidebar's
  // editable branch field) wins when valid; otherwise the name is composed from
  // the project's branch nomenclature (falling back to the built-in defaults).
  // Either way, any branch-template tags (`<slug>`, `<project_name>`, `<type>`,
  // `<date>`, `<timestamp>`, `<token>`) are resolved server-side (the server is
  // authoritative for direct API callers and for `<timestamp>` at true creation
  // time) BEFORE validation, and the resolved name is made unique within the
  // repo so two same-title/type tasks don't collide on one branch. Skipped
  // entirely when `existingBranch` already pinned `plannedBranch` above.
  if (!existingBranch && workdirRoot) {
    const override = typeof input.branch === "string" ? input.branch.trim() : "";
    const token = id.replace(/-/g, "").slice(0, 6);
    const ctx = { title: input.title, projectName: basename(branchScopeDir), taskType, token, now: new Date() };
    let desired: string;
    if (override) {
      const rendered = renderBranchTemplate(override, ctx);
      const v = validateBranchName(rendered);
      if (!v.ok) {
        const detail = rendered !== override
          ? `invalid branch name "${rendered}" (from template "${override}"): ${v.reason}`
          : `invalid branch name "${override}": ${v.reason}`;
        return { error: detail };
      }
      desired = rendered;
    } else {
      const config = (await projects.get(branchScopeDir))?.branchConfig ?? DEFAULT_BRANCH_CONFIG;
      desired = renderBranchTemplate(branchPattern(config, taskType), ctx);
      // Defensive: a hand-edited/corrupt config shouldn't hard-fail task
      // creation — fall back to the legacy scheme if it produced an illegal name.
      if (!validateBranchName(desired).ok) desired = branchName({ id, title: input.title });
    }
    // Multi-repository tasks resolve uniqueness per repository in the loop
    // below (each root's own refs differ); resolving it once here against the
    // anchor repo would append `-N` for a name only that repo has, then the
    // second `ensureUniqueBranch` would drift further. The desired name is
    // still the caller's override (or the anchor project's nomenclature).
    if (multiRepo) {
      plannedBranch = desired;
    } else {
      // Fold EVERY pin from the other rows, exactly like
      // `prepareTaskWorkdir`'s single-repository path does. Reading only
      // `t.branch` missed a not-yet-started multi task's `repositories[].branch`
      // pins: a multi task created first could hold this name with no git ref
      // yet, so this single task pinned the same branch and later attached to
      // (or collided with) that task's commits. The map is flattened rather
      // than looked up by workdir so a task that selected a sibling
      // subdirectory of the same repo still counts — the pre-#291 behavior
      // (a global set of every task's branch) is preserved. No `resolveRoot`:
      // every value is folded into one set, so the git-root keys are unused
      // and resolving them would spawn a `git rev-parse` per pinned path on
      // every single-repository create.
      const taken = new Set<string>();
      for (const set of (await branchesPinnedByOtherTasks(id, await tasks.list())).values()) {
        for (const b of set) taken.add(b);
      }
      plannedBranch = await ensureUniqueBranch(workdirRoot, desired, taken);
    }
  }

  // A multi-repository task's `workdir`/`worktreePath` are the per-task
  // workspace root (`<WORKTREES_DIR>/<task-id>`) — the one cwd every agent,
  // terminal and `@` expansion uses. Single-repository tasks are unchanged.
  if (multiRepo) {
    workdir = join(WORKTREES_DIR, id);
    // Every repository attempts the same shared name. Each one is resolved
    // through `ensureUniqueBranch` against its OWN root, so a name that still
    // exists there as a ref — e.g. the branch an archived task left behind —
    // gets the per-repository `-N` fallback instead of silently re-attaching
    // the new task to that old work. `taken` covers names another
    // not-yet-started task has pinned but not materialized (no ref yet).
    const roots = new Map(
      repositories.map((r) => [r.path, resolvedSet && resolvedSet.ok ? (resolvedSet.repositoriesRoots.get(r.path) ?? r.path) : r.path]),
    );
    const desired = plannedBranch ?? branchName({ id, title: input.title });
    const taken = await branchesPinnedByOtherTasks(id, await tasks.list(), { resolveRoot: repoRoot });
    // Bounded like the worktree engine's own per-repository fan-out: each
    // `ensureUniqueBranch` spawns git, and N repositories must not start N
    // at once.
    await forEachBounded(repositories, MULTI_REPO_CONCURRENCY, async (r) => {
      const root = roots.get(r.path) ?? r.path;
      const pinned = pinnedBranchesFor(taken, [r.path, root]);
      r.branch = await ensureUniqueBranch(root, desired, pinned);
    });
  }

  // Issue provenance (docs/plans/new-task-from-git-issue.md): validated once,
  // at create time only — `issueUrl` is never patchable afterward (kept out
  // of the PATCH allow-list in server.ts). A bad or wrong-repo URL rejects
  // the whole create, since "View issue" and the PR-body "Closes #N" prefill
  // both trust this field being correct. The stored value is the
  // `normalizeIssueUrl` form (lowercased host, no query/hash/slug tail), not
  // the raw string the caller sent — so the durable field is always
  // canonical and directly comparable via `normalizeIssueUrl`/`sameIssueUrl`
  // elsewhere, regardless of which slug/query the user happened to paste.
  let validatedIssueUrl: string | null = null;
  let issueRepoPath: string | null = null;
  let parsedIssue: ReturnType<typeof parseIssueUrl> = null;
  const rawIssueUrl = input.issueUrl?.trim() || "";
  if (rawIssueUrl) {
    parsedIssue = parseIssueUrl(rawIssueUrl);
    if (!parsedIssue) return { error: "issueUrl is not a recognized issue URL" };
    if (multiRepo) {
      // Match the issue against EVERY selected repository; only the matching
      // one's PR gets `Closes #N`. No match fails the create (View issue and
      // the PR-body prefill both trust this).
      for (const repo of repositories) {
        const info = await providerRepoForDir(repo.path);
        const sameRepo = info != null
          && info.provider === parsedIssue.provider
          && `${info.owner}/${info.name}`.toLowerCase() === `${parsedIssue.owner}/${parsedIssue.repo}`.toLowerCase();
        if (sameRepo) {
          issueRepoPath = repo.path;
          break;
        }
      }
      if (!issueRepoPath) {
        return {
          error: `issue URL points at ${parsedIssue.owner}/${parsedIssue.repo}, but none of the selected repositories has a matching remote`,
        };
      }
    } else {
      const repoInfo = await providerRepoForDir(workdir);
      if (!repoInfo) return { error: `${workdir} has no ${parsedIssue.provider} remote for that issue` };
      const sameRepo = repoInfo.provider === parsedIssue.provider
        && `${repoInfo.owner}/${repoInfo.name}`.toLowerCase() === `${parsedIssue.owner}/${parsedIssue.repo}`.toLowerCase();
      if (!sameRepo) {
        return {
          error: `issue URL points at ${parsedIssue.owner}/${parsedIssue.repo}, but the project's remote is ${repoInfo.owner}/${repoInfo.name}`,
        };
      }
    }
    validatedIssueUrl = normalizeIssueUrl(rawIssueUrl);
  }

  // Point-in-time capture of the bound profile (null when none). Taken here,
  // right before insert, using the SAME `harness` this create already
  // resolved above — never a second lookup — so the snapshot's
  // `harnessKind`/`harnessLabel` can't drift from what the task row itself
  // just got assigned.
  const agentProfileSnapshot: AgentProfileSnapshot | null = profile
    ? snapshotFromProfile(profile, { kind: harness.kind, label: harness.label }, now)
    : null;

  const task = await tasks.insert({
    id,
    title: input.title,
    prompt: input.prompt,
    column: input.column ?? "backlog",
    agent: agentId,
    workdir,
    isolation,
    taskType,
    // A multi-repository task has no primary branch/baseRef: `repositories[]`
    // is the source of truth and the scalars mirror the workspace only.
    branch: multiRepo ? null : plannedBranch,
    branchSource: multiRepo ? "created" : branchSource,
    worktreePath: null,
    baseRef: multiRepo ? null : baseRef,
    baseBranch: multiRepo ? null : baseBranch,
    // No PR exists for a brand-new task; `prs` is appended server-side by pull-create.
    prUrl: null,
    prs: [],
    issueUrl: validatedIssueUrl,
    issueRepoPath: multiRepo ? issueRepoPath : null,
    repositories: multiRepo ? repositories : [],
    // Create time is the one place "multi" is a count (2+ repositories kept
    // after dedupe); from here on the row's stored set decides (`toTask`).
    multiRepo,
    mode: defaultsProfile ? defaultsProfile.mode : (input.mode ?? null),
    model,
    effort,
    speed: defaultsProfile ? defaultsProfile.speed : isSpeed(input.speed) ? input.speed : "off",
    maxMode: defaultsProfile ? defaultsProfile.maxMode : input.maxMode === true,
    // D-4: a bound profile's (or a pipeline start step's) value, else a
    // valid body value (the route already 400s junk), else "shared".
    opencodeServer: defaultsProfile
      ? (defaultsProfile.opencodeServer ?? "shared")
      : input.opencodeServer !== undefined && OPENCODE_SERVER_MODES.includes(input.opencodeServer)
        ? input.opencodeServer
        : "shared",
    agentProfileId: profile?.id ?? null,
    agentProfile: agentProfileSnapshot,
    // Pipeline binding (D1): only the parent row carries `pipelineId` (set
    // above once, validated) — a brand-new task is never itself a hidden
    // step (`pipelineParentId`/`pipelineStepId` are only ever set by the
    // runner's own `launchStep`, never by `createTask`). `pipelineRun`
    // starts idle (`snapshot: null`) until the first Run.
    pipelineId: pipeline?.id ?? null,
    pipelineRun: pipeline ? initialPipelineRunState(pipeline) : null,
    pipelineParentId: null,
    pipelineStepId: null,
    references: input.references ?? [],
    // Brand-new tasks start with an empty backlog; drafts are added later from
    // the run panel.
    backlog: [],
    // Composer draft starts empty; autosaved from the run panel thereafter.
    draft: null,
    // Brand-new tasks have no detected Cursor/claude plans yet — populated
    // later by `attachDoneHandler` (cursor) or the chunk handler (claude).
    plans: [],
    // Brand-new tasks have no todo-family tool activity yet — populated
    // later by the chunk handler's `maybeUpdateTodoProgress`.
    todoProgress: null,
    runId: null,
    // Derived at fetch time via SQL EXISTS — supply `false` here so the
    // `Task` shape is complete; `tasks.insert` re-fetches and the real
    // value flows back to the caller.
    hasOpenableRun: false,
    // Derived from the in-memory interactions Maps in `interactions.ts`; a
    // brand-new task has no pending interactions, so 0 is the correct seed.
    pendingInteractionCount: 0,
    // Derived from the in-memory terminal manager in `terminals.ts`; a
    // brand-new task has no open terminals, so 0 is the correct seed.
    openTerminalCount: 0,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
  });

  // Write the full thread snapshot (issue body + every fetched comment) to
  // its own per-task directory and reference it, so the agent can read the
  // complete thread regardless of the prompt's inline cap. Best-effort: the
  // prompt already carries an inline excerpt, so a write failure shouldn't
  // fail task creation — just log and hand back the task as-is.
  if (validatedIssueUrl && parsedIssue && input.issueSnapshot) {
    try {
      const snapshotDir = join(dataDir, "issue-threads", task.id);
      mkdirSync(snapshotDir, { recursive: true });
      const snapshotPath = join(snapshotDir, ISSUE_SNAPSHOT_FILENAME(parsedIssue.number));
      writeFileSync(snapshotPath, input.issueSnapshot);
      if (!task.references.some((r) => r.path === snapshotPath)) {
        const updated = await tasks.update(task.id, {
          references: [...task.references, { path: snapshotPath, isDirectory: false }],
        });
        if (updated) return { task: updated };
      }
    } catch (e) {
      console.warn(`[agetor] failed to write issue thread snapshot for task ${task.id}:`, e);
    }
  }

  return { task };
}

/**
 * Shared teardown job for archiving a task — tmux/codex session kill, then
 * open terminal tabs, then `detachWorktree` — in that exact order, because a
 * live shell cwd'd inside the worktree would block `git worktree remove`.
 * Both `archiveTask` (the fresh-archive path AND the already-archived
 * re-enqueue path below) and the boot-time `sweepArchivedTeardowns` route
 * through this one function so the three call sites can never drift apart.
 *
 * The harness kind is resolved synchronously here, before the job closure is
 * built and handed to `enqueueTeardown` — same as the original inline code,
 * just no longer duplicated at each call site.
 *
 * `enqueueTeardown` deliberately swallows job errors to keep its per-workdir
 * FIFO chain alive for every other task queued behind this one (see its doc
 * comment) — so it can't just return the `detachWorktree` result. Instead the
 * result is captured in a closure variable (`result`, exposed via the
 * returned getter) that a caller reads AFTER awaiting `promise`. This is the
 * same idiom `deleteOrphanWorktree` already uses to get a real outcome out of
 * a swallowed job.
 */
function enqueueArchiveTeardown(
  task: Task,
  opts?: { force?: boolean },
): { promise: Promise<void>; result: () => WorktreeTeardownResult | undefined } {
  let result: WorktreeTeardownResult | undefined;
  // Enqueued synchronously, so `isTaskTearingDown` holds from the call on;
  // the harness of the enqueue-time row is resolved when the job runs.
  const promise = enqueueTeardownMany(task.id, teardownKeysForTask(task), async () => {
    const kind = (await resolveHarness(task.agent))?.kind;
    // `enqueueTeardown` only guarantees this job runs after everything already
    // queued for `task.workdir` — it can sit behind other jobs for seconds,
    // and `task` was captured at ENQUEUE time by every call site (fresh
    // archive, already-archived re-enqueue, boot sweep). The
    // `pendingTeardown(taskId)` discipline elsewhere only protects
    // materialize-AFTER-teardown; it does nothing about the opposite
    // interleaving: `sendInput`/`startTask` clear `archivedAt` and start
    // `prepareWorkdir`'s multi-second `git worktree add` BEFORE a fresh
    // `archiveTask` call (e.g. the Worktrees page's delete button) can see the
    // half-built directory and enqueue a teardown job right behind it. By the
    // time that job reaches the front of the queue, the task has moved on —
    // tearing down with the stale `task` snapshot would rip out a worktree the
    // agent is (or is about to be) running in. So re-read the row here, at job
    // execution time, and bail if it moved: gone entirely, un-archived
    // (`archivedAt == null` — both `sendInput` and `startTask` clear it
    // *before* calling `prepareWorkdir`, so this check is the same signal that
    // closes the window), or a run has since started. A bail is reported as
    // `"failed"` (not `"no-worktree"`/`"already-absent"`, which the client
    // reads as silent success) because the directory is still there — the
    // caller should retry, not assume it's clean.
    //
    // The live-run check keys on `cancelled`, NOT on `active.has(runId)`:
    // `archiveTask({ stopRun: true })` — what the Worktrees page's delete
    // button always sends — stops the run via `stopActiveHandle`, which
    // flags the handle `cancelled` and kills it, but the `active.delete`
    // only happens later in the async exit handler. A bare `active.has`
    // would therefore see the run we ourselves just stopped, bail, and
    // report a bogus failure for every delete of a *running* worktree. A
    // handle that's present and NOT cancelled is the real signal: a run
    // that started after we enqueued, which we must not tear down under.
    const cur = await tasks.get(task.id);
    const liveHandle = cur?.runId ? active.get(cur.runId) : undefined;
    if (!cur || cur.archivedAt == null || (liveHandle && !liveHandle.cancelled)) {
      result = { removed: false, reason: "failed" };
      return;
    }
    // Terminals → sessions → worktree. Terminal tabs hold only PTYs rooted
    // in the worktree dir, not a tmux session, so they can die independently
    // of (and, under the scheduler, sooner than) the drop*Session awaits
    // below — killing them first is what keeps `killTerminalsForTask`'s own
    // completion honest relative to the drop*Session ordering guarantee the
    // next paragraph documents, and both must still land before the
    // worktree is detached/removed.
    await killTerminalsForTask(cur.id);
    // Same contract as deleteTask: dropSession is non-throwing (it
    // best-efforts tmux teardown internally). Don't wrap — a silent catch
    // would hide a regression in claude-tmux from the next reviewer. Awaited
    // (wave 1 made every drop* async) so the session kill genuinely completes
    // BEFORE detachWorktree below — ordering rule from
    // docs/plans/fix-archive-teardown-queue.md, still load-bearing now that
    // "complete" means "the awaited promise settled" rather than "the
    // synchronous call returned".
    cancelPostTurnHibernate(cur.id);
    if (kind === "claude-code") await dropSession(cur.id);
    else if (kind === "codex") await dropCodexSession(cur.id);
    else if (kind === "cursor") await dropCursorSession(cur.id);
    else if (kind === "gemini") await dropGeminiSession(cur.id);
    else if (kind === "antigravity") await dropAntigravitySession(cur.id);
    else if (kind === "opencode") await dropOpencodeTask(cur.id, "the task was archived"); // graceful C-c, then kill (D-10)
    else if (kind === "copilot") await dropCopilotSession(cur.id);
    else if (kind === "fx") dropFxSession(cur.id); // fx has no tmux session — stays sync
    // After the session is gone: nothing is left to read the step's token files.
    if (cur.pipelineStepId) await releasePipelineMcp(cur.id);
    // Pipeline step rows share the parent's worktree (D2, docs/plans/pipelines.md)
    // — a step's own archive teardown must never detach it out from under
    // the parent (or any sibling step still using it). The parent's own
    // teardown (this same function, called for the parent row) removes the
    // worktree exactly as before; only a step row's call skips the detach.
    // Archive is the last moment the live checkout can be read — once the
    // directory is detached git can't tell which branch it was on. Record it
    // (D6) so unarchive re-attaches onto the same branch and a later delete
    // of the archived task can still name it. An unreadable checkout leaves
    // the previously recorded value in place.
    if (!cur.pipelineParentId && cur.isolation === "worktree") {
      const repos = cur.repositories ?? [];
      if (isMultiRepoTask(cur)) {
        // Multi-repository (issue #291): record every repo's live checkout
        // before any detach, so unarchive re-attaches onto the same branches.
        for (const repo of repos) {
          if (!repo.worktreePath || !existsSync(repo.worktreePath)) continue;
          const live = await readCheckoutBranch(repo.worktreePath);
          if (live.ok) await tasks.setRepositoryCheckout(cur.id, repo.name, live.branch);
        }
      } else if (cur.worktreePath && existsSync(cur.worktreePath)) {
        const live = await readCheckoutBranch(cur.worktreePath);
        if (live.ok) await tasks.setCheckoutBranch(cur.id, live.branch);
      }
    }
    result = cur.pipelineParentId
      ? { removed: false, reason: "no-worktree" }
      : await detachWorktree(cur, { force: opts?.force });
  });
  return { promise, result: () => result };
}

/**
 * Archive a finished task: stamp `archivedAt`, kill its claude tmux session
 * AND any open terminal tabs (both best-effort) so no background shell outlives
 * the user's interest in the task — once archived the card is hidden, so the
 * user can no longer reach those shells to close them — then **detach** the
 * worktree from disk (`detachWorktree`): the checkout is removed to reclaim
 * space, but the branch, every commit, the run/run_events history, and
 * claude's external JSONL transcript all survive untouched. Sending a
 * follow-up message or unarchiving later rematerializes the worktree at the
 * same deterministic path (`prepareWorkdir`'s re-attach path) and resumes the
 * conversation right where it left off.
 *
 * Only allowed when the task is in the `done` column — archive is the
 * terminal step of the explicit review → done → archive flow. Pass
 * `{ force: true }` to bypass ONLY that column gate (e.g. the Worktrees page's
 * delete action, which archives a stale worktree's task regardless of where
 * it sits on the board) — the active-run rejection, `archivedAt` stamping,
 * and deferred teardown below are unchanged either way.
 *
 * Pass `{ stopRun: true }` to archive a task with an in-flight (or
 * held-by-background-agents) run anyway: the run is stopped exactly the way
 * the Stop button stops it (`stopActiveHandle`/`stopHeldTask`, shared with
 * `cancelRun`) before the normal archive path below proceeds. Without it,
 * the active-run guard stays in place as a backstop.
 *
 * Every archive that is allowed to proceed also clears pending interactions,
 * including when no run is active. A Cursor question rebuilt after a restart
 * has no live child; leaving that card up lets Submit un-archive the task
 * and start a turn. The card is resolved as cancelled and the stored
 * `cursor_asks` outcome is `cancelled`. A refused archive (still running,
 * not in Done, or a pipeline step) leaves the card in place. The clear runs
 * before the already-archived return and before any later await, so a submit
 * during cascade or teardown cannot race it.
 *
 * Archive always removes the worktree. When a checkout holds uncommitted
 * changes (or its status can't be read), the archive is refused before
 * anything changes, with `code: "uncommitted-changes"` and the affected
 * repositories (`ArchiveUncommittedChanges`), so every client asks the user
 * first. Pass `{ forceWorktree: true }` once they have confirmed: the detach
 * then discards those changes (threaded straight through to
 * `detachWorktree`'s `force` option), a destructive, unrecoverable discard of
 * anything not committed. Committed work survives on the kept branch.
 *
 * Pass `{ awaitTeardown: true }` to block until the deferred teardown above
 * has actually run and get its real `WorktreeTeardownResult` back as
 * `teardown` — the Worktrees page's delete action needs to know the
 * directory is truly gone before it refreshes the list, unlike the kanban
 * archive button, which stays fire-and-forget by leaving this unset.
 */
/**
 * A task that is archived or deleted loses its tmux session, so a phone attached to it is detached first (the client dies, the banner on
 * the Mac clears, the detach is audited). Best effort: nothing here may stop an archive or a delete, and a core with no gateway has
 * nothing to detach.
 */
async function detachPhoneTerminalOf(taskId: string, reason: string): Promise<void> {
  try {
    const { detachPhoneTerminal } = await import("./remote/remote-status.ts");
    detachPhoneTerminal(taskId, reason);
  } catch (err) {
    console.warn(`[agetor] could not detach the phone terminal of task ${taskId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function archiveTask(
  taskId: string,
  opts?: { force?: boolean; stopRun?: boolean; forceWorktree?: boolean; awaitTeardown?: boolean; fromPipeline?: boolean },
): Promise<{ task: Task; teardown?: WorktreeTeardownResult } | { error: string } | ArchiveUncommittedChanges> {
  const task = await tasks.get(taskId);
  if (!task) return { error: "task not found" };
  // Pipeline step tasks can't be archived individually (D9, docs/plans/pipelines.md)
  // — their lifecycle belongs to the parent pipeline task. `fromPipeline` is
  // set only by `cascadePipelineArchive` (pipeline-runner.ts), which is the
  // one legitimate caller archiving a step row directly, as part of
  // archiving the whole pipeline. `server.ts`'s route already 409s a direct
  // step-archive request before ever reaching here; this is defense in
  // depth against any other internal caller making the same mistake.
  // M7: exempt an ORPHANED step (its parent row no longer exists) — there is
  // no pipeline task left to "act on instead", so refusing here would leave
  // it permanently unarchivable.
  if (task.pipelineParentId && !opts?.fromPipeline && !await isOrphanedPipelineStep(task)) {
    return { error: `${hiddenTaskNoun(task)} belongs to a pipeline — act on the pipeline task ${task.pipelineParentId} instead` };
  }
  if (task.column !== "done" && !opts?.force) {
    return { error: "only tasks in Done can be archived" };
  }
  // Defence-in-depth: column='done' should imply no live run, but column is
  // freely PATCHable (drag-to-Done on a running card is allowed today). If a
  // run is still active, refuse rather than killing tmux out from under it —
  // the exit handler would then flip the now-archived task to 'ready' and
  // leave the row in a contradictory state — UNLESS the caller explicitly
  // asked us to stop it first (`stopRun`), in which case we do exactly what
  // the Stop button does before proceeding.
  if (task.runId && active.has(task.runId) && !opts?.stopRun) {
    return { error: "task is still running — cancel the run before archiving" };
  }
  // Archive removes the worktree, so uncommitted work in it would be lost:
  // refuse until the caller confirms (`forceWorktree`). Checked before any
  // state changes, so a refusal leaves the task, its run and its cards as
  // they were. A pipeline step has no worktree of its own (it shares the
  // parent's), so its cascade archive never asks.
  if (!opts?.forceWorktree && !task.pipelineParentId && task.isolation === "worktree") {
    const uncommitted = await findUncommittedCheckouts(task);
    if (uncommitted) {
      const where = uncommitted.repositories.length > 0
        ? `uncommitted changes in ${uncommitted.repositories.join(", ")}`
        : "uncommitted changes in its worktree";
      return {
        error: `task has ${where} — archiving removes the worktree and discards them; confirm with forceWorktree`,
        code: ARCHIVE_UNCOMMITTED_CHANGES_CODE,
        repositories: uncommitted.repositories,
      };
    }
  }
  // Only now that the archive will actually happen: end the lap and any retry
  // timer. Clearing failover state before the refusal guards above used to
  // cancel a live stack retry (and drop its exhausted countdown) when an
  // archive request was rejected. Copied session files stay on disk so an
  // unarchive can still resume, and the retention sweep removes them after
  // the archived-history threshold (plan assumption 19).
  await stashSwapFollowUps(taskId);
  swapCancelRequested.delete(taskId);
  await clearFailoverState(taskId);
  // Before the run is stopped: stopping it can end the tmux session, and the phone should hear why its terminal closed (task-archived),
  // not just that the session exited.
  await detachPhoneTerminalOf(taskId, "task-archived");
  if (task.runId && active.has(task.runId)) {
    await stopActiveHandle(active.get(task.runId)!, "task archived");
  } else if (opts?.stopRun && await backgroundAgentsHoldTask(taskId)) {
    await stopHeldTask(taskId, "task archived");
  }
  // Idle archive (a restarted Cursor question, a done-column archive, a
  // repeat archive) has no live handle, so the branches above never clear
  // the card. `stopActiveHandle` / `stopHeldTask` already cancelled when
  // they ran; a second call is a no-op. Must stay synchronous and ahead of
  // the already-archived return: a surviving restart-followup submit calls
  // `sendInput`, which un-archives the task and starts a turn.
  cancelPendingForTask(taskId, "task archived");
  if (task.archivedAt != null) {
    // Already archived is normally a cheap no-op — repeat-archives (e.g. a
    // double click) shouldn't re-enqueue teardown work every time. But when
    // the worktree is STILL on disk, the previous teardown either never ran
    // (this instance crashed before the boot sweep got to it) or never
    // finished — and this is exactly the reported bug: the Worktrees page's
    // "archive & delete" action calls archive on a row that's already
    // archived, and the old bare `return { task }` here meant that row could
    // never be cleaned up. Re-enqueue instead, gated on the same
    // `worktreePath && existsSync(...)` condition `sweepArchivedTeardowns`
    // already uses at boot, so an ordinary repeat-archive with nothing left
    // to remove stays a bare return.
    if (task.worktreePath && existsSync(task.worktreePath)) {
      const { promise, result } = enqueueArchiveTeardown(task, { force: opts?.forceWorktree });
      if (opts?.awaitTeardown) {
        await promise;
        // A requested outcome should never come back silently absent — if
        // the job threw and enqueueTeardown swallowed it, `result()` is
        // still undefined here, so report it as a failed removal instead of
        // omitting `teardown` from the response.
        return { task, teardown: result() ?? { removed: false, reason: "failed" } };
      }
      void promise;
    } else if (opts?.awaitTeardown) {
      // Same "never come back silently absent" contract as the branch above,
      // for the case where there was never anything to tear down. Both
      // outcomes are successes for the client (nothing left to remove) — this
      // only stops the response from omitting `teardown` when it was asked
      // for, matching `WorktreeTeardownResult`'s documented contract.
      return {
        task,
        teardown: task.worktreePath
          ? { removed: false, reason: "already-absent" }
          : { removed: false, reason: "no-worktree" },
      };
    }
    return { task };
  }
  const updated = await tasks.update(taskId, { archivedAt: Date.now() });
  if (!updated) return { error: "task not found" };
  // An archived task's session is torn down below: nothing is tailed for it
  // any more, so nothing may adopt a continuation for it.
  registeredRunTasks.delete(taskId);
  dropPendingAssistantNote(taskId);
  pendingClaudePlanCache.delete(taskId);
  clearStalled(taskId);
  heldProbeAnswers.delete(taskId);
  heldProbeFalseAt.delete(taskId);
  // An archived step's cards are cancelled above, so drop its cached parent
  // (interactions.ts); an unarchived step re-learns it through the fallback
  // lookup, which also nudges the parent's badge.
  forgetPipelineParent(taskId);
  // Pipeline parent (D9, docs/plans/pipelines.md): archive every non-archived
  // step task first — `cascadePipelineArchive` is best-effort per step (a
  // step that fails to archive is logged, not thrown), so one stuck step
  // never blocks the parent's own archive below. No-op for an ordinary task
  // (`pipelineId` null). M7: run under this parent's `withPipelineLock` so
  // the cascade can't interleave its per-step archive calls with a live
  // settle/advance event (pipeline-runner.ts's own `runExclusive`) racing to
  // read-modify-write the same `pipelineRun` JSON blob.
  if (updated.pipelineId) {
    await withPipelineLock(updated.id, () => cascadePipelineArchive(updated.id));
  }
  // Turn queues are cheap in-memory bookkeeping (no I/O), so they're dropped
  // inline rather than folded into the deferred job.
  codexTurnQueue.delete(taskId);
  cursorTurnQueue.delete(taskId);
  geminiTurnQueue.delete(taskId);
  antigravityTurnQueue.delete(taskId);
  opencodeTurnQueue.delete(taskId);
  copilotTurnQueue.delete(taskId);
  fxTurnQueue.delete(taskId);
  // Same for a pending fx auto-resume schedule — an archived task has
  // nothing left to resume (plan §3 T2 item 8).
  await clearFxRecovery(taskId);
  // Deferred: the actual teardown (tmux kill, terminal shells, worktree
  // detach) is pushed onto this task's source-workdir teardown queue rather
  // than awaited here, so `archiveTask` can flip the DB column and return in
  // milliseconds. Archiving several tasks against the same workdir back-to-
  // back no longer blocks each POST on tmux kills (async `Bun.spawn` now,
  // but still real wall-clock latency) or `git worktree remove --force`/
  // `prune` — those still run (serialized per
  // workdir, see `enqueueTeardown`), just off the request's critical path;
  // tasks in a different workdir proceed independently. Callers that must
  // not race a deferred teardown (unarchive, start, delete, terminal open, the boot sweep)
  // await `pendingTeardown(taskId)` first. `awaitTeardown` is the opt-in
  // exception: the Worktrees page and `agetor archive` block on this specific
  // teardown to get a truthful result back.
  const { promise, result } = enqueueArchiveTeardown(updated, { force: opts?.forceWorktree });
  if (opts?.awaitTeardown) {
    await promise;
    return { task: updated, teardown: result() ?? { removed: false, reason: "failed" } };
  }
  void promise;
  return { task: updated };
}

/**
 * Record each materialized repository's last-seen checkout through the
 * dedicated compare-then-write setter. Used after `setRepositories`, which
 * intentionally never overwrites a stored checkout from a possibly-stale
 * snapshot (issue #291 review): the live read captured by the prepare is the
 * freshest value here. Entries without a worktree (never materialized) are
 * skipped; a `null` checkout is a real detached-HEAD reading and is recorded.
 * `unknown` names the entries whose live read failed
 * (`PreparedWorkdir.unknownCheckouts`): their checkout is only the input
 * snapshot, not a reading, so the stored value is kept.
 */
export async function recordPreparedRepositoryCheckouts(
  taskId: string,
  repos: TaskRepository[],
  unknown: readonly string[] = [],
): Promise<void> {
  for (const repo of repos) {
    if (!repo.worktreePath) continue;
    if (unknown.includes(repo.name)) continue;
    await tasks.setRepositoryCheckout(taskId, repo.name, repo.checkoutBranch ?? null);
  }
}

/**
 * After a `prepareWorkdir` outside a run start (unarchive, `sendInput`'s
 * missing-worktree branch, a terminal open) record the branch the worktree is
 * on, and surface `prepareWorkdir`'s `warning` — a re-attach couldn't bring
 * the worktree back exactly as recorded (recorded checkout missing or
 * unattachable, task branch recreated from base) — as a status line on the
 * task's latest run (console only when the task has never run). Only a
 * re-attach sets `warning`, and later prepares take the reuse path, so this
 * is the one chance to say it.
 */
export async function noteRestoredCheckout(taskId: string, prepared: PreparedWorkdir): Promise<void> {
  if (prepared.repositories) {
    // Persist the re-materialized per-repo paths/branches/checkouts, in one
    // transaction (op `orchestrator.recordRepositories`). `setRepositories`
    // deliberately keeps a stored checkout (a concurrent settle/archive write
    // must win over this older snapshot); a live read from THIS prepare is the
    // freshest value at this point, so it is recorded via the dedicated
    // compare-then-write setter.
    await op("orchestrator.recordRepositories", [taskId, prepared.repositories, [...(prepared.unknownCheckouts ?? [])]]);
  } else {
    const checkout = recordableCheckout(prepared);
    if (checkout !== undefined) await tasks.setCheckoutBranch(taskId, checkout);
  }
  if (!prepared.warning) return;
  const latest = (await runs.listForTask(taskId))[0];
  if (latest) await appendRunStatusLine(taskId, latest.id, prepared.warning);
  else console.warn(`[agetor] task ${taskId}: ${prepared.warning}`);
}

/**
 * Whether a task's working directory needs re-materializing. A
 * single-repository task needs it when its recorded worktree is missing. A
 * multi-repository task needs it when any repository's checkout is missing
 * or was never materialized, but only once the task has materialized at
 * least one: like a single-repository task with no recorded worktree, a
 * multi task that never started has nothing to restore, and unarchiving it
 * must not create its worktrees and branches.
 */
function workdirNeedsRestore(task: Task): boolean {
  const repos = task.repositories ?? [];
  if (isMultiRepoTask(task)) {
    if (repositoriesNeverMaterialized(task)) return false;
    return repos.some((r) => !r.worktreePath || !existsSync(r.worktreePath));
  }
  return Boolean(task.worktreePath && !existsSync(task.worktreePath));
}

/** A multi-repository task none of whose repositories was ever checked out
 *  (no entry has a recorded worktree path). */
function repositoriesNeverMaterialized(task: Task): boolean {
  const repos = task.repositories ?? [];
  return isMultiRepoTask(task) && repos.every((r) => !r.worktreePath);
}

/**
 * Reverse of `archiveTask`: clear the timestamp and, best-effort, restore the
 * worktree if `archiveTask` detached it (or it's otherwise missing on disk).
 * Restore failure doesn't block the unarchive — the card comes back either
 * way; a later send/start/terminal-open retries the restore lazily.
 */
export async function unarchiveTask(taskId: string): Promise<{ task: Task } | { error: string }> {
  const task = await tasks.get(taskId);
  if (!task) return { error: "task not found" };
  if (task.archivedAt == null) return { task };
  // Wait out any teardown archiveTask deferred for this task BEFORE deciding
  // whether the worktree needs restoring. Without this, a still-in-flight
  // `detachWorktree` could delete the worktree right after the `existsSync`
  // check below decided it was still present (or right after a restore
  // recreated it), leaving the task unarchived but pointing at a directory
  // that's about to vanish out from under it.
  await pendingTeardown(taskId);
  const updated = await tasks.update(taskId, { archivedAt: null });
  if (!updated) return { error: "task not found" };
  // A pipeline run kept mutating while archived (`persist` skips the column
  // mirror, m8) — a gate reached then would leave the card on whatever column
  // it held before archiving. A pending gate forces Review now that the row
  // is live again (other statuses keep the owner's parked column).
  await restorePipelineGateColumn(taskId);
  // A step row's worktree belongs to its pipeline parent (D2) — restoring
  // it here (were a step row ever unarchived on its own, which the normal
  // UI never does) would be redundant at best and racy at worst against the
  // parent's own restore; only the parent's own worktree is materialized.
  if (!updated.pipelineParentId && workdirNeedsRestore(updated)) {
    try {
      const restored = await prepareTaskWorkdir(updated);
      if ("error" in restored) {
        console.warn(`[agetor] unarchiveTask: worktree restore failed for ${taskId}: ${restored.error}`);
      } else {
        await noteRestoredCheckout(taskId, restored);
      }
    } catch (err) {
      console.warn(`[agetor] unarchiveTask: worktree restore failed for ${taskId}:`, err);
    }
  }
  return { task: updated };
}

/** Why `removeTaskRepository` refused (the route answers `409 {error, code}`). */
export type RemoveTaskRepositoryCode =
  | "running"
  | "last-repository"
  | "dirty"
  | "not-multi"
  | "pipeline-step"
  | "detach-failed";

export type RemoveTaskRepositoryResult =
  | { task: Task }
  | { error: string; status: 404 }
  | { error: string; status: 409; code: RemoveTaskRepositoryCode };

/**
 * The refusals `removeTaskRepository` can decide from the row alone, or the
 * entry to remove. Checked once before the job is queued (a fast answer) and
 * again inside it, against the row as it stands once every earlier teardown,
 * removal and prepare has settled.
 */
async function repositoryRemovalRefusal(
  task: Task,
  name: string,
): Promise<Exclude<RemoveTaskRepositoryResult, { task: Task }> | { entry: TaskRepository }> {
  if (task.pipelineParentId) {
    return {
      status: 409,
      code: "pipeline-step",
      error: `${hiddenTaskNoun(task)} shares its pipeline's checkouts — remove the repository on the pipeline task`,
    };
  }
  if (!isMultiRepoTask(task)) {
    return { status: 409, code: "not-multi", error: "task is not a multi-repository task" };
  }
  const repos = task.repositories ?? [];
  const entry = repos.find((r) => r.name === name);
  if (!entry) return { status: 404, error: `unknown repository "${name}"` };
  let stepRunning = false;
  if (task.pipelineId != null) {
    if (task.pipelineRun?.status === "running") {
      stepRunning = true;
    } else {
      // A pipeline's own steps: a handful of rows, one liveness read each.
      for (const step of await tasks.stepsForParent(task.id)) {
        if (step.column === "running" || await isTaskRunLive(step.id)) {
          stepRunning = true;
          break;
        }
      }
    }
  }
  if (task.column === "running" || await isTaskRunLive(task.id) || stepRunning) {
    return {
      status: 409,
      code: "running",
      error: stepRunning
        ? "a pipeline step is running — wait for it to finish, or stop it, before removing a repository"
        : "task is running — wait for the run to finish, or stop it, before removing a repository",
    };
  }
  if (repos.length <= 1) {
    return {
      status: 409,
      code: "last-repository",
      error: `"${name}" is the task's only repository — a task needs at least one`,
    };
  }
  return { entry };
}

/**
 * Remove one repository from a multi-repository task
 * (docs/architecture/multi-repo-tasks.md) — the way out when a repository's
 * source was deleted and every follow-up's restore failed on it. A task stays
 * multi even when one repository is left (`multiRepo` is the stored set).
 *
 * Refuses (409) a pipeline step (`pipeline-step`, steps share the parent's
 * checkouts), a single-repository task (`not-multi`), a task with a live or
 * starting run or a pipeline parent with a running step (`running`), the
 * task's last repository (`last-repository`), and a checkout with uncommitted
 * changes (`dirty`). An unknown task or repository name is a 404.
 *
 * The checkout is detached through the archive machinery's owned-path checks
 * when it exists, is clean and its source repository is still there; the
 * branch is never deleted. A missing checkout or source repository just drops
 * the entry. Then the remaining set is written (`tasks.setRepositories`, a
 * server-managed targeted write, also onto every step row of a pipeline
 * parent), `issueRepoPath` is cleared when it named the removed repository,
 * and one status line goes on the task's event stream. Works on an archived
 * task too.
 *
 * Serialized through `enqueueRepositoryRemoval` (behind any queued
 * teardown on the task's repositories, and awaited by `pendingTeardown`, so a
 * start/follow-up/unarchive/terminal open reads the new set) and the task's
 * prepare lock (so no prepare is mid-flight on the checkout being removed).
 */
export async function removeTaskRepository(taskId: string, name: string): Promise<RemoveTaskRepositoryResult> {
  const initial = await tasks.get(taskId);
  if (!initial) return { status: 404, error: "task not found" };
  const early = await repositoryRemovalRefusal(initial, name);
  if (!("entry" in early)) return early;
  return enqueueRepositoryRemoval(taskId, teardownKeysForTask(initial), () =>
    withTaskPrepareLock(taskId, () => removeTaskRepositoryNow(taskId, name)),
  );
}

async function removeTaskRepositoryNow(taskId: string, name: string): Promise<RemoveTaskRepositoryResult> {
  const task = await tasks.get(taskId);
  if (!task) return { status: 404, error: "task not found" };
  const checked = await repositoryRemovalRefusal(task, name);
  if (!("entry" in checked)) return checked;
  const { entry } = checked;

  const detached = await detachRepositoryForRemoval(task, entry);
  if (detached.kind === "dirty") {
    return {
      status: 409,
      code: "dirty",
      error: `repository "${name}" has uncommitted changes (or its status couldn't be read) in ${detached.worktreePath} — commit or discard them, then remove it`,
    };
  }
  if (detached.kind === "failed") {
    return {
      status: 409,
      code: "detach-failed",
      error: `couldn't remove repository "${name}"'s checkout at ${detached.worktreePath} — nothing was changed`,
    };
  }
  // The detach awaited git; a start can't have begun meanwhile (it waits on
  // this job through `pendingTeardown`). One transaction (op
  // `orchestrator.removeRepository`) reads the row fresh and writes the
  // remaining set, clears `issueRepoPath` when it named this repository, and
  // does the same on every step row of a pipeline parent: step rows copy the
  // parent's set (D2/M6) and check every entry's checkout before they launch,
  // so a resumed or returned step doesn't refuse over a checkout that is gone
  // on purpose.
  await op("orchestrator.removeRepository", [taskId, name, entry.path]);

  const line = entry.branch
    ? `removed repository ${name} from this task (branch ${entry.branch} kept)`
    : `removed repository ${name} from this task`;
  await noteRepositoryRemoved(task, line);
  const updated = await tasks.get(taskId);
  return updated ? { task: updated } : { status: 404, error: "task not found" };
}

/** Put the removal's status line on the task's latest run — for a pipeline
 *  parent (no runs of its own), its latest step's — or the console when
 *  nothing has run yet (there is no event stream to write it to). */
async function noteRepositoryRemoved(task: Task, line: string): Promise<void> {
  let latest: { taskId: string; runId: string; startedAt: number } | null = null;
  const own = (await runs.listForTask(task.id))[0];
  if (own) latest = { taskId: task.id, runId: own.id, startedAt: own.startedAt };
  if (!latest && task.pipelineId != null) {
    for (const step of await tasks.stepsForParent(task.id)) {
      const run = (await runs.listForTask(step.id))[0];
      if (run && (!latest || run.startedAt > latest.startedAt)) {
        latest = { taskId: step.id, runId: run.id, startedAt: run.startedAt };
      }
    }
  }
  if (latest) await appendRunStatusLine(latest.taskId, latest.runId, line);
  else console.log(`[agetor] task ${task.id}: ${line}`);
}

/** One repository's branch-teardown plan (issue #291). */
async function planOneRepoTeardown(
  task: Task,
  sourcePath: string,
  worktreePath: string | null,
  taskBranch: string | null,
  branchSource: Task["branchSource"],
  lastSeenCheckout: string | null,
  /** The full row list, fetched once per preview — not one `tasks.list()` per
   *  repository. */
  allTasks: Task[],
  /** Per-preview memoized `repoRoot`, so one delete confirm against a
   *  multi-repository task doesn't spawn a `git rev-parse` per (repo, other
   *  task) pair (and never repeats a failed lookup). */
  rootOf: (dir: string) => Promise<string | null>,
  /** Per-preview memoized default-branch lookup (keyed by root) — one git
   *  resolution per repository instead of one per repository per plan pass. */
  defaultBranchOf: (root: string) => Promise<string | null>,
): Promise<Omit<RepoTeardownPlan, "name" | "path">> {
  // A repository that was never materialized (create pinned its branch, but
  // the task was archived/deleted before it started) has no checkout to
  // remove, and `removeWorktree` skips it. Planning a branch here anyway made
  // the delete confirm and `agetor rm` promise a removal the delete does not
  // perform — keep the entry (the UI still lists the repository) with an
  // empty plan so preview and delete agree.
  if (!worktreePath) {
    return { branches: [], liveBranch: null, taskBranch, source: "none", excluded: [] };
  }
  let liveBranch: string | null = null;
  let liveKnown = false;
  if (existsSync(worktreePath)) {
    const live = await readCheckoutBranch(worktreePath);
    if (live.ok) {
      liveBranch = live.branch;
      liveKnown = true;
    }
  }
  const root = await rootOf(sourcePath);
  const defaultBranch = root ? await defaultBranchOf(root) : null;
  const heldByOthers = await branchesHeldByOtherTasks(task.id, sourcePath, root, allTasks, rootOf);
  const plan = planTeardownBranches({
    taskBranch,
    branchSource,
    liveBranch,
    lastSeen: liveKnown ? null : lastSeenCheckout,
    defaultBranch,
    heldByOthers,
  });
  return { ...plan, liveBranch, taskBranch };
}

/**
 * Every branch another task holds in the repository at `sourcePath` (git root
 * `root`), so a teardown never deletes it. A single-repository row holds its
 * `branch` and last-seen `checkoutBranch` when its `workdir` is in this
 * repository. A multi-repository row holds the `branch` and `checkoutBranch`
 * of each `repositories[]` entry in this repository, and only those: a
 * sharing task's entries in OTHER repositories must not shield this
 * repository's branch just because they use the same name. Archived rows
 * count; pipeline step rows don't (they mirror their parent's names and would
 * otherwise shadow the parent's own delete).
 *
 * A multi row's `workdir` is its workspace root, which is never a git
 * repository, so it is not resolved at all: `repoRoot` caches only
 * successes, and asking anyway spawned a failing `git rev-parse` per live
 * multi task on every delete preview.
 */
async function branchesHeldByOtherTasks(
  taskId: string,
  sourcePath: string,
  root: string | null,
  allTasks: Task[],
  rootOf: (dir: string) => Promise<string | null>,
): Promise<Set<string>> {
  const held = new Set<string>();
  for (const other of allTasks) {
    if (other.id === taskId || other.pipelineParentId) continue;
    const otherRepos = other.repositories ?? [];
    for (const r of otherRepos) {
      if (r.path !== sourcePath && (root == null || (await rootOf(r.path)) !== root)) continue;
      if (r.branch) held.add(r.branch);
      if (r.checkoutBranch) held.add(r.checkoutBranch);
    }
    if (isMultiRepoTask(other)) continue;
    const workdirInThisRepo = other.workdir === sourcePath
      || (root != null && (await rootOf(other.workdir)) === root);
    if (!workdirInThisRepo) continue;
    if (other.branch) held.add(other.branch);
    if (other.checkoutBranch) held.add(other.checkoutBranch);
  }
  return held;
}

/** Run `fn` over `items` with at most `limit` calls in flight at once. */
async function forEachBounded<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]!);
    }
  });
  await Promise.all(workers);
}

/** Memoize an async key → value lookup for one teardown-preview pass. A fresh
 *  map per call keeps the values honest (a repo's default branch can change
 *  between previews) while collapsing the per-repository-per-task repeats.
 *  Used for both `repoRoot` and the default-branch lookup, which is where the
 *  delete-preview N+1 lived. */
function memoAsync<T>(fn: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (key) => {
    let pending = cache.get(key);
    if (!pending) {
      pending = fn(key);
      cache.set(key, pending);
    }
    return pending;
  };
}

/**
 * Which branches deleting `task` would remove — the read behind
 * `GET /tasks/:id/teardown-preview` (the delete confirm and `agetor rm`) and
 * the plan `deleteTask` itself executes, so the two always agree.
 *
 * Drift is tolerated (D3/D5): besides `task.branch`, delete also removes the
 * branch the worktree is actually on when that is a different named branch —
 * read live from the worktree while it still exists, else the recorded
 * `checkoutBranch` (an archived task's detached worktree). `planTeardownBranches`
 * drops the repo's default branch, a PR-head task's own branch, and any branch
 * another task in the same repo holds as its `branch` or last-seen checkout
 * (archived rows included; pipeline step rows excluded — they mirror their
 * parent's names and would otherwise shadow the parent's own delete). A task
 * with no worktree to remove (never materialized, isolation "none", or a
 * pipeline step whose worktree is the parent's) deletes nothing. Read-only.
 */
export async function teardownBranchesForTask(task: Task): Promise<TaskTeardownPreview> {
  const repos = task.repositories ?? [];
  if (isMultiRepoTask(task) && repos.length > 0 && task.isolation === "worktree" && !task.pipelineParentId) {
    const plans: RepoTeardownPlan[] = [];
    const allTasks = await tasks.list();
    const rootOf = memoAsync(repoRoot);
    const defaultBranchOf = memoAsync(resolveDefaultBranchName);
    for (const repo of repos) {
      // A repository whose source is gone plans nothing: delete leaves its
      // checkout alone (git can't vouch for it) and no branch can be removed.
      if (!(await rootOf(repo.path))) {
        plans.push({
          name: repo.name,
          path: repo.path,
          branches: [],
          liveBranch: null,
          taskBranch: repo.branch,
          source: "none",
          excluded: [],
        });
        continue;
      }
      const plan = await planOneRepoTeardown(
        task,
        repo.path,
        repo.worktreePath,
        repo.branch,
        repo.branchSource,
        repo.checkoutBranch,
        allTasks,
        rootOf,
        defaultBranchOf,
      );
      plans.push({ name: repo.name, path: repo.path, ...plan });
    }
    const first = plans[0];
    return {
      branches: [...new Set(plans.flatMap((p) => p.branches))],
      liveBranch: first?.liveBranch ?? null,
      // A multi-repository task has no single task branch; per-repo names are
      // in `repositories`.
      taskBranch: null,
      source: first?.source ?? "none",
      excluded: plans.flatMap((p) => p.excluded),
      repositories: plans,
    };
  }
  const taskBranch = task.branch ?? null;
  if (task.isolation !== "worktree" || !task.worktreePath || task.pipelineParentId) {
    return { branches: [], liveBranch: null, taskBranch, source: "none", excluded: [] };
  }
  // A successful read of a detached HEAD (`{ok: true, branch: null}`) is a
  // KNOWN state — the worktree is on no named branch — so the recorded
  // last-seen checkout must not stand in for it (D5: the recorded value is
  // used only when the live branch can't be read).
  let liveBranch: string | null = null;
  let liveKnown = false;
  if (existsSync(task.worktreePath)) {
    const live = await readCheckoutBranch(task.worktreePath);
    if (live.ok) {
      liveBranch = live.branch;
      liveKnown = true;
    }
  }
  const root = await repoRoot(task.workdir);
  const defaultBranch = root ? await resolveDefaultBranchName(root) : null;
  // The same walk the multi-repository path uses: an archived multi task in
  // this repository holds its entries' branches here too.
  const heldByOthers = await branchesHeldByOtherTasks(task.id, task.workdir, root, await tasks.list(), memoAsync(repoRoot));
  const plan = planTeardownBranches({
    taskBranch,
    branchSource: task.branchSource,
    liveBranch,
    lastSeen: liveKnown ? null : task.checkoutBranch ?? null,
    defaultBranch,
    heldByOthers,
  });
  return { ...plan, liveBranch, taskBranch };
}

/**
 * Delete a task and best-effort tear down its worktree. Kills any active run
 * first so we don't leave a stale process around.
 *
 * Pass `{ fromPipeline: true }` when the caller is `cascadePipelineDelete`
 * (pipeline-runner.ts) deleting a step task as part of deleting the whole
 * pipeline task — the one legitimate way a step row gets deleted directly.
 * Without it, a step task (`pipelineParentId` set) is refused: delete the
 * pipeline task instead (D9, docs/plans/pipelines.md). `server.ts`'s route
 * already 409s a direct step-delete request before ever reaching here; this
 * is defense in depth against any other internal caller making the same
 * mistake. A pipeline PARENT task (`pipelineId` set) instead cascades —
 * every step task is deleted first, best-effort, before the parent's own
 * teardown below.
 */
export async function deleteTask(taskId: string, opts?: { fromPipeline?: boolean }): Promise<void> {
  // Claim the teardown synchronously (before the first await) so a concurrent
  // terminal/start/continuation sees it while the row is read. A delete that
  // turns out to be refused (no such task, a pipeline step) gives the claim
  // back, unless another delete of the same task already held it.
  const claimedHere = !deletingTaskIds.has(taskId);
  deletingTaskIds.add(taskId);
  const refuse = (): void => {
    if (claimedHere) deletingTaskIds.delete(taskId);
  };
  let task: Task | null;
  try {
    task = await tasks.get(taskId);
  } catch (err) {
    refuse();
    throw err;
  }
  if (!task) {
    refuse();
    return;
  }
  // M7: exempt an ORPHANED step (its parent row no longer exists) — same
  // rationale as the matching exemption in `archiveTask`. A refused delete
  // never leaves the task marked as tearing down.
  if (task.pipelineParentId && !opts?.fromPipeline && !await isOrphanedPipelineStep(task).catch((err: unknown) => {
    refuse();
    throw err;
  })) {
    refuse();
    console.warn(`[agetor] refusing to delete pipeline ${hiddenTaskNoun(task)} ${taskId} directly — delete the pipeline task ${task.pipelineParentId} instead`);
    return;
  }
  // Delete ends failover. The copied provider-session files are removed at the
  // very end, immediately before `tasks.delete` (not here): every step below —
  // the pipeline cascade, the teardown, the issue snapshot removal — can throw,
  // and on a failed delete the task row survives (the parent tombstone is
  // rolled back). Removing the copies first would leave the surviving task
  // unable to resume its transferred conversation (review R8-S1).
  await stashSwapFollowUps(taskId);
  swapCancelRequested.delete(taskId);
  await clearFailoverState(taskId);
  // M-R7: `cascadePipelineDelete` tombstones the parent id FIRST (so a
  // racing launch bails) — but a throw anywhere between that tombstone and
  // the `tasks.delete` at the bottom (a step delete, a teardown, the issue
  // snapshot removal) would otherwise leave a still-existing parent row
  // permanently tombstoned: every later Run/Retry/Advance on it refused with
  // "pipeline task no longer exists" while the card sat on the board. Undo
  // the tombstone on any such throw and re-raise, so the parent stays
  // launchable and the user can simply retry the delete.
  const isPipelineParent = task.pipelineId != null;
  try {
  if (isPipelineParent) {
    // M7: run under this parent's `withPipelineLock` so the cascade can't
    // interleave its per-step delete calls with a live settle/advance event
    // (pipeline-runner.ts's own `runExclusive`) racing to read-modify-write
    // the same `pipelineRun` JSON blob.
    await withPipelineLock(taskId, () => cascadePipelineDelete(taskId));
  }
  // Before the run is killed, so the phone hears why its terminal closed (task-deleted) rather than that the session exited.
  await detachPhoneTerminalOf(taskId, "task-deleted");
  if (task.runId && active.has(task.runId)) active.get(task.runId)?.kill();
  // Resolve any pending interactions for this task so hook scripts / MCP
  // children blocked on agetor unblock immediately. Done before dropSession
  // so the curl / fetch awaiters return before tmux kills them.
  cancelPendingForTask(taskId, "task deleted");
  forgetPipelineParent(taskId);
  registeredRunTasks.delete(taskId);
  dropPendingAssistantNote(taskId);
  pendingClaudePlanCache.delete(taskId);
  clearStalled(taskId);
  heldProbeAnswers.delete(taskId);
  heldProbeFalseAt.delete(taskId);
  // Kill the task's tmux session before tearing down the worktree so we don't
  // leave an orphaned session behind. For claude it outlives individual runs;
  // for codex/cursor/gemini it only exists during an in-flight turn —
  // dropCodexSession/dropCursorSession/dropGeminiSession also clear any
  // in-memory tailer. fx has no tmux session at all (ACP/stdio) — dropFxSession
  // just clears its in-memory state. No-op when no session exists.
  const deleteKind = (await resolveHarness(task.agent))?.kind;
  codexTurnQueue.delete(taskId);
  cursorTurnQueue.delete(taskId);
  geminiTurnQueue.delete(taskId);
  antigravityTurnQueue.delete(taskId);
  opencodeTurnQueue.delete(taskId);
  copilotTurnQueue.delete(taskId);
  fxTurnQueue.delete(taskId);
  // Same for a pending fx auto-resume schedule, before the task row itself
  // goes (plan §3 T2 item 8).
  await clearFxRecovery(taskId);
  // A wake still waiting on a settling turn has nothing left to wake.
  dropDeferredOpencodeWake(taskId);
  // Routed through the same per-workdir teardown queue archiveTask uses —
  // DELETE's semantics are unchanged (still awaited before `tasks.delete`
  // below), but this serializes it behind any archive teardown already in
  // flight for another task in the SAME source workdir, so two `git worktree
  // remove`/`prune` calls against the same repo never contend on git's locks
  // at the same time. A delete against an unrelated workdir is unaffected.
  await enqueueTeardownMany(taskId, teardownKeysForTask(task), async () => {
    // Terminals → sessions → worktree. Terminal tabs hold only PTYs rooted
    // in the worktree dir, not a tmux session, so they can die independently
    // of (and sooner than) the drop*Session awaits below — kill them first,
    // then the drop*Session calls (awaited — wave 1 made every drop* async —
    // so the session kill genuinely completes, not just gets kicked off,
    // same ordering discipline as enqueueArchiveTeardown above), then remove
    // the worktree. A live shell still sitting in the worktree dir would
    // block `git worktree remove`, so both kills must land before it.
    await killTerminalsForTask(taskId);
    cancelPostTurnHibernate(taskId);
    // An agent host (T60 removes this switch): ended and confirmed before the worktree goes; its files go with the task (P18).
    if (sdkDriverEnabled()) await stopSdkTask(taskId, { withTask: true });
    if (deleteKind === "claude-code") await dropSession(taskId);
    else if (deleteKind === "codex") await dropCodexSession(taskId);
    else if (deleteKind === "cursor") await dropCursorSession(taskId);
    else if (deleteKind === "gemini") await dropGeminiSession(taskId);
    else if (deleteKind === "antigravity") await dropAntigravitySession(taskId);
    else if (deleteKind === "opencode") await dropOpencodeTask(taskId, "the task was deleted"); // graceful C-c, then kill (D-10)
    else if (deleteKind === "copilot") await dropCopilotSession(taskId);
    else if (deleteKind === "fx") dropFxSession(taskId); // fx has no tmux session — stays sync
    if (task.pipelineStepId) await releasePipelineMcp(taskId);
    // A step task's worktree is the shared parent's (D2) — never remove it
    // out from under the parent (or any sibling step) just because one step
    // row is being deleted as part of the parent's own cascade.
    // The branch plan is computed here — after the agent and every shell are
    // gone (nothing can switch the checkout any more) and before the
    // directory is removed (the last moment the live branch is readable) —
    // with the same function the delete-confirm preview used.
    // Re-read the row: a terminal open that was mid-`prepareWorkdir` when
    // the delete started may have materialized the worktree and persisted
    // its path since `task` was captured — the stale snapshot would leave
    // that directory and its branch behind.
    if (!task.pipelineParentId) {
      const cur = await tasks.get(taskId) ?? task;
      const plan = await teardownBranchesForTask(cur);
      // Multi-repository rows carry one plan per repository; pass it through
      // so a checkout that drifted onto another branch is removed too (the
      // top-level `branches` union alone can't say which repo owns which name).
      await removeWorktree(cur, { branches: plan.branches, repositories: plan.repositories });
    }
  });
  // Refs are otherwise path-only — agetor never copies anything to disk for
  // them — except the per-task issue-thread snapshot directory (written by
  // `createTask` when `issueSnapshot` is provided), which is the one thing
  // under `dataDir` this task might own. Best-effort: a task without one
  // (the common case) makes this a no-op, and a failure here shouldn't block
  // the delete itself.
  // Async (`fs.promises.rm`): a large snapshot directory must not hold the
  // main thread.
  try {
    await rm(join(dataDir, "issue-threads", taskId), { recursive: true, force: true });
  } catch (e) {
    console.warn(`[agetor] failed to remove issue thread snapshot dir for task ${taskId}:`, e);
  }
  // Only now — after every throwing step above — is the delete certain to
  // succeed. The handoff rows still exist here (they cascade with the task
  // row), so the copies can be resolved and removed, while a failed delete
  // leaves the task's conversation intact.
  try {
    await cleanupHarnessSessionCopies(taskId);
  } catch (err) {
    console.warn(`[agetor] cleaning copied sessions for deleted task ${taskId} failed:`, err);
  }
  await tasks.delete(taskId);
  } catch (err) {
    if (isPipelineParent) tombstonedPipelineParents.delete(taskId);
    throw err;
  } finally {
    deletingTaskIds.delete(taskId);
  }
}

/**
 * Clean up a worktree that a refused terminal open materialized (created or
 * re-attached) while the task was being archived or deleted. The open had
 * persisted the path before it noticed, but the archive/delete teardown may
 * already have run on a snapshot without it, so nothing else would remove
 * the directory — and for a deleted task there is no row left for the boot
 * sweep to find either.
 *
 * Queued on the task's teardown FIFO, so it runs after the archive/delete
 * teardown already queued for the same workdir and `pendingTeardown(task.id)`
 * covers it. At run time: a row that is live again (unarchived, or a delete
 * that failed) owns the worktree through its persisted path, so nothing is
 * done; an archived row gets the archive's branch-preserving detach; a deleted
 * task gets the delete's removal, branches planned exactly as delete plans
 * them. A multi-repository task passes the whole materialized entry list so
 * each repository is detached/removed in its own repo (the workspace root is
 * not itself a git checkout). Best-effort, never throws.
 */
export function discardRefusedWorktree(
  task: Task,
  prepared: { worktreePath: string; branch: string | null; repositories?: TaskRepository[] },
): Promise<void> {
  return enqueueTeardownMany(task.id, teardownKeysForTask(task), async () => {
    const cur = await tasks.get(task.id);
    if (cur && cur.archivedAt == null) return;
    // The workspace root counts as materialized whenever any nested checkout
    // was created; both detach/remove are idempotent when a child is gone.
    // Do NOT return just because the directory is already absent: a delete
    // teardown that ran before this open persisted its path may have removed
    // the directory without knowing the branch, and `removeWorktree` below is
    // what deletes that branch.
    const multi = prepared.repositories !== undefined;
    const target: Task = {
      ...(cur ?? task),
      worktreePath: prepared.worktreePath,
      branch: prepared.branch,
      ...(multi ? { repositories: prepared.repositories, multiRepo: true } : {}),
    };
    if (cur) {
      await detachWorktree(target);
      return;
    }
    const plan = await teardownBranchesForTask(target);
    // Same per-repository plan delete passes: a multi task's branch ownership
    // can't be recovered from the top-level union alone.
    await removeWorktree(target, { branches: plan.branches, repositories: plan.repositories });
  });
}

/**
 * Boot-time healing pass for teardowns that never ran: if agetor quit or
 * crashed between an `archiveTask` response landing (DB flipped, teardown
 * enqueued) and the deferred job actually executing, the in-memory queue is
 * gone on restart but the worktree is still sitting on disk. This also heals
 * the pre-existing crash-mid-archive case that could strand a worktree even
 * before teardown was deferred (a crash between the DB update and the old
 * synchronous `detachWorktree` call).
 *
 * `tasks.list()` already includes archived rows (no archived filter in its
 * query), so a plain scan is enough. Re-enqueues the identical teardown job
 * `archiveTask` would have run — session drop keyed to the task's own id,
 * `killTerminalsForTask`, `detachWorktree` — through the same per-workdir
 * queue (keyed on each task's own `workdir`), so it's serialized against
 * anything already in flight for that source repo without waiting on
 * unrelated repos' backlogs. Kills are always keyed to a specific task id
 * from this instance's own DB; this never enumerates or kills `agetor-*`
 * tmux sessions directly (the shared-socket rule reconcileOrphans documents
 * above applies here too).
 *
 * Fire-and-forget from the caller's perspective — returns the count enqueued,
 * not a promise, since it only needs to kick the jobs off.
 */
export async function sweepArchivedTeardowns(): Promise<number> {
  let enqueued = 0;
  for (const task of await tasks.list()) {
    if (task.archivedAt == null) continue;
    // A step task's `worktreePath` is a copy of its pipeline parent's — the
    // parent's own row (also archived, also swept by this same loop) is
    // what actually owns and tears it down; enqueuing a redundant no-op job
    // per step just adds queue churn.
    if (task.pipelineParentId) continue;
    const repos = task.repositories ?? [];
    const multi = isMultiRepoTask(task);
    if (multi) {
      // Also enqueue when only the (non-git) workspace root is left — a
      // previous teardown may have removed every repository worktree but
      // failed to clear agetor's `.claude` scratch from the root. The job's
      // per-repo detach is idempotent and `removeWorkspaceIfEmpty` then
      // reclaims the root. Anything else in the root (agent artifacts —
      // including anything besides agetor's own settings file inside
      // `.claude`) means the workspace is intentionally retained, so skip it
      // rather than enqueueing a no-op job every boot.
      if (!repos.some((r) => r.worktreePath && existsSync(r.worktreePath))) {
        // The scratch check reads inside the workspace root, the agent's cwd,
        // so it runs through task-dir-fs (D25, docs/architecture/security.md)
        // and is async. Enqueue once it answers; this sweep stays synchronous
        // for its boot caller, and such a job is not in the returned count.
        void workspaceHasOnlyAgetorScratch(workspacePathFor(task))
          .then(async (onlyScratchLeft) => {
            if (!onlyScratchLeft) return;
            const cur = await tasks.get(task.id);
            if (!cur || cur.archivedAt == null) return;
            if (cur.runId && active.has(cur.runId)) return;
            enqueueArchiveTeardown(cur);
          })
          .catch(() => { /* no workspace root */ });
        continue;
      }
    } else {
      if (!task.worktreePath) continue;
      if (!existsSync(task.worktreePath)) continue;
    }
    // Defensive: an archived task shouldn't have a live run (archiveTask
    // refuses to archive one), but mirror that guard here too rather than
    // risk tearing down a worktree out from under an in-flight run.
    if (task.runId && active.has(task.runId)) continue;
    // No `force` — an explicit owner decision (see the plan doc): discarding
    // uncommitted work with no human in the loop, unattended at boot, is not
    // a trade worth making. A dirty worktree just stays stuck until the user
    // forces it from the Worktrees page.
    enqueueArchiveTeardown(task);
    enqueued++;
  }
  return enqueued;
}

/**
 * Idle-session reaper (T4, `docs/plans/reduce-cpu-and-memory.md` §3.1). Kills
 * the tmux session backing a claude-code task's REPL once it's sat idle —
 * no turn in flight, nothing waiting on the user, no session activity, no
 * live tool shell under its claude process (`claude-tool-shells.ts`) — for
 * `IDLE_SESSION_REAP_MS` (30min), reclaiming the ~300–500MB "node" process
 * and every per-session timer (`disposeSessionState`, invoked via
 * `dropSession`). A follow-up sent afterward still works: `sendClaudeTurn`
 * falls back to `spawnResumedSession` (`claude --resume <id>`) whenever
 * `hasSessionState` is false, so this is invisible to the user beyond a
 * slightly slower first reply.
 *
 * Candidates come ONLY from this instance's own DB — this must never
 * enumerate-and-kill tmux sessions (the shared-socket rule documented on
 * `reconcileOrphans` above applies here identically: a blind sweep would
 * reap a sibling agetor instance's or a `bun test` run's sessions). Probing
 * a specific candidate task id we already own (`probeSessionActivity`,
 * `sessionIdleInfo`) is fine — that's a keyed lookup, not a sweep. Codex and
 * gemini are never candidates: their sessions are one-shot per turn and
 * self-dispose (`codex-tmux.ts`, `gemini-tmux.ts`), so there's nothing to
 * reap.
 *
 * Two performance properties keep a sweep from becoming a synchronous burst
 * that stalls the main process for the duration of the scan (previously: N
 * non-archived claude tasks × ~5 DB queries + a blocking tmux probe each, all
 * in one event-loop turn):
 *  - **Cheap pre-filter.** `candidateIds` is derived entirely from the rows
 *    `tasks.list()` already fetched (no per-candidate `tasks.get` yet) and
 *    excludes any task that plainly can't own a session: archived, non-claude,
 *    or — the key trim — neither holding in-memory `SessionState` nor ever
 *    having started a run (`hasSessionState(t.id) || t.runId != null`). A
 *    never-started task fails both and drops out before it costs anything
 *    more than an array filter.
 *  - **Per-candidate yield.** `await Bun.sleep(0)` at the top of every loop
 *    iteration hands control back to the event loop between candidates, so
 *    HTTP requests, SSE pushes, and session tailers keep running throughout a
 *    sweep instead of queuing up behind it. This is what makes the pre-kill
 *    re-check below load-bearing rather than defensive-only: with real
 *    yields between iterations, a message that lands mid-sweep (starts a
 *    turn, opens a pending interaction) MUST be caught by a guard re-read
 *    immediately before the kill, not just the one the loop started with.
 *
 * Every guard is re-checked against a freshly-read task row immediately
 * before the kill, not from the snapshot the loop started with. Guard work
 * itself is hoisted to avoid redundant reads: `isReapable` takes the already
 * -fetched `Task` row and calls the pure `isTaskHeldByBackgroundAgents(task)`
 * predicate directly rather than the taskId-keyed `isHeldByBackgroundAgents`
 * wrapper, which would otherwise re-fetch the same row internally.
 *
 * Called once ~30s after boot (letting boot reattach settle first) and then
 * on a `SESSION_REAP_SWEEP_MS` interval from `src/bun/index.ts` and
 * `src/bun/headless.ts`.
 */
export async function reapIdleSessions(): Promise<{ reaped: string[] }> {
  if (reapInFlight) return { reaped: [] };
  reapInFlight = true;
  try {
    const reaped: string[] = [];
    const all = await tasks.list({ archived: "exclude" });
    // Every distinct harness of the board resolved in one hop, not one per task.
    const agents = [...new Set(all.map((t) => t.agent))];
    const kinds = new Map(
      (await op("orchestrator.resolveHarnesses", [agents])).map((h, i) => [agents[i]!, h?.kind ?? null] as const),
    );
    const candidateIds = all
      .filter(
        (t) =>
          kinds.get(t.agent) === "claude-code"
          && (hasSessionState(t.id) || t.runId != null),
      )
      .map((t) => t.id);

    // One batched `tmux list-sessions` spawn for all candidates without an
    // in-memory SessionState, instead of spawning tmux once per past task.
    const needsTmuxSnapshot = candidateIds.some((id) => !hasSessionState(id));
    const allActivities = needsTmuxSnapshot ? await probeAllSessionActivities() : null;

    // Decided from one read of the task (its hold included) plus the
    // in-memory run and interaction state, with nothing awaited in between.
    const isReapable = (snap: TaskSnapshot): snap is TaskSnapshot & { task: Task } => {
      const task = snap.task;
      if (!task) return false;
      if (task.runId && active.has(task.runId)) return false;
      if (snap.held) return false;
      // `isTaskHeldByBackgroundAgents` only covers the `running`-column
      // #92 hold (main run succeeded, subagents still finishing) — it
      // requires `task.column === "running"`. Since #93
      // (`signalSubagentApiError`), a task can leave the `active` map via
      // `blocked` instead: one subagent's API error aborts the main turn
      // while SIBLING subagents are still legitimately running and tailed.
      // That case slips past the check above (column is `blocked`, not
      // `running`), so re-check independently of column/hold state — a
      // task with any running subagent row must never have its tmux
      // session reaped out from under agents still writing to it.
      if (snap.runningSubagents) return false;
      if (countPendingForTask(task.id) > 0) return false;
      return true;
    };

    const toReap: Array<{ taskId: string; reason: "idle" | "lru" }> = [];
    const warmIdle: Array<{ taskId: string; idleMs: number }> = [];
    const now = Date.now();

    for (const taskId of candidateIds) {
      const idleInfo = sessionIdleInfo(taskId);
      const tmuxActivity = idleInfo ? null : allActivities?.get(sessionNameFor(taskId)) ?? null;
      // No in-memory SessionState and no live tmux session on our socket:
      // skip before even hitting the DB worker for a snapshot.
      if (!idleInfo && !tmuxActivity) continue;
      if (tmuxActivity?.attached) continue;

      // Yield between candidates — see the perf-properties doc above. Safe
      // because every guard is re-checked against a fresh row immediately
      // before the kill below.
      await Bun.sleep(0);

      const snap = await readTaskSnapshot(taskId);
      if (!isReapable(snap)) continue;
      const task = snap.task;

      let idleMs: number;
      let idleLongEnough: boolean;
      if (idleInfo) {
        idleMs = idleInfo.idleMs;
        idleLongEnough = idleMs >= IDLE_SESSION_REAP_MS;
      } else {
        // No in-memory SessionState — e.g. a done/review task whose session
        // survived a restart. Require BOTH tmux's activity clock AND the task
        // row's `updatedAt` past the threshold before reaping.
        const tmuxIdleMs = now - tmuxActivity!.activityAt;
        const dbIdleMs = now - task.updatedAt;
        idleMs = Math.min(tmuxIdleMs, dbIdleMs);
        idleLongEnough =
          tmuxIdleMs >= IDLE_SESSION_REAP_MS
          && dbIdleMs >= IDLE_SESSION_REAP_MS;
      }
      if (idleLongEnough) {
        toReap.push({ taskId, reason: "idle" });
      } else {
        warmIdle.push({ taskId, idleMs });
      }
    }

    // Enforce the warm idle REPL cap (LRU): keep the `MAX_WARM_IDLE_CLAUDE_SESSIONS`
    // most recently active idle sessions warm and hibernate older excess ones
    // once they pass `WARM_IDLE_MIN_AGE_MS`.
    if (warmIdle.length > MAX_WARM_IDLE_CLAUDE_SESSIONS) {
      warmIdle.sort((a, b) => a.idleMs - b.idleMs);
      for (let i = MAX_WARM_IDLE_CLAUDE_SESSIONS; i < warmIdle.length; i++) {
        const entry = warmIdle[i]!;
        if (entry.idleMs >= WARM_IDLE_MIN_AGE_MS) {
          toReap.push({ taskId: entry.taskId, reason: "lru" });
        }
      }
    }

    const idleMins = Math.round(IDLE_SESSION_REAP_MS / 60_000);
    for (const { taskId, reason } of toReap) {
      // A quiet session is not an idle one while its claude still runs a
      // tool shell: a background test suite writing to its own log, or a
      // subagent blocked on a long command, shows no transcript or pane
      // activity, and its subagent row may already have been settled by an
      // inferred backstop. Killing the session kills that shell with it, so
      // ask the process table (`claude-tool-shells.ts`). `null` (no pane, or
      // `ps` unreadable) keeps the clock-only decision.
      if (hasLiveToolShells(await probeClaudeToolShells(taskId))) continue;

      // Re-check immediately before the kill against a fresh row AND a fresh
      // keyed tmux activity probe — closes the window between the batched
      // discovery snapshot above (and the yields/tool-shell probe) and the
      // kill below, protecting attached terminals for BOTH in-memory and
      // non-in-memory sessions.
      const freshActivity = await probeSessionActivity(taskId);
      if (freshActivity?.attached) continue;
      const freshNow = Date.now();
      const freshIdleInfo = sessionIdleInfo(taskId);
      if (!freshIdleInfo) {
        if (!freshActivity) continue;
        const freshTmuxIdleMs = freshNow - freshActivity.activityAt;
        if (reason === "idle" && freshTmuxIdleMs < IDLE_SESSION_REAP_MS) continue;
        if (reason === "lru" && freshTmuxIdleMs < WARM_IDLE_MIN_AGE_MS) continue;
      }

      const freshSnap = await readTaskSnapshot(taskId);
      if (!isReapable(freshSnap)) continue;
      const fresh = freshSnap.task;
      if (!freshIdleInfo) {
        const freshDbIdleMs = freshNow - fresh.updatedAt;
        if (reason === "idle" && freshDbIdleMs < IDLE_SESSION_REAP_MS) continue;
      }
      // In-memory session: its idle clock is re-read here, after the last
      // await, so activity that landed during the probes above (a new turn, a
      // keystroke) keeps it warm. Synchronous with the teardown below.
      const lastIdleInfo = sessionIdleInfo(taskId);
      if (lastIdleInfo) {
        const threshold = reason === "idle" ? IDLE_SESSION_REAP_MS : WARM_IDLE_MIN_AGE_MS;
        if (lastIdleInfo.idleMs < threshold) continue;
      } else if (freshIdleInfo) {
        continue; // its in-memory state was torn down meanwhile
      }
      if (claudeSendsInFlight.has(taskId) || claudeSessionTeardowns.has(taskId)) continue;

      cancelPostTurnHibernate(taskId);
      const dropped = await runClaudeSessionTeardown(
        taskId,
        () => dropSession(taskId, { skipIfAttached: true }),
      );
      if (!dropped) continue;
      reaped.push(taskId);

      const recent = (await runs.listForTask(taskId))[0];
      if (recent) {
        const hasSavedId = Boolean(await lastSessionIdForTask(fresh, "claude_session_id"));
        const prefix =
          reason === "idle"
            ? `session hibernated after ${idleMins}m idle`
            : `session hibernated to free memory (more than ${MAX_WARM_IDLE_CLAUDE_SESSIONS} idle sessions)`;
        const data = hasSavedId
          ? `${prefix} — next message will resume it`
          : `${prefix} — no saved session id, next message starts a fresh context`;
        // Idempotence backstop: a re-reap regression (e.g. the tmux 3.6a
        // `display-message` exact-match bug worked around in
        // `probeSessionActivity`, which made every probe look like "never
        // attached, idle since 1970" and re-reaped every candidate on every
        // sweep) must not re-spam the run with duplicate hibernate
        // breadcrumbs. A legitimate later hibernate always has intervening
        // events (resuming creates a new run / new events), so "the last
        // persisted event for this run is this exact breadcrumb" is safe to
        // treat as "already reaped, skip" — both the append AND the emit,
        // since an emit without persistence would still paint a new chip
        // client-side on every sweep.
        if (await runs.lastEventData(recent.id) !== data) {
          await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
        }
      }
    }

    if (reaped.length > 0) {
      console.log(`[agetor] reaped ${reaped.length} idle claude session(s)`);
    }
    return { reaped };
  } finally {
    reapInFlight = false;
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Automatic post-turn Claude session hibernation.
 *
 * Interactive Claude Code REPLs (+ their MCP node servers) hold 300–600 MB
 * each while sitting idle between turns. Once a turn settles (or its last
 * background agent finishes), we arm a short grace timer
 * (`POST_TURN_HIBERNATE_DELAY_MS`, 30s) and then drop the idle tmux session
 * — ONLY when a resumable `claudeSessionId` is persisted in SQLite and no
 * turn, subagent, tool shell, pending prompt, or attached terminal is active.
 * The next user follow-up transparently relaunches interactive
 * `claude --resume <sessionId>` through `sendClaudeTurn` -> `spawnResumedSession`.
 * ────────────────────────────────────────────────────────────────────────── */

const postTurnHibernateTimers = new Map<string, ReturnType<typeof setTimeout>>();
const postTurnHibernateInFlight = new Set<string>();
/** Claude follow-ups between entry and settle, per task (a count: two can
 *  overlap). Set synchronously on entry to `sendClaudeTurn`, before its first
 *  await, so a hibernation or reap whose final check runs after a send was
 *  admitted never kills the session that send is pasting into. */
const claudeSendsInFlight = new Map<string, number>();
/** A committed idle-session teardown (post-turn hibernation or the reaper),
 *  registered synchronously right after its final check and before
 *  `dropSession`'s first await. `sendClaudeTurn` waits for it before choosing
 *  a route, so a follow-up that arrives mid-teardown resumes the session
 *  (`--resume`) instead of pasting into one that is being killed. */
const claudeSessionTeardowns = new Map<string, Promise<unknown>>();

/** Run `teardown` as the task's registered session teardown (see
 *  `claudeSessionTeardowns`). Call synchronously after the final check. */
function runClaudeSessionTeardown<T>(taskId: string, teardown: () => Promise<T>): Promise<T> {
  const p = teardown();
  const tracked = p.finally(() => {
    if (claudeSessionTeardowns.get(taskId) === tracked) claudeSessionTeardowns.delete(taskId);
  });
  claudeSessionTeardowns.set(taskId, tracked);
  return p;
}
let postTurnHibernateDelayMs = POST_TURN_HIBERNATE_DELAY_MS;

function cancelPostTurnHibernate(taskId: string): void {
  const t = postTurnHibernateTimers.get(taskId);
  if (t) {
    clearTimeout(t);
    postTurnHibernateTimers.delete(taskId);
  }
}

/** Clear every pending post-turn hibernation timer (called on shutdown / handoff). */
export function stopPostTurnHibernateTimers(): void {
  for (const t of postTurnHibernateTimers.values()) clearTimeout(t);
  postTurnHibernateTimers.clear();
}

function schedulePostTurnHibernate(taskId: string, delayOverrideMs?: number): void {
  cancelPostTurnHibernate(taskId);
  if (launchesFrozenFlag || deletingTaskIds.has(taskId)) return;
  const delayMs = delayOverrideMs ?? postTurnHibernateDelayMs;
  const timer = setTimeout(() => {
    postTurnHibernateTimers.delete(taskId);
    void tryPostTurnHibernate(taskId).catch((err) => {
      console.warn(`[agetor] post-turn hibernate failed for task ${taskId}:`, err);
    });
  }, delayMs);
  timer.unref?.();
  postTurnHibernateTimers.set(taskId, timer);
}

async function tryPostTurnHibernate(taskId: string): Promise<boolean> {
  if (postTurnHibernateInFlight.has(taskId)) return false;
  if (launchesFrozenFlag || deletingTaskIds.has(taskId)) return false;
  if (!hasSessionState(taskId)) return false;
  if (
    startingTaskIds.has(taskId)
    || isTurnSettling(taskId)
    || accountSwitchTaskIds.has(taskId)
    || swapWindowTaskIds.has(taskId)
    || harnessRetriesInFlight.has(taskId)
  ) {
    return false;
  }

  // If the session showed fresh activity (e.g. terminal typing, modal answer,
  // or JSONL append) inside the grace window, defer for the remainder instead
  // of cutting off active work.
  const idleInfo = sessionIdleInfo(taskId);
  if (!idleInfo) return false;
  if (idleInfo.idleMs < postTurnHibernateDelayMs) {
    schedulePostTurnHibernate(taskId, Math.max(50, postTurnHibernateDelayMs - idleInfo.idleMs));
    return false;
  }

  postTurnHibernateInFlight.add(taskId);
  try {
    const snap = await readTaskSnapshot(taskId);
    const task = snap.task;
    if (!task || task.archivedAt != null) return false;
    const harness = await resolveHarness(task.agent);
    if (harness?.kind !== "claude-code") return false;
    if (task.runId && active.has(task.runId)) return false;
    if (snap.held || snap.runningSubagents) return false;
    if (countPendingForTask(taskId) > 0) return false;

    // Never auto-hibernate after a turn without a saved `claudeSessionId` in
    // SQLite — guaranteeing the next follow-up transparently resumes context.
    const savedSessionId = await lastSessionIdForTask(task, "claude_session_id");
    if (!savedSessionId) return false;

    // Do not kill background commands/tests running under Claude's pane.
    if (hasLiveToolShells(await probeClaudeToolShells(taskId))) return false;

    // Do not tear down a session a user is actively attached to (Terminal.app
    // or Companion phone terminal). Checked right before the final snapshot +
    // atomic unattached kill (`dropSession(..., { skipIfAttached: true })`).
    const activity = await probeSessionActivity(taskId);
    if (activity?.attached) return false;

    const freshSnap = await readTaskSnapshot(taskId);
    const fresh = freshSnap.task;
    // Final synchronous re-check AFTER every await, immediately before
    // `dropSession`, so a follow-up claim (`startingTaskIds`) or state flip
    // that landed during `readTaskSnapshot` prevents hibernation.
    if (
      launchesFrozenFlag
      || deletingTaskIds.has(taskId)
      || !hasSessionState(taskId)
      || startingTaskIds.has(taskId)
      || isTurnSettling(taskId)
      || accountSwitchTaskIds.has(taskId)
      || swapWindowTaskIds.has(taskId)
      || harnessRetriesInFlight.has(taskId)
      || !fresh
      || fresh.archivedAt != null
      || (fresh.runId && active.has(fresh.runId))
      || freshSnap.held
      || freshSnap.runningSubagents
      || countPendingForTask(taskId) > 0
      || claudeSendsInFlight.has(taskId)
      || claudeSessionTeardowns.has(taskId)
    ) {
      return false;
    }

    const dropped = await runClaudeSessionTeardown(
      taskId,
      () => dropSession(taskId, { skipIfAttached: true }),
    );
    if (!dropped) return false;

    const recent = (await runs.listForTask(taskId))[0];
    if (recent) {
      const data = "session hibernated after turn — next message will resume it";
      if (await runs.lastEventData(recent.id) !== data) {
        await saveAndEmit({ runId: recent.id, taskId, stream: "status", data });
      }
    }
    return true;
  } finally {
    postTurnHibernateInFlight.delete(taskId);
  }
}

/**
 * Enumerate every git worktree materialized on disk under `WORKTREES_DIR` and
 * cross-reference it against `tasks.list()` (the directory basename equals
 * the owning task's id by construction — see `worktreePath` in worktree.ts).
 * Backs `GET /worktrees`.
 *
 * Deliberately fs + DB only — no git subprocesses — so this stays cheap
 * enough to poll. Staleness is classified per `WorktreeStaleReason`:
 *  - `"orphaned"` — no task row for the dir (crash/failed teardown leftover).
 *  - `"archived"` — the owning task is archived but the dir is still present
 *    (teardown pending, failed, or skipped because the worktree was dirty).
 *  - `"inactive"` — not archived, no run in flight, no background
 *    agents/workflows still running, and the task hasn't been touched in
 *    over `WORKTREE_STALE_AFTER_MS`.
 *
 * Returns `[]` when `WORKTREES_DIR` doesn't exist yet (no worktree has ever
 * been created). Non-directory entries and dotfiles are skipped.
 */
export async function listWorktrees(): Promise<WorktreeInfo[]> {
  let entries: string[];
  try {
    entries = readdirSync(WORKTREES_DIR);
  } catch {
    return [];
  }
  const taskById = new Map((await tasks.list()).map((t) => [t.id, t]));
  // One grouped query for the whole listing (same pattern the `/tasks` route
  // uses, backed by migration 042's partial index) instead of a per-row
  // lookup — cheap enough to run unconditionally, unlike a git subprocess.
  const runningByTask = await subagents.runningCountsByTask();
  const out: WorktreeInfo[] = [];
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const dirPath = join(WORKTREES_DIR, name);
    let isDir = false;
    try {
      isDir = statSync(dirPath).isDirectory();
    } catch {
      continue; // vanished between readdir and stat — skip rather than error
    }
    if (!isDir) continue;

    const task = taskById.get(name);

    /** Build one row, applying the same staleness rules to single and
     *  per-repository rows. */
    const makeRow = (
      rowId: string,
      rowPath: string,
      owner: Task | undefined,
      repoName: string | null,
      branch: string | null,
      workdir: string | null,
    ): WorktreeInfo => {
      const staleReasons: WorktreeStaleReason[] = [];
      // Same active-run check archiveTask uses for its defence-in-depth guard.
      const runActive = !!(owner?.runId && active.has(owner.runId));
      // Background agents/workflows still writing must hold off "inactive".
      const heldByBackgroundAgents = !!owner && (runningByTask.get(owner.id) ?? 0) > 0;
      if (!owner) {
        staleReasons.push("orphaned");
      } else {
        if (owner.archivedAt != null) staleReasons.push("archived");
        if (
          !runActive
          && Date.now() - owner.updatedAt > WORKTREE_STALE_AFTER_MS
          && !heldByBackgroundAgents
        ) {
          staleReasons.push("inactive");
        }
      }
      return {
        id: rowId,
        path: rowPath,
        taskId: owner?.id ?? null,
        taskTitle: owner?.title ?? null,
        column: owner?.column ?? null,
        archivedAt: owner?.archivedAt ?? null,
        taskUpdatedAt: owner?.updatedAt ?? null,
        branch,
        workdir,
        runActive,
        heldByBackgroundAgents,
        stale: staleReasons.length > 0,
        staleReasons,
        ...(repoName ? { repoName } : {}),
      };
    };

    // A multi-repository task's workspace root is not itself a worktree: it
    // expands to one row per repository directory that exists on disk.
    if (task && isMultiRepoTask(task)) {
      let repoRows = 0;
      for (const repo of task.repositories!) {
        const repoDir = repo.worktreePath ?? join(dirPath, repo.name);
        let repoIsDir = false;
        try {
          repoIsDir = statSync(repoDir).isDirectory();
        } catch {
          continue;
        }
        if (!repoIsDir) continue;
        repoRows += 1;
        out.push(makeRow(
          worktreeIdForRepo(name, repo.name),
          repoDir,
          task,
          repo.name,
          repo.branch,
          repo.path,
        ));
      }
      // Every repository checkout is gone but the workspace root survives
      // because an agent left files in it (teardown never recursively wipes
      // user content — see `removeWorkspaceIfEmpty`). The root has no
      // repository row to represent it, so without this fallback it was
      // invisible on the Worktrees page and could never be cleaned from there.
      // Emit it as a task-backed row (id = task id) so the page's normal
      // Archive & delete action can retry the teardown once the agent files
      // are gone.
      if (repoRows === 0) {
        out.push(makeRow(name, dirPath, task, null, null, task.workdir ?? dirPath));
      }
      continue;
    }

    // An orphaned workspace directory (crash/failed teardown, no task row)
    // whose children are linked worktrees expands the same way.
    if (!task) {
      let childDirs: string[] = [];
      try {
        childDirs = readdirSync(dirPath, { withFileTypes: true })
          .filter((d) => d.isDirectory() && !d.name.startsWith("."))
          .map((d) => d.name);
      } catch {
        childDirs = [];
      }
      // Only a linked worktree's `.git` POINTER file (gitdir under
      // `.git/worktrees/`) identifies a repository child. A legacy
      // single-repository worktree can contain a submodule whose `.git` is a
      // file/dir too; treating that as a nested workspace would split one
      // worktree into bogus per-repository rows.
      const gitChildDirs = childDirs.filter((child) => parseWorktreeGitPointer(join(dirPath, child)) !== null);
      if (gitChildDirs.length > 0) {
        for (const child of gitChildDirs) {
          const childPath = join(dirPath, child);
          out.push(makeRow(
            worktreeIdForRepo(name, child),
            childPath,
            undefined,
            child,
            null,
            parseWorktreeGitPointer(childPath),
          ));
        }
        continue;
      }
    }

    out.push(makeRow(
      name,
      dirPath,
      task,
      null,
      task?.branch ?? null,
      // Owned worktree: the task's own workdir. Orphan: best-effort parse of
      // the `.git` pointer file — plain fs, no git subprocess.
      task?.workdir ?? parseWorktreeGitPointer(dirPath),
    ));
  }
  return out;
}

/** Remove a nested multi-repository workspace root only when it is empty
 *  (agetor's own `.claude` scratch is pruned first — see
 *  `removeWorkspaceIfEmpty`). */
async function removeEmptyWorkspace(dir: string): Promise<void> {
  await removeWorkspaceIfEmpty(dir);
}

/**
 * Delete an orphaned worktree directory — one with no owning task row, so
 * there's no ticket for `archiveTask` to archive. Used by the Worktrees
 * page's delete action for `WorktreeInfo` rows where `taskId` is null.
 *
 * Refuses (rather than silently no-oping) when a task row for `id` still
 * exists — that worktree is owned, and the caller should archive the task
 * instead, which routes through the normal teardown path. `id` is validated
 * via `resolveWorktreeRef` so the resolved path can never escape
 * `WORKTREES_DIR`.
 *
 * Awaits `pendingTeardown(id)` before touching the directory — the fleet
 * invariant every worktree-touching path follows, in case a stale teardown
 * from a task that used to own this id is still draining. Never kills any
 * tmux session: an orphan has no owning task, and the fleet rule forbids
 * enumerate-and-kill of `agetor-*` sessions on the shared tmux socket.
 */
export async function deleteOrphanWorktree(id: string): Promise<{ ok: true } | { error: string }> {
  const resolved = resolveWorktreeRef(id);
  if (!resolved.ok) return resolved;
  const dirPath = resolved.value.path;
  const owningTaskId = resolved.value.taskId;
  const repoName = resolved.value.repoName;

  let isDir = false;
  try {
    isDir = statSync(dirPath).isDirectory();
  } catch {
    return { error: "worktree not found" };
  }
  if (!isDir) return { error: "worktree not found" };
  // Any id under a task that still has a row is owned, nested or not. Matching
  // the nested name against the task's registered repository names is not
  // enough: `<single-task>__<subdir>` resolves to a folder INSIDE a live
  // single-repository worktree, and on a case-insensitive volume `<task>__API`
  // is the live `api` checkout under another spelling. Only the task's own
  // archive/delete teardown may remove anything under its directory.
  if (await tasks.get(owningTaskId)) {
    return { error: "this worktree is owned by an active task — archive the task instead" };
  }

  await pendingTeardown(owningTaskId);

  // Best-effort: find the source repo before the dir is gone so we can prune
  // its stale `.git/worktrees/<id>` registration afterwards.
  const sourceRoot = parseWorktreeGitPointer(dirPath);

  // Run the rm + prune on the source repo's teardown FIFO (keyed by
  // sourceRoot, same as archiveTask/deleteTask's teardown) so an orphan
  // cleanup can't contend on git's `.git/worktrees/.lock` with a concurrent
  // same-repo archive/delete teardown. `enqueueTeardown` swallows job errors
  // — a single misbehaving teardown must not break the chain for every task
  // queued behind it — so the closure-captured `result` is how we still
  // surface a failed rm to the caller after the await. When the source repo
  // can't be determined, key by `dirPath` instead: there's no shared lock
  // domain to serialize against, so this degrades to a private one-entry
  // chain, behaviorally the same as running it inline.
  //
  // Caveat: archive/delete key their chains by the raw `task.workdir` string,
  // whereas `sourceRoot` here is the realpath'd repo root git wrote into the
  // `.git` pointer. If those aren't byte-identical (trailing slash, a symlinked
  // path, or a workdir that's a repo *subdir*), the orphan prune lands on a
  // different FIFO and could still race that repo's `.git/worktrees/.lock` —
  // the same best-effort limitation `teardownTails` already documents. Harmless
  // (a lost lock just skips one prune; the next worktree op in that repo clears
  // the stale registration), so not worth resolving the root to reconcile keys.
  let result: { ok: true } | { error: string } = { ok: true };
  await enqueueTeardown(owningTaskId, sourceRoot ?? dirPath, async () => {
    try {
      await rm(dirPath, { recursive: true, force: true });
    } catch (err) {
      result = { error: `failed to remove worktree directory: ${err instanceof Error ? err.message : String(err)}` };
      return; // don't prune if the removal failed
    }
    if (sourceRoot) await pruneWorktrees(sourceRoot);
    // A nested orphan: only the empty parent workspace is ours to remove.
    if (repoName) await removeEmptyWorkspace(join(WORKTREES_DIR, owningTaskId));
  });

  return result;
}

/**
 * On-demand live git status for a single worktree — dirty / ahead / merged —
 * composing `hasUncommittedChanges`, `getAheadCount`, and
 * `isMergedIntoDefaultBranch`. Deliberately not part of `listWorktrees` (fs +
 * DB only, safe to poll): each of these spawns a git subprocess, so this is
 * fetched per row on demand instead. Backs `GET /worktrees/:id/git-status`.
 *
 * Shares `resolveWorktreeRef`'s confinement with `deleteOrphanWorktree`, but
 * — unlike delete — does not refuse task-owned ids: git status is useful for
 * both orphan and task-backed worktrees, so callers can check staleness
 * before deciding whether to archive.
 *
 * For a task-backed id, resolves the live worktree dir + pinned base ref
 * from the task row (`worktreePath ?? workdir`, `baseRef`). For an orphan id
 * (no task row), uses the `WORKTREES_DIR/id` path directly with no base ref
 * — `getAheadCount` degrades to its unknown-but-not-blocking `0` in that
 * case, same contract as everywhere else `baseRef` may be null.
 */
export async function worktreeGitStatus(id: string): Promise<WorktreeGitStatus | { error: string }> {
  const resolved = resolveWorktreeRef(id);
  if (!resolved.ok) return resolved;

  const owningTask = await tasks.get(resolved.value.taskId);
  let dir: string;
  let baseRef: string | null;
  if (resolved.value.repoName) {
    // A nested multi-repository row: its own worktree and pinned base.
    const entry = (owningTask?.repositories ?? []).find((r) => r.name === resolved.value.repoName);
    dir = entry?.worktreePath ?? resolved.value.path;
    baseRef = entry?.baseRef ?? null;
  } else {
    const task = owningTask;
    dir = task ? task.worktreePath ?? task.workdir : resolved.value.path;
    baseRef = task ? task.baseRef ?? null : null;
  }

  const dirty0 = await hasUncommittedChanges(dir);
  if (dirty0 === null) {
    return { dirty: false, ahead: 0, merged: null, ignored: true, branch: null };
  }

  // Only the live branch name is needed here, so `readCheckoutBranch` (one
  // `git symbolic-ref`) rather than `headBranchState`, whose repo check and
  // default-branch lookup would cost a few more spawns per Worktrees row.
  // Detached or unreadable both show as no branch.
  const [aheadResult, merged, live] = await Promise.all([
    getAheadCount(dir, baseRef),
    isMergedIntoDefaultBranch(dir),
    readCheckoutBranch(dir),
  ]);

  return { dirty: dirty0, ahead: aheadResult ?? 0, merged, ignored: false, branch: live.ok ? live.branch : null };
}

/**
 * Test-only escape hatch (mirrors the `__testing` convention already used in
 * agent-status.ts / interactions.ts / model-discovery.ts / agent-discovery.ts).
 * Exposes `spawnFxRun` directly so its "harness not found" failure branch
 * (Phase 8 review #10 — `spawned: false`, see that function's doc) can be
 * exercised deterministically. That branch is NOT reachable through
 * `resumeFxRecovery` itself: `resumeFxRecovery`'s own `kind !== "fx"` gate
 * resolves the identical harness synchronously, with no `await` in between
 * for the harness row to vanish before `spawnFxRun` re-resolves it — so any
 * call that gets past that gate is guaranteed a resolvable harness. Calling
 * `spawnFxRun` directly with a task whose `agent` doesn't resolve sidesteps
 * that gate and hits the branch under test. See
 * orchestrator-fx.test.ts's "spawnFxRun / resumeFxRecovery: not-spawned
 * mapping" tests.
 *
 * `pendingFxAutoResume` additionally exposes whether an in-memory
 * auto-resume timer is currently armed for a task — `fxAutoResumeTimers`
 * itself is module-private, so tests need this to assert a timer was (or
 * wasn't) armed/cancelled without reaching into the DB row alone (the row
 * can be in the "scheduled" shape even in the brief window before/after the
 * in-memory timer is armed — see `recordFxPause`/`cancelFxAutoResume`).
 *
 * `noteFxRunSettled` is exposed too (Phase 8 review #5's regression test):
 * every REAL spawn path that could reach it (startTaskInner, both of
 * `spawnFxRun`'s row lifecycles) already disarms any still-pending
 * auto-resume timer for the task before its own run can settle, so there is
 * no way to drive "a run settles while an unrelated timer from an earlier
 * pause is still armed" through the public API alone — calling the hook
 * directly is the only deterministic way to exercise that branch.
 */
function pendingFxAutoResume(taskId: string): boolean {
  return fxAutoResumeTimers.has(taskId);
}
/** Test seams for the account-switch claim's live-run refusal: register / drop
 *  an `active` handle for a task without driving a real spawn. */
function registerActiveRunForTest(runId: string, taskId: string): void {
  active.set(runId, { taskId, agent: "claude-code", kill: () => {}, cancelled: false, apiError: false, limitHit: null, limitRecorded: null, sessionDied: false, unknownCommand: false } as unknown as ActiveRun);
}
function dropActiveRunForTest(runId: string): void {
  active.delete(runId);
}
/** Stand-in for a claim holder that already owns the task while a turn ends
 *  (the real claim now refuses a live run): takes the switch claim with no
 *  live-run check. */
function holdSwitchClaimForTest(taskId: string): boolean {
  if (startingTaskIds.has(taskId)) return false;
  startingTaskIds.add(taskId);
  accountSwitchTaskIds.add(taskId);
  return true;
}
function releaseSwitchClaimForTest(taskId: string): void {
  startingTaskIds.delete(taskId);
  accountSwitchTaskIds.delete(taskId);
}
/** Test seam: raise one of the two marks under which `sendInput` holds a
 *  message for an account switch. Returns the release, which also forgets what
 *  was held. */
function holdSendsForTest(taskId: string, mark: "swap-window" | "switch-now"): () => HeldFollowUp[] {
  const set = mark === "swap-window" ? swapWindowTaskIds : switchNowTaskIds;
  set.add(taskId);
  return () => {
    set.delete(taskId);
    const held = swapFollowUps.get(taskId) ?? [];
    swapFollowUps.delete(taskId);
    return held;
  };
}
function setPostTurnHibernateDelayMsForTest(ms: number): number {
  const prev = postTurnHibernateDelayMs;
  postTurnHibernateDelayMs = ms;
  return prev;
}
function hasPendingPostTurnHibernateForTest(taskId: string): boolean {
  return postTurnHibernateTimers.has(taskId);
}
export const __testing = {
  spawnFxRun,
  pendingFxAutoResume,
  noteFxRunSettled,
  registerActiveRunForTest,
  dropActiveRunForTest,
  holdSwitchClaimForTest,
  releaseSwitchClaimForTest,
  holdSendsForTest,
  reconcilesSettledForTest,
  replayLeftoverWindowStop,
  pipelineMcpFor,
  setPostTurnHibernateDelayMsForTest,
  hasPendingPostTurnHibernateForTest,
  schedulePostTurnHibernateForTest: schedulePostTurnHibernate,
  tryPostTurnHibernateForTest: tryPostTurnHibernate,
  /** True once a claude follow-up for `taskId` has been admitted by
   *  `sendClaudeTurn` (and, if a teardown is registered, is waiting on it). */
  claudeSendAdmittedForTest: (taskId: string): boolean => claudeSendsInFlight.has(taskId),
};


// ---------------------------------------------------------------------------------------------------------------------
// Claude on an agent host (docs/plans/agent-host-claude-sdk.md; T60 removes the switch that reaches this)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Ends a task's host before anything else of the session is torn down, then the terminal's own drop (a task with
 * no terminal session has nothing for it to do). T60 removes this switch.
 */
async function dropSession(taskId: string, opts?: { skipIfAttached?: boolean }): Promise<boolean> {
  if (!opts?.skipIfAttached && sdkDriverEnabled()) await stopSdkTask(taskId, { withTask: false });
  return dropTmuxSession(taskId, opts);
}

/** Test seam: take the task's start claim (as a start in flight would); the returned function gives it back. */
export function __holdStartClaimForTest(taskId: string): () => Promise<void> {
  startingTaskIds.add(taskId);
  return () => releaseStartingClaim(taskId);
}

/** Runs the boot replay of an agent host registered: a limit they find waits for `releaseBootLimitSettlements`. */
const bootLimitHold = new Set<string>();

/**
 * Called right after `markBootReady()`: the account switches of limits found while the boot replayed the hosts' logs
 * run now (the replayed runs themselves settled first, with the limit recorded). A run that found no limit is let go.
 */
export function releaseBootLimitSettlements(): void {
  const held = new Set(bootLimitHold);
  bootLimitHold.clear();
  for (const [taskId, deferred] of [...deferredLimitSettlements]) {
    if (held.has(deferred.runId)) runDeferredLimitSettlement(taskId);
  }
}

/** Hooks a later task wires: the folder-trust card for a run whose host waits for the user's answer (§3.3 row 2). */
export const sdkBootHooks: { onAwaitingTrust: (info: { taskId: string; runId: string; hostId: string }) => void } = {
  onAwaitingTrust: () => {},
};

/** Per task: the pending release of a held card after its last background task ended (see `holdChanged`). */
const releaseGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

setSdkDriverHooks({
  openingContinuationRunId: (taskId) => openingContinuationRuns.get(taskId) ?? null,
  resendUnread: async (taskId, runId, messageId) => {
    const task = await tasks.get(taskId);
    const message = await queuedInputs.get(messageId);
    if (!task || !message) return false;
    return relaunchSdkRun(task, runId, message.id, message.expanded, { claimed: false });
  },
  queueMayDrain: (taskId) => {
    void pumpSdkQueue(taskId).catch((err: unknown) => console.warn(`[agetor] sending the messages that waited for task ${taskId} failed:`, err));
  },
  holdChanged: (taskId, holding) => {
    // The host's task list decides (P21): work that appears after the turn ended pulls a Review card back to Running, and
    // the end of the last of it lets a held card go (a continuation turn, if Claude has one, is adopted first).
    const pending = releaseGraceTimers.get(taskId);
    if (pending !== undefined) {
      clearTimeout(pending);
      releaseGraceTimers.delete(taskId);
    }
    const apply = (): Promise<void> => (holding ? pullBackParkedTask(taskId) : maybeReleaseHeldTask(taskId));
    if (holding) {
      void apply().catch((err: unknown) => console.warn(`[agetor] applying the background hold of task ${taskId} failed:`, err));
      return;
    }
    // The last task ended: Claude answers it with a turn of its own almost at once, and that turn settles the card (one
    // notification). The release waits that short moment (`claudeLimits.releaseGraceMs`), and a turn that started in it keeps it.
    releaseGraceTimers.set(
      taskId,
      setTimeout(() => {
        releaseGraceTimers.delete(taskId);
        void apply().catch((err: unknown) => console.warn(`[agetor] applying the background hold of task ${taskId} failed:`, err));
      }, claudeLimits.releaseGraceMs),
    );
  },
  rateLimit: (taskId, event) => {
    void (async () => {
      const task = await tasks.get(taskId);
      if (task) await noteRateLimitEvent(task.agent, event);
    })().catch((err: unknown) => console.warn(`[agetor] recording the usage of task ${taskId} failed:`, err));
  },
});

// -- folder trust before a Claude launch (§7.3) ---------------------------------------------------------------------------

/** The run was taken away (Stop, delete, archive, a harness switch) or refused ("Don't trust") while its folder-trust card was open. */
class ClaudeTrustWithdrawnError extends Error {
  constructor(message = "stopped before Claude was asked to work in this folder") {
    super(message);
    this.name = "ClaudeTrustWithdrawnError";
  }
}

/** Open trust cards: card id -> the run it asks for. */
const trustCards = new Map<string, string>();

/**
 * The proof that every folder of a run is trusted, or the card that asks the user. The wait has no timer: the run (and a
 * pipeline step with it) waits for the answer. "Trust" continues, "Don't trust" fails this run only, and a Stop (or a
 * delete, archive, harness switch) withdraws the card and cancels the run.
 */
async function claudeTrustGrantFor(taskId: string, runId: string): Promise<ClaudeTrustGrant> {
  // A Stop recorded before this card existed (the run was between its row and its card): nothing is asked, nothing starts.
  if (pendingCancelRunIds.has(runId)) throw new ClaudeTrustWithdrawnError();
  const task = await tasks.get(taskId);
  if (!task) throw new Error("the task no longer exists");
  const repositories = isMultiRepoTask(task) ? (task.repositories ?? []).map((r) => r.path) : [];
  const res = await ensureClaudeTrust({ taskId, runId, repositories, workdir: task.workdir });
  if (res.kind === "granted") return res.grant;
  if (res.kind === "no-run") throw new ClaudeTrustWithdrawnError();
  const cardId = trustCardId(runId);
  trustCards.set(cardId, runId);
  registerTmuxPrompt({
    taskId,
    runId,
    paneText: claudeTrustPromptText(res.paths),
    choices: [...CLAUDE_TRUST_CHOICES],
    fingerprint: `trust:${runId}`,
    hostCard: { id: cardId },
  });
  const outcome = await res.wait;
  trustCards.delete(cardId);
  if (findTmuxPromptById(cardId)) answerTmuxPrompt(cardId, { key: "__external__" });
  if (outcome.kind === "granted") return outcome.grant;
  // A refusal is the user's choice, not a failure: the run ends cancelled, the card is Ready, the next run asks again.
  if (outcome.kind === "denied") throw new ClaudeTrustWithdrawnError("you chose not to trust this folder, so Claude was not started in it");
  throw new ClaudeTrustWithdrawnError();
}

/**
 * The answer to a trust card (the route of `/tmux-prompts/:id/answer`, the phone's signed decision): null when the card
 * is not a trust card. A choice maps to "Trust" or "Don't trust" by its label, never by a guess.
 */
export async function answerTrustCard(cardId: string, a: { key?: string; reject?: boolean }): Promise<{ ok: true } | { ok: false; status: number; error: string } | null> {
  const runId = trustCards.get(cardId);
  if (runId === undefined) return null;
  let answer: "trust" | "dont-trust" | null = null;
  if (a.reject) answer = "dont-trust";
  else if (a.key !== undefined) answer = trustAnswerForLabel(CLAUDE_TRUST_CHOICES.find((c) => c.key === a.key)?.label ?? "");
  if (answer === null) return { ok: false, status: 400, error: "that is not one of the card's choices" };
  const res = await answerClaudeTrust(runId, answer);
  if (res.kind === "not-waiting") return { ok: false, status: 409, error: "this question is not waiting for an answer any more" };
  return { ok: true };
}

/** The background work an agent host reports for a task (`GET /tasks/:id/background-tasks`); null when no host serves it here. */
export function backgroundTasksOf(taskId: string): { tasks: Array<{ id: string; type: string; description: string; runId?: string; subagentType?: string; parentId?: string; ambient: boolean }>; wakeups: number } | null {
  if (!sdkDriverEnabled()) return null;
  const list = sdkBackgroundTasks(taskId);
  if (!list) return null;
  return {
    tasks: list.tasks.map((t) => ({
      id: t.taskId,
      type: t.taskType,
      description: t.description,
      ...(t.runId ? { runId: t.runId } : {}),
      ...(t.subagentType ? { subagentType: t.subagentType } : {}),
      ...(t.parentTaskId ? { parentId: t.parentTaskId } : {}),
      ambient: t.ambient === true,
    })),
    wakeups: list.wakeups,
  };
}

/** Stop one subagent or command of a task an agent host serves (`POST /tasks/:id/background-tasks/:bgId/stop`). */
export function stopBackgroundTask(taskId: string, backgroundTaskId: string): ReturnType<typeof stopSdkBackgroundTask> {
  return stopSdkBackgroundTask(taskId, backgroundTaskId);
}

/** Whether an agent host serves this task: the one a session names, or the one its latest run was started on. */
async function isHostTask(taskId: string): Promise<boolean> {
  if (hasSdkSession(taskId)) return true;
  const latest = (await runs.latestForTask(taskId)) as (Run & { hostId?: string | null }) | null;
  return latest != null && (latest.hostId ?? null) !== null;
}

/**
 * The first prompt of a Claude task on a host (P20): it is saved before anything is launched, and the run row and the
 * message's move to `sending` are one write. A launch message a crash left `queued` (saved, run never written) is
 * the one that starts: the same id, once.
 */
async function sdkStartRunForPrompt(
  task: Task,
  harnessId: string,
  expanded: string,
  write: RunStartWrite,
): Promise<{ prev: ColumnId | null; messageId: string }> {
  const waiting = (await listForTask(task.id)).find((m) => m.source === "launch" && m.state === "queued" && m.raw === task.prompt);
  const row = waiting ?? await enqueueMessage({ taskId: task.id, harnessId, source: "launch", raw: task.prompt, expanded });
  if (!row) throw new Error("the task no longer exists");
  const started = await startRunForMessage(row.id, write);
  if (!started.started) throw new Error(`the first message could not start a run (${started.reason})`);
  return { prev: started.prev, messageId: row.id };
}

/**
 * Start a run that already has its row (boot row 6, rule 7, a run whose host vanished) through a new host with the
 * same message id. The message's launch count is stored before the launch; a second failure is not retried.
 */
async function relaunchSdkRun(task: Task, runId: string, messageId: string, text: string, opts: { claimed: boolean; awaitingTrust?: boolean } = { claimed: true }): Promise<boolean> {
  const taskId = task.id;
  if (!opts.claimed) {
    // The start claim is the task's: wait (bounded) for a start that holds it, then take it for the launch.
    const end = Date.now() + 5000;
    while (startingTaskIds.has(taskId) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    if (startingTaskIds.has(taskId)) return false;
    startingTaskIds.add(taskId);
  }
  try {
    return await relaunchSdkRunInClaim(task, runId, messageId, text, opts.awaitingTrust === true);
  } finally {
    if (!opts.claimed) await releaseStartingClaim(taskId);
  }
}

async function relaunchSdkRunInClaim(task: Task, runId: string, messageId: string, text: string, awaitingTrust = false): Promise<boolean> {
  const taskId = task.id;
  const harness = await resolveHarness(task.agent);
  if (!harness) return false;
  // A run that only waited for the trust card never sent its message: the message is still `sending` for this run, as it was.
  const sent = awaitingTrust ? await queuedInputs.get(messageId) : await queuedInputs.markSending(messageId, runId);
  if (!sent || (!awaitingTrust && sent.attempts > 2)) return false;
  const onChunk = makeChunkHandler(runId, taskId, harness.kind, task.mode);
  onChunk("status", awaitingTrust ? "Agetor restarted while asking whether to trust this folder — asking again" : "the agent host ended before it read the message — starting it again");
  const priorSessionId = await lastSessionIdForTask(task, "claude_session_id");
  const { agent } = await spawnAgentOrFail({
    taskId,
    runId,
    harness,
    prompt: text,
    messageId,
    cwd: task.worktreePath ?? task.workdir,
    onChunk,
    onSessionId: (sessionId) => queueRunPatch(runId, { claudeSessionId: sessionId }),
    opts: {
      mode: task.mode,
      model: task.model ?? DEFAULT_MODEL[harness.kind],
      effort: task.effort,
      speed: task.speed,
      maxMode: task.maxMode,
      resumeSessionId: priorSessionId,
    },
  });
  if (!agent) return true; // spawnAgentOrFail already failed the run
  // A Stop that came while the host was being launched: the host is ended and the run is cancelled, not registered.
  if (await consumePendingCancel(runId, taskId, agent, onChunk, { dropClaudeSession: false })) {
    await moveToTray(taskId, { hostMayRead: false }).catch(() => undefined);
    return true;
  }
  registerActiveRun(runId, taskId, task, agent);
  attachDoneHandler(runId, taskId, agent);
  return true;
}

/** A run that could not be started (the host did not take its message and a second start was not allowed): failed, the message in the tray. */
async function failSdkRunStart(task: Task, runId: string, message: string): Promise<void> {
  const wasCurrentRun = (await tasks.get(task.id))?.runId === runId;
  await runs.update(runId, { status: "failed", endedAt: Date.now(), exitCode: -1 });
  await saveStatusLineQuietly(runId, task.id, `failed to start agent: ${message}`);
  await tasks.update(task.id, { column: "ready", runId: null });
  await moveToTray(task.id, { hostMayRead: false }).catch(() => undefined);
  active.delete(runId);
  if (wasCurrentRun) await emitGlobal({ kind: "run-status", taskId: task.id, runId, status: "failed", ts: Date.now() });
}

/**
 * A follow-up on a task an agent host serves (§3.2, §3.4, §7.4). The message is saved first, then the queue is sent in
 * order: working, it folds into the run (the host passes it to Claude, which reads it at its next step); idle with the
 * host alive, a new run on the same host; host ended (idle, stopped), a new host resumes the conversation. While the
 * connection to the host is down, or a question, permission or plan card is open, the message stays in the queue (it
 * is accepted: `pending`) and goes when the session can take it.
 */
async function sendSdkTurn(
  taskId: string,
  line: string,
  rawLine: string | undefined,
  onlyIfIdle: boolean,
  verbatim: boolean,
): Promise<ClaudeTurnResult | null> {
  void verbatim;
  const snap = await readTaskSnapshot(taskId);
  const task = snap.task;
  if (!task) return null;
  const refusal = claudeSendRefusal(task, onlyIfIdle);
  if (refusal) return refusal;
  const workingRunId = openSdkRunOf(taskId);
  if (onlyIfIdle && (workingRunId !== null || sdkSendGate(taskId) !== "ok" || anyRunOfTaskLiveFrom(taskId, snap))) {
    return { runId: task.runId ?? "", delivered: false, busy: true };
  }
  const harness = await resolveHarness(task.agent);
  const row = await enqueueMessage({ taskId, harnessId: harness?.id ?? null, source: "turn", raw: rawLine ?? line, expanded: line });
  if (!row) return { runId: task.runId ?? "", delivered: false, withheld: false, reason: "the task no longer exists" };
  return (await pumpSdkQueue(taskId, row.id)) ?? { runId: task.runId ?? "", delivered: true, pending: true };
}

const sdkPumps = new Map<string, Promise<unknown>>();

/** One pump per task at a time: the queue is sent in order. `ourId` is the message the caller is waiting on. */
function pumpSdkQueue(taskId: string, ourId?: string): Promise<ClaudeTurnResult | null> {
  const prev = sdkPumps.get(taskId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => pumpSdkQueueOnce(taskId, ourId));
  const tail = next.catch(() => undefined);
  sdkPumps.set(taskId, tail);
  void tail.then(() => {
    if (sdkPumps.get(taskId) === tail) sdkPumps.delete(taskId);
  });
  return next;
}

async function pumpSdkQueueOnce(taskId: string, ourId?: string): Promise<ClaudeTurnResult | null> {
  let result: ClaudeTurnResult | null = null;
  for (let turns = 0; turns < 50; turns += 1) {
    if (deletingTaskIds.has(taskId)) break;
    const task = await tasks.get(taskId);
    if (!task || task.archivedAt != null) break;
    const head = (await listForTask(taskId)).find((m) => m.state === "queued" && m.source === "turn");
    if (!head) break;
    // §7.4: the connection is down (can't tell from gone: the message stays) or a card is open (it waits for the answer).
    if (sdkSendGate(taskId) !== "ok") break;
    const outcome = await dispatchSdkHead(task, head);
    if (outcome === "again") continue;
    if (outcome === "held") break;
    if (head.id === ourId) result = outcome;
    if (!outcome.delivered) {
      // Refused: our own message is taken back (a retry must not send it twice); someone else's waits.
      if (head.id === ourId) await removeQueued(head.id).catch(() => undefined);
      break;
    }
    if ("pending" in outcome && outcome.pending) break; // a new host is starting: the rest goes when it connects
  }
  if (ourId !== undefined && result === null) {
    const now = await queuedInputs.get(ourId).catch(() => null);
    const runId = (await tasks.get(taskId))?.runId ?? "";
    if (!now) return { runId, delivered: false, withheld: false, reason: "the task no longer exists" };
    return { runId, delivered: true, pending: true };
  }
  return result;
}

/** Send the message at the head of the queue (state `queued`). `held`: it stays; `again`: look at the queue again. */
async function dispatchSdkHead(task: Task, head: Awaited<ReturnType<typeof listForTask>>[number]): Promise<ClaudeTurnResult | "held" | "again"> {
  const taskId = task.id;
  const line = head.expanded;
  // Working: fold. The messages waiting go to the host in queue order.
  const foldRunId = openSdkRunOf(taskId);
  if (foldRunId !== null) {
    const next = await claimForRun(taskId, foldRunId, { sources: ["turn"] });
    if (!next) return "again";
    let folded: { runId: string } | null = null;
    try {
      folded = await foldIntoSdkRun(taskId, { msg: next.id, text: next.expanded });
    } catch (err) {
      // The host did not answer in time: the message waits (it may have taken it: its id is the command id, so a
      // second send is the same command).
      console.warn(`[agetor] the agent host did not take message ${next.id}:`, err);
      await requeue(next.id, { front: true }).catch(() => undefined);
      return "held";
    }
    if (!folded) {
      await requeue(next.id, { front: true }).catch(() => undefined); // the run ended meanwhile
      return "again";
    }
    await saveAndEmit({ runId: folded.runId, taskId, stream: "user", data: normalizeUserText(next.expanded), lineUuid: next.id });
    return { runId: folded.runId, delivered: true };
  }

  if (startingTaskIds.has(taskId)) {
    return { runId: task.runId ?? "", delivered: false, withheld: false, reason: "another message is already starting a new turn for this task — try again in a moment" };
  }
  startingTaskIds.add(taskId);

  // Idle, host alive: a new run on the same host.
  if (liveSdkSession(taskId)) {
    try {
      return await startRunOnLiveSdkHost(task, head);
    } finally {
      await releaseStartingClaim(taskId);
    }
  }

  // The host ended: a new host resumes the conversation. `spawnResumedSession` releases the claim.
  const { runId, pending } = await spawnResumedSession(task, taskId, line, head.id);
  return { runId, delivered: true, ...(pending ? { pending: true as const } : {}) };
}

async function startRunOnLiveSdkHost(task: Task, row: { id: string; expanded: string }): Promise<ClaudeTurnResult> {
  const taskId = task.id;
  const line = row.expanded;
  const harness = await resolveHarness(task.agent);
  const newRunId = randomUUID();
  const now = Date.now();
  const inherited = await lastSessionIdForTask(task, "claude_session_id");
  const started = await startRunForMessage(row.id, {
    taskId,
    taskPatch: { column: "running", runId: newRunId },
    run: {
      id: newRunId,
      taskId,
      agent: task.agent,
      status: "running",
      startedAt: now,
      endedAt: null,
      exitCode: null,
      tmuxSession: null,
      claudeSessionId: inherited,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
    },
  });
  if (!started.started) return { runId: task.runId ?? "", delivered: false, withheld: false, reason: `the message could not start a run (${started.reason})` };
  adoptPendingTaskCancel(taskId, newRunId);
  if (task.column !== "running") {
    await emitGlobal({ kind: "column", taskId, runId: newRunId, column: "running", prev: task.column, ts: now });
  }
  const kind: AgentKind = harness?.kind ?? "claude-code";
  const onChunk = makeChunkHandler(newRunId, taskId, kind, task.mode);
  onChunk("user", normalizeUserText(line), row.id);
  const live = startRunOnLiveHost(taskId, { runId: newRunId, msg: row.id, text: line, onChunk });
  if (!live) {
    // The host went away in between: the same run starts through a new host.
    if (!(await relaunchSdkRun(task, newRunId, row.id, line, { claimed: true }))) {
      await failSdkRunStart(task, newRunId, "the agent host went away before it took the message");
      return { runId: newRunId, delivered: false, withheld: false, reason: "the agent host went away before it took the message" };
    }
    return { runId: newRunId, delivered: true };
  }
  await runs.setHostId(newRunId, live.hostId);
  registerActiveRun(newRunId, taskId, task, live.agent);
  attachDoneHandler(newRunId, taskId, live.agent);
  try {
    await live.deliver();
  } catch (err) {
    console.warn(`[agetor] the agent host did not take the message of run ${newRunId}:`, err);
    // The host is not trusted with the conversation any more: it ends, and the same run starts again through a new
    // host with the same message (once: the second failure is the message's, which goes to the tray).
    await live.abandon();
    if (await relaunchSdkRun(task, newRunId, row.id, line, { claimed: true })) return { runId: newRunId, delivered: true, pending: true };
    const reason = `the agent host did not take the message: ${err instanceof Error ? err.message : String(err)}`;
    await failSdkRunStart(task, newRunId, reason);
    return { runId: newRunId, delivered: false, withheld: false, reason };
  }
  return { runId: newRunId, delivered: true };
}

/** §3.3 row 8: the host is dead and its log has no end for the run: orphaned, the card to Ready. */
function orphanSdkRun(row: { id: string; task_id: string }, prevColumn: ColumnId | null): void {
  active.delete(row.id);
  void (async () => {
    const now = Date.now();
    await op("orchestrator.orphanRuns", [[{ id: row.id, task_id: row.task_id, copilot: false }], now, "orphaned — the agent host stopped while Agetor was closed"]);
    await emitGlobal({ kind: "run-status", taskId: row.task_id, runId: row.id, status: "orphaned", ts: now });
    if (prevColumn === "running") await emitGlobal({ kind: "column", taskId: row.task_id, runId: null, column: "ready", prev: prevColumn, ts: now });
    await moveToTray(row.task_id, { hostMayRead: false });
  })().catch((err: unknown) => console.warn(`[agetor] orphaning run ${row.id} failed:`, err));
}

type StaleRunRow = Awaited<ReturnType<typeof runningRunRows>>[number];
function runningRunRows(): Promise<Array<{ id: string; task_id: string; tmux_session: string | null; claude_session_id: string | null; agent: string; started_at: number }>> {
  return op("orchestrator.runningRuns", []);
}

/**
 * §3.3, first pass, for a `running` run whose row names a host (or, with the switch on, a run with neither a host nor
 * a terminal session). Returns whether the run is handled (registered, or restarted); false means orphan it.
 */
async function bootSdkRun(
  row: StaleRunRow,
  hostId: string | null,
  awaitingTrust: boolean,
  task: Task | null,
  orphan: (row: StaleRunRow) => void,
): Promise<boolean> {
  if (!task) return false;
  const harness = await resolveHarness(task.agent);
  if (!harness || harness.kind !== "claude-code") return false;
  const sent = (await queuedInputs.listByState(["sending"])).filter((m) => m.taskId === row.task_id && m.echoedRunId === row.id);
  const first = sent.find((m) => m.source === "launch") ?? sent[0] ?? null;
  const restart = async (): Promise<boolean> => {
    // Row 6: nothing logged for the message. Start the same run once with the same message.
    // A run that waited for the user's answer to the folder-trust card never launched anything: asking again is not a
    // second attempt at the message (`awaitingTrust`), so it is not counted and not refused for it.
    if (!first || (!awaitingTrust && first.attempts >= 2)) return false;
    if (awaitingTrust) {
      // The relaunch waits for the user's answer to the card, and boot must not: every route (the card's own answer
      // included) waits for the boot gate. The run is followed in the background; a failure to start it orphans it.
      void relaunchSdkRun(task, row.id, first.id, first.expanded, { claimed: false, awaitingTrust: true })
        .then((started) => {
          if (!started) orphan(row);
        })
        .catch((err: unknown) => {
          console.warn(`[agetor] asking again for trust in run ${row.id} failed:`, err);
          orphan(row);
        });
      return true;
    }
    return relaunchSdkRun(task, row.id, first.id, first.expanded, { claimed: false });
  };
  /** The host this run started, if one exists: by its state file, or (not up yet) by the `.launch` that names the run. */
  const hostOfRun = async (): Promise<string | null> => {
    for (const h of await listHosts(dataDir)) {
      if (h.hasState) {
        const st = readHostState(dataDir, h.id);
        if (st.kind === "ok" && st.state.mode === "claude-sdk" && st.state.runId === row.id) return h.id;
      } else if (h.hasLaunch && launchFileRunId(h.id) === row.id) {
        return h.id;
      }
    }
    return null;
  };
  const cwd = task.worktreePath ?? task.workdir;
  const onChunk = makeChunkHandler(row.id, row.task_id, "claude-code", task.mode);
  /** Follow the run's host (alive, unknown or dead with a log): the session settles it from the host's records alone. */
  const attach = async (id: string, late: boolean): Promise<boolean> => {
    const attached = await attachSdkRun({
      taskId: row.task_id,
      runId: row.id,
      hostId: id,
      cwd,
      sessionId: row.claude_session_id ?? "",
      readConfigDir: claudeConfigDirFor(harness),
      onChunk,
      onSessionId: (sessionId) => queueRunPatch(row.id, { claudeSessionId: sessionId }),
      msgIds: sent.map((m) => m.id),
      onOrphan: () => orphan(row),
    });
    if (attached.kind === "never-started") {
      await endHostLeftovers(dataDir, id).catch(() => undefined);
      await cleanupHostFiles(dataDir, id, { allRunsSettled: true }).catch(() => undefined);
      return await restart();
    }
    if (awaitingTrust) sdkBootHooks.onAwaitingTrust({ taskId: row.task_id, runId: row.id, hostId: id });
    // Registered in `active` BEFORE the replay starts (attachDoneHandler begins it), so a settle finds its run.
    registerActiveRun(row.id, row.task_id, task, attached.agent);
    if (!late) bootLimitHold.add(row.id);
    attachDoneHandler(row.id, row.task_id, attached.agent);
    onChunk("status", attached.liveness.kind === "dead" ? "reading what the agent host logged while agetor was away" : attached.liveness.kind === "unknown" && late ? "the agent host is still starting — reconnecting" : "reconnected to the agent host after agetor restart");
    return true;
  };
  if (hostId === null) {
    // The core ended between the run's write and the host's id being recorded: a host this run started, if any, is
    // adopted by its state file or its `.launch` (a host not up yet is row 5, "unknown (starting)": followed, and
    // the registry decides when it is dead); otherwise the run starts again.
    const found = await hostOfRun();
    if (found !== null) {
      hostId = found;
      await runs.setHostId(row.id, found);
    } else {
      if (!sdkDriverEnabled()) return false;
      if (!first || (!awaitingTrust && first.attempts >= 2)) return false;
      if (!(await taskHasUnverifiedHost(task.id))) return await restart();
      // A host of this task whose state is not known yet (row 5): the run stays; the registry is asked again, with a
      // bounded backoff, until that host is dead (start the run again, once) or has started (follow it). Never a failed run.
      void (async () => {
        let delay = 200;
        for (;;) {
          await new Promise((r) => setTimeout(r, delay));
          delay = Math.min(delay * 2, 2000);
          const current = await runs.get(row.id).catch(() => null);
          if (!current || current.status !== "running" || (await tasks.get(row.task_id).catch(() => null)) == null) return;
          const started = await hostOfRun();
          if (started !== null) {
            await runs.setHostId(row.id, started);
            if (!(await attach(started, true))) orphan(row);
            return;
          }
          if (await taskHasUnverifiedHost(task.id)) continue;
          if (!(await restart())) orphan(row);
          return;
        }
      })().catch((err: unknown) => console.warn(`[agetor] following the agent host of run ${row.id} failed:`, err));
      onChunk("status", "the agent host is still starting — reconnecting");
      return true;
    }
  }
  return await attach(hostId, false);
}

/** The run id a host's `.launch` names; null when there is no such file or it can't be read. */
function launchFileRunId(hostId: string): string | null {
  try {
    const l = JSON.parse(readTextNoFollow(hostPaths(dataDir, hostId).launch, { maxBytes: 1 << 20 })) as { runId?: unknown };
    return typeof l.runId === "string" ? l.runId : null;
  } catch {
    return null;
  }
}

/** Whether a host of this task is alive or not verified dead (what `launchHost` refuses on): then a start must wait, never fail. */
async function taskHasUnverifiedHost(taskId: string): Promise<boolean> {
  const { owned, ambiguous } = await findHostsOfTask(dataDir, taskId);
  for (const id of owned) {
    if ((await hostLiveness(dataDir, id)).kind !== "dead") return true;
  }
  for (const id of ambiguous) {
    if ((await hostLiveness(dataDir, id, { startingGraceMs: 0 })).kind !== "dead") return true;
  }
  return false;
}

/** Whether every host of the task is verified dead (none left counts as dead). A host alive, or not verified either way, is not. */
async function taskHostIsDead(taskId: string): Promise<boolean> {
  const { owned, ambiguous } = await findHostsOfTask(dataDir, taskId).catch(() => ({ owned: [] as string[], ambiguous: [] as string[] }));
  const latest = (await runs.latestForTask(taskId).catch(() => null)) as (Run & { hostId?: string | null }) | null;
  const ids = new Set([...owned, ...ambiguous, ...(latest?.hostId ? [latest.hostId] : [])]);
  for (const id of ids) {
    const l = await hostLiveness(dataDir, id, { startingGraceMs: 0 }).catch(() => null);
    if (l === null || l.kind !== "dead") return false;
  }
  return true;
}

/** Pending attaches of held hosts the boot pass could not reach, per task. */
const heldHostRetries = new Map<string, ReturnType<typeof setTimeout>>();

/** The fixed steps of the pause between two attach attempts of a held host (the last one repeats). */
const HELD_HOST_RETRY_STEPS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * A held task whose host is alive but was not attached at boot: try again, pausing longer each time, until the host is
 * attached (its log is replayed and `holdChanged` decides the card), the host is verified dead (then the hold is over and
 * the card is released) or the task is no longer held. No attempt count ends the wait: the host's commands still run.
 */
function retryHeldHostAttach(taskId: string, attempt: number): void {
  if (heldHostRetries.has(taskId)) return;
  const pause = HELD_HOST_RETRY_STEPS_MS[Math.min(attempt, HELD_HOST_RETRY_STEPS_MS.length) - 1]!;
  const timer = setTimeout(() => {
    heldHostRetries.delete(taskId);
    void (async () => {
      if (hasSdkSession(taskId) || deletingTaskIds.has(taskId)) return;
      const task = await tasks.get(taskId);
      if (!task || task.archivedAt != null || task.column !== "running") return;
      if (await taskHostIsDead(taskId)) {
        await orphanRunningSubagents(taskId);
        return;
      }
      await reconcileSdkHostFiles(new Set(), taskId);
      if (!hasSdkSession(taskId)) retryHeldHostAttach(taskId, attempt + 1);
    })().catch((err: unknown) => {
      console.warn(`[agetor] attaching the host of held task ${taskId} again failed:`, err);
      retryHeldHostAttach(taskId, attempt + 1);
    });
  }, pause);
  timer.unref?.();
  heldHostRetries.set(taskId, timer);
}

/**
 * §3.3, second pass: every host file no `running` run claimed. A Claude task's host is replayed (the turns after the
 * last settled run open continuation runs, settled in order) and, when alive, stays connected; a stray file, or a
 * host whose task is gone, is ended and deleted. Other host kinds are theirs to reconcile.
 */
async function reconcileSdkHostFiles(claimed: ReadonlySet<string>, onlyTask?: string): Promise<void> {
  for (const h of await listHosts(dataDir).catch(() => [])) {
    if (claimed.has(h.id)) continue;
    try {
      const st = readHostState(dataDir, h.id);
      if (onlyTask !== undefined && (st.kind !== "ok" || st.state.taskId !== onlyTask)) continue;
      if (st.kind !== "ok") {
        // A log or a launch file (it holds the agent's environment) with no state file, of a host that is dead: a stray (F25).
        if (!h.hasState && (h.hasLog || h.hasLaunch) && (await hostLiveness(dataDir, h.id)).kind === "dead") {
          await cleanupHostFiles(dataDir, h.id, { allRunsSettled: true, withTask: true });
        }
        continue;
      }
      if (st.state.mode !== "claude-sdk") continue;
      const task = st.state.taskId ? await tasks.get(st.state.taskId) : null;
      if (!task || task.archivedAt != null) {
        await stopHost(dataDir, h.id, { force: true }).catch(() => undefined);
        await cleanupHostFiles(dataDir, h.id, { allRunsSettled: true, withTask: true });
        continue;
      }
      const harness = await resolveHarness(task.agent);
      if (!harness || harness.kind !== "claude-code") continue;
      const last = (await runs.latestForTask(task.id)) as (Run & { hostId?: string | null }) | null;
      registeredRunTasks.set(task.id, { agent: task.agent, mode: task.mode });
      const idle = await attachIdleSdkHost({
        taskId: task.id,
        hostId: h.id,
        cwd: task.worktreePath ?? task.workdir,
        sessionId: last?.claudeSessionId ?? "",
        readConfigDir: claudeConfigDirFor(harness),
      });
      idle.begin();
    } catch (err) {
      console.warn(`[agetor] reconciling agent host ${h.id} failed:`, err);
      // The host may be alive with work of a held card: attach it again later (this is a no-op unless the task is held).
      const st = readHostState(dataDir, h.id);
      if (st.kind === "ok" && st.state.taskId && onlyTask === undefined) retryHeldHostAttach(st.state.taskId, 1);
    }
  }
}
