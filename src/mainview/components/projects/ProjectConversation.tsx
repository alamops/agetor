import { useCallback, useEffect, useMemo, useState } from "react";
import { MessagesSquare } from "lucide-react";
import { ProjectChat, type ProjectChatProps } from "@/components/kanban/RunPanel";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { LeadHolds } from "./LeadHolds";
import { ChatTasksProvider, type TaskCardWiring } from "./ChatTaskCard";
import { type Crew, EARLIER_TASKS_ID } from "../../../shared/crew.ts";
import type { Task } from "../../../shared/types.ts";

export interface ProjectConversationProps extends Omit<ProjectChatProps, "crew" | "lead" | "empty"> {
  crew: Crew;
  /** The project's orchestrator as the task list has it: null before the list does. */
  lead: Task | null;
  /** Every task, and what the card of one needs. */
  tasks: Task[];
  taskCards: TaskCardWiring;
  onOpenSetup: () => void;
  onOpenSettingsHarnesses: () => void;
}

/**
 * The Conversation tab: the chat with the project's orchestrator. Opening it
 * makes the orchestrator when the project has none, because what is typed and
 * picked before the first message is kept on it.
 */
export function ProjectConversation({ crew, lead: listed, tasks, taskCards, onOpenSetup, onOpenSettingsHarnesses, onTaskFieldsChanged, ...shared }: ProjectConversationProps) {
  const [made, setMade] = useState<Task | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const lead = listed ?? made;
  const missing = lead === null;
  const crewId = crew.id;
  const make = useCallback(() => {
    setFailed(null);
    api.openCrewLead(crewId).then(setMade, (e: unknown) => setFailed(e instanceof Error ? e.message : String(e)));
  }, [crewId]);
  useEffect(() => {
    if (missing) make();
  }, [missing, make]);
  // The list may not have it yet, and a pick must show at once all the same.
  const changed = useCallback((taskId: string, fields: Partial<Task>) => {
    setMade((cur) => (cur && cur.id === taskId ? { ...cur, ...fields } : cur));
    onTaskFieldsChanged?.(taskId, fields);
  }, [onTaskFieldsChanged]);

  const noFolders = crew.folders.length === 0;
  const { name } = crew;
  const earlier = crewId === EARLIER_TASKS_ID;
  const runs = crew.autonomy === "run";
  const empty = useMemo(() => (
    <div className="flex flex-col items-center gap-2 px-6 py-16 text-center" data-testid="project-chat-empty">
      <MessagesSquare className="size-6 text-muted-foreground" aria-hidden />
      <p className="text-sm font-medium">{earlier ? "Your tasks from before are here" : `Talk about ${name}`}</p>
      {earlier && (
        <p className="max-w-md text-xs text-muted-foreground">
          Every task without a project of its own is in Tasks on the right, with its status, history and worktree. Go on with any of
          them there, as always. The orchestrator starts only when you write to it.
        </p>
      )}
      <p className="max-w-md text-xs text-muted-foreground">
        Say what you want done. The orchestrator reads the project's folders, {runs ? "starts" : "prepares"} a task for each piece of work on
        the right pipeline or Agent, and tells you how it goes. {runs ? "In Settings you can have it ask you first." : "Nothing starts before you press Run."}
      </p>
      {(noFolders || earlier) && (
        <Button size="sm" variant="outline" className="mt-2" onClick={onOpenSetup}>
          {noFolders ? "Add folders in Setup" : "Turn it off in Setup, for the board of 1.x"}
        </Button>
      )}
    </div>
  ), [name, earlier, runs, noFolders, onOpenSetup]);

  if (!lead) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-5">
        {failed ? (
          <Notice
            tone="danger"
            data-testid="project-chat-error"
            action={
              <div className="flex gap-1.5">
                <Button size="sm" variant="outline" onClick={onOpenSettingsHarnesses}>Harness settings</Button>
                <Button size="sm" variant="outline" onClick={make}>Try again</Button>
              </div>
            }
          >
            The conversation can't open: {failed}
          </Notice>
        ) : (
          <p role="status" className="text-xs text-muted-foreground">Opening the conversation…</p>
        )}
      </div>
    );
  }
  return (
    <ChatTasksProvider tasks={tasks} wiring={taskCards}>
      <LeadHolds crew={crew} lead={lead} tasks={tasks} onReview={taskCards.onReviewPipeline} onOpen={taskCards.onOpenAttention} openTaskId={taskCards.selectedTaskId} />
      <ProjectChat key={lead.id} crew={crew} lead={lead} empty={empty} onTaskFieldsChanged={changed} onOpenSettingsHarnesses={onOpenSettingsHarnesses} {...shared} />
    </ChatTasksProvider>
  );
}
