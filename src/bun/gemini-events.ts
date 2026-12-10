import type { ChunkHandler } from "./agent-types.ts";

/**
 * Gemini's `--output-format stream-json` event mapper, in one place with no driver, tmux or database in it
 * (docs/architecture/harness-gemini.md, docs/plans/agent-host-claude-sdk.md T70). It moved here from
 * `gemini-tmux.ts`; the callers are the one-shot runner (`gemini-exec.ts`) and the old-task follower
 * (`legacy-tmux/logs.ts`).
 */

/* ────────────────────────────────────────────────────────────────────────── *
 * Event mapping (gemini `stream-json` event → agetor RunEvent chunks).
 *
 * Event shapes below are the VERIFIED real output of `gemini --output-format
 * stream-json` (CLI 0.54.0), captured against the live API — not inferred
 * from docs. See gemini-events.test.ts for fixtures taken directly from that
 * spike.
 * ────────────────────────────────────────────────────────────────────────── */

interface GeminiEvent {
  type?: string;
  timestamp?: string;
  session_id?: string;
  model?: string;
  role?: "user" | "assistant" | string;
  content?: string;
  delta?: boolean;
  tool_name?: string;
  tool_id?: string;
  parameters?: unknown;
  status?: string;
  stats?: { tool_calls?: number; [k: string]: unknown };
  error?: { message?: string } | string;
  [k: string]: unknown;
}

/** Result of mapping one event line. `done` is set when the event terminates
 *  the turn — gemini's `result` event is the ONLY terminal event (no
 *  separate completed/failed event types the way codex has); `status`
 *  distinguishes success from failure. */
export interface GeminiMapResult {
  done?: number;
}

function errMessage(e: GeminiEvent["error"], fallback: string): string {
  if (!e) return fallback;
  if (typeof e === "string") return e;
  return e.message ?? fallback;
}

/**
 * Map a single parsed gemini `stream-json` event to zero or more chunks.
 * `seq` is a per-run monotonic counter (a `{ n }` box) used to build a
 * stable, unique `line_uuid` for events that carry no natural id (`result`,
 * top-level `error`). Deterministic across a reattach replay because it
 * counts file position, not wall-clock.
 *
 * line_uuid scheme: `${type}:${tool_id}` for tool events (distinct suffixes
 * for tool_use vs tool_result even though both key off the same `tool_id`,
 * mirroring codex's item.started/item.completed collision-avoidance);
 * `message:${seq.n++}` for streamed assistant text (gemini emits multiple
 * `delta:true` message chunks per turn, each needing its own key); `${type}:
 * ${seq.n++}` for id-less events (`result`, `error`).
 */
export function mapGeminiEvent(
  evt: GeminiEvent,
  onChunk: ChunkHandler,
  seq: { n: number },
): GeminiMapResult {
  const type = evt.type ?? "";
  switch (type) {
    case "init":
      // Session metadata banner — silent. Unlike codex's `thread.started`,
      // this carries no NEW information: agetor already knows the session
      // id (it self-issued it), so there's nothing to capture here.
      return {};

    case "message": {
      // The user's own outbound message is echoed back verbatim as a
      // role:"user" event — silent, since the orchestrator already records
      // the user's message as its own event before spawning; re-emitting it
      // here would duplicate it in the stream.
      if (evt.role !== "assistant") return {};
      if (evt.content) onChunk("assistant", evt.content, `message:${seq.n++}`);
      return {};
    }

    case "tool_use": {
      const id = typeof evt.tool_id === "string" ? evt.tool_id : `seq${seq.n++}`;
      onChunk("tool_use", JSON.stringify({
        id,
        name: evt.tool_name ?? "tool",
        input: evt.parameters ?? {},
        serverSide: false,
      }), `tool_use:${id}`);
      return {};
    }

    case "tool_result": {
      const id = typeof evt.tool_id === "string" ? evt.tool_id : `seq${seq.n++}`;
      const isError = evt.status !== "success";
      onChunk("tool_result", JSON.stringify({
        toolUseId: id,
        content: evt.output ?? evt.result ?? "",
        isError,
      }), `tool_result:${id}`);
      return {};
    }

    case "result": {
      const ok = evt.status === "success";
      if (!ok) {
        onChunk("stderr", errMessage(evt.error, `gemini turn failed (status: ${evt.status ?? "unknown"})`), `result:${seq.n++}`);
      }
      return { done: ok ? 0 : 1 };
    }

    case "error":
      // Top-level transport/model error (no item). A `result` with a
      // non-success status usually follows and carries the terminal `done`;
      // surface the message here regardless (forward-compat with a bare
      // top-level error that isn't followed by `result`).
      onChunk("stderr", errMessage(evt.error, "gemini error"), `error:${seq.n++}`);
      return {};

    default:
      // Unknown event types: silent forward-compat.
      return {};
  }
}
