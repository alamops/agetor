/**
 * Claude Code's session JSONL, read as data: the typed shape of one line, the
 * predicates that classify a line (end of turn, local command, task
 * notification, interrupt, continuation content) and the mapper that turns a
 * line into stream chunks. Everything here is a pure function of the line (no
 * I/O, no session state, no tmux), so the tmux driver and the SDK driver read
 * a transcript the same way.
 */

import { PERMISSION_MODE_STATUS_PREFIX } from "../shared/types.ts";
import { imageSourceMetaPath } from "../shared/attachments.ts";
import { sanitizeToolResultAttachments } from "../shared/sent-files.ts";
import { compactionStatusLine, isCompactionNotice } from "../shared/compaction.ts";
import type { ChunkHandler } from "./agent-types.ts";

interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
  source?: { type?: string; media_type?: string; data?: string; url?: string };
}

interface AssistantMessage {
  /** Per-assistant-message id claude stamps so a turn split across multiple
   *  JSONL lines (text → tool_use → text … all with the same `message.id`)
   *  can be coalesced. `isEndTurnContinuation` matches against this to
   *  defer firing a staged end_turn while same-message lines are still
   *  arriving. */
  id?: string;
  content?: ContentBlock[];
  stop_reason?: string;
}

interface UserMessage {
  /** Either the user's literal text (interactive turn) or an array of
   *  content blocks (tool_result blocks live here in claude's JSONL). */
  content?: string | ContentBlock[];
}

/**
 * Translate one JSONL line into zero or more typed chunk callbacks, and
 * signal whether the line ended the current turn. Pure — no IO. Tested
 * directly.
 *
 * Top-level event types (claude code JSONL):
 *   user                          — user prompt or tool_result wrapper
 *   assistant                     — claude response (content blocks below)
 *   system                        — initial session context (permission mode)
 *   permission-mode               — per-session permission-mode change
 *   summary                       — compaction checkpoint (older turns rolled up)
 *   result                        — session completion (-p mode marker)
 *   attachment                    — hook output appended to context (e.g. SessionStart)
 *   last-prompt / ai-title /
 *     file-history-snapshot /
 *     agent-name                  — claude's own bookkeeping (silent)
 *
 * Assistant content-block types we recognise:
 *   text                  → `assistant` (markdown)
 *   thinking              → `thinking`
 *   redacted_thinking     → `thinking` (placeholder)
 *   tool_use              → `tool_use`  (data = { id, name, input })
 *   server_tool_use       → `tool_use`  (server-side tool, same shape)
 *   web_search_tool_result→ `tool_result` (rare; rendered like a tool result)
 *   image                 → `assistant` (placeholder text — UI doesn't inline)
 *
 * User content-block types we recognise:
 *   tool_result           → `tool_result` (data = { toolUseId, content, isError,
 *                           attachments? }). `attachments` comes from the
 *                           line's top-level `toolUseResult.attachments`
 *                           (present for some tools, e.g. SendUserFile —
 *                           absent, or a bare string, on error), sanitized
 *                           down to `{ path, size, isImage, mediaType }` and
 *                           included only when non-empty.
 *   image                 → silent (not currently surfaced)
 *   text                  → silent (echoed via send-input status)
 *
 * Unknown event / block types are silently ignored — when claude code adds
 * a new kind we keep working; the user just doesn't see the new variant
 * until we add a renderer for it.
 */
export interface ParsedJsonlEvent {
  /** ISO-8601 write time claude stamps on every line — forwarded (as epoch ms)
   *  to the background-task-notification handler so claude-subagents can
   *  derive the same time-bucketed dedup key for a Monitor event that its
   *  own restart-safe scan of this line derives; without it the live and
   *  scan paths would persist the same event under two keys. */
  timestamp?: string;
  type?: string;
  /** Claude 2.1.x system events carry a `subtype` discriminator — observed
   *  values: `turn_duration` (durationMs + messageCount, emitted right after
   *  an assistant end_turn) and `away_summary` (recap text claude generated
   *  for resumption), plus `compact_boundary` (carries `compactMetadata`)
   *  and `informational` (a `level`-tagged on-screen notice in `content`,
   *  e.g. "Compacted while idle, before the prompt cache expired") from
   *  context compaction. Older events leave this null. */
  subtype?: string;
  uuid?: string;
  message?: AssistantMessage & UserMessage;
  /** The active permission mode. Carried on the dedicated `system`/
   *  `permission-mode` marker lines (emitted at the start of every turn, and
   *  on every actual change) AND, as a fallback signal, on every `type:
   *  "user"` line — see `mapParsedEventToChunks`'s `case "user"` and
   *  `dispatchLine`'s SessionState mirror, both of which read this field. */
  permissionMode?: string;
  summary?: string;
  /** Origin tag claude stamps on *synthetic* `user` entries — messages it
   *  injects on the user's behalf rather than the human typing them. Genuine
   *  human prompts carry no `origin` at all, so this is effectively a marker
   *  for "not a real turn." The only kind observed so far is
   *  `task-notification` (background `run_in_background` Bash completions);
   *  if claude adds more synthetic kinds, extend the filter below. */
  origin?: { kind?: string };
  /** Claude sets this on `user` entries it injects itself (slash-command
   *  caveats, skill base-dir injections, "tool call was malformed" retries,
   *  Stop-hook notices, …) rather than the human typing them. Genuine human
   *  prompts and tool_result envelopes are `isMeta:null`, so this is a reliable
   *  "not a real turn" marker. We demote any isMeta entry to a status
   *  breadcrumb. `origin.kind` (above) is a narrower, nicer-summarized subset. */
  isMeta?: boolean;
  /** Claude 2.1.x context compaction (idle, mid-turn auto, manual `/compact`)
   *  writes its summary of the dropped history as a `user` line carrying
   *  `isCompactSummary: true` (and, observed on 2.1.296, also
   *  `isVisibleInTranscriptOnly: true`), with `isMeta` unset — so the
   *  `isMeta` filter never catches it. Mapped to the `compaction_summary`
   *  stream instead of a `user` chunk, and never continuation content (see
   *  `isContinuationContentEvent`). */
  isCompactSummary?: boolean;
  /** Claude's "render in the transcript, but not a turn" marker on a `user`
   *  line. Seen paired with `isCompactSummary`; on its own the shape is
   *  unknown, so such a line keeps rendering as a `user` chunk but never
   *  adopts a continuation run. */
  isVisibleInTranscriptOnly?: boolean;
  /** `system{subtype:"compact_boundary"}` metadata — `trigger` (`"auto"` /
   *  `"manual"`), `preTokens`, `postTokens`, `durationMs`, … — read only for
   *  the `context compacted · 450k → 8.6k tokens` status line
   *  (`compactionStatusLine`, `src/shared/compaction.ts`). Typed loosely:
   *  it is Claude's own shape and every field is validated at use. */
  compactMetadata?: { trigger?: unknown; preTokens?: unknown; postTokens?: unknown };
  /** Claude 2.1.x `queue-operation` events carry `operation` (`enqueue` /
   *  `remove`) and, on enqueue, a string `content` payload. This is where
   *  background task-notifications now arrive — older versions delivered
   *  them as synthetic `user` entries with `origin.kind: "task-notification"`. */
  operation?: string;
  content?: string;
  /** `system{subtype:"turn_duration"}` carries the turn's wall-clock duration
   *  in milliseconds — surfaced as a status breadcrumb so the user sees how
   *  long the turn took. */
  durationMs?: number;
  /** Claude code stamps `isApiErrorMessage: true` (with `model: "<synthetic>"`
   *  and `stop_reason: "stop_sequence"`) on assistant lines it synthesises to
   *  surface an Anthropic API failure to the user (e.g. 529 Overloaded, 400
   *  validation errors). The text block carries the user-facing error string.
   *  These never get a real `end_turn`, so without special-casing them the
   *  run would sit in `running` forever. */
  isApiErrorMessage?: boolean;
  /** HTTP status of the underlying API failure (paired with isApiErrorMessage). */
  apiErrorStatus?: number;
  /** Top-level field claude stamps on a `user` line alongside a `tool_result`
   *  content block — richer, tool-specific structured detail than the
   *  `content` string carries. For `SendUserFile` it's an object
   *  `{ caption, display, attachments: [{ path, size, isImage, media_type,
   *  pathValidated, file_uuid }] }` on success, and a bare error STRING on
   *  failure — other tools' shapes vary. Only `attachments` (sanitized via
   *  `sanitizeToolResultAttachments`) is forwarded today; see the `case
   *  "user"` tool_result branch. */
  toolUseResult?: unknown;
}

