/**
 * Antigravity via `agy acp`: one piped child per turn, NDJSON JSON-RPC on
 * stdio (docs/architecture/harness-antigravity.md). No tmux, no `-p`, no
 * stream-json: Google's guidance allows an interactive ACP client where a
 * person types every prompt and answers every permission.
 *
 * What this driver guarantees (each is pinned by antigravity-acp.test.ts):
 *
 * - **A person answers every permission.** `session/request_permission` becomes
 *   a card (`registerFxPermission`, `harness: "antigravity"`) that only the
 *   card route answers. The driver itself answers only `cancelled`, on a
 *   teardown or a failed card registration. There is no timer and no
 *   auto-allow in any mode.
 * - **Fail closed.** A mode that agy doesn't list, a failed `session/set_mode`,
 *   a model the session doesn't offer, a missing key or a failed `authenticate`
 *   ends the run before `session/prompt`; nothing falls back to a more
 *   permissive setting.
 * - **Only allowlisted ACP methods** are ever sent (`ALLOWED_OUTGOING_METHODS`).
 *   Nothing asks for tier, quota or usage, and `usage_update` is ignored.
 *   `_meta.antigravity.tier` is never read.
 * - **Key classes authenticate explicitly** (`gemini-api-key`, or
 *   `agent-platform` for Enterprise) and never with `oauth-personal`; a Google
 *   account never calls `authenticate` at all (agy reads its own login).
 *
 * Session continuity: `session/resume`, then `session/load` (its replay is
 * dropped until the result line), then `session/new` with a status line.
 * `session/load` replays the prior transcript as `session/update`s before its
 * result, and `session/new` can emit updates during the handshake; those lines
 * are dropped until that result line is seen. The gate opens on the result line
 * itself, so a later line in the same stdout chunk is this turn's own update.
 *
 * The protocol shapes the plan marks unproven (docs/plans/antigravity-acp-
 * compliance.md §8, S1–S5) are discovered at run time from the session result.
 */
import { lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Subprocess } from "bun";
import pkg from "../../package.json" with { type: "json" };
import { AGY_INTERNAL_FLAGS, ANTIGRAVITY_SIGN_IN_HINT, antigravityGate, isGeminiModelId } from "../shared/antigravity-gate.ts";
import type { AntigravitySignInClass } from "../shared/antigravity-gate.ts";
import { childEnv, coreSpawn } from "./core-spawn.ts";
import { killSessionByName, sessionNameFor, type ChunkHandler, type SpawnedAgent } from "./claude-tmux.ts";
import { dataDir } from "./db-path.ts";
import { runs } from "./db-async.ts";
import {
  cancelPendingForTask,
  registerFxPermission,
  type FxPermissionMode,
  type FxPermissionOption,
  type FxPermissionToolCall,
} from "./interactions.ts";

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
const MAX_STDOUT_BUFFER_BYTES = 8 * 1024 * 1024;

let killGraceMs = 2_000;
let termGraceMs = 2_000;

