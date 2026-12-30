/**
 * The phone projection of events (docs/specs/remote-readiness-spec.md "A phone projection of events (new)").
 *
 * The native apps share no code with the webview, so the core runs the parsers in `src/shared` and sends each event with its parsed
 * form: the iOS and Android apps render that instead of porting the parsers twice. Applied at SEND time only; persisted rows are
 * never touched (CLAUDE.md: persisted events stay raw).
 *
 * What is parsed here is exactly what the shared parsers cover:
 *   - tagged user messages and pasted-content unwrapping (`user-message.ts`),
 *   - the TODO tracker from a `TodoWrite` snapshot (`todo-progress.ts`),
 *   - sent files, request and result (`sent-files.ts`),
 *   - handoff blocks in assistant text (`handoff-locator.ts`),
 *   - compaction summaries (`compaction.ts`),
 *   - status lines that stand for something (an account swap, a task the orchestrator made, what an agent did on a Git host, pictures
 *     of a page) as the sentence the panel shows, and the rows it hides as `hidden`,
 *   - what an orchestrator's chat needs to leave out its tool calls: which calls are for the user, the reply without the block that asks
 *     for tools, and which news only answers such a block.
 * A user message comes twice, as it was sent and as the agent wrote it down; `same` is equal for the two, so the phone shows one.
 * Parsers that live only in `src/mainview` (the ask-card and pipeline-attention views, path shortening, the markdown-image
 * classifier) are NOT copied here: they are raw-only for the phone and listed in the plan's completeness ledger. A parse that fails
 * yields `parsed: null`; the raw event always goes out.
 *
 * A tool result over 16 KB goes out cut (`trimToolResultData` with `PHONE_TOOL_RESULT_BYTES`) with `truncated: {eventId, fullBytes}`; the
 * phone fetches the whole text with `GET /tasks/:id/events/:eventId`.
 */
import { canonicalizeAttachmentText, isImageSourceMetaBreadcrumb } from "../../shared/attachments.ts";
import { browserShotsText, parseBrowserShots } from "../../shared/browser-tools.ts";
import { compactionSummaryBytes, compactionSummaryLine } from "../../shared/compaction.ts";
import { gitNoticeText, parseGitNotice } from "../../shared/crew-git.ts";
import { isToolAnswers, newsHeadlines, parseCrewTaskNotice, projectNewsBody, TOOLS_FOR_THE_USER, withoutToolBlocks } from "../../shared/crew-lead.ts";
import { findHandoffBlocks, mayContainHandoffOpenTag } from "../../shared/handoff-locator.ts";
import { formatHarnessSwapNotice, isHarnessStackContinuation, parseHarnessSwapNotice } from "../../shared/harness-stack.ts";
import { parseHandoffInner } from "../../shared/pipeline.ts";
import { SENT_FILES_TOOL_NAME, parseSentFilesToolResult, parseSentFilesToolUse, sanitizeToolResultAttachments } from "../../shared/sent-files.ts";
import { deriveTodoProgress } from "../../shared/todo-progress.ts";
import { trimToolResultData, utf8Length } from "../../shared/tool-result-trim.ts";
import { isTurnBookkeepingStatus } from "../../shared/turn-bookkeeping.ts";
import { HARNESS_SWAP_STATUS_PREFIX, PHONE_TOOL_RESULT_BYTES, isInternalStatusSentinel, type Handoff, type RunEvent } from "../../shared/types.ts";
import { canonicalizeUserText, normalizeDeliveredUserText, userMessageLines } from "../../shared/user-message.ts";

export interface Truncated {
  eventId: number;
  fullBytes: number;
}

export interface ProjectedEvent {
  /** The event as the phone gets it: the stored row, except a tool result over 16 KB, whose `data` is cut. */
  raw: RunEvent;
  /** The parsed form for this stream, or null when there is none (or the parse did not apply). */
  parsed: Record<string, unknown> | null;
  truncated?: Truncated;
}

function tryJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function projectUser(ev: RunEvent): Record<string, unknown> | null {
  const text = normalizeDeliveredUserText(ev.data);
  // A message Agetor sent itself to go on with another account; the panel hides it too.
  if (isHarnessStackContinuation(text)) return { kind: "hidden" };
  const news = projectNewsBody(text);
  if (news !== null) return { kind: "news", headlines: newsHeadlines(news), ...(isToolAnswers(news) && { answers: true }) };
  const same = canonicalizeAttachmentText(canonicalizeUserText(ev.data.replace(/\r\n?/g, "\n"))).trim().slice(0, 200).toWellFormed();
  return { kind: "user", lines: userMessageLines(ev.data), same };
}

