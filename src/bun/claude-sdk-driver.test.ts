// T30 acceptance (docs/plans/agent-host-claude-sdk.md §3.3, §3.4, §7.2): a Claude task runs for real on an agent host.
// Integration: the real launcher, a real detached host, the real Agent SDK against the T24 `claude` stub, the real
// orchestrator and database. A core restart is simulated by disposing the driver's clients and calling the boot
// path again against the same hosts folder and database.
//
// AGETOR_CLAUDE_DRIVER=sdk is the test-only switch (T60 removes it); the data folder is a temp one, never ~/.agetor.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "csd-")));
const WANTED_DATA = path.join(ROOT, "data");
// `bun test` runs every file in one process and the data folder is fixed by the first import of the config: restore what this file changes.
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_API_PORT", "AGETOR_CLAUDE_BIN", "CLAUDE_STUB_READ_DELAY_MS"];
const SAVED_ENV = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const CONFIG = path.join(ROOT, "claude-config");
const STUB_LOG = path.join(ROOT, "stub.log");
mkdirSync(WANTED_DATA, { recursive: true });
mkdirSync(CONFIG, { recursive: true });
process.env.AGETOR_DATA_DIR = WANTED_DATA;
process.env.HOME = path.join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CONFIG;
// An account that has been used: the login pre-flight reads `.claude.json`, and the stub has no `auth status` (unknown fails open).
writeFileSync(path.join(CONFIG, ".claude.json"), "{}");
process.env.CLAUDE_STUB_LOG = STUB_LOG;
process.env.CLAUDE_STUB_STEP_MS = "60";
process.env.AGETOR_CLAUDE_DRIVER = "sdk";
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.AGETOR_API_PORT = "4467";

const { claudeStubPath, readStubLog, stubIn } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();

const { pidAlive, waitUntil, readRecords } = await import("./host/host-test-util.ts");
const { dataDir: DATA } = await import("./db-path.ts");
const { tasks, runs, queuedInputs } = await import("./db-async.ts");
const { startApiServer, API_TOKEN } = await import("./server.ts");
const orchestrator = await import("./orchestrator.ts");
const driver = await import("./claude-sdk-driver.ts");
const interactions = await import("./interactions.ts");
const registry = await import("./host/registry.ts");

driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

const workdirs: string[] = [];
function workdir(name: string): string {
  const d = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  workdirs.push(d);
  return d;
}

