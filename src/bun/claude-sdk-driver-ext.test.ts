// What the Claude extensions manager asks of the driver (docs/plans/claude-mcp-plugins-parity.md §3.5, §4 T10): the view of the
// live sessions, requests to a host, the hold that keeps an idle session for a sign-in, the requests of MCP servers that no run
// owns, `sessionIdle`, and the launch hold in the launch options. On a real agent host with the Claude stub
// (`claude-sdk-driver-test-util.ts`).

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HostLaunchRefusedError, type LaunchHostOptions } from "./host/launcher.ts";
import type { ClaudeLaunch } from "./host/protocol.ts";
import { LaunchCancelledError } from "./launch-wait.ts";
import { HostRequestLostError } from "./host/client.ts";
import { ExtError, type LaunchHold } from "./claude-ext/types.ts";
import { readStubExtEvents } from "./fixtures/claude/index.ts";
import { rejectionOf } from "./rejection-test-util.ts";
import { snapshotTestEnv } from "./test-data-dir.ts";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";

const {
  ROOT, CONFIG, DATA, pidAlive, readRecords, tasks, runs, orchestrator, driver, promptCardsOf, interactions, newTask, until, waitColumn,
  hostIdOf, start, restartCore, hostPidOf, untilHanging, forceDisconnect, cardOfReq, permissionAsk, idleTask, appendNotification,
  runningRunOf, nextSeq,
} = await setupClaudeSdkSuite(() => import("./db.ts"));

const restoreEnv = snapshotTestEnv(["CLAUDE_STUB_EXT_ELICIT_FILE"]);
afterAll(restoreEnv);

/** Every `sessionIdle`, beside what the orchestrator does with the other hooks. */
const idles: string[] = [];
const ended: string[] = [];
/** Whether the manager is told too (`quietTask`). */
let tellManager = true;
let before: ReturnType<typeof driver.setSdkDriverHooks>;
beforeAll(() => {
  before = driver.setSdkDriverHooks({ openingContinuationRunId: () => null, resendUnread: async () => false, queueMayDrain: () => {}, holdChanged: () => {}, rateLimit: () => {}, sessionIdChanged: () => {} });
  driver.setSdkDriverHooks({
    ...before,
    sessionEnded: (taskId) => void ended.push(taskId),
    sessionIdle: (taskId) => {
      idles.push(taskId);
      if (tellManager) before.sessionIdle?.(taskId);
    },
  });
});
// The next file of this process has the orchestrator's own again.
afterAll(() => void driver.setSdkDriverHooks(before));
const endedOf = (taskId: string): number => ended.filter((t) => t === taskId).length;
const idlesOf = (taskId: string): number => idles.filter((t) => t === taskId).length;
/** The user moves the card to Done: the only column whose idle session ends by itself. */
async function moveToDone(...taskIds: string[]): Promise<void> {
  for (const id of taskIds) {
    await tasks.update(id, { column: "done" });
    driver.noteSdkTaskColumnChanged(id);
  }
}
const viewOf = (taskId: string) => driver.liveSdkSessionsView().find((s) => s.taskId === taskId);

async function refusal(asked: Promise<unknown>): Promise<string> {
  const e = await rejectionOf(asked);
  expect(e).toBeInstanceOf(ExtError);
  return (e as ExtError).code;
}

