import { useState } from "react";
import { Square } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm";
import { api } from "@/lib/api";
import { crewTasks, useCrews } from "@/lib/crews";
import type { Task } from "../../../shared/types.ts";

/** Ends every task of a project. It is there only while one works or waits in line. */
export function StopAll({ crewId, tasks }: { crewId: string; tasks: readonly Task[] }) {
  const confirm = useConfirm();
  const [stopping, setStopping] = useState(false);
  const leads = useCrews().crews.find((c) => c.id === crewId)?.leadOff === false;
  const busy = crewTasks(tasks, crewId).filter((t) => t.archivedAt == null && (t.column === "running" || t.crewQueuedAt != null)).length;
  if (busy === 0 && !stopping) return null;
  const stop = async () => {
    const ok = await confirm({
      title: "Stop everything in this project?",
      description: `${busy === 1 ? "The task that works or waits in line is" : `The ${busy} tasks that work or wait in line are`} stopped. ${busy === 1 ? "What it" : "What they"} did so far is kept.${
        leads ? " The orchestrator does nothing until you write to it." : ""}`,
      confirmLabel: "Stop all",
      variant: "destructive",
    });
    if (!ok) return;
    setStopping(true);
    try {
      await api.stopCrew(crewId);
    } catch (e) {
      toast.error("Couldn't stop everything", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setStopping(false);
    }
  };
  return (
    <Button size="sm" variant="outline" className="h-7 gap-1.5 px-2.5 text-xs text-danger hover:text-danger" blocked={stopping} onClick={() => void stop()} data-testid="project-stop-all">
      <Square className="size-3" aria-hidden /> {stopping ? "Stopping…" : "Stop all"}
    </Button>
  );
}
