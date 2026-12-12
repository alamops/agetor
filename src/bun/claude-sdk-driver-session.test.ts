// Code review of the Claude agent-host driver (docs/plans/agent-host-claude-sdk.md §3.4, §3.6, §7.4): the rules of how a turn
// is matched to a run, replay, Stop and the launch, pinned on a bare `SdkSession`: no host process, no `claude`. The session is
// built the way boot builds it (`replay: true`) or the way a launch does (`replay: false`), its transcript is a file the test
// writes, and the host's records are handed to `__injectRecordForTest`, so a test says exactly which line was on disk when which
// record was handled. The real-host flows of the same findings are in claude-sdk-driver.test.ts.
//
// The data folder, HOME, CLAUDE_CONFIG_DIR and CODEX_HOME are temp ones, never ~/.agetor.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "csds-")));
const WANTED_DATA = path.join(ROOT, "data");
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_API_PORT", "AGETOR_HARNESS_AUTO_ENABLE"];
const SAVED_ENV = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const CONFIG = path.join(ROOT, "claude-config");
mkdirSync(WANTED_DATA, { recursive: true });
mkdirSync(CONFIG, { recursive: true });
process.env.AGETOR_DATA_DIR = WANTED_DATA;
process.env.HOME = path.join(ROOT, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CONFIG;
process.env.CODEX_HOME = path.join(ROOT, "codex");
mkdirSync(process.env.CODEX_HOME, { recursive: true });
process.env.AGETOR_API_PORT = "4467";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";

const OURS = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const [k, v] of OURS) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const { dataDir: DATA } = await import("./db-path.ts");
OURS.set("AGETOR_DATA_DIR", DATA); // the folder the shared db.ts singleton really uses
await import("./db.ts");
await import("./orchestrator.ts"); // the driver's hooks are the orchestrator's: a session with no orchestrator behind it is not what boot builds
const driver = await import("./claude-sdk-driver.ts");
const { jsonlPathFor } = await import("./claude-session-path.ts");
const tailer = await import("./claude-session-tailer.ts");
const { CLAUDE_API_ERROR_STATUS_PREFIX } = await import("./claude-transcript.ts");
const { CLAUDE_SIGN_IN_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");

afterAll(async () => {
  for (const s of opened) s.disposeWithoutStopping();
  for (const [k, v] of SAVED_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  const removed = rmTestDataDir(DATA);
  const dataRoot = realpathSync(path.dirname(DATA)) === ROOT ? DATA : null;
  for (const entry of readdirSync(ROOT)) {
    if (!removed && dataRoot !== null && path.join(ROOT, entry) === dataRoot) continue;
    rmSync(path.join(ROOT, entry), { recursive: true, force: true });
  }
  if (removed) rmSync(ROOT, { recursive: true, force: true });
});

// -- a bare session -------------------------------------------------------------------------------------------------------------

type Session = InstanceType<typeof driver.SdkSession>;
const opened: Session[] = [];
let seq = 5_000_000;

interface Bare {
  session: Session;
  file: string;
  sessionId: string;
  cwd: string;
  /** Append transcript lines, as Claude writes them. */
  write(...lines: object[]): void;
  /** Hand the session a record of the host's log. */
  record(r: Record<string, unknown>): Promise<void>;
  /** Add a run and collect what it says. */
  run(runId: string, msgId: string | null, extra?: { continuation?: boolean; msgIds?: string[] }): { agent: ReturnType<Session["addRun"]>["agent"]; entry: ReturnType<Session["addRun"]>["entry"]; chunks: Array<{ stream: string; data: string; uuid?: string }>; settled: () => boolean; code: () => number | undefined };
}

function bare(replay: boolean): Bare {
  const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
  const sessionId = crypto.randomUUID();
  const file = jsonlPathFor(cwd, sessionId, CONFIG);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  const session = new driver.SdkSession({ taskId: `bare-${sessionId}`, hostId: "0123456789ab", cwd, sessionId, readConfigDir: CONFIG, replay, parkAt: 0, seen: new Set() });
  opened.push(session);
  return {
    session,
    file,
    sessionId,
    cwd,
    write: (...lines) => appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join("")),
    record: (r) => session.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...r } as never),
    run: (runId, msgId, extra = {}) => {
      const chunks: Array<{ stream: string; data: string; uuid?: string }> = [];
      const { agent, entry } = session.addRun({ runId, msgId, onChunk: (stream, data, uuid) => chunks.push({ stream, data, ...(uuid ? { uuid } : {}) }), ...extra });
      let code: number | undefined;
      void agent.done.then((c) => (code = c), () => undefined);
      return { agent, entry, chunks, settled: () => entry.settled, code: () => code };
    },
  };
}

