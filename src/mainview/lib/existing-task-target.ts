/**
 * "Send to an existing task" for the Git dialog's agent actions (Review,
 * Reply, Fix checks, Address comments, Resolve conflicts, Work on an issue):
 * instead of creating a task, the seeded prompt is sent as a message to a task
 * the user already has. Pure helpers here; the picker and the send live in
 * `components/kanban/ExistingTaskTarget.tsx`
 * (docs/architecture/pr-reviews-and-comments.md, "Send to an existing task").
 */
import type { ColumnId, PipelineRunState, Run, Task } from "../../shared/types.ts";
import { isHumanStep } from "../../shared/pipeline.ts";

/** The board columns a task can sit in, in the order the picker groups them. */
const COLUMN_ORDER: ColumnId[] = ["running", "blocked", "review", "ready", "done", "backlog"];

const COLUMN_LABELS: Record<ColumnId, string> = {
  running: "Running",
  blocked: "Waiting for you",
  review: "Review",
  ready: "Ready",
  done: "Done",
  backlog: "Backlog",
};

export function columnLabel(column: ColumnId): string {
  return COLUMN_LABELS[column] ?? column;
}

/** A pipeline task: it carries a run state (the parent, never a hidden step). */
export function isPipelineTask(task: Pick<Task, "pipelineRun" | "pipelineId">): boolean {
  return task.pipelineRun != null || task.pipelineId != null;
}

/**
 * Whether a message can go to this task at all. A plain task needs a run to
 * address (one that never ran has no conversation to continue); a pipeline
 * needs a step that ran.
 */
export function existingTaskUnavailableReason(task: Task): string | null {
  if (isPipelineTask(task)) {
    return pipelineMessageTarget(task.pipelineRun ?? null) ? null : "No step of this pipeline has run yet";
  }
  if (!task.runId && !task.hasOpenableRun) return "This task hasn't run yet";
  return null;
}

/**
 * The tasks the picker offers: every task that is neither archived nor a
 * pipeline's hidden step or helper (a pipeline is picked by its parent). Same
 * project first, then the busiest columns, newest first within each.
 */
export function existingTaskCandidates(tasks: Task[], projectPath: string | null): Task[] {
  const rank = (t: Task) => COLUMN_ORDER.indexOf(t.column);
  const sameProject = (t: Task) =>
    projectPath != null && (t.workdir === projectPath || (t.repositories ?? []).some((r) => r.path === projectPath));
  return tasks
    .filter((t) => t.archivedAt == null && t.pipelineParentId == null && t.helperOfTaskId == null)
    .sort((a, b) => {
      const p = Number(sameProject(b)) - Number(sameProject(a));
      if (p !== 0) return p;
      const c = rank(a) - rank(b);
      if (c !== 0) return c;
      return b.updatedAt - a.updatedAt;
    });
}

export interface PipelineMessageTarget {
  /** The step task the message goes to. */
  taskId: string;
  stepId: string;
  /** The step's name in the run's snapshot, or null when the snapshot has none. */
  stepName: string | null;
  /** The step is running now (else it is the last one that ran). */
  running: boolean;
}

/**
 * Where a message to a pipeline goes: its agent that is running now (the
 * latest one, when parallel branches run), else the agent step that ran last.
 * A human step has no task and is never the target, even when the run sits on
 * it. Null when no agent step has a task yet.
 */
export function pipelineMessageTarget(run: PipelineRunState | null): PipelineMessageTarget | null {
  if (!run) return null;
  const steps = run.snapshot?.graph.steps ?? [];
  const nameOf = (stepId: string) => steps.find((s) => s.id === stepId)?.name ?? null;
  const agentStep = (stepId: string) => !isHumanStep(steps.find((s) => s.id === stepId));
  // A failed or stopped execution stays in `active` for Retry, so only one
  // whose history record hasn't ended is running.
  const live = (seq: number) => run.history.some((h) => h.seq === seq && h.endedAt == null);
  const active = [...run.active]
    .filter((a) => a.taskId && agentStep(a.stepId) && live(a.seq))
    .sort((a, b) => b.seq - a.seq)[0];
  if (active) return { taskId: active.taskId, stepId: active.stepId, stepName: nameOf(active.stepId), running: true };
  const last = [...run.history]
    .filter((h) => h.taskId != null && !h.human && agentStep(h.stepId))
    .sort((a, b) => b.seq - a.seq)[0];
  if (!last || !last.taskId) return null;
  return { taskId: last.taskId, stepId: last.stepId, stepName: nameOf(last.stepId), running: false };
}

/**
 * The run a message to `task` is addressed to: its live run, else its latest.
 * The server resumes the task's conversation from there (or queues behind a
 * running turn).
 */
export function messageRunId(task: Pick<Task, "runId">, runs: Pick<Run, "id">[]): string | null {
  return task.runId ?? runs[0]?.id ?? null;
}

/**
 * Whether the task's working directory is a checkout of `headRef`, so the
 * prompt can say it is already on the pull request's branch. A multi-repository
 * task's cwd is the workspace root, never a checkout. Only a branch observed
 * checked out counts: `checkoutBranch: null` may be a detached HEAD, so a task
 * with no positive observation takes the separate-worktree path.
 */
export function taskOnBranch(
  task: Pick<Task, "branch" | "checkoutBranch" | "workdir" | "multiRepo" | "repositories">,
  projectPath: string,
  headRef: string,
): boolean {
  if (task.multiRepo || (task.repositories ?? []).length > 1) return false;
  if (task.workdir !== projectPath) return false;
  return task.checkoutBranch === headRef;
}
