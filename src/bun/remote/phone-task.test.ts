import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Harness, Task } from "../../shared/types.ts";

process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-phone-task-"));

const task = (over: Partial<Task>): Task => ({ id: "t1", agent: "claude-code", mode: null, model: null, pipelineId: null, agentProfileId: null, ...over }) as Task;
const harness = (over: Partial<Harness>): Harness => ({ id: "claude-2", kind: "claude-code", label: "Claude, work", isBuiltin: false, ...over }) as Harness;

describe("the facts of a task for a phone", () => {
  test("they are in words, by the harness of the task and not by its id", async () => {
    const { phoneTaskFacts } = await import("./phone-task.ts");
    expect(phoneTaskFacts(task({ agent: "claude-2", mode: "plan", model: "opus-5.5", effort: "xhigh" }), harness({}))).toEqual({
      kind: "claude-code", harness: "Claude, work", mode: "Plan only", model: "Opus 5.5", effort: "Extra high", runsWithoutAsking: false, runsCommandLines: true, planApproval: null,
    });
    expect(phoneTaskFacts(task({ agent: "codex", mode: "some-new-mode", model: "some-new-model", effort: "very-high" }), harness({ id: "codex", kind: "codex", label: "Codex" }))).toMatchObject({
      mode: "some-new-mode", model: "some-new-model", effort: "Very High", runsWithoutAsking: true, runsCommandLines: false,
    });
  });

  test("a plan that switches its task to auto takes more", async () => {
    const { phoneTaskFacts } = await import("./phone-task.ts");
    const cursor = harness({ id: "cursor", kind: "cursor", label: "Cursor" });
    expect(phoneTaskFacts(task({ agent: "cursor", mode: "plan" }), cursor)?.planApproval).toBe("operate");
    expect(phoneTaskFacts(task({ agent: "cursor", mode: "plan", agentProfileId: "p1" }), cursor)?.planApproval).toBe("respond");
    expect(phoneTaskFacts(task({ agent: "cursor", mode: "ask" }), cursor)?.planApproval).toBe("respond");
  });

  test("the orchestrator of a project always takes the unlock window, and a pipeline has no facts", async () => {
    const { phoneTaskFacts } = await import("./phone-task.ts");
    expect(phoneTaskFacts(task({ mode: "ask", crewLeadOf: "c1" }), null)?.runsWithoutAsking).toBe(true);
    expect(phoneTaskFacts(task({ pipelineId: "p1" }), null)).toBeUndefined();
    expect(phoneTaskFacts(task({ agent: "gone" }), null)).toBeUndefined();
  });

  test("a task that waits for the user says why, until it ran", async () => {
    const { withPhoneFacts } = await import("./phone-task.ts");
    const held = task({ crewReason: "Issue 12", crewHeld: "outside", runId: null });
    const [a, b] = await withPhoneFacts([held, { ...held, id: "t2", runId: "r1" }]);
    expect(a!.phoneHeld).toBe("the orchestrator had read text from outside that you have not trusted");
    expect("phoneHeld" in b!).toBe(false);
  });
});
