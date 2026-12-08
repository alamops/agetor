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
 * Only `AGETOR_CLAUDE_DRIVER=sdk` reaches this module, and only for a data folder that is not the real
 * `~/.agetor` (`sdkDriverEnabled`). T60 removes this switch.
 *
 * The module imports no orchestrator code (the orchestrator imports it): what it needs from there comes
 * through `setSdkDriverHooks`.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { dataDir } from "./db-path.ts";
import { queuedInputs, runs } from "./db-async.ts";
import { buildClaudeLaunch, CLAUDE_REJECT_MESSAGE, claudeLimits, type BuildClaudeLaunchInput } from "./claude-sdk-options.ts";
import { jsonlPathFor } from "./claude-session-path.ts";
import {
  attachTailer,
  clearContinuationWatchdog,
  disposeTailerState,
  drainForTurnEnd,
  drainUntil,
  hasRead,
  makeTailerState,
  resumeJsonlOffset,
  switchFile,
  type SessionBackend,
  type SessionLiveness,
  type TailerState,
  type TurnSlot,
} from "./claude-session-tailer.ts";
import { CLAUDE_API_ERROR_STATUS_PREFIX } from "./claude-transcript.ts";
import { HostClient, HostGoneError } from "./host/client.ts";
import { launchHost, type LaunchHostOptions } from "./host/launcher.ts";
import type { ClaudeAnswer, ClaudeControlEvent, HostRecord } from "./host/protocol.ts";
import { cleanupHostFiles, endHostLeftovers, findHostsOfTask, hostLiveness, readAgentProcId, stopHost, type HostLiveness } from "./host/registry.ts";
import {
  activeAskQuestionsForTask,
  answerTmuxPrompt,
  findTmuxPromptById,
  getAskQuestionsById,
  registerScrapedAskQuestions,
  registerTmuxPrompt,
  resolveScrapedAskQuestions,
  type AskQuestion,
  type AskQuestionsAnswer,
  type TmuxPromptChoice,
} from "./interactions.ts";
import { markDelivered, moveToTray, withTaskQueue } from "./queued-inputs.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import { SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";

// -- the test switch (T60 removes this switch) -----------------------------------------------------------------------

/** The variable that sends Claude tasks through an agent host. T60 removes this switch. */
export const SDK_DRIVER_ENV = "AGETOR_CLAUDE_DRIVER";

/**
 * Whether Claude runs go through an agent host: `AGETOR_CLAUDE_DRIVER=sdk` and a data folder that is not the
 * real `~/.agetor`. The refusal is silent on purpose: a user who has the variable set in a shell keeps the
 * terminal driver for their real data. T60 removes this switch.
 */
export function sdkDriverEnabled(dir: string = dataDir): boolean {
  if (process.env[SDK_DRIVER_ENV] !== "sdk") return false;
  const real = path.join(homedir(), ".agetor");
  return path.resolve(dir) !== path.resolve(real);
}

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
}

let hooks: SdkDriverHooks = { openingContinuationRunId: () => null, resendUnread: async () => false };
export function setSdkDriverHooks(h: SdkDriverHooks): void {
  hooks = h;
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
  /** The `queued_inputs` id of the prompt: also the SDK message `uuid` (P10). */
  messageId: string;
  prompt: string;
  cwd: string;
  claudeBin: string;
  /** The agent's whole environment (`pinClaudeConfigDir(buildClaudeSessionEnv(harnessEnv))`, with the core's own tokens removed). */
  env: Record<string, string | undefined>;
  /** What `CLAUDE_CONFIG_DIR` holds in `env`, or null when the key is absent (`buildClaudeLaunch`'s `configDir`). */
  envConfigDir: string | null;
  /** Where claude writes its session file (`claudeReadRootsForLaunch(...).configDir`). */
  readConfigDir: string;
  session: { id: string; resume: boolean };
  mode: string | null;
  model: string;
  effort: string | null;
  extraDirectories?: readonly string[];
  pipelineMcp?: BuildClaudeLaunchInput["pipelineMcp"];
  fast?: boolean;
  claudeVersion?: string | null;
  onChunk: ChunkHandler;
  onSessionId?: (sessionId: string) => void;
}

/** What a run entry carries. */
interface RunEntry {
  runId: string;
  onChunk: ChunkHandler;
  /** Messages this run carries: its first one and every one folded into it. */
  msgIds: Set<string>;
  slot: TurnSlot | null;
  resolve: (code: number) => void;
  reject: (err: Error) => void;
  settled: boolean;
  /** Stop was asked for this run. */
  stopRequested: boolean;
  /** A run the transcript opened (a background task finishing, a wake-up). */
  continuation: boolean;
  /** Boot replay: a host that is dead with no end in its log orphans the run (§3.3 row 8) instead of failing it loudly. */
  bootReplay: boolean;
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
  session: SdkSession;
}

const sessions = new Map<string, SdkSession>(); // taskId -> the session of the task's current host
const hostCards = new Map<string, HostCardInfo>(); // card id -> info

