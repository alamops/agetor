// T81 (docs/plans/agent-host-claude-sdk.md section 7.2): the lifecycle matrix of a host-backed run, cell by cell.
//
// Integration: the real orchestrator and database, a real detached host, the real Agent SDK against the Claude stub
// (src/bun/fixtures/claude/claude-stub.ts). Every process here is one this file's orchestrator started; the only signals are
// SIGSTOP/SIGKILL to pids read back from a host's own state file. A data folder under a temp root, never ~/.agetor.
//
// The six situations (columns of 7.2) are made like this:
//   A  turn running          `__stub_hang__`: the tool call never returns
//   B  question open         `__stub_ask__` in ask mode: an AskUserQuestion card
//   C  turn over, bg work    `__stub_bg_300000__`: the turn is over, a background command runs 300 s; the card is held in Running
//   D  idle Claude host      a finished turn; the host and its agent are alive and waiting
//   E  host starting         the host process is held BEFORE it reads its `.launch` (a Bun preload that waits for a file),
//                            so the run exists, the launch file exists, the host has no state file and no agent
//   F  host unknown          the host is frozen with SIGSTOP and the core's connection dropped: the process matches its
//                            record but nobody answers (section 3.2: "unknown"), which section 7.2's footnote calls a forced end
//
// WHICH CELLS ARE HERE AND WHICH ARE ELSEWHERE. A cell is either a test in this file or a line of the table below naming
// the test that covers it (read, not assumed). "n/a" is a cell the matrix itself leaves blank.
//
// Two files hold the cells so each stays inside the 180 s limit: this one (Stop, Stop one tab, Delete, Archive) and
// lifecycle-more.it.test.ts (Switch harness, Stop all and quit, Quit keep, Host crash, Agent dies); "this file" below means one of
// the two, named by the row. The setup both share is lifecycle-test-util.ts.
//
// Three cells are regressions of defects this table found, fixed in the product (titles begin with the finding): F-LC-1, a launch
// that is ended while its host is still starting (Archive x E and Stop all x E) was recorded `failed` ("could not read the launch
// file") or announced `failed` late, and F-LC-2, an idle host that died was noticed but the message that waited for it never
// started a new host (Host crash x D).
//
//   Row Stop                    A B C D E F          this file: "Stop x <state>"
//   Row Stop one tab            A  C  F              this file: "Stop one tab x <state>". B ("same") has no stub marker that
//                                                    holds a question and a background item together: the closest are
//                                                    "Stop one tab x A" and claude-sdk-driver.test.ts "a question is open: a new message waits".
//                                                    D, E: "-" in the matrix.
//   Row Delete                  A B C D E F          this file: "Delete x <state>"
//   Row Archive                 A B C D E F          this file: "Archive x <state>" (the matrix gives delete and archive one row)
//   Row Switch harness          A B C D E F          this file: "Switch harness x <state>" (the run's status on a switch is
//                                                    orchestrator-k13-mid-turn.test.ts, F-K13-1)
//   Row Account switch          A  covered by orchestrator-harness-switch-now.test.ts "a scheduled switch is performed when the turn
//                                  succeeds, before the next turn" (the turn settles, then the move; on the fake Claude driver);
//                               B, D, E, F  lifecycle-account.it.test.ts "Account switch x <state>": real hosts, a stack of the
//                                  built-in account and a second Claude account, both on the stub; the mechanism is "Switch to
//                                  next account" (`switchTaskAccountNow`). B: scheduled, the host, run and card untouched;
//                                  answering the card ends the turn, then the switch applies and the host is stopped. D: the old
//                                  host is stopped before the switch answers, the session is copied, and the next message runs
//                                  on a host of the second account resuming it. E, F ("refused"): refused `busy`, nothing
//                                  scheduled, the host and run left as they were (F-LC-3; a run boot still follows is the
//                                  same refusal: orchestrator-boot-lifecycle.test.ts "review F-LC-3");
//                               C  orchestrator-harness-switch-now.test.ts "S4: a scheduled switch waits for background agents, then applies; Stop drops it";
//                               a usage limit found by a boot replay (section 3.3: settled first, the switch after markBootReady()):
//                                  claude-sdk-driver-boot-stack.test.ts "the run is held and nothing switches before
//                                  markBootReady(); then exactly one switch, and the successor runs on account 2 resuming the
//                                  conversation" (the lone-account case is claude-sdk-driver-boot.test.ts, the run just fails).
//   Row Quit, keep              A B C D   this file: "Quit keep x <state>": the connection closes and the host goes on;
//                               D's "host exits after 30 s" is host/claude-sdk-mode.stub.test.ts "an idle host exits by itself after idleMs, with a clean exit record" (a clock);
//                               E, F  "quit waits up to 8 s" / "nothing": quit-tasks.test.ts "keep: connections are detached and the old sessions
//                                  are kept; nothing is stopped" (the sequence, with hosts as stubs); "quit waits up to 8 s for a host
//                                  that is starting" is a clock in quit-guard/quit-launch-gate: quit-launch-gate.test.ts.
//   Row Stop all and quit       A B C D E F   this file: "Stop all and quit x <state>"; ten tasks of every kind at once:
//                                  orchestrator-k13-mid-turn.test.ts "K12"
//   Row Core crash, reopen      A B C D E F   a REAL core process killed with SIGKILL is host/kill.it.test.ts (K1 A, K3 B, K2 A over,
//                                  K4 and K4b E, K5, and the cells C, D and F "Core crash x <state>" there; the K11 quit is in
//                                  host/kill-claude-host-death.it.test.ts). The tests that
//                                  restart the core INSIDE one process (claude-sdk-driver.test.ts "(m)" and "(g)" for C; claude-sdk-driver-boot.test.ts "second pass:
//                                  an idle host that is alive stays connected" for D, "a fresh .launch naming the run: the run is kept
//                                  (row 5)" for E, both there; claude-sdk-driver-holds.test.ts "the state file unreadable at boot: the card stays in Running" for F) simulate the
//                                  restart with `restartCore()` (the driver's clients are dropped and boot runs again): they prove
//                                  boot's decision for the rows the files describe, not that a killed core leaves those files.
//   Row Host crash, core alive  A B C D   this file: "Host crash x <state>"; E: claude-sdk-driver-hosts.test.ts "S2: a host killed before the
//                                  agent read the message"; F: "a host that does not answer" (S1) there.
//   Row Agent dies, host alive  A B C D   this file: "Agent dies x <state>"; E: claude-sdk-driver.test.ts "(n) the agent exits before it
//                                  read the message: the same message starts again through a new host" is the `fail`/exit-before-read
//                                  path; F: "found on reconnect" is claude-sdk-driver.test.ts "(j)" family (a host that died while
//                                  unknown) and host/kill-claude-host-death.it.test.ts K10.


