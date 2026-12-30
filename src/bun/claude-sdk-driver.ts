/**
 * The Claude driver for an agent host (docs/plans/agent-host-claude-sdk.md §3.3, §3.4, §7.1, §7.2, §7.4).
 *
 * A run does not own an agent process: a detached `claude-sdk` host does, and its append-only log is the
 * truth. This module is the core's replaying reader of that log (P3): one `HostClient` per host, started at
 * record 1 on every (re)start, one parser (`SdkSession.handle`) and one settle path (`settleRun`, which
 * resolves the `done` promise `attachDoneHandler` is waiting on). Content, tool rows, continuations and
 * subagents come from the session file through the transcript tailer (`claude-session-tailer.ts`); the
 * host's records drive control: when a turn ends, which message was read, a question or permission
 * request, a limit, the end of the agent.
 *
 * Every Claude Code run goes through this module: there is no switch and no terminal driver (T60). The one
 * exception is `AGETOR_CLAUDE_DRIVER=fake` (tests and e2e), which `spawnAgent` answers in-process and which never
 * reaches a host.
 *
 * The module imports no orchestrator code (the orchestrator imports it): what it needs from there comes
 * through `setSdkDriverHooks`.
 */

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "./db-path.ts";
import { readAccountFileText } from "./no-follow.ts";
import { isImagePath } from "../shared/attachments.ts";
import { REFS_HEADING } from "../shared/refs.ts";
import type { ClaudeExtOp } from "../shared/claude-ext.ts";
import { neutralizeHarnessStackContinuationTags, wrapHarnessStackContinuation } from "../shared/harness-stack.ts";
import { harnesses, queuedInputs, runs, tasks as taskRows } from "./db-async.ts";
import { withoutClaudeSessionMarks } from "./claude-ext/claude-cli.ts";
import { ExtError, type LaunchHold, type ParkedAsk } from "./claude-ext/types.ts";
import { buildClaudeLaunch, CLAUDE_REJECT_MESSAGE, claudeLimits, type BuildClaudeLaunchInput } from "./claude-sdk-options.ts";
import { jsonlPathFor, rememberClaudeCwd } from "./claude-session-path.ts";
import {
  attachTailer,
  clearContinuationWatchdog,
  disposeTailerState,
  untagLineUuid,
  drainForTurnEnd,
  drainSessionFileSync,
  drainUntil,
  hasRead,
  makeTailerState,
  openTurnSlot,
  rebaseFile,
  transcriptHasRead,
  resumeJsonlOffset,
  switchFile,
  type SessionBackend,
  type SessionLiveness,
  type TailerState,
  type TurnSlot,
} from "./claude-session-tailer.ts";
import { CLAUDE_API_ERROR_STATUS_PREFIX, userLineHasHumanContent, type ParsedJsonlEvent } from "./claude-transcript.ts";
import { assertClaudeTrustGrant, withdrawClaudeTrustForTask, type ClaudeTrustGrant } from "./claude-trust.ts";
import { repairClaudeSettings } from "./hook-installer.ts";
import { HostClient, HostGoneError, HostRequestLostError } from "./host/client.ts";
import { launchHost, type LaunchHostOptions } from "./host/launcher.ts";
import { LaunchCancelledError, launchWhenFree } from "./launch-wait.ts";
import { isHostId, type ClaudeAnswer, type ClaudeControlEvent, type ClaudeLaunch, type ClaudeTaskSummary, type HostRecord } from "./host/protocol.ts";
import { cleanupHostFiles, endHostLeftovers, findHostsOfTask, hostAgentGone, hostLiveness, readAgentProcIdOrUnreadable, readHostState, STARTING_GRACE_MS, stopHost, type HostLiveness } from "./host/registry.ts";
import {
  activeAskQuestionsForTask,
  answerTmuxPrompt,
  findTmuxPromptById,
  getAskQuestionsById,
  registerAskQuestions,
  registerTmuxPrompt,
  resolveAskQuestions,
  type AskQuestionsAnswer,
} from "./interactions.ts";
import {
  buildFormCard,
  buildLinkCard,
  buildPermissionCard,
  buildPlanCard,
  buildQuestions,
  CLAUDE_CARD_LABELS,
  formAnswer,
  hostCardId,
  questionAnswer,
  rec,
  type FormCard,
} from "./claude-cards.ts";
import { listAllForTask as listQueuedInputs, markDelivered, moveToTray, requeue, revokeDelivery, withTaskQueue } from "./queued-inputs.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import { CLAUDE_SIGN_IN_STATUS_PREFIX, HARNESS_LIMIT_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX, isReconnectingStatusText, type ClaudeSignInStatus } from "../shared/types.ts";

// -- hooks the orchestrator lends ------------------------------------------------------------------------------------

export interface SdkDriverHooks {
  /** The run id the orchestrator has just minted for a continuation the tailer adopts (`startContinuationRun`),
   *  read synchronously inside the tailer's adoption. */
  openingContinuationRunId(taskId: string): string | null;
  /**
   * Rule 7 (§3.4): the agent ended and never read the run's message. The orchestrator starts the same run again
   * through a new host with the same message id (and the run row, once). Returns whether it took over: when it
   * did, the old handle is dropped without settling.
   */
  resendUnread(taskId: string, runId: string, messageId: string): Promise<boolean>;
  /**
   * The session can take messages again (its connection came back, a card was answered or withdrawn): the messages
   * that waited in the queue (§7.4) go now. Fire and forget; the caller handles its own failures.
   */
  queueMayDrain(taskId: string): void;
  /**
   * The host's background work changed (its `tasks` list or its wake-ups), or a replay of its log reached the end:
   * `holding` is whether it holds work now (`SdkSession.holdsWork`). The orchestrator moves a held card to review or
   * back to running by it. Fire and forget; the caller handles its own failures.
   */
  holdChanged(taskId: string, holding: boolean): void;
  /** A `rate_limit_event` the host reported (any status), as Claude wrote it: the usage meter takes its numbers. Never throws into the driver. */
  rateLimit(taskId: string, event: { type: "rate_limit_event"; rate_limit_info: Record<string, unknown> }): void;
  /**
   * The conversation moved to a new session id (`/clear`, F8) and its file exists, with no open run of the host's session to
   * save it on: the task's latest run keeps it, so the next host resumes the new conversation. Fire and forget.
   */
  sessionIdChanged(taskId: string, sessionId: string): void;
  /**
   * The task's session can be asked for something now: no turn is open on a host that is followed live. Sent when the last
   * turn or run ends, when a replay or a reconnect finds none open, and, a turn open or not, when a request of a server starts
   * or stops waiting with no run to own a card (`parkedAsksOf`), a card made for it included. Fire and forget; the receiver
   * looks again before it acts, the turn included.
   */
  sessionIdle?(taskId: string): void;
  /** The host of the task's session has ended, however it did. Fire and forget. */
  sessionEnded?(taskId: string): void;
}

let hooks: SdkDriverHooks = { openingContinuationRunId: () => null, resendUnread: async () => false, queueMayDrain: () => {}, holdChanged: () => {}, rateLimit: () => {}, sessionIdChanged: () => {} };
/** Answers the hooks there were. */
export function setSdkDriverHooks(h: SdkDriverHooks): SdkDriverHooks {
  const before = hooks;
  hooks = h;
  return before;
}

let testHostEnv: Record<string, string | undefined> | undefined;
/** Test seam: extra environment for the host processes this driver starts (the host's own short clocks). */
export function __setHostEnvForTest(env: Record<string, string | undefined> | undefined): void {
  testHostEnv = env;
}

// -- shapes ------------------------------------------------------------------------------------------------------------

/** A run served by a host: the handle `registerActiveRun` / `attachDoneHandler` take, plus `begin`. */
export interface SdkAgent extends SpawnedAgent {
  /** Start reading the host's log. Called once the run is registered, so no record is handled before it can be settled. */
  begin(): void;
  readonly hostId: string;
  readonly runId: string;
}

export function isSdkAgent(a: SpawnedAgent): a is SdkAgent {
  return typeof (a as Partial<SdkAgent>).begin === "function" && typeof (a as Partial<SdkAgent>).hostId === "string";
}

/** Start the log reading of a run's agent, if it is a host one. Called by `attachDoneHandler`. */
export function beginSdkAgent(a: SpawnedAgent): void {
  if (isSdkAgent(a)) a.begin();
}

export interface SdkSpawnArgs {
  taskId: string;
  runId: string;
  /** Proof that the run's folders are trusted (`ensureClaudeTrust`): nothing starts Claude without it. */
  trustGrant: ClaudeTrustGrant;
  /** The `queued_inputs` id of the prompt: also the SDK message `uuid` (P10). */
  messageId: string;
  prompt: string;
  /** Whether the person typed the prompt (`queued_inputs.typed`); `launchHostParked` reads it from the message row. */
  messageTyped?: boolean;
  cwd: string;
  claudeBin: string;
  /** The agent's whole environment (`pinClaudeConfigDir(buildClaudeSessionEnv(harnessEnv))`, with the core's own tokens removed). */
  env: Record<string, string | undefined>;
  /** What `CLAUDE_CONFIG_DIR` holds in `env`, or null when the key is absent (`buildClaudeLaunch`'s `configDir`). */
  envConfigDir: string | null;
  /** Where claude writes its session file (`claudeReadRootsForLaunch(...).configDir`). */
  readConfigDir: string;
  /** The folder of the account's `.claude.json` (`claudeReadRootsForLaunch(...).claudeJsonDir`). Absent: the user's Chrome default is not read. */
  claudeJsonDir?: string;
  /** Whether to connect Claude in Chrome (`connectsChrome`); `launchHostParked` decides it once, for every try of the launch. */
  chrome?: boolean;
  session: { id: string; resume: boolean };
  mode: string | null;
  model: string;
  effort: string | null;
  extraDirectories?: readonly string[];
  pipelineMcp?: BuildClaudeLaunchInput["pipelineMcp"];
  tools?: BuildClaudeLaunchInput["tools"];
  fast?: boolean;
  claudeVersion?: string | null;
  /**
   * What this session must not start before the user approved it (`claude-ext/launch-hold.ts`). Asked once, right before the
   * host starts: the wait for an earlier one can be long, and the project's files can change during it.
   */
  extHold?: () => Promise<LaunchHold>;
  onChunk: ChunkHandler;
  onSessionId?: (sessionId: string) => void;
  /** Asked between two tries of a launch the registry refuses, and after `extHold`: true ends the launch (Stop, delete, archive). */
  launchCancelled?: () => boolean | Promise<boolean>;
}

let sendTimeoutMs = 15_000;
/** Test seam: how long a caller waits for the answer to a `prompt` command before it returns with the message still waiting. */
const STOP_UNVERIFIED_TEXT = "Stop could not end the agent host or check that it is gone: the agent may still be working. The run stays open until that can be checked; Stop can be pressed again, and deleting the task gives up on it.";
const AGENT_UNVERIFIED_TEXT = "The agent host is gone but the agent it started could not be checked: it may still be working. The run stays open until that can be checked; deleting the task gives up on it.";

const SWEEP_RETRY_MS = 500;
/** A line that opens the next turn can be stamped a moment before the record of the turn before it: this much is let through. */
const TURN_RECORD_MARGIN_MS = 1_000;
const SWEEP_RETRY_MAX_MS = 30_000;
/** The pause before a stopped run's messages are put away again after a failed write: doubled each time, up to the maximum. */
const SETTLE_RETRY_MS = 250;
const SETTLE_RETRY_MAX_MS = 10_000;

let leftoverWait: { unverifiedWaitMs?: number; retryMs: number } = { retryMs: 2_000 };
/** Test seam: how long the end of a dead host's leftovers waits on a process it cannot verify, and how often it asks again. */
export function __setLeftoverWaitForTest(wait: { unverifiedWaitMs?: number; retryMs: number } | undefined): void {
  leftoverWait = wait ?? { retryMs: 2_000 };
}

export function __setSendTimeoutForTest(ms: number): void {
  sendTimeoutMs = ms;
}

/** What a run entry carries. */
interface RunEntry {
  runId: string;
  onChunk: ChunkHandler;
  /** Messages this run carries: its first one and every one folded into it. */
  msgIds: Set<string>;
  /** The message that started the run (null for a continuation, which no message started): every other one is asked about at a turn's end (rule 4). */
  firstMsg: string | null;
  /** Folded messages an earlier turn's end found unread: each starts a turn of its own, and reads as read once its `user` line is on disk at a later one. */
  ownTurn: Set<string>;
  /** Messages a turn of this run has read (its record listed them, or their line showed it): none is waited for again. */
  read: Set<string>;
  /** When the run row was opened, for a run re-attached at boot: a replayed turn recorded before it is never its turn by rules 2 and 6. */
  openedAt: number | null;
  /** The messages a run re-attached at boot carried then, until `sweepNeverSent` has asked which of them the host received. */
  unconfirmed: string[] | null;
  /**
   * Messages the host had not acknowledged when their sender stopped waiting. One leaves when the host takes it or, after a
   * refusal, once it is back in the queue: until then the ones behind it wait (`gate`).
   */
  late: Set<string>;
  /** The last `turn` that left the run open for a message it had not read (rule 4). */
  held: Extract<HostRecord, { k: "turn" }> | null;
  /** Where this run's session id is saved (`/clear` gives the conversation a new one). */
  onSessionId: ((id: string) => void) | null;
  slot: TurnSlot | null;
  resolve: (code: number) => void;
  reject: (err: Error) => void;
  settled: boolean;
  /** Stop was asked for this run. */
  stopRequested: boolean;
  /**
   * The ids the stopped turn's own record listed, kept while the host's `stop` event (which says what Stop left unread) has
   * not come: the host records it only after the turn it interrupted has ended. Null until that turn ends.
   */
  stopTurn: ReadonlySet<string> | null;
  /** The Stop settlement's first try (`finishStopped`), which a second caller waits for instead of settling twice. Set until the run settles or the tries end. */
  stopSettle: Promise<void> | null;
  /** A run the transcript opened (a background task finishing, a wake-up). */
  continuation: boolean;
  /** A continuation a line of Claude's own opened, not a notification: its turn had started by then. */
  openedInTurn: boolean;
  /** Boot replay: a host that is dead with no end in its log orphans the run (§3.3 row 8) instead of failing it loudly. */
  bootReplay: boolean;
  /** A replayed run's `firstMsg` was taken from the host's log (the first of its messages shown sent). */
  firstSeen: boolean;
  /** Called (boot replay only) when the host is dead and its log holds no end for this run. */
  onOrphan: (() => void) | null;
}

interface HostCardInfo {
  cardId: string;
  req: string;
  kind: "permission" | "question" | "plan" | "elicitation";
  taskId: string;
  runId: string;
  hostId: string;
  /** What the choice keys mean, by the key the card shows. */
  keys: Record<string, ClaudeAnswer>;
  /** A question card: the question texts in order. */
  questions?: string[];
  /** An MCP form card: the form and the request it answers (the content is typed back from the answers). */
  form?: FormCard;
  payload?: Record<string, unknown>;
  session: SdkSession;
}

const sessions = new Map<string, SdkSession>(); // taskId -> the session of the task's current host
/** Serializes async attach calls per task so two `SdkSession`s never connect to the same host. */
const taskSessionLocks = new Map<string, Promise<unknown>>();

function withTaskSessionLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const prev = taskSessionLocks.get(taskId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  taskSessionLocks.set(taskId, next);
  const cleanup = (): void => {
    if (taskSessionLocks.get(taskId) === next) taskSessionLocks.delete(taskId);
  };
  next.then(cleanup, cleanup);
  return next;
}

/** A connection must stay up this long before emitting "reconnected". */
const RECONNECT_STABLE_NOTICE_MS = 2_000;
/**
 * A "reconnecting" notice issued but not seen sent within this long is taken as lost (its append failed), so it no
 * longer holds back the next one.
 */
const RECONNECT_NOTICE_LOST_MS = 10_000;
const RECONNECTING_STATUS_TEXT = "reconnecting to the agent host";
const RECONNECTED_STATUS_TEXT = "reconnected to the agent host";

/**
 * Boot (N5): every run of a task is added to its session before the first replay starts, or a record could be
 * handled before the run it belongs to exists. While held, `begin()` of a replaying session is parked.
 */
let beginsHeld = false;
const parkedBegins = new Set<SdkSession>();
export function holdSdkBegins(): void {
  beginsHeld = true;
}
export function releaseSdkBegins(): void {
  beginsHeld = false;
  const parked = [...parkedBegins];
  parkedBegins.clear();
  for (const s of parked) s.begin();
}
const hostCards = new Map<string, HostCardInfo>(); // card id -> info

/** Close every client and tailer without stopping any host: a quit with "keep", and a test's simulated core restart. */
export function disposeSdkSessions(): void {
  for (const s of [...sessions.values()]) s.disposeWithoutStopping();
  sessions.clear();
  hostCards.clear();
}

// -- idle sessions (docs/architecture/agent-host.md, "Idle Claude sessions") ------------------------------------------------

/*
 * Only a task in Done gives up its idle session. A task in Running, Review or Blocked keeps its host whatever the keep-awake
 * setting and however many are idle: an idle session there is often one between a background command (or subagent, or
 * wake-up) ending and Claude's turn about it, and ending it then threw that turn away (SIGTERM, exit 143). Archive, delete,
 * Stop and Stop all end the session as before.
 */

let idleReview: Promise<void> = Promise.resolve();
let idleReviewAgain = false;
let idleReviewRunning = false;

/**
 * End the idle sessions of the tasks in Done. Runs one at a time (a call during a review runs it once more after). Never ends
 * work: the host is sent `stop` with `ifIdle`, and a host that is busy by then ignores it.
 */
export function reviewIdleSessions(): Promise<void> {
  if (idleReviewRunning) {
    idleReviewAgain = true;
    return idleReview;
  }
  idleReviewRunning = true;
  idleReview = (async () => {
    try {
      do {
        idleReviewAgain = false;
        await reviewIdleSessionsOnce();
      } while (idleReviewAgain);
    } catch (e) {
      console.warn(`[claude-sdk-driver] reviewing the idle sessions failed:`, e);
    } finally {
      idleReviewRunning = false;
    }
  })();
  return idleReview;
}

/** One idle session, as `pickIdleSessionsToRelease` sees it. */
export interface IdleSessionView {
  taskId: string;
  /** The task's card is in Done. */
  done: boolean;
}

/** The idle sessions to end: those of a task in Done, and no other. The order of the answer is the order of `idle`. */
export function pickIdleSessionsToRelease(idle: readonly IdleSessionView[]): string[] {
  return idle.filter((s) => s.done).map((s) => s.taskId);
}

/** The idle sessions whose task is in Done and has no message waiting to go to it. A row that cannot be read keeps the session. */
async function idleSessionsToRelease(): Promise<SdkSession[]> {
  const idle = [...sessions.values()].filter((s) => s.isIdle());
  if (idle.length === 0) return [];
  const views: IdleSessionView[] = [];
  for (const s of idle) {
    // A message waiting to go to this session (`queued`, `sending`) is about to make it busy: it is not idle.
    const waiting = await queuedInputs.list(s.taskId).then((rows) => rows.some((r) => r.state === "queued" || r.state === "sending"), () => true);
    if (waiting) continue;
    const done = (await taskRows.get(s.taskId).catch(() => null))?.column === "done";
    views.push({ taskId: s.taskId, done });
  }
  const release = new Set(pickIdleSessionsToRelease(views));
  return idle.filter((s) => release.has(s.taskId));
}

