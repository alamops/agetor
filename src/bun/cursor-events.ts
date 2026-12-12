import { FX_USAGE_STATUS_PREFIX } from "../shared/types.ts";
import type { ChunkHandler } from "./agent-types.ts";

/**
 * Cursor's event mappers, in one place with no driver or database in it
 * (docs/architecture/harness-cursor.md, docs/plans/agent-host-claude-sdk.md T40):
 *
 *  - the `stream-json` mapper (`mapCursorEvent`) the fake driver uses. It
 *    moved here from the old tmux driver (T70);
 *  - the ids and row bodies of the ACP driver (`cursor-acp.ts`). An ACP row's id is a pure function of
 *    the run and of the host log record the row came from, so replaying the same log yields the same ids
 *    and a full replay is safe (`INSERT OR IGNORE`; boot skips ids the task already saw, F36):
 *      `assistant:<run>:<record seq>:<index>`, `thinking:<run>:<record seq>:<index>`,
 *      `status:<run>:<record seq>:<index>`, `stderr:<run>:<record seq>:<index>`
 *    and, for a tool row, `tool_call:<run>:<tool call id>:started|completed` (the run id is in it; the
 *    agent's own tool call id is stable across a replay). The cancel row of an ask card (`interactions.ts`,
 *    `recordCursorAskToolResult`) still writes the old `tool_call:<tool call id>:completed`; T30 changes it to
 *    `cursorToolLineUuid(runId, toolCallId, "completed")`, and until then a cancelled card's result row is not
 *    the row the driver would save under the new id.
 *    The index counts the rows of one kind issued for one record. No shared counters, no clock, no randomness.
 */

/* ────────────────────────────────────────────────────────────────────────── *
 * Event mapping (cursor `stream-json` event → agetor RunEvent chunks).
 * ────────────────────────────────────────────────────────────────────────── */

export interface CursorMessageBlock {
  type?: string;
  text?: string;
  [k: string]: unknown;
}
export interface CursorEvent {
  type?: string;
  subtype?: string;
  session_id?: string;
  call_id?: string;
  tool_call?: unknown;
  message?: { content?: CursorMessageBlock[]; [k: string]: unknown };
  is_error?: boolean;
  result?: string;
  /** `thinking/delta` fragment. */
  text?: unknown;
  /** `result` token counts (cursor-agent 2026.10.x). */
  usage?: unknown;
  [k: string]: unknown;
}

/** Per-run mapper state threaded into `mapCursorEvent`. Holds the open
 *  `thinking` block: cursor streams reasoning as many `thinking/delta`
 *  fragments, which are coalesced into ONE `thinking` chunk per block rather
 *  than one transcript row per fragment. `firstLineIndex` (the block's first
 *  delta line) keys the flushed chunk, so a reattach replay from offset 0 —
 *  which rebuilds the ctx and re-walks the same lines — derives the same
 *  `line_uuid`. */
export interface CursorMapCtx {
  thinking: { firstLineIndex: number; text: string } | null;
}

export function createCursorMapCtx(): CursorMapCtx {
  return { thinking: null };
}

/** Emit the open thinking block (if any) and close it. Called when the block
 *  completes, when any other event type arrives mid-block (before that
 *  event's own chunks, so wire order holds), and when the turn settles with a
 *  block still open. A whitespace-only block emits nothing. */
export function flushCursorThinking(ctx: CursorMapCtx, onChunk: ChunkHandler): void {
  const block = ctx.thinking;
  if (!block) return;
  ctx.thinking = null;
  if (block.text.trim()) onChunk("thinking", block.text, `cursor:thinking:${block.firstLineIndex}`);
}

/** The `result.usage` fields cursor-agent reports, mirrored onto the shared
 *  usage sentinel's `turn` body. */
const CURSOR_USAGE_FIELDS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Result of mapping one event line. `done` is set when the event terminates
 *  the turn (`result` → 0 on success, 1 on `is_error`). `sessionId` is set on
 *  the first event that carries one (typically `system/init`, but cursor
 *  stamps `session_id` on every event, so any line can supply it).
 *  `assistantTextEmitted` is set (to `true`) only by the `assistant` case
 *  when it actually streamed non-empty text — callers fold this into their
 *  per-run "did we already narrate this turn" state and pass it back in on
 *  the next call as `priorAssistantText` (see `mapCursorEvent`'s `result`
 *  case). */
