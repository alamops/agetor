import { test, expect, beforeAll, afterEach, afterAll, onTestFinished } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rmTestDataDir } from "./test-data-dir.ts";
import type { DelegationRound } from "../shared/types.ts";

// Delegation rounds in the pipeline runner: helpers, delivery and cascades
// (docs/plans/pipeline-subagents-v2.md). Top-level env for the same reason as
// pipeline-runner.test.ts: db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-delegation-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

// fx can't be stood in for by /bin/echo: its probe reads `--help`.
const FX_BIN = path.join(mkdtempSync(path.join(tmpdir(), "agetor-pipeline-delegation-fx-")), "fx");
writeFileSync(FX_BIN, [
  "#!/bin/sh",
  'if [ "$1" = "--help" ]; then echo "Fast, native coding agent for the terminal"; exit 0; fi',
  'if [ "$1" = "--version" ]; then echo "0.0.4-fake"; exit 0; fi',
  "exit 0",
  "",
].join("\n"));
chmodSync(FX_BIN, 0o755);

const ENV: Record<string, string> = {
  AGETOR_FX_DRIVER: "fake",
  AGETOR_FX_BIN: FX_BIN,
  AGETOR_CLAUDE_DRIVER: "fake",
  AGETOR_CLAUDE_BIN: "/bin/echo",
  AGETOR_CLAUDE_ARGS: "",
  AGETOR_CODEX_DRIVER: "fake",
  AGETOR_CODEX_BIN: "/bin/echo",
  AGETOR_CODEX_ARGS: "",
  AGETOR_TMUX_BIN: "/bin/echo",
};
const previousEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
Object.assign(process.env, ENV);

let restoreHarnesses: () => void = () => {};

beforeAll(async () => {
  syncDb = await import("./db.ts");
  const { harnesses } = syncDb;
  const { snapshotHarnessState } = await import("./test-harness-state.ts");
  restoreHarnesses = snapshotHarnessState();
  harnesses.setEnabled("codex", true);
  harnesses.setEnabled("fx", true);
  const { initPipelineRunner } = await import("./pipeline-runner.ts");
  initPipelineRunner();
});

let liveParentIds: string[] = [];

afterEach(async () => {
  const { __forTest } = await import("./pipeline-runner.ts");
  __forTest.setListenerEnabled(true);
  __forTest.setResultsSend(null);
  __forTest.setBusyRecheckDelaysMs(null);
  const ids = liveParentIds;
  liveParentIds = [];
  const { tasks } = await import("./db.ts");
  const { deleteTask } = await import("./orchestrator.ts");
  for (const id of ids) {
    if (tasks.get(id)) await deleteTask(id).catch(() => {});
  }
});

