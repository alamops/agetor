/**
 * Antigravity via `agy acp`: one `agy acp` child per turn, NDJSON JSON-RPC on
 * stdio (docs/architecture/harness-antigravity.md). No terminal session, no `-p`, no
 * stream-json: the unmodified `agy` is wrapped through its own ACP server
 * (docs/specs/antigravity-acp-compliance.md, amendments).
 *
 * The child is reached through an `AcpTransport` (`acp-host-transport.ts`): by
 * default a direct `coreSpawn` child that dies with the core, or an agent host
 * that keeps it running while the core is away. With a host, a restarted core
 * replays the host log through THIS code, so there is one parser and one settle
 * path, live or recovered (docs/plans/agent-host-claude-sdk.md §3.1, T50).
 *
 * What this driver guarantees (each is pinned by antigravity-acp.test.ts):
 *
 * - **The driver never allows anything itself.** `session/request_permission`
 *   becomes a card (`registerFxPermission`, `harness: "antigravity"`) that the
 *   card route answers. The driver itself answers only `cancelled`, on a
 *   teardown or a failed card registration. There is no timer and no
 *   auto-allow in any mode, and none on a host either: the launch policy is
 *   `{kind: "none"}` for every mode (`antigravityHostAcpPolicy`), so a request
 *   with no core connected waits, and comes back as a card through the replay.
 * - **Fail closed.** A mode that agy doesn't list, a failed `session/set_mode`,
 *   a model the session doesn't offer, a missing key or a failed `authenticate`
 *   ends the run before `session/prompt`; nothing falls back to a more
 *   permissive setting.
 * - **Only allowlisted ACP methods** are ever sent (`ALLOWED_OUTGOING_METHODS`).
 *   None asks for tier, quota or usage: the context chip is the `usage_update`
 *   agy pushes, and the tier name is read off the session result it returns.
 * - **Nothing waits forever on agetor.** Every question form still open is
 *   answered `cancel`, and every steer is accounted for, before `done`
 *   resolves, whether the turn ended by reply, error, Stop or child exit.
 * - **Key classes authenticate explicitly** (`gemini-api-key`, or
 *   `agent-platform` for Enterprise) and never with `oauth-personal`; a Google
 *   account never calls `authenticate` at all (agy reads its own login).
 * - **A key is kept out of the host log.** The host replaces every string of the
 *   launch's `redact` list (`antigravityRedactStrings`: the key values of the
 *   environment) in each line the agent writes, and the frozen driver options
 *   hold no environment. A key the agent writes in pieces can leave a part
 *   behind (the limits are listed at `makeStreamRedactor`).
 *
 * Session continuity: `session/resume`, then `session/load` (its replay is
 * dropped until the result line), then `session/new` with a status line.
 * `session/load` replays the prior transcript as `session/update`s before its
 * result, and `session/new` can emit updates during the handshake; those lines
 * are dropped until that result line is seen. The gate opens on the result line
 * itself, so a later line in the same stdout chunk is this turn's own update.
 *
 * Modes and models are discovered at run time from the session result; what
 * agy 1.5.22 sends (and every shape below: elicitation forms, steering,
 * `invoke_subagent`, the tier) is recorded in
 * docs/plans/antigravity-acp-compliance-spike/results/VERDICTS.md.
 *
 * Steering over a host: a steer is a second `session/prompt` that carries its
 * `queued_inputs` id, so the host log records it and a replay hands it back to
 * `steer` at the same place (a bare `end_turn` that only acknowledges a later
 * prompt is therefore not taken for the end of the turn, in a replay either).
 * The request order is versioned: `ANTIGRAVITY_HANDSHAKE_ORDERS` holds the
 * order of every driver version and the run's frozen `version` picks it, so a
 * run started under an older order is replayed in the order its log holds
 * (§3.1 rule 5).
 *
 * Determinism under replay: every row's id is a function of the run and of the
 * host log record it came from (`antigravity-events.ts`), never of a counter
 * shared with another run, a clock or a random number. A message that is still
 * half received when the core lets go of the transport is dropped, not flushed
 * under its final id: `INSERT OR IGNORE` would keep the cut-off row (F37).
 */
import { lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { AGY_INTERNAL_FLAGS, ANTIGRAVITY_SIGN_IN_HINT } from "../shared/antigravity-gate.ts";
import type { AntigravitySignInClass } from "../shared/antigravity-gate.ts";
import { FX_USAGE_STATUS_PREFIX } from "../shared/types.ts";
import {
  createAcpHostTransport,
  createDirectAcpTransport,
  readFirstPromptMsg,
  type AcpFrozenDriver,
  type AcpHostLaunchOptions,
  type AcpHostTransport,
  type AcpLineMeta,
  type AcpLogOnlyFallback,
  type AcpTransport,
} from "./acp-host-transport.ts";
import {
  AntigravityRowIds,
  antigravityCardId,
  antigravityPlanToolData,
  antigravityRowLineUuid,
  antigravityToolLineUuid,
  antigravityToolResultData,
  antigravityToolUseData,
} from "./antigravity-events.ts";
import { httpMcpCapable, mcpSecrets, type AcpMcpServerHttp } from "./acp-mcp.ts";
import { type ChunkHandler, type SpawnedAgent } from "./agent-types.ts";
import { dataDir } from "./db-path.ts";
import { queuedInputs, runs } from "./db-async.ts";
import { forgetTodoRows } from "./todo-rows-cache.ts";
import type { AcpAutoReply } from "./host/protocol.ts";
import { makeRedactor } from "./host/pipe-mode.ts";
import { readHostState } from "./host/registry.ts";
import {
  cancelPendingForTask,
  registerFxPermission,
  type FxPermissionAnswer,
  type FxPermissionMode,
  type FxPermissionOption,
  type FxPermissionToolCall,
} from "./interactions.ts";
import { appendAndEmit } from "./run-emit-queue.ts";

/** Prompt marker the fake driver blocks on: raises one permission card. */
export const FAKE_ANTIGRAVITY_PERMISSION_PROMPT_MARKER = "__agetor_fake_antigravity_permission__";

/** The oldest `agy` whose ACP server this driver supports. The ordering of
 *  `session/load` replay and result lines depends on it. */
export const ANTIGRAVITY_ACP_MIN_VERSION = "1.5.15";

/** Every JSON-RPC request or notification this driver may send. The list is
 *  the whole surface: no tier, quota or usage call exists in it. */
export const ALLOWED_OUTGOING_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "authenticate",
  "session/new",
  "session/resume",
  "session/load",
  "session/set_mode",
  "session/set_model",
  "session/set_config_option",
  "session/prompt",
  "session/cancel",
]);

const INITIALIZE_TIMEOUT_MS = 30_000;
/** `session/new` can do a login round trip; give it room. */
const SESSION_TIMEOUT_MS = 60_000;
const SETUP_TIMEOUT_MS = 30_000;
/** The largest follow-up sent into a running turn (fx's per-message steering
 *  limit); a larger one is declined and the caller queues it. */
const STEER_MAX_BYTES = 64 * 1024;
/** Caps on a question form, which is agent-written; one over any of them is
 *  declined rather than cut, since keys and values are answered back. */
const MAX_ELICITATION_FIELDS = 8;
const MAX_ELICITATION_OPTIONS = 50;
/** The message, a question and an option's description. */
const MAX_ELICITATION_TEXT_CHARS = 4_000;
/** A property key, an option's label and value. */
const MAX_ELICITATION_NAME_CHARS = 500;
/** A subagent's title (OpenCode's cap) and its prompt (the session imports'). */
const MAX_SUBAGENT_TITLE_CHARS = 100;
const MAX_SUBAGENT_PROMPT_CHARS = 100 * 1024;

let killGraceMs = 2_000;
let termGraceMs = 2_000;

/** Test seam: shorten the Stop / teardown grace periods. */
export const __testing = {
  /** The pure schema mapper, for its table test. */
  elicitationFields(schema: unknown): AntigravityAskField[] | null {
    return elicitationFields(schema);
  },
  setGraceMs(kill: number, term: number): () => void {
    const prev = [killGraceMs, termGraceMs] as const;
    killGraceMs = kill;
    termGraceMs = term;
    return () => {
      killGraceMs = prev[0];
      termGraceMs = prev[1];
    };
  },
  liveCount(): number {
    return liveAgents.size;
  },
  /** Whether this task's child is still registered (a per-task check: the
   *  registry is process-wide, so a test must not assert its total). */
  isLive(taskId: string): boolean {
    return liveAgents.has(taskId);
  },
};

/** One question of an `elicitation/create` form. */
export interface AntigravityAskField {
  /** The schema property name, e.g. `q1`. */
  key: string;
  /** The property `title`, else the key. */
  question: string;
  /** `type: "array"`: several options may be picked. */
  multiple: boolean;
  /** Takes typed text: a plain field, or a declared `<key>_other`. */
  custom: boolean;
  /** From `oneOf` / `anyOf` `{const,title}`, or `enum`; Yes/No for a boolean. */
  options: Array<{ value: string; label: string; description?: string }>;
  /** Typed text is sent under this property (agy's `<q>_other`). */
  otherKey?: string;
  type: "string" | "number" | "integer" | "boolean" | "array";
}

export interface AntigravityElicitation {
  /** agy's JSON-RPC request id. Unique within one run only: each turn is its
   *  own child, whose ids start again. */
  requestId: string;
  /** The card's id: a function of the run and the request id, so the card of a
   *  request that is replayed is the same card (`antigravityCardId`). The driver
   *  always sets it; T60 makes `registerAntigravityAskQuestions` use it. */
  cardId?: string;
  message: string;
  fields: AntigravityAskField[];
}

export type AntigravityElicitationReply =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" }
  | { action: "cancel" };

/** An `invoke_subagent` call. agy reports the launch only: no child text and
 *  no child-done signal, so "finished" is sent when the turn ends (or at once
 *  when the launch call itself failed). */
export type AntigravitySubagentEvent =
  | { phase: "started"; toolCallId: string; title: string; prompt: string }
  | { phase: "finished"; toolCallId: string; status: "completed" | "failed" };

/** The antigravity handle. Unlike fx's `steer`, it answers once agy has taken
 *  the text. */
export type AntigravitySpawnedAgent = Omit<SpawnedAgent, "steer"> & {
  /**
   * Send `text` into the running turn. Resolves `true` once agy acknowledges
   * it, and `false` (the caller queues the text itself) when there is no turn
   * to steer, agy refuses it, or the turn ends without taking it. Always
   * settled before `done` resolves. There is no deadline: a text handed back
   * while agy may still take it would be sent twice.
   *
   * A text acknowledged and then lost with the turn goes to `onSteerDropped`
   * instead, so each text comes back through at most one of the two.
   *
   * `msg` is the text's `queued_inputs` id. Over a host it is required, because
   * the host log records it and a replay hands the steer back by it; without
   * it, or while a replay is running, a host run answers `false` and the
   * caller queues the text. A host run that is detached (`dispose`) leaves
   * pending steers unresolved: the core that asked is gone.
   */
  steer(text: string, msg?: string): Promise<boolean>;
};

