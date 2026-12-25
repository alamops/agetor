import { isMultiRepoTask } from "../shared/multi-repo.ts";
import type { GitHubListItem, TaskPr } from "../shared/types.ts";
import { tasks } from "./db-async.ts";

/**
 * Append a pull request to the `prs` of the task it was opened for, so the run
 * panel can show a durable "View PR" link across restarts. Best-effort, and
 * never throws: the pull request exists already.
 *
 * Archived tasks are frozen, and `dir` must be a folder of the task, so that a
 * stale or mistargeted id can't stamp an unrelated one. A task can have
 * several: one per branch, one per repository. The same URL is kept once.
 */
export async function recordTaskPr(taskId: string, dir: string, item: Pick<GitHubListItem, "htmlUrl" | "number"> | undefined, head: string, base: string): Promise<void> {
  try {
    const task = await tasks.get(taskId);
    if (!task || task.archivedAt != null || !item?.htmlUrl) return;
    const entry: TaskPr = {
      url: item.htmlUrl,
      // The names the forge was sent (`create*Pull` trims them).
      head: head.trim(),
      base: base.trim(),
      number: typeof item.number === "number" ? item.number : null,
      createdAt: Date.now(),
    };
    if (isMultiRepoTask(task)) {
      // Only the entry of that repository, by its worktree before its name. `task.prs` stays empty: there is no single PR.
      const repo = (task.repositories ?? []).find((r) => r.worktreePath === dir || r.path === dir);
      if (repo) await tasks.appendRepositoryPr(task.id, repo.name, entry);
    } else if (task.workdir === dir || task.worktreePath === dir) {
      await tasks.appendPr(task.id, entry);
    }
  } catch (err) {
    console.warn(`[agetor] failed to record the pull request for task ${taskId}:`, err);
  }
}