/** Status-chunk prefix the orchestrator looks for to flip a claude task into
 *  the `blocked` column when the agent hit an API error mid-turn. The colon +
 *  space act as a separator so a future status starting with the word "api"
 *  can't accidentally match. Centralised so the producer (claude-tmux) and
 *  consumer (orchestrator) can't drift. */
export const CLAUDE_API_ERROR_STATUS_PREFIX = "api error: ";

/** Human-readable detail appended after `CLAUDE_API_ERROR_STATUS_PREFIX`.
 *  Single source of truth for both the mapper's own emit site (main-stream
 *  api errors, below) and `claude-subagents.ts`'s tailer peek (subagent api
 *  errors) — factored out so the two can't drift in wording, and so
 *  detection never has to string-match this rendered text (see
 *  `signalSubagentApiError` / the subagent tailer's peek, which key off the
 *  raw `isApiErrorMessage`/`apiErrorStatus` JSONL fields instead). */
export function formatApiErrorDetail(status: number | undefined): string {
  return typeof status === "number"
    ? `HTTP ${status} — turn aborted; blocked for manual retry`
    : "turn aborted; blocked for manual retry";
}

/** Status-chunk prefix for the "claude's TUI rejected the message as an
 *  unknown slash command" sentinel — mirrors `CLAUDE_API_ERROR_STATUS_PREFIX`
 *  exactly (producer here, consumer in orchestrator.ts's `makeChunkHandler`).
 *  See `signalUnknownCommand` for the emit site and `matchUnknownCommand` /
 *  `slashTokenOf` for detection. */
export const CLAUDE_UNKNOWN_COMMAND_STATUS_PREFIX = "unknown command: ";

/**
 * True for an assistant JSONL line that claims to end a turn. Used by
 * `dispatchLine` to decide whether to stage a pending end_turn. The claim
 * may be spurious — claude stamps `stop_reason: "end_turn"` on *every* split
 * line of a response (thinking, text, tool_use) even when the message is
 * still mid-flight calling tools. `isEndTurnContinuation` in `dispatchLine`
 * cancels the staged pending when the next line proves the turn isn't over.
 */
export function isEndOfTurnEvent(evt: ParsedJsonlEvent): boolean {
  if (evt.type !== "assistant") return false;
  // API-error messages never carry stop_reason: "end_turn" (they're
  // synthetic — claude stamps stop_reason: "stop_sequence"), but they
  // terminate the turn just as definitively from the orchestrator's
  // perspective. Treat them as turn-ends here so the reattach replay path
  // also stages them; the live path is covered by mapParsedEventToChunks
  // returning endOfTurn:true on the same predicate.
  return evt.message?.stop_reason === "end_turn" || evt.isApiErrorMessage === true;
}

/**
 * True for a JSONL line that is a local slash command's OWN terminal
 * output — `<local-command-stdout>…</local-command-stdout>` — the only
 * signal a `/model`/`/effort` turn ever produces. Claude never follows one
 * with an `assistant`/`stop_reason:"end_turn"` line (verified: claude
 * 2.1.245 spike, 0 end_turn lines across three captured transcripts of
 * `/model <id>`, bare `/model`, and `/effort <id>`). Used by `dispatchLine`
 * to stage a settle for the turn — see that call site for the `TurnSlot.
 * slashCommand` gate that keeps this from firing on the wrong turn.
 *
 * Two shapes, matching the two JSONL forms claude 2.1.245 emits for a local
 * command:
 *
 *   1. `type:"user"`, `isMeta` NOT `true`, string `message.content` whose
 *      TRIMMED text starts with `<local-command-stdout>` — the common case
 *      (every command after the session's first).
 *   2. `type:"system"`, `subtype:"local_command"`, string top-level
 *      `content` CONTAINING `<local-command-stdout>` — the first-command-
 *      in-a-fresh-session variant, where claude hasn't yet switched to the
 *      `user`-wrapped shape and instead emits a flat envelope with no
 *      `message` wrapper.
 *
 * False for: the `isMeta:true` `<local-command-caveat>` breadcrumb claude
 * injects just before running the command (a note, not the result — see
 * `mapParsedEventToChunks`'s isMeta branch, which silences it entirely); the
 * `<command-name>…</command-name>` line the command itself lands on; any
 * `tool_result` array; and every `assistant` line.
 */
