// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, afterEach, beforeAll, afterAll, spyOn } from "bun:test";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Set AGETOR_DATA_DIR before any import that pulls in db.ts (terminals.ts
// imports `tasks` from db.ts, which opens + migrates the database on load).
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-terminals-"));

const { tasks, runs } = await import("./db.ts");
// Not AGETOR_DATA_DIR: in a batch, the first file to load db.ts decides the folder.
const { WORKTREES_DIR } = await import("./worktree.ts");
const {
  createTerminal,
  listTerminals,
  countTerminals,
  writeTerminal,
  closeTerminal,
  killTerminalsForTask,
  attachSocket,
  resizeTerminal,
  holdForPhone,
  takeFromPhone,
  onTerminalsChange,
  ARCHIVED_TERMINAL_ERROR,
  TEARDOWN_TERMINAL_ERROR,
} = await import("./terminals.ts");

import type { Task } from "../shared/types.ts";
import type { ServerWebSocket } from "bun";
import type { TerminalSocketData } from "./terminals.ts";

/** The manager spawns `$SHELL -l`. Under test, pin that to `/bin/sh`: the
 *  assertions below are about the MANAGER (a PTY round-trip, exit-driven
 *  removal), not about the developer's own shell — a `zsh -l` that sources
 *  a heavyweight profile (nvm, brew shellenv, a banner) can take seconds to
 *  even reach its first prompt on a loaded machine, which is exactly the
 *  flake this file used to have. Restored after the file so nothing else
 *  in the shared `bun test` process sees the override. */
const SAVED_SHELL = process.env.SHELL;
if (!AGETOR_WINDOWS_SKIP) beforeAll(() => { process.env.SHELL = "/bin/sh"; });
if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  if (SAVED_SHELL === undefined) delete process.env.SHELL;
  else process.env.SHELL = SAVED_SHELL;
});

/** Deadline-based readiness wait — polls `pred` every `intervalMs` until it
 *  holds or `timeoutMs` elapses. A generous ceiling costs nothing when the
 *  condition lands quickly (the common case) and absorbs a slow login shell
 *  on a loaded box instead of failing at a fixed 2s the way the old
 *  `40 × 50ms` loops did. */
async function waitFor(pred: () => boolean, timeoutMs: number, intervalMs = 50): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await Bun.sleep(intervalMs);
  }
  return pred();
}

/** How long a spawned login shell gets to start, run a command, and (for the
 *  exit test) terminate — far above the expected sub-second path, so only a
 *  genuine manager bug trips it. */
const SHELL_READY_MS = 20_000;

let taskCounter = 0;
function makeTask(workdir: string, extra: Partial<Task> = {}): Task {
  const id = `term-task-${++taskCounter}`;
  return tasks.insert({
    id,
    title: "terminal host",
    prompt: "n/a",
    column: "backlog",
    agent: "codex",
    workdir,
    isolation: "none", // no git repo needed; cwd resolves to workdir
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: null,
    effort: null,
    speed: "off", maxMode: false, opencodeServer: "shared",
    references: [],    backlog: [], plans: [], draft: null,
    runId: null,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...extra,
  });
}

async function git(args: string[], cwd: string) {
  await Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}

async function makeRepo(): Promise<string> {
  const repo = mkdtempSync(path.join(tmpdir(), "agetor-term-repo-"));
  await git(["init", "-b", "main"], repo);
  await git(["config", "user.email", "test@example.com"], repo);
  await git(["config", "user.name", "test"], repo);
  writeFileSync(path.join(repo, "README"), "hi\n");
  await git(["add", "."], repo);
  await git(["commit", "-m", "init"], repo);
  return repo;
}

/** Minimal fake of a Bun ServerWebSocket that records what the manager sends. */
function fakeSocket() {
  const binary: Uint8Array[] = [];
  const text: string[] = [];
  const ws = {
    readyState: 1,
    data: { terminalId: "" },
    sendBinary(d: Uint8Array) { binary.push(d); },
    send(s: string) { text.push(s); },
    close() { this.readyState = 3; },
  };
  return { ws: ws as unknown as ServerWebSocket<TerminalSocketData>, binary, text };
}