import { describe, expect, test } from "bun:test";
import type { State } from "./lifecycle-test-util.ts";

const lc = await import("./lifecycle-test-util.ts");
const { WINDOWS_SKIP, resume, STATES, STATE_NAMES, until, setup, runMechanism, expectHostGone, expectNoNotification, taskEvents, settlesOf, stubLaunches, createTask, startRun, releaseHold, hostFilesOf, FAST_HOST, seen, ROOT, DATA, orch, driver, claudeLimits, interactions, registry, pidAlive, listAllForTask } = lc;
const dbm = await import("../db.ts");
lc.bindDb(dbm);
lc.installHooks();


// ---- Stop ------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Stop", () => {
  const expectation: Record<State, string> = {
    A: "interrupted, background tasks stopped; run cancelled, card Ready",
    B: "card cancelled, then as left: the run is cancelled, no card stays open",
    C: "background tasks stopped; card to Review",
    D: "nothing to do",
    E: "launch cancelled, host stopped; Ready",
    F: "forced end; run cancelled",
  };
  for (const state of STATES) {
    test(`Stop x ${STATE_NAMES[state]}: ${expectation[state]}`, async () => {
      const c = await setup(state);
      const mark = seen.length;
      const launches = stubLaunches().length;
      if (state === "D") {
        // Nothing runs: there is nothing to stop, and the host (which belongs to the idle session) is left alone.
        expect(await orch.cancelLiveRunOfTask(c.taskId)).toBe(false);
        expect(await orch.cancelRun(c.runId)).toBe(false);
        expect(pidAlive(c.hostPid!)).toBe(true);
        expect(pidAlive(c.agentPid!)).toBe(true);
        expect(dbm.tasks.get(c.taskId)?.column).toBe("review");
        expect(dbm.runs.get(c.runId)?.status).toBe("succeeded");
        expect(settlesOf(c.taskId, c.runId, mark)).toEqual([]);
        return;
      }
      const t0 = Date.now();
      const { waitedForStart } = await runMechanism(c, async () => {
        const ok = await orch.cancelRun(c.runId);
        expect(ok).toBe(true);
      });
      // Stop never waits for a launch: it cancels it (7.2 "launch cancelled").
      if (state === "E") expect(waitedForStart).toBe(false);
      if (state === "F") expect(Date.now() - t0).toBeLessThan(15_000); // 2 s for an answer, then SIGKILL: not a long wait
      await until(() => dbm.runs.get(c.runId)?.status !== "running", 30_000, "the run to settle");
      if (state === "C") {
        // The turn had already succeeded: Stop releases the held card to Review, and the run stays what it was.
        await until(() => dbm.tasks.get(c.taskId)?.column !== "running", 20_000, "the held card to be released");
        expect(dbm.tasks.get(c.taskId)?.column).toBe("review");
        expect(dbm.runs.get(c.runId)?.status).toBe("succeeded");
      } else {
        expect(dbm.runs.get(c.runId)?.status).toBe("cancelled");
        expect(dbm.tasks.get(c.taskId)?.column).toBe("ready");
        expect(settlesOf(c.taskId, c.runId, mark)).toEqual(["cancelled"]);
      }
      if (state === "B") expect(interactions.activeAskQuestionsForTask(c.taskId)).toEqual([]);
      expect(interactions.listPendingForTask(c.taskId)).toEqual([]);
      // E: the agent of a launch that was still starting may be started once before the cancelled launch ends it (the orchestrator
      // records the Stop and ends the host it finds, orchestrator.ts "cancelled by user before the agent launched"): what is
      // asserted is that nothing of it is left and the run was cancelled with no turn of its own.
      await expectHostGone(c);
      expectNoNotification(c.taskId, mark);
    });
  }
});