let server: { stop: () => void } | null = null;
const BASE = "http://127.0.0.1:4467";
function post(p: string, body: unknown): Promise<Response> {
  server ??= startApiServer() as unknown as { stop: () => void };
  return fetch(`${BASE}${p}`, { method: "POST", headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
}

afterAll(async () => {
  server?.stop();
  driver.__disposeSdkDriverForTest();
  for (const id of await registry.listHosts(DATA).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
    await registry.stopHost(DATA, id, { force: true }).catch(() => undefined);
  }
  for (const [k, v] of SAVED_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(ROOT, { recursive: true, force: true });
});

async function newTask(title: string, prompt: string, mode: string | null = "bypass"): Promise<string> {
  const created = await orchestrator.createTask({ title, prompt, agent: "claude-code", workdir: workdir("w"), isolation: "none", model: "haiku-4.5", effort: "low", mode });
  if ("error" in created) throw new Error(created.error);
  return created.task.id;
}

async function columnOf(taskId: string): Promise<string | undefined> {
  return (await tasks.get(taskId))?.column;
}

/** `waitUntil` takes a synchronous predicate: this one polls an async one. */
async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

async function waitColumn(taskId: string, column: string, ms = 20_000): Promise<void> {
  await until(async () => (await columnOf(taskId)) === column && !(await runs.listForTask(taskId)).some((r) => r.status === "running"), ms, `${taskId} in ${column}`).catch(async (e) => {
    throw new Error(`${(e as Error).message} (column ${await columnOf(taskId)}, runs ${JSON.stringify((await runs.listForTask(taskId)).map((r) => [r.id.slice(0, 6), r.status]))})`);
  });
}

async function eventsOf(taskId: string, stream?: string): Promise<string[]> {
  const out: string[] = [];
  for (const r of await runs.listForTask(taskId)) {
    for (const e of await runs.events(r.id)) if (!stream || e.stream === stream) out.push(e.data);
  }
  return out;
}


/** What the stub saw, per launch: `argv` lines of the shared log. */
function stubLaunches(): Array<{ pid: number; argv: string[] }> {
  // `claude --version` probes (the harness checks) log an argv line too: only a stream session is a launch
  return readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [{ pid: e.pid, argv: e.argv }] : []));
}

async function hostIdOf(runId: string): Promise<string> {
  const run = (await runs.get(runId)) as (Awaited<ReturnType<typeof runs.get>> & { hostId?: string | null }) | null;
  if (!run?.hostId) throw new Error(`run ${runId} has no host`);
  return run.hostId;
}

async function start(id: string): Promise<string> {
  const res = await orchestrator.startTask(id);
  if ("error" in res) throw new Error(res.error);
  return res.runId;
}

/** A simulated core restart: the driver's clients and tailers are dropped (the hosts keep running), then boot runs again. */
async function restartCore(): Promise<void> {
  driver.__disposeSdkDriverForTest();
  await orchestrator.reconcileOrphans();
}

async function messagesOf(taskId: string): Promise<Array<{ id: string; state: string; raw: string; attempts: number }>> {
  const rows = await queuedInputs.listByState(["queued", "sending", "delivered", "uncertain"]);
  return rows.filter((r) => r.taskId === taskId).map((r) => ({ id: r.id, state: r.state, raw: r.raw, attempts: r.attempts }));
}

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

async function enqueueMessageForTest(taskId: string, prompt: string): Promise<string> {
  const { enqueueMessage } = await import("./queued-inputs.ts");
  const row = await enqueueMessage({ taskId, harnessId: "claude-code", source: "launch", raw: prompt, expanded: prompt });
  if (!row) throw new Error("no task");
  return row.id;
}

describe.skipIf(WINDOWS_SKIP)("cards, restart, stop and delete", () => {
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
    await until(async () => interactions.activeTmuxPromptsForTask(id).length === 1, 15_000, "the permission card");
    const card = interactions.activeTmuxPromptsForTask(id)[0]!;
    expect(card.choices.map((c) => c.label)[0]).toBe("Yes");
    expect(card.choices[card.choices.length - 1]!.label).toBe("No");
    const yes = card.choices[0]!.key;
    expect((await post(`/tmux-prompts/${card.id}/answer`, { key: yes })).status).toBe(200);
    await waitColumn(id, "review");
    expect((await eventsOf(id)).join("\n")).toContain("stub reply");

    const second = await orchestrator.sendInput(runId, "again __stub_perm__");
    expect(second.delivered).toBe(true);
    await until(async () => interactions.activeTmuxPromptsForTask(id).length === 1, 15_000, "the second permission card");
    const card2 = interactions.activeTmuxPromptsForTask(id)[0]!;
    const no = card2.choices[card2.choices.length - 1]!.key;
    expect((await post(`/tmux-prompts/${card2.id}/answer`, { key: no })).status).toBe(200);
    await until(async () => !(await runs.listForTask(id)).some((r) => r.status === "running"), 20_000, "the refused turn to end");
    const hostId = await hostIdOf((await runs.listForTask(id))[0]!.id);
    const answered = readRecords(DATA, hostId).filter((r) => r.k === "answered");
    expect(answered.length).toBe(2);
    await orchestrator.deleteTask(id);
  }, 60_000);

  test("(f) a plan card has the three rows and approval continues the turn", async () => {
    const id = await newTask("f", "plan it __stub_plan__", "plan");
    await start(id);
    await until(async () => interactions.activeTmuxPromptsForTask(id).length === 1, 15_000, "the plan card");
    const card = interactions.activeTmuxPromptsForTask(id)[0]!;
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

function hostFilesOf(hostId: string): string[] {
  const dir = path.join(DATA, "hosts");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(hostId)) : [];
}

async function hostPidOf(hostId: string): Promise<number> {
  const st = registry.readHostState(DATA, hostId);
  if (st.kind !== "ok") throw new Error(`no state file for host ${hostId}`);
  return st.state.host.pid;
}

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
    process.kill(hostPid, "SIGKILL");
    await until(async () => (await runs.get(runId))?.status === "failed", 30_000, "the run to fail");
    expect((await eventsOf(id)).join("\n")).toMatch(/agent host stopped unexpectedly|session ended/);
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
    driver.__disposeSdkDriverForTest();
    process.kill(hostPid, "SIGKILL");
    await until(async () => !pidAlive(hostPid), 10_000, "the host to die");
    await restartCore();
    await until(async () => (await runs.get(runId))?.status === "orphaned", 20_000, "the run to be orphaned");
    expect(await columnOf(id)).toBe("ready");
    await until(async () => hostFilesOf(hostId).length === 0, 15_000, "the dead host's files to be deleted");
    await orchestrator.deleteTask(id);
  }, 60_000);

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
