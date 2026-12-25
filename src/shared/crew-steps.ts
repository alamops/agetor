/**
 * The steps an orchestrator puts together for one task
 * (docs/architecture/crew-lead.md#steps-of-its-own), and the pipeline graph
 * they make.
 */
import { hasOwnSteps, isHumanStep, newStep, reachableStepIds, stepNameKey, validatePipelineGraph } from "./pipeline.ts";
import { PIPELINE_LIMITS, type PipelineEdge, type PipelineGraph, type PipelineStep, type Task } from "./types.ts";

/** What a task with steps of its own is called where a pipeline has a name. */
export const OWN_STEPS_NAME = "Custom pipeline";

export const STEPS_ARGS = {
  type: "array",
  minItems: 1,
  maxItems: PIPELINE_LIMITS.steps,
  description:
    "Steps you put together from the project's Agents for this one task, in the place of pipelineId and agentId. Only when it needs several Agents and no pipeline fits. "
    + "All steps work in the same checkout: put two that would change the same files one after the other. The brief is what every step is told about the whole.",
  items: {
    type: "object",
    properties: {
      name: { type: "string", maxLength: PIPELINE_LIMITS.stepName, description: "Short and unlike the other names." },
      agentId: { type: "string", description: "The id of the project's Agent that does it. The same Agent can do several steps. Leave it out for a review by the user." },
      review: { type: "boolean", description: "True for a step where the user looks at the work and accepts or returns it. It comes after exactly one step of an Agent." },
      instructions: { type: "string", maxLength: PIPELINE_LIMITS.instructions, description: "What this step does, or what the user should look at." },
      after: {
        type: "array",
        items: { type: "string" },
        description: "The names of the steps it comes after, all of which have to be done first. Leave it out for the step before it in this list. An empty list: it starts at once, side by side with the others that do.",
      },
      helpers: { type: "array", items: { type: "string" }, description: "Ids of Agents of the project that this step may give parts of its work to." },
      returnsTo: { type: "string", description: "The name of an earlier step that gets the work back when this one finds it isn't right, for a step that checks. It then needs exactly one step after it, for when it is." },
    },
    required: ["name", "instructions"],
  },
} as const;

type Composed = { graph: PipelineGraph } | { error: string };

const COLUMN_PX = 360;
const ROW_PX = 170;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const names = (value: unknown): string[] => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