async function reviewIdleSessionsOnce(): Promise<void> {
  // A hold that ran out by the clock told nobody (`setSdkExtBusy`): look at every session again.
  for (const s of sessions.values()) s.refreshIdle();
  await Promise.all((await idleSessionsToRelease()).map((s) => s.releaseIfIdle()));
}

/** The task's card moved (to Done, say): a session of it that is idle may have to end now. */
export function noteSdkTaskColumnChanged(taskId: string): void {
  if (sessions.get(taskId)?.isIdle()) void reviewIdleSessions();
}

/**
 * A quit that keeps the tasks: the idle sessions of tasks in Done are asked to end (`stop` with `ifIdle`, the host decides);
 * every other session goes on. Resolves once the hosts acknowledged the commands, bounded by the caller.
 */
export async function releaseIdleSessionsOnQuit(): Promise<number> {
  // A sign-in the manager keeps a session for ends with the app that shows it.
  for (const s of sessions.values()) s.setExtBusy(0);
  const release = await idleSessionsToRelease();
  await Promise.all(release.map((s) => s.releaseIfIdle()));
  return release.length;
}

// -- card ids and labels: claude-cards.ts ------------------------------------------------------------------------------

export { CLAUDE_CARD_LABELS, hostCardId };

// -- the session ---------------------------------------------------------------------------------------------------------

interface SessionInit {
  taskId: string;
  hostId: string;
  /** The harness the host was started for (`harnessOfRun`). */
  harnessId: string;
  cwd: string;
  sessionId: string;
  readConfigDir: string;
  /** True for a core restart: records older than `beginAt` are a replay. */
  replay: boolean;
  /**
   * Where the transcript cursor starts: the end of the file a resumed conversation continues, sampled BEFORE its host was
   * started (the host sends the first message as soon as the agent is up, and what the agent writes from then on is this
   * run's), else 0: read from the start.
   */
  parkAt: number;
  seen: Set<string>;
}

/**
 * One host, as the core sees it. All record handling is serialised through `chain`, so a `turn` (which drains
 * the transcript, an await) cannot overtake the records before it.
 */
export class SdkSession {
  readonly taskId: string;
  readonly hostId: string;
  readonly harnessId: string;
  readonly cwd: string;
  readonly client: HostClient;
  readonly tailer: TailerState;
  readonly runs: RunEntry[] = [];
  /** The host's `exit` or `fail` was seen, or the registry says it is dead. */
  ended = false;
  exited: Promise<void>;
  private resolveExited!: () => void;
  agentPid: number | null = null;
  limitRejected: string | null = null;
  /** The structured limit the last `limit` event carried (what the account switch needs), cleared at the end of the turn. */
  private limitSignal: { resetAtMs: number | null; type: string | null } | null = null;
  authError: string | null = null;
  /** The host's last `state` event was not `idle`: Claude is in a turn (including one that answers a finished task). */
  hostTurnRunning = false;
  /** The host has said whether Claude is in a turn (a `state` event): with none, `hostTurnRunning` says nothing. */
  private sawState = false;
  /** When the last `turn` record that was handled was written: the turn of every line before it is over. */
  private lastTurnAt: number | null = null;
  /** When the agent was started (the `launched` record), or when this core first saw the host. */
  startedAt = Date.now();
  /** The turns this host has finished, the replayed ones included. */
  finishedTurns = 0;
  /** Stop was asked: the transcript opens no continuation run any more. */
  stopping = false;
  /** The host's last `auth` result that was not ok: what the sign-in action is shown for. */
  authState: ClaudeSignInStatus["state"] | null = null;
  /** The host's last `tasks` list: every live background task (a subagent, a command, a monitor), ambient ones included. */
  tasksNow: ClaudeTaskSummary[] = [];
  /** How many wake-ups Claude has scheduled (the Stop hook's view, F15). */
  wakeupCount = 0;
  /** Whether the host held work at the last look (`holdsWork`): `holdChanged` fires when this flips. */
  private holding = false;
  /** Ids of every message of ours (the `queued_inputs` ids are the SDK uuids, P10): a transcript line that carries one is ours, never a continuation. */
  private readonly ownMessageIds = new Set<string>();
  stopUnread: string[] = [];
  /** The host's `stop` event has come (`stopUnread` is its list). */
  private stopSeen = false;
  /**
   * The `delivered` writes `onMessageRead` has started and that have not finished, by message id. The queue shows only
   * what Claude has not read yet, so a message leaves it as soon as its turn starts or it is folded in, not when the turn
   * ends. An entry goes when its write ends, so one that failed is tried again at the next line for the message, and
   * `settleMessages` waits for it before it reads the row.
   */
  private readonly readWrites = new Map<string, Promise<void>>();
  private chain: Promise<void> = Promise.resolve();
  private begun = false;
  private readonly replayMode: boolean;
  /** The host's last record when the client connected: records up to it are a replay. Null until known. */
  private replayUntil: number | null = null;
  private replayFinished: boolean;
  /** The work the end of a replay queues (cards, unsent messages) is done too: `sessionIdle` waits for it. */
  private replaySettled: boolean;
  /** Resolves when the replay reached its end or the session was dropped (boot waits for it for a host that is dead: `awaitDeadHostReplays`). */
  readonly replayDone: Promise<void>;
  private resolveReplayDone: () => void = () => {};
  /** When a record was last handled or the replay last moved: a replay that stalls is not waited for. */
  progressAt = Date.now();
  /** The runs this session settled (their `done` resolved), by id. */
  readonly settledRunIds = new Set<string>();
  /**
   * `ask` records the host wrote that no card was made for yet: one replayed from the log (cards are made once the replay
   * is over), or one that arrived while no run of ours was open (a continuation turn the transcript has not opened yet).
   * Each waits here, keyed by the request id, until a run is open; the host's `answered` or `ask-gone` takes it out.
   */
  private readonly parkedAsks = new Map<string, Extract<HostRecord, { k: "ask" }>>();
  private readonly readConfigDir: string;
  /** The `cmd` records of prompts seen so far: a turn with no ids matches only a run whose message was already sent (§3.4 rule 2, "at that point in the log"). */
  private readonly cmdMsgs = new Set<string>();
  /** A `turn` of this host carried ids of ours: every later turn with none belongs to a continuation (rule 6). */
  private hostSentIds = false;
  /** Where the transcript cursor of this host's first conversation file starts (`launched.transcriptStart`), applied once the first `session` record names the file. */
  private transcriptStart = 0;
  private sawSession = false;
  private fileWait: ReturnType<typeof setTimeout> | null = null;
  /** The tailer is attached to the transcript file: it can be read on demand (an ask that waits for a run). */
  private tailerAttached = false;
  private unsubscribers: Array<() => void> = [];
  private goneListeners = new Set<() => void>();
  disposed = false;
  private sawLaunch = false;
  private sawEnd = false;
  /** The one handling of the host's end (`onGone`): a second caller waits for the same one. */
  private ending: Promise<void> | null = null;
  /** The sweeps of never-sent messages run one at a time; a database that refused one is asked again later (N33). */
  private sweeping: Promise<unknown> = Promise.resolve();
  private sweepRetry: ReturnType<typeof setTimeout> | null = null;
  private sweepRetryMs = SWEEP_RETRY_MS;
  /** Disposed by `stopSdkTask`: a stopped run whose messages could not be put away yet is still settled by this session. */
  private settleAfterDispose = false;
  /** Runs with an active "reconnecting" notice waiting for a "reconnected" recovery line. */
  private reconnectingRuns = new Set<string>();
  /**
   * The run panel's reconnect banner follows the run's latest event (`runIsReconnecting`), so the driver mirrors it
   * from the events in the order they are sent (`noteRunEvent`): a run is in `reconnectBannerUp` while its last sent
   * event is a reconnecting notice. `reconnectNoticesUnsent` counts the notices issued but not sent yet, with the time
   * of the last one. A disconnect issues a notice only when neither holds, so connection flaps add one line, and an
   * event that takes the banner down during an outage puts it back (one notice, after that event).
   */
  private reconnectBannerUp = new Set<string>();
  private reconnectNoticesUnsent = new Map<string, { count: number; lastAt: number }>();
  /** The host connection is down (a disconnect, or a host not reached yet) and not yet back. */
  private hostDown = false;
  private reconnectedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(init: SessionInit) {
    this.taskId = init.taskId;
    this.hostId = init.hostId;
    this.harnessId = init.harnessId;
    this.cwd = init.cwd;
    this.replayMode = init.replay;
    this.replayFinished = !init.replay;
    this.replaySettled = !init.replay;
    this.replayDone = new Promise<void>((r) => {
      this.resolveReplayDone = r;
    });
    if (this.replayFinished) this.resolveReplayDone();
    this.readConfigDir = init.readConfigDir;
    this.exited = new Promise<void>((r) => {
      this.resolveExited = r;
    });
    this.client = new HostClient({ dataDir, id: init.hostId });
    const jsonlPath = jsonlPathFor(init.cwd, init.sessionId, init.readConfigDir);
    this.tailer = makeTailerState({
      taskId: init.taskId,
      jsonlPath,
      sessionId: init.sessionId,
      offset: init.parkAt,
      seenLineUuids: init.seen,
      backend: this.makeBackend(),
      driver: {
        agentFor: (done) => this.agentForAdopted(done),
        ownsLine: (evt) => this.stopping || this.cannotStartTurn(evt) || (typeof evt.uuid === "string" && this.ownMessageIds.has(untagLineUuid(evt.uuid))),
        ownsMessageId: (uuid) => this.ownMessageIds.has(untagLineUuid(uuid)),
        onMessageRead: (uuid) => this.onMessageRead(untagLineUuid(uuid)),
      },
    });
  }

  /**
   * A transcript line that can never be the start of a turn on an agent host, so it opens no continuation run (§3.4: a run on a host
   * ends only with the host's own `turn` record, and nothing could end one opened by a line that is not a start):
   *  - any line once the host is over (`exit`, `fail` or the registry's "dead"): no `turn` will ever come, and the dying agent's last
   *    lines are written after that;
   *  - a user line with nothing a person typed (a `tool_result`, or the `[Request interrupted by user]` marker): the agent writes it when
   *    its pipe to a killed host closes. On a host the agent is never at a terminal, so an interrupt that Agetor did not send (Stop
   *    sets `stopping`) is the end of a turn, not a new one. A turn starts with an assistant line, a notification or our own message;
   *  - after a restart, a line written before the last `turn` record: the turn it belongs to is over, and no other `turn` will come
   *    for it. The whole transcript is read again then, and a line nothing remembers would open a run that never ends on a task
   *    that is done.
   */
  private cannotStartTurn(evt: ParsedJsonlEvent): boolean {
    if (this.ended) return true;
    const lineAt = typeof evt.timestamp === "string" ? Date.parse(evt.timestamp) : NaN;
    if (this.replayMode && this.lastTurnAt !== null && lineAt + TURN_RECORD_MARGIN_MS < this.lastTurnAt) return true;
    return evt.type === "user" && evt.origin?.kind !== "task-notification" && !userLineHasHumanContent(evt);
  }

