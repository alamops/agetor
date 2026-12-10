import { statSync as fsStatSync } from "node:fs";
import path from "node:path";
import { dataDir } from "./db-path.ts";
import { isPlainDirBelow, readTextNoFollow } from "./no-follow.ts";
import {
  FX_USAGE_STATUS_PREFIX,
  type FxUsagePayload,
  type RunEventStream,
} from "../shared/types.ts";
import { type ChunkHandler } from "./agent-types.ts";

/**
 * GitHub Copilot's `--output-format json` event mapper, the usage-file and plan helpers and the turn's settle-order
 * tail, in one place with no driver, tmux or database in it (docs/architecture/harness-copilot.md,
 * docs/plans/agent-host-claude-sdk.md T70). They moved here from `copilot-tmux.ts`; the callers are the one-shot
 * runner (`copilot-exec.ts`), the fake driver (`copilot-fake.ts`), `orchestrator.ts` and the old-task follower
 * (`legacy-tmux/logs.ts`).
 */

/* ────────────────────────────────────────────────────────────────────────── *
 * Constants.
 * ────────────────────────────────────────────────────────────────────────── */

/** Status line emitted once per run when Copilot reports it isn't logged in. */
export const COPILOT_LOGIN_STATUS_TEXT =
  "GitHub Copilot isn't logged in — run `copilot login` in a terminal (or set COPILOT_GITHUB_TOKEN in this harness's env)";

/** Name of the synthetic plan `tool_use` (`copilotPlanChunk`). */
export const COPILOT_PLAN_TOOL_NAME = "copilot_plan";


/* ────────────────────────────────────────────────────────────────────────── *
 * Paths.
 * ────────────────────────────────────────────────────────────────────────── */

const COPILOT_LOG_DIR = path.join(dataDir, "copilot-logs");

/** Passed to Copilot as `--usage-output-file`. */
export function copilotUsagePath(runId: string): string {
  return path.join(COPILOT_LOG_DIR, `${runId}.usage.json`);
}

/**
 * Whether the launch must remove `COPILOT_ALLOW_ALL` from copilot's environment.
 * Fail closed: every mode except `auto` gets the guard — not just
 * `plan`/`ask` — because `buildCommand` grants allow-all only for `auto`.
 * A cross-kind `PATCH /tasks/:id` resets the mode (`reconcileTaskSession`),
 * so a foreign mode id (fx's `yolo`) normally never reaches a copilot spawn;
 * this is defense in depth against a write path that bypasses that PATCH, or
 * a Start racing its async reset. A value the harness env sets explicitly
 * always wins.
 */
export function shouldUnsetAllowAll(mode: string | null | undefined, env: Readonly<Record<string, string>>): boolean {
  return mode !== "auto" && !Object.hasOwn(env, "COPILOT_ALLOW_ALL");
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Usage file + plan helpers (pure / fs-only).
 * ────────────────────────────────────────────────────────────────────────── */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

const USAGE_TURN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

/**
 * Parse the JSON Copilot writes to `--usage-output-file` into the shared
 * usage-sentinel body. Shape (spike, 1.0.104):
 *   `{ modelMetrics: { <model>: { usage: { inputTokens, outputTokens,
 *      cacheReadTokens, cacheWriteTokens, reasoningTokens? }, totalNanoAiu? } },
 *      totalNanoAiu?, aiCreditsStatus?, codeChanges }`
 * Token fields are summed across `modelMetrics` (a turn can span models);
 * a field no model reported is omitted. The `totalNanoAiu` credit figures are
 * deliberately NOT surfaced: the nano-AIU → AI-credits conversion could not be
 * verified against Copilot's own credit display (plan §3.4 / §8 A4), and a
 * wrong number on a billing chip is worse than none. Returns `null` for
 * unparsable text or when no token field is present.
 */
export function parseCopilotUsageFile(text: string): FxUsagePayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const sums: Partial<Record<(typeof USAGE_TURN_FIELDS)[number], number>> = {};
  const metrics = parsed.modelMetrics;
  if (isRecord(metrics)) {
    for (const entry of Object.values(metrics)) {
      if (!isRecord(entry)) continue;
      const usage = entry.usage;
      if (isRecord(usage)) {
        for (const field of USAGE_TURN_FIELDS) {
          const n = finiteNumber(usage[field]);
          if (n !== undefined) sums[field] = (sums[field] ?? 0) + n;
        }
      }
    }
  }

  const turn: NonNullable<FxUsagePayload["turn"]> = {};
  for (const field of USAGE_TURN_FIELDS) {
    const n = sums[field];
    if (n !== undefined) turn[field] = n;
  }
  return Object.keys(turn).length > 0 ? { turn } : null;
}