/** Make the graph of a list of steps. `agents`: the ids that may do one. */
export function composeSteps(raw: unknown, agents: readonly string[]): Composed {
  if (!Array.isArray(raw) || raw.length === 0) return { error: "steps must name at least one step" };
  if (raw.length > PIPELINE_LIMITS.steps) return { error: `a task can have at most ${PIPELINE_LIMITS.steps} steps` };
  const asked = raw.map((entry) => (entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {}));
  const steps: PipelineStep[] = [];
  const byName = new Map<string, PipelineStep>();
  for (const [i, a] of asked.entries()) {
    const name = text(a.name).replace(/\s+/g, " ");
    if (!name) return { error: `step ${i + 1} needs a name` };
    if (byName.has(stepNameKey(name))) return { error: `two steps are named "${name}"` };
    const agentId = text(a.agentId);
    const review = a.review === true;
    if (review && agentId) return { error: `"${name}" is a review by the user, so it has no agentId` };
    if (!review && !agentId) return { error: `"${name}" needs the agentId of the Agent that does it` };
    const helpers = names(a.helpers);
    const strange = [agentId, ...helpers].find((id) => id && !agents.includes(id));
    if (strange) return { error: `"${name}": no Agent with the id "${strange}" is attached to this project` };
    const step = newStep({
      id: `step-${i + 1}`,
      name,
      type: review ? "human" : "agent",
      instructions: text(a.instructions),
      agentProfileId: agentId || null,
      subagents: { profileIds: review ? [] : [...new Set(helpers)], cap: null },
    });
    steps.push(step);
    byName.set(stepNameKey(name), step);
  }

  const find = (name: string): PipelineStep | undefined => byName.get(stepNameKey(name));
  const edges: PipelineEdge[] = [];
  const connect = (from: PipelineStep, to: PipelineStep, label = ""): void => {
    edges.push({ id: `edge-${edges.length + 1}`, from: from.id, to: to.id, label });
  };
  const after = new Map<string, PipelineStep[]>();
  for (const [i, step] of steps.entries()) {
    const before: PipelineStep[] = [];
    if (asked[i]!.after === undefined || asked[i]!.after === null) before.push(...steps.slice(Math.max(0, i - 1), i));
    else {
      for (const name of names(asked[i]!.after)) {
        const source = find(name);
        if (!source || source === step) return { error: `"${step.name}" comes after "${name}", which is no other step of this task` };
        if (!before.includes(source)) before.push(source);
      }
    }
    if (isHumanStep(step) && (before.length !== 1 || isHumanStep(before[0]))) return { error: `"${step.name}": a review comes after exactly one step of an Agent` };
    after.set(step.id, before);
    for (const source of before) connect(source, step);
    step.join = before.length > 1 ? "all" : "any";
  }

  // How far a step is from the start; a step in a circle never gets a place.
  const depth = new Map<string, number>();
  for (let placed = -1; placed !== depth.size; ) {
    placed = depth.size;
    for (const step of steps) {
      const before = after.get(step.id)!.map((s) => depth.get(s.id));
      if (!depth.has(step.id) && before.every((d) => d !== undefined)) depth.set(step.id, Math.max(-1, ...before) + 1);
    }
  }
  const lost = steps.find((s) => !depth.has(s.id));
  if (lost) return { error: `"${lost.name}" can never start: the steps before it wait for each other` };

  const forward: PipelineGraph = { steps, edges: [...edges], startStepId: null };
  for (const [i, step] of steps.entries()) {
    const next = edges.filter((e) => e.from === step.id);
    step.transition = next.length > 1 ? "all" : "choose";
    const back = text(asked[i]!.returnsTo);
    if (!back) continue;
    const target = find(back);
    if (isHumanStep(step)) return { error: `"${step.name}": the user can return the work at a review as it is, so leave out returnsTo` };
    const again = target && target !== step ? reachableStepIds(forward, target.id) : null;
    if (!target || isHumanStep(target) || !again?.has(step.id)) return { error: `"${step.name}" can only return work to an earlier step of an Agent that it comes after` };
    if (next.length !== 1) return { error: `"${step.name}" returns work, so it needs exactly one step after it for when the work is right, such as the one that opens the pull request` };
    // Done again, a step brings its result once more; one beside it does not.
    const starved = steps.find((s) => s !== target && again.has(s.id) && reachableStepIds(forward, s.id).has(step.id) && after.get(s.id)!.some((b) => !again.has(b.id)));
    if (starved) {
      const other = after.get(starved.id)!.find((b) => !again.has(b.id))!;
      return { error: `"${step.name}" can't return work to "${target.name}": "${starved.name}" would wait for "${other.name}", which is not done again. Return it to "${starved.name}"` };
    }
    next[0]!.label = "the work is right";
    connect(step, target, "the work has to change");
  }

  const rows = new Map<number, number>();
  for (const step of steps) {
    const column = depth.get(step.id)!;
    const row = rows.get(column) ?? 0;
    rows.set(column, row + 1);
    step.position = { x: column * COLUMN_PX, y: row * ROW_PX };
  }

  const first = steps.filter((s) => after.get(s.id)!.length === 0).map((s) => s.id);
  const checked = validatePipelineGraph({ steps, edges, startStepId: first[0], startWith: first.slice(1) });
  return checked.ok ? { graph: checked.graph } : { error: checked.error };
}

/** How many Agents a graph puts to work, helpers left out: nobody knows them before. */
export const agentSteps = (graph: PipelineGraph): number => graph.steps.filter((s) => !isHumanStep(s)).length;

/** Two graphs with the same shape: the same Agents in the same order, whatever the steps are called and told. */
export function stepsShape(graph: PipelineGraph): string {
  const at = new Map(graph.steps.map((s, i) => [s.id, i]));
  return JSON.stringify([
    graph.steps.map((s) => [s.agentProfileId, [...s.subagents.profileIds].sort()]),
    graph.edges.map((e) => `${at.get(e.from)}>${at.get(e.to)}`).sort(),
  ]);
}

/** The steps of a task that were put together for it alone; null for any other task. */
export const ownStepsOf = (task: Pick<Task, "pipelineId" | "pipelineRun">): PipelineGraph | null =>
  (hasOwnSteps(task) ? (task.pipelineRun?.snapshot?.graph ?? null) : null);

/** Whether a pipeline still is what was saved from a task's own steps. */
export const sameSteps = (a: PipelineGraph, b: PipelineGraph): boolean =>
  stepsShape(a) === stepsShape(b) && a.steps.every((s, i) => s.name === b.steps[i]!.name && s.instructions === b.steps[i]!.instructions);

/** The steps in the order they start; the ones of a row work side by side. */
export function stepRows(graph: PipelineGraph): PipelineStep[][] {
  const rows = new Map<number, PipelineStep[]>();
  for (const step of graph.steps) rows.set(step.position.x, [...(rows.get(step.position.x) ?? []), step]);
  return [...rows.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
}
