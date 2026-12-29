// POSIX-only test suite (the fake driver's stub is /bin/echo). Windows runs
// its cross-platform core suites via `bun run test:win`.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PipelineEdge, PipelineRunState, PipelineStep, Task } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-send-back-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_CLAUDE_ARGS = "";

const suite = describe.skipIf(AGETOR_WINDOWS_SKIP);

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  (await import("./pipeline-runner.ts")).initPipelineRunner();
});

let parents: string[] = [];

// A run left moving would write into the next test file's tables: every file
// shares one database in one process.
if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  const { deleteTask } = await import("./orchestrator.ts");
  for (const id of parents) await deleteTask(id).catch(() => {});
  parents = [];
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  const { agentProfiles, pipelines } = await import("./db.ts");
  for (const p of pipelines.list()) if (p.name.startsWith("send-back-")) pipelines.delete(p.id);
  for (const p of agentProfiles.list()) if (p.name.startsWith("send-back-")) agentProfiles.delete(p.id);
  await new Promise((r) => setTimeout(r, 150));
  rmTestDataDir(DATA_DIR);
});

async function profile(name = "agent") {
  const { agentProfiles } = await import("./db.ts");
  return agentProfiles.insert({
    name: `send-back-${name}-${randomUUID()}`, harness: "claude-code", model: "fake-model", effort: null, mode: null,
    speed: "off", maxMode: false, instructions: "", skills: [],
  });
}

async function steps(profileId: string, names: Record<string, Partial<PipelineStep> & { ends?: string }>): Promise<Record<string, PipelineStep>> {
  const { newStep } = await import("../shared/pipeline.ts");
  const { FAKE_CLAUDE_HANDOFF_PROMPT_MARKER } = await import("./agents.ts");
  return Object.fromEntries(Object.entries(names).map(([name, { ends = "done", ...over }]) => [
    name,
    newStep({ name, agentProfileId: profileId, instructions: `Do ${name}. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:${ends}`, ...over }),
  ]));
}

const edge = (from: PipelineStep, to: PipelineStep): PipelineEdge => ({ id: randomUUID(), from: from.id, to: to.id, label: "" });

/** A finished run of `graph`, started from a saved pipeline or, with
 *  `saved: false`, from steps that were never saved. */
async function finished(graph: { steps: PipelineStep[]; edges: PipelineEdge[]; startStepId: string }, opts: { saved?: boolean; maxSteps?: number; meanwhile?: (id: string) => Promise<void> } = {}): Promise<Task> {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { pipelines } = await import("./db.ts");
  const maxSteps = opts.maxSteps ?? 25;
  const input = { title: "the task", prompt: "the overall goal", workdir: mkdtempSync(path.join(tmpdir(), "agetor-send-back-wd-")), isolation: "none" as const };
  const created = opts.saved === false
    ? await createTask(input, { customPipeline: { name: "Made for this task", graph, maxSteps } })
    : await createTask({ ...input, pipelineId: pipelines.insert({ name: `send-back-${randomUUID()}`, graph, maxSteps }).id });
  if ("error" in created) throw new Error(created.error);
  parents.push(created.task.id);
  const started = await startTask(created.task.id);
  if ("error" in started) throw new Error(started.error);
  await opts.meanwhile?.(created.task.id);
  return await until(created.task.id, (run) => run.status === "done");
}

