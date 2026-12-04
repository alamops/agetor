import { test, expect, mock, afterAll } from "bun:test";
import type { AgetorClient } from "./api-client.ts";
import type { Harness, PipelineRunState, Run, Task } from "../shared/types.ts";
import { newStep } from "../shared/pipeline.ts";
import { makeTask } from "./test-fixtures.ts";
import { ApiError } from "./api-client.ts";

/**
 * `cmdShow` (commands/show.ts) reaches for a client via `getClient(flags)`
 * internally, same as every other one-shot command — this suite mocks
 * `./context.ts` (for `getClient`) and `./output.ts` (to capture `out()`)
 * and drives the real `cmdShow` against a fake `AgetorClient`, following the
 * same mocking idiom `resume.test.ts`/`files.test.ts` established.
 *
 * Covers the code-review fix (`docs/plans/fx-recovery-follow-ups.md`):
 * `cmdShow` used to print the literal string "auto" for any task with a
 * `null` mode, which is a lie for fx (a null fx mode actually spawns as
 * `yolo`/"Full access" via `defaultModeFor`, not `auto`). It now resolves
 * the task's harness kind and prints `defaultModeFor(kind) + " (default)"`,
 * or "-" when the kind can't be resolved.
 */

import * as realContext from "./context.ts";
import * as realOutput from "./output.ts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };

let currentClient: AgetorClient | null = null;
const outputs: string[] = [];

void mock.module("./context.ts", () => ({
  ...realContextSnapshot,
  getClient: async () => {
    if (!currentClient) throw new Error("no fake client set for this test");
    return currentClient;
  },
}));

void mock.module("./output.ts", () => ({
  ...realOutputSnapshot,
  c: {
    dim: (s: string) => s,
    bold: (s: string) => s,
    red: (s: string) => s,
    green: (s: string) => s,
    yellow: (s: string) => s,
    cyan: (s: string) => s,
    gray: (s: string) => s,
    magenta: (s: string) => s,
    blue: (s: string) => s,
  },
  out: (msg = "") => {
    outputs.push(msg);
  },
  errln: () => {},
  printJson: (data: unknown) => {
    outputs.push(JSON.stringify(data));
  },
}));

afterAll(() => {
  void mock.module("./context.ts", () => realContextSnapshot);
  void mock.module("./output.ts", () => realOutputSnapshot);
});

const { cmdShow } = await import("./commands/show.ts");

const TASK_ID = "abcdefgh12345678";

// Typed via the shared `makeTask` (L-CLI13) — a `Task` field rename now
// fails typecheck here instead of slipping through an `as unknown as Task`.
function task(overrides: Partial<Task> = {}): Task {
  return makeTask({
    id: TASK_ID,
    agent: "fx",
    model: "zai/glm-5.3-flash",
    ...overrides,
  });
}

function harness(id: string, kind: Harness["kind"]): Harness {
  return { id, kind, label: id, isBuiltin: true, home: null, bin: null, env: {}, enabled: true };
}

function makeClient(
  t: Task,
  opts: {
    harnesses?: Harness[];
    listHarnesses?: AgetorClient["listHarnesses"];
    listHarnessStacks?: AgetorClient["listHarnessStacks"];
    runs?: Run[];
    getPipelineRun?: AgetorClient["getPipelineRun"];
    pending?: Array<{ id: string; kind: string; taskId: string }>;
  } = {},
): AgetorClient {
  return {
    listTasks: async () => [t],
    getRuns: async () => opts.runs ?? [],
    pendingInteractions: async () => opts.pending ?? [],
    listHarnesses: opts.listHarnesses
      ?? (async () => ({ harnesses: opts.harnesses ?? [], statuses: [] })),
    listHarnessStacks: opts.listHarnessStacks
      ?? (async () => ({ stacks: [], limitStates: [] })),
    getPipelineRun: opts.getPipelineRun,
  } as unknown as AgetorClient;
}

const flags = { json: false, plain: true, noDaemon: true } as unknown as Parameters<typeof cmdShow>[1];
const jsonFlags = { ...flags, json: true } as unknown as Parameters<typeof cmdShow>[1];

