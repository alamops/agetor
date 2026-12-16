// T82: rules of how a Claude turn ends on an agent host (docs/plans/agent-host-claude-sdk.md §3.4, §7.8) that the first
// driver test file does not pin: the usage-limit signal of a failed turn (when it is raised, when it is dropped), the
// plain API-error end, and where the transcript cursor of a resumed conversation starts.
//
// Same harness as claude-sdk-driver-test-util.ts: the real launcher, a real detached host, the real Agent SDK against the
// `claude` stub, the real orchestrator and database; the host's records the stub cannot produce on demand (a rejected
// rate limit, a failed turn) are injected through `__injectRecordForTest`. The data folder is a temp one, never ~/.agetor.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "csdr-")));
const WANTED_DATA = path.join(ROOT, "data");
// `bun test` runs every file in one process and the data folder is fixed by the first import of the config: restore what this file changes.
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_API_PORT", "AGETOR_CLAUDE_BIN", "CODEX_HOME"];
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
delete process.env.AGETOR_CLAUDE_DRIVER;
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
// The API port is fixed by the first import of the config in a `bun test` process: the same one claude-sdk-driver-test-util.ts sets, whichever file loads first.
process.env.AGETOR_API_PORT = "4467";

// Other files of the same `bun test` process set their own values when they load, which can be after this file's top
// level: take them back before each of this file's tests.
const OURS = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const [k, v] of OURS) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const { claudeStubPath } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
OURS.set("AGETOR_CLAUDE_BIN", process.env.AGETOR_CLAUDE_BIN);

const { dataDir: DATA } = await import("./db-path.ts");
OURS.set("AGETOR_DATA_DIR", DATA); // the folder the shared db.ts singleton really uses
const { tasks, runs, queuedInputs } = await import("./db-async.ts");
const { trust: trustSync } = await import("./db.ts");
const orchestrator = await import("./orchestrator.ts");
const driver = await import("./claude-sdk-driver.ts");
const registry = await import("./host/registry.ts");
const { readStubLog } = await import("./fixtures/claude/index.ts");

driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

