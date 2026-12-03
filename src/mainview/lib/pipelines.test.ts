import { describe, expect, test } from "bun:test";
import { pipelineStepProgress } from "../../shared/pipeline.ts";
import {
  autoLayout,
  blockedSummary,
  edgeVisualState,
  executionAwaitingHelpers,
  executionCancelled,
  graphFromFlow,
  helperStripNames,
  handoffSourceChip,
  latestTransition,
  pipelineAttentionStepTask,
  reconcileFlowItems,
  responseKindLabel,
  sameStepAttention,
  satelliteStatusText,
  satellitesSignature,
  stepAttention,
  stepHelpers,
  stepLayoutFootprint,
  stepReminded,
  stepNodeTaskFor,
  stepTaskFor,
  stepVisualState,
  subagentEdgeKey,
  subagentNodeKey,
  subagentSatellitePosition,
  subagentSatellites,
  toFlowEdges,
  toFlowNodes,
  toSubagentFlowEdges,
  toSubagentFlowNodes,
  LAYOUT_NODE_HEIGHT,
  LAYOUT_NODE_WIDTH,
  SUBAGENT_NODE_GAP,
  SUBAGENT_NODE_HEIGHT,
  SUBAGENT_NODE_WIDTH,
  SUBAGENT_NODES_PER_ROW,
  SUBAGENT_ROW_TOP,
  type StepHelper,
} from "./pipelines.ts";
import type {
  AgentProfileSnapshot,
  DelegationHelper,
  DelegationRound,
  PipelineEdge,
  PipelineGraph,
  PipelineRunState,
  PipelineStep,
  PipelineStepRecord,
  Task,
} from "../../shared/types.ts";

function makeStep(overrides: Partial<PipelineStep> = {}): PipelineStep {
  return {
    id: overrides.id ?? "step-1",
    name: overrides.name ?? "Step 1",
    instructions: "",
    agentProfileId: null,
    position: { x: 0, y: 0 },
    subagents: { profileIds: [], cap: null },
    transition: "choose",
    join: "any",
    ...overrides,
  };
}

function makeEdge(overrides: Partial<PipelineEdge> = {}): PipelineEdge {
  return {
    id: overrides.id ?? "edge-1",
    from: overrides.from ?? "step-1",
    to: overrides.to ?? "step-2",
    label: "",
    ...overrides,
  };
}

function makeGraph(steps: PipelineStep[], edges: PipelineEdge[] = [], startStepId: string | null = null): PipelineGraph {
  return { steps, edges, startStepId };
}

function makeRecord(overrides: Partial<PipelineStepRecord> = {}): PipelineStepRecord {
  return {
    seq: overrides.seq ?? 1,
    stepId: overrides.stepId ?? "step-1",
    taskId: overrides.taskId ?? "task-1",
    startedAt: 0,
    endedAt: 1,
    outcome: "succeeded",
    handoff: null,
    nextStepIds: [],
    ...overrides,
  };
}

function makeRun(overrides: Partial<PipelineRunState> = {}): PipelineRunState {
  return {
    pipelineId: "pipeline-1",
    pipelineName: "My Pipeline",
    snapshot: null,
    status: "running",
    active: [],
    joins: {},
    blocked: [],
    history: [],
    stepCount: 0,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? "task-1",
    title: "Step task",
    prompt: "",
    column: "running",
    agent: "claude-code",
    workdir: "/tmp/x",
    isolation: "none",
    ...overrides,
  } as Task;
}

// ---------------------------------------------------------------------------
// stepVisualState

describe("stepVisualState", () => {
  test("no run → idle", () => {
    expect(stepVisualState(null, "step-1", [])).toBe("idle");
    expect(stepVisualState(undefined, "step-1", [])).toBe("idle");
  });

  test("active in run.active, no block, task column not blocked → active", () => {
    const run = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    const steps = [makeTask({ id: "task-1", column: "running" })];
    expect(stepVisualState(run, "step-1", steps)).toBe("active");
  });

  test("active + a blocked entry naming the stepId → blocked", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: null, stepId: "step-1", kind: "step-failed", message: "oops" }],
    });
    expect(stepVisualState(run, "step-1", [])).toBe("blocked");
  });

  test("active + a blocked entry naming the active execution's taskId → blocked", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: "task-1", stepId: null, kind: "step-blocked", message: "oops" }],
    });
    expect(stepVisualState(run, "step-1", [])).toBe("blocked");
  });

  test("active + the step task's own column is blocked → blocked", () => {
    const run = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    const steps = [makeTask({ id: "task-1", column: "blocked" })];
    expect(stepVisualState(run, "step-1", steps)).toBe("blocked");
  });

  test("not active, latest history outcome succeeded → done", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", outcome: "succeeded" })] });
    expect(stepVisualState(run, "step-1", [])).toBe("done");
  });

  test("not active, latest history outcome advanced-manually → done", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", outcome: "advanced-manually" })] });
    expect(stepVisualState(run, "step-1", [])).toBe("done");
  });

  test("not active, latest history outcome failed → failed", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", outcome: "failed" })] });
    expect(stepVisualState(run, "step-1", [])).toBe("failed");
  });

  test("not active, latest history outcome cancelled → cancelled", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", outcome: "cancelled" })] });
    expect(stepVisualState(run, "step-1", [])).toBe("cancelled");
  });

  test("uses the LATEST history record for a step that ran more than once (a cycle)", () => {
    const run = makeRun({
      history: [
        makeRecord({ seq: 1, stepId: "step-1", outcome: "failed" }),
        makeRecord({ seq: 2, stepId: "step-1", outcome: "succeeded" }),
      ],
    });
    expect(stepVisualState(run, "step-1", [])).toBe("done");
  });

  test("no history at all for the step → idle", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "other-step" })] });
    expect(stepVisualState(run, "step-1", [])).toBe("idle");
  });

  test("latest outcome null (unresolved) → idle", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", outcome: null })] });
    expect(stepVisualState(run, "step-1", [])).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// edgeVisualState

describe("edgeVisualState", () => {
  const edge = makeEdge({ from: "step-1", to: "step-2" });

  test("no run → idle", () => {
    expect(edgeVisualState(null, edge)).toBe("idle");
  });

  test("no history from edge.from → idle", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "other", nextStepIds: ["step-2"] })] });
    expect(edgeVisualState(run, edge)).toBe("idle");
  });

  test("history from edge.from but nextStepIds doesn't include edge.to → idle", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", nextStepIds: ["step-3"] })] });
    expect(edgeVisualState(run, edge)).toBe("idle");
  });

  test("traversed (history took this edge) but edge.to not currently active → traversed", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", nextStepIds: ["step-2"] })] });
    expect(edgeVisualState(run, edge)).toBe("traversed");
  });

  test("traversed by the LATEST record and edge.to is active → flowing", () => {
    const run = makeRun({
      history: [makeRecord({ seq: 1, stepId: "step-1", nextStepIds: ["step-2"] })],
      active: [{ stepId: "step-2", taskId: "task-2", seq: 2 }],
    });
    expect(edgeVisualState(run, edge)).toBe("flowing");
  });

  test("traversed by an EARLIER record (not the latest) and edge.to active → traversed, not flowing", () => {
    const run = makeRun({
      history: [
        makeRecord({ seq: 1, stepId: "step-1", nextStepIds: ["step-2"] }),
        makeRecord({ seq: 2, stepId: "step-1", nextStepIds: ["step-3"] }),
      ],
      active: [{ stepId: "step-2", taskId: "task-2", seq: 3 }],
    });
    expect(edgeVisualState(run, edge)).toBe("traversed");
  });

  test("fan-out: latest record names edge.to among several nextStepIds and it's active → flowing", () => {
    const run = makeRun({
      history: [makeRecord({ seq: 1, stepId: "step-1", nextStepIds: ["step-2", "step-3"] })],
      active: [{ stepId: "step-2", taskId: "task-2", seq: 2 }],
    });
    expect(edgeVisualState(run, edge)).toBe("flowing");
  });
});

// ---------------------------------------------------------------------------
// latestTransition

describe("latestTransition", () => {
  test("no run → null", () => {
    expect(latestTransition(null)).toBeNull();
  });

  test("empty history → null", () => {
    expect(latestTransition(makeRun())).toBeNull();
  });

  test("every record terminal (no nextStepIds) → null", () => {
    const run = makeRun({ history: [makeRecord({ nextStepIds: [] }), makeRecord({ seq: 2, nextStepIds: [] })] });
    expect(latestTransition(run)).toBeNull();
  });

  test("returns the most recent record with a non-empty nextStepIds, EVERY target (a fan-out animates every edge)", () => {
    const run = makeRun({
      history: [
        makeRecord({ seq: 1, stepId: "a", nextStepIds: ["b"] }),
        makeRecord({ seq: 2, stepId: "b", nextStepIds: [] }),
        makeRecord({ seq: 3, stepId: "c", nextStepIds: ["d", "e"] }),
      ],
    });
    expect(latestTransition(run)).toEqual({ fromStepId: "c", toStepIds: ["d", "e"], seq: 3 });
  });

  test("deduplicates repeated targets", () => {
    const run = makeRun({ history: [makeRecord({ seq: 1, stepId: "a", nextStepIds: ["b", "b"] })] });
    expect(latestTransition(run)).toEqual({ fromStepId: "a", toStepIds: ["b"], seq: 1 });
  });

  test("skips trailing terminal records to find the latest real transition", () => {
    const run = makeRun({
      history: [
        makeRecord({ seq: 1, stepId: "a", nextStepIds: ["b"] }),
        makeRecord({ seq: 2, stepId: "b", nextStepIds: [] }),
      ],
    });
    expect(latestTransition(run)).toEqual({ fromStepId: "a", toStepIds: ["b"], seq: 1 });
  });
});

// ---------------------------------------------------------------------------
// toFlowNodes / toFlowEdges / graphFromFlow

