// `claude-sdk` mode: one host per Claude task runs the user's installed `claude` through the Agent SDK with
// one long-lived streaming `query()`, records what it does, and lets the core drive it with commands
// (docs/plans/agent-host-claude-sdk.md §3.1, §3.4, §3.6, §7.4, §7.8, P9-P11, P19, P21, F3-F15, F30-F33).
//
// What is recorded (never message text; the transcript file is the content, P9):
//   sdk      control events: limits, retries, state, the background-task list, wake-ups, mode, model, effort,
//            auth problems, and the end of the session (`stop`, with the ids of messages Claude never read)
//   session  on EVERY session id change: the first `init`, and after `/clear` (`conversation_reset`, F8)
//   turn     one per SDK `result`: the ids of our messages it covered, `ok`, the error text, the origin kind
//   ask / answered / ask-gone   permission, question, plan and MCP-elicitation requests, with no timeout
//   starting / launched (claude-process.ts), exit / fail with the last 40 stderr lines
//
// What drives it (cmd types): prompt, answer, interrupt, stop-task, set-mode, set-model, set-effort, and
// `stop` (called by the host as `stop()`). The shapes are in `protocol.ts`. A `request` is no command: it runs beside
// them, is never recorded, and is answered by `claude-ext-ops.ts`. There is no clock that ends work:
// a question waits for ever, and the only timers are the 2-minute foreground-to-background move (P21), the
// short wait for an interrupted turn's `result` when Stop is pressed, and the drain of a dead process's pipes.

import { closeSync, readSync } from "node:fs";
import {
  query as sdkQuery,
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type HookCallback,
  type OnElicitation,
  type Options,
  type PermissionResult,
  type PermissionUpdate,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  CLAUDE_REJECT_MESSAGE,
  claudeLimits,
  claudeVersionAtLeast,
  toSdkPermissionMode,
} from "../claude-sdk-options.ts";
import { openReadNoFollow } from "../no-follow.ts";
import type { ClaudeExtOp } from "../../shared/claude-ext.ts";
import { createClaudeExtState, runClaudeExtOp, type ClaudeExtState } from "./claude-ext-ops.ts";
import { claudeAgentEnv, createClaudeProcess, type ClaudeProcess } from "./claude-process.ts";
import { ExtOpError, type HostModeContext, type HostModeFactory, type HostModeHandle } from "./mode.ts";
import { errText, failedHandle } from "./pipe-mode.ts";
import type {
  ClaudeAnswer,
  ClaudeControlEvent,
  ClaudeLaunch,
  ClaudeTaskSummary,
  HostCommand,
  HostLaunch,
} from "./protocol.ts";

/** The timers the foreground-to-background move uses; tests pass a fake. */
export interface ModeClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ClaudeSdkDeps {
  /** The SDK's `query`; tests drive the mode with a fake. */
  query?: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => Query;
  clock?: ModeClock;
  /** How long Stop waits for an interrupted turn's `result`; default `claudeLimits.interruptSettleMs`. */
  interruptSettleMs?: number;
  /** How long Stop waits for each control call to `claude`; default `claudeLimits.stopCallDeadlineMs`. */
  stopCallDeadlineMs?: number;
}

/** What `bounded` resolves to when its deadline passes first. */
const LATE = Symbol("late");

const REAL_CLOCK: ModeClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

// -- small readers of loosely typed SDK frames ------------------------------------------------------------------

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** A string longer than this is cut before it is logged: an ask record must stay small enough for the log. */
const MAX_PAYLOAD_STRING = 64 * 1024;

/** `value` with every long string cut, to a bounded depth; the payload of an `ask` record. */
export function capPayload(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return value.length > MAX_PAYLOAD_STRING ? `${value.slice(0, MAX_PAYLOAD_STRING)}… [+${value.length - MAX_PAYLOAD_STRING} chars]` : value;
  }
  if (depth > 8 || typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 500).map((v) => capPayload(v, depth + 1));
  const out: Rec = {};
  for (const [k, v] of Object.entries(value)) out[k] = capPayload(v, depth + 1);
  return out;
}

// -- the prompt stream ------------------------------------------------------------------------------------------

/** The streaming input of the one `query()`: messages the core sends are pushed here, in order. */
class InputStream implements AsyncIterable<SDKUserMessage> {
  private readonly queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(m: SDKUserMessage): boolean {
    if (this.ended) return false;
    this.queue.push(m);
    this.wake?.();
    return true;
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((r) => {
        this.wake = r;
      });
      this.wake = null;
    }
  }
}

// -- pasted images ----------------------------------------------------------------------------------------------

type ImageBlock = { type: "image"; source: { type: "base64"; media_type: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; data: string } };

function imageType(b: Buffer): ImageBlock["source"]["media_type"] | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/**
 * Read a pasted image without following a link (an agent can plant one), at most `maxImageBytes` raw bytes (the
 * API's limit is on the base64 text, 4/3 of that). The file is agent-writable, so the size check at open is not
 * enough: at most `max + 1` bytes are read from the descriptor, and one more than `max` refuses the image. Null
 * when it cannot be attached; the path stays in the text, so nothing else changes. `afterOpen` is a test seam.
 */
