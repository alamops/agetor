#!/usr/bin/env bun
/**
 * A stand-in for `claude` as the Agent SDK drives it: `--output-format
 * stream-json --input-format stream-json` over stdio. It is a REAL child
 * process (the SDK's `pathToClaudeCodeExecutable` points at this file, see
 * `claudeStubPath()` in ./index.ts), so host and driver tests exercise spawn,
 * pipes, exit handling and the session transcript, not mocks. Every message
 * shape lives in ./protocol.ts.
 *
 * Besides the stream it writes a session JSONL under
 * `$CLAUDE_CONFIG_DIR/projects/<encoded cwd>/<session id>.jsonl` (the path of
 * `jsonlPathFor`, see `transcriptPath` in protocol.ts), in the formats `claude-transcript.ts` parses: the core
 * reads the transcript, not the stream.
 *
 * Facts it obeys (docs/plans/agent-host-claude-sdk.md section 2.1, each with a
 * test in claude-stub.test.ts):
 *   F3   `--resume <id>` keeps the id and appends to the same file; an id
 *        with no file exits 1 with claude's "No conversation found" error.
 *   F4   a user message whose `uuid` was already seen (this process, or the
 *        transcript of a resumed session) is ignored: no turn, no `result`;
 *        the session only reports `idle`.
 *   F5   a message with default priority (`next`) sent during a turn folds
 *        into it at the next tool boundary: ONE `result` for both, and the
 *        transcript records an `attachment` of type `queued_command` whose
 *        `source_uuid` is our id. `priority: "later"` waits for its own turn,
 *        `"now"` interrupts the running one.
 *   F6   `ExitPlanMode` reaches `can_use_tool` with the plan; an allow with
 *        `updatedPermissions: [{type:"setMode"}]` changes the mode and the
 *        tool result starts with "User has approved your plan".
 *   F7   `AskUserQuestion` reaches `can_use_tool`; an answer with
 *        `annotations[question].notes` puts the note in the tool result.
 *   F8   `/clear` moves to a NEW session id and a NEW file, announced by
 *        `conversation_reset` and followed by a fresh `system init`.
 *   F9   an unknown `/command` goes to the model as plain text and costs a
 *        turn; only `/config` (live-checked) answers locally. `/cost`,
 *        `/status` and `/help` are NOT known to be local, so they cost a turn.
 *   F13  after `interrupt`, messages still queued (or read but not yet
 *        queued, `CLAUDE_STUB_READ_DELAY_MS`) still run, and are listed in
 *        `still_queued`; `interrupt` with `cancel_queued: true` cancels them
 *        and lists them in `cancelled`. Closing stdin with no interrupt
 *        drops every unread and queued message and ends the running command
 *        at once (the real one within 2 s), then exits 0 after
 *        `CLAUDE_STUB_EOF_LINGER_MS` (F10: 20 to 60 s for the real one).
 *   F14  a foreground Bash command (`__stub_fg_<ms>__`) emits `task_started`
 *        with `task_type: "local_bash"`, `is_backgrounded: false` and the
 *        real `tool_use_id`; its `tool_progress` carries a DIFFERENT id.
 *        `background_tasks {tool_use_id}` moves the command to the
 *        background when the id is the real one (`{backgrounded: true}`, a
 *        `background_tasks_changed`, the tool result returns at once, the turn
 *        goes on) and finds nothing otherwise (`{backgrounded: false}`).
 *        `stop_task {task_id}` ends a task: a `task_notification` of status
 *        `stopped`, no completion notification afterwards, no follow-up turn.
 *   F15  a scheduled wake-up (`__stub_wakeup_<ms>__`) starts a turn with no
 *        `origin` and none of our ids.
 *   F31  stdin closing ends the stub (exit 0, see F13); SIGTERM ends it at
 *        once (143); `__stub_exit0__` exits 0 mid-turn with no `result`.
 *   F32  `result` can be `subtype: "success"` with `is_error: true`; the
 *        follow-up turn of a finished background task carries
 *        `origin.kind: "task-notification"`.
 *   F33  `session_state_changed` is emitted only with
 *        `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, and a live background
 *        task does not hold `running`.
 *
 * MCP servers, connectors, plugins, skills, permission rules, hooks, sign-in and the `claude mcp|plugin|auth …`
 * subcommands are ext-state.ts and ext-cli.ts; the header of ext-state.ts has their facts, seed file, knobs and records.
 *
 * Prompt markers (anywhere in a user message; the first message of a turn
 * chooses the scenario):
 *   (none)               one Read tool call, then `stub reply: <text>`
 *   __stub_sleep_<ms>__  the tool call takes <ms> (a fold window)
 *   __stub_hang__        the tool call never returns (an interrupt ends it)
 *   __stub_ask__         AskUserQuestion through can_use_tool
 *   __stub_plan__        ExitPlanMode through can_use_tool
 *   __stub_perm__        a Bash call that asks permission (not in bypass/auto)
 *   __stub_fg_<ms>__     a foreground Bash command of <ms> (F14, see above)
 *   __stub_bg_<ms>__     a background command that ends <ms> after the turn:
 *                        task_started, background_tasks_changed, then
 *                        task_notification and a follow-up turn (origin
 *                        task-notification)
 *   __stub_wakeup_<ms>__ a wake-up turn <ms> after this turn ends
 *   __stub_error__       an API error: `result` success with is_error true
 *   __stub_limit__       a usage limit: rate_limit_event rejected, the limit
 *                        text as an API-error assistant line, is_error result
 *   __stub_ratewarn__    a rate_limit_event allowed_warning before the turn
 *   __stub_crash__ / __stub_crash_<n>__
 *                        stderr line, exit code 1 / <n> mid-turn
 *   __stub_exit0__       exit code 0 mid-turn
 *
 * Environment:
 *   CLAUDE_CONFIG_DIR                       where the transcript goes (else ~/.claude)
 *   CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS   `1`: emit session_state_changed
 *   CLAUDE_STUB_LOG        file that receives one JSON line per event:
 *                          {dir:"argv"} first, {dir:"in", line} for every
 *                          line received (raw), {dir:"out", msg} for every
 *                          line sent, {dir:"exit", code, reason} last
 *   CLAUDE_STUB_READ_DELAY_MS  how long a user message stays "read, not yet
 *                          queued" (default 0): the window of F13
 *   CLAUDE_STUB_READ_HOLD_FILE  a path: a user message stays "read, not yet queued" for as long as that file exists
 *                          (no timer: a test creates the file, sends the message, and the window of F13 is open until
 *                          it removes the file). Combines with CLAUDE_STUB_READ_DELAY_MS (both must have let go).
 *   CLAUDE_STUB_START_GATE_FILE  a path: the stub answers nothing it reads on stdin (no `initialize`, so no session id
 *                          reaches the host) until that file exists: "the agent is being started and has no session id"
 *   CLAUDE_STUB_EOF_LINGER_MS  how long the stub lives after its stdin closes (default 25000, F10: a real `claude` whose
 *                          host was SIGKILLed lives 20 to 60 s, then exits by itself). The running command still ends
 *                          at once (F13). A test that needs speed sets it small; a test of section 3.5 (a resume waits
 *                          for the old claude) leaves the default or sets it to the window it needs.
 *   CLAUDE_STUB_NOTIFY_DELAY_MS  how long after a background command's end (its `task_notification` and the empty
 *                          `background_tasks_changed`) the follow-up turn starts (default 0: at once). In between the
 *                          session reads idle with no background task, as a real `claude` can before it takes the notification.
 *   CLAUDE_STUB_TERM_DELAY_MS  how long the stub takes to wind down after SIGTERM (default 0: at once, 143). A real
 *                          `claude` flushes its transcript first; a test of section 3.5 rule 5 (a resume waits for the
 *                          old claude to be gone) gives the leftover a window in which the next message could race it.
 *   CLAUDE_STUB_STEP_MS    how long a plain tool call takes (default 40)
 *   CLAUDE_STUB_MODEL      the model named in init (default claude-haiku-stub)
 *   ANTHROPIC_BASE_URL     an address on 127.0.0.1 is asked for every turn, and the turn waits for its answer (of any
 *                          kind): a test that never answers holds a turn open. Another address is not contacted.
 *   CLAUDE_STUB_VERSION    the version `--version`, `init` and `initialize` report
 *                          (default 2.1.350; 2.1.300 when CLAUDE_STUB_CAPS lacks
 *                          interrupt_receipt_v1; `unknown`: no version field at all
 *                          and `--version` fails). P19's three cases.
 *   CLAUDE_STUB_CAPS       comma list of the capabilities init advertises (default
 *                          `interrupt_receipt_v1`). Without that one, `interrupt`
 *                          answers an empty success and IGNORES `cancel_queued`,
 *                          as an older claude does.
 *   CLAUDE_STUB_NEWFILE_DELAY_MS  how long after `/clear` the NEW session file
 *                          appears (default 0). The `/clear` command lines are
 *                          written to the OLD file either way.
 *   CLAUDE_STUB_BATCH=1    messages waiting when a turn starts run as ONE turn, as claude 2.1.354 does: one `user` line with
 *                          the LAST message's uuid and every text, `command_lifecycle` `started` for each, and all their
 *                          uuids on the `result`. Off, each message is a turn of its own.
 *   CLAUDE_STUB_STRICT_ARGV=1  an unknown flag exits 2, as claude does
 *   CLAUDE_STUB_EXT_*      see ext-state.ts
 *
 * CLAUDE_CONFIG_DIR must be set: the stub never writes a transcript into the
 * real ~/.claude, so it exits 2 with a message when it is not.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { EXT_EVENTS_FILE, ExtRefusal, ExtSession, knobs, readSeed, record } from "./ext-state.ts";
import * as P from "./protocol.ts";

const argv = process.argv.slice(2);

const capsEnv = process.env.CLAUDE_STUB_CAPS;
const caps: string[] = capsEnv === undefined ? [P.CAP_INTERRUPT_RECEIPT] : capsEnv.split(",").map((c) => c.trim()).filter(Boolean);
const interruptReceipts = caps.includes(P.CAP_INTERRUPT_RECEIPT);
const stubVersion = process.env.CLAUDE_STUB_VERSION ?? (interruptReceipts ? P.STUB_CLAUDE_VERSION : P.STUB_OLD_CLAUDE_VERSION);

if (argv.includes("--version") || argv.includes("-v")) {
  if (stubVersion === P.STUB_UNKNOWN_VERSION) {
    process.stderr.write("claude stub: version unavailable\n");
    process.exit(1);
  }
  process.stdout.write(`${stubVersion} (Claude Code)\n`);
  process.exit(0);
}

function opt(name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i >= 0) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq === undefined ? undefined : eq.slice(name.length + 1);
}

const logPath = process.env.CLAUDE_STUB_LOG;
function log(entry: Record<string, unknown>): void {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify({ t: Date.now(), ...entry })}\n`);
  } catch {
    /* the log is best effort */
  }
}