function decodeAll(chunks: Uint8Array[]): string {
  const dec = new TextDecoder();
  return chunks.map((c) => dec.decode(c)).join("");
}

if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  // Clean up any leftover shells so the test process can exit.
  for (let i = 1; i <= taskCounter; i++) await killTerminalsForTask(`term-task-${i}`);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal spawns a shell, streams output, and tracks count", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-term-cwd-"));
  const task = makeTask(dir);

  const created = await createTerminal(task.id);
  expect("error" in created).toBe(false);
  if ("error" in created) return;

  expect(countTerminals(task.id)).toBe(1);
  expect(listTerminals(task.id)).toHaveLength(1);
  // The computed Task field reflects the open terminal.
  expect(tasks.get(task.id)!.openTerminalCount).toBe(1);

  // Attach a socket and drive a command through the PTY.
  const sock = fakeSocket();
  expect(attachSocket(created.id, sock.ws)).toBe(true);
  writeTerminal(created.id, "echo TERMINAL_MARKER_42\r");

  // Wait for the echoed marker (real PTY round-trip).
  const seen = await waitFor(() => decodeAll(sock.binary).includes("TERMINAL_MARKER_42"), SHELL_READY_MS);
  expect(seen).toBe(true);

  // Closing the tab drops the count.
  expect(closeTerminal(created.id)).toBe(true);
  expect(countTerminals(task.id)).toBe(0);
  expect(tasks.get(task.id)!.openTerminalCount).toBe(0);
}, SHELL_READY_MS + 10_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal enforces the per-task limit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-term-limit-"));
  const task = makeTask(dir);

  for (let i = 0; i < 8; i++) {
    const r = await createTerminal(task.id);
    expect("error" in r).toBe(false);
  }
  expect(countTerminals(task.id)).toBe(8);

  const overflow = await createTerminal(task.id);
  expect("error" in overflow).toBe(true);
  expect(countTerminals(task.id)).toBe(8);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("archiving a task closes its terminals", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-term-archive-"));
  // archiveTask only acts on `done` tasks with no live run.
  const task = makeTask(dir, { column: "done" });

  await createTerminal(task.id);
  await createTerminal(task.id);
  expect(countTerminals(task.id)).toBe(2);

  const { archiveTask, pendingTeardown } = await import("./orchestrator.ts");
  const res = await archiveTask(task.id);
  expect("task" in res).toBe(true);

  // The archive teardown (deferred onto the task's teardown queue) kills the
  // terminals before the worktree detach (a live shell would block it), so
  // the tabs are gone once that teardown has run.
  await pendingTeardown(task.id);
  expect(countTerminals(task.id)).toBe(0);
  expect(tasks.get(task.id)!.openTerminalCount).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("killTerminalsForTask tears down every tab for a task", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-term-kill-"));
  const task = makeTask(dir);

  await createTerminal(task.id);
  await createTerminal(task.id);
  expect(countTerminals(task.id)).toBe(2);

  await killTerminalsForTask(task.id);
  expect(countTerminals(task.id)).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal materializes the worktree for an isolation task and pins it on the task", async () => {
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "claude-code" });
  // Pre-state: no worktree yet.
  expect(tasks.get(task.id)!.worktreePath).toBeNull();
  expect(tasks.get(task.id)!.branch).toBeNull();

  const created = await createTerminal(task.id);
  expect("error" in created).toBe(false);
  if ("error" in created) return;

  // The worktree was created and pinned back onto the task, so a later agent
  // run reuses the same isolated dir.
  const after = tasks.get(task.id)!;
  expect(after.worktreePath).not.toBeNull();
  expect(after.branch).not.toBeNull();
  expect(existsSync(after.worktreePath!)).toBe(true);
  // The terminal's cwd is the worktree, not the source repo.
  expect(created.cwd).toBe(after.worktreePath!);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal on a drifted worktree opens in place, never checks out, and records the live branch", async () => {
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex" });
  const first = await createTerminal(task.id);
  if ("error" in first) throw new Error(first.error);
  const pinned = tasks.get(task.id)!;
  const wt = pinned.worktreePath!;
  // The first open recorded the branch it materialized on.
  expect(pinned.checkoutBranch).toBe(pinned.branch);
  await killTerminalsForTask(task.id);

  // Drift: an agent cut its own branch, committed, then left a conflicting
  // uncommitted edit — exactly the state that made the old reuse-path
  // `git checkout <task.branch>` fail with "could not be switched".
  await git(["checkout", "-b", "implement/x"], wt);
  writeFileSync(path.join(wt, "README"), "drifted\n");
  await git(["commit", "-am", "drift"], wt);
  writeFileSync(path.join(wt, "README"), "uncommitted conflicting edit\n");

  const second = await createTerminal(task.id);
  if ("error" in second) throw new Error(`terminal open failed: ${second.error}`);
  expect(second.cwd).toBe(wt);
  const head = Bun.spawnSync(["git", "symbolic-ref", "--short", "HEAD"], { cwd: wt }).stdout.toString().trim();
  expect(head).toBe("implement/x");
  const after = tasks.get(task.id)!;
  expect(after.branch).toBe(pinned.branch); // task.branch is never adopted
  expect(after.checkoutBranch).toBe("implement/x");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal keeps the recorded checkout when the live branch read fails", async () => {
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex" });
  const first = await createTerminal(task.id);
  if ("error" in first) throw new Error(first.error);
  await killTerminalsForTask(task.id);
  const wt = tasks.get(task.id)!.worktreePath!;
  await git(["checkout", "-b", "implement/x"], wt);
  const second = await createTerminal(task.id);
  if ("error" in second) throw new Error(second.error);
  await killTerminalsForTask(task.id);
  expect(tasks.get(task.id)!.checkoutBranch).toBe("implement/x");

  // A transient git failure (here a broken `.git` pointer) is "unknown", not
  // "detached": the open still succeeds and the recorded drift survives.
  const pointer = path.join(wt, ".git");
  const saved = await Bun.file(pointer).text();
  writeFileSync(pointer, "gitdir: /nonexistent/agetor-broken\n");
  try {
    const third = await createTerminal(task.id);
    if ("error" in third) throw new Error(`terminal open failed: ${third.error}`);
    expect(third.cwd).toBe(wt);
    expect(tasks.get(task.id)!.checkoutBranch).toBe("implement/x");
  } finally {
    await killTerminalsForTask(task.id);
    writeFileSync(pointer, saved);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal that re-attaches a missing worktree surfaces prepareWorkdir's warning on the latest run", async () => {
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex" });
  const first = await createTerminal(task.id);
  if ("error" in first) throw new Error(first.error);
  await killTerminalsForTask(task.id);
  const pinned = tasks.get(task.id)!;
  const runId = `term-run-${task.id}`;
  runs.insert({
    id: runId, taskId: task.id, agent: "codex", status: "succeeded",
    startedAt: Date.now(), endedAt: Date.now(), exitCode: 0, tmuxSession: null,
    claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
  });

  // The worktree dir AND the task branch are gone (e.g. cleaned up by hand):
  // the terminal open is the first thing to re-attach, recreating the branch
  // from base — the run log must say so, since later opens take the reuse path.
  const { detachWorktree } = await import("./worktree.ts");
  await detachWorktree(pinned, { force: true });
  await git(["branch", "-D", pinned.branch!], repo);
  expect(existsSync(pinned.worktreePath!)).toBe(false);

  const second = await createTerminal(task.id);
  if ("error" in second) throw new Error(`terminal open failed: ${second.error}`);
  expect(second.cwd).toBe(pinned.worktreePath!);
  const statuses = runs.events(runId).filter((e) => e.stream === "status").map((e) => e.data);
  expect(statuses.some((d) => d.startsWith(`task branch ${pinned.branch} no longer exists — recreated it from `))).toBe(true);
  expect(tasks.get(task.id)!.checkoutBranch).toBe(pinned.branch);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refuses a pipeline step whose shared worktree is missing", async () => {
  const repo = await makeRepo();
  const missing = path.join(repo, "no-such-worktree");
  const step = makeTask(repo, {
    isolation: "worktree",
    branch: "agetor/shared",
    worktreePath: missing,
    pipelineParentId: "term-parent",
    pipelineStepId: "s1",
  });
  const r = await createTerminal(step.id);
  expect(r).toEqual({ error: "step task's worktree is missing — run the pipeline task instead" });
  // Nothing was materialized at the step's own path.
  expect(existsSync(missing)).toBe(false);
  expect(countTerminals(step.id)).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refuses an archived task without re-creating its torn-down worktree", async () => {
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex", column: "done" });
  const first = await createTerminal(task.id);
  if ("error" in first) throw new Error(first.error);
  const wt = tasks.get(task.id)!.worktreePath!;

  const { archiveTask, pendingTeardown } = await import("./orchestrator.ts");
  const res = await archiveTask(task.id);
  expect("task" in res).toBe(true);
  // Open right after archive, while its deferred teardown is still queued.
  const r = await createTerminal(task.id);
  expect(r).toEqual({ error: ARCHIVED_TERMINAL_ERROR });
  await pendingTeardown(task.id);
  // The teardown removed the worktree and nothing brought it back.
  expect(existsSync(wt)).toBe(false);
  expect(countTerminals(task.id)).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal waits out a queued teardown before reusing the worktree", async () => {
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex", column: "done" });
  const first = await createTerminal(task.id);
  if ("error" in first) throw new Error(first.error);
  await killTerminalsForTask(task.id);
  const wt = tasks.get(task.id)!.worktreePath!;

  const { archiveTask, pendingTeardown, __enqueueTeardownForTest } = await import("./orchestrator.ts");
  // Hold the repo's teardown queue open with a gate, so the archive teardown
  // below stays queued for exactly as long as the test wants.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  void __enqueueTeardownForTest(`${task.id}-gate`, repo, () => gate);
  try {
    const res = await archiveTask(task.id);
    expect("task" in res).toBe(true);
    // Clear the archive stamp directly (unarchiveTask would itself wait), so
    // the teardown is still queued when the terminal opens.
    tasks.update(task.id, { archivedAt: null });
    let settled = false;
    const opening = createTerminal(task.id).finally(() => { settled = true; });
    // While the teardown is queued the open must wait, not spawn a shell.
    await Bun.sleep(300);
    expect(settled).toBe(false);
    expect(countTerminals(task.id)).toBe(0);
    release();
    const r = await opening;
    if ("error" in r) throw new Error(`terminal open failed: ${r.error}`);
    await pendingTeardown(task.id);
    expect(r.cwd).toBe(wt);
    expect(existsSync(wt)).toBe(true);
    expect(countTerminals(task.id)).toBe(1);
  } finally {
    release();
  }
});

