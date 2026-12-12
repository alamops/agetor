// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import — `beforeAll`
// would race with any sibling test file that already imported db.ts.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-test-"));
// Drive claude through an in-process fake instead of tmux + the real CLI.
// AGETOR_CLAUDE_BIN is also overridden so the agent-status preflight inside
// startTask passes without claude installed.
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_TMUX_BIN = "/bin/echo"; // tmux probe in agent-status passes
process.env.AGETOR_CLAUDE_ARGS = "";

// Standalone helper: run git in a directory (mirrors orchestrator.test.ts's
// `git` helper — kept local here since this file owns no shared test util).
async function git(args: string[], cwd: string) {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  await proc.exited;
}

// Standalone helper: a real temp git repo for worktree-isolation tests. Never
// point a task at a real repo in these tests — always mkdtemp (see worktree
// isolation warning in CLAUDE.md).
async function makeRepo(): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), "agetor-worktrees-list-repo-"));
  await git(["init", "-b", "main"], repo);
  await git(["config", "user.email", "test@example.com"], repo);
  await git(["config", "user.name", "test"], repo);
  writeFileSync(path.join(repo, "README"), "hi\n");
  await git(["add", "."], repo);
  await git(["commit", "-m", "init"], repo);
  return repo;
}

test.skipIf(AGETOR_WINDOWS_SKIP)("listWorktrees classifies a linked worktree as fresh", async () => {
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "fresh worktree",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });

    const entries = await listWorktrees();
    const entry = entries.find((e) => e.id === taskId);
    expect(entry).toBeDefined();
    expect(entry?.taskId).toBe(taskId);
    expect(entry?.taskTitle).toBe("fresh worktree");
    expect(entry?.column).toBe(created.task.column);
    expect(entry?.branch).toBe(prepared.branch);
    expect(entry?.workdir).toBe(repo);
    expect(entry?.stale).toBe(false);
    expect(entry?.staleReasons).toEqual([]);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listWorktrees flags an archived worktree as stale \"archived\"", async () => {
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "archived worktree",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });
    tasks.update(taskId, { column: "done" });

    // Stamp archivedAt directly (bypassing archiveTask, and therefore its
    // deferred teardown) so the dir is guaranteed still present when
    // listWorktrees runs — avoids racing the real teardown job.
    tasks.update(taskId, { archivedAt: Date.now() });
    expect(existsSync(prepared.worktreePath!)).toBe(true);

    const entries = await listWorktrees();
    const entry = entries.find((e) => e.id === taskId);
    expect(entry).toBeDefined();
    expect(entry?.stale).toBe(true);
    expect(entry?.staleReasons).toContain("archived");
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listWorktrees flags an idle worktree as \"inactive\"", async () => {
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");
  const { WORKTREE_STALE_AFTER_MS } = await import("../shared/types.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "inactive worktree",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });

    // Confirm the not-archived, no-run precondition holds before pushing
    // updatedAt back in time.
    const before = tasks.get(taskId);
    expect(before?.archivedAt).toBeNull();
    expect(before?.runId).toBeNull();

    // tasks.update() force-overwrites updatedAt to Date.now() on every call
    // (see db.ts), so we can't set an old updatedAt through it — write the
    // row directly instead.
    const oldTs = Date.now() - WORKTREE_STALE_AFTER_MS - 1000;
    db.run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [oldTs, taskId]);

    const entries = await listWorktrees();
    const entry = entries.find((e) => e.id === taskId);
    expect(entry).toBeDefined();
    expect(entry?.stale).toBe(true);
    expect(entry?.staleReasons).toContain("inactive");
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("does not flag a worktree inactive while a background agent is still running", async () => {
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { db, tasks, subagents } = await import("./db.ts");
  const { WORKTREE_STALE_AFTER_MS } = await import("../shared/types.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "held by background agent",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });

    // Same back-dating trick as the "inactive" test above — push updatedAt
    // past the staleness threshold via raw SQL (tasks.update() would
    // force-overwrite it back to now).
    const oldTs = Date.now() - WORKTREE_STALE_AFTER_MS - 1000;
    db.run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [oldTs, taskId]);

    const agentId = `held-${randomUUID()}`;
    subagents.insertIfAbsent({
      id: agentId,
      taskId,
      runId: null, // the gate keys off task_id, not run_id
      parentKind: "subagent",
      agentType: "Explore",
      description: "still working",
      spawnDepth: 1,
      sourcePath: `/tmp/agent-${agentId}.jsonl`,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
    });

    const held = (await listWorktrees()).find((e) => e.id === taskId);
    expect(held).toBeDefined();
    expect(held?.staleReasons).not.toContain("inactive");
    expect(held?.heldByBackgroundAgents).toBe(true);

    // Settle the row — the age condition is already satisfied, so the very
    // next listWorktrees() call should now report "inactive".
    subagents.setStatus(agentId, "completed", Date.now());

    const settled = (await listWorktrees()).find((e) => e.id === taskId);
    expect(settled).toBeDefined();
    expect(settled?.staleReasons).toContain("inactive");
    expect(settled?.heldByBackgroundAgents).toBe(false);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("does not flag a worktree inactive while a workflow container row is running", async () => {
  // Proves the guard is kind-agnostic: a 'workflow' container row (holds a
  // task in `running` for the lifetime of a Claude Code Workflow run) must
  // suppress "inactive" exactly like an ordinary 'subagent' row does.
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { db, tasks, subagents } = await import("./db.ts");
  const { WORKTREE_STALE_AFTER_MS } = await import("../shared/types.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "held by workflow container",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });

    const oldTs = Date.now() - WORKTREE_STALE_AFTER_MS - 1000;
    db.run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [oldTs, taskId]);

    const agentId = `workflow-${randomUUID()}`;
    subagents.insertIfAbsent({
      id: agentId,
      taskId,
      runId: null,
      parentKind: "workflow",
      agentType: null,
      description: "workflow container",
      spawnDepth: 1,
      sourcePath: `/tmp/workflow-${agentId}`,
      status: "running",
      startedAt: Date.now(),
      endedAt: null,
    });

    const held = (await listWorktrees()).find((e) => e.id === taskId);
    expect(held).toBeDefined();
    expect(held?.staleReasons).not.toContain("inactive");
    expect(held?.heldByBackgroundAgents).toBe(true);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listWorktrees flags an orphan dir (no task row) as \"orphaned\"", async () => {
  const { listWorktrees } = await import("./orchestrator.ts");
  const { WORKTREES_DIR } = await import("./worktree.ts");
  const { rmSync } = await import("node:fs");

  const orphanId = `orphan-${randomUUID()}`;
  const orphanDir = path.join(WORKTREES_DIR, orphanId);
  mkdirSync(orphanDir, { recursive: true });

  try {
    const entries = await listWorktrees();
    const entry = entries.find((e) => e.id === orphanId);
    expect(entry).toBeDefined();
    expect(entry?.taskId).toBeNull();
    expect(entry?.stale).toBe(true);
    expect(entry?.staleReasons).toContain("orphaned");
    expect(entry?.heldByBackgroundAgents).toBe(false);
  } finally {
    rmSync(orphanDir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a legacy orphan worktree with a submodule is not split into repository rows", async () => {
  // Review should-fix: the orphan expansion treated ANY child directory with a
  // `.git` as a linked worktree. A submodule checked out INSIDE a linked
  // worktree points at `<repo>/.git/worktrees/<wt>/modules/<sub>` (git 2.54),
  // which contains the same `.git/worktrees/` marker the parser keys on — so
  // a legacy single-repository worktree that vendors one must still stay ONE
  // row. This uses the real pointer shape, not the main-checkout
  // `.git/modules/<sub>` form (which never occurs here).
  const { listWorktrees } = await import("./orchestrator.ts");
  const { WORKTREES_DIR } = await import("./worktree.ts");

  const orphanId = `orphan-${randomUUID()}`;
  const orphanDir = path.join(WORKTREES_DIR, orphanId);
  const submoduleDir = path.join(orphanDir, "vendor-lib");
  mkdirSync(submoduleDir, { recursive: true });
  writeFileSync(
    path.join(orphanDir, ".git"),
    `gitdir: /tmp/source-repo/.git/worktrees/${orphanId}\n`,
  );
  writeFileSync(
    path.join(submoduleDir, ".git"),
    `gitdir: /tmp/source-repo/.git/worktrees/${orphanId}/modules/vendor-lib\n`,
  );

  try {
    const rows = (await listWorktrees()).filter((e) => e.id === orphanId || e.id.startsWith(`${orphanId}__`));
    expect(rows.map((r) => r.id)).toEqual([orphanId]);
    expect(rows[0]?.repoName).toBeUndefined();
    expect(rows[0]?.workdir).toBe("/tmp/source-repo");
  } finally {
    rmSync(orphanDir, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("archiveTask force bypasses the done-only column gate", async () => {
  const { createTask, archiveTask, pendingTeardown } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "force archive from non-done",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });
    tasks.update(taskId, { column: "ready" });

    const withoutForce = await archiveTask(taskId);
    expect("error" in withoutForce).toBe(true);
    if ("error" in withoutForce) {
      expect(withoutForce.error).toMatch(/done/i);
    }

    const withForce = await archiveTask(taskId, { force: true });
    expect("task" in withForce).toBe(true);
    if (!("task" in withForce)) throw new Error(withForce.error);
    expect(withForce.task.archivedAt).not.toBeNull();
  } finally {
    await pendingTeardown(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("archiveTask force still rejects an active run", async () => {
  // The active-run guard in archiveTask runs unconditionally, before the
  // `opts?.force` column-gate bypass is even consulted — force only waives
  // the done-only column check, never the "don't kill tmux out from under a
  // live run" defence. Verified here against a REAL in-flight run (via the
  // fake claude driver), following the same timing-sensitive pattern
  // orchestrator.test.ts uses ("sendInput folds a follow-up into the
  // in-flight run..."): startTask must be immediately followed (no awaited
  // work in between) by the assertion, before the fake driver's ~20ms `done`
  // timer resolves the turn and removes the run from `active`.
  const { createTask, startTask, archiveTask, pendingTeardown } = await import("./orchestrator.ts");
  const { db, tasks } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "force vs active run",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const started = await startTask(taskId);
    expect("runId" in started).toBe(true);
    if (!("runId" in started)) throw new Error("expected the run to start");

    // No await between startTask resolving and this call — the run must
    // still be in `active` right now.
    const rejected = await archiveTask(taskId, { force: true });
    expect("error" in rejected).toBe(true);
    if ("error" in rejected) {
      expect(rejected.error).toMatch(/running/i);
    }

    // Let the fake turn resolve so the task settles before cleanup.
    await new Promise((r) => setTimeout(r, 250));
    expect(tasks.get(taskId)?.runId).toBeTruthy();
  } finally {
    await pendingTeardown(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("deleteOrphanWorktree happy path removes the directory", async () => {
  const { deleteOrphanWorktree } = await import("./orchestrator.ts");
  const { WORKTREES_DIR } = await import("./worktree.ts");

  const orphanId = `orphan-${randomUUID()}`;
  const orphanDir = path.join(WORKTREES_DIR, orphanId);
  mkdirSync(orphanDir, { recursive: true });
  expect(existsSync(orphanDir)).toBe(true);

  const result = await deleteOrphanWorktree(orphanId);
  expect(result).toEqual({ ok: true });
  expect(existsSync(orphanDir)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("deleteOrphanWorktree refuses a live task id", async () => {
  const { createTask, deleteTask, deleteOrphanWorktree } = await import("./orchestrator.ts");
  const { prepareWorkdir } = await import("./worktree.ts");
  const { tasks } = await import("./db.ts");

  const repo = await makeRepo();
  const created = await createTask({
    title: "owned worktree",
    prompt: "p",
    agent: "claude-code",
    workdir: repo,
    isolation: "worktree",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  try {
    const prepared = await prepareWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { branch: prepared.branch, worktreePath: prepared.worktreePath });

    const worktreePath = prepared.worktreePath!;
    expect(existsSync(worktreePath)).toBe(true);

    const result = await deleteOrphanWorktree(taskId);
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toMatch(/archiv/i);
    }
    expect(existsSync(worktreePath)).toBe(true);
  } finally {
    // Normal task deletion path (not deleteOrphanWorktree) for cleanup.
    await deleteTask(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("deleteOrphanWorktree confines deletions to a direct child of WORKTREES_DIR", async () => {
  const { deleteOrphanWorktree } = await import("./orchestrator.ts");
  const { WORKTREES_DIR } = await import("./worktree.ts");
  const { rmSync } = await import("node:fs");

  // Sentinel dir under WORKTREES_DIR — this is what makes the "." case a
  // meaningful regression guard: if deleteOrphanWorktree(".") ever resolved
  // to WORKTREES_DIR itself and rm -rf'd it, this sentinel (and every other
  // task's worktree) would vanish too.
  const sentinelId = `sentinel-${randomUUID()}`;
  const sentinelDir = path.join(WORKTREES_DIR, sentinelId);
  mkdirSync(sentinelDir, { recursive: true });

  try {
    for (const badId of ["..", "a/b", ".", ""]) {
      const result = await deleteOrphanWorktree(badId);
      expect("error" in result).toBe(true);
    }
    expect(existsSync(sentinelDir)).toBe(true);
    expect(existsSync(WORKTREES_DIR)).toBe(true);
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

// ── multi-repository tasks (issue #291) ────────────────────────────────────

test.skipIf(AGETOR_WINDOWS_SKIP)("listWorktrees emits one row per repository and skips the workspace root", async () => {
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareTaskWorkdir } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");
  const { uniqueRepoSlugs } = await import("../shared/multi-repo.ts");

  const a = await makeRepo();
  const b = await makeRepo();
  const created = await createTask({
    title: "multi list",
    prompt: "p",
    agent: "claude-code",
    workdir: a,
    isolation: "worktree",
    repositories: [{ path: a }, { path: b }],
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  try {
    const prepared = await prepareTaskWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { worktreePath: prepared.worktreePath });
    tasks.setRepositories(taskId, prepared.repositories!);
    const names = uniqueRepoSlugs([a, b]);
    const rows = (await listWorktrees()).filter((e) => e.taskId === taskId);
    expect(rows.map((r) => r.id)).toEqual(names.map((n) => `${taskId}__${n}`));
    expect(rows.map((r) => r.repoName)).toEqual(names);
    expect(rows.map((r) => r.workdir)).toEqual([a, b]);
    expect(rows.every((r) => r.branch && r.path.includes(r.repoName!))).toBe(true);
    expect((await listWorktrees()).some((e) => e.id === taskId)).toBe(false);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
    rmSync((await import("./worktree.ts")).worktreePath(created.task), { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("listWorktrees surfaces a retained workspace root with no repository checkouts left", async () => {
  // Review S1 (round 9): teardown keeps a multi workspace root that holds
  // agent files (it never recursively wipes user content). With every
  // repository checkout gone, the per-repository expansion emitted zero rows,
  // so that retained root was invisible on the Worktrees page and could never
  // be cleaned from there. It must surface as one task-backed row.
  const { createTask, listWorktrees } = await import("./orchestrator.ts");
  const { prepareTaskWorkdir, worktreePath } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");

  const a = await makeRepo();
  const b = await makeRepo();
  const created = await createTask({
    title: "retained workspace",
    prompt: "p",
    agent: "claude-code",
    workdir: a,
    isolation: "worktree",
    repositories: [{ path: a }, { path: b }],
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  try {
    const prepared = await prepareTaskWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    const workspace = prepared.worktreePath!;
    tasks.update(taskId, { worktreePath: prepared.worktreePath });
    tasks.setRepositories(taskId, prepared.repositories!);
    // Simulate a completed teardown that stopped short of the non-empty root:
    // every repository checkout is gone, an agent artifact remains.
    for (const repo of prepared.repositories!) {
      rmSync(repo.worktreePath!, { recursive: true, force: true });
    }
    writeFileSync(path.join(workspace, "notes.md"), "keep me\n");
    tasks.update(taskId, { archivedAt: Date.now() });

    const rows = (await listWorktrees()).filter((e) => e.taskId === taskId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.id).toBe(taskId);
    expect(row.repoName).toBeUndefined();
    expect(row.path).toBe(workspace);
    expect(row.taskTitle).toBe("retained workspace");
    expect(row.stale).toBe(true);
    expect(row.staleReasons).toContain("archived");
    // The retained artifact is still there — surfacing the row must not wipe
    // the workspace.
    expect(existsSync(path.join(workspace, "notes.md"))).toBe(true);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
    rmSync(worktreePath(created.task), { recursive: true, force: true });
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("deleteOrphanWorktree removes one nested repo dir and the workspace only when empty", async () => {
  const { createTask } = await import("./orchestrator.ts");
  const { prepareTaskWorkdir, worktreePath, WORKTREES_DIR } = await import("./worktree.ts");
  const { deleteOrphanWorktree } = await import("./orchestrator.ts");
  const { db, tasks } = await import("./db.ts");
  const { uniqueRepoSlugs } = await import("../shared/multi-repo.ts");

  const a = await makeRepo();
  const b = await makeRepo();
  const created = await createTask({
    title: "multi orphan",
    prompt: "p",
    agent: "claude-code",
    workdir: a,
    isolation: "worktree",
    repositories: [{ path: a }, { path: b }],
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  const workspace = worktreePath(created.task);
  const [nameA, nameB] = uniqueRepoSlugs([a, b]);
  try {
    const prepared = await prepareTaskWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(taskId, { worktreePath: workspace });
    tasks.setRepositories(taskId, prepared.repositories!);
    // Orphan the workspace by removing the row directly (no teardown).
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);

    expect(await deleteOrphanWorktree(`${taskId}__${nameA}`)).toEqual({ ok: true });
    expect(existsSync(path.join(workspace, nameA!))).toBe(false);
    expect(existsSync(path.join(workspace, nameB!))).toBe(true);
    expect(existsSync(workspace)).toBe(true);

    expect(await deleteOrphanWorktree(`${taskId}__${nameB}`)).toEqual({ ok: true });
    expect(existsSync(workspace)).toBe(false);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
    rmSync(workspace, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("deleteOrphanWorktree refuses a traversal id and an owned nested repo", async () => {
  const { createTask, deleteOrphanWorktree } = await import("./orchestrator.ts");
  const { prepareTaskWorkdir, worktreePath } = await import("./worktree.ts");
  const { db, tasks } = await import("./db.ts");
  const { uniqueRepoSlugs } = await import("../shared/multi-repo.ts");
  const a = await makeRepo();
  const b = await makeRepo();
  const created = await createTask({
    title: "owned nested",
    prompt: "p",
    agent: "claude-code",
    workdir: a,
    isolation: "worktree",
    repositories: [{ path: a }, { path: b }],
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;
  try {
    const prepared = await prepareTaskWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.setRepositories(taskId, prepared.repositories!);
    const name = uniqueRepoSlugs([a, b])[0]!;
    const res = await deleteOrphanWorktree(`${taskId}__${name}`);
    expect("error" in res && /owned by an active task/.test(res.error)).toBe(true);
    for (const bad of [`${taskId}__..`, `${taskId}__${name}/../x`, `${taskId}__`]) {
      expect("error" in (await deleteOrphanWorktree(bad))).toBe(true);
    }
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
    rmSync(worktreePath(created.task), { recursive: true, force: true });
  }
});
