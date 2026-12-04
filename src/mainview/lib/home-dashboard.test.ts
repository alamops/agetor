import { describe, expect, test } from "bun:test";
import { makeTask } from "../../cli/test-fixtures.ts";
import { buildHeatmap, cellTokens, compactNumber, heatLevel } from "./usage-heatmap.ts";
import { workingAgents } from "./working-agents.ts";

const row = (hour: string, input: number, output = 0, cacheRead = 0) => ({
  hour,
  inputTokens: input,
  outputTokens: output,
  cacheWriteTokens: 0,
  cacheReadTokens: cacheRead,
  messageCount: 1,
});

describe("buildHeatmap", () => {
  test("lays the last 7 local days out as 24 hourly cells each, today last", () => {
    const now = Date.now();
    const h = buildHeatmap([], now);
    expect(h.days).toHaveLength(7);
    expect(h.days.every((d) => d.cells.length === 24)).toBe(true);
    expect(h.days[6]!.isToday).toBe(true);
    expect(h.total).toBe(0);
    expect(h.peak).toBeNull();
  });

  test("puts a UTC hour into the viewer's local day and hour, and finds the peak", () => {
    const now = Date.now();
    const twoHoursAgo = new Date(now - 2 * 3_600_000);
    const utcHour = twoHoursAgo.toISOString().slice(0, 13);
    const h = buildHeatmap([row(utcHour, 100, 50, 10_000)], now);
    const local = new Date(`${utcHour}:00:00Z`);
    const day = h.days.find((d) => d.cells.some((c) => c.start === new Date(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours()).getTime()))!;
    const cell = day.cells[local.getHours()]!;
    expect(cell.tokens).toBe(150); // cache reads excluded by default
    expect(cell.level).toBe(4);
    expect(h.peak).toBe(cell);
    expect(buildHeatmap([row(utcHour, 100, 50, 10_000)], now, "all").total).toBe(10_150);
  });

  test("ignores rows older than the window or in the future", () => {
    const now = Date.now();
    const old = new Date(now - 9 * 86_400_000).toISOString().slice(0, 13);
    const future = new Date(now + 3 * 3_600_000).toISOString().slice(0, 13);
    expect(buildHeatmap([row(old, 5), row(future, 5)], now).total).toBe(0);
  });

  test("levels are square-root scaled 1..4, 0 for nothing", () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(1, 100)).toBe(1);
    expect(heatLevel(30, 100)).toBe(3);
    expect(heatLevel(100, 100)).toBe(4);
    expect(cellTokens({ inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3, cacheReadTokens: 4 }, "io")).toBe(6);
    expect(compactNumber(950)).toBe("950");
    expect(compactNumber(1234)).toBe("1.2k");
    expect(compactNumber(4_500_000)).toBe("4.5M");
  });
});

describe("workingAgents", () => {
  const profiles = [
    { id: "p1", name: "QA Engineer", harness: "claude-code", model: "opus-5.5", color: "lime" },
    { id: "p2", name: "Tech Lead", harness: "claude-code", model: "opus-5.5", color: null },
  ] as never[];
  const harnesses = [{ id: "claude-code", label: "Claude Code", kind: "claude-code" as const }];

  test("groups running and blocked work by agent, working first, idle agents kept", () => {
    const tasks = [
      makeTask({ id: "a", column: "running", agentProfileId: "p1", title: "Smoke test" }),
      makeTask({ id: "b", column: "blocked", agentProfileId: "p2", title: "Plan" }),
      makeTask({ id: "c", column: "review", agentProfileId: "p2" }),
    ];
    const cards = workingAgents(tasks, profiles, harnesses);
    // Most urgent first: needs-you before working.
    expect(cards.map((c) => [c.name, c.status])).toEqual([
      ["Tech Lead", "waiting"],
      ["QA Engineer", "working"],
    ]);
    const qa = cards[1]!;
    expect(qa.color).toBe("lime");
    expect(qa.kind).toBe("claude-code");
    expect(qa.running).toBe(true);
    expect(qa.working.map((t) => t.id)).toEqual(["a"]);
    expect(cards[0]!.running).toBe(false);
  });

  test("work with no agent gets a harness card; pipeline parents and archived tasks don't count", () => {
    const tasks = [
      makeTask({ id: "d", column: "running", agent: "claude-code", agentProfileId: null }),
      makeTask({ id: "e", column: "running", pipelineId: "pl1" }),
      makeTask({ id: "f", column: "running", agentProfileId: "p1", archivedAt: 5 }),
    ];
    const cards = workingAgents(tasks, profiles, harnesses);
    const harness = cards.find((c) => c.key === "harness:claude-code")!;
    expect(harness.status).toBe("working");
    expect(harness.subtitle).toBe("No agent");
    expect(cards.find((c) => c.name === "QA Engineer")!.status).toBe("idle");
  });

  test("a stalled task or a blocked pipeline step is an error, outranking everything, with its reason", () => {
    const tasks = [
      makeTask({ id: "s", column: "running", agentProfileId: "p1", stalledSince: 5 }),
      makeTask({ id: "w", column: "running", agentProfileId: "p1" }),
      makeTask({ id: "step", column: "ready", agentProfileId: "p2", pipelineParentId: "parent" }),
      makeTask({
        id: "parent",
        pipelineId: "pl",
        pipelineRun: { status: "blocked", blocked: [{ taskId: "step", stepId: "x", kind: "failed", message: "QA step failed" }] } as never,
      }),
    ];
    const cards = workingAgents(tasks, profiles, harnesses);
    const qa = cards.find((c) => c.name === "QA Engineer")!;
    const tl = cards.find((c) => c.name === "Tech Lead")!;
    expect(qa.status).toBe("error");
    expect(qa.running).toBe(true);
    expect(qa.errored[0]!.reason).toContain("Stalled");
    expect(tl.status).toBe("error");
    expect(tl.errored[0]!.reason).toBe("QA step failed");
    expect(cards.slice(0, 2).every((c) => c.status === "error")).toBe(true);
  });
});