/** The `status` chunk body for a usage payload (`FX_USAGE_STATUS_PREFIX` + JSON). */
export function copilotUsageSentinel(payload: FxUsagePayload): string {
  return FX_USAGE_STATUS_PREFIX + JSON.stringify(payload);
}

/**
 * `plan.md` Copilot writes in Plan mode:
 * `$COPILOT_HOME/session-state/<sessionId>/plan.md`. Returned only when its
 * mtime is at/after `sinceMs` (this turn wrote it — a stale file from an
 * earlier turn must not resurrect an old plan) and the content is non-blank.
 */
export function readCopilotPlanFile(
  copilotHome: string,
  sessionId: string,
  sinceMs: number,
): string | null {
  if (!sessionId || sessionId.includes("/") || sessionId.includes("\\") || sessionId.includes("..")) {
    return null;
  }
  const file = path.join(copilotHome, "session-state", sessionId, "plan.md");
  try {
    // The session folder and `plan.md` are the agent's to rewrite: refuse a
    // folder chain below the Copilot home that holds a symlink, and open the
    // file itself no-follow, so a link into a protected folder is never read
    // under Agetor's identity (D26).
    if (!isPlainDirBelow(copilotHome, path.dirname(file))) return null;
    const st = fsStatSync(file);
    if (!st.isFile() || st.mtimeMs < sinceMs) return null;
    const content = readTextNoFollow(file);
    return content.trim().length > 0 ? content : null;
  } catch {
    return null;
  }
}

/**
 * The synthetic `tool_use` that carries a Plan-mode turn's plan: Copilot has
 * no plan tool call to anchor a card to, so the driver invents one that the
 * orchestrator's `detectCopilotPlan` (and RunPanel's `PlanCard`
 * substitution) can recognise by `name`.
 */
export function copilotPlanChunk(
  runId: string,
  content: string,
): { stream: "tool_use"; data: string; lineUuid: string } {
  return {
    stream: "tool_use",
    data: JSON.stringify({
      id: `copilot-plan:${runId}`,
      name: COPILOT_PLAN_TOOL_NAME,
      input: { plan: content },
      serverSide: false,
    }),
    lineUuid: `copilot:plan:${runId}`,
  };
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Event mapping (Copilot `--output-format json` line → agetor RunEvent chunks).
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Envelope of one Copilot event line (investigation §2):
 * `{type, data, id, timestamp, parentId, ephemeral?}`. `id` is a uuid and the
 * basis of the line uuid (`copilot:<id>`).
 */
export interface CopilotEvent {
  type?: string;
  data?: Record<string, unknown>;
  id?: string;
  timestamp?: string | number;
  parentId?: string | null;
  ephemeral?: boolean;
}

export interface CopilotChunk {
  stream: RunEventStream;
  data: string;
  lineUuid?: string;
}

/**
 * Where Copilot subagent activity goes. The orchestrator implements it
 * (`makeCopilotSubagentSink`): `started` inserts a `subagents` row,
 * `event` appends a run event attributed to that subagent, `settled` /
 * `settleAll` close rows. Called synchronously from the mapper; every method
 * must be idempotent (reattach replays from offset 0).
 */
export interface CopilotSubagentSink {
  started(info: {
    toolCallId: string;
    name: string;
    description: string;
    agentType?: string;
  }): void;
  event(parentToolCallId: string, stream: RunEventStream, data: string, lineUuid: string): void;
  settled(toolCallId: string, status: "completed" | "failed"): void;
  settleAll(status: "completed" | "failed" | "orphaned"): void;
}

export interface CopilotMapCtx {
  runId: string;
  /** The model id the task asked for (`"auto"` enables the auto-picked line). */
  model: string | null;
  /** The agetor mode id (`auto` / `plan` / `ask`). */
  mode: string | null;
  turnStartedAt: number;
  /** Receives events whose `data.parentToolCallId` is set; absent → dropped. */
  sink?: CopilotSubagentSink;
  /** An `abort` event was seen this turn. */
  aborted: boolean;
  /** Latest `exit_plan_mode.requested` `planContent`. */
  planContent: string | null;
  autoReported: boolean;
  loginReported: boolean;
  /** Distinct retry/effort notice texts already surfaced. */
  noticesSeen: Set<string>;
  /** Parent keys ("" = main stream) with an `assistant.reasoning` since the last message. */
  reasoningSeen: Set<string>;
}

export function createCopilotMapCtx(init: {
  runId: string;
  model: string | null;
  mode: string | null;
  turnStartedAt: number;
  sink?: CopilotSubagentSink;
}): CopilotMapCtx {
  return {
    runId: init.runId,
    model: init.model,
    mode: init.mode,
    turnStartedAt: init.turnStartedAt,
    sink: init.sink,
    aborted: false,
    planContent: null,
    autoReported: false,
    loginReported: false,
    noticesSeen: new Set(),
    reasoningSeen: new Set(),
  };
}

export interface CopilotMapResult {
  /** Main-stream chunks to emit, in order. Subagent chunks went to `ctx.sink`. */
  chunks: CopilotChunk[];
  /** Set on `result`: the turn's exit code (non-zero after an unrequested abort). */
  done?: number;
  /** Set on `result`: Copilot's own session id. */
  sessionId?: string;
}

/** Ephemeral event types the mapper still acts on. */
const EPHEMERAL_HANDLED = new Set(["session.info", "assistant.turn_retry", "exit_plan_mode.requested"]);

const NO_AUTH_RE = /No authentication information found/;
const RETRY_RE = /retry/i;
const EFFORT_NOTICE_RE = /reasoning|effort/i;

function firstString(rec: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = str(rec[k]);
    if (v && v.trim()) return v.trim();
  }
  return undefined;
}

