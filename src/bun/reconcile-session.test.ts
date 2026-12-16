import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "../shared/types.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-recon-"));
// Drive claude through the fake driver; we exercise reconcileTaskSession
// separately. For the kill-on-agent-change check we don't need a live
// session — the function no-ops gracefully.
process.env.AGETOR_CLAUDE_DRIVER = "fake";

function baseTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "t1",
    title: "t",
    prompt: "p",
    column: "ready",
    agent: "claude-code",
    workdir: "/tmp",
    isolation: "none",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: "auto",
    model: null,
    effort: null,
    speed: "off", maxMode: false, opencodeServer: "shared",
    references: [],    backlog: [], plans: [], draft: null,
    runId: null,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

test("reconcileTaskSession resets mode/model/effort when the harness kind changes", async () => {
  const { reconcileTaskSession } = await import("./orchestrator.ts");
  const { tasks, harnesses } = await import("./db.ts");

  // Seed an alias for codex so the cross-kind transition has a concrete
  // target. Built-in claude-code is already seeded by migration.
  harnesses.insert({ id: "codex-alias", kind: "codex", label: "Codex alias" });

  const before = baseTask({
    id: "cross-kind-task",
    agent: "claude-code",
    mode: "acceptEdits", // valid for claude, invalid for codex
    model: "opus-4.7",
    effort: "max",
  });
  // Persist the row so reconcileTaskSession's tasks.update has something
  // to mutate.
  tasks.insert(before);

  const after: Task = { ...before, agent: "codex-alias" };
  await reconcileTaskSession(before.id, before, after);

  const updated = tasks.get(before.id)!;
  // Reset mode → codex's first option (auto), and model/effort cleared.
  expect(updated.mode).toBe("auto");
  expect(updated.model).toBeNull();
  expect(updated.effort).toBeNull();
});

test("reconcileTaskSession preserves mode/model/effort on same-kind alias swap", async () => {
  const { reconcileTaskSession } = await import("./orchestrator.ts");
  const { tasks, harnesses } = await import("./db.ts");

  harnesses.insert({ id: "claude-alt", kind: "claude-code", label: "Claude alt" });

  const before = baseTask({
    id: "same-kind-task",
    agent: "claude-code",
    mode: "acceptEdits",
    model: "opus-4.7",
    effort: "max",
  });
  tasks.insert(before);

  const after: Task = { ...before, agent: "claude-alt" };
  await reconcileTaskSession(before.id, before, after);

  const updated = tasks.get(before.id)!;
  // Same kind → ids stay valid → keep the picks.
  expect(updated.mode).toBe("acceptEdits");
  expect(updated.model).toBe("opus-4.7");
  expect(updated.effort).toBe("max");
});

test("reconcileTaskSession is a no-op when there's no live session", async () => {
  const { reconcileTaskSession } = await import("./orchestrator.ts");
  // Different mode/model/effort, but no session exists — function should
  // simply return without throwing.
  const before = baseTask({ mode: "auto", model: null, effort: null });
  const after = baseTask({ mode: "plan", model: "opus-4.7", effort: "high" });
  await expect(reconcileTaskSession("nonexistent-task", before, after)).resolves.toBeUndefined();
});

test("reconcileTaskSession drops the claude session when the agent flips", async () => {
  const { reconcileTaskSession } = await import("./orchestrator.ts");
  // Same no-session scenario — we just want to confirm the agent-change branch
  // exits cleanly (dropSession is best-effort and no-ops without a session).
  const before = baseTask({ agent: "claude-code" });
  const after = baseTask({ agent: "codex" });
  await expect(reconcileTaskSession("t1", before, after)).resolves.toBeUndefined();
});

test("reconcileTaskSession ignores codex tasks (no live session for codex)", async () => {
  const { reconcileTaskSession } = await import("./orchestrator.ts");
  const before = baseTask({ agent: "codex", mode: "auto" });
  const after = baseTask({ agent: "codex", mode: "ask" });
  await expect(reconcileTaskSession("t1", before, after)).resolves.toBeUndefined();
});

/** Find the matcher on agetor's own PreToolUse entry (identified by the
 *  hook command's filename suffix). User-installed entries with their own
 *  matchers may sit alongside ours after the merge — reading `[0]` would
 *  see whichever happens to be first. */
function readMatcher(cwd: string): string | undefined {
  const settings = JSON.parse(
    readFileSync(path.join(cwd, ".claude", "settings.local.json"), "utf-8"),
  ) as { hooks?: { PreToolUse?: Array<{ matcher?: string; hooks?: Array<{ command?: string }> }> } };
  const entries = settings.hooks?.PreToolUse ?? [];
  for (const e of entries) {
    const cmd = e.hooks?.[0]?.command ?? "";
    if (cmd.endsWith("agetor-approval-hook.sh")) return e.matcher;
  }
  return undefined;
}

// A mode change on a task reconciles through the agent host (see claude-sdk-driver-holds.test.ts), and no tool-approval hook
// is installed into the task's settings: the reconcile must leave no agetor matcher behind, whichever way the mode moves.
for (const [name, from, to] of [
  ["ask → auto", "ask", "auto"],
  ["auto → ask", "auto", "ask"],
  ["ask → bypass", "ask", "bypass"],
] as const) {
  test(`reconcileTaskSession on a mode change ${name} installs no agetor tool-approval hook`, async () => {
    const { reconcileTaskSession } = await import("./orchestrator.ts");
    const { tasks } = await import("./db.ts");
    const { mkdirSync } = await import("node:fs");

    const cwd = mkdtempSync(path.join(tmpdir(), "agetor-matcher-"));
    mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    writeFileSync(path.join(cwd, ".claude", "settings.local.json"), "{}");

    const id = `task-matcher-${from}-${to}`;
    const before = baseTask({ id, workdir: cwd, worktreePath: null, isolation: "none", taskType: "task", mode: from });
    tasks.insert(before);

    await reconcileTaskSession(id, before, { ...before, mode: to });

    expect(readMatcher(cwd)).toBeUndefined();
  });
}