/** Close every client and tailer without stopping any host: a quit with "keep", and a test's simulated core restart. */
export function disposeSdkSessions(): void {
  for (const s of [...sessions.values()]) s.disposeWithoutStopping();
  sessions.clear();
  hostCards.clear();
}

// -- card ids and labels ------------------------------------------------------------------------------------------------

/** The card id of a host's request: the same on every restart, so the same card comes back (§3.3). */
export function hostCardId(hostId: string, req: string): string {
  const h = createHash("sha1").update(`${hostId}\0${req}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The exact labels of today's cards (P8). */
export const CLAUDE_CARD_LABELS = {
  yes: "Yes",
  no: "No",
  planAuto: "Yes, and use auto mode",
  planManual: "Yes, manually approve edits",
  planRevise: "Tell Claude what to change",
} as const;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** A readable summary of what a permission request is for, for the card's text. */
function permissionText(payload: Record<string, unknown>): string {
  const tool = str(payload.displayName) ?? str(payload.toolName) ?? "a tool";
  const input = rec(payload.input);
  const detail = input ? str(input.command) ?? str(input.file_path) ?? str(input.url) ?? str(input.pattern) : undefined;
  const title = str(payload.title);
  return [title ?? `Claude wants to use ${tool}`, detail ? `\n${detail}` : "", str(payload.description) ? `\n${str(payload.description)}` : ""].join("");
}

// -- the session ---------------------------------------------------------------------------------------------------------

interface SessionInit {
  taskId: string;
  hostId: string;
  cwd: string;
  sessionId: string;
  readConfigDir: string;
  onSessionId?: (id: string) => void;
  /** True for a core restart: records older than `beginAt` are a replay. */
  replay: boolean;
  /** Park the transcript cursor at the end of an existing file (a resume), else read from the start. */
  parkAtEnd: boolean;
  seen: Set<string>;
}

/**
 * One host, as the core sees it. All record handling is serialised through `chain`, so a `turn` (which drains
 * the transcript, an await) cannot overtake the records before it.
 */
export class SdkSession {
  readonly taskId: string;
  readonly hostId: string;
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
  authError: string | null = null;
  tasksNow: Array<{ taskId: string; description: string }> = [];
  stopUnread: string[] = [];
  private chain: Promise<void> = Promise.resolve();
  private begun = false;
  private readonly replayMode: boolean;
  /** The host's last record when the client connected: records up to it are a replay. Null until known. */
  private replayUntil: number | null = null;
  private replayFinished: boolean;
  /** `ask` records replayed and not yet answered or withdrawn: cards are made for these once the replay is over. */
  private readonly replayAsks = new Map<string, Extract<HostRecord, { k: "ask" }>>();
  /** A replayed `turn` that no open run could take yet: kept so a run the transcript opens later can take it. */
  private readonly onSessionId?: (id: string) => void;
  private fileWait: ReturnType<typeof setTimeout> | null = null;
  private unsubscribers: Array<() => void> = [];
  private goneListeners = new Set<() => void>();
  private disposed = false;
  private sawLaunch = false;
  private sawEnd = false;

  constructor(init: SessionInit) {
    this.taskId = init.taskId;
    this.hostId = init.hostId;
    this.cwd = init.cwd;
    this.replayMode = init.replay;
    this.replayFinished = !init.replay;
    this.onSessionId = init.onSessionId;
    this.exited = new Promise<void>((r) => {
      this.resolveExited = r;
    });
    this.client = new HostClient({ dataDir, id: init.hostId });
    const jsonlPath = jsonlPathFor(init.cwd, init.sessionId, init.readConfigDir);
    this.tailer = makeTailerState({
      taskId: init.taskId,
      jsonlPath,
      sessionId: init.sessionId,
      offset: init.parkAtEnd ? resumeJsonlOffset(jsonlPath) : 0,
      seenLineUuids: init.seen,
      backend: this.makeBackend(),
      driver: { agentFor: (done) => this.agentForAdopted(done) },
    });
  }

  // -- the backend the tailer reads liveness and control from --------------------------------------------------------

  private makeBackend(): SessionBackend {
    return {
      kind: "sdk-host",
      describe: () => `agent host ${this.hostId}`,
      liveness: async (): Promise<SessionLiveness> => {
        if (this.ended) return "gone";
        if (this.client.connected) return "alive";
        const l = await hostLiveness(dataDir, this.hostId).catch(() => null);
        return l === null || l.kind === "unknown" ? "unreachable" : l.kind === "alive" ? "alive" : "gone";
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

  private cmdCounter = 0;
  /** A command with an id the host dedupes on: the same call twice is one command. */
  send(type: string, extra: Record<string, unknown>, id?: string): Promise<void> {
    const cmdId = id ?? `${type}-${Date.now().toString(36)}-${(this.cmdCounter += 1)}`;
    return this.client.send({ id: cmdId, type: type as never, ...extra });
  }

  // -- starting ------------------------------------------------------------------------------------------------------------

  /** Connect and start handling records (from record 1). */
  begin(): void {
    if (this.begun) return;
    this.begun = true;
    this.unsubscribers.push(
      this.client.on("connected", (e) => {
        this.replayUntil = e.lastSeq;
        this.chain = this.chain.then(() => {
          if (e.lastSeq === 0) this.finishReplay();
        });
      }),
      this.client.on("record", (r) => {
        this.chain = this.chain.then(() => this.handle(r)).catch((e: unknown) => {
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
    const asks = [...this.replayAsks.values()];
    this.replayAsks.clear();
    if (asks.length > 0) {
      this.chain = this.chain.then(async () => {
        for (const a of asks) await this.onAsk(a);
      }).catch((e: unknown) => console.warn(`[claude-sdk-driver] re-creating a card failed:`, e));
    }
    if (!this.ended) this.watchForFile();
  }

  /** Attach the tailer as soon as Claude has written its session file (it can be late: no clock ends the wait). */
  private watchForFile(): void {
    if (this.disposed) return;
    if (existsSync(this.tailer.jsonlPath)) {
      void attachTailer(this.tailer).catch((e: unknown) => console.warn(`[claude-sdk-driver] attaching the transcript failed:`, e));
      return;
    }
    if (this.ended && this.runs.length === 0) return;
    this.fileWait = setTimeout(() => this.watchForFile(), 100);
  }

  // -- runs ------------------------------------------------------------------------------------------------------------------

  /** Add a run to this session and give it a slot in the tailer. */
  addRun(a: { runId: string; onChunk: ChunkHandler; msgId: string | null; msgIds?: readonly string[]; continuation?: boolean; bootReplay?: boolean; onOrphan?: () => void }): { entry: RunEntry; agent: SdkAgent } {
    let resolve!: (code: number) => void;
    let reject!: (err: Error) => void;
    const done = new Promise<number>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => {});
    const entry: RunEntry = {
      runId: a.runId,
      onChunk: a.onChunk,
      msgIds: new Set([...(a.msgId ? [a.msgId] : []), ...(a.msgIds ?? [])]),
      slot: null,
      resolve,
      reject,
      settled: false,
      stopRequested: false,
      continuation: a.continuation === true,
      bootReplay: a.bootReplay === true,
      onOrphan: a.onOrphan ?? null,
    };
    this.runs.push(entry);
    const slot: TurnSlot = { onChunk: a.onChunk, resolve: null, reject: null, slashCommand: null };
    this.guardSlot(entry, slot);
    entry.slot = slot;
    this.tailer.turnQueue.push(slot);
    const agent: SdkAgent = {
      hostId: this.hostId,
      runId: a.runId,
      begin: () => this.begin(),
      kill: () => {
        void this.stopRun(entry).catch((e: unknown) => console.warn(`[claude-sdk-driver] stopping run ${a.runId} failed:`, e));
      },
      writeInput: () => false,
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
      return { kill: () => {}, writeInput: () => false, done: _tailerDone };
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

  /** The run a new message folds into: the newest open one. */
  currentRun(): RunEntry | undefined {
    for (let i = this.runs.length - 1; i >= 0; i -= 1) if (!this.runs[i]!.settled) return this.runs[i];
    return undefined;
  }

  // -- commands ------------------------------------------------------------------------------------------------------------

  /** Send a message to the agent (`prompt` carries the queued_inputs id as the SDK uuid, P10). */
  async sendPrompt(a: { msg: string; text: string; priority?: "now" | "next" | "later"; images?: string[] }): Promise<void> {
    await this.send("prompt", { msg: a.msg, text: a.text, ...(a.priority ? { priority: a.priority } : {}), ...(a.images ? { images: a.images } : {}) }, `prompt-${a.msg}`);
  }

  /** Stop (P19): `stop` asks the host to interrupt, stop the background tasks and end the session; unread ids come back in the `sdk stop` event. */
  async stopRun(entry: RunEntry): Promise<void> {
    entry.stopRequested = true;
    if (this.ended) {
      await this.finishStopped(entry);
      return;
    }
    if (!this.client.connected) {
      // The host is unknown: a forced end (§7.2 footnote 1).
      await stopHost(dataDir, this.hostId, { force: true }).catch(() => undefined);
      await this.onGone();
      return;
    }
    await this.send("stop", {}, `stop-${this.hostId}`).catch(async (e: unknown) => {
      console.warn(`[claude-sdk-driver] stop of host ${this.hostId} was not acknowledged:`, e);
      await stopHost(dataDir, this.hostId, { force: true }).catch(() => undefined);
    });
  }

  /** Ask the host to end and wait (`timeoutMs`) for its `exit`; a host that does not answer is ended by force. */
  async stopAndConfirm(timeoutMs = 5000): Promise<void> {
    for (const r of this.runs) r.stopRequested = true;
    if (!this.ended) {
      if (this.client.connected) await this.send("stop", {}, `stop-${this.hostId}`).catch(() => undefined);
      const timer = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), timeoutMs));
      const outcome = await Promise.race([this.exited.then(() => "exited" as const), timer]);
      if (outcome === "timeout") {
        await stopHost(dataDir, this.hostId, { force: true }).catch(() => undefined);
        await this.onGone();
      }
    }
  }

  // -- the one parser ------------------------------------------------------------------------------------------------

  private isReplay(_r: HostRecord): boolean {
    return !this.replayFinished;
  }

  private async handle(r: HostRecord): Promise<void> {
    if (this.disposed) return;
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
        return;
      case "out":
      case "err":
      case "sent":
      case "cmd":
        return;
      case "session":
        await this.onSession(r.id);
        return;
      case "ask":
        if (this.isReplay(r)) this.replayAsks.set(r.req, r);
        else await this.onAsk(r);
        return;
      case "answered":
      case "ask-gone":
        this.replayAsks.delete(r.req);
        this.withdrawCard(r.req);
        return;
      case "sdk":
        this.onSdk(r.ev);
        return;
      case "turn":
        await this.onTurn(r);
        return;
      case "exit":
        await this.onExit(r);
        return;
      case "fail":
        await this.onFail(r);
        return;
    }
  }

  private async onSession(id: string): Promise<void> {
    try {
      this.onSessionId?.(id);
    } catch {
      /* a stamp failure never fails the run */
    }
    if (this.tailer.sessionId !== id) {
      // `/clear` (F8): the conversation moved to a new session file.
      await switchFile(this.tailer, id, { jsonlPath: jsonlPathFor(this.cwd, id, path.dirname(path.dirname(path.dirname(this.tailer.jsonlPath)))) }).catch((e: unknown) =>
        console.warn(`[claude-sdk-driver] following the new session file failed:`, e),
      );
    }
  }

  private onSdk(ev: ClaudeControlEvent): void {
    switch (ev.ev) {
      case "limit":
        this.limitRejected = ev.status === "rejected" ? `usage limit (${ev.rateLimitType ?? "limit"})` : null;
        return;
      case "tasks":
        this.tasksNow = ev.tasks.map((t) => ({ taskId: t.taskId, description: t.description }));
        return;
      case "stop":
        this.stopUnread = ev.unread;
        return;
      case "auth":
        this.authError = ev.status === "ok" ? null : ev.message ?? `sign-in ${ev.status}`;
        return;
      default:
        return;
    }
  }

  // -- cards -------------------------------------------------------------------------------------------------------------------

  private async onAsk(r: Extract<HostRecord, { k: "ask" }>): Promise<void> {
    const run = this.currentRun();
    if (!run || !this.tailer) return;
    const cardId = hostCardId(this.hostId, r.req);
    if (hostCards.has(cardId)) return;
    const payload = rec(r.payload) ?? {};
    const keys: Record<string, ClaudeAnswer> = {};
    const info: HostCardInfo = { cardId, req: r.req, kind: r.kind, taskId: this.taskId, runId: run.runId, hostId: this.hostId, keys, session: this };
    if (r.kind === "question") {
      const input = rec(payload.input) ?? {};
      const qs = Array.isArray(input.questions) ? input.questions : [];
      const questions: AskQuestion[] = qs.map((q) => {
        const o = rec(q) ?? {};
        return {
          question: str(o.question) ?? "",
          ...(str(o.header) ? { header: str(o.header) } : {}),
          multiSelect: o.multiSelect === true,
          options: (Array.isArray(o.options) ? o.options : []).map((x) => {
            const opt = rec(x) ?? {};
            return { label: str(opt.label) ?? "", ...(str(opt.description) ? { description: str(opt.description) } : {}), ...(str(opt.preview) ? { preview: str(opt.preview) } : {}) };
          }),
        };
      });
      info.questions = questions.map((q) => q.question);
      hostCards.set(cardId, info);
      registerScrapedAskQuestions({ taskId: this.taskId, runId: run.runId, questions, fingerprint: `host:${this.hostId}:${r.req}`, hostCard: { id: cardId } });
      return;
    }
    let paneText: string;
    let choices: TmuxPromptChoice[];
    if (r.kind === "permission") {
      const suggestions = Array.isArray(payload.suggestions) ? payload.suggestions : [];
      paneText = permissionText(payload);
      choices = [{ key: "1", label: CLAUDE_CARD_LABELS.yes }];
      keys["1"] = { decision: "allow" };
      if (suggestions.length > 0) {
        choices.push({ key: "2", label: `Yes, and don't ask again for ${str(payload.displayName) ?? str(payload.toolName) ?? "this"}` });
        keys["2"] = { decision: "allow", always: true };
      }
      const noKey = String(choices.length + 1);
      choices.push({ key: noKey, label: CLAUDE_CARD_LABELS.no });
      keys[noKey] = { decision: "deny", message: CLAUDE_REJECT_MESSAGE };
    } else if (r.kind === "plan") {
      const input = rec(payload.input) ?? {};
      paneText = `${str(input.plan) ?? "Claude has a plan"}\n\n${CLAUDE_CARD_LABELS.planAuto}\n${CLAUDE_CARD_LABELS.planManual}`;
      choices = [
        { key: "1", label: CLAUDE_CARD_LABELS.planAuto },
        { key: "2", label: CLAUDE_CARD_LABELS.planManual },
        { key: "3", label: CLAUDE_CARD_LABELS.planRevise },
      ];
      keys["1"] = { decision: "approve", mode: "auto" };
      keys["2"] = { decision: "approve", mode: "default" };
      keys["3"] = { decision: "deny", message: CLAUDE_REJECT_MESSAGE };
    } else {
      paneText = str(payload.message) ?? "An MCP server asks for input";
      choices = [
        { key: "1", label: CLAUDE_CARD_LABELS.yes },
        { key: "2", label: CLAUDE_CARD_LABELS.no },
      ];
      keys["1"] = { action: "accept" };
      keys["2"] = { action: "decline" };
    }
    hostCards.set(cardId, info);
    registerTmuxPrompt({ taskId: this.taskId, runId: run.runId, paneText, choices, fingerprint: `host:${this.hostId}:${r.req}`, hostCard: { id: cardId } });
  }

  /** The host answered or withdrew the request: the card goes. */
  private withdrawCard(req: string): void {
    const cardId = hostCardId(this.hostId, req);
    const info = hostCards.get(cardId);
    if (!info) return;
    hostCards.delete(cardId);
    if (info.kind === "question") resolveScrapedAskQuestions(cardId);
    else if (findTmuxPromptById(cardId)) answerTmuxPrompt(cardId, { key: "__external__" });
  }

  // -- the end of a turn (§3.4) ---------------------------------------------------------------------------------------

  private async onTurn(r: Extract<HostRecord, { k: "turn" }>): Promise<void> {
    const replay = this.isReplay(r);
    const drain = async (): Promise<void> => {
      if (replay) await drainUntil(this.tailer, r.at).catch(() => undefined);
      else await drainForTurnEnd(this.tailer).catch(() => undefined);
    };
    // 1. The run this turn belongs to: by the ids it read.
    const rows = (await Promise.all(r.uuids.map((u) => queuedInputs.get(u).catch(() => null)))).filter((x) => x !== null && x !== undefined);
    let run = this.runs.find((x) => !x.settled && r.uuids.some((u) => x.msgIds.has(u)));
    if (!run && rows.length > 0) {
      // Ours, but no open run carries it: a run that already settled (a replay of an old turn), or a message another run echoed.
      const echoed = rows.map((x) => x.echoedRunId).find((id) => id !== null);
      run = echoed ? this.runs.find((x) => !x.settled && x.runId === echoed) : undefined;
      if (!run) return;
    }
    if (!run) {
      // A turn with none of our ids (a finished background task, a wake-up) settles the continuation run the
      // transcript opened: reading its lines is what opens it.
      await drain();
      run = this.runs.find((x) => !x.settled && x.continuation);
      if (!run) return;
    } else {
      await drain();
    }
    // 2. A message folded into the run that Claude has not read keeps the run open (rule 4): it starts its own turn.
    for (const m of run.msgIds) {
      if (r.uuids.includes(m)) continue;
      if (!(await hasRead(this.tailer, m).catch(() => false))) {
        for (const u of r.uuids) await markDelivered(u, run.runId).catch(() => undefined);
        return;
      }
    }
    for (const m of new Set([...r.uuids, ...run.msgIds])) await markDelivered(m, run.runId).catch(() => undefined);
    if (run.stopRequested) {
      await this.finishStopped(run);
      return;
    }
    if (!r.ok) {
      const text = r.error ?? "the turn failed";
      run.onChunk("status", `${CLAUDE_API_ERROR_STATUS_PREFIX}${text}`);
      await this.settleRun(run, 1);
      return;
    }
    run.onChunk("status", "turn complete", `sdkturn:${this.hostId}:${r.seq}`);
    await this.settleRun(run, 0);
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
    run.resolve(code);
    await this.maybeCleanup();
  }

  private async failRun(run: RunEntry, message: string): Promise<void> {
    if (run.settled) return;
    run.onChunk("stderr", message);
    run.onChunk("status", `${SESSION_DIED_STATUS_PREFIX}${message} — task blocked`);
    const ids = [...run.msgIds];
    await this.settleRun(run, 1);
    await this.settleMessages(run.runId, ids);
  }

  /**
   * A run ended without a `turn` for its messages: what Claude read is delivered (the transcript decides, P10); what it did
   * not read goes to the tray with the rest (the host can read nothing more).
   */
  private async settleMessages(runId: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      if (await hasRead(this.tailer, id).catch(() => false)) await markDelivered(id, runId).catch(() => undefined);
    }
    await moveToTray(this.taskId, { hostMayRead: false }).catch((e: unknown) => console.warn(`[claude-sdk-driver] moving unread messages to the tray failed:`, e));
  }

  private removeRun(run: RunEntry): void {
    clearContinuationWatchdog(this.tailer);
    const at = this.tailer.turnQueue.indexOf(run.slot as TurnSlot);
    if (at >= 0) this.tailer.turnQueue.splice(at, 1);
    run.slot = null;
    const i = this.runs.indexOf(run);
    if (i >= 0) this.runs.splice(i, 1);
  }

  // -- the end of the agent ---------------------------------------------------------------------------------------------

  private async onExit(r: Extract<HostRecord, { k: "exit" }>): Promise<void> {
    this.sawEnd = true;
    this.markEnded();
    const detail = [r.error, ...(r.stderr ?? []).slice(-6)].filter(Boolean).join("\n");
    for (const run of [...this.runs]) {
      if (run.stopRequested) {
        await this.finishStopped(run);
        continue;
      }
      if (await this.resendIfUnread(run)) continue;
      const reason = `the agent ended before its turn did${r.code !== null ? ` (exit ${r.code})` : r.signal ? ` (${r.signal})` : ""}${detail ? `: ${detail}` : ""}`;
      await this.failRun(run, reason);
    }
    await this.afterEnd();
  }

  private async onFail(r: Extract<HostRecord, { k: "fail" }>): Promise<void> {
    this.sawEnd = true;
    this.markEnded();
    const detail = [r.message, ...(r.stderr ?? []).slice(-6)].filter(Boolean).join("\n");
    for (const run of [...this.runs]) {
      if (run.stopRequested) {
        await this.finishStopped(run);
        continue;
      }
      await this.failRun(run, `the agent did not start: ${detail}`);
    }
    await this.afterEnd();
  }

  /**
   * Rule 7 (§3.4): an exit with no `turn` is a failure, whatever the exit code, unless Claude never read the run's
   * message: then the same run starts again through a new host with the same message id. Not for a replay's first
   * run beyond the first attempt: the orchestrator counts `attempts` (row 8).
   */
  private async resendIfUnread(run: RunEntry): Promise<boolean> {
    const first = [...run.msgIds][0];
    if (!first || run.continuation) return false;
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

  /** The registry says the host is dead and every record its log holds was delivered. */
  private async onGone(): Promise<void> {
    if (this.disposed) return;
    const hadEnd = this.sawEnd;
    this.markEnded();
    this.finishReplay();
    if (!hadEnd && this.runs.length > 0) {
      // No `exit` record: the host was killed. Its agent may have outlived it (§3.5): end what is left.
      await endHostLeftovers(dataDir, this.hostId).catch(() => undefined);
      for (const run of [...this.runs]) {
        if (run.stopRequested) {
          await this.finishStopped(run);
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
  }

  private markEnded(): void {
    if (this.ended) return;
    this.ended = true;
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
  }

  /** A run Stop ended: cancelled; what Claude had not read goes to the tray (P19). */
  private async finishStopped(run: RunEntry): Promise<void> {
    if (run.settled) return;
    const ids = [...run.msgIds];
    await this.settleRun(run, 130);
    await this.settleMessages(run.runId, ids);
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
  disposeWithoutStopping(): void {
    this.disposed = true;
    for (const u of this.unsubscribers) u();
    this.unsubscribers = [];
    this.client.close();
    if (this.fileWait) clearTimeout(this.fileWait);
    // The tailer's slots are dropped without settling anything: the runs belong to the next process.
    this.tailer.turnQueue.splice(0);
    disposeTailerState(this.tailer, false);
    for (const [id, info] of [...hostCards]) {
      if (info.session !== this) continue;
      hostCards.delete(id);
      if (info.kind === "question") resolveScrapedAskQuestions(id);
      else if (findTmuxPromptById(id)) answerTmuxPrompt(id, { key: "__external__" });
    }
    if (sessions.get(this.taskId) === this) sessions.delete(this.taskId);
  }

  /** Whether the host can take a message now: a live connection to a host that has not ended. */
  get usable(): boolean {
    return !this.ended && !this.disposed;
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

/** The launch of a host for one run: the options the SDK mode takes, from what the spawn path built. */
function launchOptions(a: SdkSpawnArgs): LaunchHostOptions {
  const claude = buildClaudeLaunch({
    mode: a.mode,
    model: a.model,
    effort: a.effort,
    session: a.session,
    extraDirectories: a.extraDirectories,
    pipelineMcp: a.pipelineMcp ?? null,
    fast: a.fast,
    claudeArgs: process.env.AGETOR_CLAUDE_ARGS ?? null,
    configDir: a.envConfigDir,
    claudeBin: a.claudeBin,
    claudeVersion: a.claudeVersion ?? null,
  });
  return {
    dataDir,
    mode: "claude-sdk",
    taskId: a.taskId,
    runId: a.runId,
    argv: [a.claudeBin],
    cwd: a.cwd,
    env: a.env,
    first: { msg: a.messageId, text: a.prompt },
    driver: { v: 1, kind: "claude-sdk" },
    claude,
    idleMs: claudeLimits.idleMs,
    ...(testHostEnv ? { hostEnv: testHostEnv } : {}),
  };
}

/**
 * Start a host for a run and return the run's handle (`spawnAgent`'s claude branch, when the switch is on). The
 * message must already be saved (`queued_inputs`, P20): its id is the SDK message `uuid`. Nothing is read from the
 * host until `begin()`.
 */
export async function spawnClaudeSdk(a: SdkSpawnArgs): Promise<SdkAgent> {
  const launched = await launchHost(launchOptions(a));
  if (launched.outcome === "failed") {
    await cleanupHostFiles(dataDir, launched.id, { allRunsSettled: true }).catch(() => undefined);
    throw new Error(launched.message);
  }
  await runs.setHostId(a.runId, launched.id);
  const session = new SdkSession({
    taskId: a.taskId,
    hostId: launched.id,
    cwd: a.cwd,
    sessionId: a.session.id,
    readConfigDir: a.readConfigDir,
    onSessionId: a.onSessionId,
    replay: false,
    parkAtEnd: a.session.resume,
    seen: await seenFor(a.taskId),
  });
  sessions.get(a.taskId)?.disposeWithoutStopping();
  sessions.set(a.taskId, session);
  const { agent } = session.addRun({ runId: a.runId, onChunk: a.onChunk, msgId: a.messageId });
  if (launched.outcome === "unknown") a.onChunk("status", "the agent host is still starting — reconnecting");
  return agent;
}

// -- more runs on a live host ------------------------------------------------------------------------------------------

/** The task's live session, if its host can take a message. */
export function liveSdkSession(taskId: string): SdkSession | null {
  const s = sessions.get(taskId);
  return s && s.usable ? s : null;
}

/** The task's open run, if a live host serves one: where a message folds. */
export function openSdkRunOf(taskId: string): string | null {
  return liveSdkSession(taskId)?.currentRun()?.runId ?? null;
}

/** Fold a message into the run that is working: the host passes it to Claude, which reads it at its next step (F5). */
export async function foldIntoSdkRun(taskId: string, a: { msg: string; text: string; images?: string[] }): Promise<{ runId: string } | null> {
  const s = liveSdkSession(taskId);
  const run = s?.currentRun();
  if (!s || !run) return null;
  run.msgIds.add(a.msg);
  try {
    await s.sendPrompt({ msg: a.msg, text: a.text, images: a.images });
  } catch (e) {
    run.msgIds.delete(a.msg);
    throw e;
  }
  return { runId: run.runId };
}

/**
 * A new run on the host that is already serving the task (idle between turns): the run's handle, and `deliver`, which
 * sends the message once the caller has registered the run. Null when no usable host is there, or it is busy.
 */
export function startRunOnLiveHost(
  taskId: string,
  a: { runId: string; msg: string; text: string; onChunk: ChunkHandler; images?: string[] },
): { agent: SdkAgent; hostId: string; deliver: () => Promise<void> } | null {
  const s = liveSdkSession(taskId);
  if (!s || s.currentRun()) return null;
  const { agent, entry } = s.addRun({ runId: a.runId, onChunk: a.onChunk, msgId: a.msg });
  return {
    agent,
    hostId: s.hostId,
    deliver: async () => {
      try {
        await s.sendPrompt({ msg: a.msg, text: a.text, images: a.images });
      } catch (e) {
        entry.msgIds.delete(a.msg);
        throw e;
      }
    },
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
  /** Every message of the run (its first and the ones folded into it). */
  msgIds: readonly string[];
  /** The host is dead and replay found no end for the run: §3.3 row 8. */
  onOrphan: () => void;
}

export type SdkAttachResult =
  | { kind: "attached"; agent: SdkAgent; liveness: HostLiveness }
  /** The host is dead and its log has no start for the message: §3.3 row 6. */
  | { kind: "never-started"; liveness: HostLiveness };

/**
 * Connect to a host that served a `running` run and replay its log from record 1: rows 4, 5, 7 and 8 of §3.3.
 * The run is the caller's to register in `active` before `begin()` (so a settle finds it).
 */
export async function attachSdkRun(a: SdkAttachArgs): Promise<SdkAttachResult> {
  const liveness = await hostLiveness(dataDir, a.hostId);
  if (liveness.kind === "dead" && !hostStarted(a.hostId)) return { kind: "never-started", liveness };
  let session = sessions.get(a.taskId);
  if (!session || session.hostId !== a.hostId) {
    session?.disposeWithoutStopping();
    session = new SdkSession({
      taskId: a.taskId,
      hostId: a.hostId,
      cwd: a.cwd,
      sessionId: a.sessionId,
      readConfigDir: a.readConfigDir,
      onSessionId: a.onSessionId,
      replay: true,
      parkAtEnd: false,
      seen: await seenFor(a.taskId),
    });
    sessions.set(a.taskId, session);
  }
  const { agent } = session.addRun({ runId: a.runId, onChunk: a.onChunk, msgId: null, msgIds: a.msgIds, bootReplay: true, onOrphan: a.onOrphan });
  if (liveness.kind === "unknown") a.onChunk("status", "reconnecting to the agent host");
  return { kind: "attached", agent, liveness };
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
  const liveness = await hostLiveness(dataDir, a.hostId);
  let session = sessions.get(a.taskId);
  if (!session || session.hostId !== a.hostId) {
    session?.disposeWithoutStopping();
    session = new SdkSession({
      taskId: a.taskId,
      hostId: a.hostId,
      cwd: a.cwd,
      sessionId: a.sessionId,
      readConfigDir: a.readConfigDir,
      replay: true,
      parkAtEnd: false,
      seen: await seenFor(a.taskId),
    });
    sessions.set(a.taskId, session);
  }
  const s = session;
  return { begin: () => s.begin(), liveness };
}

/** Whether a host of this task is known to this process (the session map). */
export function hasSdkSession(taskId: string): boolean {
  return sessions.has(taskId);
}

/** The host serving a task's current session, if this process holds one. */
export function sdkHostIdOfTask(taskId: string): string | null {
  return sessions.get(taskId)?.hostId ?? null;
}

/** Whether the host's log shows the agent was ever started (`launched`). */
function hostStarted(hostId: string): boolean {
  return readAgentProcId(dataDir, hostId) !== null;
}

/** The ids of the hosts in `<dataDir>/hosts` of a task, from their state files. */
export async function sdkHostsOfTask(taskId: string): Promise<string[]> {
  return (await findHostsOfTask(dataDir, taskId)).owned;
}

// -- stop, delete, archive (§7.2) -------------------------------------------------------------------------------------

/**
 * P18: delete a host's files once its process is gone. `cleanupHostFiles` refuses while the host is alive (a host
 * that has just written `exit` is, for a moment), so this asks again until the host is gone or `waitMs` is over.
 */
export async function cleanupHostFilesWhenDead(hostId: string, opts: { withTask: boolean; waitMs: number }): Promise<boolean> {
  const end = Date.now() + opts.waitMs;
  for (;;) {
    const r = await cleanupHostFiles(dataDir, hostId, { allRunsSettled: true, withTask: opts.withTask }).catch(() => null);
    if (r?.kind === "deleted") return true;
    if (r === null || r.reason === "runs-open" || Date.now() >= end) return false;
    await new Promise((res) => setTimeout(res, 100));
  }
}

/**
 * End every host of a task and confirm it (5 s, then by force) before the caller removes the worktree; delete the
 * files with the task. Used by delete and archive; Stop uses `SpawnedAgent.kill`.
 */
export async function stopSdkTask(taskId: string, opts: { withTask: boolean }): Promise<void> {
  const s = sessions.get(taskId);
  if (s) {
    await s.stopAndConfirm();
    s.disposeWithoutStopping();
  }
  for (const id of await sdkHostsOfTask(taskId).catch(() => [] as string[])) {
    const res = await stopHost(dataDir, id, { force: false, exitWaitMs: 5000 }).catch(() => null);
    if (res && (res.kind === "still-running" || res.kind === "starting")) await stopHost(dataDir, id, { force: true }).catch(() => undefined);
    await endHostLeftovers(dataDir, id).catch(() => undefined);
    await cleanupHostFilesWhenDead(id, { withTask: opts.withTask, waitMs: 5000 });
  }
  // A host this session knew whose state file is already gone (it exited and was cleaned): nothing more to end.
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
  if (!info || info.kind === "question") return null;
  let value: ClaudeAnswer | undefined;
  if (a.reject) value = info.kind === "elicitation" ? { action: "cancel" } : { decision: "deny", message: CLAUDE_REJECT_MESSAGE };
  else if (a.key !== undefined) value = info.keys[a.key];
  if (!value) return { ok: false, status: 400, error: "that is not one of the card's choices" };
  return sendAnswer(info, value);
}

/** An `ask_questions` card's answer: the picks and the notes (F7). */
export async function answerHostQuestions(cardId: string, body: { answers?: AskQuestionsAnswer["answers"]; skip?: boolean }): Promise<HostAnswerResult | null> {
  const info = hostCards.get(cardId);
  if (!info || info.kind !== "question") return null;
  if (body.skip === true) return sendAnswer(info, { decision: "deny", message: CLAUDE_REJECT_MESSAGE });
  const questions = info.questions ?? [];
  const answers: Record<string, string> = {};
  const annotations: Record<string, { notes?: string }> = {};
  const given = body.answers ?? [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!;
    const a = given[i];
    if (!a) return { ok: false, status: 400, error: "answers required" };
    const picked = a.selected.join(", ");
    const custom = a.custom?.trim();
    if (!picked && !custom) return { ok: false, status: 400, error: "answers required" };
    answers[q] = picked || (custom as string);
    if (picked && custom) annotations[q] = { notes: custom };
  }
  return sendAnswer(info, { answers, ...(Object.keys(annotations).length > 0 ? { annotations } : {}) });
}

/** The ask cards a task has now (a restart re-creates them from the log; this is for a test). */
export function hostCardIdsOfTask(taskId: string): string[] {
  return [...hostCards.values()].filter((c) => c.taskId === taskId).map((c) => c.cardId).concat(activeAskQuestionsForTask(taskId).filter((q) => q.source === "claude-host").map((q) => q.id));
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
