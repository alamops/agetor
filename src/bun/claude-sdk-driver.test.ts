// T30 acceptance (docs/plans/agent-host-claude-sdk.md §3.3, §3.4, §7.2): a Claude task runs for real on an agent host.
// Integration: the real launcher, a real detached host, the real Agent SDK against the T24 `claude` stub, the real
// orchestrator and database. A core restart is simulated by disposing the driver's clients and calling the boot
// path again against the same hosts folder and database.
//
// Every Claude run is on a host (no switch); the data folder is a temp one, never ~/.agetor.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { CLAUDE_REJECT_MESSAGE } from "./claude-sdk-options.ts";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "csd-")));
const WANTED_DATA = path.join(ROOT, "data");
// `bun test` runs every file in one process and the data folder is fixed by the first import of the config: restore what this file changes.
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_API_PORT", "AGETOR_CLAUDE_BIN", "CLAUDE_STUB_READ_DELAY_MS", "CODEX_HOME"];
const SAVED_ENV = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const CONFIG = path.join(ROOT, "claude-config");
const STUB_LOG = path.join(ROOT, "stub.log");
mkdirSync(WANTED_DATA, { recursive: true });
mkdirSync(CONFIG, { recursive: true });
process.env.AGETOR_DATA_DIR = WANTED_DATA;
process.env.HOME = path.join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CONFIG;
process.env.CODEX_HOME = path.join(ROOT, "codex");
mkdirSync(process.env.CODEX_HOME, { recursive: true });
// An account that has been used: the login pre-flight reads `.claude.json`, and the stub has no `auth status` (unknown fails open).
writeFileSync(path.join(CONFIG, ".claude.json"), "{}");
process.env.CLAUDE_STUB_LOG = STUB_LOG;
process.env.CLAUDE_STUB_STEP_MS = "60";
delete process.env.AGETOR_CLAUDE_DRIVER; // every Claude run is on a host; only "fake" is a different driver
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.AGETOR_API_PORT = "4467";

// Other files of the same `bun test` process set their own values for these when they are loaded, which can be after this
// file's top level: take them back before each of this file's tests (beforeEach); afterAll hands back what was there before this file loaded.
const OURS = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const [k, v] of OURS) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const { claudeStubPath, readStubLog, stubIn } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
OURS.set("AGETOR_CLAUDE_BIN", process.env.AGETOR_CLAUDE_BIN);


const { pidAlive, waitUntil, readRecords } = await import("./host/host-test-util.ts");
const { dataDir: DATA } = await import("./db-path.ts");
OURS.set("AGETOR_DATA_DIR", DATA); // the folder the shared db.ts singleton really uses
const { tasks, runs, queuedInputs } = await import("./db-async.ts");
const { trust: trustSync } = await import("./db.ts");
const { startApiServer, API_TOKEN } = await import("./server.ts");
const { parseClaudeSignInStatus } = await import("../shared/types.ts");
const { claudeLimits: claudeLimitsForTest } = await import("./claude-sdk-options.ts");
const orchestrator = await import("./orchestrator.ts");
const driver = await import("./claude-sdk-driver.ts");
const interactions = await import("./interactions.ts");
/** The `tmux_prompt` cards (permission, plan, MCP link) a task has open. */
const promptCardsOf = (taskId: string) => interactions.listPendingForTask(taskId).filter((r): r is import("./interactions.ts").TmuxPromptRequest => r.kind === "tmux_prompt");
const registry = await import("./host/registry.ts");

driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

