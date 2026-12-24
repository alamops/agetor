import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, ArrowDown, ArrowUp, Clock, Loader2, RotateCw, X } from "lucide-react";
import { api } from "@/lib/api";
import {
  DISMISS_LABEL,
  QUEUE_HEADING,
  SEND_AGAIN_LABEL,
  moveWaiting,
  queueRows,
  waitingIds,
  type QueueRow,
} from "@/lib/queue-view";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { QueuedInputView } from "../../../shared/types.ts";

/** How often the queue is read while the panel is open. The poll skips a tick while its last request is pending. */
const POLL_MS = 3000;

/**
 * The task's message queue above the composer: what was typed that no turn
 * has read yet, and what may not have been delivered. Every action answers
 * with the queue after the change, which replaces the list at once. Renders
 * nothing while the queue is empty.
 */
export function QueuedMessages({
  taskId,
  enabled,
  reconnecting,
}: {
  taskId: string;
  enabled: boolean;
  reconnecting: boolean;
}) {
  const [queue, setQueue] = useState<QueuedInputView[]>([]);
  const inFlight = useRef(false);
  const currentTask = useRef(taskId);
  currentTask.current = taskId;

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const asked = taskId;
    try {
      const res = await api.getTaskQueue(asked);
      if (currentTask.current === asked) setQueue(res.queuedInputs);
    } catch {
      /* the next tick asks again; a stale list is better than a flicker */
    } finally {
      inFlight.current = false;
    }
  }, [taskId]);

  useEffect(() => {
    setQueue([]);
    if (!enabled) return;
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [taskId, enabled, load]);

  const apply = (next: { queuedInputs: QueuedInputView[] }) => {
    if (currentTask.current === taskId) setQueue(next.queuedInputs);
  };

  return (
    <QueuedMessagesView
      rows={enabled ? queueRows(queue, { reconnecting }) : []}
      onMove={async (id, direction) => {
        const order = moveWaiting(waitingIds(queue), id, direction);
        apply(await api.reorderTaskQueue(taskId, order));
      }}
      onRemove={async (id) => apply(await api.removeQueuedMessage(taskId, id))}
      onSendAgain={async (id) => apply(await api.sendQueuedMessageAgain(taskId, id))}
      onFailed={() => void load()}
    />
  );
}

/** The list itself, from rows and actions. Split out so it renders without the poll. */
export function QueuedMessagesView({
  rows,
  onMove,
  onRemove,
  onSendAgain,
  onFailed,
}: {
  rows: QueueRow[];
  onMove: (id: string, direction: "up" | "down") => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  onSendAgain: (id: string) => Promise<void>;
  /** An action was refused (the row moved on meanwhile): re-read the queue. */
  onFailed?: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  if (rows.length === 0) return null;

  const run = async (id: string, action: () => Promise<void>) => {
    if (busyId) return;
    setBusyId(id);
    try {
      await action();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "That did not work.");
      onFailed?.();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      aria-label={QUEUE_HEADING}
      data-testid="queued-messages"
      className="shrink-0 border-t border-border/60 px-3 py-2"
    >
      <h3 className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">{QUEUE_HEADING}</h3>
      {/* A long queue scrolls: it must not push the send box out of a short window. */}
      <ul className="max-h-[20vh] space-y-1.5 overflow-y-auto">
        {rows.map((row) => (
          <li
            key={row.id}
            data-testid="queued-message"
            data-queued-id={row.id}
            data-state={row.state}
            className={cn(
              "rounded-md border px-2 py-1.5 text-xs",
              row.state === "uncertain" ? "border-warning/60 bg-warning/10" : "border-border/60 bg-card",
            )}
          >
            <div className="line-clamp-3 whitespace-pre-wrap break-words" title={row.fullText}>{row.preview}</div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <span
                className={cn("flex items-center gap-1 text-[11px]", row.state === "uncertain" ? "text-warning" : "text-muted-foreground")}
                data-testid="queued-message-status"
              >
                {row.state === "uncertain"
                  ? <AlertTriangle className="size-3" aria-hidden />
                  : row.state === "sending"
                    ? <Loader2 className="size-3 animate-spin" aria-hidden />
                    : <Clock className="size-3" aria-hidden />}
                {row.statusText}
              </span>
              <span className="ml-auto flex items-center gap-1">
                {row.canMoveUp && (
                  <Button type="button" size="sm" variant="ghost" className="h-6 w-6 p-0" aria-label="Move message up" disabled={busyId !== null}
                    data-testid="queued-message-up" onClick={() => void run(row.id, () => onMove(row.id, "up"))}>
                    <ArrowUp className="size-3" aria-hidden />
                  </Button>
                )}
                {row.canMoveDown && (
                  <Button type="button" size="sm" variant="ghost" className="h-6 w-6 p-0" aria-label="Move message down" disabled={busyId !== null}
                    data-testid="queued-message-down" onClick={() => void run(row.id, () => onMove(row.id, "down"))}>
                    <ArrowDown className="size-3" aria-hidden />
                  </Button>
                )}
                {row.canSendAgain && (
                  <Button type="button" size="sm" variant="secondary" className="h-6 px-2 text-[11px]" disabled={busyId !== null}
                    data-testid="queued-message-send-again" onClick={() => void run(row.id, () => onSendAgain(row.id))}>
                    <RotateCw className="mr-1 size-3" aria-hidden />
                    {SEND_AGAIN_LABEL}
                  </Button>
                )}
                {row.removeLabel && (
                  <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" disabled={busyId !== null}
                    aria-label={row.removeLabel === DISMISS_LABEL ? "Dismiss message" : "Remove message from the queue"}
                    data-testid="queued-message-remove" onClick={() => void run(row.id, () => onRemove(row.id))}>
                    <X className="mr-1 size-3" aria-hidden />
                    {row.removeLabel}
                  </Button>
                )}
              </span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