function toolResultContent(data: Record<string, unknown>): string {
  const success = data.success !== false;
  const result = data.result;
  const error = data.error;
  const errText = isRecord(error) ? str(error.message) : str(error);
  const resultText = isRecord(result)
    ? (typeof result.content === "string"
        ? result.content
        : typeof result.detailedContent === "string"
          ? result.detailedContent
          : result.content !== undefined
            ? JSON.stringify(result.content)
            : "")
    : typeof result === "string"
      ? result
      : "";
  if (!success) return errText ?? (resultText || "tool failed");
  return resultText;
}

/**
 * Map one raw log line. Pure apart from `ctx` mutation and the `ctx.sink`
 * calls for subagent events. `lineIndex` is the 0-based index among
 * non-empty log lines (stable across an offset-0 reattach replay).
 *
 * Rows (plan §3.1): assistant.message → `assistant` (+ `thinking` fallback
 * from `reasoningText` when no `assistant.reasoning` preceded it);
 * assistant.reasoning → `thinking`; tool.execution_start/complete →
 * `tool_use`/`tool_result` (MCP tools named `<server> · <tool>`); any event
 * with `data.parentToolCallId` → `ctx.sink.event` instead of the main stream;
 * subagent.* → sink; session.error/warning, retry notices, compaction →
 * `status`; exit_plan_mode.requested → stash; abort → flag + status;
 * result → `done`. `user.message`, ephemeral deltas and unknown types are
 * ignored. A non-JSON line → `stderr` (+ the login status once per run on
 * Copilot's "No authentication information found").
 */
