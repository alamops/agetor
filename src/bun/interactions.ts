import { randomUUID } from "node:crypto";
// The registry stays synchronous (the count functions below are read by db.ts's
// badge-count thunks, and `register*` / `answer*` return values callers use at
// once). Its database calls go through the async facade: writes whose order
// matters are posted in call order (the worker answers FIFO) and not awaited,
// and a failure is logged, never thrown into a registration or an answer.
import type { PhoneAnswer } from "../shared/tmux-choice-class.ts";
import { insertCursorAsk, op, resolveCursorAsk, runs, tasks } from "./db-async.ts";
import { appendAndEmit } from "./run-emit-queue.ts";
import { cursorToolLineUuid } from "./cursor-events.ts";
import { joinAnswerNote, REPLY_TEXT_MAX } from "../shared/answer-note.ts";
import { questionText } from "../shared/cursor-ask.ts";
import { noteDecorationChanged } from "./task-decoration-rev.ts";
import { redactSecrets } from "./redact-secrets.ts";
import type { RunEvent } from "../shared/types.ts";
import type {
  AntigravityAskField,
  AntigravityElicitation,
  AntigravityElicitationReply,
} from "./antigravity-acp.ts";

/**
 * In-process registry for user interactions an agent needs to drive through
 * agetor's UI: AskUserQuestion and permission, plan and MCP cards of a Claude agent host, and the
 * ACP permission and question calls of the other agents. Each is held open via a
 * Promise (or a no-op resolve, for the cards an agent host answers itself) until the user
 * answers.
 *
 * Everything here is in-memory. Pending interactions don't survive an agetor
 * restart, by design: Claude, fx, Cursor and Antigravity run on an agent host: a card of theirs dies with the core, and the
 * replay of the host's log makes it again with the same id (`fxCardId`,
 * `antigravityCardId`, the host's request id) unless the log shows it answered.
 *
 * Settlement single-source-of-truth: for the two kinds with a real awaiter
 * (`tmux_prompt`, `fx_permission`), exactly one of three paths resolves any
 * given entry — the user's answer via its HTTP route, `cancelPendingForTask`
 * (Stop / delete), or (for fx) the driver's own cancel/teardown calling
 * `answerFxPermission` directly instead of ever replying to the RPC itself.
 * Whichever gets there first deletes the map entry, so the other two become
 * no-ops (`answer*` returns `false` / the id is already gone) — no request
 * is ever answered twice.
 *
 * `tmux_prompt` is the kept NAME of the card kind (the `tmux-prompts` route and the phone protocol carry it): a card of
 * a Claude agent host with the choices its request offers (permission, plan, MCP link, sign-in).
 */

export type InteractionKind =
  | "ask_questions"   // claude built-in AskUserQuestion
  | "tmux_prompt"     // a permission, plan, MCP or sign-in card of a Claude agent host (the name is kept: phone protocol)
  | "fx_permission";  // fx ACP session/request_permission (real in-process awaiter)

/* ────────────────────────────────────────────────────────────────────────── *
 * Claude built-in AskUserQuestion.
 *
 * AskUserQuestion's tool body is "block until the human answers". The agent host
 * (`claude-sdk-driver.ts`) holds the question open and the card is registered from its request; the answer route
 * sends the host an `answer` command (`answerHostQuestions`). There is no blocking hook curl.
 * ────────────────────────────────────────────────────────────────────────── */

/** One question inside an AskUserQuestion tool call (claude code shape). */
export interface AskQuestion {
  /** Cursor `questions[].id`. Absent on Claude cards. */
  id?: string;
  question: string;
  header?: string;
  multiSelect?: boolean;
  /** `preview` is the multi-line code/text block claude attaches to an option
   *  (rendered as a side box in the TUI); it arrives with the request of an agent host. */
  options: Array<{ id?: string; label: string; description?: string; preview?: string }>;
  /** OpenCode and Antigravity form cards: whether this field accepts typed free
   *  text next to (or instead of) its options. Absent on every other source. */
  allowCustom?: boolean;
}

export interface AskQuestionsRequest {
  kind: "ask_questions";
  id: string;
  taskId: string;
  runId: string;
  /** Set when `taskId` is a hidden pipeline STEP task — that step's parent
   *  (board card) id, resolved once at registration. Rides the per-task
   *  `interaction` SSE payload and the app-level `interaction` GlobalEvent
   *  so parent-scoped consumers (toasts, TUI rows, the parent's own pending
   *  list) don't have to resolve the step row themselves. Absent for an
   *  ordinary task. */
  pipelineParentId?: string;
  questions: AskQuestion[];
  createdAt: number;
  /**
   * How the answer is delivered. `"claude-fake"` is the question of the fake Claude driver (`agents.ts`, tests and e2e only):
   * the answer route hands the answer to the fake turn that holds it. `"cursor"` is an
   * ACP `cursor/ask_question` awaiter: the answer route resolves the promise
   * instead of sending keys. `"opencode"` is an OpenCode v2 form: the answer
   * route resolves the driver's awaiter and the driver replies to the server.
   * `"antigravity"` is an `agy` ACP elicitation form: the same shape, answered
   * back to the driver's awaiter as the elicitation reply. `"claude-host"` is an
   * `AskUserQuestion` an agent host holds open (`claude-sdk-driver.ts`): the answer
   * route sends an `answer` command to the host. `"crew"` is a question of a
   * project's orchestrator (`crew/asks.ts`): no turn waits for it, it is kept
   * in the database, and its answer goes out as a message.
   */
  source?: "claude-fake" | "cursor" | "opencode" | "antigravity" | "claude-host" | "crew";
  /** Cursor tool title (`args.title`). Omitted when the call set none. */
  title?: string;
  /** Raw Cursor tool-call id. Stored for the row key; never a URL segment. */
  toolCallId?: string;
  /**
   * `"live"` while a child is blocked on the RPC. `"restart-followup"` when
   * that RPC is gone: Submit and Skip send the next user message.
   * `followupCause` says why. `"restart"` is a boot rebuild. `"child-exit"`
   * is the cursor-agent process leaving while Agetor stayed up. Absent on a
   * follow-up means restart.
   */
  delivery?: "live" | "restart-followup";
  followupCause?: "restart" | "child-exit";
  /** The request's identity (the fake driver's, or the host card's). */
  fingerprint?: string;
  /** Form cards (OpenCode, Antigravity): true when at least one field takes
   *  typed free text (each question carries its own `allowCustom`). */
  allowCustom?: boolean;
  /** OpenCode cards only: Skip may carry a reason the user types. An
   *  Antigravity card sets it `false`: an elicitation reply has no words. */
  allowReason?: boolean;
}

/** What a Cursor ask promise resolves to. The driver turns this into the
 *  nested ACP result. Labels have already been mapped to option ids. */
export type CursorAskAnswer =
  | { outcome: "answered"; answers: Array<{ questionId: string; selectedOptionIds: string[] }> }
  /** `reason` carries every answer when the user typed text (`cursorAskReply`);
   *  absent on a plain Skip. */
  | { outcome: "skipped"; reason?: string }
  | { outcome: "cancelled" };

export interface CursorAskQuestionInput {
  id: string;
  prompt?: string | null;
  promptMarkdown?: string | null;
  allowMultiple?: boolean;
  options: Array<{ id: string; label: string }>;
}