  /**
   * Claude read one of our messages: a line of its transcript shows it, or the host's `read` event says so (of several
   * messages Claude runs together as one turn the transcript names only the last). It is `delivered` now, so the
   * queue stops showing it as "Sending" while Claude works on it. A message the host's Stop listed as unread stays as it is.
   */
  private onMessageRead(id: string): void {
    if (!this.ownMessageIds.has(id) || this.readWrites.has(id) || this.stopUnread.includes(id)) return;
    const run = this.runs.find((x) => !x.settled && x.msgIds.has(id));
    const write: Promise<void> = markDelivered(id, run?.runId ?? null)
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (this.readWrites.get(id) === write) this.readWrites.delete(id);
      });
    this.readWrites.set(id, write);
  }

  /**
   * Remember the ids of every message this task has sent, so an idle host re-read from its start opens no run for them.
   * Delivered ones too: a delivered message is exactly the one a re-read of the transcript finds.
   */
  async loadOwnMessageIds(): Promise<void> {
    for (const m of await listQueuedInputs(this.taskId).catch(() => [])) this.ownMessageIds.add(m.id);
  }

  // -- the backend the tailer reads liveness and control from --------------------------------------------------------

  private makeBackend(): SessionBackend {
    return {
      kind: "sdk-host",
      describe: () => `agent host ${this.hostId}`,
      liveness: async (): Promise<SessionLiveness> => {
        if (this.ended) return "gone";
        if (this.client.connected) return "alive";
        // Only the host's own records, or the client's `gone` (the registry said dead AND the whole log was handed
        // over first), end a run here: a probe that says unknown or dead is never a death of the session, so a loaded
        // core cannot settle a run on a guess.
        const l = await hostLiveness(dataDir, this.hostId).catch(() => null);
        return l !== null && l.kind === "alive" ? "alive" : "unreachable";
      },
      agentPid: () => this.agentPid,
      interrupt: async () => {
        await this.send("interrupt", {});
      },
      close: async () => {
        await this.send("stop", {});
      },
      controlKnownAlive: () => (this.ended ? false : this.client.connected ? true : null),
      subscribeGone: (onGone) => {
        this.goneListeners.add(onGone);
        return () => this.goneListeners.delete(onGone);
      },
    };
  }

  // -- the host's answer to a command -------------------------------------------------------------------------------

  /** Open watches for the result of a command: each looks at every record and settles when one answers it. */
  private readonly resultWatchers = new Set<(r: HostRecord) => void>();

  /**
   * Watch for the host's own result of a command, started BEFORE the command is sent. A host acknowledges a command when
   * it takes it; whether claude accepted it (a refused mode, an unknown model, a task already gone) comes later as a
   * record: the `sdk` event of the success, or an `err` line naming the command. `match` reads one record and says
   * whether it settles the watch. The wait is bounded by `claudeLimits.commandResultMs` (a command never holds anything
   * longer; an answer that never comes is "unconfirmed", not a failure and not a success).
   */
  watchResult(match: (r: HostRecord) => CommandResult | null): { result: () => Promise<CommandResult>; cancel: () => void } {
    let settle!: (c: CommandResult) => void;
    const p = new Promise<CommandResult>((res) => {
      settle = res;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watcher = (r: HostRecord): void => {
      const got = match(r);
      if (got) done(got);
    };
    const done = (c: CommandResult): void => {
      clearTimeout(timer);
      this.resultWatchers.delete(watcher);
      settle(c);
    };
    this.resultWatchers.add(watcher);
    timer = setTimeout(() => done({ state: "unconfirmed" }), claudeLimits.commandResultMs);
    return { result: () => p, cancel: () => done({ state: "unconfirmed" }) };
  }

  private feedResultWatchers(r: HostRecord): void {
    if (this.resultWatchers.size === 0 || !this.replayFinished) return;
    for (const w of [...this.resultWatchers]) w(r);
  }

  private cmdCounter = 0;
  /** A command with an id the host dedupes on: the same call twice is one command. */
  send(type: string, extra: Record<string, unknown>, id?: string): Promise<void> {
    const cmdId = id ?? `${type}-${Date.now().toString(36)}-${(this.cmdCounter += 1)}`;
    return this.client.send({ id: cmdId, type: type as never, ...extra });
  }

  // -- starting ------------------------------------------------------------------------------------------------------------

  /** The work queued behind the records handled so far (boot waits for it to drain). */
  pendingWork(): Promise<void> {
    return this.chain;
  }

  /**
   * Record that a "reconnecting" status line was issued for `runId` by the caller (the host is not reached yet), so
   * recovery clears the banner. Call it before the line is issued.
   */
  markReconnecting(runId: string): void {
    this.hostDown = true;
    this.reconnectingRuns.add(runId);
    this.noteNoticeIssued(runId);
  }

  private noteNoticeIssued(runId: string): void {
    const unsent = this.reconnectNoticesUnsent.get(runId);
    this.reconnectNoticesUnsent.set(runId, { count: (unsent?.count ?? 0) + 1, lastAt: Date.now() });
  }

  /** Whether the run's banner is up, or about to be: a new notice would only repeat it. */
  private reconnectNoticeShowing(runId: string): boolean {
    if (this.reconnectBannerUp.has(runId)) return true;
    const unsent = this.reconnectNoticesUnsent.get(runId);
    return !!unsent && unsent.count > 0 && Date.now() - unsent.lastAt < RECONNECT_NOTICE_LOST_MS;
  }

  /** Issue a "reconnecting" notice for `run`, unless its banner is already up or about to be. */
  private issueReconnectNotice(run: RunEntry): void {
    if (run.settled || this.reconnectNoticeShowing(run.runId)) return;
    this.reconnectingRuns.add(run.runId);
    this.noteNoticeIssued(run.runId);
    run.onChunk("status", RECONNECTING_STATUS_TEXT);
  }

  /**
   * An event of `runId` was never sent (its append failed): a reconnecting notice among them no longer counts as
   * pending, so the next disconnect issues a new one. Nothing is issued here, so a database that keeps refusing the
   * line cannot make a loop of notices.
   */
  noteRunEventUnsent(runId: string, stream: string, data: string): void {
    if (stream !== "status" || !isReconnectingStatusText(data)) return;
    const unsent = this.reconnectNoticesUnsent.get(runId);
    if (unsent && unsent.count > 1) unsent.count -= 1;
    else this.reconnectNoticesUnsent.delete(runId);
  }

  /**
   * An event of `runId` was sent to the run panel, whoever wrote it (called in the run's send order, from the core's
   * `emit`). Keeps `reconnectBannerUp` equal to what the panel shows, and when an event takes the banner down while
   * the host is still unreachable, issues a notice after it so the outage stays visible.
   */
  noteRunEvent(runId: string, stream: string, data: string): void {
    if (stream === "status" && isReconnectingStatusText(data)) {
      this.reconnectBannerUp.add(runId);
      const unsent = this.reconnectNoticesUnsent.get(runId);
      if (unsent && unsent.count > 1) unsent.count -= 1;
      else this.reconnectNoticesUnsent.delete(runId);
      return;
    }
    this.reconnectBannerUp.delete(runId);
    if (stream === "status" && data === RECONNECTED_STATUS_TEXT) return;
    if (!this.hostDown || this.disposed || this.ended) return;
    const run = this.runs.find((r) => r.runId === runId);
    if (run) this.issueReconnectNotice(run);
  }

  /** Connect and start handling records (from record 1). */
  begin(): void {
    if (this.begun) return;
    if (beginsHeld && this.replayMode) {
      parkedBegins.add(this);
      return;
    }
    this.begun = true;
    this.unsubscribers.push(
      this.client.on("connected", (e) => {
        this.hostDown = false;
        if (this.reconnectedTimer) clearTimeout(this.reconnectedTimer);
        if (this.reconnectingRuns.size > 0 && !this.disposed && !this.ended) {
          this.reconnectedTimer = setTimeout(() => {
            this.reconnectedTimer = null;
            if (this.disposed || this.ended || !this.client.connected) return;
            for (const run of this.runs) {
              if (!run.settled && this.reconnectingRuns.has(run.runId)) {
                run.onChunk("status", RECONNECTED_STATUS_TEXT);
              }
            }
            this.reconnectingRuns.clear();
          }, RECONNECT_STABLE_NOTICE_MS);
          this.reconnectedTimer.unref?.();
        }
        this.replayUntil = e.lastSeq;
        this.chain = this.chain.then(() => {
          if (e.lastSeq === 0) this.finishReplay();
          else if (this.replayFinished) {
            this.kick();
            this.noteTurn(true);
            // With the connection down nobody could be asked to end (`releaseIfIdle`).
            if (this.isIdle()) void reviewIdleSessions();
          }
        });
      }),
      this.client.on("disconnected", () => {
        if (this.reconnectedTimer) {
          clearTimeout(this.reconnectedTimer);
          this.reconnectedTimer = null;
        }
        this.hostDown = true;
        if (this.disposed || this.ended) return;
        // A flap while the banner is still up (or its notice not sent yet) adds no line.
        for (const run of this.runs) this.issueReconnectNotice(run);
      }),
      this.client.on("record", (r) => {
        this.chain = this.chain.then(() => this.take(r)).catch((e: unknown) => {
          console.warn(`[claude-sdk-driver] handling a record of host ${this.hostId} failed:`, e);
        });
      }),
      this.client.on("gone", () => {
        this.chain = this.chain.then(() => this.onGone()).catch((e: unknown) => {
          console.warn(`[claude-sdk-driver] handling the end of host ${this.hostId} failed:`, e);
        });
      }),
    );
    void this.client.connect(0).catch((e: unknown) => {
      if (e instanceof HostGoneError) return; // `gone` carries it
      if (this.disposed) return;
      console.warn(`[claude-sdk-driver] host ${this.hostId} could not be reached:`, e);
    });
    // A restart reads the transcript only as the log's `turn` records say (`drainUntil`); live tailing starts once the replay is over.
    if (!this.replayMode) this.watchForFile();
  }

  /** The replay of the log reached its end: from here the transcript is tailed live. */
  private finishReplay(): void {
    if (this.replayFinished) return;
    this.replayFinished = true;
    this.progressAt = Date.now();
    this.resolveReplayDone();
    // The cards of the open asks come first, and only then do waiting messages go: a message must not pass the gate
    // (`gate` reads the cards) between the end of the replay and the card of a question that was open (§7.4).
    this.chain = this.chain.then(async () => {
      await this.settleOverContinuations();
      await this.flushParkedAsks();
      await this.sweepNeverSent();
      this.kick();
      this.noteIdle();
    }).catch((e: unknown) => console.warn(`[claude-sdk-driver] re-creating a card failed:`, e)).then(() => {
      this.replaySettled = true;
      this.noteTurn(true);
    });
    if (!this.ended) this.watchForFile();
    this.noteHold(true);
  }

  /**
   * After a restart: a continuation run an earlier core left open for a turn that was over already (it was opened for an old line
   * of the transcript, so the log holds no `turn` for it). Nothing would ever end it: it ends now, and its task leaves Running.
   * Claude must be in no turn, and the run's own turn must be known to be over: a `turn` came after the run was opened, or a line
   * Claude wrote inside a turn opened it. A run a notification opened may still wait for its turn to start, so it stays open.
   */
  private async settleOverContinuations(): Promise<void> {
    if (this.hostTurnRunning) return;
    for (const run of [...this.runs]) {
      if (run.settled || run.stopRequested || !run.bootReplay || !run.continuation || run.msgIds.size > 0) continue;
      const turnSince = run.openedAt !== null && this.lastTurnAt !== null && run.openedAt <= this.lastTurnAt;
      if (!turnSince && !(run.openedInTurn && this.sawState)) continue;
      run.onChunk("status", "turn complete", `sdkover:${this.hostId}:${run.runId}`);
      await this.settleRun(run, 0);
    }
  }

  /** Since when the session has been idle (`isIdle`), or null while it is not: how `refreshIdle` tells that it just went idle. */
  idleSince: number | null = null;

  /**
   * Idle as the idle-session review counts it (docs/architecture/agent-host.md, "Idle Claude sessions"): the host is up and
   * followed live, no turn runs, no run of ours is open, no question or permission waits (with a card or parked), the host
   * holds no work (`holdsWork`), and the extensions manager does not need it (`setSdkExtBusy`). The host decides again when
   * it gets the `stop` with `ifIdle`, from its own state, which also counts an ambient background task.
   */
  isIdle(): boolean {
    if (this.ended || this.disposed || this.stopping || !this.replayFinished || !this.sawSession) return false;
    if (this.hostTurnRunning || this.runs.length > 0 || this.parkedAsks.size > 0 || this.holdsWork()) return false;
    if (this.extBusyUntil > Date.now() || this.extRequests > 0 || this.extUses > 0) return false;
    for (const info of hostCards.values()) if (info.session === this) return false;
    return true;
  }

  /** Re-read `isIdle` after a record was handled; a session that just went idle has the idle sessions reviewed. */
  noteIdle(): void {
    if (this.refreshIdle()) void reviewIdleSessions();
  }

  /** Bring `idleSince` up to date. True when the session just went idle. */
  refreshIdle(): boolean {
    const idle = this.isIdle();
    if (idle === (this.idleSince !== null)) return false;
    this.idleSince = idle ? Date.now() : null;
    return idle;
  }

  /** The extensions manager needs the session until then (`setSdkExtBusy`). */
  private extBusyUntil = 0;
  /** Requests of the extensions manager under way (`sdkExtRequest`), and the changes that use the session (`useSdkSessionForExt`). */
  extRequests = 0;
  extUses = 0;
  setExtBusy(untilMs: number): void {
    this.extBusyUntil = untilMs;
    this.noteIdle();
  }

  /** A turn is open, or may be: the replay is not over yet, Claude works, or a run of ours has not settled. */
  get turnOpen(): boolean {
    return !this.replayFinished || this.hostTurnRunning || this.runs.some((r) => !r.settled);
  }

  /** The last answer `noteTurn` acted on. A session starts with a run, or with a replay. */
  private turnWasOpen = true;
  private parkedWas = "";
  /** Say `sessionIdle` when the last open turn ended, or a request with no card came or went. `again`: say it whenever no turn is open. */
  private noteTurn(again = false): void {
    if (!this.replaySettled || this.disposed || this.ended || this.stopping) return;
    const open = this.turnOpen;
    const parked = [...this.parkedAsks.keys()].join(" ");
    // A request that moved to a card, or came or went, is told with a turn open too: the manager shows it as waiting until then.
    const tell = (!open && (again || this.turnWasOpen)) || parked !== this.parkedWas;
    this.turnWasOpen = open;
    this.parkedWas = parked;
    if (!tell) return;
    try {
      hooks.sessionIdle?.(this.taskId);
    } catch {
      /* the receiver's own failures are its own */
    }
  }

  /** The requests of MCP servers that wait with no run to own a card. The replay may hold ones that were answered since. */
  parkedServerAsks(): ParkedAsk[] {
    if (!this.replayFinished || this.ended || this.disposed) return [];
    // One that has a card is answered there: it is not shown a second time.
    return [...this.parkedAsks.values()].filter((a) => a.kind === "elicitation" && !hostCards.has(hostCardId(this.hostId, a.req))).map((a) => {
      const p = rec(a.payload) ?? {};
      const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
      const url = text(p.url);
      const message = text(p.message);
      return {
        id: a.req,
        server: text(p.serverName) ?? "",
        ...(url ? { url } : {}),
        ...(message ? { message } : {}),
        ...(p.requestedSchema !== undefined ? { requestedSchema: p.requestedSchema } : {}),
      };
    });
  }

  /** Whether a server's request with this id still waits, parked or on a card it got meanwhile. */
  serverAskWaits(req: string): boolean {
    return this.parkedAsks.get(req)?.kind === "elicitation" || hostCards.get(hostCardId(this.hostId, req))?.kind === "elicitation";
  }

  /** The `stop` with `ifIdle` the host has not acknowledged yet. */
  private idleStop: Promise<void> | null = null;

  /**
   * Ask the host to end if it is still idle when it reads the command (the host decides; a busy host ignores it). Every ask has an
   * id of its own, for the host runs none twice and one it ignored must not be the last; the client sends an ask that was not
   * acknowledged again after a reconnect, with its id, and until then it is the one.
   */
  releaseIfIdle(): Promise<void> {
    if (!this.isIdle() || !this.client.connected) return Promise.resolve();
    return (this.idleStop ??= this.send("stop", { ifIdle: true }, `stop-idle-${crypto.randomUUID()}`).catch((e: unknown) => {
      console.warn(`[claude-sdk-driver] asking idle host ${this.hostId} to end failed:`, e);
    }).finally(() => (this.idleStop = null)));
  }

  /**
   * Whether the host holds work of the task's after a turn is over (P21, §7.8): a background task of the host's own
   * `tasks` list that is not ambient (a subagent, a command, a monitor), or a wake-up Claude scheduled. The host's list
   * is the whole answer: no clock decides it, and the transcript's subagent rows have no say. A host that has ended
   * holds nothing.
   */
  holdsWork(): boolean {
    if (this.ended) return false;
    return this.wakeupCount > 0 || this.tasksNow.some((t) => t.ambient !== true);
  }

  /** The host's first `session` record was handled: Claude Code has started the session (`init`). */
  get initialised(): boolean {
    return this.sawSession;
  }

  private initWaiters: Array<() => void> = [];
  /** Run `fn` once the session has seen `init` (now, when it has). A failure of `fn` is its own. */
  afterInit(fn: () => unknown): void {
    if (this.sawSession) {
      void Promise.resolve().then(fn).catch((e: unknown) => console.warn(`[claude-sdk-driver] a setting that waited for init failed:`, e));
      return;
    }
    this.initWaiters.push(() => void Promise.resolve().then(fn).catch((e: unknown) => console.warn(`[claude-sdk-driver] a setting that waited for init failed:`, e)));
  }

  /** The log is still being replayed after a restart (records older than the connection are being handled). */
  get replaying(): boolean {
    return !this.replayFinished;
  }

  /** False while the log is still being replayed after a restart: the list `holdsWork` reads is not the host's last yet. */
  get holdKnown(): boolean {
    return this.ended || this.replayFinished;
  }

  /** The number of things `holdsWork` counts (a status line says how many). */
  heldCount(): number {
    if (this.ended) return 0;
    return this.tasksNow.filter((t) => t.ambient !== true).length + this.wakeupCount;
  }

  /** Tell the orchestrator when the hold flipped. A replay says nothing until it is over (`finishReplay`). */
  private noteHold(force = false): void {
    const now = this.holdsWork();
    if (!force && (now === this.holding || !this.replayFinished)) return;
    this.holding = now;
    if (this.disposed) return;
    try {
      hooks.holdChanged(this.taskId, now);
    } catch {
      /* the hold's own failures are the orchestrator's */
    }
  }

  /** Messages that waited for this session go now (§7.4). */
  private kick(): void {
    if (this.disposed || this.ended) return;
    this.drainQueue();
  }

  private drainQueue(): void {
    try {
      hooks.queueMayDrain(this.taskId);
    } catch {
      /* the drain's own failures are the orchestrator's */
    }
  }

  /** What holds a new message back, if anything: Stop is ending the host, the connection is down, or a card of this host is open (§7.4). */
  gate(): "ok" | "stopping" | "reconnecting" | "card" | "unanswered" {
    if (this.disposed) return "ok";
    // A stopped run whose messages are still being put away holds the queue even after the host has ended: a new host must not
    // be handed a message that settlement is about to move.
    if (this.ended) return this.runs.some((r) => r.stopSettle !== null) ? "stopping" : "ok";
    if (this.stopping) return "stopping"; // the host only ends now: the message goes to the next one
    if (!this.client.connected) return "reconnecting";
    for (const info of hostCards.values()) if (info.session === this) return "card";
    if (this.runs.some((r) => r.late.size > 0)) return "unanswered"; // a message is with the host, not acknowledged: the ones behind it keep their order
    return "ok";
  }

  /** Attach the tailer as soon as Claude has written its session file (it can be late: no clock ends the wait). */
  private watchForFile(): void {
    if (this.disposed) return;
    if (existsSync(this.tailer.jsonlPath)) {
      void attachTailer(this.tailer).then(
        () => {
          this.tailerAttached = true;
        },
        (e: unknown) => console.warn(`[claude-sdk-driver] attaching the transcript failed:`, e),
      );
      return;
    }
    if (this.ended && this.runs.length === 0) return;
    this.fileWait = setTimeout(() => this.watchForFile(), 100);
  }

  // -- runs ------------------------------------------------------------------------------------------------------------------

  /** Add a run to this session and give it a slot in the tailer. */
  addRun(a: {
    runId: string;
    onChunk: ChunkHandler;
    msgId: string | null;
    msgIds?: readonly string[];
    continuation?: boolean;
    openedInTurn?: boolean;
    bootReplay?: boolean;
    onOrphan?: () => void;
    onSessionId?: (id: string) => void;
    openedAt?: number;
  }): { entry: RunEntry; agent: SdkAgent } {
    let resolve!: (code: number) => void;
    let reject!: (err: Error) => void;
    const done = new Promise<number>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => {});
    const onChunk = a.onChunk;
    const entry: RunEntry = {
      runId: a.runId,
      onChunk,
      msgIds: new Set([...(a.msgId ? [a.msgId] : []), ...(a.msgIds ?? [])]),
      firstMsg: a.continuation === true ? null : a.msgId ?? a.msgIds?.[0] ?? null,
      ownTurn: new Set(),
      read: new Set(),
      openedAt: a.openedAt ?? null,
      unconfirmed: a.bootReplay === true ? [...(a.msgIds ?? [])] : null,
      late: new Set(),
      held: null,
      onSessionId: a.onSessionId ?? null,
      slot: null,
      resolve,
      reject,
      settled: false,
      stopRequested: false,
      stopTurn: null,
      stopSettle: null,
      continuation: a.continuation === true,
      openedInTurn: a.openedInTurn === true,
      bootReplay: a.bootReplay === true,
      firstSeen: false,
      onOrphan: a.onOrphan ?? null,
    };
    this.runs.push(entry);
    this.turnWasOpen = true;
    for (const m of entry.msgIds) this.ownMessageIds.add(m);
    // An ask that waited for a run gets its card now (a continuation the transcript just opened, a run started meanwhile).
    if (this.parkedAsks.size > 0) {
      this.chain = this.chain
        .then(async () => {
          await this.flushParkedAsks();
          this.noteTurn();
        })
        .catch((e: unknown) => console.warn(`[claude-sdk-driver] making a card failed:`, e));
    }
    const slot: TurnSlot = { onChunk, resolve: null, reject: null };
    this.guardSlot(entry, slot);
    entry.slot = slot;
    openTurnSlot(this.tailer, slot);
    const agent: SdkAgent = {
      hostId: this.hostId,
      runId: a.runId,
      begin: () => this.begin(),
      kill: () => {
        void this.stopRun(entry).catch((e: unknown) => console.warn(`[claude-sdk-driver] stopping run ${a.runId} failed:`, e));
      },
      done,
    };
    return { entry, agent };
  }

  /**
   * The transcript's own end of turn is not an end here: the host's `turn` record is (§3.4). The slot's `resolve`
   * puts the slot back at the head of the queue, so content keeps flowing to the run until the host says it is over.
   */
  private guardSlot(entry: RunEntry, slot: TurnSlot): void {
    const put = (): void => {
      if (entry.settled || this.disposed) return;
      slot.resolve = redirect;
      slot.reject = fail;
      if (!this.tailer.turnQueue.includes(slot)) this.tailer.turnQueue.unshift(slot);
    };
    const redirect = (): void => put();
    const fail = (err: Error): void => {
      if (entry.settled || this.disposed) return;
      void this.failRun(entry, err.message);
    };
    slot.resolve = redirect;
    slot.reject = fail;
  }

  /** The tailer adopted a continuation (a task finishing, a wake-up): a run the transcript opened. */
  private agentForAdopted(_tailerDone: Promise<number>): SpawnedAgent {
    const runId = hooks.openingContinuationRunId(this.taskId);
    const adopted = this.tailer.turnQueue[this.tailer.turnQueue.length - 1];
    if (!runId || !adopted) {
      return { kill: () => {}, done: _tailerDone };
    }
    // The tailer pushed its own slot for the adopted turn: take it over rather than adding a second one.
    this.tailer.turnQueue.pop();
    const { agent } = this.addRun({ runId, onChunk: adopted.onChunk, msgId: null, continuation: true });
    return agent;
  }

  /** Whether a message of ours is carried by an open run. */
  openRunCarrying(msg: string): RunEntry | undefined {
    return this.runs.find((r) => !r.settled && r.msgIds.has(msg));
  }

  /** An open run that is not a continuation: the host is working for a message of ours. */
  hasRegularOpenRun(): boolean {
    return this.runs.some((r) => !r.settled && !r.continuation);
  }

  /** The run a new message folds into: the newest open one. */
  currentRun(): RunEntry | undefined {
    for (let i = this.runs.length - 1; i >= 0; i -= 1) if (!this.runs[i]!.settled) return this.runs[i];
    return undefined;
  }

  // -- commands ------------------------------------------------------------------------------------------------------------

  /**
   * Send a message to the agent (`prompt` carries the queued_inputs id as the SDK uuid, P10). Rejects when the host
   * refuses the command, is verified gone or this client is closed. A host that has not answered within the wait (busy,
   * replaying a big log, the connection down) is not an end of anything: it resolves with `acked: false`, the message
   * stays waiting, and `settled` is the command itself, which the client sends again after every reconnect and the host
   * dedupes on its id. The caller stops waiting for it; no clock ends the host (§7.8, P21).
   * `run` is the run that carries the message: it holds back the ones behind it meanwhile (`late`).
   */
  async sendPrompt(run: RunEntry, a: { msg: string; text: string; priority?: "now" | "next" | "later"; images?: string[]; typed?: boolean }): Promise<{ acked: boolean; settled: Promise<void> }> {
    this.ownMessageIds.add(a.msg);
    // The images of a message are the image files its references block names; the host reads each without following links and the
    // path stays in the text, so a file it cannot attach changes nothing (§3.6).
    const images = a.images ?? imagePathsOf(a.text);
    const sending = this.send("prompt", { msg: a.msg, text: a.text, ...(a.priority ? { priority: a.priority } : {}), ...(images.length > 0 ? { images } : {}), ...(a.typed ? { typed: true } : {}) }, `prompt-${a.msg}`);
    sending.catch(() => {}); // the caller may stop waiting: a later rejection is its `settled` to handle, not an unhandled one
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<"waiting">((resolve) => {
      timer = setTimeout(() => resolve("waiting"), sendTimeoutMs);
    });
    try {
      const outcome = await Promise.race([sending.then(() => "acked" as const), waited]);
      if (outcome !== "acked") {
        run.late.add(a.msg);
        void sending.then(
          () => {
            run.late.delete(a.msg);
            this.kick();
          },
          () => undefined, // refused: `settled`'s to handle, which puts the message back or ends the run
        );
      }
      return { acked: outcome === "acked", settled: sending };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stop (P19): `stop` asks the host to interrupt, stop the background tasks and end the session; unread ids come back in the `sdk stop` event. */
  async stopRun(entry: RunEntry): Promise<void> {
    entry.stopRequested = true;
    // `stop` ends the host's session: nothing the transcript says from here on opens a run (a notification the stop produced
    // is not a continuation; it would fail Blocked when the host exits).
    this.stopping = true;
    if (this.ended) {
      // S53: a host that went without saying its agent ended proves nothing about it; `onGone` waits for it and settles.
      if (!this.sawEnd && !(await hostAgentGone(dataDir, this.hostId).catch(() => false))) {
        entry.onChunk("status", AGENT_UNVERIFIED_TEXT);
        return;
      }
      await this.finishStopped(entry);
      return;
    }
    if (!this.client.connected) {
      // The host is unknown: a forced end (§7.2 footnote 1).
      if (await this.forceStop()) await this.settleForcedEnd();
      else this.stopUnverified([entry]);
      return;
    }
    await this.send("stop", {}, `stop-${this.hostId}`).catch(async (e: unknown) => {
      console.warn(`[claude-sdk-driver] stop of host ${this.hostId} was not acknowledged:`, e);
      if (!(await this.forceStop())) this.stopUnverified([entry]);
    });
  }

  /**
   * End the host by force. False when nothing shows that no agent of it is still working: a state file that cannot be read
   * ends nothing, and `released` means a process of it could not be verified or ended (S53; its `.json` was deleted, so the
   * host ends itself within 30 s, §7.2 footnote 1, which says nothing about the agent). True for a host that was ended or
   * is gone, and for one with no `.json` yet (the cancel marker keeps it from starting its agent).
   */
  private async forceStop(): Promise<boolean> {
    try {
      const res = await stopHost(dataDir, this.hostId, { force: true });
      if (res.kind === "still-running" || res.kind === "released") return false;
      return res.kind !== "starting" || readHostState(dataDir, this.hostId).kind === "missing";
    } catch (e) {
      console.warn(`[claude-sdk-driver] ending host ${this.hostId} by force failed:`, e);
      return false;
    }
  }

  /**
   * A Stop that ended nothing settles nothing: the runs stay open and say so, and `stop` waits for the host (the client sends
   * it again after every reconnect). The host's own records, or its proven death, end the runs as stopped.
   */
  private stopUnverified(open: readonly RunEntry[]): void {
    for (const run of open) {
      if (run.settled) continue;
      run.onChunk("status", STOP_UNVERIFIED_TEXT);
    }
    void this.send("stop", {}, `stop-${this.hostId}`).catch((e: unknown) => console.warn(`[claude-sdk-driver] stop of host ${this.hostId} failed:`, e));
  }

  /**
   * S53: the host is gone, and what the user stopped settles only once its agent is verified gone too. No time limit: the
   * agent may still be working. True once it is; false when `pending` says nothing waits any more, or the session is disposed.
   * A process that cannot be verified is noted by the first end of the host's leftovers, not by every look after it (S73).
   */
  private async awaitAgentGone(pending: () => boolean, say?: () => void): Promise<boolean> {
    let said = false;
    while (!this.disposed && pending()) {
      if (await hostAgentGone(dataDir, this.hostId).catch(() => false)) return true;
      if (!said) {
        said = true;
        say?.();
      }
      await new Promise((r) => setTimeout(r, leftoverWait.retryMs));
      await endHostLeftovers(dataDir, this.hostId, { unverifiedWaitMs: 0, quiet: true }).catch(() => undefined);
    }
    return false;
  }

  private async awaitStoppedAgent(): Promise<void> {
    const stopped = (): RunEntry[] => this.runs.filter((r) => r.stopRequested && !r.settled);
    await this.awaitAgentGone(() => stopped().length > 0, () => {
      for (const run of stopped()) run.onChunk("status", AGENT_UNVERIFIED_TEXT);
    });
  }

  /**
   * The host was just ended by force. When its agent is verified gone the runs settle now; otherwise the wait for it goes
   * on by itself and nothing that asked for the end is held by it (S70). False: the agent may still be working.
   */
  private async settleForcedEnd(): Promise<boolean> {
    await endHostLeftovers(dataDir, this.hostId, { unverifiedWaitMs: 0, quiet: true }).catch(() => undefined);
    const gone = await hostAgentGone(dataDir, this.hostId).catch(() => false);
    const ending = this.onGone();
    if (gone) await ending;
    else void ending.catch((e: unknown) => console.warn(`[claude-sdk-driver] handling the end of host ${this.hostId} failed:`, e));
    return gone;
  }

  /**
   * Ask the host to end and wait (`timeoutMs`) for its `exit`; a host that does not answer is ended by force. False when the
   * forced end could not show the agent is over (`forceStop`, or an agent of a host that went without an `exit` that is not
   * verified gone): the runs stay open and the session keeps following. Never waits for that agent.
   */
  async stopAndConfirm(timeoutMs = 5000): Promise<boolean> {
    // From here on nothing the transcript says opens a run: the notification of a task Stop just stopped is not a
    // continuation (T33 k13b: it opened one that ended with the host and left the card blocked).
    this.stopping = true;
    for (const r of this.runs) r.stopRequested = true;
    if (!this.ended) {
      // A host that cannot be reached cannot confirm anything: it is ended by force at once (§7.2).
      const reachable = this.client.connected;
      // Not awaited: a command stays pending through a lost connection, and the wait below is the bound.
      if (reachable) void this.send("stop", {}, `stop-${this.hostId}`).catch(() => undefined);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timer = new Promise<"timeout">((r) => {
        timeout = setTimeout(() => r("timeout"), reachable ? timeoutMs : 0);
      });
      const outcome = await Promise.race([this.exited.then(() => "exited" as const), timer]);
      clearTimeout(timeout);
      if (outcome === "timeout") {
        if (!(await this.forceStop())) {
          this.stopUnverified(this.runs);
          return false;
        }
        return await this.settleForcedEnd();
      }
    }
    return this.sawEnd || (await hostAgentGone(dataDir, this.hostId).catch(() => false));
  }

  // -- the one parser ------------------------------------------------------------------------------------------------

  private isReplay(_r: HostRecord): boolean {
    return !this.replayFinished;
  }

  private async take(r: HostRecord): Promise<void> {
    await this.handle(r);
    this.noteIdle();
    this.noteTurn();
  }

  private async handle(r: HostRecord): Promise<void> {
    if (this.disposed) return;
    this.progressAt = Date.now();
    this.feedResultWatchers(r);
    try {
      await this.handleOne(r);
    } finally {
      if (this.replayUntil !== null && r.seq >= this.replayUntil) this.finishReplay();
    }
  }

  private async handleOne(r: HostRecord): Promise<void> {
    switch (r.k) {
      case "starting":
        return;
      case "launched":
        this.sawLaunch = true;
        this.agentPid = r.agent.pid;
        this.startedAt = r.at;
        // A replay reads the first conversation file from where this host's launch found its end, as the live run did (S15).
        if (this.replayMode && typeof r.transcriptStart === "number" && r.transcriptStart > 0) {
          this.transcriptStart = r.transcriptStart;
          if (!this.sawSession && this.tailer.offset === 0) this.tailer.offset = r.transcriptStart;
        }
        return;
      case "out":
      case "err":
      case "sent":
        return;
      case "cmd":
        if (r.type === "prompt" && r.msg) {
          this.cmdMsgs.add(r.msg);
          this.noteFirstSent(r.msg, r.at);
        }
        // The user's Stop (`stop-<host>`; not an idle release, which has its own id). The host logs it before the turn it
        // interrupts ends and before its `stop` event, so a core that replays the log after a restart learns of the Stop here,
        // and settles the open runs as stopped (with Stop's unread list), not as an ordinary turn or a failure.
        if (r.type === "stop" && r.id === `stop-${this.hostId}`) {
          this.stopping = true;
          for (const run of this.runs) if (!run.settled) run.stopRequested = true;
        }
        return;
      case "session":
        await this.onSession(r.id);
        return;
      case "ask":
        // A replay after a reconnect brings back the asks that have a card already: they stay on it.
        if (this.isReplay(r)) {
          if (!hostCards.has(hostCardId(this.hostId, r.req))) this.parkedAsks.set(r.req, r);
        } else await this.onAsk(r);
        return;
      case "answered":
      case "ask-gone":
        this.parkedAsks.delete(r.req);
        this.withdrawCard(r.req);
        return;
      case "sdk":
        this.onSdk(r.ev);
        if (r.ev.ev === "dropped") await this.onDropped(r.ev.msg);
        if (r.ev.ev === "stop") await this.finishParkedStops();
        return;
      case "turn":
        this.finishedTurns += 1;
        try {
          await this.onTurn(r);
        } finally {
          // Only now: reading this turn's own lines may open the run it ends (rule 6).
          this.lastTurnAt = r.at;
        }
        return;
      case "exit":
        await this.onExit(r);
        return;
      case "fail":
        await this.onFail(r);
        return;
    }
  }

  /**
   * M19: a re-attached run is told its messages oldest first, and the oldest is not always the one that started it: a
   * message held during an account swap is created before the successor's launch message and sent after it. The log says
   * which was sent first. A record from before the run was opened is an earlier run's sending of a message put back since.
   */
  private noteFirstSent(msg: string, at: number): void {
    for (const run of this.runs) {
      if (!run.bootReplay || run.continuation || run.firstSeen || !run.msgIds.has(msg)) continue;
      if (run.openedAt !== null && at < run.openedAt) continue;
      run.firstMsg = msg;
      run.firstSeen = true;
    }
  }

  /**
   * The host did not give a `prompt` to Claude because its session was ending or over. The message was never read: the
   * run that carries it is not going to be answered, and no `exit` may follow for a run added after the host ended. A
   * stopped run ends as a stop does (unread messages go to the tray); the run's first message starts the run again through
   * a new host, once (rule 7). A message folded into a run is not looked at here: the run's own end settles it (what
   * Claude never read goes back to waiting and on to the tray), as it does for any message the agent ends without reading.
   */
  private async onDropped(msg: string): Promise<void> {
    const run = this.openRunCarrying(msg);
    if (!run) return;
    if (run.stopRequested) {
      await this.finishStopped(run);
      return;
    }
    if (run.firstMsg !== msg) return;
    if (await this.resendIfUnread(run)) return;
    await this.failRun(run, "the agent host dropped the message because its session was ending");
  }

  private async onSession(id: string): Promise<void> {
    const first = !this.sawSession;
    this.sawSession = true;
    if (first) for (const w of this.initWaiters.splice(0)) w();
    if (this.tailer.sessionId === id) {
      if (first && this.replayMode && this.transcriptStart > 0 && this.tailer.offset === 0) this.tailer.offset = this.transcriptStart;
      this.stampSessionId(id);
      return;
    }
    const jsonlPath = jsonlPathFor(this.cwd, id, this.readConfigDir);
    // A replay's first `session` is the file the host's conversation STARTED in, which is not the file the run row holds once
    // `/clear` has moved the conversation on: the replay starts there, untagged, as the first process read it, and follows the
    // later records as the switches they were (a switch tags every line, so lines saved before it would be saved again).
    if (first && this.replayMode && rebaseFile(this.tailer, id, jsonlPath, this.transcriptStart)) return;
    // `/clear` (F8): the conversation moved to a new session file. Its id is saved once the file exists.
    await switchFile(this.tailer, id, { jsonlPath, onSessionFileReady: (sid) => this.stampSessionId(sid) }).catch((e: unknown) =>
      console.warn(`[claude-sdk-driver] following the new session file failed:`, e),
    );
  }

  /**
   * Save the conversation's session id on the runs that carry it (§7.4: "`/clear`: new session id saved on the run"): every open
   * run of this host, which includes the one that sent `/clear`, and the task's latest run, so that the next host resumes the
   * conversation as it is now and not as it was before `/clear`.
   */
  private stampSessionId(id: string): void {
    for (const run of this.runs) {
      if (run.settled || !run.onSessionId) continue;
      try {
        run.onSessionId(id);
      } catch {
        /* a stamp failure never fails the run */
      }
    }
    try {
      hooks.sessionIdChanged(this.taskId, id);
    } catch {
      /* the orchestrator's own failures are its own */
    }
  }

  private onSdk(ev: ClaudeControlEvent): void {
    switch (ev.ev) {
      case "limit":
        if (this.replayFinished) {
          try {
            hooks.rateLimit(this.taskId, {
              type: "rate_limit_event",
              rate_limit_info: {
                status: ev.status,
                ...(ev.rateLimitType ? { rateLimitType: ev.rateLimitType } : {}),
                ...(typeof ev.resetsAt === "number" ? { resetsAt: ev.resetsAt } : {}),
                ...(typeof ev.utilization === "number" ? { utilization: ev.utilization } : {}),
              },
            });
          } catch {
            /* the meter's own failures are the orchestrator's */
          }
        }
        if (ev.status === "rejected") {
          this.limitRejected = `usage limit (${ev.rateLimitType ?? "limit"})`;
          this.limitSignal = { resetAtMs: typeof ev.resetsAt === "number" ? (ev.resetsAt < 1e12 ? ev.resetsAt * 1000 : ev.resetsAt) : null, type: ev.rateLimitType ?? null };
        } else {
          this.limitRejected = null;
          this.limitSignal = null;
        }
        return;
      case "state": {
        const was = this.hostTurnRunning;
        this.hostTurnRunning = ev.state !== "idle";
        this.sawState = true;
        // The turn is over on the host: whatever the release of a held card waited for it to settle is decided again now. A
        // turn that opened no run of ours (the transcript said nothing, or the line was our own) would otherwise leave the
        // card in Running with nothing left to end it.
        if (was && !this.hostTurnRunning && this.replayFinished) this.noteHold(true);
        return;
      }
      case "tasks":
        this.tasksNow = ev.tasks.map((t) => ({ ...t }));
        this.noteHold();
        return;
      case "wakeups":
        this.wakeupCount = ev.count;
        this.noteHold();
        return;
      case "read":
        for (const id of ev.msgs) this.onMessageRead(id);
        return;
      case "stop":
        this.stopUnread = ev.unread;
        this.stopSeen = true;
        return;
      case "auth":
        this.authError = ev.status === "ok" ? null : ev.message ?? `sign-in ${ev.status}`;
        this.authState = ev.status === "ok" ? null : ev.status;
        return;
      default:
        return;
    }
  }

  // -- cards -------------------------------------------------------------------------------------------------------------------

  /** Make the cards of the asks that waited, once a run is open to own them. */
  private async flushParkedAsks(): Promise<void> {
    if (this.parkedAsks.size === 0 || !this.replayFinished || this.disposed || this.ended) return;
    if (!this.currentRun()) return;
    const asks = [...this.parkedAsks.values()];
    this.parkedAsks.clear();
    for (const a of asks) await this.onAsk(a);
  }

  private async onAsk(r: Extract<HostRecord, { k: "ask" }>): Promise<void> {
    let run = this.currentRun();
    if (!run) {
      // No run of ours is open: a continuation turn (a finished task, a wake-up) asking before the transcript opened its
      // run. The ask waits, and the transcript is read now so the run opens if its first line is already on disk. The host
      // waits for the user either way: the card is made the moment a run is there to own it.
      this.parkedAsks.set(r.req, r);
      if (this.tailerAttached) drainSessionFileSync(this.tailer);
      run = this.currentRun();
      if (!run) return;
      this.parkedAsks.delete(r.req);
    }
    const cardId = hostCardId(this.hostId, r.req);
    if (hostCards.has(cardId)) return;
    const payload = rec(r.payload) ?? {};
    const keys: Record<string, ClaudeAnswer> = {};
    const info: HostCardInfo = { cardId, req: r.req, kind: r.kind, taskId: this.taskId, runId: run.runId, hostId: this.hostId, keys, session: this };
    const fingerprint = `host:${this.hostId}:${r.req}`;
    // A question, or an MCP form (its fields as questions): one card with an answer per question.
    const form = r.kind === "elicitation" && payload.mode !== "url" ? buildFormCard(payload) : null;
    if (r.kind === "question" || (form && form.questions.length > 0)) {
      const questions = form ? form.questions : buildQuestions(payload);
      info.questions = questions.map((q) => q.question);
      if (form) {
        info.form = form;
        info.payload = payload;
      }
      hostCards.set(cardId, info);
      registerAskQuestions({ taskId: this.taskId, runId: run.runId, questions, fingerprint, hostCard: { id: cardId } });
      return;
    }
    const card = r.kind === "permission" ? buildPermissionCard(payload) : r.kind === "plan" ? buildPlanCard(payload) : buildLinkCard(payload);
    Object.assign(keys, card.keys);
    hostCards.set(cardId, info);
    registerTmuxPrompt({ taskId: this.taskId, runId: run.runId, paneText: card.paneText, choices: card.choices, fingerprint, hostCard: { id: cardId } });
  }

  /** The host answered or withdrew the request: the card goes. */
  private withdrawCard(req: string): void {
    const cardId = hostCardId(this.hostId, req);
    const info = hostCards.get(cardId);
    if (!info) return;
    hostCards.delete(cardId);
    if (info.kind === "question" || info.form) resolveAskQuestions(cardId);
    else if (findTmuxPromptById(cardId)) answerTmuxPrompt(cardId, { key: "__external__" });
    // A message that waited for the card goes now (§7.4).
    this.kick();
  }

  // -- the end of a turn (§3.4) ---------------------------------------------------------------------------------------

  private async onTurn(r: Extract<HostRecord, { k: "turn" }>): Promise<void> {
    const replay = this.isReplay(r);
    const drain = async (): Promise<void> => {
      if (replay) await drainUntil(this.tailer, r.at).catch(() => undefined);
      else await drainForTurnEnd(this.tailer).catch(() => undefined);
    };
    // Rule 6: once a turn of this host has carried ids of ours, a turn with none is a wake-up or a task answer, never one of our runs.
    const sentIdsBefore = this.hostSentIds;
    if (r.uuids.length > 0) this.hostSentIds = true;
    // 1. The run this turn belongs to (§3.4 rules 1 and 2): by the ids it read.
    const rows = (await Promise.all(r.uuids.map((u) => queuedInputs.get(u).catch(() => null)))).filter((x) => x !== null && x !== undefined);
    let run = this.runs.find((x) => !x.settled && r.uuids.some((u) => x.msgIds.has(u)));
    if (!run && rows.length > 0) {
      // Ours, but no open run carries it: a run that already settled (a replay of an old turn), or a message another run echoed.
      const echoed = rows.map((x) => x.echoedRunId).find((id) => id !== null);
      run = echoed ? this.runs.find((x) => !x.settled && x.runId === echoed) : undefined;
      if (!run) return;
    }
    if (!run) {
      await drain();
      // A replayed turn that was recorded before a run was opened is not that run's (rules 2 and 6 match "the" open run,
      // with nothing else to say which turn of the log it was opened after). Matching by ids (above) needs no such bound.
      const older = (x: RunEntry): boolean => replay && x.openedAt !== null && r.at < x.openedAt;
      const continuation = (): RunEntry | undefined => this.runs.find((x) => !x.settled && x.continuation && !older(x));
      if (r.uuids.length === 0 && r.origin !== "task-notification" && !sentIdsBefore) {
        // Rule 2: a turn that read none of our messages and did not come from a finished background task ends the OLDEST open
        // run of ours, among the runs whose message the log already shows sent AT THIS POINT (a replay must not hand a turn that
        // came before a run's message to that run). Only a notification-origin turn (or ids that are not ours) belongs to a run
        // the transcript opened.
        const sent = (x: RunEntry): boolean => x.msgIds.size === 0 || [...x.msgIds].some((m) => this.cmdMsgs.has(m));
        run = this.runs.find((x) => !x.settled && !x.continuation && !older(x) && sent(x)) ?? continuation();
      } else {
        // A finished background task, a wake-up (rule 6): the continuation run the transcript opened (reading its lines opens it).
        run = continuation();
      }
      if (!run) return;
    } else {
      await drain();
    }
    // 2. Rule 3 comes before rule 4: a stopped run ends cancelled now, whatever it still holds unread.
    if (run.stopRequested) {
      for (const u of r.uuids) await markDelivered(u, run.runId).catch(() => undefined);
      const listed = new Set(r.uuids);
      // The host records `stop`, with what it left unread, only once the turn it interrupted has ended: the run settles when
      // it comes (`finishParkedStops`), or when the host ends without it (exit, fail, gone).
      if (!this.stopSeen && !this.ended) {
        run.stopTurn = listed;
        return;
      }
      await this.finishStopped(run, listed);
      return;
    }
    // 3. A message folded into the run that THIS turn has not read keeps the run open (rule 4): it starts a turn of its own. It is
    // read in this turn only when the turn's record lists it, or (a `claude` that sends no ids) a `queued_command` attachment
    // carries it. Its own `user` line at the first turn end that finds it unread is never a read: that line starts the NEXT turn,
    // and it may not even be written yet. From the turn after that one, the line on disk says its turn has come. A replay looks no
    // further than this turn.
    for (const u of r.uuids) run.read.add(u);
    // The ones the log shows sent come first: the loop stops at the first unread one, and `sweepNeverSent` relies on every sent
    // message having been asked about when what stopped it is one the host never received.
    for (const m of [...run.msgIds].sort((a, b) => Number(this.cmdMsgs.has(b)) - Number(this.cmdMsgs.has(a)))) {
      if (m === run.firstMsg || run.read.has(m)) continue;
      const read = (await hasRead(this.tailer, m, { marker: "folded", replay }).catch(() => false))
        || (run.ownTurn.has(m) && (await hasRead(this.tailer, m, { replay }).catch(() => false)));
      if (!read) {
        run.ownTurn.add(m);
        run.held = r;
        for (const u of r.uuids) await markDelivered(u, run.runId).catch(() => undefined);
        return;
      }
      run.read.add(m);
    }
    await this.finishTurn(run, r);
  }

  /** The turn ends the run: nothing it carries is waited for. */
  private async finishTurn(run: RunEntry, r: Extract<HostRecord, { k: "turn" }>): Promise<void> {
    for (const m of new Set([...r.uuids, ...run.msgIds])) await markDelivered(m, run.runId).catch(() => undefined);
    if (!r.ok) {
      let text = r.error ?? "the turn failed";
      if (this.limitRejected) {
        // The host reported a rejected rate limit: the structured signal the account switch reads, whatever the text says.
        const l = this.limitSignal;
        run.onChunk(
          "status",
          `${HARNESS_LIMIT_STATUS_PREFIX}${JSON.stringify({ reason: "quota", resetAtMs: l?.resetAtMs ?? null, message: text.slice(0, 300), source: "claude-sdk" })}`,
          `sdklimit:${this.hostId}:${r.seq}`,
        );
      } else if (this.authError && !text.includes(this.authError)) {
        text = r.error ? `${text} — ${this.authError}` : this.authError;
      }
      if (!this.limitRejected) {
        const signIn = this.signInStatus(text);
        if (signIn) {
          run.onChunk("status", signIn, `sdksignin:${this.hostId}:${r.seq}`);
          this.authState = null;
        }
      }
      this.limitRejected = null;
      this.limitSignal = null;
      run.onChunk("status", `${CLAUDE_API_ERROR_STATUS_PREFIX}${text}`, `sdkerror:${this.hostId}:${r.seq}`);
      await this.settleRun(run, 1);
      return;
    }
    // A limit the host reported for this turn ends with it: a turn that went through is no failure to blame on the quota.
    this.limitRejected = null;
    this.limitSignal = null;
    run.onChunk("status", "turn complete", `sdkturn:${this.hostId}:${r.seq}`);
    await this.settleRun(run, 0);
  }

  /**
   * A core that ends between claiming a message and the host's `cmd` leaves a `sending` row the host never received, and a
   * re-attached run would wait for a turn that cannot come. Asked once per run, when the log has been read to its end (a
   * `cmd` further on means the host has the message, and it is never sent again): a folded message goes back to the front of
   * the queue; the one that started the run is sent to this host under the same command id, or, when the host is over, left
   * to rule 7 (`resendIfUnread`). A message the transcript shows read is delivered, whatever the log says.
   */
  private sweepNeverSent(): Promise<void> {
    const sweep = this.sweeping.then(() => this.sweepOnce()).then(() => this.askAgainLater());
    this.sweeping = sweep.catch(() => undefined);
    return sweep;
  }

  /** A host that is over has its runs ended, which settles their messages; a live one is asked about what is left again. */
  private askAgainLater(): void {
    if (!this.runs.some((r) => !r.settled && r.unconfirmed?.length)) {
      this.sweepRetryMs = SWEEP_RETRY_MS;
      return;
    }
    if (this.sweepRetry || this.disposed || this.ended) return;
    this.sweepRetry = setTimeout(() => {
      this.sweepRetry = null;
      this.chain = this.chain.then(() => this.sweepNeverSent()).catch((e: unknown) => console.warn(`[claude-sdk-driver] asking about unsent messages again failed:`, e));
    }, this.sweepRetryMs);
    this.sweepRetry.unref?.();
    this.sweepRetryMs = Math.min(this.sweepRetryMs * 2, SWEEP_RETRY_MAX_MS);
  }

  private async sweepOnce(): Promise<void> {
    for (const run of [...this.runs]) {
      const carried = run.unconfirmed;
      run.unconfirmed = null;
      if (!carried || run.settled || run.stopRequested) continue; // a stopped run's unread messages go to the tray
      let released = false;
      let answered = false;
      // Newest first: each goes to the front, so they keep their order.
      for (const m of carried.reverse()) {
        if (this.cmdMsgs.has(m) || run.read.has(m)) {
          answered = run.late.delete(m) || answered;
          continue;
        }
        let row: Awaited<ReturnType<typeof queuedInputs.get>>;
        try {
          row = await queuedInputs.get(m).catch(() => queuedInputs.get(m)); // a busy database is asked once more
        } catch (e) {
          console.warn(`[claude-sdk-driver] reading message ${m} failed:`, e);
          (run.unconfirmed ??= []).unshift(m); // still unasked: a later sweep does (N33)
          continue;
        }
        const waiting = row?.state === "sending";
        if (waiting && (await hasRead(this.tailer, m).catch(() => false))) {
          await markDelivered(m, run.runId).catch(() => undefined);
          run.read.add(m);
        } else if (m === run.firstMsg) {
          if (row && waiting && !this.ended) this.sendAgain(run, row);
          continue;
        } else {
          if (waiting) {
            try {
              await requeue(m, { front: true });
            } catch (e) {
              console.warn(`[claude-sdk-driver] putting message ${m} back failed:`, e);
              (run.unconfirmed ??= []).unshift(m);
              continue;
            }
          }
          // This host never received it: it is not one of the run's any more, so the run's end says nothing about it.
          run.msgIds.delete(m);
        }
        released = true;
        answered = run.late.delete(m) || answered;
      }
      if (released && run.held && [...run.msgIds].every((m) => m === run.firstMsg || run.read.has(m))) {
        await this.finishTurn(run, run.held);
        // A turn that ends here ends outside the records (`take`): the idle review and the manager are told as they would be.
        this.noteIdle();
        this.noteTurn();
      }
      if (answered && !run.settled) this.kick(); // a run that ended here sends the queue itself
    }
  }

  /**
   * The host had not answered a folded message when its sender stopped waiting. The message stays `sending` on the run,
   * whose turn may already carry it: put back in the queue, it would start a run of its own with an id the host has
   * taken, which no turn ever answers. A refusal puts it back.
   */
  followLateFold(run: RunEntry, msg: string, settled: Promise<void>): void {
    void settled.catch(
      (e: unknown) => {
        // A host that is over is `exit`'s or `onGone`'s to settle, with every message of the run.
        if (this.disposed || this.ended || run.settled || e instanceof HostGoneError) return;
        console.warn(`[claude-sdk-driver] the agent host did not take message ${msg}:`, e);
        (run.unconfirmed ??= []).push(msg);
        this.chain = this.chain.then(() => this.sweepNeverSent()).catch((err: unknown) => console.warn(`[claude-sdk-driver] putting message ${msg} back failed:`, err));
      },
    );
  }

  /** The message that started the run never reached this host: the same command goes to it, and it takes one id once. */
  private sendAgain(run: RunEntry, row: { id: string; raw: string; expanded: string; hidden: boolean; typed?: boolean }): void {
    // What the orchestrator sends for this row (`turnLineOf`).
    const text = row.hidden ? wrapHarnessStackContinuation(neutralizeHarnessStackContinuationTags(row.raw)) : row.expanded;
    void this.sendPrompt(run, { msg: row.id, text, typed: row.typed === true && !row.hidden })
      .then((sent) => sent.settled)
      .catch(async (e: unknown) => {
        // A host that is over is `exit`'s or `onGone`'s to settle, where rule 7 starts the message again.
        if (this.disposed || this.ended || run.settled || e instanceof HostGoneError) return;
        await this.failRun(run, `the agent host did not take the message: ${e instanceof Error ? e.message : String(e)}`);
      });
  }

  /** The typed result the "Sign in" action is shown for (T42), or null when the host reported no sign-in problem. The turn's own error line follows it. */
  private signInStatus(text: string): string | null {
    if (!this.authState) return null;
    const signIn: ClaudeSignInStatus = { state: this.authState, message: (this.authError ?? text).slice(0, 500) };
    return `${CLAUDE_SIGN_IN_STATUS_PREFIX}${JSON.stringify(signIn)}`;
  }

  /** The one place a run ends: its `done` resolves and `attachDoneHandler` does the rest. */
  private async settleRun(run: RunEntry, code: number): Promise<void> {
    if (run.settled) return;
    run.settled = true;
    clearContinuationWatchdog(this.tailer);
    const at = this.tailer.turnQueue.indexOf(run.slot as TurnSlot);
    if (at >= 0) this.tailer.turnQueue.splice(at, 1);
    run.slot = null;
    this.runs.splice(this.runs.indexOf(run), 1);
    this.reconnectingRuns.delete(run.runId);
    this.reconnectBannerUp.delete(run.runId);
    this.reconnectNoticesUnsent.delete(run.runId);
    this.settledRunIds.add(run.runId);
    run.resolve(code);
    await this.maybeCleanup();
  }

  private async failRun(run: RunEntry, message: string): Promise<void> {
    if (run.settled) return;
    // Ids by host and run: a replay of the log after a crash between these lines and the settle saves neither twice.
    run.onChunk("stderr", message, `sdkfail:${this.hostId}:${run.runId}:stderr`);
    run.onChunk("status", `${SESSION_DIED_STATUS_PREFIX}${message} — task blocked`, `sdkfail:${this.hostId}:${run.runId}`);
    const ids = [...run.msgIds];
    await this.settleRun(run, 1);
    await this.settleMessages(run.runId, ids);
    await this.trayUnread(ids);
  }

  /**
   * A run ended without a `turn` for its messages: what Claude read is delivered (the transcript decides, P10); what it did
   * not read waits again, for `trayUnread` to move. False when a write failed; `written` holds the ids that need no second
   * try (by then one of them may be another run's).
   */
  private async settleMessages(runId: string, ids: readonly string[], turnListed: ReadonlySet<string> = new Set(), written = new Set<string>()): Promise<boolean> {
    for (const id of ids) {
      if (written.has(id)) continue;
      let ok = true;
      const failed = (what: string) => (e: unknown): null => {
        ok = false;
        console.warn(`[claude-sdk-driver] ${what} failed:`, e);
        return null;
      };
      // A delivery its transcript line started is written first, so what follows reads the row as it ends up.
      await this.readWrites.get(id);
      // What Stop cancelled before Claude took it (`sdk stop`'s `unread`: the ones it listed and the ones the interrupt cancelled) was
      // not read, whatever the transcript's line for it shows: a message cancelled mid-fold is not delivered, it goes to the tray.
      // One the stopped turn's own record listed was read, whatever else says.
      const cancelled = this.stopUnread.includes(id);
      if (turnListed.has(id) || (!cancelled && (await hasRead(this.tailer, id).catch(() => false)))) {
        await markDelivered(id, runId).catch(failed(`marking message ${id} delivered`));
      } else {
        const back = await requeue(id).catch(failed(`putting message ${id} back`)); // not read: waiting again, so it can go to the tray
        // A cancelled message its transcript line marked delivered (by this core, or by one before a restart: the row says which run
        // delivered it) waits again too.
        if (back === null && cancelled) await revokeDelivery(id, runId).catch(failed(`taking back the delivery of message ${id}`));
      }
      if (ok) written.add(id);
    }
    return ids.every((id) => written.has(id));
  }

  /**
   * The messages that wait go to the tray. While the host is alive it may still read the queue: only what waits moves (every
   * unread message was put back to waiting by `settleMessages`). Once the host has ended nothing can deliver, so everything
   * left moves, except for a session that was taken down: the task may have another host by then, and messages sent to it
   * since, so only `ids` (the settled run's own) that wait move. False when the write failed.
   */
  private trayUnread(ids: readonly string[]): Promise<boolean> {
    const opts = this.disposed ? { hostMayRead: true, only: ids } : { hostMayRead: !this.ended };
    return moveToTray(this.taskId, opts).then(
      () => true,
      (e: unknown) => {
        console.warn(`[claude-sdk-driver] moving unread messages to the tray failed:`, e);
        return false;
      },
    );
  }

  private removeRun(run: RunEntry): void {
    clearContinuationWatchdog(this.tailer);
    const at = this.tailer.turnQueue.indexOf(run.slot as TurnSlot);
    if (at >= 0) this.tailer.turnQueue.splice(at, 1);
    run.slot = null;
    const i = this.runs.indexOf(run);
    if (i >= 0) this.runs.splice(i, 1);
    this.reconnectingRuns.delete(run.runId);
    this.reconnectBannerUp.delete(run.runId);
    this.reconnectNoticesUnsent.delete(run.runId);
  }

  // -- the end of the agent ---------------------------------------------------------------------------------------------

  private async onExit(r: Extract<HostRecord, { k: "exit" }>): Promise<void> {
    this.sawEnd = true;
    this.markEnded();
    await this.sweepNeverSent(); // the log is complete
    await this.settleOverContinuations();
    const detail = [r.error, ...(r.stderr ?? []).slice(-6)].filter(Boolean).join("\n");
    for (const run of [...this.runs]) {
      if (run.stopRequested) {
        await this.finishStopped(run);
        continue;
      }
      if (await this.resendIfUnread(run)) continue;
      const reason = `the agent ended before its turn did${r.code !== null ? ` (exit ${r.code})` : r.signal ? ` (${r.signal})` : ""}${detail ? `: ${detail}` : ""}`;
      // A sign-in failure the host recorded at its exit (an `auth` event before `exit`) is shown as "Sign in" (T42), as at a `turn`.
      const signIn = this.signInStatus(reason);
      if (signIn) run.onChunk("status", signIn, `sdksignin:${this.hostId}:${r.seq}:${run.runId}`);
      await this.failRun(run, reason);
    }
    this.authState = null;
    await this.afterEnd();
  }

  private async onFail(r: Extract<HostRecord, { k: "fail" }>): Promise<void> {
    this.sawEnd = true;
    this.markEnded();
    await this.sweepNeverSent();
    const detail = [r.message, ...(r.stderr ?? []).slice(-6)].filter(Boolean).join("\n");
    for (const run of [...this.runs]) {
      if (run.stopRequested) {
        await this.finishStopped(run);
        continue;
      }
      const signIn = this.signInStatus(detail);
      if (signIn) run.onChunk("status", signIn, `sdksignin:${this.hostId}:${r.seq}:${run.runId}`);
      await this.failRun(run, `the agent did not start: ${detail}`);
    }
    this.authState = null;
    await this.afterEnd();
  }

  /**
   * Rule 7 (§3.4): an exit with no `turn` is a failure, whatever the exit code, unless Claude never read the run's
   * message: then the same run starts again through a new host with the same message id. Not for a replay's first
   * run beyond the first attempt: the orchestrator counts `attempts` (row 8).
   */
  private async resendIfUnread(run: RunEntry): Promise<boolean> {
    const first = run.firstMsg; // null for a continuation: no message started it
    if (!first) return false;
    if (await hasRead(this.tailer, first).catch(() => true)) return false;
    const row = await queuedInputs.get(first).catch(() => null);
    if (!row || row.state === "delivered" || row.attempts >= 2) return false;
    const took = await hooks.resendUnread(this.taskId, run.runId, first).catch(() => false);
    if (!took) return false;
    // The orchestrator owns the run now (a new handle): drop this one without settling.
    run.settled = true;
    this.removeRun(run);
    return true;
  }

  /** The registry says the host is dead and every record its log holds was delivered. Handled once, however many ask. */
  private onGone(): Promise<void> {
    return (this.ending ??= this.handleGone().catch((e: unknown) => {
      this.ending = null; // the next to ask tries again
      throw e;
    }));
  }

  private async handleGone(): Promise<void> {
    if (this.disposed) return;
    const hadEnd = this.sawEnd;
    this.markEnded();
    this.finishReplay();
    if (!hadEnd) {
      // No `exit` record: the host was killed. Its agent may have outlived it (§3.5): end what is left, with a run open or not
      // (a host that died idle, or after the turn ended, leaves an agent too). Rule 5: the next message's new agent starts after it.
      await endHostLeftovers(dataDir, this.hostId, leftoverWait).catch(() => undefined);
      await this.awaitStoppedAgent();
      if (this.disposed) return;
      await this.sweepNeverSent();
      await this.settleOverContinuations();
    }
    if (!hadEnd && this.runs.length > 0) {
      for (const run of [...this.runs]) {
        if (run.stopRequested) {
          await this.awaitStoppedAgent(); // a Stop pressed after the wait above still waits for the agent
          if (this.disposed) return;
          await this.finishStopped(run);
        } else if (await this.resendIfUnread(run)) {
          // §3.3 row 6 / rule 7: the host died before Claude read the message: the same run starts again, once.
          continue;
        } else if (run.bootReplay && run.onOrphan) {
          // §3.3 row 8: replayed, nothing ended the run in the log: the run is orphaned, not failed.
          run.settled = true;
          this.removeRun(run);
          run.onOrphan();
        } else {
          await this.failRun(run, "the agent host stopped unexpectedly");
        }
      }
    }
    await this.afterEnd();
    // A message that was accepted while the connection was down (the host could not be told from gone) waited in the queue; the
    // host is now known to be gone, so the queue goes: a new host resumes the conversation (§7.2 "next message resumes").
    if (!this.disposed && this.runs.length === 0) this.drainQueue();
  }

  /** Call `cb` once the host has ended and, when it went without saying so, its agent is verified gone too (S53). */
  whenStopped(cb: () => void): void {
    this.whenGone(() => {
      if (this.sawEnd) return cb();
      void this.awaitAgentGone(() => true)
        .then((gone) => gone && cb())
        .catch((e: unknown) => console.warn(`[claude-sdk-driver] waiting for the agent of host ${this.hostId} failed:`, e));
    });
  }

  /** Call `cb` once the host is known to have ended (at once when it already has). */
  whenGone(cb: () => void): void {
    if (this.ended) cb();
    else this.goneListeners.add(cb);
  }

  private markEnded(): void {
    if (this.ended) return;
    this.ended = true;
    this.idleSince = null;
    this.tasksNow = [];
    this.wakeupCount = 0;
    if (this.reconnectedTimer) {
      clearTimeout(this.reconnectedTimer);
      this.reconnectedTimer = null;
    }
    this.reconnectingRuns.clear();
    this.reconnectBannerUp.clear();
    this.reconnectNoticesUnsent.clear();
    this.resolveExited();
    for (const cb of [...this.goneListeners]) {
      try {
        cb();
      } catch {
        /* a listener must not break the settle */
      }
    }
    // Every card of this host is gone with it.
    for (const [id, info] of [...hostCards]) {
      if (info.session === this) this.withdrawCard(info.req) ?? hostCards.delete(id);
    }
    // Nothing is held by a host that is gone.
    this.noteHold();
    try {
      hooks.sessionEnded?.(this.taskId);
    } catch {
      /* the receiver's own failures are its own */
    }
  }

  /**
   * A run Stop ended: cancelled; what Claude had not read goes to the tray (P19). The messages are settled before the run:
   * a core that ends between the two leaves the run `running`, so the next one follows it again, never a cancelled run whose
   * unread message is in neither the queue nor the tray. No message can join the run meanwhile (`gate`, `foldIntoSdkRun`).
   *
   * Resolves after the first try. When a write of it failed the run stays open and `settleLater` goes on trying: nothing
   * that stops the host (a delete, an archive) is held by a database that does not answer.
   */
  private finishStopped(run: RunEntry, turnListed?: ReadonlySet<string>): Promise<void> {
    if (run.settled) return Promise.resolve();
    this.stopping = true; // before the messages are read: nothing joins the run from here on
    if (turnListed) run.stopTurn = turnListed;
    if (run.stopSettle) return run.stopSettle;
    const written = new Set<string>();
    const settle = async (): Promise<boolean> => {
      try {
        // The tray only once every message is put away: a read one whose delivery is not written yet would become a draft.
        if (!(await this.settleMessages(run.runId, [...run.msgIds], run.stopTurn ?? undefined, written))) return false;
        if (!(await this.trayUnread([...run.msgIds]))) return false;
        await this.settleRun(run, 130);
      } catch (e) {
        console.warn(`[claude-sdk-driver] settling stopped run ${run.runId} failed:`, e);
      }
      return run.settled;
    };
    run.stopSettle = settle().then((done) => {
      if (!done) void this.settleLater(run, settle);
    });
    return run.stopSettle;
  }

  /**
   * The tries after the first of a stopped run's settlement, with a growing pause and no end but the session's: one taken
   * down by `stopSdkTask` goes on (`settleAfterDispose`), as nothing else would settle its run; any other disposed one
   * leaves the run `running` to whoever follows it next.
   */
  private async settleLater(run: RunEntry, settle: () => Promise<boolean>): Promise<void> {
    let pause = SETTLE_RETRY_MS;
    do {
      await new Promise<void>((resolve) => void setTimeout(resolve, pause).unref?.());
      pause = Math.min(pause * 2, SETTLE_RETRY_MAX_MS);
      if (run.settled) return;
      if (this.disposed && !this.settleAfterDispose) {
        run.stopSettle = null;
        return;
      }
    } while (!(await settle()));
    // The end of the host was handled while this run was open, so the queue was not sent then (`handleGone`).
    if (this.ending && !this.disposed && this.runs.length === 0) this.drainQueue();
  }

  /** The host's `stop` event came: the stopped runs whose turn ended before it settle now, with its unread list. */
  private async finishParkedStops(): Promise<void> {
    for (const run of this.runs.filter((x) => !x.settled && x.stopTurn !== null)) await this.finishStopped(run);
  }

  private async afterEnd(): Promise<void> {
    if (this.runs.length === 0) this.stopObserving();
    await this.maybeCleanup();
  }

  /** P18: a host that has exited, with every run it served settled, loses its files. */
  private async maybeCleanup(): Promise<void> {
    if (!this.ended || this.runs.length > 0) return;
    this.stopObserving();
    // The host process may still be flushing its last records: the files go once it is gone. Detached, never part of a settle.
    void cleanupHostFilesWhenDead(this.hostId, { withTask: false, waitMs: 60_000 });
  }

  private stopObserving(): void {
    if (this.fileWait) clearTimeout(this.fileWait);
    this.fileWait = null;
    disposeTailerState(this.tailer, false);
  }

  /** Close the client and the tailer without stopping the host: a core quit with "keep", or a test's simulated restart. */
  disposeWithoutStopping(opts: { settleStopped?: boolean } = {}): void {
    this.disposed = true;
    if (opts.settleStopped) this.settleAfterDispose = true;
    this.resolveReplayDone();
    for (const u of this.unsubscribers) u();
    this.unsubscribers = [];
    this.client.close();
    if (this.reconnectedTimer) {
      clearTimeout(this.reconnectedTimer);
      this.reconnectedTimer = null;
    }
    this.reconnectingRuns.clear();
    this.reconnectBannerUp.clear();
    this.reconnectNoticesUnsent.clear();
    if (this.fileWait) clearTimeout(this.fileWait);
    if (this.sweepRetry) clearTimeout(this.sweepRetry);
    this.sweepRetry = null;
    // The tailer's slots are dropped without settling anything: the runs belong to the next process.
    this.tailer.turnQueue.splice(0);
    disposeTailerState(this.tailer, false);
    for (const [id, info] of [...hostCards]) {
      if (info.session !== this) continue;
      hostCards.delete(id);
      if (info.kind === "question" || info.form) resolveAskQuestions(id);
      else if (findTmuxPromptById(id)) answerTmuxPrompt(id, { key: "__external__" });
    }
    if (sessions.get(this.taskId) === this) sessions.delete(this.taskId);
  }

  /**
   * Drop a run's handle without settling it and end the host by force: the host did not answer, so it is not trusted
   * with the conversation any more (a new host resumes it). The run row stays `running`: the caller starts it again.
   */
  async abandonRun(run: RunEntry): Promise<void> {
    run.settled = true;
    this.removeRun(run);
    await stopHost(dataDir, this.hostId, { force: true }).catch(() => undefined);
    await endHostLeftovers(dataDir, this.hostId).catch(() => undefined);
    if (this.runs.length === 0) {
      this.markEnded();
      this.disposeWithoutStopping();
      void cleanupHostFilesWhenDead(this.hostId, { withTask: false, waitMs: 30_000 });
    }
  }

  /** The host wrote its own `exit` or `fail`: it is ending by itself, not hung (a forced end or a dead host is not this). */
  get endRecorded(): boolean {
    return this.sawEnd;
  }

  /** The host got as far as launching its agent: it is past the moment in which only its run row names it. */
  get launchRecorded(): boolean {
    return this.sawLaunch;
  }

  /** Whether the host can take a message now: a live connection to a host that has not ended. */
  get usable(): boolean {
    return !this.ended && !this.disposed && this.client.connected;
  }

  /** Test seam: handle a record as if the host had written it. */
  __injectRecordForTest(r: HostRecord): Promise<void> {
    this.chain = this.chain.then(() => this.take(r)).catch((e: unknown) => console.warn(`[claude-sdk-driver] handling an injected record failed:`, e));
    return this.chain;
  }
}

// -- starting a run on a new host --------------------------------------------------------------------------------------

async function seenFor(taskId: string): Promise<Set<string>> {
  try {
    return new Set(await runs.seenLineUuidsForTask(taskId));
  } catch {
    return new Set();
  }
}

/**
 * The harness a host was started for: the one on its run's row. The task's own may have been changed since, and the account of
 * a running process never changes. With no such row (an old one was compacted), the task's latest run, then the task.
 */
async function harnessOfRun(runId: string | null, taskId: string): Promise<string> {
  const run = runId ? await runs.get(runId).catch(() => null) : null;
  const latest = run ?? (await runs.listForTask(taskId).catch(() => []))[0] ?? null;
  const agent = latest?.agent ?? (await taskRows.get(taskId).catch(() => null))?.agent ?? "claude-code";
  return (await harnesses.getByIdOrKind(agent).catch(() => null))?.id ?? agent;
}

/**
 * The image files a message carries: the absolute image paths its references block lists (`Referenced files/folders:` and one
 * `- <path>` bullet per file, the last paragraph of the text, as `appendReferences` writes it). A relative path is not an image
 * of the task's: the host would read it from its own folder.
 */
export function imagePathsOf(text: string): string[] {
  const paragraphs = text.split(/\n\s*\n/);
  const lines = (paragraphs[paragraphs.length - 1] ?? "").split(/\r\n|\r|\n/);
  if (lines[0]?.trim() !== REFS_HEADING) return [];
  const found: string[] = [];
  for (const line of lines.slice(1)) {
    const m = /^- (.+)$/.exec(line);
    if (m && path.isAbsolute(m[1]!) && isImagePath(m[1]!) && !found.includes(m[1]!)) found.push(m[1]!);
  }
  return found;
}

/** What the user's own Claude settings say about background commands: `BASH_DEFAULT_TIMEOUT_MS` and `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`. */
export interface UserCommandSettings {
  userBashDefaultTimeoutMs: number | null;
  backgroundTasksDisabled: boolean;
}

const TRUTHY = /^(1|true|yes|on)$/i;

/**
 * The user's own command settings (plan §3.6): the agent's environment, and the `env` block of the user-level `settings.json` in the
 * config folder the agent runs with, which Claude applies on top of the environment. The project's own settings files are inside the
 * task's folder and are not read here (the core never reads in a task's directory); the launch's own layer wins over every
 * settings file anyway, so the only thing a file changes is when a foreground command moves to the background.
 */
export function userCommandSettings(env: Record<string, string | undefined>, configDir: string): UserCommandSettings {
  let fileEnv: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readAccountFileText(path.join(configDir, "settings.json"), 1_000_000));
    const e = parsed && typeof parsed === "object" ? (parsed as { env?: unknown }).env : undefined;
    if (e && typeof e === "object" && !Array.isArray(e)) fileEnv = e as Record<string, unknown>;
  } catch {
    /* no file, or one that is not readable JSON: the environment alone decides */
  }
  const pick = (key: string): string | undefined => {
    const v = fileEnv[key] ?? env[key];
    return typeof v === "string" || typeof v === "number" ? String(v).trim() : undefined;
  };
  const timeout = Number(pick("BASH_DEFAULT_TIMEOUT_MS"));
  return {
    userBashDefaultTimeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : null,
    backgroundTasksDisabled: TRUTHY.test(pick("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS") ?? ""),
  };
}

