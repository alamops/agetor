// T81 (docs/plans/agent-host-claude-sdk.md section 7.2), the row "Account switch" on real hosts: cells B, D, E and F. The table
// of which cell is covered where is the header of lifecycle.it.test.ts; the shared setup is lifecycle-test-util.ts (its six
// states A-F are made exactly as there). A and C are the fake-driver tests that table names.
//
// The mechanism is "Switch to next account" (`switchTaskAccountNow`, what `POST /tasks/:id/switch-account` calls after its
// archived and path checks; docs/architecture/harness-stacks.md "Switch to next account"). The task's account is the built-in
// `claude-code` harness (the util's `CLAUDE_CONFIG_DIR`); this file adds a second Claude account with its own config folder under
// the same temp root and puts both in one stack. Both run the Claude stub. Every process here is one this file's orchestrator
// started; the only signals are the util's (SIGSTOP for F, SIGCONT at the end of each test).
//
// Expected, per the matrix (docs/architecture/agent-host.md "Lifecycle of a host-backed run"):
//   B  not started while a card is open (it is scheduled and waits; answering the card ends the turn, then it applies)
//   D  old host stopped, session copied (the next message runs on a host of the second account, resuming that session)
//   E  refused
//   F  refused
// E and F were scheduled instead of refused before finding F-LC-3 was fixed: `switchTaskAccountNow` saw the `running` run and
// answered `scheduled` (in E the switch was then applied when the start's turn ended, in F it waited on the frozen host). It now
// refuses a turn whose host is being started or does not answer (`taskHostStartingOrUnknown` in orchestrator.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { StubLogEntry } from "../fixtures/claude/index.ts";
import type { Cell } from "./lifecycle-test-util.ts";

const lc = await import("./lifecycle-test-util.ts");
const { WINDOWS_SKIP, STATE_NAMES, until, setup: setupState, expectHostGone, stubLaunches, releaseHold, rmSyncQuiet, ROOT, DATA, orch, driver, interactions, registry, pidAlive, readStubLog } = lc;
const dbm = await import("../db.ts");
lc.bindDb(dbm);
lc.installHooks();
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { harnessSwapEvents } = await import("../harness-swap-history.ts");

// The second account: its own config folder (a stack refuses two accounts that share one), logged in as far as the file
// check can tell (`loginEvidence` reads `.credentials.json`; the stub has no `auth status`, which fails open).
const ACCT2 = "lca-acct-2";
const ACCT2_HOME = path.join(ROOT, "claude-config-acct2");
const STUB_LOG = path.join(ROOT, "stub.log");
let stackId = "";
let restoreHarnesses: (() => void) | null = null;
// The first account is the built-in `claude-code` on the util's CLAUDE_CONFIG_DIR. A stack skips a member the file check reads
// as logged out (a start would move the task off it at once), so it gets the same credential file for this file's tests.
let acct1Credentials: string | null = null;

beforeAll(async () => {
  restoreHarnesses = snapshotHarnessState();
  const acct1Home = process.env.CLAUDE_CONFIG_DIR!; // pinned by the util's beforeAll, which runs first
  expect(acct1Home.startsWith(ROOT)).toBe(true);
  const credentials = path.join(acct1Home, ".credentials.json");
  if (!existsSync(credentials)) {
    writeFileSync(credentials, "{}");
    acct1Credentials = credentials;
  }
  mkdirSync(ACCT2_HOME, { recursive: true });
  writeFileSync(path.join(ACCT2_HOME, ".claude.json"), "{}");
  writeFileSync(path.join(ACCT2_HOME, ".credentials.json"), "{}");
  if (!dbm.harnesses.get(ACCT2)) dbm.harnesses.insert({ id: ACCT2, kind: "claude-code", label: "Claude (account 2)", home: ACCT2_HOME } as never);
  dbm.harnesses.setEnabled(ACCT2, true);
  stackId = (await harnessStacks.create({ label: "lc account switch", kind: "claude-code", members: ["claude-code", ACCT2] })).id;
});