const user = (uuid: string, text = "a message") => ({ type: "user", uuid, message: { role: "user", content: text } });
const queued = (sourceUuid: string) => ({ type: "attachment", uuid: crypto.randomUUID(), attachment: { type: "queued_command", source_uuid: sourceUuid, prompt: "folded" } });
const cmd = (msg: string) => ({ k: "cmd", id: msg, type: "prompt", msg });
const turn = (extra: Record<string, unknown> = {}) => ({ k: "turn", uuids: [], ok: true, ...extra });
const statuses = (c: Array<{ stream: string; data: string }>) => c.filter((x) => x.stream === "status").map((x) => x.data);
const id = () => crypto.randomUUID();

// -- M1 -------------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("M1: a follow-up that starts a turn of its own is not read by the turn before it (§3.4 rule 4)", () => {
  test("M2 was sent after Claude's last tool round: its user line is on disk when T1 ends, T1 does not settle the run, T2 does", async () => {
    const b = bare(false);
    const [m1, m2] = [id(), id()];
    const r = b.run("run-1", m1);
    r.entry.msgIds.add(m2); // folded into the run by the follow-up path
    b.write(user(m1), { type: "assistant", uuid: id(), message: { role: "assistant", content: [{ type: "text", text: "first answer" }] } }, user(m2, "the follow-up"));
    await b.record(cmd(m1));
    await b.record(cmd(m2));
    await b.record(turn({ uuids: [m1] }));
    await Bun.sleep(150);
    expect(r.settled()).toBe(false); // old code: the user line of M2 counted as read and the run ended here
    await b.record(turn({ uuids: [m2] }));
    await Bun.sleep(50);
    expect(r.settled()).toBe(true);
    expect(r.code()).toBe(0);
    expect(b.session.runs).toEqual([]); // nothing was opened for T2's lines: no continuation
  });

  test("a `claude` that sends no ids: the queued_command attachment is the read, the user line of the next turn is not", async () => {
    const b = bare(false);
    const [m1, m2, m3] = [id(), id(), id()];
    const a = b.run("run-a", m1);
    a.entry.msgIds.add(m2);
    b.write(user(m1), queued(m2));
    await b.record(cmd(m1));
    await b.record(turn()); // T1 read M1 and, through the attachment, M2
    await Bun.sleep(100);
    expect(a.settled()).toBe(true);

    const c = b.run("run-b", m3);
    const m4 = id();
    c.entry.msgIds.add(m4);
    b.write(user(m3), user(m4, "typed after the last tool round"));
    await b.record(cmd(m3));
    await b.record(cmd(m4));
    await b.record(turn()); // T1 of run-b: no id, M4 is not folded, it starts the next turn
    await Bun.sleep(100);
    expect(c.settled()).toBe(false);
    await b.record(turn()); // T2: M4's own turn, which ends the run
    await Bun.sleep(100);
    expect(c.settled()).toBe(true);
  });

  test("the rule reads a replay no further than the turn it settles", async () => {
    const b = bare(true);
    const [m1, m2] = [id(), id()];
    const r = b.run("run-r", null, { msgIds: [m1, m2] });
    // T1's lines, then the fold of M2 that belongs to T2, written after T1's record at `t1`
    const t1 = Date.now() - 10_000;
    b.write({ ...user(m1), timestamp: new Date(t1 - 500).toISOString() }, { ...queued(m2), timestamp: new Date(t1 + 5_000).toISOString() });
    await b.record(cmd(m1));
    await b.record(cmd(m2));
    await b.record(turn({ uuids: [m1], at: t1 }));
    await Bun.sleep(100);
    expect(r.settled()).toBe(false);
  });
});

