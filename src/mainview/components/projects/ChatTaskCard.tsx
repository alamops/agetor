import { createContext, useContext, useMemo, type ReactNode } from "react";
import { ChatAboutButton } from "@/components/kanban/ChatAboutButton";
import { TaskCard } from "@/components/kanban/TaskCard";
import { preparedQuote } from "@/lib/card-chat";
import { queuePlaces } from "@/lib/crews";
import { useMessageTarget } from "@/lib/message-target";
import { OwnSteps } from "./OwnSteps";
import { browserOwnerKey } from "../../../shared/browser.ts";
import { type CrewTaskNotice, isPrepared } from "../../../shared/crew-lead.ts";
import type { HarnessLimitState, HarnessStack, Task } from "../../../shared/types.ts";

/** What a task card needs from the app, wherever on the project screen it stands. */
export interface TaskCardWiring {
  homeDir: string;
  stacks: HarnessStack[];
  limitStates: HarnessLimitState[];
  selectedTaskId: string | null;
  menuTaskId: string | null;
  onStart: (t: Task) => void;
  onCancel: (t: Task) => void;
  onOpen: (t: Task) => void;
  onOpenAttention: (t: Task) => void;
  onReviewPipeline: (t: Task) => void;
  onMarkDone: (t: Task) => void;
  onContextMenu: (t: Task, pos: { x: number; y: number }) => void;
}

interface ChatTasks {
  byId: ReadonlyMap<string, Task>;
  places: ReadonlyMap<string, number>;
  wiring: TaskCardWiring;
}

const ChatTasksContext = createContext<ChatTasks | null>(null);

/** Gives the cards in a project's chat the tasks as they are now. A context, so
 *  a change of a task draws its card again and not the conversation. */
export function ChatTasksProvider({ tasks, wiring, children }: { tasks: Task[]; wiring: TaskCardWiring; children: ReactNode }) {
  const value = useMemo(
    () => ({ byId: new Map(tasks.map((t) => [t.id, t])), places: queuePlaces(tasks), wiring }),
    [tasks, wiring],
  );
  return <ChatTasksContext.Provider value={value}>{children}</ChatTasksContext.Provider>;
}

/** A task the orchestrator made, where it did: the card of the Tasks panel,
 *  live, why it is a task of its own, and the steps put together for it. */
export function ChatTaskCard({ notice }: { notice: CrewTaskNotice }) {
  const chat = useContext(ChatTasksContext);
  const task = chat?.byId.get(notice.taskId);
  if (!chat || !task) {
    // Archived, deleted, or so new that the list doesn't have it yet.
    return <p data-testid="chat-task-gone" className="py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">Made the task “{notice.title}”</p>;
  }
  const { selectedTaskId, menuTaskId, ...wiring } = chat.wiring;
  return (
    <div data-testid="chat-task" className="my-1 w-full max-w-sm space-y-1.5">
      <TaskCard
        {...wiring}
        task={task}
        queuePlace={chat.places.get(task.id) ?? null}
        isOpen={task.id === selectedTaskId}
        menuOpen={task.id === menuTaskId}
      />
      {task.crewReason && <p className="px-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{task.crewReason}</p>}
      <OwnSteps task={task} />
      {task.crewId && isPrepared(task) && <ChatAboutTask task={task} crewId={task.crewId} />}
    </div>
  );
}

/** While the task waits for the user to run it. */
function ChatAboutTask({ task, crewId }: { task: Task; crewId: string }) {
  const chat = useMessageTarget(browserOwnerKey({ kind: "crew", id: crewId }));
  return chat && !chat.blocked && <ChatAboutButton onClick={() => chat.chatAbout(`task:${task.id}`, preparedQuote(task))} />;
}