/** Test seam: shorten the Stop / teardown grace periods. */
export const __testing = {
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

export interface AntigravityAcpLaunch {
  taskId: string;
  runId: string;
  /** `[bin, "acp", ...]` from `buildCommand`. */
  argv: string[];
  env: Record<string, string>;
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
  resumeSessionId?: string;
  onChunk: ChunkHandler;
  onSessionId?: (id: string) => void;
}

/** A JSON-RPC error reply, carrying its code. */
class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`antigravity acp: ${label} timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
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

/** One row per message: deltas and whole chunks both fold into one assistant
 *  (or thinking) row, flushed when the kind changes, a tool call or plan
 *  arrives, or the turn ends. Line ids are `antigravity:acp:<n>`. */
class TurnText {
  private assistant = "";
  private thinking = "";
  private n = 0;

  constructor(private readonly emit: ChunkHandler) {}

  assistantDelta(text: string): void {
    if (!text) return;
    this.flushThinking();
    this.assistant += text;
  }

  thinkingDelta(text: string): void {
    if (!text) return;
    this.flushAssistant();
    this.thinking += text;
  }

  flush(): void {
    this.flushAssistant();
    this.flushThinking();
  }

  nextLineId(): string {
    return `antigravity:acp:${this.n++}`;
  }

  private flushAssistant(): void {
    if (!this.assistant) return;
    const data = this.assistant;
    this.assistant = "";
    this.emit("assistant", data, this.nextLineId());
  }

  private flushThinking(): void {
    if (!this.thinking) return;
    const data = this.thinking;
    this.thinking = "";
    this.emit("thinking", data, this.nextLineId());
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
    out.push({ id, ...(asString(raw.category) ? { category: asString(raw.category) } : {}), values });
  }
  return out;
}

function liveToolName(update: Record<string, unknown>): string {
  return asString(update.title) ?? asString(update.kind) ?? "tool";
}

/** Live children by task id, so a delete / archive / switch can stop one. */
const liveAgents = new Map<string, { kill: () => void }>();

export function spawnAntigravityViaAcp(opts: AntigravityAcpLaunch): SpawnedAgent {
  let resolveDone!: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  let settled = false;
  let killed = false;
  let userCancelled = false;
  let sessionId: string | null = null;
  let promptInFlight = false;
  let nextId = 1;
  let acceptSessionUpdates = false;
  let sessionRpcId: number | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let termTimer: ReturnType<typeof setTimeout> | null = null;
  let exited = false;
  const text = new TurnText(opts.onChunk);
  const toolPayload = new Map<string, string>();
  const toolNames = new Map<string, string>();
  const resultEmitted = new Set<string>();
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const refuse = (message: string): SpawnedAgent => {
    try {
      opts.onChunk("status", message);
      opts.onChunk("stderr", message);
    } catch {
      /* a chunk handler must not keep the turn alive */
    }
    return { kill() {}, writeInput: () => false, done: Promise.resolve(1) };
  };

  // Defense in depth: the same decision every boundary made, asked once more
  // before a child exists. A turn that reaches here is a person's turn.
  const gate = antigravityGate(opts.signInClass, { source: "person", mode: opts.mode, model: opts.baseModel });
  if (!gate.ok) return refuse(`${gate.error} ${gate.fix}`);
  if (opts.signInClass === "google-account" && !isGeminiModelId(opts.baseModel)) {
    return refuse("Antigravity on a Google account runs Gemini models only.");
  }
  const bad = opts.argv.find((a) => AGY_INTERNAL_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
  if (bad) return refuse(`antigravity acp: refusing to start with the Google-internal flag ${bad}`);
  if (opts.signInClass === "google-account" && opts.argv.includes("--dangerously-skip-permissions")) {
    return refuse("antigravity acp: a Google account can't run with permissions skipped.");
  }

  const proc = coreSpawn(opts.argv, {
    cwd: opts.cwd,
    env: childEnv(opts.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  }) as Subprocess<"pipe", "pipe", "pipe">;

  function writeLine(msg: unknown): void {
    void proc.stdin.write(`${JSON.stringify(msg)}\n`);
    const sink = proc.stdin as { flush?: () => void | Promise<unknown> };
    try {
      void sink.flush?.();
    } catch {
      /* a closed stdin flush is the same as a failed write */
    }
  }

  /** The child is told to stop, then terminated, then killed. Never throws. */
  function terminateChild(): void {
    if (exited) return;
    try {
      void proc.stdin.end();
    } catch {
      /* already closed */
    }
    termTimer = setTimeout(() => {
      if (exited) return;
      try {
        proc.kill("SIGTERM");
      } catch {
        /* gone */
      }
      killTimer = setTimeout(() => {
        if (exited) return;
        try {
          proc.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }, termGraceMs);
      (killTimer as { unref?: () => void }).unref?.();
    }, killGraceMs);
    (termTimer as { unref?: () => void }).unref?.();
  }

  function settle(code: number): void {
    if (settled) return;
    settled = true;
    try {
      text.flush();
    } catch {
      /* a chunk handler must not keep the turn alive */
    }
    try {
      cancelPendingForTask(opts.taskId, "cancelled");
    } catch {
      /* the card registry must not keep a dead turn alive */
    }
    const err = new Error("antigravity acp settled");
    for (const waiter of pending.values()) waiter.reject(err);
    pending.clear();
    if (liveAgents.get(opts.taskId) === handle) liveAgents.delete(opts.taskId);
    resolveDone(code);
    terminateChild();
  }

  function fail(message: string): void {
    if (!settled) {
      try {
        opts.onChunk("status", message);
      } catch {
        /* same */
      }
      try {
        opts.onChunk("stderr", message);
      } catch {
        /* same */
      }
    }
    settle(1);
  }

  function sendRpc(method: string, params: unknown): Promise<unknown> {
    if (!ALLOWED_OUTGOING_METHODS.has(method)) {
      return Promise.reject(new Error(`antigravity acp: method ${method} is not allowed`));
    }
    const id = nextId++;
    if (method === "session/new" || method === "session/load" || method === "session/resume") {
      sessionRpcId = id;
      acceptSessionUpdates = false;
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        writeLine({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /* ───────────────────────── session/update mapping ───────────────────── */

  function onToolCall(update: Record<string, unknown>): void {
    text.flush();
    const toolCallId = asString(update.toolCallId) ?? "";
    if (!toolCallId) return;
    publishTool(toolCallId, liveToolName(update), isRecord(update.rawInput) ? update.rawInput : (update.rawInput ?? {}));
  }

  function publishTool(toolCallId: string, name: string, input: unknown): void {
    // A later update often carries no title: keep the name the call started with.
    const known = toolNames.get(toolCallId);
    const useName = name === "tool" && known ? known : name;
    toolNames.set(toolCallId, useName);
    const data = JSON.stringify({ id: toolCallId, name: useName, input, serverSide: false });
    const prev = toolPayload.get(toolCallId);
    if (prev === data) return;
    const uuid = `tool_call:${toolCallId}:started`;
    // Rewrite the started row in place: a second insert would become the
    // last tool_use and hide a later plan or task row.
    if (prev !== undefined) {
      void runs.replaceMainEventDataByLineUuid(opts.runId, uuid, data).catch((err) => {
        console.error("[agetor] antigravity tool row rewrite failed:", err);
      });
    }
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
    const status = asString(update.status);
    if ((status !== "completed" && status !== "failed") || resultEmitted.has(toolCallId)) return;
    resultEmitted.add(toolCallId);
    opts.onChunk(
      "tool_result",
      JSON.stringify({
        toolUseId: toolCallId,
        content: toolResultContent(update),
        isError: status === "failed",
      }),
      `tool_call:${toolCallId}:completed`,
    );
  }

  function onPlan(update: Record<string, unknown>): void {
    text.flush();
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const todos = entries
      .filter(isRecord)
      .map((e) => {
        const content = asString(e.content) ?? "";
        return { content, status: normalizePlanStatus(e.status), activeForm: content };
      })
      .filter((t) => t.content.length > 0);
    const lineId = text.nextLineId();
    opts.onChunk(
      "tool_use",
      JSON.stringify({ id: `plan:${lineId}`, name: "TodoWrite", input: { todos }, serverSide: false }),
      lineId,
    );
  }

  function onUpdate(update: Record<string, unknown>): void {
    switch (asString(update.sessionUpdate)) {
      case "agent_message_chunk":
        text.assistantDelta(chunkText(update));
        return;
      case "agent_thought_chunk":
        text.thinkingDelta(chunkText(update));
        return;
      case "tool_call":
        onToolCall(update);
        return;
      case "tool_call_update":
        onToolCallUpdate(update);
        return;
      case "plan":
        onPlan(update);
        return;
      default:
        // usage_update (never read: R7), available_commands_update,
        // current_mode_update, config_option_update, session_info_update and
        // anything unknown produce nothing.
        return;
    }
  }

  /* ───────────────────────── agent → client requests ──────────────────── */

  async function handlePermission(id: unknown, params: unknown): Promise<void> {
    const reply = (result: Record<string, unknown>): void => {
      try {
        writeLine({ jsonrpc: "2.0", id, result });
      } catch {
        /* the child is gone */
      }
    };
    const cancelled = { outcome: { outcome: "cancelled" } };
    const options = permissionOptionsFrom(params);
    // A line already in the buffer is parsed after a Stop. Don't raise a card
    // on a turn that is already ending, and never answer "allow" ourselves.
    if (killed || settled || options.length === 0) {
      reply(cancelled);
      return;
    }
    let registered: ReturnType<typeof registerFxPermission>;
    try {
      registered = registerFxPermission({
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
        opts.onChunk("status", "Antigravity asked for a permission and the card could not be shown; the request was declined.");
      } catch {
        /* same */
      }
      reply(cancelled);
      return;
    }
    const answer = await registered.answer;
    if (settled) return;
    if ("cancelled" in answer) {
      userCancelled = true;
      reply(cancelled);
      return;
    }
    reply({ outcome: { outcome: "selected", optionId: answer.optionId } });
  }

  function handleRequest(id: unknown, method: string, params: unknown): void {
    if (method === "session/request_permission") {
      void handlePermission(id, params);
      return;
    }
    // fs/*, terminal/*, elicitation and anything else: not advertised, not served.
    try {
      writeLine({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    } catch {
      /* the child is gone */
    }
  }

  function handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed)) return;
      msg = parsed;
    } catch {
      return;
    }
    const id = msg.id;
    const isReply =
      id !== undefined
      && pending.has(id as number)
      && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"));
    if (isReply) {
      const waiter = pending.get(id as number)!;
      pending.delete(id as number);
      if (msg.error) {
        const e = isRecord(msg.error) ? msg.error : {};
        waiter.reject(new RpcError(asString(e.message) ?? "rpc error", typeof e.code === "number" ? e.code : undefined));
      } else {
        // Open on this line, not when the await resumes: a live update can
        // share the stdout chunk with the session result and would otherwise
        // be dropped as replay.
        if (id === sessionRpcId) acceptSessionUpdates = true;
        waiter.resolve(msg.result);
      }
      return;
    }
    if (typeof msg.method === "string" && id !== undefined) {
      handleRequest(id, msg.method, msg.params);
      return;
    }
    if (msg.method === "session/update" && isRecord(msg.params)) {
      if (!acceptSessionUpdates) return;
      const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
      onUpdate(update);
    }
  }

  /* ───────────────────────── stdio plumbing ───────────────────────────── */

  void (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim().length > 0) handleLine(line);
        }
        if (buf.length * 3 >= MAX_STDOUT_BUFFER_BYTES && Buffer.byteLength(buf, "utf8") > MAX_STDOUT_BUFFER_BYTES) {
          fail(`antigravity acp: stdout exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes without a newline`);
          return;
        }
      }
    } catch {
      /* stream closed on process exit */
    }
    if (!settled) settle(1);
  })();

  void (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done: streamDone, value } = await reader.read();
        if (streamDone) break;
        for (const raw of decoder.decode(value, { stream: true }).split("\n")) {
          const line = raw.trim();
          if (line) opts.onChunk("stderr", line);
        }
      }
    } catch {
      /* closed */
    }
  })();

  void proc.exited.then((code) => {
    exited = true;
    if (termTimer) clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
    if (!settled) settle(typeof code === "number" ? code : 1);
  });

  /* ───────────────────────── the turn ─────────────────────────────────── */

  /** `session/resume` → `session/load` → `session/new`, in that order. */
  async function openSession(
    caps: Record<string, unknown>,
  ): Promise<{ result: unknown; resumed: boolean } | null> {
    const base = { cwd: opts.cwd, mcpServers: [] as unknown[] };
    if (opts.resumeSessionId) {
      const sc = isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : {};
      const tries: Array<[string, boolean]> = [
        ["session/resume", sc.resume !== undefined && sc.resume !== null && sc.resume !== false],
        ["session/load", caps.loadSession === true || (sc.load !== undefined && sc.load !== null && sc.load !== false)],
      ];
      for (const [method, supported] of tries) {
        if (!supported) continue;
        try {
          const result = await withTimeout(
            sendRpc(method, { sessionId: opts.resumeSessionId, ...base }),
            SESSION_TIMEOUT_MS,
            method,
          );
          return { result, resumed: true };
        } catch (err) {
          if (settled) return null;
          // Not signed in is not "conversation not found": never start fresh on it.
          if (looksLikeAuthError(err)) throw err;
        }
      }
      opts.onChunk("status", "previous Antigravity conversation not found — starting fresh");
    }
    const result = await withTimeout(sendRpc("session/new", base), SESSION_TIMEOUT_MS, "session/new");
    return { result, resumed: false };
  }

  async function authenticate(init: Record<string, unknown>): Promise<boolean> {
    if (opts.signInClass === "google-account") return true; // agy reads its own login; no call
    const methods = idsOf(init.authMethods, "id", "methodId");
    const methodId = opts.signInClass === "enterprise" ? "agent-platform" : "gemini-api-key";
    if (opts.signInClass === "api-key") {
      const key = opts.env.GEMINI_API_KEY;
      if (typeof key !== "string" || key.trim() === "") {
        fail("Antigravity: this account is set to a Gemini API key but GEMINI_API_KEY is empty.");
        return false;
      }
    }
    if (!methods.includes(methodId)) {
      fail(`Antigravity: this version of agy doesn't offer the "${methodId}" sign-in; update agy.`);
      return false;
    }
    try {
      await withTimeout(sendRpc("authenticate", { methodId }), SETUP_TIMEOUT_MS, "authenticate");
    } catch (err) {
      if (settled) return false;
      fail(`Antigravity: sign-in with ${methodId} failed (${err instanceof Error ? err.message : String(err)}).`);
      return false;
    }
    return true;
  }

  /** Mode first, model second; both fail closed. */
  async function configureSession(sessionResult: unknown): Promise<boolean> {
    const info = isRecord(sessionResult) ? sessionResult : {};
    // Mode.
    if (opts.acpMode !== null) {
      const modes = isRecord(info.modes) ? idsOf(info.modes.availableModes, "id", "modeId") : [];
      if (modes.length > 0 && !modes.includes(opts.acpMode)) {
        fail(`Antigravity doesn't offer the "${opts.acpMode}" mode (offered: ${modes.join(", ")}); the run was not started.`);
        return false;
      }
      try {
        await withTimeout(
          sendRpc("session/set_mode", { sessionId, modeId: opts.acpMode }),
          SETUP_TIMEOUT_MS,
          "session/set_mode",
        );
      } catch (err) {
        if (settled) return false;
        fail(`Antigravity refused the "${opts.acpMode}" mode (${err instanceof Error ? err.message : String(err)}); the run was not started.`);
        return false;
      }
    }
    // Model.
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
    const refuseModel = (): boolean => {
      const list = (available.length > 0 ? available : (modelOpt?.values ?? [])).slice(0, 12).join(", ");
      fail(
        `Antigravity doesn't offer the model "${modelId}" on this account${list ? ` (offered: ${list})` : ""}. Pick another model in the task settings.`,
      );
      return false;
    };
    try {
      if (available.length > 0 || modelOpt) {
        if (offered(modelId)) {
          if (available.length > 0) {
            await withTimeout(sendRpc("session/set_model", { sessionId, modelId }), SETUP_TIMEOUT_MS, "session/set_model");
          } else {
            await withTimeout(
              sendRpc("session/set_config_option", { sessionId, configId: modelOpt!.id, value: modelId }),
              SETUP_TIMEOUT_MS,
              "session/set_config_option",
            );
          }
        } else if (offered(baseModel)) {
          if (available.length > 0) {
            await withTimeout(sendRpc("session/set_model", { sessionId, modelId: baseModel }), SETUP_TIMEOUT_MS, "session/set_model");
          } else {
            await withTimeout(
              sendRpc("session/set_config_option", { sessionId, configId: modelOpt!.id, value: baseModel }),
              SETUP_TIMEOUT_MS,
              "session/set_config_option",
            );
          }
          if (effort && thoughtOpt && thoughtOpt.values.includes(effort)) {
            await withTimeout(
              sendRpc("session/set_config_option", { sessionId, configId: thoughtOpt.id, value: effort }),
              SETUP_TIMEOUT_MS,
              "session/set_config_option",
            );
          }
        } else if (modelOpt && available.length > 0 && modelOpt.values.includes(modelId)) {
          await withTimeout(
            sendRpc("session/set_config_option", { sessionId, configId: modelOpt.id, value: modelId }),
            SETUP_TIMEOUT_MS,
            "session/set_config_option",
          );
        } else {
          return refuseModel();
        }
      } else {
        // No list to check against: still ask for the model, and treat a
        // refusal like any other. Running on the agent's own default would
        // silently break the Gemini-only rule of a Google account (R4) and
        // the model the person picked, and there is no list to show them.
        try {
          await withTimeout(sendRpc("session/set_model", { sessionId, modelId }), SETUP_TIMEOUT_MS, "session/set_model");
        } catch (err) {
          if (settled) return false;
          fail(
            `Antigravity didn't accept the model "${modelId}" (${err instanceof Error ? err.message : String(err)}) and offered no model list to choose from; the run was not started. Pick another model in the task settings${opts.signInClass === "google-account" ? ", or try again after signing in with \`agy\`" : ""}.`,
          );
          return false;
        }
      }
    } catch (err) {
      if (settled) return false;
      fail(`Antigravity refused the model "${modelId}" (${err instanceof Error ? err.message : String(err)}); the run was not started.`);
      return false;
    }
    return !settled;
  }

  void (async () => {
    try {
      const initResult = await withTimeout(
        sendRpc("initialize", {
          protocolVersion: 1,
          // No `elicitation` capability: agy asks its questions in chat, and
          // the person answers in the send box. No fs or terminal either.
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "agetor", version: pkg.version },
        }),
        INITIALIZE_TIMEOUT_MS,
        "initialize",
      );
      if (settled) return;
      const init = isRecord(initResult) ? initResult : {};
      const agentInfo = isRecord(init.agentInfo) ? init.agentInfo : {};
      const version = asString(agentInfo.version);
      if (versionBelow(version, ANTIGRAVITY_ACP_MIN_VERSION)) {
        fail(`Antigravity ${version} is too old for ACP: update agy to ${ANTIGRAVITY_ACP_MIN_VERSION} or later.`);
        return;
      }
      if (!(await authenticate(init))) return;
      if (settled) return;

      const caps = isRecord(init.agentCapabilities) ? init.agentCapabilities : {};
      let opened: { result: unknown; resumed: boolean } | null;
      try {
        opened = await openSession(caps);
      } catch (err) {
        if (settled) return;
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
          );
          return;
        }
        throw err;
      }
      if (!opened || settled) return;
      const reported = isRecord(opened.result) ? asString(opened.result.sessionId) : undefined;
      sessionId = reported ?? (opened.resumed ? opts.resumeSessionId ?? null : null);
      if (!sessionId) {
        fail("antigravity acp: session response had no sessionId");
        return;
      }
      opts.onSessionId?.(sessionId);

      if (!(await configureSession(opened.result))) return;
      if (settled) return;

      promptInFlight = true;
      const promptResult = await sendRpc("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: opts.promptText }],
      });
      promptInFlight = false;
      if (settled) return;
      text.flush();
      const stop = isRecord(promptResult) ? asString(promptResult.stopReason) : undefined;
      if (killed || userCancelled || stop === "cancelled") {
        opts.onChunk("status", "Antigravity turn cancelled");
        settle(1);
        return;
      }
      if (stop === "refusal") {
        fail("Antigravity declined the request (refusal).");
        return;
      }
      if (stop === "max_tokens" || stop === "max_turn_requests") {
        fail(`Antigravity stopped early (${stop}).`);
        return;
      }
      settle(0);
    } catch (err) {
      promptInFlight = false;
      if (settled) return;
      fail(err instanceof Error ? err.message : String(err));
    }
  })();

  const handle: SpawnedAgent = {
    kill() {
      if (killed) return;
      killed = true;
      try {
        cancelPendingForTask(opts.taskId, "cancelled");
      } catch {
        /* the card registry must not keep a killed turn alive */
      }
      if (sessionId) {
        try {
          writeLine({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
        } catch {
          /* stdin already closed */
        }
      }
      if (!promptInFlight) {
        settle(1);
        return;
      }
      // agy answers the prompt with `cancelled`; if it doesn't, don't hang.
      const t = setTimeout(() => settle(1), killGraceMs);
      (t as { unref?: () => void }).unref?.();
    },
    writeInput() {
      return false;
    },
    done,
  };
  liveAgents.set(opts.taskId, handle);
  return handle;
}

/** Stop a live ACP child for a task (agent switch, archive, delete), and kill
 *  a leftover `agy -p` tmux session from before this driver — keyed to the task
 *  id on this instance's own tmux socket, never enumerated. */
export async function dropAntigravitySession(taskId: string): Promise<void> {
  const live = liveAgents.get(taskId);
  if (live) {
    try {
      live.kill();
    } catch {
      /* already gone */
    }
  }
  await killSessionByName(sessionNameFor(taskId));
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
 *  after the gate and `antigravityAcpModeId` accepted the mode, so it is always
 *  one of the five; anything else falls back to the most cautious label. */
function cardMode(mode: string): FxPermissionMode {
  return mode === "ask" || mode === "askAll" || mode === "plan" || mode === "auto" || mode === "yolo" ? mode : "askAll";
}
/**
 * Fake driver for `AGETOR_ANTIGRAVITY_DRIVER=fake`: only the permission-card
 * scenario lives here (the caller falls back to `makeFakeAgent` for every other
 * prompt). It registers the card through the same path as the real driver and
 * blocks until a person answers it.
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
    JSON.stringify({ id: toolCallId, name: "Run ls", input: { command: "ls" }, serverSide: false }),
    `tool_call:${toolCallId}:started`,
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
      JSON.stringify({ toolUseId: toolCallId, content: allowed ? "ok" : "rejected", isError: !allowed }),
      `tool_call:${toolCallId}:completed`,
    );
    opts.onChunk(
      "assistant",
      allowed ? "fake antigravity: the command was allowed" : "fake antigravity: the command was denied",
      "antigravity:acp:fake",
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
    writeInput: () => false,
    done,
  };
}