export interface AntigravityAcpLaunch {
  taskId: string;
  runId: string;
  /** `[bin, "acp", ...]` from `buildCommand`. The direct child's command line and environment: a launch with a
   *  `transport` has them in its host already. */
  argv?: string[];
  env?: Record<string, string>;
  cwd: string;
  promptText: string;
  /** Agetor's mode id (`ask` | `askAll` | `plan` | `auto` | `yolo`). */
  mode: string;
  /** The agy ACP mode id for `session/set_mode`; null means none (Full access). */
  acpMode: "default" | "accept-edits" | "plan" | "auto" | null;
  signInClass: AntigravitySignInClass;
  /** The composed `<base>-<effort>` id (`antigravityModelArg`). */
  modelId: string;
  baseModel: string;
  effort: string | null;
  /** The task stored no model, so `modelId` is the curated default: a session
   *  that doesn't offer it runs its own current model. A picked model fails
   *  closed instead. */
  modelIsDefault?: boolean;
  /** Which launch of the run's message this host is (1 for the first; a restart is 2): in every row id of a host above the first, so its
   *  records, which number from 1 again, do not collide with the first host's rows. Default 1 (an earlier build's ids). */
  hostOrdinal?: number;
  /** Strings replaced with `[redacted]` in a block of text once its deltas are joined, on top of the key values of `env`: a reattach
   *  has no `env` (nothing secret is frozen with the host), so the caller that holds the harness's environment passes them. */
  redactStrings?: string[];
  resumeSessionId?: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  /** Answer a question form. Form elicitation is advertised only when this is
   *  set; without it agy asks in chat. It must register its card before it
   *  returns, so that ending the turn (`cancelPendingForTask`) clears it. */
  onQuestion?: (q: AntigravityElicitation) => Promise<AntigravityElicitationReply>;
  /** The account's tier name, e.g. "Google AI Pro", when the session says. */
  onTier?: (tier: string) => void;
  onSubagent?: (e: AntigravitySubagentEvent) => void;
  /** Steers `steer` had resolved `true` for that the turn ended without
   *  completing (Stop, an error, the child's exit). Called at most once, before
   *  `done` resolves. */
  onSteerDropped?: (texts: string[]) => void;
  /** The tools of a project's orchestrator. */
  mcpServers?: AcpMcpServerHttp[];
  /** How the child is reached. Default: today's direct `coreSpawn` child. */
  transport?: AcpTransport;
  /** Raises the card of a permission request. Default: `registerFxPermission` (the card id is chosen there). */
  registerPermission?: AntigravityRegisterPermission;
  /** The driver version the run was frozen with: it picks the request order (`ANTIGRAVITY_HANDSHAKE_ORDERS`).
   *  Default: this code's own version. */
  driverVersion?: number;
  /** The request order of each driver version. Tests give another table; production uses `ANTIGRAVITY_HANDSHAKE_ORDERS`. */
  handshakeOrders?: AntigravityHandshakeOrders;
  /** Advertise form elicitation in `initialize`. Default: whether `onQuestion` is set. A host run advertises what it
   *  was frozen with, so a run replayed or continued by another core asks the agent for the same things. */
  advertiseElicitation?: boolean;
}

/** Registers the card of one permission request. `cardId` is stable across replays (T60 wires it into
 *  `interactions.ts`, which today picks a random id). */
export type AntigravityRegisterPermission = (args: {
  cardId: string;
  taskId: string;
  runId: string;
  toolCall: FxPermissionToolCall;
  options: FxPermissionOption[];
  mode: FxPermissionMode;
  harness: "antigravity";
}) => { answer: Promise<FxPermissionAnswer> };

const defaultRegisterPermission: AntigravityRegisterPermission = ({ cardId: _cardId, ...args }) => registerFxPermission(args);

/** One `session/prompt` on the wire: the turn's own first, then one per steer. */
interface PromptEntry {
  text: string;
  state: "open" | "answered" | "failed";
  /** Its own reply arrived and the turn was not cancelled. */
  delivered: boolean;
  /** Null for the turn's own prompt. */
  steer: {
    /** What `steer()` resolved to; undefined while pending. */
    outcome: boolean | undefined;
    resolve: (ok: boolean) => void;
  } | null;
}

/** A JSON-RPC error reply, carrying its code and the log record it came from (the ids of the rows it causes depend on it). */
class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
    readonly seq: number,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** Thrown into the handshake's awaits when the driver stops following it (log-only, detached, settled). */
class HandshakeAbandoned extends Error {
  constructor() {
    super("antigravity acp: the handshake was abandoned");
    this.name = "HandshakeAbandoned";
  }
}

/** A reply: its result, and the log record it came from. */
interface RpcReply {
  result: unknown;
  seq: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** `x.y.z` out of a version string; null when there isn't one. */
export function parseSemver(v: string | undefined): [number, number, number] | null {
  if (!v) return null;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** True when `have` is older than `floor`. An unparseable version is not older. */
export function versionBelow(have: string | undefined, floor: string): boolean {
  const a = parseSemver(have);
  const b = parseSemver(floor);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]!;
  }
  return false;
}

/** An error that means "not signed in" rather than a protocol fault. */
export function looksLikeAuthError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof RpcError && err.code === -32000) return true;
  return /auth|sign.?in|log.?in|credential/i.test(err.message);
}

function chunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === "string") return content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  if (typeof update.text === "string") return update.text;
  return "";
}

/**
 * One row per message: deltas and whole chunks both fold into one assistant (or thinking) row, flushed when the
 * kind changes, a tool call or plan arrives, or the turn ends. A row's id names the host log record its first delta
 * came from (`antigravity-events.ts`), so a replay of the same log derives the same id. A block still open when the
 * core lets go is dropped (F37).
 */
class TurnText {
  private assistant = "";
  private assistantSeq = 0;
  private thinking = "";
  private thinkingSeq = 0;

  constructor(
    private readonly ids: AntigravityRowIds,
    private readonly emit: ChunkHandler,
    /** Applied to a block once its deltas are joined: a key the model quotes back arrives split across `agent_message_chunk` lines. A host
     *  hides the pieces before it logs them (`makeStreamRedactor`); this is what covers an agent with no host (a direct child). */
    private readonly redact: (text: string) => string = (t) => t,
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
    const data = this.assistant;
    this.assistant = "";
    this.emit("assistant", this.redact(data), this.ids.next("assistant", this.assistantSeq));
  }

  private flushThinking(): void {
    if (!this.thinking) return;
    const data = this.thinking;
    this.thinking = "";
    this.emit("thinking", this.redact(data), this.ids.next("thinking", this.thinkingSeq));
  }
}

function normalizePlanStatus(v: unknown): "pending" | "in_progress" | "completed" {
  const s = typeof v === "string" ? v.toLowerCase() : "";
  if (s === "completed" || s === "done" || s === "complete") return "completed";
  if (s === "in_progress" || s === "in-progress" || s === "active" || s === "running") return "in_progress";
  return "pending";
}

function permissionOptionsFrom(params: unknown): FxPermissionOption[] {
  if (!isRecord(params) || !Array.isArray(params.options)) return [];
  const out: FxPermissionOption[] = [];
  for (const raw of params.options) {
    if (!isRecord(raw)) continue;
    const optionId = asString(raw.optionId);
    if (!optionId) continue;
    out.push({
      optionId,
      name: asString(raw.name) ?? optionId,
      ...(asString(raw.kind) ? { kind: asString(raw.kind) } : {}),
    });
  }
  return out;
}

function permissionToolCallFrom(params: unknown): FxPermissionToolCall {
  const tc = isRecord(params) && isRecord(params.toolCall) ? params.toolCall : {};
  return {
    toolCallId: asString(tc.toolCallId) ?? "",
    ...(asString(tc.title) ? { title: asString(tc.title) } : {}),
    ...(asString(tc.kind) ? { kind: asString(tc.kind) } : {}),
    ...(tc.rawInput !== undefined ? { rawInput: tc.rawInput } : {}),
  };
}

/** Ids from an `availableModels`-shaped list (`modelId` or `id`). */
function idsOf(list: unknown, ...keys: string[]): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item === "string") {
      out.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    for (const k of keys) {
      const v = asString(item[k]);
      if (v) {
        out.push(v);
        break;
      }
    }
  }
  return out;
}

interface ConfigOption {
  id: string;
  category?: string;
  values: string[];
  currentValue?: string;
}

/** ACP `configOptions`: a select's `options` are flat `{value}` rows or groups of them. */
function configOptionsOf(sessionResult: unknown): ConfigOption[] {
  if (!isRecord(sessionResult) || !Array.isArray(sessionResult.configOptions)) return [];
  const out: ConfigOption[] = [];
  for (const raw of sessionResult.configOptions) {
    if (!isRecord(raw)) continue;
    const id = asString(raw.id);
    if (!id) continue;
    const values: string[] = [];
    const walk = (list: unknown): void => {
      if (!Array.isArray(list)) return;
      for (const o of list) {
        if (!isRecord(o)) continue;
        const v = asString(o.value);
        if (v) values.push(v);
        if (Array.isArray(o.options)) walk(o.options);
      }
    };
    walk(raw.options);
    out.push({
      id,
      ...(asString(raw.category) ? { category: asString(raw.category) } : {}),
      values,
      ...(asString(raw.currentValue) ? { currentValue: asString(raw.currentValue) } : {}),
    });
  }
  return out;
}

/** The choices a property lists. Undefined when it lists none, null when it
 *  lists something that isn't a flat set of values. */
function choicesOf(prop: Record<string, unknown>): AntigravityAskField["options"] | null | undefined {
  const list = prop.oneOf ?? prop.anyOf ?? prop.enum;
  if (list === undefined) return undefined;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_ELICITATION_OPTIONS) return null;
  const fromEnum = prop.oneOf === undefined && prop.anyOf === undefined;
  const out: AntigravityAskField["options"] = [];
  for (const item of list) {
    const row: Record<string, unknown> | null = fromEnum ? { const: item } : isRecord(item) ? item : null;
    const value = row?.const;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
    const label = asString(row!.title) ?? String(value);
    const description = asString(row!.description);
    if (Math.max(String(value).length, label.length) > MAX_ELICITATION_NAME_CHARS) return null;
    if (description && description.length > MAX_ELICITATION_TEXT_CHARS) return null;
    out.push({ value: String(value), label, ...(description ? { description } : {}) });
  }
  return out;
}

/**
 * The questions of a flat `requestedSchema`, or null when it can't be shown as
 * a form: a nested object, a list without choices, no question at all, or one
 * over a `MAX_ELICITATION_*` cap. agy adds an optional `<q>_other` string beside
 * each choice question; it is folded into `<q>` as its typed-text option, so the
 * limit counts questions.
 */
