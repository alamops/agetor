import { describe, expect, test } from "bun:test";
import { agentSteps, composeSteps, sameSteps, stepRows, STEPS_ARGS, stepsShape } from "./crew-steps.ts";
import { joinSources, resolveStartSteps, validatePipelineGraph } from "./pipeline.ts";
import type { PipelineGraph } from "./types.ts";

const AGENTS = ["look", "build", "check"];
const step = (name: string, agentId: string, more: Record<string, unknown> = {}) => ({ name, agentId, instructions: `Do ${name}.`, ...more });
const graph = (steps: unknown): PipelineGraph => {
  const made = composeSteps(steps, AGENTS);
  if ("error" in made) throw new Error(made.error);
  return made.graph;
};
const named = (g: PipelineGraph) => {
  const name = (id: string) => g.steps.find((s) => s.id === id)!.name;
  return { edges: g.edges.map((e) => `${name(e.from)} > ${name(e.to)}`), start: resolveStartSteps(g).map((s) => s.name), step: (n: string) => g.steps.find((s) => s.name === n)! };
};

/** Three look side by side, one fixes, one checks and can send it back, and one opens the pull request. */
const SEARCH = [
  step("Test the index", "look", { after: [] }),
  step("Test the query", "look", { after: [] }),
  step("Test the cache", "look", { after: [] }),
  step("Fix the cause", "build", { after: ["Test the index", "test the  QUERY", "Test the cache"] }),
  step("Review", "check", { returnsTo: "Fix the cause" }),
  step("Open the PR", "build"),
];

