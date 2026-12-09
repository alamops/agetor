// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db.ts captures AGETOR_DATA_DIR at first import.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-gemini-orch-"));
// Drive gemini through the in-process fake (no tmux, no real CLI). Unlike
// codex's fake (which discovers a synthetic thread id later, from a
// simulated `thread.started`), gemini's real spawn calls onSessionId
// synchronously — the fake preserves that contract with a predictable value
// so we can exercise the orchestrator's gemini session bookkeeping +
// multi-turn routing deterministically. See agents.ts's spawnAgent.
process.env.AGETOR_GEMINI_DRIVER = "fake";
// Availability probe (`checkHarness`) still runs in startTask; point the
// gemini bin at /bin/echo so `--version` succeeds on CI hosts without gemini.
process.env.AGETOR_GEMINI_BIN = "/bin/echo";

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  await import("./db.ts");
});

async function settle(ms = 80) {
  await new Promise((r) => setTimeout(r, ms));
}

test.skipIf(AGETOR_WINDOWS_SKIP)("startTask (gemini) runs on an agent host (no terminal session), saves the first prompt and persists the self-issued uuid as gemini_session_id", async () => {
  const { createTask, startTask } = await import("./orchestrator.ts");
  const { runs, harnesses } = await import("./db.ts");
  const { listAllForTask } = await import("./queued-inputs.ts");
  harnesses.setEnabled("gemini", true);

  const created = await createTask({
    title: "gemini run",
    prompt: "do a thing",
    agent: "gemini",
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
  // The fake delivers a synthetic session id via onSessionId → geminiSessionId.
  expect(list[0]?.geminiSessionId).toBe(`fake-gemini-session-${taskId}`);
  expect(list[0]?.claudeSessionId).toBeNull();
  expect(list[0]?.codexSessionId).toBeNull();
  // The fake resolves done(0) → succeeded → review column.
  expect(list[0]?.status).toBe("succeeded");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput (gemini, idle) spawns a NEW run row that resumes the same session", async () => {
  const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
  const { runs, harnesses } = await import("./db.ts");
  harnesses.setEnabled("gemini", true);

  const created = await createTask({
    title: "gemini multiturn",
    prompt: "turn one",
    agent: "gemini",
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
  // One row per turn — the follow-up is its own run, not folded into the first
  // (gemini is one-shot per turn, same as codex).
  expect(list.length).toBe(2);
  const newRunId = res.delivered ? res.runId : "";
  expect(newRunId).not.toBe(firstRunId);
  // The resumed turn carries the same self-issued session id forward.
  const newRun = list.find((r) => r.id === newRunId);
  expect(newRun?.geminiSessionId).toBe(`fake-gemini-session-${taskId}`);
  // The follow-up was saved before its run started (P20) and delivered once the host launched the agent.
  const { listAllForTask } = await import("./queued-inputs.ts");
  const turns = (await listAllForTask(taskId)).filter((m) => m.source === "turn");
  expect(turns.map((m) => [m.raw, m.state, m.deliveredRunId])).toEqual([["turn two", "delivered", newRunId || null]]);
  expect(newRun?.tmuxSession).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("sendInput (gemini, busy) queues the follow-up; it spawns after the active turn resolves", async () => {
  // Exploit the fake's ~20ms resolve window: a follow-up sent in the same
  // tick as start lands while the first turn is still active, so it must
  // queue (no new row yet) and then drain into a second run once the first
  // resolves.
  const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
  const { runs, harnesses } = await import("./db.ts");
  harnesses.setEnabled("gemini", true);

  const created = await createTask({
    title: "gemini queue",
    prompt: "turn one",
    agent: "gemini",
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
  await settle(200);
  expect(runs.listForTask(taskId).length).toBe(2);
});
