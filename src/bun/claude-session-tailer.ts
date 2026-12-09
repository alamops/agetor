/**
 * The Claude session-file side of the Claude driver, with no knowledge of
 * where the agent runs.
 *
 * `claude-tmux.ts` used to mix two jobs: driving the interactive REPL inside
 * tmux, and reading what Claude writes to its session JSONL (the transcript).
 * This module is the second job. It owns the turn slots, the continuation
 * runs a background task or a terminal message opens, the drain at a turn
 * end, the stall watch, the replay of a finished transcript, the compaction
 * and local-command handling of each line, the session-id stamp, and the
 * moves of the conversation to a new file (`/clear`). Everything about the
 * agent's own process (is it alive, what is its pid, interrupt it, end it) is
 * behind `SessionBackend`. tmux is the first backend (`claude-tmux.ts`); the
 * Agent SDK host is the second.
 *
 * It imports nothing from `tmux-control.ts` or `tmux-attach.ts`, and reads
 * the transcript only through the no-follow helpers: the file lives under
 * Claude's config directory, not inside a task directory.
 */

import {
  existsSync,
  watch as fsWatch,
  type FSWatcher,
  readSync as fsReadSync,
  closeSync as fsCloseSync,
  statSync as fsStatSync,
} from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { tasks } from "./db-async.ts";
import {
  attachSubagentWatcher,
  orphanRunningSubagents,
  subagentActivityWithin,
  type SubagentWatcherHandle,
} from "./claude-subagents.ts";
import { createAdaptiveDeathWatch, type AdaptiveDeathWatchHandle } from "./session-liveness.ts";
import { openReadNoFollow, READ_NOFOLLOW } from "./no-follow.ts";
import type { ContinuationTrigger } from "../shared/types.ts";
import {
  SESSION_DIED_STATUS_PREFIX,
  TURN_STALLED_STATUS_PREFIX,
  TURN_STALL_RESUMED_STATUS_PREFIX,
} from "../shared/types.ts";
import type {
  ChunkHandler,
  ContinuationHooks,
  ContinuationRunFactory,
  LocalSettingInfo,
  SpawnedAgent,
} from "./agent-types.ts";
import {
  CLAUDE_API_ERROR_STATUS_PREFIX,
  extractLocalCommandStdout,
  extractTaskNotificationAgentId,
  isContinuationContentEvent,
  isEndOfTurnEvent,
  isEndTurnContinuation,
  isInterruptUserEvent,
  isLocalCommandStdoutEvent,
  mapParsedEventToChunks,
  parseLocalCommandLine,
  syntheticNotificationUuid,
  taskNotificationContent,
  userLineHasHumanContent,
  type JsonlReplayLine,
  type ParsedJsonlEvent,
} from "./claude-transcript.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * Orchestrator injection seams.
 *
 * The orchestrator (server-side, imports this module) needs to reach INTO a
 * live tmux-driven session at a few points this module can't decide on its
 * own: which task a stray content line belongs to, whether a task is being
 * held open for background agents, and when a background task/agent settles.
 * Rather than import orchestrator.ts here (a cycle — orchestrator already
 * imports claude-tmux for spawn/sendTurn/etc.), each seam is a module-level
 * setter the orchestrator calls once at startup, mirroring the `emitFn` /
 * `settleFn` pattern in claude-subagents.ts. All three default to null
 * (no-op), so this file's behavior is byte-for-byte unchanged until
 * something wires them up.
 * ────────────────────────────────────────────────────────────────────────── */

let continuationRunFactory: ContinuationRunFactory | null = null;
export function setContinuationRunFactory(
  fn: ContinuationRunFactory | null,
): ContinuationRunFactory | null {
  const prev = continuationRunFactory;
  continuationRunFactory = fn;
  return prev;
}

/**
 * Open a continuation run through the factory the orchestrator installed.
 * The fake claude driver uses this for the `continue-then-done` handoff
 * marker so an e2e pipeline can reproduce a background-task continuation
 * without a live JSONL tail. Returns null when nothing is installed or the
 * factory declines the task (unknown, archived, not claude-code).
 * `trigger` defaults to `"notification"` — the background-task wording the
 * fake driver's handoff scenario reproduces.
 */
export function openContinuationRun(
  taskId: string,
  trigger: ContinuationTrigger = "notification",
): ContinuationHooks | null {
  return continuationRunFactory?.(taskId, trigger) ?? null;
}

/**
 * Predicate the orchestrator installs to answer "is this task being held
 * open for background agents right now?" (the #92 hold: the main run
 * already resolved but the kanban card stays in `running` while subagents
 * finish). `startDeathWatch` keeps polling `tmux has-session` while this is
 * true even though `turnInFlight` is false — otherwise a session dying
 * mid-hold would never be detected until the next boot's reconciliation.
 * Returns `false` (via the `?.` at call sites) when unset, so death-watch
 * gating is byte-for-byte unchanged until this is wired.
 */
let heldSessionProbe: ((taskId: string) => boolean) | null = null;
export function setHeldSessionProbe(
  fn: ((taskId: string) => boolean) | null,
): ((taskId: string) => boolean) | null {
  const prev = heldSessionProbe;
  heldSessionProbe = fn;
  return prev;
}

/** Call `heldSessionProbe`, never letting a throwing probe reach the death
 *  watch — mirrors `fireBackgroundTaskSettled` just below: the probe runs
 *  orchestrator DB reads we don't control (SQLite can transiently throw,
 *  e.g. "database is busy"), and a bad read must not crash the poll tick.
 *  Treats a throw as "not held", the same as the unset (`null`) case. */
function heldProbeSafe(taskId: string): boolean {
  try {
    return heldSessionProbe?.(taskId) ?? false;
  } catch (e) {
    console.error(`[claude-tmux] heldSessionProbe threw for task ${taskId}:`, e);
    return false;
  }
}

/**
 * Predicate the orchestrator injects to answer "what run id is currently
 * in flight (i.e. tracked in the orchestrator's own `active` map) for this
 * task?" — `null` when none. `signalSubagentApiError` uses this to guard
 * against a STALE async subagent (spawned by an OLDER run) erroring while a
 * NEWER run is in flight on the same tmux session: `TurnSlot` carries no
 * run id of its own (it's just `{ onChunk, resolve, reject }`), so there is
 * no way to answer "which run does the live turn belong to" from
 * `TailerState` alone — the orchestrator's `active` map (keyed by run id)
 * is the only place that association lives. Mirrors `heldSessionProbe`
 * exactly: installed as a *module-level* side effect of importing
 * `orchestrator.ts` (not lazily on first use), `null` until then. In
 * production that import always happens (`index.ts` pulls it in at boot), so
 * "unset" is not a reachable production state — it only shows up when a unit
 * test drives `signalSubagentApiError` directly without ever importing
 * `orchestrator.ts`. Because `bun test` shares one module cache across every
 * file in a run, importing `orchestrator.ts` from *any* test file installs
 * this probe for the rest of the process — so a test that wants "no probe"
 * semantics can only get that reliably when run in isolation. Tests that
 * exercise this gate should install an explicit matching (or mismatching)
 * probe via `setActiveRunProbe` and restore the previous value afterward,
 * rather than assuming the ambient value is `null`. */
let activeRunProbe: ((taskId: string) => string | null) | null = null;
export function setActiveRunProbe(
  fn: ((taskId: string) => string | null) | null,
): ((taskId: string) => string | null) | null {
  const prev = activeRunProbe;
  activeRunProbe = fn;
  return prev;
}

/** Call `activeRunProbe`, never letting a throwing probe reach the tailer's
 *  api-error callback — same rationale as `heldProbeSafe`. Only meaningful
 *  to call once the caller has confirmed `activeRunProbe` is non-null (a
 *  throw mid-call still degrades to "no active run", not "unset"). */
function activeRunProbeSafe(taskId: string): string | null {
  try {
    return activeRunProbe?.(taskId) ?? null;
  } catch (e) {
    console.error(`[claude-tmux] activeRunProbe threw for task ${taskId}:`, e);
    return null;
  }
}

/**
 * Handler the orchestrator installs to learn that a background task/agent
 * named in a task-notification JSONL line has settled — or, for a Monitor,
 * merely reported an ordinary event — so it can flip the matching
 * `subagents` row and re-check the hold predicate above. Fired from
 * `dispatchLine` whenever a task-notification's `<task-id>` can be parsed
 * out of the line — tolerant by design: when no id is found the call is
 * simply skipped, since session death and boot reconciliation are
 * independent settle signals that don't depend on this one firing. The
 * third argument is the notification's raw payload: a background shell or
 * Task-tool agent's `<task-id>` is only ever seen once, on completion, but a
 * Monitor reuses the exact same envelope for every intermediate event and
 * again for its terminal one — the callee needs the body to tell the two
 * apart instead of treating every naming of the id as a completion receipt.
 */
type BackgroundTaskSettledFn = (
  taskId: string,
  agentId: string,
  body: string,
  lineTimestampMs?: number | null,
) => void | Promise<void>;
let backgroundTaskSettledFn: BackgroundTaskSettledFn | null = null;
export function setBackgroundTaskSettledHandler(
  fn: BackgroundTaskSettledFn | null,
): BackgroundTaskSettledFn | null {
  const prev = backgroundTaskSettledFn;
  backgroundTaskSettledFn = fn;
  return prev;
}

/** Call the background-task-settled hook, never letting a throwing hook
 *  reach the tailer — mirrors `fireSettle` in claude-subagents.ts; the hook
 *  runs orchestrator logic we don't control, and a bad handler must not
 *  take the JSONL tail down. */
function fireBackgroundTaskSettled(
  taskId: string,
  agentId: string,
  body: string,
  lineTimestampMs: number | null = null,
): void {
  try {
    // The handler's DB work is async: the tailer does not wait for it (and its
    // own ordering is the handler's concern), but a rejection must be logged.
    const pending = backgroundTaskSettledFn?.(taskId, agentId, body, lineTimestampMs);
    if (pending) {
      void pending.catch((e: unknown) => {
        console.error(`[claude-tmux] background-task-settled hook rejected for task ${taskId}:`, e);
      });
    }
  } catch (e) {
    console.error(`[claude-tmux] background-task-settled hook threw for task ${taskId}:`, e);
  }
}

/**
 * How long after `mirrorModelViaPicker`'s session-only confirm keystroke a
 * `/model` outcome is still attributed to agetor's own mirror
 * (`LocalSettingInfo.viaMirror`).
 *
 * Sized off the mirror's own choreography, not guessed: the confirm key is
 * sent, `autoConfirmSlashModal` then polls for `Switch model?` for up to
 * `SLASH_CONFIRM_WINDOW_MS`, the user answers it (or agetor auto-confirms),
 * and only then does claude write the `<local-command-stdout>` line the JSONL
 * tailer has to notice and dispatch. 15 s covers that chain with room for a
 * slow write/tail without being so wide that an unrelated bare `/model` +
 * Esc a minute later could still be credited to the mirror. Erring long is
 * the cheaper mistake in only one direction — a mis-attributed sync writes
 * the model claude actually kept, whereas a mis-attributed SKIP would leave
 * the row disagreeing with a switch the user really did decline — but both
 * are corrected by the next real outcome, so the window stays tight.
 */
export const MODEL_MIRROR_ATTRIBUTION_MS = 15_000;

/**
 * Handler the orchestrator installs to learn that claude itself just
 * resolved a `/model` or `/effort` local command — fired from
 * `dispatchLine` on that command's own `<local-command-stdout>` line,
 * regardless of which path drove it (a typed `/model x` / `/effort x`, a
 * picker/slider/confirm card answer, the orchestrator's own dropdown
 * mirror via `sendSlashCommand`, or a terminal-side change the user made
 * directly) — so `task.model`/`task.effort` can be kept in sync with
 * claude's own record of the outcome rather than trusting whichever
 * agetor-side action triggered it. Mirrors `backgroundTaskSettledFn`
 * exactly.
 */
let localSettingChangedFn: ((taskId: string, info: LocalSettingInfo) => void) | null = null;
export function setLocalSettingChangedHandler(
  fn: ((taskId: string, info: LocalSettingInfo) => void) | null,
): ((taskId: string, info: LocalSettingInfo) => void) | null {
  const prev = localSettingChangedFn;
  localSettingChangedFn = fn;
  return prev;
}

/** Call the local-setting-changed hook, never letting a throwing hook
 *  reach the tailer — mirrors `fireBackgroundTaskSettled` immediately
 *  above; the hook runs orchestrator logic (a DB write) we don't control,
 *  and a bad handler must not take the JSONL tail down. */
