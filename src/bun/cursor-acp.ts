/**
 * Cursor via `cursor-agent acp`: one `cursor-agent acp` child per turn, NDJSON
 * JSON-RPC on stdio. `cursor/ask_question` blocks on the same ask card Claude
 * uses. The child is reached through an `AcpTransport` (`acp-host-transport.ts`):
 * by default a direct `coreSpawn` child that dies with the core, or an agent host
 * that keeps it running while the core is away. With a host, a restarted core
 * replays the host log through THIS code (docs/architecture/harness-cursor.md,
 * docs/plans/agent-host-claude-sdk.md §3.1, T40).
 *
 * The in-process answer is flat (`CursorAskAnswer`). The RPC result is
 * nested (`{ outcome: { outcome, answers? } }`), which is what this CLI
 * build's ask handler reads.
 *
 * Plan and ask (no `--force`) ask `session/request_permission` before shell,
 * read, edit, delete, and MCP. This build treats JSON-RPC `-32601` as a
 * denial, so those requests are answered `allow-once` — the same unprompted
 * allow print mode already used. A killed turn answers `cancelled`. Over a host
 * the host answers them by its launch policy (`CURSOR_HOST_ACP_POLICY`, P7), so
 * a turn goes on with no core connected, and the driver stays out of it.
 *
 * `tool_call_update` carries the grown `rawInput` and, on `completed` /
 * `failed`, `rawOutput` / `content`. The started `tool_use` row is rewritten
 * in place (a second insert would move `detectCursorPlan` off the plan). The
 * rewrite goes through the run's emit queue, behind the insert it rewrites, and
 * while a replay runs it waits for the end of the replay. Ask and plan calls
 * keep a pinned shape. A later update of the same kind replaces that pin only
 * when its payload is longer: Cursor streams `rawInput` through
 * `refreshToolCall` before the body is complete, and the completed update does
 * not resend it. A shorter or equal replay must not clobber a fuller payload.
 *
 * `session/load` replays the prior transcript as `session/update`s before
 * its result, and `session/new` can emit updates during the handshake.
 * Those lines are dropped until that result line is seen. The gate opens
 * on the result line itself, so a later line in the same stdout chunk is
 * this turn's own update.
 *
 * Request order is versioned: `CURSOR_HANDSHAKE_ORDERS` holds the order of every driver version, `driverVersion` (the run's
 * frozen one) picks it, and a change of order is a new version with a new entry, so a run frozen under an older
 * version is replayed in the order its log holds (§3.1 rule 5).
 *
 * Determinism under replay: every row's id is a function of the run and of the
 * host log record it came from (`cursor-events.ts`), never of a counter shared
 * with another run, a clock or a random number, so replaying the whole log, or
 * a prefix and then the rest, gives the rows a live run gives. A message that
 * is still half received when the core lets go of the transport is dropped, not
 * flushed under its final id: `INSERT OR IGNORE` would keep the cut-off row (F37).
 */
import { CURSOR_ASK_RESUME } from "../shared/cursor-ask-verdict.ts";
import { httpMcpCapable, mcpSecrets, type AcpMcpServerHttp } from "./acp-mcp.ts";
import type { ChunkHandler, SpawnedAgent } from "./agent-types.ts";
import {
  createAcpHostTransport,
  createDirectAcpTransport,
  readFirstPromptMsg,
  type AcpHostLaunchOptions,
  type AcpHostTransport,
  type AcpFrozenDriver,
  type AcpLineMeta,
  type AcpLogOnlyFallback,
  type AcpTransport,
} from "./acp-host-transport.ts";
import {
  CursorRowIds,
  acpAskToolData,
  acpChunkText,
  acpGenericToolData,
  acpPlanToolData,
  acpToolResultData,
  acpUsageStatusData,
  cursorToolLineUuid,
} from "./cursor-events.ts";
import { listOpenCursorAsks, queuedInputs, runs } from "./db-async.ts";
import { forgetTodoRows } from "./todo-rows-cache.ts";
import type { AcpAutoReply } from "./host/protocol.ts";
import { readHostState } from "./host/registry.ts";
import {
  cancelPendingForTask,
  registerCursorAskQuestions,
  answerFxPermission,
  registerFxPermission,
  retargetLiveCursorAsksForRun,
  type CursorAskAnswer,
  type CursorAskQuestionInput,
  type FxPermissionOption,
  type FxPermissionToolCall,
  type PermissionPolicy,
  type RegisterCursorAskArgs,
} from "./interactions.ts";
import { appendAndEmit } from "./run-emit-queue.ts";

/** Prompt marker the fake driver blocks on. `:2` registers two cards. */
export const FAKE_CURSOR_ASK_PROMPT_MARKER = "__agetor_fake_cursor_ask__";

const RPC_HANDSHAKE_TIMEOUT_MS = 15_000;

/** Attempts to write a `cursor/ask_question` result after the card was
 *  registered. Counted before the write so a throw on a dead stdin still
 *  counts. A settle that only retargets the card must not increase this. */
let askResultWrites = 0;

export function cursorAskResultWriteCount(): number {
  return askResultWrites;
}

/** The ask card of a `cursor/ask_question` request, with the id every replay of the request derives again. */
export function cursorCardId(runId: string, rpcId: number | string): string {
  return `cursor-ask:${runId}:${typeof rpcId}:${rpcId}`;
}

/** Registers the card of one ask request. `cardId` is stable across replays (T60 wires it into `interactions.ts`,
 *  which today picks a random id and dedupes by task and tool call id). */
export type CursorRegisterAsk = (args: RegisterCursorAskArgs & { cardId: string }) => {
  answer: Promise<CursorAskAnswer>;
};

const defaultRegisterAsk: CursorRegisterAsk = ({ cardId: _cardId, ...args }) => registerCursorAskQuestions(args);