export function isLocalCommandStdoutEvent(evt: ParsedJsonlEvent): boolean {
  if (evt.type === "user" && evt.isMeta !== true) {
    const content = evt.message?.content;
    return typeof content === "string" && content.trimStart().startsWith("<local-command-stdout>");
  }
  if (evt.type === "system" && evt.subtype === "local_command") {
    return typeof evt.content === "string" && evt.content.includes("<local-command-stdout>");
  }
  return false;
}

/**
 * Extract the raw inner text of a `<local-command-stdout>…</local-command-
 * stdout>` line — ANSI bold/color escapes left as-is (the orchestrator's
 * `parseClaudeLocalSetting`, docs/plans/model-effort-local-command-turns.md
 * §10, is the one that strips them, not this driver). Same two shapes
 * `isLocalCommandStdoutEvent` recognises. Returns "" when `evt` doesn't
 * actually carry the tag — this is only ever called after
 * `isLocalCommandStdoutEvent(evt)` has already confirmed it does, so "" is
 * unreachable in practice, but the function stays total rather than
 * assuming the two shape-checks can never drift apart.
 */
export function extractLocalCommandStdout(evt: ParsedJsonlEvent): string {
  let content: unknown;
  if (evt.type === "user" && evt.isMeta !== true) {
    content = evt.message?.content;
  } else if (evt.type === "system" && evt.subtype === "local_command") {
    content = evt.content;
  } else {
    return "";
  }
  if (typeof content !== "string") return "";
  return /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(content)?.[1] ?? "";
}

/**
 * Extract BOTH the command token (e.g. `"/effort"`) AND its raw
 * `<command-args>…</command-args>` payload from a JSONL line carrying
 * `<command-name>/effort</command-name>\n<command-message>effort</command-
 * message>\n<command-args>high</command-args>` — `args` is `""` when the
 * `<command-args>` tag itself is empty (a bare `/model` with no argument),
 * or when the line carries no `<command-args>` tag at all. Returns `null`
 * when `evt` isn't one of the two shapes claude uses to land a local
 * command's name. Claude ALWAYS writes this line immediately before that
 * command's own `<local-command-stdout>` line (verified: claude 2.1.245
 * spike, both the `user`-wrapped and fresh-session
 * `system`/`subtype:"local_command"` shapes) — this is what lets
 * `dispatchLine` confirm a stdout line actually belongs to the head slot's
 * own command rather than a foreign one (see `SessionState.
 * lastLocalCommandName` / `lastLocalCommandArgs` and this function's call
 * site), and what feeds `args` into `LocalSettingInfo` for the
 * local-setting-sync seam.
 *
 * Same two shapes `isLocalCommandStdoutEvent` recognises:
 *
 *   1. `type:"user"`, `isMeta` NOT `true`, string `message.content` whose
 *      TRIMMED text starts with `<command-name>`.
 *   2. `type:"system"`, `subtype:"local_command"`, string top-level
 *      `content` whose TRIMMED text starts with `<command-name>`.
 *
 * Null for: the stdout line itself, the `isMeta:true` caveat, every
 * `assistant` line, and any other shape.
 */
export function parseLocalCommandLine(evt: ParsedJsonlEvent): { name: string; args: string } | null {
  let content: unknown;
  if (evt.type === "user" && evt.isMeta !== true) {
    content = evt.message?.content;
  } else if (evt.type === "system" && evt.subtype === "local_command") {
    content = evt.content;
  } else {
    return null;
  }
  if (typeof content !== "string") return null;
  const trimmed = content.trimStart();
  const name = /^<command-name>([^<]*)<\/command-name>/.exec(trimmed)?.[1];
  if (name === undefined) return null;
  const args = /<command-args>([^<]*)<\/command-args>/.exec(trimmed)?.[1] ?? "";
  return { name, args };
}

/** Test-only convenience wrapper over `parseLocalCommandLine` — no runtime
 *  call site needs just the token without the args (`dispatchLine` calls
 *  `parseLocalCommandLine` directly since it needs `args` too, for
 *  `lastLocalCommandArgs` / `LocalSettingInfo`). Kept around, and exposed via
 *  `__forTest`, purely so existing tests that only care about the token can
 *  assert against it without also matching on args. */
export function localCommandNameOf(evt: ParsedJsonlEvent): string | null {
  return parseLocalCommandLine(evt)?.name ?? null;
}

/**
 * True when `next` proves that a staged end_turn was spurious — i.e. the
 * turn is still in progress. Two cases:
 *
 * 1. Another split line of the *same* API-response message — claude stamped
 *    `end_turn` on every block of the response, not just the last one.
 *    Detected by matching `message.id` on both the staged and new lines.
 *
 * 2. A `user` line carrying `tool_result` blocks — the staged end_turn line
 *    contained a tool_use, and this is the result coming back. The turn
 *    cannot be over if a tool call is still being serviced.
 */
export function isEndTurnContinuation(
  next: ParsedJsonlEvent,
  stagedMessageId: string | null,
): boolean {
  if (next.type === "assistant"
      && stagedMessageId !== null
      && next.message?.id === stagedMessageId) return true;
  if (next.type === "user") {
    const content = next.message?.content;
    if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) return true;
  }
  return false;
}

/**
 * Extract the raw `<task-notification>…</task-notification>` XML payload from
 * `evt`, or `null` when `evt` isn't one of the two shapes claude uses to
 * report a background command/agent's completion. Mirrors the detection in
 * `mapParsedEventToChunks`'s `user` and `queue-operation` cases exactly, so
 * the settle signal (`fireBackgroundTaskSettled`) and the status breadcrumb
 * the user sees always agree on what counts as a notification. A third shape
 * (`type: "attachment"`, `attachment.commandMode: "task-notification"`) has
 * been observed carrying the same payload as a `queue-operation`/`user`
 * companion line for the same event — deliberately not handled here since
 * the other two already fire the settle signal for it and a duplicate would
 * just be a harmless extra (idempotent) call.
 */
export function taskNotificationContent(evt: ParsedJsonlEvent): string | null {
  if (evt.type === "user" && evt.origin?.kind === "task-notification") {
    const content = evt.message?.content;
    return typeof content === "string" ? content : null;
  }
  if (evt.type === "queue-operation" && evt.operation === "enqueue" && typeof evt.content === "string") {
    // Only a notification is a notification. In an SDK session EVERY message we send is recorded as an `enqueue` line
    // (uuid null, plain text), so a bare "string content" test took our own follow-up for a finished background task
    // and opened a phantom continuation run after a reopen (T33 F-B). A genuine payload starts with its tag.
    return TASK_NOTIFICATION_OPEN.test(evt.content) ? evt.content : null;
  }
  return null;
}