describe("toFlowNodes / toFlowEdges", () => {
  test("toFlowNodes: id/type/position from the step, data.step is the step itself", () => {
    const step = makeStep({ id: "s1", position: { x: 10, y: 20 } });
    const [node] = toFlowNodes(makeGraph([step]));
    expect(node).toMatchObject({ id: "s1", type: "step", position: { x: 10, y: 20 } });
    expect(node!.data.step).toBe(step);
  });

  test("toFlowNodes: extra() merges additional data fields", () => {
    const step = makeStep({ id: "s1" });
    const [node] = toFlowNodes(makeGraph([step]), (s) => ({ isStart: s.id === "s1" }));
    expect(node!.data).toEqual({ step, isStart: true });
  });

  test("toFlowEdges: id/type/source/target/handles/data.label from the edge", () => {
    const edge = makeEdge({ id: "e1", from: "a", to: "b", label: "yes" });
    const [flowEdge] = toFlowEdges(makeGraph([], [edge]));
    expect(flowEdge).toMatchObject({
      id: "e1",
      type: "step",
      source: "a",
      target: "b",
      sourceHandle: "out",
      targetHandle: "in",
      data: { label: "yes" },
    });
  });

  test("graphFromFlow is the inverse of toFlowNodes/toFlowEdges (round-trips positions and labels)", () => {
    const step1 = makeStep({ id: "s1", position: { x: 1, y: 2 } });
    const step2 = makeStep({ id: "s2", position: { x: 3, y: 4 } });
    const edge = makeEdge({ id: "e1", from: "s1", to: "s2", label: "next" });
    const graph = makeGraph([step1, step2], [edge], "s1");

    const nodes = toFlowNodes(graph);
    const edges = toFlowEdges(graph);
    // Simulate a drag: move s1.
    nodes[0]!.position = { x: 99, y: 100 };

    const rebuilt = graphFromFlow(nodes, edges, graph.startStepId);
    expect(rebuilt.startStepId).toBe("s1");
    expect(rebuilt.steps.find((s) => s.id === "s1")?.position).toEqual({ x: 99, y: 100 });
    expect(rebuilt.steps.find((s) => s.id === "s2")?.position).toEqual({ x: 3, y: 4 });
    expect(rebuilt.edges).toEqual([{ id: "e1", from: "s1", to: "s2", label: "next" }]);
  });

  test("graphFromFlow defaults a missing/non-string data.label to empty string", () => {
    const nodes = toFlowNodes(makeGraph([makeStep({ id: "s1" })]));
    const edges = [
      { id: "e1", type: "step" as const, source: "s1", target: "s1", sourceHandle: "out", targetHandle: "in", data: {} },
    ];
    const rebuilt = graphFromFlow(nodes, edges, null);
    expect(rebuilt.edges[0]!.label).toBe("");
  });
});

// ---------------------------------------------------------------------------
// autoLayout

describe("autoLayout", () => {
  test("positions every step and preserves steps/edges/startStepId identity of content", () => {
    const a = makeStep({ id: "a" });
    const b = makeStep({ id: "b" });
    const c = makeStep({ id: "c" });
    const graph = makeGraph([a, b, c], [makeEdge({ id: "e1", from: "a", to: "b" }), makeEdge({ id: "e2", from: "b", to: "c" })], "a");

    const laid = autoLayout(graph);
    expect(laid.startStepId).toBe("a");
    expect(laid.edges).toEqual(graph.edges);
    expect(laid.steps.map((s) => s.id)).toEqual(["a", "b", "c"]);

    // Left-to-right layered layout: a strictly left of b strictly left of c.
    const posA = laid.steps.find((s) => s.id === "a")!.position;
    const posB = laid.steps.find((s) => s.id === "b")!.position;
    const posC = laid.steps.find((s) => s.id === "c")!.position;
    expect(posA.x).toBeLessThan(posB.x);
    expect(posB.x).toBeLessThan(posC.x);
  });

  test("ignores edges referencing a step not present in the graph", () => {
    const a = makeStep({ id: "a" });
    const graph = makeGraph([a], [makeEdge({ id: "e1", from: "a", to: "ghost" })], "a");
    expect(() => autoLayout(graph)).not.toThrow();
    expect(autoLayout(graph).steps).toHaveLength(1);
  });

  test("does not mutate the input graph", () => {
    const a = makeStep({ id: "a", position: { x: 0, y: 0 } });
    const graph = makeGraph([a]);
    autoLayout(graph);
    expect(graph.steps[0]!.position).toEqual({ x: 0, y: 0 });
  });
});

// ---------------------------------------------------------------------------
// stepTaskFor

describe("stepTaskFor", () => {
  test("no run → null", () => {
    expect(stepTaskFor([], null, "step-1")).toBeNull();
  });

  test("prefers the currently active execution over history", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-active", seq: 2 }],
      history: [makeRecord({ seq: 1, stepId: "step-1", taskId: "task-old" })],
    });
    const steps = [makeTask({ id: "task-active" }), makeTask({ id: "task-old" })];
    expect(stepTaskFor(steps, run, "step-1")?.id).toBe("task-active");
  });

  test("falls back to the latest history record's task when not active", () => {
    const run = makeRun({
      history: [
        makeRecord({ seq: 1, stepId: "step-1", taskId: "task-old" }),
        makeRecord({ seq: 2, stepId: "step-1", taskId: "task-new" }),
      ],
    });
    const steps = [makeTask({ id: "task-old" }), makeTask({ id: "task-new" })];
    expect(stepTaskFor(steps, run, "step-1")?.id).toBe("task-new");
  });

  test("step never executed → null", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "other" })] });
    expect(stepTaskFor([], run, "step-1")).toBeNull();
  });

  test("resolved task id not present in `steps` → null", () => {
    const run = makeRun({ history: [makeRecord({ stepId: "step-1", taskId: "missing" })] });
    expect(stepTaskFor([], run, "step-1")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// blockedSummary

describe("blockedSummary", () => {
  test("no run → null", () => {
    expect(blockedSummary(null)).toBeNull();
  });

  test("no blocked entries → null", () => {
    expect(blockedSummary(makeRun({ blocked: [] }))).toBeNull();
  });

  test("one blocked entry → its message, no suffix", () => {
    const run = makeRun({ blocked: [{ taskId: "t1", stepId: "s1", kind: "step-failed", message: "step failed" }] });
    expect(blockedSummary(run)).toBe("step failed");
  });

  test("several blocked entries → first message + (+N more)", () => {
    const run = makeRun({
      blocked: [
        { taskId: "t1", stepId: "s1", kind: "step-failed", message: "first" },
        { taskId: "t2", stepId: "s2", kind: "step-blocked", message: "second" },
        { taskId: "t3", stepId: "s3", kind: "handoff-missing", message: "third" },
      ],
    });
    expect(blockedSummary(run)).toBe("first (+2 more)");
  });
});

// ---------------------------------------------------------------------------
// responseKindLabel

describe("responseKindLabel", () => {
  test("null/undefined → null", () => {
    expect(responseKindLabel(null)).toBeNull();
    expect(responseKindLabel(undefined)).toBeNull();
  });

  test("maps every known kind to its display text + tone", () => {
    expect(responseKindLabel("handoff")).toEqual({ text: "Handed off", tone: "success" });
    expect(responseKindLabel("handoff-blocked")).toEqual({ text: "Reported blocked", tone: "warning" });
    expect(responseKindLabel("handoff-missing")).toEqual({ text: "No handoff", tone: "warning" });
    expect(responseKindLabel("handoff-invalid")).toEqual({ text: "Invalid handoff", tone: "warning" });
    expect(responseKindLabel("user-ask")).toEqual({ text: "Asked you", tone: "warning" });
    expect(responseKindLabel("error")).toEqual({ text: "Error", tone: "danger" });
    expect(responseKindLabel("cancelled")).toEqual({ text: "Cancelled", tone: "muted" });
    expect(responseKindLabel("delegate")).toEqual({ text: "Delegated", tone: "muted" });
  });
});

// ---------------------------------------------------------------------------
// handoffSourceChip

describe("handoffSourceChip", () => {
  const RUN_ID = "0123456789abcdef-run";

  test("pre-change row (neither field) → null", () => {
    expect(handoffSourceChip(makeRecord())).toBeNull();
  });

  test("flag without a run id → null", () => {
    expect(handoffSourceChip(makeRecord({ handoffFromOtherRun: true }))).toBeNull();
    expect(handoffSourceChip(makeRecord({ handoffFromOtherRun: true, handoffRunId: null }))).toBeNull();
  });

  test("run id without the flag → null", () => {
    expect(handoffSourceChip(makeRecord({ handoffRunId: RUN_ID }))).toBeNull();
    expect(handoffSourceChip(makeRecord({ handoffRunId: RUN_ID, handoffFromOtherRun: false }))).toBeNull();
  });

  test("both set → short 8-char id in the text, full id in the title", () => {
    expect(handoffSourceChip(makeRecord({ handoffRunId: RUN_ID, handoffFromOtherRun: true }))).toEqual({
      text: "Handoff from run 01234567",
      title: RUN_ID,
    });
  });
});

// ---------------------------------------------------------------------------
// stepReminded

describe("stepReminded", () => {
  test("no run → false", () => {
    expect(stepReminded(null, "step-1")).toBe(false);
  });

  test("step not currently active → false, even if an old record was reminded", () => {
    const run = makeRun({
      history: [makeRecord({ stepId: "step-1", taskId: "task-1", reminder: { at: 1, reason: "handoff-missing", runId: null, detail: "d", delivered: true } })],
    });
    expect(stepReminded(run, "step-1")).toBe(false);
  });

  test("active, and its own history record carries a reminder → true", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      history: [
        makeRecord({
          stepId: "step-1",
          taskId: "task-1",
          outcome: null,
          reminder: { at: 5, reason: "handoff-invalid", runId: "run-1", detail: "still no handoff", delivered: true },
        }),
      ],
    });
    expect(stepReminded(run, "step-1")).toBe(true);
  });

  test("active, but its own record has no reminder → false", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      history: [makeRecord({ stepId: "step-1", taskId: "task-1", outcome: null })],
    });
    expect(stepReminded(run, "step-1")).toBe(false);
  });

  test("a cycle: matches the ACTIVE execution's own record, not an earlier generation's", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-2", seq: 2 }],
      history: [
        makeRecord({
          seq: 1,
          stepId: "step-1",
          taskId: "task-1",
          outcome: "failed",
          reminder: { at: 1, reason: "handoff-missing", runId: null, detail: "old", delivered: true },
        }),
        makeRecord({ seq: 2, stepId: "step-1", taskId: "task-2", outcome: null }),
      ],
    });
    expect(stepReminded(run, "step-1")).toBe(false);
  });
});