function fireLocalSettingChanged(taskId: string, info: LocalSettingInfo): void {
  try {
    localSettingChangedFn?.(taskId, info);
  } catch (e) {
    console.error(`[claude-tmux] local-setting-changed hook threw for task ${taskId}:`, e);
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * The backend: where the agent runs.
 * ────────────────────────────────────────────────────────────────────────── */

/** Tri-state liveness of the agent's host — the safe signal for the death watch.
 *  `unreachable` is the "unknown" answer: the probe itself failed, which says
 *  nothing about the agent and must never be treated as a death. */
export type SessionLiveness = "alive" | "gone" | "unreachable";

/**
 * What the tailer needs from whatever runs the agent. The transcript reader
 * never reaches into tmux or the SDK host itself; a driver hands it one of
 * these. A backend object is per session, so it may keep probe state (the
 * tmux one caches the pane pid).
 */
export interface SessionBackend {
  /** Short name for logs and tests: `"tmux"`, `"sdk-host"`. */
  readonly kind: string;
  /** How status lines name the host: `tmux session agetor-ab12cd34`. */
  describe(): string;
  /** One liveness probe. The death watch counts only `gone` answers. */
  liveness(): Promise<SessionLiveness>;
  /** Pid of the agent process, or null when it can't be read. */
  agentPid(): number | null | Promise<number | null>;
  /** Stop the running turn and leave the session usable. */
  interrupt(): Promise<void>;
  /** End the session for good. */
  close(): Promise<void>;
  /** Push-synced liveness hint: true / false when the host tracks the session
   *  itself, null when it doesn't. Lets the death watch back off its polling. */
  controlKnownAlive?(): boolean | null;
  /** Call `onGone` the moment the host reports the session gone; returns the
   *  unsubscribe. */
  subscribeGone?(onGone: () => void): () => void;
  /** Extra text for the stall status line (the tmux backend names the pane
   *  and quotes its last lines). Empty when there is nothing to add. */
  stallHint?(): string;
}

/** The backend of a state that has no host: a replay of a finished
 *  transcript, or a synthetic state in a test. Nothing is ever interrupted or
 *  closed, and liveness is unknown. */
export const DETACHED_BACKEND: SessionBackend = {
  kind: "detached",
  describe: () => "session",
  liveness: async () => "unreachable",
  agentPid: () => null,
  interrupt: async () => {},
  close: async () => {},
};

/** What a driver plugs into the tailer around the common machinery. */
export interface TailerDriver {
  /** Armed by `attachTailer` after the poll backstop and before the death
   *  watch (tmux: the pane scraper). */
  onAttach?(): void;
  /** Stops driver-owned timers when the session dies or is disposed. */
  stopTimers?(): void;
  /** The control handle of a continuation run the tailer adopts. Default:
   *  `backend.interrupt()` for kill, no input. */
  agentFor?(done: Promise<number>): SpawnedAgent;
  /** Whether a line is the transcript's record of a message the driver itself sent (an SDK session writes every one of
   *  them). Such a line is never "claude continuing on its own": it opens no continuation run (T33 F-B). */
  ownsLine?(evt: ParsedJsonlEvent): boolean;
  /**
   * Whether this raw line uuid is the id of a message the driver itself sent. Such a line keeps its bare uuid after a
   * `switchFile` (it is not tagged with the file): the driver saved the message's echo under that id, and the transcript's
   * own line for it must be the same row, not a second one.
   */
  ownsMessageId?(uuid: string): boolean;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Per-session transcript state.
 * ────────────────────────────────────────────────────────────────────────── */

/** The transcript half of a Claude session. A driver's own session state
 *  extends it (`SessionState` in `claude-tmux.ts`). */
export interface TailerState {
  taskId: string;
  /** Absolute path to the JSONL we tail for structured output. */
  jsonlPath: string;
  /** Byte offset cursor into jsonlPath; advanced as we read. */
  offset: number;
  /** Active fs.watch handle on jsonlPath. */
  watcher: FSWatcher | null;
  /** Periodic poll timer that flushes appended JSONL bytes — backstop for
   *  fs.watch on macOS, which silently drops notifications on slow append
   *  streams. Without this, after the first event we'd never see the rest.
   *  Self-rescheduling `setTimeout` (see `armPollTimer`) rather than a fixed
   *  `setInterval` — the cadence backs off from `POLL_FAST_MS` to
   *  `POLL_SLOW_MS` once `lastActivityAt` has been quiet for
   *  `POLL_IDLE_AFTER_MS`, and snaps back on the next activity. */
  pollTimer: ReturnType<typeof setTimeout> | null;
  /** `Date.now()` stamp of the last time this session "showed life": JSONL
   *  bytes appended (`flush`), a scraped tmux pane change (`scrapeOnce`), a
   *  turn starting (`sendTurn` / the deferred-prompt paste in
   *  `spawnClaudeViaTmux`), a turn settling (`popEndOfTurn`), or a folded-in
   *  follow-up paste (`pasteFollowUp`). Initialized to the construction time
   *  in `makeTailerState`, so a freshly spawned or reattached session starts
   *  its idle clock at "now" rather than epoch 0. Two consumers: the exported
   *  `sessionIdleInfo` (the reaper's idle signal, T4/orchestrator.ts) and the
   *  `pollTimer`'s own self-throttle just above. */
  lastActivityAt: number;
  /** FIFO of turns waiting for end_turn. The head is the active turn —
   *  events flowing through the JSONL belong to it until end_turn fires,
   *  at which point we shift it off and the next turn becomes active.
   *  Lets the user pipeline follow-up messages while claude is still
   *  mid-response: each new send pastes the prompt into tmux (claude
   *  queues it in its TUI input buffer) and pushes a slot here. */
  turnQueue: TurnSlot[];
  /** Most recently popped slot's chunk handler. Between turns claude
   *  sometimes appends a trailing `system` / `permission-mode` / `summary`
   *  event that logically belongs to the turn that just ended; without a
   *  hangover handler those events would land on a `() => {}` no-op and
   *  vanish. Cleared when a new slot enters the queue. */
  lastChunk: ChunkHandler | null;
  /** Set of JSONL line uuids we've already dispatched on this session. Empty
   *  for fresh `spawnClaudeViaTmux` sessions; pre-seeded from `run_events`
   *  on reattach so a re-read from offset 0 doesn't double-emit events that
   *  already landed in the DB during the previous agetor process. */
  seenLineUuids: Set<string>;
  /**
   * Line uuids persisted on the run being reattached. Undefined means "not
   * provided" — a dedup-hit `end_turn` still stages, which is today's
   * crash-before-status-update behavior. An empty set means "this run has
   * no persisted uuids", so a historical `end_turn` that lives only on
   * another run (an imported seed run) dedups and does not stage.
   */
  currentRunLineUuids?: Set<string>;
  /** Fires when a JSONL line ends a turn and the turnQueue is empty (no
   *  awaiter to pop). Reattached runs install this so the orchestrator can
   *  flip the run row to `succeeded` even though no in-process promise is
   *  waiting on `done`. Cleared after the first fire. Untouched on freshly-
   *  spawned sessions (those resolve via the turn slot's promise instead). */
  onEndOfTurn: (() => void) | null;
  /**
   * Most recently observed claude permission mode — canonical string from
   * the JSONL `system` / `permission-mode` events (`default` / `acceptEdits`
   * / `plan` / `bypassPermissions` / `auto` / `dontAsk`). Seeded from the
   * launch `mode` (via `toClaudeModeString`) at spawn so the plan-mode
   * safety net in `/approvals` is in force the instant the session is
   * registered; null on reattach until the JSONL replay's first
   * `system` / `permission-mode` event re-hydrates the field.
   *
   * Two consumers read this:
   *   - `cycleToMode` — computes how many Shift+Tab presses are needed
   *     to land on the target mode.
   *   - The `/approvals` route — when the value is `plan`, mutating
   *     tools skip the saved-rule fast-path and surface as approval
   *     interactions (so the user can never miss claude's plan-mode
   *     safety dialog because it bypasses our PreToolUse hook).
   */
  permissionMode: string | null;
  /**
   * The mode value of the last mode-bearing JSONL line `dispatchLine`
   * processed (or the launch/reattach seed) — the baseline handed to
   * `mapParsedEventToChunks` as `lastPermissionMode` for chip-suppression
   * purposes. Unlike `permissionMode`, this field is NEVER written from a
   * pane scrape (`cycleToModeInner`'s Shift+Tab verification writes only
   * `permissionMode`) — so when the user switches modes via the UI, this
   * field still lags the live mode until claude journals the corresponding
   * JSONL line at the next turn start, and the confirmation chip for that
   * genuinely user-initiated change is not wrongly suppressed as a "no-op"
   * repeat.
   */
  lastAnnouncedPermissionMode: string | null;
  /** Periodic poll of `tmux has-session` while a turn is in flight. Fires
   *  when the session dies unexpectedly mid-run (crash / external kill /
   *  tmux server gone) so we can settle the run and flip the card to
   *  `blocked` LIVE, instead of leaving it stranded in `running` until the
   *  next boot's `reconcileOrphans`. Armed in `attachTailer`, cleared by
   *  `disposeTailerState` and by `signalSessionDeath` itself (one-shot —
   *  a dead session never revives). */
  deathTimer: AdaptiveDeathWatchHandle | null;
  /** One-shot latch for the usage-limit notice: the pane keeps the notice up
   *  for the rest of the turn, so the scrape may see it on every tick after
   *  the first. Reset when a new turn enters the queue. */
  limitSignaledThisTurn: boolean;
  /** `Date.now()` stamp of the most recent successful JSONL append the
   *  flusher dispatched. The scraper consults it to (a) suppress
   *  matches that happened while claude was actively writing (the
   *  "prompt" is probably transient list output, not a stable modal)
   *  and (b) cheaply detect a truly idle session so the 1s scrape
   *  tick can self-throttle. 0 means "no append observed yet". */
  lastJsonlAppendAt: number;
  /** Floor for the stall watchdog's quiet clock: `Date.now()` of the most
   *  recent prompt delivery (spawn with embedded prompt, deferred paste,
   *  `sendTurn`, `pasteFollowUp`). The watchdog measures quiet as
   *  `now - max(lastJsonlAppendAt, stallFloorAt)` — without the floor, a
   *  turn started after a long idle gap would inherit a stale
   *  `lastJsonlAppendAt` and trip the threshold on its first tick. */
  stallFloorAt: number;
  /** Latch: the stall sentinel for the current quiet period has been emitted.
   *  Cleared (with a resume sentinel if a turn is still in flight) by
   *  `checkTurnStall` once activity returns, and reset at every prompt
   *  delivery alongside `stallFloorAt`. */
  stallFired: boolean;
  /**
   * A turn-end (`stop_reason: "end_turn"`) that has been observed but not yet
   * confirmed as real. Claude stamps `end_turn` on *every* split line of a
   * response (thinking, text, tool_use blocks) even when the message is still
   * mid-flight. We stage the signal here and fire it — calling `popEndOfTurn`
   * and emitting "turn complete" — only when the *next* JSONL line is not a
   * same-message continuation or a `tool_result` (`isEndTurnContinuation`).
   * Null when no end_turn is pending.
   */
  pendingEndTurn: {
    /** `message.id` of the staged line — used to recognise same-response
     *  split continuations (another content block of the same API call). */
    messageId: string | null;
    /** JSONL `uuid` of the staged line — forwarded as the dedup key on the
     *  "turn complete" status event. */
    uuid: string | undefined;
    /** Whether to emit the "turn complete" banner when firing. False on the
     *  reattach / dedup path where the prior process already broadcast it. */
    emitBanner: boolean;
    /** `Date.now()` when the pending was staged. Lets the idle path in
     *  `flush` fire the pending after a short grace period when no further
     *  JSONL data arrives (e.g., the end_turn line is truly the last write). */
    stagedAt: number;
  } | null;
  /** True while we're folding follow-up messages into the active run (set by
   *  `pasteFollowUp`). While set, an intermediate `end_turn` boundary does NOT
   *  pop the turn slot — claude is just moving on to a folded message, so the
   *  run stays "running" (the task doesn't bounce to `review` between folded
   *  turns). Only the idle-fire in `flush` resolves the run, once claude has
   *  been quiet for `END_TURN_IDLE_FIRE_MS`. Cleared in `popEndOfTurn` when the
   *  slot finally pops (the whole busy period is over). */
  holdUntilIdle: boolean;
  /** First whitespace-delimited token of the current turn's prompt, iff its
   *  FIRST line starts with `/` (e.g. `/skill-creator`) — null otherwise. Set
   *  by every prompt-delivery point (`sendTurn`, `pasteFollowUp`, the
   *  deferred-prompt paste and argv-prompt spawn path in
   *  `spawnClaudeViaTmux`), which lets `scrapeOnce` arm a token-matched
   *  lookout for claude's TUI rejecting the message with `Unknown command:
   *  /<token>` — no JSONL is ever written for that case, so nothing else
   *  would ever unstick the run. Cleared (a) on the next real JSONL line
   *  (`dispatchLine` — the message was delivered/ran for real), (b) when a
   *  turn resolves normally (`popEndOfTurn`), (c) on session death
   *  (`signalSessionDeath`), and (d) by `signalUnknownCommand` itself, which
   *  doubles as its one-shot re-entry guard (`scrapeOnce` only calls it while
   *  this is non-null). */
  pendingSlashToken: string | null;
  /**
   * Command token (e.g. `"/effort"`) of the MOST RECENT `<command-name>…
   * </command-name>` line `dispatchLine` has seen this session, via
   * `parseLocalCommandLine` — independent of any turn slot, so it tracks a
   * local command run by ANY path (the task's own prompt, a folded
   * `pasteFollowUp`, or the dropdown mirror's `sendSlashCommand`, none of
   * which own the head slot the same way).
   *
   * This is the identity half of the local-command settle gate: a
   * `<local-command-stdout>` line only stages a pending end_turn for the
   * HEAD SLOT when `slot.slashCommand === state.lastLocalCommandName` (see
   * `dispatchLine`'s `isLocalCommandStdoutEvent` call site) — i.e. the
   * command that just printed its stdout is the SAME command the head
   * slot's own prompt sent, not merely "some command ran while a
   * slash-prefixed prompt's turn happened to be in flight." Without this,
   * a foreign `/effort x` mirrored in while a `/implement …` (or any other
   * slash-prefixed) prompt's turn is running would settle that turn early
   * (staged `pendingEndTurn.messageId: null` defeats `isEndTurnContinuation`
   * on the very next assistant line, resolving the run `succeeded`
   * mid-work).
   *
   * Cleared to `null` the moment a stage actually fires off it (so a LATER
   * unrelated command can't match a stale name), and in `popEndOfTurn` /
   * `disposeTailerState` alongside the other slash-command staging fields.
   * Null when no command-name line has been observed yet.
   */
  lastLocalCommandName: string | null;
  /**
   * The `<command-args>…</command-args>` payload from the SAME
   * `<command-name>…</command-name>` line that set `lastLocalCommandName`
   * (via `parseLocalCommandLine` — empty string when the tag itself is
   * empty, e.g. a bare `/model` with no argument). Kept in lockstep with
   * `lastLocalCommandName`: set together, cleared together (`popEndOfTurn`,
   * the local-command settle stage, `disposeTailerState`). Forwarded as
   * `LocalSettingInfo.args` when `dispatchLine` fires the local-setting-
   * changed seam on that command's own `<local-command-stdout>` line — see
   * `fireLocalSettingChanged`. Null when no command-name line has been
   * observed yet (distinct from "" — an observed-but-argless command).
   */
  lastLocalCommandArgs: string | null;
  /** Watches `<sessionId>/subagents/` for background/sub agents this session
   *  spawns, tailing each into the task's event stream (tagged by subagent id)
   *  for the run panel's read-only tabs. Armed in `attachTailer` (the handle
   *  is installed synchronously, but its seed completes cooperatively in the
   *  background — `attachTailer` awaits `handle.ready` before resolving),
   *  released in `disposeTailerState`. Read-only — never touches tmux. Null
   *  until armed (and when AGETOR_TRACK_SUBAGENTS=0, `attachSubagentWatcher`
   *  returns a no-op handle whose `ready` is already resolved). */
  subagentWatcher: SubagentWatcherHandle | null;
  /**
   * Armed by `maybeAdoptContinuation` ONLY when a continuation run was
   * adopted off a task-notification line rather than genuine content — i.e.
   * we don't yet know claude will actually keep talking after the
   * background task settles, just that it noticed. `slot` is the adopted
   * turn this watchdog is guarding, checked by identity at fire time so a
   * stale timer callback (the turn already resolved a beat earlier through
   * some other path) can't double-settle it. Reset (timer replaced, same
   * slot) when another task-notification line arrives while still armed —
   * a fresh wake signal earns a fresh window. Cleared — timer cancelled,
   * field nulled — the moment real content reaches the adopted turn
   * (`dispatchLine`), when that turn resolves through the normal end-turn
   * machinery (`popEndOfTurn`), on an unexpected session death
   * (`signalSessionDeath`), and on teardown (`disposeTailerState`), mirroring
   * how `deathTimer` / `scrapeTimer` / `pollTimer` are handled in those same
   * places. Content-triggered adoption arms nothing — real content already
   * arrived, so there's nothing to wait for. Null when not armed. */
  continuationWatchdog: { timer: ReturnType<typeof setTimeout>; slot: TurnSlot } | null;
  /** Re-entry guard for the tailer's per-line dispatch loops. Incremented
   *  (try/finally) around the loops of async `flush`, `flushSync` and
   *  `drainSessionJsonl`, so it is `> 0` exactly while some line of this
   *  session is mid-`dispatchLine`. `drainSessionJsonl` is a no-op in that
   *  window: a sync read from inside a dispatch loop would advance
   *  `offset` past bytes whose earlier lines the outer loop has not
   *  dispatched yet, and dispatch the later lines first. */
  dispatchDepth: number;
  /**
   * `Date.now()` at the moment `mirrorModelViaPicker` last sent the picker's
   * session-only confirm key (`s`) into this session — i.e. the last time
   * AGETOR ITSELF drove a `/model` outcome. `0` when it never has.
   *
   * Read at exactly one place: the local-setting-sync seam in `dispatchLine`,
   * which turns it into `LocalSettingInfo.viaMirror`
   * (`Date.now() - lastModelMirrorAt < MODEL_MIRROR_ATTRIBUTION_MS`). That
   * boolean is what lets the orchestrator tell claude's `Kept model as <X>`
   * outcome apart in the only two ways it can arise:
   *   - agetor's own mirror popped `Switch model?` and the user DECLINED it
   *     (`viaMirror` true) — the row was already written optimistically and
   *     genuinely needs correcting back to what the session kept;
   *   - the user opened a bare `/model` themselves and pressed Esc
   *     (`viaMirror` false) — claude reports the model it kept, which says
   *     NOTHING about the next-run model the user deliberately picked in the
   *     dropdown. Syncing there silently discarded that choice (live smoke:
   *     a row set to a model the 2.1.246 picker can't select, then reverted
   *     to `Sonnet 5` by a bare `/model` + Esc).
   *
   * Stamped ONLY on the `s` keystroke actually landing — not on the opening
   * `/model` paste, and not on the `target not offered` Escape exit. That
   * Escape produces the very same `Kept model as` line a user's own Esc does,
   * and it means the row's target model wasn't on offer, so it must NOT be
   * allowed to overwrite the row either.
   *
   * Reset to 0 on dispose, like every other per-session clock — a respawned
   * session must not inherit a previous process's attribution window.
   */
  lastModelMirrorAt: number;
  /** Where the agent runs. */
  backend: SessionBackend;
  /** Driver hooks around the common machinery. */
  driver: TailerDriver;
  /** The session id of the file being tailed; null when the driver never
   *  told us (a replay, a synthetic state). */
  sessionId: string | null;
  /** Null for the file the session started on. After `switchFile`, the id of
   *  the file lines are being read from: it is appended to every line uuid
   *  (`<uuid>@<fileTag>`), so a line the new file shares with an older one is
   *  a different event, not a duplicate. */
  fileTag: string | null;
  /** Bumped by `switchFile`. A read that began before a switch compares it
   *  after its await and drops what it read from the old file. */
  fileEpoch: number;
  /** True from `switchFile` until the new file has been read once: its
   *  absence is expected (Claude writes it late), not a read error. */
  awaitingFile: boolean;
  /** The session-id stamp `switchFile` owes: called once the new file exists. */
  pendingStamp: (() => void) | null;
  /** The files this conversation was read from before the current one, oldest
   *  first, most recent `MAX_PRIOR_FILES`. `hasRead` looks in them too: a
   *  message Claude read before `/clear` is still read. */
  priorJsonlPaths: string[];
  /** Bumped when the subagent watcher is (re-)armed and when the state is
   *  disposed: an arm that was waiting on the task row checks it afterwards and
   *  attaches nothing for a state that moved on. */
  subagentArmSeq: number;
}

export interface TurnSlot {
  /** Handler routes JSONL events to the run this slot represents. */
  onChunk: ChunkHandler;
  /** Resolves the SpawnedAgent.done promise on this turn's end_turn. */
  resolve: ((code: number) => void) | null;
  reject: ((err: Error) => void) | null;
  /**
   * First whitespace-delimited token of THIS turn's own opening prompt, iff
   * its first line starts with `/` (via `slashTokenOf`) — null otherwise.
   * Set at the turn's own push site: the initial spawn prompt
   * (`spawnClaudeViaTmux`'s `initialSlot`) and `sendTurn`'s fresh slot. Left
   * `null` for a slot that was never pushed FOR a human-typed prompt of its
   * own — the adopted-continuation slot (`maybeAdoptContinuation`, which
   * fires off claude's own follow-up content/notifications, not a prompt we
   * sent) and the reattach/test helper slot.
   *
   * Read by `dispatchLine` to gate the local-command settle: a
   * `<local-command-stdout>` line only ends the CURRENT head slot's turn
   * when BOTH that slot's own prompt was a slash command AND it NAMES THE
   * SAME command as the most recent `<command-name>` line
   * (`TailerState.lastLocalCommandName`) — see `isLocalCommandStdoutEvent`'s
   * call site for the full two-part check. The name comparison is the part
   * that actually matters: this field alone tells you the CURRENT turn's own
   * prompt was slash-prefixed, but not that IT is the command whose stdout
   * just printed — a task whose own prompt is `/implement …` still has this
   * field set to `/implement`, and without the name check a foreign `/effort
   * x` folded in via `pasteFollowUp` (which carries the ORIGINAL turn's slot)
   * or mirrored in via `sendSlashCommand` (which pushes no slot at all) could
   * be mistaken for that turn's own settle signal.
   */
  slashCommand: string | null;
}

export interface MakeTailerStateOpts {
  taskId: string;
  jsonlPath: string;
  offset?: number;
  turnQueue?: TurnSlot[];
  lastChunk?: ChunkHandler | null;
  seenLineUuids?: Set<string>;
  currentRunLineUuids?: Set<string>;
  onEndOfTurn?: (() => void) | null;
  permissionMode?: string | null;
  /** Defaults to `permissionMode` (or its own default of `null`) when
   *  omitted — the common case where the caller has no reason for the two
   *  fields to start out of sync. */
  lastAnnouncedPermissionMode?: string | null;
  backend?: SessionBackend;
  driver?: TailerDriver;
  sessionId?: string | null;
}

/** Build the transcript half of a session state with every timer, latch and
 *  staging buffer at its default. Does not arm anything: `attachTailer` does. */
export function makeTailerState(o: MakeTailerStateOpts): TailerState {
  return {
    taskId: o.taskId,
    jsonlPath: o.jsonlPath,
    offset: o.offset ?? 0,
    turnQueue: o.turnQueue ?? [],
    lastChunk: o.lastChunk ?? null,
    seenLineUuids: o.seenLineUuids ?? new Set(),
    currentRunLineUuids: o.currentRunLineUuids,
    onEndOfTurn: o.onEndOfTurn ?? null,
    permissionMode: o.permissionMode ?? null,
    lastAnnouncedPermissionMode: o.lastAnnouncedPermissionMode ?? o.permissionMode ?? null,
    watcher: null,
    pollTimer: null,
    deathTimer: null,
    lastActivityAt: Date.now(),
    limitSignaledThisTurn: false,
    lastJsonlAppendAt: 0,
    stallFloorAt: Date.now(),
    stallFired: false,
    pendingEndTurn: null,
    holdUntilIdle: false,
    pendingSlashToken: null,
    lastLocalCommandName: null,
    lastLocalCommandArgs: null,
    subagentWatcher: null,
    continuationWatchdog: null,
    dispatchDepth: 0,
    // Never mirrored yet. `0` is deliberately a real timestamp value rather
    // than `null`: `Date.now() - 0` is ~56 years, so the attribution window
    // reads false without a special case at the seam.
    lastModelMirrorAt: 0,
    backend: o.backend ?? DETACHED_BACKEND,
    driver: o.driver ?? {},
    sessionId: o.sessionId ?? null,
    fileTag: null,
    fileEpoch: 0,
    awaitingFile: false,
    pendingStamp: null,
    priorJsonlPaths: [],
    subagentArmSeq: 0,
  };
}

/** Stamp `lastActivityAt` to "now" — the single write site for the idle
 *  clock, called from every place a session "shows life" (see the field's
 *  doc comment on `TailerState`). Kept as a named helper (rather than
 *  inlining `Date.now()` at each call site) so the exact set of triggers is
 *  grep-able and can't silently drift out of sync with the doc comment. */
export function bumpActivity(state: TailerState): void {
  state.lastActivityAt = Date.now();
}

/** Whether a turn is currently in flight on this session — a live head slot
 *  (fresh-spawn / live-stream path) or a pending reattach `onEndOfTurn`. Only
 *  then is there a "running" run to protect from a dead session. */
export function turnInFlight(state: TailerState): boolean {
  const slot = state.turnQueue[0];
  return !!(slot && slot.resolve) || !!state.onEndOfTurn;
}

/** The control handle of a continuation run the tailer adopts: the driver's
 *  own (tmux: Ctrl+C and the paste queue), else the backend's `interrupt`. */
function agentForState(state: TailerState, done: Promise<number>): SpawnedAgent {
  const driverAgent = state.driver.agentFor?.(done);
  if (driverAgent) return driverAgent;
  return {
    kill: () => {
      void state.backend.interrupt().catch((e: unknown) => {
        console.error(`[claude-tmux] interrupt failed for task ${state.taskId}:`, e);
      });
      const err = new Error("cancelled");
      state.pendingEndTurn = null;
      for (const slot of state.turnQueue.splice(0)) slot.reject?.(err);
    },
    writeInput: () => false,
    done,
  };
}

/* ────────────────────────────────────────────────────────────────────────── *
 * JSONL discovery + tail.
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Wait until the JSONL at `target` exists. We pre-generate the session uuid
 * and hand it to claude via `--session-id`, so we know the exact filename
 * before claude has even booted — no mtime races, no freshest-file picking.
 *
 * Two-pronged wake-up: `fs.watch` on the parent directory fires whenever a
 * file is created (instant), and a low-frequency polling fallback catches
 * fs.watch misses on network-mounted homes / sandboxed FS layers where the
 * `rename` notification can be unreliable.
 */
export async function waitForJsonlAt(
  target: string,
  timeoutMs: number,
): Promise<boolean> {
  if (existsSync(target)) return true;
  const parent = path.dirname(target);
  // Claude lazily creates the parent dir on first event. fs.watch refuses
  // to attach to a non-existent path, so spin until the dir is there.
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(parent)) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (existsSync(target)) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (v: boolean) => {
      if (settled) return;
      settled = true;
      try { watcher.close(); } catch { /* already closed */ }
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      resolve(v);
    };
    const watcher = fsWatch(parent, { persistent: false }, () => {
      if (existsSync(target)) settle(true);
    });
    const pollTimer = setInterval(() => {
      if (existsSync(target)) settle(true);
    }, 250);
    const deadlineTimer = setTimeout(() => settle(false), timeoutMs);
  });
}

