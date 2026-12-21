/**
 * Every message shape the Claude stub speaks, in ONE module, so a later task
 * (T22) can adjust a shape once. Three families:
 *
 *   1. stdin  - what the Agent SDK writes to `claude`: user messages, control
 *      requests (`initialize`, `interrupt`, `set_permission_mode`, `set_model`,
 *      ...), control responses to our `can_use_tool` requests.
 *   2. stdout - what `claude --output-format stream-json` writes: system
 *      init, assistant and user lines, `result`, `session_state_changed`,
 *      `rate_limit_event`, background task events, `conversation_reset`,
 *      control responses and our own control requests (`can_use_tool`).
 *   3. transcript - the lines `claude` appends to
 *      `<CLAUDE_CONFIG_DIR>/projects/<encoded cwd>/<session id>.jsonl`, in the
 *      formats `claude-transcript.ts` parses. The core reads the transcript,
 *      not the stream.
 *
 * Shapes follow `@anthropic-ai/claude-agent-sdk` 0.3.337 `sdk.d.ts` (the
 * SDKControl*, SDKUserMessage, SDKSystemMessage, SDKResult*, SDKAssistantMessage,
 * SDKSessionStateChangedMessage, SDKRateLimitEvent, SDKTask*,
 * SDKBackgroundTasksChangedMessage and SDKConversationResetMessage types) and
 * what claude 2.1.339 writes (docs/plans/agent-host-claude-sdk.md section 2.1).
 *
 * Assumptions a real run should re-check (the plan has no live capture of
 * them): the stub sends `system init` at the start of EVERY turn; an interrupted
 * turn ends with a `result` of `subtype: "error_during_execution"` and
 * `terminal_reason: "aborted_tools"`; a background notification is written as
 * a `queue-operation` enqueue plus a `user` line with `origin.kind:
 * "task-notification"`; a stopped background task ends with a `task_notification`
 * of status `stopped` and starts no follow-up turn; `/clear` writes its command
 * lines to the session it leaves.
 *
 * UNVERIFIED AND LOAD-BEARING FOR P10: the stub writes the first user line of a
 * transcript with the client's own `uuid` (the id the SDK was sent). Nothing in
 * the plan's live checks shows that real claude does this (F5 only shows our id
 * in `source_uuid` of a folded message). P10 matches a run's message in the
 * transcript by that id, so T33 MUST check it against a live claude before
 * relying on it; if real claude stamps its own uuid, `tUser` and the stub's
 * `runTurn` change here and nowhere else.
 */

import { homedir } from "node:os";
import path from "node:path";

export const STUB_CLAUDE_VERSION = "2.1.350";
/** What the stub reports when CLAUDE_STUB_CAPS names no `interrupt_receipt_v1`: a claude older than P19's floor. */
export const STUB_OLD_CLAUDE_VERSION = "2.1.300";
/** The one capability the stub has: `interrupt` answers with `still_queued` and honours `cancel_queued`. */
export const CAP_INTERRUPT_RECEIPT = "interrupt_receipt_v1";
/** CLAUDE_STUB_VERSION=unknown: init and initialize carry no version, `--version` fails. */
export const STUB_UNKNOWN_VERSION = "unknown";
export const STUB_MODEL = "claude-haiku-stub";

/** Markers in a user message that steer the stub (documented in claude-stub.ts). */
export const STUB_MARKERS = {
  ask: "__stub_ask__",
  plan: "__stub_plan__",
  perm: "__stub_perm__",
  error: "__stub_error__",
  limit: "__stub_limit__",
  rateWarn: "__stub_ratewarn__",
  crash: "__stub_crash__",
  exit0: "__stub_exit0__",
  hang: "__stub_hang__",
  sleep: (ms: number): string => `__stub_sleep_${ms}__`,
  bg: (ms: number): string => `__stub_bg_${ms}__`,
  fg: (ms: number): string => `__stub_fg_${ms}__`,
  wakeup: (ms: number): string => `__stub_wakeup_${ms}__`,
  crashWith: (code: number): string => `__stub_crash_${code}__`,
} as const;

/** The text the stub's AskUserQuestion and ExitPlanMode calls carry. */
export const STUB_QUESTION = "Which color?";
export const STUB_PLAN_TEXT = "1. Do A\n2. Do B";

export type PermissionModeName = "default" | "acceptEdits" | "bypassPermissions" | "plan" | "dontAsk" | "auto";
export const PERMISSION_MODES: readonly PermissionModeName[] = ["default", "acceptEdits", "bypassPermissions", "plan", "dontAsk", "auto"];