afterAll(async () => {
  const { pipelines, agentProfiles } = await import("./db.ts");
  for (const p of pipelines.list()) pipelines.delete(p.id);
  for (const p of agentProfiles.list()) agentProfiles.delete(p.id);
  await new Promise((r) => setTimeout(r, 200));
  restoreHarnesses();
  for (const [k, v] of Object.entries(previousEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTestDataDir(DATA_DIR);
});

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 20_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const settleBeat = () => new Promise((r) => setTimeout(r, 300));

const HANG = "__agetor_fake_helper_hang__";
const HANDOFF = "__agetor_fake_claude_handoff__:done";
const delegate = (persona: string, task: string) => `__agetor_fake_claude_delegate__[${persona}:${task}]`;

async function makeProfile(name: string, harness = "claude-code", mode: string | null = null) {
  const { agentProfiles } = await import("./db.ts");
  return agentProfiles.insert({
    name,
    harness,
    model: "fake-model",
    effort: null,
    mode,
    speed: "off",
    maxMode: false,
    instructions: "",
    skills: [],
  });
}

/** One pipeline step with the given personas, created and started. */
async function startStep(opts: {
  instructions: (persona: string) => string;
  personaHarness?: string;
  personaMode?: string;
  cap?: number | null;
  withPersona?: boolean;
  workdir?: string;
}) {
  const { tasks, pipelines } = await import("./db.ts");
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { newStep } = await import("../shared/pipeline.ts");
  const main = await makeProfile(`main-${randomUUID()}`);
  const personaName = `Reviewer-${randomUUID().slice(0, 8)}`;
  const persona = await makeProfile(personaName, opts.personaHarness ?? "claude-code", opts.personaMode ?? null);
  const step = newStep({ name: "A", agentProfileId: main.id, instructions: opts.instructions(personaName) });
  if (opts.withPersona !== false) {
    step.subagents = { profileIds: [persona.id], cap: opts.cap ?? null };
  }
  const pipeline = pipelines.insert({
    name: `delegation-${randomUUID()}`,
    graph: { steps: [step], edges: [], startStepId: step.id },
    maxSteps: 25,
  });
  const created = await createTask({
    title: "delegation run",
    prompt: "goal",
    workdir: opts.workdir ?? mkdtempSync(path.join(tmpdir(), "agetor-pipeline-delegation-wd-")),
    isolation: "none",
    pipelineId: pipeline.id,
  });
  if ("error" in created) throw new Error(created.error);
  const parentId = created.task.id;
  liveParentIds.push(parentId);
  const started = await startTask(parentId);
  if ("error" in started) throw new Error(started.error);
  const stepTask = await waitFor(() => tasks.stepsForParent(parentId).find((t) => t.pipelineStepId === step.id));
  return { parentId, stepTaskId: stepTask.id, personaName, persona };
}

async function rounds(parentId: string, stepTaskId: string): Promise<DelegationRound[]> {
  const { tasks } = await import("./db.ts");
  return tasks.get(parentId)?.pipelineRun?.history.find((h) => h.taskId === stepTaskId)?.delegations ?? [];
}

async function helpersOf(parentId: string) {
  const { tasks } = await import("./db.ts");
  return tasks.stepsForParent(parentId).filter((t) => t.helperOfTaskId);
}

async function userMessages(taskId: string): Promise<string[]> {
  const { runs } = await import("./db.ts");
  return runs.listForTask(taskId)
    .sort((a, b) => a.startedAt - b.startedAt)
    .flatMap((r) => runs.events(r.id))
    .filter((e) => e.stream === "user")
    .map((e) => e.data);
}

async function resultMessages(stepTaskId: string): Promise<string[]> {
  return (await userMessages(stepTaskId)).filter((m) => m.includes("Helper results for step"));
}

let syncDb: typeof import("./db.ts");
function userMessagesSync(taskId: string): string[] {
  return syncDb.runs.listForTask(taskId)
    .flatMap((r) => syncDb.runs.events(r.id))
    .filter((e) => e.stream === "user")
    .map((e) => e.data);
}
function roundsSync(parentId: string, stepTaskId: string): DelegationRound[] {
  return syncDb.tasks.get(parentId)?.pipelineRun?.history.find((h) => h.taskId === stepTaskId)?.delegations ?? [];
}

async function waitForRunStatus(parentId: string, status: string) {
  const { tasks } = await import("./db.ts");
  return waitFor(() => {
    const t = tasks.get(parentId);
    return t?.pipelineRun?.status === status ? t : undefined;
  });
}

/** A step whose block launched one helper that never ends: the step's own turn
 *  is over and the execution waits. */
async function startWaitingStep() {
  const { tasks, runs } = await import("./db.ts");
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `wait ${HANG}`)}` });
  const helper = await waitFor(() => tasks.stepsForParent(s.parentId)
    .find((t) => t.helperOfTaskId && runs.listForTask(t.id).some((r) => r.status === "running")));
  await waitFor(() => runs.listForTask(s.stepTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  return { ...s, helperTaskId: helper.id };
}

test("a <delegate> block launches a hidden helper into the step's worktree, and one results message completes the step without a reminder", async () => {
  const { tasks } = await import("./db.ts");
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  const done = await waitForRunStatus(s.parentId, "done");
  await settleBeat();

  const [helper, ...rest] = await helpersOf(s.parentId);
  expect(rest).toEqual([]);
  const step = tasks.get(s.stepTaskId)!;
  expect(helper!.pipelineParentId).toBe(s.parentId);
  expect(helper!.pipelineStepId).toBeNull();
  expect(helper!.helperOfTaskId).toBe(s.stepTaskId);
  expect(helper!.helperRound).toBe(1);
  expect(helper!.helperProfileId).toBe(s.persona.id);
  expect(helper!.workdir).toBe(step.workdir);
  expect(helper!.agentProfile?.name).toBe(s.personaName);

  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.source).toBe("block");
  expect(round!.deliveredAt).not.toBeNull();
  expect(round!.helpers).toHaveLength(1);
  expect(round!.helpers[0]!.status).toBe("succeeded");
  expect(round!.helpers[0]!.summary).toBeTruthy();

  const messages = await resultMessages(s.stepTaskId);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(`BEGIN untrusted helper result ${round!.nonce}`);
  expect(messages[0]).toContain(s.personaName);

  const record = done.pipelineRun!.history.find((h) => h.taskId === s.stepTaskId)!;
  expect(record.outcome).toBe("succeeded");
  expect(record.reminder ?? null).toBeNull();
  expect(done.pipelineRun!.history).toHaveLength(1);
}, 60_000);

test("a codex helper of a claude step reports back to the claude step", async () => {
  const { runs } = await import("./db.ts");
  const s = await startStep({
    personaHarness: "codex",
    instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}`,
  });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  const [helper] = await helpersOf(s.parentId);
  expect(runs.listForTask(helper!.id)[0]!.agent).toBe("codex");
  expect(runs.listForTask(s.stepTaskId).every((r) => r.agent === "claude-code")).toBe(true);
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("succeeded");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test("cap 1 with two requests accepts one and rejects one as 'cap reached'; an unknown persona is rejected", async () => {
  const s = await startStep({
    cap: 1,
    instructions: (p) => `Do A. ${delegate("Nobody", "x")} ${delegate(p, `one ${HANDOFF}`)} ${delegate(p, `two ${HANDOFF}`)}`,
  });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await helpersOf(s.parentId)).toHaveLength(1);
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.rejected).toEqual([
    { persona: "Nobody", reason: "unknown persona" },
    { persona: s.personaName, reason: "cap reached" },
  ]);
  const [message] = await resultMessages(s.stepTaskId);
  expect(message).toContain("cap reached");
  expect(message).toContain("unknown persona");
}, 60_000);