export function readImageBlock(file: string, afterOpen?: () => void): ImageBlock | null {
  const max = claudeLimits.maxImageBytes;
  let fd: number | null = null;
  try {
    fd = openReadNoFollow(file, { maxBytes: max });
    afterOpen?.();
    const buf = Buffer.allocUnsafe(max + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
    }
    if (n > max) return null;
    const bytes = buf.subarray(0, n);
    const media = imageType(bytes);
    return media ? { type: "image", source: { type: "base64", media_type: media, data: bytes.toString("base64") } } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// -- the SDK options (§3.6) -------------------------------------------------------------------------------------

export interface SdkWiring {
  spawn: NonNullable<Options["spawnClaudeCodeProcess"]>;
  canUseTool: CanUseTool;
  onElicitation: OnElicitation;
  stopHook: HookCallback;
}

/**
 * The SDK `Options` of a launch, row by row of plan §3.6. Pure: what a test asserts and what `query()` gets.
 * `permissionMode` is always passed (`ask` is `default`); `allowDangerouslySkipPermissions` only when the task
 * was launched in bypass; the effort is the `effort` option and never `CLAUDE_CODE_EFFORT_LEVEL`; the MCP file
 * is `extraArgs["mcp-config"]` (P11); `claude` is started by the host (`spawnClaudeCodeProcess`), with the
 * environment of `claudeAgentEnv`, and the SDK's bundled binaries are never named.
 */
export function buildSdkOptions(launch: HostLaunch, claude: ClaudeLaunch, wiring: SdkWiring): Options {
  const bypass = claude.permissionMode === "bypassPermissions" && claude.allowDangerouslySkipPermissions;
  const o: Options = {
    cwd: launch.cwd,
    env: claudeAgentEnv(launch),
    pathToClaudeCodeExecutable: claude.claudeBin ?? launch.argv[0]!,
    spawnClaudeCodeProcess: wiring.spawn,
    permissionMode: claude.permissionMode,
    systemPrompt: { type: "preset", preset: "claude_code" },
    tools: claude.tools ? [...claude.tools] : { type: "preset", preset: "claude_code" },
    settingSources: [...claude.settingSources],
    toolConfig: { askUserQuestion: { previewFormat: "markdown" } },
    perTaskStopAffordance: false,
    canUseTool: wiring.canUseTool,
    onElicitation: wiring.onElicitation,
    hooks: { Stop: [{ hooks: [wiring.stopHook] }] },
  };
  if (bypass) o.allowDangerouslySkipPermissions = true;
  if (claude.model) o.model = claude.model;
  if (claude.effort) o.effort = claude.effort as Options["effort"];
  if (claude.resume) o.resume = claude.resume;
  else if (claude.sessionId) o.sessionId = claude.sessionId;
  if (claude.additionalDirectories.length > 0) o.additionalDirectories = [...claude.additionalDirectories];
  if (Object.keys(claude.extraArgs).length > 0) o.extraArgs = { ...claude.extraArgs };
  if (claude.allowedTools.length > 0) o.allowedTools = [...claude.allowedTools];
  const { fastMode, env, disabledMcpjsonServers, deniedMcpServers } = claude.settings;
  if (fastMode !== undefined || env !== undefined || disabledMcpjsonServers !== undefined || deniedMcpServers !== undefined) {
    o.settings = {
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(env ? { env: { ...env } } : {}),
      ...(disabledMcpjsonServers ? { disabledMcpjsonServers: [...disabledMcpjsonServers] } : {}),
      ...(deniedMcpServers ? { deniedMcpServers: deniedMcpServers.map((s) => ({ serverName: s.serverName })) } : {}),
    };
  }
  return o;
}

// -- the session ----------------------------------------------------------------------------------------------

type AskKind = "permission" | "question" | "plan" | "elicitation";

interface PendingAsk {
  req: string;
  kind: AskKind;
  toolName: string;
  input: Rec;
  suggestions: PermissionUpdate[];
  settle(result: PermissionResult | ElicitationResult): void;
}

/** The tools that only read files. For them Claude offers to remember no more than the folder of the one request. */
const FILE_READ_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob"]);

/**
 * What "don't ask again for <tool>" tells Claude: its own offer, and for a tool that reads files the whole tool as well,
 * because the offer (`Read(<that folder>/**)`, for the session) asks again in the next folder. It is saved where Claude
 * keeps its other "don't ask again" answers. A `deny` rule of the user's still wins, and an `ask` rule on the path that is named.
 */
function rememberedPermissions(ask: PendingAsk): PermissionUpdate[] {
  if (!FILE_READ_TOOLS.has(ask.toolName)) return ask.suggestions;
  return [...ask.suggestions, { type: "addRules", rules: [{ toolName: ask.toolName }], behavior: "allow", destination: "localSettings" }];
}

const AUTH_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required", "cloud_credential_error"]);
const AUTH_TEXT = /not logged in|please run \/login|invalid api key|authentication[_ ]failed|oauth token has (?:expired|been revoked)/i;

type State = "idle" | "running" | "requires_action";

class ClaudeSdkSession {
  private readonly claude: ClaudeLaunch;
  private readonly inputs = new InputStream();
  private readonly proc: ClaudeProcess;
  private q: Query | null = null;
  readonly done: Promise<void>;

  private ready = false; // the first `init` was seen
  private finished = false;
  private stopRequested = false;
  /** Every task id a `background_tasks_changed` list has named. */
  private readonly backgroundIds = new Set<string>();
  /** Background tasks that ended by themselves (`task_notification`, not `stopped`) since the last turn ended. */
  private readonly unanswered = new Set<string>();
  private ending: Promise<void> | null = null;
  private state: State = "idle";
  private sessionId: string | null = null;
  private lastModel: string | null = null;
  private lastMode: string | null = null;
  private lastAuth = "";
  private sdkError: string | null = null;

  /** Ids of our messages sent to Claude, and which of them it has not yet covered with a turn. */
  private readonly sent = new Set<string>();
  private readonly consumed = new Set<string>();
  /** Ids of our messages a `read` event was written for. */
  private readonly readNoted = new Set<string>();
  /** `sawRunning`: a `running` state was seen after the push. An id pushed while idle that never sees one was ignored (F4). */
  private readonly outstanding = new Map<string, { sawRunning: boolean }>();

  private readonly asks = new Map<string, PendingAsk>();
  private tasks: ClaudeTaskSummary[] = [];
  private wakeups: { ids: string[]; schedules: string[] } = { ids: [], schedules: [] };

  /** Bash tool inputs by tool_use id, so a `timeout` Claude set is known when its task starts. */
  private readonly bashInputs = new Map<string, Rec>();
  private readonly foreground = new Map<string, unknown>();
  private foregroundMoveBroken = false;

  /** The launch hold, and the servers requests connected since: the core asks for them after a restart. */
  private readonly ext: ClaudeExtState;

  constructor(
    private readonly ctx: HostModeContext,
    claude: ClaudeLaunch,
    private readonly deps: Required<Pick<ClaudeSdkDeps, "query" | "clock">> & { interruptSettleMs: number; stopCallDeadlineMs: number },
  ) {
    this.claude = claude;
    this.ext = createClaudeExtState({
      claudeVersion: claude.claudeVersion,
      settings: claude.settings,
      extraArgs: claude.extraArgs,
      ...(claude.extHoldReason ? { reason: claude.extHoldReason } : {}),
    });
    this.proc = createClaudeProcess({ launch: ctx.launch, log: ctx.log, config: ctx.config });
    this.done = this.run();
  }

  // -- start --------------------------------------------------------------------------------------------------

  private run(): Promise<void> {
    const options = buildSdkOptions(this.ctx.launch, this.claude, {
      spawn: this.proc.spawn,
      canUseTool: (name, input, opts) => this.canUseTool(name, input, opts),
      onElicitation: (req, opts) => this.onElicitation(req, opts),
      stopHook: async (input) => {
        if (isRec(input) && input.hook_event_name === "Stop") this.noteWakeups(input.session_crons);
        return { continue: true };
      },
    });
    let loop: Promise<void>;
    try {
      this.q = this.deps.query({ prompt: this.inputs, options });
      loop = this.readStream(this.q);
    } catch (e) {
      this.sdkError = errText(e);
      this.proc.abandon();
      loop = Promise.resolve();
    }
    // The SDK failing before it ever calls `spawn` must not leave `finish` waiting for a process that never comes.
    const settled = loop.then(() => this.proc.abandon());
    const first = this.ctx.launch.first;
    if (first && this.q) this.sendPrompt(first.msg, first.text, undefined, this.claude.firstImages, first.typed === true);
    return this.finish(settled);
  }

  private async readStream(q: Query): Promise<void> {
    try {
      for await (const m of q) {
        try {
          this.onMessage(m);
        } catch (e) {
          this.err(`could not handle a ${String((m as { type?: unknown }).type)} message: ${errText(e)}`);
        }
      }
    } catch (e) {
      this.sdkError = errText(e);
    }
  }

  /** Everything after the stream: wait for the process, record `exit` (or `fail`), settle. */
  private async finish(loop: Promise<void>): Promise<void> {
    const exit = await this.proc.exited;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([loop, new Promise<void>((r) => (timer = setTimeout(r, this.ctx.config.pipeDrainMs)))]);
    clearTimeout(timer);
    this.q?.close();
    this.finished = true;
    for (const t of this.foreground.values()) this.deps.clock.clearTimeout(t);
    this.foreground.clear();
    this.settleAsks(true);
    const tail = this.proc.stderrTail();
    if (this.proc.failed()) return; // the `fail` record is written
    if (!exit) {
      this.ctx.log.append({ k: "fail", message: `could not start claude: ${this.sdkError ?? "the SDK did not start it"}`, ...(tail.length > 0 ? { stderr: tail } : {}) });
      return;
    }
    const authLine = tail.find((l) => AUTH_TEXT.test(l));
    if (authLine) this.noteAuth("required", authLine);
    // F31: an exit code of 0 in the middle of a turn is no success; say what was cut short.
    const cutShort = !this.stopRequested && (this.state !== "idle" || this.outstanding.size > 0);
    const error = this.sdkError ?? (cutShort ? "the conversation ended before its turn finished" : undefined);
    this.ctx.log.append({
      k: "exit",
      code: exit.code,
      signal: exit.signal,
      ...(tail.length > 0 ? { stderr: tail } : {}),
      ...(error !== undefined ? { error } : {}),
    });
  }

  // -- recording helpers -------------------------------------------------------------------------------------

  private sdkEvent(ev: ClaudeControlEvent): void {
    this.ctx.log.append({ k: "sdk", ev });
  }

  private err(line: string): void {
    try {
      this.ctx.log.append({ k: "err", line: `[host] ${line}` });
    } catch {
      /* the log is gone */
    }
  }

  private noteSession(id: string | undefined): void {
    if (!id || id === this.sessionId) return;
    this.sessionId = id;
    this.ctx.log.append({ k: "session", id });
  }

  private noteAuth(status: "ok" | "required" | "error", message?: string): void {
    const key = `${status}:${message ?? ""}`;
    if (key === this.lastAuth) return;
    this.lastAuth = key;
    this.sdkEvent({ ev: "auth", status, ...(message ? { message: message.slice(0, 500) } : {}) });
  }

  private noteWakeups(crons: unknown): void {
    const list = Array.isArray(crons) ? crons.filter(isRec) : [];
    const ids = list.map((c) => str(c.id) ?? "");
    const schedules = list.map((c) => str(c.schedule) ?? "");
    if (ids.join("\n") === this.wakeups.ids.join("\n") && schedules.join("\n") === this.wakeups.schedules.join("\n")) return;
    this.wakeups = { ids, schedules };
    this.sdkEvent({ ev: "wakeups", count: ids.length, crons: ids, schedules });
  }

  // -- the stream ---------------------------------------------------------------------------------------------

  private onMessage(m: SDKMessage): void {
    const msg = m as unknown as Rec;
    const type = str(msg.type);
    const subtype = str(msg.subtype);
    if (type === "system") {
      switch (subtype) {
        case "init":
          return this.onInit(msg);
        case "session_state_changed":
          return this.onState(msg);
        case "api_retry":
          this.sdkEvent({
            ev: "retry",
            attempt: Number(msg.attempt) || 0,
            maxRetries: Number(msg.max_retries) || 0,
            delayMs: Number(msg.retry_delay_ms) || 0,
            ...(str(msg.error) ? { error: str(msg.error) } : {}),
          });
          return;
        case "background_tasks_changed":
          return this.onTasksChanged(msg);
        case "task_started":
          return this.onTaskStarted(msg);
        case "task_updated":
          return this.onTaskUpdated(msg);
        case "task_notification": {
          const id = str(msg.task_id);
          if (id) this.cancelForeground(id);
          // A background task that ended by itself is answered by a turn of Claude's (origin task-notification), which can start
          // a moment after the task left the list: until a turn ends, the session is not idle for a release. A stopped task gets no turn.
          if (id && this.backgroundIds.has(id) && str(msg.status) !== "stopped") this.unanswered.add(id);
          this.sdkEvent({ ev: "task", taskId: id ?? "", status: "notification", ...(str(msg.tool_use_id) ? { toolUseId: str(msg.tool_use_id) } : {}), ...(str(msg.status) ? { outcome: str(msg.status) } : {}) });
          return;
        }
        default:
          return;
      }
    }
    switch (type) {
      case "conversation_reset":
        this.noteSession(str(msg.new_conversation_id));
        return;
      case "rate_limit_event": {
        const info = isRec(msg.rate_limit_info) ? msg.rate_limit_info : {};
        this.sdkEvent({
          ev: "limit",
          status: str(info.status) ?? "unknown",
          ...(str(info.rateLimitType) ? { rateLimitType: str(info.rateLimitType) } : {}),
          ...(typeof info.resetsAt === "number" ? { resetsAt: info.resetsAt } : {}),
          ...(typeof info.utilization === "number" ? { utilization: info.utilization } : {}),
        });
        return;
      }
      case "auth_status":
        if (str(msg.error)) this.noteAuth("error", str(msg.error));
        return;
      case "command_lifecycle": {
        // Not in the SDK's types. `started`: Claude took the message off its queue, to start a turn or into the running one.
        const id = str(msg.command_uuid);
        if (id && str(msg.state) === "started") this.noteRead([id]);
        return;
      }
      case "assistant":
        return this.onAssistant(msg);
      case "result":
        return this.onResult(msg);
      default:
    }
  }

  private onInit(msg: Rec): void {
    this.ready = true;
    this.noteSession(str(msg.session_id));
    this.ext.claudeVersion ??= str(msg.claude_code_version) ?? null;
    const model = str(msg.model);
    if (model && model !== this.lastModel) {
      this.lastModel = model;
      this.sdkEvent({ ev: "model", model });
    }
    const mode = str(msg.permissionMode);
    if (mode && mode !== this.lastMode) {
      this.lastMode = mode;
      this.sdkEvent({ ev: "mode", mode });
    }
  }

  private onState(msg: Rec): void {
    const state = str(msg.state);
    if (state !== "idle" && state !== "running" && state !== "requires_action") return;
    this.state = state;
    this.sdkEvent({ ev: "state", state });
    if (state === "idle") {
      // An id pushed while idle that never saw the session run was ignored by Claude (F4: no turn, no result).
      for (const [id, o] of this.outstanding) if (!o.sawRunning) this.outstanding.delete(id);
    } else {
      for (const o of this.outstanding.values()) o.sawRunning = true;
    }
  }

  /** Tell the core, once per message, which of ours Claude has read. Says nothing about `outstanding`: what Stop lists as unread does not change. */
  private noteRead(ids: string[]): void {
    const msgs = ids.filter((id) => this.sent.has(id) && !this.readNoted.has(id));
    if (msgs.length === 0) return;
    for (const id of msgs) this.readNoted.add(id);
    this.sdkEvent({ ev: "read", msgs });
  }

  private onAssistant(msg: Rec): void {
    if (msg.parent_tool_use_id === null || msg.parent_tool_use_id === undefined) {
      const ids = strList(msg.user_message_uuids);
      this.consume(ids);
      this.noteRead(ids);
    }
    const err = str(msg.error);
    if (err && AUTH_ERRORS.has(err)) this.noteAuth("required", err);
    const content = isRec(msg.message) && Array.isArray(msg.message.content) ? msg.message.content : [];
    for (const block of content) {
      if (!isRec(block) || block.type !== "tool_use" || block.name !== "Bash" || !isRec(block.input)) continue;
      const id = str(block.id);
      if (!id) continue;
      this.bashInputs.set(id, block.input);
      if (this.bashInputs.size > 256) this.bashInputs.delete(this.bashInputs.keys().next().value as string);
    }
  }

  private consume(ids: string[]): void {
    for (const id of ids) {
      if (!this.sent.has(id)) continue;
      this.consumed.add(id);
      this.outstanding.delete(id);
    }
  }

  private onResult(msg: Rec): void {
    this.noteSession(str(msg.session_id));
    const all = strList(msg.user_message_uuids);
    const ids = all.length > 0 ? all : str(msg.user_message_uuid) ? [str(msg.user_message_uuid)!] : [];
    const uuids = ids.filter((id) => this.sent.has(id)); // never an id Claude made up
    this.consume(uuids);
    const ok = msg.subtype === "success" && msg.is_error !== true;
    const parts: string[] = [];
    if (msg.is_error === true && str(msg.result)) parts.push(str(msg.result)!);
    parts.push(...strList(msg.errors));
    if (parts.length === 0 && !ok) parts.push(str(msg.subtype) ?? "error");
    const origin = isRec(msg.origin) ? str(msg.origin.kind) : undefined;
    this.unanswered.clear(); // a turn has ended since: Claude has taken the notifications queued before it
    const error = parts.join("\n").slice(0, 8000);
    this.ctx.log.append({
      k: "turn",
      uuids,
      ok,
      ...(error ? { error } : {}),
      ...(origin ? { origin } : {}),
    });
  }

  // -- background tasks and the 2-minute move (P21) --------------------------------------------------------------

  private onTasksChanged(msg: Rec): void {
    const list = Array.isArray(msg.tasks) ? msg.tasks.filter(isRec) : [];
    this.tasks = list.map((t) => ({
      taskId: str(t.task_id) ?? "",
      taskType: str(t.task_type) ?? "",
      description: str(t.description) ?? "",
      ...(str(t.run_id) ? { runId: str(t.run_id) } : {}),
      ...(str(t.subagent_type) ? { subagentType: str(t.subagent_type) } : {}),
      ...(str(t.parent_task_id) ? { parentTaskId: str(t.parent_task_id) } : {}),
      ...(t.ambient === true ? { ambient: true } : {}),
    }));
    for (const t of this.tasks) {
      this.cancelForeground(t.taskId); // listed: it is in the background now
      if (t.taskId) this.backgroundIds.add(t.taskId);
    }
    this.sdkEvent({ ev: "tasks", tasks: this.tasks });
  }

  private onTaskStarted(msg: Rec): void {
    const taskId = str(msg.task_id) ?? "";
    const toolUseId = str(msg.tool_use_id);
    const taskType = str(msg.task_type);
    this.sdkEvent({
      ev: "task",
      taskId,
      status: "started",
      ...(toolUseId ? { toolUseId } : {}),
      ...(taskType ? { taskType } : {}),
      ...(str(msg.description) ? { description: str(msg.description) } : {}),
      ...(typeof msg.is_backgrounded === "boolean" ? { backgrounded: msg.is_backgrounded } : {}),
    });
    // Only a command (never a subagent or a monitor itself) that runs in the foreground is moved.
    if (taskType === "local_bash" && msg.is_backgrounded === false && taskId && toolUseId) this.armForeground(taskId, toolUseId);
  }

  private onTaskUpdated(msg: Rec): void {
    const taskId = str(msg.task_id);
    const patch = isRec(msg.patch) ? msg.patch : {};
    if (!taskId) return;
    const status = str(patch.status);
    if (patch.is_backgrounded === true || (status && status !== "running" && status !== "pending")) this.cancelForeground(taskId);
    if (patch.is_backgrounded === true) this.sdkEvent({ ev: "task", taskId, status: "updated", backgrounded: true });
  }

  private armForeground(taskId: string, toolUseId: string): void {
    const ms = this.claude.foregroundToBackgroundMs;
    if (ms === null || this.foregroundMoveBroken || this.stopRequested || this.foreground.has(taskId)) return;
    // Skipped when Claude set a timeout of its own: Claude Code applies that one.
    const input = this.bashInputs.get(toolUseId);
    if (input && input.timeout !== undefined && input.timeout !== null) return;
    this.foreground.set(
      taskId,
      this.deps.clock.setTimeout(() => {
        this.foreground.delete(taskId);
        void this.moveToBackground(toolUseId);
      }, ms),
    );
  }

  private cancelForeground(taskId: string): void {
    const t = this.foreground.get(taskId);
    if (t === undefined) return;
    this.deps.clock.clearTimeout(t);
    this.foreground.delete(taskId);
  }

  /** `backgroundTasks(tool_use_id)` with the id from `task_started` (the one in `tool_progress` finds nothing, F14). */
  private async moveToBackground(toolUseId: string): Promise<void> {
    if (!this.q || this.finished || this.stopRequested) return;
    try {
      await this.q.backgroundTasks(toolUseId);
    } catch (e) {
      // Disabled for the session (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`) or the session is gone: say so once, stop trying.
      this.foregroundMoveBroken = true;
      this.err(`could not move a foreground command to the background: ${errText(e)}`);
    }
  }

  // -- asks ---------------------------------------------------------------------------------------------------

  private uniqueReq(base: string | undefined): string {
    const id = base && base !== "" ? base : crypto.randomUUID();
    if (!this.asks.has(id)) return id;
    let n = 2;
    while (this.asks.has(`${id}#${n}`)) n += 1;
    return `${id}#${n}`;
  }

  private canUseTool(toolName: string, input: Rec, opts: Parameters<CanUseTool>[2]): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      if (this.finished || this.stopRequested) {
        resolve({ behavior: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true });
        return;
      }
      const req = this.uniqueReq(opts.requestId ?? opts.toolUseID);
      const kind: AskKind = toolName === "AskUserQuestion" ? "question" : toolName === "ExitPlanMode" ? "plan" : "permission";
      const ask: PendingAsk = {
        req,
        kind,
        toolName,
        input,
        suggestions: opts.suggestions ?? [],
        settle: (r) => resolve(r as PermissionResult),
      };
      this.asks.set(req, ask);
      opts.signal.addEventListener("abort", () => this.withdraw(req), { once: true });
      try {
        this.ctx.log.append({
          k: "ask",
          req,
          kind,
          payload: capPayload({
            toolName,
            toolUseId: opts.toolUseID,
            input,
            ...(opts.suggestions ? { suggestions: opts.suggestions } : {}),
            ...(opts.blockedPath ? { blockedPath: opts.blockedPath } : {}),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.displayName ? { displayName: opts.displayName } : {}),
            ...(opts.description ? { description: opts.description } : {}),
            ...(opts.decisionReason ? { decisionReason: opts.decisionReason } : {}),
            ...(opts.mcpServer ? { mcpServer: opts.mcpServer } : {}),
            ...(opts.agentID ? { agentId: opts.agentID } : {}),
          }),
        });
      } catch (e) {
        // A request nobody can ever see must not hold the turn for ever.
        this.asks.delete(req);
        this.err(`could not record a request: ${errText(e)}`);
        resolve({ behavior: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true });
      }
    });
  }

  private onElicitation(request: ElicitationRequest, opts: { signal: AbortSignal; requestId: string }): Promise<ElicitationResult | null> {
    return new Promise<ElicitationResult | null>((resolve) => {
      if (this.finished || this.stopRequested) {
        resolve({ action: "cancel" });
        return;
      }
      const req = this.uniqueReq(opts.requestId);
      const ask: PendingAsk = { req, kind: "elicitation", toolName: "", input: {}, suggestions: [], settle: (r) => resolve(r as ElicitationResult) };
      this.asks.set(req, ask);
      opts.signal.addEventListener("abort", () => this.withdraw(req), { once: true });
      try {
        this.ctx.log.append({ k: "ask", req, kind: "elicitation", payload: capPayload({ ...request }) });
      } catch (e) {
        this.asks.delete(req);
        this.err(`could not record a request: ${errText(e)}`);
        resolve({ action: "cancel" });
      }
    });
  }

  /** Claude withdrew the request (the turn ended, the session is closing): the card goes. */
  private withdraw(req: string): void {
    const ask = this.asks.get(req);
    if (!ask) return;
    this.asks.delete(req);
    try {
      this.ctx.log.append({ k: "ask-gone", req });
    } catch {
      /* the log is closed (an abort at shutdown): nothing more can be recorded, and the request is settled below all the same */
    }
    ask.settle(ask.kind === "elicitation" ? { action: "cancel" } : { behavior: "deny", message: CLAUDE_REJECT_MESSAGE, interrupt: true });
  }

  private settleAsks(closing: boolean): void {
    if (!closing) return;
    for (const req of [...this.asks.keys()]) this.withdraw(req);
  }

  private answer(cmd: HostCommand): void {
    const req = str(cmd.req);
    const ask = req ? this.asks.get(req) : undefined;
    if (!ask || !req) return; // gone already: acknowledged by the host, ignored here
    const v = cmd.value as ClaudeAnswer | undefined;
    if (!isRec(v)) {
      this.err(`an answer to ${req} has no value`);
      return;
    }
    // A plan approved "into bypass" is a switch into bypass like set-mode: the same guard.
    const answerMode = (v as Rec).mode;
    if (ask.kind === "plan" && typeof answerMode === "string" && !this.bypassAllowed(toSdkPermissionMode(answerMode) ?? "")) return;
    const resolved = this.resolveAnswer(ask, v as Rec);
    if (!resolved) {
      this.err(`an answer to ${req} does not fit a ${ask.kind} request`);
      return;
    }
    this.asks.delete(req);
    ask.settle(resolved.result);
    this.ctx.log.append({ k: "answered", req, outcome: resolved.outcome });
    if (resolved.outcome === "allow-always" && FILE_READ_TOOLS.has(ask.toolName)) this.allowWaiting(ask.toolName);
  }

  /**
   * Requests made at the same time each wait on a card, and Claude doesn't look at them again when a rule is added. One with
   * no suggestions was raised by an `ask` rule or a hook of the user's: that one is still theirs to answer.
   */
  private allowWaiting(toolName: string): void {
    for (const ask of [...this.asks.values()]) {
      if (ask.kind !== "permission" || ask.toolName !== toolName || ask.suggestions.length === 0) continue;
      this.asks.delete(ask.req);
      ask.settle({ behavior: "allow", updatedInput: ask.input });
      this.ctx.log.append({ k: "answered", req: ask.req, outcome: "allow" });
    }
  }

  private resolveAnswer(ask: PendingAsk, v: Rec): { result: PermissionResult | ElicitationResult; outcome: string } | null {
    const decision = str(v.decision);
    const message = str(v.message);
    const deny = (): { result: PermissionResult; outcome: string } => ({
      result: { behavior: "deny", message: message ?? CLAUDE_REJECT_MESSAGE, interrupt: typeof v.interrupt === "boolean" ? v.interrupt : true },
      outcome: "deny",
    });
    switch (ask.kind) {
      case "permission":
        if (decision === "deny") return deny();
        if (decision !== "allow") return null;
        return v.always === true && ask.suggestions.length > 0
          ? { result: { behavior: "allow", updatedInput: ask.input, updatedPermissions: rememberedPermissions(ask) }, outcome: "allow-always" }
          : { result: { behavior: "allow", updatedInput: ask.input }, outcome: "allow" };
      case "question": {
        if (decision === "deny") return deny();
        if (!isRec(v.answers)) return null;
        const updatedInput: Rec = { ...ask.input, answers: v.answers };
        if (isRec(v.annotations)) updatedInput.annotations = v.annotations; // F7: notes ride in `annotations[question].notes`
        return { result: { behavior: "allow", updatedInput }, outcome: "answered" };
      }
      case "plan": {
        if (decision === "deny") return deny();
        if (decision !== "approve") return null;
        const mode = str(v.mode);
        const sdkMode = mode ? toSdkPermissionMode(mode) : null;
        if (mode && !sdkMode) return null;
        return {
          result: {
            behavior: "allow",
            updatedInput: ask.input,
            // F6: `setMode` changes the mode, and the tool result still says the plan was approved.
            ...(sdkMode ? { updatedPermissions: [{ type: "setMode", mode: sdkMode, destination: "session" }] } : {}),
          },
          outcome: sdkMode ? `approve:${sdkMode}` : "approve",
        };
      }
      case "elicitation": {
        const action = str(v.action);
        if (action !== "accept" && action !== "decline" && action !== "cancel") return null;
        return { result: { action, ...(isRec(v.content) ? { content: v.content as Record<string, string | number | boolean | string[]> } : {}) } as ElicitationResult, outcome: `form:${action}` };
      }
      default:
        return null;
    }
  }

  // -- commands -----------------------------------------------------------------------------------------------

  /**
   * A command from the core. None of them waits for Claude: the host's command chain is serial, so a control call
   * that Claude answers slowly (or never) must not hold up a `stop`, an `answer` or an `interrupt` queued behind it.
   * A control call is started here, in order, and its outcome is recorded when it comes (an `sdk` event, or an
   * `err` record for a failure).
   */
  command(cmd: HostCommand): void {
    switch (cmd.type) {
      case "prompt": {
        const msg = str(cmd.msg);
        const text = str(cmd.text);
        if (!msg || text === undefined) {
          this.err("a prompt needs `msg` and `text`");
          return;
        }
        const priority = cmd.priority === "now" || cmd.priority === "next" || cmd.priority === "later" ? cmd.priority : undefined;
        this.sendPrompt(msg, text, priority, strList(cmd.images), cmd.typed === true);
        return;
      }
      case "answer":
        this.answer(cmd);
        return;
      case "interrupt":
        void this.endSession("interrupt");
        return;
      case "stop-task": {
        const id = str(cmd.taskId) ?? str(cmd.req);
        if (!id) {
          this.err("stop-task needs a task id");
          return;
        }
        this.control("stop-task", (q) => q.stopTask(id));
        return;
      }
      case "set-mode":
        this.setMode(cmd.value);
        return;
      case "set-model": {
        const model = str(cmd.value);
        if (!model) {
          this.err("set-model needs a model");
          return;
        }
        this.control("set-model", async (q) => {
          await q.setModel(model);
          this.sdkEvent({ ev: "model", model });
        });
        return;
      }
      case "set-effort": {
        const effort = str(cmd.value);
        if (!effort) {
          this.err("set-effort needs an effort");
          return;
        }
        this.control("set-effort", async (q) => {
          await q.applyFlagSettings({ effortLevel: effort as "low" | "medium" | "high" | "xhigh" | "max" });
          this.sdkEvent({ ev: "effort", effort });
        });
        return;
      }
      default:
        this.err(`claude-sdk mode ignores the command ${cmd.type}`);
    }
  }

  private control(what: string, run: (q: Query) => Promise<void>): void {
    const q = this.q;
    if (!q || this.finished || this.stopRequested) {
      this.err(`${what} arrived with no session to apply it to`);
      return;
    }
    // `run` starts now (the request is written to claude in command order); only its outcome is waited for, off the chain.
    void (async () => {
      try {
        await run(q);
      } catch (e) {
        this.err(`${what} failed: ${errText(e)}`);
      }
    })();
  }

  /** A question of the core about the session, or a change of its servers. The host runs it beside the command queue, so it may take as long as Claude does. */
  async request(op: ClaudeExtOp, args: unknown): Promise<unknown> {
    const q = this.q;
    if (!q || this.finished || this.stopRequested) throw new ExtOpError("no-session", "the session is ending");
    // Counted as work: the core may have stopped waiting, but Claude is still changing the session, which must not end under it.
    this.extRequests += 1;
    try {
      return await runClaudeExtOp(q, op, args, this.ext);
    } catch (e) {
      // Whatever Claude said while the session was being closed, the reason is that it was closed.
      if (this.finished || this.stopRequested) throw new ExtOpError("no-session", "the session ended before it answered");
      throw e;
    } finally {
      this.extRequests -= 1;
    }
  }

  /** Switching into bypass later applies from the next session, as today: only a task launched in it may use it. */
  private bypassAllowed(mode: string): boolean {
    if (mode !== "bypassPermissions") return true;
    if (this.claude.permissionMode === "bypassPermissions" && this.claude.allowDangerouslySkipPermissions) return true;
    this.err("bypass applies from the next session: this one was not launched in it");
    return false;
  }

  private setMode(value: unknown): void {
    const mode = typeof value === "string" ? toSdkPermissionMode(value) : null;
    if (!mode) {
      this.err(`set-mode needs a permission mode, got ${JSON.stringify(value)}`);
      return;
    }
    if (!this.bypassAllowed(mode)) return;
    this.control("set-mode", async (q) => {
      const res = await q.setPermissionMode(mode);
      this.lastMode = res?.mode ?? mode;
      this.sdkEvent({ ev: "mode", mode: this.lastMode });
    });
  }

  private sendPrompt(msg: string, text: string, priority: "now" | "next" | "later" | undefined, images: readonly string[] | undefined, typed = false): void {
    if (this.finished || this.stopRequested) {
      this.err("a prompt arrived after the session ended");
      // Not sent, and said so in a record the core reads: it sends this message again, to a new session.
      this.sdkEvent({ ev: "dropped", msg, reason: this.finished ? "ended" : "stopping" });
      return;
    }
    const blocks: ImageBlock[] = [];
    for (const file of images ?? []) {
      const block = readImageBlock(file);
      if (block) blocks.push(block);
      else this.err("a pasted image could not be attached; its path stays in the text");
    }
    const content = blocks.length > 0 ? [{ type: "text" as const, text }, ...blocks] : text;
    this.sent.add(msg);
    if (!this.consumed.has(msg)) this.outstanding.set(msg, { sawRunning: this.state !== "idle" });
    this.inputs.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      uuid: msg as SDKUserMessage["uuid"],
      ...(priority ? { priority } : {}),
      // The person typed it (in the app or on the phone): Claude Code then counts it as typed, as in the terminal, for its
      // auto-mode check. Everything else is left unattributed (docs/architecture/agent-host.md).
      ...(typed ? { origin: { kind: "human" as const } } : {}),
    });
  }

  // -- Stop (P19) ---------------------------------------------------------------------------------------------

  /** Whether anything is running that an interrupt would change. */
  private running(): boolean {
    return this.state !== "idle" || this.asks.size > 0;
  }

  /**
   * P19: stop each listed background task (ambient ones are not ours to stop), then end the turn, then close the
   * session. claude 2.1.339 or newer: `interrupt({cancelQueued: true})`. Older or unknown: `interrupt()`, except
   * with an unread message, which only a close drops (F13). The ids of messages Claude never read go to the core
   * in the `sdk` record `stop`; it moves them to the tray.
   */
  endSession(reason: "stop" | "interrupt"): Promise<void> {
    this.ending ??= this.doEnd(reason);
    return this.ending;
  }

  /** A control call to `claude` during Stop, with a deadline: a wedged `claude` must not hold the host for ever. */
  private async bounded<T>(what: string, call: Promise<T>): Promise<T | undefined> {
    void call.catch(() => {}); // a late rejection after the deadline is not an unhandled one
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof LATE>((r) => {
      timer = setTimeout(() => r(LATE), this.deps.stopCallDeadlineMs);
    });
    try {
      const r = await Promise.race([call, late]);
      if (r === LATE) {
        this.err(`${what} did not answer in ${this.deps.stopCallDeadlineMs} ms; ending the session anyway`);
        return undefined;
      }
      return r;
    } finally {
      clearTimeout(timer);
    }
  }

  private async doEnd(reason: "stop" | "interrupt"): Promise<void> {
    this.stopRequested = true;
    for (const t of this.foreground.values()) this.deps.clock.clearTimeout(t);
    this.foreground.clear();
    const q = this.q;
    if (!q || this.finished) {
      this.settleAsks(true);
      return;
    }
    const tasksStopped: string[] = [];
    const unread = new Set(this.outstanding.keys());
    let how: "cancel-queued" | "plain" | "none" = "none";
    try {
      // Still starting: nothing is running to stop. The launch ends, and the first message goes back unread.
      if (this.ready) {
        for (const t of this.tasks) {
          if (t.ambient || !t.taskId) continue;
          try {
            await this.bounded(`stopping task ${t.taskId}`, q.stopTask(t.taskId));
            tasksStopped.push(t.taskId);
          } catch (e) {
            this.err(`could not stop task ${t.taskId}: ${errText(e)}`);
          }
        }
        const wasRunning = this.running();
        this.settleAsks(true); // the cards go before the turn is interrupted
        const interrupt = q.interrupt as unknown as (o?: { cancelQueued?: boolean }) => Promise<{ cancelled?: string[] } | undefined>;
        try {
          if (claudeVersionAtLeast(this.claude.claudeVersion, claudeLimits.cancelQueuedMinVersion)) {
            if (wasRunning || unread.size > 0) {
              how = "cancel-queued";
              const res = await this.bounded("the interrupt", interrupt.call(q, { cancelQueued: true }));
              for (const id of res?.cancelled ?? []) unread.add(id);
            }
          } else if (unread.size === 0 && wasRunning) {
            how = "plain";
            await this.bounded("the interrupt", interrupt.call(q));
          }
        } catch (e) {
          this.err(`interrupt failed: ${errText(e)}`);
        }
        if (how !== "none") await this.waitForTurnEnd();
      }
    } finally {
      // Whatever happened above, the session is closed: the record says what was done, and `close()` ends `claude`.
      this.settleAsks(true);
      this.sdkEvent({ ev: "stop", reason, interrupt: how, tasksStopped, unread: [...unread].filter((id) => this.sent.has(id)) });
      this.inputs.end();
      try {
        q.close();
      } catch (e) {
        this.err(`close failed: ${errText(e)}`);
      }
    }
  }

  /** The interrupted turn's `result` is recorded when it comes, but Stop does not wait for ever for it. */
  private async waitForTurnEnd(): Promise<void> {
    const until = Date.now() + this.deps.interruptSettleMs;
    while (this.state !== "idle" && !this.finished && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  }

  /** Requests of the core's extensions manager that Claude has not answered yet (`request`). */
  private extRequests = 0;

  isBusy(): boolean {
    if (this.finished) return false;
    if (!this.ready) return true; // starting
    const live = this.tasks.some((t) => !t.ambient);
    return this.asks.size > 0 || this.state !== "idle" || this.outstanding.size > 0 || live || this.wakeups.ids.length > 0 || this.extRequests > 0;
  }

  /** May a `stop` with `ifIdle` end this session now: nothing `isBusy` counts, no background task that ended waits for Claude's
   *  turn about it (the turn can start a moment after the task left the list), and no background task at all, an ambient one
   *  included (a watcher the user asked Claude for is ambient to the SDK; it does not hold the card, but it keeps the session). */
  idleForRelease(): boolean {
    return !this.isBusy() && this.tasks.length === 0 && this.unanswered.size === 0;
  }

  async stop(): Promise<void> {
    await this.endSession("stop");
    // `close()` ends `claude` through the SDK; whatever it leaves is ended here through the one verified path.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const quick = await Promise.race([
      this.proc.exited.then(() => true),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.ctx.config.stdinCloseGraceMs + this.ctx.config.termWaitMs))),
    ]);
    clearTimeout(timer);
    if (!quick) await this.proc.endNow();
    await this.done;
  }
}

