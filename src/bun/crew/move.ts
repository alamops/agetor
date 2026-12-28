/** Move a task to another project (docs/architecture/crews.md#moving-a-task). */
import type { Task } from "../../shared/types.ts";
import { op, tasks } from "../db-async.ts";
import type { CrewMoveResult } from "../db-core/ops/crew-ops.ts";
import { announceCrew } from "../orchestrator.ts";
import { taskCame } from "./news.ts";
import { lookAtQueueSoon, withCrewLock } from "./queue.ts";

type Refused = Extract<CrewMoveResult, { ok: false }>;

/** `addedFolders`: what the project got with the task. */
export async function moveTaskToCrew(taskId: string, crewId: string): Promise<{ ok: true; task: Task; addedFolders: string[] } | Refused> {
  const before = await tasks.get(taskId);
  if (!before) return { ok: false, code: "not-found", error: "not found" };
  // Under the lock of the line it may stand in, so that line doesn't start it while it leaves.
  const moved = await withCrewLock(before.crewId ?? "", () => op("crew.moveTask", [taskId, crewId]));
  if (!moved.ok) return moved;
  if (moved.from !== crewId) {
    await taskCame(taskId);
    for (const id of [moved.from, crewId]) {
      if (id === null) continue;
      // A place can be free now where it was, and here it may start or has to wait.
      lookAtQueueSoon(id);
      void announceCrew(id);
    }
  }
  const task = await tasks.get(taskId);
  return task ? { ok: true, task, addedFolders: moved.addedFolders } : { ok: false, code: "not-found", error: "not found" };
}
