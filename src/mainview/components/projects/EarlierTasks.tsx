import { FolderKanban, History, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EARLIER_TASKS_NAME } from "../../../shared/crew.ts";

/** The middle of the screen for the tasks without a project: a view, not a
 *  project, so there is nothing to set up (docs/architecture/crews.md).
 *  `empty`: there is no task and no project at all yet. */
export function EarlierTasks({ empty, onNew }: { empty: boolean; onNew: () => void }) {
  const name = empty ? "Projects" : EARLIER_TASKS_NAME;
  const Icon = empty ? FolderKanban : History;
  return (
    <section aria-label={name} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-11 shrink-0 items-center border-b border-border/60 px-5">
        <h1 className="text-base font-semibold">{name}</h1>
      </header>
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <Icon className="size-6 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">{empty ? "Create your first project" : "Tasks without a project"}</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {empty
            ? "A project keeps folders, skills, pipelines and Agents together, for every task you start in it."
            : "They are all in the Tasks panel. Create a project to keep folders, skills, pipelines and Agents together for new ones."}
        </p>
        <Button size="sm" className="mt-2" onClick={onNew}>
          <Plus className="size-3.5" /> New project
        </Button>
      </div>
    </section>
  );
}
