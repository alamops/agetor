// T81 (docs/plans/agent-host-claude-sdk.md section 7.2), second half: the rows Switch harness, Stop all and quit, Quit keep, Host
// crash and Agent dies. The first half and the table of which cell is covered where are the header of lifecycle.it.test.ts; the
// shared setup is lifecycle-test-util.ts. Two files so each stays well inside the 180 s per-file limit.

import { describe, expect, test } from "bun:test";
import path from "node:path";
import { readStubLog } from "../fixtures/claude/index.ts";
import type { State } from "./lifecycle-test-util.ts";

const lc = await import("./lifecycle-test-util.ts");
const { WINDOWS_SKIP, resume, STATES, STATE_NAMES, until, setup, runMechanism, expectHostGone, expectNoNotification, taskEvents, settlesOf, stubLaunches, createTask, startRun, releaseHold, hostFilesOf, FAST_HOST, seen, ROOT, DATA, orch, driver, claudeLimits, interactions, registry, pidAlive, listAllForTask } = lc;
const dbm = await import("../db.ts");
lc.bindDb(dbm);
lc.installHooks();

// ---- Switch harness -----------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Switch harness", () => {
  const expectation: Record<State, string> = {
    A: "host stopped; run cancelled; queue kept",
    B: "same (the waiting message is kept, in the tray)",
    C: "same",
    D: "host stopped",
    E: "same",
    F: "forced end",
  };
  for (const state of STATES) {
    test(`Switch harness x ${STATE_NAMES[state]}: ${expectation[state]}`, async () => {
      const queued = state === "B" ? `lc-queued-${crypto.randomUUID().slice(0, 8)}` : undefined;
      const c = await setup(state, { queued });
      const mark = seen.length;
      const t0 = Date.now();
      await runMechanism(c, async () => {
        const before = dbm.tasks.get(c.taskId)!;
        const after = dbm.tasks.update(c.taskId, { agent: "lc-claude-alt" })!;
        await orch.reconcileTaskSession(c.taskId, before, after);
      });
      if (state === "F") expect(Date.now() - t0).toBeLessThan(20_000);
      expect(dbm.tasks.get(c.taskId)?.agent).toBe("lc-claude-alt");
      // The old run is over (its status on a switch is orchestrator-k13-mid-turn.test.ts F-K13-1); the host is gone, files and all.
      await until(() => dbm.runs.get(c.runId)?.status !== "running", 30_000, "the old run to settle");
      await expectHostGone(c, { lazyFiles: state === "F" });
      expect(interactions.activeAskQuestionsForTask(c.taskId)).toEqual([]);
      if (state === "B") {
        // "queue kept": the waiting message is not dropped and not lost: it is in the tray, not queued for a host that is gone.
        await until(() => (dbm.tasks.get(c.taskId)?.backlog ?? []).some((m) => m.text === queued), 20_000, "the waiting message to reach the tray");
        expect((await listAllForTask(c.taskId)).filter((m) => m.raw === queued && (m.state === "queued" || m.state === "sending"))).toEqual([]);
        expect(dbm.runs.listForTask(c.taskId)).toHaveLength(1);
      } else {
        // Nothing waits, so nothing starts: the switch itself starts no turn.
        expect(dbm.runs.listForTask(c.taskId)).toHaveLength(1);
      }
      void mark; // the switch's notification is pinned in orchestrator-k13-mid-turn.test.ts (F-K13-1)
    });
  }
});

// ---- Stop all and quit ---------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Stop all and quit", () => {
  const expectation: Record<State, string> = {
    A: "cancelled; queue to the tray",
    B: "same, card gone",
    C: "background work ended; Review",
    D: "host stopped",
    E: "stopped",
    F: "forced end",
  };
  for (const state of STATES) {
    test(`${state === "E" ? "F-LC-1: " : ""}Stop all and quit x ${STATE_NAMES[state]}: ${expectation[state]}`, async () => {
      const c = await setup(state, state === "B" ? { queued: "lc-tray-message" } : {});
      const mark = seen.length;
      const res = await orch.stopAllOnQuit({ waitMs: state === "F" ? 3_000 : 6_000 });
      releaseHold(); // E: the held host may now find nothing to start
      if (state === "A" || state === "B" || state === "E" || state === "F") {
        await until(() => dbm.runs.get(c.runId)?.status !== "running", 30_000, "the run to settle");
        expect(dbm.runs.get(c.runId)?.status).toBe("cancelled");
        expect(dbm.tasks.get(c.taskId)?.column).toBe("ready");
      }
      if (state === "C") {
        await until(() => dbm.tasks.get(c.taskId)?.column !== "running", 30_000, "the held card to be released");
        expect(dbm.tasks.get(c.taskId)?.column).toBe("review");
      }
      if (state === "D") expect(res.hostsAsked + res.hostsForced).toBeGreaterThanOrEqual(1);
      if (state === "B") {
        expect(interactions.activeAskQuestionsForTask(c.taskId)).toEqual([]);
        await until(() => (dbm.tasks.get(c.taskId)?.backlog ?? []).some((m) => m.text === "lc-tray-message"), 20_000, "the waiting message to reach the tray");
        expect((await listAllForTask(c.taskId)).filter((m) => m.state === "queued" || m.state === "sending")).toEqual([]);
      }
      await expectHostGone(c, { lazyFiles: state === "F" });
      // A held card released by Stop all is a turn that succeeded earlier: its "succeeded" is not a Stop's notification.
      if (state !== "C") expectNoNotification(c.taskId, mark);
    });
  }
});

