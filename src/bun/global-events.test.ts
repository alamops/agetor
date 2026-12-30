// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-global-events-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
// bun test runs every file in one process: put back what this file overrides.
const ENV_KEYS = ["AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_ARGS"] as const;
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
// Same fake-claude harness orchestrator.test.ts uses — keeps the test
// hermetic (no real CLI).
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_CLAUDE_ARGS = "";

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  const { __testing } = await import("./interactions.ts");
  __testing.reset();
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED_ENV[k];
  }
});

import type { GlobalEvent, RunEvent } from "../shared/types.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("startTask emits column → running and run-status → succeeded", async () => {
  const { createTask, startTask, subscribeGlobal } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");

  const created = await createTask({
    title: "global-events: success",
    prompt: "hello",
    agent: "claude-code",
    workdir: process.cwd(),
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);

  const events: GlobalEvent[] = [];
  const unsub = subscribeGlobal((e) => {
    if (e.kind !== "update" && e.kind !== "crew" && e.kind !== "connections" && e.kind !== "tasks-changed" && e.taskId === created.task.id) events.push(e);
  });

  const res = await startTask(created.task.id);
  expect("runId" in res).toBe(true);

  await new Promise((r) => setTimeout(r, 250));
  await (await import("./orchestrator.ts")).__globalEventsSettledForTest();
  unsub();

  // Expect at least: column → running (prev backlog) AND run-status terminal.
  const colRunning = events.find(
    (e) => e.kind === "column" && e.column === "running",
  );
  expect(colRunning).toBeDefined();
  if (colRunning?.kind === "column") {
    expect(colRunning.prev).toBe("backlog");
  }

  const terminal = events.find((e) => e.kind === "run-status");
  expect(terminal).toBeDefined();
  if (terminal?.kind === "run-status") {
    // Fake driver exits cleanly → succeeded.
    expect(terminal.status).toBe("succeeded");
    expect(terminal.taskId).toBe(created.task.id);
  }

  // A column → review transition should also have been emitted with prev=running.
  const colReview = events.find(
    (e) => e.kind === "column" && e.column === "review",
  );
  expect(colReview).toBeDefined();
  if (colReview?.kind === "column") {
    expect(colReview.prev).toBe("running");
  }

  // Cleanup — per the project's test-cleanup convention. Avoids leaking
  // rows into reconcile / list tests that run later in the same process.
  tasks.delete(created.task.id);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("registering and resolving an interaction emits global interaction events", async () => {
  // Importing the orchestrator installs the interactions broadcaster bridges
  // (setBroadcaster / setResolvedBroadcaster) that also fan interactions onto
  // the app-level global bus — the channel the notification hook listens on.
  // Deliberately NOT re-wired here: this asserts the wiring module load left
  // installed (interactions.test.ts restores any override it makes), and
  // interaction-broadcast-wiring.test.ts pins the same from a fresh process.
  const { subscribeGlobal } = await import("./orchestrator.ts");
  const { registerTmuxPrompt, cancelPendingForTask } = await import("./interactions.ts");

  const taskId = "int-evt-task";
  const runId = "int-evt-run";

  const events: GlobalEvent[] = [];
  const unsub = subscribeGlobal((e) => {
    if (e.kind === "interaction" && e.taskId === taskId) events.push(e);
  });

  const { id } = registerTmuxPrompt({
    taskId,
    runId,
    paneText: "Proceed?",
    choices: [{ key: "1", label: "Yes" }],
    fingerprint: "fp-int-evt",
  });

  cancelPendingForTask(taskId, "test");
  await (await import("./orchestrator.ts")).__globalEventsSettledForTest();
  unsub();

  const pending = events.find((e) => e.kind === "interaction" && e.state === "pending");
  expect(pending).toBeDefined();
  if (pending?.kind === "interaction") {
    expect(pending.interactionId).toBe(id);
    expect(pending.runId).toBe(runId);
  }

  const resolved = events.find((e) => e.kind === "interaction" && e.state === "resolved");
  expect(resolved).toBeDefined();
  if (resolved?.kind === "interaction") {
    expect(resolved.interactionId).toBe(id);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("retargeting a live Cursor ask republishes the card without a second pending alert", async () => {
  const { subscribe, subscribeGlobal } = await import("./orchestrator.ts");
  const { registerCursorAskQuestions, retargetLiveCursorAsksForRun, answerCursorAsk } = await import("./interactions.ts");

  const taskId = "cursor-retarget-broadcast";
  const runId = "cursor-retarget-broadcast-run";
  const globalEvents: GlobalEvent[] = [];
  const taskEvents: RunEvent[] = [];
  const unsubGlobal = subscribeGlobal((e) => {
    if (e.kind === "interaction" && e.taskId === taskId) globalEvents.push(e);
  });
  const unsub = subscribe((e) => {
    if (e.taskId === taskId && e.stream === "interaction") taskEvents.push(e);
  });

  const card = registerCursorAskQuestions({
    taskId,
    runId,
    toolCallId: "call-retarget-broadcast",
    delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  retargetLiveCursorAsksForRun(runId);
  answerCursorAsk(card.id, { outcome: "cancelled" });
  await (await import("./orchestrator.ts")).__globalEventsSettledForTest();
  unsub();
  unsubGlobal();

  const pending = globalEvents.filter((e) => e.kind === "interaction" && e.state === "pending");
  expect(pending).toHaveLength(1);
  expect(taskEvents).toHaveLength(2);
  const updated = JSON.parse(taskEvents[1]!.data) as { id: string; delivery?: string; followupCause?: string };
  expect(updated.id).toBe(card.id);
  expect(updated.delivery).toBe("restart-followup");
  expect(updated.followupCause).toBe("child-exit");
  const first = JSON.parse(taskEvents[0]!.data) as { delivery?: string; followupCause?: string };
  expect(first.delivery).toBe("live");
  expect(first.followupCause).toBeUndefined();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("reconcileOrphans emits run-status → orphaned + column → ready", async () => {
  const { createTask, subscribeGlobal, reconcileOrphans } = await import("./orchestrator.ts");
  const { tasks, runs, db } = await import("./db.ts");

  const created = await createTask({
    title: "global-events: orphan",
    prompt: "fake",
    agent: "claude-code",
    workdir: process.cwd(),
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  // Simulate the "agetor crashed mid-run" state: a stale running run + the
  // task pinned in column=running. reconcileOrphans is what fixes this on
  // next boot.
  const runId = "orphan-" + taskId.slice(0, 6);
  runs.insert({
    id: runId,
    taskId,
    agent: "claude-code",
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    tmuxSession: null,
    claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
  });
  db.run(`UPDATE tasks SET "column" = 'running', run_id = ? WHERE id = ?`, [runId, taskId]);

  const events: GlobalEvent[] = [];
  const unsub = subscribeGlobal((e) => {
    if (e.kind !== "update" && e.kind !== "crew" && e.kind !== "connections" && e.kind !== "tasks-changed" && e.taskId === taskId) events.push(e);
  });

  // reconcileOrphans is async: boot awaits it, and it now awaits the OpenCode
  // session probes before it flips the stale runs, so an unawaited call has
  // emitted nothing yet when the next line runs.
  await reconcileOrphans();
  await (await import("./orchestrator.ts")).__globalEventsSettledForTest();
  unsub();

  const orphan = events.find(
    (e) => e.kind === "run-status" && e.status === "orphaned",
  );
  expect(orphan).toBeDefined();
  const ready = events.find(
    (e) => e.kind === "column" && e.column === "ready",
  );
  expect(ready).toBeDefined();
  if (ready?.kind === "column") expect(ready.prev).toBe("running");

  tasks.delete(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a step task's event is stamped with its pipeline parent's id and title", async () => {
  const { createTask, publishGlobalEvent, subscribeGlobal } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const { randomUUID } = await import("node:crypto");

  const parent = await createTask({
    title: "global-events: pipeline parent",
    prompt: "p",
    agent: "claude-code",
    workdir: process.cwd(),
    isolation: "none",
  });
  if ("error" in parent) throw new Error(parent.error);
  const stepId = randomUUID();
  tasks.insert({ ...parent.task, id: stepId, title: "pipeline · step", pipelineParentId: parent.task.id, pipelineStepId: "s1" });

  const events: GlobalEvent[] = [];
  const unsub = subscribeGlobal((e) => {
    if (e.kind === "files-sent" && e.taskId === stepId) events.push(e);
  });
  publishGlobalEvent({ kind: "files-sent", taskId: stepId, runId: "r1", count: 1, caption: null, proactive: false, ts: Date.now() });
  // An emitter that stamped the id itself (interactions.ts does) still gets the title.
  publishGlobalEvent({
    kind: "files-sent",
    taskId: stepId,
    runId: "r2",
    count: 1,
    caption: null,
    proactive: false,
    ts: Date.now(),
    pipelineParentId: parent.task.id,
  });
  await (await import("./orchestrator.ts")).__globalEventsSettledForTest();
  unsub();

  expect(events.length).toBe(2);
  for (const e of events) {
    if (e.kind !== "files-sent") throw new Error("unexpected kind");
    expect(e.pipelineParentId).toBe(parent.task.id);
    expect(e.pipelineParentTitle).toBe("global-events: pipeline parent");
  }

  tasks.delete(stepId);
  tasks.delete(parent.task.id);
});