export interface CursorAcpLaunch {
  taskId: string;
  runId: string;
  /** The agent's command line and environment. Used by the default (direct) transport; a host launch has them already. */
  argv?: string[];
  env?: Record<string, string>;
  cwd: string;
  promptText: string;
  /** `"plan"` and `"ask"` send `session/set_mode`. `"auto"` does not — `--force` is argv. */
  mode: string | null;
  /** The same model string `cursorModelArg` builds. Empty skips `session/set_config_option`. */
  model: string;
  resumeSessionId?: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  /** How the child is reached. Default: today's direct `coreSpawn` child. */
  transport?: AcpTransport;
  /** The tools of a project's orchestrator. */
  mcpServers?: AcpMcpServerHttp[];
  /** Answers a permission request in place of the usual yes to all. What it leaves to the user is asked on a card. */
  decidePermission?: PermissionPolicy;
  /** Default: `registerCursorAskQuestions` (the card id is chosen there). */
  registerAsk?: CursorRegisterAsk;
  /** The driver version the run was frozen with: it picks the request order (`CURSOR_HANDSHAKE_ORDERS`), so a run
   *  started under an older order is replayed in that order (§3.1 rule 5). Default: this code's own version. */
  driverVersion?: number;
  /** The request order of each driver version. Tests give another table; production uses `CURSOR_HANDSHAKE_ORDERS`. */
  handshakeOrders?: CursorHandshakeOrders;
  /** Which launch of the run's message this host is (1 for the first; a restart is 2): in every row id of a host above the first, so its
   *  records, which number from 1 again, do not collide with the first host's rows. Default 1 (an earlier build's ids). */
  hostOrdinal?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** A JSON-RPC error reply, with the log record it came from (the ids of the rows it causes depend on it). */
class RpcError extends Error {
  constructor(message: string, readonly seq: number) {
    super(message);
    this.name = "RpcError";
  }
}

/** Thrown into the handshake's awaits when the driver stops following it (log-only, detached, settled). */
class HandshakeAbandoned extends Error {
  constructor() {
    super("cursor acp: the handshake was abandoned");
    this.name = "HandshakeAbandoned";
  }
}

/**
 * `session/request_permission` result. `allow-once` is the option id this
 * CLI's decision provider treats as approved. Anything else, including
 * `-32601`, is a denial.
 */
export function cursorPermissionRpcResult(cancelled: boolean): Record<string, unknown> {
  if (cancelled) return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: "allow-once" } };
}

/** Nested ACP result. A flat `{ outcome: "answered" }` is treated as cancelled by the CLI. */
export function cursorAskRpcResult(answer: CursorAskAnswer): Record<string, unknown> {
  if (answer.outcome === "answered") {
    return {
      outcome: {
        outcome: "answered",
        answers: answer.answers.map((a) => ({
          questionId: a.questionId,
          selectedOptionIds: a.selectedOptionIds,
        })),
      },
    };
  }
  if (answer.outcome === "skipped") {
    // `reason` is present only when the user typed text; Cursor surfaces it as the rejection text.
    return { outcome: { outcome: "skipped", ...(answer.reason !== undefined ? { reason: answer.reason } : {}) } };
  }
  return { outcome: { outcome: "cancelled" } };
}

function questionsFromRpc(params: unknown): CursorAskQuestionInput[] {
  if (!isRecord(params) || !Array.isArray(params.questions)) return [];
  const out: CursorAskQuestionInput[] = [];
  for (const raw of params.questions) {
    if (!isRecord(raw) || typeof raw.id !== "string") continue;
    const options: Array<{ id: string; label: string }> = [];
    if (Array.isArray(raw.options)) {
      for (const opt of raw.options) {
        if (!isRecord(opt) || typeof opt.id !== "string" || typeof opt.label !== "string") continue;
        options.push({ id: opt.id, label: opt.label });
      }
    }
    out.push({
      id: raw.id,
      prompt: typeof raw.prompt === "string" ? raw.prompt : "",
      ...(typeof raw.promptMarkdown === "string" ? { promptMarkdown: raw.promptMarkdown } : {}),
      allowMultiple: raw.allowMultiple === true,
      options,
    });
  }
  return out;
}

/**
 * The assistant and thinking text of one turn. A block is saved when it is complete: at a tool call, a usage
 * update, the prompt's reply, or the end of the child. Its id names the record its first delta came from, so
 * a replay of the same log derives the same id. A block still open when the core lets go is dropped (F37).
 */
class TurnText {
  private assistant = "";
  private assistantSeq = 0;
  private thinking = "";
  private thinkingSeq = 0;

  constructor(
    private readonly ids: CursorRowIds,
    private readonly emit: ChunkHandler,
  ) {}

  assistantDelta(text: string, seq: number): void {
    if (!text) return;
    this.flushThinking();
    if (!this.assistant) this.assistantSeq = seq;
    this.assistant += text;
  }

  thinkingDelta(text: string, seq: number): void {
    if (!text) return;
    this.flushAssistant();
    if (!this.thinking) this.thinkingSeq = seq;
    this.thinking += text;
  }

  flush(): void {
    this.flushAssistant();
    this.flushThinking();
  }

  /** Forget a block that was cut off. */
  drop(): void {
    this.assistant = "";
    this.thinking = "";
  }

  private flushAssistant(): void {
    if (!this.assistant) return;
    const text = this.assistant;
    this.assistant = "";
    this.emit("assistant", text, this.ids.next("assistant", this.assistantSeq));
  }

  private flushThinking(): void {
    if (!this.thinking) return;
    const text = this.thinking;
    this.thinking = "";
    this.emit("thinking", text, this.ids.next("thinking", this.thinkingSeq));
  }
}

/**
 * Re-register every unanswered `cursor_asks` row. Does not insert a new row
 * and does not scan `run_events`. `follow-up` (the recorded verdict) delivers
 * the answer as the next user message. A run that lives on a host does not use
 * this: its open requests come back through the replay (rule 4 of §3.1).
 */
export async function rebuildOpenCursorAsks(): Promise<void> {
  const delivery = CURSOR_ASK_RESUME === "restores-request" ? "live" : "restart-followup";
  for (const row of await listOpenCursorAsks()) {
    const questions: CursorAskQuestionInput[] = [];
    for (const raw of row.payload.questions) {
      if (!isRecord(raw) || typeof raw.id !== "string") continue;
      const options: Array<{ id: string; label: string }> = [];
      if (Array.isArray(raw.options)) {
        for (const opt of raw.options) {
          if (!isRecord(opt) || typeof opt.id !== "string" || typeof opt.label !== "string") continue;
          options.push({ id: opt.id, label: opt.label });
        }
      }
      questions.push({
        id: raw.id,
        prompt: typeof raw.prompt === "string" ? raw.prompt : "",
        ...(typeof raw.promptMarkdown === "string" ? { promptMarkdown: raw.promptMarkdown } : {}),
        allowMultiple: raw.allowMultiple === true,
        options,
      });
    }
    registerCursorAskQuestions({
      taskId: row.taskId,
      runId: row.runId,
      toolCallId: row.toolCallId,
      title: row.payload.title,
      questions,
      delivery,
      ...(delivery === "restart-followup" ? { followupCause: "restart" as const } : {}),
      persist: false,
    });
  }
}