// ---- Quit, keep ----------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Quit, keep", () => {
  for (const state of ["A", "B", "C", "D"] as const) {
    test(`Quit keep x ${STATE_NAMES[state]} (the core stays in this process; the real quit is K11 in kill-claude-host-death.it.test.ts): ${state === "D" ? "the idle session of a task in Done is asked to end and does; in Review it is kept" : "the working session is kept, the connection closed; the next core finds the run where it was"}`, async () => {
      const c = await setup(state);
      const launches = stubLaunches().length;
      // What "keep" does: the idle sessions of tasks in Done are asked to end (`releaseIdleSessionsOnQuit`, the host decides),
      // then the connections close (`disposeSdkSessions`); nothing else is told to stop.
      if (state === "D") {
        expect(await driver.releaseIdleSessionsOnQuit()).toBe(0); // its card is not in Done: the session stays
        await new Promise((r) => setTimeout(r, 500));
        expect(pidAlive(c.hostPid!)).toBe(true);
        dbm.tasks.update(c.taskId, { column: "done" });
      }
      await driver.releaseIdleSessionsOnQuit();
      if (state === "D") {
        await until(() => !pidAlive(c.hostPid!), 20_000, "the idle host to end");
        await until(() => !pidAlive(c.agentPid!), 20_000, "the idle agent to end");
        driver.__disposeSdkDriverForTest();
        return;
      }
      await new Promise((r) => setTimeout(r, 500)); // a host that wrongly took it would be on its way out by now
      driver.__disposeSdkDriverForTest();
      expect(pidAlive(c.hostPid!)).toBe(true);
      expect(pidAlive(c.agentPid!)).toBe(true);
      expect((await registry.hostLiveness(DATA, c.hostId)).kind).toBe("alive");
      expect(dbm.runs.get(c.runId)?.status).toBe(state === "C" ? "succeeded" : "running");
      // The reopened core: the same host, the same run, no second agent.
      await orch.reconcileOrphans();
      await until(() => driver.sdkSessionOpen(c.taskId), 20_000, "the new core to reconnect");
      expect(driver.sdkHostIdOfTask(c.taskId)).toBe(c.hostId);
      expect(stubLaunches().length).toBe(launches);
      if (state === "A") expect(dbm.runs.get(c.runId)?.status).toBe("running");
      if (state === "B") await until(() => interactions.activeAskQuestionsForTask(c.taskId).length === 1, 20_000, "the question card to return");
      await orch.cancelRun(c.runId).catch(() => false);
    });
  }
});

// ---- Host crash, core alive ---------------------------------------------------------------------------------------------------

/**
 * `setup` with a claude that outlives its host. F10: a real claude whose host died lives 20 to 60 s on its own; the stub lives 60 s after its
 * stdin closes, so the agent can only be gone inside a test's waits because the core ended it (leftovers ended, section 3.5). And it takes
 * 1.5 s to leave after the SIGTERM: a window in which the next message's agent would start beside it if nothing waited (rule 5).
 */