/**
 * The `claude-sdk` mode. `createClaudeSdkMode` takes the SDK and the clock so tests can drive it with a fake;
 * `claudeSdkMode` is the real one the host's mode table holds.
 */
export function createClaudeSdkMode(deps: ClaudeSdkDeps = {}): HostModeFactory {
  return (ctx: HostModeContext): HostModeHandle => {
    const claude = ctx.launch.claude;
    if (!claude || claude.v !== 1) {
      ctx.log.append({ k: "fail", message: "the launch file has no usable claude options" });
      return failedHandle();
    }
    const session = new ClaudeSdkSession(ctx, claude, {
      query: deps.query ?? ((p) => sdkQuery(p)),
      clock: deps.clock ?? REAL_CLOCK,
      interruptSettleMs: deps.interruptSettleMs ?? claudeLimits.interruptSettleMs,
      stopCallDeadlineMs: deps.stopCallDeadlineMs ?? claudeLimits.stopCallDeadlineMs,
    });
    return {
      command: (cmd) => session.command(cmd),
      request: (op, args) => session.request(op, args),
      isBusy: () => session.isBusy(),
      idleForRelease: () => session.idleForRelease(),
      stop: () => session.stop(),
      done: session.done,
    };
  };
}

export const claudeSdkMode: HostModeFactory = createClaudeSdkMode();
