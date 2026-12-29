/**
 * What the agents of a project's tasks ask the person: the cards of their
 * panels, for the project's chat (docs/architecture/crew-lead.md#what-tasks-ask).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type PendingInteraction } from "@/lib/api";
import { bootstrapPendingInteractions } from "@/lib/merge-pending-interaction";
import { subscribePipelineGlobalEvents } from "@/lib/pipeline-events";
import { stepNameById } from "../../shared/pipeline.ts";
import type { InboxCard } from "../../shared/interactions-inbox.ts";
import type { Task } from "../../shared/types.ts";

export interface TaskAsk {
  card: PendingInteraction;
  /** The task the person knows: the pipeline's, for a card of one of its steps. */
  task: Task;
  /** The step that asks, in a pipeline. */
  step: string | null;
}

/** The cards that belong to `tasks`, in the order they came. The one of the task that is open is left out: its panel has it,
 *  and the same card can't be filled in twice at once. */
export function asksOf(cards: readonly InboxCard<PendingInteraction>[], tasks: readonly Task[], openTaskId: string | null): TaskAsk[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return cards.flatMap((card) => {
    const task = byId.get(card.parentTaskId);
    if (!task || task.archivedAt != null || (openTaskId !== null && (card.taskId === openTaskId || task.id === openTaskId))) return [];
    const run = task.pipelineRun;
    const at = run?.active.find((a) => a.taskId === card.taskId);
    return [{ card, task, step: at && run?.snapshot ? stepNameById(run.snapshot.graph, at.stepId) : null }];
  });
}

/** `next`, with the objects of `cur` for what did not change, so a card that is being answered isn't rendered for nothing. */
function keepSame<T extends { id: string }>(cur: readonly T[], next: readonly T[]): T[] {
  const had = new Map(cur.map((c) => [c.id, c]));
  return next.map((c) => {
    const before = had.get(c.id);
    return before && JSON.stringify(before) === JSON.stringify(c) ? before : c;
  });
}

/** What the tasks of a project ask now. `tasks` are those of the project. `onResolved` takes an answered card away at once. */
export function useTaskAsks(tasks: readonly Task[], openTaskId: string | null): { asks: TaskAsk[]; onResolved: (id: string) => void } {
  const [cards, setCards] = useState<InboxCard<PendingInteraction>[]>([]);
  /** Bumped by an event that can change them. */
  const [heard, setHeard] = useState(0);
  const shown = useRef(false);
  shown.current = cards.length > 0;
  /** An answer to a request that was under way may still have these. */
  const gone = useRef(new Set<string>());
  const onResolved = useCallback((id: string) => {
    gone.current.add(id);
    setCards((cur) => cur.filter((c) => c.id !== id));
  }, []);

  useEffect(() => subscribePipelineGlobalEvents((e) => {
    if (e.kind === "interaction") {
      if (e.state === "pending") gone.current.delete(e.interactionId);
      else onResolved(e.interactionId);
      setHeard((n) => n + 1);
    } else if (e.kind === "run-status" && shown.current) {
      // A card of a turn that has ended can stay, and is answered in another way then.
      setHeard((n) => n + 1);
    }
  }), [onResolved]);

  // The counts find what the events of a dropped stream would have said.
  const counts = tasks.filter((t) => t.pendingInteractionCount > 0).map((t) => `${t.id}:${t.pendingInteractionCount}`).join();
  useEffect(
    () => bootstrapPendingInteractions(api.listPendingInbox, (inbox) => setCards((cur) => keepSame(cur, inbox.cards.filter((c) => !gone.current.has(c.id))))),
    [counts, heard],
  );

  const asks = useMemo(() => asksOf(cards, tasks, openTaskId), [cards, tasks, openTaskId]);
  return { asks, onResolved };
}