// ---------------------------------------------------------------------------
// stdin
// ---------------------------------------------------------------------------

export type MessagePriority = "now" | "next" | "later";

export interface StdinUserMessage {
  type: "user";
  message: { role: "user"; content: string | Array<{ type: string; text?: string; [k: string]: unknown }> };
  parent_tool_use_id?: string | null;
  session_id?: string;
  uuid?: string;
  priority?: MessagePriority;
  origin?: { kind: string; [k: string]: unknown };
  shouldQuery?: boolean;
}

export interface StdinControlRequest {
  type: "control_request";
  request_id: string;
  request: { subtype: string; [k: string]: unknown };
}

export interface StdinControlResponse {
  type: "control_response";
  response:
    | { subtype: "success"; request_id: string; response?: Record<string, unknown> }
    | { subtype: "error"; request_id: string; error: string };
}

export interface StdinControlCancel {
  type: "control_cancel_request";
  request_id: string;
}

export type StdinMessage = StdinUserMessage | StdinControlRequest | StdinControlResponse | StdinControlCancel | { type: string; [k: string]: unknown };

/** What the SDK answers to a `can_use_tool` request. */
export interface PermissionUpdate {
  type: string;
  mode?: string;
  destination?: string;
  [k: string]: unknown;
}

export type PermissionDecision =
  | { behavior: "allow"; updatedInput?: Record<string, unknown>; updatedPermissions?: PermissionUpdate[] }
  | { behavior: "deny"; message?: string; interrupt?: boolean };

/** The user message the SDK writes for `query.streamInput` / a prompt iterable. */
export function userInput(text: string, opts: { uuid?: string; priority?: MessagePriority; origin?: StdinUserMessage["origin"] } = {}): StdinUserMessage {
  const msg: StdinUserMessage = {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    session_id: "",
  };
  if (opts.uuid !== undefined) msg.uuid = opts.uuid;
  if (opts.priority !== undefined) msg.priority = opts.priority;
  if (opts.origin !== undefined) msg.origin = opts.origin;
  return msg;
}

export function controlRequest(requestId: string, request: StdinControlRequest["request"]): StdinControlRequest {
  return { type: "control_request", request_id: requestId, request };
}

export function permissionResponse(requestId: string, decision: PermissionDecision): StdinControlResponse {
  return { type: "control_response", response: { subtype: "success", request_id: requestId, response: decision as unknown as Record<string, unknown> } };
}

// ---------------------------------------------------------------------------
// stdout
// ---------------------------------------------------------------------------

export interface SessionCtx {
  sessionId: string;
  cwd: string;
}

const ZERO_USAGE = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
  service_tier: "standard",
};

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export function controlSuccess(requestId: string, response: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "control_response", response: { subtype: "success", request_id: requestId, response } };
}

/** `code` is what the SDK gives as `errorCode` of the error it throws. */
export function controlError(requestId: string, error: string, code?: string): Record<string, unknown> {
  return { type: "control_response", response: { subtype: "error", request_id: requestId, error, ...(code ? { error_code: code } : {}) } };
}

export function initializeResponse(pending: unknown[], version: string = STUB_CLAUDE_VERSION, account?: { loggedIn?: boolean }): Record<string, unknown> {
  const { loggedIn = true, ...signedIn } = account ?? {};
  const out: Record<string, unknown> = {
    commands: [
      { name: "clear", description: "Clear conversation history", argumentHint: "" },
      { name: "config", description: "Open config", argumentHint: "" },
    ],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [
      { value: "default", displayName: "Default (stub)", description: "Stub default model" },
      { value: STUB_MODEL, displayName: "Haiku (stub)", description: "Stub model" },
    ],
    account: loggedIn ? signedIn : {},
    pending_permission_requests: pending,
    pending_user_dialog_requests: [],
    pending_elicitation_requests: [],
  };
  if (version !== STUB_UNKNOWN_VERSION) out.claude_code_version = version;
  return out;
}

export function interruptResponse(stillQueued: string[], cancelled: string[] | null): Record<string, unknown> {
  return cancelled === null ? { still_queued: stillQueued } : { still_queued: stillQueued, cancelled };
}