describe.skipIf(WINDOWS_SKIP)("the live sessions", () => {
  test("the view and sessionIdle through a turn, a lost connection and a restart of the core", async () => {
    const id = await newTask("view", "hang __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const hostId = await hostIdOf(runId);
    expect(viewOf(id)).toMatchObject({ harnessId: "claude-code", hostId, connected: true, turnOpen: true, finishedTurns: 0 });
    expect(idlesOf(id)).toBe(0);
    await orchestrator.deleteTask(id);
    expect(viewOf(id)).toBeUndefined();

    const t = await idleTask("view2");
    await until(async () => idlesOf(t.id) > 0, 10_000, "sessionIdle after the turn");
    const task = (await tasks.get(t.id))!;
    const launched = readRecords(DATA, t.hostId).find((r) => r.k === "launched")!;
    const row = viewOf(t.id)!;
    expect(row).toEqual({ taskId: t.id, harnessId: "claude-code", hostId: t.hostId, cwd: task.workdir, connected: true, turnOpen: false, finishedTurns: 1, startedAt: launched.at });
    expect(idlesOf(t.id)).toBe(1); // once per end of a turn, not once per record

    await forceDisconnect(t.id);
    expect(viewOf(t.id)).toMatchObject({ connected: false, turnOpen: false });
    await until(async () => idlesOf(t.id) === 2, 20_000, "sessionIdle after the reconnect");

    // a new core knows the same from the log, and the account from the run, whatever the task says now
    const { harnesses } = await import("./db.ts");
    const { snapshotHarnessState } = await import("./test-harness-state.ts");
    const restoreHarnesses = snapshotHarnessState();
    harnesses.insert({ id: "claude-second", kind: "claude-code", label: "Second", home: CONFIG });
    await tasks.update(t.id, { agent: "claude-second" });
    try {
      await restartCore();
      await until(async () => idlesOf(t.id) === 3, 20_000, "sessionIdle after the replay");
      expect(viewOf(t.id)).toEqual(row);
      await orchestrator.deleteTask(t.id);
    } finally {
      restoreHarnesses();
    }
  }, 120_000);

  test("a message opens the turn again, and its end is told once more", async () => {
    const t = await idleTask("again");
    await until(async () => idlesOf(t.id) === 1, 10_000, "sessionIdle after the first turn");
    const next = await orchestrator.sendInput(t.runId, "once more");
    expect(next.delivered).toBe(true);
    await until(async () => viewOf(t.id)?.finishedTurns === 2, 20_000, "the second turn");
    await until(async () => idlesOf(t.id) === 2, 10_000, "sessionIdle after the second turn");
    // a replay of both turns says it once, at its end
    await restartCore();
    await until(async () => idlesOf(t.id) > 2 && driver.__sdkSessionForTest(t.id)?.idleSince != null, 20_000, "sessionIdle after the replay");
    expect([idlesOf(t.id), viewOf(t.id)?.finishedTurns]).toEqual([3, 2]);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("sdkExtRequest asks the host; with no session, or one that is gone, the request is lost", async () => {
    const t = await idleTask("ask");
    expect(Array.isArray(await driver.sdkExtRequest(t.id, "status", undefined, { timeoutMs: 15_000 }))).toBe(true);
    expect(await rejectionOf(driver.sdkExtRequest("nobody", "status", undefined, { timeoutMs: 100 }))).toBeInstanceOf(HostRequestLostError);
    await forceDisconnect(t.id);
    expect(await rejectionOf(driver.sdkExtRequest(t.id, "status", undefined, { timeoutMs: 100 }))).toBeInstanceOf(HostRequestLostError);
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("setSdkExtBusy: an open sign-in keeps an idle session", () => {
  const FAR = (): number => Date.now() + 600_000;
  let firstLook: { mockRestore(): void } | null = null;
  afterEach(() => {
    tellManager = true;
    firstLook?.mockRestore();
    firstLook = null;
  });

  test("a release that became due while it was held comes when the hold is cleared, and one that went idle while held is a candidate then", async () => {
    const held = await idleTask("held");
    const free = await idleTask("free");
    const lapsed = await idleTask("lapsed");
    const working = await newTask("working", "say hello");
    driver.setSdkExtBusy(held.id, FAR());
    const lapse = Date.now() + 500;
    driver.setSdkExtBusy(lapsed.id, lapse);
    expect([held.session.isIdle(), held.session.idleSince]).toEqual([false, null]);
    const workingRun = await start(working);
    const workingPid = await hostPidOf(await hostIdOf(workingRun));
    driver.setSdkExtBusy(working, FAR());
    await waitColumn(working, "review"); // its turn ends under the hold
    const pids = await Promise.all([held, free, lapsed].map((t) => hostPidOf(t.hostId)));
    await moveToDone(held.id, free.id, lapsed.id, working);
    await until(async () => !pidAlive(pids[1]!), 30_000, "the session nobody holds to end");
    expect([pidAlive(pids[0]!), pidAlive(workingPid)]).toEqual([true, true]);
    // a hold that ran out by the clock: the next review sees it
    await until(async () => Date.now() > lapse, 5_000, "the hold to run out");
    await driver.reviewIdleSessions();
    await until(async () => !pidAlive(pids[2]!), 30_000, "the session whose hold ran out to end");
    driver.setSdkExtBusy(working, 0);
    await until(async () => !pidAlive(workingPid), 30_000, "the session that went idle under the hold to end");
    expect(pidAlive(pids[0]!)).toBe(true);
    driver.setSdkExtBusy(held.id, 0);
    await until(async () => !pidAlive(pids[0]!), 30_000, "the held session to end");
    for (const id of [held.id, free.id, lapsed.id, working]) await orchestrator.deleteTask(id);
  }, 150_000);

  test("a request of the manager under way, or a change that uses the session, keeps it; each lets go however it ends", async () => {
    const t = await idleTask("extuse");
    const free = await idleTask("extfree");
    const [pid, freePid] = await Promise.all([hostPidOf(t.hostId), hostPidOf(free.hostId)]);
    expect(t.session.isIdle()).toBe(true);
    const release = driver.useSdkSessionForExt(t.id);
    expect(t.session.isIdle()).toBe(false);
    // A request whose answer the test holds, and that is lost in the end.
    const client = t.session.client as unknown as { request: (...a: unknown[]) => Promise<unknown> };
    const { promise, reject } = Promise.withResolvers<unknown>();
    client.request = () => promise;
    const asked = driver.sdkExtRequest(t.id, "status", undefined, { timeoutMs: 15_000 });
    try {
      await moveToDone(t.id, free.id);
      await until(async () => !pidAlive(freePid), 30_000, "the session nobody uses to end");
      expect(pidAlive(pid)).toBe(true);
      release();
      release(); // a second call changes nothing
      await driver.reviewIdleSessions();
      expect([pidAlive(pid), t.session.isIdle()]).toEqual([true, false]);
      reject(new HostRequestLostError());
      expect(await rejectionOf(asked)).toBeInstanceOf(HostRequestLostError);
      await until(async () => !pidAlive(pid), 30_000, "the session to end once nothing uses it");
    } finally {
      delete (client as { request?: unknown }).request;
    }
    expect(driver.useSdkSessionForExt("nobody")).toBeInstanceOf(Function);
    for (const id of [t.id, free.id]) await orchestrator.deleteTask(id);
  }, 90_000);

  test("an idle session asked again before its host answered is asked once; after the answer the next ask is a new one", async () => {
    const t = await idleTask("askedonce");
    await until(async () => t.session.isIdle() && t.session.client.connected, 10_000, "the session to be idle");
    const client = t.session.client as unknown as { send: (cmd: { id: string; type: string; ifIdle?: boolean }) => Promise<void> };
    const asks: string[] = [];
    const answered = Promise.withResolvers<void>();
    client.send = (cmd) => {
      expect([cmd.type, cmd.ifIdle]).toEqual(["stop", true]);
      asks.push(cmd.id);
      return answered.promise;
    };
    try {
      const both = Promise.all([t.session.releaseIfIdle(), t.session.releaseIfIdle()]);
      expect(asks).toHaveLength(1);
      // Taken, and ignored, as a host that was busy for a moment does.
      answered.resolve();
      await both;
      await t.session.releaseIfIdle();
      expect([asks.length, new Set(asks).size]).toEqual([2, 2]);
    } finally {
      delete (client as { send?: unknown }).send;
    }
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  /**
   * An idle task whose session the manager never reads by itself, neither when it is idle nor some seconds after the launch: the end
   * of any read has the idle sessions reviewed, and would hide that nothing else did.
   */
  async function quietTask(name: string): Promise<Awaited<ReturnType<typeof idleTask>>> {
    tellManager = false;
    const { getClaudeExt } = await import("./claude-ext/index.ts");
    firstLook = spyOn(getClaudeExt().notices, "sessionLaunched").mockImplementation(() => {});
    const t = await idleTask(name);
    await until(async () => t.session.isIdle() && t.session.client.connected, 10_000, "the session to be idle");
    return t;
  }

  /**
   * An idle session of a task in Done whose first ask to end is on its way: `refuse` is the host saying it took it, having ignored
   * it. Every later ask goes to the real host. Nothing here calls for a review: that is what has to come by itself.
   */
  async function withCrossedRelease(name: string, work: (t: Awaited<ReturnType<typeof idleTask>>, refuse: () => Promise<void>) => Promise<void>): Promise<void> {
    const t = await quietTask(name);
    const pid = await hostPidOf(t.hostId);
    const client = t.session.client as unknown as { send: (cmd: { type: string; ifIdle?: boolean }) => Promise<void> };
    const toHost = client.send.bind(client);
    const taken = Promise.withResolvers<void>();
    let asks = 0;
    client.send = (cmd) => {
      if (cmd.type !== "stop" || cmd.ifIdle !== true) return toHost(cmd);
      return (asks += 1) === 1 ? taken.promise : toHost(cmd);
    };
    try {
      await moveToDone(t.id);
      await until(async () => asks === 1, 10_000, "the first ask to end");
      await work(t, async () => {
        expect([asks, pidAlive(pid)]).toEqual([1, true]);
        taken.resolve();
        await Bun.sleep(0); // the ask is over for the session
      });
      // What ended it has to be another ask: the first never reached the host.
      await until(async () => !pidAlive(pid), 15_000, "the session to end once nothing uses it");
      expect(asks).toBeGreaterThan(1);
    } finally {
      delete (client as { send?: unknown }).send;
      await orchestrator.deleteTask(t.id);
    }
  }
  /** A request of the manager whose answer the test gives. */
  function heldRequest(t: Awaited<ReturnType<typeof idleTask>>): { finish: () => Promise<void>; lose: () => Promise<void> } {
    const client = t.session.client as unknown as { request?: unknown };
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    client.request = () => promise;
    const asked = driver.sdkExtRequest(t.id, "status", undefined, { timeoutMs: 15_000 });
    delete client.request;
    return {
      finish: async () => (resolve([]), void (await asked)),
      lose: async () => (reject(new HostRequestLostError()), void (await rejectionOf(asked))),
    };
  }

  test("R4-X1: a session whose host refused to end for a request of the manager ends after that request", async () => {
    await withCrossedRelease("crossrequest", async (t, refuse) => {
      const request = heldRequest(t);
      await refuse();
      await request.finish();
    });
  }, 60_000);

  test("R4-X1: a session whose host refused to end during a change of the manager ends after that change", async () => {
    await withCrossedRelease("crossuse", async (t, refuse) => {
      const release = driver.useSdkSessionForExt(t.id);
      await refuse();
      release();
    });
  }, 60_000);

  test("R4-X1: the request or change is over before the refusal is known: the session is asked again", async () => {
    await withCrossedRelease("crosslate", async (t, refuse) => {
      driver.useSdkSessionForExt(t.id)();
      await heldRequest(t).finish();
      await refuse();
    });
  }, 60_000);

  test("R4-X1: a request that ended with the connection: the session is asked to end once the host is back", async () => {
    const t = await quietTask("crosslost");
    const pid = await hostPidOf(t.hostId);
    const client = t.session.client as unknown as { attemptOnce: () => Promise<unknown> };
    const connect = client.attemptOnce.bind(client);
    const back = Promise.withResolvers<void>();
    client.attemptOnce = () => back.promise.then(connect);
    const request = heldRequest(t);
    await moveToDone(t.id);
    await forceDisconnect(t.id);
    await request.lose();
    await driver.reviewIdleSessions();
    expect([t.session.isIdle(), t.session.client.connected, pidAlive(pid)]).toEqual([true, false, true]);
    back.resolve();
    await until(async () => !pidAlive(pid), 30_000, "the session to end after the reconnect");
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("a quit that keeps the tasks ends a held idle session of a task in Done too, and no other", async () => {
    const t = await idleTask("quit");
    const review = await idleTask("quitreview");
    const [pid, reviewPid] = await Promise.all([hostPidOf(t.hostId), hostPidOf(review.hostId)]);
    for (const id of [t.id, review.id]) driver.setSdkExtBusy(id, FAR());
    await moveToDone(t.id);
    await driver.reviewIdleSessions();
    expect([endedOf(t.id), pidAlive(pid)]).toEqual([0, true]);
    expect(await driver.releaseIdleSessionsOnQuit()).toBe(1);
    await until(async () => !pidAlive(pid), 30_000, "the host to end");
    await until(async () => endedOf(t.id) === 1, 10_000, "sessionEnded");
    expect([endedOf(review.id), pidAlive(reviewPid)]).toEqual([0, true]);
    for (const id of [t.id, review.id]) await orchestrator.deleteTask(id);
  }, 60_000);

  test("a hold never ends a turn, when it is set and when it is cleared", async () => {
    const id = await newTask("busyturn", "hang __stub_hang__");
    const pid = await hostPidOf(await hostIdOf(await start(id)));
    await untilHanging(id);
    const free = await idleTask("control");
    const freePid = await hostPidOf(free.hostId);
    await moveToDone(id, free.id); // Done is not what keeps the working one
    driver.setSdkExtBusy(id, FAR());
    driver.setSdkExtBusy(id, 0);
    await until(async () => !pidAlive(freePid), 30_000, "the idle session to end");
    expect(pidAlive(pid)).toBe(true);
    expect(readRecords(DATA, await hostIdOf((await runningRunOf(id))!)).some((r) => r.k === "cmd" && r.type === "stop")).toBe(false);
    await orchestrator.deleteTask(id);
    await orchestrator.deleteTask(free.id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("requests of MCP servers with no run to own a card", () => {
  async function elicit(file: string, ask: Record<string, unknown>): Promise<void> {
    writeFileSync(`${file}.tmp`, JSON.stringify(ask));
    renameSync(`${file}.tmp`, file);
  }

  test("a form that comes between two turns is parked, told, kept through a restart, and answered to Claude", async () => {
    const file = path.join(ROOT, "elicit.json");
    process.env.CLAUDE_STUB_EXT_ELICIT_FILE = file;
    const t = await idleTask("elicit").finally(() => delete process.env.CLAUDE_STUB_EXT_ELICIT_FILE);
    await until(async () => idlesOf(t.id) === 1, 10_000, "sessionIdle after the turn");
    expect(driver.parkedAsksOf(t.id)).toEqual([]);
    const schema = { type: "object", properties: { project: { type: "string" } } };
    await elicit(file, { mcp_server_name: "api", message: "Which project?", mode: "form", requested_schema: schema });
    await until(async () => driver.parkedAsksOf(t.id).length === 1, 20_000, "the parked request");
    const [ask] = driver.parkedAsksOf(t.id);
    expect(ask).toEqual({ id: expect.any(String), server: "api", message: "Which project?", requestedSchema: schema });
    expect(promptCardsOf(t.id)).toEqual([]);
    expect(interactions.activeAskQuestionsForTask(t.id)).toEqual([]);
    expect(idlesOf(t.id)).toBe(2); // the overview that shows it is read again
    expect(t.session.isIdle()).toBe(false); // the user is asked something: the session is not released
    await restartCore();
    await until(async () => driver.parkedAsksOf(t.id).length === 1, 20_000, "the request again after the restart");
    expect(driver.parkedAsksOf(t.id)).toEqual([ask!]);

    for (const bad of [null, "accept", { action: "maybe" }, { action: "accept", content: "x" }]) expect(await refusal(driver.answerParkedAsk(t.id, ask!.id, bad))).toBe("invalid");
    expect(await refusal(driver.answerParkedAsk(t.id, "other", { action: "accept" }))).toBe("not-found");
    expect(await refusal(driver.answerParkedAsk("nobody", ask!.id, { action: "accept" }))).toBe("not-found");
    const told = idlesOf(t.id);
    await driver.answerParkedAsk(t.id, ask!.id, { action: "accept", content: { project: "one" } });
    await until(async () => driver.parkedAsksOf(t.id).length === 0, 10_000, "the request to go");
    await until(async () => idlesOf(t.id) > told, 10_000, "sessionIdle when it went");
    await until(async () => readStubExtEvents(CONFIG).some((e) => e.event === "elicitation-answer"), 10_000, "Claude to get the answer");
    expect(readStubExtEvents(CONFIG).find((e) => e.event === "elicitation-answer")).toMatchObject({ server: "api", answer: { action: "accept", content: { project: "one" } } });
    // Being told, the manager reads the session, which counts as busy for that long.
    await until(async () => driver.__sdkSessionForTest(t.id)!.isIdle(), 10_000, "the session to be idle again");
    expect(await refusal(driver.answerParkedAsk(t.id, ask!.id, { action: "accept" }))).toBe("not-found");
    await orchestrator.deleteTask(t.id);
  }, 120_000);

  test("one that gets its card while a turn is open leaves the manager's list, is told, and is not listed again by a reconnect", async () => {
    const t = await idleTask("carded");
    await until(async () => idlesOf(t.id) === 1, 10_000, "sessionIdle after the turn");
    const link = { seq: nextSeq(), at: Date.now(), k: "ask", req: "link2", kind: "elicitation", payload: { serverName: "acme", mode: "url", message: "Sign in", url: "https://acme.example.invalid/auth" } };
    await t.session.__injectRecordForTest(link as never);
    expect(driver.parkedAsksOf(t.id)).toHaveLength(1);
    await until(async () => idlesOf(t.id) === 2, 10_000, "sessionIdle when it was parked");
    const sent = await orchestrator.sendInput(t.runId, "hang __stub_hang__");
    expect(sent.delivered).toBe(true);
    await until(async () => interactions.findTmuxPromptById(cardOfReq(t.hostId, "link2")) !== null, 20_000, "the card");
    expect(driver.parkedAsksOf(t.id)).toEqual([]);
    // The turn is open: the manager is told all the same, so it stops showing the request as waiting there.
    await until(async () => idlesOf(t.id) === 3, 10_000, "sessionIdle when it got its card");
    expect(viewOf(t.id)?.turnOpen).toBe(true);
    // A record of the host's log brought back by a replay: a request that has its card stays on the card.
    const s = t.session as unknown as { replayFinished: boolean; replayUntil: number | null; parkedAsks: Map<string, unknown>; handle(r: unknown): Promise<void> };
    const until0 = s.replayUntil;
    // Read as a replay's record, and the replay not ended by it: what the request's place is then is what the list shows after.
    [s.replayFinished, s.replayUntil] = [false, null];
    try {
      await s.handle({ ...link, seq: nextSeq() });
    } finally {
      [s.replayFinished, s.replayUntil] = [true, until0];
    }
    expect([driver.parkedAsksOf(t.id), s.parkedAsks.size]).toEqual([[], 0]);
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("a sign-in page carries its address; a permission is not listed; one that got a card meanwhile can still be answered", async () => {
    const t = await idleTask("parked");
    await t.session.__injectRecordForTest(permissionAsk("perm"));
    const link = { seq: nextSeq(), at: Date.now(), k: "ask", req: "link", kind: "elicitation", payload: { serverName: "acme", mode: "url", message: "Sign in", url: "https://acme.example.invalid/auth" } };
    await t.session.__injectRecordForTest(link as never);
    expect(driver.parkedAsksOf(t.id)).toEqual([{ id: "link", server: "acme", message: "Sign in", url: "https://acme.example.invalid/auth" }]);
    expect(await refusal(driver.answerParkedAsk(t.id, "perm", { action: "accept" }))).toBe("not-found");
    appendNotification(t.session, "parked-task");
    await until(async () => interactions.findTmuxPromptById(cardOfReq(t.hostId, "link")) !== null, 20_000, "the card");
    expect(driver.parkedAsksOf(t.id)).toEqual([]);
    await driver.answerParkedAsk(t.id, "link", { action: "decline", content: { not: "sent" } });
    await until(async () => readRecords(DATA, t.hostId).some((r) => r.k === "cmd" && r.type === "answer"), 10_000, "the answer at the host");
    await forceDisconnect(t.id);
    expect(await refusal(driver.answerParkedAsk(t.id, "link", { action: "decline" }))).toBe("ext-no-session");
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("the launch hold", () => {
  /** What the launcher does with the Claude options, as its last step. */
  const claudeOf = async ({ claude }: LaunchHostOptions): Promise<ClaudeLaunch> => (typeof claude === "function" ? await claude() : claude!);
  const launchWith = async (hold: LaunchHold | undefined): Promise<ClaudeLaunch> => {
    let claude: ClaudeLaunch | null = null;
    const args = { taskId: "t-hold", runId: "r-hold", messageId: "m", prompt: "p", cwd: ROOT, claudeBin: "/bin/true", env: {}, envConfigDir: null, readConfigDir: CONFIG, session: { id: crypto.randomUUID(), resume: false }, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {}, ...(hold ? { extHold: async () => hold } : {}) };
    await driver.launchHostParked(args as never, (async (o: LaunchHostOptions) => {
      claude = await claudeOf(o);
      return { id: "h", outcome: "launched" };
    }) as never);
    return claude!;
  };

  test("the spawn arguments carry it into the launch options: what is held, and strict", async () => {
    const held = await launchWith({ settings: { disabledMcpjsonServers: ["acme"], deniedMcpServers: [{ serverName: "claude.ai Acme" }] }, strict: false, pending: [] });
    expect(held.settings).toMatchObject({ disabledMcpjsonServers: ["acme"], deniedMcpServers: [{ serverName: "claude.ai Acme" }] });
    expect(held.extraArgs ?? {}).not.toHaveProperty("strict-mcp-config");
    const strict = await launchWith({ settings: {}, strict: true, pending: [], reason: "error" });
    expect(strict.extraArgs).toHaveProperty("strict-mcp-config", null);
    const none = await launchWith(undefined);
    expect(none.settings).not.toHaveProperty("disabledMcpjsonServers");
    expect(none.extraArgs ?? {}).not.toHaveProperty("strict-mcp-config");
  });

  test("it is asked by the launcher's last step and not by a refused try, the transcript's end is taken after it, and a Stop during it starts nothing", async () => {
    const { jsonlPathFor } = await import("./claude-session-path.ts");
    const session = { id: crypto.randomUUID(), resume: true };
    const transcript = jsonlPathFor(ROOT, session.id, CONFIG);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(transcript, `${JSON.stringify({ type: "user", uuid: "old" })}\n`);
    const base = { taskId: "t-tries", runId: "r-tries", messageId: "m", prompt: "p", cwd: ROOT, claudeBin: "/bin/true", env: {}, envConfigDir: null, readConfigDir: CONFIG, session, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {} };
    let tries = 0;
    let asked = 0;
    const started: ClaudeLaunch[] = [];
    const launch = (async (o: LaunchHostOptions) => {
      tries += 1;
      expect(asked).toBe(0);
      if (tries < 3) throw new HostLaunchRefusedError("host-alive", "h-old");
      started.push(await claudeOf(o));
      return { id: "h", outcome: "launched" };
    }) as never;
    const extHold = async (): Promise<LaunchHold> => {
      asked += 1;
      // The last line of the agent that was in the way.
      appendFileSync(transcript, `${JSON.stringify({ type: "assistant", uuid: "late" })}\n`);
      return { settings: { disabledMcpjsonServers: ["acme"] }, strict: false, pending: [] };
    };
    const { parkAt } = await driver.launchHostParked({ ...base, extHold } as never, launch, { sleep: async () => {} });
    expect([tries, asked]).toEqual([3, 1]);
    expect(parkAt).toBe(statSync(transcript).size);
    expect(started).toMatchObject([{ settings: { disabledMcpjsonServers: ["acme"] }, transcriptStart: parkAt }]);

    let stopped = false;
    const stopping = async (): Promise<LaunchHold> => {
      stopped = true;
      return { settings: {}, strict: false, pending: [] };
    };
    asked = 0;
    expect(await rejectionOf(driver.launchHostParked({ ...base, extHold: stopping, launchCancelled: () => stopped } as never, launch))).toBeInstanceOf(LaunchCancelledError);
    expect(started).toHaveLength(1);
  });
});