function exitNow(code: number, reason: string): never {
  log({ dir: "exit", pid: process.pid, code, reason });
  process.exit(code);
}

const cwd = process.cwd();
log({ dir: "argv", argv, cwd, pid: process.pid, configDir: process.env.CLAUDE_CONFIG_DIR ?? null });

if (process.env.CLAUDE_CONFIG_DIR && ["mcp", "plugin", "auth"].includes(argv[0] ?? "")) {
  const { runExtCommand } = await import("./ext-cli.ts");
  const code = await runExtCommand(argv);
  // null: `auth status` with no account in the seed, which stays what it was before the stub knew any: an unknown command.
  if (code !== null) exitNow(code, "subcommand");
}

if (opt("--input-format") !== "stream-json" || opt("--output-format") !== "stream-json") {
  process.stderr.write("claude stub: only `--input-format stream-json --output-format stream-json` is supported\n");
  exitNow(2, "bad-args");
}

if (!process.env.CLAUDE_CONFIG_DIR) {
  process.stderr.write("claude stub: CLAUDE_CONFIG_DIR is not set; refusing to write a transcript into the real ~/.claude\n");
  exitNow(2, "no-config-dir");
}

/** Every flag the Agent SDK passes (sdk.mjs 0.3.337), plus the ones the stub's own tests use. */
const KNOWN_FLAGS = new Set([
  "--output-format", "--input-format", "--verbose", "--thinking", "--thinking-display", "--max-thinking-tokens", "--effort",
  "--max-turns", "--max-budget-usd", "--task-budget", "--model", "--agent", "--betas", "--json-schema", "--debug", "--debug-file",
  "--permission-prompt-tool", "--permission-prompts", "--continue", "--resume", "--channels", "--allowedTools", "--disallowedTools",
  "--tools", "--mcp-config", "--setting-sources", "--strict-mcp-config", "--permission-mode", "--allow-dangerously-skip-permissions",
  "--fallback-model", "--include-hook-events", "--include-partial-messages", "--session-mirror", "--project-config-root", "--add-dir",
  "--plugin-dir", "--plugin-dir-no-mcp", "--fork-session", "--resume-session-at", "--resume-drops-turn", "--session-id",
  "--no-session-persistence", "--await-initialize", "--initialize-fields", "--managed-settings", "--managed-settings-in-initialize",
  "--sdk-url", "--settings", "--system-prompt", "--append-system-prompt", "--version", "-v",
]);
if (process.env.CLAUDE_STUB_STRICT_ARGV === "1") {
  for (const a of argv) {
    if (!a.startsWith("-")) continue;
    const flag = a.split("=")[0]!;
    if (!KNOWN_FLAGS.has(flag)) {
      process.stderr.write(`error: unknown option '${a}'\n`);
      exitNow(2, "unknown-option");
    }
  }
}

