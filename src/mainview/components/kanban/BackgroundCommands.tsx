import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Square, Terminal, Workflow } from "lucide-react";
import { api, type BackgroundTasksResponse } from "@/lib/api";
import {
  BACKGROUND_COMMANDS_HEADING,
  backgroundCommandRows,
  backgroundKindLabel,
  type BackgroundCommandRow,
} from "@/lib/background-commands";
import { Button } from "@/components/ui/button";

/** How often the list is read while the task has work in flight. The poll skips a tick while its last request is pending. */
const POLL_MS = 3000;

/**
 * The commands (and workflows) the task's agent host still runs in the
 * background, each with its own Stop. Read from `GET /tasks/:id/background-
 * tasks` while `enabled`; renders nothing when the host lists none. A stop
 * ends that item and leaves the main turn running.
 */
export function BackgroundCommands({ taskId, enabled }: { taskId: string; enabled: boolean }) {
  const [res, setRes] = useState<BackgroundTasksResponse | null>(null);
  const inFlight = useRef(false);
  const currentTask = useRef(taskId);
  currentTask.current = taskId;

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const asked = taskId;
    try {
      const next = await api.listBackgroundTasks(asked);
      if (currentTask.current === asked) setRes(next);
    } catch {
      // 404/409: no host serves the task here (any more). The list is gone with it.
      if (currentTask.current === asked) setRes(null);
    } finally {
      inFlight.current = false;
    }
  }, [taskId]);

  useEffect(() => {
    setRes(null);
    if (!enabled) return;
    void load();
    const t = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(t);
  }, [taskId, enabled, load]);

  const rows = enabled ? backgroundCommandRows(res) : [];
  return <BackgroundCommandsView taskId={taskId} rows={rows} onStopped={() => void load()} />;
}

/** The list itself, from rows. Split out so it renders without the poll. */
export function BackgroundCommandsView({
  taskId,
  rows,
  onStopped,
}: {
  taskId: string;
  rows: BackgroundCommandRow[];
  onStopped?: () => void;
}) {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  if (rows.length === 0) return null;

  const stop = async (row: BackgroundCommandRow) => {
    if (stopping.has(row.id)) return;
    setStopping((cur) => new Set(cur).add(row.id));
    try {
      await api.stopBackgroundTask(taskId, row.id);
      onStopped?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not stop it.");
    } finally {
      setStopping((cur) => {
        const next = new Set(cur);
        next.delete(row.id);
        return next;
      });
    }
  };

  return (
    <section
      aria-label={BACKGROUND_COMMANDS_HEADING}
      data-testid="background-commands"
      className="shrink-0 border-b border-border/60 px-3 py-2"
    >
      <h3 className="mb-1 text-[10px] uppercase tracking-wide text-muted-foreground">{BACKGROUND_COMMANDS_HEADING}</h3>
      <ul className="space-y-1">
        {rows.map((row) => (
          <li key={row.id} data-testid="background-command" data-background-id={row.id} className="flex items-center gap-2 text-xs">
            {row.kind === "workflow"
              ? <Workflow className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              : <Terminal className="size-3 shrink-0 text-muted-foreground" aria-hidden />}
            <span className="shrink-0 text-muted-foreground">{backgroundKindLabel(row.kind)}</span>
            <span className="min-w-0 flex-1 truncate font-mono" title={row.text}>{row.text}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 shrink-0 px-2 text-[11px]"
              aria-label={row.stopLabel}
              data-testid="background-command-stop"
              disabled={stopping.has(row.id)}
              onClick={() => void stop(row)}
            >
              <Square className="mr-1 size-3" aria-hidden />
              {stopping.has(row.id) ? "Stopping…" : "Stop"}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
