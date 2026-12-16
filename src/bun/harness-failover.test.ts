// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Failover engine decisions (T08): the lap/wrap planner and all-exhausted
// persistence/cap. Timers are not fired here — the boot/handoff behaviour is
// exercised by the orchestrator suite and the boot reconcile is read-only.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

process.env.AGETOR_DATA_DIR ??= mkdtempSync(path.join(tmpdir(), "agetor-failover-"));

type Db = typeof import("./db.ts");
type Fo = typeof import("./harness-failover.ts");
let dbm: Db;
let fo: Fo;
let stacks: typeof import("./harness-stacks.ts");
let restore: () => void;
let savedClaudeBin: string | undefined;
let prevHooks: import("./harness-failover.ts").FailoverHooks | null = null;
const seededTaskIds: string[] = [];

// Only the rows this file adds are dropped at the end: a blanket delete hides what earlier files left, or exposes it, by order (N34).
let dropNewTasks: (() => void) | undefined;
beforeAll(async () => {
  dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks((await import("./db.ts")).db);
});

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  savedClaudeBin = process.env.AGETOR_CLAUDE_BIN;
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
  dbm = await import("./db.ts");
  fo = await import("./harness-failover.ts");
  stacks = await import("./harness-stacks.ts");
  restore = (await import("./test-harness-state.ts")).snapshotHarnessState();
  // `rearmAutoRetries` walks every task in the shared test DB and arms real
  // timers. No-op hooks for the whole file: a timer that fires (here or for
  // another file's row) must never reach the orchestrator's real retry
  // handler from this suite (review S25).
  prevHooks = fo.setHarnessFailoverHooks({ onAutoRetry: async () => {}, onReconcileSwap: async () => {} });
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  // Drop every schedule this file seeded, then every timer it armed, BEFORE
  // the real hooks come back.
  for (const id of seededTaskIds) {
    const state = dbm.tasks.get(id)?.harnessState;
    if (state?.allExhausted || state?.pendingSwap) {
      dbm.tasks.setHarnessState(id, { ...state, allExhausted: null, pendingSwap: null });
    }
  }
  fo.stopAllAutoRetryTimers();
  fo.setHarnessFailoverHooks(prevHooks);
  restore();
  if (savedClaudeBin === undefined) delete process.env.AGETOR_CLAUDE_BIN;
  else process.env.AGETOR_CLAUDE_BIN = savedClaudeBin;
});

let seq = 0;
function account(): string {
  seq++;
  const id = `fo-${seq}`;
  const home = path.join(process.env.AGETOR_DATA_DIR!, "homes", id);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, ".credentials.json"), "{}");
  dbm.harnesses.insert({ id, kind: "claude-code", label: id, home, env: {} } as never);
  return id;
}

