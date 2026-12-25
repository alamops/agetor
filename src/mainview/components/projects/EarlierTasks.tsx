import { FolderKanban, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EARLIER_TASKS_NAME } from "../../../shared/crew.ts";

/** The middle of the screen for the tasks without a project: a view, not a
 *  project, so there is nothing to set up and nobody to talk to
 *  (docs/architecture/crews.md). `board` is null while there is no task and no
 *  project at all yet. */
export function EarlierTasks({ board, onNew }: { board: React.ReactNode; onNew: () => void }) {
  const name = board ? EARLIER_TASKS_NAME : "Projects";
  return (
    <section aria-label={name} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-11 shrink-0 items-center border-b border-border/60 px-5">
        <h1 className="text-base font-semibold">{name}</h1>
      </header>
      {board ?? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
          <FolderKanban className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">Create your first project</p>
          <p className="max-w-sm text-xs text-muted-foreground">
            A project keeps folders, skills, pipelines and Agents together, for every task you start in it.
          </p>
          <Button size="sm" className="mt-2" onClick={onNew}>
            <Plus className="size-3.5" /> New project
          </Button>
        </div>
      )}
    </section>
  );
}
