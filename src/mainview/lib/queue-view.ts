/**
 * Pure rows for the run panel's message queue (docs/plans/agent-host-claude-sdk.md T61/T63, P10; docs/specs/session-
 * survival.md "Queued messages are not lost"). The source is `Task.queuedInputs` / `GET /tasks/:id/queue`
 * (`QueuedInputView`). Three states reach the UI:
 *
 *   queued     waits for the task's next turn: can be moved among the waiting rows and taken back (Remove)
 *   sending    handed to the agent, not read yet: shown, nothing to do
 *   uncertain  "May not have been delivered": Send again, or Dismiss
 *
 * A message the agent already read leaves the queue, and a hidden one (Agetor's own continuation) is never shown.
 */
import { newsHeadlines, projectNewsBody } from "../../shared/crew-lead.ts";
import type { QueuedInputView } from "../../shared/types.ts";

/** The spec's words for an uncertain message. */
export const UNCERTAIN_LABEL = "May not have been delivered";
export const SEND_AGAIN_LABEL = "Send again";
export const DISMISS_LABEL = "Dismiss";
export const REMOVE_LABEL = "Remove";
export const QUEUED_LABEL = "Waiting for the next turn";
export const SENDING_LABEL = "Sending";
/** Under a waiting or sending row while the host is being reconnected to. */
export const WAITING_RECONNECT_LABEL = "Waiting for the agent host to reconnect";
export const QUEUE_HEADING = "Queued messages";

/** The longest message preview a row shows; the full text is its tooltip. */
export const QUEUE_TEXT_PREVIEW_MAX = 240;

export type QueueRowState = QueuedInputView["state"];

export interface QueueRow {
  id: string;
  state: QueueRowState;
  /** The state line under the text. */
  statusText: string;
  /** What the user typed, shortened for the row. */
  preview: string;
  /** The full text, for the tooltip. */
  fullText: string;
  /** Only a waiting row moves. */
  canMoveUp: boolean;
  canMoveDown: boolean;
  /** Remove (waiting) and Dismiss (uncertain) are the same route. */
  removeLabel: string | null;
  canSendAgain: boolean;
}

function previewOf(text: string): string {
  // What the orchestrator of a project is told by itself (docs/architecture/crew-lead.md#news).
  const news = projectNewsBody(text);
  const flat = (news === null ? text : newsHeadlines(news).join(" ")).replace(/\s+/g, " ").trim();
  return flat.length > QUEUE_TEXT_PREVIEW_MAX ? `${flat.slice(0, QUEUE_TEXT_PREVIEW_MAX - 1)}…` : flat;
}

/** The messages to show, in send order. A hidden message and an empty list show nothing. */
export function visibleQueue(queue: readonly QueuedInputView[] | null | undefined): QueuedInputView[] {
  if (!queue) return [];
  return queue.filter((m) => !m.hidden).slice().sort((a, b) => a.pos - b.pos);
}

/** The ids of the waiting (`queued`) rows, in send order: the body of `PUT /tasks/:id/queue`. */
export function waitingIds(queue: readonly QueuedInputView[] | null | undefined): string[] {
  return visibleQueue(queue).filter((m) => m.state === "queued").map((m) => m.id);
}

/** The waiting order after moving `id` one place; the same order when it cannot move. */
export function moveWaiting(order: readonly string[], id: string, direction: "up" | "down"): string[] {
  const i = order.indexOf(id);
  const j = direction === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= order.length) return [...order];
  const next = [...order];
  next[i] = order[j]!;
  next[j] = order[i]!;
  return next;
}

/**
 * The rows for the queue. `reconnecting` marks the rows the host's absence holds back (waiting and sending ones);
 * an uncertain row keeps its own words.
 */
export function queueRows(queue: readonly QueuedInputView[] | null | undefined, opts: { reconnecting?: boolean } = {}): QueueRow[] {
  const visible = visibleQueue(queue);
  const waiting = visible.filter((m) => m.state === "queued").map((m) => m.id);
  return visible.map((m) => {
    const w = waiting.indexOf(m.id);
    const statusText =
      m.state === "uncertain"
        ? UNCERTAIN_LABEL
        : opts.reconnecting
          ? WAITING_RECONNECT_LABEL
          : m.state === "sending"
            ? SENDING_LABEL
            : QUEUED_LABEL;
    return {
      id: m.id,
      state: m.state,
      statusText,
      preview: previewOf(m.text),
      fullText: m.text,
      canMoveUp: m.state === "queued" && w > 0,
      canMoveDown: m.state === "queued" && w >= 0 && w < waiting.length - 1,
      removeLabel: m.state === "queued" ? REMOVE_LABEL : m.state === "uncertain" ? DISMISS_LABEL : null,
      canSendAgain: m.state === "uncertain",
    };
  });
}