// -- M2 -------------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("M2: in a replay, a turn with no ids belongs only to a run whose message came before it (§3.4 rules 2 and 6)", () => {
  test("[T1(ids), Tw(no ids), cmd M3, partial T3]: Tw does not end R3, which stays running", async () => {
    const b = bare(true);
    const [m1, m3] = [id(), id()];
    const r1 = b.run("run-1", m1);
    const r3 = b.run("run-3", m3);
    b.write(user(m1), user(m3, "the message of the third run"));
    await b.record(cmd(m1));
    await b.record(turn({ uuids: [m1] })); // this host sends ids
    await b.record(turn()); // the wake-up turn (F15): no ids, no origin
    await b.record(cmd(m3));
    await Bun.sleep(150);
    expect(r1.settled()).toBe(true);
    expect(r3.settled()).toBe(false); // old code: Tw was matched to the oldest open run, R3
    b.session.runs.length; // R3 is the only open run
    expect(b.session.runs.map((x) => x.runId)).toEqual(["run-3"]);
  });

  test("a `claude` that sends no ids at all: a turn before the run's `cmd` is not that run's", async () => {
    const b = bare(true);
    const m3 = id();
    const r3 = b.run("run-3", m3);
    b.write(user(m3));
    await b.record(turn()); // a turn of an earlier run, which finished before this one
    await Bun.sleep(100);
    expect(r3.settled()).toBe(false);
    await b.record(cmd(m3));
    await b.record(turn()); // its own turn
    await Bun.sleep(100);
    expect(r3.settled()).toBe(true);
  });

  test("a wake-up turn with no ids while a run is open on a host that has sent ids goes to a continuation, not to the run", async () => {
    const b = bare(false);
    const [m1, m2] = [id(), id()];
    const a = b.run("run-1", m1);
    await b.record(cmd(m1));
    await b.record(turn({ uuids: [m1] }));
    await Bun.sleep(50);
    expect(a.settled()).toBe(true);
    const c = b.run("run-2", m2);
    await b.record(cmd(m2));
    await b.record(turn()); // Claude's wake-up turn, ending just as the user's message arrived
    await Bun.sleep(100);
    expect(c.settled()).toBe(false);
  });
});

// -- M3 -------------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("M3: a background subagent's API error does not end or fail a turn of an agent host", () => {
  test("the parent turn is not aborted: no API-error sentinel, the slot stays, and `turn ok` settles the run succeeded", async () => {
    const b = bare(false);
    const m1 = id();
    const r = b.run("run-1", m1);
    await b.record(cmd(m1));
    tailer.signalSubagentApiError(b.session.tailer, { subagentId: "sub-1", detail: "HTTP 529 Overloaded", runId: "run-1" });
    const said = statuses(r.chunks);
    expect(said.some((s) => s.startsWith(CLAUDE_API_ERROR_STATUS_PREFIX))).toBe(false); // old code: `api error: background agent aborted: …`
    expect(said.some((s) => s.includes("background agent hit an API error (HTTP 529 Overloaded)"))).toBe(true);
    expect(r.chunks.find((x) => x.data.includes("hit an API error"))?.uuid).toBe("subagent-api-error:sub-1");
    expect(r.settled()).toBe(false);
    await b.record(turn({ uuids: [m1] }));
    await Bun.sleep(50);
    expect(r.code()).toBe(0);
    expect(statuses(r.chunks).some((s) => s.startsWith(CLAUDE_API_ERROR_STATUS_PREFIX))).toBe(false);
  });
});

