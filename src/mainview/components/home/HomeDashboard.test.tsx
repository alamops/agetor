import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { makeTask } from "../../../cli/test-fixtures.ts";
import { HomeDashboard } from "./HomeDashboard";
import { AgentColorDot, AgentColorPicker } from "@/components/ui/agent-color";
import type { AgentProfile, Harness } from "../../../shared/types.ts";

const profiles = [
  { id: "p1", name: "QA Engineer", harness: "claude-code", model: "opus-5.5", color: "lime" },
  { id: "p2", name: "Tech Lead", harness: "claude-code", model: "opus-5.5", color: "blue" },
  { id: "p3", name: "Release Manager", harness: "claude-code", model: "opus-5.5", color: null },
] as unknown as AgentProfile[];
const harnesses = [{ id: "claude-code", label: "Claude Code" }] as unknown as Harness[];

describe("HomeDashboard", () => {
  const html = renderToString(
    <HomeDashboard
      tasks={[
        makeTask({ id: "a", column: "running", agentProfileId: "p1", title: "Smoke test rd2" }),
        makeTask({ id: "b", column: "blocked", agentProfileId: "p2", title: "Approve plan" }),
      ]}
      profiles={profiles}
      harnesses={harnesses}
      onOpenTask={() => {}}
    />,
  );

  test("shows the working count, the heat map (7 days × 24 hours) and every agent", () => {
    expect(html).toContain("1 agent is working.");
    expect(html).toContain("Token usage · last 7 days");
    expect(html.match(/data-testid="home-heatmap-cell"/g)?.length).toBe(7 * 24);
    expect(html.match(/data-testid="home-agent-card"/g)?.length).toBe(3);
  });

  test("avatars: a running agent spins and wears a wrench, one needing you an alert; idle has no badge", () => {
    expect(html).toContain('data-status="working"');
    expect(html.match(/data-running=""/g)?.length).toBe(1);
    expect(html).toContain("motion-safe:animate-spin");
    expect(html).toContain('data-testid="agent-status-working"');
    expect(html).toContain('data-testid="agent-status-waiting"');
    expect(html).not.toContain('data-testid="agent-status-idle"');
    expect(html).toContain("Needs you");
    expect(html).toContain("Idle");
    expect(html).toContain("Smoke test rd2");
    expect(html.match(/data-testid="agent-avatar"/g)?.length).toBe(3);
  });

  test("an errored agent shows the stop badge and its reason", () => {
    const errored = renderToString(
      <HomeDashboard
        tasks={[makeTask({ id: "s", column: "running", agentProfileId: "p1", stalledSince: 1 })]}
        profiles={profiles}
        harnesses={harnesses}
        onOpenTask={() => {}}
      />,
    );
    expect(errored).toContain('data-testid="agent-status-error"');
    expect(errored).toContain("Stalled");
  });

  test("cards carry their agent's colour", () => {
    expect(html).toContain("hsl(var(--agent-lime)");
    expect(html).toContain("hsl(var(--agent-blue)");
  });
});

describe("agent colour UI", () => {
  test("the dot is an svg in the agent's colour; Auto derives one", () => {
    expect(renderToString(<AgentColorDot profile={{ id: "x", color: "pink" }} />)).toContain("hsl(var(--agent-pink))");
    expect(renderToString(<AgentColorDot profile={{ id: "x", color: null }} />)).toContain("<svg");
  });

  test("the picker offers Auto plus twelve colours with the choice checked", () => {
    const html = renderToString(<AgentColorPicker value="teal" onChange={() => {}} derivedFor="id" />);
    expect(html.match(/role="radio"/g)?.length).toBe(13);
    expect(html).toMatch(/aria-checked="true"[^>]*data-color="teal"|data-color="teal"[^>]*aria-checked="true"/);
  });
});
