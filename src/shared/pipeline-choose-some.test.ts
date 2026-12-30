import { describe, expect, test } from "bun:test";
import {
  composeHandoffReminder, joinHasAllThatComes, newStep, normalizeHandoff, parseHandoffInner, resolveNextSteps, validatePipelineGraph, wasLeftOut,
} from "./pipeline.ts";
import { PIPELINE_LIMITS, type PipelineGraph, type PipelineRunState, type PipelineStep } from "./types.ts";

/** A graph from lines like `"S>B"` or `"S>B:the label"`. The steps are named after their ids. */
function graphOf(edges: string[], steps: Record<string, Partial<PipelineStep>>, start = "S"): PipelineGraph {
  const parsed = edges.map((e, i) => {
    const [way = "", label = ""] = e.split(":");
    const [from = "", to = ""] = way.split(">");
    return { id: `e${i}`, from, to, label };
  });
  const ids = [...new Set(parsed.flatMap((e) => [e.from, e.to]))];
  return { steps: ids.map((id) => newStep({ id, name: id, ...steps[id] })), edges: parsed, startStepId: start };
}

describe("a list in next", () => {
  test("is kept as nextSteps, with next as the same names in one line", () => {
    const h = normalizeHandoff({ next: [" Docs ", "Tests", "Docs", null, ""] });
    expect(h.next).toBe("Docs, Tests");
    expect(h.nextSteps).toEqual(["Docs", "Tests"]);
    expect(normalizeHandoff(h)).toEqual(h);
  });

  test("is absent for a plain name, null and a list without a name", () => {
    for (const next of ["Docs", null, [], [null, " "]]) expect("nextSteps" in normalizeHandoff({ next })).toBe(false);
    expect(normalizeHandoff({ next: [] }).next).toBeNull();
  });

  test("stays within the size of a handoff", () => {
    const next = Array.from({ length: 500 }, (_, i) => `${i}${"\u0001".repeat(5000)}`);
    const h = normalizeHandoff({ next, summary: "x".repeat(9000) });
    expect(h.nextSteps).toHaveLength(PIPELINE_LIMITS.handoffArray);
    expect(new TextEncoder().encode(JSON.stringify(h)).length).toBeLessThanOrEqual(PIPELINE_LIMITS.handoffTotalBytes);
  });
});

describe("resolveNextSteps of a choose-some step", () => {
  const graph = graphOf(["S>B:code", "S>C:docs", "S>D"], { S: { transition: "choose-some" } });
  const next = (value: unknown, g = graph) => resolveNextSteps(g, "S", normalizeHandoff({ next: value }));

  test("starts what is named, by name, id or label, in the order of the graph", () => {
    expect(next(["D", "docs"])).toEqual({ kind: "steps", stepIds: ["C", "D"] });
    expect(next(["B", "code"])).toEqual({ kind: "steps", stepIds: ["B"] });
    expect(next(["B", "C", "D"])).toEqual({ kind: "steps", stepIds: ["B", "C", "D"] });
    expect(next("C")).toEqual({ kind: "steps", stepIds: ["C"] });
  });

  test("starts nothing when one name is wrong or none is given", () => {
    expect(next(["B", "Nope"])).toEqual({ kind: "unknown", next: "Nope", candidates: ["B", "C", "D"] });
    expect(next(["B", { name: "C" }])).toEqual({ kind: "unknown", next: '{"name":"C"}', candidates: ["B", "C", "D"] });
    expect(next(null).kind).toBe("ambiguous");
    expect(next([]).kind).toBe("ambiguous");
  });

  test("takes its only way whatever next says", () => {
    expect(next(["Nope"], graphOf(["S>B"], { S: { transition: "choose-some" } }))).toEqual({ kind: "steps", stepIds: ["B"] });
  });

  test("a choose step still takes one only", () => {
    const one = graphOf(["S>B", "S>C"], {});
    expect(next(["C"], one)).toEqual({ kind: "steps", stepIds: ["C"] });
    expect(next(["B", "C"], one).kind).toBe("ambiguous");
  });

  test("is a valid graph, and the agent is told to name one or more", () => {
    const checked = validatePipelineGraph(graph);
    expect(checked.ok && checked.graph.steps[0]!.transition).toBe("choose-some");
    const text = composeHandoffReminder({
      stepName: "S", reason: "handoff-missing", detail: null, transition: "choose-some",
      outgoing: [{ name: "B", label: "code" }, { name: "D", label: "" }],
    });
    expect(text).toContain("Choose one or more next steps: B (code), D");
    expect(text).toContain("JSON array");
    const read = parseHandoffInner('{"schemaVersion":1,"next":["B","D"]}');
    expect(read.ok && read.handoff.nextSteps).toEqual(["B", "D"]);
  });
});

