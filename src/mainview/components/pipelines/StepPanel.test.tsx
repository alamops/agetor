import { afterAll, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import * as realConfirm from "@/components/ui/confirm";
import * as realProfilePicker from "../kanban/AgentProfilePicker";
import * as realMultiSelect from "@/components/ui/multi-search-select";
import type { MultiSearchSelectItem } from "@/components/ui/multi-search-select";

// `ConfirmProvider` portals its dialog into `document`, which server rendering
// has none of; the panel only needs `useConfirm` to exist. The two pickers are
// replaced to read what the panel offers them (their lists are closed in static
// markup). All restored after this file, since `bun test` shares one module
// registry.
const offered: { step: string[]; subagents: MultiSearchSelectItem[] } = { step: [], subagents: [] };
const realConfirmSnapshot = { ...realConfirm };
const realProfilePickerSnapshot = { ...realProfilePicker };
const realMultiSelectSnapshot = { ...realMultiSelect };
void mock.module("@/components/ui/confirm", () => ({ ...realConfirmSnapshot, useConfirm: () => async () => true }));
void mock.module("../kanban/AgentProfilePicker", () => ({
  ...realProfilePickerSnapshot,
  AgentProfilePicker: ({ profiles }: { profiles: Array<{ id: string }> }) => {
    offered.step = profiles.map((p) => p.id);
    return null;
  },
}));
void mock.module("@/components/ui/multi-search-select", () => ({
  ...realMultiSelectSnapshot,
  MultiSearchSelect: ({ items }: { items: MultiSearchSelectItem[] }) => {
    offered.subagents = items;
    return null;
  },
}));
afterAll(() => {
  void mock.module("@/components/ui/confirm", () => realConfirmSnapshot);
  void mock.module("../kanban/AgentProfilePicker", () => realProfilePickerSnapshot);
  void mock.module("@/components/ui/multi-search-select", () => realMultiSelectSnapshot);
});
const { StepPanel } = await import("./StepPanel.tsx");
import { newStep } from "../../../shared/pipeline.ts";
import type { AgentProfile, Harness, PipelineGraph } from "../../../shared/types.ts";

// A Google-account Antigravity agent is an ordinary pipeline agent
// (docs/architecture/harness-antigravity.md): offered for a step and a
// delegation list like any other, with no warning.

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

function render(agentProfileId: string | null, subagentIds: string[], cap: number | null = null): string {
  const step = newStep({ name: "A", agentProfileId, subagents: { profileIds: subagentIds, cap } });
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
  test("a Google-account agent is offered for a step and for the delegation list, hinted by its harness", () => {
    render("c", []);
    expect(offered.step).toEqual(["g", "k", "c"]);
    expect(offered.subagents.map((i) => [i.value, i.hint])).toEqual([["g", "antigravity"], ["k", "agy-key"]]);
  });

  test("choosing one, as the step's agent or a subagent, draws no warning", () => {
    for (const html of [render("g", []), render("c", ["g", "k"])]) {
      expect(html).toContain('data-testid="pipeline-step-panel"');
      expect(html).not.toContain("agy-warning");
      expect(html).not.toContain("Google account");
    }
  });
});

// The cap counts every helper the step launches, while at most 8 run at once
// whatever it says, so the switch calls an uncapped step "No total limit".
describe("StepPanel subagent cap", () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  test("uncapped: the switch reads No total limit and there is no number to type", () => {
    const html = render("c", ["g"]);
    expect(html).toContain('data-testid="pipeline-step-cap-unlimited"');
    expect(text(html)).toContain("No total limit");
    expect(html).not.toContain('data-testid="pipeline-step-cap"');
  });

  test("capped: the same label, and the cap in its field", () => {
    const html = render("c", ["g"], 2);
    expect(text(html)).toContain("No total limit");
    expect(html).toMatch(/<input[^>]*data-testid="pipeline-step-cap"[^>]*value="2"|<input[^>]*value="2"[^>]*data-testid="pipeline-step-cap"/);
  });
});