test("show: a null-mode fx task with no matching harness row falls back to the built-in agent-id heuristic and prints 'yolo (default)'", async () => {
  outputs.length = 0;
  // No harness rows at all (e.g. listHarnesses 200s with an empty list) —
  // `agent: "fx"` is itself a valid AgentKind for a built-in harness.
  currentClient = makeClient(task({ agent: "fx", mode: null }), { harnesses: [] });

  await cmdShow([TASK_ID], flags);

  const modeLine = outputs.find((l) => l.includes("mode"));
  expect(modeLine).toContain("yolo (default)");
  expect(modeLine).not.toContain(" auto");
});

test("show: a null-mode fx task resolves its kind via listHarnesses when the harness id differs from the AgentKind", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ agent: "fx-work-acct", mode: null }), {
    harnesses: [harness("fx-work-acct", "fx")],
  });

  await cmdShow([TASK_ID], flags);

  const modeLine = outputs.find((l) => l.includes("mode"));
  expect(modeLine).toContain("yolo (default)");
});

test("show: a null-mode claude-code task prints 'auto (default)', not the bare literal 'auto'", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ agent: "claude-code", mode: null }), {
    harnesses: [harness("claude-code", "claude-code")],
  });

  await cmdShow([TASK_ID], flags);

  const modeLine = outputs.find((l) => l.includes("mode"));
  expect(modeLine).toContain("auto (default)");
});

test("show: an explicit stored mode is printed verbatim, with no '(default)' suffix and no harness lookup", async () => {
  outputs.length = 0;
  let lookedUp = false;
  currentClient = makeClient(task({ agent: "fx", mode: "ask" }), {
    listHarnesses: async () => {
      lookedUp = true;
      return { harnesses: [], statuses: [] };
    },
  });

  await cmdShow([TASK_ID], flags);

  const modeLine = outputs.find((l) => l.includes("mode"));
  expect(modeLine).toContain("mode: ask");
  expect(modeLine).not.toContain("(default)");
  expect(lookedUp).toBe(false);
});

test("show: an unresolvable kind (harness gone, agent id not a built-in kind) prints '-'", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ agent: "deleted-custom-harness", mode: null }), {
    harnesses: [],
  });

  await cmdShow([TASK_ID], flags);

  const modeLine = outputs.find((l) => l.includes("mode"));
  expect(modeLine).toContain("mode: -");
});

test("show: a failed listHarnesses call degrades to the built-in-id heuristic instead of throwing", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ agent: "fx", mode: null }), {
    listHarnesses: async () => {
      throw new Error("network error");
    },
  });

  await expect(cmdShow([TASK_ID], flags)).resolves.toBeUndefined();
  const modeLine = outputs.find((l) => l.includes("mode"));
  expect(modeLine).toContain("yolo (default)");
});

test("show --json: never calls listHarnesses (mode resolution is a human-output-only nicety)", async () => {
  outputs.length = 0;
  let lookedUp = false;
  currentClient = makeClient(task({ agent: "fx", mode: null }), {
    listHarnesses: async () => {
      lookedUp = true;
      return { harnesses: [], statuses: [] };
    },
  });

  await cmdShow([TASK_ID], jsonFlags);

  expect(lookedUp).toBe(false);
  expect(outputs).toHaveLength(1);
  const parsed = JSON.parse(outputs[0]!);
  expect(parsed.task.mode).toBeNull();
});

