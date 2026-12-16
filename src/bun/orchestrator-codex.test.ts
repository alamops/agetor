// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db.ts captures AGETOR_DATA_DIR at first import.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-codex-orch-"));
// Drive codex through the in-process fake (no real CLI). The fake
// emits canned chunks and calls onSessionId with a synthetic thread id, so we
// can exercise the orchestrator's codex session bookkeeping + multi-turn
// routing deterministically.
process.env.AGETOR_CODEX_DRIVER = "fake";
// Availability probe (`checkHarness`) still runs in startTask; point the codex
// bin at /bin/echo so `--version` succeeds on CI hosts without codex.
process.env.AGETOR_CODEX_BIN = "/bin/echo";

// Only the rows this file adds are dropped at the end: a blanket delete hides what earlier files left, or exposes it, by order (N34).
let dropNewTasks: (() => void) | undefined;
beforeAll(async () => {
  dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks((await import("./db.ts")).db);
});

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  // These tests rely on the fake's default ~20ms resolve window; another file
  // in the same `bun test` process may have set a longer one.
  delete process.env.AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS;
  await import("./db.ts");
});

async function settle(ms = 80) {
  await new Promise((r) => setTimeout(r, ms));
}

test.skipIf(AGETOR_WINDOWS_SKIP)("startTask (codex) runs on an agent host (no terminal session), saves the first prompt and persists the thread id as codex_session_id", async () => {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { runs, harnesses } = await import("./db.ts");
  const { listAllForTask } = await import("./queued-inputs.ts");
  harnesses.setEnabled("codex", true);

  const created = await createTask({
    title: "codex run",
    prompt: "do a thing",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);

  await settle();
  const list = runs.listForTask(taskId);
  expect(list.length).toBe(1);
  // A run on an agent host names no terminal session; its first prompt was saved before the launch (P20), moved to
  // `sending` with the run, and delivered once the host launched the agent.
  expect(list[0]?.tmuxSession).toBeNull();
  const saved = (await listAllForTask(taskId)).filter((m) => m.source === "launch");
  expect(saved.map((m) => [m.raw, m.state, m.deliveredRunId])).toEqual([["do a thing", "delivered", list[0]?.id ?? null]]);
  // The fake delivers a synthetic thread id via onSessionId → codex_session_id.
  expect(list[0]?.codexSessionId).toBe(`fake-codex-thread-${taskId}`);
  expect(list[0]?.claudeSessionId).toBeNull();
  // The fake resolves done(0) → succeeded → review column.
  expect(list[0]?.status).toBe("succeeded");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput (codex, idle) spawns a NEW run row that resumes the same thread", async () => {
  const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
  const { runs, harnesses } = await import("./db.ts");
  harnesses.setEnabled("codex", true);

  const created = await createTask({
    title: "codex multiturn",
    prompt: "turn one",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await settle(); // let the first turn resolve (fake done at ~20ms)

  const firstRunId = "runId" in started ? started.runId : "";
  const res = await sendInput(firstRunId, "turn two");
  expect(res.delivered).toBe(true);
  await settle();

  const list = runs.listForTask(taskId);
  // One row per turn — the follow-up is its own run, not folded into the first.
  expect(list.length).toBe(2);
  const newRunId = res.delivered ? res.runId : "";
  expect(newRunId).not.toBe(firstRunId);
  // The resumed turn carries the same thread id forward.
  const newRun = list.find((r) => r.id === newRunId);
  expect(newRun?.codexSessionId).toBe(`fake-codex-thread-${taskId}`);
  // The follow-up was saved before its run started (P20) and delivered once the host launched the agent.
  const { listAllForTask } = await import("./queued-inputs.ts");
  const turns = (await listAllForTask(taskId)).filter((m) => m.source === "turn");
  expect(turns.map((m) => [m.raw, m.state, m.deliveredRunId])).toEqual([["turn two", "delivered", newRunId || null]]);
  expect(newRun?.tmuxSession).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput (codex, busy) queues the follow-up; it spawns after the active turn resolves", async () => {
  // The fake claude/codex API-error hook isn't used here — we exploit the
  // fake's ~20ms resolve window: a follow-up sent in the same tick as start
  // lands while the first turn is still active, so it must queue (no new row
  // yet) and then drain into a second run once the first resolves.
  // Hold the turn open (the fake's resolve-delay seam) so a loaded host can't
  // resolve it before the follow-up lands; removed again in the finally below.
  process.env.AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS = "300";
  try {
  const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
  const { runs, harnesses } = await import("./db.ts");
  harnesses.setEnabled("codex", true);

  const created = await createTask({
    title: "codex queue",
    prompt: "turn one",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
    taskType: "task",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  const firstRunId = "runId" in started ? started.runId : "";

  // Send immediately — the first turn's fake hasn't resolved yet, so this
  // folds into the queue and reports the still-active run id.
  const res = await sendInput(firstRunId, "queued turn");
  expect(res.delivered).toBe(true);
  if (res.delivered) expect(res.runId).toBe(firstRunId); // attached to active run

  // Right away there should still be just one run row (the queued turn hasn't
  // spawned yet).
  expect(runs.listForTask(taskId).length).toBe(1);

  // After both turns drain, there are exactly two run rows.
  const deadline = Date.now() + 5000;
  while (runs.listForTask(taskId).length < 2 && Date.now() < deadline) await settle(25);
  await settle(100);
  expect(runs.listForTask(taskId).length).toBe(2);
  } finally {
    delete process.env.AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS;
  }
});

// A `running` row left here is read by the files after this one (boot reconcile, the daemon's idle check).
afterAll(() => dropNewTasks?.());