/**
 * The user's Claude in Chrome "Enabled by default" (`claudeInChromeDefaultEnabled`, set by `/chrome` in the terminal). It lives in
 * the account's global config, `.claude.json`. False when the file is missing, unreadable or says nothing: the terminal leaves
 * Chrome off then too.
 */
export function userChromeDefaultEnabled(claudeJsonDir: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readAccountFileText(path.join(claudeJsonDir, ".claude.json"), 64_000_000));
    return !!parsed && typeof parsed === "object" && (parsed as { claudeInChromeDefaultEnabled?: unknown }).claudeInChromeDefaultEnabled === true;
  } catch {
    return false;
  }
}

const EXPLICIT_OFF = /^(0|false|no|off)$/i;

/**
 * Whether a launch connects Claude in Chrome: the user's own default, for a task a person may be following (`tasks.attended`).
 * A pipeline's step or helper and a task a program asked for with the CLI token get no browser: it is the user's own, signed
 * in to their accounts, and nobody sees what the agent does with it. An environment that turns Chrome off
 * (`CLAUDE_CODE_ENABLE_CFC=0`) is kept. A task that cannot be read counts as not followed.
 */
async function connectsChrome(a: SdkSpawnArgs): Promise<boolean> {
  if (!a.claudeJsonDir || EXPLICIT_OFF.test((a.env.CLAUDE_CODE_ENABLE_CFC ?? "").trim())) return false;
  if (!(await taskRows.attended(a.taskId).catch(() => false))) return false;
  return userChromeDefaultEnabled(a.claudeJsonDir);
}