const persist = !argv.includes("--no-session-persistence");
if (!persist && knobs().probeFail) {
  process.stderr.write("claude stub: told not to start\n");
  exitNow(1, "probe-fail");
}

const emitStates = process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS === "1";
const readDelayMs = Number(process.env.CLAUDE_STUB_READ_DELAY_MS ?? 0);
const newFileDelayMs = Number(process.env.CLAUDE_STUB_NEWFILE_DELAY_MS ?? 0);
const readHoldFile = process.env.CLAUDE_STUB_READ_HOLD_FILE ?? "";
const startGateFile = process.env.CLAUDE_STUB_START_GATE_FILE ?? "";
/** F10: after its stdin closes (the host died, or closed it) a real `claude` lives 20 to 60 s before it exits by itself. */
const eofLingerMs = Number(process.env.CLAUDE_STUB_EOF_LINGER_MS ?? 25_000);
const notifyDelayMs = Number(process.env.CLAUDE_STUB_NOTIFY_DELAY_MS ?? 0);
const stepMs = Number(process.env.CLAUDE_STUB_STEP_MS ?? 40);
const stdioPermissions = argv.includes("--permission-prompt-tool=stdio") || opt("--permission-prompt-tool") === "stdio";

let mode: string = opt("--permission-mode") ?? "default";
let model: string = opt("--model") ?? process.env.CLAUDE_STUB_MODEL ?? P.STUB_MODEL;

// ---------------------------------------------------------------------------
// Session and transcript
// ---------------------------------------------------------------------------

const resumeId = opt("--resume");
let sessionId = resumeId ?? opt("--session-id") ?? randomUUID();
let transcriptFile = P.transcriptPath(cwd, sessionId);
let parentUuid: string | null = null;
/** Every client message id ever accepted: this process plus a resumed transcript (F4). */
const seen = new Set<string>();

if (resumeId !== undefined) {
  if (!existsSync(transcriptFile)) {
    process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
    exitNow(1, "no-conversation");
  }
  for (const line of readFileSync(transcriptFile, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line) as { uuid?: unknown; type?: string; attachment?: { source_uuid?: unknown } };
      if (typeof evt.uuid === "string") {
        seen.add(evt.uuid);
        parentUuid = evt.uuid;
      }
      if (evt.type === "attachment" && typeof evt.attachment?.source_uuid === "string") seen.add(evt.attachment.source_uuid);
    } catch {
      /* a half-written last line */
    }
  }
}

const sctx = (): P.SessionCtx => ({ sessionId, cwd });
const tctx = (): P.TranscriptCtx => ({ sessionId, cwd, parentUuid, permissionMode: mode, version: stubVersion === P.STUB_UNKNOWN_VERSION ? undefined : stubVersion });
const initOpts = (): Parameters<typeof P.systemInit>[1] => ({
  uuid: randomUUID(),
  model,
  permissionMode: mode,
  version: stubVersion,
  capabilities: caps,
  mcpServers: ext.statusRows().map((r) => ({ name: r.name, status: r.status })),
});

function writeT(line: Record<string, unknown>): void {
  if (persist) {
    if (!existsSync(transcriptFile)) noteSessionFile(transcriptFile);
    mkdirSync(path.dirname(transcriptFile), { recursive: true });
    appendFileSync(transcriptFile, `${JSON.stringify(line)}\n`);
  }
  if (typeof line.uuid === "string") parentUuid = line.uuid;
}

function noteSessionFile(file: string): void {
  record(EXT_EVENTS_FILE, { sessionId, cwd, event: "session-file", path: file });
}

// ---------------------------------------------------------------------------
// stdout
// ---------------------------------------------------------------------------

process.stdout.on("error", () => {
  /* the reader is gone; stdin closing ends us */
});

function send(msg: Record<string, unknown>): void {
  log({ dir: "out", msg });
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function setState(state: "idle" | "running" | "requires_action"): void {
  if (emitStates) send(P.sessionState(sctx(), state, randomUUID()));
}

// ---------------------------------------------------------------------------
// Queue, turns
// ---------------------------------------------------------------------------

interface QMsg {
  /** The uuids of every message this one stands for (`CLAUDE_STUB_BATCH`). */
  batch?: string[];
  uuid: string;
  text: string;
  priority: P.MessagePriority;
  origin?: { kind: string };
  /** The id came from the client (`uuid` on the stdin line); wake-ups and notifications are not ours. */
  ours: boolean;
}

interface Turn {
  abort: AbortController;
  first: QMsg;
  uuids: string[];
  texts: string[];
  blocked: "permission" | "hang" | null;
  messages: number;
}

class TurnAborted extends Error {}

/** Read, not yet queued (the F13 window). */
let inbox: QMsg[] = [];
/** Queued: waits for a turn, or for the running turn's next tool boundary. */
let queue: QMsg[] = [];
let turn: Turn | null = null;
let closing = false;
let bgTimers: Array<ReturnType<typeof setTimeout>> = [];

const ext = new ExtSession({
  cwd,
  argv,
  version: stubVersion,
  model: () => model,
  sessionId: () => sessionId,
  busy: () => turn !== null || queue.length > 0 || inbox.length > 0,
  cached: () => parentUuid !== null,
  send,
});

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new TurnAborted());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new TurnAborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function never(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new TurnAborted());
    else signal.addEventListener("abort", () => reject(new TurnAborted()), { once: true });
  });
}

