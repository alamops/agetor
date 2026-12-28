// The agent host's pinned interfaces (docs/plans/agent-host-claude-sdk.md §3.1)
// and the wire format of its local socket. One small process per agent owns the
// agent; its append-only log is the truth and the core is a reader that can come
// and go. This file is types, constants and pure codecs only: it imports nothing
// from the core (no db, no API) because the host must never reach either; the one
// import is the shared contract of the extensions manager.

import { CLAUDE_EXT_OPS, type ClaudeExtOp, type ClaudeExtOpError, type LaunchHoldReason } from "../../shared/claude-ext.ts";

/** The start of the failure a host records when its launch file is gone before it read it (the core took the launch away). */
export const HOST_LAUNCH_FILE_UNREADABLE = "could not read the launch file";

/** Error message sent to the older active connection before closing it when a newer valid client takes over. */
export const REPLACED_BY_NEWER_CONNECTION = "replaced by a newer connection";

export const HOST_PROTOCOL = 1;

/** Protocol numbers the host accepts in `hello`: the current one and, once there
 *  is one, the previous. Today only 1. */
export const SUPPORTED_HOST_PROTOCOLS: readonly number[] = [HOST_PROTOCOL];

export type HostMode = "claude-sdk" | "acp" | "oneshot" | "server";

/** `<id>.launch`, 0600. The host deletes it as soon as it has read it. */
export interface HostLaunch {
  v: 1;
  id: string;
  key: string;
  mode: HostMode;
  taskId: string | null;
  runId: string | null;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  disclaim: { on: boolean; bin: string | null }; // absolute, resolved by the core
  first?: { msg: string; text: string; typed?: boolean }; // first prompt, its queued_inputs id, and whether the person typed it
  driver: unknown; // frozen launch options, with a version; no secrets
  acp?: { autoReply: AcpAutoReply; redact: string[]; keepSetupAlive?: boolean };
  claude?: ClaudeLaunch; // SDK options; no environment
  idleMs: number | null;
}

/** `<id>.json`, 0600. Written with an atomic rename. */
export interface HostState {
  v: 1;
  id: string;
  key: string;
  mode: HostMode;
  endpoint: string;
  taskId: string | null;
  runId: string | null;
  host: ProcId;
  agent: ProcId | null;
  driver: unknown;
}

export interface ProcId {
  pid: number;
  start: string;
  cmd: string;
}

export type HostRecord = { seq: number; at: number } & (
  | { k: "starting" } // written just before the agent is spawned
  /** Written the moment the agent has been spawned, before its identity is read (up to 400 ms): a host killed in
   *  that window leaves an agent whose pid only this record names. `cmd` is the argv joined; `at` of the record is the time. */
  | { k: "spawned"; pid: number; cmd: string }
  | { k: "launched"; agent: ProcId; /** claude-sdk: the byte where the conversation file ended when this host was launched (`ClaudeLaunch.transcriptStart`); a replay reads the file from there. */ transcriptStart?: number }
  /** `msg` on an `err`: the `queued_inputs` id of a command whose run failed after it was logged and acked (no `sent` follows it):
   *  the message was not given to the agent, and the core puts it back in the queue. */
  | { k: "out" | "err"; line: string; msg?: string }
  | { k: "sent"; rpc?: number | string; method?: string; session?: string; outcome?: string; msg?: string }
  | { k: "cmd"; id: string; type: string; msg?: string }
  | { k: "ask"; req: string; kind: "permission" | "question" | "plan" | "elicitation"; payload: unknown }
  | { k: "answered"; req: string; outcome: string }
  | { k: "ask-gone"; req: string }
  | { k: "sdk"; ev: ClaudeControlEvent } // limits, retries, background tasks, state, mode, auth
  | { k: "turn"; uuids: string[]; ok: boolean; error?: string; origin?: string }
  | { k: "session"; id: string }
  /** `stderr`: the agent's last lines (claude-sdk mode keeps 40). `error`: what the agent's driver
   *  reported, or that the conversation ended before its turn did (an exit code of 0 is no proof of a
   *  finished turn, F31). */
  | { k: "exit"; code: number | null; signal: string | null; stderr?: string[]; error?: string }
  | { k: "fail"; message: string; stderr?: string[] } // the agent never started
);

