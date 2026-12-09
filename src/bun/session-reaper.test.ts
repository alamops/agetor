// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import — a `beforeAll`
// hook would race with any sibling test file that already imported db.ts in
// this process (see orchestrator.test.ts's identical comment). Every test
// below reaches `./orchestrator.ts`/`./db.ts` only through a dynamic
// `await import(...)` inside the test body, so this top-level assignment is
// guaranteed to run first.
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-reap-test-"));
// Drive claude through the in-process fake driver instead of tmux + the real
// CLI (orchestrator.test.ts's pattern). AGETOR_CLAUDE_BIN/AGETOR_TMUX_BIN are
// also overridden to `/bin/echo` so the agent-status/tmux preflights inside
// startTask pass without either binary installed, and so any tmux call the
// reaper's kill path makes (`killTaskSession` → `tmux kill-session`) is a
// harmless no-op against `/bin/echo` rather than touching the user's real
// tmux socket.
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
const FAKE_TMUX_DIR = mkdtempSync(path.join(tmpdir(), "agetor-reap-tmux-"));
process.env.AGETOR_TMUX_BIN = fakeTmuxRememberingKills(FAKE_TMUX_DIR);
process.env.AGETOR_CLAUDE_ARGS = "";

/** A tmux stand-in that answers every command like `/bin/echo` (exit 0, args
 *  echoed) but remembers the sessions it was asked to kill (`kill-session`,
 *  or the reaper's conditional `if-shell -F -t =<name>: … kill-session`) and
 *  then answers `has-session` for them the way tmux does for a missing one.
 *  The kill path only counts a session as killed once tmux confirms it is
 *  gone, which `/bin/echo` (every session alive forever) can never do. A `#!`
 *  script, so control mode never picks it up. While `<dir>/pause-kill` exists
 *  the conditional kill touches `<dir>/kill-started` and waits (up to ~10 s),
 *  so a test can act in the middle of a teardown. Every `send-keys` and
 *  `paste-buffer` is logged to `<dir>/input`, so a test can prove nothing was
 *  typed into a session. */
function fakeTmuxRememberingKills(dir: string): string {
  const bin = path.join(dir, "tmux");
  writeFileSync(
    bin,
    `#!/bin/sh
killed="${dir}/killed"
while [ "$1" = "-L" ] || [ "$1" = "-S" ] || [ "$1" = "-f" ]; do shift 2; done
case "$1" in
  has-session)
    name="\${3#=}"
    if [ -f "$killed" ] && grep -qxF "$name" "$killed"; then
      echo "can't find session: =$name" >&2
      exit 1
    fi ;;
  kill-session) echo "\${3#=}" >> "$killed" ;;
  send-keys|paste-buffer) echo "$@" >> "${dir}/input" ;;
  if-shell)
    if [ -f "${dir}/pause-kill" ]; then
      : > "${dir}/kill-started"
      i=0
      while [ -f "${dir}/pause-kill" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done
    fi
    t="\${4#=}"; echo "\${t%:}" >> "$killed" ;;
esac
echo "$@"
`,
    { mode: 0o755 },
  );
  return bin;
}

/** Create a claude-code task with worktree isolation off, so no real git
 *  branch/worktree is materialized in the repo running the test suite (see
 *  the worktree-isolation warning in CLAUDE.md and orchestrator.test.ts's
 *  identical convention). */
async function createClaudeTask(title: string) {
  const { createTask } = await import("./orchestrator.ts");
  const created = await createTask({
    title,
    prompt: "hello",
    agent: "claude-code",
    workdir: process.cwd(),
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);
  return created.task;
}

/** Install a synthetic in-memory `SessionState` for `taskId` (the same
 *  `__forTest.installSession` helper orchestrator.test.ts's fold-while-busy
 *  test uses) and back-date its activity clock so `sessionIdleInfo` reports
 *  it idle for at least `aheadOfNowMs` beyond "now". The fake claude driver
 *  never touches claude-tmux at all, so nothing does this automatically —
 *  tests that want the reaper's in-memory-session branch (rather than its
 *  no-in-memory-state `task.updatedAt` fallback) must install one by hand. */
async function installIdleSession(taskId: string, idleMs: number) {
  const claudeTmux = await import("./claude-tmux.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-reap-session-"));
  const jsonlPath = path.join(dir, `${randomUUID()}.jsonl`);
  writeFileSync(jsonlPath, "");
  const state = claudeTmux.__forTest.installSession(taskId, jsonlPath);
  state.lastActivityAt = Date.now() - idleMs;
  return state;
}