function textOf(content: P.StdinUserMessage["message"]["content"]): string {
  if (typeof content === "string") return content;
  return content.filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n");
}

function enqueue(msg: QMsg): void {
  queue.push(msg);
  if (msg.priority === "now" && turn) {
    // Jump the line and end the running turn; the message starts the next one.
    queue = [msg, ...queue.filter((m) => m !== msg)];
    turn.abort.abort();
    return;
  }
  pump();
}

function handleUser(msg: P.StdinUserMessage): void {
  const uuid = msg.uuid ?? randomUUID();
  if (msg.uuid !== undefined && seen.has(msg.uuid)) {
    // F4: no turn, no result; the session only reports idle.
    setState("idle");
    return;
  }
  seen.add(uuid);
  const entry: QMsg = {
    uuid,
    text: textOf(msg.message.content),
    priority: msg.priority ?? "next",
    origin: msg.origin ? { kind: msg.origin.kind } : undefined,
    ours: msg.uuid !== undefined,
  };
  if (readDelayMs > 0 || readHoldFile !== "") {
    inbox.push(entry);
    const letGo = (): void => {
      if (!inbox.includes(entry)) return; // cancelled while unread
      if (readHoldFile !== "" && existsSync(readHoldFile)) {
        setTimeout(letGo, 20);
        return;
      }
      inbox = inbox.filter((m) => m !== entry);
      enqueue(entry);
    };
    setTimeout(letGo, readDelayMs);
  } else {
    enqueue(entry);
  }
}

let eofTimer: ReturnType<typeof setTimeout> | undefined;
function exitAfterEof(): void {
  if (eofTimer !== undefined) return;
  log({ dir: "eof", lingerMs: eofLingerMs });
  eofTimer = setTimeout(() => exitNow(0, "stdin-eof"), eofLingerMs);
}

const batching = process.env.CLAUDE_STUB_BATCH === "1";

function pump(): void {
  // A moment for messages sent close together to be waiting together.
  if (batching) setTimeout(pumpNow, 60);
  else pumpNow();
}

function pumpNow(): void {
  if (turn) return;
  let next = queue.shift();
  const joins = (m: QMsg): boolean => m.ours && !m.text.trim().startsWith("/"); // a slash command runs by itself
  if (batching && next && joins(next)) {
    const end = queue.findIndex((m) => !joins(m));
    const batch = [next, ...queue.splice(0, end === -1 ? queue.length : end)];
    for (const m of batch) send({ type: "command_lifecycle", command_uuid: m.uuid, state: "started", uuid: randomUUID(), session_id: sessionId });
    next = { ...batch.at(-1)!, text: batch.map((m) => m.text).join("\n"), batch: batch.map((m) => m.uuid) };
  }
  if (!next) {
    if (closing && inbox.length === 0) exitAfterEof();
    return;
  }
  void runTurn(next);
}

/** The tool boundary: every foldable queued message joins the running turn (F5). */
function foldPending(t: Turn): void {
  const fold = queue.filter((m) => m.priority !== "later");
  if (fold.length === 0) return;
  queue = queue.filter((m) => !fold.includes(m));
  for (const m of fold) {
    writeT(P.tQueuedCommand(tctx(), { uuid: randomUUID(), prompt: m.text, sourceUuid: m.uuid }));
    if (m.ours) t.uuids.push(m.uuid);
    t.texts.push(m.text);
  }
}

// ---------------------------------------------------------------------------
// Permissions (can_use_tool)
// ---------------------------------------------------------------------------

const pendingAsks = new Map<string, { resolve: (d: P.PermissionDecision) => void; msg: Record<string, unknown> }>();

function applyUpdatedPermissions(updates: P.PermissionUpdate[] | undefined): void {
  for (const u of updates ?? []) {
    if (u.type === "setMode" && typeof u.mode === "string") setMode(u.mode);
  }
}

function setMode(next: string): void {
  mode = next;
  if (existsSync(transcriptFile)) writeT(P.tPermissionMode(tctx(), mode));
}

async function askHost(t: Turn, name: string, input: Record<string, unknown>, toolUseId: string): Promise<P.PermissionDecision> {
  if (!stdioPermissions) return { behavior: "deny", message: `Permission to use ${name} has been denied.` };
  const requestId = randomUUID();
  const msg = P.canUseToolRequest(requestId, { name, input, toolUseId });
  const decision = new Promise<P.PermissionDecision>((resolve, reject) => {
    pendingAsks.set(requestId, { resolve, msg });
    t.abort.signal.addEventListener(
      "abort",
      () => {
        if (!pendingAsks.delete(requestId)) return;
        send(P.controlCancel(requestId));
        reject(new TurnAborted());
      },
      { once: true },
    );
  });
  t.blocked = "permission";
  setState("requires_action");
  send(msg);
  try {
    return await decision;
  } finally {
    t.blocked = null;
    if (!t.abort.signal.aborted) setState("running");
  }
}

function handleControlResponse(msg: P.StdinControlResponse): void {
  const requestId = msg.response.request_id;
  if (ext.answered(requestId, msg.response.subtype === "success" ? msg.response.response : { error: msg.response.error })) return;
  const ask = pendingAsks.get(requestId);
  if (!ask) return;
  pendingAsks.delete(requestId);
  if (msg.response.subtype === "success") ask.resolve((msg.response.response ?? { behavior: "deny", message: "empty answer" }) as P.PermissionDecision);
  else ask.resolve({ behavior: "deny", message: msg.response.error });
}

// ---------------------------------------------------------------------------
// One turn
// ---------------------------------------------------------------------------