describe("joinHasAllThatComes", () => {
  const some = { transition: "choose-some" } as const;
  const join = { join: "all" } as const;

  /** `past`: what each finished step started. `arrived`: who is at the join `at`. */
  function run(graph: PipelineGraph, past: [string, string[]][], arrived: string[], rest: Partial<PipelineRunState> = {}, at = "J"): PipelineRunState {
    return {
      pipelineId: "p", pipelineName: "p", snapshot: { graph, maxSteps: 25, profiles: {} } as unknown as PipelineRunState["snapshot"],
      status: "running", active: [], blocked: [], stepCount: 0, startedAt: 0, endedAt: null,
      history: past.map(([stepId, nextStepIds], i) => ({ seq: i + 1, stepId, taskId: `t${i}`, startedAt: 0, endedAt: 1, outcome: "succeeded", handoff: null, nextStepIds })),
      joins: { [at]: { arrivals: arrived.map((fromStepId, seq) => ({ fromStepId, seq, handoff: null })) } },
      ...rest,
    };
  }
  const active = (...ids: string[]) => ({ active: ids.map((stepId, seq) => ({ stepId, taskId: `a-${stepId}`, seq })) });

  const fan = graphOf(["S>B", "S>C", "S>D", "B>J", "C>J", "D>J"], { S: some, J: join });

  test("doesn't wait for a step that was left out", () => {
    expect(joinHasAllThatComes(run(fan, [["S", ["B", "C"]], ["B", ["J"]], ["C", ["J"]]], ["B", "C"]), "J")).toBe(true);
  });

  test("waits for a step that was picked and still works, is blocked on the run, or waits at a review", () => {
    const past: [string, string[]][] = [["S", ["B", "C"]], ["B", ["J"]]];
    expect(joinHasAllThatComes(run(fan, past, ["B"], active("C")), "J")).toBe(false);
    expect(joinHasAllThatComes(run(fan, past, ["B"]), "J")).toBe(false);
    const other = graphOf(["S>B", "S>C", "B>J", "C>J", "Z>S"], { S: some, J: join }, "Z");
    const left: [string, string[]][] = [["S", ["B"]], ["B", ["J"]]];
    expect(joinHasAllThatComes(run(other, left, ["B"]), "J")).toBe(true);
    expect(joinHasAllThatComes(run(other, left, ["B"], { blocked: [{ taskId: null, stepId: "Z", kind: "step-cap", message: "" }] }), "J")).toBe(false);
    expect(joinHasAllThatComes(run(other, left, ["B"], { humanSteps: [{ stepId: "S", seq: 9, startedAt: 0, arrivals: [] }] }), "J")).toBe(false);
  });

  test("still blocks where a choose step went the other way", () => {
    const g = graphOf(["S>B", "S>C", "B>J", "C>J", "C>X"], { S: { transition: "all" }, J: join });
    expect(joinHasAllThatComes(run(g, [["S", ["B", "C"]], ["B", ["J"]], ["C", ["X"]]], ["B"]), "J")).toBe(false);
    const both = graphOf(["S>B", "S>C", "S>D", "B>J", "C>J", "C>X", "D>J"], { S: some, J: join });
    expect(joinHasAllThatComes(run(both, [["S", ["B", "C"]], ["B", ["J"]], ["C", ["X"]]], ["B"]), "J")).toBe(false);
  });

  test("sees a step further down a way that was left out, and one that leads straight to the join", () => {
    const deep = graphOf(["S>B", "S>C", "C>E", "E>J", "B>J"], { S: some, J: join });
    expect(joinHasAllThatComes(run(deep, [["S", ["B"]], ["B", ["J"]]], ["B"]), "J")).toBe(true);
    const straight = graphOf(["S>B", "S>J", "B>J"], { S: some, J: join });
    expect(joinHasAllThatComes(run(straight, [["S", ["B"]], ["B", ["J"]]], ["B"]), "J")).toBe(true);
  });

  test("a loop: the last pick counts, and work that can come back to the choice is waited for", () => {
    const loop = graphOf(["S>B", "S>C", "B>J", "B>S", "C>J"], { S: some, J: join });
    expect(joinHasAllThatComes(run(loop, [["S", ["B", "C"]], ["B", ["S"]], ["S", ["C"]], ["C", ["J"]]], ["C"]), "J")).toBe(true);
    expect(joinHasAllThatComes(run(loop, [["S", ["C"]], ["C", ["J"]]], ["C"], active("B")), "J")).toBe(false);
  });

  test("a join before it that still gathers counts as work to do, and only carried results never start one", () => {
    const two = graphOf(["S>B", "S>C", "S>D", "B>K", "C>K", "K>J", "D>J"], { S: some, K: join, J: join });
    const past: [string, string[]][] = [["S", ["D"]], ["D", ["J"]]];
    expect(joinHasAllThatComes(run(two, past, ["D"]), "J")).toBe(true);
    const gathering = run(two, past, ["D"]);
    gathering.joins.K = { arrivals: [{ fromStepId: "B", seq: 1, handoff: null }] };
    expect(joinHasAllThatComes(gathering, "J")).toBe(false);
    const carried = run(two, past, ["D"]);
    carried.joins.J!.arrivals[0]!.carried = true;
    expect(joinHasAllThatComes(carried, "J")).toBe(false);
  });

  test("a way back that a review did not take does not count as a way to the join", () => {
    const g = graphOf(["A>P", "P>S", "P>Docs", "S>Code", "S>Docs", "Code>R", "R>P", "R>J", "Docs>J"], { P: some, S: some, J: join }, "A");
    const past: [string, string[]][] = [["A", ["P"]], ["P", ["S"]], ["S", ["Code"]], ["Code", ["R"]], ["R", ["J"]]];
    expect(joinHasAllThatComes(run(g, past, ["R"]), "J")).toBe(true);
  });

  test("a step that ran and went elsewhere was not left out, whoever left out another way to it", () => {
    const g = graphOf(["A>S", "A>Q", "S>B", "S>C", "C>D", "Q>D", "Q>Y", "D>J", "D>X", "B>J"], { A: { transition: "all" }, S: some, J: join }, "A");
    const late: [string, string[]][] = [["A", ["S", "Q"]], ["S", ["B"]], ["Q", ["D"]], ["B", ["J"]], ["D", ["X"]]];
    const early: [string, string[]][] = [["A", ["S", "Q"]], ["Q", ["D"]], ["D", ["X"]], ["S", ["B"]], ["B", ["J"]]];
    for (const past of [late, early]) expect(joinHasAllThatComes(run(g, past, ["B"]), "J")).toBe(false);
  });

  test("an execution that a review returned is no pick, and a round that was sent back is a new one", () => {
    const g = graphOf(["S>B", "S>H", "S>C", "B>J", "B>X", "H>J", "C>J"], { S: some, H: { type: "human" }, J: join });
    const returned = run(g, [["S", ["B", "H"]], ["B", ["X"]], ["S", ["H"]], ["H", ["J"]]], ["H"]);
    returned.history[2]!.returnToStepId = "H";
    expect(joinHasAllThatComes(returned, "J")).toBe(false);

    const again = run(fan, [["S", ["B", "C"]], ["B", ["J"]], ["C", ["J"]], ["J", []], ["S", ["B"]], ["B", ["J"]]], ["B"]);
    again.history[4]!.sendBack = { message: "again", by: "user" };
    expect(wasLeftOut(again, fan, "C", "J")).toBe(true);
    expect(wasLeftOut(again, fan, "B", "J")).toBe(false);
  });

  test("waits for a source that arrived and is about to arrive again", () => {
    const g = graphOf(["S>B", "S>C", "S>D", "B>M", "C>M", "M>J", "D>J"], { S: some, J: join });
    const past: [string, string[]][] = [["S", ["B", "C"]], ["B", ["M"]], ["C", ["M"]], ["M", ["J"]]];
    expect(joinHasAllThatComes(run(g, past, ["M"], active("M")), "J")).toBe(false);
    expect(joinHasAllThatComes(run(g, past, ["M"]), "J")).toBe(true);
  });

  test("is quick in a graph with a great many ways", () => {
    const layers = Array.from({ length: 12 }, (_, l) => [0, 1, 2, 3].map((n) => `L${l}N${n}`));
    const edges = layers.slice(1).flatMap((layer, l) => layers[l]!.flatMap((from) => layer.map((to) => `${from}>${to}`)));
    const g = graphOf(["S>B", "S>L0N0", "B>J", "L11N0>J", ...edges], { S: { transition: "all" }, J: join });
    const began = performance.now();
    expect(joinHasAllThatComes(run(g, [["S", ["B", "L0N0"]], ["B", ["J"]], ["L0N0", []]], ["B"]), "J")).toBe(false);
    expect(performance.now() - began).toBeLessThan(500);
  });
});