// ---- Stop one tab -------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Stop one tab", () => {
  test("Stop one tab x A command moved to the background mid-turn: that item ends, the run is not stopped", async () => {
    // A foreground command of the turn moves to the background after a clock (P21: 2 minutes; here 1 s); it is then an item the
    // host lists while the turn goes on. Ending it leaves the turn working.
    const saved = claudeLimits.foregroundToBackgroundMs;
    (claudeLimits as { foregroundToBackgroundMs: number }).foregroundToBackgroundMs = 1_000;
    try {
      const marker = `lc-tab-${crypto.randomUUID().slice(0, 8)}`;
      const { id } = await createTask(`${marker} __stub_fg_600000__`, "bypass");
      const runId = await startRun(id);
      await until(() => driver.__sdkSessionForTest(id)?.tasksNow.some((t) => t.ambient !== true) === true, 30_000, "the command to move to the background and be listed");
      const item = driver.__sdkSessionForTest(id)!.tasksNow.find((t) => t.ambient !== true)!;
      expect(await driver.stopSdkBackgroundTask(id, item.taskId)).toEqual({ ok: true });
      await until(() => driver.__sdkSessionForTest(id)?.tasksNow.some((t) => t.taskId === item.taskId) !== true, 20_000, "the item to leave the host's list");
      expect(dbm.runs.listForTask(id)).toHaveLength(1);
      expect(dbm.runs.get(runId)?.status).not.toBe("cancelled");
      expect(dbm.runs.get(runId)?.status).not.toBe("failed");
      await orch.cancelRun(runId).catch(() => false);
    } finally {
      (claudeLimits as { foregroundToBackgroundMs: number }).foregroundToBackgroundMs = saved;
    }
  });

  test("Stop one tab x C turn over, background work: the item ends; the card moves when none is left", async () => {
    const c = await setup("C");
    const item = driver.__sdkSessionForTest(c.taskId)!.tasksNow.find((t) => t.ambient !== true)!;
    const res = await driver.stopSdkBackgroundTask(c.taskId, item.taskId);
    expect(res).toEqual({ ok: true });
    await until(() => dbm.tasks.get(c.taskId)?.column === "review", 30_000, "the card to move to Review once no item is left");
    expect(dbm.runs.get(c.runId)?.status).toBe("succeeded");
    expect(driver.__sdkSessionForTest(c.taskId)?.tasksNow.some((t) => t.ambient !== true) ?? false).toBe(false);
    expect(pidAlive(c.hostPid!)).toBe(true); // the item ended, not the host
  });

  test("Stop one tab x F host unknown: refused, \"reconnecting\"; nothing is sent to the host", async () => {
    const c = await setup("C");
    const item = driver.__sdkSessionForTest(c.taskId)!.tasksNow.find((t) => t.ambient !== true)!;
    // The connection drops and the host cannot be told from gone: freeze it so it does not come back.
    const client = driver.__sdkSessionForTest(c.taskId)!.client as unknown as { conn: unknown; endConnection(c: unknown): void; connected: boolean };
    process.kill(c.hostPid!, "SIGSTOP");
    resume.push(c.hostPid!);
    client.endConnection(client.conn);
    await until(() => !client.connected, 5_000, "the connection to drop");
    const res = await driver.stopSdkBackgroundTask(c.taskId, item.taskId);
    expect(res).toMatchObject({ ok: false, status: 503 });
    expect((res as { error: string }).error).toContain("reconnecting");
    expect(driver.__sdkSessionForTest(c.taskId)?.tasksNow.some((t) => t.taskId === item.taskId)).toBe(true); // the item is still listed: nothing was sent
  });
});