/**
 * Tail-cursor position for a pre-existing JSONL — used by the resume path
 * in `spawnClaudeViaTmux` to park the cursor past everything claude already
 * wrote, so historical `end_turn` markers can't pop the new turn slot and
 * flip the freshly-created run to `succeeded` before claude has processed
 * the new prompt. Returns 0 when the file doesn't exist (fresh spawn) or
 * can't be stat'd (race), letting the tailer behave like a normal cold
 * start.
 */
export function resumeJsonlOffset(jsonlPath: string): number {
  try {
    return fsStatSync(jsonlPath).size;
  } catch {
    return 0;
  }
}

/** How long a staged end_turn waits with no new JSONL data before we fire
 *  it anyway. Covers the edge case where the end_turn line is the very last
 *  write to the file (i.e., claude wrote nothing after it — no last-prompt,
 *  no mode event). Two poll cycles at the 400ms pollTimer interval. */
const END_TURN_IDLE_FIRE_MS = 800;

/** Advance the turn queue on end_turn — either pop the head slot and
 *  resolve its `done` promise (fresh-spawn / live-stream path), or fire the
 *  one-shot `onEndOfTurn` listener (reattach path, where there's no slot
 *  but the orchestrator still needs to know the run completed). */
export function popEndOfTurn(state: TailerState): void {
  // A turn settling is itself a life signal — reset the idle clock even
  // though `flush`'s JSONL-append bump already fired for the line that
  // triggered this (the reattach path fires `onEndOfTurn` with no fresh
  // append behind it, so this can't be dropped as redundant).
  bumpActivity(state);
  // The busy period (the active turn plus any folded follow-ups) is ending —
  // clear the hold so the next genuinely-sequential turn resolves normally.
  state.holdUntilIdle = false;
  // The turn resolved normally (real end_turn) — whatever was armed for the
  // unknown-command lookout no longer applies to it.
  state.pendingSlashToken = null;
  // Same reasoning: the local-command identity gate (`lastLocalCommandName`)
  // is scoped to the turn that just settled — a fresh command name has to be
  // observed again before another local-command settle can stage.
  state.lastLocalCommandName = null;
  state.lastLocalCommandArgs = null;
  // A turn resolving through the normal end-turn machinery means any
  // notification-triggered continuation watchdog has nothing left to guard
  // against — cancel it. Safe unconditionally: the watchdog is only ever
  // armed for the current queue head (see `maybeAdoptContinuation`), which
  // is exactly the slot this call is about to pop below.
  clearContinuationWatchdog(state);
  const slot = state.turnQueue[0];
  if (slot) {
    state.turnQueue.shift();
    state.lastChunk = slot.onChunk;
    const resolve = slot.resolve;
    slot.resolve = null;
    slot.reject = null;
    resolve?.(0);
  } else if (state.onEndOfTurn) {
    // Reattached run: no in-process promise to resolve, but the orchestrator
    // still needs to flip the run row to `succeeded`. Fire-once: clear
    // before calling so a follow-up turn on the same session (which would
    // never happen without a new slot being pushed first) can't re-trigger.
    const handler = state.onEndOfTurn;
    state.onEndOfTurn = null;
    handler();
  }
}

/** Fire the staged `pendingEndTurn` — emit the "turn complete" banner (if
 *  appropriate) and advance the turn queue. Called from `dispatchLine` when
 *  the next line confirms the pending was a real turn-end, from `flushSync`
 *  when a new prompt is being queued (new prompt = previous turn is over), and
 *  from `flush` when no new data has arrived for long enough to rule out a
 *  same-message continuation. */
export function firePendingEndTurn(state: TailerState): void {
  const pending = state.pendingEndTurn;
  if (!pending) return;
  state.pendingEndTurn = null;
  if (pending.emitBanner) {
    // Emit through whichever handler is active. The slot hasn't been popped
    // yet, so the active slot is still the right target.
    const onChunk = state.turnQueue[0]?.onChunk ?? state.lastChunk ?? (() => {});
    onChunk("status", "turn complete", pending.uuid);
  }
  popEndOfTurn(state);
}

/**
 * Default wait after a notification-triggered continuation adoption (see
 * `maybeAdoptContinuation`) before the watchdog gives up on ever seeing real
 * content and settles the run as succeeded (`fireContinuationWatchdog`).
 * Unlike `END_TURN_IDLE_FIRE_MS` — short enough that the 400ms `pollTimer`
 * can just check elapsed time opportunistically on every tick — ten minutes
 * is too long to poll for cheaply and too long for a unit test to wait out,
 * so this is a real `setTimeout` (armed in `armContinuationWatchdog`) with a
 * dedicated override seam, mirroring `setContinuationRunFactory` above
 * rather than a bare unexported constant.
 */
export const CONTINUATION_WATCHDOG_MS = 10 * 60_000;
let continuationWatchdogMs: number = CONTINUATION_WATCHDOG_MS;
/** Test seam for `CONTINUATION_WATCHDOG_MS`. Pass `null` to restore the
 *  default. Returns the previous value — save/restore like
 *  `setContinuationRunFactory` so one test's override can't leak into the
 *  next file's run. */
export function setContinuationWatchdogMs(ms: number | null): number {
  const prev = continuationWatchdogMs;
  continuationWatchdogMs = ms ?? CONTINUATION_WATCHDOG_MS;
  return prev;
}

/** Arm (or re-arm) the continuation watchdog for `slot` — the turn slot a
 *  notification-triggered adoption just pushed. Cancels any existing timer
 *  first so a re-arm (a second task-notification line while the first
 *  window is still ticking — see `maybeAdoptContinuation`) restarts the full
 *  window instead of stacking timers. */
export function armContinuationWatchdog(state: TailerState, slot: TurnSlot): void {
  if (state.continuationWatchdog) clearTimeout(state.continuationWatchdog.timer);
  const timer = setTimeout(() => fireContinuationWatchdog(state), continuationWatchdogMs);
  state.continuationWatchdog = { timer, slot };
}

/** Cancel the continuation watchdog, if armed. Idempotent — safe to call
 *  from every path that might settle the adopted turn, whether or not a
 *  watchdog actually happens to be ticking. */
export function clearContinuationWatchdog(state: TailerState): void {
  if (!state.continuationWatchdog) return;
  clearTimeout(state.continuationWatchdog.timer);
  state.continuationWatchdog = null;
}

/**
 * Fires `continuationWatchdogMs` after a notification-triggered adoption
 * with no real content ever landing on the adopted turn. Settles the run as
 * succeeded through the exact same machinery the `flush` idle-fire uses for
 * a genuine end_turn (`firePendingEndTurn` → `popEndOfTurn`) rather than a
 * parallel resolve path, so the slot pops and `done` resolves with 0 just
 * like a normal turn completion. If background subagents are still running,
 * the orchestrator's hold gate (unrelated to this file) keeps the card in
 * `running` regardless — this only resolves the RUN, not the task/column.
 *
 * `state.continuationWatchdog` is cleared everywhere content could prove the
 * watch unnecessary (content dispatch, normal end-turn, session death,
 * teardown), so by the time this timer callback actually runs, a non-null
 * `armed` here means content genuinely never arrived. The `turnQueue[0]`
 * identity check below is an extra belt-and-suspenders guard against a
 * timer callback that was already queued on the event loop when one of
 * those clears ran a beat too late to cancel it.
 */
export function fireContinuationWatchdog(state: TailerState): void {
  const armed = state.continuationWatchdog;
  state.continuationWatchdog = null; // one-shot regardless of outcome below
  if (!armed) return;
  if (state.turnQueue[0] !== armed.slot) return;
  armed.slot.onChunk("status", "no continuation followed the background task; settling");
  state.pendingEndTurn = { messageId: null, uuid: undefined, emitBanner: false, stagedAt: Date.now() };
  firePendingEndTurn(state);
}

/**
 * Adopt a fresh continuation run for `evt` when it's the first provably-NEW
 * line to arrive on a session with no turn in flight and nothing queued —
 * the shape a post-end_turn background-task auto-resume produces. Two
 * triggers:
 *
 *   - genuine content (`isContinuationContentEvent`) — claude is already
 *     talking again; adopt immediately, no watchdog needed.
 *   - a task-notification line (`taskNotificationContent`) — claude merely
 *     NOTICED the background work finished, not proof it will keep talking.
 *     Adopt anyway (so Stop/heartbeat/`running` are live for the whole
 *     extended-thinking window that can precede the first content line) but
 *     arm `CONTINUATION_WATCHDOG_MS` in case it never actually continues.
 *
 * Called from `dispatchLine` BEFORE the background-task settle block (which
 * can release a task-notification's hold via `maybeReleaseHeldTask`) so a
 * settle can never flip the card to `review` a beat before adoption pulls
 * it back to `running` — see the settle block's comment for the ordering
 * rationale.
 *
 * Because this now runs ABOVE the `seenLineUuids` dedup return, it carries
 * its own replay guard reproducing that exact condition: a line only
 * reaches adoption when NOT (`uuid && state.seenLineUuids.has(uuid)`). This
 * guard is what makes queue-operation notification replay-safe: `uuid` here
 * is `dispatchLine`'s already-resolved key — the JSONL line's real uuid when
 * it has one, else `syntheticNotificationUuid(notifContent)` — never the raw
 * (possibly-null) `evt.uuid`, so a replayed uuid-less notification IS
 * excluded by this guard just like any other already-seen line.
 *
 * `notifContent` is passed in by the caller (`dispatchLine` computes
 * `taskNotificationContent(evt)` once and reuses it for the settle block and
 * the synthetic-uuid derivation too) rather than recomputed here.
 */
