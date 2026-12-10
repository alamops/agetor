// POSIX-only test suite (shell stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { GlobalEvent } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

/*
 * RC1 (docs/plans/handoff-identification-fix.md §3.1): the subagent watcher
 * scans the session JSONL independently of the session tailer, so it can
 * settle the last background subagent of a HELD task — and reach the
 * orchestrator's release hook `maybeReleaseHeldTask` — before the tailer has
 * dispatched the very `<task-notification>` line that starts Claude's
 * auto-continuation. `maybeReleaseHeldTask` now drains the session's JSONL
 * first, so a line that is already on disk adopts the continuation (task.runId
 * -> a running continuation run) and the release bails: no `review` flicker,
 * and nothing settles the pre-continuation run.
 *
 * Drives the REAL orchestrator and the REAL subagent settle path
 * (`settleSubagentById`). The positive case (a notification line on disk
 * adopts the continuation) is pinned on an agent host in claude-sdk-driver.test.ts.
 */

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-release-drain-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const ENV_OVERRIDES: Record<string, string> = {
  AGETOR_CLAUDE_DRIVER: "fake",
  AGETOR_CLAUDE_BIN: "/bin/echo",
  AGETOR_TMUX_BIN: "/bin/echo",
  AGETOR_CLAUDE_ARGS: "",
};
const savedEnv: Record<string, string | undefined> = {};

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV_OVERRIDES)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  // Force orchestrator.ts's module-init wiring (settle hook, continuation
  // factory) before any test settles a subagent.
  await import("./orchestrator.ts");
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  for (const k of Object.keys(ENV_OVERRIDES)) {
    const prev = savedEnv[k];
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
  rmTestDataDir(DATA_DIR);
});

const createdTaskIds: string[] = [];
if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  const { db } = await import("./db.ts");
  for (const id of createdTaskIds.splice(0)) {
    db.run(`DELETE FROM tasks WHERE id = ?`, [id]);
  }
});

interface HeldFixture {
  taskId: string;
  /** The pre-continuation run, `succeeded`, whose settle held the task. */
  runId: string;
  subagentId: string;
}

/**
 * A claude task parked in `running` by the #92 hold: its terminal run R
 * succeeded, one background subagent is still `running`, and 
 */
async function heldTask(): Promise<HeldFixture> {
  const { createTask } = await import("./orchestrator.ts");
  const { runs, tasks, subagents } = await import("./db.ts");
  const created = await createTask({
    title: "release-drain",
    prompt: "hello",
    agent: "claude-code",
    workdir: process.cwd(),
    isolation: "none", // never materialize a worktree off the live repo in tests
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  createdTaskIds.push(taskId);

  const runId = randomUUID();
  const now = Date.now();
  runs.insert({
    id: runId,
    taskId,
    agent: "claude-code",
    status: "succeeded",
    startedAt: now - 5000,
    endedAt: now,
    exitCode: 0,
    tmuxSession: `agetor-test-${taskId}`,
    claudeSessionId: `sess-${randomUUID()}`,
    codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
  });
  tasks.update(taskId, { column: "running", runId });
  // The continuation factory adopts only for a task whose run registered in
  // this process, as the run this seeded row stands for did when it spawned.
  const { __noteRegisteredRunTaskForTest } = await import("./orchestrator.ts");
  __noteRegisteredRunTaskForTest(taskId, { agent: "claude-code", mode: null });

  const subagentId = `agent-${randomUUID()}`;
  subagents.insertIfAbsent({
    id: subagentId,
    taskId,
    runId,
    parentKind: "subagent",
    agentType: "general-purpose",
    description: "background review",
    spawnDepth: 1,
    sourcePath: `/tmp/${subagentId}.jsonl`,
    status: "running",
    startedAt: now - 4000,
    endedAt: null,
  });

  return { taskId, runId, subagentId };
}

/** Tear down what the release leaves behind: a continuation run, if one was adopted. */
async function cleanup(f: HeldFixture): Promise<void> {
  const { tasks } = await import("./db.ts");
  const current = tasks.get(f.taskId)?.runId;
  if (current && current !== f.runId) {
    const { cancelRun } = await import("./orchestrator.ts");
    await cancelRun(current);
  }
}

test.skipIf(AGETOR_WINDOWS_SKIP)("RC1 negative: with no notification line on disk the release still goes to review, exactly as before", async () => {
  const f = await heldTask();
  const { tasks, subagents } = await import("./db.ts");
  const { settleSubagentById } = await import("./claude-subagents.ts");
  const { subscribeGlobal } = await import("./orchestrator.ts");

  const events: GlobalEvent[] = [];
  const unsubscribe = subscribeGlobal((e) => {
    if ("taskId" in e && e.taskId === f.taskId) events.push(e);
  });
  try {
    expect(await settleSubagentById(f.subagentId, "completed", "receipt")).toBe(true);
    expect(subagents.hasRunning(f.taskId)).toBe(false);

    const task = tasks.get(f.taskId)!;
    expect(task.runId).toBe(f.runId);
    expect(task.column).toBe("review");
    expect(events.some((e) => e.kind === "column" && e.column === "review")).toBe(true);
  } finally {
    unsubscribe();
    await cleanup(f);
  }
});