/** The options the SDK mode takes, from what the spawn path built. */
function claudeLaunchOf(a: SdkSpawnArgs, extHold?: LaunchHold): ClaudeLaunch {
  const user = userCommandSettings(a.env, a.readConfigDir);
  return buildClaudeLaunch({
    mode: a.mode,
    model: a.model,
    effort: a.effort,
    session: a.session,
    extraDirectories: a.extraDirectories,
    pipelineMcp: a.pipelineMcp ?? null,
    ...(a.tools ? { tools: a.tools } : {}),
    fast: a.fast,
    claudeArgs: process.env.AGETOR_CLAUDE_ARGS ?? null,
    configDir: a.envConfigDir,
    claudeBin: a.claudeBin,
    claudeVersion: a.claudeVersion ?? null,
    userBashDefaultTimeoutMs: user.userBashDefaultTimeoutMs,
    backgroundTasksDisabled: user.backgroundTasksDisabled,
    firstImages: imagePathsOf(a.prompt),
    chrome: a.chrome === true,
    ...(extHold ? { extHold } : {}),
  });
}

/** The launch of a host for one run. With `extHold` the Claude options are made by the launcher's last step, when no wait is left. */
function launchOptions(a: SdkSpawnArgs): LaunchHostOptions {
  const { extHold } = a;
  const claude = extHold
    ? async (): Promise<ClaudeLaunch> => {
        const hold = await extHold();
        // That can take seconds, and a Stop during them found no host to end.
        if (await a.launchCancelled?.()) throw new LaunchCancelledError();
        return claudeLaunchOf(a, hold);
      }
    : claudeLaunchOf(a);
  return {
    dataDir,
    mode: "claude-sdk",
    taskId: a.taskId,
    runId: a.runId,
    argv: [a.claudeBin],
    cwd: a.cwd,
    // The same as every `claude` the extensions manager starts for the account: only another session's marks are dropped.
    env: withoutClaudeSessionMarks(a.env),
    first: { msg: a.messageId, text: a.prompt, ...(a.messageTyped ? { typed: true } : {}) },
    driver: { v: 1, kind: "claude-sdk" },
    claude,
    // No idle clock: an idle session stays until the user ends it or the idle-session review does (`reviewIdleSessions`).
    idleMs: null,
    ...(testHostEnv ? { hostEnv: testHostEnv } : {}),
  };
}

