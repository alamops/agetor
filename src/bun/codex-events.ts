import { HARNESS_LIMIT_STATUS_PREFIX, type HarnessLimitSignal } from "../shared/types.ts";
import { classifyHarnessLimitSignal, harnessLimitTextIsNegative } from "../shared/harness-limits.ts";
import { nonBlankRootValue } from "../shared/harness-config-root.ts";
import type { ChunkHandler } from "./agent-types.ts";

/**
 * Codex's `exec --json` event mapper and the `CODEX_HOME` pin, in one place with no driver or database in
 * it (docs/architecture/harness-codex.md, docs/plans/agent-host-claude-sdk.md T70). They moved here from
 * the old driver module; the callers are the one-shot runner (`codex-exec.ts`) and the old-task follower
 * (`legacy-tmux/logs.ts`).
 */

/* ────────────────────────────────────────────────────────────────────────── *
 * Event mapping (codex `--json` event → agetor RunEvent chunks).
 * ────────────────────────────────────────────────────────────────────────── */

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  message?: string;
  [k: string]: unknown;
}
interface CodexEvent {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  message?: string;
  error?: { message?: string; [k: string]: unknown } | string;
  [k: string]: unknown;
}

/** Result of mapping one event line. `done` is set when the event terminates
 *  the turn (`turn.completed` → 0, `turn.failed` → 1; a top-level `error` is
 *  not terminal on its own). `threadId` is set on `thread.started`. */
export interface CodexMapResult {
  done?: number;
  threadId?: string;
}

/**
 * Per-run mapper state, carried in the same `{ n }` box as the line-uuid
 * counter so every caller (spawn, reattach replay, tests) threads it for free.
 * `pendingLimit` is the classification of the most recent top-level `error`:
 * codex prints the cause there and the terminal `turn.failed` usually repeats
 * it, but a top-level `error` alone is NOT terminal — codex also reports
 * errors it retries past, and a turn that then completes must never read as
 * an account limit (docs/architecture/harness-stacks.md, contract C1). Any
 * `item.*` event after it means codex carried on, so it forgets the error
 * then too (review R-S9); only a terminal failure that follows the error
 * directly inherits it. A codex that exits after the error with no terminal
 * event at all emits it from the death watch (`codexExitLimitSignal`).
 * `now` is a test seam for the reset-time parse (defaults to `Date.now`).
 */
export interface CodexMapSeq {
  n: number;
  pendingLimit?: HarnessLimitSignal | null;
  now?: () => number;
}

/** A structured error code, when the event carries one (`codex_error_info`
 *  on the error or the event, else `error.code` / `error.type`). codex 0.166's
 *  `exec --json` events carry only `message`; this reads the code a newer
 *  CLI may add, and the classifier falls back to the prose otherwise. */