export interface AskQuestionsAnswer {
  /** One entry per question in `AskQuestionsRequest.questions`, same order.
   *  `selected` is option labels. `selectedOptionIds`, when set, picks those
   *  ids instead, which is what distinguishes two options that share a label.
   *  At least one of `selected` / `selectedOptionIds` / `custom` must be
   *  non-empty per question. */
  answers: Array<{ selected: string[]; selectedOptionIds?: string[]; custom?: string }>;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * `tmux_prompt` cards: the permission, plan, MCP link and sign-in requests of a Claude agent host (the kind keeps its
 * name; the app, the CLI, the TUI and the phone answer it through `/tmux-prompts/:id/answer`).
 * ────────────────────────────────────────────────────────────────────────── */

export interface TmuxPromptChoice {
  /** The recorded key of the choice (`"1"`, `"2"`, …): the answer route looks it up in the card's choices.
   *
   *  RESERVED: keys starting with `__` are sentinels for the resolver
   *  (`__external__` for a card the host withdrew, `__cancelled__`
   *  for run-teardown). `registerTmuxPrompt` rejects choices using a
   *  reserved key so a request can't accidentally collide. */
  key: string;
  /** Display label shown on the UI button. */
  label: string;
  /** Only in what a phone gets (`withPhoneAnswers`): what this choice does, when a phone may make it at all. */
  phoneAnswer?: PhoneAnswer;
}

export interface TmuxPromptRequest {
  kind: "tmux_prompt";
  id: string;
  taskId: string;
  runId: string;
  /** Set when `taskId` is a hidden pipeline STEP task — that step's parent
   *  (board card) id, resolved once at registration. Rides the per-task
   *  `interaction` SSE payload and the app-level `interaction` GlobalEvent
   *  so parent-scoped consumers (toasts, TUI rows, the parent's own pending
   *  list) don't have to resolve the step row themselves. Absent for an
   *  ordinary task. */
  pipelineParentId?: string;
  /** The text the card shows, as monospace: what the request asks (the tool and its input, the plan, the MCP link).
   *  Every card's text passes `redactSecrets` at registration. */
  paneText: string;
  choices: TmuxPromptChoice[];
  /** The request's identity: a card is registered once per fingerprint, and a replay of the same request is the same card. */
  fingerprint: string;
  createdAt: number;
}

export interface TmuxPromptAnswer {
  /** Must equal one of the keys advertised on the request. The route
   *  validates this before the answer reaches the host. The sentinel
   *  `"__external__"` is reserved for the withdrawal of a card by its host (the request ended on its own). */
  key: string;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * fx ACP `session/request_permission` (real in-process awaiter).
 *
 * fx speaks JSON-RPC through its agent
 * host (`fx-acp.ts`). `session/request_permission` blocks
 * fx's turn until agetor answers the RPC call, so this kind follows the
 * `tmux_prompt` structural pattern exactly: `registerFxPermission` hands the
 * driver a real Promise it awaits directly, and `answerFxPermission` resolves
 * it from whichever settlement path gets there first. See the "Settlement
 * invariant" section of `src/bun/fx-acp.ts`'s header for the single
 * authoritative statement of which path is allowed to win.
 * ────────────────────────────────────────────────────────────────────────── */

/** The ACP tool call a permission request is asking about. Mirrors
 *  ACP's `ToolCallUpdate` shape, trimmed to what the card needs to render —
 *  only `toolCallId` is guaranteed present on the wire; `title`/`kind`/
 *  `rawInput` are optional per schema and rendered generically when absent. */
export interface FxPermissionToolCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
}

/** One selectable option fx offered for a permission request. `kind` is a
 *  hint from ACP's `PermissionOptionKind` (`allow_once` | `allow_always` |
 *  `reject_once` | `reject_always`) but kept as a plain optional string —
 *  fx additionally documents session-scoped approvals ("Allow for this
 *  session") beyond the four canonical kinds, so the card renders fx's own
 *  option `name`s verbatim rather than hardcoding a fixed set. */
export interface FxPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface FxPermissionRequest {
  kind: "fx_permission";
  id: string;
  taskId: string;
  runId: string;
  /** Set when `taskId` is a hidden pipeline STEP task — that step's parent
   *  (board card) id, resolved once at registration. Rides the per-task
   *  `interaction` SSE payload and the app-level `interaction` GlobalEvent
   *  so parent-scoped consumers (toasts, TUI rows, the parent's own pending
   *  list) don't have to resolve the step row themselves. Absent for an
   *  ordinary task. */
  pipelineParentId?: string;
  createdAt: number;
  toolCall: FxPermissionToolCall;
  options: FxPermissionOption[];
  /** The agetor mode that caused this request to surface as a card in the
   *  first place — `yolo` auto-allows and never reaches this registry.
   *  Carried through so the UI can tailor copy without having to re-derive
   *  it from the task row. */
  mode: FxPermissionMode;
  /** Which harness raised the card. Absent means fx (every card that
   *  predates OpenCode). */
  /** `browser`: Agetor itself, for an agent that wants one of the user's browser profiles. */
  harness?: "fx" | "opencode" | "antigravity" | "cursor" | "rovo" | "browser";
  /** OpenCode cards only: Reject may carry a reason the user types. */
  allowReason?: boolean;
}

/** The modes a permission card can carry: fx and OpenCode use auto/ask/plan;
 *  Antigravity adds its own `askAll` and `yolo` ids
 *  (docs/architecture/harness-antigravity.md). A closed list on purpose: the
 *  Companion's JSON Schema for this request is generated from it. */
export type FxPermissionMode = "auto" | "ask" | "plan" | "askAll" | "yolo";

/** `{ optionId }` echoes the user's pick straight back to fx's
 *  `outcome: { outcome: "selected", optionId }`. `{ cancelled: true }` is the
 *  Stop/delete/driver-teardown path — mirrors `TmuxPromptAnswer`'s
 *  `"__cancelled__"` sentinel idiom, but as a real discriminant since fx's
 *  RPC reply is itself a `{outcome: "cancelled"}` shape rather than a bare
 *  key string. */
export type FxPermissionAnswer =
  | { optionId: string }
  | { cancelled: true };

export type AnyRequest =
  | AskQuestionsRequest
  | TmuxPromptRequest
  | FxPermissionRequest;

interface AskQuestionsEntry {
  req: AskQuestionsRequest;
  /** Scraper cards: no-op. Cursor cards also set `resolveCursor`. */
  resolve: (answer: AskQuestionsAnswer) => void;
  resolveCursor?: (answer: CursorAskAnswer) => void;
  cursorAnswer?: Promise<CursorAskAnswer>;
  /** OpenCode cards only. `key` is the `opencodeAskByForm` index key. */
  opencode?: {
    key: string;
    fields: OpencodeAskField[];
    resolve: (answer: OpencodeAskAnswer) => void;
    answer: Promise<OpencodeAskAnswer>;
  };
  /** Antigravity cards only. `key` is the `antigravityAskByRequest` index key. */
  antigravity?: {
    key: string;
    fields: AntigravityAskField[];
    resolve: (reply: AntigravityElicitationReply) => void;
    answer: Promise<AntigravityElicitationReply>;
  };
}
interface TmuxPromptEntry {
  req: TmuxPromptRequest;
  resolve: (answer: TmuxPromptAnswer) => void;
}
interface FxPermissionEntry {
  req: FxPermissionRequest;
  /** The promise `registerFxPermission` handed the driver (an fx or Antigravity card): a second registration of the same
   *  card id (a replay of the request) returns it. */
  answer?: Promise<FxPermissionAnswer>;
  /** For an OpenCode card this maps the fx-shaped answer onto the OpenCode
   *  one, so `cancelPendingForTask` settles both kinds through one call. */
  resolve: (answer: FxPermissionAnswer) => void;
  /** OpenCode cards only. `key` is the `opencodePermByRequest` index key. */
  opencode?: {
    key: string;
    resolve: (answer: OpencodePermissionAnswer) => void;
    answer: Promise<OpencodePermissionAnswer>;
  };
}

const askQuestions = new Map<string, AskQuestionsEntry>();
/** `taskId + toolCallId` → interaction id. A second register returns the card already here. */
const cursorAskByTool = new Map<string, string>();

function cursorAskKey(taskId: string, toolCallId: string): string {
  return `${taskId}\0${toolCallId}`;
}
const tmuxPrompts = new Map<string, TmuxPromptEntry>();
const fxPermissions = new Map<string, FxPermissionEntry>();
/** `taskId + OpenCode request id` → permission card id. A second register returns the card already here. */
const opencodePermByRequest = new Map<string, string>();
/** `taskId + OpenCode form id` → ask card id. A second register returns the card already here. */
const opencodeAskByForm = new Map<string, string>();

function opencodeKey(taskId: string, serverId: string): string {
  return `${taskId}\0${serverId}`;
}

/** `taskId + runId + elicitation request id` → ask card id. The run is part of
 *  the key because each turn is its own `agy acp` child, whose JSON-RPC ids
 *  start again at 1. */
const antigravityAskByRequest = new Map<string, string>();

/** Every removal of a permission card goes through here so the OpenCode
 *  request index never outlives its card. */
function deleteFxPermission(id: string, entry: FxPermissionEntry): void {
  fxPermissions.delete(id);
  if (entry.opencode) opencodePermByRequest.delete(entry.opencode.key);
}

/** Same for ask cards and the OpenCode and Antigravity request indexes. */
function deleteAskEntry(id: string, entry: AskQuestionsEntry): void {
  askQuestions.delete(id);
  if (entry.opencode) opencodeAskByForm.delete(entry.opencode.key);
  if (entry.antigravity) antigravityAskByRequest.delete(entry.antigravity.key);
}

/**
 * `"register"` is a new card (also raises the app-level pending alert).
 * `"update"` republishes a card the panel already has — a delivery change
 * after the child exits. It must not count as a second pending prompt.
 */
export type InteractionBroadcastReason = "register" | "update";

type BroadcastFn = (req: AnyRequest, reason?: InteractionBroadcastReason) => void;
let broadcast: BroadcastFn = () => { /* installed by the orchestrator */ };

/** Carries the bare minimum the UI needs to drop a card whose interaction
 *  has been resolved server-side (withdrawn by its host, tear-down
 *  from `cancelPendingForTask`, route-driven answer, …). The UI filters
 *  its local interactions array on `id`. */
export interface InteractionResolved {
  id: string;
  taskId: string;
  runId: string;
  kind: InteractionKind;
  /** Mirrors the request's `pipelineParentId` — see `AskQuestionsRequest`. */
  pipelineParentId?: string;
}

type ResolveBroadcastFn = (res: InteractionResolved) => void;
let broadcastResolved: ResolveBroadcastFn = () => { /* installed by the orchestrator */ };

type RunEventEmitter = (event: RunEvent) => void;
let emitRunEvent: RunEventEmitter = () => { /* installed by the orchestrator */ };

/**
 * Persist the `tool_result` that closes an `askQuestionToolCall` block.
 * The live child usually sends this as `tool_call_update` `completed`.
 * Cancel (Stop, archive, delete) and a fake answer have no such update,
 * so the block would stay forced open. A second write for the same tool
 * id is a no-op (`INSERT OR IGNORE` on `tool_call:<run>:<id>:completed`). A
 * missing run row is ignored: the card still resolves.
 */
export function recordCursorAskToolResult(args: {
  taskId: string;
  runId: string;
  toolCallId: string;
  content: unknown;
}): void {
  if (!args.toolCallId) return;
  const data = JSON.stringify({
    toolUseId: args.toolCallId,
    content: args.content,
    isError: false,
  });
  // The id the cursor driver writes for the same call's result: the second write is a no-op.
  const lineUuid = cursorToolLineUuid(args.runId, args.toolCallId, "completed");
  // Fire-and-forget by design: callers are sync (cancelPendingForTask, a route
  // that does not need the row). `appendAndEmit` keeps this run's live sends in
  // id order; a missing run row (insert throws) is ignored like before.
  void appendAndEmit(
    args.runId,
    () => runs.appendEvent(args.runId, "tool_result", data, lineUuid),
    (inserted) => {
      if (inserted == null) return;
      emitRunEvent({
        runId: args.runId,
        taskId: args.taskId,
        stream: "tool_result",
        data,
        ts: inserted.ts,
        id: inserted.id,
      });
    },
  ).catch(() => { /* a run row that is gone: the card still resolves */ });
}

function logCursorAskWriteError(err: unknown): void {
  console.error("[interactions] cursor ask write failed", err);
}

let cardRegisteredListener: ((taskId: string) => void) | null = null;

/**
 * A listener called synchronously each time a card is registered for a task
 * (any kind), so a module that needs the task's harness in a synchronous check
 * can load it. Returns the previous listener (tests restore it).
 */
export function setCardRegisteredListener(fn: ((taskId: string) => void) | null): ((taskId: string) => void) | null {
  const prev = cardRegisteredListener;
  cardRegisteredListener = fn;
  return prev;
}

function noteCardRegistered(taskId: string): void {
  noteDecorationChanged(taskId, pipelineParentCache.get(taskId)); // pending count moved (task delta + push)
  try {
    cardRegisteredListener?.(taskId);
  } catch (e) {
    console.error("[interactions] card listener failed", e);
  }
}

/** The orchestrator installs its SSE fan-out. Returns the previous fn. */
export function setRunEventEmitter(fn: RunEventEmitter): RunEventEmitter {
  const prev = emitRunEvent;
  emitRunEvent = fn;
  return prev;
}

/**
 * The orchestrator hands us its event emitter so we can fan out new
 * interactions on the same SSE stream the UI is already subscribed to.
 * Kept as a setter (rather than a constructor dep) because this module is
 * imported by the server before the orchestrator's listener is registered.
 * Returns the previously installed fn so a test overriding it can restore it.
 */
export function setBroadcaster(fn: BroadcastFn): BroadcastFn {
  const prev = broadcast;
  broadcast = fn;
  return prev;
}

/**
 * Companion to `setBroadcaster` for the *removal* side: every `answer*`
 * call and `cancelPendingForTask` path emits one of these so the UI can
 * drop the resolved card without waiting for a polling refresh. Without
 * this, a withdrawn card and run-cancellation leave stale cards in
 * the run panel until the user closes and reopens it. Returns the
 * previously installed fn, like `setBroadcaster`.
 */
export function setResolvedBroadcaster(fn: ResolveBroadcastFn): ResolveBroadcastFn {
  const prev = broadcastResolved;
  broadcastResolved = fn;
  return prev;
}

/** Internal helper — every answer* / cancel* path that deletes from one
 *  of the maps should call this with the request it removed so the UI
 *  hears about it. */
function fanoutResolved(req: AnyRequest): void {
  noteDecorationChanged(req.taskId, req.pipelineParentId ?? pipelineParentCache.get(req.taskId)); // card gone
  broadcastResolved({
    id: req.id,
    taskId: req.taskId,
    runId: req.runId,
    kind: req.kind,
    ...(req.pipelineParentId !== undefined ? { pipelineParentId: req.pipelineParentId } : {}),
  });
}

/** Step task id -> its pipeline parent. A task's `pipelineParentId` is fixed at
 *  creation, so an entry never goes stale. It is authoritative for every live
 *  step: the pipeline runner notes each step as it creates it
 *  (`notePipelineParent`), boot preloads every stored one
 *  (`preloadPipelineParents`), and a deleted step is dropped
 *  (`forgetPipelineParent`). Entries of archived steps stay until delete (the
 *  orchestrator's archive path would have to call `forgetPipelineParent`; an
 *  unarchive then re-learns the parent by the fallback lookup below). */
const pipelineParentCache = new Map<string, string>();
let warnedParentFallback = false;

/** Record a step task's parent. Call before anything can register a card for it. */
export function notePipelineParent(taskId: string, parentId: string): void {
  pipelineParentCache.set(taskId, parentId);
}

/** Every known (step task id, pipeline parent id) pair, for the delta route's
 *  fold of a step's pending count into its parent's. */
export function pipelineParentPairs(): IterableIterator<[string, string]> {
  return pipelineParentCache.entries();
}

/** Drop a deleted step task's entry. */
export function forgetPipelineParent(taskId: string): void {
  pipelineParentCache.delete(taskId);
}

/** Load every non-archived step -> parent mapping (one query). Boot awaits this
 *  before the gate opens. */
export async function preloadPipelineParents(): Promise<number> {
  const pairs = await op("pipeline.stepParents", []);
  for (const [stepId, parentId] of pairs) pipelineParentCache.set(stepId, parentId);
  return pairs.length;
}

/** Test seam: forget every noted parent. */
export function clearPipelineParentCacheForTests(): void {
  pipelineParentCache.clear();
  warnedParentFallback = false;
}

/** The optional-field spread every `register*` below stamps onto its request:
 *  the task's `pipelineParentId` from the cache, synchronously (key omitted, so
 *  existing JSON shapes stay byte-identical, for an ordinary task).
 *
 *  A task the cache does not know is looked up in the database as a FALLBACK
 *  only: it should not happen (every step is noted at creation or preloaded at
 *  boot), so it logs once. If the lookup finds a parent, the live card (found by
 *  `cardId`) is stamped and republished as an "update". Never throws: a
 *  registration must not fail because of a parent lookup. */
function pipelineParentFor(taskId: string, cardId: string): { pipelineParentId?: string } {
  const cached = pipelineParentCache.get(taskId);
  if (cached !== undefined) return { pipelineParentId: cached };
  void tasks.get(taskId).then((task) => {
    const parentId = task?.pipelineParentId;
    if (typeof parentId !== "string" || parentId.length === 0) return;
    if (!warnedParentFallback) {
      warnedParentFallback = true;
      console.warn("[interactions] a pipeline step registered a card before its parent was noted; stamped by lookup");
    }
    pipelineParentCache.set(taskId, parentId);
    // The card was registered while the parent was unknown, so the pending-count
    // hook above marked only the step: the parent's folded badge needs a nudge.
    noteDecorationChanged(taskId, parentId);
    const live = askQuestions.get(cardId)?.req ?? tmuxPrompts.get(cardId)?.req ?? fxPermissions.get(cardId)?.req;
    if (!live || live.pipelineParentId !== undefined) return;
    live.pipelineParentId = parentId;
    broadcast(live, "update");
  }).catch(() => { /* a registration must not fail because of a parent lookup */ });
  return {};
}

/* ────────────────────────────────────────────────────────────────────────── *
 * AskUserQuestion of Claude.
 *
 * An agent host holds the question open and the driver registers its card here (`hostCard`: the id comes from the host's
 * request id). The answer route sends the host the answer; the host's own `answered` record withdraws the card through
 * `resolveAskQuestions`. The registry entry's `resolve` is therefore a no-op. The fake Claude driver registers a card
 * with no `hostCard` (source `claude-fake`).
 * ────────────────────────────────────────────────────────────────────────── */

export function registerAskQuestions(args: {
  taskId: string;
  runId: string;
  questions: AskQuestion[];
  fingerprint: string;
  /** A card an agent host holds open (`claude-sdk-driver.ts`): its id comes from
   *  the host's request id, so a restart re-creates the same card, and a second
   *  register of a card that is already here returns it. */
  hostCard?: { id: string };
  /** A question of a project's orchestrator (`crew/asks.ts`), which has its own row and time. */
  crewCard?: { id: string; createdAt: number };
}): AskQuestionsRequest {
  const kept = args.hostCard ?? args.crewCard;
  if (kept) {
    const existing = askQuestions.get(kept.id);
    if (existing) return existing.req;
  }
  const id = kept?.id ?? randomUUID();
  const req: AskQuestionsRequest = {
    kind: "ask_questions",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    questions: args.questions,
    createdAt: args.crewCard?.createdAt ?? Date.now(),
    source: args.crewCard ? "crew" : args.hostCard ? "claude-host" : "claude-fake",
    fingerprint: args.fingerprint,
  };
  // No awaiter: the host (or the fake turn) is told the answer by the route.
  askQuestions.set(id, { req, resolve: () => { /* no hook promise */ } });
  noteCardRegistered(req.taskId);
  // The orchestrator's `emit` fan-out has no per-listener try/catch, so a
  // throwing listener must not strand this entry as a phantom pending card.
  try {
    broadcast(req);
  } catch (err) {
    askQuestions.delete(id);
    // Tell the UI the card is gone too — without this, a listener that
    // throws after an earlier listener already pushed the card over SSE
    // leaves a zombie card the user can never dismiss. A throw from the
    // resolved-broadcast itself must not mask the original error.
    try {
      fanoutResolved(req);
    } catch {
      /* swallow — the original broadcast error below is authoritative */
    }
    throw err;
  }
  return req;
}

/** Fetch a pending ask_questions request by id — the answer route needs the
 *  `questions` and the `source` (which says who is told the answer). */
export function getAskQuestionsById(id: string): AskQuestionsRequest | null {
  return askQuestions.get(id)?.req ?? null;
}

/** Every pending ask_questions request for a task. */
export function activeAskQuestionsForTask(taskId: string): AskQuestionsRequest[] {
  const out: AskQuestionsRequest[] = [];
  for (const e of askQuestions.values()) if (e.req.taskId === taskId) out.push(e.req);
  return out;
}

/** Remove an ask_questions card after its answer was delivered (or the host withdrew it). Idempotent; broadcasts
 *  the resolution so the UI drops the card. */
export function resolveAskQuestions(id: string): boolean {
  const entry = askQuestions.get(id);
  if (!entry) return false;
  askQuestions.delete(id);
  fanoutResolved(entry.req);
  return true;
}

export interface RegisterCursorAskArgs {
  /** The card's id when the driver derives one from the run and the request (`cursorCardId`): a replay of the request makes
   *  the same card. Absent: a random id (the boot rebuild of an orphaned run's row). */
  cardId?: string;
  taskId: string;
  runId: string;
  toolCallId: string;
  title?: string;
  questions: CursorAskQuestionInput[];
  delivery: "live" | "restart-followup";
  /** Set with `"restart-followup"`. Omitted on a live card. */
  followupCause?: "restart" | "child-exit";
  /** When false, the row already exists (boot rebuild). Default true. */
  persist?: boolean;
}

/** Cursor runs an agent host serves in this core (`markCursorRunHostServed`): their open questions come back through the
 *  replay of the host's log, never from the saved `cursor_asks` row the boot rebuild reads. */
const hostServedCursorRuns = new Set<string>();

/**
 * The run's agent runs on an agent host this core follows (§3.1 rule 4): the boot rebuild of open questions
 * (`rebuildOpenCursorAsks`, for runs that ended with the old process) makes no card for it. The replay's own request makes
 * the card, with its stable id.
 */
export function markCursorRunHostServed(runId: string): void {
  hostServedCursorRuns.add(runId);
}

/**
 * Register a Cursor `cursor/ask_question` card and return the promise the
 * driver awaits. A second call for the same task and tool-call id returns
 * the card already registered, including its original promise.
 */
export function registerCursorAskQuestions(args: RegisterCursorAskArgs): {
  id: string;
  req: AskQuestionsRequest;
  answer: Promise<CursorAskAnswer>;
} {
  const key = cursorAskKey(args.taskId, args.toolCallId);
  const existingId = cursorAskByTool.get(key);
  if (existingId) {
    const existing = askQuestions.get(existingId);
    if (existing?.cursorAnswer && existing.resolveCursor) {
      return { id: existingId, req: existing.req, answer: existing.cursorAnswer };
    }
  }

  const questions: AskQuestion[] = args.questions.map((q) => ({
    id: q.id,
    question: questionText(q.prompt, q.promptMarkdown),
    multiSelect: q.allowMultiple === true,
    options: q.options.map((o) => ({ id: o.id, label: o.label })),
  }));
  const title = typeof args.title === "string" && args.title.length > 0 ? args.title : undefined;
  const id = args.cardId ?? randomUUID();
  const req: AskQuestionsRequest = {
    kind: "ask_questions",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    questions,
    createdAt: Date.now(),
    source: "cursor",
    toolCallId: args.toolCallId,
    delivery: args.delivery,
    ...(args.delivery === "restart-followup" && args.followupCause ? { followupCause: args.followupCause } : {}),
    ...(title !== undefined ? { title } : {}),
  };
  // The boot rebuild of a saved row (`persist: false`) for a run an agent host serves makes no card: the replay does.
  if (args.persist === false && hostServedCursorRuns.has(args.runId)) {
    return { id, req, answer: new Promise<CursorAskAnswer>(() => undefined) };
  }
  if (args.persist !== false) {
    // Posted now, not awaited: `register*` is sync. The worker answers in call
    // order, so a later `resolveCursorAsk` always lands after this insert.
    void insertCursorAsk({
      taskId: args.taskId,
      toolCallId: args.toolCallId,
      runId: args.runId,
      payload: {
        ...(title !== undefined ? { title } : {}),
        questions: args.questions.map((q) => ({
          id: q.id,
          prompt: questionText(q.prompt, q.promptMarkdown),
          allowMultiple: q.allowMultiple === true,
          options: q.options.map((o) => ({ id: o.id, label: o.label })),
        })),
      },
    }).catch(logCursorAskWriteError);
  }
  let resolveCursor!: (answer: CursorAskAnswer) => void;
  const cursorAnswer = new Promise<CursorAskAnswer>((resolve) => {
    resolveCursor = resolve;
  });
  askQuestions.set(id, { req, resolve: () => { /* cursor: the awaiter is resolveCursor */ }, resolveCursor, cursorAnswer });
  noteCardRegistered(req.taskId);
  cursorAskByTool.set(key, id);
  try {
    broadcast(req);
  } catch (err) {
    askQuestions.delete(id);
    cursorAskByTool.delete(key);
    try {
      fanoutResolved(req);
    } catch {
      /* the original broadcast error is authoritative */
    }
    throw err;
  }
  return { id, req, answer: cursorAnswer };
}

/** Post the outcome write (the worker applies it in call order), then resolve the Cursor awaiter. Returns false when
 *  the id is unknown or is not a Cursor card. */
export function answerCursorAsk(id: string, answer: CursorAskAnswer): boolean {
  const entry = askQuestions.get(id);
  if (!entry?.resolveCursor) return false;
  const toolCallId = entry.req.toolCallId;
  if (toolCallId) void resolveCursorAsk(entry.req.taskId, toolCallId, answer.outcome).catch(logCursorAskWriteError);
  askQuestions.delete(id);
  cursorAskByTool.delete(cursorAskKey(entry.req.taskId, toolCallId ?? ""));
  entry.resolveCursor(answer);
  fanoutResolved(entry.req);
  return true;
}

/**
 * The child blocked on these RPCs has exited. Keep each still-open live
 * card for this run, switch it to the restart follow-up, and release the
 * driver's awaiter with `cancelled` without writing an outcome. A later
 * submit then sends the next user message. The row stays unanswered, so a
 * restart can rebuild it. The same card id is republished so an open panel
 * replaces "Cursor is waiting" with the child-exit copy, not the boot
 * restart sentence. Other runs, follow-ups already retargeted, and other
 * agents' cards are left alone.
 */
export function retargetLiveCursorAsksForRun(runId: string): void {
  for (const entry of askQuestions.values()) {
    if (entry.req.runId !== runId) continue;
    if (entry.req.source !== "cursor" || entry.req.delivery !== "live") continue;
    if (!entry.resolveCursor) continue;
    const releaseDriver = entry.resolveCursor;
    let resolveCursor!: (answer: CursorAskAnswer) => void;
    const cursorAnswer = new Promise<CursorAskAnswer>((resolve) => {
      resolveCursor = resolve;
    });
    entry.resolveCursor = resolveCursor;
    entry.cursorAnswer = cursorAnswer;
    entry.req.delivery = "restart-followup";
    entry.req.followupCause = "child-exit";
    // Release the dead child's awaiter before publishing. A throwing
    // listener must not leave this card, or the next one, blocked on a
    // process that has already exited.
    releaseDriver({ outcome: "cancelled" });
    try {
      broadcast(entry.req, "update");
    } catch {
      /* the in-memory card is already the follow-up */
    }
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * `tmux_prompt` cards (the kept name): permission, plan, MCP and sign-in cards of a Claude agent host.
 * ────────────────────────────────────────────────────────────────────────── */

export function registerTmuxPrompt(args: {
  taskId: string;
  runId: string;
  paneText: string;
  choices: TmuxPromptChoice[];
  fingerprint: string;
  /** A card an agent host holds open (`claude-sdk-driver.ts`): `id` comes from the
   *  host's request id, so a restart re-creates the same card; a second register
   *  of a card that is already here returns it. */
  hostCard?: { id: string };
}): { id: string; req: TmuxPromptRequest; answer: Promise<TmuxPromptAnswer> } {
  if (args.hostCard) {
    const existing = tmuxPrompts.get(args.hostCard.id);
    if (existing) return { id: existing.req.id, req: existing.req, answer: new Promise<TmuxPromptAnswer>(() => {}) };
  }
  // Defend the reserved-key namespace — `__external__` / `__cancelled__`
  // must be unambiguously sentinels, not legitimate user keystrokes.
  for (const c of args.choices) {
    if (c.key.startsWith("__")) {
      throw new Error(
        `registerTmuxPrompt: choice key '${c.key}' is reserved (keys starting with '__' are sentinels)`,
      );
    }
  }
  const id = args.hostCard?.id ?? randomUUID();
  const req: TmuxPromptRequest = {
    kind: "tmux_prompt",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    // The ONE point every card's text passes through: a code typed into the OAuth prompt must never be stored,
    // broadcast over SSE or shown on a card.
    paneText: redactSecrets(args.paneText),
    choices: args.choices,
    fingerprint: args.fingerprint,
    createdAt: Date.now(),
  };
  const answer = new Promise<TmuxPromptAnswer>((resolve) => {
    tmuxPrompts.set(id, { req, resolve });
    noteCardRegistered(req.taskId);
  });
  // The orchestrator's `emit` fan-out has no per-listener try/catch, so a
  // throwing listener must not strand this entry as a phantom pending card.
  try {
    broadcast(req);
  } catch (err) {
    tmuxPrompts.delete(id);
    // Tell the UI the card is gone too — without this, a listener that
    // throws after an earlier listener already pushed the card over SSE
    // leaves a zombie card the user can never dismiss. A throw from the
    // resolved-broadcast itself must not mask the original error.
    try {
      fanoutResolved(req);
    } catch {
      /* swallow — the original broadcast error below is authoritative */
    }
    throw err;
  }
  return { id, req, answer };
}

export function answerTmuxPrompt(id: string, answer: TmuxPromptAnswer): boolean {
  const entry = tmuxPrompts.get(id);
  if (!entry) return false;
  tmuxPrompts.delete(id);
  entry.resolve(answer);
  fanoutResolved(entry.req);
  return true;
}

/** Look up a pending tmux_prompt by id — used by the route handler to
 *  validate the key against the recorded choices before the answer reaches the host. */
export function findTmuxPromptById(id: string): TmuxPromptRequest | null {
  return tmuxPrompts.get(id)?.req ?? null;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * fx ACP permission requests
 * ────────────────────────────────────────────────────────────────────────── */

/** Answers a permission request without a card; null leaves it to the user. */
export type PermissionPolicy = (toolCall: FxPermissionToolCall, options: readonly FxPermissionOption[]) => FxPermissionAnswer | null;
/** Told of a call the policy left to the user and the user allowed, before the agent hears of it. */
export type AllowedCall = (toolCall: FxPermissionToolCall) => Promise<void>;
const permissionPolicies = new Map<string, { policy: PermissionPolicy; onAllowed?: AllowedCall }>();

/** Who answers the permission requests of a task before a card is shown (the orchestrator of a project: `crew/lead-permission.ts`). */
export function setPermissionPolicy(taskId: string, policy: PermissionPolicy | null, onAllowed?: AllowedCall): void {
  if (policy) permissionPolicies.set(taskId, { policy, ...(onAllowed && { onAllowed }) });
  else permissionPolicies.delete(taskId);
}

export function registerFxPermission(args: {
  /** The card's id when the driver derives one from the run and the request (`fxCardId`, `antigravityCardId`), so the
   *  card of a request that is replayed after a restart is the same card: a second registration of an id that is still
   *  open returns the open card, and no card is made again for a request the log shows as answered (the driver never
   *  registers it). Absent: a random id. */
  cardId?: string;
  taskId: string;
  runId: string;
  toolCall: FxPermissionToolCall;
  options: FxPermissionOption[];
  /** The agetor mode the task runs in (Antigravity passes its own ids, e.g. `askAll`). */
  mode: FxPermissionMode;
  /** Absent means fx. */
  harness?: "antigravity" | "cursor" | "rovo" | "browser";
}): { id: string; req: FxPermissionRequest; answer: Promise<FxPermissionAnswer> } {
  if (args.cardId !== undefined) {
    const open = fxPermissions.get(args.cardId);
    if (open?.answer && !open.opencode) return { id: args.cardId, req: open.req, answer: open.answer };
  }
  const id = args.cardId ?? randomUUID();
  const req: FxPermissionRequest = {
    kind: "fx_permission",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    createdAt: Date.now(),
    toolCall: args.toolCall,
    options: args.options,
    mode: args.mode,
    ...(args.harness ? { harness: args.harness } : {}),
  };
  const own = permissionPolicies.get(args.taskId);
  const decided = own?.policy(args.toolCall, args.options);
  if (decided) return { id, req, answer: Promise.resolve(decided) };
  const said = new Promise<FxPermissionAnswer>((resolve) => {
    fxPermissions.set(id, { req, resolve });
    noteCardRegistered(req.taskId);
  });
  // `browser`: Agetor's own question, and what it asks for says itself what it reads.
  const { onAllowed } = own ?? {};
  const answer = !onAllowed || args.harness === "browser" ? said : said.then(async (a) => {
    const picked = "optionId" in a ? args.options.find((o) => o.optionId === a.optionId) : undefined;
    if (picked && !picked.kind?.startsWith("reject")) {
      await onAllowed(args.toolCall).catch((err: unknown) => console.warn("[agetor] could not note what was allowed:", err));
    }
    return a;
  });
  fxPermissions.get(id)!.answer = answer;
  // The orchestrator's `emit` fan-out has no per-listener try/catch, so a
  // throwing listener must not strand this entry as a phantom pending card.
  try {
    broadcast(req);
  } catch (err) {
    fxPermissions.delete(id);
    // Tell the UI the card is gone too — without this, a listener that
    // throws after an earlier listener already pushed the card over SSE
    // leaves a zombie card the user can never dismiss. A throw from the
    // resolved-broadcast itself must not mask the original error.
    try {
      fanoutResolved(req);
    } catch {
      /* swallow — the original broadcast error below is authoritative */
    }
    throw err;
  }
  return { id, req, answer };
}

export function answerFxPermission(id: string, answer: FxPermissionAnswer): boolean {
  const entry = fxPermissions.get(id);
  if (!entry) return false;
  // An OpenCode card takes only its own three decisions (or a cancel); the
  // route uses `answerOpencodePermission`, this guard keeps any other caller
  // from settling it with an id OpenCode never offered.
  if (entry.opencode && !("cancelled" in answer) && !isOpencodeDecision(answer.optionId)) return false;
  deleteFxPermission(id, entry);
  entry.resolve(answer);
  fanoutResolved(entry.req);
  return true;
}

/** Look up a pending fx_permission by id — used by the route handler to
 *  validate the chosen `optionId` against the recorded options before
 *  resolving the driver's awaiter. */
export function findFxPermissionById(id: string): FxPermissionRequest | null {
  return fxPermissions.get(id)?.req ?? null;
}

/* ────────────────────────────────────────────────────────────────────────── *
 * OpenCode v2 permission requests and question forms.
 *
 * The OpenCode server owns the pending request; agetor mirrors it as a card so
 * the user can answer from the board. Nothing here is persisted: the server is
 * the source of truth and the driver re-registers each still-pending request
 * after a restart, which is why registration is idempotent per
 * (taskId, server id). Permission cards share the fx card and its map (the
 * same sweep, counts and UI); forms share the ask-questions card.
 *
 * Words: the only strings that ever reach the model through these cards are
 * option values, what the user typed (`normalizeReplyText`) and, for a single
 * choice answered with an option AND a note, the `Notes:` join
 * (`joinAnswerNote`). Cancel and Skip-without-reason carry no text at all.
 * ────────────────────────────────────────────────────────────────────────── */

/** Longest reason or free-text answer the answer routes accept, in chars
 *  after trimming. */
export const OPENCODE_REPLY_TEXT_MAX = REPLY_TEXT_MAX;

export type OpencodePermissionDecision = "once" | "always" | "reject";

export type OpencodePermissionAnswer =
  | { decision: OpencodePermissionDecision; message?: string }
  | { cancelled: true };

export function isOpencodeDecision(v: unknown): v is OpencodePermissionDecision {
  return v === "once" || v === "always" || v === "reject";
}

/** Exactly what OpenCode offers for a permission request. */
function opencodePermissionOptions(): FxPermissionOption[] {
  return [
    { optionId: "once", name: "Allow once", kind: "allow_once" },
    { optionId: "always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ];
}

/** Validate a user-typed reason or free-text answer. Trimmed; empty means
 *  "none given"; over the cap or not a string is refused. Never rewritten. */
export function normalizeReplyText(
  value: unknown,
  label: string,
): { ok: true; text: string | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, text: undefined };
  if (typeof value !== "string") return { ok: false, error: `${label} must be a string` };
  const text = value.trim();
  if (text.length > OPENCODE_REPLY_TEXT_MAX) {
    return { ok: false, error: `${label} is too long (max ${OPENCODE_REPLY_TEXT_MAX} characters)` };
  }
  return { ok: true, text: text.length > 0 ? text : undefined };
}

/**
 * Register an OpenCode permission request as a card. The answer promise
 * resolves with the user's decision; the driver relays it to the server. A
 * `reject` always lets the turn continue (plan R1): the driver passes the
 * user's typed reason, or a single space when there is none, because OpenCode
 * stops the turn on a reject with no message. The answer here carries only
 * what the user typed (`allowReason`); nothing here invents a reason.
 */
export function registerOpencodePermission(args: {
  taskId: string;
  runId: string;
  sessionId: string;
  requestId: string;
  toolCall: FxPermissionToolCall;
  mode: "ask" | "plan";
}): { id: string; req: FxPermissionRequest; answer: Promise<OpencodePermissionAnswer> } {
  const key = opencodeKey(args.taskId, args.requestId);
  const existingId = opencodePermByRequest.get(key);
  if (existingId) {
    const existing = fxPermissions.get(existingId);
    if (existing?.opencode) return { id: existingId, req: existing.req, answer: existing.opencode.answer };
  }
  const id = randomUUID();
  const req: FxPermissionRequest = {
    kind: "fx_permission",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    createdAt: Date.now(),
    toolCall: args.toolCall,
    options: opencodePermissionOptions(),
    mode: args.mode,
    harness: "opencode",
    allowReason: true,
  };
  let resolveOpencode!: (answer: OpencodePermissionAnswer) => void;
  const answer = new Promise<OpencodePermissionAnswer>((resolve) => {
    resolveOpencode = resolve;
  });
  const entry: FxPermissionEntry = {
    req,
    resolve: (a) => {
      if ("cancelled" in a) resolveOpencode({ cancelled: true });
      else if (isOpencodeDecision(a.optionId)) resolveOpencode({ decision: a.optionId });
      else resolveOpencode({ cancelled: true });
    },
    opencode: { key, resolve: resolveOpencode, answer },
  };
  fxPermissions.set(id, entry);
  opencodePermByRequest.set(key, id);
  noteCardRegistered(entry.req.taskId);
  try {
    broadcast(req);
  } catch (err) {
    deleteFxPermission(id, entry);
    try {
      fanoutResolved(req);
    } catch {
      /* the original broadcast error is authoritative */
    }
    throw err;
  }
  return { id, req, answer };
}

/** Settle an OpenCode permission card with the user's decision. Returns false
 *  when the id is unknown, already settled, or not an OpenCode card. */
export function answerOpencodePermission(id: string, answer: OpencodePermissionAnswer): boolean {
  const entry = fxPermissions.get(id);
  if (!entry?.opencode) return false;
  deleteFxPermission(id, entry);
  entry.opencode.resolve(answer);
  fanoutResolved(entry.req);
  return true;
}

export type OpencodeAskAnswer =
  | { outcome: "answered"; answer: Record<string, string | string[]> }
  | { outcome: "skipped"; message?: string }
  | { outcome: "cancelled" };

export interface OpencodeAskField {
  key: string;
  question: string;
  header?: string;
  multiple: boolean;
  custom: boolean;
  options: Array<{ value: string; label: string; description?: string }>;
}

export function registerOpencodeAskQuestions(args: {
  taskId: string;
  runId: string;
  sessionId: string;
  formId: string;
  title?: string;
  fields: OpencodeAskField[];
}): { id: string; req: AskQuestionsRequest; answer: Promise<OpencodeAskAnswer> } {
  const key = opencodeKey(args.taskId, args.formId);
  const existingId = opencodeAskByForm.get(key);
  if (existingId) {
    const existing = askQuestions.get(existingId);
    if (existing?.opencode) return { id: existingId, req: existing.req, answer: existing.opencode.answer };
  }
  const fields = args.fields.map((f) => ({ ...f, options: f.options.map((o) => ({ ...o })) }));
  const questions: AskQuestion[] = fields.map((f) => ({
    id: f.key,
    question: f.question,
    ...(f.header !== undefined ? { header: f.header } : {}),
    multiSelect: f.multiple,
    allowCustom: f.custom,
    options: f.options.map((o) => ({
      id: o.value,
      label: o.label,
      ...(o.description !== undefined ? { description: o.description } : {}),
    })),
  }));
  const title = typeof args.title === "string" && args.title.length > 0 ? args.title : undefined;
  const id = randomUUID();
  const req: AskQuestionsRequest = {
    kind: "ask_questions",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    questions,
    createdAt: Date.now(),
    source: "opencode",
    delivery: "live",
    allowCustom: fields.some((f) => f.custom),
    allowReason: true,
    ...(title !== undefined ? { title } : {}),
  };
  let resolveOpencode!: (answer: OpencodeAskAnswer) => void;
  const answer = new Promise<OpencodeAskAnswer>((resolve) => {
    resolveOpencode = resolve;
  });
  const entry: AskQuestionsEntry = {
    req,
    resolve: () => { /* opencode: the awaiter is opencode.resolve */ },
    opencode: { key, fields, resolve: resolveOpencode, answer },
  };
  askQuestions.set(id, entry);
  opencodeAskByForm.set(key, id);
  noteCardRegistered(entry.req.taskId);
  try {
    broadcast(req);
  } catch (err) {
    deleteAskEntry(id, entry);
    try {
      fanoutResolved(req);
    } catch {
      /* the original broadcast error is authoritative */
    }
    throw err;
  }
  return { id, req, answer };
}

/** The fields an OpenCode ask card was registered with (the answer route
 *  validates against these, not against what the client says). */
export function getOpencodeAskFields(id: string): OpencodeAskField[] | null {
  return askQuestions.get(id)?.opencode?.fields ?? null;
}

/** Settle an OpenCode ask card. Returns false when the id is unknown, already
 *  settled, or not an OpenCode card. */
export function answerOpencodeAsk(id: string, answer: OpencodeAskAnswer): boolean {
  const entry = askQuestions.get(id);
  if (!entry?.opencode) return false;
  deleteAskEntry(id, entry);
  entry.opencode.resolve(answer);
  fanoutResolved(entry.req);
  return true;
}

/** The server already settled these (a `permission.replied`, `form.replied` or
 *  `form.cancelled` seen on the stream, for instance because another client
 *  answered). Close the cards and release the awaiters with a cancellation;
 *  the driver must not reply to a request the server no longer holds. */
export function resolveOpencodeCardsForRequest(
  taskId: string,
  ids: { requestId?: string; formId?: string },
): void {
  if (ids.requestId !== undefined) {
    const id = opencodePermByRequest.get(opencodeKey(taskId, ids.requestId));
    const entry = id ? fxPermissions.get(id) : undefined;
    if (id && entry?.opencode) {
      deleteFxPermission(id, entry);
      entry.opencode.resolve({ cancelled: true });
      fanoutResolved(entry.req);
    }
  }
  if (ids.formId !== undefined) {
    const id = opencodeAskByForm.get(opencodeKey(taskId, ids.formId));
    const entry = id ? askQuestions.get(id) : undefined;
    if (id && entry?.opencode) {
      deleteAskEntry(id, entry);
      entry.opencode.resolve({ outcome: "cancelled" });
      fanoutResolved(entry.req);
    }
  }
}

/** Test seam: awaited by the ask answer route right after it claims the card,
 *  so a test can hold the claim open and release it on demand. Null in
 *  production. */
let opencodeAskClaimGate: ((cardId: string) => Promise<void>) | null = null;

/** Called by the `/ask-questions/:id/answer` route for an OpenCode card once it
 *  holds the in-flight claim. A no-op unless a test installed a gate. */
export async function awaitOpencodeAskClaimGate(cardId: string): Promise<void> {
  if (opencodeAskClaimGate) await opencodeAskClaimGate(cardId);
}

type OpencodeAskBodyAnswer = { selected?: unknown; selectedOptionIds?: unknown; custom?: unknown };

function stringArray(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return null;
  return v.every((s) => typeof s === "string") ? (v as string[]) : null;
}

/** One field's validated answer: the option values picked and the typed text. */
interface FormPick {
  key: string;
  values: string[];
  typed: string | undefined;
}

/** Read the answer route's `answers` against a form's fields (OpenCode and
 *  Antigravity cards share this body). Option ids win over labels; a label maps
 *  to its value. A field with no usable answer, an unknown option, free text on
 *  a field that does not take it, or an ambiguous single-select is refused. A
 *  single choice with a pick and text is one typed answer, `Red. Notes: text`
 *  (`joinAnswerNote`), with no option value. */
function formPicksFromBody(
  fields: ReadonlyArray<Pick<OpencodeAskField, "key" | "multiple" | "custom" | "options">>,
  answers: unknown,
): { ok: true; picks: FormPick[] } | { ok: false; error: string } {
  const list = answers === undefined ? [] : answers;
  if (!Array.isArray(list)) return { ok: false, error: "answers must be an array" };
  if (list.length !== fields.length) {
    return { ok: false, error: "answers required: one entry per question" };
  }
  const picks: FormPick[] = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const raw = list[i];
    const a: OpencodeAskBodyAnswer = raw !== null && typeof raw === "object" ? (raw as OpencodeAskBodyAnswer) : {};
    const labels = stringArray(a.selected);
    const ids = stringArray(a.selectedOptionIds);
    if (labels === null || ids === null) return { ok: false, error: `invalid answer for "${field.key}"` };
    const typed = normalizeReplyText(a.custom, "custom answer");
    if (!typed.ok) return typed;
    if (typed.text !== undefined && !field.custom) {
      return { ok: false, error: `"${field.key}" does not accept a typed answer` };
    }
    let values: string[];
    if (ids.length > 0) {
      values = ids;
      for (const v of values) {
        if (!field.options.some((o) => o.value === v)) return { ok: false, error: `unknown option for "${field.key}"` };
      }
    } else {
      values = [];
      for (const label of labels) {
        const match = field.options.find((o) => o.label === label);
        if (!match) return { ok: false, error: `unknown option for "${field.key}"` };
        values.push(match.value);
      }
    }
    values = [...new Set(values)];
    if (!field.multiple && values.length > 1) {
      return { ok: false, error: `"${field.key}" takes one option` };
    }
    if (values.length === 0 && typed.text === undefined) {
      return { ok: false, error: `answer required for "${field.key}"` };
    }
    if (!field.multiple && values.length === 1 && typed.text !== undefined) {
      // A single choice with a pick and a note: the pick moves into the typed text, so
      // the OpenCode and Antigravity mappers send one joined answer and no option value.
      const label = field.options.find((o) => o.value === values[0])?.label ?? values[0]!;
      const joined = joinAnswerNote(label, typed.text);
      // The note is capped on its own; the label the join adds must not push the whole over it.
      if (joined.length > OPENCODE_REPLY_TEXT_MAX) {
        return { ok: false, error: `custom answer is too long (max ${OPENCODE_REPLY_TEXT_MAX} chars with the option)` };
      }
      picks.push({ key: field.key, values: [], typed: joined });
      continue;
    }
    picks.push({ key: field.key, values, typed: typed.text });
  }
  return { ok: true, picks };
}

/** Turn the answer route's `answers` into OpenCode's `{key: value | values}`
 *  record. Every string in the result is an option value from the card or
 *  text the user typed. */
export function opencodeAskAnswerFromBody(
  fields: OpencodeAskField[],
  answers: unknown,
): { ok: true; answer: Record<string, string | string[]> } | { ok: false; error: string } {
  const read = formPicksFromBody(fields, answers);
  if (!read.ok) return read;
  const entries = read.picks.map(({ key, values, typed }, i): [string, string | string[]] => {
    if (!fields[i]!.multiple) return [key, values[0] ?? typed!];
    return [key, typed !== undefined ? [...values, typed] : values];
  });
  // fromEntries defines own properties, so a field key like "__proto__" is data.
  return { ok: true, answer: Object.fromEntries(entries) };
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Antigravity ACP elicitation forms.
 *
 * `agy` asks through `elicitation/create`; the driver parses the schema into
 * fields and awaits the reply. The card is the OpenCode form shape, answered
 * with the same body. Nothing is persisted: the awaiter is the turn's own
 * child process, which does not survive a restart. A dismissed card replies
 * `cancel`. No reply carries a word the user did not type or pick, except the
 * `Notes:` joiner of an option plus a note (`joinAnswerNote`).
 * ────────────────────────────────────────────────────────────────────────── */

export function registerAntigravityAskQuestions(args: {
  taskId: string;
  runId: string;
  elicitation: AntigravityElicitation;
}): { id: string; req: AskQuestionsRequest; answer: Promise<AntigravityElicitationReply> } {
  const key = `${args.taskId}\0${args.runId}\0${args.elicitation.requestId}`;
  const existingId = antigravityAskByRequest.get(key);
  if (existingId) {
    const existing = askQuestions.get(existingId);
    if (existing?.antigravity) return { id: existingId, req: existing.req, answer: existing.antigravity.answer };
  }
  const fields = args.elicitation.fields.map((f) => ({ ...f, options: f.options.map((o) => ({ ...o })) }));
  const questions: AskQuestion[] = fields.map((f) => ({
    id: f.key,
    question: f.question,
    multiSelect: f.multiple,
    allowCustom: f.custom,
    options: f.options.map((o) => ({
      id: o.value,
      label: o.label,
      ...(o.description !== undefined ? { description: o.description } : {}),
    })),
  }));
  // The driver's stable id (a function of the run and the request) when it gives one: a replay makes the same card.
  const id = args.elicitation.cardId ?? randomUUID();
  const req: AskQuestionsRequest = {
    kind: "ask_questions",
    id,
    taskId: args.taskId,
    runId: args.runId,
    ...pipelineParentFor(args.taskId, id),
    questions,
    createdAt: Date.now(),
    source: "antigravity",
    delivery: "live",
    allowCustom: fields.some((f) => f.custom),
    allowReason: false,
    ...(args.elicitation.message ? { title: args.elicitation.message } : {}),
  };
  let resolveReply!: (reply: AntigravityElicitationReply) => void;
  const answer = new Promise<AntigravityElicitationReply>((resolve) => {
    resolveReply = resolve;
  });
  const entry: AskQuestionsEntry = {
    req,
    resolve: () => { /* antigravity: the awaiter is antigravity.resolve */ },
    antigravity: { key, fields, resolve: resolveReply, answer },
  };
  askQuestions.set(id, entry);
  antigravityAskByRequest.set(key, id);
  noteCardRegistered(req.taskId);
  try {
    broadcast(req);
  } catch (err) {
    deleteAskEntry(id, entry);
    try {
      fanoutResolved(req);
    } catch {
      /* the original broadcast error is authoritative */
    }
    throw err;
  }
  return { id, req, answer };
}

/** One answer string as the value the field's schema type takes, or null when
 *  it isn't one. */
function antigravityValue(type: AntigravityAskField["type"], raw: string): string | number | boolean | null {
  if (type === "boolean") return raw === "true" ? true : raw === "false" ? false : null;
  if (type !== "number" && type !== "integer") return raw;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) return null;
  return type === "integer" && !Number.isInteger(n) ? null : n;
}

/** The `content` of an `accept` reply. Typed text goes under the field's
 *  `otherKey` when `agy` declared one (its `<q>_other`), else under the field
 *  itself; an unused property is left out. */
function antigravityContentFrom(
  fields: AntigravityAskField[],
  picks: FormPick[],
): { ok: true; content: Record<string, unknown> } | { ok: false; error: string } {
  const entries: Array<[string, unknown]> = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const { values, typed } = picks[i]!;
    const raws = [...values];
    if (typed !== undefined) {
      if (field.otherKey !== undefined) entries.push([field.otherKey, typed]);
      else raws.push(typed);
    }
    if (raws.length === 0) continue;
    const converted = raws.map((raw) => antigravityValue(field.type, raw));
    if (converted.includes(null)) {
      return { ok: false, error: `invalid ${field.type} answer for "${field.key}"` };
    }
    entries.push([field.key, field.multiple ? converted : converted[0]]);
  }
  // fromEntries defines own properties, so a field key like "__proto__" is data.
  return { ok: true, content: Object.fromEntries(entries) };
}

/**
 * Settle an Antigravity ask card from the answer route's body: `{skip: true}`
 * replies `cancel`, otherwise `answers` (one per question) replies `accept`.
 * 404 when the id is unknown, already settled or not an Antigravity card; 400
 * when the answers don't fit the form, which leaves the card open.
 */
export function answerAntigravityAsk(
  id: string,
  body: { answers?: unknown; skip?: unknown },
): { ok: true } | { ok: false; status: 400 | 404; error: string } {
  const entry = askQuestions.get(id);
  if (!entry?.antigravity) return { ok: false, status: 404, error: "no pending question with this id" };
  let reply: AntigravityElicitationReply = { action: "cancel" };
  if (body.skip !== true) {
    const read = formPicksFromBody(entry.antigravity.fields, body.answers);
    if (!read.ok) return { ok: false, status: 400, error: read.error };
    const content = antigravityContentFrom(entry.antigravity.fields, read.picks);
    if (!content.ok) return { ok: false, status: 400, error: content.error };
    reply = { action: "accept", content: content.content };
  }
  deleteAskEntry(id, entry);
  entry.antigravity.resolve(reply);
  fanoutResolved(entry.req);
  return { ok: true };
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Shared helpers
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Resolve every pending interaction for this task with a synthetic
 * "cancelled" answer so subprocess waiters unblock immediately. Called from
 * cancelRun (Stop button), deleteTask, and archiveTask — including an
 * archive that has no live run. A Cursor card writes `cancelled` on
 * `cursor_asks` (never `skipped`) and a `tool_result` for that tool call,
 * so the ask block can close. If we just kill the agent's session without
 * doing this first, the in-flight curl / MCP children would hang until
 * their HTTP timeout instead of returning cleanly. A question of a project's
 * orchestrator (`source: "crew"`) stays: no turn waits for it.
 */
export function cancelPendingForTask(taskId: string, reason: string): void {
  for (const [id, entry] of askQuestions) {
    if (entry.req.taskId !== taskId || entry.req.source === "crew") continue;
    deleteAskEntry(id, entry);
    if (entry.opencode) {
      // No text of our own: the driver turns this into a dismissal.
      entry.opencode.resolve({ outcome: "cancelled" });
    } else if (entry.antigravity) {
      entry.antigravity.resolve({ action: "cancel" });
    } else if (entry.resolveCursor) {
      const toolCallId = entry.req.toolCallId;
      if (toolCallId) {
        cursorAskByTool.delete(cursorAskKey(taskId, toolCallId));
        void resolveCursorAsk(taskId, toolCallId, "cancelled").catch(logCursorAskWriteError);
        recordCursorAskToolResult({
          taskId,
          runId: entry.req.runId,
          toolCallId,
          content: "cancelled",
        });
      }
      entry.resolveCursor({ outcome: "cancelled" });
    } else {
      entry.resolve({
        answers: entry.req.questions.map(() => ({ selected: [], custom: reason })),
      });
    }
    fanoutResolved(entry.req);
  }
  for (const [id, entry] of tmuxPrompts) {
    if (entry.req.taskId !== taskId) continue;
    tmuxPrompts.delete(id);
    // Sentinel — the run is being torn down; nothing is sent to its host.
    entry.resolve({ key: "__cancelled__" });
    fanoutResolved(entry.req);
  }
  for (const [id, entry] of fxPermissions) {
    if (entry.req.taskId !== taskId) continue;
    deleteFxPermission(id, entry);
    // Unblocks the fx-acp driver's awaiter — it answers fx's RPC with
    // `outcome: "cancelled"` instead of ever registering a resolved pick.
    entry.resolve({ cancelled: true });
    fanoutResolved(entry.req);
  }
}

export function listPendingForTask(taskId: string): AnyRequest[] {
  const out: AnyRequest[] = [];
  for (const e of askQuestions.values()) if (e.req.taskId === taskId) out.push(e.req);
  for (const e of tmuxPrompts.values()) if (e.req.taskId === taskId) out.push(e.req);
  for (const e of fxPermissions.values()) if (e.req.taskId === taskId) out.push(e.req);
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

/** Cheap counter used by `tasks.list()` / `tasks.get()` to surface the
 *  pending-interaction badge on each kanban card without serializing the
 *  full payloads. Linear scan over the small in-memory Maps. */
export function countPendingForTask(taskId: string): number {
  let n = 0;
  for (const e of askQuestions.values()) if (e.req.taskId === taskId) n++;
  for (const e of tmuxPrompts.values()) if (e.req.taskId === taskId) n++;
  for (const e of fxPermissions.values()) if (e.req.taskId === taskId) n++;
  return n;
}

/** Grouped counts of pending interactions across every task in one pass over
 *  both in-memory maps — used by `tasks.list()` so the 2s `/tasks` poll does
 *  a single scan instead of calling `countPendingForTask` per task row. */
export function pendingCountsByTask(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of askQuestions.values()) {
    counts.set(e.req.taskId, (counts.get(e.req.taskId) ?? 0) + 1);
  }
  for (const e of tmuxPrompts.values()) {
    counts.set(e.req.taskId, (counts.get(e.req.taskId) ?? 0) + 1);
  }
  for (const e of fxPermissions.values()) {
    counts.set(e.req.taskId, (counts.get(e.req.taskId) ?? 0) + 1);
  }
  return counts;
}

/** Test-only handle for asserting the registry state. */
export const __testing = {
  /** Install (or clear with null) the claim gate; returns the previous one. */
  setOpencodeAskClaimGate(fn: ((cardId: string) => Promise<void>) | null) {
    const prev = opencodeAskClaimGate;
    opencodeAskClaimGate = fn;
    return prev;
  },
  opencodeIndexSizes: () => ({ perm: opencodePermByRequest.size, ask: opencodeAskByForm.size }),
  antigravityIndexSize: () => antigravityAskByRequest.size,
  askQuestionsSize: () => askQuestions.size,
  tmuxPromptsSize: () => tmuxPrompts.size,
  fxPermissionsSize: () => fxPermissions.size,
  /** Clears the registry. The broadcasters stay as installed: they are the
   *  process-wide bridges orchestrator.ts installs once at load, and resetting
   *  them here silently detached the global `interaction` events for every
   *  later test file in the same `bun test` process. A test that overrides a
   *  broadcaster restores it through the setter's returned previous fn. */
  reset() {
    askQuestions.clear();
    cursorAskByTool.clear();
    opencodePermByRequest.clear();
    opencodeAskByForm.clear();
    antigravityAskByRequest.clear();
    opencodeAskClaimGate = null;
    tmuxPrompts.clear();
    fxPermissions.clear();
    hostServedCursorRuns.clear();
  },
};