/** The text of one of the host's own `err` records (it writes them with a `[host] ` lead), or null for any other record. */
function hostErrLine(r: HostRecord): string | null {
  return r.k === "err" ? r.line.replace(/^\[host\]\s*/, "") : null;
}

/** What the host said of a command claude was given: it took it, refused it (with the reason), or said nothing in time. */
export type CommandResult = { state: "applied" } | { state: "refused"; reason: string } | { state: "unconfirmed" } | { state: "queued" };

/**
 * A start never fails because another host of the task is between its `.launch` and its `.json`, is alive, or is not yet
 * verified dead: it waits for the registry to decide, with no end of its own (§7.8: waiting for a host is never a failure;
 * §3.2: an unverified host is not a dead one), and tells the run it is waiting. Only the user ends the wait (Stop, delete,
 * archive: `launchCancelled`, which raises `LaunchCancelledError`).
 */
async function launchHostWhenFree(
  a: SdkSpawnArgs,
  launch: typeof launchHost = launchHost,
  wait: Parameters<typeof launchWhenFree>[1] = {},
): ReturnType<typeof launchHost> {
  return launchWhenFree(() => launch(launchOptions(a)), {
    ...(a.launchCancelled ? { cancelled: a.launchCancelled } : {}),
    onWaiting: () => a.onChunk("status", "the agent host of the previous turn has not left yet — the agent starts when it has"),
    ...wait,
  });
}

/** Test seam: the retry loop of a start with a launcher of the test's own. */
export function __launchHostWhenFreeForTest(
  a: SdkSpawnArgs,
  launch: typeof launchHost,
  wait?: Parameters<typeof launchWhenFree>[1],
): ReturnType<typeof launchHost> {
  return launchHostWhenFree(a, launch, wait);
}

/**
 * Start the host of a run (waiting for a host of the task that has not left, `launchHostWhenFree`) and say where its
 * transcript cursor starts: for a resumed conversation the end of the file as it was right before the host started, on
 * every attempt, else 0. The host sends the first message as soon as its agent is up, so the agent may write its first
 * lines before the launch returns: the end of the file read after it would skip them.
 */
export async function launchHostParked(
  a: SdkSpawnArgs,
  launch: typeof launchHost = launchHost,
  wait?: Parameters<typeof launchWhenFree>[1],
): Promise<{ launched: Awaited<ReturnType<typeof launchHost>>; parkAt: number }> {
  // The transcript folder is named after the directory's real path: resolve it once, disclaimed (CLAUDE.md, disclaim rule).
  await rememberClaudeCwd(a.cwd);
  // Whether the person typed the first message: from its row, so every start path (first prompt, boot, a relaunch) agrees.
  // A row that cannot be read counts as not typed.
  if (a.messageTyped === undefined) {
    const row = await queuedInputs.get(a.messageId).catch(() => null);
    a = { ...a, messageTyped: row?.typed === true && !row.hidden };
  }
  if (a.chrome === undefined) a = { ...a, chrome: await connectsChrome(a) };
  let parkAt = 0;
  const parked = (claude: ClaudeLaunch): ClaudeLaunch => {
    parkAt = a.session.resume ? resumeJsonlOffset(jsonlPathFor(a.cwd, a.session.id, a.readConfigDir)) : 0;
    // The host logs it in `launched`: a replay starts its transcript cursor where the live run's started (S15).
    return parkAt > 0 ? { ...claude, transcriptStart: parkAt } : claude;
  };
  const launched = await launchHostWhenFree(a, (options) => {
    const { claude } = options;
    if (!claude) return launch(options);
    return launch({ ...options, claude: typeof claude === "function" ? async () => parked(await claude()) : parked(claude) });
  }, wait);
  return { launched, parkAt };
}