async function until(parentId: string, test: (run: PipelineRunState) => boolean): Promise<Task> {
  const { tasks } = await import("./db.ts");
  const end = Date.now() + 8000;
  for (;;) {
    const task = tasks.get(parentId);
    if (task?.pipelineRun && test(task.pipelineRun)) return task;
    if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(task?.pipelineRun, null, 1).slice(0, 3000)}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const ran = (task: Task): string[] => {
  const run = task.pipelineRun!;
  return run.history.map((h) => run.snapshot!.graph.steps.find((s) => s.id === h.stepId)!.name);
};

suite("sending a finished pipeline back to a step", () => {
  test("the step runs again with the message and the last handoff, and the run goes on to the end", async () => {
    const { tasks } = await import("./db.ts");
    const { sendBackPipeline } = await import("./pipeline-runner.ts");
    const { A, B, C } = await steps((await profile()).id, { A: {}, B: {}, C: {} }) as Record<"A" | "B" | "C", PipelineStep>;
    const before = await finished({ steps: [A, B, C], edges: [edge(A, B), edge(B, C)], startStepId: A.id });
    expect(before.column).toBe("review");
    // Parked in Done by the user: the board must show it working again.
    tasks.update(before.id, { column: "done" });

    const sent = await sendBackPipeline(before.id, { stepId: B.id, message: "Use the shorter name.", by: "orchestrator" });
    if ("error" in sent) throw new Error(sent.error);
    expect(sent.task.pipelineRun!.status).toBe("running");
    expect(sent.task.column).toBe("running");
    expect(sent.task.pipelineRun!.endedAt).toBeNull();

    const after = await until(before.id, (run) => run.status === "done");
    expect(ran(after)).toEqual(["A", "B", "C", "B", "C"]);
    expect(after.column).toBe("review");
    // Nothing of the first round is gone or changed.
    expect(after.pipelineRun!.history.slice(0, 3)).toEqual(before.pipelineRun!.history);
    expect(new Set(after.pipelineRun!.history.map((h) => h.seq)).size).toBe(5);
    expect(after.pipelineRun!.history[3]!.sendBack).toEqual({ message: "Use the shorter name.", by: "orchestrator" });

    const again = tasks.get(after.pipelineRun!.history[3]!.taskId!)!;
    expect(again.prompt).toContain("## What to change now");
    expect(again.prompt).toContain("Use the shorter name.");
    expect(again.prompt).toContain('### From "C"');
    // An agent's message must not claim the user's authority.
    expect(again.prompt).toContain("The orchestrator of this project, which is another agent");
    expect(again.prompt).not.toContain("Human review feedback");
    expect(tasks.get(after.pipelineRun!.history[4]!.taskId!)!.prompt).not.toContain("What to change now");
  });

  test("it works a second time, and each round gets the whole step cap", async () => {
    const { sendBackPipeline } = await import("./pipeline-runner.ts");
    const { A, B } = await steps((await profile()).id, { A: {}, B: {} }) as Record<"A" | "B", PipelineStep>;
    const task = await finished({ steps: [A, B], edges: [edge(A, B)], startStepId: A.id }, { maxSteps: 2 });
    for (let round = 2; round <= 3; round++) {
      const sent = await sendBackPipeline(task.id, { stepId: A.id, message: `round ${round}`, by: "user" });
      if ("error" in sent) throw new Error(sent.error);
      const after = await until(task.id, (run) => run.status !== "running");
      expect(after.pipelineRun!.status).toBe("done");
      expect(after.pipelineRun!.history.length).toBe(round * 2);
    }
  });

  test("a join after the step gets the other branch's result from the round before", async () => {
    const { tasks } = await import("./db.ts");
    const { sendBackPipeline } = await import("./pipeline-runner.ts");
    const { A, B, C, D } = await steps((await profile()).id, { A: { transition: "all", ends: "all" }, B: {}, C: {}, D: { join: "all" } }) as Record<"A" | "B" | "C" | "D", PipelineStep>;
    const task = await finished({ steps: [A, B, C, D], edges: [edge(A, B), edge(A, C), edge(B, D), edge(C, D)], startStepId: A.id });
    const sent = await sendBackPipeline(task.id, { stepId: B.id, message: "again", by: "user" });
    if ("error" in sent) throw new Error(sent.error);
    const after = await until(task.id, (run) => run.status !== "running");
    expect(after.pipelineRun!.status).toBe("done");
    expect(ran(after).slice(4)).toEqual(["B", "D"]);
    const joined = tasks.get(after.pipelineRun!.history.at(-1)!.taskId!)!;
    expect(joined.prompt).toContain('### From "B"');
    expect(joined.prompt).toContain('### From "C"');
  });

  test("a branch that comes round again only after the join is carried over too, with what a review of it said", async () => {
    const { tasks } = await import("./db.ts");
    const { reviewHumanStep, sendBackPipeline } = await import("./pipeline-runner.ts");
    const { A, B, Look, D, R, End } = await steps((await profile()).id, {
      A: { transition: "all", ends: "all" }, B: {}, Look: { type: "human", agentProfileId: null }, D: { join: "all" }, R: { ends: "End" }, End: {},
    }) as Record<"A" | "B" | "Look" | "D" | "R" | "End", PipelineStep>;
    // R can send the work back to A, so A and the review come after D as well as before it.
    const task = await finished(
      { steps: [A, B, Look, D, R, End], edges: [edge(A, B), edge(A, Look), edge(B, D), edge(Look, D), edge(D, R), edge(R, A), edge(R, End)], startStepId: A.id },
      { meanwhile: async (id) => {
        const { pipelineRun } = await until(id, (run) => run.humanSteps?.length === 1);
        const accepted = await reviewHumanStep(id, { stepId: Look.id, seq: pipelineRun!.humanSteps![0]!.seq, decision: "accept", comment: "Keep the name." });
        if ("error" in accepted) throw new Error(accepted.error);
      } },
    );
    const sent = await sendBackPipeline(task.id, { stepId: B.id, message: "again", by: "user" });
    if ("error" in sent) throw new Error(sent.error);
    const after = await until(task.id, (run) => run.status !== "running");
    expect(after.pipelineRun!.status).toBe("done");
    expect(ran(after).slice(-4)).toEqual(["B", "D", "R", "End"]);
    const { prompt } = tasks.get(after.pipelineRun!.history.at(-3)!.taskId!)!;
    expect(prompt).toContain('### From "B"');
    expect(prompt).toContain('### From "Look"');
    expect(prompt).toContain("Keep the name.");
    expect(prompt).not.toContain("no handoff");
  });

  test("a join the new round never comes to does not block the end", async () => {
    const { sendBackPipeline } = await import("./pipeline-runner.ts");
    const { FAKE_CLAUDE_HANDOFF_PROMPT_MARKER } = await import("./agents.ts");
    const { A, B, C, D, E } = await steps((await profile()).id, {
      A: { transition: "all", ends: "all" }, B: { ends: "D" }, C: {}, D: { join: "all" }, E: {},
    }) as Record<"A" | "B" | "C" | "D" | "E", PipelineStep>;
    const task = await finished({ steps: [A, B, C, D, E], edges: [edge(A, B), edge(A, C), edge(B, D), edge(B, E), edge(C, D)], startStepId: A.id });
    // The fake agent follows the last marker it reads, so this round B picks E.
    const sent = await sendBackPipeline(task.id, { stepId: B.id, message: `go to E ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:E`, by: "user" });
    if ("error" in sent) throw new Error(sent.error);
    const after = await until(task.id, (run) => run.status !== "running");
    expect(ran(after).slice(4)).toEqual(["B", "E"]);
    expect(after.pipelineRun!.blocked).toEqual([]);
    expect(after.pipelineRun!.status).toBe("done");
  });

  test("it refuses a run that has not finished, an unknown step, a human step and an empty message", async () => {
    const { sendBackPipeline } = await import("./pipeline-runner.ts");
    const { A, B } = await steps((await profile()).id, { A: {}, B: {} }) as Record<"A" | "B", PipelineStep>;
    const task = await finished({ steps: [A, B], edges: [edge(A, B)], startStepId: A.id });
    const send = (stepId: string, message: string) => sendBackPipeline(task.id, { stepId, message, by: "user" });
    expect(await send("nope", "x")).toMatchObject({ status: 400 });
    expect(await send(A.id, "  ")).toMatchObject({ status: 400 });
    const [one, two] = await Promise.all([send(A.id, "first"), send(A.id, "second")]);
    expect("task" in one).toBe(true);
    expect(two).toMatchObject({ error: "pipeline has not finished", status: 409 });
    await until(task.id, (run) => run.status === "done");
  });
});

suite("joins after a choose-some step", () => {
  const some = { transition: "choose-some" } as const;
  const promptOf = async (task: Task, step: PipelineStep, nth = -1) => {
    const { tasks } = await import("./db.ts");
    return tasks.get(task.pipelineRun!.history.filter((h) => h.stepId === step.id).at(nth)!.taskId!)!.prompt;
  };

  test("work that is sent back does not bring the join what the last pick left out", async () => {
    const { sendBackPipeline } = await import("./pipeline-runner.ts");
    const { FAKE_CLAUDE_HANDOFF_PROMPT_MARKER } = await import("./agents.ts");
    const { S, B, C, J } = await steps((await profile()).id, { S: { ...some, ends: "B+C" }, B: {}, C: {}, J: { join: "all" } }) as Record<"S" | "B" | "C" | "J", PipelineStep>;
    const task = await finished({ steps: [S, B, C, J], edges: [edge(S, B), edge(S, C), edge(B, J), edge(C, J)], startStepId: S.id });
    const send = async (stepId: string, message: string) => {
      const sent = await sendBackPipeline(task.id, { stepId, message, by: "user" });
      if ("error" in sent) throw new Error(sent.error);
      const after = await until(task.id, (run) => run.status !== "running");
      expect(after.pipelineRun!.status).toBe("done");
      return after;
    };
    expect(ran(await send(S.id, `only B ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:B`)).slice(4)).toEqual(["S", "B", "J"]);
    const last = await send(B.id, "again");
    expect(ran(last).slice(7)).toEqual(["B", "J"]);
    expect(await promptOf(last, J)).toContain('From "B"');
    expect(await promptOf(last, J)).not.toContain('From "C"');
  });

  test("an Advance straight to the join starts it once, with what has come to it", async () => {
    const { advancePipeline } = await import("./pipeline-runner.ts");
    const { A, S, B, C, X, J } = await steps((await profile()).id, {
      A: { transition: "all" }, S: { ...some, ends: "missing" }, B: {}, C: {}, X: {}, J: { join: "all" },
    }) as Record<"A" | "S" | "B" | "C" | "X" | "J", PipelineStep>;
    const task = await finished(
      { steps: [A, S, B, C, X, J], edges: [edge(A, B), edge(A, S), edge(S, C), edge(S, X), edge(B, J), edge(C, J)], startStepId: A.id },
      { meanwhile: async (id) => {
        await until(id, (run) => run.status === "blocked" && run.active.length === 1);
        const advanced = await advancePipeline(id, { nextStepIds: [J.id] });
        if ("error" in advanced) throw new Error(advanced.error);
      } },
    );
    expect(ran(task).filter((name) => name === "J")).toHaveLength(1);
    expect(task.pipelineRun!.blocked).toEqual([]);
    expect(await promptOf(task, J)).toContain('From "B"');
    expect(await promptOf(task, J)).toContain('From "S"');
  });

  test("an Advance to several steps keeps their names", async () => {
    const { advancePipeline } = await import("./pipeline-runner.ts");
    const { S, B, C, D } = await steps((await profile()).id, { S: { ...some, ends: "missing" }, B: {}, C: {}, D: {} }) as Record<"S" | "B" | "C" | "D", PipelineStep>;
    const task = await finished({ steps: [S, B, C, D], edges: [edge(S, B), edge(S, C), edge(S, D)], startStepId: S.id }, {
      meanwhile: async (id) => {
        await until(id, (run) => run.status === "blocked");
        const advanced = await advancePipeline(id, { nextStepIds: [B.id, D.id] });
        if ("error" in advanced) throw new Error(advanced.error);
      },
    });
    expect(task.pipelineRun!.history[0]!.handoff).toMatchObject({ next: "B, D", nextSteps: ["B", "D"] });
  });

  test("two joins with a way back before both do not wait for each other for ever", async () => {
    const { S, B, C, D, E, J, K, R, End } = await steps((await profile()).id, {
      S: { ...some, ends: "B+D" }, B: {}, C: {}, D: {}, E: {}, J: { join: "all" }, K: { join: "all" }, R: { ends: "End" }, End: {},
    }) as Record<"S" | "B" | "C" | "D" | "E" | "J" | "K" | "R" | "End", PipelineStep>;
    const task = await finished({
      steps: [S, B, C, D, E, J, K, R, End],
      edges: [edge(S, B), edge(S, C), edge(S, D), edge(S, E), edge(B, K), edge(C, K), edge(D, J), edge(E, J), edge(K, R), edge(J, R), edge(R, S), edge(R, End)],
      startStepId: S.id,
    });
    expect(ran(task).sort()).toEqual(["B", "D", "End", "End", "J", "K", "R", "R", "S"]);
    expect(task.pipelineRun!.joins).toEqual({});
  });
});

suite("a pipeline that was never saved", () => {
  test("a task runs from its own steps, restarts from them, and can be sent back", async () => {
    const { startPipelineRun, sendBackPipeline } = await import("./pipeline-runner.ts");
    const { pipelines, tasks } = await import("./db.ts");
    const savedBefore = pipelines.list().length;
    const agent = await profile();
    const { A, B } = await steps(agent.id, { A: {}, B: {} }) as Record<"A" | "B", PipelineStep>;
    const task = await finished({ steps: [A, B], edges: [edge(A, B)], startStepId: A.id }, { saved: false });
    expect(ran(task)).toEqual(["A", "B"]);
    expect(task.pipelineRun!.pipelineName).toBe("Made for this task");
    expect(pipelines.list().length).toBe(savedBefore);
    expect(pipelines.get(task.pipelineId!)).toBeNull();

    const sent = await sendBackPipeline(task.id, { stepId: B.id, message: "again", by: "orchestrator" });
    if ("error" in sent) throw new Error(sent.error);
    expect(ran(await until(task.id, (run) => run.status === "done"))).toEqual(["A", "B", "B"]);

    const restarted = await startPipelineRun(tasks.get(task.id)!, { restart: true });
    if ("error" in restarted) throw new Error(restarted.error);
    const after = await until(task.id, (run) => run.status === "done");
    expect(ran(after)).toEqual(["A", "B"]);
    expect(after.pipelineRun!.snapshot!.profiles[agent.id]!.name).toBe(agent.name);
  });

  test("steps that don't connect, or name an unknown Agent, fail the create", async () => {
    const { createTask } = await import("./orchestrator.ts");
    const { A, B } = await steps((await profile()).id, { A: {}, B: {} }) as Record<"A" | "B", PipelineStep>;
    const input = { title: "t", prompt: "p", workdir: mkdtempSync(path.join(tmpdir(), "agetor-send-back-wd-")), isolation: "none" as const };
    const make = (steps: PipelineStep[], edges: PipelineEdge[]) =>
      createTask(input, { customPipeline: { name: "x", graph: { steps, edges, startStepId: A.id } } });
    expect(await make([A, B], [])).toHaveProperty("error");
    expect(await make([A, { ...B, agentProfileId: "gone" }], [edge(A, B)])).toHaveProperty("error");
  });

  test("steps start side by side, and work sent back to a step that waited for them runs it at once", async () => {
    const { pipelines } = await import("./db.ts");
    const { createTask, startTask } = await import("./orchestrator.ts");
    const { X, Y, Fix, Review, Ship } = await steps((await profile()).id, {
      X: {}, Y: {}, Fix: { join: "all" }, Review: { ends: "Fix" }, Ship: {},
    }) as Record<"X" | "Y" | "Fix" | "Review" | "Ship", PipelineStep>;
    const graph = {
      steps: [X, Y, Fix, Review, Ship],
      edges: [edge(X, Fix), edge(Y, Fix), edge(Fix, Review), edge(Review, Fix), edge(Review, Ship)],
      startStepId: X.id,
      startWith: [Y.id],
    };
    expect(pipelines.get(pipelines.insert({ name: `send-back-${randomUUID()}`, graph }).id)!.graph.startWith).toEqual([Y.id]);
    const input = { title: "t", prompt: "p", workdir: mkdtempSync(path.join(tmpdir(), "agetor-send-back-wd-")), isolation: "none" as const };
    // The review always returns, so the step cap ends it.
    const made = await createTask(input, { customPipeline: { name: "x", graph, maxSteps: 6 } });
    if ("error" in made) throw new Error(made.error);
    parents.push(made.task.id);
    const started = await startTask(made.task.id);
    if ("error" in started) throw new Error(started.error);
    const task = await until(made.task.id, (run) => run.status === "blocked");
    expect(ran(task).toSorted().slice(-2)).toEqual(["X", "Y"]);
    expect(ran(task).slice(2)).toEqual(["Fix", "Review", "Fix", "Review"]);
    expect(task.pipelineRun!.blocked.map((b) => b.kind)).toEqual(["step-cap"]);
    const { tasks } = await import("./db.ts");
    const prompts = tasks.list().filter((t) => t.pipelineParentId === task.id).map((t) => [t.pipelineStepId, t.prompt] as const);
    expect(prompts.find(([id]) => id === X.id)![1]).toContain("running concurrently with you, in this same shared worktree: Y");
    const fixes = prompts.filter(([id]) => id === Fix.id).map(([, p]) => ["X", "Y", "Review"].filter((n) => p.includes(`### From "${n}"`)));
    expect(fixes.toSorted((a, b) => b.length - a.length)).toEqual([["X", "Y"], ["Review"]]);
  });
});