test("show: a task bound to an agent profile prints a 'profile:' line (not 'agent profile:') with the snapshot name/id", async () => {
  outputs.length = 0;
  currentClient = makeClient(
    task({
      agent: "claude-code",
      mode: "auto",
      agentProfileId: "prof-1",
      agentProfile: {
        id: "prof-1",
        name: "Reviewer",
        harness: "claude-code",
        harnessKind: "claude-code",
        harnessLabel: "claude-code",
        model: "opus-5",
        effort: null,
        mode: null,
        speed: "off",
        maxMode: false,
        instructions: "",
        skills: [],
        capturedAt: 0,
      },
    }),
    { harnesses: [harness("claude-code", "claude-code")] },
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("profile: Reviewer (prof-1)");
  expect(rendered).not.toContain("agent profile:");
});

test("show: missing task-id argument throws the usage error", async () => {
  outputs.length = 0;
  currentClient = makeClient(task());
  await expect(cmdShow([], flags)).rejects.toThrow(/usage: agetor show/);
});

// ── pipeline (docs/plans/pipelines.md §3 D11/T7) ─────────────────────────

function pipelineRun(overrides: Partial<PipelineRunState> = {}): PipelineRunState {
  const s1 = newStep({ id: "s1", name: "Investigate" });
  const s2 = newStep({ id: "s2", name: "Fix" });
  return {
    pipelineId: "pipe-1",
    pipelineName: "Bug fix flow",
    snapshot: {
      graph: { steps: [s1, s2], edges: [{ id: "e1", from: "s1", to: "s2", label: "" }], startStepId: "s1" },
      maxSteps: 25,
      profiles: {},
      capturedAt: 0,
    },
    status: "blocked",
    active: [{ stepId: "s2", taskId: "step-task-1", seq: 2 }],
    joins: {},
    blocked: [{ taskId: "step-task-1", stepId: "s2", kind: "handoff-missing", message: "no <handoff> block found" }],
    history: [
      { seq: 1, stepId: "s1", taskId: "step-task-0", startedAt: 0, endedAt: 1, outcome: "succeeded", handoff: null, nextStepIds: ["s2"] },
    ],
    stepCount: 2,
    startedAt: 0,
    endedAt: null,
    ...overrides,
  };
}

test("show: a pipeline (parent) task prints a 'pipeline:' line with name/id/status/steps, and each blocked message", async () => {
  outputs.length = 0;
  currentClient = makeClient(
    task({ pipelineId: "pipe-1", pipelineRun: pipelineRun() }),
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("pipeline: Bug fix flow (pipe-1)");
  expect(rendered).toContain("status: blocked");
  expect(rendered).toContain("steps: 1/2 · Fix");
  expect(rendered).toContain("no <handoff> block found");
});

test("show: a looping done pipeline prints ✓ Done with its step-run and re-run counts, never 13/10", async () => {
  outputs.length = 0;
  const steps = Array.from({ length: 10 }, (_, i) => newStep({ id: `s${i + 1}`, name: `Step ${i + 1}` }));
  const ids = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s3", "s3", "s9"];
  const base = pipelineRun();
  currentClient = makeClient(
    task({
      pipelineId: "pipe-1",
      pipelineRun: {
        ...base,
        status: "done",
        active: [],
        blocked: [],
        snapshot: { graph: { steps, edges: [], startStepId: "s1" }, maxSteps: 25, profiles: {}, capturedAt: 0 },
        history: ids.map((stepId, i) => ({
          seq: i + 1, stepId, taskId: `t${i}`, startedAt: i, endedAt: i + 1, outcome: "succeeded" as const, handoff: null, nextStepIds: [],
        })),
      },
    }),
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("steps: ✓ Done (13 step runs · 3 re-runs)");
  expect(rendered).not.toContain("13/10");
});

test("show: a pipeline task with no blocked entries prints no '⚠' lines", async () => {
  outputs.length = 0;
  currentClient = makeClient(
    task({ pipelineId: "pipe-1", pipelineRun: pipelineRun({ status: "running", blocked: [] }) }),
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("pipeline: Bug fix flow (pipe-1)");
  expect(rendered).not.toContain("⚠");
});

test("show: a task with no pipelineId prints no 'pipeline:' line even with pipelineRun set (defensive)", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ pipelineId: null, pipelineRun: pipelineRun() }));

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).not.toContain("pipeline:");
});