function codexErrorCode(evt: CodexEvent): unknown {
  const err = evt.error && typeof evt.error === "object" ? evt.error : null;
  for (const value of [
    err?.codex_error_info,
    err?.codexErrorInfo,
    evt.codex_error_info,
    evt.codexErrorInfo,
    err?.code,
    err?.type,
  ]) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

/** Classify a codex error event. Conservative: `server_overloaded`,
 *  `model_not_found`, 5xx and auth/network produce nothing (the classifier's
 *  negative table). */
function classifyCodexError(evt: CodexEvent, message: string, seq: CodexMapSeq): HarnessLimitSignal | null {
  return classifyHarnessLimitSignal("codex", { text: message, code: codexErrorCode(evt), now: seq.now?.() });
}

/**
 * The limit a codex that exited WITHOUT a terminal `turn.completed` /
 * `turn.failed` leaves behind: the remembered top-level `error`'s
 * classification, consumed. Some codex builds print the usage-limit `error`
 * and exit; the process exit is then the terminal event (CR3).
 */
export function codexExitLimitSignal(seq: CodexMapSeq): HarnessLimitSignal | null {
  const remembered = seq.pendingLimit ?? null;
  seq.pendingLimit = null;
  return remembered;
}

/** Emit the structured limit signal for a TERMINAL turn failure only: the
 *  `turn.failed` message itself, else the last top-level `error`'s
 *  classification — unless the terminal message names an explicit
 *  non-limit cause (outage, auth, model). */
function emitCodexTurnFailedSignal(
  evt: CodexEvent,
  message: string,
  seq: CodexMapSeq,
  onChunk: ChunkHandler,
  key: string,
): void {
  const remembered = seq.pendingLimit ?? null;
  seq.pendingLimit = null;
  const own = classifyCodexError(evt, message, seq);
  const signal = own ?? (harnessLimitTextIsNegative(message) ? null : remembered);
  if (!signal) return;
  onChunk("status", `${HARNESS_LIMIT_STATUS_PREFIX}${JSON.stringify(signal)}`, `${key}:limit`);
}

function errMessage(e: CodexEvent["error"]): string {
  if (!e) return "codex turn failed";
  if (typeof e === "string") return e;
  return typeof e.message === "string" ? e.message : "codex turn failed";
}

/**
 * Map a single parsed codex `--json` event to zero or more chunks. `seq` is a
 * per-run monotonic counter (a `{ n }` box) used to build a stable, unique
 * `line_uuid` for events that carry no item id (`turn.*`, top-level `error`).
 * Deterministic across a reattach replay because it counts file position, not
 * wall-clock.
 *
 * line_uuid scheme: `${event.type}:${item.id}` for item events — the
 * `event.type` prefix keeps `item.started` and `item.completed` (which share
 * the same `item.id`) from colliding under the `(run_id, line_uuid)` unique
 * index. command_execution emits two chunks (tool_use + tool_result) from one
 * event, so each gets a distinct suffix.
 */
export function mapCodexEvent(
  evt: CodexEvent,
  onChunk: ChunkHandler,
  seq: CodexMapSeq,
): CodexMapResult {
  const type = evt.type ?? "";
  // Codex kept working after the remembered error (it retried past it), so a
  // later, unrelated `turn.failed` must not inherit it (review R-S9).
  if (type.startsWith("item.")) seq.pendingLimit = null;
  switch (type) {
    case "thread.started":
      return { threadId: typeof evt.thread_id === "string" ? evt.thread_id : undefined };

    case "turn.started":
      // Silent — the per-item events carry the substance; a "turn started"
      // banner would just be noise above the first assistant/tool chunk.
      seq.pendingLimit = null;
      return {};

    case "turn.completed":
      // The turn succeeded: whatever limit-shaped error codex reported on the
      // way (a retried 429) was not terminal, so it is forgotten, not emitted.
      seq.pendingLimit = null;
      return { done: 0 };

    case "turn.failed": {
      const message = errMessage(evt.error);
      const key = `turn.failed:${seq.n++}`;
      emitCodexTurnFailedSignal(evt, message, seq, onChunk, key);
      onChunk("stderr", message, key);
      return { done: 1 };
    }

    case "error": {
      // Top-level transport/model error (no item). A `turn.failed` usually
      // follows and carries the terminal `done`; surface the message here and
      // REMEMBER its classification for that `turn.failed` — never emit a
      // limit signal from here (contract C1: only a terminal failure does).
      const message = errMessage(evt.error ?? evt.message);
      const key = `error:${seq.n++}`;
      seq.pendingLimit = classifyCodexError(evt, message, seq);
      onChunk("stderr", message, key);
      return {};
    }

    case "item.started":
      // Wait for `item.completed` to emit — codex restates the item with its
      // final text there, so emitting on started would double-render.
      return {};

    case "item.completed": {
      const item = evt.item ?? {};
      const id = typeof item.id === "string" ? item.id : `seq${seq.n++}`;
      const key = `item.completed:${id}`;
      const itype = item.type ?? "";
      switch (itype) {
        case "agent_message":
          if (item.text) onChunk("assistant", item.text, key);
          break;
        case "reasoning": {
          const text = item.text ?? (typeof item.summary === "string" ? item.summary : "");
          if (text) onChunk("thinking", text, key);
          break;
        }
        case "error":
          // A non-fatal item-level error (a tool failure, a retry notice):
          // shown, never classified as an account limit.
          onChunk("stderr", item.message ?? item.text ?? "codex error", key);
          break;
        case "command_execution": {
          // Render as a tool_use (the command) + tool_result (its output), the
          // same shape claude's shell tool uses so RunPanel reuses its renderer.
          const command = (item.command ?? item.text ?? "") as unknown;
          onChunk("tool_use", JSON.stringify({
            id,
            name: "shell",
            input: { command },
            serverSide: false,
          }), `${key}:use`);
          const out = (item.aggregated_output ?? item.output ?? "") as unknown;
          const exit = item.exit_code;
          if (out || typeof exit === "number") {
            onChunk("tool_result", JSON.stringify({
              toolUseId: id,
              content: out,
              isError: typeof exit === "number" && exit !== 0,
            }), `${key}:result`);
          }
          break;
        }
        default: {
          // Forward-compat for item kinds we haven't special-cased
          // (file_change, mcp_tool_call, web_search, todo_list, …). Render as
          // a generic tool_use carrying the whole item so nothing goes dark,
          // and the existing tool renderer shows the details.
          if (item.text) {
            onChunk("assistant", item.text, key);
          } else {
            const { id: _id, type: _t, ...rest } = item;
            onChunk("tool_use", JSON.stringify({
              id,
              name: itype || "codex-item",
              input: rest,
              serverSide: false,
            }), key);
          }
          break;
        }
      }
      return {};
    }

    default:
      // Unknown top-level event types: silent forward-compat.
      return {};
  }
}

/**
 * Make the `CODEX_HOME` a codex turn sees the one `codexHomeFor`
 * (harness-config-root.ts) describes. A harness that pins one (`harnessEnv`:
 * its env map's `CODEX_HOME`, else `<home>/.codex`) keeps it. Without a pin,
 * codex would inherit whatever environment the agent host was started with (the
 * desktop app and a CLI daemon can differ), while the readers assume this
 * process's value: so pass this process's value, or unset
 * it so codex falls back to `<HOME>/.codex` (HOME being the env map's, if it
 * sets one). A blank value counts as unset, like the resolvers.
 */
export function pinCodexHome(
  env: Record<string, string>,
  processEnv: Record<string, string | undefined> = process.env,
): { env: Record<string, string>; unset: boolean } {
  if (nonBlankRootValue(env.CODEX_HOME)) return { env, unset: false };
  const { CODEX_HOME: _blank, ...rest } = env;
  const own = processEnv.CODEX_HOME;
  if (nonBlankRootValue(own)) return { env: { ...rest, CODEX_HOME: own }, unset: false };
  return { env: rest, unset: true };
}
