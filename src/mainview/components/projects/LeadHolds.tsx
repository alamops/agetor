import { useState, type ReactNode } from "react";
import { CirclePause, MessageCircleQuestion, ShieldAlert, UserCheck } from "lucide-react";
import { ExternalLink } from "@/components/kanban/md-components";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { api } from "@/lib/api";
import { crewTasks, decideAction, trustOutside } from "@/lib/crews";
import { outgoingSteps, stepNameById } from "../../../shared/pipeline.ts";
import type { Crew, CrewAction } from "../../../shared/crew.ts";
import { ACTION_HELD_TEXT, actionText } from "../../../shared/crew-lead.ts";
import type { PipelineHumanStep, Task } from "../../../shared/types.ts";

/** Texts listed by name; the others are counted. */
const LISTED = 5;

interface Props {
  crew: Crew;
  tasks: readonly Task[];
  /** Open the review of a task's pipeline. */
  onReview: (task: Task) => void;
}

/** Above the chat: what waits for the person, and why the orchestrator starts nothing by itself now. */
export function LeadHolds({ crew, tasks, onReview }: Props) {
  // A review handed over waits for the person only while the orchestrator can't decide.
  const decides = (t: Task) =>
    crew.pausedAt === null && crew.outside.length === 0 && crew.pipelines.some((p) => p.pipelineId === t.pipelineId && p.leadReviews);
  const reviews = crewTasks(tasks, crew.id).flatMap((task) => {
    if (task.archivedAt != null || decides(task)) return [];
    return (task.pipelineRun?.humanSteps ?? []).filter((g) => !crew.actions.some((a) => a.kind === "review" && a.taskId === task.id && a.seq === g.seq)).map((gate) => ({ task, gate }));
  });
  if (crew.pausedAt === null && crew.outside.length === 0 && crew.actions.length === 0 && reviews.length === 0) return null;
  return (
    <div className="max-h-[45%] shrink-0 space-y-2 overflow-y-auto px-5 pt-3" data-testid="lead-holds">
      {crew.pausedAt !== null && (
        <Notice tone="muted" role="status" icon={<CirclePause className="size-3.5" />} data-testid="lead-paused">
          You stopped everything. The orchestrator does nothing until you write to it.
        </Notice>
      )}
      {crew.outside.length > 0 && <Outside crew={crew} />}
      {crew.actions.map((a) => <Action key={a.id} crewId={crew.id} action={a} />)}
      {reviews.map(({ task, gate }) => <Review key={`${task.id}:${gate.seq}`} task={task} gate={gate} onOpen={() => onReview(task)} />)}
    </div>
  );
}

/** Runs what a button does, one at a time. `failed` is why the last one did not go through. */
function useSaving(): { saving: boolean; failed: ReactNode; save: (run: () => Promise<unknown>) => void } {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = (run: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    run().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setSaving(false));
  };
  return { saving, save, failed: error && <p role="alert" className="text-danger [overflow-wrap:anywhere]">That did not work: {error}</p> };
}

const BTN = "h-7 text-xs";

function Outside({ crew: { id, outside } }: { crew: Crew }) {
  const { saving, failed, save } = useSaving();
  return (
    <Notice
      tone="warning"
      role="status"
      icon={<ShieldAlert className="size-3.5" />}
      data-testid="lead-outside"
      // Exactly what is on the screen: a text that is read meanwhile is asked about by itself.
      action={<Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => save(() => trustOutside(id, outside.map((o) => o.id)))} data-testid="lead-outside-trust">Trust {outside.length === 1 ? "it" : "them"}</Button>}
    >
      <p>
        The orchestrator read text that others wrote, and such text can hide instructions. Until you trust it, new tasks and what it sends to a
        task wait for your OK, and the project's notes stay as they are.
      </p>
      <ul className="list-disc space-y-0.5 pl-4">
        {outside.slice(0, LISTED).map((o) => (
          <li key={o.id} className="[overflow-wrap:anywhere]">{o.url ? <ExternalLink href={o.url}>{o.label}</ExternalLink> : o.label}</li>
        ))}
        {outside.length > LISTED && <li>{outside.length - LISTED} more</li>}
      </ul>
      {failed}
    </Notice>
  );
}

const YES: Record<CrewAction["kind"], string> = { message: "Send", retry: "Try again", review: "Allow" };

/** Something the orchestrator wants to do with a task, word for word. */
function Action({ crewId, action }: { crewId: string; action: CrewAction }) {
  const { saving, failed, save } = useSaving();
  const decide = (allow: boolean) => save(() => decideAction(crewId, action.id, allow));
  return (
    <Notice
      tone="warning"
      role="status"
      icon={<MessageCircleQuestion className="size-3.5" />}
      data-testid="lead-action"
      action={
        <div className="flex gap-1.5">
          <Button size="sm" variant="ghost" className={BTN} blocked={saving} onClick={() => decide(false)} data-testid="lead-action-no">Don't</Button>
          <Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => decide(true)} data-testid="lead-action-yes">{YES[action.kind]}</Button>
        </div>
      }
    >
      <p className="font-medium [overflow-wrap:anywhere]">The orchestrator wants to {actionText(action)}{action.next.length > 0 && `, and go on with ${action.next.join(", ")}`}</p>
      {action.text && (
        <p className="max-h-40 overflow-y-auto whitespace-pre-wrap border-l-2 border-border pl-2 [overflow-wrap:anywhere]" tabIndex={0} data-testid="lead-action-text">{action.text}</p>
      )}
      <p className="text-muted-foreground">It asks because {ACTION_HELD_TEXT[action.held]}.</p>
      {failed}
    </Notice>
  );
}

/** A step of a task's pipeline where the person decides. */
function Review({ task, gate, onOpen }: { task: Task; gate: PipelineHumanStep; onOpen: () => void }) {
  const { saving, failed, save } = useSaving();
  const graph = task.pipelineRun?.snapshot?.graph;
  const step = graph?.steps.find((s) => s.id === gate.stepId);
  if (!graph || !step) return null;
  const last = gate.arrivals.at(-1);
  // Where the pipeline goes on is chosen in the review itself.
  const choice = step.transition === "choose" && outgoingSteps(graph, step.id).length > 1;
  return (
    <Notice
      tone="info"
      role="status"
      icon={<UserCheck className="size-3.5" />}
      data-testid="lead-review"
      action={
        <div className="flex gap-1.5">
          <Button size="sm" variant="ghost" className={BTN} onClick={onOpen} data-testid="lead-review-open">Review</Button>
          {!choice && (
            <Button size="sm" variant="outline" className={BTN} blocked={saving} onClick={() => save(() => api.reviewPipeline(task.id, { stepId: gate.stepId, seq: gate.seq, decision: "accept" }))} data-testid="lead-review-accept">Accept</Button>
          )}
        </div>
      }
    >
      <p className="font-medium [overflow-wrap:anywhere]">“{task.title}” waits for you at {step.name}</p>
      {last?.handoff && <p className="line-clamp-4 [overflow-wrap:anywhere]">{stepNameById(graph, last.fromStepId)}: {last.handoff.summary}</p>}
      {failed}
    </Notice>
  );
}