describe("composeSteps", () => {
  test("steps side by side, a step that waits for them, and one that sends work back", () => {
    const g = graph(SEARCH);
    const { edges, start, step } = named(g);
    expect(start).toEqual(["Test the index", "Test the query", "Test the cache"]);
    expect(edges).toEqual([
      "Test the index > Fix the cause", "Test the query > Fix the cause", "Test the cache > Fix the cause",
      "Fix the cause > Review", "Review > Open the PR", "Review > Fix the cause",
    ]);
    expect(step("Fix the cause").join).toBe("all");
    expect(step("Review").transition).toBe("choose");
    // Work that comes back does not wait for the three again.
    expect([...joinSources(g, step("Fix the cause").id)]).toEqual(["step-1", "step-2", "step-3"]);
    expect(agentSteps(g)).toBe(6);
    expect(new Set(g.steps.map((s) => `${s.position.x}:${s.position.y}`)).size).toBe(6);
  });

  test("left out, a step comes after the one before it, and several next steps all start", () => {
    const g = graph([step("A", "build"), step("B", "build", { helpers: ["look", "look"] }), step("C", "check", { after: ["A"] }), { name: "Yours", review: true, instructions: "Look." }]);
    expect(named(g).edges).toEqual(["A > B", "A > C", "C > Yours"]);
    expect(named(g).step("A").transition).toBe("all");
    expect(named(g).step("B").subagents.profileIds).toEqual(["look"]);
    expect(named(g).step("Yours")).toMatchObject({ type: "human", agentProfileId: null, instructions: "Look." });
    expect(agentSteps(g)).toBe(3);
  });

  test("what can't run is refused with the reason", () => {
    for (const [steps, said] of [
      [[], "at least one step"],
      ["A", "at least one step"],
      [[null], "step 1 needs a name"],
      [[step("A", "build"), step(" a ", "build")], 'two steps are named "a"'],
      [[{ name: "A", instructions: "" }], '"A" needs the agentId'],
      [[step("A", "other")], 'no Agent with the id "other"'],
      [[step("A", "build", { helpers: ["other"] })], 'no Agent with the id "other"'],
      [[step("A", "build", { review: true })], "is a review by the user"],
      [[step("A", "build", { after: ["B"] })], 'comes after "B", which is no other step'],
      [[step("A", "build", { after: ["A"] })], 'comes after "A", which is no other step'],
      [[step("A", "build", { after: ["B"] }), step("B", "build", { after: ["A"] })], "can never start"],
      [[step("A", "build"), step("B", "build", { after: ["C"] }), step("C", "build", { after: ["B"] })], '"B" can never start'],
      [[{ name: "Yours", review: true, instructions: "" }], "comes after exactly one step of an Agent"],
      [[step("A", "build"), step("B", "check", { returnsTo: "A" })], "needs exactly one step after it"],
      [[step("A", "build"), step("B", "check", { returnsTo: "C" }), step("C", "build")], "can only return work to an earlier step"],
      [[step("A", "build"), step("B", "check", { returnsTo: "B" }), step("C", "build")], "can only return work to an earlier step"],
      [[...SEARCH.slice(0, 4), step("Review", "check", { returnsTo: "Test the index" }), step("Open", "build")], 'Return it to "Fix the cause"'],
      [Array.from({ length: 51 }, (_, i) => step(`S${i}`, "build")), "at most 50 steps"],
    ] as const) {
      const made = composeSteps(steps, AGENTS);
      expect("error" in made ? made.error : "made", JSON.stringify(steps).slice(0, 80)).toContain(said);
    }
  });

  test("many steps that all wait for each other's row are checked at once", () => {
    const rows = Array.from({ length: 25 }, (_, r) => ["a", "b"].map((c) => step(`${c}${r}`, "build", { after: r === 0 ? [] : [`a${r - 1}`, `b${r - 1}`] }))).flat();
    const from = performance.now();
    graph(rows);
    expect(performance.now() - from).toBeLessThan(500);
  });

  test("the shape is the same whatever the steps are called", () => {
    const renamed = SEARCH.map((s) => ({ ...s, name: `${s.name} now`, instructions: "Other.", ...("after" in s ? { after: (s.after as string[]).map((a) => `${a.replace(/\s+/g, " ")} now`) } : {}), ...("returnsTo" in s ? { returnsTo: `${String(s.returnsTo)} now` } : {}) }));
    expect(stepsShape(graph(renamed))).toBe(stepsShape(graph(SEARCH)));
    expect(stepsShape(graph(SEARCH.slice(0, 4)))).not.toBe(stepsShape(graph([...SEARCH.slice(0, 3), step("Fix the cause", "check", { after: SEARCH.slice(0, 3).map((s) => s.name) })])));
  });

  test("the rows of a graph are its steps in the order they start", () => {
    expect(stepRows(graph(SEARCH)).map((row) => row.map((s) => s.name))).toEqual([["Test the index", "Test the query", "Test the cache"], ["Fix the cause"], ["Review"], ["Open the PR"]]);
  });

  test("a saved copy is the same until somebody changes it", () => {
    const saved = structuredClone(graph(SEARCH));
    expect(sameSteps(saved, graph(SEARCH))).toBe(true);
    saved.steps[0]!.instructions = "Something else.";
    expect(sameSteps(saved, graph(SEARCH))).toBe(false);
    expect(sameSteps({ ...saved, steps: saved.steps.slice(1) }, graph(SEARCH))).toBe(false);
  });

  test("the tool says what every field is for", () => {
    for (const field of Object.values(STEPS_ARGS.items.properties)) expect((field as { description?: string }).description).toBeTruthy();
  });
});

describe("a graph that starts with several steps", () => {
  const g = graph(SEARCH);

  test("startWith is kept, cleaned, and left out when nothing is beside the start", () => {
    const check = (startWith: unknown, startStepId: unknown = "step-1") => {
      const v = validatePipelineGraph({ ...g, startWith, startStepId });
      return v.ok ? (v.graph.startWith ?? null) : v.error;
    };
    expect(check(["step-2", "step-1", "step-2"])).toEqual(["step-2"]);
    expect(check([])).toBeNull();
    expect(check(undefined)).toBeNull();
    expect(check(["gone"])).toContain("existing steps");
    expect(check("step-2")).toContain("must be an array");
    expect(check(["step-2"], null)).toContain("needs a startStepId");
  });

  test("a join where the run starts waits for all that comes back to it, as before", () => {
    const loop = { steps: g.steps.slice(0, 3), edges: [{ id: "1", from: "step-1", to: "step-2", label: "" }, { id: "2", from: "step-1", to: "step-3", label: "" }, { id: "3", from: "step-2", to: "step-1", label: "" }, { id: "4", from: "step-3", to: "step-1", label: "" }], startStepId: "step-1" };
    expect([...joinSources(loop, "step-1")]).toEqual(["step-2", "step-3"]);
  });
});
