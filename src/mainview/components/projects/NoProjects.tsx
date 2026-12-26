import { FolderKanban, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";

/** The middle of the screen while there is no project yet (docs/architecture/crews.md#the-screen). */
export function NoProjects({ onNew }: { onNew: () => void }) {
  return (
    <section aria-label="Projects" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-11 shrink-0 items-center border-b border-border/60 px-5">
        <h1 className="text-base font-semibold">Projects</h1>
      </header>
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <FolderKanban className="size-6 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">Create your first project</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          A project is one or more folders and an orchestrator you talk to about them. It makes the tasks and picks who does each one.
        </p>
        <Button size="sm" className="mt-2" onClick={onNew}>
          <Plus className="size-3.5" /> New project
        </Button>
      </div>
    </section>
  );
}