/** `can_use_tool`: claude asks the host (the SDK's `canUseTool` callback). */
export function canUseToolRequest(
  requestId: string,
  tool: { name: string; input: Record<string, unknown>; toolUseId: string; suggestions?: unknown[] },
): Record<string, unknown> {
  const request: Record<string, unknown> = {
    subtype: "can_use_tool",
    tool_name: tool.name,
    input: tool.input,
    tool_use_id: tool.toolUseId,
    display_name: tool.name,
    description: `stub ${tool.name} call`,
  };
  if (tool.suggestions) request.permission_suggestions = tool.suggestions;
  return { type: "control_request", request_id: requestId, request };
}

export function controlCancel(requestId: string): Record<string, unknown> {
  return { type: "control_cancel_request", request_id: requestId };
}

export function systemInit(ctx: SessionCtx, o: { uuid: string; model: string; permissionMode: string; version?: string; capabilities?: string[]; mcpServers?: unknown[] }): Record<string, unknown> {
  const version = o.version ?? STUB_CLAUDE_VERSION;
  const out: Record<string, unknown> = {
    type: "system",
    subtype: "init",
    cwd: ctx.cwd,
    session_id: ctx.sessionId,
    tools: ["Bash", "Read", "Edit", "AskUserQuestion", "ExitPlanMode"],
    mcp_servers: o.mcpServers ?? [],
    model: o.model,
    permissionMode: o.permissionMode,
    slash_commands: ["clear", "config"],
    apiKeySource: "none",
    output_style: "default",
    skills: [],
    plugins: [],
    agents: [],
    uuid: o.uuid,
  };
  if (version !== STUB_UNKNOWN_VERSION) out.claude_code_version = version;
  if (o.capabilities && o.capabilities.length > 0 && version !== STUB_UNKNOWN_VERSION) out.capabilities = o.capabilities;
  return out;
}

/** `tool_progress`: its `tool_use_id` is NOT the one `task_started` names (F14), so `backgroundTasks` with it finds nothing. */
export function toolProgress(ctx: SessionCtx, o: { uuid: string; progressToolUseId: string; toolName: string; taskId: string; elapsedSeconds: number }): Record<string, unknown> {
  return {
    type: "tool_progress",
    tool_use_id: o.progressToolUseId,
    tool_name: o.toolName,
    parent_tool_use_id: null,
    elapsed_time_seconds: o.elapsedSeconds,
    task_id: o.taskId,
    uuid: o.uuid,
    session_id: ctx.sessionId,
  };
}

export function sessionState(ctx: SessionCtx, state: "idle" | "running" | "requires_action", uuid: string): Record<string, unknown> {
  return { type: "system", subtype: "session_state_changed", state, uuid, session_id: ctx.sessionId };
}

export function assistantOut(
  ctx: SessionCtx,
  o: { uuid: string; messageId: string; model: string; content: ContentBlock[]; stopReason: "end_turn" | "tool_use" | "stop_sequence"; userMessageUuid?: string; userMessageUuids?: string[]; error?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: "assistant",
    message: {
      id: o.messageId,
      type: "message",
      role: "assistant",
      model: o.model,
      content: o.content,
      stop_reason: o.stopReason,
      stop_sequence: null,
      usage: ZERO_USAGE,
    },
    parent_tool_use_id: null,
    uuid: o.uuid,
    session_id: ctx.sessionId,
  };
  if (o.userMessageUuid !== undefined) out.user_message_uuid = o.userMessageUuid;
  if (o.userMessageUuids !== undefined) out.user_message_uuids = o.userMessageUuids;
  if (o.error !== undefined) out.error = o.error;
  return out;
}

export function toolResultOut(ctx: SessionCtx, o: { uuid: string; toolUseId: string; content: string; isError?: boolean; toolUseResult?: unknown }): Record<string, unknown> {
  const block: ContentBlock = { type: "tool_result", tool_use_id: o.toolUseId, content: o.content };
  if (o.isError) block.is_error = true;
  const out: Record<string, unknown> = {
    type: "user",
    message: { role: "user", content: [block] },
    parent_tool_use_id: null,
    uuid: o.uuid,
    session_id: ctx.sessionId,
  };
  if (o.toolUseResult !== undefined) out.tool_use_result = o.toolUseResult;
  return out;
}

export interface ResultOpts {
  uuid: string;
  /** `success` (also with `isError`, F32) or the aborted-turn subtype. */
  subtype: "success" | "error_during_execution";
  isError: boolean;
  text: string;
  durationMs: number;
  numTurns: number;
  /** Client message ids this turn consumed; omitted for a turn that carried none of ours (F15, F32). */
  userMessageUuids?: string[];
  origin?: { kind: string };
  queuedTurnCount: number;
  terminalReason?: string;
  apiErrorStatus?: number;
  /** Set on a local command (`/config`): the command's own text. */
  localCommand?: string;
}