test("show: a pipeline step task prints a 'step of:' line resolved from the parent's frozen snapshot", async () => {
  outputs.length = 0;
  const parentTask = { id: "parent-1", title: "Fix the login bug", pipelineRun: pipelineRun() } as unknown as Task;
  currentClient = makeClient(
    task({ pipelineParentId: "parent-1", pipelineStepId: "s2" }),
    { getPipelineRun: async () => ({ task: parentTask, steps: [] }) },
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("step of: Fix the login bug (parent-1) · step Fix");
});

test("show: a pipeline step task with no resolvable step id falls back to its own title", async () => {
  outputs.length = 0;
  const parentTask = { id: "parent-1", title: "Fix the login bug", pipelineRun: pipelineRun() } as unknown as Task;
  currentClient = makeClient(
    task({ pipelineParentId: "parent-1", pipelineStepId: null, title: "Fix step task" }),
    { getPipelineRun: async () => ({ task: parentTask, steps: [] }) },
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("step of: Fix the login bug (parent-1) · step Fix step task");
});

test("show: a pipeline step task whose parent lookup 404s (orphaned step) says so and that it can be deleted/archived directly", async () => {
  outputs.length = 0;
  currentClient = makeClient(
    task({ pipelineParentId: "parent-1", pipelineStepId: "s2" }),
    {
      getPipelineRun: async () => {
        throw new ApiError(404, { error: "task not found" }, "task not found");
      },
    },
  );

  await expect(cmdShow([TASK_ID], flags)).resolves.toBeUndefined();
  const rendered = outputs.join("\n");
  expect(rendered).toContain(
    "step of: parent-1 (pipeline task no longer exists — this step can be deleted/archived directly)",
  );
});

test("show: a pipeline step task whose parent lookup fails for any other reason still prints the bare parent id (never silently dropped)", async () => {
  outputs.length = 0;
  currentClient = makeClient(
    task({ pipelineParentId: "parent-1", pipelineStepId: "s2" }),
    {
      getPipelineRun: async () => {
        throw new Error("network error");
      },
    },
  );

  await expect(cmdShow([TASK_ID], flags)).resolves.toBeUndefined();
  const rendered = outputs.join("\n");
  expect(rendered).toContain("step of: parent-1");
  expect(rendered).not.toContain("no longer exists");
});

test("show: a pipeline (parent) task annotates its agent line as the start step's harness, and colors the run status via colorRunStatus", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ pipelineId: "pipe-1", pipelineRun: pipelineRun({ status: "done" }) }));

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("agent: fx (start step's harness — steps own the launch)");
  expect(rendered).toContain("status: done");
});

test("show: a plain task never carries the start-step annotation", async () => {
  outputs.length = 0;
  currentClient = makeClient(task());
  await cmdShow([TASK_ID], flags);
  expect(outputs.join("\n")).not.toContain("start step's harness");
});

test("show: a pending interaction aggregated from a step task names that step task; one on the task itself doesn't", async () => {
  outputs.length = 0;
  const parent = task({ pipelineId: "pipe-1", pipelineRun: pipelineRun() });
  currentClient = makeClient(parent, {
    pending: [
      { id: "i1", kind: "ask_questions", taskId: "step-task-1abcdef" },
      { id: "i2", kind: "tmux_prompt", taskId: TASK_ID },
    ],
    getPipelineRun: async () => ({
      task: parent,
      steps: [task({ id: "step-task-1abcdef", pipelineParentId: TASK_ID, pipelineStepId: "s2" })],
    }),
  });

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain(`! 2 pending interaction(s) — answer: agetor answer ${TASK_ID.slice(0, 8)}`);
  expect(rendered).toContain("↳ ask_questions on step task step-tas");
  expect(rendered).not.toContain("↳ tmux_prompt");
});

test("show: a task with no pipelineParentId never calls getPipelineRun", async () => {
  outputs.length = 0;
  let called = false;
  currentClient = makeClient(task(), {
    getPipelineRun: async () => {
      called = true;
      return { task: task(), steps: [] };
    },
  });

  await cmdShow([TASK_ID], flags);
  expect(called).toBe(false);
});