function makeTask(agent: string): string {
  const id = randomUUID();
  dbm.tasks.insert({
    id, title: "fo", prompt: "p", agent, workdir: "/tmp", isolation: "none", taskType: "task",
    branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null,
    mode: null, model: "sonnet-4.6", effort: "high", speed: "off", maxMode: false,
    opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null,
    column: "ready", runId: null, createdAt: Date.now(), updatedAt: Date.now(), archivedAt: null,
  } as never);
  seededTaskIds.push(id);
  return id;
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("planNextMember", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("walks forward, skips a cooling member, wraps once", async () => {
    const a = account();
    const b = account();
    const c = account();
    const stack = await stacks.harnessStacks.create({ label: "fo", kind: "claude-code", members: [a, b, c] });
    const task = dbm.tasks.get(makeTask(a))!;
    await stacks.harnessStacks.setLimitState(b, {
      reason: "quota", resetAtMs: Date.now() + 60_000, message: "x", source: "claude-pane",
    });
    const plan = await fo.planNextMember(task);
    expect(plan.kind).toBe("next");
    if (plan.kind === "next") expect(plan.member.harnessId).toBe(c);
    await stacks.harnessStacks.clearLimitState(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a non-stack task has no usable member", async () => {
    const plan = await fo.planNextMember(dbm.tasks.get(makeTask(account()))!);
    expect(plan.kind).toBe("none-usable");
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a one-member stack is inert for retries", async () => {
    const a = account();
    const stack = await stacks.harnessStacks.create({ label: "one-member", kind: "claude-code", members: [a] });
    const taskId = makeTask(a);
    const plan = await fo.planRetryMember(dbm.tasks.get(taskId)!, { now: Date.now() });
    expect(plan.kind).toBe("none-usable");
    if (plan.kind === "none-usable") expect(plan.reasons[0]?.reason).toContain("fewer than two");
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a retry skips a still-cooling current account and resumes the current one after its reset", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "retry-target", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    const resetAt = now + 60_000;
    await stacks.harnessStacks.setLimitState(a, {
      reason: "quota", resetAtMs: resetAt, message: "x", source: "claude-pane",
    }, now);

    // The reset has not arrived: never target A again; walk to B.
    const cooling = await fo.planRetryMember(dbm.tasks.get(taskId)!, { now: now + 1000 });
    expect(cooling.kind).toBe("next");
    if (cooling.kind === "next") expect(cooling.member.harnessId).toBe(b);

    // After the reset, the current account is the preferred retry target so
    // the existing provider session can be resumed in place.
    const reset = await fo.planRetryMember(dbm.tasks.get(taskId)!, { now: resetAt + 1 });
    expect(reset.kind).toBe("next");
    if (reset.kind === "next") expect(reset.member.harnessId).toBe(a);

    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a retry on a backup goes back to the primary once the primary is usable", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "retry-primary", kind: "claude-code", members: [a, b] });
    // The task was left on the backup by an earlier failover; the primary is
    // usable again. The old planner returned the healthy backup in place and
    // never reverted, which is the reported "stuck on the second account" bug.
    const taskId = makeTask(b);
    const now = Date.now();
    const plan = await fo.planRetryMember(dbm.tasks.get(taskId)!, { now });
    expect(plan.kind).toBe("next");
    if (plan.kind === "next") expect(plan.member.harnessId).toBe(a);

    // While the primary is still cooling, the usable backup keeps the task.
    await stacks.harnessStacks.setLimitState(a, {
      reason: "quota", resetAtMs: now + 60_000, message: "x", source: "claude-pane",
    }, now);
    const cooling = await fo.planRetryMember(dbm.tasks.get(taskId)!, { now: now + 1000 });
    expect(cooling.kind).toBe("next");
    if (cooling.kind === "next") expect(cooling.member.harnessId).toBe(b);
    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual turn on a backup returns to the primary and records the move", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "manual-primary", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(b);
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id, position: 1, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      autoFailover: true,
    });

    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(true);
    expect(result.moved).toEqual({ from: b, to: a });
    const task = dbm.tasks.get(taskId)!;
    expect(task.agent).toBe(a);
    expect(task.harnessState?.position).toBe(0);
    expect(task.harnessState?.lastMove).toMatchObject({ from: b, to: a, reason: "primary-return" });
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unusable backup returns to the recovered primary, not the next member", async () => {
    const a = account();
    const b = account();
    const c = account();
    const stack = await stacks.harnessStacks.create({ label: "manual-primary-unusable-backup", kind: "claude-code", members: [a, b, c] });
    const taskId = makeTask(b);
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id, position: 1, count: 3, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      autoFailover: true,
    });
    // The backup itself is unusable; the primary has recovered. Prefer the
    // primary over C, the next usable member forward from B.
    dbm.harnesses.setEnabled(b, false);
    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(true);
    expect(result.moved).toEqual({ from: b, to: a });
    expect(dbm.tasks.get(taskId)!.agent).toBe(a);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task created on a backup stays there across its first manual turn", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "created-on-backup", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(b);

    // No failover provenance: the task was created on the backup by the user.
    // The first turn writes failover state (the lap) but must not mark it as
    // automatically moved, so a later turn still keeps the chosen account.
    const first = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(first.ok).toBe(true);
    expect(first.moved).toBeUndefined();
    expect(dbm.tasks.get(taskId)!.harnessState?.autoFailover).toBeUndefined();

    const second = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(second.ok).toBe(true);
    expect(second.moved).toBeUndefined();
    expect(dbm.tasks.get(taskId)!.agent).toBe(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual turn stays on the backup while the primary is still cooling", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "manual-primary-cool", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(b);
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id, position: 1, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
      autoFailover: true,
    });
    const now = Date.now();
    await stacks.harnessStacks.setLimitState(a, {
      reason: "quota", resetAtMs: now + 60_000, message: "x", source: "claude-pane",
    }, now);

    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(true);
    expect(result.moved).toBeUndefined();
    expect(dbm.tasks.get(taskId)!.agent).toBe(b);
    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual turn does not undo an explicit switch to the backup", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "manual-picked-backup", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(b);
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id, position: 1, count: 2, tried: [], pendingSwap: null, allExhausted: null,
      lastMove: { from: a, to: b, at: Date.now(), reason: "manual-switch" },
    });
    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(true);
    expect(result.moved).toBeUndefined();
    expect(dbm.tasks.get(taskId)!.agent).toBe(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("two accounts hitting a limit in sequence schedule an all-exhausted retry", async () => {
    // Regression: marking both accounts tried used to yield none-usable with
    // no reset time, so planExhausted armed no timer and the task blocked
    // permanently instead of showing the promised countdown.
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "two-limit", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();

    await fo.recordTried(taskId, a);
    await stacks.harnessStacks.setLimitState(a, {
      reason: "quota", resetAtMs: now + 60_000, message: "x", source: "claude-pane",
    }, now);
    const first = await fo.planNextMember(dbm.tasks.get(taskId)!, { now });
    expect(first.kind).toBe("next");
    if (first.kind === "next") expect(first.member.harnessId).toBe(b);

    await fo.recordTried(taskId, b);
    await stacks.harnessStacks.setLimitState(b, {
      reason: "quota", resetAtMs: now + 120_000, message: "x", source: "claude-pane",
    }, now);
    const second = await fo.planNextMember(dbm.tasks.get(taskId)!, { now });
    expect(second.kind).toBe("all-exhausted");
    if (second.kind !== "all-exhausted") return;
    expect(second.earliestResetAtMs).toBe(now + 60_000);

    const state = await fo.planExhausted(taskId, second, now, { startedThisAttempt: false });
    expect(state?.allExhausted?.attempts).toBe(0);
    expect(state?.allExhausted?.nextAttemptAt).toBeGreaterThan(now);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.clearLimitState(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unspent cap bypass survives an all-exhausted replan and is spent only by a started retry", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "cap-bypass-replan", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, lastMove: null,
      allExhausted: {
        at: now, attempts: 3, max: 3, nextAttemptAt: 0, earliestResetAtMs: null, reason: "quota",
      },
    });
    const plan = { kind: "all-exhausted" as const, earliestResetAtMs: now + 60_000, skipped: [] };

    // The granted retry fired while every account was cooling: keep the grant
    // and arm the reset, instead of treating the cap as final and blocking.
    const kept = await fo.planExhausted(taskId, plan, now, { startedThisAttempt: false, capBypass: true });
    expect(kept?.allExhausted?.capBypass).toBe(true);
    expect(kept?.allExhausted?.nextAttemptAt).toBeGreaterThan(now);
    expect(kept?.allExhausted?.attempts).toBe(3);
    fo.cancelAutoRetry(taskId);

    // Once the retry starts, the grant is spent: the normal cap applies and a
    // subsequent replan blocks with no timer.
    const spent = await fo.planExhausted(taskId, plan, now, { startedThisAttempt: true, capBypass: true });
    expect(spent?.allExhausted?.capBypass).toBeUndefined();
    expect(spent?.allExhausted?.nextAttemptAt).toBe(0);
    expect(spent?.allExhausted?.attempts).toBe(3);
    await stacks.harnessStacks.delete(stack.id);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("cooldown and boot recovery", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual prepare resets the lap but keeps the account-global cooldown", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "manual-cool", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    await stacks.harnessStacks.setLimitState(a, {
      reason: "quota", resetAtMs: now + 60_000, message: "x", source: "claude-pane",
    }, now);

    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(true);
    // Forcing this task through the account must not un-cool it for every
    // other task: only a successful turn or the reset clears it.
    expect(await stacks.harnessStacks.isCooling(a, now + 1000)).not.toBeNull();
    expect(dbm.tasks.get(taskId)!.harnessState?.allExhausted ?? null).toBeNull();

    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a forced pre-flight move skips the current account and lands on the backup", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "forced-move", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);

    // Both accounts look usable to the cached member check; the start
    // pre-flight is what failed on A (fresh auth / CLI floor is newer than the
    // 15 s status cache). The forced move must not stay on A.
    const result = await fo.prepareTaskHarness(taskId, {
      manual: true,
      forceOffCurrent: true,
      forceReason: "pre-flight failed",
    });
    expect(result).toEqual({ ok: true, moved: { from: a, to: b } });
    expect(dbm.tasks.get(taskId)!.agent).toBe(b);
    expect(dbm.tasks.get(taskId)!.harnessState?.lastMove?.to).toBe(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a persisted lapse re-points the failover state at the account's current stack", async () => {
    const a = account();
    const b = account();
    const c = account();
    const first = await stacks.harnessStacks.create({ label: "first-train", kind: "claude-code", members: [a, b] });
    const second = await stacks.harnessStacks.create({ label: "second-train", kind: "claude-code", members: [c] });
    const taskId = makeTask(a);
    dbm.tasks.setHarnessState(taskId, {
      stackId: first.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: null,
      lastMove: null,
    });
    // The user edits A into the second train; the recorded stackId is stale.
    await stacks.harnessStacks.update(first.id, { members: [b] });
    await stacks.harnessStacks.update(second.id, { members: [c, a] });

    await fo.recordTried(taskId, a);
    const state = dbm.tasks.get(taskId)!.harnessState!;
    expect(state.stackId).toBe(second.id);
    expect(state.position).toBe(1);
    expect(state.count).toBe(2);
    expect(state.tried).toEqual([a]);

    await stacks.harnessStacks.delete(first.id);
    await stacks.harnessStacks.delete(second.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("failover plans inside the current stack after the account moves trains", async () => {
    const a = account();
    const b = account();
    const c = account();
    const first = await stacks.harnessStacks.create({ label: "old-train", kind: "claude-code", members: [a, b] });
    const second = await stacks.harnessStacks.create({ label: "new-train", kind: "claude-code", members: [c] });
    const taskId = makeTask(a);
    const now = Date.now();
    dbm.tasks.setHarnessState(taskId, {
      stackId: first.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: null,
      lastMove: null,
    });
    await stacks.harnessStacks.update(first.id, { members: [b] });
    await stacks.harnessStacks.update(second.id, { members: [c, a] });
    await stacks.harnessStacks.setLimitState(a, {
      reason: "quota", resetAtMs: now + 60_000, message: "x", source: "claude-pane",
    }, now);

    // A is last in its new train, so the lap wraps to C. Walking the recorded
    // (old) stack would have sent the task to B — a different conversation
    // home — while the UI already showed the new train.
    const plan = await fo.planNextMember(dbm.tasks.get(taskId)!, { now, currentId: a });
    expect(plan.kind).toBe("next");
    if (plan.kind === "next") expect(plan.member.harnessId).toBe(c);

    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(first.id);
    await stacks.harnessStacks.delete(second.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual Run moves inside the account's current stack after a membership move", async () => {
    const a = account();
    const b = account();
    const c = account();
    const first = await stacks.harnessStacks.create({ label: "manual-old", kind: "claude-code", members: [a, b] });
    const second = await stacks.harnessStacks.create({ label: "manual-new", kind: "claude-code", members: [c] });
    const taskId = makeTask(a);
    dbm.tasks.setHarnessState(taskId, {
      stackId: first.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: null,
      lastMove: null,
    });
    await stacks.harnessStacks.update(first.id, { members: [b] });
    await stacks.harnessStacks.update(second.id, { members: [c, a] });
    // A can no longer serve the turn, so the next manual Run must move — but
    // to C in the account's CURRENT train, never to B in the train it left.
    dbm.harnesses.setEnabled(a, false);

    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result).toEqual({ ok: true, moved: { from: a, to: c } });
    expect(dbm.tasks.get(taskId)!.agent).toBe(c);
    const state = dbm.tasks.get(taskId)!.harnessState!;
    expect(state.stackId).toBe(second.id);
    expect(state.position).toBe(0);
    expect(state.lastMove).toMatchObject({ from: a, to: c, reason: "member-disabled" });

    await stacks.harnessStacks.delete(first.id);
    await stacks.harnessStacks.delete(second.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot re-arms a retry interrupted while its spawn was in flight", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "in-flight", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now,
        attempts: 1,
        max: 3,
        nextAttemptAt: 0,
        earliestResetAtMs: null,
        reason: "quota",
        inFlight: true,
      },
      lastMove: null,
    });

    const armed = await fo.rearmAutoRetries(now);
    expect(armed).toBeGreaterThanOrEqual(1);
    const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
    expect(state.inFlight ?? false).toBe(false);
    expect(state.nextAttemptAt).toBeGreaterThan(now);
    // A crash mid-spawn is not a started retry, so the attempt count is kept.
    expect(state.attempts).toBe(1);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot keeps a live retry run in flight so its settle can end the loop", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "in-flight-live", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    const retryRunId = randomUUID();
    dbm.runs.insert({
      id: retryRunId,
      taskId,
      agent: b,
      status: "running",
      startedAt: now - 1000,
      endedAt: null,
      exitCode: null,
      tmuxSession: null,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      origin: "harness-swap",
    } as never);
    dbm.tasks.update(taskId, { runId: retryRunId });
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 1,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now,
        attempts: 1,
        max: 3,
        nextAttemptAt: 0,
        earliestResetAtMs: null,
        reason: "quota",
        inFlight: true,
        attemptRunId: retryRunId,
      },
      lastMove: null,
    });

    await fo.rearmAutoRetries(now);
    // The reattached retry run still owns the marker: clearing `inFlight`
    // here would disarm `settleHarnessStateAndFollowUps`'s non-limit-failure
    // guard and leave the UI on "Retrying…" forever.
    const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
    expect(state.inFlight ?? false).toBe(true);
    expect(state.nextAttemptAt).toBe(0);
    expect(state.attempts).toBe(1);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot ends the loop when the retry run settled for a non-limit reason", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "settled-retry", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    const retryRunId = randomUUID();
    dbm.runs.insert({
      id: retryRunId,
      taskId,
      agent: b,
      status: "failed",
      startedAt: now - 1000,
      endedAt: now - 500,
      exitCode: 1,
      tmuxSession: null,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      origin: "harness-swap",
    } as never);
    dbm.tasks.update(taskId, { runId: retryRunId });
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 1,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now,
        attempts: 1,
        max: 3,
        nextAttemptAt: 0,
        earliestResetAtMs: null,
        reason: "quota",
        inFlight: true,
        attemptRunId: retryRunId,
      },
      lastMove: null,
    });

    await fo.rearmAutoRetries(now);
    // A terminal non-limit failure is the retry's real outcome: re-arming
    // would loop on the same error forever.
    expect(dbm.tasks.get(taskId)!.harnessState!.allExhausted).toBeNull();
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot re-arms when the recorded retry run was orphaned by the crash", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "orphan-retry", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    const retryRunId = randomUUID();
    dbm.runs.insert({
      id: retryRunId,
      taskId,
      agent: b,
      status: "orphaned",
      startedAt: now - 1000,
      endedAt: now,
      exitCode: -1,
      tmuxSession: null,
      claudeSessionId: null,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      origin: "harness-swap",
    } as never);
    dbm.tasks.update(taskId, { runId: retryRunId });
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 1,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now,
        attempts: 1,
        max: 3,
        nextAttemptAt: 0,
        earliestResetAtMs: null,
        reason: "quota",
        inFlight: true,
        attemptRunId: retryRunId,
      },
      lastMove: null,
    });

    await fo.rearmAutoRetries(now);
    const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
    expect(state.inFlight ?? false).toBe(false);
    expect(state.nextAttemptAt).toBeGreaterThan(now);
    expect(state.attempts).toBe(1);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot does not re-arm a capped in-flight retry", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "in-flight-cap", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now,
        attempts: 3,
        max: 3,
        nextAttemptAt: 0,
        earliestResetAtMs: null,
        reason: "quota",
        inFlight: true,
      },
      lastMove: null,
    });
    await fo.rearmAutoRetries(now);
    const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
    expect(state.inFlight ?? false).toBe(false);
    expect(state.nextAttemptAt).toBe(0);
    await stacks.harnessStacks.delete(stack.id);
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("boot recovers a capped in-flight retry while its cap bypass is unspent", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "in-flight-cap-bypass", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now,
        attempts: 3,
        max: 3,
        nextAttemptAt: 0,
        earliestResetAtMs: null,
        reason: "quota",
        inFlight: true,
        capBypass: true,
      },
      lastMove: null,
    });
    await fo.rearmAutoRetries(now);
    const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
    // A crash in the pre-insertion window is not a started retry: recover the
    // granted attempt instead of dropping it at the cap.
    expect(state.inFlight ?? false).toBe(false);
    expect(state.nextAttemptAt).toBeGreaterThan(now);
    expect(state.capBypass).toBe(true);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual move with a recorded but missing transcript refuses instead of starting fresh", async () => {
    const a = account();
    const b = account();
    // A is disabled so the manual prepare really has to move. Build the stack
    // AFTER disabling so the member snapshot carries enabled: false.
    dbm.harnesses.setEnabled(a, false);
    const stack = await stacks.harnessStacks.create({ label: "missing-transcript", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    const runId = randomUUID();
    dbm.runs.insert({
      id: runId,
      taskId,
      agent: a,
      status: "succeeded",
      startedAt: now - 1000,
      endedAt: now - 500,
      exitCode: 0,
      tmuxSession: null,
      claudeSessionId: `missing-${taskId}`,
      codexSessionId: null,
      cursorSessionId: null,
      geminiSessionId: null,
      fxSessionId: null,
      antigravitySessionId: null,
      origin: "user",
    } as never);
    dbm.tasks.update(taskId, { runId });

    // The DB records a conversation for A but the transcript file is gone.
    // The automatic swap blocks in that case; the manual path must too —
    // silently starting fresh here would lose the conversation.
    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(false);
    expect(result.error ?? "").toContain("could not move the conversation");
    expect(dbm.tasks.get(taskId)!.agent).toBe(a);

    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot staggers a missed retry instant and persists it so the armed timer matches (S9)", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "missed-retry", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id,
      position: 0,
      count: 2,
      tried: [],
      pendingSwap: null,
      allExhausted: {
        at: now - 120_000,
        attempts: 1,
        max: 3,
        // The core was asleep when this was due. Clamping only in memory would
        // leave the persisted instant stale and the timer's identity check
        // would reject its own fire.
        nextAttemptAt: now - 60_000,
        earliestResetAtMs: null,
        reason: "quota",
      },
      lastMove: null,
    });
    const prev = fo.setHarnessFailoverHooks({ onAutoRetry: async () => {}, onReconcileSwap: async () => {} });
    try {
      const armed = await fo.rearmAutoRetries(now);
      expect(armed).toBeGreaterThanOrEqual(1);
      const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
      // Overdue retries are staggered (`now + 5 s + i × 2 s`), never all
      // fired in the boot tick: N tasks would mirror into one backup at once.
      expect(state.nextAttemptAt).toBeGreaterThanOrEqual(now + fo.HARNESS_STACK_REARM_OVERDUE_BASE_MS);
      expect((state.nextAttemptAt - now - fo.HARNESS_STACK_REARM_OVERDUE_BASE_MS) % fo.HARNESS_STACK_REARM_OVERDUE_STEP_MS).toBe(0);
      expect(fo.hasArmedAutoRetry(taskId)).toBe(true);
      // A crash/pause is not a started retry.
      expect(state.attempts).toBe(1);
    } finally {
      fo.cancelAutoRetry(taskId);
      fo.setHarnessFailoverHooks(prev);
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot leaves a capped or timer-less retry untouched", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "retry-guards", kind: "claude-code", members: [a, b] });
    const now = Date.now();
    const capped = makeTask(a);
    const unscheduled = makeTask(a);
    const base = { stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, lastMove: null };
    dbm.tasks.setHarnessState(capped, {
      ...base,
      allExhausted: { at: now, attempts: 3, max: 3, nextAttemptAt: now + 60_000, earliestResetAtMs: null, reason: "quota" },
    });
    dbm.tasks.setHarnessState(unscheduled, {
      ...base,
      allExhausted: { at: now, attempts: 0, max: 3, nextAttemptAt: 0, earliestResetAtMs: null, reason: "no-usable-member" },
    });
    const prev = fo.setHarnessFailoverHooks({ onAutoRetry: async () => {}, onReconcileSwap: async () => {} });
    try {
      await fo.rearmAutoRetries(now);
      // The cap is terminal until a manual run; a zero instant is "no timer",
      // not "due now". Re-arming either would loop the task or wake it forever.
      expect(dbm.tasks.get(capped)!.harnessState!.allExhausted).toMatchObject({ attempts: 3, nextAttemptAt: now + 60_000 });
      expect(dbm.tasks.get(unscheduled)!.harnessState!.allExhausted).toMatchObject({ attempts: 0, nextAttemptAt: 0 });
    } finally {
      fo.cancelAutoRetry(capped);
      fo.cancelAutoRetry(unscheduled);
      fo.setHarnessFailoverHooks(prev);
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("boot reconciles every pending swap and one failure cannot stop the rest", async () => {
    const a = account();
    const b = account();
    const first = makeTask(a);
    const second = makeTask(a);
    const pending = { from: a, to: b, reason: "quota" as const, runId: randomUUID(), startedAt: Date.now() };
    for (const id of [first, second]) {
      dbm.tasks.setHarnessState(id, {
        stackId: "boot-reconcile",
        position: 0,
        count: 2,
        tried: [],
        pendingSwap: pending,
        allExhausted: null,
        lastMove: null,
      });
    }
    const called: string[] = [];
    const prev = fo.setHarnessFailoverHooks({
      onAutoRetry: async () => {},
      onReconcileSwap: async (taskId) => {
        called.push(taskId);
        if (taskId === first) throw new Error("synthetic reconcile failure");
      },
    });
    try {
      const reconciled = await fo.reconcilePendingSwaps();
      expect(reconciled).toBeGreaterThanOrEqual(2);
      expect(called).toContain(first);
      // A crashed/failed completion must not strand the other task's intent:
      // each task's reconcile is independent.
      expect(called).toContain(second);
    } finally {
      fo.setHarnessFailoverHooks(prev);
      for (const id of [first, second]) dbm.tasks.setHarnessState(id, null);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("planExhausted", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("persists the schedule and increments the attempt", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "fo-ex", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    const state = await fo.planExhausted(
      taskId,
      { kind: "all-exhausted", earliestResetAtMs: now + 120_000, skipped: [] },
      now,
    );
    expect(state?.allExhausted?.attempts).toBe(1);
    expect(state?.allExhausted?.nextAttemptAt).toBeGreaterThanOrEqual(now + 10_000);
    expect(state?.allExhausted?.max).toBe(3);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("the cap stops the schedule without incrementing forever", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "fo-cap", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      await fo.planExhausted(taskId, { kind: "all-exhausted", earliestResetAtMs: now + 60_000, skipped: [] }, now);
    }
    const capped = await fo.planExhausted(
      taskId,
      { kind: "all-exhausted", earliestResetAtMs: now + 60_000, skipped: [] },
      now,
      { startedThisAttempt: false },
    );
    expect(capped?.allExhausted?.attempts).toBe(3);
    expect(capped?.allExhausted?.nextAttemptAt).toBe(0);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a none-usable member with no reset schedules nothing", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "fo-none", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const state = await fo.planExhausted(
      taskId,
      { kind: "none-usable", reasons: [{ harnessId: b, reason: "disabled" }], earliestResetAtMs: null, skipped: [] },
    );
    expect(state?.allExhausted?.reason).toBe("no-usable-member");
    expect(state?.allExhausted?.nextAttemptAt).toBe(0);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stack.id);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("auto-retry timer claim", () => {
  /** Persist an exhausted schedule that fires at `at` (the two-arg shape the
   *  real settlement/retry write). */
  function schedule(taskId: string, at: number): void {
    const state = dbm.tasks.get(taskId)!.harnessState!;
    dbm.tasks.setHarnessState(taskId, {
      ...state,
      allExhausted: { ...state.allExhausted!, nextAttemptAt: at, inFlight: false },
    });
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("a timer firing while another start holds the claim re-arms instead of being consumed (R17-S3)", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "fo-defer", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    await fo.planExhausted(
      taskId,
      { kind: "all-exhausted", earliestResetAtMs: Date.now() + 60_000, skipped: [] },
      Date.now(),
      { startedThisAttempt: false },
    );
    const firedAt = Date.now();
    schedule(taskId, firedAt);
    let fired = 0;
    const prev = fo.setHarnessFailoverHooks({
      onAutoRetry: async () => { fired++; },
      onReconcileSwap: async () => {},
      canAutoRetry: () => false,
    });
    try {
      fo.armAutoRetry(taskId, firedAt);
      await Bun.sleep(60);
      const state = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
      // The claim holder won; the timer must not have started a second turn…
      expect(fired).toBe(0);
      // …and must not have vanished: a persisted countdown with no timer
      // would never wake the task again if that start's prepare failed.
      expect(state.nextAttemptAt).toBeGreaterThan(firedAt);
      expect(state.attempts).toBe(0);
    } finally {
      fo.setHarnessFailoverHooks(prev);
      fo.cancelAutoRetry(taskId);
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a timer fires once the claim is free", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "fo-fire", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    await fo.planExhausted(
      taskId,
      { kind: "all-exhausted", earliestResetAtMs: Date.now() + 60_000, skipped: [] },
      Date.now(),
      { startedThisAttempt: false },
    );
    const firedAt = Date.now();
    schedule(taskId, firedAt);
    let fired = 0;
    const prev = fo.setHarnessFailoverHooks({
      onAutoRetry: async () => { fired++; },
      onReconcileSwap: async () => {},
      canAutoRetry: () => true,
    });
    try {
      fo.armAutoRetry(taskId, firedAt);
      await Bun.sleep(60);
      expect(fired).toBe(1);
    } finally {
      fo.setHarnessFailoverHooks(prev);
      fo.cancelAutoRetry(taskId);
      await stacks.harnessStacks.delete(stack.id);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("review fixes (fix round)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("two overdue retries are staggered apart, not fired in one tick (S9)", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "stagger", kind: "claude-code", members: [a, b] });
    const now = Date.now();
    const first = makeTask(a);
    const second = makeTask(a);
    for (const id of [first, second]) {
      dbm.tasks.setHarnessState(id, {
        stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, lastMove: null,
        allExhausted: { at: now - 120_000, attempts: 0, max: 3, nextAttemptAt: now - 60_000, earliestResetAtMs: null, reason: "quota" },
      });
    }
    try {
      await fo.rearmAutoRetries(now);
      const at1 = dbm.tasks.get(first)!.harnessState!.allExhausted!.nextAttemptAt;
      const at2 = dbm.tasks.get(second)!.harnessState!.allExhausted!.nextAttemptAt;
      expect(at1).not.toBe(at2);
      expect(Math.abs(at2 - at1) % fo.HARNESS_STACK_REARM_OVERDUE_STEP_MS).toBe(0);
    } finally {
      for (const id of [first, second]) {
        fo.cancelAutoRetry(id);
        dbm.tasks.setHarnessState(id, null);
      }
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task held by background agents is left alone by a manual prepare (Q6)", async () => {
    const a = account();
    const b = account();
    dbm.harnesses.setEnabled(a, false);
    const stack = await stacks.harnessStacks.create({ label: "held", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const prev = fo.setHarnessFailoverHooks({
      onAutoRetry: async () => {},
      onReconcileSwap: async () => {},
      isTaskHeld: (id) => id === taskId,
    });
    try {
      // A is disabled, so an idle task would move to B — but a held task's
      // REPL is still live: moving it would kill that REPL.
      const held = await fo.prepareTaskHarness(taskId, { manual: true });
      expect(held).toEqual({ ok: true });
      expect(dbm.tasks.get(taskId)!.agent).toBe(a);
    } finally {
      fo.setHarnessFailoverHooks(prev);
    }
    // Once the hold is gone the same prepare does move.
    const moved = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(moved.moved).toEqual({ from: a, to: b });
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a manual prepare move mirrors the destination's config and returns the warnings (S11)", async () => {
    const a = account();
    const b = account();
    const homeA = path.join(process.env.AGETOR_DATA_DIR!, "homes", a);
    const homeB = path.join(process.env.AGETOR_DATA_DIR!, "homes", b);
    // A settings object on the primary and a non-object on the backup: the
    // mirror skips the merge with a warning, which proves the mirror ran.
    writeFileSync(path.join(homeA, "settings.json"), "{}\n");
    writeFileSync(path.join(homeB, "settings.json"), "[]\n");
    dbm.harnesses.setEnabled(a, false);
    const stack = await stacks.harnessStacks.create({ label: "prepare-mirror", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.moved).toEqual({ from: a, to: b });
    expect((result.warnings ?? []).some((w) => w.startsWith("config mirror:") && w.includes("not a JSON object"))).toBe(true);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("state writes re-point stackId, and stack delete finds tasks by resolved membership (S10)", async () => {
    const a = account();
    const b = account();
    const c = account();
    const old = await stacks.harnessStacks.create({ label: "s10-old", kind: "claude-code", members: [a, b] });
    const fresh = await stacks.harnessStacks.create({ label: "s10-new", kind: "claude-code", members: [c] });
    const taskId = makeTask(a);
    dbm.tasks.setHarnessState(taskId, {
      stackId: old.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
    });
    await stacks.harnessStacks.update(old.id, { members: [b] });
    await stacks.harnessStacks.update(fresh.id, { members: [c, a] });
    // Before any write the recorded id is stale; the resolved stack still
    // claims the task for a delete.
    expect(await fo.failoverTaskIdsForStack(fresh.id)).toContain(taskId);
    // Any write through the engine re-points it.
    await fo.patchTaskState(taskId, { tried: [a] });
    const state = dbm.tasks.get(taskId)!.harnessState!;
    expect(state.stackId).toBe(fresh.id);
    expect(state.position).toBe(1);
    expect(await fo.failoverTaskIdsForStack(old.id)).not.toContain(taskId);
    // A task without state is never created by a patch.
    const bare = makeTask(b);
    expect(await fo.patchTaskState(bare, { tried: [b] })).toBeNull();
    expect(dbm.tasks.get(bare)!.harnessState ?? null).toBeNull();
    await stacks.harnessStacks.delete(old.id);
    await stacks.harnessStacks.delete(fresh.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a busy task defers its fired retry instead of consuming the timer (Q7)", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "q7", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const firedAt = Date.now() - 10;
    dbm.tasks.setHarnessState(taskId, {
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, lastMove: null,
      allExhausted: { at: firedAt, attempts: 1, max: 3, nextAttemptAt: firedAt, earliestResetAtMs: null, reason: "quota" },
    });
    try {
      expect(await fo.deferAutoRetryNow(taskId)).toBe(true);
      const ex = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
      expect(ex.nextAttemptAt).toBeGreaterThan(firedAt);
      expect(ex.attempts).toBe(1);
      expect(fo.hasArmedAutoRetry(taskId)).toBe(true);
      // An in-flight marker is owned by its run: never deferred.
      dbm.tasks.setHarnessState(taskId, { ...dbm.tasks.get(taskId)!.harnessState!, allExhausted: { ...ex, inFlight: true, nextAttemptAt: 0 } });
      fo.cancelAutoRetry(taskId);
      expect(await fo.deferAutoRetryNow(taskId)).toBe(false);
    } finally {
      fo.cancelAutoRetry(taskId);
      dbm.tasks.setHarnessState(taskId, null);
      await stacks.harnessStacks.delete(stack.id);
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("retry-wait seam (D20)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("AGETOR_HARNESS_RETRY_MIN_MS is honored under NODE_ENV=test, bounded, and ignored in production", () => {
    const prevEnv = process.env.NODE_ENV;
    const prevMs = process.env.AGETOR_HARNESS_RETRY_MIN_MS;
    const prevSeam = process.env.AGETOR_E2E_HARNESS_SEAMS;
    try {
      process.env.AGETOR_HARNESS_RETRY_MIN_MS = "200";
      expect(fo.retryMinMs()).toBe(200);
      process.env.AGETOR_HARNESS_RETRY_MIN_MS = "10";
      expect(fo.retryMinMs()).toBe(fo.HARNESS_STACK_RETRY_MIN_MS);
      process.env.AGETOR_HARNESS_RETRY_MIN_MS = "abc";
      expect(fo.retryMinMs()).toBe(fo.HARNESS_STACK_RETRY_MIN_MS);
      process.env.AGETOR_HARNESS_RETRY_MIN_MS = "200";
      process.env.NODE_ENV = "production";
      delete process.env.AGETOR_E2E_HARNESS_SEAMS;
      expect(fo.retryMinMs()).toBe(fo.HARNESS_STACK_RETRY_MIN_MS);
      process.env.AGETOR_E2E_HARNESS_SEAMS = "1";
      expect(fo.retryMinMs()).toBe(200);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevMs === undefined) delete process.env.AGETOR_HARNESS_RETRY_MIN_MS; else process.env.AGETOR_HARNESS_RETRY_MIN_MS = prevMs;
      if (prevSeam === undefined) delete process.env.AGETOR_E2E_HARNESS_SEAMS; else process.env.AGETOR_E2E_HARNESS_SEAMS = prevSeam;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("memberReasonsFor and the 1-member early return", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("includeCurrent prefixes the current account; a tried, non-cooling member reads 'tried this lap'", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "reasons", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const now = Date.now();
    await stacks.harnessStacks.setLimitState(a, { reason: "quota", resetAtMs: now + 60_000, message: "x", source: "claude-pane" }, now);
    await fo.recordTried(taskId, b);
    const task = dbm.tasks.get(taskId)!;
    const withoutCurrent = await fo.memberReasonsFor(stack, task, now);
    expect(withoutCurrent.map((r) => r.harnessId)).toEqual([b]);
    expect(withoutCurrent[0]!.reason).toBe("tried this lap");
    const all = await fo.memberReasonsFor(stack, task, now, { includeCurrent: true });
    expect(all.map((r) => r.harnessId)).toEqual([a, b]);
    expect(all[0]!.reason.startsWith("current — cooling until ")).toBe(true);
    await stacks.harnessStacks.clearLimitState(a);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stack cut to one member clears a stale exhausted state and its timer", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "shrunk", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    await fo.recordTried(taskId, a);
    await fo.planExhausted(taskId, { kind: "all-exhausted", earliestResetAtMs: Date.now() + 60_000, skipped: [] });
    expect(fo.hasArmedAutoRetry(taskId)).toBe(true);
    await stacks.harnessStacks.update(stack.id, { members: [a] } as never);
    const res = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(res.ok).toBe(true);
    expect(dbm.tasks.get(taskId)!.harnessState).toBeNull();
    expect(fo.hasArmedAutoRetry(taskId)).toBe(false);
    await stacks.harnessStacks.delete(stack.id);
  });
});

// ---------------------------------------------------------------------------
// Phase 6 TT-D: per-model cooldowns (D5), default-model checks (finding 9),
// the 1-member inert rule (22a) and the `unavailable` history row (SC8)
// ---------------------------------------------------------------------------

describe.skipIf(AGETOR_WINDOWS_SKIP)("per-model cooldowns in selection (D5, W1 review S2)", () => {
  /** The member selection lands on for `task`, or null when none is usable. */
  const pick = async (task: object, now: number): Promise<string | null> => {
    const plan = await fo.planNextMember(task as never, { now });
    return plan.kind === "next" ? plan.member.harnessId : null;
  };

  test.skipIf(AGETOR_WINDOWS_SKIP)("a per-model row for model X does not block a task on model Y; an account-wide row blocks both", async () => {
    const a = account();
    const b = account();
    const c = account();
    const stack = await stacks.harnessStacks.create({ label: "permodel", kind: "claude-code", members: [a, b, c] });
    const taskId = makeTask(a);
    const now = Date.now();
    // The cooldown on b is for one model only.
    await stacks.harnessStacks.setLimitState(b, { reason: "quota", resetAtMs: now + 3_600_000, message: "x", source: "codex-error", model: "model-x" } as never, now);
    const onX = { ...dbm.tasks.get(taskId)!, model: "model-x" };
    const onY = { ...dbm.tasks.get(taskId)!, model: "model-y" };
    expect(await pick(onX, now)).toBe(c);
    expect(await pick(onY, now)).toBe(b);
    // An account-wide row blocks every model.
    await stacks.harnessStacks.setLimitState(b, { reason: "quota", resetAtMs: now + 3_600_000, message: "all", source: "claude-pane" } as never, now);
    expect(await pick(onY, now)).toBe(c);
    await stacks.harnessStacks.clearLimitState(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("model matching is case-insensitive and a default-model task resolves to DEFAULT_MODEL", async () => {
    const { DEFAULT_MODEL } = await import("../shared/types.ts");
    const a = account();
    const b = account();
    const c = account();
    const stack = await stacks.harnessStacks.create({ label: "permodel-default", kind: "claude-code", members: [a, b, c] });
    const taskId = makeTask(a);
    const now = Date.now();
    const defaultModel = DEFAULT_MODEL["claude-code"];
    await stacks.harnessStacks.setLimitState(b, {
      reason: "quota", resetAtMs: now + 3_600_000, message: "x", source: "codex-error", model: defaultModel.toLowerCase(),
    } as never, now);
    const nullModel = { ...dbm.tasks.get(taskId)!, model: null as never };
    expect(await fo.cooldownModelFor(nullModel, b)).toBe(defaultModel.toLowerCase());
    // A default-model task meets the row for the default model...
    expect(await pick(nullModel, now)).toBe(c);
    // ...and the same task pinned to another model does not.
    expect(await pick({ ...nullModel, model: "some-other-model" }, now)).toBe(b);
    // The match is on the lower-cased id.
    expect(await fo.cooldownModelFor({ model: defaultModel.toUpperCase() } as never, b)).toBe(defaultModel.toLowerCase());
    expect(await pick({ ...nullModel, model: defaultModel.toUpperCase() }, now)).toBe(c);
    await stacks.harnessStacks.clearLimitState(b);
    await stacks.harnessStacks.delete(stack.id);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a default-model task is checked against the backup's CLI floor (finding 9)", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a backup whose cached CLI is below the default model's floor is skipped; a pinned model without a floor is not", async () => {
    const { DEFAULT_MODEL, MODEL_MIN_CLI_VERSION } = await import("../shared/types.ts");
    const agentStatus = await import("./agent-status.ts");
    const floor = MODEL_MIN_CLI_VERSION.codex?.[DEFAULT_MODEL.codex];
    expect(floor).toBeDefined();
    const binDirLocal = mkdtempSync(path.join(tmpdir(), "agetor-failover-codexbin-"));
    const stub = path.join(binDirLocal, "codex");
    writeFileSync(stub, '#!/bin/sh\necho "codex-cli ${STUB_CODEX_VERSION:-9.9.9}"\n', { mode: 0o755 });
    const prevBin = process.env.AGETOR_CODEX_BIN;
    process.env.AGETOR_CODEX_BIN = stub;
    const codex = (label: string, version: string) => {
      seq++;
      const id = `fo-codex-${label}-${seq}`;
      const home = path.join(process.env.AGETOR_DATA_DIR!, "homes", id);
      mkdirSync(path.join(home, ".codex"), { recursive: true });
      writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
      dbm.harnesses.insert({ id, kind: "codex", label: id, home, env: { STUB_CODEX_VERSION: version } } as never);
      return id;
    };
    try {
      const a = codex("a", "9.9.9");
      const b = codex("b", "0.100.0");
      const c = codex("c", "9.9.9");
      const stack = await stacks.harnessStacks.create({ label: "floor", kind: "codex", members: [a, b, c] });
      for (const id of [a, b, c]) await agentStatus.cachedCliVersion(dbm.harnesses.get(id)!);
      expect(agentStatus.peekCachedCliVersion(dbm.harnesses.get(b)!)).toContain("0.100.0");
      const task = { id: "t", agent: a, model: null as string | null, harnessState: null } as never;
      const member = (id: string) => ({ harnessId: id, enabled: true, label: id });
      // The default-model task cannot run on the old CLI...
      expect(await fo.memberUnusableReason(member(b), task)).toBe(`CLI older than ${floor}`);
      expect(await fo.memberUnusableReason(member(c), task)).toBeNull();
      // ...so selection lands on the next member that can.
      const plan = await fo.planNextMember({ id: "t", agent: a, model: null, harnessState: null } as never);
      expect(plan.kind).toBe("next");
      if (plan.kind === "next") expect(plan.member.harnessId).toBe(c);
      // A model without a floor is fine on the old CLI.
      expect(await fo.memberUnusableReason(member(b), { model: "fixture-codex-model" } as never)).toBeNull();
      await stacks.harnessStacks.delete(stack.id);
    } finally {
      if (prevBin === undefined) delete process.env.AGETOR_CODEX_BIN; else process.env.AGETOR_CODEX_BIN = prevBin;
      rmSync(binDirLocal, { recursive: true, force: true });
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("discovery first: a CLI catalog decides model availability, the frozen table only when it says nothing", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex backup whose own catalog lists a floored model is usable on an old CLI; with no catalog the table still refuses", async () => {
    const { MODEL_MIN_CLI_VERSION } = await import("../shared/types.ts");
    const discovery = await import("./agent-discovery.ts");
    const agentStatus = await import("./agent-status.ts");
    const model = "gpt-6-sol";
    const floor = MODEL_MIN_CLI_VERSION.codex?.[model];
    expect(floor).toBeDefined();
    const binDirLocal = mkdtempSync(path.join(tmpdir(), "agetor-failover-codexcat-"));
    const stub = path.join(binDirLocal, "codex");
    writeFileSync(stub, '#!/bin/sh\necho "codex-cli 0.100.0"\n', { mode: 0o755 });
    const prevBin = process.env.AGETOR_CODEX_BIN;
    process.env.AGETOR_CODEX_BIN = stub;
    seq++;
    const id = `fo-codexcat-${seq}`;
    const home = path.join(process.env.AGETOR_DATA_DIR!, "homes", id);
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
    dbm.harnesses.insert({ id, kind: "codex", label: id, home, env: {} } as never);
    try {
      await agentStatus.cachedCliVersion(dbm.harnesses.get(id)!);
      const member = { harnessId: id, enabled: true, label: id };
      const task = { model } as never;
      discovery.__testing.resetForTests();
      expect(await fo.memberUnusableReason(member, task)).toBe(`CLI older than ${floor}`);
      discovery.seedDiscoveryCache({ scope: "harness", kind: "codex", harnessId: id }, [{ id: model }]);
      expect(await fo.memberUnusableReason(member, task)).toBeNull();
      discovery.seedDiscoveryCache({ scope: "harness", kind: "codex", harnessId: id }, [{ id: model }]);
    } finally {
      discovery.__testing.resetForTests();
      if (prevBin === undefined) delete process.env.AGETOR_CODEX_BIN; else process.env.AGETOR_CODEX_BIN = prevBin;
      rmSync(binDirLocal, { recursive: true, force: true });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex backup with no catalog of its own is not judged by another account's kind-level list (review S2)", async () => {
    const { MODEL_MIN_CLI_VERSION } = await import("../shared/types.ts");
    const discovery = await import("./agent-discovery.ts");
    const agentStatus = await import("./agent-status.ts");
    const model = "gpt-6-sol";
    const floor = MODEL_MIN_CLI_VERSION.codex?.[model];
    expect(floor).toBeDefined();
    const binDirLocal = mkdtempSync(path.join(tmpdir(), "agetor-failover-codexkind-"));
    const stub = path.join(binDirLocal, "codex");
    writeFileSync(stub, '#!/bin/sh\necho "codex-cli 0.100.0"\n', { mode: 0o755 });
    const prevBin = process.env.AGETOR_CODEX_BIN;
    process.env.AGETOR_CODEX_BIN = stub;
    seq++;
    const id = `fo-codexkind-${seq}`;
    const home = path.join(process.env.AGETOR_DATA_DIR!, "homes", id);
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
    dbm.harnesses.insert({ id, kind: "codex", label: id, home, env: {} } as never);
    try {
      await agentStatus.cachedCliVersion(dbm.harnesses.get(id)!);
      const member = { harnessId: id, enabled: true, label: id };
      discovery.__testing.resetForTests();
      // The built-in account's list does not carry the model; this account has none yet.
      discovery.seedDiscoveryCache({ scope: "kind", kind: "codex" }, [{ id: "some-other-model" }]);
      expect(await fo.memberUnusableReason(member, { model } as never)).toBe(`CLI older than ${floor}`);
    } finally {
      discovery.__testing.resetForTests();
      if (prevBin === undefined) delete process.env.AGETOR_CODEX_BIN; else process.env.AGETOR_CODEX_BIN = prevBin;
      rmSync(binDirLocal, { recursive: true, force: true });
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex backup's catalog stored under another CLI version judges nothing, so the raw list never refuses its model (review S-B)", async () => {
    const { MODEL_MIN_CLI_VERSION } = await import("../shared/types.ts");
    const discovery = await import("./agent-discovery.ts");
    const scheduler = await import("./model-discovery.ts");
    const agentStatus = await import("./agent-status.ts");
    const model = "gpt-6-sol";
    const floor = MODEL_MIN_CLI_VERSION.codex?.[model];
    expect(floor).toBeDefined();
    const binDirLocal = mkdtempSync(path.join(tmpdir(), "agetor-failover-codexver-"));
    const stub = path.join(binDirLocal, "codex");
    writeFileSync(stub, '#!/bin/sh\necho "codex-cli 0.100.0"\n', { mode: 0o755 });
    const prevBin = process.env.AGETOR_CODEX_BIN;
    process.env.AGETOR_CODEX_BIN = stub;
    seq++;
    const id = `fo-codexver-${seq}`;
    const home = path.join(process.env.AGETOR_DATA_DIR!, "homes", id);
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(path.join(home, ".codex", "auth.json"), "{}");
    dbm.harnesses.insert({ id, kind: "codex", label: id, home, env: {} } as never);
    const prefKey = `modelCatalog:harness:${id}`;
    try {
      await agentStatus.cachedCliVersion(dbm.harnesses.get(id)!);
      const member = { harnessId: id, enabled: true, label: id };
      discovery.__testing.resetForTests();
      scheduler.__testing.resetForTests();
      // A list saved before a CLI upgrade: it lacks the model, and its version
      // is not the one the CLI reports now.
      dbm.preferences.set(prefKey, JSON.stringify({ v: 1, cliVersion: "codex-cli 0.099.0", savedAt: 1, models: [{ id: "some-other-model" }] }));
      discovery.seedDiscoveryCache({ scope: "harness", kind: "codex", harnessId: id }, [{ id: "some-other-model" }]);
      await scheduler.__testing.hydrateFromStore();
      // Judged by neither list nor "not offered": only the frozen floor speaks.
      expect(await fo.memberUnusableReason(member, { model } as never)).toBe(`CLI older than ${floor}`);
    } finally {
      dbm.preferences.delete(prefKey);
      scheduler.__testing.resetForTests();
      discovery.__testing.resetForTests();
      if (prevBin === undefined) delete process.env.AGETOR_CODEX_BIN; else process.env.AGETOR_CODEX_BIN = prevBin;
      rmSync(binDirLocal, { recursive: true, force: true });
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a 1-member stack is inert (22a) and prepare moves record `unavailable`", () => {
  let harnessSwapEvents: typeof import("./harness-swap-history.ts").harnessSwapEvents;
  beforeAll(async () => {
    harnessSwapEvents = (await import("./harness-swap-history.ts")).harnessSwapEvents;
  });
  test.skipIf(AGETOR_WINDOWS_SKIP)("an unusable lone member gets the normal pre-flight: ok, no move, no state, no history", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "inert", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    await stacks.harnessStacks.update(stack.id, { members: [a] } as never);
    dbm.harnesses.setEnabled(a, false);
    try {
      const res = await fo.prepareTaskHarness(taskId, { manual: false });
      expect(res).toEqual({ ok: true });
      expect(dbm.tasks.get(taskId)!.agent).toBe(a);
      expect(dbm.tasks.get(taskId)!.harnessState ?? null).toBeNull();
      expect((await harnessSwapEvents.page(stack.id, { limit: 10 })).events).toHaveLength(0);
    } finally {
      dbm.harnesses.setEnabled(a, true);
      await stacks.harnessStacks.delete(stack.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unavailable current account moves to the backup with exactly one `unavailable` row", async () => {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "unavail", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    dbm.harnesses.setEnabled(a, false);
    try {
      const res = await fo.prepareTaskHarness(taskId, { manual: false });
      expect(res.ok).toBe(true);
      expect(dbm.tasks.get(taskId)!.agent).toBe(b);
      const rows = (await harnessSwapEvents.page(stack.id, { limit: 10 })).events.filter((e) => e.taskId === taskId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ trigger: "unavailable", fromHarnessId: a, toHarnessId: b });
    } finally {
      dbm.harnesses.setEnabled(a, true);
      await stacks.harnessStacks.delete(stack.id);
    }
  });
});

// ---------------------------------------------------------------------------
// The harness_state read-modify-write is atomic per task (non-blocking-core
// T10b-1): a per-task mutex plus a compare-and-set at the write.
// ---------------------------------------------------------------------------
describe.skipIf(AGETOR_WINDOWS_SKIP)("harness_state read-modify-write atomicity", () => {
  async function stackedTask(): Promise<{ taskId: string; stackId: string }> {
    const a = account();
    const b = account();
    const stack = await stacks.harnessStacks.create({ label: "atomic", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    await fo.updateTaskState(taskId, () => ({
      stackId: stack.id, position: 0, count: 2, tried: [], pendingSwap: null, allExhausted: null, lastMove: null,
    }));
    return { taskId, stackId: stack.id };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("concurrent mutations of one task all land: no lost update", async () => {
    const { taskId, stackId } = await stackedTask();
    // Each mutation reads the state, yields (a database hop), then returns
    // the state plus its own mark. Without the per-task lock they would all
    // read the same base and the last write would win alone.
    await Promise.all(Array.from({ length: 12 }, (_, i) =>
      fo.updateTaskState(taskId, async (state) => {
        await stacks.harnessStacks.getByMember("fo-none");
        return { ...state!, tried: [...state!.tried, `m${i}`] };
      })));
    const tried = dbm.tasks.get(taskId)!.harnessState!.tried;
    expect([...tried].sort()).toEqual(Array.from({ length: 12 }, (_, i) => `m${i}`).sort());
    await stacks.harnessStacks.delete(stackId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("patchTaskState with a function patch reads the live state, and is a no-op without one", async () => {
    const { taskId, stackId } = await stackedTask();
    await Promise.all([
      fo.patchTaskState(taskId, (s) => ({ tried: [...s.tried, "x"] })),
      fo.patchTaskState(taskId, (s) => ({ tried: [...s.tried, "y"] })),
    ]);
    expect([...dbm.tasks.get(taskId)!.harnessState!.tried].sort()).toEqual(["x", "y"]);
    // No state at all: nothing is created from nothing.
    const bare = makeTask(account());
    expect(await fo.patchTaskState(bare, { tried: ["z"] })).toBeNull();
    expect(dbm.tasks.get(bare)!.harnessState ?? null).toBeNull();
    await stacks.harnessStacks.delete(stackId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a stack delete that lands mid-mutation wins: the stale result is not written, the mutation re-reads", async () => {
    const { taskId, stackId } = await stackedTask();
    const { op } = await import("./db-async.ts");
    const seen: Array<string | null> = [];
    let deleted = false;
    const result = await fo.updateTaskState(taskId, async (state) => {
      seen.push(state?.stackId ?? null);
      if (!deleted) {
        deleted = true;
        // Outside the task lock, as the stack route's delete is: clears the
        // state of every task naming the stack, in its own transaction.
        await op("stacks.delete", [stackId]);
      }
      return state ? { ...state, tried: ["stale"] } : null;
    });
    // The first attempt computed from a state the delete then cleared, so its
    // write was refused; the second attempt saw no state and wrote none.
    expect(seen).toEqual([stackId, null]);
    expect(result).toBeNull();
    expect(dbm.tasks.get(taskId)!.harnessState ?? null).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a mutation may keep the stored state untouched", async () => {
    const { taskId, stackId } = await stackedTask();
    const before = dbm.tasks.get(taskId)!;
    const kept = await fo.updateTaskState(taskId, () => fo.KEEP_TASK_STATE);
    expect(kept).toEqual(before.harnessState ?? null);
    expect(dbm.tasks.get(taskId)!.updatedAt).toBe(before.updatedAt);
    await stacks.harnessStacks.delete(stackId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("clearFailoverState waits its turn behind a queued mutation and then wins", async () => {
    const { taskId, stackId } = await stackedTask();
    const queued = fo.updateTaskState(taskId, async (state) => {
      await Bun.sleep(5);
      return { ...state!, tried: ["queued"] };
    });
    const cleared = fo.clearFailoverState(taskId);
    await Promise.all([queued, cleared]);
    expect(dbm.tasks.get(taskId)!.harnessState ?? null).toBeNull();
    await stacks.harnessStacks.delete(stackId);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("deferAutoRetryNow moves only the schedule it read", async () => {
    const { taskId, stackId } = await stackedTask();
    const soon = Date.now() + 120_000;
    await fo.patchTaskState(taskId, {
      allExhausted: { at: Date.now(), attempts: 1, max: 3, nextAttemptAt: soon, earliestResetAtMs: null, reason: "quota" },
    });
    expect(await fo.deferAutoRetryNow(taskId)).toBe(true);
    const after = dbm.tasks.get(taskId)!.harnessState!.allExhausted!;
    expect(after.nextAttemptAt).toBeLessThan(soon);
    expect(fo.hasArmedAutoRetry(taskId)).toBe(true);
    // A task with no countdown has nothing to defer.
    expect(await fo.deferAutoRetryNow(makeTask(account()))).toBe(false);
    fo.cancelAutoRetry(taskId);
    await stacks.harnessStacks.delete(stackId);
  });
});

// ── Claude accounts that are logged out are skipped like exhausted ones ────────
// (docs/plans/claude-enter-to-confirm-prompts.md T8, owner decision D7.) The
// probe is `claude auth status`; a stub `claude` reads a LOGGED_OUT marker in the
// account's CLAUDE_CONFIG_DIR so each account's answer is scripted.
describe.skipIf(AGETOR_WINDOWS_SKIP)("logged-out Claude accounts (claude auth status)", () => {
  let savedBin: string | undefined;
  let stubDir: string;
  beforeAll(() => {
    savedBin = process.env.AGETOR_CLAUDE_BIN;
    stubDir = mkdtempSync(path.join(tmpdir(), "agetor-failover-claude-"));
    const bin = path.join(stubDir, "claude");
    writeFileSync(
      bin,
      `#!/bin/sh\n`
        + `if [ "$1" = "--version" ]; then echo "2.1.326 (Claude Code)"; exit 0; fi\n`
        + `if [ "$1" = "auth" ] && [ "$2" = "status" ]; then\n`
        + `  if [ -f "$CLAUDE_CONFIG_DIR/LOGGED_OUT" ]; then echo '{"loggedIn": false}'; exit 1; fi\n`
        + `  echo '{"loggedIn": true}'; exit 0\n`
        + `fi\nexit 1\n`,
      { mode: 0o755 },
    );
    process.env.AGETOR_CLAUDE_BIN = bin;
  });
  afterAll(() => {
    if (savedBin === undefined) delete process.env.AGETOR_CLAUDE_BIN;
    else process.env.AGETOR_CLAUDE_BIN = savedBin;
    rmSync(stubDir, { recursive: true, force: true });
  });

  async function probedAccount(loggedOut: boolean): Promise<string> {
    const id = account();
    const home = path.join(process.env.AGETOR_DATA_DIR!, "homes", id);
    writeFileSync(path.join(home, ".claude.json"), "{}");
    if (loggedOut) writeFileSync(path.join(home, "LOGGED_OUT"), "");
    return id;
  }
  const clearProbeCache = async () => (await import("./agent-status.ts")).__testing.clearStatusCache();

  test.skipIf(AGETOR_WINDOWS_SKIP)("a logged-out middle member is skipped at a swap, with the status line", async () => {
    await clearProbeCache();
    const a = await probedAccount(false);
    const b = await probedAccount(true);
    const c = await probedAccount(false);
    const stack = await stacks.harnessStacks.create({ label: "lo-skip", kind: "claude-code", members: [a, b, c] });
    const task = dbm.tasks.get(makeTask(a))!;
    await fo.warmStackLogins(task);
    const plan = await fo.planNextMember(task);
    expect(plan.kind).toBe("next");
    if (plan.kind !== "next") return;
    expect(plan.member.harnessId).toBe(c);
    expect(plan.skipped.map((s) => s.reason)).toContain("not logged in");
    expect(await fo.loggedOutSkipLines(plan.skipped)).toEqual([`skipped ${b}: not logged in`]);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("an unknown login state (no probe answer yet) is used: fail-open", async () => {
    await clearProbeCache();
    const a = await probedAccount(false);
    const b = await probedAccount(true);
    const stack = await stacks.harnessStacks.create({ label: "lo-open", kind: "claude-code", members: [a, b] });
    const task = dbm.tasks.get(makeTask(a))!;
    // No warm-up: nothing is cached, so b cannot be told apart and is NOT skipped.
    const plan = await fo.planNextMember(task);
    expect(plan.kind).toBe("next");
    if (plan.kind === "next") expect(plan.member.harnessId).toBe(b);
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("memberUnusableReason reads the warmed probe", async () => {
    await clearProbeCache();
    const a = await probedAccount(false);
    const b = await probedAccount(true);
    const stack = await stacks.harnessStacks.create({ label: "lo-reason", kind: "claude-code", members: [a, b] });
    const task = dbm.tasks.get(makeTask(a))!;
    await fo.warmStackLogins(task);
    expect(await fo.memberUnusableReason({ harnessId: b, enabled: true, label: b }, task)).toBe("not logged in");
    expect(await fo.memberUnusableReason({ harnessId: a, enabled: true, label: a }, task)).toBeNull();
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("every account logged out: the start is refused with the login hint", async () => {
    await clearProbeCache();
    const a = await probedAccount(true);
    const b = await probedAccount(true);
    const stack = await stacks.harnessStacks.create({ label: "lo-all", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain("not logged in");
    expect(result.ok === false && result.error).toContain("claude auth login");
    await stacks.harnessStacks.delete(stack.id);
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a logged-out CURRENT account moves the task to a logged-in backup at start", async () => {
    await clearProbeCache();
    const a = await probedAccount(true);
    const b = await probedAccount(false);
    const stack = await stacks.harnessStacks.create({ label: "lo-move", kind: "claude-code", members: [a, b] });
    const taskId = makeTask(a);
    const result = await fo.prepareTaskHarness(taskId, { manual: true });
    expect(result.ok).toBe(true);
    expect(result.ok && result.moved?.to).toBe(b);
    // The current account is named too: the walk starts after it, so
    // `plan.skipped` alone would leave the move unexplained.
    expect(result.ok && result.warnings).toContain(`skipped ${a}: not logged in`);
    await stacks.harnessStacks.delete(stack.id);
  });
});

// A `running` row left here is read by the files after this one (boot reconcile, the daemon's idle check).
afterAll(() => dropNewTasks?.());
