// The Claude driver on a real agent host (`claude-sdk-driver-test-util.ts`): what holds a card: background tasks,
// their release and stop, trust before a launch, live settings (T42).
// The other parts: claude-sdk-driver.test.ts, claude-sdk-driver-hosts.test.ts, claude-sdk-driver-boot.test.ts.

const WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";
import { CONTINUATION_STATUS_TEXT } from "../shared/types.ts";
import { rejectionMessage, rejectionOf } from "./rejection-test-util.ts";

const {
  ROOT, STUB_LOG, CONFIG, DATA, readStubLog, pidAlive, tasks, runs, claudeLimitsForTest, orchestrator, driver,
  interactions, registry, workdir, newTask, columnOf, until, waitColumn, eventsOf, stubLaunches, hostIdOf, start,
  restartCore, trayTexts, messagesOf, hostFilesOf, hostPidOf, untilHanging, nextSeq, authedFetch, watchRunStatus,
  backgroundOf, idleTask,
} = await setupClaudeSdkSuite(() => import("./db.ts"));
const { db } = await import("./db.ts");

// ---------------------------------------------------------------------------------------------------------------------
// T42: what T33 found. Each test names the finding it pins; each was shown red against a broken copy of the code.
// ---------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("T42: the background hold follows the host's task list (F-D) and Stop stops the host (F-A, F-E)", () => {
  test("F-D: a turn that ended with a command running stays in Running, says nothing is done, and one 'succeeded' follows the end of the command", async () => {
    const id = await newTask("hold", "start a job __stub_bg_6000__");
    const watch = watchRunStatus(id);
    const columnMoves: string[] = [];
    const stopColumns = orchestrator.subscribeGlobal((e) => {
      if (e.kind === "column" && e.taskId === id) columnMoves.push(e.column);
    });
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running"); // held: the host still has a task
    const bg = await backgroundOf(id);
    expect(bg.tasks.filter((t) => !t.ambient).length).toBeGreaterThan(0);
    // the turn's own notification is the silent one, and nothing said done yet
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held")).toEqual([]);
    expect(watch.seen.some((s) => s.status === "succeeded" && s.reason === "held")).toBe(true);
    // the command ends, a continuation turn answers, the card goes to Review
    await until(async () => (await columnOf(id)) === "review" && !(await runs.listForTask(id)).some((r) => r.status === "running"), 30_000, "the card to be released");
    const done = watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held");
    expect(done.length).toBe(1); // exactly one per task completion
    // the card went to Review once: the end of the command did not release it just before Claude's own answer to it ran
    expect(columnMoves.filter((c) => c === "review")).toEqual(["review"]);
    expect(columnMoves.slice(columnMoves.indexOf("review") + 1)).toEqual([]);
    stopColumns();
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("F-E: stopping the one command through the route ends it, the turn goes on, the card is released with one 'succeeded'", async () => {
    const id = await newTask("stoptask", "start a long job __stub_bg_120000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    const bgId = (await backgroundOf(id)).tasks.find((t) => !t.ambient)!.id;
    expect((await authedFetch("POST", `/tasks/${id}/background-tasks/nope/stop`)).status).toBe(404);
    expect((await authedFetch("POST", `/tasks/no-such-task/background-tasks/${bgId}/stop`)).status).toBe(404);
    const res = await authedFetch("POST", `/tasks/${id}/background-tasks/${encodeURIComponent(bgId)}/stop`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
    // the host did not stop: only the command did (no clock, no second run)
    await until(async () => (await columnOf(id)) === "review", 20_000, "the card to be released after the command was stopped");
    expect((await runs.listForTask(id)).length).toBe(1);
    expect((await backgroundOf(id)).tasks.filter((t) => !t.ambient)).toEqual([]);
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held").length).toBe(1);
    // stopping the same one again is a clear refusal, not a second command
    expect((await authedFetch("POST", `/tasks/${id}/background-tasks/${encodeURIComponent(bgId)}/stop`)).status).toBe(404);
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("F-A: Stop on a held task stops the host and its agent (T33: k13b left both running)", async () => {
    const id = await newTask("stopheld", "start a long job __stub_bg_300000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    const agentPid = stubLaunches().at(-1)!.pid;
    expect(pidAlive(hostPid)).toBe(true);
    expect(pidAlive(agentPid)).toBe(true);
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => hostFilesOf(hostId).length === 0, 20_000, "the host's files to be deleted");
    await until(async () => !pidAlive(hostPid) && !pidAlive(agentPid), 20_000, "the host and the agent to be gone");
    expect(await columnOf(id)).not.toBe("running");
    expect((await authedFetch("GET", `/tasks/${id}/background-tasks`)).status).toBe(409); // no host serves the task now
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("F-D: no clock of the transcript watcher ends a row of a task on a host (the 10-, 30- and 60-minute guesses are off)", async () => {
    const id = await newTask("noclock", "start a job __stub_bg_60000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    const { setSdkOwnedTaskPredicate } = await import("./claude-subagents.ts");
    // the predicate the orchestrator injected says this task is the host's
    const probe = setSdkOwnedTaskPredicate(null);
    try {
      expect(probe?.(id)).toBe(true);
      expect(probe?.("some-other-task")).toBe(false);
    } finally {
      setSdkOwnedTaskPredicate(probe);
    }
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: no phantom continuation run (F-B) and one save per message", () => {
  test("F-B: a follow-up that reopens a task opens exactly one more run, and a restart of the core over an idle host opens none", async () => {
    const id = await newTask("phantom", "first turn");
    const runId = await start(id);
    await waitColumn(id, "review");
    const sent = await orchestrator.sendInput(runId, "second turn");
    expect(sent.delivered).toBe(true);
    await waitColumn(id, "review");
    expect((await runs.listForTask(id)).length).toBe(2);
    await Bun.sleep(1500); // a phantom run opens when the tailer meets our own queue-operation line
    expect((await runs.listForTask(id)).length).toBe(2);
    await restartCore();
    await Bun.sleep(1500);
    expect((await runs.listForTask(id)).length).toBe(2);
    expect(await columnOf(id)).toBe("review");
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("a restart opens no run for a line of a finished turn that shows nothing (an empty thinking block): the task stays in Review", async () => {
    const { id, session } = await idleTask("emptythinking");
    // What Claude writes when it thought and the API sent only the signature. The core that read it live had nothing to save.
    const lines = readFileSync(session.tailer.jsonlPath, "utf8").split("\n");
    const at = lines.findIndex((l) => l !== "" && (JSON.parse(l) as { type: string }).type === "user");
    const user = JSON.parse(lines[at]!) as Record<string, unknown>;
    const silent = { ...user, type: "assistant", uuid: crypto.randomUUID(), parentUuid: user.uuid, message: { id: "msg_thinking", type: "message", role: "assistant", content: [{ type: "thinking", thinking: "", signature: "c2ln" }], stop_reason: null } };
    lines.splice(at + 1, 0, JSON.stringify(silent));
    writeFileSync(session.tailer.jsonlPath, lines.join("\n"));
    for (let i = 0; i < 2; i += 1) {
      await restartCore();
      await Bun.sleep(1500); // the transcript is read again once the log's replay is over
      expect((await runs.listForTask(id)).map((r) => r.status)).toEqual(["succeeded"]);
      expect(await columnOf(id)).toBe("review");
    }
    await orchestrator.deleteTask(id);
  }, 90_000);

  // What an earlier version left behind: `openedAt` is the time of the old line plus a second, which a short last turn can be over by.
  for (const [host, openedAfterTurn] of [["alive", true], ["alive", false], ["killed", true], ["killed", false]] as const) {
    test(`a continuation run left running for a turn that was over ends at the next start (host ${host}, dated ${openedAfterTurn ? "after" : "before"} the end of the turn)`, async () => {
      const { id, runId, hostId } = await idleTask(`stuck${host}`);
      const stuck = crypto.randomUUID();
      db.query("INSERT INTO runs (id, task_id, agent, status, started_at, host_id, claude_session_id, origin) SELECT ?1, task_id, agent, 'running', CASE WHEN ?3 THEN ended_at + 500 ELSE started_at + 1 END, host_id, claude_session_id, 'continuation' FROM runs WHERE id = ?2").run(stuck, runId, openedAfterTurn ? 1 : 0);
      await runs.appendEvent(stuck, "status", CONTINUATION_STATUS_TEXT[openedAfterTurn ? "assistant" : "notification"]);
      db.query("UPDATE tasks SET \"column\" = 'running', run_id = ?1 WHERE id = ?2").run(stuck, id);
      if (host === "killed") {
        process.kill(await hostPidOf(hostId), "SIGKILL");
        process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
      }
      await restartCore();
      await waitColumn(id, "review");
      expect((await runs.get(stuck))?.status).toBe("succeeded");
      await orchestrator.deleteTask(id);
    }, 90_000);
  }

  test("one save per message: the echo and the transcript's own line are one row, for the first prompt and for a follow-up", async () => {
    const id = await newTask("once", "only once please");
    const runId = await start(id);
    await waitColumn(id, "review");
    const sent = await orchestrator.sendInput(runId, "and a follow-up once");
    expect(sent.delivered).toBe(true);
    await waitColumn(id, "review");
    await Bun.sleep(500);
    const users = await eventsOf(id, "user");
    expect(users.filter((u) => u.includes("only once please")).length).toBe(1);
    expect(users.filter((u) => u.includes("and a follow-up once")).length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: simultaneous starts (F-C)", () => {
  test("eight tasks started at once all launch a host; none fails with 'host not verified dead'", async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, (_, i) => newTask(`sim${i}`, `simultaneous ${i}`)));
    const results = await Promise.all(ids.map((id) => orchestrator.startTask(id)));
    for (const r of results) expect("error" in r ? r.error : "").toBe("");
    for (const id of ids) await waitColumn(id, "review", 60_000);
    for (const id of ids) {
      expect((await eventsOf(id, "status")).some((e) => e.includes("not verified") || e.startsWith("failed to start agent"))).toBe(false);
      await orchestrator.deleteTask(id);
    }
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: live settings, sign-in, K10b", () => {
  test("a mode, model and effort change on a task with a live host is sent to the host, not typed into a terminal", async () => {
    const id = await newTask("live", "start a job __stub_bg_20000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    const before = (await tasks.get(id))!;
    const after = { ...before, mode: "plan", model: "sonnet-4.6", effort: "high" } as typeof before;
    await orchestrator.reconcileTaskSession(id, before, after);
    const wanted = ["set_permission_mode", "set_model", "apply_flag_settings"];
    await until(async () => {
      const lines = readStubLog(STUB_LOG).filter((e) => e.dir === "in").map((e) => JSON.stringify(e));
      return wanted.some((w) => lines.some((l) => l.includes(w)));
    }, 15_000, "the host to pass the change on");
    const lines = readStubLog(STUB_LOG).filter((e) => e.dir === "in").map((e) => JSON.stringify(e)).join("\n");
    expect(lines).toContain("set_permission_mode");
    expect(lines).toContain("set_model");
    expect((await eventsOf(id, "status")).some((s) => s.includes("applied to the running session"))).toBe(true);
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("K10b: a run whose host stopped while Agetor was closed says so", async () => {
    const id = await newTask("k10b", "hang for k10b __stub_hang__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
    const hostId = await hostIdOf(runId);
    driver.__disposeSdkDriverForTest();
    process.kill(await hostPidOf(hostId), "SIGKILL");
    process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
    await until(async () => (await registry.hostLiveness(DATA, hostId)).kind === "dead", 10_000, "the host to be dead");
    await restartCore();
    await until(async () => (await runs.get(runId))?.status !== "running", 20_000, "the run to be settled");
    expect((await eventsOf(id, "status")).join("\n")).toContain("the agent host stopped while Agetor was closed");
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: Claude's trust is asked before anything launches", () => {
  test("a folder Claude was never trusted in: a card waits, nothing launches, 'Trust' lets the run through", async () => {
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "untrusted-")));
    const created = await orchestrator.createTask({ title: "trust", prompt: "trusted now", agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    const before = stubLaunches().length;
    const runId = await start(id);
    const { trustCardId } = await import("./claude-cards.ts");
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
    await Bun.sleep(500);
    expect(stubLaunches().length).toBe(before); // nothing launched while the card is open
    const card = interactions.findTmuxPromptById(trustCardId(runId))!;
    const trustKey = card.choices.find((c) => /^yes|trust/i.test(c.label) && !/don'?t|no/i.test(c.label))!.key;
    const res = await orchestrator.answerTrustCard(card.id, { key: trustKey });
    expect(res).toEqual({ ok: true });
    await waitColumn(id, "review");
    expect(stubLaunches().length).toBe(before + 1);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("'Don't trust' ends the run with the card Ready and nothing launched; Stop while the card is open withdraws it", async () => {
    const dir = realpathSync(mkdtempSync(path.join(ROOT, "untrusted-")));
    const created = await orchestrator.createTask({ title: "dont", prompt: "never", agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    const before = stubLaunches().length;
    const runId = await start(id);
    const { trustCardId } = await import("./claude-cards.ts");
    await until(async () => interactions.findTmuxPromptById(trustCardId(runId)) !== null, 15_000, "the trust card");
    expect(await orchestrator.answerTrustCard(trustCardId(runId), { reject: true })).toEqual({ ok: true });
    await until(async () => (await runs.get(runId))?.status === "cancelled", 15_000, "the run to end");
    expect(await columnOf(id)).toBe("ready");
    expect(stubLaunches().length).toBe(before);
    // the prompt that was to start the run was never read: it is not left `sending` for a run that is over. It is the task's own
    // prompt (the next Run sends it again), so it is not put in the tray as a second copy of it (review N9).
    expect((await messagesOf(id)).filter((m) => m.state === "sending" || m.state === "queued")).toEqual([]);
    expect(await trayTexts(id)).not.toContain("never");
    // a second run: Stop withdraws the open card
    const run2 = await start(id);
    await until(async () => interactions.findTmuxPromptById(trustCardId(run2)) !== null, 15_000, "the second trust card");
    expect(await orchestrator.cancelRun(run2)).toBe(true);
    await until(async () => interactions.findTmuxPromptById(trustCardId(run2)) === null, 15_000, "the card to be withdrawn");
    expect(stubLaunches().length).toBe(before);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("the launch needs a grant the trust module minted: none, or a forged one, is refused before any host is started", async () => {
    const dir = workdir("forge");
    const before = stubLaunches().length;
    const hosts = (await registry.listHosts(DATA)).length;
    const base = { taskId: "t-forged", runId: "r-forged", cwd: dir } as never;
    expect(await rejectionMessage(driver.spawnClaudeSdk({ ...(base as object), trustGrant: undefined } as never))).toMatch(/trust/);
    expect(await rejectionMessage(driver.spawnClaudeSdk({ ...(base as object), trustGrant: { forged: true } } as never))).toMatch(/trust/);
    expect(stubLaunches().length).toBe(before);
    expect((await registry.listHosts(DATA)).length).toBe(hosts);
  });
});

describe.skipIf(WINDOWS_SKIP)("T42: the host's rate_limit_event moves the usage meter", () => {
  test("a warning before a turn lands in the harness's meters, with the source sdk", async () => {
    const { harnessUsage, harnesses } = await import("./db-async.ts");
    const id = await newTask("meter", "warn me __stub_ratewarn__");
    const harness = await harnesses.getByIdOrKind("claude-code");
    expect(harness).not.toBeNull();
    await start(id);
    await waitColumn(id, "review");
    const quota = await harnessUsage.get(harness!.id);
    expect(quota?.source).toBe("sdk");
    expect(quota?.meters.some((m) => m.usedPercent === 90)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: what holds a task is the host's list, not the transcript", () => {
  test("ambient tasks never hold, a real task does, a scheduled wake-up does, and an ended session holds nothing", async () => {
    const id = await newTask("lists", "hang for the lists __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const session = driver.__sdkSessionForTest(id)!;
    const inject = (ev: object) => session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev } as never);
    const holds = () => driver.sdkHoldOf(id)?.holding;
    expect(holds()).toBe(false);
    await inject({ ev: "tasks", tasks: [{ taskId: "amb-1", taskType: "monitor", description: "Claude's own", ambient: true }] });
    expect(holds()).toBe(false); // ambient: not activity
    await inject({ ev: "tasks", tasks: [{ taskId: "amb-1", taskType: "monitor", description: "own", ambient: true }, { taskId: "bash-1", taskType: "local_bash", description: "npm test" }] });
    expect(holds()).toBe(true);
    expect(driver.sdkHoldOf(id)?.count).toBe(1);
    expect(driver.sdkBackgroundTasks(id)?.tasks.map((t) => t.taskId)).toEqual(["amb-1", "bash-1"]);
    await inject({ ev: "tasks", tasks: [] });
    expect(holds()).toBe(false);
    await inject({ ev: "wakeups", count: 1, crons: ["*/5 * * * *"] });
    expect(holds()).toBe(true); // a pending wake-up is work to come
    await inject({ ev: "wakeups", count: 0, crons: [] });
    expect(holds()).toBe(false);
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => (await runs.get(runId))?.status === "cancelled", 20_000, "the run to be cancelled");
    expect(driver.sdkHoldOf(id)?.holding ?? false).toBe(false);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: /clear, a transcript file that appears late, a held task across a restart", () => {
  test("/clear moves the session to a new file that shows up late: the next reply is followed there, with no time limit on the wait", async () => {
    process.env.CLAUDE_STUB_NEWFILE_DELAY_MS = "2500";
    try {
      const id = await newTask("clear", "before the clear");
      const runId = await start(id);
      await waitColumn(id, "review");
      const sent = await orchestrator.sendInput(runId, "/clear");
      expect(sent.delivered).toBe(true);
      await waitColumn(id, "review");
      const next = await orchestrator.sendInput(runId, "after the clear");
      expect(next.delivered).toBe(true);
      await until(async () => (await eventsOf(id)).join("\n").includes("stub reply: after the clear"), 30_000, "the reply in the new file");
      await waitColumn(id, "review");
      await orchestrator.deleteTask(id);
    } finally {
      delete process.env.CLAUDE_STUB_NEWFILE_DELAY_MS;
    }
  }, 120_000);

  // T80a finding 3: a line saved before /clear carries its plain uuid; every line of a later file is tagged `<uuid>@<session>`.
  // A restart over a RUNNING run replays the host's log from its first record, whose first `session` is the FIRST file (the one the
  // first core read untagged). Following it as a "switch" tagged its lines too, so a drain of that file saved each line a second
  // time under `<uuid>@<first session>`. The first session of a host is the first file, never a switch.
  test("a restart of the core during a turn after /clear saves no line twice (the host's first transcript file stays untagged)", async () => {
    const id = await newTask("cleardup", "before the clear");
    const runId = await start(id);
    await waitColumn(id, "review");
    expect((await orchestrator.sendInput(runId, "/clear")).delivered).toBe(true);
    await waitColumn(id, "review");
    expect((await orchestrator.sendInput(runId, "after the clear __stub_sleep_2500__")).delivered).toBe(true);
    await until(async () => (await eventsOf(id)).join("\n").includes("sleep"), 20_000, "the tool call of the turn");
    await restartCore();
    await waitColumn(id, "review", 40_000);
    const rows = await eventsOf(id);
    const repeated = rows.filter((e, k) => !e.startsWith("started") && !/reconnected|reading what|exit:|turn complete|resum/.test(e) && rows.indexOf(e) !== k);
    expect(repeated, `rows saved twice: ${JSON.stringify(rows.map((e) => e.slice(0, 70)))}`).toEqual([]);
    await orchestrator.deleteTask(id);
  }, 120_000);

  test("a task held on a command stays held across a restart of the core, and the end of the command releases it once", async () => {
    const id = await newTask("heldrestart", "start a job __stub_bg_9000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    await restartCore();
    await Bun.sleep(1500); // the replay of the host's log is no reason to release anything
    expect(await columnOf(id)).toBe("running");
    expect(driver.sdkHoldOf(id)?.holding).toBe(true);
    await until(async () => (await columnOf(id)) === "review" && !(await runs.listForTask(id)).some((r) => r.status === "running"), 40_000, "the card to be released after the command ended");
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held").length).toBeLessThanOrEqual(1);
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T42: the release after the last task waits for Claude's own answer (T33 long2: two 'succeeded' notifications)", () => {
  test("the end of the list with a turn starting right after releases nothing; the end of the list with the host idle releases once, after the grace", async () => {
    const id = await newTask("grace", "start a long job __stub_bg_300000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const session = driver.__sdkSessionForTest(id)!;
    const inject = (ev: object) => session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev } as never);
    const live = (await backgroundOf(id)).tasks;
    // the list empties and Claude's answer starts at once: the turn's own end will settle the card
    await inject({ ev: "tasks", tasks: [] });
    await inject({ ev: "state", state: "running" });
    await Bun.sleep(claudeLimitsForTest.releaseGraceMs + 800);
    expect(await columnOf(id)).toBe("running");
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held")).toEqual([]);
    // the turn ended and nothing else is going on: the card is released, once
    // Nothing else is sent: the end of the turn alone re-decides the release (the hold did not change, the turn did), even
    // though that turn opened no run of ours to settle the card.
    await inject({ ev: "state", state: "idle" });
    await until(async () => (await columnOf(id)) === "review", claudeLimitsForTest.releaseGraceMs + 8_000, "the card to be released");
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held").length).toBe(1);
    expect(live.length).toBeGreaterThan(0);
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 5: the release of a held card (review 4 is in the grace test above: `state idle` alone releases)", () => {
  test("a hold raised while the release is being written: the card goes back to Running and nothing says succeeded", async () => {
    const id = await newTask("racehold", "start a long job __stub_bg_300000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const session = driver.__sdkSessionForTest(id)!;
    const realTasks = session.tasksNow.map((x) => ({ ...x }));
    expect(realTasks.some((x) => x.ambient !== true)).toBe(true);
    // the instant the release lands in Review, a task starts (the host's list grows)
    const off = orchestrator.subscribeGlobal((e) => {
      if (e.kind === "column" && e.taskId === id && e.column === "review") session.tasksNow = realTasks;
    });
    await session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "tasks", tasks: [] } } as never);
    await until(async () => (await eventsOf(id, "status")).some((e) => e.includes("pulled back to running")), claudeLimitsForTest.releaseGraceMs + 10_000, "the card to be pulled back");
    off();
    expect(await columnOf(id)).toBe("running");
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held")).toEqual([]);
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("the user's own Stop on a held task posts no 'succeeded' for the work they ended", async () => {
    const id = await newTask("stopquiet", "start a long job __stub_bg_300000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => (await columnOf(id)) !== "running", 20_000, "the card to leave Running");
    await Bun.sleep(300);
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held")).toEqual([]);
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 12 (live k13b): the host's own release wins the race with the Stop", () => {
  test("the work ends on the host while the Stop is still being carried out: the release that follows posts no 'succeeded' either", async () => {
    const id = await newTask("stoprace", "start a long job __stub_bg_300000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const session = driver.__sdkSessionForTest(id)!;
    const realStop = session.stopAndConfirm.bind(session);
    (session as { stopAndConfirm: typeof realStop }).stopAndConfirm = async (ms: number) => {
      // the host's list empties and the release grace runs out BEFORE the stop has finished
      await session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "tasks", tasks: [] } } as never);
      await until(async () => (await columnOf(id)) !== "running", claudeLimitsForTest.releaseGraceMs + 10_000, "the host's own release");
      return realStop(ms);
    };
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await Bun.sleep(400);
    expect(await columnOf(id)).not.toBe("running");
    expect(watch.seen.filter((s) => s.status === "succeeded" && s.reason !== "held")).toEqual([]);
    watch.stop();
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 9: a refusal by the host is told as one", () => {
  test("a mode the session cannot take (bypass in a session not launched in it) is not reported as applied; the model that was taken is", async () => {
    const id = await newTask("refused", "start a job __stub_bg_20000__", "auto");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    const before = (await tasks.get(id))!;
    const after = { ...before, mode: "bypass", model: "sonnet-4.6" } as typeof before;
    await orchestrator.reconcileTaskSession(id, before, after);
    await until(async () => (await eventsOf(id, "status")).some((s) => s.includes("could not apply mode")), 20_000, "the refusal in the run's log").catch(async (e) => { throw new Error(`${(e as Error).message}: ${JSON.stringify((await eventsOf(id, "status")).slice(-8))}`); });
    const breadcrumb = (await eventsOf(id, "status")).find((s) => s.includes("could not apply mode"))!;
    expect(breadcrumb).toContain("bypass applies from the next session");
    expect(breadcrumb).toContain("model → sonnet-4.6 (applied to the running session)");
    expect(breadcrumb).not.toContain("mode → bypass (applied");
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 10: a held task whose host is alive but not attached at boot stays held", () => {
  test("the state file unreadable at boot: the card stays in Running, and the host is attached again once it can be read", async () => {
    const id = await newTask("heldunattached", "start a long job __stub_bg_300000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const hostId = await hostIdOf(runId);
    // the transcript watcher's row for the command, as the boot pass finds a held task (it is what lists the task as held)
    const { subagents: subagentRows } = await import("./db.ts");
    subagentRows.insertIfAbsent({ id: `sub-${id}`, taskId: id, runId, parentKind: "subagent", agentType: "Bash", description: "a long job", spawnDepth: 1, sourcePath: "/tmp/none.jsonl", status: "running", startedAt: Date.now(), endedAt: null } as never);
    const stateFile = path.join(DATA, "hosts", `${hostId}.json`);
    expect(existsSync(stateFile)).toBe(true);
    const hidden = `${stateFile}.hidden`;
    driver.__disposeSdkDriverForTest();
    const { renameSync } = await import("node:fs");
    renameSync(stateFile, hidden);
    try {
      await orchestrator.reconcileOrphans();
      orchestrator.releaseBootLimitSettlements();
      await Bun.sleep(600);
      // the host's commands still run: nothing released the card or ended the task's rows
      expect(await columnOf(id)).toBe("running");
      expect(driver.hasSdkSession(id)).toBe(false);
    } finally {
      renameSync(hidden, stateFile);
    }
    await until(async () => driver.hasSdkSession(id), 15_000, "the host to be attached again");
    await until(async () => driver.sdkHoldOf(id)?.known === true, 15_000, "the replay to finish");
    expect(driver.sdkHoldOf(id)?.holding).toBe(true);
    expect(await columnOf(id)).toBe("running");
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("T42 review 12: the host's answer to a stop of one task, and the start's pause between attempts", () => {
  test("a stop-task the host refuses is a 502 with its reason, not a 200 for an acknowledged command", async () => {
    const id = await newTask("stopfail", "start a long job __stub_bg_300000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    const session = driver.__sdkSessionForTest(id)!;
    // a task of the host's list that claude no longer knows (it ended a moment ago); the stub takes the command without an
    // answer, so the host's own refusal is written into the log as the real host writes it (an `err` record naming the command)
    session.tasksNow = [...session.tasksNow, { taskId: "no-longer-there", taskType: "local_bash", description: "gone" } as never];
    // the refusal is the first record the watch sees: written into the log right as the watch opens, ahead of whatever else the host says
    const open = session.watchResult.bind(session);
    session.watchResult = (match) => {
      const w = open(match);
      void session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "err", line: "[host] stop-task failed: no such task" } as never);
      return w;
    };
    const pending = authedFetch("POST", `/tasks/${id}/background-tasks/no-longer-there/stop`);
    const res = await pending;
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error?: string }).error).toContain("stop-task failed: no such task");
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("a start that finds a host not yet verified dead waits with a growing pause, says it is waiting once, and is never failed by the number of tries (7.8)", async () => {
    const { HostLaunchRefusedError } = await import("./host/launcher.ts");
    const calls: number[] = [];
    const pauses: number[] = [];
    const chunks: Array<[string, string]> = [];
    const fake = (async () => {
      calls.push(calls.length);
      // seven refusals in a row: the old loop gave up after three and threw "not verified dead"
      if (calls.length <= 7) throw new HostLaunchRefusedError("host-unverified", null);
      return { id: "h-ok", outcome: "launched" } as never;
    }) as never;
    const args = { taskId: "t-backoff", runId: "r-backoff", messageId: "m", prompt: "p", cwd: workdir("backoff"), claudeBin: "/bin/true", env: {}, envConfigDir: null, readConfigDir: CONFIG, session: { id: "s", resume: false }, mode: null, model: "haiku-4.5", effort: null, onChunk: (stream: string, data: string) => chunks.push([stream, data]) } as never;
    let clock = 0;
    const launched = await driver.__launchHostWhenFreeForTest(args, fake, {
      sleep: async (ms) => { pauses.push(ms); clock += 2_500; },
      now: () => clock,
    });
    expect((launched as { id: string }).id).toBe("h-ok");
    expect(calls.length).toBe(8);
    expect(chunks.filter(([s, d]) => s === "status" && /has not left yet/.test(d)).length).toBe(1);
    // a fixed step while the previous host has been in the way for under 15 s, then the slow step: it never stops asking
    expect(pauses[0]).toBe(250);
    expect(Math.max(...pauses)).toBeGreaterThan(250);
  });

  test("a task's claude keeps the inherited switches and loses only the marks of another Claude session, as the manager's does", async () => {
    let env: Record<string, string | undefined> | undefined;
    const fake = (async (o: { env: Record<string, string | undefined> }) => {
      env = o.env;
      return { id: "h-env", outcome: "launched" } as never;
    }) as never;
    const given = { PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_GIT_BASH_PATH: "/opt/git/bin/bash" };
    const args = { taskId: "t-env", runId: "r-env", messageId: "m", prompt: "p", cwd: workdir("env"), claudeBin: "/bin/true", env: given, envConfigDir: null, readConfigDir: CONFIG, session: { id: "s", resume: false }, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {} } as never;
    await driver.__launchHostWhenFreeForTest(args, fake, { sleep: async () => {} });
    expect(Object.keys(env!).sort()).toEqual(["CLAUDECODE", "CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_USE_BEDROCK", "PATH"]);
    const { withoutClaudeSessionMarks } = await import("./claude-ext/claude-cli.ts");
    expect(env).toEqual(withoutClaudeSessionMarks(given));
  });

  test("the wait for a host to leave ends only by the user's Stop (LaunchCancelledError), with no host started", async () => {
    const { HostLaunchRefusedError } = await import("./host/launcher.ts");
    const { LaunchCancelledError } = await import("./launch-wait.ts");
    let calls = 0;
    let stopped = false;
    const fake = (async () => {
      calls += 1;
      if (calls === 3) stopped = true;
      throw new HostLaunchRefusedError("host-unverified", null);
    }) as never;
    const args = { taskId: "t-cancel", runId: "r-cancel", messageId: "m", prompt: "p", cwd: workdir("cancel"), claudeBin: "/bin/true", env: {}, envConfigDir: null, readConfigDir: CONFIG, session: { id: "s", resume: false }, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {}, launchCancelled: () => stopped } as never;
    expect(await rejectionOf(driver.__launchHostWhenFreeForTest(args, fake, { sleep: async () => {} }))).toBeInstanceOf(LaunchCancelledError);
    expect(calls).toBe(3);
  });
});