afterAll(async () => {
  driver.__disposeSdkDriverForTest();
  for (const id of await registry.listHosts(DATA).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
    await registry.stopHost(DATA, id, { force: true }).catch(() => undefined);
  }
  for (const [k, v] of SAVED_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // One db.ts singleton serves every file of the run: when its sqlite lives in this file's data dir, `rmTestDataDir` keeps it,
  // and so must the rest of the cleanup.
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  const removed = rmTestDataDir(DATA);
  const dataRoot = realpathSync(path.dirname(DATA)) === ROOT ? DATA : null;
  for (const entry of readdirSync(ROOT)) {
    if (!removed && dataRoot !== null && path.join(ROOT, entry) === dataRoot) continue;
    rmSync(path.join(ROOT, entry), { recursive: true, force: true });
  }
  if (removed) rmSync(ROOT, { recursive: true, force: true });
});

function workdir(name: string): string {
  const d = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  // A folder Claude was already trusted in: a run in a new one waits for the user's answer.
  trustSync.add([d], "test");
  return d;
}

async function newTask(title: string, prompt: string): Promise<string> {
  const created = await orchestrator.createTask({ title, prompt, agent: "claude-code", workdir: workdir("w"), isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in created) throw new Error(created.error);
  return created.task.id;
}

/** `waitUntil` for an async predicate: polls without a fixed pause longer than one poll step. */
async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

async function start(id: string): Promise<string> {
  const res = await orchestrator.startTask(id);
  if ("error" in res) throw new Error(res.error);
  return res.runId;
}

async function eventsOfRun(runId: string, stream?: string): Promise<string[]> {
  return (await runs.events(runId)).filter((e) => !stream || e.stream === stream).map((e) => e.data);
}

async function eventsOfTask(taskId: string): Promise<string[]> {
  const out: string[] = [];
  for (const r of await runs.listForTask(taskId)) out.push(...(await eventsOfRun(r.id)));
  return out;
}

async function messagesOf(taskId: string): Promise<Array<{ id: string; state: string; raw: string }>> {
  const rows = await queuedInputs.listByState(["queued", "sending", "delivered", "uncertain"]);
  return rows.filter((r) => r.taskId === taskId).map((r) => ({ id: r.id, state: r.state, raw: r.raw }));
}

/** Wait until the hanging tool call of a `__stub_hang__` turn is in the transcript: the turn is open and quiet. */
async function untilHanging(id: string): Promise<void> {
  await until(async () => (await eventsOfTask(id)).some((e) => e.includes("Bash") || e.includes("Read")), 30_000, "the hanging tool call");
}

let injectedSeq = 2_000_000;
type Session = NonNullable<ReturnType<typeof driver.__sdkSessionForTest>>;
function inject(session: Session, record: Record<string, unknown>): Promise<void> {
  injectedSeq += 1;
  return session.__injectRecordForTest({ seq: injectedSeq, at: Date.now(), ...record } as never);
}
const limitEvent = (session: Session, ev: Record<string, unknown>) => inject(session, { k: "sdk", ev: { ev: "limit", ...ev } });
const turnRecord = (session: Session, extra: Record<string, unknown>) => inject(session, { k: "turn", uuids: [], ok: true, ...extra });

/** Start a task whose turn hangs, and hand back what a test needs to end its turn the way the host would. */
async function hangingRun(title: string): Promise<{ id: string; runId: string; session: Session; firstMessage: string }> {
  const id = await newTask(title, "hang here __stub_hang__");
  const runId = await start(id);
  await untilHanging(id);
  const session = driver.__sdkSessionForTest(id)!;
  return { id, runId, session, firstMessage: (await messagesOf(id))[0]!.id };
}

/** The status lines of a run that settled, after waiting for it to end. */
async function statusOfEndedRun(runId: string): Promise<string[]> {
  await until(async () => (await runs.get(runId))?.status !== "running", 20_000, "the run to end");
  return eventsOfRun(runId, "status");
}

/**
 * A message sent after a run ended starts the task's next run. Wait until that run is open on the session that carries it
 * and hand back what a test needs to end its turn.
 */
async function secondRun(first: { id: string; runId: string }, raw: string): Promise<{ runId: string; session: Session; messageId: string }> {
  const sent = await orchestrator.sendInput(first.runId, raw);
  expect(sent.delivered).toBe(true);
  await until(async () => (await runs.listForTask(first.id)).length === 2, 30_000, "a second run");
  const second = (await runs.listForTask(first.id)).find((r) => r.id !== first.runId)!;
  await until(async () => (driver.__sdkSessionForTest(first.id)?.runs ?? []).some((r) => r.runId === second.id), 30_000, "the second run on the task's session");
  const messageId = (await messagesOf(first.id)).find((m) => m.raw === raw)!.id;
  return { runId: second.id, session: driver.__sdkSessionForTest(first.id)!, messageId };
}

const limitLines = (status: string[]) => status.filter((s) => s.startsWith("harness-limit: "));
const apiErrorLines = (status: string[]) => status.filter((s) => s.startsWith("api error: "));

describe.skipIf(WINDOWS_SKIP)("T82: the usage-limit signal of a failed turn", () => {
  test("a limit that was rejected and then allowed again is no limit: the failed turn is a plain API error", async () => {
    const t = await hangingRun("lim-allowed");
    await limitEvent(t.session, { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 });
    await limitEvent(t.session, { status: "allowed", rateLimitType: "five_hour" });
    await turnRecord(t.session, { ok: false, error: "overloaded", uuids: [t.firstMessage] });
    const status = await statusOfEndedRun(t.runId);
    expect(limitLines(status)).toEqual([]);
    expect(apiErrorLines(status)).toEqual(["api error: overloaded"]);
    expect((await runs.get(t.runId))?.status).toBe("failed");
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("the reset time is read as seconds or as milliseconds, and a limit with none says so", async () => {
    const seconds = await hangingRun("lim-seconds");
    await limitEvent(seconds.session, { status: "rejected", rateLimitType: "seven_day", resetsAt: 1_900_000_000 });
    await turnRecord(seconds.session, { ok: false, error: "limit reached", uuids: [seconds.firstMessage] });
    const s = limitLines(await statusOfEndedRun(seconds.runId));
    expect(s.length).toBe(1);
    expect(JSON.parse(s[0]!.slice("harness-limit: ".length))).toMatchObject({ reason: "quota", resetAtMs: 1_900_000_000_000, source: "claude-sdk", message: "limit reached" });
    await orchestrator.deleteTask(seconds.id);

    const millis = await hangingRun("lim-millis");
    await limitEvent(millis.session, { status: "rejected", rateLimitType: "seven_day", resetsAt: 1_900_000_000_000 });
    await turnRecord(millis.session, { ok: false, error: "limit reached", uuids: [millis.firstMessage] });
    const m = limitLines(await statusOfEndedRun(millis.runId));
    expect(JSON.parse(m[0]!.slice("harness-limit: ".length)).resetAtMs).toBe(1_900_000_000_000);
    await orchestrator.deleteTask(millis.id);

    const none = await hangingRun("lim-none");
    await limitEvent(none.session, { status: "rejected", rateLimitType: "overage" });
    await turnRecord(none.session, { ok: false, error: "limit reached", uuids: [none.firstMessage] });
    const n = limitLines(await statusOfEndedRun(none.runId));
    expect(JSON.parse(n[0]!.slice("harness-limit: ".length)).resetAtMs).toBeNull();
    await orchestrator.deleteTask(none.id);
  }, 120_000);

  test("a rejected limit ends with the turn it was raised in: the next failed turn is not blamed on the quota", async () => {
    const t = await hangingRun("lim-leak");
    await limitEvent(t.session, { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 });
    await turnRecord(t.session, { ok: false, error: "first failure", uuids: [t.firstMessage] });
    expect(limitLines(await statusOfEndedRun(t.runId)).length).toBe(1);

    // A second run, whose turn hangs: the session that carries it is whichever one the task has now.
    const second = await secondRun(t, "second turn __stub_hang__");
    await turnRecord(second.session, { ok: false, error: "second failure", uuids: [second.messageId] });
    const status = await statusOfEndedRun(second.runId);
    expect(limitLines(status)).toEqual([]);
    expect(apiErrorLines(status)).toEqual(["api error: second failure"]);
    await orchestrator.deleteTask(t.id);
  }, 90_000);

  test("a rejected limit does not outlive a turn that succeeded: a later failure is not blamed on the quota", async () => {
    const t = await hangingRun("lim-ok");
    // The host reported a rejection, yet the turn went through (one window was rejected, the request still ran).
    await limitEvent(t.session, { status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 });
    await turnRecord(t.session, { ok: true, uuids: [t.firstMessage] });
    await until(async () => (await runs.get(t.runId))?.status === "succeeded", 20_000, "the first run to succeed");

    const second = await secondRun(t, "second turn __stub_hang__");
    await turnRecord(second.session, { ok: false, error: "unrelated failure", uuids: [second.messageId] });
    const status = await statusOfEndedRun(second.runId);
    expect(limitLines(status)).toEqual([]);
    expect(apiErrorLines(status)).toEqual(["api error: unrelated failure"]);
    await orchestrator.deleteTask(t.id);
  }, 90_000);
});

describe.skipIf(WINDOWS_SKIP)("T82: how a failed turn ends", () => {
  test("a failed turn with no limit and no sign-in problem is the host's error text as an API error, the run failed and the card blocked", async () => {
    const t = await hangingRun("plain-fail");
    await turnRecord(t.session, { ok: false, error: "the model is overloaded", uuids: [t.firstMessage] });
    const status = await statusOfEndedRun(t.runId);
    expect(apiErrorLines(status)).toEqual(["api error: the model is overloaded"]);
    expect(limitLines(status)).toEqual([]);
    expect((await runs.get(t.runId))?.status).toBe("failed");
    expect((await tasks.get(t.id))?.column).toBe("blocked");
    expect((await messagesOf(t.id)).find((m) => m.id === t.firstMessage)?.state).toBe("delivered");
    await orchestrator.deleteTask(t.id);
  }, 60_000);

  test("a failed turn that carries no text says that the turn failed", async () => {
    const t = await hangingRun("fail-no-text");
    await turnRecord(t.session, { ok: false, uuids: [t.firstMessage] });
    expect(apiErrorLines(await statusOfEndedRun(t.runId))).toEqual(["api error: the turn failed"]);
    await orchestrator.deleteTask(t.id);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("T82: where the transcript cursor of a new host starts", () => {
  /** The arguments of a start that reach `launchOptions`, and a transcript file with two lines in it. */
  async function resumedStart(resume: boolean): Promise<{ args: never; transcript: string; sizeBefore: number }> {
    const { jsonlPathFor } = await import("./claude-session-path.ts");
    const cwd = workdir("park");
    const sessionId = crypto.randomUUID();
    const transcript = jsonlPathFor(cwd, sessionId, CONFIG);
    mkdirSync(path.dirname(transcript), { recursive: true });
    writeFileSync(transcript, `${JSON.stringify({ type: "user", uuid: "old-1" })}\n${JSON.stringify({ type: "assistant", uuid: "old-2" })}\n`);
    const args = { taskId: "t-park", runId: "r-park", messageId: "m", prompt: "p", cwd, claudeBin: "/bin/true", env: {}, envConfigDir: null, readConfigDir: CONFIG, session: { id: sessionId, resume }, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {} } as never;
    return { args, transcript, sizeBefore: statSync(transcript).size };
  }

  test("a resumed conversation starts reading where the transcript ended before the host started, not after the agent's first lines", async () => {
    const { args, transcript, sizeBefore } = await resumedStart(true);
    const launch = (async () => {
      // The host sends the first message as soon as its agent is up: the agent writes before the launch returns.
      appendFileSync(transcript, `${JSON.stringify({ type: "assistant", uuid: "first-line-of-the-new-turn" })}\n`);
      return { id: "h-park", outcome: "launched" } as never;
    }) as never;
    const { launched, parkAt } = await driver.launchHostParked(args, launch);
    expect((launched as { id: string }).id).toBe("h-park");
    expect(statSync(transcript).size).toBeGreaterThan(sizeBefore);
    expect(parkAt).toBe(sizeBefore);
  });

  test("a new conversation is read from its first byte, and a launch that is tried again samples the file again", async () => {
    const fresh = await resumedStart(false);
    const none = await driver.launchHostParked(fresh.args, (async () => ({ id: "h-fresh", outcome: "launched" })) as never);
    expect(none.parkAt).toBe(0);

    const { HostLaunchRefusedError } = await import("./host/launcher.ts");
    const { args, transcript, sizeBefore } = await resumedStart(true);
    let tries = 0;
    const launch = (async () => {
      tries += 1;
      if (tries === 1) {
        // The host that was in the way wrote its last lines while this start waited for it to leave.
        appendFileSync(transcript, `${JSON.stringify({ type: "assistant", uuid: "dying-line" })}\n`);
        throw new HostLaunchRefusedError("host-unverified", null);
      }
      return { id: "h-second", outcome: "launched" } as never;
    }) as never;
    const { parkAt } = await driver.launchHostParked(args, launch, { sleep: async () => {}, now: () => 0 });
    expect(tries).toBe(2);
    expect(parkAt).toBe(statSync(transcript).size);
    expect(parkAt).toBeGreaterThan(sizeBefore);
  });
});

describe.skipIf(WINDOWS_SKIP)("T82: a resumed conversation", () => {
  test("a turn on a host that resumes a finished conversation shows everything the new agent writes, from its first line on", async () => {
    const id = await newTask("resume-park", "first turn");
    const runId = await start(id);
    await until(async () => (await runs.get(runId))?.status === "succeeded", 30_000, "the first run to succeed");
    expect((await eventsOfTask(id)).join("\n")).toContain("stub reply: first turn");

    // The host dies with the conversation idle; the next message resumes it on a new host (`--resume`).
    const run = (await runs.get(runId)) as { hostId?: string | null } | null;
    const state = registry.readHostState(DATA, run!.hostId!);
    if (state.kind !== "ok") throw new Error("no state file for the first host");
    process.kill(state.state.host.pid, "SIGKILL");
    await until(async () => !(driver.__sdkSessionForTest(id)?.usable ?? false), 30_000, "the dead host to be noticed");

    const sent = await orchestrator.sendInput(runId, "second turn __stub_hang__");
    expect(sent.delivered).toBe(true);
    await until(async () => (await runs.listForTask(id)).length === 2, 30_000, "a second run");
    const second = (await runs.listForTask(id)).find((r) => r.id !== runId)!;
    // The agent starts on the message at once, so its first lines (the tool call it hangs on) can be in the transcript before
    // the core has returned from the launch: they are this run's output, and the first turn's lines are not.
    await until(async () => (await eventsOfRun(second.id)).some((e) => e.includes("Bash") || e.includes("Read")), 30_000, "the second turn's hanging tool call");
    expect((await runs.get(second.id))?.status).toBe("running");
    expect((await eventsOfRun(second.id, "status")).filter((s) => s === "turn complete")).toEqual([]);
    expect((await eventsOfRun(second.id)).join("\n")).not.toContain("stub reply: first turn");
    expect(readStubLog(STUB_LOG).some((e) => e.dir === "argv" && e.argv.some((a: string) => a.startsWith("--resume=")))).toBe(true);
    await orchestrator.cancelRun(second.id);
    await orchestrator.deleteTask(id);
  }, 120_000);
});