// -- M5 -------------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("M5: after /clear the new session id is saved on the run that sent it", () => {
  test("a live `session` record with a new id: the open run saves it once the new file exists, and the task's latest run is told", async () => {
    const b = bare(false);
    const m1 = id();
    const saved: string[] = [];
    const { entry } = b.session.addRun({ runId: "run-clear", msgId: m1, onChunk: () => {}, onSessionId: (s) => saved.push(s) });
    expect(entry.onSessionId).not.toBeNull();
    const second = crypto.randomUUID();
    const next = jsonlPathFor(b.cwd, second, CONFIG);
    await b.record({ k: "session", id: b.sessionId });
    expect(saved).toEqual([b.sessionId]);
    await b.record({ k: "session", id: second });
    expect(saved).toEqual([b.sessionId]); // not before the file exists: a stamp of a file that never appears makes `--resume` exit 1
    writeFileSync(next, `${JSON.stringify(user(id()))}\n`);
    await tailer.drainTranscript(b.session.tailer, {});
    expect(saved).toEqual([b.sessionId, second]);
  });

  test("a replay starts on the host's FIRST session file, untagged, though the run row holds the id after /clear", async () => {
    const b = bare(true);
    const first = crypto.randomUUID();
    const firstFile = jsonlPathFor(b.cwd, first, CONFIG);
    mkdirSync(path.dirname(firstFile), { recursive: true });
    writeFileSync(firstFile, `${JSON.stringify(user("old-line"))}\n`);
    // the row held `b.sessionId` (the id after /clear); the host's log says the conversation began in `first`
    await b.record({ k: "session", id: first });
    expect(b.session.tailer.sessionId).toBe(first);
    expect(b.session.tailer.jsonlPath).toBe(firstFile);
    expect(b.session.tailer.fileTag).toBeNull(); // old code: switchFile tagged every line of it, and they were saved a second time
    expect(b.session.tailer.offset).toBe(0);
    await b.record({ k: "session", id: b.sessionId }); // the `/clear` that moved it on is a real switch
    expect(b.session.tailer.sessionId).toBe(b.sessionId);
    expect(b.session.tailer.fileTag).toBe(b.sessionId);
  });
});

// -- S13, S14, S15, S20, S21, S22, S47 --------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("S13: the tailer's death watch is not armed for an agent host", () => {
  test("a host that ended while the driver sends the run again does not get the session-died sentinel", async () => {
    const b = bare(false);
    const m1 = id();
    const r = b.run("run-1", m1);
    b.write(user(m1));
    await tailer.attachTailer(b.session.tailer);
    expect(b.session.tailer.deathTimer).toBeNull();
    await b.record({ k: "exit", code: 0, signal: null }); // ended with the message unread? it was read here: the run fails, once, by the driver
    await Bun.sleep(300);
    expect(statuses(r.chunks).filter((s) => s.startsWith(SESSION_DIED_STATUS_PREFIX)).length).toBe(1); // the driver's own, not a second one from the tailer
    tailer.disposeTailerState(b.session.tailer, false);
  });
});

describe.skipIf(WINDOWS_SKIP)("S20: Stop closes the transcript to continuations", () => {
  test("after stopRun, a task notification line is a line of ours, not the start of a continuation run", async () => {
    const b = bare(false);
    const m1 = id();
    const r = b.run("run-1", m1);
    const notification = { type: "queue-operation", operation: "enqueue", content: "<task-notification>\n<task-id>t</task-id>\n<status>completed</status>\n</task-notification>" } as never;
    expect(b.session.tailer.driver.ownsLine?.(notification)).toBe(false);
    void b.session.stopRun(r.entry).catch(() => undefined);
    expect(b.session.stopping).toBe(true); // old code: only `stopAndConfirm` set it
    expect(b.session.tailer.driver.ownsLine?.(notification)).toBe(true);
  });
});