function maybeAdoptContinuation(
  state: TailerState,
  evt: ParsedJsonlEvent,
  uuid: string | undefined,
  notifContent: string | null,
): void {
  if (uuid && state.seenLineUuids.has(uuid)) return;
  // The record of a message WE sent (an idle host re-read from its start, a folded follow-up) is no continuation.
  if (state.driver.ownsLine?.(evt)) return;

  // A second (or later) task-notification while a notification-adopted turn
  // is still waiting for real content is itself a fresh "claude noticed
  // something" signal — reset the watchdog's clock instead of letting the
  // window from the FIRST notification run out underneath a session that's
  // still clearly alive. Does not re-adopt (the turn is already in flight —
  // the eligibility guard below would reject it anyway).
  if (notifContent && state.continuationWatchdog) {
    armContinuationWatchdog(state, state.continuationWatchdog.slot);
    return;
  }

  if (
    !continuationRunFactory
    || turnInFlight(state)
    || state.turnQueue.length !== 0
    || state.onEndOfTurn
  ) {
    return;
  }
  const isNotification = notifContent !== null;
  if (!isContinuationContentEvent(evt) && !isNotification) return;

  // What started this turn, for the run's opening status line: a
  // notification; a `user` line only when it carries something a person
  // typed (`userLineHasHumanContent` — a tool_result or interrupt marker is
  // claude's own plumbing, not a turn started from the terminal); else
  // claude continued on its own.
  const trigger: ContinuationTrigger = isNotification
    ? "notification"
    : evt.type === "user" && userLineHasHumanContent(evt) ? "user" : "assistant";
  const hooks = continuationRunFactory(state.taskId, trigger);
  // A null factory result (unknown/archived task) intentionally falls
  // through to the pre-existing `lastChunk` routing in `dispatchLine` —
  // unchanged.
  if (!hooks) return;

  // slashCommand: null — this slot was never pushed for a prompt WE sent
  // (it's adopted off claude's own follow-up content or a task-notification
  // it noticed on its own), so it can never gate the local-command settle.
  const adopted: TurnSlot = { onChunk: hooks.onChunk, resolve: null, reject: null, slashCommand: null };
  const done = new Promise<number>((resolve, reject) => {
    adopted.resolve = resolve;
    adopted.reject = reject;
  });
  state.limitSignaledThisTurn = false;
  state.turnQueue.push(adopted);
  // Register the run with the orchestrator BEFORE the triggering line
  // dispatches below — the caller must be able to observe "running" before
  // the first chunk arrives, not after.
  hooks.onAdopted(agentForState(state, done));

  // Content-triggered adoption needs no watchdog — real content already
  // arrived, so there's nothing to wait for. Notification-triggered
  // adoption is a bet that claude will keep talking; arm the watchdog so a
  // continuation that never actually happens still settles instead of
  // holding the card in `running` forever.
  //
  // Not on an agent host: there the host's own `turn` record ends the adopted run, and a quiet transcript says nothing
  // about whether the host's turn is still working (a clock that ends work, §7.8).
  if (isNotification && state.backend.kind !== "sdk-host") armContinuationWatchdog(state, adopted);
}

export function dispatchLine(state: TailerState, line: string): void {
  // Any JSONL line reaching us at all is proof claude accepted the
  // last-pasted message as a real turn (an unknown-slash-command rejection
  // never writes one) — disarm the lookout so a later, unrelated pane match
  // can't misfire against a stale token.
  state.pendingSlashToken = null;
  let evt: ParsedJsonlEvent;
  try {
    evt = JSON.parse(line);
  } catch (e) {
    const handler = state.turnQueue[0]?.onChunk ?? state.lastChunk;
    handler?.("stderr", `jsonl parse error: ${(e as Error).message}`);
    return;
  }
  dispatchEvent(state, evt);
}

/** `dispatchLine` after the parse: the line as an object. `drainTranscript`
 *  calls this directly for lines it has already parsed to read their
 *  timestamp. */
function dispatchEvent(state: TailerState, evt: ParsedJsonlEvent): void {
  // After a `switchFile`, a line's dedupe id carries the file it came from.
  if (state.fileTag !== null && !(typeof evt.uuid === "string" && state.driver.ownsMessageId?.(evt.uuid))) tagLineUuid(state, evt);
  const rawUuid = typeof evt.uuid === "string" ? evt.uuid : undefined;
  // queue-operation notification lines carry `uuid: null` by design (claude
  // 2.1.x's PRIMARY shape for a background command/agent completion — see
  // `taskNotificationContent`). A falsy uuid never satisfies the
  // seenLineUuids replay guard below (nor `maybeAdoptContinuation`'s copy of
  // it), so a boot reattach replaying the JSONL from offset 0 would
  // re-dispatch the SAME notification as if it were brand new: a second,
  // phantom continuation run gets adopted, and the breadcrumb double-persists
  // into run_events (its uuid:undefined third onChunk arg defeats both the
  // in-memory dedup and the DB's `(run_id, line_uuid)` partial unique index).
  // Deriving a deterministic stand-in from the notification's own content
  // closes both holes with one key, computed once here and threaded through:
  // this dedup check, `maybeAdoptContinuation`'s replay guard, and (via
  // `mapParsedEventToChunks`, which independently derives the identical value
  // from `evt.content`) the persisted `run_events.line_uuid`.
  const notifContent = taskNotificationContent(evt);
  const uuid = rawUuid ?? (notifContent ? syntheticNotificationUuid(notifContent) : undefined);

  // Mirror the latest mode-bearing JSONL event into TailerState. `user`
  // lines are a fallback signal for `lastAnnouncedPermissionMode` only —
  // claude stamps `permissionMode` on every `user` line too, not just the
  // dedicated `system`/`permission-mode` marker lines — but they do NOT
  // write `state.permissionMode` itself (see the split below). IMPORTANT:
  // this update MUST stay above the seenLineUuids early-return. On reattach
  // the dedup set is pre-seeded from run_events, so every replayed line —
  // including mode events the prior process recorded — would otherwise be
  // silently skipped and both fields would stay null.
  //
  // Captured BEFORE the mirror writes the new value so the mapper call below
  // can compare "what the event says" against "what we last announced" and
  // suppress a same-mode repeat (see `mapParsedEventToChunks`'s
  // `lastPermissionMode` param). Deliberately read from
  // `lastAnnouncedPermissionMode`, NOT `permissionMode`: `permissionMode` can
  // also be written by `cycleToModeInner`'s pane-scrape verification when the
  // USER switches modes via Shift+Tab, which happens before claude journals
  // the corresponding JSONL line. Using `permissionMode` here would make that
  // pane-scrape write look like "already announced" and suppress the
  // legitimate confirmation chip once the JSONL line does arrive.
  // `lastAnnouncedPermissionMode` is written only from JSONL lines (below and
  // at the launch/reattach seed), so it always tracks what was actually
  // announced.
  const prevAnnouncedPermissionMode = state.lastAnnouncedPermissionMode;
  if (typeof evt.permissionMode === "string") {
    if (evt.type === "system" || evt.type === "permission-mode") {
      // Only the dedicated marker lines may write `state.permissionMode` —
      // it's load-bearing for `cycleToModeInner`'s Shift+Tab cycle counting,
      // and can also be written by pane-scrape verification BEFORE claude
      // journals the corresponding JSONL line (see that function). A `user`
      // line reporting the OLD mode can lag behind a pane-verified mode
      // change (JSONL writes aren't synchronous with the pane), so letting a
      // `user` line write `state.permissionMode` here would let it clobber a
      // fresher pane-verified value back to the stale one.
      state.permissionMode = evt.permissionMode;
      state.lastAnnouncedPermissionMode = evt.permissionMode;
    } else if (evt.type === "user") {
      // Fallback signal only: advance the announce-tracker (so the chip dedup
      // above stays correct) but never `state.permissionMode` itself.
      state.lastAnnouncedPermissionMode = evt.permissionMode;
    }
  }

  // Staging step: the new line either confirms or cancels the pending end_turn.
  // This must run before the dedup check so replayed lines also drive staging.
  if (state.pendingEndTurn) {
    if (isEndTurnContinuation(evt, state.pendingEndTurn.messageId)) {
      // Same message still going, or tool_result for a tool_use in that
      // message → the staged end_turn was spurious. Discard it.
      state.pendingEndTurn = null;
    } else if (state.holdUntilIdle) {
      // We're folding follow-ups into the active run: a new turn starting here
      // is claude beginning to answer a folded message, not the end of the
      // busy period. Keep the staged end_turn (and the slot) alive so the run
      // stays "running" — the task must not bounce to `review` between folded
      // turns. Resolution is deferred to the idle-fire in `flush`, which pops
      // the slot only once claude has been quiet for END_TURN_IDLE_FIRE_MS.
      // (Keeping the pending staged rather than discarding it means a trailing
      // metadata event after the *final* end_turn can't strand the run — the
      // idle-fire still has a pending to resolve.)
    } else {
      // Something unrelated started → the previous turn truly ended. Fire.
      firePendingEndTurn(state);
    }
  }

  // Continuation adoption: this line is provably NEW (`maybeAdoptContinuation`
  // reproduces the dedup guard itself, since it runs above the early-return
  // below). Runs BEFORE the background-task settle block on purpose: the
  // settle block can release a held task via `maybeReleaseHeldTask`, and if
  // this is a task-notification line that both settles the last background
  // agent AND is itself the continuation trigger, adopting first means the
  // orchestrator's release check sees `task.runId` already pointing at a
  // running continuation run and bails — no `review` flicker before the
  // card snaps back to `running`. See `maybeAdoptContinuation` for the full
  // eligibility rules (content OR task-notification, plus the watchdog it
  // arms for the notification case).
  maybeAdoptContinuation(state, evt, uuid, notifContent);

  // Background-task/agent settle signal. Deliberately runs BEFORE the dedup
  // early-return below (unlike `maybeAdoptContinuation` just above, which
  // must NOT fire on replayed lines): a reattach replay (offset-0 re-read
  // after an agetor restart) may be the only chance to learn that a
  // background agent settled while the process was down, and the consumer
  // (`subagents.markSettledById`) is idempotent, so re-firing for an
  // already-seen line is harmless.
  //
  // Skipped for the synthetic `__rebuild__` state (see `rebuildEventsFromJsonl`):
  // that helper's contract is a read-only re-emission of a finished session's
  // JSONL for a UI replay, not a second live tailer. `markSettledById` keys
  // on agentId alone with no taskId scoping, so firing here would settle a
  // REAL subagent/background-task row from a request that never touched a
  // live session — e.g. a rebuild racing a genuine resume could release a
  // hold the live tailer still needs. Mirrors how `maybeAdoptContinuation`
  // just above is naturally inert for `__rebuild__` (its factory looks the
  // taskId up and finds no such task; and `rebuildEventsFromJsonl` seeds a
  // permanently non-empty `turnQueue`, which fails the empty-queue
  // eligibility check on its own), just made explicit here since this block
  // runs unconditionally rather than through a factory.
  if (state.taskId !== "__rebuild__") {
    if (notifContent) {
      const agentId = extractTaskNotificationAgentId(notifContent);
      if (agentId) {
        const lineTs = typeof evt.timestamp === "string" ? Date.parse(evt.timestamp) : NaN;
        fireBackgroundTaskSettled(state.taskId, agentId, notifContent, Number.isFinite(lineTs) ? lineTs : null);
      }
    }
  }

  // Already-seen lines (reattach replay-from-offset-0) skip chunk emission.
  // A dedup-hit end_turn still stages — so a crash between persisting the
  // line and updating the run row can finish that run — only when
  // `currentRunLineUuids` is omitted (every caller that predates the set)
  // or the uuid was persisted on the run being reattached. Uuids that live
  // only on another run, such as an imported seed run, dedup and do not
  // stage, so they cannot settle the live turn. The banner is suppressed
  // (emitBanner: false) because the prior process already broadcast it.
  if (uuid && state.seenLineUuids.has(uuid)) {
    const current = state.currentRunLineUuids;
    if (isEndOfTurnEvent(evt) && (current === undefined || current.has(uuid))) {
      state.pendingEndTurn = {
        messageId: evt.message?.id ?? null,
        uuid,
        emitBanner: false,
        stagedAt: Date.now(),
      };
    }
    return;
  }

  // Mirror the most recent `<command-name>…</command-name>` line's own
  // command token AND raw args into `state.lastLocalCommandName` /
  // `lastLocalCommandArgs` — the identity half of the local-command settle
  // gate below, plus the payload the local-setting-sync seam (just below)
  // forwards to the orchestrator. Unconditional (not gated on the head slot
  // at all): a foreign local command mirrored in via `sendSlashCommand`
  // (which pushes no slot) or folded into an in-flight turn via
  // `pasteFollowUp` (which carries that turn's ORIGINAL slot) must still
  // update this, since it's exactly the case the gate exists to catch. A
  // stdout line itself never matches `parseLocalCommandLine`'s shape, so
  // this is a no-op on the very line the seam below reads these fields for
  // — they retain whatever the command's own preceding `<command-name>`
  // line set.
  const localCommandLine = parseLocalCommandLine(evt);
  if (localCommandLine !== null) {
    state.lastLocalCommandName = localCommandLine.name;
    state.lastLocalCommandArgs = localCommandLine.args;
  }

  // Local-setting sync seam — independent of the settle-staging branch
  // further down (which additionally gates on `slot.slashCommand`): fires
  // for a `/model`/`/effort` command's own `<local-command-stdout>` line
  // regardless of turn-slot identity, because the paths that most need this
  // signal are exactly the ones with no matching (or no) slot — the
  // dropdown mirror (`sendSlashCommand`) pushes no slot at all, and a
  // command folded into an in-flight turn via `pasteFollowUp` carries a
  // FOREIGN slot. Gating this on `slot.slashCommand` the way the settle
  // branch does would silently drop those. Never fires for any other local
  // command (`/cost`, …) — only `/model` and `/effort` carry a task setting
  // to sync. Skipped on the synthetic `__rebuild__` replay state for the
  // same reason `fireBackgroundTaskSettled` is gated above: a read-only
  // JSONL replay for the UI must not re-apply a setting change that already
  // landed when the run was live (and a REAL reattach's seen-uuid replay
  // never reaches this point at all — see the early return above).
  if (
    state.taskId !== "__rebuild__"
    && isLocalCommandStdoutEvent(evt)
    && (state.lastLocalCommandName === "/model" || state.lastLocalCommandName === "/effort")
  ) {
    fireLocalSettingChanged(state.taskId, {
      setting: state.lastLocalCommandName === "/model" ? "model" : "effort",
      args: state.lastLocalCommandArgs ?? "",
      stdout: extractLocalCommandStdout(evt),
      // Snapshot "agetor's own model mirror drove this" AT DISPATCH TIME —
      // the closest moment to claude's own report we have. Only the
      // orchestrator's `Kept model as` branch reads it; see
      // `TailerState.lastModelMirrorAt` for why a user-driven bare `/model`
      // + Esc must never sync the row.
      viaMirror: Date.now() - state.lastModelMirrorAt < MODEL_MIRROR_ATTRIBUTION_MS,
    });
  }

  const slot = state.turnQueue[0];
  // A real content line reaching the adopted (still-active) turn means
  // claude genuinely continued — the notification-triggered watchdog, if
  // any, no longer needs to fire. Gated on slot identity: the watchdog is
  // only ever armed for the current queue head (adoption always pushes to
  // an empty queue), so this is really just "is a watchdog armed at all",
  // spelled out defensively rather than assumed.
  if (state.continuationWatchdog && state.continuationWatchdog.slot === slot && isContinuationContentEvent(evt)) {
    clearContinuationWatchdog(state);
  }
  // Active turn → its handler. No active turn → fall back to the most
  // recently popped slot's handler so trailing metadata still reaches the
  // correct run. If neither exists it's safe to drop.
  const onChunk: ChunkHandler = slot?.onChunk ?? state.lastChunk ?? (() => {});
  const { endOfTurn } = mapParsedEventToChunks(evt, onChunk, false, prevAnnouncedPermissionMode);
  if (uuid) state.seenLineUuids.add(uuid);
  if (endOfTurn) {
    // Stage: don't resolve the turn yet. The banner and slot-pop happen in
    // `firePendingEndTurn` once the next line confirms this isn't a mid-flight
    // split. If the file ends here, `flush` fires it after END_TURN_IDLE_FIRE_MS.
    state.pendingEndTurn = {
      messageId: evt.message?.id ?? null,
      uuid,
      emitBanner: true,
      stagedAt: Date.now(),
    };
  } else if (
    slot?.slashCommand
    && slot.slashCommand === state.lastLocalCommandName
    && isLocalCommandStdoutEvent(evt)
  ) {
    // Local-command settle: a local command's `<local-command-stdout>` line
    // is its OWN terminal signal — no assistant/end_turn line ever follows
    // one (see `isLocalCommandStdoutEvent`'s doc). Gated on TWO independent
    // identity checks, not merely "a slash command appeared somewhere":
    //   1. the HEAD SLOT's OWN prompt (`TurnSlot.slashCommand`, set at the
    //      turn's push site via `slashTokenOf`) must itself be a slash
    //      command — a turn whose own prompt wasn't one (`slashCommand:
    //      null`) can never settle here at all.
    //   2. that slot's `slashCommand` must equal `state.lastLocalCommandName`
    //      — the command token parsed off the MOST RECENT `<command-name>…
    //      </command-name>` line this session has seen (`parseLocalCommandLine`,
    //      mirrored a few lines up in this function). This is what actually
    //      rules out the wrong-turn case check (1) alone can't: a task whose
    //      OWN prompt began with `/` (e.g. `/implement …`, `/code-review`) is
    //      a real in-flight turn with `slot.slashCommand` set, and a FOREIGN
    //      local command injected mid-turn — the config-mirror
    //      `sendSlashCommand` (pushes no slot) or a folded `/effort x` via
    //      `pasteFollowUp` (carries the ORIGINAL turn's slot) — must not be
    //      able to settle it early just because that slot's own prompt
    //      happened to start with a slash too. Requiring the NAMES to match
    //      closes that hole: `/implement` !== `/effort` fails check 2 and
    //      nothing stages, while a genuine `/effort x` turn (slot.slashCommand
    //      === "/effort") whose own command-name line just confirmed
    //      "/effort" satisfies both.
    // Reuses the existing confirm-or-idle-fire machinery unchanged: the next
    // line fires this staged pending unless `isEndTurnContinuation` says
    // otherwise (moot in practice — a local command's stdout is never a
    // same-message continuation target), and `flush`'s idle-fire after
    // END_TURN_IDLE_FIRE_MS closes it out when the stdout line is the last
    // thing written. No "turn complete" banner — there's nothing to divide
    // from; the user just watched the command's own output print inline
    // (contrast `signalIdleSettle`, which DOES emit one, since that settle is
    // agetor's own judgment call, not visible in claude's output).
    state.pendingEndTurn = {
      messageId: null,
      uuid,
      emitBanner: false,
      stagedAt: Date.now(),
    };
    // This command has now been accounted for — clear so a LATER, unrelated
    // local command in the same session can't match against a stale name.
    state.lastLocalCommandName = null;
    state.lastLocalCommandArgs = null;
  }

  // Interrupt force-end: a user-interrupt tool_result (Esc on a modal / Ctrl+C)
  // definitively ends the turn — claude stops and waits. Resolve the run NOW
  // regardless of staging. This is what unsticks "Agent is working" when a plan
  // is rejected: the ExitPlanMode tool_use may carry stop_reason "tool_use" (so
  // nothing was staged to fire), and even when it carried "end_turn" the
  // interrupt would otherwise cancel that staged end_turn as a "continuation".
  //
  // ASSUMPTION (verified live, claude 2.1.162): claude always stops after this
  // marker — its text is literally "STOP what you are doing and wait for the
  // user to tell you how to proceed". If a future claude version instead kept
  // talking, that continuation would land on the just-popped slot's `lastChunk`
  // with the run already resolved (premature "succeeded"). Re-validate this if
  // the rejection wording changes.
  if (isInterruptUserEvent(evt) && (state.turnQueue.length > 0 || state.onEndOfTurn)) {
    state.pendingEndTurn = null;
    onChunk("status", "turn complete", uuid);
    popEndOfTurn(state);
  }
}