// ---------------------------------------------------------------------------
// Subagent satellites
// ---------------------------------------------------------------------------

describe("subagentSatellitePosition", () => {
  test("a single satellite is centred under the 240px step card, one row below it", () => {
    const pos = subagentSatellitePosition(0, 1);
    expect(pos.x).toBe((LAYOUT_NODE_WIDTH - SUBAGENT_NODE_WIDTH) / 2);
    expect(pos.y).toBe(LAYOUT_NODE_HEIGHT + SUBAGENT_ROW_TOP);
  });

  test("wraps into rows of SUBAGENT_NODES_PER_ROW; a partial last row is centred on its own", () => {
    const count = SUBAGENT_NODES_PER_ROW + 1;
    const first = subagentSatellitePosition(0, count);
    const last = subagentSatellitePosition(SUBAGENT_NODES_PER_ROW, count);
    expect(last.y).toBe(first.y + SUBAGENT_NODE_HEIGHT + SUBAGENT_NODE_GAP);
    // The lone item on row 2 sits centred, like the single-satellite case.
    expect(last.x).toBe((LAYOUT_NODE_WIDTH - SUBAGENT_NODE_WIDTH) / 2);
    // Full row 1 is centred as a block, so its first column starts left of centre.
    expect(first.x).toBeLessThan(last.x);
  });
});

describe("stepLayoutFootprint / autoLayout with satellites", () => {
  test("a step without subagents keeps the bare card footprint", () => {
    expect(stepLayoutFootprint(makeStep())).toEqual({ width: LAYOUT_NODE_WIDTH, height: LAYOUT_NODE_HEIGHT });
  });

  test("the estimate covers the tallest card variant; a measured card size wins over it", () => {
    // Tallest StepNode variant (title + profile chip + transition:"all"
    // warning line) — see LAYOUT_NODE_HEIGHT's doc comment for the sum.
    expect(LAYOUT_NODE_HEIGHT).toBeGreaterThanOrEqual(93);
    const a = makeStep({ id: "a" });
    const b = makeStep({ id: "b" });
    const laidOut = autoLayout(
      { steps: [a, b], edges: [], startStepId: "a" },
      { measured: (id) => (id === "a" ? { width: 240, height: 180 } : null) },
    );
    const la = laidOut.steps.find((s) => s.id === "a")!;
    const lb = laidOut.steps.find((s) => s.id === "b")!;
    const [top, bottom] = la.position.y < lb.position.y ? [la, lb] : [lb, la];
    const topHeight = top.id === "a" ? 180 : LAYOUT_NODE_HEIGHT;
    expect(bottom.position.y).toBeGreaterThanOrEqual(top.position.y + topHeight);
  });

  test("satellite rows grow the footprint, and dagre spacing honours it", () => {
    const withSubs = makeStep({ id: "a", subagents: { profileIds: ["p1", "p2", "p3", "p4"], cap: null } });
    const fp = stepLayoutFootprint(withSubs);
    expect(fp.width).toBe(3 * SUBAGENT_NODE_WIDTH + 2 * SUBAGENT_NODE_GAP);
    expect(fp.height).toBe(LAYOUT_NODE_HEIGHT + SUBAGENT_ROW_TOP + 2 * (SUBAGENT_NODE_HEIGHT + SUBAGENT_NODE_GAP));

    // Two steps stacked in the same rank (no edge between them): the second
    // must start below the first one's satellites, not below its card.
    const plain = makeStep({ id: "b" });
    const laidOut = autoLayout({ steps: [withSubs, plain], edges: [], startStepId: "a" });
    const a = laidOut.steps.find((s) => s.id === "a")!;
    const b = laidOut.steps.find((s) => s.id === "b")!;
    const [top, bottom] = a.position.y < b.position.y ? [a, b] : [b, a];
    const topFootprint = stepLayoutFootprint(top);
    expect(bottom.position.y).toBeGreaterThanOrEqual(top.position.y + topFootprint.height);
  });
});

// ---------------------------------------------------------------------------
// Helper tasks behind the satellites

const helper = (taskId: string, overrides: Partial<DelegationHelper> = {}): DelegationHelper => ({
  taskId,
  profileId: "p1",
  persona: "Helper One",
  task: `do ${taskId}`,
  status: "running",
  ...overrides,
});

const round = (helpers: DelegationHelper[], overrides: Partial<DelegationRound> = {}): DelegationRound => ({
  seq: 1,
  requestedAt: 0,
  source: "block",
  nonce: "0a1b2c3d",
  helpers,
  rejected: [],
  deliveredAt: null,
  ...overrides,
});

const helperRow = (id: string, owner: string, overrides: Partial<Task> = {}): Task =>
  makeTask({
    id,
    title: `row ${id}`,
    helperOfTaskId: owner,
    helperProfileId: "p1",
    pipelineParentId: "parent",
    pipelineStepId: null,
    pendingInteractionCount: 0,
    ...overrides,
  });

const stepRow = (id: string, overrides: Partial<Task> = {}): Task =>
  makeTask({ id, pipelineParentId: "parent", pipelineStepId: "a", pendingInteractionCount: 0, ...overrides });

/** A run with step "a" active on `exec-1`, which asked for `helpers`. */
const delegating = (helpers: DelegationHelper[], overrides: Partial<PipelineRunState> = {}): PipelineRunState =>
  makeRun({
    active: [{ stepId: "a", taskId: "exec-1", seq: 1 }],
    history: [makeRecord({ stepId: "a", taskId: "exec-1", outcome: null, endedAt: null, delegations: [round(helpers)] })],
    ...overrides,
  });

const ids = (list: StepHelper[]) => list.map((h) => h.taskId);

describe("stepHelpers", () => {
  test("joins the current execution's round entries with their rows; the status is the round's", () => {
    const run = delegating([helper("h1", { status: "failed", error: "ended without a handoff" })]);
    const rows = [stepRow("exec-1"), helperRow("h1", "exec-1", { column: "review" })];
    expect(stepHelpers(rows, run, "a")).toEqual([
      {
        taskId: "h1",
        profileId: "p1",
        status: "failed",
        request: "do h1",
        error: "ended without a handoff",
        pendingCount: 0,
        task: rows[1]!,
      },
    ]);
    expect(stepHelpers(rows, run, "other")).toEqual([]);
    expect(stepHelpers(rows, null, "a")).toEqual([]);
  });

  test("a listed helper whose row isn't polled is kept, with no task to open", () => {
    const [only] = stepHelpers([stepRow("exec-1")], delegating([helper("h1")]), "a");
    expect(only!.task).toBeNull();
    expect(only!.status).toBe("running");
  });

  test("an earlier execution's helpers show only while one still has a question", () => {
    const run = makeRun({
      active: [{ stepId: "a", taskId: "exec-2", seq: 2 }],
      history: [
        makeRecord({ seq: 1, stepId: "a", taskId: "exec-1", delegations: [round([helper("old-quiet"), helper("old-asking")])] }),
        makeRecord({ seq: 2, stepId: "a", taskId: "exec-2", delegations: [round([helper("new")])] }),
      ],
    });
    const rows = [
      stepRow("exec-1"),
      stepRow("exec-2"),
      helperRow("old-quiet", "exec-1"),
      helperRow("old-asking", "exec-1", { pendingInteractionCount: 2 }),
      helperRow("new", "exec-2"),
    ];
    expect(ids(stepHelpers(rows, run, "a"))).toEqual(["old-asking", "new"]);
  });

  test("after a Retry, rounds asked for before the new attempt are the earlier one's", () => {
    // A Retry reuses the record: it only stamps `attemptStartedAt`.
    const run = makeRun({
      active: [{ stepId: "a", taskId: "exec-1", seq: 1 }],
      history: [makeRecord({
        stepId: "a",
        taskId: "exec-1",
        attemptStartedAt: 100,
        delegations: [
          round([helper("stopped", { status: "cancelled" }), helper("asking", { status: "cancelled" })], { requestedAt: 50 }),
          round([helper("again", { status: "succeeded" })], { seq: 2, requestedAt: 150 }),
        ],
      })],
    });
    const rows = [stepRow("exec-1"), helperRow("stopped", "exec-1"), helperRow("asking", "exec-1"), helperRow("again", "exec-1")];
    expect(ids(stepHelpers(rows, run, "a"))).toEqual(["again"]);
    const step = makeStep({ id: "a", subagents: { profileIds: ["p1"], cap: null } });
    const [satellite] = subagentSatellites(step, stepHelpers(rows, run, "a"));
    expect(satellite!.visual).toBe("done");
    expect(satelliteStatusText(satellite!)).toBe("Finished — 1 helper ran for this persona in this execution.");
    // A pending question keeps an earlier attempt's helper answerable.
    const pending = rows.map((r) => (r.id === "asking" ? { ...r, pendingInteractionCount: 1 } : r));
    expect(ids(stepHelpers(pending, run, "a"))).toEqual(["asking", "again"]);
  });

  test("a step task re-run by a Return shows only its latest record's helpers", () => {
    const run = makeRun({
      active: [{ stepId: "a", taskId: "exec-1", seq: 2 }],
      history: [
        makeRecord({ seq: 1, stepId: "a", taskId: "exec-1", delegations: [round([helper("first", { status: "succeeded" })])] }),
        makeRecord({ seq: 2, stepId: "a", taskId: "exec-1", outcome: null, delegations: [round([helper("second")])] }),
      ],
    });
    const rows = [stepRow("exec-1"), helperRow("first", "exec-1", { column: "running" }), helperRow("second", "exec-1")];
    // `first` is listed by an older record, so its live-looking row isn't
    // picked up a second time as a not-yet-listed helper either.
    expect(ids(stepHelpers(rows, run, "a"))).toEqual(["second"]);
  });

  test("with nothing active, the latest execution's helpers remain", () => {
    const run = makeRun({
      status: "done",
      history: [
        makeRecord({ seq: 1, stepId: "a", taskId: "exec-1", delegations: [round([helper("h1", { status: "succeeded" })])] }),
        makeRecord({ seq: 2, stepId: "a", taskId: "exec-2", delegations: [round([helper("h2", { status: "succeeded" })])] }),
      ],
    });
    expect(ids(stepHelpers([stepRow("exec-1"), stepRow("exec-2")], run, "a"))).toEqual(["h2"]);
  });

  test("every concurrent execution of a step counts", () => {
    const run = makeRun({
      active: [{ stepId: "a", taskId: "exec-1", seq: 1 }, { stepId: "a", taskId: "exec-2", seq: 2 }],
      history: [
        makeRecord({ seq: 1, stepId: "a", taskId: "exec-1", delegations: [round([helper("h1")])] }),
        makeRecord({ seq: 2, stepId: "a", taskId: "exec-2", delegations: [round([helper("h2")])] }),
      ],
    });
    expect(ids(stepHelpers([stepRow("exec-1"), stepRow("exec-2")], run, "a"))).toEqual(["h1", "h2"]);
  });

  test("a live helper row not yet in a round counts as running; a settled or foreign one doesn't", () => {
    const rows = [
      stepRow("exec-1"),
      helperRow("fresh", "exec-1", { column: "running", title: "check the docs" }),
      helperRow("settled", "exec-1", { column: "ready" }),
      helperRow("elsewhere", "exec-9", { column: "running" }),
    ];
    const got = stepHelpers(rows, delegating([]), "a");
    expect(ids(got)).toEqual(["fresh"]);
    expect(got[0]).toMatchObject({ status: "running", request: "check the docs", profileId: "p1" });
  });
});