export function resultOut(ctx: SessionCtx, o: ResultOpts): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: "result",
    subtype: o.subtype,
    is_error: o.isError,
    duration_ms: o.durationMs,
    duration_api_ms: o.localCommand === undefined ? Math.max(0, Math.floor(o.durationMs / 2)) : 0,
    num_turns: o.numTurns,
    stop_reason: o.subtype === "success" ? "end_turn" : null,
    total_cost_usd: 0,
    usage: ZERO_USAGE,
    modelUsage: {},
    permission_denials: [],
    queued_turn_count: o.queuedTurnCount,
    uuid: o.uuid,
    session_id: ctx.sessionId,
  };
  if (o.subtype === "success") out.result = o.text;
  else out.errors = [o.text];
  if (o.userMessageUuids && o.userMessageUuids.length > 0) {
    out.user_message_uuid = o.userMessageUuids[0];
    out.user_message_uuids = o.userMessageUuids;
  }
  if (o.origin) out.origin = o.origin;
  if (o.terminalReason) out.terminal_reason = o.terminalReason;
  if (o.apiErrorStatus !== undefined) out.api_error_status = o.apiErrorStatus;
  if (o.localCommand !== undefined) out.local_command = o.localCommand;
  return out;
}

export function localCommandOutput(ctx: SessionCtx, uuid: string, content: string): Record<string, unknown> {
  return { type: "system", subtype: "local_command_output", content, uuid, session_id: ctx.sessionId };
}

export function conversationReset(ctx: SessionCtx, o: { uuid: string; newConversationId: string; userMessageUuid?: string }): Record<string, unknown> {
  const out: Record<string, unknown> = {
    type: "conversation_reset",
    new_conversation_id: o.newConversationId,
    trigger: "clear",
    uuid: o.uuid,
    session_id: ctx.sessionId,
    timestamp: new Date().toISOString(),
  };
  if (o.userMessageUuid !== undefined) out.user_message_uuid = o.userMessageUuid;
  return out;
}

export function rateLimitEvent(ctx: SessionCtx, uuid: string, status: "allowed" | "allowed_warning" | "rejected"): Record<string, unknown> {
  return {
    type: "rate_limit_event",
    rate_limit_info: {
      status,
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
      rateLimitType: "five_hour",
      utilization: status === "allowed" ? 0.1 : status === "allowed_warning" ? 0.9 : 1,
    },
    uuid,
    session_id: ctx.sessionId,
  };
}

export interface BgTask {
  task_id: string;
  run_id?: string;
  task_type: string;
  description: string;
}

export function taskStarted(ctx: SessionCtx, o: { uuid: string; task: BgTask; toolUseId: string; backgrounded: boolean }): Record<string, unknown> {
  return {
    type: "system",
    subtype: "task_started",
    task_id: o.task.task_id,
    run_id: o.task.run_id,
    tool_use_id: o.toolUseId,
    description: o.task.description,
    task_type: o.task.task_type,
    is_backgrounded: o.backgrounded,
    uuid: o.uuid,
    session_id: ctx.sessionId,
  };
}

export function backgroundTasksChanged(ctx: SessionCtx, uuid: string, tasks: BgTask[]): Record<string, unknown> {
  return { type: "system", subtype: "background_tasks_changed", tasks, uuid, session_id: ctx.sessionId };
}

export function taskNotification(
  ctx: SessionCtx,
  o: { uuid: string; task: BgTask; toolUseId: string; summary: string; outputFile: string; status?: "completed" | "stopped" },
): Record<string, unknown> {
  return {
    type: "system",
    subtype: "task_notification",
    task_id: o.task.task_id,
    run_id: o.task.run_id,
    tool_use_id: o.toolUseId,
    status: o.status ?? "completed",
    output_file: o.outputFile,
    summary: o.summary,
    uuid: o.uuid,
    session_id: ctx.sessionId,
  };
}

/** The `<task-notification>` payload claude injects as a synthetic user message. */
export function taskNotificationXml(task: BgTask, toolUseId: string, summary: string, outputFile: string): string {
  return `<task-notification>\n<task-id>${task.task_id}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>${outputFile}</output-file>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>`;
}

// ---------------------------------------------------------------------------
// transcript (the session JSONL)
// ---------------------------------------------------------------------------