export interface CursorMapResult {
  done?: number;
  sessionId?: string;
  assistantTextEmitted?: true;
}

/** Sibling keys cursor-agent puts next to the tool key inside the inner
 *  `tool_call` payload — never the tool's name. */
const CURSOR_TOOL_CALL_BOOKKEEPING_KEYS = new Set([
  "hookAdditionalContexts",
  "toolCallId",
  "startedAtMs",
  "completedAtMs",
]);

/** Best-effort tool name for generic rendering — the `tool_call` envelope's
 *  inner `tool_call` payload shape is explicitly unstable (plan §2). In
 *  order: the first key ending in `ToolCall` (cursor-agent's live shape,
 *  `{globToolCall: {...}, hookAdditionalContexts, toolCallId, startedAtMs}`,
 *  whatever the key order), then a string-valued `name` / `tool` /
 *  `tool_name` field (so `{name: "shellToolCall", args}` doesn't render the
 *  literal "name"), then the first key that isn't a bookkeeping sibling,
 *  then `"tool_call"`. The orchestrator's `detectCursorPlan` relies on this
 *  resolving `createPlanToolCall`. */
function bestEffortToolName(toolCall: unknown): string {
  if (isPlainObject(toolCall)) {
    const keys = Object.keys(toolCall);
    const toolKey = keys.find((k) => k.endsWith("ToolCall"));
    if (toolKey) return toolKey;
    for (const field of ["name", "tool", "tool_name"]) {
      const value = toolCall[field];
      if (typeof value === "string" && value.length > 0) return value;
    }
    const firstKey = keys.find((k) => !CURSOR_TOOL_CALL_BOOKKEEPING_KEYS.has(k));
    if (firstKey) return firstKey;
  }
  return "tool_call";
}

/** Concatenate an assistant message's text content blocks. Cursor's assistant
 *  event carries the FULL message content (not deltas — see plan §2, we
 *  deliberately don't pass `--stream-partial-output`), so this is simply a
 *  join of every `type: "text"` block. */
function assistantText(message: CursorEvent["message"]): string {
  const blocks = Array.isArray(message?.content) ? message!.content! : [];
  return blocks
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
}

/**
 * Map a single parsed cursor `stream-json` event to zero or more chunks.
 * `lineIndex` is the 0-based index of this NDJSON line within the per-run
 * log — used (rather than a monotonic in-memory counter) so the derived
 * `line_uuid` is stable across a reattach replay that re-reads the log from
 * offset 0 (plan §3.6/§4 T3 point 4).
 *
 * `priorAssistantText` is whether an earlier line in THIS turn already
 * streamed assistant text (threaded in by the caller the same way
 * `lineIndex` is — `mapCursorEvent` itself is stateless/pure, so it can't
 * remember prior calls on its own). It's only consulted by the `result`
 * case: cursor's `assistant` event and `result` event both carry the same
 * final answer on a normal turn, so the `result` text is suppressed when
 * `priorAssistantText` is true, and only rendered as a fallback for the
 * pure-tool-call turns whose narration shows up nowhere else. Defaults to
 * `false` so callers that don't care (most tests) don't have to pass it.
 *
 * `ctx` carries the per-run thinking accumulator (see `CursorMapCtx`). With
 * it, `thinking/delta` fragments coalesce into one `thinking` chunk per
 * block, flushed on `thinking/completed` or by the next non-thinking event
 * (before that event's own chunks). Without it every delta is emitted as its
 * own one-fragment block and `thinking/completed` emits nothing — callers
 * that map isolated lines keep working.
 *
 * line_uuid scheme:
 *   - `tool_call:<call_id>:<subtype>` for `tool_call` events — the subtype
 *     suffix keeps `started` and `completed` (same call_id) from colliding
 *     under the `(run_id, line_uuid)` unique index.
 *   - `cursor:thinking:<firstLineIndex>` for a thinking block (the line of
 *     its first delta).
 *   - `cursor:usage:<lineIndex>` for the `result.usage` sentinel.
 *   - `cursor:<lineIndex>` for everything else.
 */