export function mapCopilotEvent(line: string, lineIndex: number, ctx: CopilotMapCtx): CopilotMapResult {
  const chunks: CopilotChunk[] = [];
  const text = line.trim();
  if (!text) return { chunks };

  const noteLogin = (haystack: string): void => {
    if (!ctx.loginReported && NO_AUTH_RE.test(haystack)) {
      ctx.loginReported = true;
      chunks.push({ stream: "status", data: COPILOT_LOGIN_STATUS_TEXT, lineUuid: `copilot:login:${ctx.runId}` });
    }
  };

  let evt: unknown;
  try {
    evt = JSON.parse(text);
  } catch {
    evt = undefined;
  }
  if (!isRecord(evt) || typeof evt.type !== "string") {
    chunks.push({ stream: "stderr", data: text, lineUuid: `copilot:raw:${ctx.runId}:${lineIndex}` });
    noteLogin(text);
    return { chunks };
  }

  const type = evt.type;
  const data = isRecord(evt.data) ? evt.data : {};
  // The line-index fallbacks carry the run id: boot reattach seeds the
  // TASK-wide seen-uuid set, so a bare `line:<n>` would collide with the same
  // index of an earlier run of the task and be dropped as already seen.
  const eventId = typeof evt.id === "string" && evt.id ? evt.id : `line:${ctx.runId}:${lineIndex}`;
  const uuid = `copilot:${eventId}`;
  if (evt.ephemeral === true && !EPHEMERAL_HANDLED.has(type)) return { chunks };

  const parent = str(data.parentToolCallId) ?? str(evt.parentToolCallId);
  const out = (stream: RunEventStream, payload: string, lineUuid: string): void => {
    if (parent) ctx.sink?.event(parent, stream, payload, lineUuid);
    else chunks.push({ stream, data: payload, lineUuid });
  };
  /** Status lines belong to the main stream only. */
  const status = (message: string, lineUuid: string): void => {
    if (!parent) chunks.push({ stream: "status", data: message, lineUuid });
  };

  switch (type) {
    case "assistant.reasoning": {
      const content = typeof data.content === "string" ? data.content : "";
      ctx.reasoningSeen.add(parent ?? "");
      if (content.trim()) out("thinking", content, uuid);
      return { chunks };
    }

    case "assistant.message": {
      const key = parent ?? "";
      const sawReasoning = ctx.reasoningSeen.delete(key);
      const model = str(data.model);
      if (!parent && model && ctx.model === "auto" && !ctx.autoReported) {
        ctx.autoReported = true;
        status(`GitHub Copilot auto picked ${model}`, `${uuid}:model`);
      }
      const reasoningText = typeof data.reasoningText === "string" ? data.reasoningText : "";
      if (!sawReasoning && reasoningText.trim()) out("thinking", reasoningText, `${uuid}:thinking`);
      const content = typeof data.content === "string" ? data.content : "";
      if (content.trim()) out("assistant", content, uuid);
      return { chunks };
    }

    case "tool.execution_start": {
      const toolCallId = str(data.toolCallId);
      if (!toolCallId) return { chunks };
      const toolName = str(data.toolName) ?? "tool";
      const server = str(data.mcpServerName);
      const mcpTool = str(data.mcpToolName);
      const name = server ? `${server} · ${mcpTool ?? toolName}` : toolName;
      out(
        "tool_use",
        JSON.stringify({
          id: toolCallId,
          name,
          input: data.arguments ?? {},
          serverSide: false,
        }),
        uuid,
      );
      return { chunks };
    }

    case "tool.execution_complete": {
      const toolCallId = str(data.toolCallId);
      if (!toolCallId) return { chunks };
      out(
        "tool_result",
        JSON.stringify({
          toolUseId: toolCallId,
          content: toolResultContent(data),
          isError: data.success === false,
        }),
        uuid,
      );
      return { chunks };
    }

    case "subagent.started": {
      const toolCallId = str(data.toolCallId);
      if (!toolCallId) return { chunks };
      const name = str(data.agentDisplayName) ?? str(data.agentName) ?? "subagent";
      ctx.sink?.started({
        toolCallId,
        name,
        description: typeof data.agentDescription === "string" ? data.agentDescription : "",
        agentType: str(data.agentType),
      });
      return { chunks };
    }

    case "subagent.completed": {
      const toolCallId = str(data.toolCallId);
      // A cancelled subagent reads as "failed": the sink has no cancelled state.
      if (toolCallId) ctx.sink?.settled(toolCallId, data.cancelled === true ? "failed" : "completed");
      return { chunks };
    }

    case "subagent.failed": {
      const toolCallId = str(data.toolCallId);
      if (toolCallId) ctx.sink?.settled(toolCallId, "failed");
      return { chunks };
    }

    case "session.error": {
      const message = firstString(data, ["message"]) ?? "session error";
      const remediation = firstString(data, ["remediation"]);
      status(`⚠ GitHub Copilot: ${message}${remediation ? ` — ${remediation}` : ""}`, uuid);
      noteLogin(`${message} ${remediation ?? ""}`);
      return { chunks };
    }

    case "session.warning": {
      const message = firstString(data, ["message"]);
      if (message) status(`⚠ ${message}`, uuid);
      return { chunks };
    }

    case "assistant.turn_retry":
    case "session.info": {
      // A turn_retry carries only a machine `reason` (e.g. "api_error");
      // the paired session.info{infoType:"model_retry"} has the prose.
      const reason = type === "assistant.turn_retry" ? firstString(data, ["reason"]) : undefined;
      const message =
        firstString(data, ["message", "error", "errorMessage"]) ??
        (type === "assistant.turn_retry" ? (reason ? `retrying request (${reason})…` : "retrying request…") : undefined);
      if (!message) return { chunks };
      // session.info is general-purpose: only retry notices and
      // effort/reasoning reports (plan §8 A7) are worth a status line.
      const isRetry = type === "assistant.turn_retry" || RETRY_RE.test(message);
      if (!isRetry && !EFFORT_NOTICE_RE.test(message)) return { chunks };
      const textLine = isRetry ? `↻ GitHub Copilot: ${message}` : `ℹ GitHub Copilot: ${message}`;
      if (ctx.noticesSeen.has(textLine)) return { chunks };
      ctx.noticesSeen.add(textLine);
      status(textLine, uuid);
      return { chunks };
    }

    case "session.compaction_start":
      status("context compacting…", uuid);
      return { chunks };

    case "session.compaction_complete":
      status("context compacted", uuid);
      return { chunks };

    case "exit_plan_mode.requested": {
      const planContent = typeof data.planContent === "string" ? data.planContent : "";
      if (planContent.trim()) ctx.planContent = planContent;
      return { chunks };
    }

    case "abort": {
      ctx.aborted = true;
      status("turn aborted", uuid);
      return { chunks };
    }

    case "result": {
      // Real 1.0.104 output carries `exitCode`/`sessionId` at the top level
      // of the event (no `data`, no `id`); `data` is a defensive fallback.
      const exitCode = finiteNumber(evt.exitCode) ?? finiteNumber(data.exitCode) ?? 0;
      // Copilot answers SIGINT/SIGTERM with abort + result.exitCode 0 + rc 0.
      // agetor's own Stop resolves via kill(); an abort that reaches here
      // came from elsewhere, so it must not read as success.
      const done = ctx.aborted && exitCode === 0 ? 1 : exitCode;
      return { chunks, done, sessionId: str(evt.sessionId) ?? str(data.sessionId) };
    }

    default:
      return { chunks };
  }
}

