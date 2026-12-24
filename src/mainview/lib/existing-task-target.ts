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
import { findAtTokens } from "../../shared/at-refs.ts";
import { isMultiRepoTask } from "../../shared/multi-repo.ts";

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
 * pipeline's hidden step or helper (a pipeline is picked by its parent) nor a
 * project's orchestrator, which changes no files. Same
 * project first, then the busiest columns, newest first within each.
 */
export function existingTaskCandidates(tasks: Task[], projectPath: string | null): Task[] {
  const rank = (t: Task) => COLUMN_ORDER.indexOf(t.column);
  const sameProject = (t: Task) => taskTouchesProject(t, projectPath);
  return tasks
    .filter((t) => t.archivedAt == null && t.pipelineParentId == null && t.helperOfTaskId == null && t.crewLeadOf == null)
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

/**
 * True when project-relative paths mean the same files in `task`: a
 * single-repository task of the project's own folder. A multi-repository task
 * resolves paths from its workspace root, so it never qualifies, even when it
 * includes the project.
 */
export function taskInProject(
  task: Pick<Task, "workdir" | "repositories" | "multiRepo">,
  projectPath: string,
): boolean {
  return !isMultiRepoTask(task) && task.workdir === projectPath;
}

export interface ReferenceCheckOptions {
  /** The prompt the dialog seeded: `@` mentions in it (an issue's author, a
   *  quoted comment's) were written by the app and name people, not files. */
  seed?: string;
  /** The references were picked across several projects (the issue dialog's
   *  New task selection), so they are named for a multi-project workspace. */
  sourceMultiRepo?: boolean;
}

/**
 * The `@` tokens of `prompt` that may be file references: those the seed
 * didn't write. Counted per occurrence, so a token the user adds again after
 * the seed wrote it once (an issue body that already named `@src/a.ts`) still counts.
 */
export function fileReferenceTokens(prompt: string, seed = ""): string[] {
  const seeded = new Map<string, number>();
  for (const t of findAtTokens(seed)) {
    // Only a mention is exempt. The server expands every token of the sent
    // text against the recipient's folder, so a path-like one the provider
    // wrote (`See @README.md` in a quoted comment) still names a file.
    if (!isMentionToken(t.path)) continue;
    seeded.set(t.raw, (seeded.get(t.raw) ?? 0) + 1);
  }
  const out: string[] = [];
  for (const t of findAtTokens(prompt)) {
    const left = seeded.get(t.raw) ?? 0;
    if (left > 0) seeded.set(t.raw, left - 1);
    else out.push(t.raw);
  }
  return out;
}

/** A token that reads as a person (`@octocat`, `@app[bot`), not a path:
 *  no `/`, no `.`. */
function isMentionToken(path: string): boolean {
  return !/[/\\.]/.test(path);
}

/** The `@` tokens and attached reference paths the user had while two or
 *  more projects were selected: named for a multi-project workspace. */
export interface MultiProjectPicks {
  tokens: ReadonlySet<string>;
  refs: ReadonlySet<string>;
}

export const NO_MULTI_PROJECT_PICKS: MultiProjectPicks = { tokens: new Set(), refs: new Set() };

/** `picks` plus what the prompt and references hold now; the same object
 *  when nothing is new, so a state setter can skip a render. */
export function addMultiProjectPicks(
  picks: MultiProjectPicks,
  prompt: string,
  references: readonly { path: string }[],
): MultiProjectPicks {
  const tokens = findAtTokens(prompt).map((t) => t.raw).filter((raw) => !picks.tokens.has(raw));
  const refs = references.map((r) => r.path).filter((p) => !picks.refs.has(p));
  if (tokens.length === 0 && refs.length === 0) return picks;
  return { tokens: new Set([...picks.tokens, ...tokens]), refs: new Set([...picks.refs, ...refs]) };
}

/** `picks` without what the prompt and references no longer hold, so a
 *  reference removed and later added again from one project's listing is
 *  not taken for the old one. The same object when nothing was dropped. */
export function pruneMultiProjectPicks(
  picks: MultiProjectPicks,
  prompt: string,
  references: readonly { path: string }[],
): MultiProjectPicks {
  if (picks.tokens.size === 0 && picks.refs.size === 0) return picks;
  const present = new Set(findAtTokens(prompt).map((t) => t.raw));
  const paths = new Set(references.map((r) => r.path));
  const tokens = [...picks.tokens].filter((raw) => present.has(raw));
  const refs = [...picks.refs].filter((p) => paths.has(p));
  if (tokens.length === picks.tokens.size && refs.length === picks.refs.size) return picks;
  return { tokens: new Set(tokens), refs: new Set(refs) };
}

/** Whether a reference the user still has was picked across several
 *  projects. One added after the extra project was removed is not. */
export function keepsMultiProjectPicks(
  picks: MultiProjectPicks,
  prompt: string,
  seed: string,
  references: readonly { path: string }[],
): boolean {
  return (
    fileReferenceTokens(prompt, seed).some((raw) => picks.tokens.has(raw)) ||
    references.some((r) => picks.refs.has(r.path))
  );
}

/**
 * Why `@` tokens or attached references can't go to `dest`: they name this
 * project's files, and `dest` works in another folder, or they were picked
 * for a multi-project workspace. Null when there is no destination yet,
 * nothing references a file, or the paths line up.
 */
export function referencesBlockedReason(
  dest: Pick<Task, "workdir" | "repositories" | "multiRepo"> | null | undefined,
  projectPath: string | null | undefined,
  prompt: string,
  referenceCount: number,
  opts: ReferenceCheckOptions = {},
): string | null {
  if (!dest || !projectPath) return null;
  if (referenceCount === 0 && fileReferenceTokens(prompt, opts.seed).length === 0) return null;
  if (opts.sourceMultiRepo) {
    return "File references were picked across several projects, and a message goes to one task's folder. Remove them, or pick only this project.";
  }
  if (taskInProject(dest, projectPath)) return null;
  return "File references point at this project's files, but the task works in another folder (another project, or a multi-repository workspace). Remove them, or pick a single-project task of this project.";
}

/**
 * The task works on this project: in its folder, or as one of the
 * repositories of a multi-project task. Such tasks are listed first, under
 * "This project".
 */
export function taskTouchesProject(
  task: Pick<Task, "workdir" | "repositories">,
  projectPath: string | null | undefined,
): boolean {
  if (projectPath == null) return false;
  return task.workdir === projectPath || (task.repositories ?? []).some((r) => r.path === projectPath);
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

/**
 * The picker row's "where" line. A multi-project task names its projects
 * (this project first) and the branch it has checked out in this project, so
 * it reads as a task of this project too.
 */
export function existingTaskWhere(task: Task, projectPath: string | null | undefined): string {
  const lead = [isPipelineTask(task) ? "Pipeline" : null, columnLabel(task.column)];
  if (isMultiRepoTask(task)) {
    const repos = task.repositories ?? [];
    const own = projectPath != null ? repos.find((r) => r.path === projectPath) : undefined;
    const names = [...(own ? [own] : []), ...repos.filter((r) => r !== own)].map((r) => r.name || baseName(r.path));
    const projects = `${repos.length} projects: ${names.join(", ")}`;
    return [...lead, projects, own ? (own.checkoutBranch ?? own.branch) : null].filter(Boolean).join(" · ");
  }
  return [...lead, baseName(task.workdir), task.checkoutBranch ?? task.branch].filter(Boolean).join(" · ");
}

/** What the picker's search box matches for a task, project names included. */
export function existingTaskSearchText(task: Task): string {
  const repos = (task.repositories ?? []).map((r) => `${r.name} ${r.path} ${r.branch ?? ""}`);
  return [task.title, task.branch ?? "", task.workdir, ...repos].join(" ");
}
