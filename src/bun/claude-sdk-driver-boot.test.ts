// The Claude driver on a real agent host (`claude-sdk-driver-test-util.ts`): what a boot does: the second pass, a core
// that died mid-launch, the trust card, replayed asks and messages, a host that can't be checked (T60), and the runs
// an earlier build left in a terminal session (T60a).
// The other parts: claude-sdk-driver.test.ts, claude-sdk-driver-hosts.test.ts, claude-sdk-driver-holds.test.ts.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";

const {
  ROOT, STUB_LOG, CONFIG, DATA, readStubLog, stubIn, pidAlive, readRecords, tasks, runs, queuedInputs, orchestrator,
  driver, interactions, registry, workdir, post, newTask, columnOf, until, waitColumn, eventsOf, stubLaunches,
  hostIdOf, start, restartCore, stubTexts, trayTexts, messagesOf, hostFilesOf, hostPidOf, untilHanging, nextSeq,
  forceDisconnect, authedFetch, crashDuringTrustCard, cardOfReq, permissionAsk, idleTask, appendNotification,
  runningRunOf,
} = await setupClaudeSdkSuite(() => import("./db.ts"));

describe.skipIf(WINDOWS_SKIP)("boot: the second pass, a limit found by the replay", () => {
  test("a usage limit found by a boot replay settles the run first, the account switch waits for markBootReady()", async () => {
    process.env.CLAUDE_STUB_READ_DELAY_MS = "1000"; // the agent reads the message (and hits the limit) after the core is gone
    try {
      const id = await newTask("lim-boot", "limit now __stub_limit__");
      const runId = await start(id);
      const hostId = await hostIdOf(runId);
      await until(async () => readRecords(DATA, hostId).some((r) => r.k === "launched"), 10_000, "the agent to be launched");
      driver.__disposeSdkDriverForTest(); // the core is away while the host works its turn out
      await until(async () => readRecords(DATA, hostId).some((r) => r.k === "turn"), 15_000, "the host to log the failed turn");
      await restartCore({ release: false });
      // replayed and recorded, but the switch has not run: the run is held, the routes would be open at this point
      await until(async () => (await eventsOf(id, "status")).some((e) => e.includes("switching once agetor is ready")), 15_000, "the held limit settlement");
      expect((await runs.get(runId))?.status).toBe("running");
      orchestrator.releaseBootLimitSettlements(); // right after markBootReady()
      await until(async () => (await runs.get(runId))?.status !== "running", 15_000, "the run to settle");
      expect((await runs.get(runId))?.status).toBe("failed");
      expect((await eventsOf(id, "status")).some((e) => e.includes("harness-limit: "))).toBe(true);
      await orchestrator.deleteTask(id);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 90_000);

  test("second pass: an idle host that is alive stays connected, and the next message runs on it", async () => {
    const id = await newTask("sp-alive", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    const launches = stubLaunches().length;
    await restartCore();
    await until(async () => driver.sdkSessionOpen(id), 10_000, "the idle host to be reconnected");
    expect(driver.sdkHostIdOfTask(id)).toBe(hostId);
    const sent = await orchestrator.sendInput(runId, "after the restart"); // the connection may not be back yet: the message waits for it
    expect(sent.delivered).toBe(true);
    await until(async () => (await runs.listForTask(id)).length === 2, 15_000, "the message's run");
    await waitColumn(id, "review");
    expect(stubLaunches().length).toBe(launches);
    expect((await runs.listForTask(id)).length).toBe(2);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("second pass: a stray .launch file with no state and no log is deleted, a host of a task that is gone is stopped and deleted", async () => {
    const id = await newTask("sp-gone", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    driver.__disposeSdkDriverForTest();
    const { db } = await import("./db.ts");
    db.query("DELETE FROM tasks WHERE id = ?").run(id); // the task is gone, its host is not
    // a launch file the launcher never finished with (it holds the agent's environment); written now, since a launch cleans such strays
    const launchFile = path.join(DATA, "hosts", "abcdef012345.launch");
    writeFileSync(launchFile, JSON.stringify({ env: { SECRET: "x" } }));
    const old = new Date(Date.now() - 3_600_000); // past the starting grace: a launch in progress is not a stray
    utimesSync(launchFile, old, old);
    await restartCore();
    await until(async () => !existsSync(launchFile), 10_000, "the stray .launch to be deleted");
    await until(async () => !pidAlive(hostPid), 15_000, "the host of the gone task to be stopped");
    await until(async () => hostFilesOf(hostId).length === 0, 15_000, "its files to be deleted");
  }, 60_000);
});

/**
 * K4, the window before the host exists (§3.2, §3.3 row 5): the first core died after writing `hosts/<id>.launch` and
 * before the host's state file. Built from a real start, then reduced to what that crash leaves: no `.json`, no log,
 * the run without its host id, the message still `sending`, and a fresh `.launch`.
 */
async function leaveOnlyALaunchFile(label: string, launchRunId: (runId: string) => string): Promise<{ id: string; runId: string; hostId: string; launchFile: string; before: number }> {
  process.env.CLAUDE_STUB_READ_DELAY_MS = "5000";
  const id = await newTask(label, `read me late ${label}`);
  const before = stubLaunches().length;
  const runId = await start(id);
  await until(async () => stubLaunches().length === before + 1, 10_000, "the agent to launch");
  const hostId = await hostIdOf(runId);
  await until(async () => readRecords(DATA, hostId).some((r) => r.k === "launched"), 10_000, "the launched record");
  driver.__disposeSdkDriverForTest();
  process.kill(await hostPidOf(hostId), "SIGKILL");
  process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
  await until(async () => (await registry.hostLiveness(DATA, hostId)).kind === "dead", 10_000, "the host to be dead");
  for (const f of hostFilesOf(hostId)) rmSync(path.join(DATA, "hosts", f), { force: true });
  const { db } = await import("./db.ts");
  db.query("UPDATE runs SET host_id = NULL WHERE id = ?").run(runId);
  const launchFile = path.join(DATA, "hosts", `${hostId}.launch`);
  writeFileSync(launchFile, JSON.stringify({ v: 1, id: hostId, key: "k".repeat(64), mode: "claude-sdk", taskId: id, runId: launchRunId(runId), argv: [], cwd: "/", env: {}, idleMs: null }), { mode: 0o600 }); // as the launcher writes it
  process.env.CLAUDE_STUB_READ_DELAY_MS = "0"; // the new agent reads at once
  return { id, runId, hostId, launchFile, before };
}

async function expectRunKeptWhileStarting(t: { id: string; runId: string; hostId: string; launchFile: string; before: number }, adopted: boolean): Promise<void> {
  await restartCore();
  await Bun.sleep(1500);
  // a `.launch` that names the run is its host (followed, its id recorded); one that does not only holds the start back
  expect(((await runs.get(t.runId)) as { hostId?: string | null } | null)?.hostId ?? null).toBe(adopted ? t.hostId : null);
  expect((await runs.get(t.runId))?.status).toBe("running"); // unknown never settles a run
  expect((await runs.listForTask(t.id)).length).toBe(1);
  expect(await columnOf(t.id)).toBe("running");
  expect(stubLaunches().length).toBe(t.before + 1); // not started again while the first host may still come up
  expect((await eventsOf(t.id, "status")).some((e) => e.startsWith("failed to start agent"))).toBe(false);
  expect(existsSync(t.launchFile)).toBe(true);
  // 30 s later, with no host: dead, and only now the same run starts again, once, with the same message
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(t.launchFile, old, old);
  await until(async () => (await runs.get(t.runId))?.status === "succeeded", 60_000, "the same run to be started again and finish");
  expect((await runs.listForTask(t.id)).length).toBe(1);
  expect(stubLaunches().length).toBe(t.before + 2);
  const msg = (await messagesOf(t.id))[0]!;
  expect(msg.state).toBe("delivered");
  expect(msg.attempts).toBe(2);
  await orchestrator.deleteTask(t.id);
}

describe.skipIf(WINDOWS_SKIP)("K4: the core died between writing the .launch and the host starting", () => {
  test("a fresh .launch naming the run: the run is kept (row 5), and started again once only when the registry says dead (row 6)", async () => {
    try {
      await expectRunKeptWhileStarting(await leaveOnlyALaunchFile("k4a", (runId) => runId), true);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 120_000);

  test("a fresh .launch of the task that does not name the run: the run still waits for the registry, never a failed start", async () => {
    try {
      await expectRunKeptWhileStarting(await leaveOnlyALaunchFile("k4b", () => "another-run"), false);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: the trust card across a restart of the core", () => {
  test("a run that waited for the card when the core stopped asks again for the same run, says so, and the answer starts it (not 'ended before it read')", async () => {
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "untrusted-")));
    const created = await orchestrator.createTask({ title: "trustboot", prompt: "after the restart", agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    const before = stubLaunches().length;
    const runId = await start(id);
    const { trustCardId } = await import("./claude-cards.ts");
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
    await crashDuringTrustCard(id, runId);
    expect(stubLaunches().length).toBe(before);
    await restartCore();
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the same card, asked again");
    expect((await eventsOf(id, "status")).join("\n")).toContain("asking again");
    expect((await eventsOf(id, "status")).join("\n")).not.toContain("ended before it read the message");
    expect(await orchestrator.answerTrustCard(trustCardId(runId), { key: "1" })).toEqual({ ok: true });
    await until(async () => (await runs.get(runId))?.status === "succeeded", 60_000, "the same run to be started and finish");
    expect((await runs.listForTask(id)).length).toBe(1);
    expect(stubLaunches().length).toBe(before + 1);
    await orchestrator.deleteTask(id);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T60 review M3: a boot restart that asks for trust does not hold the route gate", () => {
  test("a row-6 run (not awaiting trust) in a folder with no recorded trust: boot returns with the card open, and the answer starts the run once", async () => {
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "untrusted-")));
    const created = await orchestrator.createTask({ title: "m3", prompt: "m3 after the restart", agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    const before = stubLaunches().length;
    const runId = await start(id);
    const { trustCardId } = await import("./claude-cards.ts");
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
    await crashDuringTrustCard(id, runId);
    // The crash happened between the run's insert and the card (or the trust lookup failed): the run does not say it waits for trust.
    const { db } = await import("./db.ts");
    db.query("UPDATE runs SET awaiting_trust = 0 WHERE id = ?").run(runId);
    expect(stubLaunches().length).toBe(before);
    // Boot (`reconcileOrphans`) must return while the card waits: the routes, the card's own answer included, open only after it.
    const booted = await Promise.race([restartCore().then(() => "returned" as const), Bun.sleep(10_000).then(() => "held-the-gate" as const)]);
    expect(booted).toBe("returned");
    expect((await runs.get(runId))?.status).toBe("running"); // followed in the background, not orphaned
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the card, asked again");
    expect(stubLaunches().length).toBe(before);
    expect(await orchestrator.answerTrustCard(trustCardId(runId), { key: "1" })).toEqual({ ok: true });
    await until(async () => (await runs.get(runId))?.status === "succeeded", 60_000, "the same run to be started and finish");
    expect((await runs.listForTask(id)).length).toBe(1);
    expect(stubLaunches().length).toBe(before + 1);
    await orchestrator.deleteTask(id);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T60 review S7: rules of the tests that were deleted, on the host stub driver", () => {
  test("RC1: a task-notification already on disk when a held card is released is adopted by the release's own drain: the card stays Running, nothing is released", async () => {
    const id = await newTask("rc1", "start a long job __stub_bg_300000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const session = driver.__sdkSessionForTest(id)!;
    await session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "tasks", tasks: [] } } as never);
    // The line is on disk and nothing has read it yet: the release reads it before it decides.
    appendNotification(session, "rc1-done");
    await orchestrator.__testing.maybeReleaseHeldTask(id);
    expect(await columnOf(id)).toBe("running");
    const open = (await runs.listForTask(id)).find((r) => r.status === "running");
    expect(open?.origin).toBe("continuation");
    expect((await tasks.get(id))?.runId).toBe(open?.id);
    await orchestrator.cancelRun(open!.id);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("RC2 and orchestrator-continuation: a message sent while a continuation run is open folds into it: no second run, and it is the continuation's message", async () => {
    const t = await idleTask("rc2");
    appendNotification(t.session, "rc2-done");
    await until(async () => (await runs.listForTask(t.id)).some((r) => r.status === "running" && r.origin === "continuation"), 10_000, "the continuation run to open");
    const continuation = (await runs.listForTask(t.id)).find((r) => r.status === "running" && r.origin === "continuation")!;
    const sent = await orchestrator.sendInput(continuation.id, "added while the continuation works");
    expect(sent.delivered).toBe(true);
    expect((await runs.listForTask(t.id)).length).toBe(2); // the first run and the continuation: nothing else was opened
    const row = (await messagesOf(t.id)).find((m) => m.raw === "added while the continuation works")!;
    expect(["sending", "delivered"]).toContain(row.state);
    expect((await runs.listForTask(t.id)).filter((r) => r.status === "running").map((r) => r.id)).toEqual([continuation.id]);
    await orchestrator.cancelRun(continuation.id);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("orchestrator-at-refs: a message with an @file waits in the queue as typed, and Stop puts it in the tray exactly as typed (not expanded)", async () => {
    const id = await newTask("atrefs", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    const dir = (await tasks.get(id))!.workdir;
    writeFileSync(path.join(dir, "notes.txt"), "notes");
    const raw = "please read @notes.txt first";
    const sent = await orchestrator.sendInput(runId, raw);
    expect(sent.delivered).toBe(true);
    const waiting = (await messagesOf(id)).find((m) => m.raw === raw)!;
    expect(waiting.state).toBe("queued");
    const { listForTask } = await import("./queued-inputs.ts");
    expect((await listForTask(id)).find((m) => m.id === waiting.id)?.expanded).toContain(path.join(dir, "notes.txt"));
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => (await trayTexts(id)).includes(raw), 15_000, "the message in the tray as typed");
    expect((await trayTexts(id)).some((t) => t.includes(path.join(dir, "notes.txt")))).toBe(false);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("D12: a notification that lands while a send is minting its run does not displace it: it stays the task's run, one run in flight, no continuation row", async () => {
    const t = await idleTask("d12");
    const prev = orchestrator.__setSdkSendWindowHookForTest(async () => {
      appendNotification(t.session, "d12-done"); // on disk inside the mint window, before the run is written
      await Bun.sleep(1_200); // the window stays open while the tailer reads the line: the send still holds the task's claim
    });
    let minted = "";
    try {
      const sent = await orchestrator.sendInput(t.runId, "checking back in");
      expect(sent.delivered).toBe(true);
      if (sent.delivered) minted = sent.runId;
    } finally {
      orchestrator.__setSdkSendWindowHookForTest(prev);
    }
    await Bun.sleep(1_500); // the tailer has read the line by now
    const rows = await runs.listForTask(t.id);
    expect(rows.filter((r) => r.id !== t.runId).map((r) => r.id)).toEqual([minted]);
    expect(rows.some((r) => r.origin === "continuation")).toBe(false);
    expect((await tasks.get(t.id))?.runId).toBe(minted);
    await orchestrator.cancelRun(minted);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("a freeze that lands while a send is starting a run gets no new run: nothing launched, nothing queued, the card stays as it was", async () => {
    const t = await idleTask("freeze");
    const runsBefore = (await runs.listForTask(t.id)).length;
    const launches = stubLaunches().length;
    const prev = orchestrator.__setSdkSendWindowHookForTest(() => {
      void orchestrator.freezeLaunches(); // the flag is set at once
    });
    try {
      const sent = await orchestrator.sendInput(t.runId, "typed as the process freezes");
      expect(sent.delivered).toBe(false);
    } finally {
      orchestrator.__setSdkSendWindowHookForTest(prev);
      orchestrator.__resetLaunchFreezeForTest();
    }
    expect((await runs.listForTask(t.id)).length).toBe(runsBefore);
    expect(stubLaunches().length).toBe(launches);
    expect((await messagesOf(t.id)).filter((m) => m.state === "queued" || m.state === "sending")).toEqual([]);
    expect(await columnOf(t.id)).toBe("review");
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("an archive that lands while a send is starting a run gets no new run", async () => {
    const t = await idleTask("archive-window");
    const runsBefore = (await runs.listForTask(t.id)).length;
    const launches = stubLaunches().length;
    const prev = orchestrator.__setSdkSendWindowHookForTest(async (taskId) => {
      await tasks.update(taskId, { archivedAt: Date.now() });
    });
    try {
      const sent = await orchestrator.sendInput(t.runId, "typed as the task is archived");
      expect(sent.delivered).toBe(false);
    } finally {
      orchestrator.__setSdkSendWindowHookForTest(prev);
    }
    expect((await runs.listForTask(t.id)).length).toBe(runsBefore);
    expect(stubLaunches().length).toBe(launches);
    expect((await messagesOf(t.id)).filter((m) => m.state === "queued" || m.state === "sending")).toEqual([]);
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("T60 review S2: a follow-up run that crashed between its row and its host id", () => {
  test("a follow-up run with no host id on a live shared host is attached to that host at boot: not started again beside it, not orphaned", async () => {
    const { startRunForMessage, enqueueMessage } = await import("./queued-inputs.ts");
    const { db } = await import("./db.ts");
    const id = await newTask("s2a", "first turn");
    const first = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(first);
    // The follow-up run's row and its message's move to `sending` were written (one write); the host's id never was.
    const task = (await tasks.get(id))!;
    const msg = await enqueueMessage({ taskId: id, harnessId: task.agent, source: "turn", raw: "second turn", expanded: "second turn" });
    const followUp = crypto.randomUUID();
    const wrote = await startRunForMessage(msg!.id, {
      taskId: id,
      taskPatch: { column: "running", runId: followUp },
      run: {
        id: followUp, taskId: id, agent: task.agent, status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: (await runs.get(first))!.claudeSessionId, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(wrote.started).toBe(true);
    expect(((await runs.get(followUp)) as { hostId?: string | null }).hostId ?? null).toBeNull();
    const launchesBefore = stubLaunches().length;
    await restartCore();
    // Followed on the host that serves the task: the run names it, its message (never sent before) goes to that host once, and
    // no second agent started beside it.
    await until(async () => ((await runs.get(followUp)) as { hostId?: string | null }).hostId === hostId, 10_000, "the follow-up to name the task's host");
    await until(async () => (await runs.get(followUp))?.status !== "running", 20_000, "the follow-up to end");
    expect((await runs.get(followUp))?.status).toBe("succeeded");
    expect(stubIn(readStubLog(STUB_LOG)).filter((m) => m.uuid === msg!.id).length).toBe(1);
    expect(stubLaunches().length).toBe(launchesBefore);
    expect(db.query("SELECT COUNT(*) AS n FROM runs WHERE task_id = ?").get(id)).toMatchObject({ n: 2 });
    await orchestrator.cancelRun(followUp);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a follow-up run on a live host is written with the host's id in the same write as its row", async () => {
    const id = await newTask("s2c", "first turn");
    const first = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(first);
    // The chunk handler of the new run is made right after its row was written and before anything else names its host.
    const seen: Array<Promise<unknown>> = [];
    const prev = orchestrator.__setChunkHandlerTapForTest((runId) => {
      if (runId !== first) seen.push(Promise.resolve(runs.get(runId)).then((r) => ({ runId, hostId: (r as { hostId?: string | null } | null)?.hostId ?? null })));
    });
    try {
      const sent = await orchestrator.sendInput(first, "second turn");
      expect(sent.delivered).toBe(true);
    } finally {
      orchestrator.__setChunkHandlerTapForTest(prev);
    }
    const atRow = (await Promise.all(seen)) as Array<{ runId: string; hostId: string | null }>;
    expect(atRow.length).toBeGreaterThan(0);
    expect(atRow[0]!.hostId).toBe(hostId);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a run whose message Claude's transcript shows it read is not sent again at boot, whatever the registry says: orphaned, the message delivered, no second agent", async () => {
    const id = await newTask("s2b", "read before the crash __stub_hang__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the agent to work on the message");
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    driver.__disposeSdkDriverForTest(); // the core is away
    process.kill(hostPid, "SIGKILL");
    await until(async () => !pidAlive(hostPid), 10_000, "the host to die");
    // The host's files are gone and the run never named it (a crash before its id was written, files swept): nothing finds a host.
    for (const f of hostFilesOf(hostId)) rmSync(path.join(DATA, "hosts", f), { force: true, recursive: true });
    const { db } = await import("./db.ts");
    db.query("UPDATE runs SET host_id = NULL WHERE id = ?").run(runId);
    const launchesBefore = stubLaunches().length;
    await restartCore();
    await until(async () => (await runs.get(runId))?.status === "orphaned", 20_000, "the run to be orphaned");
    expect(stubLaunches().length).toBe(launchesBefore); // not run twice
    expect((await messagesOf(id)).map((m) => m.state)).toEqual(["delivered"]);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("T60 review S5: the replay of a dead host's log is over before the routes open", () => {
  test("a run whose turn the log of a dead host holds is settled when reconcileOrphans returns, not a moment after", async () => {
    const id = await newTask("s5", "slow work __stub_sleep_1200__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the tool call");
    driver.__disposeSdkDriverForTest(); // the core is away
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    await until(async () => readRecords(DATA, hostId).some((r) => r.k === "turn"), 15_000, "the host to log the turn");
    process.kill(hostPid, "SIGKILL"); // the host is dead, with the turn's record in its log
    await until(async () => !pidAlive(hostPid), 10_000, "the host to die");
    expect((await runs.get(runId))?.status).toBe("running");
    // The boot step that follows the replays (the sweep of an earlier build's sessions) looks at the run: by then the replay
    // of the dead host's log must be over, because nothing after it waits for the replay either.
    let atNextStep: string | undefined;
    const restore = orchestrator.__testing.setLegacyForTest({
      sweep: (async () => {
        atNextStep = (await runs.get(runId))?.status;
      }) as never,
    });
    try {
      await orchestrator.reconcileOrphans(); // the gate opens when this returns
    } finally {
      restore();
    }
    expect(atNextStep).toBe("succeeded");
    // No waiting: the board must not show this run `running` once the routes are open.
    expect((await runs.get(runId))?.status).toBe("succeeded");
    expect(await columnOf(id)).toBe("review");
    await orchestrator.deleteTask(id);
  }, 60_000);
});

// -- the wave 3d review: asks that wait for a run, the end of a turn re-decides a release, a hold raised during a release, ... --

describe.skipIf(WINDOWS_SKIP)("T42 review 1: an ask that arrives before a run exists waits for the run, it is never dropped", () => {
  test("an ask during a continuation turn gets its card once the transcript opens the run; one answered meanwhile never gets one", async () => {
    const t = await idleTask("parkask");
    const parked = (): number => (t.session as unknown as { parkedAsks: Map<string, unknown> }).parkedAsks.size;
    await t.session.__injectRecordForTest(permissionAsk("park-live"));
    await t.session.__injectRecordForTest(permissionAsk("park-gone"));
    // no run is open (the host's idle): the asks wait, with no card yet
    expect(parked()).toBe(2);
    expect(interactions.findTmuxPromptById(cardOfReq(t.hostId, "park-live"))).toBeNull();
    // the host answered the second one (or withdrew it) before any run opened
    await t.session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "ask-gone", req: "park-gone" } as never);
    expect(parked()).toBe(1);
    // Claude's turn for a finished background task: the transcript opens a continuation run, which owns the card
    appendNotification(t.session, "park-task");
    await until(async () => (await runningRunOf(t.id)) !== null, 20_000, "the continuation run");
    await until(async () => interactions.findTmuxPromptById(cardOfReq(t.hostId, "park-live")) !== null, 10_000, "the parked ask's card");
    const continuationRun = (await runningRunOf(t.id))!;
    expect(driver.hostCardOf(cardOfReq(t.hostId, "park-live"))?.runId).toBe(continuationRun);
    expect(interactions.findTmuxPromptById(cardOfReq(t.hostId, "park-gone"))).toBeNull(); // answered while parked: not re-created
    expect(parked()).toBe(0);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("an ask replayed after a restart before any run is open waits for the run the transcript opens afterwards", async () => {
    const t = await idleTask("replayask");
    await restartCore({ release: false }); // the second pass attached the idle host; its replay has not started
    const session = driver.__sdkSessionForTest(t.id)!;
    expect(session).toBeDefined();
    await session.__injectRecordForTest(permissionAsk("replay-live")); // handled as part of the replay: no run exists yet
    orchestrator.releaseBootLimitSettlements();
    await until(async () => session.holdKnown, 20_000, "the replay to finish");
    expect(interactions.findTmuxPromptById(cardOfReq(t.hostId, "replay-live"))).toBeNull(); // no run to own it: it waits, and is not dropped
    appendNotification(session, "replay-task");
    await until(async () => (await runningRunOf(t.id)) !== null, 20_000, "the continuation run");
    await until(async () => interactions.findTmuxPromptById(cardOfReq(t.hostId, "replay-live")) !== null, 10_000, "the replayed ask's card");
    await orchestrator.deleteTask(t.id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 8: after a replay the cards come before the messages that waited", () => {
  test("the first drain of the waiting messages after a restart finds the question card open, so the gate holds them (§7.4)", async () => {
    const id = await newTask("gateorder", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    const hostId = await hostIdOf(runId);
    // Boot now waits for the replays (§3.3), so the spy goes on the session class before the restart: a session of the
    // restarted core reads the gate the first time it lets waiting messages go.
    const proto = Object.getPrototypeOf(driver.__sdkSessionForTest(id)!) as { kick: () => void };
    const realKick = proto.kick;
    const gateAtKick: string[] = [];
    proto.kick = function (this: { taskId: string }) {
      if (this.taskId === id) gateAtKick.push(driver.sdkSendGate(id));
      realKick.call(this);
    };
    try {
      await restartCore({ release: false });
      orchestrator.releaseBootLimitSettlements();
      await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 20_000, "the card again");
      await until(async () => gateAtKick.length > 0, 10_000, "the first drain after the replay");
    } finally {
      proto.kick = realKick;
    }
    expect(gateAtKick[0]).toBe("card");
    expect(hostId.length).toBeGreaterThan(0);
    const card = interactions.activeAskQuestionsForTask(id)[0]!;
    const res = await post(`/ask-questions/${card.id}/answer`, { answers: card.questions.map((q) => ({ selected: [q.options[0]!.label] })) });
    expect(res.status).toBe(200);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 3: our own messages, delivered ones too, are never a continuation; /clear does not split a message in two rows", () => {
  test("after a restart the session knows every message id of the task (delivered ones included), with or without the file tag /clear adds", async () => {
    const t = await idleTask("ownids");
    const sent = await orchestrator.sendInput(t.runId, "a second message");
    expect(sent.delivered).toBe(true);
    await waitColumn(t.id, "review");
    const rows = await messagesOf(t.id);
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.state === "delivered")).toBe(true); // `listForTask` leaves exactly these out
    await restartCore();
    const s = driver.__sdkSessionForTest(t.id)!;
    const owns = (uuid: string): boolean => s.tailer.driver.ownsLine!({ type: "user", uuid, message: { role: "user", content: "typed by a person" } } as never); // a line a person typed: only its id can make it ours
    for (const r of rows) {
      expect(owns(r.id)).toBe(true);
      expect(owns(`${r.id}@some-session-id`)).toBe(true); // `switchFile` tags every line's uuid with its file
    }
    expect(owns("not-one-of-ours")).toBe(false);
    // T80a: a line that cannot start a turn on a host is never adopted: the interrupt marker and a lone tool_result of a dying agent,
    // and every line once the host is over; an assistant line and a task-notification still can.
    const line = (e: object): boolean => s.tailer.driver.ownsLine!({ uuid: "u-probe", ...e } as never);
    expect(line({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } })).toBe(true);
    expect(line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }] } })).toBe(true);
    expect(line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "on its own" }] } })).toBe(false);
    expect(line({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>x</task-notification>" } })).toBe(false);
    // A line written before the end of a turn the log holds belongs to a turn that is over; one written after it may start the next.
    await s.replayDone;
    const at = (ms: number) => ({ type: "assistant", timestamp: new Date(ms).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "a line nothing remembers" }] } });
    expect(line(at(Date.now() - 3_600_000))).toBe(true);
    expect(line(at(Date.now()))).toBe(false);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("after /clear, the message sent into the new file is one row: the transcript's line is not tagged apart from the echo", async () => {
    const id = await newTask("cleartag", "before the clear");
    const runId = await start(id);
    await waitColumn(id, "review");
    expect((await orchestrator.sendInput(runId, "/clear")).delivered).toBe(true);
    await waitColumn(id, "review");
    expect((await orchestrator.sendInput(runId, "after the clear once")).delivered).toBe(true);
    await until(async () => (await eventsOf(id)).join("\n").includes("stub reply: after the clear once"), 30_000, "the reply in the new file");
    await waitColumn(id, "review");
    await Bun.sleep(600);
    expect((await eventsOf(id, "user")).filter((u) => u.includes("after the clear once")).length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 6 and 7: the trust card, Stop and a run that is no longer the task's", () => {
  async function untrustedTask(name: string): Promise<string> {
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "untrusted-")));
    const created = await orchestrator.createTask({ title: name, prompt: `prompt of ${name}`, agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    return created.task.id;
  }

  test("a Stop that comes after a restart, before the card is asked again, is not lost: the card never appears and nothing launches", async () => {
    const id = await untrustedTask("stopbeforecard");
    const before = stubLaunches().length;
    const runId = await start(id);
    const { trustCardId } = await import("./claude-cards.ts");
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
    await crashDuringTrustCard(id, runId);
    // the relaunch at boot is slowed before its card, so the Stop lands in the window the card is not there yet
    const realGet = queuedInputs.get.bind(queuedInputs);
    let slowed = false;
    (queuedInputs as { get: typeof realGet }).get = async (mid: string) => {
      if (!slowed) {
        slowed = true;
        await Bun.sleep(700);
      }
      return realGet(mid);
    };
    try {
      await restartCore();
      await Bun.sleep(150);
      expect(interactions.findTmuxPromptById(trustCardId(runId))).toBeNull(); // not asked again yet
      expect(await orchestrator.cancelRun(runId)).toBe(true);
      await until(async () => (await runs.get(runId))?.status === "cancelled", 15_000, "the stopped run to end");
      await Bun.sleep(300);
    } finally {
      (queuedInputs as { get: typeof realGet }).get = realGet;
    }
    expect(interactions.findTmuxPromptById(trustCardId(runId))).toBeNull(); // no card was shown for a run the user stopped
    expect(stubLaunches().length).toBe(before);
    expect(await columnOf(id)).toBe("ready");
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("'Don't trust' on a run that is no longer the task's current one leaves the task as it is", async () => {
    const id = await untrustedTask("movedon");
    const runId = await start(id);
    const { trustCardId } = await import("./claude-cards.ts");
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
    // the user moved on while the card was open: another run owns the task now (the card of this one is stale)
    await tasks.update(id, { column: "review", runId: null });
    expect(await orchestrator.answerTrustCard(trustCardId(runId), { reject: true })).toEqual({ ok: true });
    await until(async () => (await runs.get(runId))?.status === "cancelled", 15_000, "the run to end");
    expect(await columnOf(id)).toBe("review");
    await orchestrator.deleteTask(id);
  }, 60_000);
});

/* ────────────────────────────────────────────────────────────────────────── *
 * T60a: the runs an earlier, tmux-based build left behind (§3.3 row 9, §7.5). The follower itself (`legacy-tmux/`, T54) is
 * tested with a fake process table; here its seam in the orchestrator is stood in for (`setLegacyForTest`), so the tests
 * pin what the orchestrator does with each answer: the boot's hand-over, the queue behind a session still working, and
 * the held-task rule for a task that was never on a host.
 * ────────────────────────────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("T60a: runs an earlier build started in a terminal session", () => {
  type LegacyAnswer = Awaited<ReturnType<Parameters<typeof orchestrator.__testing.setLegacyForTest>[0]["follow"] & ((...a: never[]) => unknown)>>;
  const taskIds: string[] = [];
  afterAll(async () => {
    const { db } = await import("./db.ts");
    for (const id of taskIds) db.run(`DELETE FROM tasks WHERE id = ?`, [id]);
  });

  /** A task an earlier build left `running`, its run `running` in a terminal session and with no host id. */
  async function seedOldRun(opts: { agent?: string; sessionId?: string | null } = {}): Promise<{ taskId: string; runId: string; cwd: string }> {
    const { tasks: syncTasks, runs: syncRuns } = await import("./db.ts");
    const taskId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const cwd = workdir("legacy");
    const now = Date.now();
    taskIds.push(taskId);
    syncTasks.insert({
      id: taskId, title: "old", prompt: "p", column: "running", agent: opts.agent ?? "claude-code", workdir: cwd, isolation: "none", taskType: "task",
      branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: null, model: null, effort: null,
      speed: "off", maxMode: false, opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null, runId, hasOpenableRun: false,
      pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: null, createdAt: now, updatedAt: now,
    });
    syncRuns.insert({
      id: runId, taskId, agent: opts.agent ?? "claude-code", status: "running", startedAt: now, endedAt: null, exitCode: null,
      tmuxSession: "agetor-old-session", claudeSessionId: opts.sessionId === undefined ? crypto.randomUUID() : opts.sessionId,
      codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
    });
    return { taskId, runId, cwd };
  }

  test("boot row 9: a Claude run in an old terminal session is handed to the follower, stays running, and settles with the old process", async () => {
    const old = await seedOldRun();
    let seen: { runId?: string; taskId?: string; kind?: string; cwd?: string; claudeSessionId?: string | null } = {};
    let finish!: (code: number) => void;
    const done = new Promise<number>((res) => { finish = res; });
    const restore = orchestrator.__testing.setLegacyForTest({
      follow: (async (run: typeof seen) => {
        seen = run;
        return { kind: "follow", note: "Started before the update.", agent: { kill: () => {}, done } } as LegacyAnswer;
      }) as never,
    });
    try {
      await orchestrator.reconcileOrphans();
      expect(seen).toMatchObject({ runId: old.runId, taskId: old.taskId, kind: "claude-code", cwd: old.cwd });
      expect(seen.claudeSessionId).toBeTruthy();
      // followed, not orphaned: nothing launched a host for it, and the run is still `running`
      expect((await runs.get(old.runId))?.status).toBe("running");
      expect(await columnOf(old.taskId)).toBe("running");
      expect((await runs.get(old.runId) as { hostId?: string | null }).hostId ?? null).toBeNull();
      expect(driver.hasSdkSession(old.taskId)).toBe(false);
      expect((await eventsOf(old.taskId, "status")).some((s) => s.includes("following a session an earlier version of Agetor started"))).toBe(true);
      // the old process ends: the run settles through the ordinary done handler
      finish(0);
      await until(async () => (await runs.get(old.runId))?.status !== "running", 10_000, "the followed run to settle");
      expect((await runs.get(old.runId))?.status).toBe("succeeded");
    } finally {
      restore();
    }
  }, 60_000);

  test("boot row 9: a run the follower cannot follow is orphaned with the reason it gives, and the task goes back to ready", async () => {
    const old = await seedOldRun({ sessionId: null });
    const restore = orchestrator.__testing.setLegacyForTest({ follow: (async () => ({ kind: "orphan", reason: "no-transcript" })) as never });
    try {
      await orchestrator.reconcileOrphans();
      expect((await runs.get(old.runId))?.status).toBe("orphaned");
      expect(await columnOf(old.taskId)).toBe("ready");
      expect((await eventsOf(old.taskId, "status")).some((s) => s === "orphaned — the session started by an earlier version has no transcript Agetor can follow")).toBe(true);
    } finally {
      restore();
    }
  }, 60_000);

  test("boot row 9 belongs to the kinds the table names: Codex, Gemini, Copilot, OpenCode, Cursor, Antigravity and fx runs in a terminal session are handed to the follower", async () => {
    const handed: string[] = [];
    const restore = orchestrator.__testing.setLegacyForTest({ follow: (async (run: { kind: string }) => { handed.push(run.kind); return { kind: "orphan", reason: "gone-no-end" }; }) as never });
    try {
      const codex = await seedOldRun({ agent: "codex", sessionId: null });
      const gemini = await seedOldRun({ agent: "gemini", sessionId: null });
      const copilot = await seedOldRun({ agent: "copilot", sessionId: null });
      const opencode = await seedOldRun({ agent: "opencode", sessionId: null });
      const cursor = await seedOldRun({ agent: "cursor", sessionId: null });
      const antigravity = await seedOldRun({ agent: "antigravity", sessionId: null });
      const fx = await seedOldRun({ agent: "fx", sessionId: null });
      await orchestrator.reconcileOrphans();
      for (const kind of ["codex", "gemini", "copilot", "opencode", "cursor", "antigravity", "fx"]) expect(handed.filter((k) => k === kind)).toEqual([kind]);
      for (const old of [codex, gemini, copilot, opencode, cursor, antigravity, fx]) expect((await runs.get(old.runId))?.status).not.toBe("running");
    } finally {
      restore();
    }
  }, 60_000);

  test("a message for a task whose old session still works is saved with its raw text and waits; an idle-only send is refused; it goes through a host when the old session is gone", async () => {
    const id = await newTask("legacy-queue", "first turn");
    const runId = await start(id);
    await waitColumn(id, "review");
    const task = (await tasks.get(id))!;
    writeFileSync(path.join(task.workdir, "notes.txt"), "n");
    let release!: () => void;
    const gone = new Promise<void>((res) => { release = res; });
    let busy = true;
    const restore = orchestrator.__testing.setLegacyForTest({ busy: () => busy, whenGone: () => gone });
    try {
      const runsBefore = (await runs.listForTask(id)).length;
      const launchesBefore = stubLaunches().length;
      const idleOnly = await orchestrator.sendInput(runId, "idle only", { onlyIfIdle: true });
      expect(idleOnly).toMatchObject({ delivered: false, busy: true });
      expect((await messagesOf(id)).filter((m) => m.state === "queued")).toEqual([]);

      const raw = "read @notes.txt then continue with legacy-queue-marker";
      const sent = await orchestrator.sendInput(runId, raw);
      expect(sent).toMatchObject({ delivered: true, pending: true });
      const waiting = (await messagesOf(id)).filter((m) => m.state === "queued");
      expect(waiting.map((m) => m.raw)).toEqual([raw]); // the form the user typed, not the expanded path
      await Bun.sleep(300);
      expect((await runs.listForTask(id)).length).toBe(runsBefore);
      expect(stubLaunches().length).toBe(launchesBefore);

      busy = false;
      release();
      await until(async () => (await messagesOf(id)).some((m) => m.id === waiting[0]!.id && (m.state === "delivered" || m.state === "sending")), 20_000, "the waiting message to go through a host");
      await until(async () => stubTexts().includes("legacy-queue-marker"), 20_000, "the host to receive the message");
      expect(stubTexts()).toContain(path.join(task.workdir, "notes.txt")); // the host got the expanded form
      await waitColumn(id, "review");
    } finally {
      busy = false;
      release();
      restore();
    }
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("T60 review S6: a follower that throws orphans that run with the reason, the boot goes on, and the next row is still followed", async () => {
    const bad = await seedOldRun({ sessionId: null });
    const good = await seedOldRun();
    let finish!: (code: number) => void;
    const done = new Promise<number>((res) => { finish = res; });
    const restore = orchestrator.__testing.setLegacyForTest({
      follow: (async (run: { runId: string }) => {
        if (run.runId === bad.runId) throw new Error("process table unreadable");
        return { kind: "follow", note: null, agent: { kill: () => {}, done } } as LegacyAnswer;
      }) as never,
    });
    try {
      await orchestrator.reconcileOrphans(); // does not reject: a throw here would end the whole boot
      expect((await runs.get(bad.runId))?.status).toBe("orphaned");
      expect(await columnOf(bad.taskId)).toBe("ready");
      expect((await eventsOf(bad.taskId, "status")).some((l) => l === "orphaned — Agetor could not follow the session an earlier version started")).toBe(true);
      expect((await runs.get(good.runId))?.status).toBe("running"); // the row after it was handed over
      // the replays of the hosts were let go of (a later boot step would hang on the held begins otherwise)
      const t = await newTask("s6-after", "first turn after");
      await start(t);
      await waitColumn(t, "review");
      await orchestrator.deleteTask(t);
    } finally {
      finish(0);
      restore();
    }
  }, 60_000);

  test("T60 review S4: no clock of the transcript watcher settles a row of a task whose old session this core follows; once it is not followed the same silence settles it", async () => {
    const { attachSubagentWatcher, setSubagentEmitter } = await import("./claude-subagents.ts");
    const { subagents } = await import("./db.ts");
    const old = await seedOldRun();
    const sessionId = (await runs.get(old.runId))!.claudeSessionId!;
    const { jsonlPathFor } = await import("./claude-session-path.ts");
    const file = jsonlPathFor(old.cwd, sessionId, CONFIG);
    mkdirSync(path.dirname(file), { recursive: true });
    const stamp = new Date().toISOString();
    const outputPath = path.join(DATA, "bg-out", "s4.output");
    mkdirSync(path.dirname(outputPath), { recursive: true });
    writeFileSync(file, [
      { type: "assistant", timestamp: stamp, message: { content: [{ type: "tool_use", id: "toolu_s4", name: "Bash", input: { command: "sleep 99", run_in_background: true, timeout: 1000 } }] } },
      {
        type: "user", timestamp: stamp,
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_s4", content: `Command running in background with ID: s4. Output is being written to: ${outputPath}`, is_error: false }] },
        toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "s4" },
      },
    ].map((l) => JSON.stringify(l) + "\n").join(""));
    const THREE_HOURS = 3 * 3_600_000;
    async function silence(followed: boolean): Promise<string> {
      const restore = orchestrator.__testing.setLegacyForTest({ busy: (t: string) => followed && t === old.taskId });
      setSubagentEmitter(() => {});
      const w = attachSubagentWatcher({ taskId: old.taskId, jsonlPath: file, manual: true });
      try {
        await w.ready;
        const t0 = Date.now();
        await w.pump(t0);
        expect(subagents.get("s4")!.status).toBe("running");
        await w.pump(t0 + THREE_HOURS); // far past every ceiling
        return subagents.get("s4")!.status;
      } finally {
        w.detach();
        restore();
      }
    }
    expect(await silence(true)).toBe("running"); // followed: the files and the session decide, no clock
    expect(await silence(false)).toBe("completed"); // positive control: the same rows with nothing following still have their ceiling
  }, 60_000);

  test("a run the follower still follows carries its note on GET /tasks/:id/runs; a run it does not follow carries none", async () => {
    const legacy = await import("./legacy-tmux/index.ts");
    const { FakeProcs } = await import("./legacy-tmux/test-table.ts");
    const { jsonlPathFor } = await import("./claude-session-path.ts");
    const old = await seedOldRun();
    const sessionId = (await runs.get(old.runId))!.claudeSessionId!;
    const file = jsonlPathFor(old.cwd, sessionId, CONFIG);
    mkdirSync(path.dirname(file), { recursive: true });
    const stamp = new Date().toISOString();
    writeFileSync(file, [
      { type: "user", uuid: "u1", timestamp: stamp, message: { role: "user", content: "go" } },
      { type: "assistant", uuid: "a1", timestamp: stamp, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "working" }] } },
    ].map((l) => JSON.stringify(l) + "\n").join(""));
    const procs = new FakeProcs();
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude"); // the legacy tmux server of an earlier build
    procs.add(200, 100, `claude --session-id ${sessionId}`);
    const followed = await legacy.followLegacyRun(
      { runId: old.runId, taskId: old.taskId, kind: "claude-code", harnessId: "claude-code", cwd: old.cwd, mode: null, onChunk: () => {}, seenLineUuids: new Set<string>(), claudeSessionId: sessionId, configDir: CONFIG },
      { process: procs.deps(), dataDirPath: DATA, hasRunningSubagents: async () => false, taskIdsForSession: async () => [], runLineUuids: async () => new Set(), transcriptsOf: async () => [file] },
    );
    expect(followed.kind).toBe("follow");
    try {
      const res = await authedFetch("GET", `/tasks/${old.taskId}/runs`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<{ id: string; legacyNote?: string }>;
      expect(body.find((r) => r.id === old.runId)?.legacyNote).toBe("Started before the update. If it looks stuck, press Stop; a message you send waits until it ends.");
      // the note is never stored: the row itself has no such column
      expect(Object.keys((await runs.get(old.runId)) as object)).not.toContain("legacyNote");
      // a run no follower holds has no note
      const ours = await newTask("no-note", "p");
      const ourRun = await start(ours);
      await waitColumn(ours, "review");
      const other = (await (await authedFetch("GET", `/tasks/${ours}/runs`)).json()) as Array<{ id: string; legacyNote?: string }>;
      expect(other.find((r) => r.id === ourRun)).toBeDefined();
      expect(other.every((r) => r.legacyNote === undefined)).toBe(true);
      await orchestrator.deleteTask(ours);
    } finally {
      if (followed.kind === "follow") {
        followed.agent.kill();
        await followed.agent.done.catch(() => {});
      }
    }
  }, 60_000);

  test("the old build's idle sessions are swept once, after every run of the old build was handed to the follower", async () => {
    const old = await seedOldRun();
    const order: string[] = [];
    const restore = orchestrator.__testing.setLegacyForTest({
      follow: (async () => { order.push("follow"); return { kind: "orphan", reason: "gone-no-end" }; }) as never,
      sweep: (async () => { order.push("sweep"); return { claude: { ended: [], kept: [] }, servers: { ended: [], kept: [] } }; }) as never,
    });
    try {
      await orchestrator.reconcileOrphans();
      expect(order.filter((o) => o === "sweep")).toEqual(["sweep"]);
      expect(order.indexOf("follow")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("follow")).toBeLessThan(order.indexOf("sweep"));
      expect((await runs.get(old.runId))?.status).toBe("orphaned");
    } finally {
      restore();
    }
  }, 60_000);

  test("deleting a task ends the old process the follower holds for it, verified through the follower's own table", async () => {
    const legacy = await import("./legacy-tmux/index.ts");
    const { FakeProcs } = await import("./legacy-tmux/test-table.ts");
    const { jsonlPathFor } = await import("./claude-session-path.ts");
    const old = await seedOldRun();
    const sessionId = (await runs.get(old.runId))!.claudeSessionId!;
    const file = jsonlPathFor(old.cwd, sessionId, CONFIG);
    mkdirSync(path.dirname(file), { recursive: true });
    const stamp = new Date().toISOString();
    writeFileSync(file, [
      { type: "user", uuid: "u1", timestamp: stamp, message: { role: "user", content: "go" } },
      { type: "assistant", uuid: "a1", timestamp: stamp, message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "working" }] } },
    ].map((l) => JSON.stringify(l) + "\n").join(""));
    const procs = new FakeProcs();
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude"); // the legacy tmux server of an earlier build
    procs.add(200, 100, `claude --session-id ${sessionId}`);
    const followed = await legacy.followLegacyRun(
      { runId: old.runId, taskId: old.taskId, kind: "claude-code", harnessId: "claude-code", cwd: old.cwd, mode: null, onChunk: () => {}, seenLineUuids: new Set<string>(), claudeSessionId: sessionId, configDir: CONFIG },
      { process: procs.deps(), dataDirPath: DATA, hasRunningSubagents: async () => false, taskIdsForSession: async () => [], runLineUuids: async () => new Set(), transcriptsOf: async () => [file] },
    );
    expect(followed.kind).toBe("follow");
    expect(procs.signalled(200)).toBe(false);
    await orchestrator.deleteTask(old.taskId);
    expect(procs.signalled(200)).toBe(true);
    expect(legacy.legacyBusy(old.taskId)).toBe(false);
    if (followed.kind === "follow") await followed.agent.done.catch(() => {});
  }, 60_000);

  test("what holds a card: a task that ran on a host is decided by its host alone (a transcript row left running holds nothing once the host's session is gone); a task that never ran on one by its rows", async () => {
    const { subagents } = await import("./db.ts");
    const id = await newTask("hold-semantics", "first turn");
    const runId = await start(id);
    await waitColumn(id, "review");
    const now = Date.now();
    const row = (taskId: string, rid: string | null) => ({ id: crypto.randomUUID(), taskId, runId: rid, parentKind: "subagent" as const, agentType: "Explore", description: "bg", spawnDepth: 1, sourcePath: "/tmp/a.jsonl", status: "running" as const, startedAt: now, endedAt: null });
    subagents.insertIfAbsent(row(id, runId));
    await tasks.update(id, { column: "running" }); // the column a held card is in
    driver.__disposeSdkDriverForTest(); // this process holds no session of the task any more
    expect(driver.hasSdkSession(id)).toBe(false);
    expect(await orchestrator.backgroundAgentsHoldTask(id)).toBe(false);

    // the same rows on a task that was never on a host hold it (the clocks of the transcript rules decide their end)
    const { tasks: syncTasks, runs: syncRuns } = await import("./db.ts");
    const taskId = crypto.randomUUID();
    const rid = crypto.randomUUID();
    taskIds.push(taskId);
    syncTasks.insert({
      id: taskId, title: "rows", prompt: "p", column: "running", agent: "claude-code", workdir: workdir("rows"), isolation: "none", taskType: "task",
      branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: null, model: null, effort: null,
      speed: "off", maxMode: false, opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null, runId: rid, hasOpenableRun: false,
      pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: null, createdAt: now, updatedAt: now,
    });
    syncRuns.insert({ id: rid, taskId, agent: "claude-code", status: "succeeded", startedAt: now, endedAt: now, exitCode: 0, tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null });
    subagents.insertIfAbsent(row(taskId, rid));
    expect(await orchestrator.backgroundAgentsHoldTask(taskId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("the held-task rule: a Claude task that never ran on a host keeps its rows only while the follower holds its old session; a host task never asks the follower, and a host not verified dead settles nothing", async () => {
    const { tasks: syncTasks, runs: syncRuns, subagents } = await import("./db.ts");
    const mk = async (hostId: string | null): Promise<{ taskId: string; subId: string }> => {
      const taskId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const subId = crypto.randomUUID();
      const now = Date.now();
      taskIds.push(taskId);
      syncTasks.insert({
        id: taskId, title: "held", prompt: "p", column: "running", agent: "claude-code", workdir: workdir("held"), isolation: "none", taskType: "task",
        branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: null, model: null, effort: null,
        speed: "off", maxMode: false, opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null, runId, hasOpenableRun: false,
        pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: null, createdAt: now, updatedAt: now,
      });
      syncRuns.insert({
        id: runId, taskId, agent: "claude-code", status: "succeeded", startedAt: now, endedAt: now, exitCode: 0, tmuxSession: null,
        claudeSessionId: crypto.randomUUID(), codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, hostId,
      } as never);
      subagents.insertIfAbsent({ id: subId, taskId, runId, parentKind: "subagent", agentType: "Explore", description: "bg", spawnDepth: 1, sourcePath: "/tmp/a.jsonl", status: "running", startedAt: now, endedAt: null });
      return { taskId, subId };
    };
    const never = await mk(null);
    const onHost = await mk(`h-gone-${crypto.randomUUID().slice(0, 8)}`);
    const asked: string[] = [];
    const restore = orchestrator.__testing.setLegacyForTest({ busy: (taskId: string) => { asked.push(taskId); return true; } });
    try {
      await orchestrator.reconcileOrphans();
      // the host's own task is decided by its host, never by the follower; a host whose liveness cannot be told (no state
      // file for it) holds nothing over: its rows are not settled and the card stays until the attach is retried
      expect(asked).not.toContain(onHost.taskId);
      expect(subagents.get(onHost.subId)?.status).toBe("running");
      expect(await columnOf(onHost.taskId)).toBe("running");
      // the old-session task: the follower said "still working", so its rows are not orphaned by this rule
      expect(asked).toContain(never.taskId);
      expect(subagents.get(never.subId)?.status).toBe("running");
    } finally {
      restore();
    }
  }, 60_000);
});

// A forced end that could not check the host ended nothing: the run is not settled on its say-so.
describe.skipIf(WINDOWS_SKIP)("a forced Stop of a host that can't be checked (its state file is unreadable)", () => {
  async function hanging(name: string): Promise<{ id: string; runId: string; hostId: string; hostPid: number; restore: () => void }> {
    const { hostPaths } = await import("./host/paths.ts");
    const id = await newTask(name, `hang here __stub_hang__ ${name}`);
    const runId = await start(id);
    await untilHanging(id);
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    const file = hostPaths(DATA, hostId).state;
    const saved = readFileSync(file, "utf8");
    writeFileSync(file, "not json", { mode: 0o600 });
    return { id, runId, hostId, hostPid, restore: () => writeFileSync(file, saved, { mode: 0o600 }) };
  }

  const said = async (taskId: string) => (await eventsOf(taskId, "status")).filter((e) => e.includes("may still be working")).length;
  const statusOf = async (runId: string) => (await runs.get(runId))?.status;
  /** The settle the unfixed code did at once: give it the time to happen. */
  const settlesWithin = (runId: string, ms: number) => until(async () => (await statusOf(runId)) !== "running", ms, "a settle").catch(() => undefined);

  test("Stop with the connection down: the run stays open and says why; it ends once the host can be asked", async () => {
    const t = await hanging("s53-stop");
    try {
      await forceDisconnect(t.id);
      await orchestrator.cancelRun(t.runId);
      await settlesWithin(t.runId, 4_000);
      expect(await statusOf(t.runId)).toBe("running");
      expect(pidAlive(t.hostPid)).toBe(true);
      expect(await said(t.id)).toBe(1);
    } finally {
      t.restore();
    }
    await until(async () => (await statusOf(t.runId)) === "cancelled", 30_000, "the stop to reach the host");
    await until(async () => !pidAlive(t.hostPid), 30_000, "the host to end");
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("Stop the host refuses: it says the agent may still be working", async () => {
    const t = await hanging("s53-refused");
    const client = driver.__sdkSessionForTest(t.id)!.client as unknown as { send: (cmd: unknown) => Promise<void> };
    const real = client.send;
    try {
      client.send = () => Promise.reject(new Error("refused by the test"));
      await orchestrator.cancelRun(t.runId);
      await until(async () => (await said(t.id)) > 0, 8_000, "the status line").catch(() => undefined);
      expect(await said(t.id)).toBe(1);
      expect(await statusOf(t.runId)).toBe("running");
    } finally {
      client.send = real;
      t.restore();
    }
    await orchestrator.cancelRun(t.runId);
    await until(async () => (await statusOf(t.runId)) === "cancelled", 30_000, "the second Stop");
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("stop-and-confirm (held work, delete, archive) on a host that does not answer: the run stays open", async () => {
    const t = await hanging("s53-confirm");
    const session = driver.__sdkSessionForTest(t.id)!;
    const client = session.client as unknown as { send: (cmd: unknown) => Promise<void> };
    const real = client.send;
    try {
      client.send = () => new Promise<void>(() => {});
      await session.stopAndConfirm(200);
      await settlesWithin(t.runId, 2_000);
      expect(await statusOf(t.runId)).toBe("running");
      expect(await said(t.id)).toBe(1);
    } finally {
      client.send = real;
      t.restore();
    }
    await orchestrator.cancelRun(t.runId);
    await until(async () => (await statusOf(t.runId)) === "cancelled", 30_000, "the second Stop");
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("an archive's teardown keeps following a host it could not end, and the run ends when the host answers", async () => {
    const t = await hanging("s53-archive");
    const session = driver.__sdkSessionForTest(t.id)!;
    try {
      await forceDisconnect(t.id);
      // An archive cancels the run, then drops the session.
      await orchestrator.cancelRun(t.runId);
      await driver.stopSdkTask(t.id, { withTask: false });
      await settlesWithin(t.runId, 2_000);
      expect(await statusOf(t.runId)).toBe("running");
      expect(session.disposed).toBe(false);
    } finally {
      t.restore();
    }
    await until(async () => (await statusOf(t.runId)) === "cancelled", 30_000, "the stop to reach the host");
    await orchestrator.deleteTask(t.id);
  }, 90_000);
});

// §3.3 row 6 starts a run's message again only on proof that the host never took it. A log that exists but cannot be read is
// no such proof (N37): whether the host launched an agent, and whether that agent read the message, is not known. Boot must
// treat the host as one it cannot check yet, as row 5 does (keep the run, keep asking), not as "never started" (plan C5:
// nothing is duplicated).
describe.skipIf(WINDOWS_SKIP)("review N55: a dead host whose log cannot be read is not a host that never started", () => {
  test("review N55: a dead host whose state file names no agent and whose log cannot be read: boot keeps following the run and starts nothing; once the log reads, it goes by what the log says", async () => {
    const { hostPaths } = await import("./host/paths.ts");
    const { RECONNECTING_STATUS_MARKER } = await import("../shared/types.ts");
    process.env.CLAUDE_STUB_READ_DELAY_MS = "5000"; // the host has launched the agent and sent the message; Claude has not read it yet
    const id = await newTask("n55", "read me late n55");
    const before = stubLaunches().length;
    const runId = await start(id);
    await until(async () => stubLaunches().length === before + 1, 10_000, "the agent to launch");
    const hostId = await hostIdOf(runId);
    await until(async () => readRecords(DATA, hostId).some((r) => r.k === "launched"), 10_000, "the launched record");
    driver.__disposeSdkDriverForTest(); // the core is away
    process.kill(await hostPidOf(hostId), "SIGKILL");
    process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
    await until(async () => (await registry.hostLiveness(DATA, hostId)).kind === "dead", 10_000, "the host to be dead");
    // What a host that died as it wrote `launched` leaves, or a forced end that took the agent out of the state file: a state
    // file that names no agent ...
    const paths = hostPaths(DATA, hostId);
    writeFileSync(paths.state, JSON.stringify({ ...JSON.parse(readFileSync(paths.state, "utf8")), agent: null }), { mode: 0o600 });
    // ... and a log that exists but cannot be read (it opens and then fails to read, EISDIR, as in the N37 registry tests).
    const savedLog = `${paths.log}.n55`;
    renameSync(paths.log, savedLog);
    mkdirSync(paths.log);
    let readable = false;
    const makeReadable = (): void => {
      if (readable) return;
      readable = true;
      rmdirSync(paths.log);
      renameSync(savedLog, paths.log);
    };
    process.env.CLAUDE_STUB_READ_DELAY_MS = "0"; // an agent started from here on reads at once
    const launches = stubLaunches().length;
    // Count boot's asks of the host (the seam reads what boot asks for; the real attach answers).
    let attaches = 0;
    const restore = orchestrator.__testing.setSdkBootForTest({
      attach: async (a) => {
        attaches += 1;
        return await driver.attachSdkRun(a);
      },
    });
    const startedAgain = async (): Promise<boolean> => (await eventsOf(id, "status")).some((e) => e.includes("starting it again"));
    try {
      await restartCore();
      // Boot has decided about the run: it either keeps asking the host (a second and a third attach), or started the message again.
      await until(async () => attaches >= 3 || (await startedAgain()), 30_000, "boot to keep following the run, or to start its message again");
      const msg = (await messagesOf(id))[0]!;
      expect({
        startedAgain: await startedAgain(),
        messageAttempts: msg.attempts,
        messageState: msg.state,
        run: (await runs.get(runId))?.status,
        reconnecting: (await eventsOf(id, "status")).some((e) => e.includes(RECONNECTING_STATUS_MARKER)),
      }).toEqual({ startedAgain: false, messageAttempts: 1, messageState: "sending", run: "running", reconnecting: true });
      expect(stubLaunches().length).toBe(launches); // no second agent was given the message
      expect(await columnOf(id)).toBe("running");

      // The log reads again: it says the agent was launched, and Claude's transcript says it never read the message, so the
      // same run starts again once with the same message (§3.4 rule 7) and finishes.
      makeReadable();
      await until(async () => (await runs.get(runId))?.status === "succeeded", 60_000, "the run to go by its log: started again once, and finished");
      expect(stubLaunches().length).toBe(launches + 1);
      expect((await runs.listForTask(id)).length).toBe(1);
      const after = (await messagesOf(id))[0]!;
      expect(after.state).toBe("delivered");
      expect(after.attempts).toBe(2);
    } finally {
      restore();
      makeReadable();
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
      await orchestrator.deleteTask(id).catch(() => undefined); // also when it failed: a run started again must not outlive the test
    }
  }, 120_000);
});