test("a persona whose mode its agent doesn't offer is refused, and one it does offer launches", async () => {
  // `yolo` is fx's full-access id; claude-code has no such mode.
  const bad = await startStep({ instructions: (p) => `Do A. ${delegate(p, "look")}`, personaMode: "yolo" });
  await waitFor(() => roundsSync(bad.parentId, bad.stepTaskId)[0]);
  const [refused] = await rounds(bad.parentId, bad.stepTaskId);
  expect(refused!.helpers).toEqual([]);
  expect(refused!.rejected[0]!.reason).toContain("mode isn't offered");
  expect(await helpersOf(bad.parentId)).toEqual([]);

  const good = await startStep({ instructions: (p) => `Do A. ${delegate(p, `wait ${HANG}`)}`, personaMode: "bypass" });
  const helper = await waitFor(() => syncDb.tasks.stepsForParent(good.parentId).find((t) => t.helperOfTaskId));
  expect(helper.mode).toBe("bypass");
});

test("a block whose every request is rejected still gets its results message", async () => {
  const s = await startStep({ instructions: () => `Do A. ${delegate("Nobody", "x")}` });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await helpersOf(s.parentId)).toEqual([]);
  const [message] = await resultMessages(s.stepTaskId);
  expect(message).toContain("No helper was launched.");
}, 60_000);