/** The opening of every task-notification payload claude writes. */
const TASK_NOTIFICATION_OPEN = /^\s*<task-notification[\s>]/;

/**
 * Pull the `<task-id>` out of a task-notification payload. This id is
 * identical to the finishing subagent's on-disk id — claude-subagents.ts
 * tails `<sessionId>/subagents/agent-<agentId>.jsonl`, and empirically (see
 * real transcripts under `~/.claude/projects/`) `<task-id>` in the
 * notification and `<agentId>` in that filename are the same token for a
 * background AGENT (Task-tool) completion. For a background *shell command*
 * notification there's no matching subagent row; for a Monitor the id names
 * a task that's still alive — a Monitor reuses this exact tag on every
 * ordinary event, not just its terminal one, so naming the id is no longer
 * proof of completion by itself. `setBackgroundTaskSettledHandler`'s callee
 * (`claude-subagents.ts`'s `handleBackgroundTaskNotification`) is expected
 * to no-op on an id it doesn't recognise, and to consult the raw body (the
 * hook's third argument) to tell a Monitor's event apart from its terminal
 * receipt. Returns `null` when no `<task-id>` tag is present so callers
 * degrade gracefully.
 */
export function extractTaskNotificationAgentId(content: string): string | null {
  const m = /<task-id>([^<]+)<\/task-id>/.exec(content);
  return m ? m[1]!.trim() : null;
}

/**
 * Deterministic stand-in uuid for a JSONL line that carries `uuid: null` —
 * today this is only `queue-operation` notification lines (claude 2.1.x's
 * PRIMARY shape for reporting a background command/agent's completion; see
 * `taskNotificationContent`'s doc comment). A falsy real uuid never satisfies
 * `dispatchLine`'s `uuid && state.seenLineUuids.has(uuid)` replay guard (nor
 * `maybeAdoptContinuation`'s copy of it), so without a synthetic key a
 * reattach replay (boot re-reads the JSONL from offset 0) looks exactly like
 * a brand-new line: `maybeAdoptContinuation` re-adopts a phantom continuation
 * run, and the status breadcrumb double-persists into `run_events` (its
 * `uuid: undefined` third `onChunk` arg defeats both the in-memory dedup and
 * the DB's `(run_id, line_uuid)` partial unique index).
 *
 * Hashing `content` (the notification's own XML payload, which is stable
 * across re-reads of the same physical line) gives every caller — the
 * seenLineUuids dedup check, `maybeAdoptContinuation`'s replay guard, and the
 * breadcrumb chunk's persisted `line_uuid` — the identical key for the
 * identical line, including across process restarts. MUST stay a pure
 * function of `content` — no `Date.now()`/`Math.random()` — or reattach's
 * offset-0 replay would mint a different key than the first pass and the
 * whole point of this helper falls apart.
 *
 * Hand-rolled FNV-1a (32-bit) rather than `Bun.hash` — FNV-1a's algorithm is
 * a tiny, permanently-fixed public spec, so a synthetic uuid computed by one
 * agetor version matches one computed by the next; `Bun.hash`'s algorithm
 * carries no such stability guarantee across Bun releases. Prefixed for
 * greppability in `run_events.line_uuid`.
 */
