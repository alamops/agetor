// The Claude driver on a real agent host (`claude-sdk-driver-test-util.ts`): a host that does not answer or died
// before it read, and a message claimed and never sent.
// The other parts: claude-sdk-driver.test.ts, claude-sdk-driver-holds.test.ts, claude-sdk-driver-boot.test.ts.

const WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";

const {
  ROOT, STUB_LOG, CONFIG, DATA, readStubLog, stubIn, pidAlive, readRecords, tasks, runs, orchestrator, driver,
  registry, newTask, columnOf, until, waitColumn, eventsOf, stubLaunches, hostIdOf, start, restartCore, trayTexts,
  messagesOf, enqueueMessageForTest, hostPidOf, hostPidOfRun,
} = await setupClaudeSdkSuite(() => import("./db.ts"));

describe.skipIf(WINDOWS_SKIP)("a host that does not answer, a host that died before it read", () => {
  test("S1: a host that has not answered a message yet is not ended: the message waits, and the host takes it when it answers (no clock ends a host)", async () => {
    const id = await newTask("s1", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostPid = await hostPidOfRun(runId);
    const launches = stubLaunches().length;
    driver.__setSendTimeoutForTest(700);
    try {
      process.kill(hostPid, "SIGSTOP"); // alive, connected, and silent
      const sent = await orchestrator.sendInput(runId, "to a silent host");
      expect(sent.delivered).toBe(true); // accepted: it is the host's to answer; the call came back after the wait, not with a verdict
      // The wait is over (700 ms) and the host has not answered: it is still the host of the task, and nothing started in its place.
      await Bun.sleep(1500);
      expect(pidAlive(hostPid)).toBe(true);
      expect(stubLaunches().length).toBe(launches);
      expect((await runs.listForTask(id)).length).toBe(2);
      const waiting = (await messagesOf(id)).find((m) => m.raw === "to a silent host")!;
      expect(waiting.state).toBe("sending");
    } finally {
      process.kill(hostPid, "SIGCONT");
      driver.__setSendTimeoutForTest(15_000);
    }
    await waitColumn(id, "review"); // the host answered; the same run finishes on the same host
    expect(pidAlive(hostPid)).toBe(true);
    expect(stubLaunches().length).toBe(launches);
    const msg = (await messagesOf(id)).find((m) => m.raw === "to a silent host")!;
    expect(msg.state).toBe("delivered");
    expect(msg.attempts).toBe(1);
    expect((await runs.listForTask(id)).length).toBe(2);
    expect((await eventsOf(id)).join("\n")).toContain("stub reply: to a silent host");
    await orchestrator.deleteTask(id);
  }, 90_000);

  // One message: put back in the queue it started a run no turn ever answered. Two: the second waited behind it.
  test.each([[["late one"]], [["late one", "late two"]]])("messages sent into a working turn that the host answers late stay with their run and are read: %j", async (texts) => {
    const id = await newTask("s1f", "first __stub_sleep_3500__");
    const seenBefore = readStubLog(STUB_LOG).length;
    const runId = await start(id);
    const hostPid = await hostPidOfRun(runId);
    await until(async () => readStubLog(STUB_LOG).slice(seenBefore).some((r) => JSON.stringify(r).includes("first __stub_sleep_3500__")), 10_000, "the turn to start");
    // Connected: before that a message waits in the queue and is not sent at all.
    await until(async () => driver.sdkSendGate(id) === "ok", 10_000, "the core to reach the host");
    driver.__setSendTimeoutForTest(400);
    try {
      process.kill(hostPid, "SIGSTOP");
      for (const text of texts) expect((await orchestrator.sendInput(runId, text)).delivered).toBe(true);
      await Bun.sleep(900); // the wait for the first one is over
      expect((await messagesOf(id)).find((m) => m.raw === "late one")!.state).toBe("sending");
      // One sent while the host still owes an answer waits: it must not overtake a message the host may refuse.
      for (const text of texts.slice(1)) expect((await messagesOf(id)).find((m) => m.raw === text)!.state).toBe("queued");
      expect((await eventsOf(id)).join("\n")).not.toContain("late"); // its bubble is written when the host takes it
    } finally {
      process.kill(hostPid, "SIGCONT");
      driver.__setSendTimeoutForTest(15_000);
    }
    await until(async () => (await messagesOf(id)).filter((m) => m.raw.startsWith("late")).every((m) => m.state === "delivered"), 15_000, "both messages to be read");
    await waitColumn(id, "review");
    const events = (await eventsOf(id)).join("\n");
    for (const text of texts) expect(events).toContain(text);
    expect((await eventsOf(id, "user")).filter((l) => l.includes("late one"))).toHaveLength(1);
    expect((await runs.listForTask(id)).every((r) => r.status === "succeeded")).toBe(true);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("messages Claude runs together as one turn all leave the queue when that turn starts, not when it ends", async () => {
    const hold = path.join(ROOT, "batch-hold");
    process.env.CLAUDE_STUB_BATCH = "1";
    process.env.CLAUDE_STUB_READ_HOLD_FILE = hold;
    try {
      const id = await newTask("batch", "first __stub_sleep_1200__");
      const runId = await start(id);
      const hostId = await hostIdOf(runId);
      await until(async () => readStubLog(STUB_LOG).some((r) => JSON.stringify(r).includes("first __stub_sleep_1200__")), 10_000, "the turn to start");
      await until(async () => (await messagesOf(id))[0]?.state === "delivered", 10_000, "the first message to be read");
      writeFileSync(hold, "");
      for (const text of ["two", "three", "four __stub_sleep_4000__"]) expect((await orchestrator.sendInput(runId, text)).delivered).toBe(true);
      const turns = () => readRecords(DATA, hostId).filter((r) => r.k === "turn").length;
      await until(async () => turns() === 1, 10_000, "the first turn to end");
      rmSync(hold);
      // Claude's transcript names only the last message of the three.
      await until(async () => (await messagesOf(id)).every((m) => m.state === "delivered"), 3_000, "the three messages to leave the queue");
      expect(turns()).toBe(1); // their turn is still working
      await waitColumn(id, "review");
      expect(turns()).toBe(2);
      await orchestrator.deleteTask(id);
    } finally {
      rmSync(hold, { force: true });
      delete process.env.CLAUDE_STUB_BATCH;
      delete process.env.CLAUDE_STUB_READ_HOLD_FILE;
    }
  }, 60_000);

  test("a `dropped` record for a message the agent never read starts the run again through a new host with the same message, once", async () => {
    process.env.CLAUDE_STUB_READ_DELAY_MS = "5000";
    try {
      const id = await newTask("dr1", "read me late");
      const before = stubLaunches().length;
      const runId = await start(id);
      await until(async () => stubLaunches().length === before + 1, 10_000, "the agent to launch");
      const hostId = await hostIdOf(runId);
      await until(async () => readRecords(DATA, hostId).some((r) => r.k === "launched"), 10_000, "the launched record");
      const first = (await messagesOf(id))[0]!;
      process.env.CLAUDE_STUB_READ_DELAY_MS = "0"; // the new agent reads at once
      // The host says it did not give the message to claude (its session was ending): the core need not wait for an `exit`.
      const injected = driver.__sdkSessionForTest(id)!.__injectRecordForTest({ seq: 7_000_001, at: Date.now(), k: "sdk", ev: { ev: "dropped", msg: first.id, reason: "ended" } } as never);
      // A real `dropped` (ended) comes from a host whose session is ending, so that host leaves: end the old host as it would.
      // A Claude host has no idle exit, and the resent message's new host is not started beside a live one (one agent per
      // conversation), so the handling of the record waits for it.
      await registry.stopHost(DATA, hostId, { force: false, exitWaitMs: 10_000 });
      await injected;
      await waitColumn(id, "review");
      expect(stubLaunches().length).toBe(before + 2);
      expect((await runs.listForTask(id)).length).toBe(1);
      const msg = (await messagesOf(id))[0]!;
      expect(msg.state).toBe("delivered");
      expect(msg.attempts).toBe(2);
      await orchestrator.deleteTask(id);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 90_000);

  test("stopping a task also stops a host only its run row names (it has not written `.json` yet): the host is told not to start its agent", async () => {
    const id = await newTask("sc1", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    // A second run row that names a host with a fresh log and no state or launch file: what a host in the middle of starting looks like.
    const ghost = (await import("./host/host-test-util.ts")).newId();
    const { hostPaths } = await import("./host/paths.ts");
    writeFileSync(hostPaths(DATA, ghost).log, `${JSON.stringify({ seq: 1, at: Date.now(), k: "starting" })}\n`, { mode: 0o600 });
    const base = (await runs.get(runId))!;
    const ghostRunId = crypto.randomUUID();
    await runs.insert({ ...base, id: ghostRunId, status: "running", endedAt: null, exitCode: null, hostId: ghost } as never);
    await driver.stopSdkTask(id, { withTask: false });
    expect(existsSync(hostPaths(DATA, ghost).cancel)).toBe(true);
    await runs.update(ghostRunId, { status: "cancelled", endedAt: Date.now() }).catch(() => undefined);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("review S3: a second host of the task found at boot never replaces the live session of a running run", async () => {
    const id = await newTask("s3", "work on it __stub_sleep_1500__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the turn's tool call");
    expect(driver.openSdkRunOf(id)).toBe(runId);
    const stale = (await import("./host/host-test-util.ts")).newId();
    const { hostPaths } = await import("./host/paths.ts");
    writeFileSync(hostPaths(DATA, stale).log, `${JSON.stringify({ seq: 1, at: Date.now(), k: "starting" })}\n`, { mode: 0o600 });
    const task = (await tasks.get(id))!;
    const idle = await driver.attachIdleSdkHost({ taskId: id, hostId: stale, cwd: task.worktreePath ?? task.workdir, sessionId: "", readConfigDir: CONFIG });
    idle.begin();
    expect(driver.openSdkRunOf(id)).toBe(runId); // the running run is still served by its own host's session
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("concurrent attachIdleSdkHost calls for the same task and host share one session instead of leaking a second client", async () => {
    const id = await newTask("race-attach", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    const task = (await tasks.get(id))!;
    driver.__disposeSdkDriverForTest();
    const args = { taskId: id, hostId, cwd: task.worktreePath ?? task.workdir, sessionId: "", readConfigDir: CONFIG };
    const [a, b] = await Promise.all([
      driver.attachIdleSdkHost(args),
      driver.attachIdleSdkHost(args),
    ]);
    const active = driver.__sdkSessionForTest(id)!;
    expect(active).toBeDefined();
    expect(active.hostId).toBe(hostId);
    let connects = 0;
    let disconnects = 0;
    active.client.on("connected", () => {
      connects += 1;
    });
    active.client.on("disconnected", () => {
      disconnects += 1;
    });
    a.begin();
    b.begin();
    expect(driver.__sdkSessionForTest(id)).toBe(active);
    await until(async () => connects >= 1, 10_000, "session connected");
    // Give any leaked twin multiple backoff cycles to evict `active`.
    await Bun.sleep(400);
    expect(connects).toBe(1);
    expect(disconnects).toBe(0);
    expect(active.client.connected).toBe(true);
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("rapid disconnect/connect flaps emit 'reconnecting to the agent host' only once, then emit 'reconnected' once stable", async () => {
    const id = await newTask("flap-dedupe", "work __stub_sleep_6000__");
    await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the tool call");
    const session = driver.__sdkSessionForTest(id)!;
    const client = session.client as unknown as {
      emit: (event: string, arg: unknown) => void;
    };
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    client.emit("connected", { lastSeq: 1 });
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    client.emit("connected", { lastSeq: 1 });
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await until(async () => (await eventsOf(id, "status")).some((e) => e === "reconnecting to the agent host"), 5_000, "first reconnecting status");
    const reconnectingLines = (await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host");
    expect(reconnectingLines).toHaveLength(1);
    expect((await eventsOf(id, "status")).filter((e) => e === "reconnected to the agent host")).toHaveLength(0);
    // Once the connection stays up past RECONNECT_STABLE_NOTICE_MS, a recovery line clears the banner.
    client.emit("connected", { lastSeq: 1 });
    await until(async () => (await eventsOf(id, "status")).some((e) => e === "reconnected to the agent host"), 5_000, "reconnected status after stability");
    expect((await eventsOf(id, "status")).filter((e) => e === "reconnected to the agent host")).toHaveLength(1);
    // The recovery line cleared the banner, so the next disconnect restores it with no other output.
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await until(async () => (await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host").length === 2, 5_000, "reconnecting restored after recovery");
    // While that banner is still showing, a repeat disconnect adds no line.
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await Bun.sleep(100);
    expect((await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host")).toHaveLength(2);
    // Run output takes the banner down; the host is still unreachable, so a notice goes after it.
    session.runs[0]!.onChunk("assistant", "progress");
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await until(async () => (await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host").length === 3, 5_000, "reconnecting restored after intervening output");
    // An event the core writes itself (a folded follow-up's `user` line) takes the banner down while the host is still
    // unreachable: one notice goes after it, and a further disconnect adds none.
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await Bun.sleep(100);
    expect((await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host")).toHaveLength(3);
    orchestrator.emitRunEvent({ runId: session.runs[0]!.runId, taskId: id, stream: "user", data: "a folded follow-up", ts: Date.now() });
    await until(async () => (await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host").length === 4, 5_000, "reconnecting restored after a core-written event");
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await Bun.sleep(100);
    expect((await eventsOf(id, "status")).filter((e) => e === "reconnecting to the agent host")).toHaveLength(4);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a reconnecting notice whose append failed does not hold back the next disconnect's notice", async () => {
    const id = await newTask("notice-append-fails", "work __stub_sleep_6000__");
    await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the tool call");
    const session = driver.__sdkSessionForTest(id)!;
    const client = session.client as unknown as { emit: (event: string, arg: unknown) => void };
    const syncRuns = (await import("./db.ts")).runs as unknown as Record<string, (...args: unknown[]) => unknown>;
    const notice = "reconnecting to the agent host";
    const isNotice = (args: unknown[]): boolean =>
      args.includes(notice) || (Array.isArray(args[1]) && (args[1] as { data?: string }[]).some((it) => it.data === notice));
    const originals = { appendEvents: syncRuns.appendEvents!, appendEvent: syncRuns.appendEvent! };
    let failed = 0;
    for (const name of ["appendEvents", "appendEvent"] as const) {
      syncRuns[name] = (...args: unknown[]) => {
        if (isNotice(args)) {
          failed += 1;
          throw new Error("disk I/O error");
        }
        return originals[name].apply(syncRuns, args);
      };
    }
    try {
      client.emit("disconnected", { reason: "replaced by a newer connection" });
      await until(() => Promise.resolve(failed > 0), 5_000, "the failed append");
    } finally {
      syncRuns.appendEvents = originals.appendEvents;
      syncRuns.appendEvent = originals.appendEvent;
    }
    await Bun.sleep(100);
    expect((await eventsOf(id, "status")).filter((e) => e === notice)).toHaveLength(0);
    // Inside the window a lost notice would have held for, the next disconnect still gets its notice.
    client.emit("connected", { lastSeq: 1 });
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await until(async () => (await eventsOf(id, "status")).filter((e) => e === notice).length === 1, 5_000, "the next notice");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("one run's reconnect notice does not suppress the next run's first notice on the same host", async () => {
    const id = await newTask("run-cooldown-scope", "first");
    await start(id);
    await waitColumn(id, "review");
    const session = driver.__sdkSessionForTest(id)!;
    const client = session.client as unknown as {
      emit: (event: string, arg: unknown) => void;
    };
    const run2Id = await orchestrator.sendInput((await runs.latestForTask(id))!.id, "second __stub_sleep_2500__").then(async () => {
      await until(async () => (await runs.listForTask(id)).length === 2, 10_000, "second run");
      return (await runs.latestForTask(id))!.id;
    });
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "second run tool call");
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await until(async () => (await runs.events(run2Id)).some((e) => e.stream === "status" && e.data === "reconnecting to the agent host"), 5_000, "second run reconnecting notice");
    await waitColumn(id, "review");
    // Now start run 3 immediately (right after run 2's notice) and confirm run 3 gets its own first notice.
    const beforeRun3 = (await runs.listForTask(id)).length;
    await orchestrator.sendInput((await runs.latestForTask(id))!.id, "third __stub_sleep_2500__");
    await until(async () => (await runs.listForTask(id)).length === beforeRun3 + 1, 10_000, "third run");
    const run3Id = (await runs.latestForTask(id))!.id;
    await until(async () => session.runs.some((r) => r.runId === run3Id && !r.settled), 10_000, "third run registered");
    client.emit("disconnected", { reason: "replaced by a newer connection" });
    await until(async () => (await runs.events(run3Id)).some((e) => e.stream === "status" && e.data === "reconnecting to the agent host"), 5_000, "third run first reconnecting notice");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("S2: a host killed before the agent read the message, no exit in its log: boot starts the run again once", async () => {
    process.env.CLAUDE_STUB_READ_DELAY_MS = "5000";
    try {
      const id = await newTask("s2", "read me late");
      const before = stubLaunches().length;
      const runId = await start(id);
      await until(async () => stubLaunches().length === before + 1, 10_000, "the agent to launch");
      const hostId = await hostIdOf(runId);
      await until(async () => readRecords(DATA, hostId).some((r) => r.k === "launched"), 10_000, "the launched record");
      driver.__disposeSdkDriverForTest();
      process.kill(await hostPidOf(hostId), "SIGKILL");
      await until(async () => (await registry.hostLiveness(DATA, hostId)).kind === "dead", 10_000, "the host to be dead");
      process.env.CLAUDE_STUB_READ_DELAY_MS = "0"; // the new agent reads at once
      await restartCore();
      await waitColumn(id, "review");
      expect((await runs.listForTask(id)).length).toBe(1);
      expect(stubLaunches().length).toBe(before + 2);
      const msg = (await messagesOf(id))[0]!;
      expect(msg.state).toBe("delivered");
      expect(msg.attempts).toBe(2);
      await orchestrator.deleteTask(id);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 90_000);

  test("(n) a second failure before the read is not tried a third time: live it fails with the message in the tray, at boot (row 8) it is orphaned", async () => {
    process.env.CLAUDE_STUB_READ_DELAY_MS = "5000";
    try {
      const id = await newTask("n2", "never read twice");
      const before = stubLaunches().length;
      const runId = await start(id);
      await until(async () => stubLaunches().length === before + 1, 10_000, "the first agent");
      const hostId1 = await hostIdOf(runId);
      process.kill(stubLaunches().at(-1)!.pid, "SIGKILL"); // the agent dies unread: sent again (attempt 2)
      await until(async () => stubLaunches().length === before + 2, 20_000, "the second agent");
      await until(async () => (await hostIdOf(runId).catch(() => hostId1)) !== hostId1, 10_000, "the second host to be recorded");
      const hostId2 = await hostIdOf(runId);
      await until(async () => readRecords(DATA, hostId2).some((r) => r.k === "launched"), 10_000, "the second launched record");
      // the core goes away and the second host is killed too: no third try, row 8
      driver.__disposeSdkDriverForTest();
      process.kill(await hostPidOf(hostId2), "SIGKILL");
      await until(async () => (await registry.hostLiveness(DATA, hostId2)).kind === "dead", 10_000, "the second host to be dead");
      await restartCore();
      await until(async () => (await runs.get(runId))?.status === "orphaned", 20_000, "the run to be orphaned");
      expect(stubLaunches().length).toBe(before + 2);
      expect(await columnOf(id)).toBe("ready");
      await until(async () => (await trayTexts(id)).includes("never read twice"), 10_000, "the message in the tray");
      await orchestrator.deleteTask(id);

      // live: the second failure fails the run, message in the tray
      const id2 = await newTask("n3", "never read, live");
      const b2 = stubLaunches().length;
      const run2 = await start(id2);
      await until(async () => stubLaunches().length === b2 + 1, 10_000, "the agent");
      process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
      await until(async () => stubLaunches().length === b2 + 2, 20_000, "the second agent");
      process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
      await until(async () => (await runs.get(run2))?.status === "failed", 20_000, "the run to fail");
      expect(stubLaunches().length).toBe(b2 + 2);
      expect((await eventsOf(id2)).join("\n")).toContain("the agent ended before its turn did");
      await until(async () => (await trayTexts(id2)).includes("never read, live"), 10_000, "the message in the tray");
      await orchestrator.deleteTask(id2);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 120_000);
});

// A core that dies between claiming a message and the host's `cmd` leaves a `sending` row the host never received.
describe.skipIf(WINDOWS_SKIP)("a message claimed and never sent (the core died in between)", () => {
  /** Start a task whose agent has not read its first message yet, then lose the core and claim a second message for the run without sending it. */
  async function claimedNeverSent(name: string): Promise<{ id: string; runId: string; hostId: string; m2: string; release: () => void }> {
    const { claimForRun } = await import("./queued-inputs.ts");
    const hold = path.join(ROOT, `hold-${name}`);
    writeFileSync(hold, "");
    process.env.CLAUDE_STUB_READ_HOLD_FILE = hold;
    let id: string, runId: string, hostId: string;
    try {
      id = await newTask(name, `first message of ${name}`);
      runId = await start(id);
      hostId = await hostIdOf(runId);
      await until(async () => readRecords(DATA, hostId).some((r) => r.k === "cmd" && r.type === "prompt"), 20_000, "the first message at the host");
    } finally {
      delete process.env.CLAUDE_STUB_READ_HOLD_FILE;
    }
    driver.__disposeSdkDriverForTest();
    const m2 = await enqueueMessageForTest(id, `claimed, never sent ${name}`, "turn");
    expect((await claimForRun(id, runId))?.id).toBe(m2);
    return { id, runId, hostId, m2, release: () => rmSync(hold, { force: true }) };
  }

  const turnLogged = (hostId: string) => until(async () => readRecords(DATA, hostId).some((r) => r.k === "turn"), 20_000, "the first turn in the host's log");
  const statuses = async (taskId: string) => (await runs.listForTask(taskId)).map((r) => r.status).sort();
  const timesSent = (msg: string) => stubIn(readStubLog(STUB_LOG)).filter((m) => m.uuid === msg).length;
  const settleTwoRuns = (taskId: string) =>
    until(async () => (await statuses(taskId)).join() === "succeeded,succeeded" && (await columnOf(taskId)) === "review", 25_000, "both runs to succeed").catch(() => undefined);

  test("a follow-up on a live host: the run that had its turn succeeds, and the message then runs once", async () => {
    const t = await claimedNeverSent("ns-live");
    t.release();
    await turnLogged(t.hostId);
    const launches = stubLaunches().length;
    await restartCore();
    await settleTwoRuns(t.id);
    expect(await statuses(t.id)).toEqual(["succeeded", "succeeded"]);
    expect((await messagesOf(t.id)).find((m) => m.id === t.m2)?.state).toBe("delivered");
    expect(timesSent(t.m2)).toBe(1);
    expect(stubLaunches().length).toBe(launches);
    expect(await trayTexts(t.id)).toEqual([]);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("a follow-up whose host was killed after the turn: the run succeeds, and the message runs once on a new host", async () => {
    const t = await claimedNeverSent("ns-dead");
    t.release();
    await turnLogged(t.hostId);
    const hostPid = await hostPidOf(t.hostId);
    process.kill(hostPid, "SIGKILL"); // this test's own host, started above
    await until(async () => !pidAlive(hostPid), 10_000, "the host to die");
    const launches = stubLaunches().length;
    await restartCore();
    await settleTwoRuns(t.id);
    expect(await statuses(t.id)).toEqual(["succeeded", "succeeded"]);
    expect((await messagesOf(t.id)).find((m) => m.id === t.m2)?.state).toBe("delivered");
    expect(timesSent(t.m2)).toBe(1);
    expect(stubLaunches().length).toBe(launches + 1);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("the message that started a run on an idle host is sent to that host by the next core, once", async () => {
    const { startRunForMessage } = await import("./queued-inputs.ts");
    const id = await newTask("ns-first", "first message of ns-first");
    await start(id);
    await waitColumn(id, "review");
    const hostId = driver.__sdkSessionForTest(id)!.hostId;
    driver.__disposeSdkDriverForTest();
    const prompt = "saved with its run, never sent";
    const messageId = await enqueueMessageForTest(id, prompt, "turn");
    const runId = crypto.randomUUID();
    const started = await startRunForMessage(messageId, {
      taskId: id,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId: id, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null, hostId,
        claudeSessionId: (await runs.listForTask(id))[0]!.claudeSessionId, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    const launches = stubLaunches().length;
    await restartCore();
    await settleTwoRuns(id);
    expect(await statuses(id)).toEqual(["succeeded", "succeeded"]);
    expect((await messagesOf(id)).find((m) => m.id === messageId)?.state).toBe("delivered");
    expect(timesSent(messageId)).toBe(1);
    expect(stubLaunches().length).toBe(launches);
    await orchestrator.deleteTask(id);
  }, 90_000);
});