/**
 * Re-emit a finished session's JSONL as a chunk stream, using the same
 * staging logic the live tailer uses. Drives `dispatchLine` against a
 * synthetic single-slot TailerState — the slot's handler is `onChunk`, so
 * every event (including "turn complete" banners that `firePendingEndTurn`
 * emits when a turn is confirmed) flows through to the caller in the same
 * shape the live SSE path produces. Fires any pending end_turn at EOF, since
 * no further line can ever arrive to confirm it.
 *
 * Used by the `/runs/:id/rebuild-events` endpoint. Must NOT touch the live
 * live session — the synthetic state is local and discarded on return.
 */
export function rebuildEventsFromJsonl(text: string, onChunk: ChunkHandler): void {
  // Single synthetic slot routes every chunk to the caller's onChunk.
  // Resolve/reject are no-ops — popEndOfTurn calls resolve?.(0) which is
  // fine; the slot exists purely to carry the handler.
  const state = makeTailerState({
    taskId: "__rebuild__",
    jsonlPath: "/__rebuild__",
    // slashCommand: null — a read-only replay of a finished session's JSONL
    // has no "current prompt" of its own to gate a settle on.
    turnQueue: [{ onChunk, resolve: null, reject: null, slashCommand: null }],
    lastChunk: onChunk,
  });
  for (const line of text.split("\n")) {
    if (line.trim()) dispatchLine(state, line);
  }
  // EOF — no continuation can ever arrive. Fire any staged pending so the
  // last turn's "turn complete" banner makes it into the output.
  if (state.pendingEndTurn) firePendingEndTurn(state);
}

/**
 * Same staging as {@link rebuildEventsFromJsonl}, including the single EOF
 * fire, but yields to the event loop at least every `sliceMs` (default 20)
 * so a large transcript does not hold the Bun main thread. One call covers
 * the whole stream — splitting a file across calls would fire a staged
 * `end_turn` at each slice's EOF. `pull` may return the next line
 * synchronously; a promise means the next chunk is still being read.
 * `onProgress` runs at every slice boundary and once at the end; it may return
 * a promise, which is awaited before the replay goes on.
 */
export async function replayJsonlLines(
  pull: () => JsonlReplayLine | null | Promise<JsonlReplayLine | null>,
  onChunk: ChunkHandler,
  opts?: { sliceMs?: number; onProgress?: (bytesConsumed: number) => void | Promise<void> },
): Promise<void> {
  const sliceMs = opts?.sliceMs ?? 20;
  const state = makeTailerState({
    taskId: "__rebuild__",
    jsonlPath: "/__rebuild__",
    turnQueue: [{ onChunk, resolve: null, reject: null, slashCommand: null }],
    lastChunk: onChunk,
  });
  let sliceStart = Date.now();
  let consumed = 0;
  for (;;) {
    const pulled = pull();
    const piece = isReplayPromise(pulled) ? await pulled : pulled;
    if (piece == null) break;
    if (piece.line.trim()) dispatchLine(state, piece.line);
    consumed += piece.bytes;
    if (Date.now() - sliceStart >= sliceMs) {
      // Awaited: a caller that stores what the slice produced (a session
      // import's batch) finishes doing so before the next slice starts.
      await opts?.onProgress?.(consumed);
      await new Promise((r) => setImmediate(r));
      sliceStart = Date.now();
    }
  }
  if (state.pendingEndTurn) firePendingEndTurn(state);
  await opts?.onProgress?.(consumed);
}

function isReplayPromise(
  value: JsonlReplayLine | null | Promise<JsonlReplayLine | null>,
): value is Promise<JsonlReplayLine | null> {
  return value != null && typeof (value as Promise<JsonlReplayLine | null>).then === "function";
}

/**
 * Synchronous read+dispatch of any JSONL content past the cursor. Mirrors
 * `flush` but uses sync fs calls so it can run inside a sync code path
 * without yielding to the event loop. Used by `sendTurn` before pushing a
 * new turn slot — guarantees that any trailing end_turn from the current
 * turn lands on the *current* slot, not on the one we're about to queue.
 *
 * DELIBERATELY KEPT SYNC (docs/plans/fix-task-details-load-delay.md T1) — this
 * is the one sync fs read this file's async conversion left in place, and it's
 * a correctness requirement, not an oversight. `flush()`'s own race guard
 * (`if (state.offset !== startOffset) return;`, see its comment) only works
 * because a call to THIS function is atomic with respect to the event loop:
 * it runs `fsStatSync`/`openReadNoFollow`/`fsReadSync`/`fsCloseSync` back-to-back
 * with no `await` in between, so no other flush of the same `state.offset`
 * can interleave mid-read. Rewriting it on top of `fs/promises` (mirroring
 * `readAppended`) would reopen exactly the double-dispatch race `flush`'s
 * guard exists to close — two overlapping reads of the same byte range, each
 * independently advancing `state.offset` and re-dispatching lines, with a
 * trailing `end_turn` capable of popping the wrong turn slot. Closing that
 * race for real needs a shared in-flight guard both `flush` and this function
 * check *before* their first read (not just after, the way `flush` does now)
 * — restructuring beyond a same-file, same-task conversion, so it's left for
 * a follow-up rather than risked here.
 *
 * The blocking cost this leaves behind is bounded, not unbounded: unlike the
 * tmux spawns this task converts (one full process fork+exec per call) or the
 * SSE replay query (sorts a task's ENTIRE event history), `flushSync` only
 * reads the bytes appended to the JSONL since `state.offset` — normally a
 * single turn's worth of new lines, a few KB at most — via a plain sync
 * stat+read, not a subprocess. That's exactly the class of "µs-scale syscall"
 * the file's own `fileWrittenWithin` comment calls out as fine to leave sync.
 */
export function flushSync(state: TailerState): void {
  const lines = readAppendedLinesSync(state);
  if (lines) dispatchLinesGuarded(state, lines);
  // flushSync is called from sendTurn before pushing a new prompt slot.
  // A new human prompt is definitive proof the previous turn ended — fire any
  // staged end_turn now so it resolves on the correct (old) slot, not the one
  // we're about to push.
  if (state.pendingEndTurn) firePendingEndTurn(state);
}

/**
 * The synchronous read half shared by `flushSync` and `drainSessionJsonl`:
 * stat + read the bytes appended past `state.offset`, advance the cursor to
 * just before any partial trailing line, and return the complete lines
 * (possibly empty strings between consecutive newlines). Returns `null` when
 * there is nothing to read or the file can't be read. Atomic with respect to
 * the event loop — no `await` between the stat and the cursor advance — which
 * is what `flush`'s `state.offset !== startOffset` guard relies on.
 */
function readAppendedLinesSync(state: TailerState): string[] | null {
  let st;
  try { st = fsStatSync(state.jsonlPath); } catch { return null; }
  if (st.size <= state.offset) return null;
  const len = st.size - state.offset;
  const buf = Buffer.alloc(len);
  let fd;
  try { fd = openReadNoFollow(state.jsonlPath); } catch { return null; }
  try {
    fsReadSync(fd, buf, 0, len, state.offset);
  } finally {
    fsCloseSync(fd);
  }
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const tail = lines.pop() ?? "";
  state.offset = st.size - Buffer.byteLength(tail, "utf8");
  return lines;
}

/** Dispatch `lines` in order under the `dispatchDepth` re-entry guard.
 *  Returns how many non-empty lines were dispatched. */
function dispatchLinesGuarded(state: TailerState, lines: string[]): number {
  let dispatched = 0;
  state.dispatchDepth++;
  try {
    for (const line of lines) {
      if (!line) continue;
      dispatched++;
      dispatchLine(state, line);
    }
  } finally {
    state.dispatchDepth--;
  }
  return dispatched;
}

/**
 * Synchronously pull in whatever the session's JSONL has gained since the
 * tailer's cursor and dispatch it through the normal `dispatchLine` path, so
 * a task-notification (or any other) line that is already on disk but not yet
 * tailed is adopted/routed NOW instead of on the next watcher or poll tick.
 * Returns true iff at least one line was dispatched.
 *
 * Why it exists (docs/plans/handoff-identification-fix.md, RC1/RC2): the
 * subagent watcher scans the same JSONL independently of the tailer, so it can
 * settle a held task (and release it to `review`) before the tailer has
 * adopted the continuation that same notification starts; and a follow-up
 * decides fold-vs-new-turn from tailer state that lags the file. Callers drain
 * first so that decision sees the file's truth.
 *
 * Differences from `flushSync`: it NEVER fires a staged `pendingEndTurn` (that
 * tail is only correct right before a new human prompt slot is pushed — a
 * release-path drain must not resolve a turn), and it mirrors async `flush`'s
 * bookkeeping (`lastJsonlAppendAt`, `bumpActivity`) when it dispatched lines.
 *
 * Ordering hazard, and the guard: async `flush` advances `state.offset` BEFORE
 * its per-line dispatch loop. A drain during `flush`'s `await readAppended`
 * is safe — `flush` sees `state.offset !== startOffset` and drops its (now
 * duplicate) batch. A drain from INSIDE a dispatch loop (e.g. `dispatchLine`
 * → background-task settled hook → release → drain) would read the bytes past
 * the advanced offset and dispatch those later lines before the outer loop
 * dispatched its earlier ones. So it is a no-op while `dispatchDepth > 0`;
 * in that case the tailer has already adopted any continuation ahead of the
 * settle (`maybeAdoptContinuation` runs before `fireBackgroundTaskSettled`).
 * (The driver's `drainSessionJsonl(taskId)` is this, looked up by task, and a
 * no-op returning false when the task has no live session.)
 */
export function drainSessionFileSync(state: TailerState): boolean {
  if (state.dispatchDepth > 0) return false;
  const lines = readAppendedLinesSync(state);
  if (!lines) return false;
  // Same bookkeeping as async `flush`: stamp it before dispatching so the
  // scraper's mid-turn-output suppression and the idle clock see the write
  // even if a dispatched hook reads them.
  const hasLine = lines.some((l) => l.length > 0);
  if (hasLine) {
    state.lastJsonlAppendAt = Date.now();
    bumpActivity(state);
  }
  return dispatchLinesGuarded(state, lines) > 0;
}

/**
 * Whether the session has any turn activity an idle-only send must not
 * interleave with: a turn in flight (live head slot or pending reattach
 * `onEndOfTurn`), a queued slot, or an armed continuation watchdog (an adopted
 * turn still awaiting content). (The driver's `sessionHasTurn(taskId)` is this,
 * and false with no live session.) Consulted only by
 * the idle-only send gate (docs/plans/handoff-identification-fix.md §3.2/§3.4).
 */
export function sessionFileHasTurn(state: TailerState): boolean {
  return turnInFlight(state) || state.turnQueue.length > 0 || state.continuationWatchdog != null;
}

/** Read the file from `offset` to EOF, advancing the cursor. */
async function readAppended(filePath: string, offset: number): Promise<{ text: string; next: number }> {
  const handle = await open(filePath, READ_NOFOLLOW);
  try {
    const st = await handle.stat();
    // A FIFO or other special file swapped in for the transcript: nothing to tail.
    if (!st.isFile() || st.size <= offset) return { text: "", next: offset };
    const len = st.size - offset;
    const buf = Buffer.alloc(len);
    await handle.read(buf, 0, len, offset);
    return { text: buf.toString("utf8"), next: st.size };
  } finally {
    await handle.close();
  }
}

/**
 * Process whatever has been appended to the JSONL since the last cursor.
 * Splits on `\n`, parses each complete line, dispatches via the mapper, and
 * resolves the in-flight turn promise on end_turn. Trailing partial lines
 * are left in the file for the next tick (we re-read from the saved offset).
 */