const workdirs: string[] = [];
function workdir(name: string): string {
  const d = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  workdirs.push(d);
  // A folder Claude was already trusted in: a run in a new one waits for the user's answer (§7.3, claude-trust).
  trustSync.add([d], "test");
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
  // One db.ts singleton serves every file of the run: when its sqlite lives in this file's data dir, `rmTestDataDir` keeps
  // it, and so must the rest of the cleanup (removing the folder under the open connection fails the files after this one
  // with SQLITE_IOERR_VNODE).
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  const removed = rmTestDataDir(DATA);
  const dataRoot = realpathSync(path.dirname(DATA)) === ROOT ? DATA : null;
  for (const entry of readdirSync(ROOT)) {
    if (!removed && dataRoot !== null && path.join(ROOT, entry) === dataRoot) continue;
    rmSync(path.join(ROOT, entry), { recursive: true, force: true });
  }
  if (removed) rmSync(ROOT, { recursive: true, force: true });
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
  // The start answers before the launch is done (a bounded spawn): the host's id is written when the launcher returns.
  const end = Date.now() + 10_000;
  for (;;) {
    const run = (await runs.get(runId)) as (Awaited<ReturnType<typeof runs.get>> & { hostId?: string | null }) | null;
    if (run?.hostId) return run.hostId;
    if (Date.now() > end) throw new Error(`run ${runId} has no host`);
    await Bun.sleep(20);
  }
}

async function start(id: string): Promise<string> {
  const res = await orchestrator.startTask(id);
  if ("error" in res) throw new Error(res.error);
  return res.runId;
}

/** A simulated core restart, NOT a crash: the driver's clients and tailers are dropped (the hosts keep running), then boot runs again in this same process. The real SIGKILL of a core is kill.it.test.ts and the kill-*.it.test.ts files. */
async function restartCore(opts: { release?: boolean } = {}): Promise<void> {
  driver.__disposeSdkDriverForTest();
  await orchestrator.reconcileOrphans();
  // `markBootReady()` is next in a real boot: a limit the replay found switches accounts only after it.
  if (opts.release !== false) orchestrator.releaseBootLimitSettlements();
}

/** The control responses the stub received (permission and plan answers), in order. */
function answersSeen(): Array<{ behavior?: string; message?: string; interrupt?: boolean; updatedPermissions?: Array<{ mode?: string }> }> {
  return stubIn(readStubLog(STUB_LOG)).flatMap((m) => {
    const r = (m.response as { response?: Record<string, unknown> } | undefined)?.response;
    return m.type === "control_response" && r && typeof r.behavior === "string" ? [r as never] : [];
  });
}

function stubTexts(): string {
  return JSON.stringify(readStubLog(STUB_LOG).filter((e) => e.dir === "out"));
}

async function trayTexts(taskId: string): Promise<string[]> {
  return ((await tasks.get(taskId))?.backlog ?? []).map((m) => m.text);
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

async function enqueueMessageForTest(taskId: string, prompt: string, source: "launch" | "turn" = "launch"): Promise<string> {
  const { enqueueMessage } = await import("./queued-inputs.ts");
  const row = await enqueueMessage({ taskId, harnessId: "claude-code", source, raw: prompt, expanded: prompt });
  if (!row) throw new Error("no task");
  return row.id;
}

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

/** Wait until the hanging tool call of a `__stub_hang__` turn is in the transcript. */
async function untilHanging(id: string): Promise<void> {
  await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 30_000, "the hanging tool call");
}

let injectedSeq = 1_000_000;
function turnRecord(extra: Record<string, unknown>): never {
  injectedSeq += 1;
  return { seq: injectedSeq, at: Date.now(), k: "turn", uuids: [], ok: true, ...extra } as never;
}

/**
 * Wait until a message sent during a turn is carried by the run (its id is in the run's `msgIds`). A test that injects the
 * host's `turn` record right after `sendInput` would otherwise race the fold: a turn that arrives before the message is on
 * the run ends the run the way rule 2 says, and the assertion about rule 3 or 4 would be about a different situation.
 */