test.skipIf(AGETOR_WINDOWS_SKIP)("reaps a claude task whose in-memory session has been idle past the threshold, and appends a hibernation status event", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("idle reap candidate");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");

  // Let the fake driver's ~20ms turn resolve so `active` no longer holds this
  // run — otherwise the in-flight guard would (correctly, but uninterestingly
  // for THIS test) block the reap regardless of idle time.
  await new Promise((r) => setTimeout(r, 80));

  await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);

  try {
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);

    const { reaped } = await reapIdleSessions();

    expect(reaped).toContain(taskId);
    expect(claudeTmux.hasSessionState(taskId)).toBe(false);

    const events = runs.eventsForTask(taskId);
    const hibernated = events.find(
      (e) => e.stream === "status" && e.data.includes("hibernated"),
    );
    expect(hibernated).toBeDefined();
    expect(hibernated?.data).toContain(`${Math.round(IDLE_SESSION_REAP_MS / 60_000)}m idle`);
  } finally {
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("does not reap a task whose run is still active (a turn in flight)", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");

  const task = await createClaudeTask("in-flight guard");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");

  try {
    // TIMING INVARIANT (mirrors orchestrator.test.ts's fold-while-busy test):
    // no `await` runs between `startTask` resolving and this call, so
    // `active` is guaranteed to still hold this run's handle — the fake
    // driver doesn't resolve the turn for ~20ms. `reapIdleSessions` itself
    // does no internal `await` before consulting `active`, so this captures
    // the in-flight state precisely.
    const { reaped } = await reapIdleSessions();
    expect(reaped).not.toContain(taskId);
  } finally {
    // Let the in-flight fake turn resolve before the row is deleted out from
    // under its timer.
    await new Promise((r) => setTimeout(r, 80));
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("does not reap a task with a pending interaction", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { registerScrapedAskQuestions, cancelPendingForTask } = await import("./interactions.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("pending interaction guard");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  const runId = started.runId;
  await new Promise((r) => setTimeout(r, 80)); // let the turn resolve, clearing `active`

  await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);

  registerScrapedAskQuestions({
    taskId,
    runId,
    questions: [{ question: "Pick one", options: [{ label: "A" }, { label: "B" }] }],
    fingerprint: "fp-reap-guard",
  });

  try {
    const { reaped } = await reapIdleSessions();
    expect(reaped).not.toContain(taskId);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
  } finally {
    cancelPendingForTask(taskId, "test cleanup");
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("does not reap a session that has been idle for less than the threshold", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");

  const task = await createClaudeTask("young session guard");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  await new Promise((r) => setTimeout(r, 80)); // let the turn resolve, clearing `active`

  // Comfortably below IDLE_SESSION_REAP_MS (30min) — "just showed life".
  await installIdleSession(taskId, 1_000);

  try {
    const { reaped } = await reapIdleSessions();
    expect(reaped).not.toContain(taskId);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
  } finally {
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("never considers a codex task, even when its updatedAt is old enough to otherwise qualify", async () => {
  const { createTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const created = await createTask({
    title: "codex is never a reap candidate",
    prompt: "hello",
    agent: "codex",
    workdir: process.cwd(),
    isolation: "none",
  });
  if ("error" in created) throw new Error(created.error);
  const taskId = created.task.id;

  // `tasks.update` always stamps `updatedAt` to "now", so the only way to
  // simulate an old row is a raw UPDATE — mirroring how these tests already
  // reach into `db` directly for cleanup. If the reaper didn't filter on
  // agent kind up front, this alone would make the task eligible via the
  // no-in-memory-state `task.updatedAt` fallback (there's no live tmux
  // session to make `sessionLiveness` say "gone", and `/bin/echo` standing in
  // for tmux always reports "alive").
  db.run(`UPDATE tasks SET updated_at = ? WHERE id = ?`, [
    Date.now() - IDLE_SESSION_REAP_MS - 60_000,
    taskId,
  ]);

  try {
    const { reaped } = await reapIdleSessions();
    expect(reaped).not.toContain(taskId);
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("after a reap, a follow-up routes through the resume path (new run, not a live-session paste)", async () => {
  const { startTask, sendInput, reapIdleSessions } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("reap then resume");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  const originalRunId = started.runId;
  await new Promise((r) => setTimeout(r, 80)); // let the turn resolve, clearing `active`

  await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);

  try {
    const { reaped } = await reapIdleSessions();
    expect(reaped).toContain(taskId);
    // This is the exact signal `sendClaudeTurn` branches on: with no
    // in-memory session state, it must take `spawnResumedSession` instead of
    // `sendTurnInExistingSession`'s live-session paste path.
    expect(claudeTmux.hasSessionState(taskId)).toBe(false);

    const sent = await sendInput(originalRunId, "are you still there?");
    expect(sent.delivered).toBe(true);
    if (!sent.delivered) return;

    // `spawnResumedSession` always creates a brand-new run row (unlike the
    // fold-while-busy path, which reuses the active run) — this is the
    // observable proof the resume branch, not the paste branch, ran.
    expect(sent.runId).not.toBe(originalRunId);

    const rows = runs.listForTask(taskId);
    expect(rows.map((r) => r.id).sort()).toEqual([originalRunId, sent.runId].sort());

    // `spawnResumedSession` emits one of these two status lines unconditionally
    // right after spawning — the fake driver never stamps a claudeSessionId,
    // so this run takes the "no prior session" branch, but either phrasing
    // proves the resume path (not the paste path, which never emits either).
    const resumeStatus = runs
      .eventsForTask(taskId)
      .find(
        (e) =>
          e.runId === sent.runId
          && e.stream === "status"
          && (e.data.includes("resuming claude session") || e.data.includes("no prior claude session")),
      );
    expect(resumeStatus).toBeDefined();

    // Let the resumed fake turn resolve before cleanup deletes the row out
    // from under its ~20ms timer.
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a follow-up sent while a reap is tearing the session down waits for it and resumes, never pasting into the dying session", async () => {
  const { startTask, sendInput, reapIdleSessions, __testing } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("follow-up during reap teardown");
  const taskId = task.id;
  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  const originalRunId = started.runId;
  await new Promise((r) => setTimeout(r, 80)); // let the turn resolve, clearing `active`

  await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);
  const pause = path.join(FAKE_TMUX_DIR, "pause-kill");
  const startedMarker = path.join(FAKE_TMUX_DIR, "kill-started");
  rmSync(startedMarker, { force: true });
  writeFileSync(pause, "");
  try {
    const reap = reapIdleSessions();
    const deadline = Date.now() + 10_000;
    while (!existsSync(startedMarker)) {
      if (Date.now() > deadline) throw new Error("the reap never reached its kill");
      await new Promise((r) => setTimeout(r, 10));
    }
    // Mid-teardown: the kill is in flight and the in-memory state is still
    // there, the exact window a follow-up used to paste into.
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
    const inputLog = path.join(FAKE_TMUX_DIR, "input");
    rmSync(inputLog, { force: true });
    const send = sendInput(originalRunId, "still there?");
    // Checkpoint: release the kill only once the send has been admitted by
    // `sendClaudeTurn`, so it is provably waiting on this teardown.
    const admitDeadline = Date.now() + 10_000;
    while (!__testing.claudeSendAdmittedForTest(taskId)) {
      if (Date.now() > admitDeadline) throw new Error("the follow-up never reached sendClaudeTurn");
      await new Promise((r) => setTimeout(r, 5));
    }
    // Still paused: nothing has been typed or pasted into the dying session.
    const sessionName = claudeTmux.sessionNameFor(taskId);
    const typedWhilePaused = existsSync(inputLog) ? readFileSync(inputLog, "utf8") : "";
    expect(typedWhilePaused).not.toContain(sessionName);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
    rmSync(pause, { force: true });

    expect((await reap).reaped).toContain(taskId);
    const sent = await send;
    expect(sent.delivered).toBe(true);
    if (!sent.delivered) return;
    // A new run row is the resume path; the paste path reuses the old run.
    expect(sent.runId).not.toBe(originalRunId);
    // And at no point did the follow-up reach the killed session's pane.
    expect(existsSync(inputLog) ? readFileSync(inputLog, "utf8") : "").not.toContain(sessionName);
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    rmSync(pause, { force: true });
    rmSync(startedMarker, { force: true });
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("back-to-back reap sweeps never reap the same task twice", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("no double reap");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  await new Promise((r) => setTimeout(r, 80)); // let the turn resolve, clearing `active`

  await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);

  try {
    // Honest caveat: `reapIdleSessions` has no internal `await` in its body
    // (confirmed by reading orchestrator.ts) — every await it might hit
    // (tasks.get, dropSession, runs.appendEvent) is actually synchronous
    // (sqlite + in-memory work), so calling it twice back-to-back can never
    // produce TRUE interleaving in this single-threaded runtime: the first
    // call runs to completion (including resetting the `reapInFlight` mutex)
    // before the second call's body even starts. Exercising a genuine race
    // would require monkeypatching an internal export mid-sweep, which no
    // existing test in this codebase does and which the task brief asked not
    // to invent. What IS testable — and still a real regression guard for the
    // documented invariant — is that neither call double-reaps: the second
    // sweep must see the session already gone and the task's `updatedAt`
    // freshly bumped (recent, not idle), so its `task.updatedAt` fallback
    // correctly declines a second time.
    const [first, second] = await Promise.all([reapIdleSessions(), reapIdleSessions()]);

    const hits = (first.reaped.includes(taskId) ? 1 : 0) + (second.reaped.includes(taskId) ? 1 : 0);
    expect(hits).toBe(1);

    const hibernatedEvents = runs
      .eventsForTask(taskId)
      .filter((e) => e.stream === "status" && e.data.includes("hibernated"));
    expect(hibernatedEvents.length).toBe(1);
  } finally {
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("runs.lastEventData returns the most recently appended MAIN-stream event's data, and null for an eventless run", async () => {
  const { db, runs } = await import("./db.ts");

  // run_events.run_id carries an FK to runs(id) (ON DELETE CASCADE), so this
  // needs a real task + run row, not a bare uuid.
  const task = await createClaudeTask("lastEventData accessor");
  const taskId = task.id;
  const runId = randomUUID();
  runs.insert({
    id: runId,
    taskId,
    agent: "claude-code",
    status: "running",
    startedAt: Date.now(),
    endedAt: null,
    exitCode: null,
    tmuxSession: null,
    claudeSessionId: null,
    codexSessionId: null,
    cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
  });

  try {
    expect(runs.lastEventData(runId)).toBeNull();

    runs.appendEvent(runId, "status", "first");
    expect(runs.lastEventData(runId)).toBe("first");

    runs.appendEvent(runId, "status", "second");
    expect(runs.lastEventData(runId)).toBe("second");

    // Re-appending the same text is exactly what the reap guard checks for —
    // confirm the accessor reports it as unchanged (still "second", not a
    // stale read behind the new row).
    runs.appendEvent(runId, "status", "second");
    expect(runs.lastEventData(runId)).toBe("second");

    // A subagent row landing after the breadcrumb must NOT become "the last
    // event" — the guard compares main-stream text against main-stream text.
    runs.appendEvent(runId, "assistant", "subagent chatter", null, "subagent-1");
    expect(runs.lastEventData(runId)).toBe("second");
  } finally {
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("never appends the hibernate breadcrumb twice in a row to the same run, even across a re-reap regression", async () => {
  // Regression guard for the tmux 3.6a `probeSessionActivity` bug (see
  // docs/plans/fix-permission-mode-status-spam.md, "Follow-up" section): a
  // broken probe made every idle-fallback check look like "never attached,
  // idle since 1970", so `reapIdleSessions` re-reaped the same
  // already-hibernated task on every 5-minute sweep and appended a fresh
  // duplicate breadcrumb each time (528 rows across 12 tasks in prod). The
  // probe fix is covered by `parseSessionActivityLine`'s unit tests in
  // claude-tmux.test.ts; this test exercises the defense-in-depth backstop
  // instead — it doesn't rely on the probe being broken, it simulates a
  // re-reap directly (reinstalling an idle in-memory session on the very run
  // the first sweep already hibernated) and asserts the breadcrumb still
  // can't duplicate no matter what caused the second sweep to think the task
  // was idle again.
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("no double hibernate breadcrumb");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  const runId = started.runId;
  // Let the fake driver's turn resolve so `active` no longer holds this run
  // — otherwise the in-flight guard would (correctly) block every reap
  // attempt below regardless of idle time.
  await new Promise((r) => setTimeout(r, 100));

  try {
    // First sweep: genuinely idle in-memory session → reaps and appends the
    // hibernate breadcrumb once.
    await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);
    const first = await reapIdleSessions();
    expect(first.reaped).toContain(taskId);

    const afterFirst = runs
      .eventsForTask(taskId)
      .filter((e) => e.runId === runId && e.stream === "status" && e.data.includes("hibernated"));
    expect(afterFirst.length).toBe(1);

    // Simulate the regression: something makes the reaper see this exact
    // task/run as idle again on the very next sweep (in prod this was the
    // broken tmux probe; here we reinstall an idle session directly so the
    // test doesn't depend on reproducing the tmux 3.6a bug itself). No
    // follow-up message was sent, so `recent` still resolves to the same
    // run — this is the scenario the guard exists for.
    await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);
    const second = await reapIdleSessions();
    expect(second.reaped).toContain(taskId);

    const afterSecond = runs
      .eventsForTask(taskId)
      .filter((e) => e.runId === runId && e.stream === "status" && e.data.includes("hibernated"));
    // The guard must have skipped the duplicate append — still exactly one
    // hibernate breadcrumb on this run, not two.
    expect(afterSecond.length).toBe(1);
    expect(afterSecond[0]!.data).toBe(afterFirst[0]!.data);
  } finally {
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("does not reap an idle session whose claude still runs a tool shell (a quiet background command)", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const toolShells = await import("./claude-tool-shells.ts");
  const { IDLE_SESSION_REAP_MS } = await import("../shared/types.ts");

  const task = await createClaudeTask("live tool shell guard");
  const taskId = task.id;

  const started = await startTask(taskId);
  if (!("runId" in started)) throw new Error("expected the run to start");
  await new Promise((r) => setTimeout(r, 80)); // let the turn resolve, clearing `active`

  // Idle by every transcript/pane clock, no subagent row running (an inferred
  // backstop may already have settled it) — only the process table knows the
  // shell is alive.
  await installIdleSession(taskId, IDLE_SESSION_REAP_MS + 5_000);
  const probed: string[] = [];
  toolShells.__testing.setProbe(async (id) => {
    probed.push(id);
    return id === taskId ? { toolShellPids: [4242], liveOutputIds: new Set(["bquiet1"]) } : null;
  });

  try {
    const { reaped } = await reapIdleSessions();
    expect(probed).toContain(taskId);
    expect(reaped).not.toContain(taskId);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
    expect(runs.eventsForTask(taskId).some((e) => e.stream === "status" && e.data.includes("hibernated"))).toBe(false);

    // Once the shell is gone the same session is reaped as before.
    toolShells.__testing.setProbe(async () => ({ toolShellPids: [], liveOutputIds: new Set() }));
    const second = await reapIdleSessions();
    expect(second.reaped).toContain(taskId);
  } finally {
    toolShells.__testing.setProbe(null);
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("enforces MAX_WARM_IDLE_CLAUDE_SESSIONS (LRU): keeps the newest 3 warm idle sessions and hibernates older excess ones past WARM_IDLE_MIN_AGE_MS", async () => {
  const { startTask, reapIdleSessions } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const { MAX_WARM_IDLE_CLAUDE_SESSIONS, WARM_IDLE_MIN_AGE_MS } = await import("../shared/types.ts");

  const total = MAX_WARM_IDLE_CLAUDE_SESSIONS + 2;
  const createdIds: string[] = [];
  for (let i = 0; i < total; i++) {
    const t = await createClaudeTask(`lru warm ${i}`);
    createdIds.push(t.id);
    const started = await startTask(t.id);
    if (!("runId" in started)) throw new Error("expected run to start");
  }
  await new Promise((r) => setTimeout(r, 80));

  // All 5 are well below IDLE_SESSION_REAP_MS (10m), but past WARM_IDLE_MIN_AGE_MS (1m).
  // Index 0 is newest (most recently active); index total-1 is oldest.
  for (let i = 0; i < total; i++) {
    await installIdleSession(createdIds[i]!, WARM_IDLE_MIN_AGE_MS + (i + 1) * 15_000);
  }

  try {
    const { reaped } = await reapIdleSessions();
    // Newest MAX_WARM_IDLE_CLAUDE_SESSIONS stay warm; oldest 2 are hibernated.
    for (let i = 0; i < MAX_WARM_IDLE_CLAUDE_SESSIONS; i++) {
      expect(reaped).not.toContain(createdIds[i]!);
      expect(claudeTmux.hasSessionState(createdIds[i]!)).toBe(true);
    }
    for (let i = MAX_WARM_IDLE_CLAUDE_SESSIONS; i < total; i++) {
      expect(reaped).toContain(createdIds[i]!);
      expect(claudeTmux.hasSessionState(createdIds[i]!)).toBe(false);
      const ev = runs.eventsForTask(createdIds[i]!).find(
        (e) => e.stream === "status" && e.data.includes("hibernated to free memory"),
      );
      expect(ev).toBeDefined();
    }
  } finally {
    for (const id of createdIds) {
      claudeTmux.__forTest.uninstallSession(id);
      db.run(`DELETE FROM tasks WHERE id = ?`, [id]);
    }
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseAllSessionActivities parses batched tmux list-sessions output and ignores malformed lines", async () => {
  const { parseAllSessionActivities } = await import("./claude-tmux.ts");
  const map = parseAllSessionActivities([
    "agetor-aaa111\t0:1785511908",
    "agetor-bbb222\t1:1785512000",
    "malformed-no-tab",
    "agetor-ccc333\t:",
    "",
  ].join("\n"));
  expect(map.size).toBe(2);
  expect(map.get("agetor-aaa111")).toEqual({ attached: false, activityAt: 1785511908 * 1000 });
  expect(map.get("agetor-bbb222")).toEqual({ attached: true, activityAt: 1785512000 * 1000 });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("post-turn auto-hibernate drops idle Claude session once grace elapses (with saved claudeSessionId) and follow-up transparently resumes it", async () => {
  const { startTask, sendInput, __testing } = await import("./orchestrator.ts");
  const { db, runs } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");

  const prevDelay = __testing.setPostTurnHibernateDelayMsForTest(30);
  const task = await createClaudeTask("post-turn hibernate resume");
  const taskId = task.id;
  try {
    const started = await startTask(taskId);
    if (!("runId" in started)) throw new Error("expected run to start");
    await new Promise((r) => setTimeout(r, 80));

    // Persist a resumable claude_session_id and install an idle session.
    const savedId = "11111111-2222-3333-4444-555555555555";
    db.run(`UPDATE runs SET claude_session_id = ? WHERE id = ?`, [savedId, started.runId]);
    await installIdleSession(taskId, 200);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);

    // Schedule post-turn hibernate and wait for it to land. A fixed 120 ms
    // sleep was flaky on loaded macOS runners: the hibernate timer can fire
    // well after the test grace window, so poll for both effects instead.
    __testing.schedulePostTurnHibernateForTest(taskId);
    let hibernated: { stream: string; data: string } | undefined;
    const hibernateDeadline = Date.now() + 5000;
    while (Date.now() < hibernateDeadline) {
      hibernated = runs.eventsForTask(taskId).find(
        (e) => e.stream === "status" && e.data === "session hibernated after turn — next message will resume it",
      );
      if (hibernated && !claudeTmux.hasSessionState(taskId)) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    expect(claudeTmux.hasSessionState(taskId)).toBe(false);
    expect(hibernated).toBeDefined();

    // Sending a follow-up transparently resumes via `claude --resume <savedId>`.
    const followUp = await sendInput(started.runId, "continue work");
    expect(followUp.delivered).toBe(true);
    if (!followUp.delivered) throw new Error("expected follow-up to be delivered");
    expect(followUp.runId).toBeTruthy();
    expect(followUp.runId).not.toBe(started.runId);
    await new Promise((r) => setTimeout(r, 80));

    const resumed = runs.eventsForTask(taskId).find(
      (e) => e.stream === "status" && e.data.includes(`resuming claude session ${savedId.slice(0, 8)}`),
    );
    expect(resumed).toBeDefined();
  } finally {
    __testing.setPostTurnHibernateDelayMsForTest(prevDelay);
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("post-turn auto-hibernate refuses to drop a session without a saved claudeSessionId", async () => {
  const { startTask, __testing } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");

  const prevDelay = __testing.setPostTurnHibernateDelayMsForTest(20);
  const task = await createClaudeTask("post-turn hibernate no session id");
  const taskId = task.id;
  try {
    const started = await startTask(taskId);
    if (!("runId" in started)) throw new Error("expected run to start");
    await new Promise((r) => setTimeout(r, 80));

    // Ensure no claude_session_id is stored for this task.
    db.run(`UPDATE runs SET claude_session_id = NULL WHERE task_id = ?`, [taskId]);
    await installIdleSession(taskId, 200);

    const dropped = await __testing.tryPostTurnHibernateForTest(taskId);
    expect(dropped).toBe(false);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
  } finally {
    __testing.setPostTurnHibernateDelayMsForTest(prevDelay);
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("post-turn auto-hibernate skips when a pending interaction or live tool shell is active, and cancels when a follow-up starts", async () => {
  const { startTask, sendInput, __testing } = await import("./orchestrator.ts");
  const { db } = await import("./db.ts");
  const claudeTmux = await import("./claude-tmux.ts");
  const interactions = await import("./interactions.ts");
  const toolShells = await import("./claude-tool-shells.ts");

  const prevDelay = __testing.setPostTurnHibernateDelayMsForTest(50);
  const task = await createClaudeTask("post-turn hibernate guards");
  const taskId = task.id;
  let pendingId: string | null = null;
  try {
    const started = await startTask(taskId);
    if (!("runId" in started)) throw new Error("expected run to start");
    await new Promise((r) => setTimeout(r, 80));

    db.run(`UPDATE runs SET claude_session_id = ? WHERE id = ?`, ["aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", started.runId]);
    await installIdleSession(taskId, 500);

    // Guard 1: pending prompt blocks hibernation.
    const reg = interactions.registerTmuxPrompt({
      taskId,
      runId: started.runId,
      paneText: "Allow bash?",
      choices: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }],
      cursorIndex: 0,
      nav: "vertical",
      fingerprint: "fp-post-turn-guard",
    });
    pendingId = reg.id;
    expect(await __testing.tryPostTurnHibernateForTest(taskId)).toBe(false);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
    interactions.answerTmuxPrompt(reg.id, { key: "__external__" });
    pendingId = null;

    // Guard 2: live tool shell blocks hibernation.
    toolShells.__testing.setProbe(async (id) =>
      id === taskId ? { toolShellPids: [99999], liveOutputIds: new Set(["b1"]) } : null,
    );
    expect(await __testing.tryPostTurnHibernateForTest(taskId)).toBe(false);
    expect(claudeTmux.hasSessionState(taskId)).toBe(true);
    toolShells.__testing.setProbe(null);

    // Guard 3: scheduling a timer and sending a follow-up cancels the pending timer.
    __testing.schedulePostTurnHibernateForTest(taskId, 10_000);
    expect(__testing.hasPendingPostTurnHibernateForTest(taskId)).toBe(true);
    await sendInput(started.runId, "keep going");
    expect(__testing.hasPendingPostTurnHibernateForTest(taskId)).toBe(false);
  } finally {
    toolShells.__testing.setProbe(null);
    if (pendingId) interactions.answerTmuxPrompt(pendingId, { key: "__external__" });
    __testing.setPostTurnHibernateDelayMsForTest(prevDelay);
    claudeTmux.__forTest.uninstallSession(taskId);
    db.run(`DELETE FROM tasks WHERE id = ?`, [taskId]);
  }
});