export async function flush(state: TailerState): Promise<void> {
  // Capture the offset BEFORE awaiting so we can detect a sync flush that
  // raced ahead of us. Without this guard, `flushSync` (called from
  // `sendTurn`) could read bytes [O..N), advance state.offset to N, and
  // push a new turn slot — while a watcher-triggered `flush` was sitting
  // on `await open(...)` with the same starting offset O. When the async
  // flush resumed it would re-read [O..N), dispatch every line a second
  // time, and a trailing `end_turn` would pop the brand-new slot,
  // flipping the new run to `succeeded` before claude had responded.
  const startOffset = state.offset;
  // A `switchFile` during the read means what we read is the old file's.
  const startEpoch = state.fileEpoch;
  let chunk: { text: string; next: number };
  try {
    chunk = await readAppended(state.jsonlPath, startOffset);
  } catch (e) {
    // The file a `switchFile` moved to is written late: not yet there is not an error.
    if (state.awaitingFile && state.fileEpoch === startEpoch && (e as NodeJS.ErrnoException).code === "ENOENT") return;
    state.turnQueue[0]?.onChunk("stderr", `jsonl read error: ${(e as Error).message}`);
    return;
  }
  if (state.fileEpoch !== startEpoch) return;
  if (state.awaitingFile) onSwitchedFileSeen(state);
  if (!chunk.text) {
    // No new data. Fire any staged end_turn that has been waiting long enough
    // for a continuation to arrive — if none came, the turn is over. The
    // threshold is two poll cycles so a same-batch continuation arriving in
    // the immediately next flush doesn't trigger a false fire.
    if (state.pendingEndTurn
        && Date.now() - state.pendingEndTurn.stagedAt >= END_TURN_IDLE_FIRE_MS) {
      firePendingEndTurn(state);
    }
    return;
  }
  // A sync flush already consumed (some of) what we just read. The bytes
  // we'd dispatch are duplicates → drop them. The next watcher / poll
  // tick will pick up anything appended after the sync flush from the
  // (advanced) state.offset.
  if (state.offset !== startOffset) return;
  const lines = chunk.text.split("\n");
  // The last element is whatever follows the final \n in the chunk — may be
  // empty (clean newline boundary) or a partial line we'll see again next tick.
  const tail = lines.pop() ?? "";
  // Advance the cursor to *just before* the partial tail so we re-read it
  // once it's complete.
  state.offset = chunk.next - Buffer.byteLength(tail, "utf8");
  // Mark claude as actively writing — the scraper consults this to
  // suppress false positives from numbered output that streams in mid-
  // turn (and that one-tick-stable list-printing wouldn't normally
  // beat the two-tick stability requirement).
  state.lastJsonlAppendAt = Date.now();
  // JSONL bytes appended is the primary "session is alive" signal — feeds
  // the reaper's idle clock (`sessionIdleInfo`) and the pollTimer's own
  // idle backoff below.
  bumpActivity(state);
  dispatchLinesGuarded(state, lines);
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Draining, replay up to a timestamp, and moving to a new file.
 * ────────────────────────────────────────────────────────────────────────── */

export interface DrainResult {
  /** Lines handed to the dispatcher. */
  dispatched: number;
  /** The cursor reached the end of the complete lines in the file. */
  atEnd: boolean;
  /** `until` stopped the drain at the first line stamped after it. */
  stoppedAtTimestamp: boolean;
  /** `maxMs` ran out before the file was caught up. */
  timedOut: boolean;
  /** The transcript could not be read: a symlink or other non-file where the
   *  file should be, or an I/O or permission error. What was dispatched is all
   *  there is, so a replay must not take this for the end of the transcript. A
   *  file that does not exist (yet) is not this: it has nothing to read. */
  unreadable: boolean;
}

/** Bytes read per step of a drain. A line longer than this doubles the step. */
const DRAIN_CHUNK_BYTES = 256 * 1024;
/** The most a drain at a turn end waits for the rest of the transcript
 *  (§3.4 rule 1: at most 2 seconds). */
export const DRAIN_TURN_END_MAX_MS = 2_000;
/** A drain over a large transcript yields to the event loop at least this
 *  often (the repository's cooperative-job slice). */
const DRAIN_SLICE_MS = 20;
/** How long a bounded drain waits before it looks again at a half-written
 *  last line. */
const DRAIN_TAIL_WAIT_MS = 25;

async function readChunkAt(
  filePath: string,
  offset: number,
  len: number,
): Promise<{ bytes: Buffer; size: number; notFile?: true }> {
  const handle = await open(filePath, READ_NOFOLLOW);
  try {
    const st = await handle.stat();
    // A FIFO or other special file swapped in for the transcript: nothing to read.
    if (!st.isFile()) return { bytes: Buffer.alloc(0), size: offset, notFile: true };
    if (st.size <= offset) return { bytes: Buffer.alloc(0), size: st.size };
    const want = Math.min(len, st.size - offset);
    const buf = Buffer.alloc(want);
    const { bytesRead } = await handle.read(buf, 0, want, offset);
    return { bytes: bytesRead === want ? buf : buf.subarray(0, bytesRead), size: st.size };
  } finally {
    await handle.close();
  }
}

/** A line's own write time in epoch ms, or null when it has none. */
function lineTimestampMs(evt: ParsedJsonlEvent): number | null {
  if (typeof evt.timestamp !== "string") return null;
  const ms = Date.parse(evt.timestamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Read the rest of the transcript from the cursor and dispatch every complete
 * line, in order, through the same path the live tail uses.
 *
 *   - `until` (epoch ms): stop at the first line stamped after it and leave the
 *     cursor in front of that line, so the next turn's lines stay with that
 *     turn (§3.4 rule 1, replay). A line with no timestamp goes with the line
 *     before it.
 *   - `maxMs`: give up after that long, and wait for a half-written last line
 *     to finish while it lasts (§3.4 rule 1, live: 2 seconds).
 *
 * It never fires a staged `end_turn` (that belongs to `flushSync`, right
 * before a new prompt) and it yields to the event loop every
 * `DRAIN_SLICE_MS`. It advances `state.offset` synchronously with each chunk,
 * so it composes with `flush`'s own race guard (an async read of the same
 * range that loses the race drops its copy).
 */
export async function drainTranscript(
  state: TailerState,
  opts: { until?: number; maxMs?: number } = {},
): Promise<DrainResult> {
  const until = opts.until ?? Number.POSITIVE_INFINITY;
  const deadline = opts.maxMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + opts.maxMs;
  let dispatched = 0;
  let chunkLen = DRAIN_CHUNK_BYTES;
  let sliceStart = Date.now();
  for (;;) {
    if (Date.now() >= deadline) return { dispatched, atEnd: false, stoppedAtTimestamp: false, timedOut: true, unreadable: false };
    const epoch = state.fileEpoch;
    const start = state.offset;
    let chunk: { bytes: Buffer; size: number; notFile?: true };
    try {
      chunk = await readChunkAt(state.jsonlPath, start, chunkLen);
    } catch (e) {
      // A file that is not there has nothing to give; one that is there and
      // cannot be read (a symlink, a permission error) is reported as such.
      const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
      return { dispatched, atEnd: missing, stoppedAtTimestamp: false, timedOut: false, unreadable: !missing };
    }
    // The poll, a sync drain or a file switch moved the cursor while we
    // awaited: what we read is a duplicate or from the old file.
    if (state.offset !== start || state.fileEpoch !== epoch) continue;
    if (chunk.notFile) return { dispatched, atEnd: false, stoppedAtTimestamp: false, timedOut: false, unreadable: true };
    // The file was opened and read: a file `switchFile` moved to has appeared
    // (stamp its session id; a replay with no poll never goes through `flush`).
    if (state.awaitingFile) onSwitchedFileSeen(state);
    if (chunk.bytes.length === 0) return { dispatched, atEnd: true, stoppedAtTimestamp: false, timedOut: false, unreadable: false };
    const lastNewline = chunk.bytes.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      // One line bigger than the step: read a bigger step.
      if (chunk.bytes.length >= chunkLen) { chunkLen *= 2; continue; }
      // The rest of the file is one unfinished line.
      if (deadline === Number.POSITIVE_INFINITY) return { dispatched, atEnd: true, stoppedAtTimestamp: false, timedOut: false, unreadable: false };
      await new Promise((r) => setTimeout(r, DRAIN_TAIL_WAIT_MS));
      continue;
    }
    const lines = chunk.bytes.subarray(0, lastNewline + 1).toString("utf8").split("\n");
    lines.pop(); // what follows the final newline: empty
    const batch: Array<{ line: string; evt: ParsedJsonlEvent | null }> = [];
    let consumed = 0;
    let stopped = false;
    for (const line of lines) {
      let evt: ParsedJsonlEvent | null = null;
      if (line && until !== Number.POSITIVE_INFINITY) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed && typeof parsed === "object") evt = parsed as ParsedJsonlEvent;
        } catch { /* dispatched as a parse error below */ }
        const ts = evt ? lineTimestampMs(evt) : null;
        if (ts !== null && ts > until) { stopped = true; break; }
      }
      consumed += Buffer.byteLength(line, "utf8") + 1;
      batch.push({ line, evt });
    }
    state.offset = start + consumed;
    if (batch.some((b) => b.line.length > 0)) {
      // Same bookkeeping as the async `flush`.
      state.lastJsonlAppendAt = Date.now();
      bumpActivity(state);
    }
    state.dispatchDepth++;
    try {
      for (const b of batch) {
        if (!b.line) continue;
        dispatched++;
        if (b.evt) {
          state.pendingSlashToken = null;
          dispatchEvent(state, b.evt);
        } else {
          dispatchLine(state, b.line);
        }
      }
    } finally {
      state.dispatchDepth--;
    }
    if (stopped) return { dispatched, atEnd: false, stoppedAtTimestamp: true, timedOut: false, unreadable: false };
    if (Date.now() - sliceStart >= DRAIN_SLICE_MS) {
      await new Promise((r) => setImmediate(r));
      sliceStart = Date.now();
    }
  }
}

/** Replay: dispatch only the lines stamped up to `at` (epoch ms), so a later
 *  turn's lines stay unread for that turn (§3.4 rule 1). */
export function drainUntil(state: TailerState, at: number): Promise<DrainResult> {
  return drainTranscript(state, { until: at });
}

/** Live: read the rest of the transcript when a turn ends, for at most
 *  `maxMs` (§3.4 rule 1). */
export function drainForTurnEnd(state: TailerState, maxMs: number = DRAIN_TURN_END_MAX_MS): Promise<DrainResult> {
  return drainTranscript(state, { maxMs });
}

/**
 * Record the session id on the run, now that the session file exists. A run
 * records its session id only once Claude has written the file: a boot that
 * never wrote one must leave no id behind, because a later `--resume` of it
 * makes claude exit 1. A failing stamp never fails the boot.
 */
export function stampSessionFile(sessionId: string, onSessionFileReady?: (sessionId: string) => void): void {
  try { onSessionFileReady?.(sessionId); } catch { /* a stamp failure never fails the boot */ }
}

/** Watch the transcript for appends, the primary signal (the poll backstop is
 *  the safety net). A missing file just leaves the poll to find it. */
function armFileWatcher(state: TailerState): void {
  try {
    state.watcher = fsWatch(state.jsonlPath, { persistent: false }, () => {
      void flush(state);
      rearmPollTimerFast(state);
    });
  } catch {
    state.watcher = null;
  }
}

/** What a session id looks like (Claude names its session files `<uuid>.jsonl`). */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** How many earlier transcript files `hasRead` keeps looking in. */
const MAX_PRIOR_FILES = 8;

/** The new file has been read once: stamp its session id, and start watching
 *  it if the session is still attached. */
function onSwitchedFileSeen(state: TailerState): void {
  state.awaitingFile = false;
  const stamp = state.pendingStamp;
  state.pendingStamp = null;
  stamp?.();
  if (state.pollTimer && !state.watcher) armFileWatcher(state);
}

/**
 * The conversation moved to a new session id and a new file (`/clear`, F8: the
 * SDK announces it with `conversation_reset` and the next `init`). Read the
 * old file to its end (bounded), then follow the new one from its first byte.
 * The turn slots, the staged `end_turn`, the continuation watchdog and the
 * dedupe set are kept: only the file changes. Every line of the new file has
 * its uuid tagged with the new session id, so a line it shares with an older
 * file is a new event and the dedupe set does not drop it.
 *
 * The new file may not exist yet (Claude writes it late): that is not an
 * error, the poll picks it up, and the session-id stamp
 * (`opts.onSessionFileReady`) waits for the file as `stampSessionFile` says.
 * The subagent watcher moves to the new session's `subagents` folder.
 * Switching to the session already followed does nothing.
 */
export async function switchFile(
  state: TailerState,
  sessionId: string,
  opts: {
    /** The new file's path. Default: `<sessionId>.jsonl` beside the current one. */
    jsonlPath?: string;
    /** Bound for draining the old file. Default `DRAIN_TURN_END_MAX_MS`. */
    drainMaxMs?: number;
    onSessionFileReady?: (sessionId: string) => void;
  } = {},
): Promise<{ jsonlPath: string; drained: DrainResult | null }> {
  // The id becomes a file name beside the current transcript: only a session
  // id (a UUID) is accepted, never a path.
  if (!SESSION_ID_RE.test(sessionId)) throw new Error(`switchFile: not a session id: ${JSON.stringify(sessionId)}`);
  if (state.sessionId === sessionId) return { jsonlPath: state.jsonlPath, drained: null };
  const drained = await drainTranscript(state, { maxMs: opts.drainMaxMs ?? DRAIN_TURN_END_MAX_MS });
  // Another switch won while we drained.
  if (state.sessionId === sessionId) return { jsonlPath: state.jsonlPath, drained };
  const next = opts.jsonlPath ?? path.join(path.dirname(state.jsonlPath), `${sessionId}.jsonl`);
  state.watcher?.close();
  state.watcher = null;
  state.fileEpoch++;
  if (next !== state.jsonlPath) {
    state.priorJsonlPaths.push(state.jsonlPath);
    if (state.priorJsonlPaths.length > MAX_PRIOR_FILES) state.priorJsonlPaths.splice(0, state.priorJsonlPaths.length - MAX_PRIOR_FILES);
  }
  state.jsonlPath = next;
  state.offset = 0;
  state.sessionId = sessionId;
  state.fileTag = sessionId;
  state.awaitingFile = true;
  state.pendingStamp = opts.onSessionFileReady ? () => stampSessionFile(sessionId, opts.onSessionFileReady) : null;
  const attached = state.pollTimer !== null;
  if (attached && existsSync(next)) armFileWatcher(state);
  if (attached) {
    void flush(state);
    await armSubagentWatcher(state);
  }
  return { jsonlPath: next, drained };
}

/** Tag a line's uuid with the file it came from (see `TailerState.fileTag`).
 *  A line with no uuid of its own keeps none, except a background-task
 *  notification, whose stand-in uuid is derived from its text and would
 *  otherwise collide with the same text in an older file. */
/** A line uuid without the `@<file>` tag `tagLineUuid` adds after a `switchFile`. */
export function untagLineUuid(uuid: string): string {
  const at = uuid.indexOf("@");
  return at < 0 ? uuid : uuid.slice(0, at);
}