const FAKE_CARDS: Array<{
  toolCallId: string;
  title: string;
  questions: CursorAskQuestionInput[];
}> = [
  {
    toolCallId: "fake-ask-1",
    title: "Pick one",
    questions: [{
      id: "q1",
      prompt: "Which option?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  },
  {
    toolCallId: "fake-ask-2",
    title: "Pick two",
    questions: [{
      id: "q2",
      prompt: "Which other?",
      allowMultiple: false,
      options: [{ id: "c", label: "Gamma" }, { id: "d", label: "Delta" }],
    }],
  },
];

function fakeAskResultContent(answer: CursorAskAnswer): unknown {
  if (answer.outcome === "answered") return { answered: true, answers: answer.answers };
  if (answer.outcome === "skipped" && answer.reason !== undefined) return { skipped: true, reason: answer.reason };
  return answer.outcome;
}

/** Blocks until every fake card is answered, skipped, or cancelled.
 *  Each settlement writes the `tool_result` a live child would send as
 *  `tool_call_update` `completed`. `kill` records that result itself
 *  before the awaiter resolves, so this path does not write a second one. */
export function spawnFakeCursorAsk(opts: {
  taskId: string;
  runId: string;
  prompt: string;
  onChunk: ChunkHandler;
}): SpawnedAgent {
  const count = opts.prompt.includes(`${FAKE_CURSOR_ASK_PROMPT_MARKER}:2`) ? 2 : 1;
  const cards = FAKE_CARDS.slice(0, count);
  let killed = false;
  const answers = cards.map((card) => {
    opts.onChunk(
      "tool_use",
      acpAskToolData(card.toolCallId, card.title, card.questions),
      cursorToolLineUuid(opts.runId, card.toolCallId, "started"),
    );
    return registerCursorAskQuestions({
      taskId: opts.taskId,
      runId: opts.runId,
      toolCallId: card.toolCallId,
      title: card.title,
      questions: card.questions,
      delivery: "live",
    }).answer.then((answer) => {
      if (!killed) {
        opts.onChunk(
          "tool_result",
          acpToolResultData(card.toolCallId, fakeAskResultContent(answer), false),
          cursorToolLineUuid(opts.runId, card.toolCallId, "completed"),
        );
      }
      return answer;
    });
  });
  const done = Promise.all(answers).then((settled) => {
    if (killed || settled.some((a) => a.outcome === "cancelled")) return 1;
    opts.onChunk("assistant", "ok", `acp:${opts.runId}:fake-done`);
    return 0;
  });
  return {
    kill() {
      killed = true;
      cancelPendingForTask(opts.taskId, "cancelled");
    },
    done,
  };
}

/**
 * Drives one `cursor-agent acp` turn over a transport. The handshake is an `await` chain (F34): `initialize`,
 * `session/new` or `session/load`, `session/set_config_option`, `session/set_mode`, `session/prompt`, each sent
 * after the previous reply. Over a host the transport replays the log through `handleLine` and holds what this
 * code writes until the log is walked (docs/architecture/harness-cursor.md).
 */
export function spawnCursorViaAcp(opts: CursorAcpLaunch): SpawnedAgent {
  let transport: AcpTransport;
  if (opts.transport) transport = opts.transport;
  else if (opts.argv && opts.env) transport = createDirectAcpTransport({ argv: opts.argv, cwd: opts.cwd, env: opts.env, label: "cursor acp" });
  else throw new TypeError("spawnCursorViaAcp: pass a transport, or the argv and env of the direct child");
  const registerAsk = opts.registerAsk ?? defaultRegisterAsk;

  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let settled = false;
  let killed = false;
  let userCancelled = false;
  /** Cards a user cancelled that the log shows answered, and the recorded cancels that were those cards' (not a Stop). */
  let cardCancelsSeen = 0;
  let cancelsReplayed = 0;
  /** The core let go of the transport: nothing more is emitted and nothing settles. */
  let detached = false;
  /** The handshake was abandoned: lines are only mapped (§3.1 rule 5). */
  let logOnly = false;
  let askInFlight = 0;
  let sessionId: string | null = opts.resumeSessionId ?? null;
  /** False until the `session/new` or `session/load` result line is seen.
   *  History replayed before that result must not be written into this run. */
  let acceptSessionUpdates = false;
  let sessionRpcId: number | undefined;
  let promptRpcId: number | undefined;
  /** The log record the line being handled came from; ids of rows that need one without a line of their own use it. */
  let curSeq = 0;
  const emittedTools = new Set<string>();
  /** `"ask"` / `"plan"` keep the pinned tool_use and may grow it.
   *  `"generic"` may be rewritten on every larger or different payload. */
  const toolKind = new Map<string, "ask" | "plan" | "generic">();
  const toolPayload = new Map<string, string>();
  const resultEmitted = new Set<string>();
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** Rewrites of started rows waiting for the end of a replay, by line uuid (the last body wins). */
  const deferredRewrites = new Map<string, string>();
  let nextId = 1;
  const ids = new CursorRowIds(opts.runId, opts.hostOrdinal);
  const text = new TurnText(ids, opts.onChunk);

  function writeMsg(msg: unknown): void {
    transport.writeLine(JSON.stringify(msg));
  }

  /** The running handshake-step timers, so an abandoned handshake leaves none behind. */
  const stepTimers = new Set<ReturnType<typeof setTimeout>>();

  function abandonHandshake(): void {
    for (const t of stepTimers) clearTimeout(t);
    stepTimers.clear();
    const err = new HandshakeAbandoned();
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  }

  /** Permission cards that wait for the user. */
  const permissionCards = new Set<string>();

  function settle(code: number): void {
    if (settled || detached) return;
    settled = true;
    text.flush();
    // The child can no longer read a live RPC result. Leave the row open
    // and point this run's card at the follow-up, with cause `child-exit`,
    // so a later submit is a user message rather than an answer reported
    // against a dead stdin. The boot rebuild uses cause `restart` instead.
    try {
      retargetLiveCursorAsksForRun(opts.runId);
    } catch {
      /* the card registry must not keep a dead turn alive */
    }
    // Nobody is left to allow anything to.
    for (const id of permissionCards) answerFxPermission(id, { cancelled: true });
    abandonHandshake();
    resolveDone(code);
    try {
      transport.kill();
    } catch {
      /* already gone */
    }
  }

  function fail(message: string, seq: number = curSeq): void {
    if (!settled && !detached) {
      try {
        opts.onChunk("status", message, ids.next("status", seq));
      } catch {
        /* a chunk handler must not keep the turn alive */
      }
      try {
        opts.onChunk("stderr", message, ids.next("stderr", seq));
      } catch {
        /* same */
      }
    }
    settle(1);
  }

  function sendRpc(method: string, params: unknown): Promise<unknown> {
    const id = nextId++;
    if (method === "session/new" || method === "session/load") sessionRpcId = id;
    if (method === "session/prompt") promptRpcId = id;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        writeMsg({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** A handshake step that fails after `RPC_HANDSHAKE_TIMEOUT_MS`. The clock starts when sending is on: it is
   *  off while a replay runs, since the reply may be many records away. */
  function step<T>(p: Promise<T>, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let over = false;
      transport.onLive(() => {
        if (over) return;
        timer = setTimeout(() => reject(new Error(`cursor acp: ${label} timed out after ${RPC_HANDSHAKE_TIMEOUT_MS}ms`)), RPC_HANDSHAKE_TIMEOUT_MS);
        stepTimers.add(timer);
      });
      p.then(
        (v) => {
          over = true;
          if (timer) {
            clearTimeout(timer);
            stepTimers.delete(timer);
          }
          resolve(v);
        },
        (err) => {
          over = true;
          if (timer) {
            clearTimeout(timer);
            stepTimers.delete(timer);
          }
          reject(err);
        },
      );
    });
  }

  function rewriteNow(uuid: string, data: string): void {
    // Through the run's emit queue: the rewrite lands behind every insert already queued for the run,
    // including the one of the row it rewrites. Posted, not awaited (this path is synchronous).
    void appendAndEmit(
      opts.runId,
      async () => {
        const hit = await runs.replaceMainEventDataByLineUuid(opts.runId, uuid, data);
        // The row may be (or now be) a todo row: re-read the task's (todo-rows-cache.ts).
        if (hit) forgetTodoRows(opts.taskId);
        return hit;
      },
      () => {},
    ).catch((err: unknown) => {
      console.error("[agetor] cursor tool row rewrite failed:", err);
    });
  }

  function replaceStartedRow(uuid: string, data: string): void {
    if (transport.replaying) {
      // A replay walks rows the run already holds, from their first state to their last: apply only the last.
      deferredRewrites.set(uuid, data);
      return;
    }
    rewriteNow(uuid, data);
  }

  transport.onLive(() => {
    const all = [...deferredRewrites];
    deferredRewrites.clear();
    for (const [uuid, data] of all) rewriteNow(uuid, data);
  });

  function emitPinned(toolCallId: string, kind: "ask" | "plan", data: string): void {
    if (!toolCallId) return;
    const current = toolKind.get(toolCallId);
    const other = kind === "ask" ? "plan" : "ask";
    if (current === other) return;
    if (current === kind) {
      const prev = toolPayload.get(toolCallId);
      if (prev !== undefined && data.length <= prev.length) return;
    }
    const uuid = ids.tool(toolCallId, "started");
    // A partial tool_call can arrive before `_toolName` says this is an ask
    // or a plan, and a later partial of the same kind can carry a longer
    // body. Replace that row instead of leaving the first payload in place.
    if (emittedTools.has(toolCallId)) replaceStartedRow(uuid, data);
    emittedTools.add(toolCallId);
    toolKind.set(toolCallId, kind);
    toolPayload.set(toolCallId, data);
    opts.onChunk("tool_use", data, uuid);
  }

  function emitAsk(toolCallId: string, title: string, questions: unknown[]): void {
    emitPinned(toolCallId, "ask", acpAskToolData(toolCallId, title, questions));
  }

  function emitPlan(toolCallId: string, name: string, plan: string): void {
    emitPinned(toolCallId, "plan", acpPlanToolData(toolCallId, name, plan));
  }

  function publishGenericTool(toolCallId: string, name: string, input: unknown): void {
    if (!toolCallId || toolKind.get(toolCallId) === "ask" || toolKind.get(toolCallId) === "plan") return;
    const data = acpGenericToolData(toolCallId, name, input);
    const prev = toolPayload.get(toolCallId);
    if (prev === data) return;
    const uuid = ids.tool(toolCallId, "started");
    // Rewrite the started row. A second insert would become lastToolUseData
    // and hide a later createPlanToolCall from detectCursorPlan.
    if (prev !== undefined) replaceStartedRow(uuid, data);
    toolPayload.set(toolCallId, data);
    toolKind.set(toolCallId, "generic");
    emittedTools.add(toolCallId);
    opts.onChunk("tool_use", data, uuid);
  }

  function onToolCall(update: Record<string, unknown>): void {
    text.flush();
    const toolCallId = asString(update.toolCallId) ?? "";
    const raw = isRecord(update.rawInput) ? update.rawInput : {};
    const toolName = asString(raw._toolName);
    if (toolName === "askQuestion" || toolName === "askQuestionToolCall") {
      emitAsk(toolCallId, asString(raw.title) ?? "", Array.isArray(raw.questions) ? raw.questions : []);
      return;
    }
    if (toolName === "createPlan" || toolName === "createPlanToolCall") {
      emitPlan(toolCallId, asString(raw.name) ?? "", asString(raw.plan) ?? "");
      return;
    }
    if (toolCallId) publishGenericTool(toolCallId, toolName ?? asString(update.title) ?? "tool", raw);
  }

  function toolResultContent(update: Record<string, unknown>): unknown {
    if ("rawOutput" in update && update.rawOutput !== undefined) return update.rawOutput;
    if ("content" in update && update.content !== undefined) return update.content;
    return "";
  }

  function onToolCallUpdate(update: Record<string, unknown>): void {
    text.flush();
    const toolCallId = asString(update.toolCallId) ?? "";
    if (!toolCallId) return;
    // A revision after the result becomes a second live `tool_use` (same
    // line uuid, so the row is rewritten, but the chunk is still broadcast).
    // The rendered card is that later row, and a result-only search has no
    // `data-evid` on it. The completing update still publishes rawInput
    // first, then the result, in this same call.
    if (!resultEmitted.has(toolCallId)) {
      const raw = isRecord(update.rawInput) ? update.rawInput : undefined;
      const toolName = raw ? asString(raw._toolName) : undefined;
      if (toolName === "askQuestion" || toolName === "askQuestionToolCall") {
        emitAsk(toolCallId, asString(raw?.title) ?? "", Array.isArray(raw?.questions) ? raw.questions : []);
      } else if (toolName === "createPlan" || toolName === "createPlanToolCall") {
        emitPlan(toolCallId, asString(raw?.name) ?? "", asString(raw?.plan) ?? "");
      } else if (raw && toolKind.get(toolCallId) !== "ask" && toolKind.get(toolCallId) !== "plan") {
        publishGenericTool(toolCallId, toolName ?? asString(update.title) ?? "tool", raw);
      } else if (!emittedTools.has(toolCallId)) {
        publishGenericTool(toolCallId, asString(update.title) ?? "tool", raw ?? {});
      }
    }
    const status = asString(update.status);
    if ((status !== "completed" && status !== "failed") || resultEmitted.has(toolCallId)) return;
    resultEmitted.add(toolCallId);
    opts.onChunk(
      "tool_result",
      acpToolResultData(toolCallId, toolResultContent(update), status === "failed"),
      ids.tool(toolCallId, "completed"),
    );
  }

  function onUpdate(update: Record<string, unknown>, seq: number): void {
    const kind = asString(update.sessionUpdate);
    if (kind === "agent_message_chunk") {
      text.assistantDelta(acpChunkText(update), seq);
      return;
    }
    if (kind === "agent_thought_chunk") {
      text.thinkingDelta(acpChunkText(update), seq);
      return;
    }
    if (kind === "tool_call") {
      onToolCall(update);
      return;
    }
    if (kind === "tool_call_update") {
      onToolCallUpdate(update);
      return;
    }
    // `usage_update` is a context-window gauge, not token counts.
    if (kind === "usage_update") text.flush();
  }

  /** The reply to a `session/prompt`: the turn's text is complete, usage is saved, and (the last reply) the turn ends. */
  function onPromptReply(result: unknown, seq: number, last: boolean): void {
    if (settled || detached) return;
    text.flush();
    const usage = acpUsageStatusData(result);
    if (usage !== null) opts.onChunk("status", usage, ids.next("status", seq));
    if (!last) return;
    const stop = isRecord(result) ? asString(result.stopReason) : undefined;
    const ok = !killed && !userCancelled && (stop === "end_turn" || stop === undefined);
    settle(ok ? 0 : 1);
  }

  /**
   * Over a host the launch policy answers `session/request_permission`, and it cannot see that a user cancelled a
   * card: only the agent's own `session/cancel` turns its `cancelWhenStopped` on. So a cancelled card is also a
   * cancel to the agent; later permission requests of the turn are then answered `cancelled`, as the direct
   * driver answers them after `userCancelled`. A direct child needs no cancel: the driver answers by itself.
   */
  function cancelTurnForCard(): void {
    if (!transport.answersPermissions || killed || !sessionId) return;
    try {
      writeMsg({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    } catch {
      /* the transport is closed */
    }
  }

  /** The option the launch's policy or, where it leaves the choice to the user, their card picks. */
  async function pickedByPolicy(policy: PermissionPolicy, id: number | string, params: Record<string, unknown>): Promise<string> {
    const options = (Array.isArray(params.options) ? params.options : []).filter((o): o is FxPermissionOption => isRecord(o) && typeof o.optionId === "string");
    const toolCall = (isRecord(params.toolCall) ? params.toolCall : {}) as unknown as FxPermissionToolCall;
    const decided = policy(toolCall, options);
    let answer = decided;
    // A card needs a way to say yes.
    if (!answer && options.some((o) => o.kind?.startsWith("allow"))) {
      const cardId = cursorCardId(opts.runId, id);
      permissionCards.add(cardId);
      answer = await registerFxPermission({ taskId: opts.taskId, runId: opts.runId, cardId, harness: "cursor", mode: "ask", toolCall, options }).answer;
      permissionCards.delete(cardId);
    }
    return answer && "optionId" in answer ? answer.optionId : (options.find((o) => o.kind === "reject_once")?.optionId ?? "reject-once");
  }

  async function handleRequest(id: number | string, method: string, params: unknown, meta: AcpLineMeta): Promise<void> {
    if (method === "session/request_permission") {
      // Over a host, the host's launch policy answers (P7): a second answer would reach the agent twice.
      if (transport.answersPermissions || meta.answered !== undefined) return;
      const stopping = (): boolean => killed || userCancelled || settled;
      const picked = !stopping() && opts.decidePermission ? await pickedByPolicy(opts.decidePermission, id, isRecord(params) ? params : {}) : null;
      try {
        writeMsg({
          jsonrpc: "2.0",
          id,
          result: picked && !stopping() ? { outcome: { outcome: "selected", optionId: picked } } : cursorPermissionRpcResult(stopping()),
        });
      } catch {
        /* the child is gone */
      }
      return;
    }
    if (method !== "cursor/ask_question") {
      if (meta.answered !== undefined) return; // the log holds the answer: it is not sent again
      try {
        writeMsg({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      } catch {
        /* the child is gone */
      }
      return;
    }
    const toolCallId = isRecord(params) ? asString(params.toolCallId) ?? "" : "";
    const title = isRecord(params) ? asString(params.title) ?? "" : "";
    const questions = questionsFromRpc(params);
    if (meta.answered !== undefined) {
      // Answered while this core was away, or before an earlier replay: no card and no second answer. The row is
      // what a live run saved; the result row comes from the `tool_call_update` that follows in the log.
      if (toolCallId) emitAsk(toolCallId, title, questions);
      if (meta.answered === "cancelled") {
        userCancelled = true;
        cardCancelsSeen++;
      }
      return;
    }
    // A line already sitting in the stdout buffer is parsed after `kill()`.
    // `kill` has cancelled every card that existed at that moment; registering
    // this one would put a question back on a turn that is already stopping.
    // Answer cancelled and leave the registry alone.
    if (killed || settled) {
      try {
        writeMsg({ jsonrpc: "2.0", id, result: cursorAskRpcResult({ outcome: "cancelled" }) });
      } catch {
        /* the child is gone */
      }
      return;
    }
    if (!toolCallId) {
      try {
        writeMsg({ jsonrpc: "2.0", id, result: cursorAskRpcResult({ outcome: "cancelled" }) });
      } catch {
        /* the child is gone */
      }
      return;
    }
    emitAsk(toolCallId, title, questions);
    const registered = registerAsk({
      cardId: cursorCardId(opts.runId, id),
      taskId: opts.taskId,
      runId: opts.runId,
      toolCallId,
      title,
      questions,
      delivery: "live",
    });
    askInFlight++;
    try {
      const answer = await registered.answer;
      // settle() already retargeted this card and may have killed the child.
      // A write here would report the answer to a process that has exited.
      if (settled || detached) return;
      if (answer.outcome === "cancelled") userCancelled = true;
      try {
        askResultWrites++;
        writeMsg({ jsonrpc: "2.0", id, result: cursorAskRpcResult(answer) });
      } catch {
        /* kill already closed stdin */
      }
      if (answer.outcome === "cancelled") cancelTurnForCard();
    } finally {
      askInFlight--;
      // The reply is in the pipe. Killing in this same turn can SIGKILL the
      // child before it reads the cancelled result, so the turn ends on the
      // next tick instead — still a non-zero settle, never a success.
      if (killed) setTimeout(() => settle(1), 50);
    }
  }

  function handleLine(line: string, meta: AcpLineMeta): void {
    if (detached) return;
    curSeq = meta.seq;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) return;
      msg = parsed;
    } catch {
      return;
    }
    const id = msg.id;
    const hasOutcome = Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error");
    if (logOnly) {
      handleLogOnlyLine(msg, id, hasOutcome, meta);
      return;
    }
    const isReply = id !== undefined && pending.has(id as number) && hasOutcome;
    if (isReply) {
      const waiter = pending.get(id as number)!;
      pending.delete(id as number);
      if (msg.error) {
        const err = isRecord(msg.error) ? asString(msg.error.message) ?? "rpc error" : "rpc error";
        waiter.reject(new RpcError(err, meta.seq));
      } else {
        // Open on this line, not when the await resumes. A live update can
        // share the stdout chunk with the session result and would otherwise
        // be dropped as replay.
        if (id === sessionRpcId) acceptSessionUpdates = true;
        // The turn ends on this line, not a tick later: its rows carry this record's number.
        if (id === promptRpcId) onPromptReply(msg.result, meta.seq, true);
        waiter.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string" && id !== undefined) {
      void handleRequest(id as number | string, msg.method, msg.params, meta);
      return;
    }
    if (msg.method === "session/update" && isRecord(msg.params)) {
      if (!acceptSessionUpdates) return;
      const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
      onUpdate(update, meta.seq);
    }
  }

  /** Log-only: the handshake is not followed. Updates are mapped, open requests become cards, and the turn ends
   *  when every `session/prompt` the log holds has its reply. */
  function handleLogOnlyLine(msg: Record<string, unknown>, id: unknown, hasOutcome: boolean, meta: AcpLineMeta): void {
    if (typeof msg.method === "string" && id !== undefined) {
      void handleRequest(id as number | string, msg.method, msg.params, meta);
      return;
    }
    if (meta.sessionReply && hasOutcome && !msg.error) {
      // The history `session/load` replays comes before this reply and is not this run's: the gate opens on it.
      acceptSessionUpdates = true;
      const reported = isRecord(msg.result) ? asString(msg.result.sessionId) : undefined;
      sessionId = reported ?? sessionId;
      if (sessionId) opts.onSessionId?.(sessionId);
      return;
    }
    if (msg.method === "session/update" && isRecord(msg.params)) {
      if (!acceptSessionUpdates) return;
      const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
      onUpdate(update, meta.seq);
      return;
    }
    if (meta.promptReply && hasOutcome) {
      if (msg.error) {
        const err = isRecord(msg.error) ? asString(msg.error.message) ?? "rpc error" : "rpc error";
        fail(err, meta.seq);
        return;
      }
      onPromptReply(msg.result, meta.seq, meta.allPromptsReplied === true);
    }
  }

  const agent: SpawnedAgent = {
    kill() {
      killed = true;
      try {
        cancelPendingForTask(opts.taskId, "cancelled");
      } catch {
        /* the card registry must not keep a killed turn alive */
      }
      if (sessionId) {
        try {
          writeMsg({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
        } catch {
          /* stdin already closed */
        }
      }
      if (askInFlight === 0) settle(1);
    },
    done,
  };

  transport.onStdout(handleLine);
  transport.onStderr((line, meta) => {
    if (detached) return;
    opts.onChunk("stderr", line, ids.next("stderr", meta.seq));
  });
  transport.onStdoutEnd(() => {
    if (!settled && !detached) settle(1);
  });
  transport.onFatal((message) => fail(message));
  void transport.exited.then((code) => {
    if (!settled && !detached) settle(typeof code === "number" ? code : 1);
  });

  let mcpServers: AcpMcpServerHttp[] = [];
  const order = cursorHandshakeOrder(opts.driverVersion ?? CURSOR_ACP_DRIVER_VERSION, opts.handshakeOrders);
  void (async () => {
    try {
      for (const name of order) {
        if (name === "initialize") {
          const init = await step(
            sendRpc("initialize", {
              protocolVersion: 1,
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
              clientInfo: { name: "agetor", version: "0" },
            }),
            "initialize",
          );
          if (httpMcpCapable(init)) mcpServers = opts.mcpServers ?? [];
        } else if (name === "session") {
          const sessionMethod = opts.resumeSessionId ? "session/load" : "session/new";
          const sessionParams = opts.resumeSessionId
            ? { sessionId: opts.resumeSessionId, cwd: opts.cwd, mcpServers }
            : { cwd: opts.cwd, mcpServers };
          const sessionResult = await step(sendRpc(sessionMethod, sessionParams), sessionMethod);
          if (settled) return;
          const reported = isRecord(sessionResult) ? asString(sessionResult.sessionId) : undefined;
          sessionId = reported ?? opts.resumeSessionId ?? null;
          if (!sessionId) {
            fail("cursor acp: session response had no sessionId");
            return;
          }
          opts.onSessionId?.(sessionId);
        } else if (name === "model") {
          if (opts.model.trim().length > 0) {
            await step(
              sendRpc("session/set_config_option", { sessionId, configId: "model", value: opts.model }),
              "session/set_config_option",
            );
          }
        } else if (name === "mode" && (opts.mode === "plan" || opts.mode === "ask")) {
          await step(sendRpc("session/set_mode", { sessionId, modeId: opts.mode }), "session/set_mode");
        }
        if (settled) return;
      }

      // The reply is handled where it is read (`handleLine`): this only waits for it.
      await sendRpc("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: opts.promptText }],
      });
    } catch (err) {
      if (settled || detached || logOnly || err instanceof HandshakeAbandoned) return;
      const message = err instanceof Error ? err.message : String(err);
      fail(message, err instanceof RpcError ? err.seq : curSeq);
    }
  })();

  transport.start({
    cancel: (cancelledAnswersBefore) => {
      // A cancel the driver itself wrote when a user cancelled a question card is that, not a Stop: it is written
      // again (the log's own is matched) and the run goes on to the agent's reply, as it did when it was live. It is
      // written AFTER the cancelled answer; a Stop's is written while the card is still open, before the answer
      // `kill` draws out of it, so a cancel with no cancelled answer ahead of it in the log is the user's Stop.
      const cardOwn = cancelledAnswersBefore === undefined ? cancelsReplayed < cardCancelsSeen : cancelsReplayed < Math.min(cardCancelsSeen, cancelledAnswersBefore);
      if (cardOwn) {
        cancelsReplayed += 1;
        cancelTurnForCard();
        return;
      }
      // A recorded Stop is the user's Stop again.
      agent.kill();
    },
    logOnly: () => {
      // The session gate stays as it is: a handshake cut off before the session reply must not let the
      // history of `session/load` in as this run's rows. The reply, when the log holds it, opens it.
      logOnly = true;
      abandonHandshake();
    },
    detached: () => {
      detached = true;
      text.drop();
      abandonHandshake();
    },
  });

  return agent;
}

// -- over an agent host -----------------------------------------------------------------------------------------

/** The version of this driver's request order. Bump it when the order of `spawnCursorViaAcp`'s requests changes:
 *  a run frozen under an older version keeps that order (§3.1 rule 5). Version 1: `initialize`, `session/new` or
 *  `session/load`, `session/set_config_option` (model, when set), `session/set_mode` (plan and ask), `session/prompt`. */
export const CURSOR_ACP_DRIVER_VERSION = 1;

/** One step of the handshake before `session/prompt`: `initialize`; `session/new` or `session/load`;
 *  `session/set_config_option` (the model, when one is set); `session/set_mode` (plan and ask). */
export type CursorHandshakeStep = "initialize" | "session" | "model" | "mode";
export type CursorHandshakeOrders = Readonly<Record<number, readonly CursorHandshakeStep[]>>;

/** The request order of every driver version this code can still reproduce. A change of order is a new version with
 *  a new entry here; the entries of older versions stay, so a run frozen under one is replayed in its own order
 *  (the log holds those requests in that order, and the walk waits for each, F34). */
export const CURSOR_HANDSHAKE_ORDERS: CursorHandshakeOrders = {
  1: ["initialize", "session", "model", "mode"],
};

/** The order of `version`; a version with no entry (only the current one can lack it) gets the current order. */
export function cursorHandshakeOrder(version: number, orders: CursorHandshakeOrders = CURSOR_HANDSHAKE_ORDERS): readonly CursorHandshakeStep[] {
  const own = orders[version];
  if (own) return own;
  const current = orders[CURSOR_ACP_DRIVER_VERSION];
  if (!current) throw new RangeError(`no handshake order for the current Cursor driver version ${CURSOR_ACP_DRIVER_VERSION}`);
  return current;
}

/** What a Cursor host stores as its frozen driver options (`HostLaunch.driver`): no secrets, no environment. */
export interface CursorFrozenDriver extends AcpFrozenDriver {
  taskId: string;
  runId: string;
  cwd: string;
  mode: string | null;
  model: string;
  resumeSessionId: string | null;
  /** The host's launch ordinal (see `CursorAcpLaunch.hostOrdinal`); absent in options an earlier build froze, which read as 1. */
  hostOrdinal?: number;
}

/** P7, F35: the host answers `session/request_permission` with `allow-once` (or `cancelled` once a Stop was
 *  recorded), which is what `cursorPermissionRpcResult` answers by itself when the driver owns the child. */
export const CURSOR_HOST_ACP_POLICY: { autoReply: AcpAutoReply; redact: string[] } = {
  autoReply: { kind: "fixed-option", optionId: "allow-once", cancelWhenStopped: true },
  redact: [],
};
/** With `decidePermission` this process answers instead. */
const cursorAutoReply = (o: Pick<CursorAcpLaunch, "decidePermission">): AcpAutoReply => (o.decidePermission ? { kind: "none" } : CURSOR_HOST_ACP_POLICY.autoReply);

export function freezeCursorDriver(
  o: Pick<CursorAcpLaunch, "taskId" | "runId" | "cwd" | "mode" | "model" | "resumeSessionId" | "hostOrdinal">,
): CursorFrozenDriver {
  return {
    version: CURSOR_ACP_DRIVER_VERSION,
    taskId: o.taskId,
    runId: o.runId,
    cwd: o.cwd,
    mode: o.mode,
    model: o.model,
    resumeSessionId: o.resumeSessionId ?? null,
    ...(o.hostOrdinal !== undefined && o.hostOrdinal > 1 ? { hostOrdinal: o.hostOrdinal } : {}),
  };
}

/** The frozen options a host holds, or null when they are not ours. */
export function parseFrozenCursorDriver(v: unknown): CursorFrozenDriver | null {
  if (!isRecord(v)) return null;
  const { version, taskId, runId, cwd, mode, model, resumeSessionId, hostOrdinal } = v;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  if (typeof taskId !== "string" || typeof runId !== "string" || typeof cwd !== "string" || typeof model !== "string") return null;
  if (mode !== null && typeof mode !== "string") return null;
  if (resumeSessionId !== null && typeof resumeSessionId !== "string") return null;
  return { version, taskId, runId, cwd, mode, model, resumeSessionId, ...(typeof hostOrdinal === "number" && Number.isInteger(hostOrdinal) && hostOrdinal > 1 ? { hostOrdinal } : {}) };
}

/** What a driver on a host adds to the plain handle. */
export interface CursorHostAgent extends SpawnedAgent {
  /** Let go of the host without ending it: the driver drops what is half done and settles nothing (P3). */
  dispose(): void;
}

export interface CursorHostSeams {
  /** The text of a queued message (a first prompt that must be sent again, or a recorded steer). Default: `queued_inputs`. */
  steerText?: (msg: string) => Promise<string | null>;
  registerAsk?: CursorRegisterAsk;
  /** Replay stall limit (§3.1 rule 5); tests lower it. */
  stallMs?: number;
  /** The size of one page of the replayed history (`REPLAY_PAGE_RECORDS`, `REPLAY_PAGE_BYTES`). */
  pageRecords?: number;
  pageBytes?: number;
}

export interface CursorHostLaunch extends Omit<CursorAcpLaunch, "transport"> {
  dataDir: string;
  /** The first prompt's `queued_inputs` id; `promptText` is its text. */
  firstMsg: string;
  /** Strings the host replaces in every inbound line before it is logged (a key the agent could print). */
  redact?: string[];
  hostOptions?: AcpHostLaunchOptions["hostOptions"];
}

export type CursorHostResult =
  | {
      outcome: "ready";
      agent: CursorHostAgent;
      transport: AcpHostTransport;
      hostId: string;
      /** The host may still be starting (§3.2 "unknown"): keep the run. */
      launchPending: boolean;
    }
  /** The agent never started. */
  | { outcome: "failed"; hostId: string; message: string };

function hostAgent(agent: SpawnedAgent, transport: AcpHostTransport): CursorHostAgent {
  return Object.assign(agent, { dispose: () => transport.dispose() });
}

async function defaultSteerText(msg: string): Promise<string | null> {
  return (await queuedInputs.get(msg))?.expanded ?? null;
}

/**
 * Start a Cursor turn on a new host and drive it. T60 calls this from `spawnAgent`: the host starts the agent
 * (`acp` mode, `CURSOR_HOST_ACP_POLICY`), and this process holds the driver. Over a host nothing is lost when the
 * core goes: `reattachCursorOnHost` builds the same driver again and replays the log.
 */
export async function spawnCursorOnHost(opts: CursorHostLaunch & CursorHostSeams): Promise<CursorHostResult> {
  if (!opts.argv || !opts.env) throw new TypeError("spawnCursorOnHost: the agent's argv and env are required");
  // The message's stored launch count: 2 for the host a restart (§3.3 row 6) starts after a first one that never read the prompt.
  const hostOrdinal = opts.hostOrdinal ?? Math.max(1, (await queuedInputs.get(opts.firstMsg).catch(() => null))?.attempts ?? 1);
  const launch = { ...opts, hostOrdinal };
  const made = await createAcpHostTransport({
    dataDir: opts.dataDir,
    taskId: opts.taskId,
    runId: opts.runId,
    currentDriverVersion: CURSOR_ACP_DRIVER_VERSION,
    driver: freezeCursorDriver(launch),
    how: {
      launch: {
        argv: opts.argv,
        cwd: opts.cwd,
        env: opts.env,
        first: { msg: opts.firstMsg, text: opts.promptText },
        acp: { autoReply: cursorAutoReply(opts), redact: [...CURSOR_HOST_ACP_POLICY.redact, ...mcpSecrets(opts.mcpServers), ...(opts.redact ?? [])] },
        ...(opts.hostOptions ? { hostOptions: opts.hostOptions } : {}),
      },
    },
    steerText: opts.steerText ?? defaultSteerText,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.pageRecords !== undefined ? { pageRecords: opts.pageRecords } : {}),
    ...(opts.pageBytes !== undefined ? { pageBytes: opts.pageBytes } : {}),
  });
  if (made.outcome === "failed") return made;
  const agent = spawnCursorViaAcp({ ...launch, transport: made.transport });
  return { outcome: "ready", agent: hostAgent(agent, made.transport), transport: made.transport, hostId: made.hostId, launchPending: made.launchPending };
}

export interface CursorReattach extends CursorHostSeams, Pick<CursorAcpLaunch, "mcpServers" | "decidePermission"> {
  dataDir: string;
  hostId: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  /**
   * What a log-only follow builds its driver from when the host's own frozen options cannot be read (or the first
   * prompt's text is gone from `queued_inputs`): the run's own facts. The run is then followed from its log only (§3.1
   * rule 5): lines go through the event mapper, nothing is sent, and a working agent is never ended for it. Absent, those
   * two cases are reported as `bad-driver` / `no-first-prompt` and the caller waits.
   */
  logOnlyFallback?: AcpLogOnlyFallback<CursorFrozenDriver>;
}

export type CursorReattachResult =
  | { outcome: "ready"; agent: CursorHostAgent; transport: AcpHostTransport; frozen: CursorFrozenDriver }
  /** No usable `<id>.json`, so no frozen options: §3.3 row 10 (orphan). */
  | { outcome: "no-state"; reason: string }
  | { outcome: "bad-driver" }
  /** The first prompt's text is not in `queued_inputs`, and the log may not hold the prompt yet. */
  | { outcome: "no-first-prompt" };

/**
 * Join a running or dead Cursor host after a core restart (§3.3 rows 4 to 8): build the driver from the frozen
 * options the host holds and the first prompt, and replay the log from record 1 through it (§3.1). The result
 * reports through `agent.done` (the run's real end, from the log), `transport.restartNeeded` (§3.3 row 6: nothing
 * was sent, start the run again) and `transport.onGone` (the host died; `done` has settled only if the log held an
 * `exit`: otherwise §3.3 row 8 is T60's).
 */
export async function reattachCursorOnHost(opts: CursorReattach): Promise<CursorReattachResult> {
  let st: ReturnType<typeof readHostState>;
  try {
    st = readHostState(opts.dataDir, opts.hostId);
  } catch (e) {
    return { outcome: "no-state", reason: e instanceof Error ? e.message : String(e) }; // not a host id
  }
  if (st.kind !== "ok") return { outcome: "no-state", reason: st.kind === "missing" ? "missing" : st.reason };
  let frozen = parseFrozenCursorDriver(st.state.driver);
  if (!frozen) {
    if (!opts.logOnlyFallback) return { outcome: "bad-driver" };
    frozen = { ...opts.logOnlyFallback, version: CURSOR_ACP_DRIVER_VERSION + 1 }; // a driver this code cannot reproduce: log-only
  }
  const firstMsg = await readFirstPromptMsg(opts.dataDir, opts.hostId);
  const steerText = opts.steerText ?? defaultSteerText;
  let promptText = firstMsg === null ? null : await steerText(firstMsg);
  if (promptText === null) {
    // The log holds no prompt yet (the host is still starting): the caller asks again. A prompt whose text is gone from
    // `queued_inputs` can never be sent again, so the run is followed from its log only.
    if (firstMsg === null || !opts.logOnlyFallback) return { outcome: "no-first-prompt" };
    promptText = "";
    if (frozen.version <= CURSOR_ACP_DRIVER_VERSION) frozen = { ...frozen, version: CURSOR_ACP_DRIVER_VERSION + 1 };
  }
  const made = await createAcpHostTransport({
    dataDir: opts.dataDir,
    taskId: frozen.taskId,
    runId: frozen.runId,
    currentDriverVersion: CURSOR_ACP_DRIVER_VERSION,
    driver: frozen,
    how: { attach: { hostId: opts.hostId, acp: { autoReply: cursorAutoReply(opts) } } },
    steerText,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.pageRecords !== undefined ? { pageRecords: opts.pageRecords } : {}),
    ...(opts.pageBytes !== undefined ? { pageBytes: opts.pageBytes } : {}),
  });
  if (made.outcome === "failed") return { outcome: "no-state", reason: made.message };
  const agent = spawnCursorViaAcp({
    taskId: frozen.taskId,
    runId: frozen.runId,
    cwd: frozen.cwd,
    promptText,
    mode: frozen.mode,
    model: frozen.model,
    ...(frozen.resumeSessionId !== null ? { resumeSessionId: frozen.resumeSessionId } : {}),
    ...(frozen.hostOrdinal !== undefined ? { hostOrdinal: frozen.hostOrdinal } : {}),
    onChunk: opts.onChunk,
    ...(opts.onSessionId ? { onSessionId: opts.onSessionId } : {}),
    transport: made.transport,
    driverVersion: frozen.version,
    ...(opts.registerAsk ? { registerAsk: opts.registerAsk } : {}),
    ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
    ...(opts.decidePermission ? { decidePermission: opts.decidePermission } : {}),
  });
  return { outcome: "ready", agent: hostAgent(agent, made.transport), transport: made.transport, frozen };
}
