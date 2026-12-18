// The Claude driver on a real agent host (`claude-sdk-driver-test-util.ts`): a turn from start to end, cards, restart,
// stop, delete and archive, which run a turn ends, when a message waits, and the code-review rules pinned on a real
// host.
// The other parts: claude-sdk-driver-hosts.test.ts, claude-sdk-driver-holds.test.ts, claude-sdk-driver-boot.test.ts.

const WINDOWS_SKIP = process.platform === "win32";

import { describe, expect, test } from "bun:test";
import { CLAUDE_REJECT_MESSAGE } from "./claude-sdk-options.ts";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setupClaudeSdkSuite } from "./claude-sdk-driver-test-util.ts";

const {
  ROOT, STUB_LOG, DATA, readStubLog, stubIn, pidAlive, readRecords, tasks, runs, trustSync, parseClaudeSignInStatus,
  orchestrator, driver, interactions, promptCardsOf, workdir, post, newTask, columnOf, until, waitColumn, eventsOf,
  stubLaunches, hostIdOf, start, restartCore, answersSeen, stubTexts, trayTexts, messagesOf, enqueueMessageForTest,
  hostFilesOf, hostPidOf, untilHanging, nextSeq, turnRecord, untilFolded, forceDisconnect, idleTask,
  appendNotification, runningRunOf,
} = await setupClaudeSdkSuite(() => import("./db.ts"));

