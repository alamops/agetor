/**
 * What a phone gets with a task besides its row: its facts in words, and what the router will ask for (docs/architecture/remote-gateway.md).
 * Both come from the tables the core itself uses, so the app holds no copy of them.
 */
import { HELD_TEXT, waitsForYes } from "../../shared/crew-lead.ts";
import { effortLabelFor } from "../../shared/model-catalog.ts";
import { planApprovalFlipsToAuto } from "../../shared/plan-approval.ts";
import { AGENT_OPTIONS, DEFAULT_MODEL, type AgentKind, type Harness, type PhoneTaskFacts, type Task } from "../../shared/types.ts";
import { harnesses } from "../db-async.ts";
import { effectiveMode, runsWithoutAsking } from "./autonomy.ts";
import { DIRECT_COMMAND_KINDS } from "./route-classes.ts";

export function phoneTaskFacts(task: Task, harness: Harness | null): PhoneTaskFacts | undefined {
  const kind = harness?.kind ?? (Object.hasOwn(AGENT_OPTIONS, task.agent) ? (task.agent as AgentKind) : null);
  // A pipeline has no agent of its own, and the row of a deleted harness says nothing.
  if (task.pipelineId || kind === null) return undefined;
  const mode = effectiveMode({ agent: kind, mode: task.mode }, harness);
  const model = task.model ?? DEFAULT_MODEL[kind];
  return {
    kind,
    harness: harness?.label ?? kind,
    mode: AGENT_OPTIONS[kind].modes.find((m) => m.id === mode)?.label ?? mode,
    model: AGENT_OPTIONS[kind].models.find((m) => m.id === model)?.label ?? model,
    effort: task.effort ? effortLabelFor(task.effort) : null,
    runsWithoutAsking: task.crewLeadOf != null || runsWithoutAsking({ agent: kind, mode: task.mode }),
    runsCommandLines: DIRECT_COMMAND_KINDS.has(kind),
    planApproval: kind !== "cursor" && kind !== "copilot" ? null : planApprovalFlipsToAuto(task) ? "operate" : "respond",
  };
}

export async function withPhoneFacts<T extends Task>(tasks: readonly T[]): Promise<T[]> {
  if (tasks.length === 0) return [];
  const known = new Map((await harnesses.list()).map((h) => [h.id, h]));
  return tasks.map((task) => {
    const held = waitsForYes(task);
    return { ...task, phone: phoneTaskFacts(task, known.get(task.agent) ?? null), ...(held ? { phoneHeld: HELD_TEXT[held] } : {}) };
  });
}