function elicitationFields(schema: unknown): AntigravityAskField[] | null {
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  if (schema.type !== undefined && schema.type !== "object") return null;
  const props = new Map<string, Record<string, unknown>>();
  for (const [key, prop] of Object.entries(schema.properties)) {
    if (!isRecord(prop)) return null;
    props.set(key, prop);
  }
  const hasChoices = (p: Record<string, unknown>): boolean =>
    p.type === "boolean" || p.type === "array" || choicesOf(p) !== undefined;
  const isOtherOfAQuestion = (key: string, prop: Record<string, unknown>): boolean => {
    if (!key.endsWith("_other") || prop.type !== "string" || hasChoices(prop)) return false;
    const base = props.get(key.slice(0, -"_other".length));
    return base !== undefined && hasChoices(base);
  };

  const fields: AntigravityAskField[] = [];
  for (const [key, prop] of props) {
    if (isOtherOfAQuestion(key, prop)) continue;
    const other = props.get(`${key}_other`);
    const otherKey = other && isOtherOfAQuestion(`${key}_other`, other) ? `${key}_other` : undefined;
    const question = asString(prop.title) || key;
    if (key.length > MAX_ELICITATION_NAME_CHARS || question.length > MAX_ELICITATION_TEXT_CHARS) return null;
    const base = { key, question, ...(otherKey ? { otherKey } : {}) };
    const choices = choicesOf(prop);
    const type = prop.type ?? (choices ? "string" : undefined);
    if (type === "array") {
      const items = isRecord(prop.items) ? choicesOf(prop.items) : undefined;
      if (!items) return null;
      fields.push({ ...base, multiple: true, custom: otherKey !== undefined, options: items, type });
    } else if (type === "boolean") {
      const options = [
        { value: "true", label: "Yes" },
        { value: "false", label: "No" },
      ];
      fields.push({ ...base, multiple: false, custom: otherKey !== undefined, options, type });
    } else if (type === "string" || type === "number" || type === "integer") {
      if (choices === null) return null;
      const custom = choices === undefined || otherKey !== undefined;
      fields.push({ ...base, multiple: false, custom, options: choices ?? [], type });
    } else {
      return null;
    }
  }
  return fields.length > 0 && fields.length <= MAX_ELICITATION_FIELDS ? fields : null;
}

/** `text` cut to `max` characters, never through a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}...`;
}

/** `_meta.antigravity.tier.name` of a session result: the only `_meta` read. */
function tierNameOf(sessionResult: unknown): string | undefined {
  const meta = isRecord(sessionResult) && isRecord(sessionResult._meta) ? sessionResult._meta : {};
  const own = isRecord(meta.antigravity) ? meta.antigravity : {};
  return isRecord(own.tier) ? asString(own.tier.name) || undefined : undefined;
}

/** A `tool_call` (or update) that launches one of agy's own subagents. */
function isSubagentLaunch(update: Record<string, unknown>): boolean {
  return update.name === "invoke_subagent" || update.title === "Run invoke_subagent";
}

function liveToolName(update: Record<string, unknown>): string {
  return asString(update.title) ?? asString(update.kind) ?? "tool";
}

/** Live children by task id, so a delete / archive / switch can stop one. */
const liveAgents = new Map<string, { kill: () => void }>();

/** Version 1's request order: `initialize`; `authenticate` (a key class only); the session open; `session/set_mode`;
 *  the model (`session/set_model` or `session/set_config_option`); then `session/prompt`. */
export const ANTIGRAVITY_ACP_DRIVER_VERSION = 1;

/** One step of the handshake before `session/prompt`. */
export type AntigravityHandshakeStep = "initialize" | "authenticate" | "session" | "mode" | "model";
export type AntigravityHandshakeOrders = Readonly<Record<number, readonly AntigravityHandshakeStep[]>>;

/** The request order of every driver version this code can still reproduce. A change of order is a new version with
 *  a new entry here; the entries of older versions stay, so a run frozen under one is replayed in its own order
 *  (the log holds those requests in that order, and the walk waits for each, F34). */
export const ANTIGRAVITY_HANDSHAKE_ORDERS: AntigravityHandshakeOrders = {
  1: ["initialize", "authenticate", "session", "mode", "model"],
};

/** The order of `version`; a version with no entry (only the current one can lack it) gets the current order. */
export function antigravityHandshakeOrder(
  version: number,
  orders: AntigravityHandshakeOrders = ANTIGRAVITY_HANDSHAKE_ORDERS,
): readonly AntigravityHandshakeStep[] {
  const own = orders[version];
  if (own) return own;
  const current = orders[ANTIGRAVITY_ACP_DRIVER_VERSION];
  if (!current) throw new RangeError(`no handshake order for the current Antigravity driver version ${ANTIGRAVITY_ACP_DRIVER_VERSION}`);
  return current;
}

/** The environment variable that holds an API-key account's key. */
const GEMINI_API_KEY_ENV = "GEMINI_API_KEY";

/** An API-key account whose key is missing or blank: it fails closed, before `authenticate` is sent and before a host
 *  is started. */
export function antigravityApiKeyMissing(signInClass: AntigravitySignInClass, env: Record<string, string> | undefined): boolean {
  if (signInClass !== "api-key") return false;
  const key = env?.[GEMINI_API_KEY_ENV];
  return typeof key !== "string" || key.trim() === "";
}

const API_KEY_MISSING_MESSAGE = "Antigravity: this account is set to a Gemini API key but GEMINI_API_KEY is empty.";