interface Outcome {
  text: string;
  isError?: boolean;
  apiStatus?: number;
  terminal?: string;
}

function emitAssistant(t: Turn, content: P.ContentBlock[], stopReason: "end_turn" | "tool_use" | "stop_sequence", extra: { apiError?: { status: number }; error?: string } = {}): void {
  const uuid = randomUUID();
  const messageId = `msg_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  t.messages += 1;
  const ours = t.uuids.length > 0 ? { userMessageUuid: t.uuids[0], userMessageUuids: [...t.uuids] } : {};
  send(P.assistantOut(sctx(), { uuid, messageId, model, content, stopReason, error: extra.error, ...ours }));
  writeT(P.tAssistant(tctx(), { uuid, messageId, model, content, stopReason, apiError: extra.apiError }));
}

async function toolCall(
  t: Turn,
  name: string,
  input: Record<string, unknown>,
  exec: (toolUseId: string) => Promise<{ text: string; isError?: boolean; toolUseResult?: unknown }>,
): Promise<string> {
  const id = `toolu_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
  emitAssistant(t, [{ type: "tool_use", id, name, input }], "tool_use");
  const r = await exec(id);
  const uuid = randomUUID();
  send(P.toolResultOut(sctx(), { uuid, toolUseId: id, content: r.text, isError: r.isError, toolUseResult: r.toolUseResult }));
  writeT(
    P.tUser(tctx(), {
      uuid,
      content: [r.isError ? { type: "tool_result", tool_use_id: id, content: r.text, is_error: true } : { type: "tool_result", tool_use_id: id, content: r.text }],
      toolUseResult: r.toolUseResult,
    }),
  );
  foldPending(t);
  return r.text;
}

function markerNumber(text: string, re: RegExp): number | null {
  const m = re.exec(text);
  return m ? Number(m[1]) : null;
}

function bashAsks(): boolean {
  return mode !== "bypassPermissions" && mode !== "auto" && mode !== "dontAsk";
}

async function script(t: Turn): Promise<Outcome> {
  const text = t.first.text;
  const sleepMs = markerNumber(text, /__stub_sleep_(\d+)__/);
  const bgMs = markerNumber(text, /__stub_bg_(\d+)__/);
  const fgMs = markerNumber(text, /__stub_fg_(\d+)__/);
  const crashCode = text.includes(P.STUB_MARKERS.crash) ? 1 : markerNumber(text, /__stub_crash_(\d+)__/);
  const wakeMs = markerNumber(text, /__stub_wakeup_(\d+)__/);
  const reply = (extra = ""): string => `stub reply: ${t.texts.join(" | ")}${extra}`;

  if (text.includes(P.STUB_MARKERS.rateWarn)) send(P.rateLimitEvent(sctx(), randomUUID(), "allowed_warning"));

  if (text.includes(P.STUB_MARKERS.limit)) {
    const limitText = "You've hit your limit · resets 3pm";
    send(P.rateLimitEvent(sctx(), randomUUID(), "rejected"));
    emitAssistant(t, [{ type: "text", text: limitText }], "stop_sequence", { apiError: { status: 429 }, error: "rate_limit" });
    return { text: limitText, isError: true, apiStatus: 429, terminal: "blocking_limit" };
  }
  if (text.includes(P.STUB_MARKERS.error)) {
    const errorText = "API Error: 500 stub failure";
    emitAssistant(t, [{ type: "text", text: errorText }], "stop_sequence", { apiError: { status: 500 }, error: "server_error" });
    return { text: errorText, isError: true, apiStatus: 500, terminal: "api_error" };
  }

  let toolText = "";
  if (text.includes(P.STUB_MARKERS.ask)) {
    const input = {
      questions: [
        {
          question: P.STUB_QUESTION,
          header: "Color",
          options: [
            { label: "Red", description: "warm" },
            { label: "Blue", description: "cool" },
          ],
          multiSelect: false,
        },
      ],
    };
    toolText = await toolCall(t, "AskUserQuestion", input, async (id) => {
      const d = await askHost(t, "AskUserQuestion", input, id);
      if (d.behavior === "deny") return { text: d.message ?? "The user declined to answer questions", isError: true };
      applyUpdatedPermissions(d.updatedPermissions);
      const answers = (d.updatedInput?.answers ?? {}) as Record<string, string>;
      const annotations = (d.updatedInput?.annotations ?? {}) as Record<string, { notes?: string }>;
      const parts = Object.entries(answers).map(([q, a]) => {
        const notes = annotations[q]?.notes;
        return `"${q}"="${a}"${notes ? ` user notes: ${notes}` : ""}`;
      });
      return {
        text: `User has answered your questions: ${parts.join(", ")}. You can now continue with the user's answers in mind.`,
        toolUseResult: { questions: input.questions, answers, annotations },
      };
    });
  } else if (text.includes(P.STUB_MARKERS.plan)) {
    const input = { plan: P.STUB_PLAN_TEXT };
    toolText = await toolCall(t, "ExitPlanMode", input, async (id) => {
      const d = await askHost(t, "ExitPlanMode", input, id);
      if (d.behavior === "deny") {
        const said = d.message ? `\nthe user said:\n${d.message}` : "";
        return {
          text: `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.${said}`,
          isError: true,
        };
      }
      applyUpdatedPermissions(d.updatedPermissions);
      const plan = typeof d.updatedInput?.plan === "string" ? d.updatedInput.plan : P.STUB_PLAN_TEXT;
      return {
        text: `User has approved your plan. You can now start coding. Start with updating your todo list if applicable\n\n## Approved Plan:\n${plan}`,
        toolUseResult: { plan, isAgent: false },
      };
    });
  } else if (text.includes(P.STUB_MARKERS.perm)) {
    const input = { command: "echo stub", description: "stub command" };
    toolText = await toolCall(t, "Bash", input, async (id) => {
      if (mode === "dontAsk") return { text: "Permission to use Bash has been denied.", isError: true };
      if (bashAsks()) {
        const d = await askHost(t, "Bash", input, id);
        if (d.behavior === "deny") {
          if (d.interrupt) throw new TurnAborted();
          return { text: d.message ?? "The user doesn't want to proceed with this tool use.", isError: true };
        }
        applyUpdatedPermissions(d.updatedPermissions);
      }
      await sleep(stepMs, t.abort.signal);
      return { text: "stub\n", toolUseResult: { stdout: "stub\n", stderr: "", interrupted: false } };
    });
  } else if (bgMs !== null) {
    const input = { command: `sleep ${bgMs / 1000}`, description: "stub background command", run_in_background: true };
    toolText = await toolCall(t, "Bash", input, async (toolUseId) => {
      await sleep(stepMs, t.abort.signal);
      const task = newTask(input.description);
      send(P.taskStarted(sctx(), { uuid: randomUUID(), task, toolUseId, backgrounded: true }));
      scheduleBackgroundEnd(task, toolUseId, bgMs);
      return { text: backgroundText(task) };
    });
  } else if (fgMs !== null) {
    // F14: a foreground command is a task the host can move to the background by its real tool_use_id.
    const input = { command: `sleep ${fgMs / 1000}`, description: "stub foreground command" };
    toolText = await toolCall(t, "Bash", input, async (toolUseId) => {
      const task = newTask(input.description);
      send(P.taskStarted(sctx(), { uuid: randomUUID(), task, toolUseId, backgrounded: false }));
      send(P.toolProgress(sctx(), { uuid: randomUUID(), progressToolUseId: `toolu_progress_${randomUUID().replaceAll("-", "").slice(0, 12)}`, toolName: "Bash", taskId: task.task_id, elapsedSeconds: 0 }));
      const live: LiveTask = { task, toolUseId, endsAt: Date.now() + fgMs };
      fgTasks.set(toolUseId, live);
      const outcome = await new Promise<"done" | "background" | "stopped">((resolve, reject) => {
        const timer = setTimeout(() => resolve("done"), fgMs);
        live.toBackground = () => {
          clearTimeout(timer);
          resolve("background");
        };
        live.stop = () => {
          clearTimeout(timer);
          resolve("stopped");
        };
        t.abort.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new TurnAborted());
          },
          { once: true },
        );
      }).finally(() => fgTasks.delete(toolUseId));
      if (outcome === "background") {
        scheduleBackgroundEnd(task, toolUseId, Math.max(0, live.endsAt - Date.now()));
        return { text: backgroundText(task) };
      }
      if (outcome === "stopped") {
        send(P.taskNotification(sctx(), { uuid: randomUUID(), task, toolUseId, summary: `Command "${task.description}" was stopped`, outputFile: outputFileOf(task), status: "stopped" }));
        return { text: "Command was stopped.", isError: true };
      }
      return { text: "done\n", toolUseResult: { stdout: "done\n", stderr: "", interrupted: false } };
    });
  } else {
    const ms = sleepMs ?? stepMs;
    const input = sleepMs === null ? { file_path: "/stub/file.txt" } : { command: `sleep ${ms / 1000}`, description: "stub sleep" };
    toolText = await toolCall(t, sleepMs === null ? "Read" : "Bash", input, async () => {
      if (crashCode !== null) {
        process.stderr.write("claude stub: crashed on purpose\n");
        exitNow(crashCode, "marker-crash");
      }
      if (text.includes(P.STUB_MARKERS.exit0)) exitNow(0, "marker-exit0");
      if (text.includes(P.STUB_MARKERS.hang)) {
        t.blocked = "hang";
        return never(t.abort.signal);
      }
      await sleep(ms, t.abort.signal);
      return { text: sleepMs === null ? "stub file contents" : "", toolUseResult: { stdout: "", stderr: "", interrupted: false } };
    });
  }

  if (wakeMs !== null) scheduleWakeup(wakeMs);
  const interactive = toolText !== "" && (text.includes(P.STUB_MARKERS.ask) || text.includes(P.STUB_MARKERS.plan) || text.includes(P.STUB_MARKERS.perm));
  const final = reply(interactive ? `\n${toolText}` : "");
  emitAssistant(t, [{ type: "text", text: final }], "end_turn");
  return { text: final };
}