/**
 * Start a host for a run and return the run's handle (`spawnAgent`'s claude branch, when the switch is on). The
 * message must already be saved (`queued_inputs`, P20): its id is the SDK message `uuid`. Nothing is read from the
 * host until `begin()`.
 */
export async function spawnClaudeSdk(a: SdkSpawnArgs & Required<Pick<SdkSpawnArgs, "extHold">>): Promise<SdkAgent> {
  assertClaudeTrustGrant(a.trustGrant, { taskId: a.taskId, runId: a.runId });
  launching.set(a.taskId, (launching.get(a.taskId) ?? 0) + 1);
  try {
    // Claude reads `<cwd>/.claude/settings.local.json` (the SDK's `local` source): strip what an older build left in it (a dead
    // approval hook, an `mcpServers.agetor` registration) and, in Agetor's own worktrees, the permission rules Claude would reject.
    await repairClaudeSettings(a.cwd);
    return await spawnClaudeSdkLaunched(a);
  } finally {
    const left = (launching.get(a.taskId) ?? 1) - 1;
    if (left <= 0) {
      launching.delete(a.taskId);
      pendingSettings.delete(a.taskId); // a launch that never produced a session leaves no change behind
    } else launching.set(a.taskId, left);
  }
}

async function spawnClaudeSdkLaunched(a: SdkSpawnArgs): Promise<SdkAgent> {
  const { launched, parkAt } = await launchHostParked(a);
  if (launched.outcome === "failed") {
    await cleanupHostFiles(dataDir, launched.id, { allRunsSettled: true }).catch(() => undefined);
    throw new Error(launched.message);
  }
  await runs.setHostId(a.runId, launched.id);
  const session = new SdkSession({
    taskId: a.taskId,
    hostId: launched.id,
    harnessId: await harnessOfRun(a.runId, a.taskId),
    cwd: a.cwd,
    sessionId: a.session.id,
    readConfigDir: a.readConfigDir,
    replay: false,
    parkAt,
    seen: await seenFor(a.taskId),
  });
  sessions.get(a.taskId)?.disposeWithoutStopping();
  sessions.set(a.taskId, session);
  const { agent } = session.addRun({ runId: a.runId, onChunk: a.onChunk, msgId: a.messageId, ...(a.onSessionId ? { onSessionId: a.onSessionId } : {}) });
  flushPendingSettings(a.taskId, session);
  if (launched.outcome === "unknown") {
    session.markReconnecting(a.runId);
    a.onChunk("status", "the agent host is still starting — reconnecting");
  }
  return agent;
}

// -- more runs on a live host ------------------------------------------------------------------------------------------

/** The task's live session, if its host can take a message. */
export function liveSdkSession(taskId: string): SdkSession | null {
  const s = sessions.get(taskId);
  return s && s.usable ? s : null;
}

/**
 * What holds a message of this task back (§7.4): "reconnecting" (the host can't be told apart from gone: the message
 * stays in the queue), "card" (a question, permission or plan is open: the message waits for the answer), "stopping" (Stop
 * is ending the host: the message waits for the next one), "unanswered" (the host has not acknowledged an earlier message
 * yet), or "ok".
 */
export function sdkSendGate(taskId: string): "ok" | "stopping" | "reconnecting" | "card" | "unanswered" {
  return sessions.get(taskId)?.gate() ?? "ok";
}

/** Whether a session exists for the task and its host has not ended (connected or not). */
export function sdkSessionOpen(taskId: string): boolean {
  const s = sessions.get(taskId);
  return !!s && !s.ended && !s.disposed;
}

/**
 * Every run event the core sends to the panel, whoever wrote it (a folded message's `user` line, a card answer, ...),
 * so the driver's mirror of the reconnect banner follows what the panel shows (`SdkSession.noteRunEvent`).
 */
export function noteSdkRunEvent(taskId: string, runId: string, stream: string, data: string): void {
  sessions.get(taskId)?.noteRunEvent(runId, stream, data);
}

/** A run event the core was asked to save and send never reached the panel (its append failed, or was a duplicate). */
export function noteSdkRunEventUnsent(taskId: string, runId: string, stream: string, data: string): void {
  sessions.get(taskId)?.noteRunEventUnsent(runId, stream, data);
}

/** The task's open run, if a live host serves one: where a message folds. */
export function openSdkRunOf(taskId: string): string | null {
  return liveSdkSession(taskId)?.currentRun()?.runId ?? null;
}

// -- the extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.5) ----------------------------------------------

/** One live session, as the extensions manager sees it. */
export interface SdkSessionView {
  taskId: string;
  harnessId: string;
  hostId: string;
  cwd: string;
  /** The host can be asked now. A session whose connection is down is still listed. */
  connected: boolean;
  turnOpen: boolean;
  finishedTurns: number;
  startedAt: number;
}

/** Every session whose host has not ended and is not being stopped. */
export function liveSdkSessionsView(): SdkSessionView[] {
  return [...sessions.values()].filter((s) => !s.ended && !s.disposed && !s.stopping).map((s) => ({
    taskId: s.taskId,
    harnessId: s.harnessId,
    hostId: s.hostId,
    cwd: s.cwd,
    connected: s.client.connected,
    turnOpen: s.turnOpen,
    finishedTurns: s.finishedTurns,
    startedAt: s.startedAt,
  }));
}

/** Ask the host of the task's session (`HostClient.request`, with its errors). Sent once, never again. */
export async function sdkExtRequest(taskId: string, op: ClaudeExtOp, args: unknown, opts: { timeoutMs: number }): Promise<unknown> {
  const s = liveSdkSession(taskId);
  if (!s || s.stopping) throw new HostRequestLostError();
  // Not idle while it is out: a release now would end the session under the request. Counted down however it ends. Noted at once:
  // one on its way is refused by the host, and only a session seen to go idle again is asked again.
  s.extRequests += 1;
  s.refreshIdle();
  try {
    return await s.client.request(op, args, opts);
  } finally {
    s.extRequests -= 1;
    s.noteIdle();
  }
}

/**
 * A change of the extensions manager uses the task's session (`whileChanging`, claude-ext/session.ts): it is not released as
 * idle until the answer is called, once, however the change ended. No clock calls it.
 */
export function useSdkSessionForExt(taskId: string): () => void {
  const s = sessions.get(taskId);
  if (!s) return () => {};
  s.extUses += 1;
  s.refreshIdle(); // as in `sdkExtRequest`
  let done = false;
  return () => {
    if (done) return;
    done = true;
    s.extUses -= 1;
    s.noteIdle();
  };
}

/**
 * Keep the task's session from being released as idle until `untilMs` (0: not any more): a sign-in the user has open in the
 * browser ends in this process. Never ends anything: when the time is over the session is idle like any other.
 */
export function setSdkExtBusy(taskId: string, untilMs: number): void {
  sessions.get(taskId)?.setExtBusy(untilMs);
  void reviewIdleSessions();
}

/** The requests of MCP servers that came with no open run (a sign-in page, a form), so no card shows them. */
export function parkedAsksOf(taskId: string): ParkedAsk[] {
  return sessions.get(taskId)?.parkedServerAsks() ?? [];
}

/** Answer one of them, also when a run opened meanwhile and gave it a card. Throws `ExtError`. */
export async function answerParkedAsk(taskId: string, id: string, answer: unknown): Promise<void> {
  const a = rec(answer);
  const action = a?.action;
  if (!a || (action !== "accept" && action !== "decline" && action !== "cancel")) throw new ExtError("invalid", "An answer is accept, decline or cancel.");
  const content = rec(a.content);
  if (a.content !== undefined && !content) throw new ExtError("invalid", "The answer's fields are not an object.");
  const s = sessions.get(taskId);
  if (!s || !s.serverAskWaits(id)) throw new ExtError("not-found", "This request is not waiting any more.");
  if (!s.usable) throw new ExtError("ext-no-session", "The connection to the session is down. Try again in a moment.");
  const value: ClaudeAnswer = { action, ...(content && action === "accept" ? { content } : {}) };
  try {
    await s.send("answer", { req: id, value });
  } catch {
    throw new ExtError("ext-no-session", "The session ended before it got the answer.");
  }
}

/**
 * Fold a message into the run that is working: the host passes it to Claude, which reads it at its next step (F5). `acked`
 * is false when the host has not answered within the wait: the message is the run's all the same (`followLateFold`), and
 * the messages behind it wait until the host answers (`settled`). Rejects when the host refused it.
 */
export async function foldIntoSdkRun(taskId: string, a: { msg: string; text: string; images?: string[]; typed?: boolean }): Promise<{ runId: string; acked: boolean; settled: Promise<void> } | null> {
  const s = liveSdkSession(taskId);
  const run = s?.currentRun();
  // Stop came between the gate and here: the caller puts the message back, and the gate holds it.
  if (!s || !run || s.gate() === "stopping") return null;
  run.msgIds.add(a.msg);
  try {
    // Not answered within the wait: the client keeps the command and sends it again after every reconnect; the host is not touched.
    const sent = await s.sendPrompt(run, { msg: a.msg, text: a.text, images: a.images, typed: a.typed });
    if (!sent.acked) s.followLateFold(run, a.msg, sent.settled);
    return { runId: run.runId, ...sent };
  } catch (e) {
    run.msgIds.delete(a.msg);
    throw e;
  }
}

/**
 * A new run on the host that is already serving the task (idle between turns): the run's handle, and `deliver`, which
 * sends the message once the caller has registered the run. Null when no usable host is there, or it is busy.
 *
 * A `deliver` that throws (the host refused the command, or is verified gone) keeps the message id on the run: rule 7
 * needs the id to send it again if the agent ends before reading it. The caller either lets that happen or calls
 * `abandon`, which ends the host (it can no longer be trusted) and drops the run's handle without settling, so the
 * caller can start the same run on a new host. A host that has not answered yet is no reason to end it: `deliver`
 * resolves with `acked: false` and `settled`, the command itself, which the client sends again after every reconnect
 * (P21: no clock ends a host). `isOpen` says whether the run is still the one this handle was made for.
 */
export function startRunOnLiveHost(
  taskId: string,
  a: { runId: string; msg: string; text: string; onChunk: ChunkHandler; images?: string[]; typed?: boolean; onSessionId?: (id: string) => void },
): { agent: SdkAgent; hostId: string; deliver: () => Promise<{ acked: boolean; settled: Promise<void> }>; abandon: () => Promise<void>; isOpen: () => boolean } | null {
  const s = liveSdkSession(taskId);
  // A continuation run the transcript opened is no reason to start another host: this run waits behind it on the same host
  // (the host's `turn` for the continuation carries the task-notification origin, which settles the continuation, not this run).
  if (!s || s.hasRegularOpenRun()) return null;
  const { agent, entry } = s.addRun({ runId: a.runId, onChunk: a.onChunk, msgId: a.msg, ...(a.onSessionId ? { onSessionId: a.onSessionId } : {}) });
  return {
    agent,
    hostId: s.hostId,
    deliver: () => s.sendPrompt(entry, { msg: a.msg, text: a.text, images: a.images, typed: a.typed }),
    abandon: async () => {
      await s.abandonRun(entry);
    },
    isOpen: () => !s.disposed && !entry.settled && !entry.stopRequested,
  };
}

// -- background work: the hold, the task list, stopping one task (§7.8, P19, P21) -----------------------------------------

/**
 * What the task's host says it holds, or null when this process has no live session for the task (no host, or it was
 * disposed). `known` is false while a restart's replay of the host's log is still running: the answer is not the host's
 * last yet, and nothing may be released or pulled back by it.
 */
export function sdkHoldOf(taskId: string): { holding: boolean; count: number; known: boolean; turnRunning: boolean } | null {
  const s = sessions.get(taskId);
  if (!s || s.disposed) return null;
  return { holding: s.holdsWork(), count: s.heldCount(), known: s.holdKnown, turnRunning: s.hostTurnRunning && !s.ended };
}

/** Read what the task's transcript holds on disk now, without waiting (the release of a hold looks for a continuation first). */
export function drainSdkTranscript(taskId: string): boolean {
  const s = sessions.get(taskId);
  // Not during a replay: it reads the transcript only as far as each `turn` record's time says (rule 1), and a drain from outside
  // would hand the next turn's lines to the turn before it.
  return s && !s.disposed && !s.replaying ? drainSessionFileSync(s.tailer) : false;
}

/** What a task's host reports as running in the background: its `tasks` list (ambient items marked) and the wake-ups Claude scheduled. */
export interface SdkBackgroundTasks {
  tasks: ClaudeTaskSummary[];
  wakeups: number;
}

/** The task's background work as its host last reported it, or null when this process has no live session for it. */
export function sdkBackgroundTasks(taskId: string): SdkBackgroundTasks | null {
  const s = sessions.get(taskId);
  if (!s || s.disposed || s.ended) return null;
  return { tasks: s.tasksNow.map((t) => ({ ...t })), wakeups: s.wakeupCount };
}

export type SdkStopTaskResult = { ok: true } | { ok: false; status: number; error: string };

/**
 * Stop one background task (a subagent, a command, a monitor) of a task's host: the host's `stop-task`. The main turn
 * goes on; Claude is told the task was stopped. The id must be one the host reports now, so a stale or foreign id never
 * reaches the host. An ambient task is not ours to stop.
 */
export async function stopSdkBackgroundTask(taskId: string, backgroundTaskId: string): Promise<SdkStopTaskResult> {
  const s = sessions.get(taskId);
  if (!s || s.disposed || s.ended) return { ok: false, status: 409, error: "no live agent host serves this task" };
  const t = s.tasksNow.find((x) => x.taskId === backgroundTaskId);
  if (!t) return { ok: false, status: 404, error: "that background task is not running" };
  if (t.ambient === true) return { ok: false, status: 409, error: "that is a background item Claude keeps for itself; it is not stopped here" };
  if (!s.client.connected) return { ok: false, status: 503, error: "reconnecting to the agent host — try again in a moment" };
  // The host acknowledges the command when it takes it; claude's answer (a task already gone, a stop that failed) is a record
  // after that: watched from before the send, so the answer is not missed.
  const watch = s.watchResult((r) => {
    const line = hostErrLine(r);
    if (line !== null && /^stop-task\b/.test(line)) return { state: "refused", reason: line };
    if (r.k === "sdk" && r.ev.ev === "tasks" && !r.ev.tasks.some((x) => x.taskId === backgroundTaskId)) return { state: "applied" };
    if (r.k === "sdk" && r.ev.ev === "task" && r.ev.taskId === backgroundTaskId && r.ev.status === "ended") return { state: "applied" };
    return null;
  });
  try {
    await s.send("stop-task", { taskId: backgroundTaskId }, `stop-task-${backgroundTaskId}-${Date.now().toString(36)}`);
  } catch (e) {
    watch.cancel();
    return { ok: false, status: 502, error: e instanceof Error ? e.message : String(e) };
  }
  const res = await watch.result();
  if (res.state === "refused") return { ok: false, status: 502, error: res.reason };
  return { ok: true };
}

/**
 * Stop for a task whose turn is over and whose host still holds work (P19): the host stops its background tasks and ends
 * the session, and this waits up to 5 s for its exit, then ends it by force. The run itself already succeeded.
 * `none`: no session here. `unverified`: the host took no stop and could not be checked, or it is gone and the agent it
 * started could not be, so the work may still be running; `onGoneLater` is then called once both are known to be over.
 */
export async function stopSdkHeldWork(taskId: string, onGoneLater: () => void): Promise<"none" | "stopped" | "unverified"> {
  const s = sessions.get(taskId);
  if (!s || s.disposed) return "none";
  if (await s.stopAndConfirm(5000)) return "stopped";
  s.whenStopped(onGoneLater);
  return "unverified";
}

// -- live changes of mode, model and effort (§7.4) ---------------------------------------------------------------------------

/** What a change of mode, model and effort asks for. */
export type SdkSettingsChange = { mode?: string; model?: string; effort?: string };
type SdkSettingsResult = { mode?: CommandResult; model?: CommandResult; effort?: CommandResult };

/** Changes asked for while the task's host was being started (no session to send them to yet): sent once the session has seen `init`. */
const pendingSettings = new Map<string, SdkSettingsChange>();
/** Tasks whose host is being started right now (`spawnClaudeSdk` between its call and the session it registers). */
const launching = new Map<string, number>();

/** Whether a host of the task is being started: a live change made now is kept for it, not dropped (S19). */
export function sdkLaunchInProgress(taskId: string): boolean {
  return launching.has(taskId);
}

/** The session's own `init`, as the host's first `session` record: the settings that waited for it go now. */
function flushPendingSettings(taskId: string, session: SdkSession): void {
  const change = pendingSettings.get(taskId);
  if (!change) return;
  pendingSettings.delete(taskId);
  session.afterInit(() => sendSettingsNow(session, change, false));
}

/** Send each setting to the host. With `await` true the host's own result for each is waited for; otherwise the commands are only handed over (the client keeps them through a lost connection and sends them again after the reconnect, and the host dedupes on the id). */
async function sendSettingsNow(s: SdkSession, change: SdkSettingsChange, wait: boolean): Promise<SdkSettingsResult> {
  const tag = Date.now().toString(36);
  const out: SdkSettingsResult = {};
  // One at a time: the host's refusals carry the command's name, not its id, so two in flight could not be told apart.
  const one = async (which: "mode" | "model" | "effort", value: string): Promise<CommandResult> => {
    const type = `set-${which}`;
    const id = `${type}-${value}-${tag}`;
    if (!wait) {
      s.send(type, { value }, id).catch((e: unknown) => console.warn(`[claude-sdk-driver] ${type} was not taken by host ${s.hostId}:`, e));
      return { state: "queued" };
    }
    const watch = s.watchResult((r) => {
      const line = hostErrLine(r);
      if (line !== null && (line.startsWith(type) || (which === "mode" && line.startsWith("bypass applies")))) return { state: "refused", reason: line };
      if (r.k === "sdk" && r.ev.ev === which) return { state: "applied" };
      return null;
    });
    try {
      await s.send(type, { value }, id);
    } catch (e) {
      watch.cancel();
      return { state: "refused", reason: e instanceof Error ? e.message : String(e) };
    }
    return watch.result();
  };
  if (change.mode) out.mode = await one("mode", change.mode);
  if (change.model) out.model = await one("model", change.model);
  if (change.effort) out.effort = await one("effort", change.effort);
  return out;
}

/**
 * Apply a change of mode, model or effort to the task's live host: Claude Code keeps its conversation and takes the new value from
 * its next step. A host that is still starting (no `init` yet) or whose connection is down is not "no session": the change waits
 * for `init` or is handed to the client, which sends it again after the reconnect (§7.4), and the answer says it is queued.
 */
export async function applySdkSettings(taskId: string, change: SdkSettingsChange): Promise<"no-session" | SdkSettingsResult> {
  const s = sessions.get(taskId);
  if (!s || s.ended || s.disposed) {
    if (!launching.has(taskId)) return "no-session";
    // The host is being started: the session does not exist yet. The change is sent once it has seen `init`.
    pendingSettings.set(taskId, { ...pendingSettings.get(taskId), ...change });
    return queuedAll(change);
  }
  if (!s.initialised) {
    s.afterInit(() => sendSettingsNow(s, change, false));
    return queuedAll(change);
  }
  if (!s.client.connected) return sendSettingsNow(s, change, false);
  return sendSettingsNow(s, change, true);
}