/**
 * `<CLAUDE_CONFIG_DIR>/projects/<encoded cwd>/<session id>.jsonl`: the same
 * rule as `jsonlPathFor(cwd, id, null)` in claude-session-path.ts. It is written
 * out here because that module reaches the data folder on import (it makes
 * `~/.agetor`), and a stub must never touch it; claude-stub.test.ts pins the
 * two to each other.
 */
export function transcriptPath(cwd: string, sessionId: string, env: Record<string, string | undefined> = process.env): string {
  const root = env.CLAUDE_CONFIG_DIR || path.join(homedir(), ".claude");
  return path.join(root, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
}

export interface TranscriptCtx extends SessionCtx {
  parentUuid: string | null;
  permissionMode: string;
  /** The `version` field of each line; the stub's own version unless it is unknown. */
  version?: string;
}

function base(ctx: TranscriptCtx, type: string, uuid: string): Record<string, unknown> {
  return {
    parentUuid: ctx.parentUuid,
    isSidechain: false,
    userType: "external",
    cwd: ctx.cwd,
    sessionId: ctx.sessionId,
    version: ctx.version ?? STUB_CLAUDE_VERSION,
    gitBranch: "stub",
    type,
    uuid,
    timestamp: new Date().toISOString(),
  };
}

export function tUser(ctx: TranscriptCtx, o: { uuid: string; content: string | ContentBlock[]; origin?: { kind: string }; toolUseResult?: unknown; isMeta?: boolean }): Record<string, unknown> {
  const line = base(ctx, "user", o.uuid);
  line.message = { role: "user", content: o.content };
  line.permissionMode = ctx.permissionMode;
  if (o.origin) line.origin = o.origin;
  if (o.toolUseResult !== undefined) line.toolUseResult = o.toolUseResult;
  if (o.isMeta) line.isMeta = true;
  return line;
}

export function tAssistant(
  ctx: TranscriptCtx,
  o: { uuid: string; messageId: string; model: string; content: ContentBlock[]; stopReason: "end_turn" | "tool_use" | "stop_sequence"; apiError?: { status: number } },
): Record<string, unknown> {
  const line = base(ctx, "assistant", o.uuid);
  line.requestId = `req_${o.messageId}`;
  line.message = {
    id: o.messageId,
    type: "message",
    role: "assistant",
    model: o.apiError ? "<synthetic>" : o.model,
    content: o.content,
    stop_reason: o.stopReason,
    stop_sequence: o.apiError ? "" : null,
    usage: ZERO_USAGE,
  };
  if (o.apiError) {
    line.isApiErrorMessage = true;
    line.apiErrorStatus = o.apiError.status;
  }
  return line;
}

/** A default-priority message folded into the running turn (F5): our id rides in `source_uuid`. */
export function tQueuedCommand(ctx: TranscriptCtx, o: { uuid: string; prompt: string; sourceUuid: string }): Record<string, unknown> {
  const line = base(ctx, "attachment", o.uuid);
  line.attachment = { type: "queued_command", prompt: o.prompt, source_uuid: o.sourceUuid, commandMode: "prompt" };
  return line;
}

export function tTurnDuration(ctx: TranscriptCtx, o: { uuid: string; durationMs: number; messageCount: number }): Record<string, unknown> {
  const line = base(ctx, "system", o.uuid);
  line.subtype = "turn_duration";
  line.durationMs = o.durationMs;
  line.messageCount = o.messageCount;
  return line;
}

export function tPermissionMode(ctx: TranscriptCtx, mode: string): Record<string, unknown> {
  return { type: "permission-mode", permissionMode: mode, sessionId: ctx.sessionId };
}

export function tQueueEnqueue(ctx: TranscriptCtx, content: string): Record<string, unknown> {
  return { type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), sessionId: ctx.sessionId, content };
}

export function tQueueDequeue(ctx: TranscriptCtx): Record<string, unknown> {
  return { type: "queue-operation", operation: "dequeue", timestamp: new Date().toISOString(), sessionId: ctx.sessionId };
}

/** A local command (`/config`, `/clear`): the command line, then its output. */
export function tLocalCommand(ctx: TranscriptCtx, o: { uuid: string; outUuid: string; name: string; stdout: string }): Record<string, unknown>[] {
  const command = tUser(ctx, { uuid: o.uuid, content: `<command-name>${o.name}</command-name>\n<command-message>${o.name.replace(/^\//, "")}</command-message>\n<command-args></command-args>` });
  const output = tUser({ ...ctx, parentUuid: o.uuid }, { uuid: o.outUuid, content: `<local-command-stdout>${o.stdout}</local-command-stdout>` });
  return [command, output];
}