/** Open a terminal on `taskId`, running `during` right after the real
 *  `prepareTaskWorkdir` returns — the window between terminal open's teardown
 *  wait and its spawn, where a delete or archive can land. `createTerminal`
 *  goes through `prepareTaskWorkdir` for both layouts (it delegates to
 *  `prepareWorkdir` for a single repository), so spying there covers multi
 *  tasks too. */
async function openWithPrepareHook<T>(taskId: string, during: () => T | Promise<T>) {
  const worktree = await import("./worktree.ts");
  const real = worktree.prepareTaskWorkdir;
  let produced: T | undefined;
  const spy = spyOn(worktree, "prepareTaskWorkdir").mockImplementation(async (t, opts) => {
    const res = await real(t, opts);
    produced = await during();
    return res;
  });
  try {
    const result = await createTerminal(taskId);
    return { result, produced: produced as T };
  } finally {
    spy.mockRestore();
  }
}

function branchExists(repo: string, branch: string): boolean {
  return Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo }).exitCode === 0;
}

/** Teardown's branch delete is best-effort and runs behind the delete/terminal
 *  lock; wait for it instead of racing the last git child. */
async function waitForBranchGone(repo: string, branch: string, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!branchExists(repo, branch)) return true;
    await Bun.sleep(25);
  }
  return !branchExists(repo, branch);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refuses when a delete starts during prepareWorkdir, leaving no shell and no worktree", async () => {
  const { deleteTask, pendingTeardown } = await import("./orchestrator.ts");
  const repo = await makeRepo();
  // No worktree yet: the open materializes it, then the delete lands.
  const task = makeTask(repo, { isolation: "worktree", agent: "codex", branch: "agetor/del-during-open" });

  const { result, produced } = await openWithPrepareHook(task.id, () => ({ deleting: deleteTask(task.id) }));
  expect("error" in result).toBe(true);
  if (!("error" in result)) return;
  expect([TEARDOWN_TERMINAL_ERROR, "task not found"]).toContain(result.error);
  await produced.deleting;
  await pendingTeardown(task.id);

  expect(tasks.get(task.id)).toBeNull();
  expect(countTerminals(task.id)).toBe(0);
  // Neither the materialized worktree nor its branch outlived the delete.
  const wt = path.join(WORKTREES_DIR, task.id);
  expect(existsSync(wt)).toBe(false);
  expect(await waitForBranchGone(repo, "agetor/del-during-open")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refused between a delete's teardown and its row delete still leaves no worktree or branch", async () => {
  const { deleteTask, pendingTeardown } = await import("./orchestrator.ts");
  const transfer = await import("./harness-session-transfer.ts");
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex", branch: "agetor/del-window" });
  // `deleteTask` cleans up session copies after its teardown and right before the
  // row goes: hold it there. Its teardown saw no worktree path on the row yet.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const inWindow = new Promise<void>((resolve) => { reached = resolve; });
  const spy = spyOn(transfer, "cleanupHarnessSessionCopies").mockImplementation(async () => { reached(); await gate; return []; });
  try {
    const { result, produced } = await openWithPrepareHook(task.id, async () => {
      const deleting = deleteTask(task.id);
      await inWindow;
      return { deleting };
    });
    expect(result).toEqual({ error: TEARDOWN_TERMINAL_ERROR });
    await pendingTeardown(task.id);
    release();
    await produced.deleting;
  } finally {
    release();
    spy.mockRestore();
  }
  expect(tasks.get(task.id)).toBeNull();
  expect(existsSync(path.join(WORKTREES_DIR, task.id))).toBe(false);
  expect(branchExists(repo, "agetor/del-window")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refuses when a delete starts while it reuses an existing worktree", async () => {
  const { deleteTask, pendingTeardown } = await import("./orchestrator.ts");
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex" });
  const first = await createTerminal(task.id);
  if ("error" in first) throw new Error(first.error);
  await killTerminalsForTask(task.id);
  const wt = tasks.get(task.id)!.worktreePath!;

  const { result, produced } = await openWithPrepareHook(task.id, () => ({ deleting: deleteTask(task.id) }));
  expect("error" in result).toBe(true);
  await produced.deleting;
  await pendingTeardown(task.id);
  expect(tasks.get(task.id)).toBeNull();
  expect(countTerminals(task.id)).toBe(0);
  expect(existsSync(wt)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refused by an archive during prepareWorkdir detaches the worktree it materialized", async () => {
  const { archiveTask, pendingTeardown } = await import("./orchestrator.ts");
  const repo = await makeRepo();
  const task = makeTask(repo, { isolation: "worktree", agent: "codex", column: "done", branch: "agetor/archive-during-open" });

  const { result } = await openWithPrepareHook(task.id, () => archiveTask(task.id));
  expect(result).toEqual({ error: ARCHIVED_TERMINAL_ERROR });
  await pendingTeardown(task.id);

  expect(countTerminals(task.id)).toBe(0);
  const row = tasks.get(task.id)!;
  expect(row.archivedAt).not.toBeNull();
  // Archive semantics: the checkout is gone, the branch survives for unarchive.
  expect(existsSync(path.join(WORKTREES_DIR, task.id))).toBe(false);
  expect(branchExists(repo, "agetor/archive-during-open")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refused by an archive during prepareTaskWorkdir cleans up every materialized repository", async () => {
  const { createTask, archiveTask, pendingTeardown } = await import("./orchestrator.ts");
  const { uniqueRepoSlugs } = await import("../shared/multi-repo.ts");
  const a = await makeRepo();
  const b = await makeRepo();
  const created = await createTask({
    title: "multi terminal archive race",
    prompt: "p",
    agent: "codex",
    workdir: a,
    isolation: "worktree",
    repositories: [{ path: a }, { path: b }],
  });
  if ("error" in created) throw new Error(created.error);
  const id = created.task.id;
  const workspace = created.task.workdir;
  const names = uniqueRepoSlugs([a, b]);
  const branches = created.task.repositories!.map((r) => r.branch!);
  // Archive only acts on a `done` task (the existing single-repo test does the
  // same via makeTask).
  tasks.update(id, { column: "done" });

  const { result } = await openWithPrepareHook(id, () => archiveTask(id));
  expect(result).toEqual({ error: ARCHIVED_TERMINAL_ERROR });
  await pendingTeardown(id);

  expect(countTerminals(id)).toBe(0);
  // Neither the nested checkouts nor the now-empty workspace outlived the
  // archive; every repository's branch survives for unarchive.
  for (const name of names) expect(existsSync(path.join(workspace, name))).toBe(false);
  expect(existsSync(workspace)).toBe(false);
  expect(branchExists(a, branches[0]!)).toBe(true);
  expect(branchExists(b, branches[1]!)).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal refuses a pipeline task while its delete awaits the step cascade", async () => {
  const { deleteTask, isTaskTearingDown } = await import("./orchestrator.ts");
  const { withPipelineLock } = await import("./pipeline-runner.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-term-pipeline-del-"));
  // A pipeline PARENT: its delete awaits the step cascade (under the
  // per-parent pipeline lock) before it ever queues a teardown, so during
  // that window `pendingTeardown` has nothing to wait on — only the
  // delete-in-progress mark can tell the open the task is on its way out.
  const parent = makeTask(dir, { pipelineId: "term-pipeline" });

  // Hold the parent's pipeline lock so the delete's cascade stays parked.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = withPipelineLock(parent.id, () => gate);
  let deleting: Promise<void> | undefined;
  try {
    deleting = deleteTask(parent.id);
    expect(isTaskTearingDown(parent.id)).toBe(true);
    // The row is still there — the open must be refused, not served.
    expect(tasks.get(parent.id)).not.toBeNull();

    const r = await createTerminal(parent.id);
    expect(r).toEqual({ error: TEARDOWN_TERMINAL_ERROR });
    expect(countTerminals(parent.id)).toBe(0);
  } finally {
    release();
    await held;
    await deleting;
  }
  expect(tasks.get(parent.id)).toBeNull();
  expect(isTaskTearingDown(parent.id)).toBe(false);
  expect(countTerminals(parent.id)).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a shell that exits is auto-removed from the manager", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-term-exit-"));
  const task = makeTask(dir);

  const created = await createTerminal(task.id);
  expect("error" in created).toBe(false);
  if ("error" in created) return;
  expect(countTerminals(task.id)).toBe(1);

  // Tell the shell to exit; the manager should drop the entry on process exit.
  writeTerminal(created.id, "exit\r");
  const gone = await waitFor(() => countTerminals(task.id) === 0, SHELL_READY_MS);
  expect(gone).toBe(true);
  expect(tasks.get(task.id)!.openTerminalCount).toBe(0);
}, SHELL_READY_MS + 10_000);

