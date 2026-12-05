// The webview surfaces of a step's helper tasks: the satellite node, the
// details dialog's helper list and the run panel's strip text. Rendered to
// static markup, like RunPanel.antigravity.test.tsx, since there is no DOM
// harness; the click-through lives in e2e.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReactFlowProvider, type NodeProps } from "@xyflow/react";
import type { StepHelper, SubagentFlowNode, SubagentNodeData } from "@/lib/pipelines";
import { newStep } from "../../../shared/pipeline.ts";
import type { AgentProfile, Harness, Task } from "../../../shared/types.ts";
import { PipelineStripText, type PipelineStripInfo } from "../kanban/RunPanel.tsx";
import { PipelineCanvasContext, type PipelineCanvasContextValue } from "./pipeline-canvas-context";
import { SubagentHelperList } from "./SubagentDetailsDialog.tsx";
import { SubagentNode } from "./SubagentNode.tsx";
import { StepNode, type StepFlowNodeType } from "./StepNode.tsx";

const canvas: PipelineCanvasContextValue = {
  startStepId: null,
  resolveProfile: () => ({ profile: null, profileDeleted: false }),
  harnesses: [],
};

function node(data: Partial<SubagentNodeData>): string {
  const props = { data: { stepId: "a", profileId: "p1", ...data } } as unknown as NodeProps<SubagentFlowNode>;
  return renderToStaticMarkup(
    <ReactFlowProvider>
      <PipelineCanvasContext.Provider value={canvas}>
        <SubagentNode {...props} />
      </PipelineCanvasContext.Provider>
    </ReactFlowProvider>,
  );
}

describe("SubagentNode", () => {
  test("a failed satellite is marked in the danger token, with its helper count", () => {
    const html = node({ visual: "failed", instanceCount: 2 });
    expect(html).toContain('data-visual="failed"');
    expect(html).toContain("border-danger");
    expect(html).toContain('aria-label="Failed"');
    expect(html).toContain("×2");
    expect(html).not.toContain("data-attention");
  });

  test("a pending question gives it the attention look and wording, whatever it is doing", () => {
    const html = node({ visual: "working", pendingCount: 2 });
    expect(html).toContain('data-attention="answer"');
    expect(html).toContain("Answer (2)");
    expect(html).toContain("border-warning");
    expect(html).toContain("animate-awaiting-pulse");
    // The lifecycle state still reads, as on a step node.
    expect(html).toContain('data-visual="working"');
  });

  test("an idle one asks for nothing", () => {
    const html = node({ visual: "idle", instanceCount: 0, pendingCount: 0 });
    expect(html).not.toContain("pipeline-subagent-attention");
    expect(html).not.toContain("pipeline-subagent-count");
  });
});

// A live profile carries only its harness id; the chip must resolve that id
// through the canvas context's harness rows to the harness's own kind.
describe("StepNode agent chip", () => {
  const liveProfile = { id: "p-codex", name: "Reviewer", harness: "codex-work", model: "", effort: null, mode: null, instructions: "", skills: [] } as unknown as AgentProfile;
  const codexHarness = { id: "codex-work", kind: "codex", label: "Codex (work)" } as Harness;

  function stepNode(harnesses: Harness[]): string {
    const step = newStep({ id: "s1", agentProfileId: liveProfile.id });
    const props = { data: { step } } as unknown as NodeProps<StepFlowNodeType>;
    const value: PipelineCanvasContextValue = {
      startStepId: null,
      resolveProfile: () => ({ profile: liveProfile, profileDeleted: false }),
      harnesses,
    };
    return renderToStaticMarkup(
      <ReactFlowProvider>
        <PipelineCanvasContext.Provider value={value}>
          <StepNode {...props} />
        </PipelineCanvasContext.Provider>
      </ReactFlowProvider>,
    );
  }

  test("shows the profile's harness icon and label, not Claude Code's", () => {
    const html = stepNode([codexHarness]);
    expect(html).toContain("<title>Codex</title>");
    expect(html).not.toContain("<title>Claude Code</title>");
    expect(html).toContain("Codex (work)");
  });
});