describe("subagentSatellites", () => {
  const step = makeStep({ id: "a", subagents: { profileIds: ["p1", "p2"], cap: 2 } });
  const sat = (helpers: DelegationHelper[], rows: Task[] = []) =>
    subagentSatellites(step, stepHelpers([stepRow("exec-1"), ...rows], delegating(helpers), "a"));
  const statuses = (...list: DelegationHelper["status"][]) =>
    sat(list.map((status, i) => helper(`h${i}`, { status })))[0]!;

  test("editor case: every configured persona, idle, in configured order", () => {
    const sats = subagentSatellites(step);
    expect(sats.map((s) => [s.profileId, s.visual, s.instances.length, s.pendingCount])).toEqual([
      ["p1", "idle", 0, 0],
      ["p2", "idle", 0, 0],
    ]);
    expect(sats[0]!.nodeId).toBe("sub:a:p1");
  });

  test("working while any runs; then failed if any failed; done only when all succeeded", () => {
    expect(statuses("failed", "running", "succeeded").visual).toBe("working");
    expect(statuses("succeeded", "failed").visual).toBe("failed");
    expect(statuses("succeeded", "succeeded").visual).toBe("done");
    expect(statuses("cancelled", "failed").visual).toBe("failed");
    expect(statuses("succeeded", "cancelled").visual).toBe("idle");
  });

  test("helpers go to their own persona, running first, and are counted on the node", () => {
    const sats = sat([
      helper("done-1", { status: "succeeded" }),
      helper("run-1"),
      helper("done-2", { status: "succeeded" }),
      helper("other", { profileId: "p2" }),
      helper("stranger", { profileId: "p9" }),
    ]);
    expect(sats).toHaveLength(2);
    expect(ids(sats[0]!.instances)).toEqual(["run-1", "done-1", "done-2"]);
    expect(ids(sats[1]!.instances)).toEqual(["other"]);
    expect(toSubagentFlowNodes(sats)[0]!.data.instanceCount).toBe(3);
  });

  test("pending questions are summed onto the persona that asks", () => {
    const sats = sat(
      [helper("h1"), helper("h2"), helper("h3", { profileId: "p2" })],
      [helperRow("h1", "exec-1", { pendingInteractionCount: 1 }), helperRow("h2", "exec-1", { pendingInteractionCount: 2 })],
    );
    expect(sats.map((s) => s.pendingCount)).toEqual([3, 0]);
    expect(toSubagentFlowNodes(sats).map((n) => n.data.pendingCount)).toEqual([3, 0]);
  });

  test("the status line names what happened", () => {
    expect(satelliteStatusText(statuses("running", "running"))).toBe("Working now — 2 helpers running for this persona.");
    expect(satelliteStatusText(statuses("succeeded", "failed"))).toBe("Failed — 1 of 2 helpers failed in this execution.");
    expect(satelliteStatusText(statuses("succeeded"))).toBe("Finished — 1 helper ran for this persona in this execution.");
    expect(satelliteStatusText(statuses("cancelled"))).toBe("Stopped — 1 of 1 helper cancelled in this execution.");
    expect(satelliteStatusText(subagentSatellites(step)[0]!)).toStartWith("Available —");
  });
});

describe("toSubagentFlowNodes / toSubagentFlowEdges", () => {
  test("nodes are non-interactive children of their step, positioned per step", () => {
    const a = makeStep({ id: "a", subagents: { profileIds: ["p1", "p2"], cap: null } });
    const b = makeStep({ id: "b", subagents: { profileIds: ["p3"], cap: null } });
    const sats = [...subagentSatellites(a), ...subagentSatellites(b)];
    const nodes = toSubagentFlowNodes(sats, () => ({ readOnly: true }));
    expect(nodes.map((n) => n.parentId)).toEqual(["a", "a", "b"]);
    expect(nodes.every((n) => n.type === "subagent" && n.draggable === false && n.selectable === false)).toBe(true);
    // b's lone satellite is centred like a single one, not placed as the
    // third of a three-wide row.
    expect(nodes[2]!.position).toEqual(subagentSatellitePosition(0, 1));
    expect(nodes[0]!.position).toEqual(subagentSatellitePosition(0, 2));
    expect(nodes[1]!.position).toEqual(subagentSatellitePosition(1, 2));
    expect(nodes[0]!.data).toMatchObject({ stepId: "a", profileId: "p1", visual: "idle", readOnly: true });

    const edges = toSubagentFlowEdges(sats);
    expect(edges.map((e) => [e.source, e.target, e.sourceHandle, e.targetHandle])).toEqual([
      ["a", "sub:a:p1", "delegate", "in"],
      ["a", "sub:a:p2", "delegate", "in"],
      ["b", "sub:b:p3", "delegate", "in"],
    ]);
    expect(edges[0]!.id).toBe("edge:sub:a:p1");
    expect(edges[0]!.data?.visual).toBe("idle");
  });

  const step = makeStep({ id: "a", subagents: { profileIds: ["p1"], cap: null } });
  const withStatus = (status: DelegationHelper["status"], pending = 0) =>
    subagentSatellites(
      step,
      stepHelpers(
        [stepRow("exec-1"), helperRow("h1", "exec-1", { pendingInteractionCount: pending })],
        delegating([helper("h1", { status })]),
        "a",
      ),
    );

  test("the edge follows the node, except that a failure stays neutral on it", () => {
    expect(toSubagentFlowEdges(withStatus("running"))[0]!.data?.visual).toBe("working");
    expect(toSubagentFlowEdges(withStatus("succeeded"))[0]!.data?.visual).toBe("done");
    expect(toSubagentFlowNodes(withStatus("failed"))[0]!.data.visual).toBe("failed");
    expect(toSubagentFlowEdges(withStatus("failed"))[0]!.data?.visual).toBe("idle");
  });

  test("satellitesSignature changes with a helper's status and pending question, not otherwise", () => {
    const running = satellitesSignature(withStatus("running"));
    expect(satellitesSignature(withStatus("running"))).toBe(running);
    expect(satellitesSignature(withStatus("succeeded"))).not.toBe(running);
    expect(satellitesSignature(withStatus("running", 1))).not.toBe(running);
    // Same visual, one helper's status differing underneath.
    const pair = (second: DelegationHelper["status"]) =>
      satellitesSignature(
        subagentSatellites(step, stepHelpers([stepRow("exec-1")], delegating([helper("h1"), helper("h2", { status: second })]), "a")),
      );
    expect(pair("succeeded")).not.toBe(pair("failed"));
  });
});

describe("executionCancelled", () => {
  const record = (outcome: string | null, seq = 1) =>
    ({ history: [{ taskId: "exec-1", seq, outcome }] }) as unknown as Parameters<typeof executionCancelled>[0];
  const active = { stepId: "a", taskId: "exec-1", seq: 1 };

  test("only the cancelled record of this very execution counts", () => {
    expect(executionCancelled(record("cancelled"), active)).toBe(true);
    expect(executionCancelled(record(null), active)).toBe(false);
    expect(executionCancelled(record("cancelled", 2), active)).toBe(false);
  });
});