async function setupWithSlowLeftover(state: State): ReturnType<typeof setup> {
  const wanted = { CLAUDE_STUB_EOF_LINGER_MS: "60000", CLAUDE_STUB_TERM_DELAY_MS: "1500" };
  const prior = Object.keys(wanted).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, wanted);
  try {
    return await setup(state);
  } finally {
    for (const [k, v] of prior) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * Rule 5 (3.5): the agent the next message started (the launch after the first `launchesBefore`) was started only after the old one had
 * exited, and the old one exited because the core signalled it. Read from the stub's own log, so the order is the processes' own.
 */
async function expectResumedAfterOldAgent(oldPid: number, launchesBefore: number): Promise<void> {
  await until(() => stubLaunches().length === launchesBefore + 1, 60_000, "a new host's agent to start");
  const stubLog = (): ReturnType<typeof readStubLog> => readStubLog(path.join(ROOT, "stub.log"));
  await until(() => stubLog().some((e) => e.dir === "exit" && e.pid === oldPid), 30_000, "the old agent to exit");
  const exit = stubLog().find((e) => e.dir === "exit" && e.pid === oldPid)!;
  const start = stubLog().find((e) => e.dir === "argv" && e.pid === stubLaunches()[launchesBefore]!.pid)!;
  expect(exit.dir === "exit" && exit.reason, "ended by the core, not by its own end of stdin").toBe("SIGTERM");
  expect(start.t, "the resumed agent started only after the old one had exited").toBeGreaterThanOrEqual(exit.t);
}

describe.skipIf(WINDOWS_SKIP)("7.2 row Host crash, core alive", () => {
  const expectation: Record<State, string> = {
    A: "leftovers ended; run failed; card Blocked; next message resumes",
    B: "same, card gone",
    C: "rows orphaned; hold released",
    D: "next message resumes",
    E: "-",
    F: "-",
  };
  for (const state of ["A", "B", "C", "D"] as const) {
    test(`${state === "D" ? "F-LC-2 (a message that waited for a host that then proved dead starts a new host): " : ""}Host crash x ${STATE_NAMES[state]}: ${expectation[state]}`, async () => {
      const c = await setupWithSlowLeftover(state);
      const mark = seen.length;
      process.kill(c.hostPid!, "SIGKILL"); // the host this test's core started, by its recorded pid
      await until(() => !pidAlive(c.hostPid!), 10_000, "the host to die");
      if (state === "A" || state === "B") {
        await until(() => dbm.runs.get(c.runId)?.status === "failed", 30_000, "the run to fail");
        expect(dbm.tasks.get(c.taskId)?.column).toBe("blocked");
        expect(dbm.runs.events(c.runId).some((e) => e.data.includes("the agent host stopped unexpectedly"))).toBe(true);
        if (state === "B") expect(interactions.activeAskQuestionsForTask(c.taskId)).toEqual([]); // "same, card gone"
      }
      if (state === "C") {
        // The turn had succeeded: the run stays so, the rows of the dead host are orphaned and the hold is released.
        await until(() => dbm.tasks.get(c.taskId)?.column !== "running", 30_000, "the held card to be released");
        expect(dbm.runs.get(c.runId)?.status).toBe("succeeded");
      }
      // "next message resumes": a new host, the same conversation. Sent with no wait for the old agent here: only the core's own wait
      // keeps the two apart, in every state: never two agents on one conversation.
      const before = stubLaunches().length;
      const runsBefore = dbm.runs.listForTask(c.taskId).length;
      const sent = await orch.sendInput(c.runId, "after the crash");
      expect(sent.delivered).toBe(true);
      await expectResumedAfterOldAgent(c.agentPid!, before);
      await until(() => dbm.runs.listForTask(c.taskId).length > runsBefore && dbm.tasks.get(c.taskId)?.column === "review" && !dbm.runs.listForTask(c.taskId).some((r) => r.status === "running"), 60_000, "the resumed turn to end");
      expect(stubLaunches().length).toBe(before + 1);
      expect(taskEvents(c.taskId, mark).some((ev) => ev.kind === "run-status" && ev.status === "failed")).toBe(state === "A" || state === "B");
    });
  }
});

// Rule 5 of section 3.5 for a host that died with no run open (C: the turn had ended; D: idle): its agent is still there, for a real claude
// 20 to 60 s (F10). The next message's new agent must not start beside it.
describe.skipIf(WINDOWS_SKIP)("7.2 row Host crash, core alive: rule 5 with no run open", () => {
  for (const state of ["C", "D"] as const) {
    test(`Host crash x ${STATE_NAMES[state]} (rule 5, 3.5): the resumed agent starts only after the old one is gone`, async () => {
      const c = await setupWithSlowLeftover(state);
      process.kill(c.hostPid!, "SIGKILL"); // the host this test's core started, by its recorded pid
      await until(() => !pidAlive(c.hostPid!), 10_000, "the host to die");
      const before = stubLaunches().length;
      expect((await orch.sendInput(c.runId, "after the crash")).delivered).toBe(true);
      await expectResumedAfterOldAgent(c.agentPid!, before);
      await until(() => dbm.tasks.get(c.taskId)?.column === "review" && !dbm.runs.listForTask(c.taskId).some((r) => r.status === "running"), 60_000, "the resumed turn to end");
    });
  }
});

// ---- Agent dies, host alive ---------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("7.2 row Agent dies, host alive", () => {
  const expectation: Record<State, string> = {
    A: "`exit` record; run failed",
    B: "same, card gone",
    C: "rows settled",
    D: "host exits",
    E: "-",
    F: "-",
  };
  for (const state of ["A", "B", "C", "D"] as const) {
    test(`Agent dies x ${STATE_NAMES[state]}: ${expectation[state]}`, async () => {
      const c = await setup(state);
      process.kill(c.agentPid!, "SIGKILL"); // the agent this test's host started, by its recorded pid
      await until(() => !pidAlive(c.agentPid!), 10_000, "the agent to die");
      if (state === "A" || state === "B") {
        await until(() => dbm.runs.get(c.runId)?.status === "failed", 30_000, "the run to fail");
        if (state === "B") expect(interactions.activeAskQuestionsForTask(c.taskId)).toEqual([]);
      }
      if (state === "C") {
        await until(() => dbm.tasks.get(c.taskId)?.column !== "running", 30_000, "the held rows to be settled");
        expect(dbm.runs.get(c.runId)?.status).toBe("succeeded");
      }
      // The host sees its agent end and leaves with it, whatever was open.
      await until(() => !pidAlive(c.hostPid!), 30_000, "the host to exit");
      await until(async () => (await registry.hostLiveness(DATA, c.hostId)).kind === "dead", 30_000, "the host to be verified dead");
    });
  }
});