/** A record before the log stamps its `seq` and `at`. */
export type HostRecordInput = HostRecord extends infer R
  ? R extends HostRecord
    ? Omit<R, "seq" | "at">
    : never
  : never;

/**
 * The automatic permission policy a driver selects at launch and only the host
 * applies (plan P7, `host/acp-auto-reply.ts`). Serialisable: it travels in the
 * launch file. `none` leaves every request for the core, which turns it into a
 * card.
 */
export type AcpAutoReply =
  | { kind: "none" }
  /** First offered option whose `kind` is the earliest match of `prefer`;
   *  `fallbackToFirst` takes the first option when none matches, otherwise the
   *  request is answered "cancelled". fx answers like this; with `cancelWhenStopped` a request that
   *  arrives after a recorded `session/cancel` is answered "cancelled" (fx's Stop does the same). */
  | { kind: "by-kind"; prefer: string[]; fallbackToFirst: boolean; cancelWhenStopped?: boolean }
  /** Always selects this option id, whatever is offered; with `cancelWhenStopped`
   *  a request that arrives after a recorded `session/cancel` is answered
   *  "cancelled". Cursor answers like this. */
  | { kind: "fixed-option"; optionId: string; cancelWhenStopped: boolean };

/** How the SDK is launched, plan §3.6. No environment: the agent's environment
 *  is `HostLaunch.env`, and SDK `env` replaces the whole environment. */
export interface ClaudeLaunch {
  v: 1;
  /** `--session-id` of a new conversation; `resume` is the id to continue. One of them. */
  sessionId?: string;
  resume?: string;
  model?: string;
  effort?: string;
  /** `ask` is always passed as `default`. `bypassPermissions` only when launched in bypass. */
  permissionMode: "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions";
  allowDangerouslySkipPermissions: boolean;
  /** One per repository (`--add-dir`). */
  additionalDirectories: string[];
  /** SDK `extraArgs`: flag name without dashes to its value, or null for a bare flag.
   *  Holds the pipeline `mcp-config` file and whatever `AGETOR_CLAUDE_ARGS` parsed to. */
  extraArgs: Record<string, string | null>;
  allowedTools: string[];
  /** The only built-in tools of this session (a project's orchestrator); absent: all of Claude Code's. */
  tools?: string[];
  /** SDK `settings` object. Its `env` layer carries the two command limits; the last two are the launch hold: project
   *  servers that wait for approval, and connectors hidden for a plugin's own server. Both add to the user's own lists. */
  settings: {
    fastMode?: boolean;
    env?: Record<string, string>;
    disabledMcpjsonServers?: string[];
    deniedMcpServers?: { serverName: string }[];
  };
  settingSources: Array<"user" | "project" | "local">;
  /** Absolute path of the `claude` the host starts, or null for the SDK's own. */
  claudeBin: string | null;
  /** The installed `claude`'s version, when known; gates the options that need 2.1.285 or 2.1.326. */
  claudeVersion: string | null;
  /** The user's own `BASH_DEFAULT_TIMEOUT_MS` if set, else 2 minutes; null when no move is wanted. */
  foregroundToBackgroundMs: number | null;
  /** `CLAUDE_CONFIG_DIR` rule: keys to delete from `env` before the SDK sees it. */
  unsetEnv: string[];
  /** Pasted image paths of the first prompt (`HostLaunch.first` holds only its text). */
  firstImages?: string[];
  /** A resumed conversation: the size of its file right before this host was started. The host writes it in its `launched` record. */
  transcriptStart?: number;
  /** Why the launch hold is not the ordinary one (a strict launch, or the hold switched off). Only reported back, by the
   *  `capabilities` request; what it does is in `settings` and `extraArgs`. */
  extHoldReason?: LaunchHoldReason;
}

/** What the SDK mode reports in an `sdk` record: everything about the session that
 *  is not message content. */