test("show: a stacked task prints its stack position and an awaiting-reset failover line", async () => {
  outputs.length = 0;
  const retryAt = Date.now() + 60_000;
  currentClient = makeClient(
    task({
      agent: "claude-b",
      harnessState: {
        stackId: "stack-1",
        position: 1,
        count: 2,
        tried: ["claude-a"],
        pendingSwap: null,
        allExhausted: {
          at: Date.now(),
          attempts: 1,
          max: 3,
          nextAttemptAt: retryAt,
          earliestResetAtMs: retryAt,
          reason: "quota",
        },
        lastMove: null,
      },
    }),
    {
      harnesses: [harness("claude-a", "claude-code"), harness("claude-b", "claude-code")],
      listHarnessStacks: async () => ({
        stacks: [{
          id: "stack-1",
          label: "Claude train",
          kind: "claude-code",
          mirrorMode: "safe",
          members: [
            { harnessId: "claude-a", position: 0, label: "Claude A", kind: "claude-code", enabled: true },
            { harnessId: "claude-b", position: 1, label: "Claude B", kind: "claude-code", enabled: true },
          ],
          createdAt: 1,
          updatedAt: 1,
          warnings: [],
        }],
        limitStates: [],
      }),
    },
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("stack: Claude train (2/2)");
  expect(rendered).toContain("failover: out of quota — waiting until");
  expect(rendered).toContain("(attempt 2/3)");
});

test("show: an in-flight retry prints the running-after-reset line, and a lone task has no stack line (review S20)", async () => {
  outputs.length = 0;
  currentClient = makeClient(
    task({
      agent: "claude-a",
      harnessState: {
        stackId: "stack-1",
        position: 0,
        count: 2,
        tried: ["claude-a", "claude-b"],
        pendingSwap: null,
        allExhausted: {
          at: Date.now(),
          attempts: 1,
          max: 3,
          nextAttemptAt: 0,
          earliestResetAtMs: null,
          reason: "quota",
          inFlight: true,
        },
        lastMove: null,
      },
    }),
    {
      harnesses: [harness("claude-a", "claude-code")],
      listHarnessStacks: async () => ({ stacks: [], limitStates: [] }),
    },
  );

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).not.toContain("stack:");
  // The successor run is alive for as long as `inFlight` is set: it is not
  // "retrying…" any more. No stack row → the raw harness id names the account.
  expect(rendered).toContain("failover: running on claude-a after a quota reset (attempt 2/3)");
  expect(rendered).not.toContain("retrying");
});

function exhaustedTask(over: { column: Task["column"]; inFlight?: boolean; nextAttemptAt?: number; attempts?: number }): Task {
  return task({
    agent: "claude-b",
    column: over.column,
    harnessState: {
      stackId: "stack-1",
      position: 0,
      count: 1,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: Date.now(),
        attempts: over.attempts ?? 0,
        max: 3,
        nextAttemptAt: over.nextAttemptAt ?? 0,
        earliestResetAtMs: null,
        reason: "quota",
        ...(over.inFlight !== undefined ? { inFlight: over.inFlight } : {}),
      },
      lastMove: null,
    },
  });
}

const SOLO_STACKS: AgetorClient["listHarnessStacks"] = async () => ({
  stacks: [{
    id: "stack-1",
    label: "Solo train",
    kind: "claude-code",
    mirrorMode: "full",
    members: [{ harnessId: "claude-b", position: 0, label: "Claude B", kind: "claude-code", enabled: true }],
    createdAt: 1,
    updatedAt: 1,
    warnings: [],
  }],
  limitStates: [],
});

test("show: a running column with a recorded exhaust names the account label, and a one-member stack has no position (review S20/N1)", async () => {
  outputs.length = 0;
  currentClient = makeClient(exhaustedTask({ column: "running", inFlight: false }), { listHarnessStacks: SOLO_STACKS });

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("failover: running on Claude B after a quota reset (attempt 1/3)");
  expect(rendered).toContain("stack: Solo train");
  expect(rendered).not.toContain("(1/1)");
});

test("show: not running and no timer still reads as retrying (pre-spawn window)", async () => {
  outputs.length = 0;
  currentClient = makeClient(exhaustedTask({ column: "blocked", inFlight: false, attempts: 1 }), { listHarnessStacks: SOLO_STACKS });

  await cmdShow([TASK_ID], flags);

  expect(outputs.join("\n")).toContain("failover: out of quota — retrying on the next available account (attempt 2/3)");
});