export function mapCursorEvent(
  evt: CursorEvent,
  onChunk: ChunkHandler,
  lineIndex: number,
  priorAssistantText: boolean = false,
  ctx?: CursorMapCtx,
): CursorMapResult {
  const type = evt.type ?? "";
  const sessionId = typeof evt.session_id === "string" ? evt.session_id : undefined;

  if (type === "thinking") {
    const subtype = evt.subtype ?? "";
    if (subtype === "delta") {
      const text = typeof evt.text === "string" ? evt.text : "";
      if (!ctx) {
        if (text.trim()) onChunk("thinking", text, `cursor:thinking:${lineIndex}`);
      } else if (ctx.thinking) {
        ctx.thinking.text += text;
      } else {
        ctx.thinking = { firstLineIndex: lineIndex, text };
      }
    } else if (subtype === "completed" && ctx) {
      flushCursorThinking(ctx, onChunk);
    }
    // Any other thinking subtype: silent forward-compat, block left as is.
    return { sessionId };
  }
  // Any other event closes an open block first, so the reasoning lands
  // ahead of whatever this event renders.
  if (ctx) flushCursorThinking(ctx, onChunk);

  switch (type) {
    case "system": {
      // `subtype: "init"` carries the session_id (the analog of codex's
      // thread.started) — no visible chunk, mirroring codex's silent
      // handling of its own session-establishing event.
      return { sessionId };
    }

    case "user":
      // Our own prompt echoed back by cursor-agent — not new content.
      // Mirrors codex's treatment of synthetic/echoed input (silent).
      return { sessionId };

    case "assistant": {
      const text = assistantText(evt.message);
      if (text) {
        onChunk("assistant", text, `cursor:${lineIndex}`);
        return { sessionId, assistantTextEmitted: true };
      }
      return { sessionId };
    }

    case "tool_call": {
      const callId = typeof evt.call_id === "string" ? evt.call_id : `line${lineIndex}`;
      const subtype = evt.subtype ?? "";
      const key = `tool_call:${callId}:${subtype}`;
      const name = bestEffortToolName(evt.tool_call);
      if (subtype === "started") {
        onChunk("tool_use", JSON.stringify({
          id: callId,
          name,
          input: evt.tool_call ?? {},
          serverSide: false,
        }), key);
      } else if (subtype === "completed") {
        onChunk("tool_result", JSON.stringify({
          toolUseId: callId,
          content: evt.tool_call ?? {},
          isError: false,
        }), key);
      } else {
        // Unknown subtype: forward-compat generic rendering rather than
        // silently dropping it.
        onChunk("tool_use", JSON.stringify({
          id: callId,
          name,
          input: evt.tool_call ?? {},
          serverSide: false,
        }), key);
      }
      return { sessionId };
    }

    case "result": {
      const isError = evt.is_error === true;
      // `result` is the authoritative final text — only emit it as an
      // assistant chunk when the turn produced no assistant text of its own
      // (some turns are pure tool-call sequences whose narration only shows
      // up here). Guarded by `priorAssistantText` — cursor's `assistant`
      // event and `result` event carry the SAME final answer on a normal
      // turn, so emitting both would double-render it.
      if (!priorAssistantText && typeof evt.result === "string" && evt.result.length > 0) {
        onChunk("assistant", evt.result, `cursor:${lineIndex}`);
      }
      // Token counts ride the shared usage sentinel (`{turn: {...}}`, the
      // same body fx's prompt result uses), emitted here — before the caller
      // acts on `done` — so it's persisted on this run and feeds the run-row
      // usage chip. Finite numbers only; nothing when none survive.
      if (isPlainObject(evt.usage)) {
        const turn: Record<string, number> = {};
        for (const field of CURSOR_USAGE_FIELDS) {
          const value = evt.usage[field];
          if (typeof value === "number" && Number.isFinite(value)) turn[field] = value;
        }
        if (Object.keys(turn).length > 0) {
          onChunk("status", FX_USAGE_STATUS_PREFIX + JSON.stringify({ turn }), `cursor:usage:${lineIndex}`);
        }
      }
      return { sessionId, done: isError ? 1 : 0 };
    }

    default:
      // Unknown top-level event types: silent forward-compat, mirroring
      // codex's default case.
      return { sessionId };
  }
}


/* ────────────────────────────────────────────────────────────────────────── *
 * ACP: ids and row bodies (`cursor-acp.ts`).
 * ────────────────────────────────────────────────────────────────────────── */

export type CursorAcpTextKind = "assistant" | "thinking";
export type CursorAcpRowKind = CursorAcpTextKind | "status" | "stderr";