export type ClaudeControlEvent =
  | { ev: "state"; state: "idle" | "running" | "requires_action" }
  | { ev: "limit"; status: string; rateLimitType?: string; resetsAt?: number; utilization?: number }
  | { ev: "retry"; attempt: number; maxRetries: number; delayMs: number; error?: string }
  | {
      ev: "task";
      taskId: string;
      status: "started" | "updated" | "notification" | "ended";
      toolUseId?: string;
      taskType?: string;
      description?: string;
      backgrounded?: boolean;
      outcome?: string;
    }
  /** The full set of live background tasks (`background_tasks_changed`; a replacement, not a delta). */
  | { ev: "tasks"; tasks: ClaudeTaskSummary[] }
  /** The Stop hook's view of Claude's scheduled wake-ups (F15): ids, and the cron expressions in the same order. */
  | { ev: "wakeups"; count: number; crons: string[]; schedules?: string[] }
  /** The session was ended (P19): what was done, and the ids of our messages Claude had not read. */
  | {
      ev: "stop";
      reason: "stop" | "interrupt";
      interrupt: "cancel-queued" | "plain" | "none";
      tasksStopped: string[];
      unread: string[];
    }
  /** Claude took these messages of ours (by id) into a turn. Its transcript names only the last one of several it runs together. */
  | { ev: "read"; msgs: string[] }
  /** A `prompt` that was not sent to Claude because the session was ending or over: the core sends it again, to a new session. */
  | { ev: "dropped"; msg: string; reason: "stopping" | "ended" }
  | { ev: "mode"; mode: string }
  | { ev: "model"; model: string }
  | { ev: "effort"; effort: string }
  | { ev: "auth"; status: "ok" | "required" | "error"; message?: string }
  | { ev: "stderr"; lines: string[] };

/** One entry of the `tasks` event. */
export interface ClaudeTaskSummary {
  taskId: string;
  taskType: string;
  description: string;
  runId?: string;
  subagentType?: string;
  parentTaskId?: string;
  /** Ambient tasks are not activity: they never hold the host and Stop skips them. */
  ambient?: boolean;
}

// -- the socket ---------------------------------------------------------------

/** Where a host listens. Unix socket on macOS and Linux; loopback TCP on Windows
 *  (plan P4: the key in `hello` makes it equally safe). */
export type Endpoint =
  | { kind: "unix"; path: string }
  | { kind: "tcp"; host: "127.0.0.1"; port: number };

/** The form stored in `HostState.endpoint`: `unix:<path>` or `tcp:127.0.0.1:<port>`. */
export function endpointToString(e: Endpoint): string {
  return e.kind === "unix" ? `unix:${e.path}` : `tcp:${e.host}:${e.port}`;
}

/** Inverse of `endpointToString`; null for anything that isn't one of the two forms. */
export function parseEndpoint(s: unknown): Endpoint | null {
  if (typeof s !== "string") return null;
  if (s.startsWith("unix:") && s.length > 5) return { kind: "unix", path: s.slice(5) };
  const m = /^tcp:127\.0\.0\.1:(\d{1,5})$/.exec(s);
  if (!m) return null;
  const port = Number(m[1]);
  return port >= 1 && port <= 65535 ? { kind: "tcp", host: "127.0.0.1", port } : null;
}

export const HOST_COMMAND_TYPES = [
  "prompt",
  "answer",
  "interrupt",
  "stop-task",
  "set-mode",
  "set-model",
  "set-effort",
  "stdin-line",
  "stop",
  "request",
] as const;
export type HostCommandType = (typeof HOST_COMMAND_TYPES)[number];

/** `cmd {id, type, ...}`. The fields beyond `id` and `type` belong to the mode that runs
 *  the command; `msg` (the `queued_inputs` id) is the one the host itself copies to the
 *  `cmd` record. Commands carry bodies; the log never does. */
export interface HostCommand {
  id: string;
  type: Exclude<HostCommandType, "request">;
  msg?: string;
  /** `prompt`: the message text. */
  text?: string;
  /** `stdin-line`: one line for the agent, with no trailing newline. */
  line?: string;
  /** `answer`: the `ask` request id it answers; `stop-task`: the task id. */
  req?: string;
  /** `set-mode`, `set-model`, `set-effort`: the new value; `answer`: the answer. */
  value?: unknown;
  [extra: string]: unknown;
}

/** `cmd request`: a question about the live session, answered with a `reply` that carries its id. Not a `HostCommand`: it is
 *  never logged, acked, remembered or queued behind the commands, because its answer may hold addresses and the log is
 *  unredacted and replayed. A host from an older build answers `error` with the id. */
export interface HostRequestCommand {
  id: string;
  type: "request";
  op: ClaudeExtOp;
  args?: unknown;
}

/** core -> host */
export type CoreMessage =
  | { t: "hello"; v: number; key: string; afterSeq: number; probe?: true }
  | ({ t: "cmd" } & (HostCommand | HostRequestCommand));