afterAll(async () => {
  await harnessStacks.delete(stackId).catch(() => undefined);
  restoreHarnesses?.();
  if (acct1Credentials) rmSyncQuiet(acct1Credentials);
});

/** The util's `setup`, on the first account of the stack (a start that found it unusable would already have moved the task). */
async function setup(state: Cell["state"]): Promise<Cell> {
  const c = await setupState(state);
  expect(dbm.tasks.get(c.taskId)?.agent).toBe("claude-code");
  return c;
}

const historyOf = async (taskId: string) => (await harnessSwapEvents.page(stackId, { limit: 50 })).events.filter((e) => e.taskId === taskId);
const sessionOf = (runId: string): string | null => (dbm.runs.get(runId) as { claudeSessionId: string | null } | null)?.claudeSessionId ?? null;
/** The agents started after the first `n` (the same count as the util's `stubLaunches`), with the config folder each got. */
const launchesSince = (n: number): Array<Extract<StubLogEntry, { dir: "argv" }>> =>
  readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [e] : [])).slice(n);
/** The session's transcript under an account's config folder (`projects/<encoded cwd>/<id>.jsonl`). */
function transcriptUnder(home: string, sessionId: string): boolean {
  const projects = path.join(home, "projects");
  if (!existsSync(projects)) return false;
  return (readdirSync(projects, { recursive: true }) as string[]).some((f) => path.basename(f) === `${sessionId}.jsonl`);
}
/** `--resume <id>` or `--resume=<id>`, as the SDK writes it. */
function resumedId(argv: string[]): string | null {
  const i = argv.indexOf("--resume");
  if (i >= 0) return argv[i + 1] ?? null;
  return argv.find((a) => a.startsWith("--resume="))?.slice("--resume=".length) ?? null;
}

/** What the switch answered: the result, or the refusal's body. */
async function switchNow(taskId: string): Promise<{ status?: string; refused?: { code: string; error: string } }> {
  try {
    const res = await orch.switchTaskAccountNow(taskId);
    return { status: res.status };
  } catch (err) {
    if (err instanceof orch.SwitchAccountRefusedError) return { refused: { code: err.body.code, error: err.body.error } };
    throw err;
  }
}

/** The task as the switch may have left it: its account, a scheduled request, a swap intent, its history rows. */
async function accountState(c: Cell) {
  const task = dbm.tasks.get(c.taskId)!;
  return {
    agent: task.agent,
    scheduledSwitch: task.harnessState?.scheduledSwitch ?? null,
    pendingSwap: task.harnessState?.pendingSwap ?? null,
    history: (await historyOf(c.taskId)).map((e) => `${e.trigger}:${e.fromHarnessId}->${e.toHarnessId}`),
  };
}