describe("SubagentNode harness line", () => {
  test("a live profile's harness id reads as its label", () => {
    const liveProfile = { id: "p1", name: "Reviewer", harness: "codex-work" } as unknown as AgentProfile;
    const props = { data: { stepId: "a", profileId: "p1" } } as unknown as NodeProps<SubagentFlowNode>;
    const value: PipelineCanvasContextValue = {
      startStepId: null,
      resolveProfile: () => ({ profile: liveProfile, profileDeleted: false }),
      harnesses: [{ id: "codex-work", kind: "codex", label: "Codex (work)" } as Harness],
    };
    const html = renderToStaticMarkup(
      <ReactFlowProvider>
        <PipelineCanvasContext.Provider value={value}>
          <SubagentNode {...props} />
        </PipelineCanvasContext.Provider>
      </ReactFlowProvider>,
    );
    expect(html).toContain("Codex (work)");
  });
});

const helper = (overrides: Partial<StepHelper>): StepHelper => ({
  taskId: "h1",
  profileId: "p1",
  status: "running",
  request: "review the tests",
  error: null,
  pendingCount: 0,
  task: { id: "h1", createdAt: 0 } as Task,
  ...overrides,
});

describe("SubagentHelperList", () => {
  const list = (helpers: StepHelper[]) =>
    renderToStaticMarkup(<SubagentHelperList helpers={helpers} onOpenTranscript={() => {}} />);

  test("one row per helper task, each openable", () => {
    const html = list([
      helper({ pendingCount: 1 }),
      helper({ taskId: "h2", status: "failed", error: "ended without a handoff", task: { id: "h2", createdAt: 0 } as Task }),
    ]);
    expect(html.match(/data-testid="subagent-details-instance"/g)).toHaveLength(2);
    expect(html.match(/data-testid="subagent-details-open-transcript"/g)).toHaveLength(2);
    expect(html).toContain('data-task-id="h2"');
    expect(html).toContain('data-status="failed"');
    expect(html).toContain("ended without a handoff");
    expect(html).toContain("waiting for your answer");
  });

  test("a helper with no row to open has no button", () => {
    const html = list([helper({ task: null })]);
    expect(html).toContain("review the tests");
    expect(html).not.toContain("subagent-details-open-transcript");
  });

  test("none yet says so", () => {
    expect(list([])).toContain('data-testid="subagent-details-none"');
  });
});

describe("PipelineStripText", () => {
  const text = (state: PipelineStripInfo | "loading" | "error" | "missing" | null, isHelper: boolean) =>
    renderToStaticMarkup(<PipelineStripText state={state} helper={isHelper} />).replace(/<[^>]+>/g, "");

  test("a helper names the step that asked and its persona, never the step-task wording", () => {
    const got = text({ kind: "helper", stepName: "Build", personaName: "Test Reviewer" }, true);
    expect(got).toBe("Helper for step Build · persona Test Reviewer");
  });

  test("a step names its pipeline and position", () => {
    expect(text({ kind: "step", pipelineName: "Ship", stepName: "Build", stepIndex: 1, stepTotal: 3 }, false))
      .toBe("Part of pipeline Ship · step Build (1/3)");
  });

  test("the previous task's strip never captions the next one across the step/helper line", () => {
    const step: PipelineStripInfo = { kind: "step", pipelineName: "Ship", stepName: "Build", stepIndex: 1, stepTotal: 3 };
    expect(text(step, true)).toBe("Helper for a pipeline step");
    expect(text({ kind: "helper", stepName: "Build", personaName: "Test Reviewer" }, false)).toBe("Part of a pipeline");
  });

  test("unresolved states keep saying which of the two it is", () => {
    for (const state of ["loading", "error", null] as const) {
      expect(text(state, true)).toBe("Helper for a pipeline step");
      expect(text(state, false)).toBe("Part of a pipeline");
    }
    expect(text("missing", true)).toBe("Helper for a pipeline whose task no longer exists");
    expect(text("missing", false)).toBe("Part of a pipeline whose task no longer exists");
  });
});