interface LiveTask {
  task: P.BgTask;
  toolUseId: string;
  endsAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** Foreground only: end the wait and run the command in the background. */
  toBackground?: () => void;
  /** Foreground only: end the command. */
  stop?: () => void;
}

/** Background tasks by task id (they outlive the turn), foreground commands by tool_use_id. */
const bgTasks = new Map<string, LiveTask>();
const fgTasks = new Map<string, LiveTask>();

function newTask(description: string): P.BgTask {
  return { task_id: `b${randomUUID().replaceAll("-", "").slice(0, 8)}`, run_id: `r${Date.now()}`, task_type: "local_bash", description };
}

const outputFileOf = (task: P.BgTask): string => `/tmp/${task.task_id}.output`;
const backgroundText = (task: P.BgTask): string => `Command running in background with ID: ${task.task_id}. Output is being written to: ${outputFileOf(task)}`;

/** A level signal: the whole live set, replacing the reader's. */
function emitBgChanged(): void {
  send(P.backgroundTasksChanged(sctx(), randomUUID(), [...bgTasks.values()].map((l) => l.task)));
}

function scheduleBackgroundEnd(task: P.BgTask, toolUseId: string, ms: number): void {
  const live: LiveTask = { task, toolUseId, endsAt: Date.now() + ms };
  live.timer = setTimeout(() => {
    bgTasks.delete(task.task_id);
    const summary = `Background command "${task.description}" completed (exit code 0)`;
    const outputFile = outputFileOf(task);
    send(P.taskNotification(sctx(), { uuid: randomUUID(), task, toolUseId, summary, outputFile }));
    emitBgChanged();
    const follow = (): void => enqueue({ uuid: randomUUID(), text: P.taskNotificationXml(task, toolUseId, summary, outputFile), priority: "later", origin: { kind: "task-notification" }, ours: false });
    // The gap between the empty task list and the follow-up turn: the session reads idle with nothing in the background.
    if (notifyDelayMs > 0) bgTimers.push(setTimeout(follow, notifyDelayMs));
    else follow();
  }, ms);
  bgTimers.push(live.timer);
  bgTasks.set(task.task_id, live);
  emitBgChanged();
}