describe("executionAwaitingHelpers", () => {
  test("true only for an active execution with an undelivered round on a live run", () => {
    expect(executionAwaitingHelpers(delegating([helper("h1")]), "exec-1")).toBe(true);
    // All settled, results not delivered yet: the step still resumes by itself.
    expect(executionAwaitingHelpers(delegating([helper("h1", { status: "failed" })]), "exec-1")).toBe(true);
    // Cancelled or wholly rejected: the step is still owed that answer.
    expect(executionAwaitingHelpers(delegating([helper("h1", { status: "cancelled" })]), "exec-1")).toBe(true);
    expect(executionAwaitingHelpers(delegating([]), "exec-1")).toBe(true);
    expect(executionAwaitingHelpers(delegating([helper("h1")], { status: "cancelled" }), "exec-1")).toBe(false);
    expect(executionAwaitingHelpers(delegating([helper("h1")], { status: "done" }), "exec-1")).toBe(false);
    expect(executionAwaitingHelpers(delegating([helper("h1")], { active: [] }), "exec-1")).toBe(false);
    expect(executionAwaitingHelpers(delegating([helper("h1")]), "exec-9")).toBe(false);
    expect(executionAwaitingHelpers(delegating([], { history: [] }), "exec-1")).toBe(false);
    expect(executionAwaitingHelpers(null, "exec-1")).toBe(false);
  });

  test("a delivered round or a closed record is not waited on, and only the active execution's record is read", () => {
    const run = (latest: DelegationRound[]) =>
      makeRun({
        active: [{ stepId: "a", taskId: "exec-1", seq: 2 }],
        history: [
          // An older execution left open must not speak for the active one.
          makeRecord({ seq: 1, stepId: "a", taskId: "exec-1", outcome: null, delegations: [round([helper("h0")])] }),
          makeRecord({ seq: 2, stepId: "a", taskId: "exec-1", outcome: null, delegations: latest }),
        ],
      });
    expect(executionAwaitingHelpers(run([round([helper("h1")], { deliveredAt: 5 })]), "exec-1")).toBe(false);
    expect(executionAwaitingHelpers(run([round([helper("h1")])]), "exec-1")).toBe(true);
    const closed = delegating([helper("h1")]);
    closed.history[0]!.outcome = "succeeded";
    expect(executionAwaitingHelpers(closed, "exec-1")).toBe(false);
  });
});

describe("helperStripNames", () => {
  const snapshot = {
    graph: makeGraph([makeStep({ id: "a", name: "Build" })]),
    maxSteps: 5,
    profiles: { p1: { id: "p1", name: "Test Reviewer" } as AgentProfileSnapshot },
    capturedAt: 1,
  };
  const row = helperRow("h1", "exec-1");

  test("the step that asked and the persona, from the run", () => {
    expect(helperStripNames(row, delegating([helper("h1")], { snapshot }))).toEqual({
      stepName: "Build",
      personaName: "Test Reviewer",
    });
  });

  test("falls back to the helper's frozen profile, then says unknown", () => {
    const frozen = { ...row, agentProfile: { name: "Frozen Persona" } as AgentProfileSnapshot };
    expect(helperStripNames(frozen, makeRun())).toEqual({ stepName: "unknown", personaName: "Frozen Persona" });
    expect(helperStripNames(row, null)).toEqual({ stepName: "unknown", personaName: "unknown" });
  });
});

describe("pipelineAttentionStepTask with helpers", () => {
  const parentOf = (run: PipelineRunState) => makeTask({ id: "parent", pipelineRun: run });

  test("a helper's question outranks a block, and a step's question outranks the helper's", () => {
    const run = delegating([helper("h1")], {
      blocked: [{ taskId: "exec-1", stepId: "a", kind: "step-failed", message: "boom" }],
    });
    const asking = helperRow("h1", "exec-1", { pendingInteractionCount: 1 });
    expect(pipelineAttentionStepTask(parentOf(run), [stepRow("exec-1"), asking])?.id).toBe("h1");
    expect(
      pipelineAttentionStepTask(parentOf(run), [stepRow("exec-1", { pendingInteractionCount: 1 }), asking])?.id,
    ).toBe("exec-1");
    expect(pipelineAttentionStepTask(parentOf(run), [stepRow("exec-1"), helperRow("h1", "exec-1")])?.id).toBe("exec-1");
  });
});

describe("reconcileFlowItems", () => {
  test("keeps the previous object for an unchanged key and takes the fresh one otherwise", () => {
    const memory = new Map<string, { key: string; item: { id: string; v: number } }>();
    const first = reconcileFlowItems(memory, [{ id: "x", v: 1 }, { id: "y", v: 1 }], (i) => `${i.id}:${i.v}`);
    const second = reconcileFlowItems(memory, [{ id: "x", v: 1 }, { id: "y", v: 2 }], (i) => `${i.id}:${i.v}`);
    expect(second[0]).toBe(first[0]);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1]!.v).toBe(2);
    // Items that vanished are forgotten.
    reconcileFlowItems(memory, [], (i) => `${i.id}:${i.v}`);
    expect(memory.size).toBe(0);
  });

  test("subagentNodeKey / subagentEdgeKey cover position, parent, data and visual", () => {
    const idle = subagentSatellites(makeStep({ id: "a", subagents: { profileIds: ["p1"], cap: null } }));
    const working = [{ ...idle[0]!, visual: "working" as const }];
    expect(subagentNodeKey(toSubagentFlowNodes(idle)[0]!)).not.toBe(subagentNodeKey(toSubagentFlowNodes(working)[0]!));
    expect(subagentEdgeKey(toSubagentFlowEdges(idle)[0]!)).not.toBe(subagentEdgeKey(toSubagentFlowEdges(working)[0]!));
  });
});

// ---------------------------------------------------------------------------
// stepAttention / sameStepAttention

describe("stepAttention", () => {
  const asking = (overrides: Partial<Task> = {}) =>
    makeTask({ id: "task-1", column: "running", pendingInteractionCount: 1, ...overrides });

  test("no run → null", () => {
    expect(stepAttention(null, "step-1", [])).toBeNull();
    expect(stepAttention(undefined, "step-1", [])).toBeNull();
  });

  test("row 1 — asking mid-turn: answer, while the lifecycle visual still reads active", () => {
    const run = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    const steps = [asking()];
    expect(stepAttention(run, "step-1", steps)).toEqual({ kind: "answer", label: "Answer", message: null });
    expect(stepVisualState(run, "step-1", steps)).toBe("active");
  });

  test("row 2 — a question still pending after the turn carries the block's message", () => {
    const run = makeRun({
      status: "blocked",
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: "task-1", stepId: "step-1", kind: "step-blocked", message: 'step "One" is waiting for you' }],
    });
    expect(stepAttention(run, "step-1", [asking({ column: "review" })])).toEqual({
      kind: "answer",
      label: "Answer",
      message: 'step "One" is waiting for you',
    });
  });

  test("row 2 — once the pending count dropped, the remaining block reads Review", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: "task-1", stepId: "step-1", kind: "step-blocked", message: "waiting" }],
    });
    expect(stepAttention(run, "step-1", [asking({ pendingInteractionCount: 0, column: "review" })])).toEqual({
      kind: "review",
      label: "Review",
      message: "waiting",
    });
  });

  test("row 3 — error: a step-failed block on a blocked step task → review with the message", () => {
    const run = makeRun({
      status: "blocked",
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: "task-1", stepId: "step-1", kind: "step-failed", message: "API error" }],
    });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "blocked" })])).toEqual({
      kind: "review",
      label: "Review",
      message: "API error",
    });
  });

  test("row 3 — the step task's own column reads blocked before any block lands → review, no message", () => {
    const run = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "blocked" })])).toEqual({
      kind: "review",
      label: "Review",
      message: null,
    });
  });

  test("row 4 — missing handoff and a step-blocked handoff both read Review", () => {
    for (const kind of ["handoff-missing", "handoff-invalid", "step-blocked"] as const) {
      const run = makeRun({
        active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
        blocked: [{ taskId: "task-1", stepId: "step-1", kind, message: `blocked: ${kind}` }],
      });
      expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "review" })])).toEqual({
        kind: "review",
        label: "Review",
        message: `blocked: ${kind}`,
      });
    }
  });

  test("a block naming the active execution by taskId only still matches", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: "task-1", stepId: null, kind: "step-failed", message: "boom" }],
    });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "review" })])?.message).toBe("boom");
  });

  test("row 5 — a run-level block highlights the named step even though it isn't active", () => {
    const run = makeRun({
      status: "blocked",
      history: [makeRecord({ seq: 1, stepId: "step-1", taskId: "task-1", nextStepIds: [] })],
      blocked: [{ taskId: null, stepId: "step-2", kind: "step-cap", message: "step cap reached" }],
    });
    const steps = [makeTask({ id: "task-1", column: "review" })];
    expect(stepAttention(run, "step-2", steps)).toEqual({ kind: "review", label: "Review", message: "step cap reached" });
    expect(stepVisualState(run, "step-2", steps)).toBe("idle");
  });

  test("a block naming another step never leaks onto this one", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      blocked: [{ taskId: null, stepId: "step-2", kind: "step-cap", message: "cap" }],
    });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "running" })])).toBeNull();
  });

  test("an active execution sitting in review for a manual Advance, with no block → null (D18)", () => {
    const run = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "review", pendingInteractionCount: 0 })])).toBeNull();
  });

  test("two pending questions → Answer (2), summed across every active execution of the step", () => {
    const single = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    expect(stepAttention(single, "step-1", [asking({ pendingInteractionCount: 2 })])?.label).toBe("Answer (2)");

    const fanIn = makeRun({
      active: [
        { stepId: "step-1", taskId: "task-1", seq: 1 },
        { stepId: "step-1", taskId: "task-2", seq: 2 },
      ],
    });
    expect(stepAttention(fanIn, "step-1", [asking(), asking({ id: "task-2" })])?.label).toBe("Answer (2)");
  });

  test("a leftover pending card on a settled step (latest history execution) → answer", () => {
    const run = makeRun({
      status: "done",
      history: [
        makeRecord({ seq: 1, stepId: "step-1", taskId: "task-old" }),
        makeRecord({ seq: 2, stepId: "step-1", taskId: "task-new" }),
      ],
    });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-new", column: "review", pendingInteractionCount: 1 })])).toEqual({
      kind: "answer",
      label: "Answer",
      message: null,
    });
    // An older generation's leftover counts too — the same set the attention
    // resolver scans, so a card reading Answer always has a node glowing.
    expect(
      stepAttention(run, "step-1", [
        makeTask({ id: "task-old", column: "review", pendingInteractionCount: 1 }),
        makeTask({ id: "task-new", column: "review", pendingInteractionCount: 0 }),
      ]),
    ).toEqual({ kind: "answer", label: "Answer", message: null });
  });

  test("a cycle: an earlier execution's leftover question still glows while the step re-runs", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-2", seq: 3 }],
      history: [
        makeRecord({ seq: 1, stepId: "step-1", taskId: "task-1" }),
        makeRecord({ seq: 2, stepId: "step-2", taskId: "task-other" }),
        makeRecord({ seq: 3, stepId: "step-1", taskId: "task-2" }),
      ],
    });
    const steps = [
      makeTask({ id: "task-1", column: "review", pendingInteractionCount: 1 }),
      makeTask({ id: "task-2", column: "running", pendingInteractionCount: 0 }),
    ];
    expect(stepAttention(run, "step-1", steps)).toEqual({ kind: "answer", label: "Answer", message: null });
    // Agrees with the resolver: the card's Answer lands on that leftover.
    const parent = makeTask({ id: "parent", pipelineId: "pipeline-1", pipelineRun: run });
    const rows = steps.map((t) => ({ ...t, pipelineParentId: "parent" }));
    expect(pipelineAttentionStepTask(parent, rows)?.id).toBe("task-1");
    // The other step of the cycle needs nothing.
    expect(stepAttention(run, "step-2", steps)).toBeNull();
  });

  test("an active execution also present in history is counted once", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }],
      history: [makeRecord({ seq: 1, stepId: "step-1", taskId: "task-1" })],
    });
    expect(stepAttention(run, "step-1", [asking()])?.label).toBe("Answer");
  });

  test("a settled execution's blocked column doesn't read Review while the step re-runs", () => {
    const run = makeRun({
      active: [{ stepId: "step-1", taskId: "task-2", seq: 2 }],
      history: [
        makeRecord({ seq: 1, stepId: "step-1", taskId: "task-1", outcome: "failed" }),
        makeRecord({ seq: 2, stepId: "step-1", taskId: "task-2" }),
      ],
    });
    const steps = [makeTask({ id: "task-1", column: "blocked" }), makeTask({ id: "task-2", column: "running" })];
    expect(stepAttention(run, "step-1", steps)).toBeNull();
  });

  test("a settled step whose own column reads blocked is not an attention (only active ones are)", () => {
    const run = makeRun({ history: [makeRecord({ seq: 1, stepId: "step-1", taskId: "task-1", outcome: "failed" })] });
    expect(stepAttention(run, "step-1", [makeTask({ id: "task-1", column: "blocked" })])).toBeNull();
  });

  test("a step that never ran, or whose row isn't polled yet → null", () => {
    expect(stepAttention(makeRun(), "step-1", [])).toBeNull();
    const run = makeRun({ active: [{ stepId: "step-1", taskId: "task-1", seq: 1 }] });
    expect(stepAttention(run, "step-1", [])).toBeNull();
  });
});

