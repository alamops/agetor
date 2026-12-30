/**
 * `mark_done`: the orchestrator of a project reviewed the work of a task that
 * has finished, and moves it from Review to Done
 * (docs/architecture/crew-lead.md#when-a-task-is-done). It judges the work; what can be
 * checked without it is checked here. Nothing is deleted: the checkout, the
 * branch and the conversation stay, and the user can move the task back.
 */
import type { Crew } from "../../shared/crew.ts";
import { gitPlaceOf } from "../../shared/crew-follow.ts";
import { CREW_DONE_STATUS, LEAD_TOOLS } from "../../shared/crew-lead.ts";
import { repositoriesForTask } from "../../shared/multi-repo.ts";
import { inlineText, randomHandoffNonce } from "../../shared/pipeline.ts";
import type { Task } from "../../shared/types.ts";
import { type ToolAnswer, toolText } from "../agent-mcp.ts";
import { crews, tasks } from "../db-async.ts";
import * as host from "../git-host.ts";
import { listPendingForTask } from "../interactions.ts";
import { moveRestingTask, saveStatusLineQuietly } from "../orchestrator.ts";
import { commitsSince, getTaskDiff, hasUncommittedChanges, isMergedIntoDefaultBranch } from "../worktree.ts";
import { askers, closingRun, statusLabel } from "./describe.ts";
import { isWorking, pullStates } from "./follow.ts";
import { alreadyKnown } from "./news.ts";

const REASON_CHARS = 500;

export const MARK_DONE_ARGS = {
  type: "object",
  properties: {
    taskId: { type: "string", description: "The id of the task, as the list shows it." },
    reason: { type: "string", maxLength: REASON_CHARS, description: "What you checked and why nothing is left to do, in a sentence or two. The user reads it in the task." },
    unmerged: {
      type: "boolean",
      description: "Only when its changes are not merged and don't have to be: the user said that they are done with it, or other work took its place.",
    },
  },
  required: ["taskId", "reason"],
};

/** Whether the checkout has work of its own on top of each pull request that was merged; null when that can't be told. A
 *  squash leaves no commit of the task on the default branch, so only the pull request knows what went in. */
async function wentOnAfter(checkout: string, dir: string, merged: { url: string }[], crew: Crew): Promise<boolean | null> {
  if (crew.git.read === "off") return false;
  const more = await Promise.all(merged.map(async ({ url }) => {
    const place = gitPlaceOf(url);
    const pull = place && (await host.pullMergeability({ dir, number: place.number }).catch(() => null));
    return pull?.ok ? commitsSince(checkout, pull.headSha) : null;
  }));
  return more.includes(0) ? false : more.includes(null) ? null : true;
}

/** What of a task's work is not merged, in words; null when nothing is left out. */
async function notMerged(task: Task, crew: Crew): Promise<string | null> {
  const pulls = await pullStates(task, crew);
  const nonce = randomHandoffNonce();
  const open = pulls.find((p) => p.state === "open");
  if (open) return `its pull request ${inlineText(open.url, nonce)} is still open`;
  const unknown = pulls.find((p) => p.state === "unknown");
  if (unknown) return `it could not be found out whether its pull request ${inlineText(unknown.url, nonce)} is merged`;
  // Without a checkout of its own it worked in the user's folder, where its changes are already.
  if (task.isolation !== "worktree") return null;
  const repos = repositoriesForTask(task);
  for (const repo of repos) {
    if (!repo.worktreePath) continue;
    const where = repos.length > 1 ? ` in ${inlineText(repo.name, nonce)}` : "";
    const merged = (repo.prs ?? []).filter((pr) => pulls.some((p) => p.url === pr.url && p.state === "merged"));
    const { files, unknown } = await getTaskDiff(task, repos.length > 1 ? repo.name : null);
    // Without its base only what is not committed shows.
    if (files.length === 0 && !unknown && repo.baseRef) continue;
    const dirty = await hasUncommittedChanges(repo.worktreePath);
    // Its checkout is gone, and what it was for is merged.
    if (dirty === null && merged.length > 0) continue;
    if (dirty === false) {
      if (await isMergedIntoDefaultBranch(repo.worktreePath)) continue;
      const more = merged.length > 0 ? await wentOnAfter(repo.worktreePath, repo.path, merged, crew) : true;
      if (more === false) continue;
      if (more === null) return `it could not be found out whether it changed more${where} after its pull request was merged`;
    }
    if (merged.length > 0) return `${dirty ? "its checkout has changes that are not committed" : "it changed more after its pull request was merged"}${where}`;
    if (files.length === 0) return `it could not be found out what it changed${where}`;
    return `it changed ${files.length} file${files.length === 1 ? "" : "s"}${where}, and that is not merged`;
  }
  return null;
}