test("show: a blocked stack prints the earliest reset, each member reason, the Harnesses pointer, and the cooling message (D14/D23)", async () => {
  outputs.length = 0;
  const reset = Date.now() + 3_600_000;
  const t = exhaustedTask({ column: "blocked", inFlight: false, attempts: 3 });
  t.model = "opus";
  t.harnessState!.allExhausted = {
    ...t.harnessState!.allExhausted!,
    reason: "no-usable-member",
    attempts: 0,
    earliestResetAtMs: reset,
    memberReasons: [{ harnessId: "claude-a", label: "Claude A\u001b[2J", reason: "logged out" }],
  };
  currentClient = makeClient(t, {
    listHarnessStacks: async () => ({
      ...(await SOLO_STACKS()),
      limitStates: [{
        harnessId: "claude-b",
        reason: "quota",
        source: "claude-pane",
        message: "You've hit your limit\u001b[31m",
        exhaustedUntilMs: reset,
        updatedAt: 1,
        model: "opus",
      }, {
        harnessId: "claude-b",
        reason: "quota",
        source: "claude-pane",
        message: null,
        exhaustedUntilMs: reset,
        updatedAt: 1,
        model: "other-model",
      }],
    }),
  });

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("fix one under Settings → Harnesses (or agetor harness …)");
  expect(rendered).not.toContain("in Settings\n");
  expect(rendered).toContain("earliest reset:");
  expect(rendered).toContain("- Claude A");
  expect(rendered).toContain("logged out");
  expect(rendered).toContain("cooling: usage limit until");
  expect(rendered).toContain("for Opus"); // the cooldown model, as a person reads it
  expect(rendered).not.toContain("other-model");
  expect(rendered).toContain("You've hit your limit");
  expect(rendered).not.toContain("\u001b");
});

test("show: a scheduled switch and a switch-now move read in words", async () => {
  outputs.length = 0;
  const t = task({
    harnessState: {
      stackId: "stack-1",
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: null,
      lastMove: null,
      scheduledSwitch: { requestedAt: 1 },
    },
  });
  currentClient = makeClient(t, {});
  await cmdShow([TASK_ID], flags);
  expect(outputs.join("\n")).toContain("switch to the next account scheduled for the end of this turn");
  expect(outputs.join("\n")).toContain("switch-account");

  outputs.length = 0;
  t.harnessState = { ...t.harnessState!, scheduledSwitch: null, lastMove: { from: "a", to: "b", at: Date.now(), reason: "switch-now" } };
  currentClient = makeClient(t, {});
  await cmdShow([TASK_ID], flags);
  expect(outputs.join("\n")).toContain("Switched to the next account");
  // past the banner TTL the note is gone
  outputs.length = 0;
  t.harnessState = { ...t.harnessState!, lastMove: { from: "a", to: "b", at: 1, reason: "switch-now" } };
  await cmdShow([TASK_ID], flags);
  expect(outputs.join("\n")).not.toContain("Switched to the next account");
});

test("show: the model prints as a person reads it (curated label, prettified id for a model agetor has no row for)", async () => {
  for (const [agent, model, expected] of [
    ["claude-code", "opus-5.5", "Opus 5.5"],
    ["claude-code", "opus-6", "Opus 6"],
    ["codex", "gpt-6.2-sol", "GPT-6.2 Sol"],
  ] as const) {
    outputs.length = 0;
    currentClient = makeClient(task({ agent, model }), { harnesses: [] });
    await cmdShow([TASK_ID], flags);
    const line = outputs.find((l) => l.includes("model"))!;
    expect(line).toContain(`model: ${expected}`);
    expect(line).not.toContain(model);
  }
});

test("show: a hostile model name from third-party data is escaped, never written raw to the terminal", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ agent: "claude-code", model: "evil\u001b[2J-model\u0007" }), { harnesses: [] });
  await cmdShow([TASK_ID], flags);
  const line = outputs.find((l) => l.includes("model"))!;
  expect(line).not.toContain("\u001b");
  expect(line).not.toContain("\u0007");
});

const agy = (id: string, signIn: Harness["antigravitySignIn"], env: Record<string, string>): Harness =>
  ({ ...harness(id, "antigravity"), home: signIn === "google-account" ? null : "/h", env, antigravitySignIn: signIn });

for (const [name, row, expected] of [
  ["the built-in Google account", agy("antigravity", "google-account", {}), "auto (default)"],
  ["an API-key account", agy("agy-key", "api-key", { GEMINI_API_KEY: "\u2022\u2022\u2022\u2022" }), "yolo (default)"],
  // Env values reach the CLI redacted, so only the core's class tells this one apart.
  ["an Enterprise account", agy("agy-ent", "enterprise", { AGY_ADC_AUTH: "\u2022\u2022\u2022\u2022" }), "yolo (default)"],
] as const) {
  test(`show: a null-mode antigravity task on ${name} prints '${expected}'`, async () => {
    outputs.length = 0;
    currentClient = makeClient(task({ agent: row.id, model: null, mode: null }), { harnesses: [row] });
    await cmdShow([TASK_ID], flags);
    expect(outputs.find((l) => l.includes("mode:"))).toContain(`mode: ${expected}`);
  });
}

