// POSIX-only test suite (temp files and real timers).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";
import type { Task } from "../shared/types.ts";
import { snapshotTestEnv } from "./test-data-dir.ts";

// Pre-set AGETOR_DATA_DIR before the tailer's transitive db.ts import.
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-tailer-death-"));
afterAll(restoreEnv);

const { __forTest } = await import("./claude-tailer-test-util.ts");
const { DETACHED_BACKEND, fileWrittenWithin, deathTickOutcome, setHeldSessionProbe, startDeathWatch, disposeTailerState } = await import("./claude-session-tailer.ts");
type SessionBackend = import("./claude-session-tailer.ts").SessionBackend;
type SessionLiveness = import("./claude-session-tailer.ts").SessionLiveness;
// Dynamic import (not a static top-level one) so it resolves AFTER the
// AGETOR_DATA_DIR assignment above — a static import would be hoisted and
// run before that assignment, capturing the wrong data dir (db.ts reads the
// env var at module load).
const { db, tasks, subagents } = await import("./db.ts");

interface Recorded { stream: string; data: string }
function recorder() {
  const out: Recorded[] = [];
  return {
    out,
    onChunk: (stream: string, data: string) => out.push({ stream, data }),
  };
}

function freshSession(backend?: SessionBackend) {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-death-"));
  const jsonlPath = path.join(dir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");
  const taskId = randomUUID();
  const state = __forTest.installSession(taskId, jsonlPath, backend ? { backend } : {});
  return { taskId, jsonlPath, state };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("signalSessionDeath settles the in-flight turn and emits the session-died sentinel", async () => {
  const { taskId, state } = freshSession();
  const rec = recorder();
  try {
    // A turn is in flight: push a slot whose `done` promise the driver awaits.
    const done = __forTest.pushTurnSlot(state, rec.onChunk);
    expect(__forTest.turnInFlight(state)).toBe(true);

    __forTest.signalSessionDeath(state);

    // The turn's promise resolves (with 0 — the orchestrator distinguishes a
    // death from success via the handle flag, not the exit code).
    const code = await done;
    expect(code).toBe(0);

    // A sentinel status chunk was emitted so the orchestrator flips to
    // `blocked` and the user sees why the run stopped.
    const sentinel = rec.out.find(
      (c) => c.stream === "status" && c.data.startsWith(SESSION_DIED_STATUS_PREFIX),
    );
    expect(sentinel).toBeDefined();

    // The slot was consumed — no longer in flight.
    expect(__forTest.turnInFlight(state)).toBe(false);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("signalSessionDeath is a no-op when no turn is in flight (idle session death)", async () => {
  const { taskId, state } = freshSession();
  const rec = recorder();
  try {
    // No slot pushed and no reattach onEndOfTurn → not in flight.
    expect(__forTest.turnInFlight(state)).toBe(false);

    __forTest.signalSessionDeath(state);

    // Nothing emitted — an idle session dying between turns isn't a "running
    // task" problem, so we don't surface a spurious blocked event.
    expect(rec.out.length).toBe(0);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("F5: a throwing heldSessionProbe is treated as not-held (no crash, no emission)", async () => {
  const { taskId, state } = freshSession();
  const rec = recorder();
  const prevProbe = setHeldSessionProbe(() => { throw new Error("boom: SQLite busy"); });
  try {
    // No slot pushed and no reattach onEndOfTurn → not in flight — the only
    // way this call reaches the probe at all is the `!turnInFlight` guard.
    expect(__forTest.turnInFlight(state)).toBe(false);

    // Must not throw out of signalSessionDeath even though the probe does.
    expect(() => __forTest.signalSessionDeath(state)).not.toThrow();

    // Treated as "not held" (same as the probe returning false / being unset)
    // → the no-op idle-death path, nothing emitted.
    expect(rec.out.length).toBe(0);
  } finally {
    setHeldSessionProbe(prevProbe);
    __forTest.uninstallSession(taskId);
  }
});


test.skipIf(AGETOR_WINDOWS_SKIP)("deathTickOutcome: only consecutive gone+stale ticks fire; alive/unreachable/fresh-log reset", () => {
  const t = 4;
  // A live or merely-unreachable probe always resets, regardless of accumulated misses.
  expect(deathTickOutcome({ liveness: "alive", logFresh: false, misses: 3, threshold: t })).toBe("reset");
  expect(deathTickOutcome({ liveness: "unreachable", logFresh: false, misses: 3, threshold: t })).toBe("reset");
  // A `gone` probe is vetoed by a freshly-written log (agent provably alive).
  expect(deathTickOutcome({ liveness: "gone", logFresh: true, misses: 3, threshold: t })).toBe("reset");
  // `gone` + stale log accumulates, then fires on the threshold-th consecutive tick.
  expect(deathTickOutcome({ liveness: "gone", logFresh: false, misses: 0, threshold: t })).toBe("wait");
  expect(deathTickOutcome({ liveness: "gone", logFresh: false, misses: 2, threshold: t })).toBe("wait");
  expect(deathTickOutcome({ liveness: "gone", logFresh: false, misses: 3, threshold: t })).toBe("fire");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("fileWrittenWithin: true for a just-written file, false once it ages out, false when missing", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-recency-"));
  const f = path.join(dir, "log.jsonl");
  writeFileSync(f, "x");
  expect(fileWrittenWithin(f, 3_000)).toBe(true);
  // Backdate the mtime well past the window.
  const old = Date.now() / 1000 - 60;
  utimesSync(f, old, old);
  expect(fileWrittenWithin(f, 3_000)).toBe(false);
  expect(fileWrittenWithin(path.join(dir, "nope.jsonl"), 3_000)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("signalSessionDeath fires the reattach onEndOfTurn hook when there's no slot", async () => {
  const { taskId, state } = freshSession();
  try {
    // Reattached in-flight run: no in-process slot, but an onEndOfTurn hook the
    // orchestrator installed so it can flip the run row on completion.
    let fired = false;
    state.onEndOfTurn = () => { fired = true; };
    expect(__forTest.turnInFlight(state)).toBe(true);

    __forTest.signalSessionDeath(state);

    expect(fired).toBe(true);
    // Fire-once: the hook is cleared so a stray later tick can't double-fire.
    expect(state.onEndOfTurn).toBeNull();
    expect(__forTest.turnInFlight(state)).toBe(false);
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("death through the tailer: the sentinel names the session as its backend describes it", async () => {
  const { backend } = controllableBackend();
  const { taskId, state } = freshSession(backend);
  try {
    const out: Recorded[] = [];
    const done = __forTest.pushTurnSlot(state, (stream: string, data: string) => { out.push({ stream, data }); });
    __forTest.signalSessionDeath(state);
    expect(await done).toBe(0);
    const died = out.find((c) => c.stream === "status" && c.data.startsWith(SESSION_DIED_STATUS_PREFIX));
    expect(died?.data).toContain("test session ended unexpectedly");
  } finally {
    __forTest.uninstallSession(taskId);
  }
});

test("the detached backend has nothing to interrupt or close and never claims the agent is alive or gone", async () => {
  expect(DETACHED_BACKEND.kind).toBe("detached");
  expect(await DETACHED_BACKEND.liveness()).toBe("unreachable");
  expect(await DETACHED_BACKEND.agentPid()).toBeNull();
  await DETACHED_BACKEND.interrupt();
  await DETACHED_BACKEND.close();
});

/* ────────────────────────────────────────────────────────────────────────── *
 * `setHeldSessionProbe` widens BOTH `startDeathWatch`'s poll-reset guard and
 * `signalSessionDeath`'s early-return guard from `!turnInFlight(state)` to
 * `!turnInFlight(state) && !heldSessionProbe?.(taskId)` (a task held open for
 * background agents keeps its death watch armed). The cases above exercise
 * `signalSessionDeath` directly; the cases below drive the REAL poll timer
 * `startDeathWatch` arms, against a backend whose liveness the test flips.
 * ────────────────────────────────────────────────────────────────────────── */

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** A backend whose liveness answer the test controls at runtime. */
function controllableBackend() {
  let liveness: SessionLiveness = "alive";
  const backend: SessionBackend = {
    kind: "test",
    describe: () => "test session",
    liveness: async () => liveness,
    agentPid: () => null,
    interrupt: async () => {},
    close: async () => {},
  };
  return { backend, setGone(gone: boolean) { liveness = gone ? "gone" : "alive"; } };
}

/** Minimal `tasks` row so `subagents.insertIfAbsent`'s `task_id` FK has something real to point at. */
function baseTask(id: string): Task {
  return {
    id,
    title: "death-watch held test",
    prompt: "p",
    column: "running",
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
    references: [], backlog: [], plans: [], draft: null,
    runId: null,
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/** Real end-to-end wait past the death watch's threshold: DEATH_POLL_MS(400)
 *  * DEATH_MISS_THRESHOLD(4) consecutive `gone` ticks + DEATH_GRACE_MS(250),
 *  plus generous scheduling slack. */
const DEATH_WINDOW_MS = 2_500;

const HELD_DEATH_TEXT = "ended while background agents were running — the background agents were ended (a card held open for them is released)";

/** An idle synthetic session (no turn in flight) whose transcript was written a minute ago, so the
 *  death watch's "was the log just written?" veto can never mask the `gone` probes the test drives. */
function setupIdleHeld() {
  const ctrl = controllableBackend();
  const { taskId, jsonlPath, state } = freshSession(ctrl.backend);
  const old = Date.now() / 1000 - 60;
  utimesSync(jsonlPath, old, old);
  tasks.insert(baseTask(taskId));
  const rec = recorder();
  state.lastChunk = rec.onChunk as never;
  expect(__forTest.turnInFlight(state)).toBe(false);
  return { ctrl, taskId, state, rec };
}

function cleanupHeld(taskId: string, state: Parameters<typeof disposeTailerState>[0]) {
  disposeTailerState(state); // clears any still-armed timers
  __forTest.uninstallSession(taskId);
  db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]); // cascades subagents/runs/run_events
}

test.skipIf(AGETOR_WINDOWS_SKIP)(
  "startDeathWatch stays armed (misses accumulate) when idle but heldSessionProbe is true, "
  + "and fires the held-death line + orphans subagents after the threshold",
  async () => {
    const { ctrl, taskId, state, rec } = setupIdleHeld();
    const prevProbe = setHeldSessionProbe((id) => id === taskId);
    try {
      subagents.insertIfAbsent({
        id: "agent-1",
        taskId,
        runId: null,
        parentKind: "subagent",
        agentType: "Explore",
        description: "held probe test",
        spawnDepth: 1,
        sourcePath: "/tmp/fake-agent-1.jsonl",
        status: "running",
        startedAt: Date.now(),
        endedAt: null,
      });
      ctrl.setGone(true);
      startDeathWatch(state);
      await wait(DEATH_WINDOW_MS);

      // Held-death case (no turn in flight, task held for background agents):
      // the sentinel prefix would falsely imply the orchestrator flips the
      // card to `blocked`, but a held task actually releases to `review` —
      // so this path emits the honest, prefix-free held-death wording.
      expect(rec.out.find((c) => c.stream === "status" && c.data.startsWith(SESSION_DIED_STATUS_PREFIX))).toBeUndefined();
      expect(rec.out.find((c) => c.stream === "status" && c.data.includes(HELD_DEATH_TEXT))).toBeDefined();
      expect(subagents.get("agent-1")?.status).toBe("orphaned");
    } finally {
      setHeldSessionProbe(prevProbe);
      cleanupHeld(taskId, state);
    }
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)(
  "startDeathWatch resets misses (never fires) when idle and heldSessionProbe returns false",
  async () => {
    const { ctrl, taskId, state, rec } = setupIdleHeld();
    const prevProbe = setHeldSessionProbe(() => false);
    try {
      ctrl.setGone(true);
      startDeathWatch(state);
      await wait(DEATH_WINDOW_MS);
      expect(rec.out).toEqual([]);
    } finally {
      setHeldSessionProbe(prevProbe);
      cleanupHeld(taskId, state);
    }
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)(
  "startDeathWatch resumes probing once heldSessionProbe flips false→true mid-watch",
  async () => {
    const { ctrl, taskId, state, rec } = setupIdleHeld();
    let held = false;
    const prevProbe = setHeldSessionProbe((id) => held && id === taskId);
    try {
      ctrl.setGone(true);
      startDeathWatch(state);
      await wait(1_000);
      expect(rec.out).toEqual([]);

      held = true;
      await wait(DEATH_WINDOW_MS);
      expect(rec.out.find((c) => c.stream === "status" && c.data.includes(HELD_DEATH_TEXT))).toBeDefined();
    } finally {
      setHeldSessionProbe(prevProbe);
      cleanupHeld(taskId, state);
    }
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)(
  "intentional teardown (disposeTailerState) clears the death timer even while heldSessionProbe is true "
  + "— no zombie timer, no false death after a legit kill",
  async () => {
    const { ctrl, taskId, state, rec } = setupIdleHeld();
    const prevProbe = setHeldSessionProbe((id) => id === taskId);
    try {
      ctrl.setGone(true);
      startDeathWatch(state);
      // Torn down right away (delete / archive / agent switch on a held task); left alone this is
      // exactly the setup that fires death in the first test above.
      disposeTailerState(state);
      await wait(DEATH_WINDOW_MS);
      expect(rec.out).toEqual([]);
    } finally {
      setHeldSessionProbe(prevProbe);
      cleanupHeld(taskId, state);
    }
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)(
  "F5: a throwing heldSessionProbe on the real poll interval never crashes the tick and behaves as not-held",
  async () => {
    const { ctrl, taskId, state, rec } = setupIdleHeld();
    const prevProbe = setHeldSessionProbe(() => { throw new Error("boom: SQLite busy"); });
    try {
      ctrl.setGone(true);
      startDeathWatch(state);
      await wait(DEATH_WINDOW_MS);
      // `heldProbeSafe` swallows the throw and returns false, so `misses` resets every tick.
      expect(rec.out).toEqual([]);
    } finally {
      setHeldSessionProbe(prevProbe);
      cleanupHeld(taskId, state);
    }
  },
);