function projectStatus(ev: RunEvent): Record<string, unknown> | null {
  if (isImageSourceMetaBreadcrumb(ev.data)) return { kind: "hidden" };
  if (ev.data.startsWith(HARNESS_SWAP_STATUS_PREFIX)) {
    const notice = parseHarnessSwapNotice(ev.data);
    return notice ? { kind: "status", text: formatHarnessSwapNotice(notice) } : { kind: "hidden" };
  }
  const made = parseCrewTaskNotice(ev.data);
  if (made) return { kind: "status", text: made.title, taskId: made.taskId };
  const git = parseGitNotice(ev.data);
  if (git) return { kind: "status", text: gitNoticeText(git) };
  const shots = parseBrowserShots(ev.data);
  if (shots) return { kind: "status", text: browserShotsText(shots) };
  return isInternalStatusSentinel(ev.data) || isTurnBookkeepingStatus(ev.data) ? { kind: "hidden" } : null;
}

function projectAssistant(ev: RunEvent): Record<string, unknown> | null {
  // The assistant row is JSON `{text}` for most harnesses and plain text for others; read the text either way.
  const parsed = tryJson(ev.data);
  const text = isObject(parsed) && typeof parsed.text === "string" ? parsed.text : ev.data;
  return projectHandoffs(text) ?? projectToolBlocks(text);
}

/** What an orchestrator's reply says besides the tools it asks for. */
function projectToolBlocks(text: string): Record<string, unknown> | null {
  const said = withoutToolBlocks(text);
  return said === text ? null : { kind: "tool-block", text: said };
}

function projectHandoffs(text: string): Record<string, unknown> | null {
  if (!mayContainHandoffOpenTag(text)) return null;
  const blocks = findHandoffBlocks(text);
  if (blocks.length === 0) return null;
  const parts: Array<{ text: string } | { handoff: Handoff }> = [];
  const say = (from: number, to: number) => {
    const words = text.slice(from, to).trim();
    if (words) parts.push({ text: words });
  };
  let from = 0;
  for (const block of blocks) {
    const read = parseHandoffInner(text.slice(block.openEnd, block.closeStart));
    // One that can't be read stays as the agent wrote it.
    if (!read.ok) continue;
    say(from, block.start);
    parts.push({ handoff: read.handoff });
    from = block.end;
  }
  say(from, text.length);
  return parts.some((part) => "handoff" in part) ? { kind: "handoff", parts } : null;
}

function projectToolUse(ev: RunEvent): Record<string, unknown> | null {
  const j = tryJson(ev.data);
  if (!isObject(j) || typeof j.name !== "string") return null;
  if (j.name === SENT_FILES_TOOL_NAME) {
    const request = parseSentFilesToolUse(j.name, j.input);
    if (request) return { kind: "sent-files-request", request };
  }
  if (j.name === "TodoWrite") {
    const progress = deriveTodoProgress([{ stream: "tool_use", data: ev.data }]);
    return progress ? { kind: "todo", progress } : null;
  }
  return TOOLS_FOR_THE_USER.includes(j.name) ? { kind: "for-the-user" } : null;
}

function projectToolResult(ev: RunEvent): Record<string, unknown> | null {
  const j = tryJson(ev.data);
  if (!isObject(j)) return null;
  const attachments = sanitizeToolResultAttachments(j.attachments);
  if (attachments === null || attachments.length === 0) return null;
  // Only a result with attachments is a SendUserFile delivery; a plain result has no parsed form of its own.
  const result = parseSentFilesToolResult(j.content, j.isError === true, attachments);
  return { kind: "sent-files-result", result };
}

function projectCompaction(ev: RunEvent): Record<string, unknown> | null {
  return { kind: "compaction-summary", line: compactionSummaryLine(ev.data), bytes: compactionSummaryBytes(ev.data) };
}

const PHONE_PARSED_CHARS = 1_000_000;

/** Project one stored event for a phone. Never throws: a parser that cannot handle a row leaves `parsed: null`. */
export function projectEvent(ev: RunEvent, now: number = Date.now()): ProjectedEvent {
  let raw = ev;
  let truncated: Truncated | undefined;
  const eventId = ev.id;
  if (ev.stream === "tool_result" && typeof eventId === "number" && utf8Length(ev.data) > PHONE_TOOL_RESULT_BYTES) {
    const cut = trimToolResultData(ev.data, PHONE_TOOL_RESULT_BYTES, now);
    if (cut) {
      raw = { ...ev, data: cut.data };
      truncated = { eventId, fullBytes: cut.originalBytes };
    }
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    switch (ev.stream) {
      case "user":
        parsed = projectUser(ev);
        break;
      case "status":
        parsed = projectStatus(ev);
        break;
      case "assistant":
        parsed = projectAssistant(ev);
        break;
      case "tool_use":
        parsed = projectToolUse(ev);
        break;
      case "tool_result":
        parsed = projectToolResult(ev);
        break;
      case "compaction_summary":
        parsed = projectCompaction(ev);
        break;
      default:
        parsed = null;
    }
    // More than a phone takes (`task-event` in packages/remote-protocol/src/messages.ts). It has the row itself.
    if (parsed && JSON.stringify(parsed).length > PHONE_PARSED_CHARS) parsed = null;
  } catch {
    parsed = null;
  }
  return truncated ? { raw, parsed, truncated } : { raw, parsed };
}
