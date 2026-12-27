/**
 * How far the orchestrator of a project goes by itself
 * (docs/architecture/crew-lead.md#starting-tasks): whether what it made starts
 * now, the texts from outside it read, and Stop all. What it does with a task
 * that exists is in `actions.ts`.
 */
import { createHash } from "node:crypto";
import type { Crew } from "../../shared/crew.ts";
import { quotaWithinReserve } from "../../shared/harness-limits.ts";
import { hasOwnSteps } from "../../shared/pipeline.ts";
import { agentSteps } from "../../shared/crew-steps.ts";
import type { PipelineGraph, Task } from "../../shared/types.ts";
import { agentProfiles, crews, harnessUsage, op, pipelines, tasks } from "../db-async.ts";
import type { OutsideText, StartVerdict } from "../db-core/ops/crew-run-ops.ts";
import { announceCrew, cancelLiveRunOfTask, stopTaskAndQueue } from "../orchestrator.ts";
import { cancelPipelineRun } from "../pipeline-runner.ts";
import { projectTasks } from "./describe.ts";
import { withStartLock } from "./keyed-lock.ts";
import { leaveQueue, startOrQueue } from "./queue.ts";

type Started = Awaited<ReturnType<typeof startOrQueue>>;

/** The steps of a pipeline task: those it runs, or before its first run those of the saved pipeline. */
const graphOf = async (task: Task): Promise<PipelineGraph | null> =>
  task.pipelineRun?.snapshot?.graph ?? (task.pipelineId ? ((await pipelines.get(task.pipelineId))?.graph ?? null) : null);

/** The accounts a task uses. */
async function harnessesOf(task: Task): Promise<string[]> {
  const graph = await graphOf(task);
  if (!graph) return [task.agent];
  const profiles = await Promise.all([...new Set(graph.steps.flatMap((s) => s.agentProfileId ?? []))].map((id) => agentProfiles.get(id)));
  return [...new Set(profiles.flatMap((p) => p?.harness ?? []))];
}

/** Whether an account this task runs on has only the quota left that the project keeps free. */
export async function quotaLow(crew: Crew, task: Task): Promise<boolean> {
  if (crew.quotaReserve === null) return false;
  const quotas = await Promise.all((await harnessesOf(task)).map((id) => harnessUsage.get(id)));
  return quotas.some((q) => quotaWithinReserve(q, crew.quotaReserve!, Date.now()));
}

/** Start a task the orchestrator made, unless something holds it. Runs under the project's start lock. `started` ends when
 *  the start has, and that can take as long as a checkout does. */
export async function startByItself(crew: Crew, task: Task): Promise<{ verdict: Exclude<StartVerdict, "start"> } | { started: Promise<Started> }> {
  const graph = await graphOf(task);
  const verdict = await op("crew.decideStart", [crew.id, task.id, { quotaLow: await quotaLow(crew, task), agents: graph ? agentSteps(graph) : 1, own: hasOwnSteps(task) }]);
  void announceCrew(crew.id);
  return verdict === "start" ? { started: startOrQueue(task.id) } : { verdict };
}

/** Said to the orchestrator with a text the user has not trusted. */
export const OUTSIDE_WAITS =
  "This counts as text from outside. Until the user trusts it, with the button in this chat, every task you start waits for their OK, as does what you send to a task or do in Git, and you can't write notes. "
  + "Prepare what is needed anyway, and say what waits.";

/** What a task writes, as a text from outside. The user is asked about it once, not for every answer. */
export const reportOf = (task: Task) => ({ label: `What the task "${task.title}" writes`, url: null, taskId: task.id, text: `task:${task.id}` });

export const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Note a text before the orchestrator gets it. True when the user has not trusted it. */
export async function noteOutside(crewId: string, texts: (Omit<OutsideText, "digest"> & { text: string })[]): Promise<boolean> {
  if (texts.length === 0) return false;
  const open = await op("crew.readOutside", [crewId, texts.map(({ text, ...t }) => ({ ...t, digest: digestOf(text) }))]);
  if (open) void announceCrew(crewId);
  return open;
}

/**
 * Stop all: end every task of a project and the turn of its orchestrator,
 * which rests until the user writes to it. Answers how many tasks were at work
 * or in line.
 */
export async function stopEverything(crewId: string): Promise<number> {
  await op("crew.pause", [crewId]);
  await announceCrew(crewId);
  const lead = await tasks.leadOf(crewId);
  if (lead) await cancelLiveRunOfTask(lead.id);
  const ended = new Set<string>();
  const sweep = async (): Promise<void> => {
    // One it ended before and that works again was started by the user meanwhile.
    const open = (await projectTasks(crewId)).filter((t) => t.archivedAt == null && !ended.has(t.id));
    // The line first, or a task that ends lets the next one in.
    for (const t of open) if (t.crewQueuedAt != null && (await leaveQueue(t.id))) ended.add(t.id);
    await Promise.all(open.map(async (t) => {
      if (t.pipelineRun ? !("error" in (await cancelPipelineRun(t.id))) : await stopTaskAndQueue(t.id)) ended.add(t.id);
    }));
  };
  // What works now is not kept waiting by a start that is halfway, which can take minutes: it may fetch a branch.
  await sweep();
  // Behind this lock none is: it has either begun, or is refused.
  await withStartLock(crewId, sweep);
  return ended.size;
}