async function untilFolded(session: NonNullable<ReturnType<typeof driver.__sdkSessionForTest>>, taskId: string, raw: string): Promise<void> {
  await until(async () => {
    const row = (await messagesOf(taskId)).find((m) => m.raw === raw);
    return row !== undefined && session.runs.some((r) => r.msgIds.has(row.id));
  }, 10_000, `"${raw}" to be folded into the run`);
}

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
    await session.__injectRecordForTest(turnRecord({ uuids: [first.id] }));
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
    await session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev: { ev: "limit", status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 } } as never);
    await session.__injectRecordForTest(turnRecord({ ok: false, error: "something unrelated to limits", uuids: [(await messagesOf(id))[0]!.id] }));
    await until(async () => (await runs.get(runId))?.status !== "running", 10_000, "the run to settle");
    const evs = await eventsOf(id, "status");
    expect(evs.some((e) => e.startsWith("harness-limit: ") && e.includes('"resetAtMs":1900000000000'))).toBe(true);
    await orchestrator.deleteTask(id);

    const id2 = await newTask("auth", "hang here __stub_hang__");
    const runId2 = await start(id2);
    await untilHanging(id2);
    const s2 = driver.__sdkSessionForTest(id2)!;
    await s2.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev: { ev: "auth", status: "required", message: "Please run /login to sign in" } } as never);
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

async function forceDisconnect(taskId: string): Promise<void> {
  const client = driver.__sdkSessionForTest(taskId)!.client as unknown as { conn: unknown; endConnection(c: unknown): void; connected: boolean };
  client.endConnection(client.conn);
  await until(async () => !client.connected, 2000, "the connection to drop");
}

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

async function hostPidOfRun(runId: string): Promise<number> {
  return hostPidOf(await hostIdOf(runId));
}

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
      await driver.__sdkSessionForTest(id)!.__injectRecordForTest({ seq: 7_000_001, at: Date.now(), k: "sdk", ev: { ev: "dropped", msg: first.id, reason: "ended" } } as never);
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

// ---------------------------------------------------------------------------------------------------------------------
// T42: what T33 found. Each test names the finding it pins; each was shown red against a broken copy of the code.
// ---------------------------------------------------------------------------------------------------------------------

function authedFetch(method: string, p: string): Promise<Response> {
  server ??= startApiServer() as unknown as { stop: () => void };
  return fetch(`${BASE}${p}`, { method, headers: { authorization: `Bearer ${API_TOKEN}` } });
}

/** The app-wide run-status events of one task, collected until `stop()`. */
function watchRunStatus(taskId: string): { seen: Array<{ status: string; reason?: string; runId: string }>; stop: () => void } {
  const seen: Array<{ status: string; reason?: string; runId: string }> = [];
  const off = orchestrator.subscribeGlobal((e) => {
    if (e.kind === "run-status" && e.taskId === taskId) seen.push({ status: e.status, ...(e.reason ? { reason: e.reason } : {}), runId: e.runId });
  });
  return { seen, stop: off };
}

async function backgroundOf(taskId: string): Promise<{ tasks: Array<{ id: string; ambient: boolean; type: string }>; wakeups: number }> {
  const res = await authedFetch("GET", `/tasks/${taskId}/background-tasks`);
  expect(res.status).toBe(200);
  return (await res.json()) as never;
}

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
    await expect(driver.spawnClaudeSdk({ ...(base as object), trustGrant: undefined } as never)).rejects.toThrow(/trust/);
    await expect(driver.spawnClaudeSdk({ ...(base as object), trustGrant: { forged: true } } as never)).rejects.toThrow(/trust/);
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
    const inject = (ev: object) => session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev } as never);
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

/**
 * The state a crash leaves while a trust card is open: the process is gone (the first start's wait ends, and with it the run
 * and the message's tray move a LIVE withdrawal makes), so the database is put back to what it was before: the run `running`
 * and awaiting the answer, the card's message `sending`, the card of this process gone.
 */