/** F15: a scheduled wake-up starts a turn with no origin and none of our ids. */
function scheduleWakeup(ms: number): void {
  bgTimers.push(setTimeout(() => enqueue({ uuid: randomUUID(), text: "Scheduled wake-up fired", priority: "later", ours: false }), ms));
}

const LOCAL_COMMANDS = new Set(["/config"]); // the only one live-checked (F9)

function runSlash(first: QMsg): boolean {
  const name = first.text.trim().split(/\s+/)[0] ?? "";
  if (name === "/clear") {
    doClear(first);
    return true;
  }
  if (LOCAL_COMMANDS.has(name)) {
    const stdout = `stub local output: ${name}`;
    const lines = P.tLocalCommand(tctx(), { uuid: first.uuid, outUuid: randomUUID(), name, stdout });
    for (const l of lines) writeT(l);
    send(P.localCommandOutput(sctx(), randomUUID(), stdout));
    send(
      P.resultOut(sctx(), {
        uuid: randomUUID(),
        subtype: "success",
        isError: false,
        text: stdout,
        durationMs: 1,
        numTurns: 0,
        userMessageUuids: first.ours ? [first.uuid] : undefined,
        queuedTurnCount: queue.length,
        localCommand: name,
      }),
    );
    return true;
  }
  return false; // F9: anything else is plain text for the model
}

