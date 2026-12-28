/**
 * The queue of a v2 project (docs/architecture/crews.md#the-queue). A project
 * may limit how many of its tasks run at once. A start over the limit doesn't
 * fail: the task waits in Ready, and starts when a place is free.
 *
 * The line is the tasks' own `crew_queued_at`, so it survives a restart. This
 * module only decides when to look at it: after a start, after anything that
 * can free a place, and every few seconds while something waits, in case an
 * event was missed. Looking is cheap and changes nothing when nothing is free.
 */
import type { Crew, QueuedStart } from "../../shared/crew.ts";
import type { Task } from "../../shared/types.ts";
import { crews, op, tasks } from "../db-async.ts";
import { keyedLock } from "./keyed-lock.ts";
import {
  announceColumn,
  isTaskRunLive,
  launchesFrozen,
  startTask,
  startingTasks,
  subscribeGlobal,
} from "../orchestrator.ts";

type StartResult = Awaited<ReturnType<typeof startTask>>;

const RECHECK_MS = 5_000;

/** Crews with a task in line. */
const waitingCrews = new Set<string>();
/** Tasks this module is starting, until the row says how it went. They take a
 *  place, and a second look at the line must not start them again. */
const launching = new Set<string>();
const lookSoon = new Set<string>();
let recheck: ReturnType<typeof setInterval> | null = null;
let stopEvents: (() => void) | null = null;

/** One look or start at a time for each crew, so two of them can't both take
 *  the last place. */
export const withCrewLock = keyedLock();

/** Start a task that has a place. `startTask` claims the task before its first
 *  await, so the place is taken when this returns. */
function launch(crewId: string, taskId: string): Promise<StartResult> {
  launching.add(taskId);
  const settle = async (result: StartResult): Promise<StartResult> => {
    const error = "error" in result ? result : null;
    // This process is about to exit: the task keeps its place for the next one.
    if (error?.code !== "launches-frozen") {
      // A task that was started some other way meanwhile has not failed.
      const failed = error && !(await isTaskRunLive(taskId)) ? error.error : null;
      await op("crew.dequeue", [taskId, failed]);
    }
    return result;
  };
  return startTask(taskId)
    .then(settle, (err: unknown) => settle({ error: err instanceof Error ? err.message : String(err) }))
    .finally(() => {
      launching.delete(taskId);
      lookAtQueueSoon(crewId);
    });
}

/** Start whatever fits, first in line first. Runs under the crew's lock. */
async function pump(crewId: string): Promise<{ started: Map<string, Promise<StartResult>>; waiting: string[] }> {
  const started = new Map<string, Promise<StartResult>>();
  const inFlight = [...new Set([...startingTasks(), ...launching])];
  const state = await op("crew.queueState", [crewId, inFlight]);
  const waiting = state.waiting.filter((id) => !launching.has(id));
  if (!launchesFrozen()) {
    let free = state.maxParallel === null ? Infinity : state.maxParallel - state.busy.length;
    while (free > 0 && waiting.length > 0) {
      const taskId = waiting.shift()!;
      started.set(taskId, launch(crewId, taskId));
      free -= 1;
    }
  }
  if (waiting.length > 0) waitingCrews.add(crewId);
  else waitingCrews.delete(crewId);
  return { started, waiting };
}

/** Look at a crew's line soon. Several calls close together are one look. */
export function lookAtQueueSoon(crewId: string): void {
  if (lookSoon.has(crewId)) return;
  lookSoon.add(crewId);
  setTimeout(() => {
    if (!lookSoon.delete(crewId)) return;
    withCrewLock(crewId, async () => {
      const { started } = await pump(crewId);
      // The caller of these starts is long gone: the row keeps the error.
      for (const p of started.values()) p.catch((err) => console.warn(`[agetor] a queued start failed:`, err));
    }).catch((err) => console.warn(`[agetor] looking at the queue of project ${crewId} failed:`, err));
  }, 0);
}

/**
 * Start a task because someone asked for it. In a project with a limit it may
 * have to wait: then the answer is its place in line. Everything else goes
 * straight to `startTask`: a task without a project, one that runs already
 * (which refuses), and a project without a limit.
 */
export async function startOrQueue(taskId: string): Promise<StartResult | QueuedStart> {
  const task = await tasks.get(taskId);
  const crewId = task?.pipelineParentId ? null : task?.crewId;
  if (!crewId || (await isTaskRunLive(taskId))) return startTask(taskId);
  const answer = await withCrewLock(crewId, async (): Promise<{ start: Promise<StartResult> } | QueuedStart | null> => {
    // It was moved to another project while this waited: that one's line counts.
    if ((await tasks.get(taskId))?.crewId !== crewId) return null;
    const state = await op("crew.queueState", [crewId, [...new Set([...startingTasks(), ...launching])]]);
    const free = state.maxParallel === null || state.busy.length < state.maxParallel;
    // With a free place and nobody in line there is no reason to get in it.
    if (free && state.waiting.length === 0) return { start: launch(crewId, taskId) };
    if (launchesFrozen()) return { start: startTask(taskId) };
    const prev = await op("crew.enqueue", [taskId]);
    if (prev !== null) await announceColumn(taskId, "ready", prev);
    const { started, waiting } = await pump(crewId);
    const start = started.get(taskId);
    if (start) return { start };
    return { queued: true, position: waiting.indexOf(taskId) + 1 };
  });
  if (!answer) return startOrQueue(taskId);
  return "start" in answer ? answer.start : answer;
}

/** Whether the project already runs as many tasks as it may. A new start gets in line; work in a session that exists can't. */
export async function isFull(crew: Crew, task: Task): Promise<boolean> {
  if (crew.maxParallel === null) return false;
  const { busy } = await op("crew.queueState", [crew.id, startingTasks()]);
  return busy.length >= crew.maxParallel && !busy.includes(task.id);
}

/** Take a task out of the line. False when it wasn't in it. */
export async function leaveQueue(taskId: string): Promise<boolean> {
  const crewId = (await tasks.get(taskId))?.crewId;
  if (!crewId) return false;
  return withCrewLock(crewId, async () => !launching.has(taskId) && (await op("crew.dequeue", [taskId, null])));
}

/**
 * Begin to follow the lines, once, at boot: after every run of the last
 * session was picked up again, so one that is still alive keeps its place.
 */
export async function initCrewQueue(): Promise<void> {
  if (!stopEvents) {
    stopEvents = subscribeGlobal((e) => {
      if (e.kind === "run-status" || e.kind === "column") for (const crewId of waitingCrews) lookAtQueueSoon(crewId);
    });
    recheck = setInterval(() => {
      for (const crewId of waitingCrews) lookAtQueueSoon(crewId);
    }, RECHECK_MS);
    recheck.unref?.();
  }
  for (const crewId of await crews.waiting()) {
    waitingCrews.add(crewId);
    lookAtQueueSoon(crewId);
  }
}

/** Test-only: forget everything this process knows, as a new process would. */
export function __resetCrewQueueForTest(): void {
  stopEvents?.();
  stopEvents = null;
  if (recheck) clearInterval(recheck);
  recheck = null;
  waitingCrews.clear();
  lookSoon.clear();
}