describe.skipIf(WINDOWS_SKIP)("S21 and S47: failure lines", () => {
  test("a sign-in failure the host recorded at its exit is shown as Sign in, once, with an id", async () => {
    const b = bare(false);
    const m1 = id();
    const r = b.run("run-1", m1);
    await b.record(cmd(m1));
    b.write(user(m1));
    await b.record({ k: "sdk", ev: { ev: "auth", status: "required", message: "Please run /login" } });
    const at = seq + 1;
    await b.record({ k: "exit", code: 1, signal: null, stderr: ["Please run /login"] });
    await Bun.sleep(100);
    const signIn = r.chunks.filter((x) => x.data.startsWith(CLAUDE_SIGN_IN_STATUS_PREFIX));
    expect(signIn.length).toBe(1); // old code: nothing
    expect(signIn[0]!.data).toContain('"state":"required"');
    expect(signIn[0]!.uuid).toBe(`sdksignin:0123456789ab:${at}:run-1`);
  });

  test("the limit, sign-in and API-error lines of a failed turn carry ids built from the host and the record, so a replay saves each once", async () => {
    const b = bare(false);
    const m1 = id();
    const r = b.run("run-1", m1);
    await b.record(cmd(m1));
    await b.record({ k: "sdk", ev: { ev: "auth", status: "required", message: "Please run /login" } });
    const at = seq + 1;
    await b.record(turn({ uuids: [m1], ok: false, error: "boom" }));
    await Bun.sleep(100);
    const byPrefix = (p: string) => r.chunks.find((x) => x.data.startsWith(p));
    expect(byPrefix(CLAUDE_SIGN_IN_STATUS_PREFIX)?.uuid).toBe(`sdksignin:0123456789ab:${at}`);
    expect(byPrefix(CLAUDE_API_ERROR_STATUS_PREFIX)?.uuid).toBe(`sdkerror:0123456789ab:${at}`);

    const c = bare(false);
    const m2 = id();
    const r2 = c.run("run-2", m2);
    await c.record(cmd(m2));
    await c.record({ k: "sdk", ev: { ev: "limit", status: "rejected", rateLimitType: "five_hour", resetsAt: 1_900_000_000 } });
    const at2 = seq + 1;
    await c.record(turn({ uuids: [m2], ok: false, error: "limit" }));
    await Bun.sleep(100);
    expect(r2.chunks.find((x) => x.data.startsWith("harness-limit: "))?.uuid).toBe(`sdklimit:0123456789ab:${at2}`);
  });
});

describe.skipIf(WINDOWS_SKIP)("S22: what Stop cancelled is not delivered", () => {
  test("a message the host listed as unread at Stop goes back to waiting even when the transcript has a line for it", async () => {
    const orchestrator = await import("./orchestrator.ts");
    const { queuedInputs } = await import("./db-async.ts");
    const { enqueueMessage, claimForRun } = await import("./queued-inputs.ts");
    const b = bare(false);
    const created = await orchestrator.createTask({ title: "s22", prompt: "p", agent: "claude-code", workdir: b.cwd, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    // a follow-up the fold path left `sending` for the run
    const row = await enqueueMessage({ taskId, harnessId: null, source: "turn", raw: "cancelled mid-fold", expanded: "cancelled mid-fold" });
    if (!row) throw new Error("no row");
    expect((await claimForRun(taskId, "run-s22", { sources: ["turn"] }))?.id).toBe(row.id);
    const s = new driver.SdkSession({ taskId, hostId: "0123456789ab", cwd: b.cwd, sessionId: b.sessionId, readConfigDir: CONFIG, replay: false, parkAt: 0, seen: new Set() });
    opened.push(s);
    const { entry, agent } = s.addRun({ runId: "run-s22", msgId: row.id, onChunk: () => {} });
    void agent.done.catch(() => undefined);
    // the transcript shows a line for it: it was cancelled while Claude was taking it
    appendFileSync(b.file, `${JSON.stringify(user(row.id))}\n`);
    await s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [row.id] } } as never);
    entry.stopRequested = true;
    await s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
    await Bun.sleep(200);
    const after = await queuedInputs.get(row.id);
    expect(after?.state).not.toBe("delivered"); // old code: the user line counted as read, the message was delivered and never reached the tray
    await orchestrator.deleteTask(taskId);
  });
});

describe.skipIf(WINDOWS_SKIP)("S15: a replay reads the first transcript file from where the live run started", () => {
  test("`launched.transcriptStart` is the cursor of a replay's first file", async () => {
    const b = bare(true);
    b.write(user("typed-in-a-terminal-before-the-host"));
    const start = (await Bun.file(b.file).text()).length;
    b.write(user("the-run's-own-line"));
    await b.record({ k: "launched", agent: { pid: 1, start: "x", cmd: "claude" }, transcriptStart: start });
    await b.record({ k: "session", id: b.sessionId });
    expect(b.session.tailer.offset).toBe(start); // old code: 0, so the terminal's line was attributed to the run
    const dispatched = await tailer.drainTranscript(b.session.tailer, {});
    expect(dispatched.dispatched).toBe(1);
  });
});