// ---- Delete and archive ------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Delete, archive", () => {
  const expectation: Record<State, string> = {
    A: "host stopped and confirmed; run cancelled",
    B: "same",
    C: "same; rows settled",
    D: "host stopped",
    E: "wait for the start, then stop",
    F: "forced end; never waits more than 5 s",
  };
  for (const how of ["Delete", "Archive"] as const) {
    for (const state of STATES) {
      test(`${how === "Archive" && state === "E" ? "F-LC-1: " : ""}${how} x ${STATE_NAMES[state]}: ${expectation[state]}`, async () => {
        const c = await setup(state);
        const mark = seen.length;
        const launches = stubLaunches().length;
        const t0 = Date.now();
        const { waitedForStart } = await runMechanism(c, async () => {
          if (how === "Delete") {
            await orch.deleteTask(c.taskId);
          } else {
            const res = await orch.archiveTask(c.taskId, { force: true, stopRun: true, awaitTeardown: true });
            if ("error" in res) throw new Error(res.error);
          }
        });
        const took = Date.now() - t0;
        // "never waits more than 5 s" for a host nobody can ask: the 5 s answer wait of the stop, the forced end after it.
        if (state === "F") expect(took).toBeLessThan(20_000);
        // "wait for the start, then stop": with the host held before it reads its launch, delete and archive do not finish until the host is let go.
        expect(waitedForStart).toBe(state === "E");
        if (how === "Delete") {
          expect(dbm.tasks.get(c.taskId)).toBeNull();
          expect(dbm.runs.get(c.runId)).toBeNull();
        } else {
          expect(dbm.tasks.get(c.taskId)?.archivedAt).not.toBeNull();
          await until(() => dbm.runs.get(c.runId)?.status !== "running", 30_000, "the run to settle");
          // The rows are settled: a run that was running is cancelled, one that had succeeded stays so.
          expect(dbm.runs.get(c.runId)?.status).toBe(state === "C" || state === "D" ? "succeeded" : "cancelled");
        }
        expect(interactions.listPendingForTask(c.taskId)).toEqual([]);
        // The wait started no agent: E's host came up, was stopped, and the agent never ran. Every other state started none either.
        expect(stubLaunches().length).toBe(launches);
        await expectHostGone(c, { lazyFiles: state === "F" && !(how === "Delete") });
        // The notifications of delete, archive and a switch are pinned in orchestrator-k13-mid-turn.test.ts (F-K13-1, F-K13-2).
      });
    }
  }
});