/** The refusal of an argv that carries a Google-internal flag, or null when it is clean. */
function internalFlagRefusal(argv: readonly string[] | undefined): string | null {
  const bad = argv?.find((a) => AGY_INTERNAL_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
  return bad ? `antigravity acp: refusing to start with the Google-internal flag ${bad}` : null;
}

/** Does `result` look like the result of `session/new`, `session/resume` or `session/load`? Log-only mode cannot see
 *  which request a reply answers, and the transport names only `new` and `load` replies. */
function looksLikeSessionResult(result: unknown): boolean {
  if (!isRecord(result)) return false;
  return typeof result.sessionId === "string" || isRecord(result.modes) || isRecord(result.models) || Array.isArray(result.configOptions);
}

export function spawnAntigravityViaAcp(opts: AntigravityAcpLaunch): AntigravitySpawnedAgent {
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  const ids = new AntigravityRowIds(opts.runId, opts.hostOrdinal);
  const text = new TurnText(ids, opts.onChunk, makeRedactor([...antigravityRedactStrings(opts.env ?? {}), ...(opts.redactStrings ?? [])]));
  let settled = false;
  let killed = false;
  let userCancelled = false;
  /** The core let go of the transport: nothing more is emitted and nothing settles. */
  let detached = false;
  /** The handshake was abandoned: lines are only mapped (§3.1 rule 5). */
  let logOnly = false;
  let sessionId: string | null = null;
  let promptInFlight = false;
  let nextId = 1;
  let acceptSessionUpdates = false;
  let sessionRpcId: number | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let termTimer: ReturnType<typeof setTimeout> | null = null;
  let exited = false;
  /** The log record the line being handled came from; ids of rows that need one without a line of their own use it. */
  let curSeq = 0;
  /** `session/cancel`s `settle` wrote itself, and how many of the log's were matched to them (a replay's `cancel`
   *  hook is told of every recorded `session/cancel`: only a Stop is one). */
  let selfCancelsWritten = 0;
  let selfCancelsReplayed = 0;
  /** Log-only: prompt replies that were not errors. */
  let okPromptReplies = 0;
  const toolPayload = new Map<string, string>();
  const toolNames = new Map<string, string>();
  const resultEmitted = new Set<string>();
  const pending = new Map<number, { resolve: (v: RpcReply) => void; reject: (e: Error) => void }>();
  /** `session/prompt` requests by id: their replies are handled where they are read, so the turn ends on its line. */
  const promptReplies = new Map<number, PromptEntry>();
  /** `session/prompt`s in send order. */
  const prompts: PromptEntry[] = [];
  /** Open question forms: calling one replies `cancel`. */
  const openForms = new Set<() => void>();
  /** `invoke_subagent` calls, true once "finished" was sent. */
  const subagents = new Map<string, boolean>();
  /** A permission was rejected and no assistant text has followed it. */
  let silentAfterReject = false;
  /** Rewrites of started rows waiting for the end of a replay, by line uuid (the last body wins). */
  const deferredRewrites = new Map<string, string>();
  /** The running handshake-step timers, so an abandoned handshake leaves none behind. */
  const stepTimers = new Set<ReturnType<typeof setTimeout>>();

  /** A caller's callback must not break the turn. */
  const notify = (label: string, call: () => void): void => {
    try {
      call();
    } catch (err) {
      console.error(`[agetor] antigravity ${label} handler failed:`, err);
    }
  };

  const refuse = (message: string): AntigravitySpawnedAgent => {
    try {
      opts.onChunk("status", message, ids.next("status", 0));
      opts.onChunk("stderr", message, ids.next("stderr", 0));
    } catch {
      /* a chunk handler must not keep the turn alive */
    }
    return { kill() {}, steer: () => Promise.resolve(false), done: Promise.resolve(1) };
  };

  // Checked before a child exists, whoever built the argv.
  const refused = internalFlagRefusal(opts.argv);
  if (refused) return refuse(refused);

  let transport: AcpTransport;
  if (opts.transport) transport = opts.transport;
  else if (opts.argv && opts.env) transport = createDirectAcpTransport({ argv: opts.argv, cwd: opts.cwd, env: opts.env, label: "antigravity acp" });
  else throw new TypeError("spawnAntigravityViaAcp: pass a transport, or the argv and env of the direct child");

  function writeMsg(msg: unknown, meta?: { msg?: string }): void {
    transport.writeLine(JSON.stringify(msg), meta);
  }

  /** Stops following the handshake: whoever awaits it gets `HandshakeAbandoned`. */
  function abandonHandshake(): void {
    for (const t of stepTimers) clearTimeout(t);
    stepTimers.clear();
    const err = new HandshakeAbandoned();
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
  }

  /** The error of an await the driver no longer follows. */
  const abandoned = (err: unknown): boolean => detached || logOnly || err instanceof HandshakeAbandoned;

  /** The agent is told to stop, then terminated, then killed. Over a host the host's `stop` does all three. */
  function terminateChild(): void {
    if (exited) return;
    try {
      transport.closeStdin();
    } catch {
      /* already closed */
    }
    if (transport.kind === "host") return;
    termTimer = setTimeout(() => {
      if (exited) return;
      try {
        transport.kill("SIGTERM");
      } catch {
        /* gone */
      }
      killTimer = setTimeout(() => {
        if (exited) return;
        try {
          transport.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }, termGraceMs);
      (killTimer as { unref?: () => void }).unref?.();
    }, killGraceMs);
    (termTimer as { unref?: () => void }).unref?.();
  }

  function resolveSteer(entry: PromptEntry, ok: boolean): void {
    const steer = entry.steer;
    if (!steer || steer.outcome !== undefined) return;
    steer.outcome = ok;
    steer.resolve(ok);
  }

  /** Every steer comes back at most once: a pending one resolves `false`, and
   *  one already acknowledged but never completed is reported dropped. */
  function settleSteers(): void {
    const dropped: string[] = [];
    for (const entry of prompts) {
      if (!entry.steer) continue;
      if (entry.steer.outcome === true && !entry.delivered) dropped.push(entry.text);
      resolveSteer(entry, false);
    }
    if (dropped.length > 0) notify("onSteerDropped", () => opts.onSteerDropped?.(dropped));
  }

  function cancelOpenForms(): void {
    for (const cancel of [...openForms]) cancel();
  }

  function finishSubagent(toolCallId: string, status: "completed" | "failed"): void {
    if (subagents.get(toolCallId) !== false) return;
    subagents.set(toolCallId, true);
    notify("onSubagent", () => opts.onSubagent?.({ phase: "finished", toolCallId, status }));
  }

  function settle(code: number): void {
    if (settled || detached) return;
    settled = true;
    promptInFlight = false;
    try {
      text.flush();
    } catch {
      /* a chunk handler must not keep the turn alive */
    }
    for (const toolCallId of subagents.keys()) finishSubagent(toolCallId, code === 0 ? "completed" : "failed");
    // A steer agy hasn't answered may still be unread. Without a cancel it
    // could run as a turn of its own before stdin closes, while the caller
    // sends the same text again as the next turn. (A Stop already cancelled.)
    if (!killed && sessionId && prompts.some((p) => p.steer && p.state === "open")) {
      try {
        selfCancelsWritten++;
        writeMsg({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      } catch {
        /* stdin already closed */
      }
    }
    settleSteers();
    // Before stdin closes, so agy reads the replies.
    cancelOpenForms();
    try {
      cancelPendingForTask(opts.taskId, "cancelled");
    } catch {
      /* the card registry must not keep a dead turn alive */
    }
    const err = new Error("antigravity acp settled");
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
    promptReplies.clear();
    for (const t of stepTimers) clearTimeout(t);
    stepTimers.clear();
    if (liveAgents.get(opts.taskId) === handle) liveAgents.delete(opts.taskId);
    resolveDone(code);
    terminateChild();
  }

  function fail(message: string, seq: number = curSeq): void {
    if (!settled && !detached) {
      try {
        opts.onChunk("status", message, ids.next("status", seq));
      } catch {
        /* same */
      }
      try {
        opts.onChunk("stderr", message, ids.next("stderr", seq));
      } catch {
        /* same */
      }
    }
    settle(1);
  }

  /** Writes one request and returns its id. Only allowlisted methods leave this function. */
  function sendRequest(method: string, params: unknown, meta?: { msg?: string }): number {
    if (!ALLOWED_OUTGOING_METHODS.has(method)) throw new Error(`antigravity acp: method ${method} is not allowed`);
    const id = nextId++;
    if (method === "session/new" || method === "session/load" || method === "session/resume") {
      sessionRpcId = id;
      acceptSessionUpdates = false;
    }
    writeMsg({ jsonrpc: "2.0", id, method, params }, meta);
    return id;
  }

  function sendRpc(method: string, params: unknown): Promise<RpcReply> {
    return new Promise((resolve, reject) => {
      try {
        const id = nextId;
        pending.set(id, { resolve, reject });
        try {
          sendRequest(method, params);
        } catch (err) {
          pending.delete(id);
          throw err;
        }
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** A handshake step that fails after `ms`. The clock starts when sending is on: it is off while a replay runs,
   *  since the reply may be many records away. */
  function step<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let over = false;
      transport.onLive(() => {
        if (over || detached) return;
        const armed: ReturnType<typeof setTimeout> = setTimeout(() => {
          stepTimers.delete(armed);
          reject(new Error(`antigravity acp: ${label} timed out after ${ms}ms`));
        }, ms);
        timer = armed;
        stepTimers.add(armed);
      });
      const end = (): void => {
        over = true;
        if (timer) {
          clearTimeout(timer);
          stepTimers.delete(timer);
        }
      };
      p.then(
        (v) => {
          end();
          resolve(v);
        },
        (err) => {
          end();
          reject(err);
        },
      );
    });
  }

  /* ───────────────────────── session/update mapping ───────────────────── */

  function rewriteNow(uuid: string, data: string): void {
    // Through the run's emit queue: the rewrite lands behind every insert already queued for the run, including the
    // one of the row it rewrites. Posted, not awaited (this path is synchronous).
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
      console.error("[agetor] antigravity tool row rewrite failed:", err);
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

  function trackSubagent(toolCallId: string, update: Record<string, unknown>): void {
    if (!subagents.has(toolCallId)) {
      if (!isSubagentLaunch(update)) return;
      subagents.set(toolCallId, false);
      const input = isRecord(update.rawInput) ? update.rawInput : {};
      notify("onSubagent", () =>
        opts.onSubagent?.({
          phase: "started",
          toolCallId,
          title: clip(asString(input.Role) || asString(input.TypeName) || "subagent", MAX_SUBAGENT_TITLE_CHARS),
          prompt: clip(asString(input.Prompt) ?? "", MAX_SUBAGENT_PROMPT_CHARS),
        }),
      );
    }
    // `completed` only acknowledges the launch.
    if (update.status === "failed") finishSubagent(toolCallId, "failed");
  }

  function onToolCall(update: Record<string, unknown>): void {
    text.flush();
    const toolCallId = asString(update.toolCallId) ?? "";
    if (!toolCallId) return;
    publishTool(toolCallId, liveToolName(update), isRecord(update.rawInput) ? update.rawInput : (update.rawInput ?? {}));
    trackSubagent(toolCallId, update);
  }

  function publishTool(toolCallId: string, name: string, input: unknown): void {
    // A later update often carries no title: keep the name the call started with.
    const known = toolNames.get(toolCallId);
    const useName = name === "tool" && known ? known : name;
    toolNames.set(toolCallId, useName);
    const data = antigravityToolUseData(toolCallId, useName, input);
    const prev = toolPayload.get(toolCallId);
    if (prev === data) return;
    const uuid = ids.tool(toolCallId, "started");
    // Rewrite the started row in place: a second insert would become the
    // last tool_use and hide a later plan or task row.
    if (prev !== undefined) replaceStartedRow(uuid, data);
    toolPayload.set(toolCallId, data);
    opts.onChunk("tool_use", data, uuid);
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
    if (!resultEmitted.has(toolCallId)) {
      if (update.rawInput !== undefined || !toolPayload.has(toolCallId)) {
        publishTool(toolCallId, liveToolName(update), update.rawInput ?? {});
      }
    }
    trackSubagent(toolCallId, update);
    const status = asString(update.status);
    if ((status !== "completed" && status !== "failed") || resultEmitted.has(toolCallId)) return;
    resultEmitted.add(toolCallId);
    opts.onChunk(
      "tool_result",
      antigravityToolResultData(toolCallId, toolResultContent(update), status === "failed"),
      ids.tool(toolCallId, "completed"),
    );
  }

  function onPlan(update: Record<string, unknown>, seq: number): void {
    text.flush();
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const todos = entries
      .filter(isRecord)
      .map((e) => {
        const content = asString(e.content) ?? "";
        return { content, status: normalizePlanStatus(e.status), activeForm: content };
      })
      .filter((t) => t.content.length > 0);
    const lineId = ids.next("plan", seq);
    opts.onChunk("tool_use", antigravityPlanToolData(lineId, todos), lineId);
  }

  /** The context chip. No flush: it must not split the message around it. agy
   *  also sends `used: 0` right after `session/new`, which draws nothing. */
  function onUsage(update: Record<string, unknown>, seq: number): void {
    const { used, size } = update;
    if (typeof used !== "number" || typeof size !== "number" || used <= 0) return;
    opts.onChunk("status", FX_USAGE_STATUS_PREFIX + JSON.stringify({ used, size }), ids.next("status", seq));
  }

  function onUpdate(update: Record<string, unknown>, seq: number): void {
    switch (asString(update.sessionUpdate)) {
      case "agent_message_chunk": {
        const delta = chunkText(update);
        if (delta) silentAfterReject = false;
        text.assistantDelta(delta, seq);
        return;
      }
      case "agent_thought_chunk":
        text.thinkingDelta(chunkText(update), seq);
        return;
      case "tool_call":
        onToolCall(update);
        return;
      case "tool_call_update":
        onToolCallUpdate(update);
        return;
      case "plan":
        onPlan(update, seq);
        return;
      case "usage_update":
        onUsage(update, seq);
        return;
      default:
        // available_commands_update, current_mode_update, config_option_update,
        // session_info_update and anything unknown produce nothing.
        return;
    }
  }

  /* ───────────────────────── agent → client requests ──────────────────── */

  async function handlePermission(id: number | string, params: unknown, meta: AcpLineMeta): Promise<void> {
    // What the log already holds an answer for is not answered again: it was answered while this core was away, or
    // by an earlier replay of the same log.
    const respond = (result: Record<string, unknown>): void => {
      if (meta.answered !== undefined) return;
      try {
        writeMsg({ jsonrpc: "2.0", id, result });
      } catch {
        /* the child is gone */
      }
    };
    const cancelled = { outcome: { outcome: "cancelled" } };
    const options = permissionOptionsFrom(params);
    if (meta.answered !== undefined) {
      // No card and no second answer. What the answer did to the turn is done again: a cancelled card is a Stop of
      // the turn, and a rejection is why agy may end the turn without a word.
      if (meta.answered === "cancelled" && options.length > 0 && !settled) userCancelled = true;
      else if (meta.answered.startsWith("selected:")) {
        const picked = meta.answered.slice("selected:".length);
        silentAfterReject = options.find((o) => o.optionId === picked)?.kind?.startsWith("reject") === true;
      }
      return;
    }
    // A line already in the buffer is parsed after a Stop. Don't raise a card
    // on a turn that is already ending, and never answer "allow" ourselves.
    if (killed || settled || options.length === 0) {
      respond(cancelled);
      return;
    }
    let registered: ReturnType<AntigravityRegisterPermission>;
    try {
      registered = (opts.registerPermission ?? defaultRegisterPermission)({
        cardId: antigravityCardId(opts.runId, "permission", id),
        taskId: opts.taskId,
        runId: opts.runId,
        toolCall: permissionToolCallFrom(params),
        options,
        mode: cardMode(opts.mode),
        harness: "antigravity",
      });
    } catch (err) {
      console.error("[agetor] antigravity permission card registration failed:", err);
      try {
        opts.onChunk("status", "Antigravity asked for a permission and the card could not be shown; the request was declined.", ids.next("status", meta.seq));
      } catch {
        /* same */
      }
      respond(cancelled);
      return;
    }
    const answer = await registered.answer;
    if (settled || detached) return;
    if ("cancelled" in answer) {
      userCancelled = true;
      respond(cancelled);
      return;
    }
    // agy ends the turn without a word after a rejection (see `finishTurn`).
    silentAfterReject = options.find((o) => o.optionId === answer.optionId)?.kind?.startsWith("reject") === true;
    respond({ outcome: { outcome: "selected", optionId: answer.optionId } });
  }

  /** `elicitation/create`: agy's question form. Answered exactly once, and
   *  `cancel` when the turn ends first. */
  function handleElicitation(id: number | string, params: unknown, meta: AcpLineMeta): void {
    let replied = false;
    const answeredBefore = meta.answered !== undefined;
    const reply = (result: AntigravityElicitationReply): void => {
      if (replied) return;
      replied = true;
      openForms.delete(cancel);
      if (answeredBefore) return; // the log holds the answer
      try {
        writeMsg({ jsonrpc: "2.0", id, result });
      } catch {
        /* the child is gone */
      }
    };
    const cancel = (): void => reply({ action: "cancel" });
    const status = (message: string): void => notify("onChunk", () => opts.onChunk("status", message, ids.next("status", meta.seq)));
    if (killed || settled || userCancelled) {
      cancel();
      return;
    }
    const info = isRecord(params) ? params : {};
    const message = asString(info.message) ?? "";
    const fields = info.mode === undefined || info.mode === "form" ? elicitationFields(info.requestedSchema) : null;
    if (!fields || message.length > MAX_ELICITATION_TEXT_CHARS) {
      status("Antigravity asked a question in a form that can't be shown here; it was declined.");
      reply({ action: "decline" });
      return;
    }
    text.flush();
    if (answeredBefore) {
      // Answered while this core was away, or before an earlier replay: no card and no second answer.
      replied = true;
      return;
    }
    openForms.add(cancel);
    const unshown = (err: unknown): void => {
      if (replied) return;
      console.error("[agetor] antigravity question card failed:", err);
      status("Antigravity asked a question and the card could not be shown; it was cancelled.");
      cancel();
    };
    try {
      opts.onQuestion!({ requestId: String(id), cardId: antigravityCardId(opts.runId, "question", id), message, fields }).then((answer) => {
        if (answer.action === "accept" && isRecord(answer.content)) reply({ action: "accept", content: answer.content });
        else if (answer.action === "decline") reply({ action: "decline" });
        else cancel();
      }).catch(unshown);
    } catch (err) {
      unshown(err);
    }
  }

  function handleRequest(id: number | string, method: string, params: unknown, meta: AcpLineMeta): void {
    if (method === "session/request_permission") {
      void handlePermission(id, params, meta);
      return;
    }
    if (method === "elicitation/create" && opts.onQuestion) {
      handleElicitation(id, params, meta);
      return;
    }
    // fs/*, terminal/* and anything else: not advertised, not served. The log may hold our answer already.
    if (meta.answered !== undefined) return;
    try {
      writeMsg({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    } catch {
      /* the child is gone */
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
    if (id !== undefined && hasOutcome) {
      const prompt = promptReplies.get(id as number);
      if (prompt) {
        // The turn ends on this line, not a tick later: its rows carry this record's number, and the lines after it
        // are the same ones to a replay as to a live run.
        promptReplies.delete(id as number);
        if (msg.error) onPromptError(prompt, rpcErrorOf(msg.error, meta.seq));
        else onPromptReply(prompt, msg.result, meta.seq);
        return;
      }
      const waiter = pending.get(id as number);
      if (waiter) {
        pending.delete(id as number);
        if (msg.error) {
          waiter.reject(rpcErrorOf(msg.error, meta.seq));
        } else {
          // Open on this line, not when the await resumes: a live update can
          // share the stdout chunk with the session result and would otherwise
          // be dropped as replay.
          if (id === sessionRpcId) acceptSessionUpdates = true;
          waiter.resolve({ result: msg.result, seq: meta.seq });
        }
        return;
      }
    }
    if (typeof msg.method === "string" && id !== undefined) {
      handleRequest(id as number | string, msg.method, msg.params, meta);
      return;
    }
    if (msg.method === "session/update" && isRecord(msg.params)) {
      // Once settled, anything agy still sends belongs to no turn of ours.
      if (!acceptSessionUpdates || settled) return;
      const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
      onUpdate(update, meta.seq);
    }
  }

  /** Log-only: the handshake is not followed. Updates are mapped, open requests become cards, and the turn ends
   *  when the reply of the last `session/prompt` the log holds is there (a bare `end_turn` that only acknowledges a
   *  later prompt is not it). Steers are not accounted for here: the driver did not send them. */
  function handleLogOnlyLine(msg: Record<string, unknown>, id: unknown, hasOutcome: boolean, meta: AcpLineMeta): void {
    if (typeof msg.method === "string" && id !== undefined) {
      handleRequest(id as number | string, msg.method, msg.params, meta);
      return;
    }
    if (hasOutcome && id !== undefined && !meta.promptReply && !msg.error && (meta.sessionReply || looksLikeSessionResult(msg.result))) {
      // The history `session/load` replays comes before this reply and is not this run's: the gate opens on it.
      acceptSessionUpdates = true;
      const reported = isRecord(msg.result) ? asString(msg.result.sessionId) : undefined;
      sessionId = reported ?? opts.resumeSessionId ?? sessionId;
      if (sessionId) opts.onSessionId?.(sessionId);
      const tier = tierNameOf(msg.result);
      if (tier) notify("onTier", () => opts.onTier?.(tier));
      return;
    }
    if (msg.method === "session/update" && isRecord(msg.params)) {
      if (!acceptSessionUpdates || settled) return;
      const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
      onUpdate(update, meta.seq);
      return;
    }
    if (meta.promptReply && hasOutcome) {
      if (settled) return;
      if (msg.error) {
        // A refused steer is not the turn's end; a turn whose every prompt failed is.
        if (meta.allPromptsReplied === true && okPromptReplies === 0) fail(rpcErrorOf(msg.error, meta.seq).message, meta.seq);
        return;
      }
      okPromptReplies++;
      const result = msg.result;
      const stop = isRecord(result) ? asString(result.stopReason) : undefined;
      const superseded = stop === "end_turn" && !(isRecord(result) && result.usage !== undefined);
      if (superseded && meta.allPromptsReplied !== true) return;
      const cancelled = killed || userCancelled || stop === "cancelled";
      finishTurn(stop, cancelled, meta.seq);
    }
  }

  /* ───────────────────────── stdio plumbing ───────────────────────────── */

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
    exited = true;
    if (termTimer) clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
    if (!settled && !detached) settle(typeof code === "number" ? code : 1);
  });

  /* ───────────────────────── the turn ─────────────────────────────────── */

  /** `session/resume` → `session/load` → `session/new`, in that order. `afterSeq` is the record the "not found" line
   *  is named after when no failed reply is. */
  async function openSession(
    caps: Record<string, unknown>,
    afterSeq: number,
  ): Promise<{ result: unknown; seq: number; resumed: boolean } | null> {
    const base = { cwd: opts.cwd, mcpServers: httpMcpCapable(init) ? (opts.mcpServers ?? []) : [] };
    if (opts.resumeSessionId) {
      let lastSeq = afterSeq;
      const sc = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
      const tries: Array<[string, boolean]> = [
        ["session/resume", sc.resume !== undefined && sc.resume !== null && sc.resume !== false],
        ["session/load", caps.loadSession === true || (sc.load !== undefined && sc.load !== null && sc.load !== false)],
      ];
      for (const [method, supported] of tries) {
        if (!supported) continue;
        try {
          const r = await step(sendRpc(method, { sessionId: opts.resumeSessionId, ...base }), SESSION_TIMEOUT_MS, method);
          return { ...r, resumed: true };
        } catch (err) {
          if (settled) return null;
          if (abandoned(err)) throw err;
          // Not signed in is not "conversation not found": never start fresh on it.
          if (looksLikeAuthError(err)) throw err;
          if (err instanceof RpcError) lastSeq = err.seq;
        }
      }
      opts.onChunk("status", "previous Antigravity conversation not found — starting fresh", ids.next("status", lastSeq));
    }
    const r = await step(sendRpc("session/new", base), SESSION_TIMEOUT_MS, "session/new");
    return { ...r, resumed: false };
  }

  let init: Record<string, unknown> = {};
  let initSeq = 0;
  let opened: { result: unknown; seq: number; resumed: boolean } | null = null;

  async function initialize(): Promise<boolean> {
    const r = await step(
      sendRpc("initialize", {
        protocolVersion: 1,
        // Form elicitation only when a card can show it; otherwise agy asks
        // in chat. No fs or terminal.
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...((opts.advertiseElicitation ?? opts.onQuestion !== undefined) ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: { name: "agetor", version: pkg.version },
      }),
      INITIALIZE_TIMEOUT_MS,
      "initialize",
    );
    if (settled) return false;
    init = isRecord(r.result) ? r.result : {};
    initSeq = r.seq;
    const agentInfo = isRecord(init.agentInfo) ? init.agentInfo : {};
    const version = asString(agentInfo.version);
    if (versionBelow(version, ANTIGRAVITY_ACP_MIN_VERSION)) {
      fail(`Antigravity ${version} is too old for ACP: update agy to ${ANTIGRAVITY_ACP_MIN_VERSION} or later.`, r.seq);
      return false;
    }
    return true;
  }

  async function authenticate(): Promise<boolean> {
    if (opts.signInClass === "google-account") return true; // agy reads its own login; no call
    const methods = idsOf(init.authMethods, "id", "methodId");
    const methodId = opts.signInClass === "enterprise" ? "agent-platform" : "gemini-api-key";
    // A host launch checked the key before it started the host; the frozen options hold no environment.
    if (opts.env !== undefined && antigravityApiKeyMissing(opts.signInClass, opts.env)) {
      fail(API_KEY_MISSING_MESSAGE, initSeq);
      return false;
    }
    if (!methods.includes(methodId)) {
      fail(`Antigravity: this version of agy doesn't offer the "${methodId}" sign-in; update agy.`, initSeq);
      return false;
    }
    try {
      await step(sendRpc("authenticate", { methodId }), SETUP_TIMEOUT_MS, "authenticate");
    } catch (err) {
      if (settled || abandoned(err)) return false;
      fail(`Antigravity: sign-in with ${methodId} failed (${err instanceof Error ? err.message : String(err)}).`, err instanceof RpcError ? err.seq : initSeq);
      return false;
    }
    return true;
  }

  async function openTheSession(): Promise<boolean> {
    const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
    try {
      opened = await openSession(caps, initSeq);
    } catch (err) {
      if (settled || abandoned(err)) return false;
      if (looksLikeAuthError(err)) {
        // `agy acp --login` is the Google-account sign-in; an API-key or
        // Enterprise account signs in through `authenticate` and its own
        // credentials, so that advice would send the person the wrong way.
        fail(
          opts.signInClass === "google-account"
            ? `Antigravity isn't signed in. ${ANTIGRAVITY_SIGN_IN_HINT}`
            : opts.signInClass === "enterprise"
              ? "Antigravity rejected this account's Gemini Enterprise credentials. Check the account's Google Cloud sign-in: run `gcloud auth application-default login`, or fix the credentials the account's environment points to."
              : "Antigravity rejected this account's Gemini API key. Check GEMINI_API_KEY in the account's settings.",
          err instanceof RpcError ? err.seq : initSeq,
        );
        return false;
      }
      throw err;
    }
    if (!opened || settled) return false;
    const reported = isRecord(opened.result) ? asString(opened.result.sessionId) : undefined;
    sessionId = reported ?? (opened.resumed ? opts.resumeSessionId ?? null : null);
    if (!sessionId) {
      fail("antigravity acp: session response had no sessionId", opened.seq);
      return false;
    }
    opts.onSessionId?.(sessionId);
    const tier = tierNameOf(opened.result);
    if (tier) notify("onTier", () => opts.onTier?.(tier));
    return true;
  }

  /** Mode first, model second; both fail closed. */
  async function configureMode(): Promise<boolean> {
    if (!opened) return false;
    const info = isRecord(opened.result) ? opened.result : {};
    const seq = opened.seq;
    if (opts.acpMode === null) return true;
    const modes = isRecord(info.modes) ? idsOf(info.modes.availableModes, "id", "modeId") : [];
    if (modes.length > 0 && !modes.includes(opts.acpMode)) {
      fail(`Antigravity doesn't offer the "${opts.acpMode}" mode (offered: ${modes.join(", ")}); the run was not started. Pick another mode in the task settings.`, seq);
      return false;
    }
    try {
      await step(sendRpc("session/set_mode", { sessionId, modeId: opts.acpMode }), SETUP_TIMEOUT_MS, "session/set_mode");
    } catch (err) {
      if (settled || abandoned(err)) return false;
      fail(`Antigravity refused the "${opts.acpMode}" mode (${err instanceof Error ? err.message : String(err)}); the run was not started.`, err instanceof RpcError ? err.seq : seq);
      return false;
    }
    return !settled;
  }

  async function configureModel(): Promise<boolean> {
    if (!opened) return false;
    const info = isRecord(opened.result) ? opened.result : {};
    const seq = opened.seq;
    const modelsInfo = isRecord(info.models) ? info.models : null;
    const available = modelsInfo ? idsOf(modelsInfo.availableModels, "modelId", "id") : [];
    const options = configOptionsOf(info);
    const modelOpt = options.find((o) => o.category === "model" || o.id === "model");
    const thoughtOpt = options.find(
      (o) => o.category === "thought_level" || o.id === "thought_level" || o.id === "effort" || o.id === "reasoning_effort",
    );
    const { modelId, baseModel, effort } = opts;
    const offered = (id: string): boolean =>
      available.includes(id) || (available.length === 0 && (modelOpt?.values.includes(id) ?? false));
    // The curated default isn't on this account: keep the model the session
    // already runs, and say which. Never for a model the person picked.
    const keepSessionModel = (): boolean => {
      const current = (modelsInfo ? asString(modelsInfo.currentModelId) : undefined) || modelOpt?.currentValue;
      if (!opts.modelIsDefault || !current) return false;
      opts.onChunk(
        "status",
        `Antigravity doesn't offer the default model "${modelId}" on this account; running the session's current model "${current}".`,
        ids.next("status", seq),
      );
      return true;
    };
    const refuseModel = (): boolean => {
      const list = (available.length > 0 ? available : (modelOpt?.values ?? [])).slice(0, 12).join(", ");
      fail(
        `Antigravity doesn't offer the model "${modelId}" on this account${list ? ` (offered: ${list})` : ""}. Pick another model in the task settings.`,
        seq,
      );
      return false;
    };
    const setModel = (value: string): Promise<RpcReply> =>
      step(sendRpc("session/set_model", { sessionId, modelId: value }), SETUP_TIMEOUT_MS, "session/set_model");
    const setConfig = (configId: string, value: string): Promise<RpcReply> =>
      step(sendRpc("session/set_config_option", { sessionId, configId, value }), SETUP_TIMEOUT_MS, "session/set_config_option");
    try {
      if (available.length > 0 || modelOpt) {
        if (offered(modelId)) {
          if (available.length > 0) await setModel(modelId);
          else await setConfig(modelOpt!.id, modelId);
        } else if (offered(baseModel)) {
          if (available.length > 0) await setModel(baseModel);
          else await setConfig(modelOpt!.id, baseModel);
          if (effort && thoughtOpt && thoughtOpt.values.includes(effort)) await setConfig(thoughtOpt.id, effort);
        } else if (modelOpt && available.length > 0 && modelOpt.values.includes(modelId)) {
          await setConfig(modelOpt.id, modelId);
        } else if (!keepSessionModel()) {
          return refuseModel();
        }
      } else {
        // No list to check against: still ask for the model. For a picked
        // model a refusal ends the run: running on the agent's own default
        // would silently replace it, and there is no list to show instead.
        try {
          await setModel(modelId);
        } catch (err) {
          if (settled || abandoned(err)) return false;
          if (keepSessionModel()) return true;
          fail(
            `Antigravity didn't accept the model "${modelId}" (${err instanceof Error ? err.message : String(err)}) and offered no model list to choose from; the run was not started. Pick another model in the task settings${opts.signInClass === "google-account" ? ", or try again after signing in with \`agy\`" : ""}.`,
            err instanceof RpcError ? err.seq : seq,
          );
          return false;
        }
      }
    } catch (err) {
      if (settled || abandoned(err)) return false;
      fail(`Antigravity refused the model "${modelId}" (${err instanceof Error ? err.message : String(err)}); the run was not started.`, err instanceof RpcError ? err.seq : seq);
      return false;
    }
    return !settled;
  }

  /* ───────────────────────── prompts and steering ─────────────────────── */

  function sendPrompt(promptText: string, steerSlot: PromptEntry["steer"], msg?: string): void {
    const entry: PromptEntry = { text: promptText, state: "open", delivered: false, steer: steerSlot };
    prompts.push(entry);
    try {
      const id = sendRequest("session/prompt", { sessionId, prompt: [{ type: "text", text: promptText }] }, msg !== undefined ? { msg } : undefined);
      promptReplies.set(id, entry);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }

  /** agy answers a prompt at once when another arrives, while output goes on:
   *  a bare `end_turn` that only acknowledges the later prompt, whose reply ends
   *  the turn instead. A turn's own reply also carries `usage` (every one in
   *  docs/plans/antigravity-acp-compliance-spike/results), so it ends the turn
   *  even with a steer still unanswered: agy never took that one. */
  function onPromptReply(entry: PromptEntry, result: unknown, seq: number): void {
    if (settled || detached) return;
    entry.state = "answered";
    const stop = isRecord(result) ? asString(result.stopReason) : undefined;
    const stopped = killed || userCancelled;
    const superseded = stop === "end_turn" && !(isRecord(result) && result.usage !== undefined);
    const later = superseded
      ? prompts.slice(prompts.indexOf(entry) + 1).find((p) => p.state === "open")
      : undefined;
    // A Stop can cross the acknowledgement: agy took the text all the same, so
    // it counts as taken (and then dropped with the turn), never as unread.
    if (later && stopped) resolveSteer(later, true);
    const next = stopped ? undefined : later;
    const cancelled = !next && (stopped || stop === "cancelled");
    if (!cancelled) {
      entry.delivered = true;
      resolveSteer(entry, true);
    }
    if (next) {
      resolveSteer(next, true);
      return;
    }
    finishTurn(stop, cancelled, seq);
  }

  /** A refused steer leaves the turn running: an earlier prompt is still open,
   *  or the steer would have been acknowledged. Any other error ends it. */
  function onPromptError(entry: PromptEntry, err: RpcError): void {
    if (settled || detached) return;
    entry.state = "failed";
    if (entry.steer && entry.steer.outcome === undefined) {
      resolveSteer(entry, false);
      return;
    }
    fail(err.message, err.seq);
  }

  function finishTurn(stop: string | undefined, cancelled: boolean, seq: number): void {
    promptInFlight = false;
    text.flush();
    if (cancelled) {
      opts.onChunk("status", "Antigravity turn cancelled", ids.next("status", seq));
      settle(1);
      return;
    }
    if (stop === "refusal") {
      fail("Antigravity declined the request (refusal).", seq);
      return;
    }
    if (stop === "max_tokens" || stop === "max_turn_requests") {
      fail(`Antigravity stopped early (${stop}).`, seq);
      return;
    }
    if (silentAfterReject && stop === "end_turn") {
      opts.onChunk("status", "A permission was rejected, and Antigravity ended the turn without a reply.", ids.next("status", seq));
    }
    settle(0);
  }

  function steer(line: string, msg?: string): Promise<boolean> {
    if (settled || detached || killed || userCancelled || !promptInFlight || !sessionId) return Promise.resolve(false);
    if (line.length === 0 || Buffer.byteLength(line, "utf8") > STEER_MAX_BYTES) return Promise.resolve(false);
    // Over a host the steer is recorded with its `queued_inputs` id and replayed by it. One sent while the log is
    // still being walked would take the request id of a steer the walk has not reached yet.
    if (transport.kind === "host" && (msg === undefined || transport.replaying)) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      sendPrompt(line, { outcome: undefined, resolve }, msg);
    });
  }

  /** A steer the log holds: the driver sends it again in its place (the host acknowledges it by its command id). Its
   *  outcome belongs to nobody: the caller that asked is gone; the log says whether the text was delivered. */
  function replaySteer(msg: string, steerText: string): void {
    if (!sessionId) return;
    sendPrompt(steerText, { outcome: undefined, resolve: () => {} }, msg);
  }

  const handle: AntigravitySpawnedAgent = {
    kill() {
      if (killed || detached) return;
      killed = true;
      cancelOpenForms();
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
      if (!promptInFlight) {
        settle(1);
        return;
      }
      // agy answers the prompt with `cancelled`; if it doesn't, don't hang. The clock starts when sending is on.
      transport.onLive(() => {
        if (settled || detached) return;
        const t = setTimeout(() => settle(1), killGraceMs);
        (t as { unref?: () => void }).unref?.();
      });
    },
    steer,
    done,
  };
  liveAgents.set(opts.taskId, handle);

  const order = antigravityHandshakeOrder(opts.driverVersion ?? ANTIGRAVITY_ACP_DRIVER_VERSION, opts.handshakeOrders);
  void (async () => {
    try {
      for (const name of order) {
        let ok = true;
        if (name === "initialize") ok = await initialize();
        else if (name === "authenticate") ok = await authenticate();
        else if (name === "session") ok = await openTheSession();
        else if (name === "mode") ok = await configureMode();
        else if (name === "model") ok = await configureModel();
        if (!ok || settled) return;
      }
      promptInFlight = true;
      sendPrompt(opts.promptText, null);
    } catch (err) {
      if (settled || abandoned(err)) return;
      fail(err instanceof Error ? err.message : String(err), err instanceof RpcError ? err.seq : curSeq);
    }
  })();

  transport.start({
    cancel: () => {
      // A cancel `settle` wrote itself (a steer was still unanswered) is that, not a Stop: it is written again (the
      // log's own is matched to it) and the run goes on to the agent's reply, as it did when it was live.
      if (selfCancelsReplayed < selfCancelsWritten) {
        selfCancelsReplayed++;
        return;
      }
      // A recorded Stop is the user's Stop again.
      handle.kill();
    },
    steer: (msg, steerText) => replaySteer(msg, steerText),
    logOnly: () => {
      // The session gate stays as it is: a handshake cut off before the session reply must not let the history of
      // `session/load` in as this run's rows. The reply, when the log holds it, opens it.
      logOnly = true;
      abandonHandshake();
    },
    detached: () => {
      detached = true;
      text.drop();
      abandonHandshake();
      if (termTimer) clearTimeout(termTimer);
      if (killTimer) clearTimeout(killTimer);
      if (liveAgents.get(opts.taskId) === handle) liveAgents.delete(opts.taskId);
    },
  });

  return handle;
}

/** The JSON-RPC error of a reply, with the log record it came from. */
function rpcErrorOf(error: unknown, seq: number): RpcError {
  const e = isRecord(error) ? error : {};
  return new RpcError(asString(e.message) ?? "rpc error", typeof e.code === "number" ? e.code : undefined, seq);
}

/** Remove `<dataDir>/antigravity-logs/`, the log directory of the retired
 *  `agy -p` driver. A symlink is removed as a link, never followed. */
export async function sweepAntigravityLogs(): Promise<void> {
  const dir = path.join(dataDir, "antigravity-logs");
  try {
    lstatSync(dir);
  } catch {
    return;
  }
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (err) {
    console.error("[agetor] antigravity log sweep failed:", err);
  }
}

/** A card's mode, narrowed for the permission registry. A card is raised only
 *  after `buildCommand` accepted the mode, so it is always one of the five;
 *  anything else falls back to the most cautious label. */
function cardMode(mode: string): FxPermissionMode {
  return mode === "ask" || mode === "askAll" || mode === "plan" || mode === "auto" || mode === "yolo" ? mode : "askAll";
}

/**
 * Fake driver for `AGETOR_ANTIGRAVITY_DRIVER=fake`: only the permission-card
 * scenario lives here (the caller falls back to `makeFakeAgent` for every other
 * prompt). It registers the card through the same path as the real driver and
 * blocks until the card is answered.
 */
export function spawnFakeAntigravity(opts: {
  taskId: string;
  runId: string;
  prompt: string;
  mode: string;
  onChunk: ChunkHandler;
}): SpawnedAgent {
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((r) => {
    resolveDone = r;
  });
  let settled = false;
  const finish = (code: number): void => {
    if (settled) return;
    settled = true;
    resolveDone(code);
  };
  const toolCallId = "fake-antigravity-tool-1";
  opts.onChunk(
    "tool_use",
    antigravityToolUseData(toolCallId, "Run ls", { command: "ls" }),
    antigravityToolLineUuid(opts.runId, toolCallId, "started"),
  );
  const card = registerFxPermission({
    taskId: opts.taskId,
    runId: opts.runId,
    toolCall: { toolCallId, title: "Run ls", kind: "execute", rawInput: { command: "ls" } },
    options: [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ],
    mode: cardMode(opts.mode),
    harness: "antigravity",
  });
  void card.answer.then((answer) => {
    if (settled) return;
    if ("cancelled" in answer) {
      opts.onChunk("status", "Antigravity turn cancelled");
      finish(1);
      return;
    }
    const allowed = answer.optionId === "allow_once";
    opts.onChunk(
      "tool_result",
      antigravityToolResultData(toolCallId, allowed ? "ok" : "rejected", !allowed),
      antigravityToolLineUuid(opts.runId, toolCallId, "completed"),
    );
    opts.onChunk(
      "assistant",
      allowed ? "fake antigravity: the command was allowed" : "fake antigravity: the command was denied",
      antigravityRowLineUuid("assistant", opts.runId, 0, 0),
    );
    finish(0);
  });
  return {
    kill() {
      try {
        cancelPendingForTask(opts.taskId, "cancelled");
      } catch {
        /* ignore */
      }
      finish(1);
    },
    done,
  };
}

// -- over an agent host -----------------------------------------------------------------------------------------

/**
 * The host's launch policy for `session/request_permission` (P7, F35): `{kind: "none"}` for every Antigravity mode.
 * The driver never allows anything itself (an `auto` or `ask` mode asks before what is irreversible, and the answer
 * is the user's); `yolo` is launched with the skip flag, so agy asks nothing there. A request with no core connected
 * therefore waits in the host, and a core that joins gets it back as a card (§3.1 rule 4). No policy kind is needed
 * beyond `none`: a host that auto-allowed would decide for the user.
 */
export function antigravityHostAutoReply(mode: string): AcpAutoReply {
  switch (cardMode(mode)) {
    case "yolo":
    case "auto":
    case "ask":
    case "askAll":
    case "plan":
      return { kind: "none" };
  }
}

const SECRET_ENV_NAME = /API_?KEY|TOKEN|SECRET|PASSWORD/i;
/** The key variables of the Antigravity sign-in classes: redacted at any length. */
const KEY_ENV_NAMES: readonly string[] = [GEMINI_API_KEY_ENV, "GOOGLE_API_KEY"];
/** A value of another secret-looking variable shorter than this is not redacted: it would mangle ordinary text. */
const MIN_REDACT_CHARS = 8;

/**
 * The strings the host replaces with `[redacted]` in every line the agent writes, before the line is logged: the
 * values of the key variables (`GEMINI_API_KEY`, `GOOGLE_API_KEY`) and of any other variable whose name says it holds
 * a key, token, secret or password. The key reaches no host log, whole or cut across records (`makeStreamRedactor`
 * in `host/pipe-mode.ts`; of a key cut in pieces, a beginning under `MIN_SPLIT_SECRET_CHARS` characters can remain),
 * and the frozen driver options and the command line hold none.
 */
export function antigravityRedactStrings(env: Record<string, string | undefined>): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.trim() === "") continue;
    const named = KEY_ENV_NAMES.includes(name);
    if (!named && !(SECRET_ENV_NAME.test(name) && value.length >= MIN_REDACT_CHARS)) continue;
    out.add(value);
    if (value.trim() !== value) out.add(value.trim());
  }
  return [...out];
}

/** What an Antigravity host stores as its frozen driver options (`HostLaunch.driver`): no secrets, no environment. */
export interface AntigravityFrozenDriver extends AcpFrozenDriver {
  taskId: string;
  runId: string;
  cwd: string;
  mode: string;
  acpMode: AntigravityAcpLaunch["acpMode"];
  signInClass: AntigravitySignInClass;
  modelId: string;
  baseModel: string;
  effort: string | null;
  modelIsDefault: boolean;
  resumeSessionId: string | null;
  /** `initialize` advertised form elicitation: a replay or a continuation asks the agent for the same things. */
  elicitation: boolean;
  /** The host's launch ordinal (see `AntigravityAcpLaunch.hostOrdinal`); absent in options an earlier build froze, which read as 1. */
  hostOrdinal?: number;
}

export function freezeAntigravityDriver(
  o: Pick<AntigravityAcpLaunch, "taskId" | "runId" | "cwd" | "mode" | "acpMode" | "signInClass" | "modelId" | "baseModel" | "effort" | "modelIsDefault" | "resumeSessionId" | "onQuestion" | "hostOrdinal">,
): AntigravityFrozenDriver {
  return {
    version: ANTIGRAVITY_ACP_DRIVER_VERSION,
    taskId: o.taskId,
    runId: o.runId,
    cwd: o.cwd,
    mode: o.mode,
    acpMode: o.acpMode,
    signInClass: o.signInClass,
    modelId: o.modelId,
    baseModel: o.baseModel,
    effort: o.effort,
    modelIsDefault: o.modelIsDefault === true,
    resumeSessionId: o.resumeSessionId ?? null,
    elicitation: o.onQuestion !== undefined,
    ...(o.hostOrdinal !== undefined && o.hostOrdinal > 1 ? { hostOrdinal: o.hostOrdinal } : {}),
  };
}

const ACP_MODE_IDS: ReadonlySet<string> = new Set(["default", "accept-edits", "plan", "auto"]);
const SIGN_IN_CLASSES: ReadonlySet<string> = new Set(["google-account", "api-key", "enterprise"]);

/** The frozen options a host holds, or null when they are not ours. */
export function parseFrozenAntigravityDriver(v: unknown): AntigravityFrozenDriver | null {
  if (!isRecord(v)) return null;
  const { version, taskId, runId, cwd, mode, acpMode, signInClass, modelId, baseModel, effort, modelIsDefault, resumeSessionId, elicitation, hostOrdinal } = v;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null;
  if (typeof taskId !== "string" || typeof runId !== "string" || typeof cwd !== "string" || typeof mode !== "string") return null;
  if (typeof modelId !== "string" || typeof baseModel !== "string") return null;
  if (acpMode !== null && (typeof acpMode !== "string" || !ACP_MODE_IDS.has(acpMode))) return null;
  if (typeof signInClass !== "string" || !SIGN_IN_CLASSES.has(signInClass)) return null;
  if (effort !== null && typeof effort !== "string") return null;
  if (typeof modelIsDefault !== "boolean" || typeof elicitation !== "boolean") return null;
  if (resumeSessionId !== null && typeof resumeSessionId !== "string") return null;
  return {
    version,
    taskId,
    runId,
    cwd,
    mode,
    acpMode: acpMode as AntigravityAcpLaunch["acpMode"],
    signInClass: signInClass as AntigravitySignInClass,
    modelId,
    baseModel,
    effort,
    modelIsDefault,
    resumeSessionId,
    elicitation,
    ...(typeof hostOrdinal === "number" && Number.isInteger(hostOrdinal) && hostOrdinal > 1 ? { hostOrdinal } : {}),
  };
}

/** What a driver on a host adds to the plain handle. */
export interface AntigravityHostAgent extends AntigravitySpawnedAgent {
  /** Let go of the host without ending it: the driver drops what is half done and settles nothing (P3). */
  dispose(): void;
}

export interface AntigravityHostSeams {
  /** The text of a queued message (a first prompt that must be sent again, or a recorded steer). Default: `queued_inputs`. */
  steerText?: (msg: string) => Promise<string | null>;
  registerPermission?: AntigravityRegisterPermission;
  /** Replay stall limit (§3.1 rule 5); tests lower it. */
  stallMs?: number;
  /** The size of one page of the replayed history (`REPLAY_PAGE_RECORDS`, `REPLAY_PAGE_BYTES`). */
  pageRecords?: number;
  pageBytes?: number;
}

export interface AntigravityHostLaunch
  extends Omit<AntigravityAcpLaunch, "transport" | "driverVersion" | "handshakeOrders" | "advertiseElicitation" | "argv" | "env"> {
  /** The agent's command line and its whole environment (the host strips Agetor's tokens). */
  argv: string[];
  env: Record<string, string>;
  dataDir: string;
  /** The first prompt's `queued_inputs` id; `promptText` is its text. */
  firstMsg: string;
  /** More strings the host replaces in every inbound line before it is logged, on top of `antigravityRedactStrings`. */
  redact?: string[];
  hostOptions?: AcpHostLaunchOptions["hostOptions"];
}

export type AntigravityHostResult =
  | {
      outcome: "ready";
      agent: AntigravityHostAgent;
      transport: AcpHostTransport;
      hostId: string;
      /** The host may still be starting (§3.2 "unknown"): keep the run. */
      launchPending: boolean;
    }
  /** The agent never started. */
  | { outcome: "failed"; hostId: string; message: string }
  /** Refused before a host was started (a Google-internal flag, an API-key account with no key): its status and
   *  stderr rows are saved, nothing runs, and the run ends with exit code 1. */
  | { outcome: "refused"; message: string };

function hostAgent(agent: AntigravitySpawnedAgent, transport: AcpHostTransport): AntigravityHostAgent {
  return Object.assign(agent, { dispose: () => transport.dispose() });
}

async function defaultSteerText(msg: string): Promise<string | null> {
  return (await queuedInputs.get(msg))?.expanded ?? null;
}

/**
 * Start an Antigravity turn on a new host and drive it. T60 calls this from `spawnAgent`: the host starts `agy acp`
 * (`acp` mode, the policy of `antigravityHostAutoReply`, the key values redacted), and this process holds the driver.
 * Over a host nothing is lost when the core goes: `reattachAntigravityOnHost` builds the same driver again and
 * replays the log. A launch that fails closed (a banned flag, an API-key account with no key) starts no host.
 */
export async function spawnAntigravityOnHost(given: AntigravityHostLaunch & AntigravityHostSeams): Promise<AntigravityHostResult> {
  // The message's stored launch count: 2 for the host a restart (§3.3 row 6) starts after a first one that never read the prompt.
  const hostOrdinal = given.hostOrdinal ?? Math.max(1, (await queuedInputs.get(given.firstMsg).catch(() => null))?.attempts ?? 1);
  const opts = { ...given, hostOrdinal };
  const refusal = internalFlagRefusal(opts.argv) ?? (antigravityApiKeyMissing(opts.signInClass, opts.env) ? API_KEY_MISSING_MESSAGE : null);
  if (refusal) {
    const ids = new AntigravityRowIds(opts.runId, hostOrdinal);
    try {
      opts.onChunk("status", refusal, ids.next("status", 0));
      opts.onChunk("stderr", refusal, ids.next("stderr", 0));
    } catch {
      /* a chunk handler must not keep the turn alive */
    }
    return { outcome: "refused", message: refusal };
  }
  const made = await createAcpHostTransport({
    dataDir: opts.dataDir,
    taskId: opts.taskId,
    runId: opts.runId,
    currentDriverVersion: ANTIGRAVITY_ACP_DRIVER_VERSION,
    driver: freezeAntigravityDriver(opts),
    how: {
      launch: {
        argv: opts.argv,
        cwd: opts.cwd,
        env: opts.env,
        first: { msg: opts.firstMsg, text: opts.promptText },
        acp: { autoReply: antigravityHostAutoReply(opts.mode), redact: [...antigravityRedactStrings(opts.env), ...mcpSecrets(opts.mcpServers), ...(opts.redact ?? [])] },
        ...(opts.hostOptions ? { hostOptions: opts.hostOptions } : {}),
      },
    },
    steerText: opts.steerText ?? defaultSteerText,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.pageRecords !== undefined ? { pageRecords: opts.pageRecords } : {}),
    ...(opts.pageBytes !== undefined ? { pageBytes: opts.pageBytes } : {}),
  });
  if (made.outcome === "failed") return made;
  const agent = spawnAntigravityViaAcp({
    ...opts,
    transport: made.transport,
    driverVersion: ANTIGRAVITY_ACP_DRIVER_VERSION,
    advertiseElicitation: opts.onQuestion !== undefined,
  });
  return { outcome: "ready", agent: hostAgent(agent, made.transport), transport: made.transport, hostId: made.hostId, launchPending: made.launchPending };
}

export interface AntigravityReattach extends AntigravityHostSeams {
  dataDir: string;
  hostId: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
  /** The key values of the harness's environment (`antigravityRedactStrings`), for the redaction of joined text (S31). */
  redactStrings?: string[];
  /** The same hooks a launch gets: a card, the tier, a subagent tab, a steer lost with the turn. */
  onQuestion?: AntigravityAcpLaunch["onQuestion"];
  onTier?: AntigravityAcpLaunch["onTier"];
  onSubagent?: AntigravityAcpLaunch["onSubagent"];
  onSteerDropped?: AntigravityAcpLaunch["onSteerDropped"];
  mcpServers?: AcpMcpServerHttp[];
  /** What a log-only follow builds its driver from when the host's frozen options cannot be read (or the first prompt's
   *  text is gone from `queued_inputs`): the run's own facts (§3.1 rule 5). Absent, those cases are `bad-driver` /
   *  `no-first-prompt` and the caller waits. */
  logOnlyFallback?: AcpLogOnlyFallback<AntigravityFrozenDriver>;
}

export type AntigravityReattachResult =
  | { outcome: "ready"; agent: AntigravityHostAgent; transport: AcpHostTransport; frozen: AntigravityFrozenDriver }
  /** No usable `<id>.json`, so no frozen options: §3.3 row 10 (orphan). */
  | { outcome: "no-state"; reason: string }
  | { outcome: "bad-driver" }
  /** The first prompt's text is not in `queued_inputs`, and the log may not hold the prompt yet. */
  | { outcome: "no-first-prompt" };

/**
 * Join a running or dead Antigravity host after a core restart (§3.3 rows 4 to 8): build the driver from the frozen
 * options the host holds and the first prompt, and replay the log from record 1 through it (§3.1). The result
 * reports through `agent.done` (the run's real end, from the log), `transport.restartNeeded` (§3.3 row 6: nothing
 * was sent, start the run again) and `transport.onGone` (the host died; `done` has settled only if the log held an
 * `exit`: otherwise §3.3 row 8 is T60's). A steer in the log is handed back to the driver by its `queued_inputs` id.
 */
export async function reattachAntigravityOnHost(opts: AntigravityReattach): Promise<AntigravityReattachResult> {
  let st: ReturnType<typeof readHostState>;
  try {
    st = readHostState(opts.dataDir, opts.hostId);
  } catch (e) {
    return { outcome: "no-state", reason: e instanceof Error ? e.message : String(e) }; // not a host id
  }
  if (st.kind !== "ok") return { outcome: "no-state", reason: st.kind === "missing" ? "missing" : st.reason };
  let frozen = parseFrozenAntigravityDriver(st.state.driver);
  if (!frozen) {
    if (!opts.logOnlyFallback) return { outcome: "bad-driver" };
    frozen = { ...opts.logOnlyFallback, version: ANTIGRAVITY_ACP_DRIVER_VERSION + 1 }; // a driver this code cannot reproduce: log-only
  }
  const firstMsg = await readFirstPromptMsg(opts.dataDir, opts.hostId);
  const steerText = opts.steerText ?? defaultSteerText;
  let promptText = firstMsg === null ? null : await steerText(firstMsg);
  if (promptText === null) {
    // No prompt in the log yet (the host is still starting): the caller asks again. A prompt whose text is gone from
    // `queued_inputs` can never be sent again: the run is followed from its log only.
    if (firstMsg === null || !opts.logOnlyFallback) return { outcome: "no-first-prompt" };
    promptText = "";
    if (frozen.version <= ANTIGRAVITY_ACP_DRIVER_VERSION) frozen = { ...frozen, version: ANTIGRAVITY_ACP_DRIVER_VERSION + 1 };
  }
  const made = await createAcpHostTransport({
    dataDir: opts.dataDir,
    taskId: frozen.taskId,
    runId: frozen.runId,
    currentDriverVersion: ANTIGRAVITY_ACP_DRIVER_VERSION,
    driver: frozen,
    how: { attach: { hostId: opts.hostId, acp: { autoReply: antigravityHostAutoReply(frozen.mode) } } },
    steerText,
    ...(opts.stallMs !== undefined ? { stallMs: opts.stallMs } : {}),
    ...(opts.pageRecords !== undefined ? { pageRecords: opts.pageRecords } : {}),
    ...(opts.pageBytes !== undefined ? { pageBytes: opts.pageBytes } : {}),
  });
  if (made.outcome === "failed") return { outcome: "no-state", reason: made.message };
  const agent = spawnAntigravityViaAcp({
    taskId: frozen.taskId,
    runId: frozen.runId,
    cwd: frozen.cwd,
    promptText,
    mode: frozen.mode,
    acpMode: frozen.acpMode,
    signInClass: frozen.signInClass,
    modelId: frozen.modelId,
    baseModel: frozen.baseModel,
    effort: frozen.effort,
    ...(frozen.hostOrdinal !== undefined ? { hostOrdinal: frozen.hostOrdinal } : {}),
    ...(opts.redactStrings ? { redactStrings: opts.redactStrings } : {}),
    ...(frozen.modelIsDefault ? { modelIsDefault: true } : {}),
    ...(frozen.resumeSessionId !== null ? { resumeSessionId: frozen.resumeSessionId } : {}),
    onChunk: opts.onChunk,
    ...(opts.onSessionId ? { onSessionId: opts.onSessionId } : {}),
    ...(opts.onQuestion ? { onQuestion: opts.onQuestion } : {}),
    ...(opts.onTier ? { onTier: opts.onTier } : {}),
    ...(opts.onSubagent ? { onSubagent: opts.onSubagent } : {}),
    ...(opts.onSteerDropped ? { onSteerDropped: opts.onSteerDropped } : {}),
    ...(opts.registerPermission ? { registerPermission: opts.registerPermission } : {}),
    ...(opts.mcpServers ? { mcpServers: opts.mcpServers } : {}),
    transport: made.transport,
    driverVersion: frozen.version,
    advertiseElicitation: frozen.elicitation,
  });
  return { outcome: "ready", agent: hostAgent(agent, made.transport), transport: made.transport, frozen };
}