function queuedAll(change: SdkSettingsChange): SdkSettingsResult {
  return {
    ...(change.mode ? { mode: { state: "queued" as const } } : {}),
    ...(change.model ? { model: { state: "queued" as const } } : {}),
    ...(change.effort ? { effort: { state: "queued" as const } } : {}),
  };
}

// -- boot (§3.3) -----------------------------------------------------------------------------------------------------------

export interface SdkAttachArgs {
  taskId: string;
  runId: string;
  hostId: string;
  cwd: string;
  sessionId: string;
  readConfigDir: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  /**
   * Every message of the run, in any state (delivered ones too), oldest first. The one that started it is the first of
   * them the host was sent (`noteFirstSent`, M19); a continuation has none: all of its messages were folded into it.
   */
  msgIds: readonly string[];
  /** When the run row was opened (`startedAt`): a replayed turn recorded before it is not this run's unless it lists one of its messages. */
  openedAt?: number;
  /** The host is dead and replay found no end for the run: §3.3 row 8. */
  onOrphan: () => void;
  /** The run was a continuation the transcript opened (a finished task, a wake-up): its `turn` has no ids and is matched as one (rule 6). */
  continuation?: boolean;
  /** That continuation was opened by a line Claude wrote inside a turn, not by a notification that comes before one. */
  openedInTurn?: boolean;
}

export type SdkAttachResult =
  | { kind: "attached"; agent: SdkAgent; liveness: HostLiveness }
  /** The host is dead and its log has no start for the message: §3.3 row 6. */
  | { kind: "never-started"; liveness: HostLiveness }
  /** The host is dead and its log exists but cannot be read: whether it started is not known (N55), so it is asked again later. */
  | { kind: "unreadable"; liveness: HostLiveness };

/**
 * Connect to a host that served a `running` run and replay its log from record 1: rows 4, 5, 7 and 8 of §3.3.
 * The run is the caller's to register in `active` before `begin()` (so a settle finds it).
 */
export async function attachSdkRun(a: SdkAttachArgs): Promise<SdkAttachResult> {
  return await withTaskSessionLock(a.taskId, async () => {
    const liveness = await hostLiveness(dataDir, a.hostId);
    if (liveness.kind === "dead") {
      const started = hostStarted(a.hostId);
      if (started === "unreadable") return { kind: "unreadable", liveness };
      if (!started) return { kind: "never-started", liveness };
    }
    let session = sessions.get(a.taskId);
    if (launching.has(a.taskId) || (session && session.hostId !== a.hostId && !session.ended && !session.disposed && session.currentRun())) {
      return { kind: "unreadable", liveness };
    }
    if (!session || session.hostId !== a.hostId || session.disposed) {
      await rememberClaudeCwd(a.cwd); // the replay opens the transcript under the real path's folder
      const candidate = new SdkSession({
        taskId: a.taskId,
        hostId: a.hostId,
        harnessId: await harnessOfRun(a.runId, a.taskId),
        cwd: a.cwd,
        sessionId: a.sessionId,
        readConfigDir: a.readConfigDir,
        replay: true,
        parkAt: 0,
        seen: await seenFor(a.taskId),
      });
      await candidate.loadOwnMessageIds();
      // Re-check after awaits so a concurrent spawn or attach never leaves two sessions fighting over one host
      // or displaces a newer session serving a live run.
      const existing = sessions.get(a.taskId);
      if (launching.has(a.taskId) || (existing && existing.hostId !== a.hostId && !existing.ended && !existing.disposed && existing.currentRun())) {
        candidate.disposeWithoutStopping();
        return { kind: "unreadable", liveness };
      }
      if (existing && existing.hostId === a.hostId && !existing.disposed && !existing.ended) {
        candidate.disposeWithoutStopping();
        session = existing;
      } else {
        existing?.disposeWithoutStopping();
        sessions.set(a.taskId, candidate);
        session = candidate;
      }
    }
    const { agent } = session.addRun({
      runId: a.runId,
      onChunk: a.onChunk,
      msgId: null,
      msgIds: a.msgIds,
      bootReplay: true,
      onOrphan: a.onOrphan,
      ...(a.continuation ? { continuation: true } : {}),
      ...(a.openedInTurn ? { openedInTurn: true } : {}),
      ...(a.onSessionId ? { onSessionId: a.onSessionId } : {}),
      ...(a.openedAt !== undefined ? { openedAt: a.openedAt } : {}),
    });
    if (liveness.kind === "dead") deadHostReplays.add(session);
    if (liveness.kind === "unknown") {
      session.markReconnecting(a.runId);
      a.onChunk("status", "reconnecting to the agent host");
    }
    return { kind: "attached", agent, liveness };
  });
}

export interface SdkIdleAttachArgs {
  taskId: string;
  hostId: string;
  cwd: string;
  sessionId: string;
  readConfigDir: string;
}

/**
 * §3.3 second pass: a host no running run claims, whose task is a Claude task. Replay its log (turns after the last
 * settled run open continuation runs through the tailer, settled in order); a live host stays connected. The caller
 * has noted the task in `registeredRunTasks` so the tailer can open a continuation, and calls `begin()` on the result.
 */
export async function attachIdleSdkHost(a: SdkIdleAttachArgs): Promise<{ begin: () => void; liveness: HostLiveness }> {
  return await withTaskSessionLock(a.taskId, async () => {
    const liveness = await hostLiveness(dataDir, a.hostId);
    let session = sessions.get(a.taskId);
    // A host of the task that is not the one this core serves a running run on (a stale one the second boot pass found) never
    // replaces that session: disposing it would strand the run on a connection nobody reads (S3).
    if (session && session.hostId !== a.hostId && !session.ended && !session.disposed && session.currentRun()) {
      return { begin: () => undefined, liveness };
    }
    if (launching.has(a.taskId)) {
      return { begin: () => undefined, liveness };
    }
    if (!session || session.hostId !== a.hostId || session.disposed) {
      await rememberClaudeCwd(a.cwd); // the replay opens the transcript under the real path's folder
      const state = readHostState(dataDir, a.hostId);
      const candidate = new SdkSession({
        taskId: a.taskId,
        hostId: a.hostId,
        harnessId: await harnessOfRun(state.kind === "ok" ? state.state.runId : null, a.taskId),
        cwd: a.cwd,
        sessionId: a.sessionId,
        readConfigDir: a.readConfigDir,
        replay: true,
        parkAt: 0,
        seen: await seenFor(a.taskId),
      });
      await candidate.loadOwnMessageIds();
      // Re-check after awaits so a concurrent spawn or attach never leaves two sessions fighting over one host.
      const existing = sessions.get(a.taskId);
      if (launching.has(a.taskId) || (existing && existing.hostId !== a.hostId && !existing.ended && !existing.disposed && existing.currentRun())) {
        candidate.disposeWithoutStopping();
        return { begin: () => undefined, liveness };
      }
      if (existing && existing.hostId === a.hostId && !existing.disposed && !existing.ended) {
        candidate.disposeWithoutStopping();
        session = existing;
      } else {
        existing?.disposeWithoutStopping();
        sessions.set(a.taskId, candidate);
        session = candidate;
      }
    }
    const s = session;
    if (liveness.kind === "dead") deadHostReplays.add(s);
    return { begin: () => s.begin(), liveness };
  });
}

/** The replays of a dead host's log that boot waits for before the routes open (S5). */
const deadHostReplays = new Set<SdkSession>();
/** A replay that handled nothing and did not move for this long is not waited for any more (the wait is the gate's, never an end for the work). */
const DEAD_REPLAY_STALL_MS = 20_000;

/**
 * Boot, §3.3 rows 7 and 8 and the second pass: a host that is dead has a log that ends, so its replay always reaches an
 * end. Wait for every such replay (and the work queued behind its records) before the routes open, so a run whose end the
 * log holds is settled when the board shows it, not `running` for a moment after it. Hosts that are alive or not verified
 * are not waited for (their replay is live), and no clock ends anything: a replay that is making progress is waited for
 * as long as it takes; only one that has not moved for `DEAD_REPLAY_STALL_MS` is let go of, and it carries on after the
 * routes open. Resolves to the ids of the runs the replays settled.
 */
export async function awaitDeadHostReplays(): Promise<string[]> {
  const sessionsNow = [...deadHostReplays];
  deadHostReplays.clear();
  const settled: string[] = [];
  for (const s of sessionsNow) {
    let done = false;
    void s.replayDone.then(() => {
      done = true;
    });
    while (!done) {
      await Promise.race([s.replayDone, new Promise<void>((r) => setTimeout(r, 100))]);
      if (!done && Date.now() - s.progressAt > DEAD_REPLAY_STALL_MS) {
        console.warn(`[claude-sdk-driver] the replay of host ${s.hostId} did not move for ${DEAD_REPLAY_STALL_MS} ms: boot goes on without it`);
        break;
      }
    }
    if (!done) continue;
    let queued: Promise<void>;
    do {
      queued = s.pendingWork();
      await queued.catch(() => undefined);
    } while (queued !== s.pendingWork());
    for (const id of s.settledRunIds) settled.push(id);
  }
  return settled;
}

/**
 * Whether Claude's transcript shows it read the message with this id (the id is the SDK `uuid`, P10). Boot reads it before it
 * sends a message again after a restart: a message the transcript holds was read, and sending it again would run it twice.
 */
export async function messageReadInTranscript(a: { cwd: string; sessionId: string; readConfigDir: string; messageId: string }): Promise<boolean> {
  if (!a.sessionId) return false;
  await rememberClaudeCwd(a.cwd);
  return await transcriptHasRead(jsonlPathFor(a.cwd, a.sessionId, a.readConfigDir), a.messageId).catch(() => false);
}

/** Whether a host of this task is known to this process (the session map). */
export function hasSdkSession(taskId: string): boolean {
  return sessions.has(taskId);
}

/** The host serving a task's current session, if this process holds one. */
export function sdkHostIdOfTask(taskId: string): string | null {
  return sessions.get(taskId)?.hostId ?? null;
}

/** Whether the host's log shows the agent was ever started (`launched`); "unreadable" when the state file names no agent and a log
 *  that exists could not be read (N55). */
function hostStarted(hostId: string): boolean | "unreadable" {
  const found = readAgentProcIdOrUnreadable(dataDir, hostId);
  return found === "unreadable" ? "unreadable" : found !== null;
}

/** The ids of the hosts in `<dataDir>/hosts` of a task, from their state files. */
export async function sdkHostsOfTask(taskId: string): Promise<string[]> {
  return (await findHostsOfTask(dataDir, taskId)).owned;
}

// -- stop, delete, archive (§7.2) -------------------------------------------------------------------------------------

const cleaning = new Map<string, Promise<boolean>>();

/** The pause between two looks at whether an exited host's process is gone (`cleanupHostFilesWhenDead`, `hostGoneWithin`). */
function hostGonePause(): Promise<void> {
  return new Promise((res) => setTimeout(res, 100));
}

/**
 * P18: delete a host's files once its process is gone. `cleanupHostFiles` refuses while the host is alive (a host
 * that has just written `exit` is, for a moment), so this asks again until the host is gone or `waitMs` is over. One
 * loop per host: a second caller joins the first (and a task delete, which says the runs need not have settled, is
 * never held to the weaker answer of a loop started earlier).
 */
export function cleanupHostFilesWhenDead(hostId: string, opts: { withTask: boolean; waitMs: number; allRunsSettled?: boolean }): Promise<boolean> {
  const existing = cleaning.get(hostId);
  if (existing && !opts.withTask) return existing;
  const self: { p?: Promise<boolean> } = {};
  const run = (async (): Promise<boolean> => {
    const end = Date.now() + opts.waitMs;
    try {
      for (;;) {
        const r = await cleanupHostFiles(dataDir, hostId, { allRunsSettled: opts.allRunsSettled ?? true, withTask: opts.withTask }).catch(() => null);
        if (r?.kind === "deleted") return true;
        if (r === null || r.reason === "runs-open" || Date.now() >= end) return false;
        await hostGonePause();
      }
    } finally {
      if (cleaning.get(hostId) === self.p) cleaning.delete(hostId);
    }
  })();
  self.p = run;
  cleaning.set(hostId, run);
  return run;
}

/**
 * End every host of a task and confirm it before the caller removes the worktree (§7.2): up to 5 s for the host, then
 * the forced end, which waits on no agent it cannot verify (S70). The files go with the task. Used by delete and archive; Stop uses `SpawnedAgent.kill`. A host that cannot be reached
 * (no connection) is not asked: it is ended by force at once.
 */
export async function stopSdkTask(taskId: string, opts: { withTask: boolean }): Promise<void> {
  // A run that waits for the user's answer about a folder has no host yet: its card goes and it is cancelled.
  await withdrawClaudeTrustForTask(taskId).catch(() => []);
  const s = sessions.get(taskId);
  let exiting: string | null = null;
  let forcedEnd: string | null = null;
  if (s) {
    const ended = await s.stopAndConfirm(5000);
    // An archive keeps following a host it could not end, so its open run ends when the host answers or is gone. A delete
    // takes the run with it, and never waits.
    if (ended || opts.withTask) s.disposeWithoutStopping({ settleStopped: true });
    if (ended && s.endRecorded) exiting = s.hostId;
    else if (ended && s.launchRecorded) forcedEnd = s.hostId;
  }
  const taskRuns = await runs.listForTask(taskId).catch(() => [] as Awaited<ReturnType<typeof runs.listForTask>>);
  // The hosts whose files name the task, and the hosts of its open runs: a host that has read its launch file and not yet written
  // `.json` is nobody's by its files for a moment (`findHostsOfTask` calls it ambiguous), and its run row is what names it. It is
  // told not to start its agent (`stopHost` leaves the cancel marker). Never the host just ended by force above: it had launched
  // and is verified gone, its row may still say `running` for a moment (the run's settle is written behind it), and with no
  // `.json` left it would be waited for as one that is starting.
  const hostIds = new Set(await sdkHostsOfTask(taskId).catch(() => [] as string[]));
  for (const r of taskRuns) {
    const hostId = (r as { hostId?: string | null }).hostId;
    if (r.status === "running" && typeof hostId === "string" && isHostId(hostId) && hostId !== forcedEnd) hostIds.add(hostId);
  }
  for (const id of hostIds) {
    // A host that wrote its `exit` closes its connection before its process is gone: it cannot answer `stop` any more, and
    // it is not hung. It gets the same 5 s to go before anything is forced. A forced stop deletes `<id>.json`, and with no
    // `.json` a host whose log was written in the last 30 s reads as one that is starting (`hostLiveness`), so its files
    // could not be deleted with the task (CI: "the host files to be deleted" timed out).
    if (!(id === exiting && (await hostGoneWithin(id, 5000)))) {
      const res = await stopHost(dataDir, id, { force: false, exitWaitMs: 5000 }).catch(() => null);
      if (res && (res.kind === "still-running" || res.kind === "starting")) await stopHost(dataDir, id, { force: true }).catch(() => undefined);
    }
    await endHostLeftovers(dataDir, id, { unverifiedWaitMs: 0 }).catch(() => undefined); // S70: a delete waits for no agent
    // A delete takes the files with the task; an archive keeps them only while a run served by this host is still open.
    const open = taskRuns.some((r) => (r as { hostId?: string | null }).hostId === id && r.status === "running");
    const cleanup = { withTask: opts.withTask, allRunsSettled: opts.withTask || !open };
    // Not waited for longer than 5 s. A host forced to end has no `.json` left, and reads as starting until its files are
    // `STARTING_GRACE_MS` old: the cleanup goes on detached until then, so the files still go with the task.
    if (!(await cleanupHostFilesWhenDead(id, { ...cleanup, waitMs: 5000 }))) void cleanupHostFilesWhenDead(id, { ...cleanup, waitMs: STARTING_GRACE_MS + 5000 });
  }
}

/** Whether host `id`'s process is gone within `ms`: `hostLiveness` says dead (its pid is gone, or is another process now). */
/** Whether the host's process is gone within `ms`, read through its `.json` (never forced). */
export async function hostGoneWithin(id: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const live = await hostLiveness(dataDir, id, { connectFailed: true }).catch(() => null);
    if (live?.kind === "dead") return true;
    if (Date.now() >= end) return false;
    await hostGonePause();
  }
}

// -- answering a card (the routes in server.ts) -----------------------------------------------------------------------

/** The host card behind a card id, if it is one. */
export function hostCardOf(cardId: string): { taskId: string; runId: string; kind: HostCardInfo["kind"]; keys: string[] } | null {
  const c = hostCards.get(cardId);
  return c ? { taskId: c.taskId, runId: c.runId, kind: c.kind, keys: Object.keys(c.keys) } : null;
}

export type HostAnswerResult = { ok: true } | { ok: false; status: number; error: string };

async function sendAnswer(info: HostCardInfo, value: ClaudeAnswer): Promise<HostAnswerResult> {
  const s = info.session;
  if (s.ended) return { ok: false, status: 410, error: "the agent host is gone — the question is withdrawn" };
  if (!s.client.connected) return { ok: false, status: 503, error: "reconnecting to the agent host — try again in a moment" };
  try {
    await s.send("answer", { req: info.req, value }, `answer-${info.cardId}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, status: 502, error: e instanceof Error ? e.message : String(e) };
  }
}

/** A `tmux_prompt` card's answer: a recorded key, or a refusal. */
export async function answerHostPrompt(cardId: string, a: { key?: string; reject?: boolean }): Promise<HostAnswerResult | null> {
  const info = hostCards.get(cardId);
  if (!info || info.kind === "question" || info.form) return null;
  let value: ClaudeAnswer | undefined;
  if (a.reject) value = info.kind === "elicitation" ? { action: "cancel" } : { decision: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true };
  else if (a.key !== undefined && Object.hasOwn(info.keys, a.key)) value = info.keys[a.key];
  if (!value) return { ok: false, status: 400, error: "that is not one of the card's choices" };
  return sendAnswer(info, value);
}

/** An `ask_questions` card's answer: the picks and the notes (F7); an MCP form's answers are typed back into its content. */
export async function answerHostQuestions(cardId: string, body: { answers?: AskQuestionsAnswer["answers"]; skip?: boolean }): Promise<HostAnswerResult | null> {
  const info = hostCards.get(cardId);
  if (!info || (info.kind !== "question" && !info.form)) return null;
  const made = info.form && info.payload ? formAnswer(info.form, info.payload, body) : questionAnswer(info.questions ?? [], body);
  if (!made.ok) return { ok: false, status: 400, error: made.error };
  return sendAnswer(info, made.answer);
}

/** Test seam: the live session of a task. */
export function __sdkSessionForTest(taskId: string): SdkSession | undefined {
  return sessions.get(taskId);
}

/** Test seam: the pid of the agent a task's host runs. */
export function __sdkAgentPidForTest(taskId: string): number | null {
  return sessions.get(taskId)?.agentPid ?? null;
}

export function __disposeSdkDriverForTest(): void {
  disposeSdkSessions();
}

export { getAskQuestionsById };