function tagLineUuid(state: TailerState, evt: ParsedJsonlEvent): void {
  if (typeof evt.uuid === "string") {
    evt.uuid = `${evt.uuid}@${state.fileTag}`;
    return;
  }
  const notification = taskNotificationContent(evt);
  if (notification) evt.uuid = `${syntheticNotificationUuid(notification)}@${state.fileTag}`;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * "Has Claude read this message?" (§3.4 rule 4, F5)
 * ────────────────────────────────────────────────────────────────────────── */

interface ReadMarkerLine {
  type?: string;
  uuid?: string;
  attachment?: { type?: string; source_uuid?: string };
}

/**
 * Whether one parsed transcript line shows that Claude read the message with
 * this id: it is the `uuid` of a `user` line (the message started a turn), or
 * the `source_uuid` of a `queued_command` attachment (the message was sent
 * during a turn and Claude folded it into that turn, F5).
 */
export function lineReadsMessage(evt: unknown, messageUuid: string): boolean {
  if (!messageUuid || !evt || typeof evt !== "object") return false;
  const line = evt as ReadMarkerLine;
  if (line.type === "user" && line.uuid === messageUuid) return true;
  return line.type === "attachment"
    && line.attachment?.type === "queued_command"
    && line.attachment.source_uuid === messageUuid;
}

/** `lineReadsMessage` over raw transcript lines. A line that does not contain
 *  the id is skipped without being parsed, and one that is not JSON is
 *  ignored. */
export function transcriptLinesReadMessage(lines: Iterable<string>, messageUuid: string): boolean {
  if (!messageUuid) return false;
  for (const line of lines) {
    if (!line || !line.includes(messageUuid)) continue;
    let evt: unknown;
    try { evt = JSON.parse(line); } catch { continue; }
    if (lineReadsMessage(evt, messageUuid)) return true;
  }
  return false;
}

/**
 * Whether the transcript file at `jsonlPath` shows that Claude read the
 * message with this id. Opens the file with no-follow (the transcript is a
 * file an agent could replace), reads it in chunks and yields to the event
 * loop every `DRAIN_SLICE_MS`, so a large session does not hold the main
 * thread. A missing or unreadable file answers false.
 */
export async function transcriptHasRead(jsonlPath: string, messageUuid: string): Promise<boolean> {
  if (!messageUuid) return false;
  let handle;
  try {
    handle = await open(jsonlPath, READ_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return false;
    let position = 0;
    let carry = Buffer.alloc(0);
    let sliceStart = Date.now();
    while (position < st.size) {
      const want = Math.min(DRAIN_CHUNK_BYTES, st.size - position);
      const buf = Buffer.alloc(want);
      const { bytesRead } = await handle.read(buf, 0, want, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      const joined = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const lastNewline = joined.lastIndexOf(0x0a);
      if (lastNewline < 0) { carry = joined; continue; }
      carry = Buffer.from(joined.subarray(lastNewline + 1));
      if (transcriptLinesReadMessage(joined.subarray(0, lastNewline).toString("utf8").split("\n"), messageUuid)) return true;
      if (Date.now() - sliceStart >= DRAIN_SLICE_MS) {
        await new Promise((r) => setImmediate(r));
        sliceStart = Date.now();
      }
    }
    // A last line with no newline yet is a line too.
    return carry.length > 0 && transcriptLinesReadMessage([carry.toString("utf8")], messageUuid);
  } finally {
    await handle.close();
  }
}

/** `transcriptHasRead` for the file a state is tailing, and the files it was
 *  tailing before a `switchFile` (a message read before `/clear` was read). */
export async function hasRead(state: TailerState, messageUuid: string): Promise<boolean> {
  if (await transcriptHasRead(state.jsonlPath, messageUuid)) return true;
  for (const prior of [...state.priorJsonlPaths].reverse()) {
    if (await transcriptHasRead(prior, messageUuid)) return true;
  }
  return false;
}

/** True when `path` was written within `windowMs` — used as a death-watch veto:
 *  a log file the agent touched a beat ago proves it's alive even if a single
 *  `has-session` probe raced a kill/recreate. Silent (false) on a missing file. */
export function fileWrittenWithin(path: string, windowMs: number): boolean {
  try {
    return Date.now() - fsStatSync(path).mtimeMs < windowMs;
  } catch {
    return false;
  }
}

/** What a single death-watch poll should do given this tick's signals.
 *   - `reset` — the session is alive/unreachable, or its log was just written
 *               (provably alive): zero the miss counter.
 *   - `wait`  — a `gone` probe with a stale log, but not yet enough consecutive
 *               ones: increment and keep watching.
 *   - `fire`  — `threshold` consecutive `gone`+stale probes: declare death. */
export type DeathTickOutcome = "reset" | "wait" | "fire";

/**
 * Pure per-tick decision for the death watch, factored out so the destructive
 * branch is unit-testable without real timers or a live tmux server. `misses`
 * is the run of consecutive death-signalling ticks BEFORE this one.
 *
 * Only a definitive `gone` counts toward death; `alive`/`unreachable` (a busy-
 * server EAGAIN) and a freshly-written log both reset — either proves the
 * session isn't actually dead, so a transient probe failure can never abandon a
 * live session.
 */
export function deathTickOutcome(
  args: { liveness: SessionLiveness; logFresh: boolean; misses: number; threshold: number },
): DeathTickOutcome {
  if (args.liveness !== "gone") return "reset";
  if (args.logFresh) return "reset";
  return args.misses + 1 < args.threshold ? "wait" : "fire";
}

/** Default turn-stall threshold — 10 minutes, matching the subagent
 *  staleness backstop (`AGETOR_SUBAGENT_STALE_MS`). Deliberately generous: a
 *  long tool call (a full test suite, a big build) writes NO JSONL between
 *  its `tool_use` and `tool_result` lines, so anything much shorter would
 *  false-positive on real work. The mark is soft (an amber "may be stuck",
 *  never a settle) and self-clears, so an occasional slow-tool trip is
 *  cosmetic. */
export const TURN_STALL_DEFAULT_MS = 600_000;

/** Env-tunable stall threshold (`AGETOR_TURN_STALL_MS`), read per-call so
 *  tests can flip it without a module reload. */
function turnStallMs(): number {
  const raw = Number(process.env.AGETOR_TURN_STALL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : TURN_STALL_DEFAULT_MS;
}

export type StallTickOutcome = "none" | "fire" | "clear-live" | "clear-silent";

/**
 * One turn-stall watchdog tick, pure (mirrors `deathTickOutcome`). The
 * watchdog catches the failure mode the pane scraper's known-modal matchers
 * can't: an interactive TUI dialog agetor has no signature for (a setup
 * wizard, a new claude prompt) freezing an in-flight turn while the card
 * shows a healthy "running" (2dot2dot code-review incident 2026-08-15,
 * 13 minutes invisible behind an `/auto-mode-setup` wizard).
 *
 * `quietMs` is transcript silence (`now - max(lastJsonlAppendAt,
 * stallFloorAt)`) — pane activity deliberately does NOT count, because a
 * frozen TUI still animates its spinner. `subagentsFresh` is a thunk (one
 * statSync per running subagent row) consulted only once quiet has crossed
 * the threshold — a parent turn quietly waiting on live background agents is
 * normal, not a wedge.
 *
 *   - "fire": emit the stalled sentinel, latch.
 *   - "clear-live": activity returned mid-turn — emit the resumed sentinel,
 *     unlatch.
 *   - "clear-silent": the turn is over — unlatch without an event (the done
 *     handler clears the orchestrator-side mark; a resume banner after the
 *     turn already completed would just be noise).
 */
export function stallTickOutcome(args: {
  turnInFlight: boolean;
  quietMs: number;
  thresholdMs: number;
  fired: boolean;
  subagentsFresh: () => boolean;
}): StallTickOutcome {
  if (!args.turnInFlight) return args.fired ? "clear-silent" : "none";
  if (args.quietMs < args.thresholdMs || args.subagentsFresh()) {
    return args.fired ? "clear-live" : "none";
  }
  return args.fired ? "none" : "fire";
}

/** Reset the stall clock + latch — called at every prompt-delivery point
 *  (embedded-prompt spawn, deferred paste, `sendTurn`, `pasteFollowUp`) so a
 *  turn started after a long idle gap measures its own silence, not the
 *  gap's. */
export function resetStallClock(state: TailerState): void {
  state.stallFloorAt = Date.now();
  state.stallFired = false;
}

/** Run one watchdog tick against a session — called from the JSONL backstop
 *  poll chain (`armPollTimer`), which never fully stops while the session is
 *  alive, so the check keeps running even when fs.watch goes quiet. Emits on
 *  the active turn's chunk handler (falling back to the last known one), the
 *  same routing `signalSessionDeath` uses. */
export async function checkTurnStall(state: TailerState): Promise<void> {
  const thresholdMs = turnStallMs();
  const quietMs = Date.now() - Math.max(state.lastJsonlAppendAt, state.stallFloorAt);
  const inFlight = turnInFlight(state);
  // The subagent probe (an async DB read plus a stat per running row) runs only
  // when the outcome could depend on it: a turn in flight whose transcript has
  // been quiet past the threshold. Same laziness as the old thunk.
  const subagentsFresh = inFlight && quietMs >= thresholdMs
    ? await subagentActivityWithin(state.taskId, thresholdMs)
    : false;
  const outcome = stallTickOutcome({
    turnInFlight: inFlight,
    quietMs,
    thresholdMs,
    fired: state.stallFired,
    subagentsFresh: () => subagentsFresh,
  });
  if (outcome === "none") return;
  if (outcome === "clear-silent") {
    state.stallFired = false;
    return;
  }
  const onChunk = state.turnQueue[0]?.onChunk ?? state.lastChunk;
  if (outcome === "clear-live") {
    state.stallFired = false;
    onChunk?.("status", `${TURN_STALL_RESUMED_STATUS_PREFIX}transcript activity picked back up`);
    return;
  }
  state.stallFired = true;
  // The backend may add where to look (tmux: how to attach, and the last
  // lines of the pane, so the run log answers "stuck on WHAT?").
  const hint = state.backend.stallHint?.() ?? "";
  onChunk?.(
    "status",
    `${TURN_STALLED_STATUS_PREFIX}no transcript activity for ${Math.round(quietMs / 60_000)}m while a turn is in flight${hint}`,
  );
}

/** How often the death watch ticks. A tick is a `kill(pid, 0)` syscall on the
 *  pane's process — the `tmux has-session` fork only runs to confirm a dead
 *  pid or on the periodic re-validation (`createDeathProbe`). */
const DEATH_POLL_MS = 400;
/** Grace after the session disappears before we settle, so any final JSONL
 *  bytes (a real end_turn that landed just before the session died) are
 *  flushed and read first — matches codex-tmux's DEATH_GRACE_MS. */
const DEATH_GRACE_MS = 250;
/** Consecutive definitive `gone` probes required before declaring death —
 *  debounces a transient tmux failure. Now that only a `gone` (server up,
 *  session absent) probe counts — an `unreachable` server hiccup resets the
 *  counter — this is ~1.6s of the session being provably absent. Exported so
 *  codex-tmux's death watch shares the exact `deathTickOutcome` contract rather
 *  than a hand-copied "mirror" that could silently drift. */
export const DEATH_MISS_THRESHOLD = 4;
/** A log file written within this window vetoes a death: the agent is provably
 *  alive, so a lone `gone` probe that raced a kill/recreate can't settle it.
 *  Exported and shared with codex-tmux (see `DEATH_MISS_THRESHOLD`). */
export const DEATH_JSONL_QUIET_MS = 3_000;

/**
 * Settle an in-flight turn (or a held task — see below) because its tmux
 * session died unexpectedly.
 *
 * While a turn is genuinely in flight, emits the shared
 * `SESSION_DIED_STATUS_PREFIX` sentinel (which the orchestrator's chunk
 * handler pattern-matches to flip the card to `blocked` and mark the run's
 * handle), then resolves the active turn so the done handler runs — exactly
 * mirroring the claude API-error path, where the outcome is driven by the
 * handle flag, not the exit code.
 *
 * When there's no turn in flight and death fired only because the task is
 * held open for background agents, the sentinel would lie: there's no
 * active handle for the orchestrator to flip to `blocked`, so a held task
 * actually releases to `review` instead. That case emits a plain status
 * chunk WITHOUT the sentinel prefix — see the held branch below.
 *
 * No-ops when no turn is in flight AND the task isn't held for background
 * agents (`heldProbeSafe`): if the final flush already popped the slot
 * (the turn genuinely completed a beat before the session vanished) and
 * nothing is holding the card open, there's nothing to settle — an idle
 * session dying between turns is out of scope (the card isn't "running"; a
 * re-run self-heals via spawn's pre-kill). When the task IS held, the main
 * run already resolved so there's no slot/onEndOfTurn to settle below (both
 * branches are skipped harmlessly) — this call still emits the held-death
 * status (via `state.lastChunk`, the succeeded run's handler) and,
 * unconditionally at the bottom, orphans any still-`running` subagent rows,
 * which is what lets the orchestrator's settle hook release the hold.
 */
export function signalSessionDeath(state: TailerState): void {
  const inFlight = turnInFlight(state);
  if (!inFlight && !heldProbeSafe(state.taskId)) return;
  // The turn (if any) is being settled by a different sentinel below — an
  // armed slash token has nothing left to watch for.
  state.pendingSlashToken = null;
  const slot = state.turnQueue[0];
  const onChunk = slot?.onChunk ?? state.lastChunk ?? (() => {});
  onChunk(
    "status",
    inFlight
      ? `${SESSION_DIED_STATUS_PREFIX}${state.backend.describe()} ended unexpectedly — task blocked`
      // Held-probe-driven death, no active turn: the main run already
      // resolved, so there's no handle for the orchestrator to flip to
      // `blocked`. A card held in `running` for the agents releases to
      // `review`; a failed turn's card (already `blocked`) only has its agent
      // rows ended. The probe can't tell the two apart, so the line covers
      // both honestly instead of reusing the sentinel, which the orchestrator
      // would otherwise pattern-match into a "blocked" breadcrumb that never
      // happens for this path.
      : `${state.backend.describe()} ended while background agents were running — the background agents were ended (a card held open for them is released)`,
  );
  if (slot && slot.resolve) {
    state.turnQueue.shift();
    state.lastChunk = slot.onChunk;
    const resolve = slot.resolve;
    slot.resolve = null;
    slot.reject = null;
    resolve(0);
  } else if (state.onEndOfTurn) {
    const handler = state.onEndOfTurn;
    state.onEndOfTurn = null;
    handler();
  }
  // The session is a corpse — stop tailing it. Leave the sessions map entry +
  // the (now-empty) turnQueue intact; a subsequent re-run replaces this state
  // via spawnClaudeViaTmux's pre-kill. Deliberately do NOT reject remaining
  // slots (the only in-flight one was just resolved) — a spurious "session
  // killed" rejection would double-settle the run.
  state.watcher?.close();
  state.watcher = null;
  if (state.pollTimer) { clearTimeout(state.pollTimer); state.pollTimer = null; }
  state.driver.stopTimers?.();
  // The session is gone, so a notification-triggered watchdog waiting on it
  // will never see content or a normal end-turn either way — cancel rather
  // than let it fire redundantly (harmlessly, since `fireContinuationWatchdog`
  // would just find an empty/mismatched queue head — but there's nothing to
  // gain by leaving it ticking on a dead session).
  clearContinuationWatchdog(state);
  state.subagentWatcher?.detach();
  state.subagentWatcher = null;
  // The tmux session is provably gone, so nothing will ever write another
  // subagent transcript line for this task — a still-`running` subagent row
  // would otherwise hold the task in `running` forever waiting on an agent
  // that no longer exists. Release it the same way the run itself is
  // released above.
  // Sync context (a death handler): the DB flip and the settle hook it fires
  // need no ordering against anything after this line, so run it detached.
  void orphanRunningSubagents(state.taskId).catch((e: unknown) => {
    console.error(`[claude-tmux] orphaning subagents failed for task ${state.taskId}:`, e);
  });
}

/**
 * Settle an in-flight turn because a BACKGROUND agent's own transcript
 * emitted an API-error line (`isApiErrorMessage: true` — 529 Overloaded,
 * 400, any status; see `mapJsonlEventToChunks`). `claude-subagents.ts`'s
 * tailer has already settled that subagent's own row `failed` by the time
 * this fires (see `attachSubagentWatcher`'s `onApiError` — wired below in
 * `attachTailer`); this module-side half propagates that failure to the
 * PARENT turn, which the subagent tailer cannot do itself — it is read-only
 * w.r.t. the agent and has no `TailerState` to act on.
 *
 * Reuses `CLAUDE_API_ERROR_STATUS_PREFIX`, the same sentinel the main
 * stream's own API errors emit, so the orchestrator's chunk handler needs
 * zero changes: prefix match → `handle.apiError = true` +
 * `updateColumn(taskId, runId, "blocked", "api-error")`; the done handler
 * folds that into run `failed` — identical to a main-stream API error.
 *
 * Mirrors `signalSessionDeath`'s in-flight settle mechanics exactly (emit
 * the sentinel via the head slot's `onChunk`, resolve the slot / fire
 * `onEndOfTurn`) but performs NONE of its teardown: the tmux session is
 * provably alive — a background agent errored, not the session itself — so
 * the JSONL watcher, poll/scrape timers, and the subagent watcher all stay
 * attached, and `orphanRunningSubagents` is deliberately NOT called. Other
 * background agents may legitimately still be running and must keep being
 * tailed (#92 semantics: only the errored subagent's own row settles).
 *
 * Won't-fix, by design: after this settle, a GENUINELY recovering main
 * agent's next assistant line can trigger `maybeAdoptContinuation`,
 * resurrecting the card from `blocked` to a fresh continuation run. That's
 * intentional self-healing, not a bug — the aborted run stays `failed`; a
 * real recovery lands as its own adopted run. The truly-stuck case (no more
 * assistant lines ever arrive) simply stays `blocked`, which is the whole
 * point of this feature.
 */
export function signalSubagentApiError(
  state: TailerState,
  info: { subagentId: string; detail: string; runId: string },
): void {
  if (!turnInFlight(state)) {
    // No active turn to abort — the tailer already settled the subagent's
    // own row and already called `fireSettle`, which is what lets a held
    // task (main run already succeeded, only background agents keep it
    // open) release to `review` on its own. There is no main-turn handle
    // here to flip to `blocked`. If the task IS held, still leave a
    // breadcrumb on the main stream so the failure isn't silent — mirrors
    // `signalSessionDeath`'s held branch ("say so honestly instead of
    // reusing the sentinel": there's no handle for the orchestrator to flip
    // to `blocked`, so a sentinel here would just lie). Neither in flight
    // nor held: truly nothing to do. The probe also answers true for a turn
    // that failed with its agents still running, whose card is already
    // `blocked` and never releases to `review`; it can't tell the two apart,
    // so the line holds for both, like the session-death one.
    if (heldProbeSafe(state.taskId)) {
      const onChunk = state.lastChunk ?? (() => {});
      onChunk(
        "status",
        `background agent hit an API error (${info.detail}) — it stopped; the other background agents `
          + `keep running (a card held open for them is released when they finish)`,
      );
    }
    return;
  }
  // Run association: a STALE async subagent spawned by an OLDER run can
  // error while a NEWER run is in flight on this same session — settling
  // here would wrongly abort the new run over an old failure. `TurnSlot`
  // carries no run id (verified: `interface TurnSlot` above is just
  // `{ onChunk, resolve, reject }`), so this can't be checked locally;
  // resolved via the same orchestrator-injected-probe seam as
  // `heldSessionProbe` (`setActiveRunProbe`, wired in orchestrator.ts next
  // to `setHeldSessionProbe`). Unset `activeRunProbe` (unit tests that
  // drive this function directly, with no orchestrator wiring) allows
  // through unconditionally — same posture as every other probe in this
  // file when unregistered.
  if (activeRunProbe !== null && info.runId !== activeRunProbeSafe(state.taskId)) return;
  // The turn is being settled by a different sentinel below — an armed
  // slash token / staged end_turn / hold-until-idle latch all have nothing
  // left to watch for. Mirrors `signalUnknownCommand`'s "queue popped ⇒
  // nothing staged" invariant: without clearing `pendingEndTurn`, a stale
  // staged end_turn from BEFORE this abort could pop the user's *retry*
  // slot via the poll's empty-text flush and instantly mis-resolve the new
  // run as succeeded. `holdUntilIdle` likewise has no folded turn left to
  // wait out once the slot underneath it is gone.
  state.pendingSlashToken = null;
  state.pendingEndTurn = null;
  state.holdUntilIdle = false;
  const slot = state.turnQueue[0];
  const onChunk = slot?.onChunk ?? state.lastChunk ?? (() => {});
  onChunk(
    "status",
    `${CLAUDE_API_ERROR_STATUS_PREFIX}background agent aborted: ${info.detail}`,
  );
  if (slot && slot.resolve) {
    state.turnQueue.shift();
    state.lastChunk = slot.onChunk;
    const resolve = slot.resolve;
    slot.resolve = null;
    slot.reject = null;
    resolve(0);
  } else if (state.onEndOfTurn) {
    const handler = state.onEndOfTurn;
    state.onEndOfTurn = null;
    handler();
  }
  // Nothing will end this turn naturally now — cancel any watchdog waiting
  // on it so it can't fire redundantly against an already-settled slot.
  clearContinuationWatchdog(state);
}

/** Arm the mid-run death watch. Unlike codex (one-shot sessions), a claude
 *  session is long-lived and idle between turns, so we gate the actual
 *  liveness probe (tmux: `has-session`) on a turn being in flight — an idle session
 *  dying isn't a "running task" problem (and `signalSessionDeath` would no-op
 *  anyway) UNLESS the task is being held open for background agents
 *  (`heldSessionProbe`, the #92 hold: the main run already resolved but the
 *  kanban card stays `running` while subagents finish). Without probing
 *  during a hold, a session dying mid-hold would go undetected until the
 *  next boot's reconciliation — the poll would hit `!turnInFlight` on every
 *  tick and reset `misses` to 0 forever. While a turn IS in flight (or the
 *  task is held), when the session vanishes we one-shot stop the poll, give
 *  the FS a grace beat to surface any final bytes, flush, then settle via
 *  `signalSessionDeath`. Torn down by `disposeTailerState` (intentional
 *  teardown clears it before the kill, so a Stop/delete can't be mistaken
 *  for an unexpected death). */
export function startDeathWatch(state: TailerState): void {
  if (state.deathTimer) return;
  // Only a definitive `gone` probe (the host answered, this session absent)
  // counts toward death; an `unreachable` answer (a busy host, a probe that
  // failed) resets the counter. Require DEATH_MISS_THRESHOLD consecutive `gone`
  // probes, and veto on recent JSONL writes, so a live task is never wrongly
  // blocked. Reset on any tick where the session is alive/unreachable, the
  // JSONL was just written, or no turn is running (and the task isn't held
  // open for background agents).
  // Push-aware liveness: a backend that tracks the session itself (tmux's
  // control client, via `%sessions-changed`) lets the watch back off to a 15s
  // safety backstop and wake immediately on session exit; otherwise it polls
  // `backend.liveness()` every `DEATH_POLL_MS`.
  const backend = state.backend;
  let misses = 0;
  state.deathTimer = createAdaptiveDeathWatch({
    sessionName: backend.describe(),
    pollMs: DEATH_POLL_MS,
    controlKnownAlive: () => backend.controlKnownAlive?.() ?? null,
    subscribeSessionGone: (_name, onGone) => backend.subscribeGone?.(onGone) ?? (() => {}),
    onTick: async () => {
      if (!turnInFlight(state) && !heldProbeSafe(state.taskId)) {
        misses = 0;
        return "ok";
      }
      // Compute the log-recency veto lazily — it only matters for a `gone`
      // probe, and `gone` is the rare tick, so we skip a statSync on every
      // `alive` poll.
      const liveness = await backend.liveness();
      const outcome = deathTickOutcome({
        liveness,
        logFresh: liveness === "gone" && fileWrittenWithin(state.jsonlPath, DEATH_JSONL_QUIET_MS),
        misses,
        threshold: DEATH_MISS_THRESHOLD,
      });
      if (outcome === "reset") { misses = 0; return "ok"; }
      if (outcome === "wait") { misses++; return "fast"; }
      state.deathTimer = null;
      setTimeout(() => {
        flushSync(state);
        signalSessionDeath(state);
      }, DEATH_GRACE_MS);
      return "stop";
    },
  });
}

/** Backstop poll cadence while the session has shown life within the last
 *  `POLL_IDLE_AFTER_MS` — matches the original fixed `setInterval` rate. */
const POLL_FAST_MS = 400;
/** Backstop poll cadence once `lastActivityAt` has been quiet for
 *  `POLL_IDLE_AFTER_MS` or longer. fs.watch stays the primary signal (its own
 *  callback flushes immediately, independent of this timer) — this only
 *  changes how often the cheap "did fs.watch miss anything" stat-and-read
 *  backstop runs for a session nobody is doing anything with. Never fully
 *  stops (see the scraper's own idle-throttle comment for why a hard stop
 *  would be wrong here too: a native AskUserQuestion modal writes no JSONL,
 *  so something must keep noticing when the session goes busy again). */
const POLL_SLOW_MS = 5_000;
/** How long the session must be quiet before the backstop poll backs off
 *  from `POLL_FAST_MS` to `POLL_SLOW_MS`. */
const POLL_IDLE_AFTER_MS = 30_000;

/**
 * Arm (or re-arm) the JSONL backstop poll. Self-rescheduling `setTimeout`
 * rather than a fixed `setInterval`: each tick decides the NEXT tick's delay
 * from how long the session has been quiet, so the cadence backs off to
 * `POLL_SLOW_MS` on its own once idle, and — because `rearmPollTimerFast`
 * below cancels and reschedules on any fresh activity — snaps back to
 * `POLL_FAST_MS` immediately rather than waiting out a stale long wait.
 * Chained after `flush` settles (not fire-and-forget) so a slow flush can't
 * pile up overlapping poll ticks against the same session.
 */
function armPollTimer(state: TailerState, delayMs: number = POLL_FAST_MS): void {
  // Capture the handle by identity rather than relying on `state.pollTimer`'s
  // truthiness: `rearmPollTimerFast` (fs.watch callback) can fire *while*
  // this tick's `flush` is still awaiting, clear+replace `state.pollTimer`
  // with a brand-new chain, and then this tick's `.finally` would see a
  // truthy-but-different pollTimer and reschedule anyway — spawning a second
  // independent self-rescheduling chain that multiplies every time that
  // race repeats. Comparing against the exact handle this closure owns means
  // only the chain `state.pollTimer` still actually points at may continue.
  const handle: ReturnType<typeof setTimeout> = setTimeout(() => {
    // `disposeTailerState` / `signalSessionDeath` null `pollTimer`
    // synchronously on teardown; a superseding `armPollTimer` call (via
    // `rearmPollTimerFast`) overwrites it with a different handle. Either
    // way, if `state.pollTimer` isn't this handle anymore, this chain is
    // stale — don't run its flush.
    if (state.pollTimer !== handle) return;
    void flush(state).finally(async () => {
      // Watchdog tick before the superseded-chain guard: a stalled session's
      // stall/resume transitions must not depend on which poll chain
      // survives a rearm race. Cheap when nothing is wrong (pure arithmetic;
      // the subagent statSync probe only runs past the threshold).
      try {
        await checkTurnStall(state);
      } catch (e) {
        console.error(`[claude-tmux] stall check failed for task ${state.taskId}:`, e);
      }
      if (state.pollTimer !== handle) return;
      const idleMs = Date.now() - state.lastActivityAt;
      armPollTimer(state, idleMs >= POLL_IDLE_AFTER_MS ? POLL_SLOW_MS : POLL_FAST_MS);
    });
  }, delayMs);
  state.pollTimer = handle;
}

/** Cancel whatever poll tick is pending and re-arm at `POLL_FAST_MS`
 *  immediately. Called from every place that counts as "fresh activity" for
 *  the poll cadence specifically (fs.watch events, a turn starting, a folded
 *  follow-up paste) so a session that's been backed off to `POLL_SLOW_MS`
 *  doesn't wait out a stale long tick before resuming full-rate backstop
 *  polling. No-op when no poll timer is armed yet (pre-`attachTailer`, or an
 *  already-disposed session) — nothing to snap back to. */
export function rearmPollTimerFast(state: TailerState): void {
  if (!state.pollTimer) return;
  clearTimeout(state.pollTimer);
  armPollTimer(state, POLL_FAST_MS);
}

/**
 * Arm every per-session observer (main tailer, fs.watch, poll backstop,
 * scraper, death watch, subagent watcher) and resolve once the subagent
 * watcher has finished SEEDING.
 *
 * Everything but the watcher is armed synchronously, in the same order as
 * before. `attachSubagentWatcher` returns its handle synchronously too, but
 * seeds cooperatively in the background (yielding to the event loop between
 * slices instead of blocking it for the whole rehydration — the fix for the
 * restore-time stall); awaiting `handle.ready` here keeps the old contract
 * that callers' `ready` status / reattach continue only after the task's
 * subagent rows are loaded. `watcherMs` is how long that wait took, for the
 * slow-launch breadcrumb.
 *
 * If the session is disposed while we wait (`disposeTailerState` detaches
 * the watcher and nulls `state.subagentWatcher`, which also resolves `ready`)
 * we return without touching the state again. `ready` never rejects, so
 * nothing past the synchronous arming can reject here either.
 */
export async function attachTailer(state: TailerState): Promise<{ watcherMs: number }> {
  // Drain whatever's already in the file (claude may have written events
  // before our watcher attached).
  void flush(state);
  state.watcher = fsWatch(state.jsonlPath, { persistent: false }, () => {
    void flush(state);
    rearmPollTimerFast(state);
  });
  // Backstop poll. macOS fs.watch (FSEvents/kqueue) coalesces rapid appends
  // and drops notifications on slow append-only streams — we saw a real run
  // where the first event came through fine and then 16 more events silently
  // accumulated in the JSONL without firing the watcher. A 400ms tick is
  // cheap (one stat + read-if-grew) and bulletproof; it backs off to
  // `POLL_SLOW_MS` after `POLL_IDLE_AFTER_MS` of quiet (see `armPollTimer`).
  armPollTimer(state);
  state.driver.onAttach?.();
  startDeathWatch(state);
  return armSubagentWatcher(state);
}

/**
 * Track any background/sub agents this session spawns: arm the subagent
 * watcher on the session's `subagents` folder and wait for its seed.
 * Idempotent re-arm: dispose a prior handle first so a re-attach
 * (reconcileOrphans defensive overwrite) or a `switchFile` can't leave two
 * watchers polling the same dir.
 */
async function armSubagentWatcher(state: TailerState): Promise<{ watcherMs: number }> {
  state.subagentWatcher?.detach();
  const seq = ++state.subagentArmSeq;
  const attachRunId = (await tasks.get(state.taskId))?.runId;
  // Disposed, or armed again (a `switchFile`), while the task row was being
  // read: attaching now would leak a watcher nothing will ever detach.
  if (state.subagentArmSeq !== seq) return { watcherMs: 0 };
  const watcher = attachSubagentWatcher({
    taskId: state.taskId,
    jsonlPath: state.jsonlPath,
    // For stall attribution only (the watcher's lag labels name the run);
    // `task.runId` is set before any spawn/reattach reaches here, and an
    // unknown run just means an unattributed label.
    runId: attachRunId ?? undefined,
    onApiError: (info) => signalSubagentApiError(state, info),
  });
  state.subagentWatcher = watcher;
  const watcherStart = performance.now();
  try {
    await watcher.ready;
  } catch {
    // `ready` is documented never to reject; if that ever regresses, a failed
    // seed must not take the launch/reattach down with it.
  }
  // Nothing is touched after the await: if the session was disposed (or
  // re-attached) while seeding, `disposeTailerState` already detached and
  // nulled the handle, and callers detect that themselves by checking that
  // `sessions.get(taskId) === state` before announcing anything.
  return { watcherMs: Math.round(performance.now() - watcherStart) };
}

/**
 * Close every watcher and timer the tailer holds for a session and reject any
 * queued turn slot so dependent promises settle. The transcript half of a
 * driver's dispose (`disposeSessionState` in `claude-tmux.ts` calls it, then
 * clears its own fields). Safe to call with `undefined`.
 *
 * `orphanSubagents` gates whether this dispose also flips the task's
 * `running` subagent rows to `orphaned`. Only pass `true` when the agent is
 * provably gone: the session is being torn down for good (delete, archive,
 * agent switch) or was killed right before a respawn. Leave it `false` when
 * the same session is about to be attached again, where it may still be alive
 * and still writing subagent transcripts.
 */
export function disposeTailerState(state: TailerState | undefined, orphanSubagents = false): void {
  if (!state) return;
  state.watcher?.close();
  state.watcher = null;
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
  state.driver.stopTimers?.();
  if (state.deathTimer) state.deathTimer.stop();
  state.deathTimer = null;
  clearContinuationWatchdog(state);
  // Release the subagent watcher's fs.watch + poll timer. Read-only teardown:
  // this stops us TAILING the subagent files, never the agent itself.
  state.subagentArmSeq++;
  state.subagentWatcher?.detach();
  state.subagentWatcher = null;
  // Sync context (session teardown): detached, nothing after it depends on the flip.
  if (orphanSubagents) {
    void orphanRunningSubagents(state.taskId).catch((e: unknown) => {
      console.error(`[claude-tmux] orphaning subagents failed for task ${state.taskId}:`, e);
    });
  }
  state.onEndOfTurn = null;
  state.pendingEndTurn = null;
  state.lastLocalCommandName = null;
  state.lastLocalCommandArgs = null;
  // A respawned session must not inherit the previous process's mirror
  // attribution window — a `Kept model as` line from the NEW session would
  // otherwise be credited to a mirror that drove the OLD one.
  state.lastModelMirrorAt = 0;
  const err = new Error("session killed");
  // Null `resolve`/`reject` after rejecting each slot — mirrors
  // `popEndOfTurn`'s own settle convention and is what makes `sendTurn`'s
  // onPasteFailure guard ("a non-null `reject` here means the slot is still
  // genuinely pending") actually true: without this, a slot this function
  // just rejected still LOOKS pending to that guard if a paste failure for it
  // fires afterwards.
  for (const slot of state.turnQueue.splice(0)) {
    const reject = slot.reject;
    slot.resolve = null;
    slot.reject = null;
    reject?.(err);
  }
}