async function crashDuringTrustCard(taskId: string, runId: string): Promise<void> {
  const { db } = await import("./db.ts");
  const { trustCardId } = await import("./claude-cards.ts");
  const savedMessages = db.query("SELECT * FROM queued_inputs WHERE task_id = ?").all(taskId) as Array<Record<string, unknown>>;
  const savedBacklog = (db.query("SELECT backlog FROM tasks WHERE id = ?").get(taskId) as { backlog: string | null }).backlog;
  const { __testing } = await import("./claude-trust.ts");
  __testing.resetWaiters();
  await until(async () => (await runs.get(runId))?.status === "cancelled", 15_000, "the first start's wait to end");
  db.query("DELETE FROM queued_inputs WHERE task_id = ?").run(taskId);
  for (const row of savedMessages) {
    const cols = Object.keys(row);
    db.query(`INSERT INTO queued_inputs (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(cols.map((c) => row[c]) as never[]));
  }
  db.query("UPDATE tasks SET backlog = ? WHERE id = ?").run(savedBacklog, taskId);
  db.query("UPDATE runs SET status = 'running', ended_at = NULL, exit_code = NULL, awaiting_trust = 1 WHERE id = ?").run(runId);
  db.query("UPDATE tasks SET \"column\" = 'running', run_id = ? WHERE id = ?").run(runId, taskId);
  interactions.answerTmuxPrompt(trustCardId(runId), { key: "__external__" });
}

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
    await session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev: { ev: "tasks", tasks: [] } } as never);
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
    // Followed on the host that serves the task: the run names it, is still running, and no second agent started beside it.
    await until(async () => ((await runs.get(followUp)) as { hostId?: string | null }).hostId === hostId, 10_000, "the follow-up to name the task's host");
    expect((await runs.get(followUp))?.status).toBe("running");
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

describe.skipIf(WINDOWS_SKIP)("T42: the release after the last task waits for Claude's own answer (T33 long2: two 'succeeded' notifications)", () => {
  test("the end of the list with a turn starting right after releases nothing; the end of the list with the host idle releases once, after the grace", async () => {
    const id = await newTask("grace", "start a long job __stub_bg_300000__");
    const watch = watchRunStatus(id);
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 20_000, "the turn to end");
    expect(await columnOf(id)).toBe("running");
    const session = driver.__sdkSessionForTest(id)!;
    const inject = (ev: object) => session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev } as never);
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

// -- the wave 3d review: asks that wait for a run, the end of a turn re-decides a release, a hold raised during a release, ... --

/** The card id of a host's request. */
function cardOfReq(hostId: string, req: string): string {
  return driver.hostCardId(hostId, req);
}

function permissionAsk(req: string): never {
  return { seq: ++injectedSeq, at: Date.now(), k: "ask", req, kind: "permission", payload: { toolName: "Bash", displayName: "Bash", input: { command: `echo ${req}` } } } as never;
}

/** A task that ran one turn and is in Review with its host idle. */
async function idleTask(name: string): Promise<{ id: string; runId: string; hostId: string; session: NonNullable<ReturnType<typeof driver.__sdkSessionForTest>> }> {
  const id = await newTask(name, "say hello");
  const runId = await start(id);
  await waitColumn(id, "review");
  return { id, runId, hostId: await hostIdOf(runId), session: driver.__sdkSessionForTest(id)! };
}

/** A finished background task, as Claude writes it: the line that opens a continuation turn. */
function appendNotification(session: { tailer: { jsonlPath: string } }, taskTag: string): void {
  writeFileSync(
    session.tailer.jsonlPath,
    readFileSync(session.tailer.jsonlPath, "utf8") +
      JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), content: `<task-notification>\n<task-id>${taskTag}</task-id>\n<status>completed</status>\n<summary>${taskTag} finished</summary>\n</task-notification>` }) +
      "\n",
  );
}

async function runningRunOf(taskId: string): Promise<string | null> {
  return (await runs.listForTask(taskId)).find((r) => r.status === "running")?.id ?? null;
}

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
    await t.session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "ask-gone", req: "park-gone" } as never);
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
    await session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev: { ev: "tasks", tasks: [] } } as never);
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
      await session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "sdk", ev: { ev: "tasks", tasks: [] } } as never);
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
      void session.__injectRecordForTest({ seq: ++injectedSeq, at: Date.now(), k: "err", line: "[host] stop-task failed: no such task" } as never);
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
    await expect(driver.__launchHostWhenFreeForTest(args, fake, { sleep: async () => {} })).rejects.toBeInstanceOf(LaunchCancelledError);
    expect(calls).toBe(3);
  });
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
    // the host exits (killed here: the 30 s idle exit is the same end), and the next message launches a new one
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