/** F8: a new session id, a new file, announced by `conversation_reset` and the next `init`. */
function doClear(first: QMsg): void {
  const newId = randomUUID();
  // Real claude writes the command lines to the session it is leaving.
  for (const l of P.tLocalCommand(tctx(), { uuid: first.uuid, outUuid: randomUUID(), name: "/clear", stdout: "" })) writeT(l);
  send(P.conversationReset(sctx(), { uuid: randomUUID(), newConversationId: newId, userMessageUuid: first.ours ? first.uuid : undefined }));
  sessionId = newId;
  transcriptFile = P.transcriptPath(cwd, sessionId);
  parentUuid = null;
  // The new file appears at once, or CLAUDE_STUB_NEWFILE_DELAY_MS later; a message written before then creates it.
  const file = transcriptFile;
  const line = P.tPermissionMode(tctx(), mode);
  const create = (): void => {
    if (!persist || existsSync(file)) return;
    noteSessionFile(file);
    mkdirSync(path.dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  };
  if (newFileDelayMs > 0) bgTimers.push(setTimeout(create, newFileDelayMs));
  else create();
  send(P.systemInit(sctx(), initOpts()));
  send(
    P.resultOut(sctx(), {
      uuid: randomUUID(),
      subtype: "success",
      isError: false,
      text: "",
      durationMs: 1,
      numTurns: 0,
      userMessageUuids: first.ours ? [first.uuid] : undefined,
      queuedTurnCount: queue.length,
      localCommand: "/clear",
    }),
  );
}

/** Waits for the model's address when a test gave one on this machine. */
async function askModel(signal: AbortSignal): Promise<void> {
  const base = process.env.ANTHROPIC_BASE_URL ?? "";
  if (!URL.canParse(base) || new URL(base).hostname !== "127.0.0.1") return;
  await fetch(`${base}/v1/messages`, { method: "POST", body: "{}", signal }).catch(() => {});
  if (signal.aborted) throw new TurnAborted();
}

async function runTurn(first: QMsg): Promise<void> {
  const t: Turn = {
    abort: new AbortController(),
    first,
    uuids: first.batch ?? (first.ours ? [first.uuid] : []),
    texts: [first.text],
    blocked: null,
    messages: 0,
  };
  turn = t;
  const startedAt = Date.now();
  try {
    setState("running");
    if (first.origin?.kind !== "task-notification" && first.text.trim().startsWith("/") && runSlash(first)) return;
    send(P.systemInit(sctx(), initOpts()));
    if (first.origin?.kind === "task-notification") {
      writeT(P.tQueueEnqueue(tctx(), first.text));
      writeT(P.tQueueDequeue(tctx()));
    }
    writeT(P.tUser(tctx(), { uuid: first.uuid, content: first.text, origin: first.origin }));
    if (first.origin?.kind !== "task-notification") {
      record(EXT_EVENTS_FILE, { sessionId, cwd, event: "prompt", text: first.text });
      ext.noteHooks("UserPromptSubmit");
    }
    let outcome: Outcome;
    let aborted = false;
    try {
      await askModel(t.abort.signal);
      outcome = await script(t);
    } catch (e) {
      if (!(e instanceof TurnAborted)) throw e;
      aborted = true;
      outcome = { text: "[Request interrupted by user]", isError: true, terminal: "aborted_tools" };
      writeT(P.tUser(tctx(), { uuid: randomUUID(), content: [{ type: "text", text: "[Request interrupted by user]" }] }));
    }
    const durationMs = Date.now() - startedAt;
    if (!aborted) writeT(P.tTurnDuration(tctx(), { uuid: randomUUID(), durationMs, messageCount: t.messages }));
    send(
      P.resultOut(sctx(), {
        uuid: randomUUID(),
        subtype: aborted ? "error_during_execution" : "success",
        isError: outcome.isError === true,
        text: outcome.text,
        durationMs,
        numTurns: t.messages,
        userMessageUuids: t.uuids,
        origin: first.origin,
        queuedTurnCount: queue.length,
        terminalReason: outcome.terminal ?? "completed",
        apiErrorStatus: outcome.apiStatus,
      }),
    );
  } finally {
    turn = null;
    setState("idle");
    pump();
  }
}

// ---------------------------------------------------------------------------
// Control requests
// ---------------------------------------------------------------------------

const NOOP_SUBTYPES = new Set([
  "set_max_thinking_tokens",
  "rename_session",
  "set_color",
  "get_context_usage",
  "get_session_cost",
  "list_models",
  "get_usage",
  "get_binary_version",
  "get_settings",
  "set_has_subscribers",
  "register_repo_root",
  "reload_output_styles",
]);

function handleControl(msg: P.StdinControlRequest): void {
  const id = msg.request_id;
  const req = msg.request;
  const answer = ext.handle(req);
  if (answer) {
    void answer.then(
      (response) => send(P.controlSuccess(id, response)),
      (e: unknown) => send(P.controlError(id, e instanceof Error ? e.message : String(e), e instanceof ExtRefusal ? e.code : undefined)),
    );
    return;
  }
  switch (req.subtype) {
    case "initialize":
      send(P.controlSuccess(id, P.initializeResponse([...pendingAsks.values()].map((a) => a.msg), stubVersion, readSeed().account)));
      return;
    case "interrupt": {
      // Without interrupt_receipt_v1 the field is unknown: ignored, and the answer is empty.
      const cancel = interruptReceipts && req.cancel_queued === true;
      const waiting = [...inbox, ...queue].filter((m) => m.ours);
      if (cancel) {
        // The cancelled ones never reached the transcript: a re-send of the same id must run.
        for (const m of waiting) seen.delete(m.uuid);
        inbox = inbox.filter((m) => !waiting.includes(m));
        queue = queue.filter((m) => !waiting.includes(m));
      }
      send(P.controlSuccess(id, interruptReceipts ? P.interruptResponse(cancel ? [] : waiting.map((m) => m.uuid), cancel ? waiting.map((m) => m.uuid) : null) : {}));
      turn?.abort.abort();
      return;
    }
    case "set_permission_mode": {
      const next = String(req.mode ?? "");
      if (!(P.PERMISSION_MODES as readonly string[]).includes(next)) {
        send(P.controlError(id, `Invalid permission mode: ${next}`));
        return;
      }
      setMode(next);
      send(P.controlSuccess(id));
      return;
    }
    case "set_model":
      model = typeof req.model === "string" && req.model !== "default" ? req.model : (process.env.CLAUDE_STUB_MODEL ?? P.STUB_MODEL);
      send(P.controlSuccess(id));
      return;
    case "background_tasks": {
      const target = typeof req.tool_use_id === "string" ? req.tool_use_id : undefined;
      const hits = target === undefined ? [...fgTasks.values()] : [fgTasks.get(target)].filter((l): l is LiveTask => l !== undefined);
      send(P.controlSuccess(id, { backgrounded: hits.length > 0 }));
      for (const h of hits) h.toBackground?.();
      return;
    }
    case "stop_task": {
      const taskId = String(req.task_id ?? "");
      const bg = bgTasks.get(taskId);
      const fg = [...fgTasks.values()].find((l) => l.task.task_id === taskId);
      if (!bg && !fg) {
        send(P.controlError(id, `No task found with ID: ${taskId}`));
        return;
      }
      send(P.controlSuccess(id));
      if (bg) {
        // The completion notification must never arrive for a stopped task.
        if (bg.timer) clearTimeout(bg.timer);
        bgTasks.delete(taskId);
        send(P.taskNotification(sctx(), { uuid: randomUUID(), task: bg.task, toolUseId: bg.toolUseId, summary: `Background command "${bg.task.description}" was stopped`, outputFile: outputFileOf(bg.task), status: "stopped" }));
        emitBgChanged();
      } else fg?.stop?.();
      return;
    }
    case "cancel_async_message": {
      const target = String(req.message_uuid ?? "");
      const hit = queue.find((m) => m.uuid === target) ?? inbox.find((m) => m.uuid === target);
      if (hit) {
        queue = queue.filter((m) => m !== hit);
        inbox = inbox.filter((m) => m !== hit);
        seen.delete(target);
      }
      send(P.controlSuccess(id, { cancelled: hit !== undefined }));
      return;
    }
    default:
      if (NOOP_SUBTYPES.has(String(req.subtype))) send(P.controlSuccess(id));
      else send(P.controlError(id, `Unsupported control request subtype: ${String(req.subtype)}`, "unsupported_request"));
  }
}

// ---------------------------------------------------------------------------
// stdin
// ---------------------------------------------------------------------------

/** Lines read while the start gate is shut, in order; handled the moment the gate file exists. */
let gated: string[] | null = startGateFile !== "" && !existsSync(startGateFile) ? [] : null;
function openGateWhenFileExists(): void {
  if (gated === null) return;
  if (!existsSync(startGateFile)) {
    setTimeout(openGateWhenFileExists, 20);
    return;
  }
  const held = gated;
  gated = null;
  for (const l of held) handleLine(l);
}
if (gated !== null) openGateWhenFileExists();

function onLine(line: string): void {
  log({ dir: "in", line });
  if (gated !== null) {
    gated.push(line);
    return;
  }
  handleLine(line);
}

function handleLine(line: string): void {
  let msg: P.StdinMessage;
  try {
    msg = JSON.parse(line) as P.StdinMessage;
  } catch {
    process.stderr.write("claude stub: ignoring a line that is not JSON\n");
    return;
  }
  switch (msg.type) {
    case "user":
      handleUser(msg as P.StdinUserMessage);
      return;
    case "control_request":
      handleControl(msg as P.StdinControlRequest);
      return;
    case "control_response":
      handleControlResponse(msg as P.StdinControlResponse);
      return;
    case "control_cancel_request": {
      const ask = pendingAsks.get((msg as P.StdinControlCancel).request_id);
      if (ask) {
        pendingAsks.delete((msg as P.StdinControlCancel).request_id);
        ask.resolve({ behavior: "deny", message: "cancelled" });
      }
      return;
    }
    default:
      return; // keep_alive and anything newer
  }
}

ext.start(persist);

let buf = "";
process.stdin.on("data", (chunk: Buffer) => {
  buf += chunk.toString("utf8");
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim()) onLine(line);
  }
});

// F31: the parent closing stdin ends the stub: unread and queued messages are dropped, the running command ends.
process.stdin.on("end", () => {
  if (buf.trim()) onLine(buf);
  buf = "";
  closing = true;
  for (const timer of bgTimers) clearTimeout(timer);
  bgTimers = [];
  // F13: closing with no interrupt drops what was never run and ends the running command.
  inbox = [];
  queue = [];
  turn?.abort.abort();
  pump();
});

const termDelayMs = Number(process.env.CLAUDE_STUB_TERM_DELAY_MS ?? 0);
process.on("SIGTERM", () => {
  if (termDelayMs > 0) setTimeout(() => exitNow(143, "SIGTERM"), termDelayMs);
  else exitNow(143, "SIGTERM");
});
process.on("SIGINT", () => exitNow(130, "SIGINT"));
process.on("SIGHUP", () => exitNow(129, "SIGHUP"));