describe.skipIf(WINDOWS_SKIP)("a Claude task on an agent host", () => {
  test("(a) start, a turn, Review with the transcript's output", async () => {
    const id = await newTask("a", "say hello to the host");
    const runId = await start(id);
    await waitColumn(id, "review");
    const [run] = await runs.listForTask(id);
    expect(run!.status).toBe("succeeded");
    const hostId = await hostIdOf(runId);
    expect((await eventsOf(id)).join("\n")).toContain("stub reply: say hello to the host");
    // P20: the first prompt was a saved message before anything was launched; the host read it, so it is delivered
    const msgs = await messagesOf(id);
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.state).toBe("delivered");
    expect(msgs[0]!.attempts).toBe(1);
    // ... and it is the SDK message uuid the host sent (P10)
    expect(stubIn(readStubLog(STUB_LOG)).some((m) => m.uuid === msgs[0]!.id)).toBe(true);
    // exactly one `turn` in the host's log
    expect(readRecords(DATA, hostId).filter((r) => r.k === "turn").length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("(b) a follow-up while idle starts a new run on the same host", async () => {
    const id = await newTask("b", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    const launchesBefore = stubLaunches().length;
    const sent = await orchestrator.sendInput(runId, "second");
    expect(sent.delivered).toBe(true);
    await until(async () => (await runs.listForTask(id)).length === 2, 10_000, "a second run");
    await waitColumn(id, "review");
    const all = await runs.listForTask(id);
    expect(all.length).toBe(2);
    for (const r of all) expect(await hostIdOf(r.id)).toBe(hostId);
    expect(stubLaunches().length).toBe(launchesBefore); // no new agent process
    expect((await eventsOf(id)).join("\n")).toContain("stub reply: second");
    expect(readRecords(DATA, hostId).filter((r) => r.k === "turn").length).toBe(2);
    expect((await messagesOf(id)).every((m) => m.state === "delivered")).toBe(true);
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("(c) a message during a turn folds in: one turn, both messages delivered", async () => {
    const id = await newTask("c", "work on it __stub_sleep_1500__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the turn's tool call");
    const sent = await orchestrator.sendInput(runId, "also this one");
    expect(sent.delivered).toBe(true);
    await waitColumn(id, "review");
    const all = await runs.listForTask(id);
    expect(all.length).toBe(1);
    const hostId = await hostIdOf(runId);
    expect(readRecords(DATA, hostId).filter((r) => r.k === "turn").length).toBe(1);
    const msgs = await messagesOf(id);
    expect(msgs.length).toBe(2);
    expect(msgs.every((m) => m.state === "delivered")).toBe(true);
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("(k) a crash between the message's save and the launch starts the run once", async () => {
    const prompt = "k crash window";
    const id = await newTask("k", prompt);
    // the crash left the first message saved and nothing launched
    const saved = await enqueueMessageForTest(id, prompt);
    const before = stubLaunches().length;
    const runId = await start(id);
    await waitColumn(id, "review");
    const msgs = await messagesOf(id);
    expect(msgs.length).toBe(1);
    expect(msgs[0]!.id).toBe(saved);
    expect(msgs[0]!.state).toBe("delivered");
    expect((await runs.listForTask(id)).length).toBe(1);
    expect(stubLaunches().length).toBe(before + 1);
    expect(await hostIdOf(runId)).toBeTruthy();
    await orchestrator.deleteTask(id);
  }, 40_000);
});

describe.skipIf(WINDOWS_SKIP)("cards, restart, stop and delete", () => {
  test("S43: a launch strips what an older build left in the folder's settings.local.json, and leaves a clean one alone", async () => {
    const dir = workdir("stale-settings");
    mkdirSync(path.join(dir, ".claude"));
    const file = path.join(dir, ".claude", "settings.local.json");
    writeFileSync(file, JSON.stringify({
      permissions: { allow: ["Bash(git status)"] },
      hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "/old/agetor-approval-hook.sh" }] }] },
      mcpServers: { agetor: { command: "/old/launcher" }, mine: { command: "/u/mcp" } },
    }));
    const created = await orchestrator.createTask({ title: "stale-settings", prompt: "hello", agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    await start(created.task.id);
    await waitColumn(created.task.id, "review");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ permissions: { allow: ["Bash(git status)"] }, mcpServers: { mine: { command: "/u/mcp" } } });
    // A folder with no settings file gets none from a launch (nothing to clean).
    const plain = await newTask("plain-settings", "hello");
    await start(plain);
    await waitColumn(plain, "review");
    const plainDir = (await tasks.get(plain))!.workdir;
    expect(existsSync(path.join(plainDir, ".claude", "settings.local.json"))).toBe(false);
  });

  test("(d) a question card survives a restart and its answer continues the same turn, with the notes", async () => {
    const id = await newTask("d", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    const card = interactions.activeAskQuestionsForTask(id)[0]!;
    expect(card.source).toBe("claude-host");
    const questions = card.questions;
    expect(questions.length).toBeGreaterThan(0);
    const hostId = await hostIdOf(runId);

    await restartCore(); // the clients are gone; the host holds the question open
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card again");
    const again = interactions.activeAskQuestionsForTask(id)[0]!;
    expect(again.id).toBe(card.id); // the same card id derivation

    const answers = questions.map((q) => ({ selected: [q.options[0]!.label], custom: "use the blue one" }));
    const res = await post(`/ask-questions/${again.id}/answer`, { answers });
    expect(res.status).toBe(200);
    await waitColumn(id, "review");
    expect((await runs.listForTask(id)).length).toBe(1); // the SAME run, the same turn
    expect((await eventsOf(id)).join("\n")).toContain("use the blue one");
    expect(readRecords(DATA, hostId).filter((r) => r.k === "answered").length).toBe(1);
    expect(interactions.activeAskQuestionsForTask(id).length).toBe(0);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(e) a permission card: allow, then deny", async () => {
    const id = await newTask("e", "run it __stub_perm__", "ask");
    const runId = await start(id);
    await until(async () => promptCardsOf(id).length === 1, 15_000, "the permission card");
    const card = promptCardsOf(id)[0]!;
    expect(card.choices.map((c) => c.label)[0]).toBe("Yes");
    expect(card.choices[card.choices.length - 1]!.label).toBe("No");
    const yes = card.choices[0]!.key;
    expect((await post(`/tmux-prompts/${card.id}/answer`, { key: yes })).status).toBe(200);
    await waitColumn(id, "review");
    expect((await eventsOf(id)).join("\n")).toContain("stub reply");

    const second = await orchestrator.sendInput(runId, "again __stub_perm__");
    expect(second.delivered).toBe(true);
    await until(async () => promptCardsOf(id).length === 1, 15_000, "the second permission card");
    const card2 = promptCardsOf(id)[0]!;
    const no = card2.choices[card2.choices.length - 1]!.key;
    expect((await post(`/tmux-prompts/${card2.id}/answer`, { key: no })).status).toBe(200);
    await until(async () => !(await runs.listForTask(id)).some((r) => r.status === "running"), 20_000, "the refused turn to end");
    const hostId = await hostIdOf((await runs.listForTask(id))[0]!.id);
    const answered = readRecords(DATA, hostId).filter((r) => r.k === "answered");
    expect(answered.map((r) => (r as { outcome: string }).outcome)).toEqual(["allow", "deny"]);
    // what Claude was told: the first allowed, the second refused with today's refusal text, and the turn is ended
    const seen = answersSeen().slice(-2);
    expect(seen[0]!.behavior).toBe("allow");
    expect(seen[1]!.behavior).toBe("deny");
    expect(seen[1]!.message).toBe(CLAUDE_REJECT_MESSAGE);
    expect(seen[1]!.interrupt).toBe(true);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(f) a plan card has the three rows and approval continues the turn", async () => {
    const id = await newTask("f", "plan it __stub_plan__", "plan");
    await start(id);
    await until(async () => promptCardsOf(id).length === 1, 15_000, "the plan card");
    const card = promptCardsOf(id)[0]!;
    expect(card.choices.map((c) => c.label)).toEqual(["Yes, and use auto mode", "Yes, manually approve edits", "Tell Claude what to change"]);
    expect((await post(`/tmux-prompts/${card.id}/answer`, { key: card.choices[1]!.key })).status).toBe(200);
    await waitColumn(id, "review");
    expect((await eventsOf(id)).join("\n")).toContain("User has approved your plan");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(g) a turn that finishes while the core is away settles at boot with the real result, once", async () => {
    const id = await newTask("g", "slow work __stub_sleep_1200__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the tool call");
    driver.__disposeSdkDriverForTest(); // the core is away
    const hostId = await hostIdOf(runId);
    await until(async () => readRecords(DATA, hostId).some((r) => r.k === "turn"), 15_000, "the host to log the turn");
    await restartCore();
    await waitColumn(id, "review");
    const run = (await runs.listForTask(id))[0]!;
    expect(run.status).toBe("succeeded");
    const exits = (await eventsOf(id, "status")).filter((e) => e.startsWith("exit:"));
    expect(exits.length).toBe(1); // attachDoneHandler's settle ran once
    expect((await eventsOf(id)).join("\n")).toContain("stub reply");
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("stop, delete, archive, a dead host", () => {
  test("(h) Stop mid-turn with an unread message: cancelled, the message in the tray, the next message resumes", async () => {
    const id = await newTask("h", "hang here __stub_hang__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
    const sent = await orchestrator.sendInput(runId, "a message the agent never reads");
    expect(sent.delivered).toBe(true);
    const hostId = await hostIdOf(runId);
    const launches = stubLaunches().length;
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => (await runs.get(runId))?.status === "cancelled", 20_000, "the run to be cancelled");
    expect((await runs.listForTask(id)).length).toBe(1);
    await until(async () => ((await tasks.get(id))?.backlog ?? []).some((m) => m.text.includes("a message the agent never reads")), 10_000, "the tray");
    expect((await messagesOf(id)).some((m) => m.raw === "a message the agent never reads" && m.state === "delivered")).toBe(false);
    // the agent never ran it: nothing it wrote mentions the message (its text only ever reached its input)
    expect(stubTexts()).not.toContain("a message the agent never reads");
    // the host ended with the stop, and its files are gone (P18)
    await until(async () => hostFilesOf(hostId).length === 0, 10_000, "the host files to be deleted");
    // the next message resumes the conversation on a new host
    const next = await orchestrator.sendInput(runId, "carry on");
    expect(next.delivered).toBe(true);
    await waitColumn(id, "review");
    const l = stubLaunches();
    expect(l.length).toBe(launches + 1);
    expect(l[l.length - 1]!.argv.some((a) => a.startsWith("--resume="))).toBe(true);
    expect((await eventsOf(id)).join("\n")).toContain("stub reply: carry on");
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("(i) delete and archive leave no host and no agent process", async () => {
    for (const how of ["delete", "archive"] as const) {
      const id = await newTask(`i-${how}`, "hang here __stub_hang__");
      const runId = await start(id);
      await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
      const hostId = await hostIdOf(runId);
      const hostPid = await hostPidOf(hostId);
      const agentPid = stubLaunches().at(-1)!.pid;
      expect(pidAlive(hostPid)).toBe(true);
      expect(pidAlive(agentPid)).toBe(true);
      if (how === "delete") await orchestrator.deleteTask(id);
      else {
        const res = await orchestrator.archiveTask(id, { force: true, stopRun: true, awaitTeardown: true });
        expect("error" in res).toBe(false);
      }
      await until(async () => !pidAlive(hostPid) && !pidAlive(agentPid), 15_000, `the ${how}d task's processes to end`);
      await until(async () => hostFilesOf(hostId).length === 0, 15_000, "the host files to be deleted");
      if (how === "archive") await orchestrator.deleteTask(id);
    }
  }, 120_000);

  test("(j) SIGKILL of the host: the run fails clearly, the next message resumes", async () => {
    const id = await newTask("j", "hang here __stub_hang__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    const agentPid = stubLaunches().at(-1)!.pid;
    await orchestrator.sendInput(runId, "unread when the host died");
    process.kill(hostPid, "SIGKILL");
    await until(async () => (await runs.get(runId))?.status === "failed", 30_000, "the run to fail");
    expect(await eventsOf(id, "stderr")).toContain("the agent host stopped unexpectedly");
    expect((await eventsOf(id, "status")).some((e) => e.includes("the agent host stopped unexpectedly — task blocked"))).toBe(true);
    await until(async () => (await trayTexts(id)).includes("unread when the host died"), 10_000, "the unread message in the tray");
    await until(async () => !pidAlive(agentPid), 15_000, "the agent to be ended with its host");
    expect(await columnOf(id)).toBe("blocked");
    const launches = stubLaunches().length;
    const next = await orchestrator.sendInput(runId, "after the crash");
    expect(next.delivered).toBe(true);
    await waitColumn(id, "review");
    expect(stubLaunches().length).toBe(launches + 1);
    expect((await eventsOf(id)).join("\n")).toContain("stub reply: after the crash");
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("boot and the end of the agent", () => {
  test("(k2) a crash after the run's write and before the host's id: boot starts the same run once with the same message", async () => {
    const prompt = "k2 started once";
    const id = await newTask("k2", prompt);
    const { startRunForMessage } = await import("./queued-inputs.ts");
    const messageId = await enqueueMessageForTest(id, prompt);
    const runId = crypto.randomUUID();
    const started = await startRunForMessage(messageId, {
      taskId: id,
      taskPatch: { column: "running", runId },
      run: {
        id: runId, taskId: id, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null, antigravitySessionId: null,
      },
    });
    expect(started.started).toBe(true);
    const before = stubLaunches().length;
    await restartCore();
    await waitColumn(id, "review");
    expect((await runs.listForTask(id)).length).toBe(1);
    expect((await runs.listForTask(id))[0]!.id).toBe(runId);
    expect(stubLaunches().length).toBe(before + 1);
    const msgs = await messagesOf(id);
    expect(msgs).toEqual([{ id: messageId, state: "delivered", raw: prompt, attempts: 2 }]);
    expect(stubIn(readStubLog(STUB_LOG)).filter((m) => m.uuid === messageId).length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(l) the host dies while the core is away with no end in its log: the run is orphaned and the card goes to Ready", async () => {
    const id = await newTask("l", "hang here __stub_hang__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    await orchestrator.sendInput(runId, "unread when the core was away");
    driver.__disposeSdkDriverForTest();
    process.kill(hostPid, "SIGKILL");
    await until(async () => !pidAlive(hostPid), 10_000, "the host to die");
    await restartCore();
    await until(async () => (await runs.get(runId))?.status === "orphaned", 20_000, "the run to be orphaned");
    expect(await columnOf(id)).toBe("ready");
    await until(async () => (await trayTexts(id)).includes("unread when the core was away"), 10_000, "the unread message in the tray");
    await until(async () => hostFilesOf(hostId).length === 0, 15_000, "the dead host's files to be deleted");
    await orchestrator.deleteTask(id);
  }, 60_000);

  // T80a finding 1: when a host is SIGKILLed the agent behind it gets EOF on its pipe and writes "[Request interrupted by user]"
  // to the transcript a moment later. That line is the end of a turn, never the start of one: it must not open a "Claude continued
  // on its own" continuation run, which would carry the dead host's id and be settled by nothing (§3.4: only the host's `turn`
  // records end a run, and a host that is gone writes none).
  /** The interrupt marker the dying agent wrote, once it is in the task's transcript file (a positive signal, no sleep). */
  async function untilInterruptLine(runId: string, agentPid: number): Promise<void> {
    await until(async () => !pidAlive(agentPid), 20_000, "the agent left behind to be ended");
    const sid = ((await runs.get(runId)) as { claudeSessionId?: string | null }).claudeSessionId;
    const file = (await import("./fixtures/claude/index.ts")).transcriptPath(workdirOf(runId), sid!);
    await until(async () => existsSync(file) && readFileSync(file, "utf8").includes("[Request interrupted by user]"), 20_000, "the dying agent's interrupt line in the transcript");
  }
  const workdirByRun = new Map<string, string>();
  const workdirOf = (runId: string): string => workdirByRun.get(runId)!;

  for (const coreAlive of [true, false]) {
    test(`T80a: the dying agent's interrupt line opens no continuation run (host SIGKILLed, core ${coreAlive ? "alive" : "restarted"})`, async () => {
      const id = await newTask("phantom-dead", "hang here __stub_hang__");
      const runId = await start(id);
      workdirByRun.set(runId, (await tasks.get(id))!.workdir);
      await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 10_000, "the hanging tool call");
      const hostId = await hostIdOf(runId);
      const hostPid = await hostPidOf(hostId);
      const agentPid = stubLaunches().at(-1)!.pid;
      if (!coreAlive) driver.__disposeSdkDriverForTest();
      process.kill(hostPid, "SIGKILL");
      await until(async () => !pidAlive(hostPid), 10_000, "the host to die");
      if (!coreAlive) await restartCore();
      await until(async () => (await runs.get(runId))?.status !== "running", 30_000, "the run to leave running");
      await untilInterruptLine(runId, agentPid);
      // The tailer polls the file: a bounded look for the run a phantom would open (it appears within a poll or two), then the rule.
      await until(async () => (await runs.listForTask(id)).length > 1, 6_000, "a continuation run (expected NOT to appear)").catch(() => undefined);
      expect((await runs.listForTask(id)).map((r) => r.status)).not.toContain("running");
      expect(await runs.listForTask(id)).toHaveLength(1);
      expect((await eventsOf(id, "status")).some((e) => e.includes("Claude continued on its own"))).toBe(false);
      await orchestrator.deleteTask(id);
    }, 90_000);
  }

  test("(m) a background task finishing while the core is away opens a continuation run at boot, settled with its turn", async () => {
    const id = await newTask("m", "start a job __stub_bg_1500__");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    driver.__disposeSdkDriverForTest(); // the core is away when the background task ends
    await until(async () => readRecords(DATA, hostId).filter((r) => r.k === "turn").length >= 2, 20_000, "the follow-up turn");
    await restartCore();
    await until(async () => (await runs.listForTask(id)).length === 2 && !(await runs.listForTask(id)).some((r) => r.status === "running"), 20_000, "the continuation run");
    const all = await runs.listForTask(id);
    expect(all.some((r) => r.origin === "continuation" && r.status === "succeeded")).toBe(true);
    expect(await columnOf(id)).toBe("review");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(n) the agent exits before it read the message: the same message starts again through a new host", async () => {
    process.env.CLAUDE_STUB_READ_DELAY_MS = "4000";
    try {
      const id = await newTask("n", "never read at first");
      const before = stubLaunches().length;
      await start(id);
      await until(async () => stubLaunches().length === before + 1, 10_000, "the agent to launch");
      process.env.CLAUDE_STUB_READ_DELAY_MS = "0"; // the second launch reads at once
      process.kill(stubLaunches().at(-1)!.pid, "SIGKILL");
      await waitColumn(id, "review");
      expect((await runs.listForTask(id)).length).toBe(1);
      expect(stubLaunches().length).toBe(before + 2);
      const msgs = await messagesOf(id);
      expect(msgs.length).toBe(1);
      expect(msgs[0]!.state).toBe("delivered");
      expect(msgs[0]!.attempts).toBe(2);
      await orchestrator.deleteTask(id);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 60_000);
});

// -- the fix round: §3.4 rules 2 to 4, §3.3 rows 5 to 8, §7.4, §7.2 ----------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("§3.4: which run a turn ends", () => {
  test("rule 2: a turn with no ids of ours and no task-notification origin ends the OLDEST open run", async () => {
    const id = await newTask("r2", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const session = driver.__sdkSessionForTest(id)!;
    await session.__injectRecordForTest(turnRecord({ uuids: [] }));
    await until(async () => (await runs.get(runId))?.status === "succeeded", 10_000, "the run to settle");
    expect(await columnOf(id)).toBe("review");
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("rule 2: a task-notification turn belongs to a continuation run, never to the regular run", async () => {
    const id = await newTask("r2b", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const session = driver.__sdkSessionForTest(id)!;
    await session.__injectRecordForTest(turnRecord({ uuids: [], origin: "task-notification" }));
    await Bun.sleep(300);
    expect((await runs.get(runId))?.status).toBe("running");
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("rule 3 before rule 4: a stopped run ends cancelled at its turn even with a folded message unread, and the message goes to the tray", async () => {
    const id = await newTask("r3", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    await orchestrator.sendInput(runId, "never read: folded behind the hang");
    const session = driver.__sdkSessionForTest(id)!;
    const first = (await messagesOf(id)).find((m) => m.raw === "hang here __stub_hang__")!;
    await untilFolded(session, id, "never read: folded behind the hang");
    session.runs[0]!.stopRequested = true;
    const folded = (await messagesOf(id)).find((m) => m.raw === "never read: folded behind the hang")!;
    await session.__injectRecordForTest(turnRecord({ uuids: [first.id] }));
    // what the host records once the turn Stop interrupted has ended (`doEnd`): the run settles with its unread list
    await session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [folded.id] } } as never);
    await until(async () => (await runs.get(runId))?.status !== "running", 10_000, "the stopped run to end");
    await until(async () => (await trayTexts(id)).includes("never read: folded behind the hang"), 10_000, "the unread message in the tray");
    // the host is alive: only what waited moved (hostMayRead), nothing was delivered by the move
    expect(session.ended).toBe(false);
    expect((await messagesOf(id)).some((m) => m.raw === "never read: folded behind the hang")).toBe(false);
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("rule 4: a message folded in and not yet read keeps the run open at the turn that ended without it", async () => {
    const id = await newTask("r4", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    await orchestrator.sendInput(runId, "folded and unread");
    const first = (await messagesOf(id)).find((m) => m.raw === "hang here __stub_hang__")!;
    const session = driver.__sdkSessionForTest(id)!;
    await untilFolded(session, id, "folded and unread");
    await session.__injectRecordForTest(turnRecord({ uuids: [first.id] }));
    await Bun.sleep(300);
    expect((await runs.get(runId))?.status).toBe("running");
    await orchestrator.deleteTask(id);
  }, 40_000);

  test("a failed turn after a rejected rate limit carries the structured limit signal; an auth error is the turn's text", async () => {
    const id = await newTask("lim", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const session = driver.__sdkSessionForTest(id)!;
    await session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "limit", status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 } } as never);
    await session.__injectRecordForTest(turnRecord({ ok: false, error: "something unrelated to limits", uuids: [(await messagesOf(id))[0]!.id] }));
    await until(async () => (await runs.get(runId))?.status !== "running", 10_000, "the run to settle");
    const evs = await eventsOf(id, "status");
    expect(evs.some((e) => e.startsWith("harness-limit: ") && e.includes('"resetAtMs":1900000000000'))).toBe(true);
    await orchestrator.deleteTask(id);

    const id2 = await newTask("auth", "hang here __stub_hang__");
    const runId2 = await start(id2);
    await untilHanging(id2);
    const s2 = driver.__sdkSessionForTest(id2)!;
    await s2.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "auth", status: "required", message: "Please run /login to sign in" } } as never);
    await s2.__injectRecordForTest(turnRecord({ ok: false, uuids: [(await messagesOf(id2))[0]!.id] }));
    await until(async () => (await runs.get(runId2))?.status !== "running", 10_000, "the run to settle");
    expect((await eventsOf(id2, "status")).some((e) => e.startsWith("api error: ") && e.includes("Please run /login"))).toBe(true);
    // the typed result the "Sign in" action is shown for (the existing open-terminal route), not text to scrape
    const typed = (await eventsOf(id2, "status")).map((e) => parseClaudeSignInStatus(e)).filter((x) => x !== null);
    expect(typed).toEqual([{ state: "required", message: "Please run /login to sign in" }]);
    expect(await columnOf(id2)).toBe("blocked");
    await orchestrator.deleteTask(id2);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("§7.4: when a message waits", () => {
  test("a lost connection: the message stays queued (the host can't be told from gone), the task shows reconnecting, it is sent on reconnect", async () => {
    const id = await newTask("s6", "work __stub_sleep_1500__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the tool call");
    const launches = stubLaunches().length;
    await forceDisconnect(id);
    const sent = await orchestrator.sendInput(runId, "sent while disconnected");
    expect(sent.delivered).toBe(true);
    // still waiting: not folded, no new host
    const now = (await messagesOf(id)).find((m) => m.raw === "sent while disconnected")!;
    expect(now.state).toBe("queued");
    expect(stubLaunches().length).toBe(launches);
    expect((await eventsOf(id, "status")).some((e) => e.includes("reconnecting to the agent host"))).toBe(true);
    // after the reconnect it goes
    await until(async () => (await messagesOf(id)).find((m) => m.raw === "sent while disconnected")?.state !== "queued", 10_000, "the message to be sent");
    await waitColumn(id, "review");
    expect((await messagesOf(id)).find((m) => m.raw === "sent while disconnected")?.state).toBe("delivered");
    expect(stubLaunches().length).toBe(launches);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("Stop is ending the host: a new message does not join the stopped run or start one there, it goes to the next host", async () => {
    const id = await newTask("s-stopping", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const session = driver.__sdkSessionForTest(id)!;
    const launches = stubLaunches().length;
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let tries = 0;
    let failing = true;
    // The stopped run is held in the middle of its settlement: its messages were read, a write has not gone through.
    rpc.op = async (name, args) => {
      if (failing && name === "queuedInputs.markDelivered") {
        tries += 1;
        throw new Error("database is busy");
      }
      return op(name, args);
    };
    try {
      session.runs[0]!.stopRequested = true;
      const first = (await messagesOf(id))[0]!;
      await session.__injectRecordForTest(turnRecord({ uuids: [first.id] }));
      tries = 0; // the turn's own record tried once: from here on it is the settlement
      void session.__injectRecordForTest({ seq: nextSeq(), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [] } } as never);
      await until(async () => tries > 0, 10_000, "the settlement to start");
      const sent = await orchestrator.sendInput(runId, "typed while it was settling");
      expect(sent.delivered).toBe(true);
      const row = (await messagesOf(id)).find((m) => m.raw === "typed while it was settling")!;
      expect(row.state).toBe("queued"); // without the fix: folded into the run after its messages were read
      expect(session.runs[0]!.msgIds.has(row.id)).toBe(false);
      expect(await driver.foldIntoSdkRun(id, { msg: row.id, text: row.raw })).toBeNull();
    } finally {
      failing = false;
      rpc.op = op;
    }
    await until(async () => (await runs.get(runId))?.status !== "running", 10_000, "the stopped run to end");
    expect(await trayTexts(id)).toEqual(["typed while it was settling"]); // the tray took what waited, before the run ended
    // Settled, and the host has not ended yet: no new run on it.
    expect(session.ended).toBe(false);
    await orchestrator.sendInput(runId, "for the next host");
    expect((await messagesOf(id)).find((m) => m.raw === "for the next host")?.state).toBe("queued");
    expect(stubLaunches().length).toBe(launches);
    await session.stopAndConfirm();
    await until(async () => (await messagesOf(id)).find((m) => m.raw === "for the next host")?.state === "delivered", 20_000, "the message to be read by the next host");
    expect(stubLaunches().length).toBe(launches + 1);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a teardown does not wait for a settlement the database refuses: the host ends, and the run settles once the writes go through", async () => {
    const id = await newTask("s-teardown", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    await orchestrator.sendInput(runId, "never read: folded behind the hang");
    const session = driver.__sdkSessionForTest(id)!;
    await untilFolded(session, id, "never read: folded behind the hang");
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let tries = 0;
    rpc.op = async (name, args) => {
      if (name === "queuedInputs.moveToBacklog") {
        tries += 1;
        throw new Error("database is busy");
      }
      return op(name, args);
    };
    try {
      await forceDisconnect(id); // a host that cannot be reached is ended by force, the path that waited for the settlement
      const stopped = driver.stopSdkTask(id, { withTask: false }).then(() => "stopped" as const);
      expect(await Promise.race([stopped, Bun.sleep(20_000).then(() => "still waiting" as const)])).toBe("stopped"); // without the fix: never
      expect(session.disposed).toBe(true);
      expect(tries).toBeGreaterThan(0);
      expect((await runs.get(runId))?.status).toBe("running"); // not settled over a message that is nowhere
      expect(await trayTexts(id)).toEqual([]);
    } finally {
      rpc.op = op;
    }
    // The session that was taken down still owns the settlement.
    await until(async () => (await runs.get(runId))?.status !== "running", 15_000, "the run to settle");
    expect(await trayTexts(id)).toEqual(["never read: folded behind the hang"]);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a settlement that goes on after a teardown moves only its own run's messages: one sent since stays in the queue", async () => {
    const { enqueueMessage } = await import("./queued-inputs.ts");
    const id = await newTask("s-teardown-later", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    await orchestrator.sendInput(runId, "never read: folded behind the hang");
    const session = driver.__sdkSessionForTest(id)!;
    await untilFolded(session, id, "never read: folded behind the hang");
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let failing = true;
    rpc.op = async (name, args) => {
      if (failing && name === "queuedInputs.moveToBacklog") throw new Error("database is busy");
      return op(name, args);
    };
    let later: string;
    try {
      await forceDisconnect(id);
      await driver.stopSdkTask(id, { withTask: false });
      expect(session.disposed).toBe(true);
      // The task is used again before the old settlement's tray write goes through.
      later = (await enqueueMessage({ taskId: id, harnessId: null, source: "turn", raw: "sent after the teardown", expanded: "sent after the teardown" }))!.id;
    } finally {
      failing = false;
      rpc.op = op;
    }
    await until(async () => (await runs.get(runId))?.status !== "running", 15_000, "the run to settle");
    expect(await trayTexts(id)).toEqual(["never read: folded behind the hang"]); // without the fix: the later message too
    expect((await messagesOf(id)).map((m) => m.id)).toContain(later);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a question is open: a new message waits in the queue (no fold) until the card is answered, then it is sent", async () => {
    const id = await newTask("s11", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    const sent = await orchestrator.sendInput(runId, "wait for the answer first");
    expect(sent.delivered).toBe(true);
    const waiting = (await messagesOf(id)).find((m) => m.raw === "wait for the answer first")!;
    expect(waiting.state).toBe("queued");
    await Bun.sleep(300);
    expect(stubIn(readStubLog(STUB_LOG)).some((m) => m.uuid === waiting.id)).toBe(false);
    const card = interactions.activeAskQuestionsForTask(id)[0]!;
    const answers = card.questions.map((q) => ({ selected: [q.options[0]!.label] }));
    expect((await post(`/ask-questions/${card.id}/answer`, { answers })).status).toBe(200);
    await until(async () => stubIn(readStubLog(STUB_LOG)).some((m) => m.uuid === waiting.id), 15_000, "the waiting message to reach the agent");
    await waitColumn(id, "review");
    expect((await messagesOf(id)).find((m) => m.id === waiting.id)?.state).toBe("delivered");
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("an idle-only send (a reminder) is refused busy while a question is open, and saves nothing; the same reminder goes once the task is idle", async () => {
    const id = await newTask("idleonly", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    const before = (await messagesOf(id)).length;
    const refused = await orchestrator.sendInput(runId, "idle-only reminder", { onlyIfIdle: true });
    expect(refused.delivered).toBe(false);
    if (!refused.delivered) expect(refused.busy).toBe(true);
    expect((await messagesOf(id)).length).toBe(before); // nothing queued for a refused reminder
    expect((await trayTexts(id)).length).toBe(0);
    const card = interactions.activeAskQuestionsForTask(id)[0]!;
    expect((await post(`/ask-questions/${card.id}/answer`, { answers: card.questions.map((q) => ({ selected: [q.options[0]!.label] })) })).status).toBe(200);
    await waitColumn(id, "review");
    // idle now: the same reminder goes
    const sent = await orchestrator.sendInput(runId, "idle-only reminder", { onlyIfIdle: true });
    expect(sent.delivered).toBe(true);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 90_000);

  test("messages go in queue order: an earlier waiting message is sent before the new one", async () => {
    const id = await newTask("order", "work __stub_sleep_1500__");
    const runId = await start(id);
    await until(async () => (await eventsOf(id)).some((e) => e.includes("stub sleep")), 10_000, "the tool call");
    const earlier = await enqueueMessageForTest(id, "the earlier one", "turn");
    const sent = await orchestrator.sendInput(runId, "the later one");
    expect(sent.delivered).toBe(true);
    await waitColumn(id, "review");
    const texts = stubIn(readStubLog(STUB_LOG)).flatMap((m) => {
      const c = (m.message as { content?: unknown } | undefined)?.content;
      return m.type === "user" && typeof c === "string" ? [{ uuid: m.uuid, text: c }] : [];
    });
    const at = (t: string): number => texts.findIndex((x) => x.text === t);
    expect(at("the earlier one")).toBeGreaterThanOrEqual(0);
    expect(at("the earlier one")).toBeLessThan(at("the later one"));
    expect(texts[at("the earlier one")]!.uuid).toBe(earlier);
    expect((await messagesOf(id)).filter((m) => m.state !== "delivered").length).toBe(0);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a refused send leaves nothing queued: the retry sends the message once", async () => {
    const id = await newTask("s7", "first");
    const runId = await start(id);
    await waitColumn(id, "review");
    const release = orchestrator.__holdStartClaimForTest(id);
    const refused = await orchestrator.sendInput(runId, "retry me");
    expect(refused.delivered).toBe(false);
    expect((await messagesOf(id)).some((m) => m.raw === "retry me")).toBe(false);
    await release();
    const again = await orchestrator.sendInput(runId, "retry me");
    expect(again.delivered).toBe(true);
    await waitColumn(id, "review");
    const sentTexts = stubIn(readStubLog(STUB_LOG)).filter((m) => (m.message as { content?: unknown } | undefined)?.content === "retry me");
    expect(sentTexts.length).toBe(1);
    expect((await messagesOf(id)).filter((m) => m.raw === "retry me").length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("the switch, delete and archive", () => {
  test("S9: an unreachable host is not waited for, and the cleanup loops of one host are one", async () => {
    const id = await newTask("s9", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    const a = driver.cleanupHostFilesWhenDead(hostId, { withTask: false, waitMs: 1500 });
    const b = driver.cleanupHostFilesWhenDead(hostId, { withTask: false, waitMs: 1500 });
    expect(a).toBe(b);
    await a; // the host is alive: nothing deleted
    expect(hostFilesOf(hostId).length).toBeGreaterThan(0);
    await forceDisconnect(id);
    const t0 = Date.now();
    await driver.stopSdkTask(id, { withTask: true });
    expect(Date.now() - t0).toBeLessThan(3500); // not the 5 s wait for an answer nobody can give
    expect(pidAlive(hostPid)).toBe(false);
    expect(hostFilesOf(hostId)).toEqual([]); // no .log left for a deleted task
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(i) a worktree task: the host and the agent are gone before the worktree is removed", async () => {
    const repo = realpathSync(mkdtempSync(path.join(ROOT, "repo-")));
    for (const args of [["init", "-q", "-b", "main"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]]) {
      const r = Bun.spawnSync(["git", ...args], { cwd: repo });
      expect(r.exitCode).toBe(0);
    }
    trustSync.add([repo], "test");
    const created = await orchestrator.createTask({ title: "wt", prompt: "hang here __stub_hang__", agent: "claude-code", workdir: repo, isolation: "worktree", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const id = created.task.id;
    const runId = await start(id);
    // The agent has the prompt (its transcript is not looked for: in a combined run the data folder can sit under /tmp, a link
    // to /private/tmp, and the stub names its transcript after the real path).
    await until(async () => stubIn(readStubLog(STUB_LOG)).some((m) => JSON.stringify(m).includes("hang here __stub_hang__")), 30_000, "the agent to get the prompt");
    await Bun.sleep(300);
    const task = (await tasks.get(id))!;
    const worktree = task.worktreePath!;
    expect(existsSync(worktree)).toBe(true);
    const hostId = await hostIdOf(runId);
    const hostPid = await hostPidOf(hostId);
    const agentPid = stubLaunches().at(-1)!.pid;
    let violation: string | null = null;
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        // the moment the worktree is gone, no process of the task may be left
        if (!existsSync(worktree) && (pidAlive(hostPid) || pidAlive(agentPid))) violation = "the worktree was removed while the host or agent still ran";
        await Bun.sleep(2);
      }
    })();
    await orchestrator.deleteTask(id);
    watching = false;
    await watcher;
    expect(violation).toBeNull();
    expect(pidAlive(hostPid) || pidAlive(agentPid)).toBe(false);
    expect(hostFilesOf(hostId)).toEqual([]);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("cards: rows, idempotence, withdrawal", () => {
  test("(f) the plan rows map to the modes: auto, manual approve, and Tell Claude what to change refuses", async () => {
    const id = await newTask("f-auto", "plan it __stub_plan__", "plan");
    await start(id);
    await until(async () => promptCardsOf(id).length === 1, 15_000, "the plan card");
    const card = promptCardsOf(id)[0]!;
    expect((await post(`/tmux-prompts/${card.id}/answer`, { key: card.choices[0]!.key })).status).toBe(200);
    await waitColumn(id, "review");
    const auto = answersSeen().at(-1)!;
    expect(auto.behavior).toBe("allow");
    expect(auto.updatedPermissions?.[0]?.mode).toBe("auto");
    await orchestrator.deleteTask(id);

    const id2 = await newTask("f-revise", "plan it __stub_plan__", "plan");
    await start(id2);
    await until(async () => promptCardsOf(id2).length === 1, 15_000, "the plan card");
    const card2 = promptCardsOf(id2)[0]!;
    expect((await post(`/tmux-prompts/${card2.id}/answer`, { key: card2.choices[2]!.key })).status).toBe(200);
    await until(async () => !(await runs.listForTask(id2)).some((r) => r.status === "running"), 20_000, "the revised turn to end");
    const revise = answersSeen().at(-1)!;
    expect(revise.behavior).toBe("deny");
    expect(revise.message).toBe(CLAUDE_REJECT_MESSAGE);
    await orchestrator.deleteTask(id2);
  }, 90_000);

  test("a plan card answered twice at once sends one command: the second answer is refused (409) or finds the card gone", async () => {
    const id = await newTask("f-twice", "plan it __stub_plan__", "plan");
    const runId = await start(id);
    await until(async () => promptCardsOf(id).length === 1, 15_000, "the plan card");
    const card = promptCardsOf(id)[0]!;
    const hostId = await hostIdOf(runId);
    const body = { key: card.choices[0]!.key };
    const [one, two] = await Promise.all([post(`/tmux-prompts/${card.id}/answer`, body), post(`/tmux-prompts/${card.id}/answer`, body)]);
    for (const r of [one, two]) expect([200, 409]).toContain(r.status);
    const results = await Promise.all([one, two].map(async (r) => ((await r.json().catch(() => ({}))) as { ok?: boolean }).ok === true));
    expect(results.filter(Boolean)).toHaveLength(1);
    await waitColumn(id, "review");
    expect(readRecords(DATA, hostId).filter((r) => r.k === "answered").length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("a card answered twice, and a late answer after the turn ended, send one command and the late one is refused", async () => {
    const id = await newTask("idem", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    const card = interactions.activeAskQuestionsForTask(id)[0]!;
    const hostId = await hostIdOf(runId);
    const answers = card.questions.map((q) => ({ selected: [q.options[0]!.label] }));
    const [one, two] = await Promise.all([post(`/ask-questions/${card.id}/answer`, { answers }), post(`/ask-questions/${card.id}/answer`, { answers })]);
    expect([one.status, two.status].filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    await waitColumn(id, "review");
    const late = await post(`/ask-questions/${card.id}/answer`, { answers });
    expect(((await late.json().catch(() => ({}))) as { ok?: boolean }).ok).not.toBe(true); // the card is gone: nothing was sent
    expect(readRecords(DATA, hostId).filter((r) => r.k === "answered").length).toBe(1);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("Stop withdraws the open cards of the host", async () => {
    const id = await newTask("stopcard", "ask me __stub_ask__", "ask");
    const runId = await start(id);
    await until(async () => interactions.activeAskQuestionsForTask(id).length === 1, 15_000, "the question card");
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await until(async () => (await runs.get(runId))?.status === "cancelled", 20_000, "the run to be cancelled");
    expect(interactions.activeAskQuestionsForTask(id).length).toBe(0);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

// -- code review fixes: M3, M4, M5, M6, S14, S19 on a real host ---------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("review M3: a background subagent's API error does not block a turn that ends normally", () => {
  test("the error of a Task subagent leaves the card Running, and the turn's own `ok` ends the run succeeded, in Review", async () => {
    const id = await newTask("m3", "hang here __stub_hang__");
    const runId = await start(id);
    await untilHanging(id);
    const session = driver.__sdkSessionForTest(id)!;
    const tailerModule = await import("./claude-session-tailer.ts");
    tailerModule.signalSubagentApiError(session.tailer, { subagentId: "sub-m3", detail: "HTTP 529 Overloaded", runId });
    await Bun.sleep(300);
    expect(await columnOf(id)).toBe("running"); // old code: blocked at once, and the run recorded failed at the turn
    await session.__injectRecordForTest(turnRecord({ uuids: [(await messagesOf(id))[0]!.id] }));
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the run to succeed");
    await waitColumn(id, "review");
    expect((await eventsOf(id, "status")).some((e) => e.includes("background agent hit an API error"))).toBe(true);
    await orchestrator.deleteTask(id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("review M4: a continuation run that was open when the core restarted is ended by its own turn", () => {
  test("a notification-origin turn after the restart settles the re-attached continuation run succeeded", async () => {
    const t = await idleTask("m4");
    appendNotification(t.session, "m4-task");
    await until(async () => (await runningRunOf(t.id)) !== null, 20_000, "the continuation run");
    const continuationRun = (await runningRunOf(t.id))!;
    await restartCore();
    const session = driver.__sdkSessionForTest(t.id)!;
    await until(async () => !session.replaying, 20_000, "the replay to finish");
    expect(session.runs.find((r) => r.runId === continuationRun)?.continuation).toBe(true); // old code: attached as a regular run
    await session.__injectRecordForTest(turnRecord({ uuids: [], origin: "task-notification" }));
    await until(async () => (await runs.get(continuationRun))?.status === "succeeded", 20_000, "the continuation run to succeed");
    await orchestrator.deleteTask(t.id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("idle sessions (docs/architecture/agent-host.md, \"Idle Claude sessions\")", () => {
  test("no idle clock: the host of a task in Review stays after its turn; moving it to Done ends it, and the next message resumes", async () => {
    const id = await newTask("idle1", "stay idle");
    const runId = await start(id);
    await waitColumn(id, "review");
    const hostId = await hostIdOf(runId);
    const pid = await hostPidOf(hostId);
    const session = driver.__sdkSessionForTest(id)!;
    await until(async () => session.idleSince !== null, 20_000, "the session to count as idle");
    await new Promise((r) => setTimeout(r, 1_000)); // the host's own idle check runs every second or less (FAST_HOST)
    expect(pidAlive(pid)).toBe(true); // old code, keep awake "While tasks are running": ended here
    await tasks.update(id, { column: "done" });
    driver.noteSdkTaskColumnChanged(id);
    await until(async () => !pidAlive(pid), 30_000, "the idle host to end");
    expect(readRecords(DATA, hostId).some((r) => r.k === "cmd" && (r as { type?: string }).type === "stop")).toBe(true);
    expect(await columnOf(id)).toBe("done"); // the card is not touched: the session ends, the task does not
    const launches = stubLaunches().length;
    expect((await orchestrator.sendInput(runId, "back again")).delivered).toBe(true);
    await until(async () => stubLaunches().length > launches, 30_000, "the next agent to start");
    expect((readStubLog(STUB_LOG).filter((e) => e.dir === "argv").at(-1)!.argv as string[]).some((a) => a.startsWith("--resume="))).toBe(true);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 120_000);

  test("a background command that ends gets Claude's turn about it, in Review and in Done (the release that ended claude with exit 143)", async () => {
    // The stub starts the follow-up turn 1.5 s after the task left the list, as a real claude can: in that gap the session reads idle.
    process.env.CLAUDE_STUB_NOTIFY_DELAY_MS = "1500";
    try {
      for (const column of ["review", "done"] as const) {
        const id = await newTask(`bg-${column}`, "__stub_bg_1500__ start a background command");
        const runId = await start(id);
        await waitColumn(id, "review");
        if (column === "done") {
          await tasks.update(id, { column: "done" });
          driver.noteSdkTaskColumnChanged(id);
        }
        const hostId = await hostIdOf(runId);
        await until(async () => (await runs.listForTask(id)).length >= 2, 30_000, "the follow-up turn's run"); // old code: the host was ended first
        await until(async () => (await runs.listForTask(id)).every((r) => r.status !== "running"), 30_000, "the follow-up to settle");
        expect((await runs.listForTask(id)).map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
        if (column === "review") expect(pidAlive(await hostPidOf(hostId))).toBe(true);
        await orchestrator.deleteTask(id);
      }
    } finally {
      delete process.env.CLAUDE_STUB_NOTIFY_DELAY_MS;
    }
  }, 120_000);

  test("a card moved to Done ends its idle session; one in Review keeps it", async () => {
    const keep = await newTask("idle2", "stay in review");
    const done = await newTask("idle3", "go to done");
    const keepRun = await start(keep);
    const doneRun = await start(done);
    await waitColumn(keep, "review");
    await waitColumn(done, "review");
    const keepPid = await hostPidOf(await hostIdOf(keepRun));
    const donePid = await hostPidOf(await hostIdOf(doneRun));
    await until(async () => driver.__sdkSessionForTest(done)?.idleSince != null, 20_000, "the session to count as idle");
    await tasks.update(done, { column: "done" });
    driver.noteSdkTaskColumnChanged(done);
    await until(async () => !pidAlive(donePid), 30_000, "the Done task's host to end");
    expect(pidAlive(keepPid)).toBe(true);
    await orchestrator.deleteTask(keep);
    await orchestrator.deleteTask(done);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("review M5: after /clear the next host resumes the new conversation", () => {
  test("the run that sent /clear holds the new session id; the host exits; the next message resumes it, not the one before /clear", async () => {
    const id = await newTask("m5", "before the clear");
    const runId = await start(id);
    await waitColumn(id, "review");
    const before = (await runs.get(runId))!.claudeSessionId;
    expect(before).toBeTruthy();
    expect((await orchestrator.sendInput(runId, "/clear")).delivered).toBe(true);
    await until(async () => (await runs.listForTask(id)).length === 2, 20_000, "the run that carries /clear");
    const cleared = (await runs.listForTask(id)).find((r) => r.id !== runId)!;
    await until(async () => {
      const now = (await runs.get(cleared.id))?.claudeSessionId;
      return !!now && now !== before;
    }, 30_000, "the new session id on the run that sent /clear"); // old code: it kept the id from before /clear
    const after = (await runs.get(cleared.id))!.claudeSessionId!;
    await waitColumn(id, "review");
    // the host exits (killed here: an idle session ended by its cap, Done or a quit is the same end), and the next message launches a new one
    const hostId = await hostIdOf(runId);
    process.kill(await hostPidOf(hostId), "SIGKILL");
    await until(async () => !(driver.__sdkSessionForTest(id)?.usable ?? false), 30_000, "the host to be gone");
    const launches = stubLaunches().length;
    expect((await orchestrator.sendInput(cleared.id, "after the host left")).delivered).toBe(true);
    await until(async () => stubLaunches().length > launches, 30_000, "the next agent to start");
    const argv = readStubLog(STUB_LOG).filter((e) => e.dir === "argv").at(-1)!.argv as string[];
    expect(argv).toContain(`--resume=${after}`);
    expect(argv).not.toContain(`--resume=${before}`);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 120_000);
});

describe.skipIf(WINDOWS_SKIP)("review M6: a pasted image reaches the agent, at the launch and in a message folded into a turn", () => {
  /** The `content` blocks of the user messages the stub received. */
  const blocksSeen = (): Array<Array<{ type: string; source?: { media_type?: string } }>> =>
    stubIn(readStubLog(STUB_LOG)).flatMap((m) => {
      const content = (m.message as { content?: unknown } | undefined)?.content;
      return m.type === "user" && Array.isArray(content) ? [content as Array<{ type: string; source?: { media_type?: string } }>] : [];
    });
  const png = (dir: string, name: string): string => {
    const file = path.join(dir, name);
    writeFileSync(file, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    return file;
  };

  test("the first prompt's image path is read by the host and sent as an image block; a follow-up folded into the running turn is too", async () => {
    const dir = workdir("m6img");
    const first = png(dir, "first.png");
    const second = png(dir, "second.png");
    const before = blocksSeen().length;
    const id = await newTask("m6", `look at this __stub_sleep_2500__\n\nReferenced files/folders:\n- ${first}`);
    const runId = await start(id);
    await until(async () => blocksSeen().length > before, 20_000, "the first message to reach the agent");
    expect(blocksSeen().at(-1)!.map((b) => b.type)).toEqual(["text", "image"]); // old code: text only, `[Image: source: …]` was all Claude got
    expect(blocksSeen().at(-1)![1]!.source?.media_type).toBe("image/png");
    // the turn is still working: this one folds into it
    const sent = await orchestrator.sendInput(runId, `and this one\n\nReferenced files/folders:\n- ${second}`);
    expect(sent.delivered).toBe(true);
    await until(async () => blocksSeen().length > before + 1, 20_000, "the folded message to reach the agent");
    expect(blocksSeen().at(-1)!.map((b) => b.type)).toEqual(["text", "image"]);
    await waitColumn(id, "review");
    await orchestrator.deleteTask(id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("review S14: a drain from outside does not read ahead of a replay", () => {
  test("while the session is replaying the release's drain reads nothing, so a later turn's lines stay with that turn; live it reads", async () => {
    const t = await idleTask("s14");
    const session = t.session;
    const state = session as unknown as { replayFinished: boolean };
    expect(state.replayFinished).toBe(true);
    appendFileSync(session.tailer.jsonlPath, `${JSON.stringify({ type: "assistant", uuid: crypto.randomUUID(), message: { role: "assistant", content: [{ type: "text", text: "a later turn's line" }] } })}\n`);
    state.replayFinished = false; // the boot replay is still running
    try {
      expect(session.replaying).toBe(true);
      expect(driver.drainSdkTranscript(t.id)).toBe(false); // old code: dispatched the line, whatever turn it belonged to
    } finally {
      state.replayFinished = true;
    }
    expect(driver.drainSdkTranscript(t.id)).toBe(true);
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("review S19: a live change made while the connection to the host is down is not dropped", () => {
  test("the model change is handed to the host's client, which sends it after the reconnect", async () => {
    const id = await newTask("s19", "start a job __stub_bg_20000__");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    const before = (await tasks.get(id))!;
    const after = { ...before, model: "sonnet-4.6" } as typeof before;
    await forceDisconnect(id);
    await orchestrator.reconcileTaskSession(id, before, after); // old code: "no session", and nothing was ever sent
    await until(async () => readStubLog(STUB_LOG).some((e) => e.dir === "in" && e.line.includes("set_model")), 20_000, "the host to pass the change on after the reconnect");
    expect(await orchestrator.cancelRun(runId)).toBe(true);
    await orchestrator.deleteTask(id);
  }, 90_000);
});
