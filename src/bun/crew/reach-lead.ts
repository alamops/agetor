/**
 * `message_orchestrator`: how the agent of a task, or of a step of its
 * pipeline, writes to the orchestrator of its project while it works
 * (docs/architecture/crew-lead.md#messages-from-tasks). The message is news
 * (`news.ts`), and the answer comes back through `message_task`.
 */
import { type Crew, leadRests } from "../../shared/crew.ts";
import { LEAD_MESSAGE_LIMITS, NOBODY_READS } from "../../shared/crew-lead.ts";
import type { Task } from "../../shared/types.ts";
import { type ToolAnswer, toolText } from "../agent-mcp.ts";
import { op, runs, tasks } from "../db-async.ts";
import { listens, tellNew } from "./news.ts";

export const REACH_LEAD_ARGS = {
  type: "object",
  properties: {
    message: {
      type: "string",
      maxLength: LEAD_MESSAGE_LIMITS.chars,
      description: "What it has to know or decide, complete in itself: it does not see your work. With a question, say what you suggest.",
    },
  },
  required: ["message"],
};

/** Whether the orchestrator of a project can be written to: it is on, and somebody has talked to it. */
export const hasEar = async (crew: Crew): Promise<boolean> => !leadRests(crew) && listens(await tasks.leadOf(crew.id));

/** `who` is the task the user sees, `speaker` the one whose agent writes: a step for a pipeline. */
export async function reachLead(args: Record<string, unknown>, crew: Crew, { who, speaker }: { who: Task; speaker: Task }): Promise<ToolAnswer> {
  const text = typeof args.message === "string" ? args.message.trim() : "";
  if (!text) return toolText("message is required", true);
  if (text.length > LEAD_MESSAGE_LIMITS.chars) return toolText(`message must be ${LEAD_MESSAGE_LIMITS.chars} characters or fewer`, true);
  if (!(await hasEar(crew))) return toolText(NOBODY_READS, true);
  const run = await runs.latestForTask(speaker.id);
  // What a stopped agent left running can still call.
  if (!run || run.status === "cancelled") return toolText("this task is not at work", true);
  const step = who.pipelineRun?.snapshot?.graph.steps.find((s) => s.id === speaker.pipelineStepId)?.name ?? null;
  const saved = await op("crew.saveTaskMessage", [{ crewId: crew.id, taskId: who.id, runId: run.id, step, text }, LEAD_MESSAGE_LIMITS.perRun]);
  if (saved === "many") return toolText(`You wrote ${LEAD_MESSAGE_LIMITS.perRun} times in this turn, which is as often as you can. Go on, and say the rest in your answer.`, true);
  if (saved === "saved") tellNew(crew.id);
  const sent = saved === "known" ? "You sent this message already" : "The message is saved";
  // One that rests is told when the user goes on with it.
  const lead = await tasks.leadOf(crew.id);
  if (crew.pausedAt !== null || (lead && (await runs.latestForTask(lead.id))?.status === "cancelled")) {
    return toolText(`${sent}. The user stopped the orchestrator, so it reads it when they go on: don't wait for an answer.`);
  }
  const active = who.pipelineRun?.active.find((a) => a.taskId === speaker.id);
  const returned = !!active && !!who.pipelineRun!.history.find((h) => h.taskId === speaker.id && h.seq === active.seq)?.returnToStepId;
  return toolText(
    `${saved === "known" ? `${sent}, and the orchestrator gets it` : "The orchestrator gets the message"}. An answer comes to you as a message, so go on with what does not depend on it. `
      + (step === null
        ? "If nothing is left without it, end your turn and say what you wait for: the answer has you go on."
        : returned
          ? "If nothing is left without it, end with your <handoff> and put the question in it: a review of your work comes next, and decides."
          : "If nothing is left without it, end with a <handoff> whose status is \"blocked\" and that says what you wait for: the answer has you go on."),
  );
}