test.skipIf(AGETOR_WINDOWS_SKIP)("createTerminal opens at the workspace by default and inside a selected repository", async () => {
  const { createTask, deleteTask } = await import("./orchestrator.ts");
  const { prepareTaskWorkdir, worktreePath } = await import("./worktree.ts");
  const { uniqueRepoSlugs } = await import("../shared/multi-repo.ts");
  const a = await makeRepo();
  const b = await makeRepo();
  const created = await createTask({
    title: "multi terminal",
    prompt: "p",
    agent: "codex",
    workdir: a,
    isolation: "worktree",
    repositories: [{ path: a }, { path: b }],
  });
  if ("error" in created) throw new Error(created.error);
  const id = created.task.id;
  const opened: string[] = [];
  try {
    const prepared = await prepareTaskWorkdir(created.task);
    if ("error" in prepared) throw new Error(prepared.error);
    tasks.update(id, { worktreePath: prepared.worktreePath });
    tasks.setRepositories(id, prepared.repositories!);
    const names = uniqueRepoSlugs([a, b]);

    const atRoot = await createTerminal(id);
    if ("error" in atRoot) throw new Error(atRoot.error);
    opened.push(atRoot.id);
    expect(atRoot.cwd).toBe(worktreePath(created.task));
    expect(atRoot.repoName).toBeUndefined();

    const inRepo = await createTerminal(id, { repo: names[1]! });
    if ("error" in inRepo) throw new Error(inRepo.error);
    opened.push(inRepo.id);
    expect(inRepo.cwd).toBe(prepared.repositories![1]!.worktreePath ?? "");
    expect(inRepo.repoName).toBe(names[1]);

    const bad = await createTerminal(id, { repo: "nope" });
    expect("error" in bad && /unknown repository/.test(bad.error)).toBe(true);
  } finally {
    for (const tid of opened) closeTerminal(tid);
    await deleteTask(id);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the size of a phone counts while it shows a terminal, and the panel's comes back", async () => {
  const task = makeTask(mkdtempSync(path.join(tmpdir(), "agetor-term-phone-")));
  let changes = 0;
  const stop = onTerminalsChange(() => void changes++);
  const created = await createTerminal(task.id);
  if ("error" in created) throw new Error(created.error);
  const { id } = created;
  expect(changes).toBe(1);

  const { ws, text } = fakeSocket();
  attachSocket(id, ws);
  resizeTerminal(id, 120, 40);
  // Without a phone the panel hears nothing of sizes.
  expect(text).toEqual([]);

  const ends: string[] = [];
  let heard = "";
  const screen = (name: string) => ({ data: (c: Uint8Array) => void (heard += new TextDecoder().decode(c)), end: (why: string) => void ends.push(`${name} ${why}`) });
  const sizes = () => text.splice(0).map((t) => JSON.parse(t) as unknown);
  const first = holdForPhone(id, "Ana's iPhone", screen("first"))!;
  expect(first.size()).toEqual({ cols: 120, rows: 40 });
  expect(first.hasPanel()).toBe(true);
  first.resize({ cols: 44, rows: 20 });
  expect(sizes()).toEqual([
    { t: "size", cols: 120, rows: 40, phone: "Ana's iPhone" },
    { t: "size", cols: 44, rows: 20, phone: "Ana's iPhone" },
  ]);
  // What the panel measures meanwhile waits for its turn.
  resizeTerminal(id, 100, 30);
  expect(first.size()).toEqual({ cols: 44, rows: 20 });
  first.write("stty size\r");
  expect(await waitFor(() => heard.includes("20 44"), SHELL_READY_MS)).toBe(true);

  // A panel that connects learns the size before the output comes.
  const late = fakeSocket();
  attachSocket(id, late.ws);
  expect(JSON.parse(late.text[0]!)).toEqual({ t: "size", cols: 44, rows: 20, phone: "Ana's iPhone" });

  const second = holdForPhone(id, "iPad", screen("second"))!;
  first.resize({ cols: 10, rows: 10 });
  first.release();
  expect(second.size()).toEqual({ cols: 44, rows: 20 });
  sizes();
  takeFromPhone(id);
  expect(second.size()).toEqual({ cols: 100, rows: 30 });
  expect(sizes()).toEqual([{ t: "size", cols: 100, rows: 30, phone: null }]);
  takeFromPhone(id);
  expect(sizes()).toEqual([]);

  holdForPhone(id, "iPad", screen("third"));
  closeTerminal(id);
  expect(ends).toEqual(["first replaced", "second taken", "third gone"]);
  expect(holdForPhone(id, "iPad", screen("none"))).toBeNull();
  expect(changes).toBe(2);
  stop();
}, SHELL_READY_MS + 10_000);