/** `tool_call:<run>:<tool call id>:started|completed`. The run id is part of it (F36: an id the task has seen
 *  in an earlier turn would be skipped at boot). `interactions.ts` writes the same id when a card is cancelled. */
export function cursorToolLineUuid(runId: string, toolCallId: string, phase: "started" | "completed"): string {
  return `tool_call:${runId}:${toolCallId}:${phase}`;
}

/**
 * `<kind>:<run>:<record seq>:<index>`, and `<kind>:<run>:h<n>:<record seq>:<index>` for the nth host of the run, n above 1 (§3.3 row 6
 * started the run again): a second host's log numbers its records from 1 again, so without the ordinal its rows would carry ids the
 * first host's rows already hold and be dropped. The first host's ids are unchanged, so a log replayed from before the ordinal existed
 * still dedupes.
 */
export function cursorRowLineUuid(kind: CursorAcpRowKind, runId: string, seq: number, index: number, hostOrdinal = 1): string {
  return `${kind}:${runId}:${Number.isInteger(hostOrdinal) && hostOrdinal > 1 ? `h${hostOrdinal}:` : ""}${seq}:${index}`;
}

/**
 * Hands out the `<kind>:<run>:<record seq>:<index>` ids of one driver. The index is the number of ids of that
 * kind this driver has issued for that record, so it is a function of the log alone: the same records walked
 * again give the same ids, in a live run or in a replay of any prefix.
 */
export class CursorRowIds {
  private readonly issued = new Map<string, number>();

  constructor(private readonly runId: string, private readonly hostOrdinal = 1) {}

  next(kind: CursorAcpRowKind, seq: number): string {
    const key = `${kind}:${seq}`;
    const index = this.issued.get(key) ?? 0;
    this.issued.set(key, index + 1);
    return cursorRowLineUuid(kind, this.runId, seq, index, this.hostOrdinal);
  }

  tool(toolCallId: string, phase: "started" | "completed"): string {
    return cursorToolLineUuid(this.runId, toolCallId, phase);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** The text of an ACP `session/update` message or thought chunk. */
export function acpChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === "string") return content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  if (typeof update.text === "string") return update.text;
  return "";
}

/** The pinned `askQuestionToolCall` row body. */
export function acpAskToolData(toolCallId: string, title: string, questions: unknown[]): string {
  return JSON.stringify({
    id: toolCallId,
    name: "askQuestionToolCall",
    input: {
      askQuestionToolCall: { args: { title, questions } },
      toolCallId,
    },
    serverSide: false,
  });
}

/** The pinned `createPlanToolCall` row body (`detectCursorPlan` reads it). */
export function acpPlanToolData(toolCallId: string, name: string, plan: string): string {
  return JSON.stringify({
    id: toolCallId,
    name: "createPlanToolCall",
    input: { createPlanToolCall: { args: { name, plan } } },
    serverSide: false,
  });
}

export function acpGenericToolData(toolCallId: string, name: string, input: unknown): string {
  return JSON.stringify({ id: toolCallId, name, input, serverSide: false });
}

export function acpToolResultData(toolCallId: string, content: unknown, isError: boolean): string {
  return JSON.stringify({ toolUseId: toolCallId, content, isError });
}

/**
 * `session/prompt` on cursor-agent 2026.10.22-27dcf5f returns only `{ stopReason }`: no token counts, since
 * `presentInteractionUpdate` never forwards `turnEnded`. A later CLI may attach `usage`; this builds the shared
 * usage sentinel from it, or null when none of the four counts is there. `usage_update` is a context-window
 * gauge (`size` / `used`), not tokens.
 */
export function acpUsageStatusData(result: unknown): string | null {
  if (!isRecord(result) || !isRecord(result.usage)) return null;
  const usage = result.usage;
  const keys = ["inputTokens", "outputTokens", "cachedReadTokens", "cachedWriteTokens"] as const;
  if (!keys.some((k) => typeof usage[k] === "number")) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return (
    FX_USAGE_STATUS_PREFIX +
    JSON.stringify({
      turn: {
        inputTokens: num(usage.inputTokens),
        outputTokens: num(usage.outputTokens),
        cacheReadTokens: num(usage.cachedReadTokens),
        cacheWriteTokens: num(usage.cachedWriteTokens),
      },
    })
  );
}