describe("sameStepAttention", () => {
  test("null and undefined both mean no attention and compare equal", () => {
    expect(sameStepAttention(null, null)).toBe(true);
    expect(sameStepAttention(undefined, null)).toBe(true);
    expect(sameStepAttention(null, undefined)).toBe(true);
  });

  test("no attention vs some attention → not equal", () => {
    const a = { kind: "answer" as const, label: "Answer", message: null };
    expect(sameStepAttention(a, null)).toBe(false);
    expect(sameStepAttention(undefined, a)).toBe(false);
  });

  test("structurally equal objects compare equal even when they're different references", () => {
    expect(
      sameStepAttention(
        { kind: "review", label: "Review", message: "m" },
        { kind: "review", label: "Review", message: "m" },
      ),
    ).toBe(true);
  });

  test("a difference in kind, label or message is detected", () => {
    const base = { kind: "answer" as const, label: "Answer", message: null as string | null };
    expect(sameStepAttention(base, { ...base, kind: "review" })).toBe(false);
    expect(sameStepAttention(base, { ...base, label: "Answer (2)" })).toBe(false);
    expect(sameStepAttention(base, { ...base, message: "now blocked" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// pipelineAttentionStepTask

describe("pipelineAttentionStepTask", () => {
  const parentWith = (run: Partial<PipelineRunState> | null) =>
    makeTask({
      id: "parent",
      pipelineId: "pipeline-1",
      column: "running",
      pipelineRun: run ? makeRun(run) : null,
    });
  const step = (id: string, overrides: Partial<Task> = {}) =>
    makeTask({ id, pipelineParentId: "parent", column: "running", pendingInteractionCount: 0, ...overrides });

  test("a parent without a run → null", () => {
    expect(pipelineAttentionStepTask(parentWith(null), [step("a", { pendingInteractionCount: 1 })])).toBeNull();
  });

  test("a pending question beats a task-level block", () => {
    const parent = parentWith({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
      ],
      blocked: [{ taskId: "a", stepId: "s1", kind: "step-failed", message: "boom" }],
    });
    const tasks = [step("a", { column: "blocked" }), step("b", { pendingInteractionCount: 1 })];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("b");
  });

  test("several asking at once → the earliest-launched (run.active array order)", () => {
    const parent = parentWith({
      active: [
        { stepId: "s2", taskId: "b", seq: 2 },
        { stepId: "s1", taskId: "a", seq: 3 },
      ],
    });
    const tasks = [step("a", { pendingInteractionCount: 1 }), step("b", { pendingInteractionCount: 2 })];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("b");
  });

  test("the block tier skips a block whose step row isn't polled yet", () => {
    const parent = parentWith({
      active: [
        { stepId: "s1", taskId: "missing", seq: 1 },
        { stepId: "s2", taskId: "a", seq: 2 },
      ],
      blocked: [
        { taskId: "missing", stepId: "s1", kind: "handoff-missing", message: "x" },
        { taskId: "a", stepId: "s2", kind: "handoff-invalid", message: "y" },
      ],
    });
    expect(pipelineAttentionStepTask(parent, [step("a", { column: "review" })])?.id).toBe("a");
  });

  test("only run-level blocks (no step task) → null, the run view alone", () => {
    const parent = parentWith({
      status: "blocked",
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" })],
      blocked: [{ taskId: null, stepId: "s2", kind: "step-cap", message: "cap" }],
    });
    expect(pipelineAttentionStepTask(parent, [step("a", { column: "review" })])).toBeNull();
  });

  test("an active execution whose own column reads blocked, before run.blocked catches up", () => {
    const parent = parentWith({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
      ],
    });
    expect(pipelineAttentionStepTask(parent, [step("a"), step("b", { column: "blocked" })])?.id).toBe("b");
  });

  test("a leftover pending card on a settled step → the latest such history execution", () => {
    const parent = parentWith({
      status: "done",
      history: [
        makeRecord({ seq: 1, stepId: "s1", taskId: "a" }),
        makeRecord({ seq: 2, stepId: "s2", taskId: "b" }),
        makeRecord({ seq: 3, stepId: "s3", taskId: "c" }),
      ],
    });
    const tasks = [
      step("a", { column: "review", pendingInteractionCount: 1 }),
      step("b", { column: "review", pendingInteractionCount: 1 }),
      step("c", { column: "review" }),
    ];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("b");
  });

  test("a leftover question on a finished execution beats a blocked re-run of the same step", () => {
    // A cycle re-ran s1: the first execution still holds an unanswered
    // question, the re-run is blocked. Answer must open the row that asks —
    // the same execution the s1 node click opens (stepNodeTaskFor).
    const parent = parentWith({
      status: "blocked",
      history: [
        makeRecord({ seq: 1, stepId: "s1", taskId: "a" }),
        makeRecord({ seq: 2, stepId: "s1", taskId: "b" }),
      ],
      active: [{ stepId: "s1", taskId: "b", seq: 2 }],
      blocked: [{ taskId: "b", stepId: "s1", kind: "step-failed", message: "boom" }],
    });
    const tasks = [
      step("a", { column: "review", pendingInteractionCount: 1 }),
      step("b", { column: "blocked" }),
    ];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("a");
    expect(stepNodeTaskFor(tasks, parent.pipelineRun, "s1")?.id).toBe("a");
  });

  test("a leftover question on another settled step beats a task-level block and a blocked column", () => {
    const parent = parentWith({
      status: "blocked",
      history: [
        makeRecord({ seq: 1, stepId: "s1", taskId: "a" }),
        makeRecord({ seq: 2, stepId: "s2", taskId: "b" }),
        makeRecord({ seq: 3, stepId: "s3", taskId: "c" }),
      ],
      active: [
        { stepId: "s2", taskId: "b", seq: 2 },
        { stepId: "s3", taskId: "c", seq: 3 },
      ],
      blocked: [{ taskId: "b", stepId: "s2", kind: "handoff-missing", message: "x" }],
    });
    const tasks = [
      step("a", { column: "review", pendingInteractionCount: 1 }),
      step("b", { column: "review" }),
      step("c", { column: "blocked" }),
    ];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("a");
  });

  test("nothing needs the user → null", () => {
    const parent = parentWith({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    expect(pipelineAttentionStepTask(parent, [step("a")])).toBeNull();
  });

  test("a row belonging to another pipeline parent is never returned", () => {
    const parent = parentWith({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    const foreign = makeTask({ id: "a", pipelineParentId: "other-parent", pendingInteractionCount: 1 });
    expect(pipelineAttentionStepTask(parent, [foreign])).toBeNull();
  });

  test("a preferred step id that still has a pending question wins over the tiers", () => {
    const parent = parentWith({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
      ],
    });
    const tasks = [step("a", { pendingInteractionCount: 1 }), step("b", { pendingInteractionCount: 1 })];
    expect(pipelineAttentionStepTask(parent, tasks, "b")?.id).toBe("b");
  });

  test("with nothing asking, a preferred step whose column reads blocked, or that a run.blocked entry names, wins", () => {
    const parent = parentWith({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
        { stepId: "s3", taskId: "c", seq: 3 },
      ],
      blocked: [{ taskId: "c", stepId: "s3", kind: "step-blocked", message: "waiting" }],
    });
    const tasks = [step("a"), step("b", { column: "blocked" }), step("c", { column: "review" })];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("c");
    expect(pipelineAttentionStepTask(parent, tasks, "b")?.id).toBe("b");
    expect(pipelineAttentionStepTask(parent, tasks, "c")?.id).toBe("c");
  });

  test("a preferred step that's only blocked loses to another step's open question", () => {
    // Fan-out: A and B both asked; A was answered and then blocked on a
    // missing handoff while B's question is still open. The toast still
    // names A, but Answer must open B, the row that asks.
    const parent = parentWith({
      status: "blocked",
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
      ],
      blocked: [{ taskId: "a", stepId: "s1", kind: "handoff-missing", message: "x" }],
    });
    const tasks = [step("a", { column: "blocked" }), step("b", { pendingInteractionCount: 1 })];
    expect(pipelineAttentionStepTask(parent, tasks, "a")?.id).toBe("b");
  });

  test("a preferred step that's only blocked still beats an earlier block when nothing asks", () => {
    const parent = parentWith({
      status: "blocked",
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
      ],
      blocked: [
        { taskId: "a", stepId: "s1", kind: "step-failed", message: "boom" },
        { taskId: "b", stepId: "s2", kind: "handoff-missing", message: "x" },
      ],
    });
    const tasks = [step("a", { column: "blocked" }), step("b", { column: "blocked" })];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("a");
    expect(pipelineAttentionStepTask(parent, tasks, "b")?.id).toBe("b");
  });

  test("a preferred step answered since falls through to the step that still needs the user", () => {
    // Two steps asked at once; the parent-keyed toast still names the first
    // asker after it was answered, while the second's question is open.
    const parent = parentWith({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s2", taskId: "b", seq: 2 },
      ],
    });
    const tasks = [step("a"), step("b", { pendingInteractionCount: 1 })];
    expect(pipelineAttentionStepTask(parent, tasks, "a")?.id).toBe("b");
  });

  test("a preferred step answered since, with nothing else needing the user → null (run view alone)", () => {
    const parent = parentWith({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    expect(pipelineAttentionStepTask(parent, [step("a"), step("b")], "a")).toBeNull();
  });

  test("a preferred step id that isn't polled falls through to the tiers", () => {
    const parent = parentWith({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    expect(pipelineAttentionStepTask(parent, [step("a", { pendingInteractionCount: 1 })], "gone")?.id).toBe("a");
    expect(pipelineAttentionStepTask(parent, [step("a")], "gone")).toBeNull();
  });

  test("a preferred step id belonging to another parent is never returned", () => {
    const parent = parentWith({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    const foreign = makeTask({ id: "x", pipelineParentId: "other-parent", pendingInteractionCount: 1 });
    expect(pipelineAttentionStepTask(parent, [step("a"), foreign], "x")).toBeNull();
    expect(pipelineAttentionStepTask(parent, [step("a", { pendingInteractionCount: 1 }), foreign], "x")?.id).toBe("a");
  });

  test("an explicit null preferred id behaves like none (the tiers run)", () => {
    const parent = parentWith({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    expect(pipelineAttentionStepTask(parent, [step("a", { pendingInteractionCount: 1 })], null)?.id).toBe("a");
  });

  test("a preferred step whose blocked column belongs to a settled execution doesn't win", () => {
    // The toast named `a`; it settled (its row still reads blocked) and a
    // cycle re-ran the step as `b`, which now asks — tier 3 and
    // stepAttention ignore a settled row's column, so the preference must too.
    const parent = parentWith({
      active: [{ stepId: "s1", taskId: "b", seq: 2 }],
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" }), makeRecord({ seq: 2, stepId: "s1", taskId: "b" })],
    });
    const tasks = [step("a", { column: "blocked" }), step("b", { pendingInteractionCount: 1 })];
    expect(pipelineAttentionStepTask(parent, tasks, "a")?.id).toBe("b");
    expect(pipelineAttentionStepTask(parent, [step("a", { column: "blocked" }), step("b")], "a")).toBeNull();
  });
});

describe("stepNodeTaskFor", () => {
  const step = (id: string, overrides: Partial<Task> = {}) =>
    makeTask({ id, pipelineParentId: "parent", column: "running", pendingInteractionCount: 0, ...overrides });

  test("no run → null", () => {
    expect(stepNodeTaskFor([], null, "s1")).toBeNull();
  });

  test("nothing needs the user → the latest execution (stepTaskFor)", () => {
    const run = makeRun({
      active: [{ stepId: "s1", taskId: "b", seq: 2 }],
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" })],
    });
    expect(stepNodeTaskFor([step("a"), step("b")], run, "s1")?.id).toBe("b");
  });

  test("a cycle: the node glows Answer from a settled execution's leftover question → opens that execution", () => {
    const run = makeRun({
      active: [{ stepId: "s1", taskId: "b", seq: 2 }],
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" }), makeRecord({ seq: 2, stepId: "s1", taskId: "b" })],
    });
    const steps = [step("a", { column: "review", pendingInteractionCount: 1 }), step("b")];
    expect(stepAttention(run, "s1", steps)?.kind).toBe("answer");
    expect(stepNodeTaskFor(steps, run, "s1")?.id).toBe("a");
  });

  test("a fan-in with two active executions: opens the one asking, not the latest", () => {
    const run = makeRun({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s1", taskId: "b", seq: 2 },
      ],
    });
    expect(stepNodeTaskFor([step("a", { pendingInteractionCount: 1 }), step("b")], run, "s1")?.id).toBe("a");
  });

  test("an active question beats a leftover one in history", () => {
    const run = makeRun({
      active: [{ stepId: "s1", taskId: "b", seq: 2 }],
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" })],
    });
    const steps = [step("a", { pendingInteractionCount: 1 }), step("b", { pendingInteractionCount: 1 })];
    expect(stepNodeTaskFor(steps, run, "s1")?.id).toBe("b");
  });

  test("history leftovers resolve newest-first", () => {
    const run = makeRun({
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" }), makeRecord({ seq: 2, stepId: "s1", taskId: "b" })],
    });
    const steps = [step("a", { pendingInteractionCount: 1 }), step("b", { pendingInteractionCount: 1 })];
    expect(stepNodeTaskFor(steps, run, "s1")?.id).toBe("b");
  });

  test("a blocked active execution on a fan-in → that execution (block entry, then blocked column)", () => {
    const run = makeRun({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s1", taskId: "b", seq: 2 },
      ],
      blocked: [{ taskId: "a", stepId: "s1", kind: "handoff-missing", message: "x" }],
    });
    expect(stepNodeTaskFor([step("a", { column: "review" }), step("b")], run, "s1")?.id).toBe("a");
    const byColumn = makeRun({ active: run.active });
    expect(stepNodeTaskFor([step("a", { column: "blocked" }), step("b")], byColumn, "s1")?.id).toBe("a");
  });

  test("other steps' questions never redirect this node", () => {
    const run = makeRun({
      active: [
        { stepId: "s2", taskId: "x", seq: 1 },
        { stepId: "s1", taskId: "a", seq: 2 },
      ],
    });
    expect(stepNodeTaskFor([step("x", { pendingInteractionCount: 1 }), step("a")], run, "s1")?.id).toBe("a");
  });

  test("the asking row isn't polled yet → falls back to the latest polled execution", () => {
    const run = makeRun({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s1", taskId: "b", seq: 2 },
      ],
    });
    expect(stepNodeTaskFor([step("b")], run, "s1")?.id).toBe("b");
  });
});

// ---------------------------------------------------------------------------
// Step attention — edge cases and the cross-function contract
// (docs/plans/pipeline-blocked-step-highlight.md §3.4–3.5): the card's
// Answer/Review landing (`pipelineAttentionStepTask`), the node's glow
// (`stepAttention`) and the node click (`stepNodeTaskFor`) must agree, or a
// card reads Answer while no node glows, or a glowing node opens a sibling
// execution with nothing to answer.

describe("step attention — edge cases", () => {
  const step = (id: string, overrides: Partial<Task> = {}) =>
    makeTask({ id, pipelineParentId: "parent", column: "running", pendingInteractionCount: 0, ...overrides });

  test("stepAttention: an unset or negative pending count never reads Answer", () => {
    const run = makeRun({ active: [{ stepId: "s1", taskId: "a", seq: 1 }] });
    const unset = makeTask({ id: "a", column: "running" });
    expect((unset as Partial<Task>).pendingInteractionCount).toBeUndefined();
    expect(stepAttention(run, "s1", [unset])).toBeNull();
    expect(stepAttention(run, "s1", [step("a", { pendingInteractionCount: -3 })])).toBeNull();
    // A negative count on one execution can't cancel a real question on another.
    const fanIn = makeRun({
      active: [
        { stepId: "s1", taskId: "a", seq: 1 },
        { stepId: "s1", taskId: "b", seq: 2 },
      ],
    });
    expect(
      stepAttention(fanIn, "s1", [step("a", { pendingInteractionCount: -1 }), step("b", { pendingInteractionCount: 1 })]),
    ).toEqual({ kind: "answer", label: "Answer", message: null });
  });

  test("stepAttention: a block with no step id naming a SETTLED execution doesn't match the step", () => {
    const run = makeRun({
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" })],
      blocked: [{ taskId: "a", stepId: null, kind: "step-failed", message: "stale" }],
    });
    expect(stepAttention(run, "s1", [step("a", { column: "review" })])).toBeNull();
  });

  test("stepAttention: the first matching block's message wins", () => {
    const run = makeRun({
      active: [{ stepId: "s1", taskId: "a", seq: 1 }],
      blocked: [
        { taskId: null, stepId: "s1", kind: "step-cap", message: "first" },
        { taskId: "a", stepId: "s1", kind: "step-failed", message: "second" },
      ],
    });
    expect(stepAttention(run, "s1", [step("a")])?.message).toBe("first");
  });

  test("pipelineAttentionStepTask: a block naming another pipeline's task is skipped for the next tier", () => {
    const parent = makeTask({
      id: "parent",
      pipelineId: "pipeline-1",
      pipelineRun: makeRun({
        active: [{ stepId: "s2", taskId: "b", seq: 2 }],
        blocked: [{ taskId: "foreign", stepId: "s1", kind: "step-failed", message: "x" }],
      }),
    });
    const tasks = [makeTask({ id: "foreign", pipelineParentId: "other-parent", column: "blocked" }), step("b", { column: "blocked" })];
    expect(pipelineAttentionStepTask(parent, tasks)?.id).toBe("b");
  });

  test("pipelineAttentionStepTask: an asking execution that isn't polled yet yields to the next asking one", () => {
    const parent = makeTask({
      id: "parent",
      pipelineId: "pipeline-1",
      pipelineRun: makeRun({
        active: [
          { stepId: "s1", taskId: "not-polled", seq: 1 },
          { stepId: "s2", taskId: "b", seq: 2 },
        ],
      }),
    });
    expect(pipelineAttentionStepTask(parent, [step("b", { pendingInteractionCount: 1 })])?.id).toBe("b");
  });

  test("pipelineAttentionStepTask: a step row whose question isn't in the run any more (Restart archived it) never wins a tier", () => {
    // Restart replaces `run.active`/`history` wholesale; a polled row of the
    // replaced run that still reports a pending count must not be landed on
    // unless a preferred id names it (the toast that named it).
    const parent = makeTask({
      id: "parent",
      pipelineId: "pipeline-1",
      pipelineRun: makeRun({ active: [{ stepId: "s1", taskId: "fresh", seq: 1 }] }),
    });
    const tasks = [step("old", { pendingInteractionCount: 1 }), step("fresh")];
    expect(pipelineAttentionStepTask(parent, tasks)).toBeNull();
  });

  test("stepNodeTaskFor: a block naming a SETTLED execution of the step doesn't redirect the click", () => {
    const run = makeRun({
      active: [{ stepId: "s1", taskId: "b", seq: 2 }],
      history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" })],
      blocked: [{ taskId: "a", stepId: "s1", kind: "step-failed", message: "old" }],
    });
    expect(stepNodeTaskFor([step("a", { column: "blocked" }), step("b")], run, "s1")?.id).toBe("b");
  });
});

describe("step attention — card, node glow and node click agree", () => {
  const step = (id: string, overrides: Partial<Task> = {}) =>
    makeTask({ id, pipelineParentId: "parent", column: "running", pendingInteractionCount: 0, ...overrides });

  /** Which step id an execution belongs to, by the run's own records. */
  function stepIdOf(run: PipelineRunState, taskId: string): string | null {
    return (
      run.active.find((a) => a.taskId === taskId)?.stepId
      ?? run.history.find((r) => r.taskId === taskId)?.stepId
      ?? run.blocked.find((b) => b.taskId === taskId)?.stepId
      ?? null
    );
  }

  const scenarios: Array<{ name: string; run: Partial<PipelineRunState>; tasks: Task[] }> = [
    {
      name: "one step asking mid-turn",
      run: { active: [{ stepId: "s1", taskId: "a", seq: 1 }] },
      tasks: [step("a", { pendingInteractionCount: 1 })],
    },
    {
      name: "a cycle: leftover question on an earlier execution, re-run blocked",
      run: {
        active: [{ stepId: "s1", taskId: "b", seq: 2 }],
        history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a" }), makeRecord({ seq: 2, stepId: "s1", taskId: "b" })],
        blocked: [{ taskId: "b", stepId: "s1", kind: "handoff-missing", message: "missing" }],
      },
      tasks: [step("a", { column: "review", pendingInteractionCount: 1 }), step("b", { column: "review" })],
    },
    {
      name: "a fan-out: one branch blocked, the other asking",
      run: {
        active: [
          { stepId: "s2", taskId: "b", seq: 2 },
          { stepId: "s3", taskId: "c", seq: 3 },
        ],
        history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a", nextStepIds: ["s2", "s3"] })],
        blocked: [{ taskId: "b", stepId: "s2", kind: "step-failed", message: "boom" }],
      },
      tasks: [step("a", { column: "review" }), step("b", { column: "blocked" }), step("c", { pendingInteractionCount: 2 })],
    },
    {
      name: "a fan-in: two executions of one step, the later one asking",
      run: {
        active: [
          { stepId: "s1", taskId: "a", seq: 1 },
          { stepId: "s1", taskId: "b", seq: 2 },
        ],
      },
      tasks: [step("a"), step("b", { pendingInteractionCount: 1 })],
    },
    {
      name: "only a blocked column, before run.blocked catches up",
      run: { active: [{ stepId: "s1", taskId: "a", seq: 1 }] },
      tasks: [step("a", { column: "blocked" })],
    },
    {
      name: "a settled step's leftover question while another step runs quietly",
      run: {
        active: [{ stepId: "s2", taskId: "b", seq: 2 }],
        history: [makeRecord({ seq: 1, stepId: "s1", taskId: "a", nextStepIds: ["s2"] })],
      },
      tasks: [step("a", { column: "review", pendingInteractionCount: 1 }), step("b")],
    },
  ];

  for (const { name, run: runOverrides, tasks } of scenarios) {
    test(name, () => {
      const run = makeRun(runOverrides);
      const parent = makeTask({ id: "parent", pipelineId: "pipeline-1", pipelineRun: run });
      const landed = pipelineAttentionStepTask(parent, tasks);
      const anyAsking = tasks.some((t) => t.pendingInteractionCount > 0);

      // Something needs the user in every scenario, so the card lands on a step.
      expect(landed).not.toBeNull();
      // A question anywhere means the card reads Answer — and must land on a row that asks.
      if (anyAsking) expect(landed!.pendingInteractionCount).toBeGreaterThan(0);

      const landedStep = stepIdOf(run, landed!.id);
      expect(landedStep).not.toBeNull();
      const glow = stepAttention(run, landedStep!, tasks);
      // The landed step's node glows, with the same kind the card button implies.
      expect(glow?.kind).toBe(landed!.pendingInteractionCount > 0 ? "answer" : "review");
      // Clicking that node opens the same row the card landed on.
      expect(stepNodeTaskFor(tasks, run, landedStep!)?.id).toBe(landed!.id);
    });
  }
});

// ── Human steps ──────────────────────────────────────────────────────────

function humanGraph(): PipelineGraph {
  const a = makeStep({ id: "a", name: "A" });
  const h = makeStep({ id: "h", name: "H", type: "human", agentProfileId: null });
  return makeGraph([a, h], [makeEdge({ id: "e", from: "a", to: "h" })], "a");
}

describe("human steps in run-view helpers", () => {
  test("a pending gate reads active; an accepted/returned record reads done; an untouched gate reads idle", () => {
    const run = makeRun({
      snapshot: { graph: humanGraph(), maxSteps: 25, profiles: {}, capturedAt: 1 },
      humanSteps: [{ stepId: "h", seq: 2, startedAt: 2, arrivals: [] }],
    });
    expect(stepVisualState(run, "h", [])).toBe("active");
    expect(stepVisualState(run, "a", [])).toBe("idle");

    const accepted = makeRun({
      snapshot: { graph: humanGraph(), maxSteps: 25, profiles: {}, capturedAt: 1 },
      history: [makeRecord({ seq: 2, stepId: "h", taskId: null, outcome: "succeeded" })],
    });
    expect(stepVisualState(accepted, "h", [])).toBe("done");

    const returned = makeRun({
      snapshot: { graph: humanGraph(), maxSteps: 25, profiles: {}, capturedAt: 1 },
      history: [makeRecord({ seq: 2, stepId: "h", taskId: null, outcome: "returned" })],
    });
    expect(stepVisualState(returned, "h", [])).toBe("done");
  });

  test("stepAttention never glows for a human step", () => {
    const run = makeRun({
      snapshot: { graph: humanGraph(), maxSteps: 25, profiles: {}, capturedAt: 1 },
      humanSteps: [{ stepId: "h", seq: 2, startedAt: 2, arrivals: [] }],
      blocked: [{ taskId: null, stepId: "h", kind: "step-failed", message: "x" }],
    });
    expect(stepAttention(run, "h", [])).toBeNull();
  });

  test("task lookups skip a null-taskId record and never crash", () => {
    const run = makeRun({
      snapshot: { graph: humanGraph(), maxSteps: 25, profiles: {}, capturedAt: 1 },
      history: [
        makeRecord({ seq: 1, stepId: "a", taskId: "task-a", outcome: "succeeded" }),
        makeRecord({ seq: 2, stepId: "h", taskId: null, outcome: "succeeded" }),
      ],
    });
    const tasks = [makeTask({ id: "task-a" })];
    expect(stepTaskFor(tasks, run, "h")).toBeNull();
    expect(stepNodeTaskFor(tasks, run, "h")).toBeNull();
    expect(stepTaskFor(tasks, run, "a")?.id).toBe("task-a");
  });

  test("the progress label uses the pending gate when no agent is active", () => {
    const run = makeRun({
      snapshot: { graph: humanGraph(), maxSteps: 25, profiles: {}, capturedAt: 1 },
      humanSteps: [{ stepId: "h", seq: 2, startedAt: 2, arrivals: [] }],
    });
    expect(pipelineStepProgress(run).label).toContain("H");
  });
});