describe.skipIf(WINDOWS_SKIP)("7.2 row Account switch (a stack of two Claude accounts on the stub)", () => {
  test(`Account switch x ${STATE_NAMES.B}: not started while the card is open; answering it ends the turn, then the switch applies`, async () => {
    const c = await setup("B");
    const launches = stubLaunches().length;
    const card = interactions.activeAskQuestionsForTask(c.taskId)[0]!;

    // The request is taken but not started: the run is live (the turn waits on the card), so it is scheduled for its end.
    expect(await switchNow(c.taskId)).toEqual({ status: "scheduled" });
    // Positive signals before the absences: the request's status line is on the run, the host answers the registry, and any
    // account move a switch would have started has finished (`reconcileTaskSession` is where a move runs).
    expect(dbm.runs.events(c.runId).some((e: { data: string }) => e.data.includes("switch to the next account scheduled for the end of this turn"))).toBe(true);
    expect((await registry.hostLiveness(DATA, c.hostId)).kind).toBe("alive");
    await orch.__testing.reconcilesSettledForTest();
    expect(driver.sdkHostIdOfTask(c.taskId)).toBe(c.hostId);
    expect(await accountState(c)).toEqual({ agent: "claude-code", scheduledSwitch: { requestedAt: expect.any(Number) }, pendingSwap: null, history: [] });
    expect(orch.isAccountSwitchUnderway(c.taskId)).toBe(false);
    expect(interactions.activeAskQuestionsForTask(c.taskId).map((q) => q.id)).toEqual([card.id]); // the card is still open
    expect(dbm.runs.get(c.runId)?.status).toBe("running");
    expect(pidAlive(c.hostPid!)).toBe(true);
    expect(pidAlive(c.agentPid!)).toBe(true);
    expect(stubLaunches().length).toBe(launches);

    // The card is answered through the host: the same turn goes on and ends, and only then does the account move.
    const sessionId = sessionOf(c.runId);
    expect(sessionId).not.toBeNull();
    const answered = await driver.answerHostQuestions(card.id, { answers: card.questions.map((q) => ({ selected: [q.options[0]!.label] })) });
    expect(answered).toMatchObject({ ok: true });
    await until(() => dbm.runs.get(c.runId)?.status !== "running", 30_000, "the answered turn to end");
    expect(dbm.runs.get(c.runId)?.status).toBe("succeeded"); // the turn the card belonged to ended on its own, not with a switch
    await until(() => dbm.tasks.get(c.taskId)?.agent === ACCT2 && dbm.tasks.get(c.taskId)?.harnessState?.scheduledSwitch == null && !orch.isAccountSwitchUnderway(c.taskId), 30_000, "the scheduled switch to apply at the turn end");
    expect(dbm.runs.listForTask(c.taskId)).toHaveLength(1); // the same run, the same turn: the answer was not a new message
    expect(await historyOf(c.taskId)).toEqual([expect.objectContaining({ trigger: "scheduled", reason: "user", fromHarnessId: "claude-code", toHarnessId: ACCT2 })]);
    expect(dbm.tasks.get(c.taskId)?.harnessState?.lastMove?.reason).toBe("switch-now");
    // As in D: the old host is stopped (the move released its claim only after the stop, so no wait here) and the conversation
    // is on the second account.
    expect((await registry.hostLiveness(DATA, c.hostId)).kind).toBe("dead");
    await expectHostGone(c);
    expect(transcriptUnder(ACCT2_HOME, sessionId!)).toBe(true);
    expect(stubLaunches().length).toBe(launches); // the switch itself starts no agent
  });

  test(`Account switch x ${STATE_NAMES.D}: old host stopped, session copied; the next message runs on a host of the second account`, async () => {
    const c = await setup("D");
    const sessionId = sessionOf(c.runId);
    expect(sessionId).not.toBeNull();
    expect(transcriptUnder(ACCT2_HOME, sessionId!)).toBe(false);

    expect(await switchNow(c.taskId)).toEqual({ status: "switched" });
    expect(dbm.tasks.get(c.taskId)?.agent).toBe(ACCT2);
    expect(dbm.tasks.get(c.taskId)?.harnessState?.lastMove?.reason).toBe("switch-now");
    expect(await historyOf(c.taskId)).toEqual([expect.objectContaining({ trigger: "manual", reason: "user", fromHarnessId: "claude-code", toHarnessId: ACCT2 })]);
    // "old host stopped", by the switch itself (it waits for the stop before it answers, so no wait here): the registry finds
    // the host dead and the stub logged its agent's exit. A host merely left without a connection would end itself only after
    // its idle time, which is not this. Then the files go too, and no process is left.
    expect((await registry.hostLiveness(DATA, c.hostId)).kind).toBe("dead");
    expect(readStubLog(STUB_LOG).some((e) => e.dir === "exit" && e.pid === c.agentPid)).toBe(true);
    await expectHostGone(c);
    expect(driver.sdkSessionOpen(c.taskId)).toBe(false);
    // "session copied": the transcript is under the second account's config folder.
    expect(transcriptUnder(ACCT2_HOME, sessionId!)).toBe(true);

    // The next message: a new host, on the second account, resuming the copied conversation (the stub exits 1 on a `--resume`
    // whose file its CLAUDE_CONFIG_DIR does not hold, so a turn that succeeds proves the copy is where that account reads).
    const before = stubLaunches().length;
    const sent = await orch.sendInput(c.runId, "after the account switch");
    expect(sent.delivered).toBe(true);
    await until(() => dbm.runs.listForTask(c.taskId).length === 2 && dbm.tasks.get(c.taskId)?.column === "review" && !dbm.runs.listForTask(c.taskId).some((r) => r.status === "running"), 60_000, "the next turn to end");
    const next = dbm.runs.listForTask(c.taskId).find((r) => r.id !== c.runId)!;
    expect(next.status).toBe("succeeded");
    expect(next.agent).toBe(ACCT2);
    expect(sessionOf(next.id)).toBe(sessionId);
    const nextHost = (dbm.runs.get(next.id) as { hostId?: string | null }).hostId;
    expect(nextHost).not.toBeNull();
    expect(nextHost).not.toBe(c.hostId);
    const started = launchesSince(before);
    expect(started).toHaveLength(1);
    expect(started[0]!.configDir).toBe(ACCT2_HOME);
    expect(resumedId(started[0]!.argv)).toBe(sessionId);
  });

  test(`Account switch x ${STATE_NAMES.E}: refused; the start goes on, on the same host and account`, async () => {
    const c = await setup("E");
    const launches = stubLaunches().length;
    const answer = await switchNow(c.taskId);
    const atAnswer = await accountState(c);
    // Let the held start go on: it must end on the host it was starting, on the first account, with nothing applied afterwards.
    releaseHold();
    await until(() => dbm.runs.get(c.runId)?.status !== "running", 60_000, "the started turn to end");
    await until(() => dbm.tasks.get(c.taskId)?.harnessState?.scheduledSwitch == null && !orch.isAccountSwitchUnderway(c.taskId), 30_000, "no account switch left pending");
    await orch.__testing.reconcilesSettledForTest();
    const after = await accountState(c);
    expect({
      answer,
      atAnswer,
      runStatus: dbm.runs.get(c.runId)?.status,
      runHost: (dbm.runs.get(c.runId) as { hostId?: string | null }).hostId,
      after,
      launchesOnAccount2: launchesSince(launches).filter((e) => e.configDir === ACCT2_HOME).length,
    }).toEqual({
      answer: { refused: { code: expect.any(String), error: expect.any(String) } },
      atAnswer: { agent: "claude-code", scheduledSwitch: null, pendingSwap: null, history: [] },
      runStatus: "succeeded",
      runHost: c.hostId,
      after: { agent: "claude-code", scheduledSwitch: null, pendingSwap: null, history: [] },
      launchesOnAccount2: 0,
    });
  });

  test(`Account switch x ${STATE_NAMES.F}: refused; the frozen host and its run are left as they were`, async () => {
    const c = await setup("F");
    const launches = stubLaunches().length;
    const answer = await switchNow(c.taskId);
    // The switch answered (the positive signal), any account move it started has finished, and the host is still unknown.
    await orch.__testing.reconcilesSettledForTest();
    const liveness = (await registry.hostLiveness(DATA, c.hostId)).kind;
    expect({
      answer,
      state: await accountState(c),
      underway: orch.isAccountSwitchUnderway(c.taskId),
      runStatus: dbm.runs.get(c.runId)?.status,
      hostAlive: pidAlive(c.hostPid!),
      liveness,
      launches: stubLaunches().length - launches,
    }).toEqual({
      answer: { refused: { code: expect.any(String), error: expect.any(String) } },
      state: { agent: "claude-code", scheduledSwitch: null, pendingSwap: null, history: [] },
      underway: false,
      runStatus: "running",
      hostAlive: true,
      liveness: "unknown",
      launches: 0,
    });
  });
});
