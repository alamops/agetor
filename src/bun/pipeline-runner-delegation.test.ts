// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterEach, afterAll, onTestFinished } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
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

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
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

if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  const { __forTest } = await import("./pipeline-runner.ts");
  __forTest.setListenerEnabled(true);
  __forTest.setResultsSend(null);
  __forTest.setBeforeStaleCancel(null);
  __forTest.setBusyRecheckDelaysMs(null);
  const ids = liveParentIds;
  liveParentIds = [];
  const { tasks } = await import("./db.ts");
  const { deleteTask } = await import("./orchestrator.ts");
  for (const id of ids) {
    if (tasks.get(id)) await deleteTask(id).catch(() => {});
  }
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a <delegate> block launches a hidden helper into the step's worktree, and one results message completes the step without a reminder", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a codex helper of a claude step reports back to the claude step", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("cap 1 with two requests accepts one and rejects one as 'cap reached'; an unknown persona is rejected", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a persona whose mode its agent doesn't offer is refused, and one it does offer launches", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a block whose every request is rejected still gets its results message", async () => {
  const s = await startStep({ instructions: () => `Do A. ${delegate("Nobody", "x")}` });
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await helpersOf(s.parentId)).toEqual([]);
  const [message] = await resultMessages(s.stepTaskId);
  expect(message).toContain("No helper was launched.");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a helper that ends without a handoff fails with its last message, gets no reminder, and the round still delivers", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a long last message with no handoff keeps its end, where the conclusion is", async () => {
  const { runs } = await import("./db.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, "just look around")}` });
  await waitForRunStatus(s.parentId, "done");
  const [helper] = await helpersOf(s.parentId);
  const run = runs.listForTask(helper!.id)[0]!;
  runs.appendEvent(run.id, "assistant", `OPENING ${"x".repeat(4_000)} CONCLUSION`);
  const outcome = await __forTest.helperOutcome(helper!.id, run.id, "succeeded");
  expect(outcome!.summary!.startsWith("…x")).toBe(true);
  expect(outcome!.summary!.endsWith(" CONCLUSION")).toBe(true);
  expect(outcome!.summary!).not.toContain("OPENING");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a waiting step stays active with no reminder, and Stop cancels its helper and closes the round without delivering", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a Stop on one helper fails only that helper: its sibling keeps working and the round delivers both", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const s = await startStep({
    instructions: (p) => `Do A. ${delegate(p, `first ${HANG}`)} ${delegate(p, `second ${HANG}`)}`,
  });
  const live = (id: string) => runs.listForTask(id).some((r) => r.status === "running");
  const [first, second] = await waitFor(() => {
    const found = tasks.stepsForParent(s.parentId).filter((t) => t.helperOfTaskId && live(t.id));
    return found.length === 2 ? found : null;
  });
  await waitFor(() => !live(s.stepTaskId));

  await cancelRun(tasks.get(first!.id)!.runId!);
  await waitFor(() => !live(first!.id));
  await settleBeat();
  expect(live(second!.id)).toBe(true);
  expect(await resultMessages(s.stepTaskId)).toEqual([]);

  await endTurnAsSucceeded(second!.id, '<handoff>\n{"schemaVersion":1,"summary":"checked","status":"done"}\n</handoff>');
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers.map((h) => h.status).sort()).toEqual(["cancelled", "succeeded"]);
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("Restart archives the old run's helpers and stops them; the replaced round is never delivered", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { startPipelineRun, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  // Not a Stop first (that cancels helpers by itself): the step's turn fails,
  // which blocks the run and leaves its helper working.
  await endStepRun(s, "failed");
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("blocked");
  const helperRun = runs.listForTask(s.helperTaskId).find((r) => r.status === "running")!;
  expect(helperRun).toBeDefined();

  const restarted = await startPipelineRun(tasks.get(s.parentId)!, { restart: true });
  if ("error" in restarted) throw new Error(restarted.error);
  await waitFor(() => tasks.get(s.helperTaskId)!.archivedAt != null);
  // Archiving alone would stop the run without saying why.
  expect(runs.events(helperRun.id).map((e) => e.data)).toContain("helper stopped: the pipeline was restarted");
  expect(runs.listForTask(s.helperTaskId).some((r) => r.status === "running")).toBe(false);
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
  await cancelPipelineRun(s.parentId);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("deleting the pipeline task deletes its running helper", async () => {
  const { tasks } = await import("./db.ts");
  const { deleteTask } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  await deleteTask(s.parentId);
  await settleBeat();
  expect(tasks.get(s.helperTaskId)).toBeNull();
  expect(tasks.get(s.stepTaskId)).toBeNull();
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("archiving the pipeline task stops its helper and closes the round", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("Retry of a blocked waiting step cancels the old helper and starts clean", async () => {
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
  // The new attempt is sent nothing from the replaced round.
  await settleBeat();
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("Advance past a waiting step cancels its helper", async () => {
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

// Every way a step execution ends or is stopped removes its token files. Each
// case drives one release site: a waiting step's turn is already over, so no
// other settle of it can do the removing.
// The core's own data dir: another test file in this process may have set it.
const tokenFile = async (stepTaskId: string) =>
  path.join((await import("./db-path.ts")).dataDir, `pipeline-mcp.${stepTaskId}.claude.json`);

const RELEASE_CASES: Array<[string, (s: Awaited<ReturnType<typeof startWaitingStep>>) => Promise<unknown>]> = [
  ["an Advance past it", async (s) => {
    const { advancePipeline } = await import("./pipeline-runner.ts");
    return advancePipeline(s.parentId, { nextStepIds: null, fromTaskId: s.stepTaskId });
  }],
  ["a Stop of the run", async (s) => {
    const { cancelPipelineRun } = await import("./pipeline-runner.ts");
    return cancelPipelineRun(s.parentId);
  }],
  ["a failed turn", async (s) => endStepRun(s, "failed")],
  ["an orphaned turn", async (s) => endStepRun(s, "orphaned")],
  ["a settle that finds the step stopped", async (s) => {
    const { tasks } = await import("./db.ts");
    const { __forTest } = await import("./pipeline-runner.ts");
    const run = tasks.get(s.parentId)!.pipelineRun!;
    run.history[0]!.stoppedAt = Date.now();
    await __forTest.persist(s.parentId, run);
    return endStepRun(s, "succeeded");
  }],
];

/** Settle the waiting step's one run again, as `status`. */
async function endStepRun(s: { stepTaskId: string }, status: "succeeded" | "failed" | "orphaned"): Promise<void> {
  const { db, runs } = await import("./db.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const first = runs.listForTask(s.stepTaskId)[0]!;
  db.run("UPDATE runs SET status = ? WHERE id = ?", [status, first.id]);
  await __forTest.handleRunStatus(s.stepTaskId, first.id, status);
}

for (const [name, end] of RELEASE_CASES) {
  test.skipIf(AGETOR_WINDOWS_SKIP)(`the step's token file is removed by ${name}`, async () => {
    const s = await startWaitingStep();
    const file = await tokenFile(s.stepTaskId);
    expect(existsSync(file)).toBe(true);
    await end(s);
    expect(existsSync(file)).toBe(false);
  }, 60_000);
}

// While a limit is being settled the run already reads failed and no retry is
// armed yet. A real settlement also holds the start claim, which reads as a live
// run; the seam raises the swap window alone, so this pins the Stop's own check
// of the window, not a path production reaches by it.
test.skipIf(AGETOR_WINDOWS_SKIP)("Stop reaches a step whose account limit is still being settled", async () => {
  const { cancelPipelineRun } = await import("./pipeline-runner.ts");
  const { cancelRun, __testing } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const s = await startWaitingStep();
  await endStepRun(s, "failed");
  const [helper] = await helpersOf(s.parentId);
  await cancelRun(tasks.get(helper!.id)!.runId!);
  await waitFor(() => roundsSync(s.parentId, s.stepTaskId)[0]!.helpers[0]!.status !== "running");
  await settleBeat();
  expect(await cancelPipelineRun(s.parentId)).toMatchObject({ status: 409 });

  const leaveSettlement = __testing.holdSendsForTest(s.stepTaskId, "swap-window");
  onTestFinished(async () => { await leaveSettlement(); });
  const stopped = await cancelPipelineRun(s.parentId);
  expect("error" in stopped ? stopped.error : null).toBeNull();
  expect(tasks.get(s.parentId)!.pipelineRun!.stopRequestedAt).toBeGreaterThan(0);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("requestDelegation refuses a helper, an unknown task and a finished execution; helperStatus lists this step's helpers", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("requestDelegation from a running step returns accepted and rejected at once; the cap counts earlier calls; an idle step is refused", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a withheld or busy results message is retried and delivered exactly once", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("Advance is refused while the helper results are on their way to the step", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, advancePipeline } = await import("./pipeline-runner.ts");
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  __forTest.setResultsSend(async (runId, line, opts) => {
    reached.resolve();
    await gate.promise;
    return sendInput(runId, line, opts);
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await reached.promise;
  const refused = await advancePipeline(s.parentId, { nextStepIds: null, fromTaskId: s.stepTaskId });
  expect(refused).toEqual({ error: "helper results are being sent to this step — try again in a moment", status: 409 });
  gate.resolve();
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a results message that never gets through blocks the step once the retries are spent, with the round still owed", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("two settles racing the same round send one message", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a Stop while the results message is on its way cancels the turn it started and stays stopped", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("Retry after a Stop is refused until the results message on its way has landed", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, cancelPipelineRun, retryPipelineStep } = await import("./pipeline-runner.ts");
  const { tasks, runs } = await import("./db.ts");
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  __forTest.setResultsSend(async (runId, line, opts) => {
    reached.resolve();
    await gate.promise;
    return sendInput(runId, line, opts);
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await reached.promise;
  const stopped = await cancelPipelineRun(s.parentId);
  if ("error" in stopped) throw new Error(stopped.error);
  const blockedBefore = tasks.get(s.parentId)!.pipelineRun!.blocked;

  const refused = await retryPipelineStep(s.parentId, { taskId: s.stepTaskId });
  expect(refused).toEqual({ error: "helper results are being sent to this step — try again in a moment", status: 409 });
  // Refused before anything changed: still stopped, with nothing relaunched.
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("cancelled");
  expect(tasks.get(s.parentId)!.pipelineRun!.blocked).toEqual(blockedBefore);
  expect(runs.listForTask(s.stepTaskId)).toHaveLength(1);

  gate.resolve();
  await waitFor(() => runs.listForTask(s.stepTaskId).length === 2);
  await waitFor(() => runs.listForTask(s.stepTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  const retried = await retryPipelineStep(s.parentId, { taskId: s.stepTaskId });
  expect("error" in retried ? retried.error : null).toBeNull();
  await cancelPipelineRun(s.parentId);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("reconcile fails a helper that died unseen as interrupted and delivers the round", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a delegate block from a step with no personas launches nothing and gets the handoff reminder", async () => {
  const s = await startStep({ withPersona: false, instructions: (p) => `Do A. ${delegate(p, "x")}` });
  const done = await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await helpersOf(s.parentId)).toEqual([]);
  const record = done.pipelineRun!.history[0]!;
  expect(record.delegations).toBeUndefined();
  expect(record.reminder?.reason).toBe("handoff-missing");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("an @file token in a delegated task is never resolved, and the results message arrives as composed", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a refusal on a helper task calls it a helper task, not a step task", async () => {
  const { archiveTask } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  const refused = await archiveTask(s.helperTaskId, { force: true });
  expect("error" in refused && refused.error).toBe(
    `helper task belongs to a pipeline — act on the pipeline task ${s.parentId} instead`,
  );
  const step = await archiveTask(s.stepTaskId, { force: true });
  expect("error" in step && step.error).toStartWith("step task belongs to a pipeline");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the results message is cut to fit a harness that takes its prompt on argv", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("the results message still fits that cap with the most helpers and rejections, in long non-Latin names", async () => {
  const { __forTest } = await import("./pipeline-runner.ts");
  const { promptByteOverage } = await import("../shared/prompt-limits.ts");
  const name = "\u4EE3".repeat(200);
  const round: DelegationRound = {
    seq: 50,
    requestedAt: 1,
    source: "block",
    nonce: "abcd1234",
    deliveredAt: null,
    rejected: Array.from({ length: 8 }, () => ({ persona: name, reason: "\u7406".repeat(300) })),
    helpers: Array.from({ length: 8 }, (_, i) => ({
      taskId: `t${i}`,
      profileId: "p",
      persona: name,
      task: "t".repeat(2000),
      status: "failed" as const,
      error: "\u8AA4".repeat(500),
      summary: "s".repeat(8000),
    })),
  };
  const message = __forTest.resultsMessageFor(round, name, "gemini");
  expect(promptByteOverage("gemini", message)).toBeNull();
  expect(message).toContain("8 requests were rejected");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a <delegate> block that doesn't parse is reported back as a rejected request, never failing the step", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a <delegate> block after a handoff that never advanced opens a round, and its results are delivered", async () => {
  const s = await startUnresolvedStep();
  await followUp(s.stepTaskId, delegate(s.personaName, `check ${HANDOFF}`));
  await waitFor(() => userMessagesSync(s.stepTaskId).some((m) => m.includes("Helper results for step")));
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers.map((h) => h.status)).toEqual(["succeeded"]);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a tool delegation after a handoff that never advanced keeps its helpers and gets their results", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("with every helper done, results reach a step whose older handoff never advanced it", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("a turn that delegated through the tool and also wrote a <delegate> block opens one round", async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("the helper cap still counts after a Stop and a Retry, and the refusal says so", async () => {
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
  test.skipIf(AGETOR_WINDOWS_SKIP)(`boot reconcile sends no results on top of a step run that ${status} before the runner recorded it`, async () => {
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

test.skipIf(AGETOR_WINDOWS_SKIP)("boot reconcile goes on past a pipeline whose helpers can't be reconciled", async () => {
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

/** A step whose fx helper paused on a provider limit with an auto-resume
 *  scheduled far enough out to stay pending. */
async function startStepWithPausedFxHelper() {
  const { tasks } = await import("./db.ts");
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
  return { ...s, helper };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a helper paused with an fx auto-resume pending is not settled until the schedule is gone", async () => {
  const { runs } = await import("./db.ts");
  const { cancelFxAutoResume } = await import("./orchestrator.ts");
  const s = await startStepWithPausedFxHelper();
  const { helper } = s;
  await new Promise((r) => setTimeout(r, 1_200));
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
  expect(runs.listForTask(helper.id).map((r) => r.status)).toEqual(["failed"]);

  expect(await cancelFxAutoResume(helper.id, "cancelled")).toBe(true);
  await waitFor(() => userMessagesSync(s.stepTaskId).some((m) => m.includes("Helper results for step")));
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("failed");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("Stop on a helper paused on an fx auto-resume records it cancelled and the round delivers", async () => {
  const { runs } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const s = await startStepWithPausedFxHelper();
  await settleBeat();
  expect(await cancelRun(runs.listForTask(s.helper.id)[0]!.id)).toBe(true);
  await waitForRunStatus(s.parentId, "done");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("an uncapped step has no limit on helpers running at once: a ninth starts beside eight working ones", async () => {
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const s = await startStep({
    instructions: (p) => `Do A. ${Array.from({ length: 8 }, (_, i) => delegate(p, `t${i} ${HANG}`)).join(" ")}`,
  });
  await waitFor(() => roundsSync(s.parentId, s.stepTaskId)[0]?.helpers.length === 8);
  const ninth = await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: `t8 ${HANG}` }], "block");
  expect(ninth).toMatchObject({ ok: true, rejected: [] });
  expect(ninth.ok && ninth.accepted).toHaveLength(1);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a delegate call during a launch freeze is refused without naming the product", async () => {
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const { freezeLaunches, __resetLaunchFreezeForTest } = await import("./orchestrator.ts");
  const s = await startWaitingStep();
  onTestFinished(() => __resetLaunchFreezeForTest());
  await freezeLaunches();
  const out = await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: "late" }], "mcp");
  expect(out).toEqual({ ok: false, error: "no new helpers can start right now: try again in a moment" });
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a helper whose error line names the product reaches the step without it", async () => {
  const { tasks } = await import("./db.ts");
  const { helperStatus, __forTest } = await import("./pipeline-runner.ts");
  const { composeHelperStatusText } = await import("../shared/pipeline.ts");
  const s = await startWaitingStep();
  const run = tasks.get(s.parentId)!.pipelineRun!;
  run.history[0]!.delegations![0]!.helpers.push({
    taskId: randomUUID(), profileId: s.persona.id, persona: s.personaName, task: "earlier",
    status: "failed", error: "tmux session agetor-0123456789ab ended unexpectedly",
  });
  await __forTest.persist(s.parentId, run);
  const helpers = await helperStatus(s.stepTaskId);
  if (!Array.isArray(helpers)) throw new Error(helpers.error);
  const text = composeHelperStatusText(helpers);
  expect(text).not.toContain("agetor-0123456789ab");
  expect(text).toContain('"error": "the helper failed to run"');
  // The record keeps the real line for the user.
  expect(helpers.some((h) => h.error?.includes("agetor-0123456789ab"))).toBe(true);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("helper results past the execution's byte budget are cut", async () => {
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

/** A waiting step whose helper's turn failed with its card blocked, none of
 *  which the runner has seen: its listener is left off. */
async function startStepWithUnseenBlockedHelper() {
  const { tasks, runs, db } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  const runId = tasks.get(s.helperTaskId)!.runId!;
  __forTest.setListenerEnabled(false);
  await cancelRun(runId);
  await waitFor(() => runs.get(runId)!.status !== "running");
  await settleBeat();
  db.run("UPDATE runs SET status = 'failed' WHERE id = ?", [runId]);
  tasks.update(s.helperTaskId, { column: "blocked" });
  return { ...s, helperRunId: runId };
}

/** Every account of the task's stack used up, with a retry an hour out. */
async function armAccountRetry(taskId: string) {
  const { tasks } = await import("./db.ts");
  tasks.setHarnessState(taskId, {
    stackId: "synthetic-stack",
    position: 0,
    count: 2,
    tried: [],
    pendingSwap: null,
    allExhausted: {
      at: Date.now(), attempts: 1, max: 3, nextAttemptAt: Date.now() + 3_600_000,
      earliestResetAtMs: null, reason: "quota",
    },
    lastMove: null,
  });
}

/** The same helper with the retry armed and seen by the runner. */
async function startStepWithHelperAwaitingAccountRetry() {
  const { __forTest } = await import("./pipeline-runner.ts");
  const s = await startStepWithUnseenBlockedHelper();
  await armAccountRetry(s.helperTaskId);
  __forTest.setListenerEnabled(true);
  await __forTest.handleRunStatus(s.helperTaskId, s.helperRunId, "failed");
  await settleBeat();
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");
  return s;
}

// The exhaustion path moves the card to `blocked` before it arms the retry. The
// seam raises the swap window without the start claim a real settlement holds
// too, so this pins the runner's check of the window.
test.skipIf(AGETOR_WINDOWS_SKIP)("a helper's blocked card seen before its account retry is armed leaves it working", async () => {
  const { __testing } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const { tasks } = await import("./db.ts");
  const s = await startStepWithUnseenBlockedHelper();
  const leaveSettlement = __testing.holdSendsForTest(s.helperTaskId, "swap-window");
  onTestFinished(async () => { await leaveSettlement(); });
  __forTest.setListenerEnabled(true);

  await __forTest.handleColumnChange(s.helperTaskId, "blocked", "harness-exhausted");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");

  await armAccountRetry(s.helperTaskId);
  await leaveSettlement();
  // Past the first recheck, which finds the armed retry.
  await new Promise((r) => setTimeout(r, 1_200));
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");
  expect(await resultMessages(s.stepTaskId)).toEqual([]);

  tasks.setHarnessState(s.helperTaskId, { ...tasks.get(s.helperTaskId)!.harnessState!, allExhausted: null });
  await waitForRunStatus(s.parentId, "done");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("failed");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("Stop on a helper that only has an account retry armed records it cancelled and the round delivers", async () => {
  const { cancelRun } = await import("./orchestrator.ts");
  const s = await startStepWithHelperAwaitingAccountRetry();
  expect(await cancelRun(s.helperRunId)).toBe(true);
  await waitForRunStatus(s.parentId, "done");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

// A claude background shell outliving the limited turn sends the Stop down
// `cancelRun`'s held-task branch, which cancels the retry too.
test.skipIf(AGETOR_WINDOWS_SKIP)("Stop on a helper with an armed account retry and a background agent still running records it cancelled", async () => {
  const { cancelRun } = await import("./orchestrator.ts");
  const { subagents, tasks } = await import("./db.ts");
  const s = await startStepWithHelperAwaitingAccountRetry();
  const subagentId = `agent-${randomUUID()}`;
  subagents.insertIfAbsent({
    id: subagentId,
    taskId: s.helperTaskId,
    runId: s.helperRunId,
    parentKind: "subagent",
    agentType: "general-purpose",
    description: "background shell",
    spawnDepth: 1,
    sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
    status: "running",
    startedAt: Date.now() - 1_000,
    endedAt: null,
  });
  expect(subagents.hasRunning(s.helperTaskId)).toBe(true);

  expect(await cancelRun(s.helperRunId)).toBe(true);
  await waitForRunStatus(s.parentId, "done");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
  expect(subagents.hasRunning(s.helperTaskId)).toBe(false);
  expect(tasks.get(s.helperTaskId)!.harnessState!.allExhausted).toBeNull();
}, 60_000);

// A Stop while the retry itself is firing is consumed by the retry, which drops
// the countdown without ever minting a run to settle `cancelled`.
for (const phase of ["retry-after-warm", "retry-before-commit"] as const) {
  test.skipIf(AGETOR_WINDOWS_SKIP)(`Stop on a helper whose account retry is firing (${phase}) records it cancelled`, async () => {
    const { cancelRun, __setHarnessSwapSettleHookForTest } = await import("./orchestrator.ts");
    const { db, runs, tasks, harnesses } = await import("./db.ts");
    const stacks = await import("./harness-stacks.ts");
    const failover = await import("./harness-failover.ts");
    const s = await startStepWithHelperAwaitingAccountRetry();
    // Two accounts of its own, each with a throwaway home: the retry moves
    // account config around, and must never reach a real one.
    const members = ["a", "b"].map((m) => `retry-${m}-${randomUUID().slice(0, 8)}`) as [string, string];
    for (const id of members) {
      const home = mkdtempSync(path.join(DATA_DIR, "home-"));
      writeFileSync(path.join(home, ".credentials.json"), "{}");
      harnesses.insert({ id, kind: "claude-code", label: id, home, env: {} } as never);
    }
    const stack = await stacks.harnessStacks.create({ label: members[0], kind: "claude-code", members });
    // The first account is still cooling, so the retry has to move.
    await stacks.harnessStacks.setLimitState(members[0], {
      reason: "quota", resetAtMs: Date.now() + 600_000, message: "usage limit", source: "claude-pane",
    });
    tasks.update(s.helperTaskId, { agent: members[0] });
    // No session to move: there is no transcript behind the fake run's id.
    db.run("UPDATE runs SET agent = ?, claude_session_id = NULL WHERE id = ?", [members[0], s.helperRunId]);
    const at = Date.now();
    const state = tasks.get(s.helperTaskId)!.harnessState!;
    tasks.setHarnessState(s.helperTaskId, {
      ...state, stackId: stack.id, allExhausted: { ...state.allExhausted!, nextAttemptAt: at },
    });
    let stopped = null as boolean | null;
    const previous = __setHarnessSwapSettleHookForTest(async (taskId, _runId, reached) => {
      if (taskId !== s.helperTaskId || reached !== phase) return;
      __setHarnessSwapSettleHookForTest(null);
      stopped = await cancelRun(s.helperRunId);
    });
    onTestFinished(async () => {
      __setHarnessSwapSettleHookForTest(previous);
      failover.cancelAutoRetry(s.helperTaskId);
      await stacks.harnessStacks.clearLimitState(members[0]);
      await stacks.harnessStacks.delete(stack.id);
    });

    failover.armAutoRetry(s.helperTaskId, at);
    await waitFor(() => stopped !== null);
    expect(stopped).toBe(true);
    await waitForRunStatus(s.parentId, "done");
    expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
    expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
    // Nothing ran on the stopped retry's behalf.
    expect(runs.listForTask(s.helperTaskId)).toHaveLength(1);
  }, 60_000);
}

// The cap and a cancel from the card emit no run event.
test.skipIf(AGETOR_WINDOWS_SKIP)("a helper whose account retry is dropped without an event is still settled", async () => {
  const { tasks } = await import("./db.ts");
  const s = await startStepWithHelperAwaitingAccountRetry();
  tasks.setHarnessState(s.helperTaskId, { ...tasks.get(s.helperTaskId)!.harnessState!, allExhausted: null });
  await waitForRunStatus(s.parentId, "done");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("failed");
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("Retry of a step blocked only because its results could not be sent sends them again", async () => {
  const { __forTest, retryPipelineStep } = await import("./pipeline-runner.ts");
  __forTest.setBusyRecheckDelaysMs([10, 10]);
  __forTest.setResultsSend(async () => ({ delivered: false, reason: "synthetic refusal" }));
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await waitForRunStatus(s.parentId, "blocked");
  const promptsSent = () => userMessagesSync(s.stepTaskId).filter((m) => !m.includes("Helper results for step")).length;
  const promptsBefore = promptsSent();

  __forTest.setResultsSend(null);
  const retried = await retryPipelineStep(s.parentId, { taskId: s.stepTaskId });
  expect("error" in retried ? retried.error : null).toBeNull();
  await waitForRunStatus(s.parentId, "done");
  await settleBeat();
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
  // The step was not run again: no new turn carries its prompt, and its round
  // was delivered, not dropped.
  expect(promptsSent()).toBe(promptsBefore);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("Retry sends a finished round's results while another round of the step still works", async () => {
  const { __forTest, retryPipelineStep } = await import("./pipeline-runner.ts");
  const { tasks } = await import("./db.ts");
  __forTest.setBusyRecheckDelaysMs([10, 10]);
  __forTest.setResultsSend(async () => ({ delivered: false, reason: "synthetic refusal" }));
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await waitForRunStatus(s.parentId, "blocked");
  const run = tasks.get(s.parentId)!.pipelineRun!;
  run.history[0]!.delegations!.push({
    seq: 2, requestedAt: Date.now(), source: "mcp", nonce: "abcd1234", rejected: [], deliveredAt: null,
    helpers: [{ taskId: randomUUID(), profileId: s.persona.id, persona: s.personaName, task: "slow", status: "running" }],
  });
  await __forTest.persist(s.parentId, run);
  const promptsSent = () => userMessagesSync(s.stepTaskId).filter((m) => !m.includes("Helper results for step")).length;
  const promptsBefore = promptsSent();

  __forTest.setResultsSend(null);
  const retried = await retryPipelineStep(s.parentId, { taskId: s.stepTaskId });
  expect("error" in retried ? retried.error : null).toBeNull();
  await waitFor(() => roundsSync(s.parentId, s.stepTaskId)[0]!.deliveredAt);
  await settleBeat();
  expect(await resultMessages(s.stepTaskId)).toHaveLength(1);
  // The step was not run again.
  expect(promptsSent()).toBe(promptsBefore);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("the results claim is held until a turn with nothing to work for is cancelled", async () => {
  const { sendInput } = await import("./orchestrator.ts");
  const { __forTest, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const { tasks, runs } = await import("./db.ts");
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  __forTest.setResultsSend(async (runId, line, opts) => {
    reached.resolve();
    await gate.promise;
    // A turn that stays live, so there is something to cancel.
    return sendInput(runId, `${line}\n${HANG}`, opts);
  });
  const s = await startStep({ instructions: (p) => `Do A. ${delegate(p, `Check it ${HANDOFF}`)}` });
  await reached.promise;
  let seen: { status: string; stopped: boolean } | null = null;
  __forTest.setBeforeStaleCancel(async () => {
    // The turn's `running` card event, handled before the cancel lands: it
    // must not read as the user resuming the stopped step.
    await __forTest.handleColumnChange(s.stepTaskId, "running", undefined);
    const run = tasks.get(s.parentId)!.pipelineRun!;
    seen = { status: run.status, stopped: run.stopRequestedAt != null };
  });
  const stopped = await cancelPipelineRun(s.parentId);
  if ("error" in stopped) throw new Error(stopped.error);
  gate.resolve();
  await waitFor(() => seen);
  expect(seen!).toEqual({ status: "cancelled", stopped: true });
  await waitFor(() => runs.listForTask(s.stepTaskId).every((r) => r.status !== "running"));
  await settleBeat();
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("cancelled");
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a Retry that cannot start the step leaves its helpers working", async () => {
  const { runs, tasks } = await import("./db.ts");
  const { retryPipelineStep, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  await endStepRun(s, "failed");
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("blocked");
  const agent = tasks.get(s.stepTaskId)!.agent;
  tasks.update(s.stepTaskId, { agent: "synthetic-missing-harness" });

  await retryPipelineStep(s.parentId, { taskId: s.stepTaskId });
  await settleBeat();
  expect(runs.listForTask(s.helperTaskId).some((r) => r.status === "running")).toBe(true);
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("running");
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.deliveredAt).toBeNull();

  tasks.update(s.stepTaskId, { agent });
  await cancelPipelineRun(s.parentId);
}, 60_000);

// A paused helper has no live run: only its round says there is work to stop.
test.skipIf(AGETOR_WINDOWS_SKIP)("Stop reaches a paused helper that a failed step left behind", async () => {
  const { tasks } = await import("./db.ts");
  const { cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startStepWithHelperAwaitingAccountRetry();
  await endStepRun(s, "failed");
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("blocked");

  const stopped = await cancelPipelineRun(s.parentId);
  expect("error" in stopped ? stopped.error : null).toBeNull();
  await settleBeat();
  expect((await rounds(s.parentId, s.stepTaskId))[0]!.helpers[0]!.status).toBe("cancelled");
  expect(tasks.get(s.helperTaskId)!.harnessState!.allExhausted).toBeNull();
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a handoff while a helper still works stops the helper, closes its round undelivered and advances the step", async () => {
  const { runs } = await import("./db.ts");
  const { requestDelegation } = await import("./pipeline-runner.ts");
  const s = await startStep({ instructions: () => `Do A. ${HANG}` });
  await waitFor(() => runs.listForTask(s.stepTaskId).some((r) => r.status === "running"));
  const asked = await requestDelegation(s.stepTaskId, [{ persona: s.personaName, task: `slow ${HANG}` }], "mcp");
  if (!asked.ok) throw new Error(asked.error);
  const helperRun = await waitFor(() => runs.listForTask(asked.accepted[0]!.helperId).find((r) => r.status === "running"));

  await endTurnAsSucceeded(
    s.stepTaskId,
    '<handoff>\n{"schemaVersion":1,"summary":"finished without it","status":"done"}\n</handoff>',
  );
  const done = await waitForRunStatus(s.parentId, "done");
  expect(done.pipelineRun!.history[0]!.outcome).toBe("succeeded");
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers[0]).toMatchObject({ status: "cancelled", error: "the step handed off" });
  expect(round!.deliveredAt).not.toBeNull();
  await waitFor(() => runs.get(helperRun.id)!.status !== "running");
  expect(runs.events(helperRun.id).map((e) => e.data)).toContain("helper stopped: the step handed off");
  expect(await resultMessages(s.stepTaskId)).toEqual([]);
}, 60_000);

// --- The `<delegate>` parse cache --------------------------------------------

const blockAsking = (persona: string, task: string) =>
  `<delegate>\n${JSON.stringify({ requests: [{ persona, task }] })}\n</delegate>`;

/** A step whose one turn ended on `text`, with no handoff and no block, and
 *  whose execution was already reminded once: a settle that finds no
 *  `<delegate>` block just blocks it, and nothing else runs on its behalf.
 *  The runner has not heard the turn end: its listener is left off. */
async function startRemindedStepWithEndedTurn(text: string) {
  const { tasks, runs, db } = await import("./db.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { __forTest } = await import("./pipeline-runner.ts");
  const s = await startStep({ instructions: () => `Do A. ${HANG}` });
  const runId = (await waitFor(() => runs.listForTask(s.stepTaskId).find((r) => r.status === "running"))).id;
  await settleBeat();
  const run = tasks.get(s.parentId)!.pipelineRun!;
  run.history[0]!.reminder = {
    at: Date.now(), reason: "handoff-missing", runId: null, detail: "no <handoff> block was found", delivered: true,
  };
  await __forTest.persist(s.parentId, run);
  __forTest.setListenerEnabled(false);
  await cancelRun(runId);
  await waitFor(() => runs.get(runId)!.status !== "running");
  await settleBeat();
  // A line id like a driver's own, so it can be filled in place as an ACP
  // driver does while a turn runs.
  const lineUuid = randomUUID();
  runs.appendEvent(runId, "assistant", text, lineUuid);
  db.run("UPDATE runs SET status = 'succeeded' WHERE id = ?", [runId]);
  __forTest.setListenerEnabled(true);
  return { ...s, runId, lineUuid };
}

/** Hand the step's turn to the runner again, as a second `run-status` or
 *  `review` event of the same turn would. */
async function settleAgain(s: { stepTaskId: string; runId: string }) {
  const { __forTest } = await import("./pipeline-runner.ts");
  await __forTest.handleRunStatus(s.stepTaskId, s.runId, "succeeded");
}

const blockedMessages = (parentId: string) =>
  (syncDb.tasks.get(parentId)?.pipelineRun?.blocked ?? []).map((b) => b.message);

test.skipIf(AGETOR_WINDOWS_SKIP)("a finished turn is read once for its <delegate> block across settles, and read again once a later line lands", async () => {
  const { runs } = await import("./db.ts");
  const { cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startRemindedStepWithEndedTurn("Looked around, nothing to hand out.");
  await settleAgain(s);
  expect(blockedMessages(s.parentId)).toEqual([
    `still no valid handoff after one reminder — step "A" finished but never emitted a <handoff> block`,
  ]);

  // Its line rewritten in place (the run's newest event id unchanged): a
  // second settle answers from what the first one read.
  runs.replaceMainEventDataByLineUuid(s.runId, s.lineUuid, blockAsking(s.personaName, `rewritten ${HANG}`));
  await settleAgain(s);
  expect(await rounds(s.parentId, s.stepTaskId)).toEqual([]);
  expect(await helpersOf(s.parentId)).toEqual([]);
  expect(blockedMessages(s.parentId)).toHaveLength(1);

  // A line that lands after the turn was read: its block opens the round.
  runs.appendEvent(s.runId, "assistant", blockAsking(s.personaName, `late ${HANG}`));
  await settleAgain(s);
  const [round, ...more] = await rounds(s.parentId, s.stepTaskId);
  expect(more).toEqual([]);
  expect(round!.source).toBe("block");
  expect(round!.helpers.map((h) => h.task)).toEqual([`late ${HANG}`]);
  expect(blockedMessages(s.parentId)).toEqual([]);
  await cancelPipelineRun(s.parentId);
}, 60_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("a turn whose row still reads running is read afresh on every settle, so a block filled in later is taken up", async () => {
  const { runs, db } = await import("./db.ts");
  const { cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startRemindedStepWithEndedTurn("Working on it.");
  // The row still says running with nothing live behind it (boot reconcile
  // would orphan it); the settle goes ahead, since nothing is live.
  db.run("UPDATE runs SET status = 'running', ended_at = NULL WHERE id = ?", [s.runId]);
  await settleAgain(s);
  expect(blockedMessages(s.parentId)).toHaveLength(1);
  expect(await rounds(s.parentId, s.stepTaskId)).toEqual([]);

  // Filled in place, as an ACP driver grows a line: no new event id.
  runs.replaceMainEventDataByLineUuid(s.runId, s.lineUuid, blockAsking(s.personaName, `filled ${HANG}`));
  await settleAgain(s);
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers.map((h) => h.task)).toEqual([`filled ${HANG}`]);
  expect(blockedMessages(s.parentId)).toEqual([]);

  db.run("UPDATE runs SET status = 'succeeded', ended_at = ? WHERE id = ?", [Date.now(), s.runId]);
  await cancelPipelineRun(s.parentId);
}, 60_000);

// --- A run-level Retry beside a results send ---------------------------------

/** A fans out to B and C. B delegates to one persona whose helper hands off at
 *  once; C works until it is stopped. */
async function startFanOutWithDelegatingBranch() {
  const { tasks, pipelines } = await import("./db.ts");
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { newStep } = await import("../shared/pipeline.ts");
  const main = await makeProfile(`main-${randomUUID()}`);
  const personaName = `Reviewer-${randomUUID().slice(0, 8)}`;
  const persona = await makeProfile(personaName);
  const a = newStep({ name: "A", agentProfileId: main.id, transition: "all", instructions: `Do A. ${HANDOFF}` });
  const b = newStep({ name: "B", agentProfileId: main.id, instructions: `Do B. ${delegate(personaName, `Check it ${HANDOFF}`)}` });
  const c = newStep({ name: "C", agentProfileId: main.id, instructions: `Do C. ${HANG}` });
  b.subagents = { profileIds: [persona.id], cap: null };
  const pipeline = pipelines.insert({
    name: `delegation-fan-out-${randomUUID()}`,
    graph: {
      steps: [a, b, c],
      edges: [b, c].map((to) => ({ id: `e-${to.id}`, from: a.id, to: to.id, label: "" })),
      startStepId: a.id,
    },
    maxSteps: 25,
  });
  const created = await createTask({
    title: "delegation fan-out run",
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
  const taskOf = async (stepId: string) =>
    (await waitFor(() => tasks.stepsForParent(parentId).find((t) => t.pipelineStepId === stepId))).id;
  return { parentId, bTaskId: await taskOf(b.id), cTaskId: await taskOf(c.id) };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a run-level Retry restarts the other stopped step and leaves alone the one whose results are on their way", async () => {
  const { sendInput, isAnyRunOfTaskLive } = await import("./orchestrator.ts");
  const { __forTest, cancelPipelineRun, retryPipelineStep } = await import("./pipeline-runner.ts");
  const { tasks, runs } = await import("./db.ts");
  const gate = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  __forTest.setResultsSend(async (runId, line, opts) => {
    reached.resolve();
    await gate.promise;
    return sendInput(runId, line, opts);
  });
  onTestFinished(() => gate.resolve());
  const s = await startFanOutWithDelegatingBranch();
  await reached.promise;
  await waitFor(() => runs.listForTask(s.cTaskId).some((r) => r.status === "running"));
  const stopped = await cancelPipelineRun(s.parentId);
  if ("error" in stopped) throw new Error(stopped.error);
  await waitFor(() => runs.listForTask(s.cTaskId).every((r) => r.status !== "running"));
  // C is retryable once its turn has let go and its stop is on record; until
  // then B, whose results are on their way, is the only target.
  await waitFor(() => {
    const run = tasks.get(s.parentId)!.pipelineRun!;
    return run.status === "cancelled"
      && run.history.some((h) => h.taskId === s.cTaskId && h.outcome === "cancelled");
  });
  for (const deadline = Date.now() + 10_000; await isAnyRunOfTaskLive(s.cTaskId);) {
    if (Date.now() > deadline) throw new Error("C's stopped turn never let go");
    await new Promise((r) => setTimeout(r, 15));
  }
  expect(runs.listForTask(s.bTaskId)).toHaveLength(1);

  const retried = await retryPipelineStep(s.parentId);
  expect("error" in retried ? retried.error : null).toBeNull();
  await waitFor(() => runs.listForTask(s.cTaskId).some((r) => r.status === "running"));
  expect(runs.listForTask(s.cTaskId)).toHaveLength(2);
  // B is not run again: its one turn is still the delegating one, and it is
  // left blocked for a later Retry.
  expect(runs.listForTask(s.bTaskId)).toHaveLength(1);
  expect(tasks.get(s.parentId)!.pipelineRun!.blocked.map((b) => b.taskId)).toEqual([s.bTaskId]);

  gate.resolve();
  // The round was closed by the Stop: the turn the send started is cancelled.
  await waitFor(() => runs.listForTask(s.bTaskId).length === 2
    && runs.listForTask(s.bTaskId).every((r) => r.status !== "running"));
  await cancelPipelineRun(s.parentId);
}, 60_000);

// A crash before a helper's first run started leaves a round entry with no run
// to read.
test.skipIf(AGETOR_WINDOWS_SKIP)("reconcile fails a helper that never got a run as interrupted, and the round still delivers", async () => {
  const { __forTest, reconcilePipelineRuns } = await import("./pipeline-runner.ts");
  const { cancelRun } = await import("./orchestrator.ts");
  const { tasks, runs } = await import("./db.ts");
  const s = await startWaitingStep();
  const run = tasks.get(s.parentId)!.pipelineRun!;
  const neverRan = randomUUID();
  run.history[0]!.delegations![0]!.helpers.push({
    taskId: neverRan, profileId: s.persona.id, persona: s.personaName, task: "second look", status: "running",
  });
  await __forTest.persist(s.parentId, run);
  __forTest.setListenerEnabled(false);
  const helperRunId = tasks.get(s.helperTaskId)!.runId!;
  await cancelRun(helperRunId);
  await waitFor(() => runs.get(helperRunId)!.status !== "running");
  await settleBeat();
  __forTest.setListenerEnabled(true);

  expect(await reconcilePipelineRuns()).toBeGreaterThan(0);
  const [round] = await rounds(s.parentId, s.stepTaskId);
  expect(round!.helpers.find((h) => h.taskId === neverRan)).toMatchObject({ status: "failed", error: "interrupted" });
  expect(round!.helpers.find((h) => h.taskId === s.helperTaskId)!.status).toBe("cancelled");
  await waitForRunStatus(s.parentId, "done");
  const messages = await resultMessages(s.stepTaskId);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(`"error": "interrupted"`);
}, 60_000);

// Stop goes by the helper rows, not only the rounds: a helper still working
// that no round names (its record lost) is stopped with the run.
test.skipIf(AGETOR_WINDOWS_SKIP)("Stop of a failed step reaches a working helper that no round names", async () => {
  const { tasks, runs } = await import("./db.ts");
  const { __forTest, cancelPipelineRun } = await import("./pipeline-runner.ts");
  const s = await startWaitingStep();
  await endStepRun(s, "failed");
  expect(tasks.get(s.parentId)!.pipelineRun!.status).toBe("blocked");
  const run = tasks.get(s.parentId)!.pipelineRun!;
  run.history[0]!.delegations = [];
  await __forTest.persist(s.parentId, run);
  const helperRun = runs.listForTask(s.helperTaskId).find((r) => r.status === "running")!;
  expect(helperRun).toBeDefined();

  const stopped = await cancelPipelineRun(s.parentId);
  expect("error" in stopped ? stopped.error : null).toBeNull();
  await waitFor(() => runs.get(helperRun.id)!.status !== "running");
  expect(runs.events(helperRun.id).map((e) => e.data)).toContain("helper stopped: the pipeline run was stopped");
}, 60_000);