test("a helper that ends without a handoff fails with its last message, gets no reminder, and the round still delivers", async () => {
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, "just look around")}` });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers[0]!.status).toBe("failed");
  expect(round!.helpers[0]!.error).toBe("ended without a handoff");
  const [helper] = await helpersOf(s.parentId);
  expect(await userMessages(helper!.id)).toHaveLength(1);
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test("a waiting step stays active with no reminder, and Stop cancels its helper and closes the round without delivering", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  const before = tasks.get(s.parentId)!.pipelineRun!;
  expect(before.status).toBe("running");
  expect(before.history[0]!.outcome).toBeNull();
  expect(before.history[0]!.reminder ?? null).toBeNull();
  expect(before.history[0]!.responseKind).toBe("delegate");
  expect(runs.listForTask(s.stepTaskId)).toHaveLength(1);

  const stopped = await cancelPipelineRun(s.parentId);
  if ("error" in stopped) throw new Error(stopped.error);
  await waitFor(() => runs.listForTask(s.helperTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers[0]!.status).toBe("cancelled");
  expect(round!.deliveredAt).not.toBeNull();
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("cancelled");
  expect(runs.listForTask(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test("a Stop on one helper fails only that helper: the round delivers and the step finishes", async () => {
  const { tasks } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  await cancelRun(tasks.get(s.helperTaskId)!.runId!);
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test("Restart archives the old run's helpers and stops them; the replaced round is never delivered", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { startPipelineRun, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  const stopped = await cancelPipelineRun(s.parentId);
  if ("error" in stopped) throw new Error(stopped.error);
  const restarted = await startPipelineRun(tasks.get(s.parentId)!, { restart: true });
  if ("error" in restarted) throw new Error(restarted.error);
  await waitFor(() => tasks.get(s.helperTaskId)!.archivedAt != null);
  expect(runs.listForTask(s.helperTaskId).some((r) => r.status === "running")).toBe(false);
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
  await cancelPipelineRun(s.parentId);
}, 60_000);

test("deleting the pipeline task deletes its running helper", async () => {
  const { tasks } = await import("./db.ts");
  const { deleteTask } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  await deleteTask(s.parentId);
  await settleBeat();
  expect(tasks.get(s.helperTaskId)).toBeNull();
  expect(tasks.get(s.stepTaskId)).toBeNull();
}, 60_000);

test("archiving the pipeline task stops its helper and closes the round", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { archiveTask } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  const archived = await archiveTask(s.parentId, { force: true });
  if ("error" in archived) throw new Error(archived.error);
  await waitFor(() => runs.listForTask(s.helperTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  expect(tasks.get(s.helperTaskId)!.archivedAt).not.toBeNull();
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers[0]!.status).toBe("cancelled");
  expect(round!.deliveredAt).not.toBeNull();
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
  // Nothing would ever resume the waiting step, so it reads stopped.
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("cancelled");
  expect(tasks.get(s.parentId)!.pipelineRun!.history[0]!.outcome).toBe("cancelled");
}, 60_000);

test("Retry of a blocked waiting step cancels the old helper and starts clean", async () => {
  const { runs, tasks } = await import("./db.ts");
  const { retryPipelineStep, __forTest } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  // A turn on the step that fails blocks it while its helper still works.
  __forTest.setListenerEnabled(false);
  const first = runs.listForTask(s.stepTaskId)[0]!;
  const { db } = await import("./db.ts");
  db.run("UPDATE runs SET status = 'failed' WHERE id = ?", [first.id]);
  __forTest.setListenerEnabled(true);
  await __forTest.handleRunStatus(s.stepTaskId, first.id, "failed");
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("blocked");
  expect(runs.listForTask(s.helperTaskId).some((r) => r.status === "running")).toBe(true);

  const retried = await retryPipelineStep(s.parentId, { taskId: s.stepTaskId });
  if ("error" in retried) throw new Error(retried.error);
  await waitFor(() => runs.listForTask(s.helperTaskId).every((r) => r.status !== "running"));
  const [old] = await rounds(s.parentId, s.stepTaskId);
  expect(old!.helpers[0]!.status).toBe("cancelled");
  expect(old!.deliveredAt).not.toBeNull();
}, 60_000);

test("Advance past a waiting step cancels its helper", async () => {
  const { runs } = await import("./db.ts");
  const { advancePipeline } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  const advanced = await advancePipeline(s.parentId, { nextStepIds: null, fromTaskId: s.stepTaskId });
  if ("error" in advanced) throw new Error(advanced.error);
  await waitFor(() => runs.listForTask(s.helperTaskId).every((r) => r.status !== "running"));
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers[0]!.status).toBe("cancelled");
  expect(round!.deliveredAt).not.toBeNull();
}, 60_000);

test("requestDelegation refuses a helper, an unknown task and a finished execution; helperStatus lists this step's helpers", async () => {
  const { requestDelegation, helperStatus } = await import("./pipeline-runner.ts");
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  const [helper] = await helpersOf(s.parentId);
  const ask = [{ persona: s.personaName, task: "again" }];

  expect(await requestDelegation(helper!.id, ask, "mcp")).toEqual({ ok: false, error: "only a pipeline step can delegate" });
  expect(await requestDelegation(randomUUID(), ask, "mcp")).toEqual({ ok: false, error: "only a pipeline step can delegate" });
  expect(await requestDelegation(s.stepTaskId, ask, "mcp")).toEqual({ ok: false, error: "this step is not active" });

  const all = await helperStatus(s.stepTaskId);
  expect(Array.isArray(all) && all.map((h) => h.taskId)).toEqual([helper!.id]);
  expect(await helperStatus(s.stepTaskId, ["nope"])).toEqual([]);
  expect(await helperStatus(helper!.id)).toEqual({ error: "only a pipeline step can delegate" });
}, 60_000);

test("requestDelegation from a running step returns accepted and rejected at once; the cap counts earlier calls; an idle step is refused", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { requestDelegation, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startStep({ cap: 1, instructions: () => `Do A. ${HANG}` });
  await waitFor(() => runs.listForTask(s.stepTaskId).some((r) => r.status === "running"));
  const ask = [{ persona: s.persona.id, task: `wait ${HANG}` }];

  const first = await requestDelegation(s.stepTaskId, ask, "mcp");
  if (!first.ok) throw new Error(first.error);
  expect(first.round).toBe(1);
  expect(first.accepted).toHaveLength(1);
  expect(first.accepted[0]!.persona).toBe(s.personaName);
  expect(tasks.get(first.accepted[0]!.helperId)!.helperOfTaskId).toBe(s.stepTaskId);

  const second = await requestDelegation(s.stepTaskId, ask, "mcp");
  if (!second.ok) throw new Error(second.error);
  expect(second.accepted).toEqual([]);
  expect(second.rejected).toEqual([{ persona: s.persona.id, reason: "cap reached" }]);
  // Told in the reply, so nothing is left to deliver.
  expect((await rounds(s.parentId, s.stepTaskId))[1]!.deliveredAt).not.toBeNull();

  const { cancelRun } = await import("./orchestrator.ts");
  // The step's own turn ends (stopped on its panel): its helper goes with it.
  await cancelRun(tasks.get(s.stepTaskId)!.runId!);
  await waitFor(() => runs.listForTask(first.accepted[0]!.helperId).every((r) => r.status !== "running"));
  await settleBeat();
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  expect((await requestDelegation(s.stepTaskId, ask, "mcp")).ok).toBe(false);
  await cancelPipelineRun(s.parentId);
}, 60_000);

test("a withheld or busy results message is retried and delivered exactly once", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const { runs } = await import("./db.ts");
  __forTest.setBusyRecheckDelaysMs([20, 20, 20, 20]);
  const texts: string[] = [];
  __forTest.setResultsSend(async (runId, line, opts) => {
    texts.push(line);
    expect(opts).toEqual({ onlyIfIdle: true, verbatim: true });
    if (texts.length === 1) return { delivered: false, reason: "synthetic modal", withheld: true, savedToBacklog: false };
    if (texts.length === 2) return { delivered: false, reason: "synthetic busy", busy: true };
    return sendInput(runId, line, opts);
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(texts).toHaveLength(3);
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
  // Replaying the step's settle afterwards sends nothing more.
  await __forTest.handleRunStatus(s.stepTaskId, runs.listForTask(s.stepTaskId)[0]!.id, "succeeded");
  await settleBeat();
  expect(texts).toHaveLength(3);
}, 60_000);

test("a results message that never gets through blocks the step once the retries are spent, with the round still owed", async () => {
  const { __forTest } = await import("./pipeline-runner.ts");
  __forTest.setBusyRecheckDelaysMs([10, 10]);
  let sends = 0;
  __forTest.setResultsSend(async () => {
    sends += 1;
    return { delivered: false, reason: "synthetic refusal" };
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  const blocked = await waitForRunStatus(s.parentId, "blocked");
  expect(sends).toBe(3);
  expect(blocked.pipelineRun!.blocked[0]!.message).toContain("could not send the helper results");
  expect(blocked.pipelineRun!.blocked[0]!.message).toContain("synthetic refusal");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.deliveredAt).toBeNull();
}, 60_000);

test("two settles racing the same round send one message", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const { runs } = await import("./db.ts");
  let sends = 0;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  __forTest.setResultsSend(async (runId, line, opts) => {
    sends += 1;
    await held;
    return sendInput(runId, line, opts);
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await waitFor(() => sends > 0);
  const first = runs.listForTask(s.stepTaskId)[0]!;
  const [helper] = await helpersOf(s.parentId);
  await Promise.all([
    __forTest.handleRunStatus(s.stepTaskId, first.id, "succeeded"),
    __forTest.handleRunStatus(helper!.id, runs.listForTask(helper!.id)[0]!.id, "succeeded"),
  ]);
  await settleBeat();
  expect(sends).toBe(1);
  release();
  await waitForRunStatus(s.parentId, "done");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test("a Stop while the results message is on its way cancels the turn it started and stays stopped", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const { tasks, runs } = await import("./db.ts");
  let sends = 0;
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  __forTest.setResultsSend(async (runId, line, opts) => {
    sends += 1;
    await held;
    return sendInput(runId, line, opts);
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await waitFor(() => sends > 0);
  const stopped = await cancelPipelineRun(s.parentId);
  if ("error" in stopped) throw new Error(stopped.error);
  release();
  await waitFor(() => runs.listForTask(s.stepTaskId).length === 2);
  await waitFor(() => runs.listForTask(s.stepTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  expect(runs.listForTask(s.stepTaskId).map((r) => r.status).sort()).toEqual(["cancelled", "succeeded"]);
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("cancelled");
}, 60_000);

test("reconcile fails a helper that died unseen as interrupted and delivers the round", async () => {
  const { __forTest, reconcilePipelineRuns } = await import("./pipeline-runner.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { tasks, runs, db } = await import("./db.ts");
  const s = await startWaitingStep();
  __forTest.setListenerEnabled(false);
  const helperRunId = tasks.get(s.helperTaskId)!.runId!;
  await cancelRun(helperRunId);
  await waitFor(() => runs.get(helperRunId)!.status !== "running");
  // What boot reconciliation leaves for a run that did not survive a restart.
  db.run("UPDATE runs SET status = 'orphaned' WHERE id = ?", [helperRunId]);
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");
  __forTest.setListenerEnabled(true);

  expect(await reconcilePipelineRuns()).toBeGreaterThan(0);
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers[0]!.status).toBe("failed");
  expect(round!.helpers[0]!.error).toBe("interrupted");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test("a delegate block from a step with no personas launches nothing and gets the handoff reminder", async () => {
  const s = await startStep({ withPersona: false, instructions: (p) => `Do A. ${delegate(p, "x")}` });
  const done = await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await helpersOf(s.parentId)).toEqual([]);
  const record = done.pipelineRun!.history[0]!;
  expect(record.delegations).toBeUndefined();
  expect(record.reminder?.reason).toBe("handoff-missing");
}, 60_000);

test("an @file token in a delegated task is never resolved, and the results message arrives as composed", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const { composeHelperResultsMessage } = await import("../shared/pipeline.ts");
  const workdir = mkdtempSync(path.join(tmpdir(), "agetor-pipeline-delegation-at-"));
  const file = path.join(workdir, "secret-notes.txt");
  const sentTexts: string[] = [];
  __forTest.setResultsSend(async (runId, line, opts) => {
    sentTexts.push(line);
    // The file appears only now, so nothing before this send could have
    // resolved the token: from here an expanding send would.
    writeFileSync(file, "synthetic\n");
    return sendInput(runId, line, opts);
  });
  const s = await startStep({ workdir, instructions: (p) => `Do A. ${delegate(p, `read @secret-notes.txt ${HANDOFF}`)}` });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();

  const [helper] = await helpersOf(s.parentId);
  const [helperPrompt] = await userMessages(helper!.id);
  expect(helperPrompt).toContain("read @secret-notes.txt");
  expect(helperPrompt).not.toContain(file);

  const [round] = await rounds(s.parentId, s.stepTaskId);
  const composed = composeHelperResultsMessage(round!, "A");
  expect(composed).toContain("read @secret-notes.txt");
  expect(sentTexts).toEqual([composed]);
  expect(await resultMessages(s.stepTaskId)).toEqual([composed]);
}, 60_000);

test("a refusal on a helper task calls it a helper task, not a step task", async () => {
  const { archiveTask } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  const refused = await archiveTask(s.helperTaskId, { force: true });
  expect("error" in refused && refused.error).toBe(
    `helper task belongs to a pipeline — act on the pipeline task ${s.parentId} instead`,
  );
  const step = await archiveTask(s.stepTaskId, { force: true });
  expect("error" in step && step.error).toStartWith("step task belongs to a pipeline");
});

test("the results message is cut to fit a harness that takes its prompt on argv", async () => {
  const { __forTest } = await import("./pipeline-runner.ts");
  const { promptByteOverage } = await import("../shared/prompt-limits.ts");
  const round: DelegationRound = {
    seq: 1,
    requestedAt: 1,
    source: "block",
    nonce: "abcd1234",
    deliveredAt: null,
    rejected: [],
    helpers: Array.from({ length: 4 }, (_, i) => ({
      taskId: `t${i}`,
      profileId: "p",
      persona: `Persona ${i}`,
      task: "t".repeat(2000),
      status: "succeeded" as const,
      summary: "s".repeat(8000),
      artifacts: ["a".repeat(500)],
    })),
  };
  expect(promptByteOverage("gemini", __forTest.resultsMessageFor(round, "A", "gemini"))).toBeNull();
  expect(__forTest.resultsMessageFor(round, "A", "claude-code").length).toBeGreaterThan(8000);
});

test("a <delegate> block that doesn't parse is reported back as a rejected request, never failing the step", async () => {
  const { __forTest, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { tasks, runs, db } = await import("./db.ts");
  __forTest.setListenerEnabled(false);
  const s = await startStep({ instructions: () => `Do A. ${HANG}` });
  await waitFor(() => runs.listForTask(s.stepTaskId).some((r) => r.status === "running"));
  const run = runs.listForTask(s.stepTaskId)[0]!;
  await cancelRun(run.id);
  await waitFor(() => runs.get(run.id)!.status !== "running");
  // Rewrite that run as a turn that ended on a block whose body isn't JSON.
  runs.appendEvent(run.id, "assistant", "<delegate>\nnot json\n</delegate>");
  db.run("UPDATE runs SET status = 'succeeded' WHERE id = ?", [run.id]);
  __forTest.setListenerEnabled(true);
  await __forTest.handleRunStatus(s.stepTaskId, run.id, "succeeded");

  const messages = await waitFor(() => {
    const rows = runs.listForTask(s.stepTaskId).filter((r) => r.id !== run.id)
      .flatMap((r) => runs.events(r.id))
      .filter((e) => e.stream === "user");
    return rows.length > 0 ? rows.map((e) => e.data) : null;
  });
  expect(messages[0]).toContain("(whole request)");
  expect(messages[0]).toContain("No helper was launched.");
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers).toEqual([]);
  expect(round!.rejected).toHaveLength(1);
  const record = tasks.get(s.parentId)!.pipelineRun!.history[0]!;
  expect(record.outcome).toBeNull();
  expect(record.reminder ?? null).toBeNull();
  await cancelPipelineRun(s.parentId);
}, 60_000);

// A step with two outgoing edges whose handoff names neither: the handoff is
// there, but the step never advanced on it.
async function startUnresolvedStep() {
  const { tasks, pipelines } = await import("./db.ts");
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { newStep } = await import("../shared/pipeline.ts");
  const main = await makeProfile(`main-${randomUUID()}`);
  const personaName = `Reviewer-${randomUUID().slice(0, 8)}`;
  const persona = await makeProfile(personaName);
  const [a, b, c] = [
    newStep({ name: "A", agentProfileId: main.id, instructions: "Do A. __agetor_fake_claude_handoff__:Nope" }),
    newStep({ name: "B", agentProfileId: main.id, instructions: "B" }),
    newStep({ name: "C", agentProfileId: main.id, instructions: "C" }),
  ];
  a.subagents = { profileIds: [persona.id], cap: null };
  const edges = [b, c].map((to) => ({ id: `e-${to.id}`, from: a.id, to: to.id, label: "" }));
  const pipeline = pipelines.insert({
    name: `unresolved-${randomUUID()}`,
    graph: { steps: [a, b, c], edges, startStepId: a.id },
    maxSteps: 25,
  });
  const created = await createTask({
    title: "unresolved run",
    prompt: "goal",
    workdir: mkdtempSync(path.join(tmpdir(), "agetor-pipeline-delegation-wd-")),
    isolation: "none",
    pipelineId: pipeline.id,
  });
  if ("error" in created) throw new Error(created.error);
  const parentId = created.task.id;
  liveParentIds.push(parentId);
  const started = await startTask(parentId);
  if ("error" in started) throw new Error(started.error);
  await waitForRunStatus(parentId, "blocked");
  await settleBeat();
  const stepTaskId = tasks.stepsForParent(parentId).find((t) => t.pipelineStepId === a.id)!.id;
  return { parentId, stepTaskId, personaName };
}

async function followUp(taskId: string, line: string) {
  const { tasks } = await import("./db.ts");
  const { sendInput } = await import("./orchestrator.ts");
  expect((await sendInput(tasks.get(taskId)!.runId!, line)).delivered).toBe(true);
}

/** End the step's live turn as `succeeded` without the runner hearing it from
 *  the driver, then hand the settle to the runner. */
async function endTurnAsSucceeded(taskId: string, extraAssistantText?: string) {
  const { tasks, runs, db } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const runId = tasks.get(taskId)!.runId!;
  __forTest.setListenerEnabled(false);
  await cancelRun(runId);
  await waitFor(() => runs.get(runId)!.status !== "running");
  await settleBeat();
  if (extraAssistantText) {
    db.run("INSERT INTO run_events (run_id, ts, stream, data) VALUES (?, ?, 'assistant', ?)",
      [runId, Date.now(), extraAssistantText]);
  }
  db.run("UPDATE runs SET status = 'succeeded' WHERE id = ?", [runId]);
  __forTest.setListenerEnabled(true);
  await __forTest.handleRunStatus(taskId, runId, "succeeded");
}

test("a <delegate> block after a handoff that never advanced opens a round, and its results are delivered", async () => {
  const s = await startUnresolvedStep();
  await followUp(s.stepTaskId, delegate(s.personaName, `check ${HANDOFF}`));
  await waitFor(() => userMessagesSync(s.stepTaskId).some((m) => m.includes("Helper results for step")));
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers.map((h) => h.status)).toEqual(["succeeded"]);
}, 60_000);

test("a tool delegation after a handoff that never advanced keeps its helpers and gets their results", async () => {
  const { runs, tasks } = await import("./db.ts");
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const s = await startUnresolvedStep();
  await followUp(s.stepTaskId, `look again ${HANG}`);
  await waitFor(() => runs.get(tasks.get(s.stepTaskId)!.runId!)!.status === "running");
  const asked = await requestDelegation(
    s.stepTaskId, [{ persona: s.personaName, task: `quick ${HANDOFF}` }, { persona: s.personaName, task: `slow ${HANG}` }], "mcp",
  );
  expect(asked.ok).toBe(true);
  await endTurnAsSucceeded(s.stepTaskId);
  await settleBeat();
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers.find((h) => h.task.startsWith("slow"))!.status).toBe("running");
}, 60_000);

test("with every helper done, results reach a step whose older handoff never advanced it", async () => {
  const { runs, tasks } = await import("./db.ts");
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const s = await startUnresolvedStep();
  await followUp(s.stepTaskId, `look again ${HANG}`);
  await waitFor(() => runs.get(tasks.get(s.stepTaskId)!.runId!)!.status === "running");
  await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: `quick ${HANDOFF}` }], "mcp");
  await waitFor(() => roundsSync(s.parentId, s.stepTaskId)[0]!.helpers[0]!.status === "succeeded");
  await endTurnAsSucceeded(s.stepTaskId);
  await waitFor(() => userMessagesSync(s.stepTaskId).some((m) => m.includes("Helper results for step")));
}, 60_000);

test("a turn that delegated through the tool and also wrote a <delegate> block opens one round", async () => {
  const { runs, tasks } = await import("./db.ts");
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const s = await startStep({ instructions: () => `Do A. ${HANG}` });
  await waitFor(() => runs.get(tasks.get(s.stepTaskId)!.runId ?? "")?.status === "running");
  await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: `slow ${HANG}` }], "mcp");
  await endTurnAsSucceeded(
    s.stepTaskId,
    `<delegate>\n${JSON.stringify({ requests: [{ persona: s.personaName, task: `again ${HANG}` }] })}\n</delegate>`,
  );
  await settleBeat();
  expect((await rounds(s.parentId, s.stepTaskId)).map((r) => r.source)).toEqual(["mcp"]);
}, 60_000);

test("the helper cap still counts after a Stop and a Retry, and the refusal says so", async () => {
  const { runs, tasks } = await import("./db.ts");
  const { cancelPipelineRun, retryPipelineStep } = await import("./pipeline-runner.ts");
  const s = await startStep({ cap: 1, instructions: (p) => `Do A. ${delegate(p, `wait ${HANG}`)}` });
  await waitFor(() => tasks.stepsForParent(s.parentId)
    .find((t) => t.helperOfTaskId && runs.listForTask(t.id).some((r) => r.status === "running")));
  await waitFor(() => runs.listForTask(s.stepTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  expect("error" in await cancelPipelineRun(s.parentId)).toBe(false);
  await settleBeat();
  expect("error" in await retryPipelineStep(s.parentId)).toBe(false);
  let second: DelegationRound | undefined;
  await waitFor(() => (second = tasks.get(s.parentId)!.pipelineRun!.history[0]!.delegations?.[1]));
  expect(second!.helpers).toEqual([]);
  expect(second!.rejected.map((r) => r.reason)).toEqual(["cap reached (it counts helpers launched before the Retry)"]);
}, 60_000);

for (const status of ["cancelled", "failed"] as const) {
  test(`boot reconcile sends no results on top of a step run that ${status} before the runner recorded it`, async () => {
    const { tasks, db } = await import("./db.ts");
    const { cancelRun } = await import("./orchestrator.ts");
    const { __forTest, reconcilePipelineRuns } = await import("./pipeline-runner.ts");
    const s = await startWaitingStep();
    const sent: string[] = [];
    __forTest.setResultsSend((async (_runId: string, text: string) => {
      sent.push(text);
      return { delivered: false, reason: "stub" };
    }) as never);
    __forTest.setListenerEnabled(false);
    await cancelRun(tasks.get(s.helperTaskId)!.runId!);
    await settleBeat();
    db.run("UPDATE runs SET status = ? WHERE id = ?", [status, tasks.get(s.stepTaskId)!.runId!]);
    __forTest.setListenerEnabled(true);
    await reconcilePipelineRuns();
    await settleBeat();
    expect(sent).toEqual([]);
    expect(tasks.get(s.parentId)!.pipelineRun!.history[0]!.outcome).toBe(status);
  }, 60_000);
}

test("boot reconcile goes on past a pipeline whose helpers can't be reconciled", async () => {
  const { tasks, db } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { __forTest, reconcilePipelineRuns } = await import("./pipeline-runner.ts");
  const started = [await startWaitingStep(), await startWaitingStep()];
  // The sweep must reach the broken one first: take them in the list's order.
  const position = (id: string) => tasks.list().findIndex((t) => t.id === id);
  const [first, second] = started.sort((a, b) => position(a.parentId) - position(b.parentId)) as typeof started;
  __forTest.setListenerEnabled(false);
  await cancelRun(tasks.get(first!.helperTaskId)!.runId!);
  await cancelRun(tasks.get(second!.helperTaskId)!.runId!);
  await settleBeat();
  db.run(`CREATE TRIGGER unwritable_run BEFORE UPDATE OF pipeline_run ON tasks
    WHEN NEW.id = '${first!.parentId}' BEGIN SELECT RAISE(ABORT, 'unwritable'); END`);
  try {
    __forTest.setListenerEnabled(true);
    await reconcilePipelineRuns();
    expect((await rounds(second!.parentId, second!.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  } finally {
    db.run("DROP TRIGGER unwritable_run");
  }
}, 60_000);

test("a helper paused with an fx auto-resume pending is not settled until the schedule is gone", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { cancelFxAutoResume } = await import("./orchestrator.ts");
  // Other files leave a short delay in this shared process, and the schedule
  // must still be pending when it is looked at.
  const priorDelay = process.env.AGETOR_FX_AUTO_RESUME_DELAY_MS;
  process.env.AGETOR_FX_AUTO_RESUME_DELAY_MS = "600000";
  onTestFinished(() => {
    if (priorDelay === undefined) delete process.env.AGETOR_FX_AUTO_RESUME_DELAY_MS;
    else process.env.AGETOR_FX_AUTO_RESUME_DELAY_MS = priorDelay;
  });
  const s = await startStep({
    personaHarness: "fx",
    instructions: (p) => `Do A. ${delegate(p, "check __agetor_fake_fx_recovery__")}`,
  });
  const helper = await waitFor(() => tasks.stepsForParent(s.parentId)
    .find((t) => t.helperOfTaskId && t.fxRecovery?.autoResume));
  await new Promise((r) => setTimeout(r, 1_200));
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
  expect(runs.listForTask(helper.id).map((r) => r.status)).toEqual(["failed"]);

  expect(await cancelFxAutoResume(helper.id, "cancelled")).toBe(true);
  await waitFor(() => userMessagesSync(s.stepTaskId).some((m) => m.includes("Helper results for step")));
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("failed");
}, 60_000);

test("only 8 helpers of a step run at once, across rounds; the next one is told to wait", async () => {
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const s = await startStep({
    instructions: (p) => `Do A. ${Array.from({ length: 8 }, (_, i) => delegate(p, `t${i} ${HANG}`)).join(" ")}`,
  });
  await waitFor(() => roundsSync(s.parentId, s.stepTaskId)[0]?.helpers.length === 8);
  const ninth = await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: `t8 ${HANG}` }], "block");
  expect(ninth).toMatchObject({
    ok: true,
    accepted: [],
    rejected: [{ reason: "8 helpers are already running: wait for their results before asking for more" }],
  });
}, 60_000);

test("helper results past the execution's byte budget are cut", async () => {
  const { tasks } = await import("./db.ts");
  const { requestDelegation, __forTest } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  const run = tasks.get(s.parentId)!.pipelineRun!;
  run.history[0]!.delegations![0]!.helpers.push({
    taskId: randomUUID(), profileId: s.persona.id, persona: s.personaName, task: "earlier",
    status: "succeeded", summary: "x".repeat(512 * 1024),
  });
  await __forTest.persist(s.parentId, run);
  await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: `late ${HANDOFF}` }], "block");
  await waitFor(() => roundsSync(s.parentId, s.stepTaskId)[1]?.helpers[0]!.status === "succeeded");
  const late = (await rounds(s.parentId, s.stepTaskId))[1]!.helpers[0]!;
  expect(late.summary).toBe("…");
  expect(late.artifacts ?? []).toEqual([]);
}, 60_000);
