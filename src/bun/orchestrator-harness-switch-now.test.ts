// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Switch to the next account (docs/plans/harness-stacks-fix-round.md D12) and
// the boot-resume of an interrupted swap (finding 2), driven through the fake
// Claude driver. Minimal verification of the orchestrator side; the
// comprehensive matrix lives in the fix-round test file.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Task } from "../shared/types.ts";

// Literal copy: a static src/bun import would load db.ts before the data dir
// below is set (the suite runs every file in one process).
const FAKE_CLAUDE_LIMIT_PROMPT_MARKER = "__agetor_fake_claude_limit__";
const FAKE_CLAUDE_LIMIT_CLEAN_PROMPT_MARKER = "__agetor_fake_claude_limit_clean__";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-switch-now-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const ENV_KEYS = ["AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_FAKE_CLAUDE_TURN_MS", "AGETOR_FAKE_CLAUDE_SESSION_DIED", "AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
const binDir = mkdtempSync(path.join(tmpdir(), "agetor-switch-now-bin-"));
{
}

let db: typeof import("./db.ts");
let orch: typeof import("./orchestrator.ts");
let stacks: typeof import("./harness-stacks.ts");
let failover: typeof import("./harness-failover.ts");
let history: typeof import("./harness-swap-history.ts");
let restore: () => void;
let seq = 0;

// Only the rows this file adds are dropped at the end: a blanket delete hides what earlier files left, or exposes it, by order (N34).
let dropNewTasks: (() => void) | undefined;
beforeAll(async () => {
  dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks((await import("./db.ts")).db);
});

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  db = await import("./db.ts");
  restore = (await import("./test-harness-state.ts")).snapshotHarnessState();
  orch = await import("./orchestrator.ts");
  stacks = await import("./harness-stacks.ts");
  failover = await import("./harness-failover.ts");
  history = await import("./harness-swap-history.ts");
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  failover.stopAllAutoRetryTimers();
  orch.__resetLaunchFreezeForTest();
  restore();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(binDir, { recursive: true, force: true });
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  rmTestDataDir(DATA_DIR);
});

function alias(prefix: string): string {
  const id = `${prefix}-${++seq}`;
  const dir = path.join(DATA_DIR, "harnesses", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, ".credentials.json"), "{}");
  db.harnesses.insert({ id, kind: "claude-code", label: id, home: dir, env: {} } as never);
  return id;
}

function makeTask(agent: string, prompt: string, extra: Partial<Task> = {}): Task {
  const id = randomUUID();
  const workdir = path.join(DATA_DIR, "work", `${++seq}`);
  mkdirSync(workdir, { recursive: true });
  db.tasks.insert({
    id, title: "switch", prompt, agent, workdir, isolation: "none", taskType: "task",
    branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null,
    mode: null, model: "sonnet-4.6", effort: "high", speed: "off", maxMode: false,
    opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null,
    column: "ready", runId: null, createdAt: Date.now(), updatedAt: Date.now(), archivedAt: null,
    ...extra,
  } as never);
  return db.tasks.get(id)!;
}

function insertRun(taskId: string, agent: string, patch: Record<string, unknown> = {}): string {
  const id = randomUUID();
  db.runs.insert({
    id, taskId, agent, status: "succeeded", startedAt: Date.now() - 1_000, endedAt: Date.now() - 900,
    exitCode: 0, tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null,
    geminiSessionId: null, fxSessionId: null, antigravitySessionId: null, ...patch,
  } as never);
  return id;
}

/** The death watch's held-session probe answers from its last completed read
 *  and starts the next one: ask, let that read land, and ask again. */
async function probeNow(probe: ((taskId: string) => boolean) | null, taskId: string): Promise<boolean | undefined> {
  // A read started before the state the test just wrote must not answer.
  await orch.__heldProbeSettledForTest(taskId);
  probe?.(taskId);
  await orch.__heldProbeSettledForTest(taskId);
  return probe?.(taskId);
}

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await Bun.sleep(15);
  }
}

const events = async (stackId: string) => (await history.harnessSwapEvents.page(stackId, { limit: 50 })).events;