/** Why it can't be done as it stands, whatever the orchestrator thinks of the work. */
async function notFinished(task: Task, crew: Crew): Promise<string | null> {
  if (task.archivedAt != null) return "it is archived";
  if (task.column === "done") return "it is in Done already";
  if (await isWorking(task)) return "it is at work or in line";
  if (askers(task).some((id) => listPendingForTask(id).length > 0)) return "it asks the user something";
  if (task.pipelineRun && task.pipelineRun.status !== "done") return "its pipeline has not finished";
  if (task.column !== "review") return `only a task in Review can be done, and it is in ${statusLabel(task)}`;
  if (crew.actions.some((a) => a.taskId === task.id)) return "something about it waits for the user, on a card in this chat";
  return null;
}

export async function markDone(args: Record<string, unknown>, crew: Crew): Promise<ToolAnswer> {
  const reason = typeof args.reason === "string" ? args.reason.replace(/\s+/g, " ").trim() : "";
  if (!reason) return toolText("reason is required", true);
  if (reason.length > REASON_CHARS) return toolText(`reason must be ${REASON_CHARS} characters or fewer`, true);
  if (crew.pausedAt !== null) return toolText("The user stopped everything in this project: do nothing until they write to you.", true);
  // Such a text could be what says that the work is right.
  if (crew.outside.length > 0) return toolText("You read text from outside that the user has not trusted, so no task can be marked as done now. Say in the chat which ones you would, and do it once they trust it.", true);
  const task = await tasks.get(typeof args.taskId === "string" ? args.taskId.trim() : "");
  if (!task || task.crewId !== crew.id || task.pipelineParentId) return toolText(`this project has no task with that id; ${LEAD_TOOLS.listTasks.name} shows the ids`, true);
  const nothing = (why: string): ToolAnswer => toolText(`Nothing was done: ${why}.`, true);
  const early = await notFinished(task, crew);
  if (early) return nothing(early);
  if (args.unmerged !== true) {
    const left = await notMerged(task, crew);
    if (left) {
      return nothing(`${left}. Leave it in Review until it is merged, or until the user says what should become of it. If they said that they are done with it, or other work took its place, call this again with \`unmerged\``);
    }
  }
  // Looking takes a moment: the user can have stopped everything meanwhile, or the task can wait for them now.
  const now = await crews.get(crew.id);
  const fresh = await tasks.get(task.id);
  if (!now || now.pausedAt !== null || now.outside.length > 0 || !fresh || (await notFinished(fresh, now))) return nothing("something changed just now. Look at it again");
  if (!(await moveRestingTask(task.id, "done", { columnIn: ["review"], runId: task.runId ?? null, notArchived: true }))) return nothing("it changed just now. Look at it again");
  await alreadyKnown(task.id);
  const run = await closingRun(fresh);
  if (run) await saveStatusLineQuietly(run.id, run.taskId, `${CREW_DONE_STATUS}${reason}`);
  return toolText("It is in Done. Its checkout, branch and conversation stay, and it goes on when somebody writes to it.");
}
