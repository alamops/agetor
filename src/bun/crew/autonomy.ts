/**
 * How far the orchestrator of a project goes by itself
 * (docs/architecture/crew-lead.md#starting-tasks): whether what it made starts
 * now, the texts from outside it read, and Stop all.
 */
import { createHash } from "node:crypto";
import type { Crew } from "../../shared/crew.ts";
import { quotaWithinReserve } from "../../shared/harness-limits.ts";
import type { CrewHold, Task } from "../../shared/types.ts";
import { agentProfiles, crews, harnessUsage, op, pipelines, tasks } from "../db-async.ts";
import type { OutsideText, StartVerdict } from "../db-core/ops/crew-run-ops.ts";
import { announceCrew, cancelLiveRunOfTask } from "../orchestrator.ts";
import { cancelPipelineRun } from "../pipeline-runner.ts";
import { projectTasks } from "./describe.ts";
import { withStartLock } from "./keyed-lock.ts";
import { leaveQueue, startOrQueue } from "./queue.ts";

type Started = Awaited<ReturnType<typeof startOrQueue>>;

/** The accounts a task that nobody started will use. */
async function harnessesOf(task: Task): Promise<string[]> {
  const pipeline = task.pipelineId ? await pipelines.get(task.pipelineId) : null;
  if (!pipeline) return [task.agent];
  const profiles = await Promise.all([...new Set(pipeline.graph.steps.flatMap((s) => s.agentProfileId ?? []))].map((id) => agentProfiles.get(id)));
  return [...new Set(profiles.flatMap((p) => p?.harness ?? []))];
}

async function quotaLow(crew: Crew, task: Task): Promise<boolean> {
  if (crew.quotaReserve === null) return false;
  const quotas = await Promise.all((await harnessesOf(task)).map((id) => harnessUsage.get(id)));
  return quotas.some((q) => quotaWithinReserve(q, crew.quotaReserve!, Date.now()));
}

/** Start a task the orchestrator made, unless something holds it. Runs under the project's start lock. `started` ends when
 *  the start has, and that can take as long as a checkout does. */
export async function startByItself(crew: Crew, task: Task): Promise<{ verdict: Exclude<StartVerdict, "start"> } | { started: Promise<Started> }> {
  const verdict = await op("crew.decideStart", [crew.id, task.id, await quotaLow(crew, task)]);
  void announceCrew(crew.id);
  return verdict === "start" ? { started: startOrQueue(task.id) } : { verdict };
}

/** Something changed that held tasks back: start the ones it no longer holds. */
function release(crewId: string, holds: CrewHold[]): Promise<void> {
  return withStartLock(crewId, async () => {
    for (const id of await op("crew.heldTasks", [crewId, holds])) {
      const [crew, task] = [await crews.get(crewId), await tasks.get(id)];
      if (!crew || !task) continue;
      const result = await startByItself(crew, task);
      // The row keeps the error, and the orchestrator is told.
      if ("started" in result) result.started.catch((err) => console.warn(`[agetor] starting task ${id} failed:`, err));
    }
  });
}

/** The user set other limits, or another way to start tasks. */
export const limitsChanged = (crewId: string): Promise<void> => release(crewId, ["starts", "quota"]);

/** Said to the orchestrator with a text the user has not trusted. */
export const OUTSIDE_WAITS =
  "This counts as text from outside. Until the user trusts it, with the button in this chat, every task you start waits for their OK and you can't write notes. "
  + "Prepare what is needed anyway, and say what waits.";

/** What a task writes, as a text from outside. The user is asked about it once, not for every answer. */
export const reportOf = (task: Task) => ({ label: `What the task "${task.title}" writes`, url: null, taskId: task.id, text: `task:${task.id}` });

/** Note a text before the orchestrator gets it. True when the user has not trusted it. */
export async function noteOutside(crewId: string, texts: (Omit<OutsideText, "digest"> & { text: string })[]): Promise<boolean> {
  if (texts.length === 0) return false;
  const open = await op("crew.readOutside", [crewId, texts.map(({ text, ...t }) => ({ ...t, digest: createHash("sha256").update(text).digest("hex").slice(0, 32) }))]);
  if (open) void announceCrew(crewId);
  return open;
}

/** The user trusts what was read. With nothing else waiting for that, what it held starts. False: nothing with these ids. */
export async function trustOutside(crewId: string, ids: string[]): Promise<boolean> {
  const { trusted, open } = await op("crew.trust", [crewId, ids]);
  if (trusted > 0) await announceCrew(crewId);
  if (trusted > 0 && !open) await release(crewId, ["outside"]);
  return trusted > 0;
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
  // Behind this lock no start of the orchestrator is halfway: it has either begun, or is refused.
  return withStartLock(crewId, async () => {
    const open = (await projectTasks(crewId)).filter((t) => t.archivedAt == null);
    // The line first, or a task that ends lets the next one in.
    const waited = new Set<string>();
    for (const t of open) if (t.crewQueuedAt != null && (await leaveQueue(t.id))) waited.add(t.id);
    const stopped = await Promise.all(open.map(async (t) => (t.pipelineRun ? !("error" in (await cancelPipelineRun(t.id))) : cancelLiveRunOfTask(t.id))));
    return open.filter((t, i) => stopped[i] || waited.has(t.id)).length;
  });
}