// -- S29 -------------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("S29: the user's own command settings reach the launch", () => {
  async function launchWith(env: Record<string, string>, settingsEnv?: Record<string, string>, claudeVersion: string | null = null): Promise<{ claude: NonNullable<Awaited<ReturnType<typeof capture>>["claude"]> }> {
    const cfg = realpathSync(mkdtempSync(path.join(ROOT, "cfg-")));
    if (settingsEnv) writeFileSync(path.join(cfg, "settings.json"), JSON.stringify({ env: settingsEnv }));
    const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
    const args = { taskId: "t-s29", runId: "r-s29", messageId: "m", prompt: "p", cwd, claudeBin: "/bin/true", env, envConfigDir: null, readConfigDir: cfg, session: { id: crypto.randomUUID(), resume: false }, mode: null, model: "haiku-4.5", effort: null, claudeVersion, onChunk: () => {} } as never;
    const got = await capture(args);
    return { claude: got.claude! };
  }
  async function capture(args: never): Promise<{ claude?: import("./host/protocol.ts").ClaudeLaunch }> {
    let seen: { claude?: import("./host/protocol.ts").ClaudeLaunch } = {};
    await driver.launchHostParked(args, (async (options: never) => {
      seen = options;
      return { id: "h-s29", outcome: "launched" };
    }) as never);
    return seen;
  }

  test("no setting of the user's: the limits are raised and a foreground command moves after 2 minutes", async () => {
    const { claude } = await launchWith({ PATH: "/bin" });
    expect(claude.settings.env).toEqual({ BASH_DEFAULT_TIMEOUT_MS: "2147483647", BASH_MAX_TIMEOUT_MS: "2147483647" });
    expect(claude.foregroundToBackgroundMs).toBe(120_000);
  });

  test("the user's BASH_DEFAULT_TIMEOUT_MS (environment, or the user settings file) is when a foreground command moves", async () => {
    expect((await launchWith({ BASH_DEFAULT_TIMEOUT_MS: "45000" })).claude.foregroundToBackgroundMs).toBe(45_000);
    expect((await launchWith({ BASH_DEFAULT_TIMEOUT_MS: "45000" }, { BASH_DEFAULT_TIMEOUT_MS: "30000" })).claude.foregroundToBackgroundMs).toBe(30_000);
    expect((await launchWith({ BASH_DEFAULT_TIMEOUT_MS: "not a number" })).claude.foregroundToBackgroundMs).toBe(120_000);
  });

  test("CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: no 24.8-day limits and no move to the background", async () => {
    for (const env of [{ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" }, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "true" }]) {
      const { claude } = await launchWith(env);
      expect(claude.settings.env).toBeUndefined();
      expect(claude.foregroundToBackgroundMs).toBeNull();
    }
    const fromFile = await launchWith({}, { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(fromFile.claude.settings.env).toBeUndefined();
    expect((await launchWith({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "0" })).claude.settings.env).toBeDefined();
  });
});

// -- M6 (the part of the path that needs no host) -------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("M6: the image files a message names", () => {
  test("the image bullets of the references block are the message's images; everything else stays text", () => {
    const text = "see this\n\nReferenced files/folders:\n- /tmp/a/shot.png\n- /tmp/a/notes.md\n- relative/shot.png\n- /tmp/a/b.JPG\n- /tmp/a/shot.png";
    expect(driver.imagePathsOf(text)).toEqual(["/tmp/a/shot.png", "/tmp/a/b.JPG"]);
    expect(driver.imagePathsOf("no refs /tmp/x.png")).toEqual([]);
    expect(driver.imagePathsOf("a\n\nReferenced files/folders:\n- /tmp/a.png\n\nand more text after it")).toEqual([]);
  });

  test("the first prompt's images ride in the launch", async () => {
    const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
    const png = path.join(cwd, "shot.png");
    writeFileSync(png, Buffer.from("89504e470d0a1a0a", "hex"));
    let seen: { claude?: { firstImages?: string[] } } = {};
    const args = { taskId: "t-m6", runId: "r-m6", messageId: "m", prompt: `look\n\nReferenced files/folders:\n- ${png}`, cwd, claudeBin: "/bin/true", env: {}, envConfigDir: null, readConfigDir: CONFIG, session: { id: crypto.randomUUID(), resume: false }, mode: null, model: "haiku-4.5", effort: null, onChunk: () => {} } as never;
    await driver.launchHostParked(args, (async (options: never) => {
      seen = options;
      return { id: "h-m6", outcome: "launched" };
    }) as never);
    expect(seen.claude?.firstImages).toEqual([png]);
  });
});