export function syntheticNotificationUuid(content: string): string {
  let hash = 0x811c9dc5; // FNV-1a 32-bit offset basis
  for (let i = 0; i < content.length; i++) {
    hash ^= content.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193); // FNV-1a 32-bit prime
  }
  return `qnotif:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * True when `evt`, once mapped, would emit genuine conversational content —
 * a `user` / `assistant` / `thinking` / `tool_use` / `tool_result` chunk —
 * rather than a bare status/heartbeat breadcrumb. One of two adoption
 * triggers `maybeAdoptContinuation` checks (the other is
 * `taskNotificationContent`, handled separately since a task-notification is
 * itself eligible to adopt — just with a watchdog attached, since it's only
 * proof claude noticed the background work, not proof it will keep
 * talking). A plain status-only line that is NEITHER of those two shapes (a
 * mode banner, a turn-duration footer, an unrelated `isMeta` breadcrumb)
 * must NOT open a new run on its own.
 *
 * **Local-command twins are never continuation content** (smoke evidence,
 * claude 2.1.246): flipping the effort dropdown on an IDLE task makes the
 * orchestrator mirror `/effort max` through `sendSlashCommand`, which pushes
 * NO turn slot — so claude's two JSONL twins for it (`<command-name>/effort…`
 * and `<local-command-stdout>…`) arrive on a session with an empty
 * `turnQueue` and, under the old "any non-meta `user` line is content" rule,
 * were adopted as an `origin: "continuation"` run. Nothing can ever settle
 * such a run: the local-command settle in `dispatchLine` requires a head slot
 * whose OWN prompt named the same command (`TurnSlot.slashCommand`), and the
 * adopted slot's `slashCommand` is `null` by construction. The observed run
 * sat `running` for 6 minutes with claude parked at a bare `❯`.
 *
 * A `/model`/`/effort` twin is claude ANSWERING a local command, not claude
 * continuing work — so both shapes are excluded here and route instead to
 * `state.lastChunk` (the previous run's handler), where they render as the
 * command / command-output bubbles `src/shared/user-message.ts` already knows
 * how to draw. The `isMeta` `<local-command-caveat>` breadcrumb is already
 * excluded by the `isMeta` check just above.
 *
 * **Compaction-summary lines are never continuation content either** (prod
 * evidence, claude 2.1.296): ~54 min after the last turn, claude compacts an
 * idle session and writes its summary of the dropped history as a `user`
 * line carrying `isCompactSummary: true` + `isVisibleInTranscriptOnly: true`
 * with `isMeta` unset. Under the old rule that line opened a phantom
 * `origin: "continuation"` run on an idle session — nothing ever settled it
 * (claude was idle; no `end_turn` was coming) and the task sat `running`
 * for hours. It is claude rewriting its own context, not claude continuing
 * work, so a `user` line with EITHER flag is excluded here (a line with only
 * `isVisibleInTranscriptOnly` is of unknown shape — excluded from adoption,
 * otherwise rendered as before). The summary routes to `state.lastChunk`
 * (or the in-flight turn, for a mid-turn auto-compaction) and renders on
 * the `compaction_summary` stream — see `mapParsedEventToChunks`.
 */
export function isContinuationContentEvent(evt: ParsedJsonlEvent): boolean {
  if (evt.type === "assistant") return true;
  if (evt.type === "user") {
    // Same filter mapParsedEventToChunks applies before emitting a `user`
    // chunk — synthetic entries claude injects itself never count as new
    // content on their own.
    if (evt.origin?.kind === "task-notification") return false;
    if (evt.isMeta === true) return false;
    // Compaction summary (and its transcript-only marker) — see this
    // function's doc.
    if (evt.isCompactSummary === true || evt.isVisibleInTranscriptOnly === true) return false;
    // The two local-command twins — see this function's doc.
    if (parseLocalCommandLine(evt) !== null) return false;
    if (isLocalCommandStdoutEvent(evt)) return false;
    return true;
  }
  return false;
}

/** True when a `user` line carries content a person typed — a non-empty
 *  string, or a `text` block / `image` block — rather than only claude's own
 *  plumbing (`tool_result` blocks, or the `[Request interrupted by user]`
 *  marker text claude writes after Esc/Ctrl+C). Decides the continuation
 *  trigger wording (`maybeAdoptContinuation`): only human content reads as
 *  "turn started from the terminal". */
export function userLineHasHumanContent(evt: ParsedJsonlEvent): boolean {
  const content = evt.message?.content as unknown;
  const isHumanText = (t: unknown): boolean =>
    typeof t === "string" && t.trim() !== "" && !USER_INTERRUPT_RE.test(t);
  if (typeof content === "string") return isHumanText(content);
  if (!Array.isArray(content)) return false;
  return content.some((b) => {
    if (!b || typeof b !== "object") return false;
    const block = b as { type?: unknown; text?: unknown };
    if (block.type === "image") return true;
    return block.type === "text" && isHumanText(block.text);
  });
}

/** A user message whose tool_result is claude's interrupt/cancel marker (Esc on
 *  a modal, Ctrl+C). `dispatchLine` force-resolves the run on these — see the
 *  force-end at the bottom of `dispatchLine`. */
export function isInterruptUserEvent(evt: ParsedJsonlEvent): boolean {
  return evt.type === "user"
    && Array.isArray(evt.message?.content)
    && isUserInterruptResult(evt.message!.content as ContentBlock[]);
}

/** claude's canonical user-interrupt / tool-rejection text, written as the
 *  tool_result when the user cancels an in-flight tool (Esc on a modal, Ctrl+C).
 *  Matched loosely so minor wording changes across versions still register. */
const USER_INTERRUPT_RE =
  /doesn't want to proceed with this tool use|Request interrupted by user|tool use was rejected/i;

/** Plain text of a tool_result block's `content` — a string, or an array of
 *  text blocks (claude uses both shapes). */
function toolResultText(content: unknown): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((x) => (x && typeof x === "object" && (x as { type?: string }).type === "text"
            ? (x as { text?: string }).text ?? ""
            : ""))
          .join("")
      : "";
}

/** True when any tool_result block in this user message is the user-interrupt
 *  marker rather than a real tool result — see `isEndTurnContinuation`. */
function isUserInterruptResult(content: ContentBlock[]): boolean {
  return content.some((b) => b?.type === "tool_result" && USER_INTERRUPT_RE.test(toolResultText(b.content)));
}

/** Human-friendly millisecond formatter for `turn_duration` breadcrumbs.
 *  Mirrors how the rest of the run panel writes durations (seconds for
 *  short turns; minutes+seconds beyond a minute). Kept inline rather than
 *  pulled from a shared util because this is the only consumer and the
 *  rules are trivial. */
function formatTurnDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  // Round to whole seconds first, then branch — otherwise 59_999ms
  // rounds-to-print as "60s" instead of rolling over to "1m".
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds - m * 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

/**
 * @param includeUuidForApiError See `mapParsedEventToChunks`'s param of the
 * same name. Defaults `false` (unchanged behavior for every existing
 * caller/test that doesn't pass it). `claude-subagents.ts`'s tailer — the
 * ONLY external caller of this raw-line entry point (`dispatchLine`, the
 * main stream, parses up front and calls `mapParsedEventToChunks` directly)
 * — passes `true`.
 * @param lastPermissionMode See `mapParsedEventToChunks`'s param of the same
 * name. Threaded straight through so the subagent tailer gets the same
 * emit-on-change suppression as the main stream.
 */
export function mapJsonlEventToChunks(
  line: string,
  onChunk: ChunkHandler,
  includeUuidForApiError = false,
  lastPermissionMode?: string | null,
): { endOfTurn: boolean; lineUuid?: string } {
  let evt: ParsedJsonlEvent;
  try {
    evt = JSON.parse(line);
  } catch (e) {
    onChunk("stderr", `jsonl parse error: ${(e as Error).message}`);
    return { endOfTurn: false };
  }
  return mapParsedEventToChunks(evt, onChunk, includeUuidForApiError, lastPermissionMode);
}

/** String-variant entry point delegates to this once the JSON has been
 *  parsed. `dispatchLine` parses up front (to peek the uuid for dedup) and
 *  calls this directly — saves a second JSON.parse per JSONL line.
 *
 * @param includeUuidForApiError Whether the `isApiErrorMessage` sentinel
 * `status` chunk should carry the line's own uuid as its `line_uuid` dedup
 * key. `dispatchLine`'s direct call (main stream) never passes this, so it
 * defaults `false`: a main-stream api-error line's assistant TEXT block is
 * emitted first with that SAME uuid, so reusing it here would collide on
 * the `(run_id, IFNULL(subagent_id,''), line_uuid)` partial unique index
 * and the status row would be silently dropped via INSERT OR IGNORE (see
 * the dedicated test in claude-tmux.test.ts). `mapJsonlEventToChunks`
 * passes `true` for its one real caller, the subagent tailer: a subagent's
 * own api-error line needs a durable `line_uuid` so reattach seeding
 * (`seenLineUuidsForSubagent`) reliably recognizes a replayed api-error
 * line even in the edge case where the line carries no text content block
 * (so no assistant chunk exists to carry the uuid instead) — without that,
 * a replayed error line on a boot reattach could re-fire
 * `signalSubagentApiError` against whatever run happens to be in flight at
 * that point. When a text block IS present (the common case), the
 * duplicate write is a harmless no-op — INSERT OR IGNORE silently keeps
 * the first (assistant) row, which already carries the same uuid.
 * @param lastPermissionMode The mode `SessionState.permissionMode` held
 * BEFORE this event (undefined = caller has no tracking — e.g. a test that
 * predates this param, or a one-off call site that doesn't care — always
 * emit, matching pre-existing behavior). Claude journals a mode-bearing
 * event at every turn start, not just on an actual mode change, so without
 * this the `system`/`permission-mode` case below would emit an identical
 * `permission-mode: <mode>` status chip after every single turn. Passing
 * the previous value lets that case suppress the chunk when nothing
 * actually changed.
 */
export function mapParsedEventToChunks(
  evt: ParsedJsonlEvent,
  onChunk: ChunkHandler,
  includeUuidForApiError = false,
  lastPermissionMode?: string | null,
): { endOfTurn: boolean; lineUuid?: string } {
  // Claude stamps a uuid on every event line. Forward it as the third arg
  // to onChunk so the orchestrator can persist it as the run_events row's
  // dedup key — that's what makes a re-read of the JSONL on reattach (after
  // agetor restarts and finds the tmux session still alive) idempotent.
  const uuid = typeof evt.uuid === "string" ? evt.uuid : undefined;

  switch (evt.type) {
    case "user": {
      // Fallback mode-change signal: every `user` line also carries a
      // top-level `permissionMode` (not just the dedicated `system`/
      // `permission-mode` marker lines above) — this catches a mode change
      // for a caller that only sees `user` lines, or as a backstop if a
      // marker line is ever missed. Same emit-on-change dedup via
      // `lastPermissionMode`, so a marker line and a `user` line reporting
      // the same value in the same turn don't double-emit.
      //
      // Uses a DERIVED uuid, not the raw line `uuid`, as the dedup key: this
      // same line almost always ALSO emits a `user`/`tool_result`/status
      // chunk below with the raw uuid, and reusing it here would collide on
      // the `(run_id, IFNULL(subagent_id,''), line_uuid)` partial unique
      // index — the second insert would be silently dropped via INSERT OR
      // IGNORE (the exact hazard `includeUuidForApiError`'s doc above
      // explains for the api-error case). A stable per-line derivation keeps
      // reattach's offset-0 replay from re-emitting the same chip twice.
      if (evt.permissionMode && evt.permissionMode !== lastPermissionMode) {
        onChunk(
          "status",
          `${PERMISSION_MODE_STATUS_PREFIX}${evt.permissionMode}`,
          uuid ? `${uuid}:permission-mode` : undefined,
        );
      }
      const content = evt.message?.content;
      // Background-task completion notifications: claude re-injects the
      // `<task-notification>…</task-notification>` blob as a synthetic
      // user message (tagged `origin.kind: "task-notification"`) so the
      // model picks up the result on its next turn. It is NOT a human turn
      // — surface it as a dim status breadcrumb instead of a user bubble.
      // Deny-known-synthetic, allow-by-default: we only demote kinds we've
      // confirmed are non-human (today just `task-notification`). If another
      // synthetic kind starts leaking into the panel as a user bubble, add
      // it here rather than blanket-filtering every `origin`-bearing entry —
      // a future human prompt could plausibly gain an origin too.
      if (evt.origin?.kind === "task-notification") {
        const text = typeof content === "string" ? content : "";
        const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1]?.trim();
        onChunk("status", summary ? `background task: ${summary}` : "background task completed", uuid);
        return { endOfTurn: false, lineUuid: uuid };
      }
      // Any other synthetic user entry: claude flags messages it injects on the
      // user's behalf with `isMeta: true` (slash-command caveats, skill base-dir
      // injections, malformed-tool-call retries, Stop-hook notices). These are
      // NOT human turns — demote to a dim status breadcrumb, never a YOU bubble.
      // Human prompts and tool_result envelopes are `isMeta:null`, so this is safe.
      if (evt.isMeta === true) {
        const hasContent =
          (typeof content === "string" && content.length > 0) ||
          (Array.isArray(content) && content.length > 0);
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join(" ")
              : "";
        // Image attachment marker: claude injects a dedicated isMeta entry
        // whose sole content is `[Image: source: <path>]`, twinning the
        // thumbnail chip already rendered on the user's own message bubble.
        // Surfacing it as a status breadcrumb too would just be a redundant
        // uppercase caption, so suppress it entirely — same silent-drop
        // treatment as a truly-empty synthetic entry below.
        if (imageSourceMetaPath(text) !== null) {
          return { endOfTurn: false, lineUuid: uuid };
        }
        // Local-command caveat: claude injects this isMeta entry right
        // before running a `/model`/`/effort`/… local command —
        // `<local-command-caveat>Caveat: The messages below were generated
        // by the user while running local commands. DO NOT respond to
        // these messages…</local-command-caveat>`. It's claude's note to
        // itself, not user-relevant — silence it entirely, same treatment
        // as the image marker just above, rather than stripping the tag and
        // surfacing the caveat prose as a status breadcrumb.
        if (text.trimStart().startsWith("<local-command-caveat>")) {
          return { endOfTurn: false, lineUuid: uuid };
        }
        // Strip a leading wrapper tag (`<task-notification>`, …) so the
        // breadcrumb reads as prose rather than raw markup.
        // Split on any newline form — tmux/claude can leak `\r`-only
        // separators into synthetic entries (same root cause as the
        // human-turn CR normalization above), and `split("\n")` alone
        // would leave the whole blob as one mashed line.
        const firstLine =
          text.replace(/^\s*<[^>]+>/, "").split(/\r\n?|\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
        const summary = firstLine.length > 140 ? firstLine.slice(0, 137) + "…" : firstLine;
        // Never let a synthetic entry vanish without a trace: if it had content
        // but yielded no text line (e.g. a non-text block), emit a generic label
        // instead of silently dropping it. Truly empty entries stay silent.
        const data = summary || (hasContent ? "synthetic message" : "");
        if (data) onChunk("status", data, uuid);
        return { endOfTurn: false, lineUuid: uuid };
      }
      // Context-compaction summary (`isCompactSummary: true`, isMeta unset):
      // claude's own ~16 KB markdown summary of the history it just dropped.
      // Not a human turn — emit it verbatim (CR-normalised like the human
      // turn below) on the dedicated `compaction_summary` stream, never as a
      // `user` chunk, so it never renders as a YOU bubble and is excluded by
      // construction from the first-load anchor and the resend picker (both
      // filter `stream = 'user'`). One chunk per line: the text blocks of an
      // array-shaped content are joined, since a second chunk under the same
      // line uuid would collide on the run_events dedup index. A line that
      // only carries `isVisibleInTranscriptOnly` keeps today's rendering.
      if (evt.isCompactSummary === true) {
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content.filter((b) => b?.type === "text" && b.text).map((b) => b.text!).join("\n\n")
              : "";
        if (text) onChunk("compaction_summary", text.replace(/\r\n?/g, "\n"), uuid);
        return { endOfTurn: false, lineUuid: uuid };
      }
      // The human's interactive turn. We DO emit a "user" stream event
      // here — both for the run-panel rendering (so the bubble appears
      // alongside assistant text) and so a rebuild-from-JSONL contains
      // the user messages. Live `sendInput` ALSO emits "user" via the
      // orchestrator's onChunk, and `startTask` echoes the initial
      // prompt the same way; the run panel's dedup keys user events on
      // (runId, data) only (ignoring ts), so the live + JSONL paths
      // collapse into one bubble per message.
      //
      // Normalize CR-only / CRLF newlines to `\n` before emitting. tmux's
      // paste-buffer delivers our `\n`-separated prompt to claude's TUI as
      // `\r`, and claude transcribes those `\r` characters into the JSONL
      // verbatim. The live emit uses `\n`, so without this normalization
      // the live and JSONL `data` strings differ byte-for-byte and the
      // panel's dedup (keyed on `data.slice(0,200)`) misses → duplicate
      // bubble for every multi-line user message.
      if (typeof content === "string") {
        if (content) onChunk("user", content.replace(/\r\n?/g, "\n"), uuid);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "tool_result") {
            // A user-interrupt tool_result (you rejected a plan / Esc'd a
            // question / Ctrl+C) is claude's internal "STOP, the user rejected
            // this" text, which it marks `is_error: true`. From the user's POV
            // that's not an error — they chose it — and the verbose text is
            // noise. Show a short, neutral note instead of a red ERROR RESULT.
            const isInterrupt = USER_INTERRUPT_RE.test(toolResultText(block.content));
            const isError = (block.is_error ?? false)
              && !isInterrupt;
            // `toolUseResult` (top-level, sibling of `message`) carries
            // richer structured detail for some tools — e.g. SendUserFile's
            // `attachments[]` — but only as a plain object; on error claude
            // stamps a bare string there instead, and the interrupt rewrite
            // above has nothing to do with the real tool outcome, so neither
            // case has attachments worth forwarding. `sanitize…` returns
            // `null` for a missing/malformed array, and `JSON.stringify`
            // drops an `undefined`-valued key, so a null/empty result never
            // adds `attachments` to the emitted JSON — existing events (no
            // matching tool) stay byte-identical.
            const toolUseResult = evt.toolUseResult;
            const attachments = !isInterrupt
              && typeof toolUseResult === "object" && toolUseResult !== null && !Array.isArray(toolUseResult)
              ? sanitizeToolResultAttachments((toolUseResult as { attachments?: unknown }).attachments)
              : null;
            onChunk("tool_result", JSON.stringify({
              toolUseId: block.tool_use_id ?? "",
              content: isInterrupt ? "Declined — Claude is waiting for your direction." : block.content,
              isError,
              attachments: attachments && attachments.length > 0 ? attachments : undefined,
            }), uuid);
          } else if (block?.type === "text" && block.text) {
            onChunk("user", block.text.replace(/\r\n?/g, "\n"), uuid);
          }
          // Image / unknown blocks intentionally silent.
        }
      }
      return { endOfTurn: false, lineUuid: uuid };
    }

    case "assistant": {
      const msg = evt.message ?? {};
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        switch (block.type) {
          case "text":
            if (block.text) onChunk("assistant", block.text, uuid);
            break;
          case "thinking":
            if (block.thinking) onChunk("thinking", block.thinking, uuid);
            break;
          case "redacted_thinking":
            // Anthropic returns these when extended thinking was redacted
            // server-side — the content is opaque but the *fact* of it is
            // useful so the user knows reasoning happened.
            onChunk("thinking", "[redacted thinking]", uuid);
            break;
          case "tool_use":
          case "server_tool_use":
            onChunk("tool_use", JSON.stringify({
              id: block.id ?? "",
              name: block.name ?? "?",
              input: block.input ?? {},
              serverSide: block.type === "server_tool_use",
            }), uuid);
            break;
          case "web_search_tool_result":
            onChunk("tool_result", JSON.stringify({
              toolUseId: block.tool_use_id ?? "",
              content: block.content,
              isError: false,
            }), uuid);
            break;
          case "image":
            // Claude can return inline images in newer SDK builds; we
            // don't have a renderer for those yet, so log a placeholder
            // instead of dropping silently — the user can at least tell
            // *something* came back.
            onChunk("assistant", "[image]", uuid);
            break;
          default:
            // Forward-compat: unknown block types are left silent so we
            // don't spew noise when claude adds new variants. Add cases
            // here as we grow renderers.
            break;
        }
      }
      // Synthetic API-error message — claude code injects these when the
      // Anthropic API call fails (529 Overloaded, 400 validation, etc.).
      // The text block above already surfaced the user-facing error string;
      // emit a sentinel `status` chunk the orchestrator can pattern-match on
      // to flip the task into the `blocked` column, and signal endOfTurn so
      // the run row resolves instead of sitting in `running` forever.
      //
      // Emitted with `uuid: undefined` on the MAIN stream (the default here
      // — see `includeUuidForApiError`'s doc) on purpose: the assistant text
      // block above was just appended to run_events with that SAME uuid (a
      // typical api-error line has both), and the `(run_id,
      // IFNULL(subagent_id,''), line_uuid)` partial unique index would
      // silently drop this status row via INSERT OR IGNORE if we reused it
      // — verified against `claude-tmux.test.ts`'s
      // "synthetic isApiErrorMessage line" test, which asserts exactly this.
      // The NULL key path inserts unconditionally, so the breadcrumb still
      // shows up on panel reload, just under a different (non-deduped) row.
      if (evt.isApiErrorMessage === true) {
        const detail = formatApiErrorDetail(evt.apiErrorStatus);
        onChunk(
          "status",
          `${CLAUDE_API_ERROR_STATUS_PREFIX}${detail}`,
          includeUuidForApiError ? uuid : undefined,
        );
        return { endOfTurn: true, lineUuid: uuid };
      }
      // Signal a candidate turn-end. `dispatchLine` stages this and confirms
      // it's real only when the *next* line is not a same-message continuation
      // or a tool_result — see `isEndTurnContinuation`. The "turn complete"
      // banner is emitted there, not here, so it never fires for spurious
      // mid-flight splits (claude stamps end_turn on every content block of
      // a response, not just the last one).
      if (msg.stop_reason === "end_turn") {
        return { endOfTurn: true, lineUuid: uuid };
      }
      return { endOfTurn: false, lineUuid: uuid };
    }

    case "system":
    case "permission-mode":
      // Claude journals a mode-bearing event at the start of every turn, not
      // just when the mode actually changes — emit the chip only when it
      // differs from what the caller already knows, so identical
      // "permission-mode: auto" chips don't spam the stream after every turn.
      if (evt.permissionMode && evt.permissionMode !== lastPermissionMode) {
        onChunk("status", `${PERMISSION_MODE_STATUS_PREFIX}${evt.permissionMode}`, uuid);
      }
      // Local-command twin: the FIRST local command run in a fresh session
      // arrives as `type:"system", subtype:"local_command"` with a FLAT
      // top-level `content` (no `message` wrapper) — every later command in
      // the same session uses the `user`-shaped envelope the `case "user"`
      // branch above already renders. Render this flat variant as a `user`
      // chunk too (CR-normalised like the human-turn path — tmux can leak
      // `\r`-only line endings into these lines the same way it does for
      // real prompts) so the shared `src/shared/user-message.ts` parser
      // produces the identical command/command-output bubbles regardless of
      // which shape claude happened to use. See `isLocalCommandStdoutEvent`
      // for the matching settle-detection half of this.
      if (evt.type === "system" && evt.subtype === "local_command"
        && typeof evt.content === "string" && evt.content.length > 0) {
        onChunk("user", evt.content.replace(/\r\n?/g, "\n"), uuid);
      }
      // Independent `if` (not `else if`): a mode-bearing event and a
      // turn-duration event are conceptually unrelated fields on the same
      // envelope. Coupling them would mean a future claude build that
      // stamps `permissionMode` onto a `subtype:"turn_duration"` line
      // silently swaps the mode-change chip for the duration chip instead
      // of emitting both.
      if (evt.subtype === "turn_duration" && typeof evt.durationMs === "number") {
        // Emitted right after the assistant end_turn. The end_turn itself
        // already produced a "turn complete" status; this just adds the
        // duration so the user can see at a glance whether the turn was
        // quick or long. The `away_summary` subtype that sometimes follows
        // stays silent — it's claude's own resumption context, not
        // user-relevant.
        onChunk("status", `turn duration: ${formatTurnDuration(evt.durationMs)}`, uuid);
      }
      // Context compaction (idle, mid-turn auto, manual `/compact`): the
      // `compact_boundary` line becomes `context compacted · 450k → 8.6k
      // tokens` (`(manual)` for a user-run `/compact`; bare `context
      // compacted` without token counts) built from claude's own
      // `compactMetadata`. Independent `if`s, same convention as
      // `turn_duration` above. These ride the ordinary dispatch path: no
      // turn slot, no column change, no watchdog.
      if (evt.subtype === "compact_boundary") {
        onChunk("status", compactionStatusLine(evt.compactMetadata ?? {}), uuid);
      }
      // The compaction `informational` notice ("Compacted while idle, before
      // the prompt cache expired") becomes its own status line, verbatim.
      // Every other `informational` notice stays silent, as before.
      if (evt.subtype === "informational" && typeof evt.content === "string"
        && isCompactionNotice(evt.content)) {
        onChunk("status", evt.content.trim(), uuid);
      }
      return { endOfTurn: false, lineUuid: uuid };

    case "summary":
      // Context-compaction checkpoint claude inserts when older turns get
      // rolled up. Useful breadcrumb in the log.
      if (evt.summary) onChunk("status", `summary: ${evt.summary}`, uuid);
      return { endOfTurn: false, lineUuid: uuid };

    case "queue-operation": {
      // Claude 2.1.x delivers background-task completion notifications via
      // queue-operation events: `enqueue` carries the `<task-notification>`
      // payload, `remove` is the matching pop once claude has consumed it.
      // Older versions used a synthetic `user` event with
      // `origin.kind: "task-notification"` (the user branch above still
      // handles that for forward/backward compat). queue-operation lines
      // carry `uuid: null` by design — reattach re-reads the JSONL from
      // offset 0, so a real uuid-less broadcast WOULD be re-dispatched on
      // restart. Stand in a deterministic hash of the content
      // (`syntheticNotificationUuid`) so the breadcrumb's persisted
      // `line_uuid` still dedups a replay, mirroring the same substitution
      // `dispatchLine` makes for `seenLineUuids`/`maybeAdoptContinuation`.
      if (evt.operation === "enqueue" && typeof evt.content === "string" && TASK_NOTIFICATION_OPEN.test(evt.content)) {
        // Only a notification: in an SDK session every message of the user's is an `enqueue` line too, and one that happens to
        // contain `<summary>…</summary>` is no background task (the same tag test `taskNotificationContent` makes).
        const notifUuid = uuid ?? syntheticNotificationUuid(evt.content);
        const summary = /<summary>([\s\S]*?)<\/summary>/.exec(evt.content)?.[1]?.trim();
        // Mirror the existing user/origin.kind handler's fallback: when a
        // task-notification payload arrives without a `<summary>` (older
        // claude builds, malformed content, future variants), emit a
        // generic "completed" breadcrumb rather than dropping the event
        // silently — something measurable happened, and the run panel
        // shouldn't go dark on it.
        if (summary) {
          onChunk("status", `background task: ${summary}`, notifUuid);
        } else {
          onChunk("status", "background task completed", notifUuid);
        }
        return { endOfTurn: false, lineUuid: notifUuid };
      }
      return { endOfTurn: false, lineUuid: uuid };
    }

    default:
      // attachment, last-prompt, ai-title, agent-name, file-history-snapshot,
      // result, and any future bookkeeping types: intentionally silent.
      return { endOfTurn: false, lineUuid: uuid };
  }
}

export interface JsonlReplayLine {
  line: string;
  /** UTF-8 bytes this line occupies in the transcript, including its newline when one was present. */
  bytes: number;
}