/* ────────────────────────────────────────────────────────────────────────── *
 * Turn finalisation (shared by the real driver and the fake player).
 * ────────────────────────────────────────────────────────────────────────── */

export interface CopilotFinalizeInput {
  runId: string;
  code: number;
  mode: string | null;
  sessionId: string;
  copilotHome: string;
  turnStartedAt: number;
  ctx: CopilotMapCtx;
  /** Raw text of the usage file, or null when there is none. */
  usageText: string | null;
  emit: ChunkHandler;
  sink?: CopilotSubagentSink;
}

/**
 * The settle-order tail of a turn (plan §3.1), run just BEFORE the turn's
 * `done` promise resolves:
 *   1. the usage sentinel (`copilot:usage:<runId>`), when the usage file
 *      parsed to something;
 *   2. in Plan mode on a successful turn, the plan chunk — the
 *      `exit_plan_mode.requested` `planContent` first, else a `plan.md`
 *      written this turn;
 *   3. `sink.settleAll` (`completed` on code 0, else `orphaned`) so no stray
 *      `running` subagent row holds the task in `running`.
 * Each step is isolated: a throwing emitter/sink never blocks the next one.
 */
export function finalizeCopilotTurn(input: CopilotFinalizeInput): void {
  try {
    const payload = input.usageText === null ? null : parseCopilotUsageFile(input.usageText);
    if (payload) {
      input.emit("status", copilotUsageSentinel(payload), `copilot:usage:${input.runId}`);
    }
  } catch {
    /* usage is best-effort */
  }
  try {
    if (input.mode === "plan" && input.code === 0) {
      const content =
        (input.ctx.planContent && input.ctx.planContent.trim() ? input.ctx.planContent : null) ??
        readCopilotPlanFile(input.copilotHome, input.sessionId, input.turnStartedAt);
      if (content) {
        const chunk = copilotPlanChunk(input.runId, content);
        input.emit(chunk.stream, chunk.data, chunk.lineUuid);
      }
    }
  } catch {
    /* plan detection is best-effort */
  }
  try {
    input.sink?.settleAll(input.code === 0 ? "completed" : "orphaned");
  } catch {
    /* sink failures must not strand the run */
  }
}