describe.skipIf(AGETOR_WINDOWS_SKIP)("switchTaskAccountNow", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a lone account is refused up front", async () => {
    const a = alias("lone");
    const task = makeTask(a, "work");
    let refusal: unknown = null;
    try {
      await orch.switchTaskAccountNow(task.id);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(orch.SwitchAccountRefusedError);
    expect((refusal as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code).toBe("not-in-stack");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an idle task moves now: one history row, no cooldown, not tried", async () => {
    const a = alias("idle-a");
    const b = alias("idle-b");
    const stack = await stacks.harnessStacks.create({ label: "idle", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "review" });
    // The persisted intent names the action, so a restart mid-move keeps the
    // switch-now label (the boot completion reads it).
    const intents: unknown[] = [];
    const realSet = db.tasks.setHarnessState.bind(db.tasks);
    db.tasks.setHarnessState = ((id: string, state: Parameters<typeof realSet>[1]) => {
      if (id === task.id && state?.pendingSwap) intents.push(state.pendingSwap);
      return realSet(id, state);
    }) as typeof db.tasks.setHarnessState;
    let result: Awaited<ReturnType<typeof orch.switchTaskAccountNow>>;
    try {
      result = await orch.switchTaskAccountNow(task.id);
    } finally {
      db.tasks.setHarnessState = realSet;
    }
    expect(result.status).toBe("switched");
    expect(intents).toEqual([expect.objectContaining({ from: a, to: b, manual: true, switchNow: "manual" })]);
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.lastMove?.reason).toBe("switch-now");
    expect(after.harnessState?.tried ?? []).toEqual([]);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(await stacks.harnessStacks.getLimitState(a)).toBeNull();
    const rows = (await events(stack.id)).filter((e) => e.taskId === task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.trigger).toBe("manual");
    expect(rows[0]!.reason).toBe("user");
    expect(rows[0]!.fromHarnessId).toBe(a);
    expect(rows[0]!.toHarnessId).toBe(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a live run schedules (idempotent) and cancel clears it", async () => {
    const a = alias("live-a");
    const b = alias("live-b");
    const stack = await stacks.harnessStacks.create({ label: "live", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "running" });
    const runId = insertRun(task.id, a, { status: "running", endedAt: null, exitCode: null });
    db.tasks.update(task.id, { runId });
    const first = await orch.switchTaskAccountNow(task.id);
    expect(first.status).toBe("scheduled");
    const requestedAt = db.tasks.get(task.id)!.harnessState?.scheduledSwitch?.requestedAt;
    expect(requestedAt).toBeGreaterThan(0);
    const second = await orch.switchTaskAccountNow(task.id);
    expect(second.status).toBe("scheduled");
    expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch?.requestedAt).toBe(requestedAt);
    expect(db.tasks.get(task.id)!.agent).toBe(a);
    const cancelled = await orch.cancelScheduledAccountSwitch(task.id);
    expect(cancelled.harnessState?.scheduledSwitch ?? null).toBeNull();
    // Nothing scheduled: a no-op that still returns the task.
    expect((await orch.cancelScheduledAccountSwitch(task.id)).id).toBe(task.id);
    db.runs.update(runId, { status: "failed", endedAt: Date.now() });
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch is performed when the turn succeeds, before the next turn", async () => {
    const a = alias("sched-a");
    const b = alias("sched-b");
    const stack = await stacks.harnessStacks.create({ label: "sched", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "plain work");
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "400";
    try {
      expect(await orch.startTask(task.id)).toHaveProperty("runId");
      const result = await orch.switchTaskAccountNow(task.id);
      expect(result.status).toBe("scheduled");
      // The request goes with the move's last write, after the account has changed.
      await waitFor(() => db.tasks.get(task.id)?.agent === b && !db.tasks.get(task.id)?.harnessState?.scheduledSwitch);
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
    }
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(after.harnessState?.lastMove?.reason).toBe("switch-now");
    const rows = (await events(stack.id)).filter((e) => e.taskId === task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.trigger).toBe("scheduled");
    expect(await stacks.harnessStacks.getLimitState(a)).toBeNull();
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a Stop drops the scheduled switch", async () => {
    const a = alias("stop-a");
    const b = alias("stop-b");
    const stack = await stacks.harnessStacks.create({ label: "stop", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "plain work");
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "3000";
    try {
      const started = await orch.startTask(task.id);
      expect(started).toHaveProperty("runId");
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      await orch.cancelRun((started as { runId: string }).runId);
      await waitFor(() => db.tasks.get(task.id)?.harnessState?.scheduledSwitch == null);
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
    }
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(a);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id)).toHaveLength(0);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a provider limit consumes the request: failover moves once, no second move", async () => {
    const a = alias("lim-a");
    const b = alias("lim-b");
    const c = alias("lim-c");
    const stack = await stacks.harnessStacks.create({ label: "lim", kind: "claude-code", members: [a, b, c] });
    const task = makeTask(a, `work ${FAKE_CLAUDE_LIMIT_PROMPT_MARKER}`);
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "300";
    try {
      expect(await orch.startTask(task.id)).toHaveProperty("runId");
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      await waitFor(() => {
        const rows = db.runs.listForTask(task.id);
        return rows.length >= 2 && rows.every((r) => r.status !== "running");
      });
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
    }
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    const rows = (await events(stack.id)).filter((e) => e.taskId === task.id);
    expect(rows.map((r) => r.trigger)).toEqual(["limit"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("refusals during a swap, retry or launch freeze (review S1, S3)", () => {
  async function refusalCode(taskId: string): Promise<string | null> {
    try {
      await orch.switchTaskAccountNow(taskId);
      return null;
    } catch (err) {
      return (err as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code;
    }
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("an in-flight retry or a limit swap refuses 409 busy and schedules nothing", async () => {
    const a = alias("busy-a");
    const b = alias("busy-b");
    const stack = await stacks.harnessStacks.create({ label: "busy", kind: "claude-code", members: [a, b] });
    const base = { stackId: stack.id, position: 0, count: 2, tried: [] as string[], lastMove: null };
    const retrying = makeTask(a, "work", { column: "blocked" });
    db.tasks.setHarnessState(retrying.id, {
      ...base, pendingSwap: null,
      allExhausted: { at: Date.now(), attempts: 0, max: 3, nextAttemptAt: 0, earliestResetAtMs: null, reason: "quota", inFlight: true },
    });
    expect(await refusalCode(retrying.id)).toBe("busy");
    expect(db.tasks.get(retrying.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();

    const swapping = makeTask(a, "work", { column: "running" });
    const oldRun = insertRun(swapping.id, a, { status: "running", endedAt: null, exitCode: null });
    db.tasks.update(swapping.id, { runId: oldRun });
    db.tasks.setHarnessState(swapping.id, {
      ...base, allExhausted: null,
      pendingSwap: { from: a, to: b, reason: "quota", runId: oldRun, startedAt: Date.now() },
    });
    expect(await refusalCode(swapping.id)).toBe("busy");
    expect(db.tasks.get(swapping.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();
    db.runs.update(oldRun, { status: "failed", endedAt: Date.now() });
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a launch freeze refuses an idle switch with launches-frozen and blocks the claim", async () => {
    const a = alias("frozen-a");
    const b = alias("frozen-b");
    const stack = await stacks.harnessStacks.create({ label: "frozen", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "review" });
    await orch.freezeLaunches();
    try {
      expect(await refusalCode(task.id)).toBe("launches-frozen");
      expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(false);
      expect(db.tasks.get(task.id)!.agent).toBe(a);
    } finally {
      orch.__resetLaunchFreezeForTest();
    }
    expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(true);
    await orch.releaseTaskAccountSwitch(task.id);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a run that registers after the route's running check makes the claim refuse (review S3)", async () => {
    const a = alias("live-a");
    const b = alias("live-b");
    const stack = await stacks.harnessStacks.create({ label: "live", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "review" });
    orch.__testing.registerActiveRunForTest("s3-live-run", task.id);
    try {
      expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(false);
      expect(orch.isAccountSwitchUnderway(task.id)).toBe(false);
    } finally {
      orch.__testing.dropActiveRunForTest("s3-live-run");
    }
    expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(true);
    await orch.releaseTaskAccountSwitch(task.id);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an archived task is refused with code archived", async () => {
    const a = alias("arch-a");
    const b = alias("arch-b");
    const stack = await stacks.harnessStacks.create({ label: "arch", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "review", archivedAt: Date.now() });
    expect(await refusalCode(task.id)).toBe("archived");
    await stacks.harnessStacks.delete(stack.id);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch whose turn ended during downtime is performed", async () => {
    const a = alias("boot-a");
    const b = alias("boot-b");
    const stack = await stacks.harnessStacks.create({ label: "boot", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "ready" });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      scheduledSwitch: { requestedAt: Date.now() },
    });
    await orch.reconcilePendingHarnessSwaps();
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a crash mid-swap resumes at boot: the limited run is failed, not orphaned", async () => {
    const a = alias("resume-a");
    const b = alias("resume-b");
    const stack = await stacks.harnessStacks.create({ label: "resume", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "running" });
    const oldRun = insertRun(task.id, a, { status: "running", endedAt: null, exitCode: null });
    db.tasks.update(task.id, { runId: oldRun });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [a],
      pendingSwap: { from: a, to: b, reason: "quota", runId: oldRun, startedAt: Date.now() },
      allExhausted: null, lastMove: null,
    });
    await orch.reconcileOrphans();
    const settled = db.runs.get(oldRun)!;
    expect(settled.status).toBe("failed");
    // The card and its run pointer are left for the swap reconcile.
    expect(db.tasks.get(task.id)!.column).toBe("running");
    expect(db.tasks.get(task.id)!.runId).toBe(oldRun);
    expect(db.runs.events(oldRun).some((e) => e.data.includes("orphaned"))).toBe(false);

    await orch.reconcilePendingHarnessSwaps();
    await waitFor(() => db.runs.listForTask(task.id).length >= 2 && db.runs.listForTask(task.id).every((r) => r.status !== "running"));
    const rows = [...db.runs.listForTask(task.id)].sort((x, y) => x.startedAt - y.startedAt);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.agent).toBe(b);
    expect(rows[1]!.origin).toBe("harness-swap");
    expect(db.tasks.get(task.id)!.agent).toBe(b);
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["boot-resume"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("clean retry follow-ups", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a cancelled clean retry stashes the follow-ups after the original prompt, once", async () => {
    const a = alias("clean-a");
    const b = alias("clean-b");
    const stack = await stacks.harnessStacks.create({ label: "clean", kind: "claude-code", members: [a, b] });
    // The backup is cooling, so the limit on A blocks the task with an armed retry.
    await stacks.harnessStacks.setLimitState(b, {
      reason: "quota", resetAtMs: Date.now() + 3_600_000, message: "usage limit", source: "claude-api-error",
    });
    const task = makeTask(a, `no tools yet ${FAKE_CLAUDE_LIMIT_CLEAN_PROMPT_MARKER}`);
    const folded = "also update the docs";
    const prevObserved = orch.__setHarnessLimitObservedHookForTest((hooked, runId) => {
      if (hooked !== task.id) return;
      db.runs.appendEvent(runId, "user", folded);
    });
    let firstRunId = "";
    try {
      const started = await orch.startTask(task.id);
      firstRunId = (started as { runId: string }).runId;
      await waitFor(() => db.tasks.get(task.id)?.harnessState?.allExhausted != null);
    } finally {
      orch.__setHarnessLimitObservedHookForTest(prevObserved);
    }
    const ex = db.tasks.get(task.id)!.harnessState!.allExhausted!;
    expect(ex.cleanRetryOf).toBe(firstRunId);
    expect(ex.memberReasons?.map((r) => r.harnessId).sort()).toEqual([a, b].sort());
    expect(db.tasks.get(task.id)!.backlog).toHaveLength(0);

    expect(await orch.cancelHarnessRetryForTask(task.id, "cancelled for test")).toBe(true);
    expect(db.tasks.get(task.id)!.backlog.map((i) => i.text)).toEqual([folded]);
    expect(db.tasks.get(task.id)!.harnessState?.allExhausted ?? null).toBeNull();
    // Nothing left to stash a second time.
    expect(await orch.cancelHarnessRetryForTask(task.id)).toBe(false);
    expect(db.tasks.get(task.id)!.backlog).toHaveLength(1);
    // The blocked outcome wrote exactly one history row.
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["blocked"]);
    await stacks.harnessStacks.clearLimitState(b);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("wave 3 review fixes", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("M2: a throw while resuming an interrupted swap at boot blocks the card instead of leaving it running", async () => {
    const a = alias("m2-a");
    const b = alias("m2-b");
    const stack = await stacks.harnessStacks.create({ label: "m2", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "running" });
    const oldRun = insertRun(task.id, a, { status: "running", endedAt: null, exitCode: null });
    db.tasks.update(task.id, { runId: oldRun });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [a],
      pendingSwap: { from: a, to: b, reason: "quota", runId: oldRun, startedAt: Date.now() },
      allExhausted: null, lastMove: null,
    });
    await orch.reconcileOrphans();
    const prev = orch.__setHarnessSwapSpawnHookForTest(() => {
      throw new Error("EACCES: synthetic transfer failure");
    });
    try {
      await orch.reconcilePendingHarnessSwaps();
    } finally {
      orch.__setHarnessSwapSpawnHookForTest(prev);
    }
    const after = db.tasks.get(task.id)!;
    expect(after.column).toBe("blocked");
    expect(after.harnessState?.pendingSwap ?? null).toBeNull();
    expect(db.runs.get(oldRun)!.status).toBe("failed");
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["blocked"]);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("S1: a Stop during an account switch copy does not leak into the next limit swap", async () => {
    const a = alias("s1-a");
    const b = alias("s1-b");
    const stack = await stacks.harnessStacks.create({ label: "s1", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, `work ${FAKE_CLAUDE_LIMIT_PROMPT_MARKER}`, { column: "review" });
    const prior = insertRun(task.id, a);
    db.tasks.update(task.id, { runId: prior });
    expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(true);
    expect(await orch.cancelRun(prior)).toBe(true);
    await orch.releaseTaskAccountSwitch(task.id);
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "100";
    try {
      expect(await orch.startTask(task.id)).toHaveProperty("runId");
      await waitFor(() => {
        const rows = db.runs.listForTask(task.id);
        return rows.length >= 3 && rows.every((r) => r.status !== "running");
      });
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
    }
    const rows = [...db.runs.listForTask(task.id)].sort((x, y) => x.startedAt - y.startedAt);
    expect(rows).toHaveLength(3);
    expect(rows[2]!.agent).toBe(b);
    expect(rows[2]!.origin).toBe("harness-swap");
    expect(rows[1]!.status).toBe("failed");
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("S4: a scheduled switch waits for background agents, then applies; Stop drops it", async () => {
    const { settleSubagentById } = await import("./claude-subagents.ts");
    const a = alias("s4-a");
    const b = alias("s4-b");
    const stack = await stacks.harnessStacks.create({ label: "s4", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p");
    const runId = insertRun(task.id, a, { status: "succeeded", claudeSessionId: `s4-${task.id}` });
    db.tasks.update(task.id, { runId, column: "running" });
    const subagentId = `agent-${randomUUID()}`;
    db.subagents.insertIfAbsent({
      id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
      description: "background review", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
      status: "running", startedAt: Date.now() - 1000, endedAt: null,
    } as never);
    // Held by background agents: the request is refused up front...
    let refusal: unknown = null;
    try {
      await orch.switchTaskAccountNow(task.id);
    } catch (err) {
      refusal = err;
    }
    expect((refusal as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code).toBe("background-agents");
    // ...but one scheduled earlier (turn live) is kept when the turn ends held.
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      scheduledSwitch: { requestedAt: Date.now() },
    });
    expect(await settleSubagentById(subagentId, "completed", "receipt")).toBe(true);
    await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    expect(db.tasks.get(task.id)!.agent).toBe(b);
    expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("S5: a message arriving during a switch-now move is held and delivered, not refused", async () => {
    const a = alias("s5-a");
    const b = alias("s5-b");
    const stack = await stacks.harnessStacks.create({ label: "s5", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "review" });
    const prior = insertRun(task.id, a);
    db.tasks.update(task.id, { runId: prior });
    const switching = orch.switchTaskAccountNow(task.id);
    const sent = await orch.sendInput(prior, "handoff reminder", { bounded: false, typed: true });
    expect(sent.delivered).toBe(true);
    // Held under the switch's claim, and still the person's text when it goes.
    const { listAllForTask } = await import("./queued-inputs.ts");
    const held = (await listAllForTask(task.id)).filter((m) => m.raw === "handoff reminder");
    expect(held.map((m) => [m.source, m.typed])).toEqual([["swap-hold", true]]);
    await switching;
    await waitFor(() => db.runs.listForTask(task.id).length >= 2 || db.tasks.get(task.id)!.backlog.length > 0);
    const rowsAfter = db.runs.listForTask(task.id);
    const backlog = db.tasks.get(task.id)!.backlog;
    // Delivered through the ordinary path after the move (a new turn on B), or,
    // if that path declined, kept in the tray: never lost or refused.
    expect(rowsAfter.length >= 2 || backlog.some((i) => i.text === "handoff reminder")).toBe(true);
    expect(db.tasks.get(task.id)!.agent).toBe(b);
    await waitFor(() => db.runs.listForTask(task.id).every((r) => r.status !== "running"));
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Phase 6 TT-D additions (docs/plans/harness-stacks-fix-round.md D12, Phase 5
// review decisions): the refusals and settlement paths not covered above.
// ---------------------------------------------------------------------------

describe.skipIf(AGETOR_WINDOWS_SKIP)("refusals with per-member reasons and in-memory windows (TT-D)", () => {
  async function refusal(taskId: string): Promise<InstanceType<typeof orch.SwitchAccountRefusedError> | null> {
    try {
      await orch.switchTaskAccountNow(taskId);
      return null;
    } catch (err) {
      return err as InstanceType<typeof orch.SwitchAccountRefusedError>;
    }
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("no-usable-member: every other account is unusable, and the reasons name them", async () => {
    const a = alias("nu-a");
    const b = alias("nu-b");
    const stack = await stacks.harnessStacks.create({ label: "nu", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "review" });
    db.harnesses.setEnabled(b, false);
    try {
      const err = await refusal(task.id);
      expect(err).toBeInstanceOf(orch.SwitchAccountRefusedError);
      expect(err!.body.code).toBe("no-usable-member");
      expect(err!.body.reasons?.some((r) => r.harnessId === b && r.reason === "disabled")).toBe(true);
      expect(err!.body.error).toContain("disabled");
      // Refused up front: nothing scheduled, nothing moved, no history.
      expect(db.tasks.get(task.id)!.agent).toBe(a);
      expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();
      expect((await events(stack.id)).filter((e) => e.taskId === task.id)).toHaveLength(0);
    } finally {
      db.harnesses.setEnabled(b, true);
    }
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("busy while the limit settlement's swap window is open, and nothing is scheduled", async () => {
    const a = alias("busyw-a");
    const b = alias("busyw-b");
    const stack = await stacks.harnessStacks.create({ label: "busyw", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, `work ${FAKE_CLAUDE_LIMIT_PROMPT_MARKER}`);
    let inWindow: InstanceType<typeof orch.SwitchAccountRefusedError> | null = null;
    const prev = orch.__setHarnessSwapSettleHookForTest(async (hooked, _runId, phase) => {
      // The earliest point of the window: no pendingSwap yet, so only the
      // in-memory window itself can refuse (a scheduled switch here would be
      // rewritten away by the swap's state writes).
      if (hooked !== task.id || phase !== "settle") return;
      orch.__setHarnessSwapSettleHookForTest(null);
      inWindow = await refusal(task.id);
    });
    try {
      expect(await orch.startTask(task.id)).toHaveProperty("runId");
      await waitFor(() => inWindow !== null);
      await waitFor(() => db.runs.listForTask(task.id).length >= 2 && db.runs.listForTask(task.id).every((r) => r.status !== "running"));
    } finally {
      orch.__setHarnessSwapSettleHookForTest(prev);
    }
    expect(inWindow).not.toBeNull();
    expect((inWindow as unknown as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code).toBe("busy");
    expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();
    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("busy while the boot swap claim is held", async () => {
    const a = alias("busyb-a");
    const b = alias("busyb-b");
    const stack = await stacks.harnessStacks.create({ label: "busyb", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "work", { column: "running" });
    const oldRun = insertRun(task.id, a, { status: "running", endedAt: null, exitCode: null });
    db.tasks.update(task.id, { runId: oldRun });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [a],
      pendingSwap: { from: a, to: b, reason: "quota", runId: oldRun, startedAt: Date.now() },
      allExhausted: null, lastMove: null,
    });
    await orch.reconcileOrphans();
    let during: InstanceType<typeof orch.SwitchAccountRefusedError> | null = null;
    const prev = orch.__setHarnessSwapSpawnHookForTest(async (hooked) => {
      if (hooked !== task.id) return;
      orch.__setHarnessSwapSpawnHookForTest(null);
      during = await refusal(task.id);
    });
    try {
      await orch.reconcilePendingHarnessSwaps();
      await waitFor(() => db.runs.listForTask(task.id).length >= 2 && db.runs.listForTask(task.id).every((r) => r.status !== "running"));
    } finally {
      orch.__setHarnessSwapSpawnHookForTest(prev);
    }
    expect(during).not.toBeNull();
    expect((during as unknown as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code).toBe("busy");
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch is performed when the turn FAILS (TT-D)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a turn that ends failed moves the task to the next account, as a `scheduled` row", async () => {
    const a = alias("fail-a");
    const b = alias("fail-b");
    const stack = await stacks.harnessStacks.create({ label: "fail", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "plain work");
    process.env.AGETOR_FAKE_CLAUDE_SESSION_DIED = "1";
    process.env.AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS = "400";
    try {
      expect(await orch.startTask(task.id)).toHaveProperty("runId");
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      // The request goes with the move's last write, after the account has changed.
      await waitFor(() => db.tasks.get(task.id)?.agent === b && !db.tasks.get(task.id)?.harnessState?.scheduledSwitch);
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_SESSION_DIED;
      delete process.env.AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS;
    }
    const first = [...db.runs.listForTask(task.id)].sort((x, y) => x.startedAt - y.startedAt)[0]!;
    expect(first.status).not.toBe("succeeded");
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    const rows = (await events(stack.id)).filter((e) => e.taskId === task.id);
    expect(rows.map((r) => r.trigger)).toEqual(["scheduled"]);
    // Not a limit: no cooldown, nothing marked tried.
    expect(await stacks.harnessStacks.getLimitState(a)).toBeNull();
    expect(after.harnessState?.tried ?? []).toEqual([]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Review fixes: an account no longer in its stack (S6), a scheduled switch
// left waiting after its turn ended (S7), the boot `manual` label.
// ---------------------------------------------------------------------------

describe.skipIf(AGETOR_WINDOWS_SKIP)("an account removed from its stack (S6)", () => {
  async function orphanedTask(prefix: string, extra: Partial<Task> = {}) {
    const a = alias(`${prefix}-a`);
    const b = alias(`${prefix}-b`);
    const c = alias(`${prefix}-c`);
    const stack = await stacks.harnessStacks.create({ label: prefix, kind: "claude-code", members: [a, b, c] });
    const task = makeTask(a, "work", { column: "review", ...extra });
    const prior = insertRun(task.id, a);
    db.tasks.update(task.id, { runId: prior });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 3, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
    });
    // The task's account leaves the stack; the task still resolves to it
    // through its recorded state.
    await stacks.harnessStacks.update(stack.id, { members: [b, c] });
    expect((await stacks.harnessStacks.resolveForTask(db.tasks.get(task.id)!))?.orphaned).toBe(true);
    return { a, b, c, stack, task, prior };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a switch is refused not-in-stack instead of a silent fresh start", async () => {
    const { a, stack, task } = await orphanedTask("s6");
    let refusal: unknown = null;
    try {
      await orch.switchTaskAccountNow(task.id);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(orch.SwitchAccountRefusedError);
    expect((refusal as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code).toBe("not-in-stack");
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(a);
    expect(after.harnessState?.pendingSwap ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id)).toHaveLength(0);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch is dropped with a status line, not applied", async () => {
    const { a, stack, task, prior } = await orphanedTask("s6sched");
    db.tasks.setHarnessState(task.id, {
      ...db.tasks.get(task.id)!.harnessState!, scheduledSwitch: { requestedAt: Date.now() },
    });
    await orch.reconcilePendingHarnessSwaps();
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(a);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(db.runs.events(prior).some((e) => e.stream === "status" && e.data.includes("no longer in a stack with a backup account"))).toBe(true);
    expect((await events(stack.id)).filter((e) => e.taskId === task.id)).toHaveLength(0);
    await stacks.harnessStacks.delete(stack.id);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch left waiting after its turn ended (S7)", () => {
  const statusOf = (runId: string) => db.runs.events(runId).filter((e) => e.stream === "status").map((e) => e.data);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a FAILED turn whose background agents were still running switches once they finish", async () => {
    const { settleSubagentById } = await import("./claude-subagents.ts");
    const a = alias("s7bg-a");
    const b = alias("s7bg-b");
    const stack = await stacks.harnessStacks.create({ label: "s7bg", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p");
    // The turn ended in an API error (failed, card blocked) while a background
    // agent kept running, so its turn end deferred the switch to the agents.
    const runId = insertRun(task.id, a, { status: "failed", exitCode: 1, claudeSessionId: `s7bg-${task.id}` });
    db.tasks.update(task.id, { runId, column: "blocked" });
    const subagentId = `agent-${randomUUID()}`;
    db.subagents.insertIfAbsent({
      id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
      description: "background review", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
      status: "running", startedAt: Date.now() - 1000, endedAt: null,
    } as never);
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      scheduledSwitch: { requestedAt: Date.now() },
    });
    expect(await settleSubagentById(subagentId, "completed", "receipt")).toBe(true);
    await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  /** Run a fake turn, schedule a switch, and hold a claim on the task across
   *  the turn end: the turn end leaves the request to the claim holder. */
  async function turnEndsUnderClaim(prefix: string) {
    const a = alias(`${prefix}-a`);
    const b = alias(`${prefix}-b`);
    const stack = await stacks.harnessStacks.create({ label: prefix, kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "plain work");
    let runId = "";
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "600";
    try {
      const started = await orch.startTask(task.id);
      runId = (started as { runId: string }).runId;
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      // The real claim refuses while the run is live (review S3), so stand in
      // for the claim holder with a seam taken while the turn is running.
      expect(orch.__testing.holdSwitchClaimForTest(task.id)).toBe(true);
      expect(db.runs.get(runId)!.status).toBe("running");
      await waitFor(() => db.runs.get(runId)?.status !== "running");
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
    }
    // Give the settle chain past the turn end a moment: the request must still
    // be there, on the old account.
    await waitFor(() => statusOf(runId).some((l) => l.startsWith("exit:")));
    await Bun.sleep(50);
    expect(db.runs.get(runId)!.status).toBe("succeeded");
    expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch).toBeTruthy();
    expect(db.tasks.get(task.id)!.agent).toBe(a);
    return { a, b, stack, task, runId };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("the start holding the task at the turn end ends without a run: the switch is applied then", async () => {
    const { b, stack, task } = await turnEndsUnderClaim("s7claim");
    await orch.releaseTaskAccountSwitch(task.id);
    await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(after.harnessState?.lastMove?.reason).toBe("switch-now");
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a start holding the task that fails before minting a run applies it; a Stop on that start drops it", async () => {
    for (const stop of [false, true]) {
      const { a, b, stack, task, runId } = await turnEndsUnderClaim(stop ? "s7stop" : "s7pre");
      // Hand the task from the stand-in claim to a real start, in the same
      // tick, and hold that start in its pre-flight (the teardown queue).
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      void orch.__enqueueTeardownForTest(task.id, task.workdir, () => gate);
      // Worktree isolation on a folder that is no git repo: the start fails
      // its workdir pre-flight, after the claim and before any run exists.
      db.tasks.update(task.id, { isolation: "worktree" });
      await orch.releaseTaskAccountSwitch(task.id);
      const starting = orch.startTask(task.id);
      // Nothing is live, so a Stop lands on the start's claim.
      if (stop) expect(await orch.cancelLiveRunOfTask(task.id)).toBe(true);
      release();
      const result = await starting;
      expect(result).toHaveProperty("error");
      expect((result as { error: string }).error).toContain("not inside a git repo");
      expect(db.runs.listForTask(task.id)).toHaveLength(1);
      if (stop) {
        await waitFor(() => db.tasks.get(task.id)?.harnessState?.scheduledSwitch == null);
        expect(db.tasks.get(task.id)!.agent).toBe(a);
        expect(statusOf(runId).some((l) => l.includes("scheduled account switch cancelled (stopped)"))).toBe(true);
        expect((await events(stack.id)).filter((e) => e.taskId === task.id && e.trigger === "scheduled")).toHaveLength(0);
      } else {
        await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
        expect(db.tasks.get(task.id)!.agent).toBe(b);
        expect((await events(stack.id)).filter((e) => e.taskId === task.id && e.trigger === "scheduled")).toHaveLength(1);
      }
      expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();
      await stacks.harnessStacks.delete(stack.id);
    }
  }, 40_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot completion of an interrupted switch-now (label)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("an idle `manual` switch-now finished at boot keeps the switch-now label; a plain manual switch does not", async () => {
    for (const switchNow of ["manual", undefined] as const) {
      const a = alias(`bootlbl-${switchNow ?? "plain"}-a`);
      const b = alias(`bootlbl-${switchNow ?? "plain"}-b`);
      const stack = await stacks.harnessStacks.create({ label: "bootlbl", kind: "claude-code", members: [a, b] });
      // The row update landed on the destination before the restart.
      const task = makeTask(b, "work", { column: "review" });
      const prior = insertRun(task.id, a);
      db.tasks.update(task.id, { runId: prior });
      db.tasks.setHarnessState(task.id, {
        stackId: stack.id, position: 1, count: 2, tried: [], allExhausted: null, lastMove: null,
        pendingSwap: {
          from: a, to: b, reason: "quota", runId: prior, startedAt: Date.now(), manual: true,
          ...(switchNow ? { switchNow } : {}),
        },
      });
      await orch.reconcilePendingHarnessSwaps();
      const after = db.tasks.get(task.id)!;
      expect(after.agent).toBe(b);
      expect(after.harnessState?.pendingSwap ?? null).toBeNull();
      expect(after.harnessState?.lastMove).toMatchObject({
        from: a, to: b, reason: switchNow ? "switch-now" : "manual-switch",
      });
      expect(after.harnessState?.tried ?? []).toEqual([]);
      expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["boot-resume"]);
      expect(await stacks.harnessStacks.getLimitState(a)).toBeNull();
      await stacks.harnessStacks.delete(stack.id);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a limit settlement that throws before consuming a scheduled switch (S7)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("drops the request with a status line instead of leaving it for a later turn", async () => {
    const a = alias("s7throw-a");
    const b = alias("s7throw-b");
    const stack = await stacks.harnessStacks.create({ label: "s7throw", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, `work ${FAKE_CLAUDE_LIMIT_PROMPT_MARKER}`);
    // The earliest point of the settlement, before the request is consumed.
    const prev = orch.__setHarnessSwapSettleHookForTest((hooked, _runId, phase) => {
      if (hooked !== task.id || phase !== "settle") return;
      orch.__setHarnessSwapSettleHookForTest(null);
      throw new Error("synthetic settlement failure");
    });
    let runId = "";
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "300";
    try {
      runId = ((await orch.startTask(task.id)) as { runId: string }).runId;
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      await waitFor(() => db.tasks.get(task.id)?.column === "blocked");
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
      orch.__setHarnessSwapSettleHookForTest(prev);
    }
    const after = db.tasks.get(task.id)!;
    expect(after.column).toBe("blocked");
    expect(after.agent).toBe(a);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    const lines = db.runs.events(runId).filter((e) => e.stream === "status").map((e) => e.data);
    expect(lines.some((l) => l.includes("switching accounts failed: synthetic settlement failure"))).toBe(true);
    expect(lines.some((l) => l.includes("scheduled account switch dropped: the account switch after the limit failed"))).toBe(true);
    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a background agent settling inside the turn-end pump (S7 race)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the turn-end path applies the scheduled switch, not the subagent release edge", async () => {
    const { settleSubagentById } = await import("./claude-subagents.ts");
    const a = alias("s7pump-a");
    const b = alias("s7pump-b");
    const stack = await stacks.harnessStacks.create({ label: "s7pump", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "plain work");
    const subagentId = `agent-${randomUUID()}`;
    // Whether the account-switch claim was free right after the last
    // background agent settled inside the done handler: if the release edge
    // had applied the switch there, it would hold the claim (without the
    // turn-end ordering) and the turn end could not claim it.
    let claimFreeAfterRelease: boolean | null = null;
    const prev = orch.__setTurnSettlePumpHookForTest((hooked) => {
      if (hooked !== task.id) return;
      orch.__setTurnSettlePumpHookForTest(null);
      void (async () => {
        await settleSubagentById(subagentId, "completed", "receipt");
        claimFreeAfterRelease = await orch.claimTaskForAccountSwitch(task.id);
        if (claimFreeAfterRelease) await orch.releaseTaskAccountSwitch(task.id);
      })().catch((e) => console.error("[test] deferred hook failed:", e));
    });
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "500";
    try {
      const runId = ((await orch.startTask(task.id)) as { runId: string }).runId;
      db.subagents.insertIfAbsent({
        id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
        description: "background review", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
        status: "running", startedAt: Date.now(), endedAt: null,
      } as never);
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
      orch.__setTurnSettlePumpHookForTest(prev);
    }
    expect(claimFreeAfterRelease as boolean | null).toBe(true);
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a FAILED turn's background agents hold a scheduled switch at boot (M2, Q1)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("boot leaves the request alone until the agent finishes, then its release edge applies it", async () => {
    const { settleSubagentById } = await import("./claude-subagents.ts");
    const a = alias("m2boot-a");
    const b = alias("m2boot-b");
    const stack = await stacks.harnessStacks.create({ label: "m2boot", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p");
    // The turn failed with an API error (card blocked) while a background
    // agent kept running; the core then restarted with the request persisted.
    const runId = insertRun(task.id, a, { status: "failed", exitCode: 1, claudeSessionId: `m2boot-${task.id}` });
    db.tasks.update(task.id, { runId, column: "blocked" });
    const subagentId = `agent-${randomUUID()}`;
    db.subagents.insertIfAbsent({
      id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
      description: "background review", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
      status: "running", startedAt: Date.now() - 1000, endedAt: null,
    } as never);
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      scheduledSwitch: { requestedAt: Date.now() },
    });
    await orch.reconcilePendingHarnessSwaps();
    await Bun.sleep(50);
    expect(db.tasks.get(task.id)!.agent).toBe(a);
    expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch).toBeTruthy();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id)).toHaveLength(0);
    // Every other path treats it the same: no claim, no switch-now.
    expect(await orch.backgroundAgentsHoldTask(task.id)).toBe(true);
    expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(false);
    let refusal: unknown = null;
    try {
      await orch.switchTaskAccountNow(task.id);
    } catch (err) {
      refusal = err;
    }
    expect((refusal as InstanceType<typeof orch.SwitchAccountRefusedError>).body.code).toBe("background-agents");

    expect(await settleSubagentById(subagentId, "completed", "receipt")).toBe(true);
    await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch survives until its move succeeds (S5)", () => {
  const statusOf = (runId: string) => db.runs.events(runId).filter((e) => e.stream === "status").map((e) => e.data);

  async function scheduledIdleTask(prefix: string) {
    const a = alias(`${prefix}-a`);
    const b = alias(`${prefix}-b`);
    const stack = await stacks.harnessStacks.create({ label: prefix, kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p", { column: "review" });
    const runId = insertRun(task.id, a);
    db.tasks.update(task.id, { runId });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      scheduledSwitch: { requestedAt: Date.now() },
    });
    return { a, b, stack, task, runId };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a move that throws after writing its intent drops the request WITH the failure line", async () => {
    const { a, stack, task, runId } = await scheduledIdleTask("s5throw");
    const prev = orch.__setScheduledSwitchHooksForTest({
      afterIntent: (id) => {
        if (id === task.id) throw new Error("synthetic move failure");
      },
    });
    try {
      await orch.reconcilePendingHarnessSwaps();
    } finally {
      orch.__setScheduledSwitchHooksForTest(prev);
    }
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(a);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(after.harnessState?.pendingSwap ?? null).toBeNull();
    expect(statusOf(runId).some((l) => l === "scheduled account switch failed: synthetic move failure")).toBe(true);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a crash right after the intent is written boots into a retry of the scheduled switch, not 'run the task to switch'", async () => {
    const { a, b, stack, task, runId } = await scheduledIdleTask("s5crash");
    // What a crash right after the intent write leaves on disk.
    let leftOnDisk: Task["harnessState"] | null = null;
    const prev = orch.__setScheduledSwitchHooksForTest({
      afterIntent: (id) => {
        if (id !== task.id) return;
        leftOnDisk = db.tasks.get(id)!.harnessState ?? null;
        throw new Error("crash stand-in");
      },
    });
    try {
      await orch.reconcilePendingHarnessSwaps();
    } finally {
      orch.__setScheduledSwitchHooksForTest(prev);
    }
    expect(leftOnDisk).toBeTruthy();
    expect(leftOnDisk!.pendingSwap).toMatchObject({ from: a, to: b, manual: true, switchNow: "scheduled" });
    expect(leftOnDisk!.scheduledSwitch).toBeTruthy();

    // The restart: the row is still on the source account with that state.
    db.tasks.update(task.id, { agent: a });
    db.tasks.setHarnessState(task.id, leftOnDisk);
    await orch.reconcilePendingHarnessSwaps();
    await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(after.harnessState?.pendingSwap ?? null).toBeNull();
    expect(after.harnessState?.lastMove?.reason).toBe("switch-now");
    const lines = statusOf(runId);
    expect(lines).toContain("the core restarted before the scheduled account switch started — it stays scheduled");
    expect(lines.some((l) => l.includes("run the task to switch"))).toBe(false);
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a boot completion of a row that already moved consumes the request, even when the copy fails: no second switch", async () => {
    for (const copyFails of [false, true]) {
      const tag = copyFails ? "s5fail" : "s5done";
      const a = alias(`${tag}-a`);
      const b = alias(`${tag}-b`);
      const c = alias(`${tag}-c`);
      const stack = await stacks.harnessStacks.create({ label: tag, kind: "claude-code", members: [a, b, c] });
      // The row already moved to b before the restart; the intent and the
      // scheduled request are both still recorded. A session id whose
      // transcript does not exist on the source account makes the copy fail.
      const task = makeTask(b, "p", { column: "review" });
      const prior = insertRun(task.id, a, copyFails ? { claudeSessionId: randomUUID() } : {});
      db.tasks.update(task.id, { runId: prior });
      db.tasks.setHarnessState(task.id, {
        stackId: stack.id, position: 1, count: 3, tried: [], allExhausted: null, lastMove: null,
        pendingSwap: { from: a, to: b, reason: "quota", runId: prior, startedAt: Date.now(), manual: true, switchNow: "scheduled" },
        scheduledSwitch: { requestedAt: Date.now() },
      });
      await orch.reconcilePendingHarnessSwaps();
      await Bun.sleep(50);
      const after = db.tasks.get(task.id)!;
      expect(after.agent).toBe(b);
      expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
      const rows = (await events(stack.id)).filter((e) => e.taskId === task.id);
      expect(rows.map((e) => e.trigger)).toEqual(["boot-resume"]);
      if (copyFails) {
        expect(rows[0]!.continuation).toBe("restarted");
        expect(db.runs.events(prior).some((e) => e.stream === "status" && e.data.includes("starting fresh there"))).toBe(true);
      }
      await stacks.harnessStacks.delete(stack.id);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("waiting-switch settle edges (N1, N6)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("N1: a throw settling the switch on a claim release is logged, not left as an uncaught microtask error", async () => {
    const a = alias("n1-a");
    const b = alias("n1-b");
    const stack = await stacks.harnessStacks.create({ label: "n1", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p", { column: "review" });
    db.tasks.update(task.id, { runId: insertRun(task.id, a) });
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      scheduledSwitch: { requestedAt: Date.now() },
    });
    const warned: string[] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(" ")); };
    const prev = orch.__setScheduledSwitchHooksForTest({
      waitingSettle: (id) => {
        if (id === task.id) throw new Error("synthetic settle failure");
      },
    });
    try {
      expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(true);
      await orch.releaseTaskAccountSwitch(task.id);
      await Bun.sleep(20);
    } finally {
      orch.__setScheduledSwitchHooksForTest(prev);
      console.warn = realWarn;
    }
    expect(warned.some((w) => w.includes(`settling a waiting account switch for ${task.id} failed`) && w.includes("synthetic settle failure"))).toBe(true);
    // Nothing moved; the request is still there for the next edge.
    expect(db.tasks.get(task.id)!.agent).toBe(a);
    expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch).toBeTruthy();
    await orch.cancelScheduledAccountSwitch(task.id);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("N6: background agents finishing during the follow-up drain: the settle's end applies the switch", async () => {
    const { settleSubagentById } = await import("./claude-subagents.ts");
    const a = alias("n6-a");
    const b = alias("n6-b");
    const stack = await stacks.harnessStacks.create({ label: "n6", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "plain work");
    const subagentId = `agent-${randomUUID()}`;
    let atDrain: { agent: string; deferred: boolean } | null = null;
    const prev = orch.__setScheduledSwitchHooksForTest({
      turnDrain: async (id, runId) => {
        if (id !== task.id) return;
        // The turn end deferred the switch to the agent; it finishes now,
        // inside the settling window, where every other edge must wait.
        atDrain = {
          agent: db.tasks.get(id)!.agent,
          deferred: db.runs.events(runId).some((e) => e.stream === "status" && e.data.includes("once the background agents finish")),
        };
        await settleSubagentById(subagentId, "completed", "receipt");
      },
    });
    process.env.AGETOR_FAKE_CLAUDE_TURN_MS = "500";
    try {
      const runId = ((await orch.startTask(task.id)) as { runId: string }).runId;
      db.subagents.insertIfAbsent({
        id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
        description: "background review", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
        status: "running", startedAt: Date.now(), endedAt: null,
      } as never);
      expect((await orch.switchTaskAccountNow(task.id)).status).toBe("scheduled");
      await waitFor(async () => db.tasks.get(task.id)?.agent === b && !await orch.isTaskRunLive(task.id));
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_TURN_MS;
      orch.__setScheduledSwitchHooksForTest(prev);
    }
    expect(atDrain as { agent: string; deferred: boolean } | null).toEqual({ agent: a, deferred: true });
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a FAILED turn's background agents are stopped and respected like a held task's (Q1)", () => {
  const statusOf = (runId: string) => db.runs.events(runId).filter((e) => e.stream === "status").map((e) => e.data);

  /** A stacked task whose last turn failed (card `blocked`) while one
   *  background agent kept running. */
  async function failedWithAgent(prefix: string, extra: { scheduled?: boolean; exhaustedAt?: number } = {}) {
    const a = alias(`${prefix}-a`);
    const b = alias(`${prefix}-b`);
    const stack = await stacks.harnessStacks.create({ label: prefix, kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p");
    const runId = insertRun(task.id, a, { status: "failed", exitCode: 1, claudeSessionId: `${prefix}-${task.id}` });
    db.tasks.update(task.id, { runId, column: "blocked" });
    const subagentId = `agent-${randomUUID()}`;
    db.subagents.insertIfAbsent({
      id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
      description: "background review", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
      status: "running", startedAt: Date.now() - 1000, endedAt: null,
    } as never);
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, lastMove: null,
      allExhausted: extra.exhaustedAt != null
        ? { at: extra.exhaustedAt, attempts: 0, max: 3, nextAttemptAt: extra.exhaustedAt, earliestResetAtMs: null, reason: "quota" }
        : null,
      ...(extra.scheduled ? { scheduledSwitch: { requestedAt: Date.now() } } : {}),
    });
    const agentRunning = () => db.subagents.hasRunning(task.id);
    return { a, b, stack, task, runId, subagentId, agentRunning };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop (cancelRun) interrupts the agents and drops a waiting scheduled switch; the card and run stay as the failure left them", async () => {
    const { a, stack, task, runId, agentRunning } = await failedWithAgent("q1stop", { scheduled: true });
    expect(await orch.cancelRun(runId)).toBe(true);
    expect(agentRunning()).toBe(false);
    const after = db.tasks.get(task.id)!;
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    expect(statusOf(runId)).toContain("scheduled account switch cancelled (stopped)");
    expect(after.column).toBe("blocked");
    expect(after.agent).toBe(a);
    expect(db.runs.get(runId)!.status).toBe("failed");
    // Nothing applies the dropped request once the agents are gone.
    await Bun.sleep(50);
    expect(db.tasks.get(task.id)!.agent).toBe(a);
    expect((await events(stack.id)).filter((e) => e.taskId === task.id)).toHaveLength(0);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("Stop also cancels an armed all-exhausted retry the failed turn left", async () => {
    const { stack, task, runId, agentRunning } = await failedWithAgent("q1stopretry", { exhaustedAt: Date.now() + 600_000 });
    expect(await orch.hasPendingHarnessRetry(task.id)).toBe(true);
    expect(await orch.cancelRun(runId)).toBe(true);
    expect(agentRunning()).toBe(false);
    expect(await orch.hasPendingHarnessRetry(task.id)).toBe(false);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("archive with stopRun interrupts the agents", async () => {
    const { stack, task, agentRunning } = await failedWithAgent("q1archive");
    const result = await orch.archiveTask(task.id, { force: true, stopRun: true });
    expect(result).not.toHaveProperty("error");
    expect(agentRunning()).toBe(false);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the claude death watch keeps probing the REPL while they run", async () => {
    const { setHeldSessionProbe } = await import("./claude-session-tailer.ts");
    const { stack, task, subagentId } = await failedWithAgent("q1probe");
    const probe = setHeldSessionProbe(null);
    setHeldSessionProbe(probe);
    expect(await probeNow(probe, task.id)).toBe(true);
    db.subagents.setStatus(subagentId, "completed", Date.now());
    expect(await probeNow(probe, task.id)).toBe(false);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a due all-exhausted retry is deferred instead of starting a turn that could drop the REPL", async () => {
    const { a, stack, task, subagentId } = await failedWithAgent("q1retry", { exhaustedAt: Date.now() });
    try {
      // The timer fires only for the persisted schedule it was armed for.
      failover.armAutoRetry(task.id, db.tasks.get(task.id)!.harnessState!.allExhausted!.nextAttemptAt);
      await Bun.sleep(300);
      expect(db.runs.listForTask(task.id)).toHaveLength(1);
      expect(db.tasks.get(task.id)!.agent).toBe(a);
      expect(await orch.hasPendingHarnessRetry(task.id)).toBe(true);
    } finally {
      failover.cancelAutoRetry(task.id);
      db.subagents.setStatus(subagentId, "completed", Date.now());
      await waitFor(async () => !await orch.isTaskRunLive(task.id), 3000);
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual prepare does not move the task off an unusable account while they run", async () => {
    const { a, stack, task } = await failedWithAgent("q1prepare");
    // The current account is disabled: without the agents a manual prepare
    // would move the task to the backup.
    db.harnesses.setEnabled(a, false);
    try {
      const result = await failover.prepareTaskHarness(task.id, { manual: true });
      expect(result).toEqual({ ok: true });
      expect(db.tasks.get(task.id)!.agent).toBe(a);
    } finally {
      db.harnesses.setEnabled(a, true);
      await stacks.harnessStacks.delete(stack.id);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("only a held card or a FAILED blocked one is held by its background agents (A1)", () => {
  /** A stacked task on `a` whose last run ended with `status` on a `column`
   *  card while one agent row (a background shell, a persistent monitor) is
   *  still `running`. */
  async function cardWithAgent(
    prefix: string,
    column: "ready" | "review" | "done" | "blocked",
    status: "cancelled" | "failed" | "succeeded",
    extra: { scheduled?: boolean } = {},
  ) {
    const a = alias(`${prefix}-a`);
    const b = alias(`${prefix}-b`);
    const stack = await stacks.harnessStacks.create({ label: prefix, kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p");
    const runId = insertRun(task.id, a, { status, exitCode: status === "succeeded" ? 0 : 1 });
    db.tasks.update(task.id, { runId, column });
    const subagentId = `agent-${randomUUID()}`;
    db.subagents.insertIfAbsent({
      id: subagentId, taskId: task.id, runId, parentKind: "subagent", agentType: "general-purpose",
      description: "npm run dev", spawnDepth: 1, sourcePath: path.join(DATA_DIR, `${subagentId}.jsonl`),
      status: "running", startedAt: Date.now() - 1000, endedAt: null,
    } as never);
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      ...(extra.scheduled ? { scheduledSwitch: { requestedAt: Date.now() } } : {}),
    });
    const done = async () => {
      db.subagents.setStatus(subagentId, "completed", Date.now());
      await stacks.harnessStacks.delete(stack.id);
    };
    return { a, b, stack, task, runId, subagentId, done };
  }

  const NOT_HELD = [
    ["ready", "cancelled"],
    ["ready", "failed"],
    ["review", "succeeded"],
    ["done", "succeeded"],
    ["blocked", "cancelled"],
  ] as const;

  test.skipIf(AGETOR_WINDOWS_SKIP)("Switch to next account moves a card whose turn was stopped (or that moved on) instead of refusing it", async () => {
    for (const [column, status] of NOT_HELD) {
      const { b, task, done } = await cardWithAgent(`a1now-${column}-${status}`, column, status);
      try {
        expect({ column, status, held: await orch.backgroundAgentsHoldTask(task.id) }).toEqual({ column, status, held: false });
        const result = await orch.switchTaskAccountNow(task.id);
        expect({ column, status, result: result.status }).toEqual({ column, status, result: "switched" });
        expect(db.tasks.get(task.id)!.agent).toBe(b);
      } finally {
        await done();
      }
    }
  }, 30_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a scheduled switch on a stopped card is applied when a claim on it is released", async () => {
    const { b, stack, task, done } = await cardWithAgent("a1claim", "ready", "cancelled", { scheduled: true });
    try {
      expect(await orch.claimTaskForAccountSwitch(task.id)).toBe(true);
      await orch.releaseTaskAccountSwitch(task.id);
      await waitFor(() => db.tasks.get(task.id)?.agent === b && !orch.isAccountSwitchUnderway(task.id));
      const after = db.tasks.get(task.id)!;
      expect(after.agent).toBe(b);
      expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
      expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    } finally {
      await done();
    }
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot applies a scheduled switch of a stopped card instead of waiting for its agent rows", async () => {
    const { b, stack, task, done } = await cardWithAgent("a1boot", "review", "succeeded", { scheduled: true });
    try {
      await orch.reconcilePendingHarnessSwaps();
      await waitFor(() => db.tasks.get(task.id)?.agent === b && !orch.isAccountSwitchUnderway(task.id));
      expect(db.tasks.get(task.id)!.agent).toBe(b);
      expect(db.tasks.get(task.id)!.harnessState?.scheduledSwitch ?? null).toBeNull();
      expect((await events(stack.id)).filter((e) => e.taskId === task.id).map((e) => e.trigger)).toEqual(["scheduled"]);
    } finally {
      await done();
    }
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a FAILED turn on a blocked card still holds, and the death watch probes it; a stopped card is not probed", async () => {
    const { setHeldSessionProbe } = await import("./claude-session-tailer.ts");
    const probe = setHeldSessionProbe(null);
    setHeldSessionProbe(probe);
    const failed = await cardWithAgent("a1failed", "blocked", "failed");
    const stopped = await cardWithAgent("a1stopped", "ready", "cancelled");
    try {
      expect(await orch.backgroundAgentsHoldTask(failed.task.id)).toBe(true);
      expect(await probeNow(probe, failed.task.id)).toBe(true);
      expect(await orch.claimTaskForAccountSwitch(failed.task.id)).toBe(false);
      expect(await orch.backgroundAgentsHoldTask(stopped.task.id)).toBe(false);
      expect(await probeNow(probe, stopped.task.id)).toBe(false);
      // The user drags the failed card on: nothing on it offers a Stop any
      // more, so it no longer holds either.
      db.tasks.update(failed.task.id, { column: "ready" });
      expect(await orch.backgroundAgentsHoldTask(failed.task.id)).toBe(false);
    } finally {
      await failed.done();
      await stopped.done();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the held-session probe is one worker call per tick and returns no Task row (review S4)", async () => {
    const { setHeldSessionProbe } = await import("./claude-session-tailer.ts");
    const probe = setHeldSessionProbe(null);
    setHeldSessionProbe(probe);
    const { spyOn } = await import("bun:test");
    const rpc = (await import("./db-rpc.ts")).getDbRpc();
    const failed = await cardWithAgent("s4probe", "blocked", "failed");
    const seen: string[] = [];
    const results: unknown[] = [];
    const realCall = rpc.call.bind(rpc);
    const realOp = rpc.op.bind(rpc);
    const callSpy = spyOn(rpc, "call").mockImplementation(((m: string, meth: string, a: unknown[]) => {
      seen.push(`${m}.${meth}`);
      return realCall(m, meth, a);
    }) as never);
    const opSpy = spyOn(rpc, "op").mockImplementation((async (name: string, a: unknown[]) => {
      seen.push(name);
      const r = await realOp(name as never, a as never);
      results.push(r);
      return r;
    }) as never);
    try {
      // Two ticks: the first starts the read, the second sees its answer.
      probe!(failed.task.id);
      await orch.__heldProbeSettledForTest(failed.task.id);
      expect(probe!(failed.task.id)).toBe(true);
      await orch.__heldProbeSettledForTest(failed.task.id);
      // Exactly one DB call per tick, and it is the boolean-sized op.
      expect(seen).toEqual(["orchestrator.backgroundHold", "orchestrator.backgroundHold"]);
      for (const r of results) expect(Object.keys(r as object).sort()).toEqual(["failedRunId", "held"]);
    } finally {
      callSpy.mockRestore();
      opSpy.mockRestore();
      await failed.done();
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a restart before a switch-now move started keeps a carried scheduled request (A4)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual switch-now intent carrying a scheduled request says it stays scheduled, and boot applies it", async () => {
    const a = alias("a4-a");
    const b = alias("a4-b");
    const stack = await stacks.harnessStacks.create({ label: "a4", kind: "claude-code", members: [a, b] });
    const task = makeTask(a, "p", { column: "review" });
    const runId = insertRun(task.id, a);
    db.tasks.update(task.id, { runId });
    // What a crash right after the intent write of an idle "Switch to next
    // account" leaves when a scheduled request was recorded too: the row is
    // still on the source account.
    db.tasks.setHarnessState(task.id, {
      stackId: stack.id, position: 0, count: 2, tried: [], allExhausted: null, lastMove: null,
      pendingSwap: { from: a, to: b, reason: "quota", runId, startedAt: Date.now(), manual: true, switchNow: "manual" },
      scheduledSwitch: { requestedAt: Date.now() },
    });
    await orch.reconcilePendingHarnessSwaps();
    await waitFor(() => db.tasks.get(task.id)?.agent === b && !orch.isAccountSwitchUnderway(task.id));
    const after = db.tasks.get(task.id)!;
    expect(after.agent).toBe(b);
    expect(after.harnessState?.scheduledSwitch ?? null).toBeNull();
    const lines = db.runs.events(runId).filter((e) => e.stream === "status").map((e) => e.data);
    expect(lines).toContain(
      "the core restarted before the account switch started — the switch to the next account scheduled for this task stays scheduled",
    );
    expect(lines.some((l) => l.includes("run the task to switch"))).toBe(false);
    await stacks.harnessStacks.delete(stack.id);
  }, 20_000);
});

// A `running` row left here is read by the files after this one (boot reconcile, the daemon's idle check).
afterAll(() => dropNewTasks?.());