/** host -> core. `ready` answers a good `hello`, so the client knows the key was accepted;
 *  `rec` is one log line, byte for byte; `reply` answers a `request`, and a core that does not know it ignores it. */
export type HostMessage =
  | { t: "ready"; v: number; lastSeq: number }
  | { t: "ack"; id: string }
  | { t: "record"; rec: HostRecord }
  | { t: "reply"; id: string; ok: true; data: unknown }
  | { t: "reply"; id: string; ok: false; code: ClaudeExtOpError; message: string }
  | { t: "error"; id?: string; message: string };

/** Before `hello` a connection may send no more than this per line. */
export const MAX_PRE_AUTH_LINE_BYTES = 8 * 1024;
/** After `hello`, one line may be this large: a 32 MB agent line plus its JSON wrapper fits. */
export const MAX_FRAME_BYTES = 96 * 1024 * 1024;

export const HOST_ID_PATTERN = /^[0-9a-f]{12}$/;

export function isHostId(id: unknown): id is string {
  return typeof id === "string" && HOST_ID_PATTERN.test(id);
}

/** Serialise one core -> host message as a wire line (with its newline). */
export function encodeCoreMessage(m: CoreMessage): string {
  return `${JSON.stringify(m)}\n`;
}

/** The wire line of a record whose log line is already serialised: `{"t":"record","rec":<line>}`. */
export function recordFrame(logLine: string): string {
  return `{"t":"record","rec":${logLine}}\n`;
}

export function encodeHostMessage(m: Exclude<HostMessage, { t: "record" }>): string {
  return `${JSON.stringify(m)}\n`;
}

/** Parse one wire line; null when it isn't a JSON object with a string `t`. */
export function parseMessage(line: string): Record<string, unknown> | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  return typeof (v as { t?: unknown }).t === "string" ? (v as Record<string, unknown>) : null;
}

export function isHostCommandType(t: unknown): t is HostCommandType {
  return typeof t === "string" && (HOST_COMMAND_TYPES as readonly string[]).includes(t);
}

/** Does this build know the op of a `request`? A newer core may send one it does not. */
export function isClaudeExtOp(op: unknown): op is ClaudeExtOp {
  return typeof op === "string" && (CLAUDE_EXT_OPS as readonly string[]).includes(op);
}

// -- claude-sdk commands --------------------------------------------------------------------------------
// The shapes of the `cmd` messages `claude-sdk` mode runs (plan §7.4). Types only: the core never imports
// the mode, because the mode holds the SDK (plan P12).

/** `cmd prompt`: `msg` (the `queued_inputs` id) becomes the SDK message `uuid`, so a message sent again is
 *  ignored by Claude (F4). `priority` is passed as given; with none, Claude's default folds the message into
 *  a running turn (F5). `images` are paths of pasted images: the host reads each without following links
 *  (up to 5 MB) and adds an image block, and the path stays in the text. */
export interface ClaudePromptCommand extends HostCommand {
  type: "prompt";
  msg: string;
  text: string;
  priority?: "now" | "next" | "later";
  images?: string[];
  /** The person typed it in the app or on the phone (`queued_inputs.typed`): Claude gets it as `origin: {kind: "human"}`. */
  typed?: boolean;
}

/** `cmd answer`: `req` is the `ask` record's `req`; `value` depends on the ask's kind. An answer for a request
 *  that is gone is acknowledged and ignored. */
export type ClaudeAnswer =
  /** `permission`. `always` applies the request's own suggestions (`updatedPermissions`), and for Read, Grep and Glob a rule for the whole tool. */
  | { decision: "allow"; always?: boolean }
  /** `permission`, `plan` (feedback or refusal) and `question` (declined). `interrupt` defaults to true for a
   *  permission and a plan, as Claude Code's own refusal ends the turn. */
  | { decision: "deny"; message?: string; interrupt?: boolean }
  /** `question`: answers by question text; `annotations[question].notes` carries a note (F7). */
  | { answers: Record<string, string>; annotations?: Record<string, { notes?: string; preview?: string }> }
  /** `plan`: approve, switching to `mode` (F6). */
  | { decision: "approve"; mode?: "default" | "acceptEdits" | "auto" | "bypassPermissions" | "plan" | "dontAsk" }
  /** `elicitation` (an MCP form or link). */
  | { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> };
