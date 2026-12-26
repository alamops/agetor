/** The comments agents pin on the pages of a pipeline's task, and who gets them (docs/architecture/browser.md#pinned-comments). */
import { samePage } from "../../shared/page-comment.ts";
import type { PipelineRunState } from "../../shared/types.ts";
import type { SavedPageComment } from "../db-core/browser.ts";
import { browser as saved, op, tasks } from "../db-async.ts";

/** Those of the run there is now: what an earlier one left is not for this one. */
const ofRun = (taskId: string, run: PipelineRunState): Promise<SavedPageComment[]> => saved.commentsOf(taskId, run.startedAt ?? 0);

/**
 * What a step that starts now is to be told: everything nobody has yet, but not what an agent that still works has written.
 * Steps that start side by side all get it.
 */
export async function commentsForStep(taskId: string, run: PipelineRunState, besideStepIds: readonly string[]): Promise<SavedPageComment[]> {
  const working = new Set<string | null>(run.active.map((a) => a.taskId));
  for (const h of run.history) if (working.has(h.taskId)) for (const d of h.delegations ?? []) for (const helper of d.helpers) working.add(helper.taskId);
  const beside = new Set(run.active.filter((a) => besideStepIds.includes(a.stepId)).map((a) => a.taskId));
  return (await ofRun(taskId, run)).filter((c) => !working.has(c.byTaskId) && (c.takenBy === null || beside.has(c.takenBy)));
}

/** What these helpers pinned, for the step that asked them. */
export async function commentsOfHelpers(taskId: string, run: PipelineRunState, helperIds: readonly string[]): Promise<SavedPageComment[]> {
  return (await ofRun(taskId, run)).filter((c) => c.takenBy === null && helperIds.includes(c.byTaskId));
}

export interface ShownComment extends SavedPageComment {
  n: number;
  with: string | null;
}

/** Those the user sees: nobody has them yet, or the step that has them still works. */
export async function shownComments(taskId: string): Promise<ShownComment[]> {
  const run = (await tasks.get(taskId))?.pipelineRun;
  if (!run) return [];
  const steps = new Map(run.active.map((a) => [a.taskId, run.snapshot?.graph.steps.find((s) => s.id === a.stepId)?.name ?? "A step"]));
  return (await ofRun(taskId, run))
    .filter((c) => c.takenBy === null || steps.has(c.takenBy))
    .map((c, i) => ({ ...c, n: i + 1, with: c.takenBy === null ? null : steps.get(c.takenBy)! }));
}

export const commentsOnPage = (comments: ShownComment[], url: string): ShownComment[] => comments.filter((c) => samePage(c.place.url, url));

export const takeComments = (comments: SavedPageComment[], stepTaskId: string): Promise<void> =>
  comments.length ? op("browser.takeComments", [comments.map((c) => c.id), stepTaskId]) : Promise.resolve();