// ── delegation helpers (docs/plans/pipeline-subagents-v2.md) ─────────────

function helperTask(overrides: Partial<Task> = {}): Task {
  return task({
    pipelineParentId: "parent-1",
    pipelineStepId: null,
    helperOfTaskId: "step-task-1",
    helperRound: 1,
    helperProfileId: "prof-rev",
    agentProfile: { id: "prof-rev", name: "Test\u001b[2J Reviewer" } as unknown as Task["agentProfile"],
    ...overrides,
  });
}

const helperStep = { id: "step-task-1", title: "Bug fix flow · Fix\u0007", pipelineStepId: "s2" } as unknown as Task;
const helperParent = { id: "parent-1", title: "Fix the login bug", pipelineRun: pipelineRun() } as unknown as Task;

test("show: a helper task prints 'helper of:' its step task and the persona, never 'step of:'", async () => {
  outputs.length = 0;
  const asked: string[] = [];
  currentClient = makeClient(helperTask({ agentProfileId: null }), {
    getPipelineRun: async (id: string) => {
      asked.push(id);
      return { task: helperParent, steps: [helperStep] };
    },
  });

  await cmdShow([TASK_ID], flags);

  expect(asked).toEqual(["parent-1"]);
  expect(outputs).toContain("  helper of: Bug fix flow · Fix\\u0007 (step-task-1)");
  expect(outputs).toContain("  persona: Test\\u001b[2J Reviewer");
  expect(outputs.join("\n")).not.toContain("step of:");
});

test("show: a helper without a profile snapshot names its persona id", async () => {
  outputs.length = 0;
  currentClient = makeClient(helperTask({ agentProfile: null }), {
    getPipelineRun: async () => ({ task: helperParent, steps: [] }),
  });

  await cmdShow([TASK_ID], flags);

  expect(outputs).toContain("  helper of: step-task-1");
  expect(outputs).toContain("  persona: prof-rev");
});

test("show: a helper whose pipeline task is gone says it can be deleted/archived directly", async () => {
  outputs.length = 0;
  currentClient = makeClient(helperTask(), {
    getPipelineRun: async () => {
      throw new ApiError(404, null, "not found");
    },
  });

  await cmdShow([TASK_ID], flags);

  expect(outputs).toContain(
    "  helper of: step-task-1 (pipeline task no longer exists — this helper can be deleted/archived directly)",
  );
});

test("show: a helper whose parent lookup fails for another reason still prints the step task id", async () => {
  outputs.length = 0;
  currentClient = makeClient(helperTask(), {
    getPipelineRun: async () => {
      throw new ApiError(500, null, "boom");
    },
  });

  await cmdShow([TASK_ID], flags);

  expect(outputs).toContain("  helper of: step-task-1");
});

test("show: a pending card from a helper is not called a step task's", async () => {
  outputs.length = 0;
  const parent = task({ pipelineId: "pipe-1", pipelineRun: pipelineRun() });
  currentClient = makeClient(parent, {
    pending: [{ id: "i1", kind: "ask_questions", taskId: "helper-1abcdef" }],
    getPipelineRun: async () => ({ task: parent, steps: [helperTask({ id: "helper-1abcdef" })] }),
  });

  await cmdShow([TASK_ID], flags);

  const rendered = outputs.join("\n");
  expect(rendered).toContain("↳ ask_questions on helper task helper-1 (Test\\u001b[2J Reviewer)");
  expect(rendered).not.toContain("step task");
});

test("show: a pending card whose owner can't be looked up is neither a step's nor a helper's", async () => {
  outputs.length = 0;
  currentClient = makeClient(task({ pipelineId: "pipe-1", pipelineRun: pipelineRun() }), {
    pending: [{ id: "i1", kind: "ask_questions", taskId: "hidden-1abcdef" }],
    getPipelineRun: async () => {
      throw new ApiError(500, null, "boom");
    },
  });

  await cmdShow([TASK_ID], flags);

  expect(outputs.join("\n")).toContain("↳ ask_questions on task hidden-1");
});
