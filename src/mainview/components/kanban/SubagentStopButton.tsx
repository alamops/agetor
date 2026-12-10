import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Square } from "lucide-react";
import { api } from "@/lib/api";
import { canStopSubagentTab, stopSubagentLabel } from "@/lib/subagent-tabs";
import { cn } from "@/lib/utils";
import type { Subagent } from "../../../shared/types.ts";

/**
 * "Stop" for one running tab: ends only that item and leaves the main turn
 * running (docs/specs/session-survival.md, "Stop"; `POST /tasks/:id/subagents/
 * :subId/stop`). A sibling of the tab button, never inside it: a button inside
 * a button is invalid and a click would also select the tab. Renders nothing
 * where the harness cannot stop one item alone (`canStopSubagentTab`).
 *
 * The tab strip's 2 s poll flips the tab to finished once the host reports it
 * ended, so a successful stop changes nothing here besides re-enabling the
 * button. A refusal (409: this harness cannot, 503: reconnecting, 502: the host
 * did not take the command) is shown as the server worded it.
 */
export function SubagentStopButton({ taskId, subagent }: { taskId: string; subagent: Subagent }) {
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (!canStopSubagentTab(subagent)) return null;
  const label = stopSubagentLabel(subagent);

  const stop = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.stopSubagent(taskId, subagent.id);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not stop it.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <button
      type="button"
      data-testid="subagent-stop"
      data-subagent-id={subagent.id}
      aria-label={label}
      title={label}
      disabled={busy}
      onClick={() => void stop()}
      className={cn(
        "flex shrink-0 items-center rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
      )}
    >
      <Square className="size-3" aria-hidden />
    </button>
  );
}
