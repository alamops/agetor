import { afterAll, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import * as realConfirm from "@/components/ui/confirm";

// `ConfirmProvider` portals its dialog into `document`, which server rendering
// has none of; the panel only needs `useConfirm` to exist. Restored after this
// file, since `bun test` shares one module registry.
const realConfirmSnapshot = { ...realConfirm };
void mock.module("@/components/ui/confirm", () => ({ ...realConfirmSnapshot, useConfirm: () => async () => true }));
afterAll(() => {
  void mock.module("@/components/ui/confirm", () => realConfirmSnapshot);
});
const { StepPanel } = await import("./StepPanel.tsx");
import { newStep } from "../../../shared/pipeline.ts";
import type { AgentProfile, Harness, PipelineGraph } from "../../../shared/types.ts";

// The pipeline editor and Antigravity on a Google account
// (docs/architecture/pipelines.md, harness-antigravity.md): such an agent
// can't run in a pipeline, so a saved choice of one, as the step's agent or in
// its delegation list, is shown with a warning; a key account is not.

const harness = (id: string, env: Record<string, string>, home: string | null): Harness =>
  ({ id, kind: "antigravity", label: id, isBuiltin: id === "antigravity", home, bin: null, env, enabled: true }) as Harness;
const harnesses = [
  harness("antigravity", {}, null),
  harness("agy-key", { GEMINI_API_KEY: "k" }, "/h"),
  { id: "claude-code", kind: "claude-code", label: "Claude", isBuiltin: true, home: null, bin: null, env: {}, enabled: true } as Harness,
];
const profile = (id: string, harnessId: string): AgentProfile =>
  ({ id, name: `${id}-agent`, harness: harnessId, model: "gemini-4-neon", effort: null, mode: null, speed: "off", maxMode: false, instructions: "", skills: [] }) as unknown as AgentProfile;
const profiles = [profile("g", "antigravity"), profile("k", "agy-key"), profile("c", "claude-code")];

function render(agentProfileId: string | null, subagentIds: string[]): string {
  const step = newStep({ name: "A", agentProfileId, subagents: { profileIds: subagentIds, cap: null } });
  const graph: PipelineGraph = { steps: [step], edges: [], startStepId: step.id };
  const noop = () => {};
  return renderToStaticMarkup(
    <StepPanel
      step={step} graph={graph} profiles={profiles} harnesses={harnesses}
      onChange={noop} onConnect={noop} onEdgeLabel={noop} onRemoveEdge={noop} onSetStart={noop} onDelete={noop} onProfilesChanged={noop}
    />,
  );
}

describe("StepPanel and Google-account Antigravity agents", () => {
  test("a saved step agent on a Google account carries the warning; one on an API-key account does not", () => {
    const blocked = render("g", []);
    expect(blocked).toContain('data-testid="pipeline-step-agy-warning"');
    expect(blocked).toContain("Can&#x27;t run in a pipeline on a Google account");
    expect(blocked).not.toContain('data-testid="pipeline-subagent-agy-warning"');
    const keyed = render("k", []);
    expect(keyed).not.toContain("pipeline-step-agy-warning");
    expect(render("c", [])).not.toContain("pipeline-step-agy-warning");
  });

  test("a delegation list holding a Google-account agent names it in a warning; key and other agents don't warn", () => {
    const html = render("c", ["k", "g"]);
    expect(html).toContain('data-testid="pipeline-subagent-agy-warning"');
    expect(html).toContain("g-agent. Remove it from the list.");
    expect(html).not.toContain("k-agent. Remove it");
    expect(html).not.toContain("pipeline-step-agy-warning");
    expect(render("c", ["k", "c"])).not.toContain("pipeline-subagent-agy-warning");
  });
});
