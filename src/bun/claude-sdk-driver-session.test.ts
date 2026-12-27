// Code review of the Claude agent-host driver (docs/plans/agent-host-claude-sdk.md §3.4, §3.6, §7.4): the rules of how a turn
// is matched to a run, replay, Stop and the launch, pinned on a bare `SdkSession`: no host process, no `claude`. The session is
// built the way boot builds it (`replay: true`) or the way a launch does (`replay: false`), its transcript is a file the test
// writes, and the host's records are handed to `__injectRecordForTest`, so a test says exactly which line was on disk when which
// record was handled. The real-host flows of the same findings are in the claude-sdk-driver*.test.ts files.
//
// The data folder, HOME, CLAUDE_CONFIG_DIR and CODEX_HOME are temp ones, never ~/.agetor.

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeEach, describe, expect, test, afterEach } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "csds-")));
const WANTED_DATA = path.join(ROOT, "data");
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_API_PORT", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_CLAUDE_BIN"];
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
process.env.AGETOR_API_PORT = "5514";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
// Nothing here launches an agent. A queue pump that tried would resolve the installed `claude` without this.
process.env.AGETOR_CLAUDE_BIN = "/nonexistent/agetor-test-claude";

const OURS = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
beforeEach(() => {
  for (const [k, v] of OURS) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const { dataDir: DATA } = await import("./db-path.ts");
OURS.set("AGETOR_DATA_DIR", DATA); // the folder the shared db.ts singleton really uses
const { db } = await import("./db.ts");
// The messages left waiting here would be read by the boot sweep of a later file in the same process (S60).
const { snapshotTestTasks } = await import("./test-data-dir.ts");
const dropNewTasks = snapshotTestTasks(db);
await import("./orchestrator.ts"); // the driver's hooks are the orchestrator's: a session with no orchestrator behind it is not what boot builds
const driver = await import("./claude-sdk-driver.ts");
const { jsonlPathFor } = await import("./claude-session-path.ts");
const tailer = await import("./claude-session-tailer.ts");
const { CLAUDE_API_ERROR_STATUS_PREFIX } = await import("./claude-transcript.ts");
const { CLAUDE_SIGN_IN_STATUS_PREFIX, SESSION_DIED_STATUS_PREFIX } = await import("../shared/types.ts");

afterAll(async () => {
  for (const s of opened) s.disposeWithoutStopping();
  dropNewTasks();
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

function bare(replay: boolean, taskId?: string, hostId = "0123456789ab"): Bare {
  const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
  const sessionId = crypto.randomUUID();
  const file = jsonlPathFor(cwd, sessionId, CONFIG);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  const session = new driver.SdkSession({ taskId: taskId ?? `bare-${sessionId}`, hostId, harnessId: "claude-code", cwd, sessionId, readConfigDir: CONFIG, replay, parkAt: 0, seen: new Set() });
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
/** Poll `check` until it holds (N54: a step of a test is placed by what the session did, never by the clock). */
async function waitFor(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
/** How many times a run has been told its agent may still be working. */
const unverifiedNotes = (chunks: Array<{ stream: string; data: string }>): number => statuses(chunks).filter((s) => s.includes("may still be working")).length;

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
  test("a message the host listed as unread at Stop goes back to the tray even when the transcript has a line for it, and the run ends cancelled", async () => {
    const orchestrator = await import("./orchestrator.ts");
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const { enqueueMessage, claimForRun } = await import("./queued-inputs.ts");
    const b = bare(false);
    const created = await orchestrator.createTask({ title: "s22", prompt: "p", agent: "claude-code", workdir: b.cwd, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    // a follow-up the fold path left `sending` for the run
    const row = await enqueueMessage({ taskId, harnessId: null, source: "turn", raw: "cancelled mid-fold", expanded: "cancelled mid-fold" });
    if (!row) throw new Error("no row");
    expect((await claimForRun(taskId, "run-s22", { sources: ["turn"] }))?.id).toBe(row.id);
    const s = new driver.SdkSession({ taskId, hostId: "0123456789ab", harnessId: "claude-code", cwd: b.cwd, sessionId: b.sessionId, readConfigDir: CONFIG, replay: false, parkAt: 0, seen: new Set() });
    opened.push(s);
    const { entry, agent } = s.addRun({ runId: "run-s22", msgId: row.id, onChunk: () => {} });
    let code: number | undefined;
    void agent.done.then((c) => (code = c), () => undefined);
    // the transcript shows a line for it: it was cancelled while Claude was taking it
    appendFileSync(b.file, `${JSON.stringify(user(row.id))}\n`);
    // the host logged the send, so the turn that Stop interrupted is this run's (rule 2)
    await s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(row.id) } as never);
    await s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [row.id] } } as never);
    entry.stopRequested = true;
    await s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
    await Bun.sleep(200);
    expect(code).toBe(130); // the run is over, cancelled
    expect(await queuedInputs.get(row.id)).toBeNull(); // without the fix: still there, `delivered` (the user line counted as read)
    expect((await tasks.get(taskId))?.backlog.map((m) => m.text)).toEqual(["cancelled mid-fold"]);
    await orchestrator.deleteTask(taskId);
  });
});

describe.skipIf(WINDOWS_SKIP)("a message Claude has read leaves the queue before its turn ends", () => {
  /** A task with `raws` saved and handed to `runId` (`sending`), and a live session that runs them. */
  async function sendingMessages(runId: string, raws: string[]) {
    const orchestrator = await import("./orchestrator.ts");
    const { enqueueMessage, claimForRun } = await import("./queued-inputs.ts");
    const b = bare(false);
    const created = await orchestrator.createTask({ title: runId, prompt: "p", agent: "claude-code", workdir: b.cwd, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const ids: string[] = [];
    for (const raw of raws) {
      const row = await enqueueMessage({ taskId, harnessId: null, source: "turn", raw, expanded: raw });
      if (!row) throw new Error("no row");
      expect((await claimForRun(taskId, runId, { sources: ["turn"] }))?.id).toBe(row.id);
      ids.push(row.id);
    }
    const s = new driver.SdkSession({ taskId, hostId: "0123456789ab", harnessId: "claude-code", cwd: b.cwd, sessionId: b.sessionId, readConfigDir: CONFIG, replay: false, parkAt: 0, seen: new Set() });
    opened.push(s);
    const { entry, agent } = s.addRun({ runId, msgId: ids[0]!, msgIds: ids.slice(1), onChunk: () => {} });
    let code: number | undefined;
    /** The task's queue rows at the moment the run resolved. */
    let atSettle: Array<{ id: string; state: string }> | null = null;
    void agent.done.then((c) => {
      code = c;
      atSettle = db.query("SELECT id, state FROM queued_inputs WHERE task_id = ?").all(taskId) as Array<{ id: string; state: string }>;
    }, () => undefined);
    return { orchestrator, taskId, ids, s, entry, file: b.file, code: () => code, atSettle: () => atSettle };
  }

  test("the message that starts the turn and one folded into it are delivered from their transcript lines, not shown as Sending", async () => {
    const { queuedInputs } = await import("./db-async.ts");
    const t = await sendingMessages("run-read", ["the first message", "a follow-up"]);
    const [m1, m2] = t.ids as [string, string];
    expect((await t.orchestrator.queuedInputViews(t.taskId)).map((m) => m.state)).toEqual(["sending", "sending"]);
    // Claude starts the turn with M1: the queue no longer shows it, while the turn is still running
    appendFileSync(t.file, `${JSON.stringify(user(m1))}\n`);
    await tailer.drainTranscript(t.s.tailer, {});
    await waitFor(() => db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m1) !== null && (db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m1) as { state: string }).state === "delivered", "M1 delivered");
    expect((await t.orchestrator.queuedInputViews(t.taskId)).map((m) => m.id)).toEqual([m2]); // without the fix: M1 stayed "Sending" until the turn ended
    expect(t.entry.settled).toBe(false);
    // M2 is folded into the running turn
    appendFileSync(t.file, `${JSON.stringify(queued(m2))}\n`);
    await tailer.drainTranscript(t.s.tailer, {});
    await waitFor(() => (db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m2) as { state: string } | null)?.state === "delivered", "M2 delivered");
    expect(await t.orchestrator.queuedInputViews(t.taskId)).toEqual([]);
    expect(t.entry.settled).toBe(false);
    // the turn ends the run as before
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [m1, m2], ok: true } as never);
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(0);
    expect((await queuedInputs.get(m1))?.deliveredRunId).toBe("run-read");
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("of several messages Claude runs together only the last is in the transcript: the host's `read` event delivers the others", async () => {
    const t = await sendingMessages("run-batch", ["the first message", "two", "three"]);
    const [m1, m2, m3] = t.ids as [string, string, string];
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "read", msgs: [m1] } } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "read", msgs: [m2, m3] } } as never);
    await waitFor(() => (db.query("SELECT count(*) AS n FROM queued_inputs WHERE task_id = ? AND state = 'delivered'").get(t.taskId) as { n: number }).n === 3, "all three delivered");
    expect(await t.orchestrator.queuedInputViews(t.taskId)).toEqual([]);
    expect(t.entry.settled).toBe(false);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("a folded message the host refuses after its sender stopped waiting goes back to the queue, and no longer holds the run", async () => {
    const { queuedInputs } = await import("./db-async.ts");
    const { moveToTray } = await import("./queued-inputs.ts");
    const t = await sendingMessages("run-refused", ["the first message", "refused"]);
    const [m1, m2] = t.ids as [string, string];
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [m1], ok: true } as never);
    expect(t.entry.settled).toBe(false); // the unread follow-up holds the run
    t.s.followLateFold(t.entry, m2, Promise.reject(new Error("the command could not be recorded")));
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(0);
    expect((await queuedInputs.get(m2))?.state).toBe("queued");
    await moveToTray(t.taskId, { hostMayRead: false });
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("the messages behind a late one wait until the host takes it or, refused, until it is back in the queue, also when putting it back fails at first", async () => {
    const { queuedInputs } = await import("./db-async.ts");
    const { moveToTray } = await import("./queued-inputs.ts");
    const t = await sendingMessages("run-late-gate", ["the first message", "late, taken", "late, refused"]);
    const [m1, m2, m3] = t.ids as [string, string, string];
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    const answers: Array<{ take: () => void; refuse: (e: Error) => void }> = [];
    let kicks = 0;
    const s = t.s as unknown as { send: () => Promise<void>; drainQueue: () => void; client: object };
    s.send = () => new Promise<void>((take, refuse) => answers.push({ take, refuse }));
    s.drainQueue = () => void (kicks += 1);
    Object.defineProperty(s.client, "connected", { value: true, configurable: true });
    const requeueOnce = queuedInputs.requeue;
    driver.__setSendTimeoutForTest(20);
    try {
      expect(t.s.gate()).toBe("ok");
      expect((await t.s.sendPrompt(t.entry, { msg: m2, text: "late, taken" })).acked).toBe(false);
      expect(t.s.gate()).toBe("unanswered");
      answers[0]!.take();
      await waitFor(() => kicks === 1, "the queue to move after the answer");
      expect(t.s.gate()).toBe("ok");

      const refused = await t.s.sendPrompt(t.entry, { msg: m3, text: "late, refused" });
      t.s.followLateFold(t.entry, m3, refused.settled);
      let failed = 0;
      queuedInputs.requeue = (async () => {
        failed += 1;
        throw new Error("the database is busy");
      }) as typeof requeueOnce;
      answers[1]!.refuse(new Error("the command could not be recorded"));
      await waitFor(() => failed > 0, "the first try to put it back");
      expect(t.s.gate()).toBe("unanswered"); // still `sending`: a newer message must not overtake it
      expect(kicks).toBe(1);
      queuedInputs.requeue = requeueOnce;
      await waitFor(() => kicks === 2, "the queue to move once it is back");
      expect(t.s.gate()).toBe("ok");
      expect((await queuedInputs.get(m3))?.state).toBe("queued");
      expect(t.entry.settled).toBe(false);
    } finally {
      queuedInputs.requeue = requeueOnce;
      driver.__setSendTimeoutForTest(15_000);
    }
    await moveToTray(t.taskId, { hostMayRead: false });
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("a message delivered from its line that Stop then lists as unread goes back to the tray", async () => {
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const t = await sendingMessages("run-read-stop", ["taken, then cancelled"]);
    const [m1] = t.ids as [string];
    appendFileSync(t.file, `${JSON.stringify(user(m1))}\n`);
    await tailer.drainTranscript(t.s.tailer, {});
    await waitFor(() => (db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m1) as { state: string } | null)?.state === "delivered", "M1 delivered");
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [m1] } } as never);
    t.entry.stopRequested = true;
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(130);
    await waitFor(() => db.query("SELECT id FROM queued_inputs WHERE id = ?").get(m1) === null, "M1 out of the queue");
    expect(await queuedInputs.get(m1)).toBeNull();
    expect((await tasks.get(t.taskId))?.backlog.map((m) => m.text)).toEqual(["taken, then cancelled"]);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("after a restart: a Stop this core never saw is read from the host's log, and the stopped turn settles with Stop's unread list", async () => {
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const t = await sendingMessages("run-stop-replayed", ["read, then cancelled by a Stop before the restart"]);
    const [m1] = t.ids as [string];
    appendFileSync(t.file, `${JSON.stringify(user(m1))}\n`);
    await tailer.drainTranscript(t.s.tailer, {});
    await waitFor(() => (db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m1) as { state: string } | null)?.state === "delivered", "M1 delivered");
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    // The core that pressed Stop is gone: this one has only the host's records, in the host's order.
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "cmd", id: "stop-0123456789ab", type: "stop" } as never);
    expect(t.entry.stopRequested).toBe(true);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
    expect(t.entry.settled).toBe(false); // without the fix: settled as an ordinary turn, M1 left delivered
    await t.s.__injectRecordForTest(stopEvent([m1]));
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(130);
    expect(await queuedInputs.get(m1)).toBeNull();
    expect((await tasks.get(t.taskId))?.backlog.map((m) => m.text)).toEqual(["read, then cancelled by a Stop before the restart"]);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("an idle release logged by the host does not count as the user's Stop", async () => {
    const t = await sendingMessages("run-stop-idle", ["a running turn"]);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "cmd", id: "stop-idle-0123456789ab-1", type: "stop" } as never);
    expect(t.entry.stopRequested).toBe(false);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("after a restart: a message an earlier core delivered from its line, that Stop lists as unread, still goes to the tray", async () => {
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const { markDelivered } = await import("./queued-inputs.ts");
    const t = await sendingMessages("run-read-restart", ["read before the restart, then cancelled"]);
    const [m1] = t.ids as [string];
    // what the core before the restart did when it read the line; this core reads the transcript from after it, so it never
    // sees the line itself
    await markDelivered(m1, "run-read-restart");
    appendFileSync(t.file, `${JSON.stringify(user(m1))}\n`);
    t.s.tailer.offset = (await Bun.file(t.file).text()).length;
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [m1] } } as never);
    t.entry.stopRequested = true;
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(130);
    await waitFor(() => db.query("SELECT id FROM queued_inputs WHERE id = ?").get(m1) === null, "M1 out of the queue");
    expect(await queuedInputs.get(m1)).toBeNull(); // without the fix: still `delivered`, never in the tray
    expect((await tasks.get(t.taskId))?.backlog.map((m) => m.text)).toEqual(["read before the restart, then cancelled"]);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("the host's order (the stopped turn's record, then `stop`): the run waits for `stop`, and what it lists unread goes to the tray", async () => {
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const t = await sendingMessages("run-turn-first", ["the first message", "cancelled by Stop"]);
    const [m1, m2] = t.ids as [string, string];
    appendFileSync(t.file, `${JSON.stringify(user(m1))}\n${JSON.stringify(user(m2))}\n`);
    await tailer.drainTranscript(t.s.tailer, {});
    await waitFor(() => (db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m2) as { state: string } | null)?.state === "delivered", "M2 delivered");
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m2) } as never);
    t.entry.stopRequested = true;
    // `doEnd` waits for the interrupted turn to end, then records `stop`
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [m1], ok: false } as never);
    await Bun.sleep(100);
    expect(t.entry.settled).toBe(false); // without the fix: settled here with no unread list, and M2 stayed delivered
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [m1, m2] } } as never);
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(130);
    // handed back before the run resolved: a core that ended in between would leave the run running, not cancelled
    expect(t.atSettle()?.map((m) => m.id)).toEqual([m1]);
    expect((await queuedInputs.get(m1))?.state).toBe("delivered"); // the stopped turn's record listed it
    expect(await queuedInputs.get(m2)).toBeNull();
    expect((await tasks.get(t.taskId))?.backlog.map((m) => m.text)).toEqual(["cancelled by Stop"]);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("a stopped run whose host exits without a `stop` event still settles", async () => {
    const t = await sendingMessages("run-turn-exit", ["stopped, host gone"]);
    const [m1] = t.ids as [string];
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    t.entry.stopRequested = true;
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
    await Bun.sleep(100);
    expect(t.entry.settled).toBe(false);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "exit", code: 0, signal: null } as never);
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(130);
    await t.orchestrator.deleteTask(t.taskId);
  });

  /** Runs `body` with every call of the database op `name` failing until `heal()`; `failures()` counts them. */
  async function withFailingOp(name: string, body: (c: { heal: () => void; failures: () => number }) => Promise<void>): Promise<void> {
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let failing = true;
    let failures = 0;
    rpc.op = async (n, args) => {
      if (failing && n === name) {
        failures += 1;
        throw new Error("database is busy");
      }
      return op(n, args);
    };
    try {
      await body({ heal: () => void (failing = false), failures: () => failures });
    } finally {
      rpc.op = op;
    }
  }
  const stopEvent = (unread: string[]) => ({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread } }) as never;

  for (const name of ["queuedInputs.requeue", "queuedInputs.revokeDelivery", "queuedInputs.moveToBacklog"]) {
    test(`a stopped run does not settle over a failed write (${name}): it is tried again, and the message is in the tray when the run ends`, async () => {
      const { queuedInputs, tasks } = await import("./db-async.ts");
      const { markDelivered } = await import("./queued-inputs.ts");
      const t = await sendingMessages(`run-retry-${name}`, ["cancelled by Stop"]);
      const [m1] = t.ids as [string];
      if (name === "queuedInputs.revokeDelivery") await markDelivered(m1, `run-retry-${name}`); // its line was read before Stop
      await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
      t.entry.stopRequested = true;
      await t.s.__injectRecordForTest(stopEvent([m1]));
      await withFailingOp(name, async ({ heal, failures }) => {
        const settling = t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [], ok: false } as never);
        await waitFor(() => failures() >= 2, "a second try");
        expect(t.entry.settled).toBe(false); // without the fix: settled, the failure swallowed, the message nowhere
        expect(t.s.gate()).toBe("stopping");
        heal();
        await settling;
      });
      await waitFor(() => t.code() !== undefined, "the run's end");
      expect(t.code()).toBe(130);
      expect(t.atSettle()).toEqual([]);
      expect(await queuedInputs.get(m1)).toBeNull();
      expect((await tasks.get(t.taskId))?.backlog.map((m) => m.text)).toEqual(["cancelled by Stop"]);
      await t.orchestrator.deleteTask(t.taskId);
    });
  }

  test("a failed settlement holds the queue after the host has ended, and a disposed session stops trying and can be asked again", async () => {
    const t = await sendingMessages("run-retry-dispose", ["cancelled by Stop"]);
    const [m1] = t.ids as [string];
    t.entry.stopRequested = true;
    await t.s.__injectRecordForTest(stopEvent([m1]));
    await withFailingOp("queuedInputs.moveToBacklog", async ({ failures }) => {
      await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "exit", code: 0, signal: null } as never); // handled: the tries go on behind it
      expect(failures()).toBeGreaterThanOrEqual(1);
      expect(t.s.ended).toBe(true);
      expect(t.s.gate()).toBe("stopping"); // a new host must not get a message this settlement is about to move
      t.s.disposeWithoutStopping();
      await waitFor(() => t.entry.stopSettle === null, "the tries to end");
    });
    expect(t.entry.settled).toBe(false); // the run stays `running` for the next core to follow
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("a message the stopped turn read is not moved to the tray while its delivery could not be written", async () => {
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const t = await sendingMessages("run-read-unwritten", ["read by the stopped turn", "cancelled by Stop"]);
    const [m1, m2] = t.ids as [string, string];
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    t.entry.stopRequested = true;
    await withFailingOp("queuedInputs.markDelivered", async ({ heal }) => {
      await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [m1], ok: false } as never);
      // The host is over: from here the tray takes every row that is not delivered, `sending` ones included.
      await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "exit", code: 0, signal: null } as never);
      expect(t.entry.settled).toBe(false);
      expect((await queuedInputs.get(m1))?.state).toBe("sending"); // without the fix: the row was gone, its text a draft in the tray
      expect((await tasks.get(t.taskId))?.backlog ?? []).toEqual([]);
      heal();
      await waitFor(() => t.code() !== undefined, "the run's end");
    });
    expect(t.code()).toBe(130);
    expect(await queuedInputs.get(m1)).toMatchObject({ state: "delivered", deliveredRunId: "run-read-unwritten" });
    expect(await queuedInputs.get(m2)).toBeNull();
    expect((await tasks.get(t.taskId))?.backlog.map((m) => m.text)).toEqual(["cancelled by Stop"]);
    await t.orchestrator.deleteTask(t.taskId);
  });

  test("a message the stopped turn's own record lists stays delivered, even when Stop lists it as unread", async () => {
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const t = await sendingMessages("run-read-listed", ["listed by the turn"]);
    const [m1] = t.ids as [string];
    appendFileSync(t.file, `${JSON.stringify(user(m1))}\n`);
    await tailer.drainTranscript(t.s.tailer, {});
    await waitFor(() => (db.query("SELECT state FROM queued_inputs WHERE id = ?").get(m1) as { state: string } | null)?.state === "delivered", "M1 delivered");
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), ...cmd(m1) } as never);
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "sdk", ev: { ev: "stop", reason: "stop", interrupt: "cancel-queued", tasksStopped: [], unread: [m1] } } as never);
    t.entry.stopRequested = true;
    await t.s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "turn", uuids: [m1], ok: false } as never);
    await waitFor(() => t.code() !== undefined, "the run's end");
    expect(t.code()).toBe(130);
    expect((await queuedInputs.get(m1))?.state).toBe("delivered");
    expect((await tasks.get(t.taskId))?.backlog ?? []).toEqual([]);
    await t.orchestrator.deleteTask(t.taskId);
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

describe("Claude in Chrome: the user's \"Enabled by default\"", () => {
  test("read from .claude.json in the account's folder", () => {
    const home = realpathSync(mkdtempSync(path.join(ROOT, "chrome-home-")));
    expect(driver.userChromeDefaultEnabled(home)).toBe(false); // no file
    writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ claudeInChromeDefaultEnabled: true }));
    expect(driver.userChromeDefaultEnabled(home)).toBe(true);
  });

  test("anything but a literal true is off: false, a string, a missing key, a broken file", () => {
    const home = realpathSync(mkdtempSync(path.join(ROOT, "chrome-home-")));
    const file = path.join(home, ".claude.json");
    for (const body of [JSON.stringify({ claudeInChromeDefaultEnabled: false }), JSON.stringify({ claudeInChromeDefaultEnabled: "true" }), "{}", "{not json"]) {
      writeFileSync(file, body);
      expect(driver.userChromeDefaultEnabled(home)).toBe(false);
    }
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

// -- a run re-attached from a dead host's log, the way boot does it (`attachSdkRun`) --------------------------------------------

/** An assistant line, and a user or attachment line stamped at `at`. */
const said = (text: string) => ({ type: "assistant", uuid: id(), message: { role: "assistant", content: [{ type: "text", text }] } });
const stamped = (at: number, line: object) => ({ ...line, timestamp: new Date(at).toISOString() });

interface Attached {
  /** The run's exit code, or undefined when nothing in the log ended it. */
  code: number | undefined;
  /** The log ended with the run still open. */
  orphaned: boolean;
  chunks: Array<{ stream: string; data: string; uuid?: string }>;
}

/**
 * Write a dead host's log and its transcript, then attach the run as boot does and let the replay end. A run nothing in
 * the log ends is orphaned (§3.3 row 8), so `orphaned` says "still open when the log was over".
 */
async function attachDead(o: {
  records: Array<Record<string, unknown>>;
  lines: object[];
  msgIds: string[];
  openedAt?: number;
  continuation?: boolean;
  hostId?: string;
  runId?: string;
  taskId?: string;
}): Promise<Attached> {
  const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
  const sessionId = crypto.randomUUID();
  const file = jsonlPathFor(cwd, sessionId, CONFIG);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, o.lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  const hostId = o.hostId ?? id().replaceAll("-", "").slice(0, 12);
  mkdirSync(path.join(DATA, "hosts"), { recursive: true, mode: 0o700 });
  const log = path.join(DATA, "hosts", `${hostId}.log`);
  // The agent's recorded pid is one no process has: the end of the host's leftovers signals nothing.
  const records = [{ k: "launched", agent: { pid: 2_000_000_000, start: "x", cmd: "claude" } }, ...o.records];
  writeFileSync(log, records.map((r, i) => `${JSON.stringify({ seq: i + 1, at: Date.now(), ...r })}\n`).join(""), { mode: 0o600 });
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(log, old, old); // past the starting grace: a log with no state file and no process is a dead host
  const taskId = o.taskId ?? `attach-${hostId}`;
  const out: Attached = { code: undefined, orphaned: false, chunks: [] };
  const attached = await driver.attachSdkRun({
    taskId,
    runId: o.runId ?? `run-${hostId}`,
    hostId,
    cwd,
    sessionId,
    readConfigDir: CONFIG,
    onChunk: (stream: string, data: string, uuid?: string) => out.chunks.push({ stream, data, ...(uuid ? { uuid } : {}) }),
    msgIds: o.msgIds,
    onOrphan: () => (out.orphaned = true),
    ...(o.continuation ? { continuation: true } : {}),
    ...(o.openedAt !== undefined ? { openedAt: o.openedAt } : {}),
  } as never);
  if (attached.kind !== "attached") throw new Error(`not attached: ${attached.kind}`);
  void attached.agent.done.then((c) => (out.code = c), () => undefined);
  const session = driver.__sdkSessionForTest(taskId)!;
  attached.agent.begin();
  const end = Date.now() + 10_000;
  while (out.code === undefined && !out.orphaned && Date.now() < end) await Bun.sleep(20);
  await session.pendingWork();
  session.disposeWithoutStopping();
  return out;
}

describe.skipIf(WINDOWS_SKIP)("M19: a restart during a follow-up's own turn (msgIds: every message of the run, oldest first)", () => {
  test("a `claude` with ids, M1 delivered and M2 sending: the replayed T1 does not end the run, T2 does", async () => {
    const orchestrator = await import("./orchestrator.ts");
    const { queuedInputs } = await import("./db-async.ts");
    const { enqueueMessage, claimForRun, markDelivered } = await import("./queued-inputs.ts");
    const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
    const created = await orchestrator.createTask({ title: "m19", prompt: "p", agent: "claude-code", workdir: cwd, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const ids: string[] = [];
    for (const raw of ["the first message", "the follow-up"]) {
      const row = await enqueueMessage({ taskId, harnessId: null, source: "turn", raw, expanded: raw });
      if (!row) throw new Error("no row");
      expect((await claimForRun(taskId, "run-m19", { sources: ["turn"] }))?.id).toBe(row.id);
      ids.push(row.id);
    }
    const [m1, m2] = ids as [string, string];
    await markDelivered(m1, "run-m19"); // what T1's end did before the restart (the run was kept open for M2)
    const t0 = Date.now() - 60_000;
    const lines = [stamped(t0, user(m1)), stamped(t0 + 1, said("one")), stamped(t0 + 2_000, user(m2)), stamped(t0 + 2_001, said("two, so far"))];
    const records = [cmd(m1), cmd(m2), turn({ uuids: [m1], at: t0 + 1_000 })];
    const run = { lines, msgIds: [m1, m2], taskId, runId: "run-m19" };
    const during = await attachDead({ ...run, records });
    expect({ code: during.code, orphaned: during.orphaned }).toEqual({ code: undefined, orphaned: true }); // T1 did not end it
    expect((await queuedInputs.get(m2))?.state).toBe("sending");
    const after = await attachDead({ ...run, records: [...records, turn({ uuids: [m2], at: t0 + 3_000 })] });
    expect({ code: after.code, orphaned: after.orphaned }).toEqual({ code: 0, orphaned: false });
    expect((await queuedInputs.get(m2))?.state).toBe("delivered");
    await orchestrator.deleteTask(taskId);
  });

  test("a `claude` with no ids: the replayed T1 does not end the run, T2 does, though M2's line was not yet on disk at T1", async () => {
    const [m1, m2] = [id(), id()];
    const t0 = Date.now() - 60_000;
    const lines = [stamped(t0, user(m1)), stamped(t0 + 1, said("one")), stamped(t0 + 2_000, user(m2)), stamped(t0 + 2_001, said("two"))];
    const records = [cmd(m1), cmd(m2), turn({ at: t0 + 1_000 })];
    const during = await attachDead({ records, lines, msgIds: [m1, m2] });
    expect({ code: during.code, orphaned: during.orphaned }).toEqual({ code: undefined, orphaned: true });
    const after = await attachDead({ records: [...records, turn({ at: t0 + 3_000 })], lines, msgIds: [m1, m2] });
    expect({ code: after.code, orphaned: after.orphaned }).toEqual({ code: 0, orphaned: false });
  });
});

// A message held during an account swap is created before the successor's launch message and sent after it, so the oldest
// message of the run is not the one that started it. The host log says which was sent first.
describe.skipIf(WINDOWS_SKIP)("M19: a restart while a swap's held message still waits for its own turn", () => {
  test("the message sent first is the run's first, not the oldest one: its turn does not end the run", async () => {
    const [held, launch] = [id(), id()];
    const t0 = Date.now() - 60_000;
    const lines = [stamped(t0, user(launch)), stamped(t0 + 1, said("one")), stamped(t0 + 2_000, user(held)), stamped(t0 + 2_001, said("the held one, so far"))];
    const records = [cmd(launch), cmd(held), turn({ uuids: [launch], at: t0 + 1_000 })];
    const during = await attachDead({ records, lines, msgIds: [held, launch] });
    expect({ code: during.code, orphaned: during.orphaned }).toEqual({ code: undefined, orphaned: true });
    const after = await attachDead({ records: [...records, turn({ uuids: [held], at: t0 + 3_000 })], lines, msgIds: [held, launch] });
    expect({ code: after.code, orphaned: after.orphaned }).toEqual({ code: 0, orphaned: false });
  });

  test("an earlier run's sending of a message that was put back is not this run's order", async () => {
    const [held, launch] = [id(), id()];
    const opened = Date.now() - 30_000;
    const lines = [stamped(opened + 10, user(launch)), stamped(opened + 11, said("one")), stamped(opened + 2_000, user(held)), stamped(opened + 2_001, said("the held one, so far"))];
    const records = [{ ...cmd(held), at: opened - 5_000 }, cmd(launch), cmd(held), turn({ uuids: [launch], at: opened + 1_000 })];
    const during = await attachDead({ records, lines, msgIds: [held, launch], openedAt: opened });
    expect({ code: during.code, orphaned: during.orphaned }).toEqual({ code: undefined, orphaned: true });
  });
});

// S53: a Stop settles a run only once the agent is verified gone. `released` and a dead host prove neither.
describe.skipIf(WINDOWS_SKIP)("S53: a Stop is not over while the agent is not verified gone", () => {
  // A host of its own for each test: a session removes the files of its gone host later, when the next test has written its own.
  let HOST = "";
  beforeEach(() => void (HOST = crypto.randomUUID().replaceAll("-", "").slice(0, 12)));
  const hostFile = (ext: "log" | "json") => path.join(DATA, "hosts", `${HOST}.${ext}`);
  const mine: Array<ReturnType<typeof Bun.spawn>> = [];
  afterEach(() => {
    driver.__setLeftoverWaitForTest(undefined);
    for (const c of mine.splice(0)) c.kill(); // only what these tests started, by handle
    for (const ext of ["log", "json"] as const) rmSync(hostFile(ext), { force: true });
  });

  async function sleeper(): Promise<{ child: ReturnType<typeof Bun.spawn>; pid: number; start: string; cmd: string }> {
    const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    mine.push(child);
    const { readProcId } = await import("./host/process-tree.ts");
    let got: Awaited<ReturnType<typeof readProcId>> = null;
    for (let i = 0; i < 100 && (got === null || got === "lookup-failed" || !got.cmd.includes("sleep")); i += 1) {
      await Bun.sleep(20);
      got = await readProcId(child.pid);
    }
    if (got === null || got === "lookup-failed") throw new Error("cannot read the sleeper");
    return { child, ...got };
  }
  /** The host log's record of an agent that is running and cannot be verified: its command line is not the recorded one. */
  function logAgent(agent: { pid: number; start: string }): void {
    mkdirSync(path.join(DATA, "hosts"), { recursive: true, mode: 0o700 });
    writeFileSync(hostFile("log"), `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: agent.pid, start: agent.start, cmd: "claude --recorded" } })}\n`, { mode: 0o600 });
  }

  test("a dead host whose agent may still be working: the stopped run stays open until the agent is gone", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 100 });
    const agent = await sleeper();
    logAgent(agent);
    const b = bare(false, undefined, HOST);
    const r = b.run("run-s53-dead", id());
    r.entry.stopRequested = true;
    const gone = (b.session as unknown as { onGone(): Promise<void> }).onGone();
    // The wait for the agent says so once it found the agent alive; a run that is settled instead is the regression (N54: no fixed sleep).
    await waitFor(() => unverifiedNotes(r.chunks) >= 1 || r.settled(), "the stopped run to wait for its agent, or a settle");
    expect(r.settled()).toBe(false);
    agent.child.kill();
    await agent.child.exited;
    await gone;
    expect(r.settled()).toBe(true);
  });

  test("a forced end that released the host without ending the agent settles nothing", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 100 });
    const [host, agent] = [await sleeper(), await sleeper()];
    logAgent(agent);
    writeFileSync(hostFile("json"), JSON.stringify({
      v: 1, id: HOST, key: `key-${"k".repeat(24)}`, mode: "claude-sdk", endpoint: `unix:${path.join(DATA, "hosts", "no-such.sock")}`,
      taskId: "t", runId: "run-s53-rel", host: { pid: host.pid, start: host.start, cmd: host.cmd },
      agent: { pid: agent.pid, start: agent.start, cmd: "claude --recorded" }, driver: { v: 1 },
    }), { mode: 0o600 });
    const b = bare(false, undefined, HOST);
    const r = b.run("run-s53-rel", id());
    await b.session.stopRun(r.entry);
    expect({ settled: r.settled(), said: statuses(r.chunks).join("\n").includes("may still be working") }).toEqual({ settled: false, said: true });
  });
});

// M27, S70, S73: what a Stop, a delete and the wait itself do while the agent of a gone host cannot be verified.
describe.skipIf(WINDOWS_SKIP)("review M27, S70, S73: the wait for the agent of a gone host", () => {
  // A host of its own for each test: the session before may still be deleting the files of its host.
  let HOST = "";
  let hostLog = "";
  beforeEach(() => {
    HOST = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    hostLog = path.join(DATA, "hosts", `${HOST}.log`);
  });
  const mine: Array<ReturnType<typeof Bun.spawn>> = [];
  const sessions: Session[] = [];
  afterEach(() => {
    driver.__setLeftoverWaitForTest(undefined);
    for (const s of sessions.splice(0)) s.disposeWithoutStopping(); // a wait left open ends with its session
    for (const c of mine.splice(0)) c.kill(); // only what these tests started, by handle
    rmSync(hostLog, { force: true });
  });

  /** A live process the host's log names as its agent under another command line: it cannot be verified or ended. */
  async function unverifiedAgent(): Promise<ReturnType<typeof Bun.spawn>> {
    const child = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    mine.push(child);
    const { readProcId } = await import("./host/process-tree.ts");
    let got: Awaited<ReturnType<typeof readProcId>> = null;
    for (let i = 0; i < 100 && (got === null || got === "lookup-failed" || !got.cmd.includes("sleep")); i += 1) {
      await Bun.sleep(20);
      got = await readProcId(child.pid);
    }
    if (got === null || got === "lookup-failed") throw new Error("cannot read the sleeper");
    mkdirSync(path.join(DATA, "hosts"), { recursive: true, mode: 0o700 });
    writeFileSync(hostLog, `${JSON.stringify({ seq: 1, at: Date.now(), k: "launched", agent: { pid: got.pid, start: got.start, cmd: "claude --recorded" } })}\n`, { mode: 0o600 });
    return child;
  }
  const onGone = (s: Session): Promise<void> => (s as unknown as { onGone(): Promise<void> }).onGone();

  test("M27: Stop pressed again while the run waits for its agent settles nothing", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 100 });
    const agent = await unverifiedAgent();
    const b = bare(false, undefined, HOST);
    sessions.push(b.session);
    const r = b.run("run-m27", id());
    r.entry.stopRequested = true;
    const gone = onGone(b.session);
    // The wait for the agent has begun: it says so once it found the agent alive (N54: not a fixed sleep).
    await waitFor(() => unverifiedNotes(r.chunks) >= 1, "the run to wait for its agent");
    await b.session.stopRun(r.entry);
    expect(r.settled()).toBe(false);
    agent.kill();
    await agent.exited;
    await gone;
    expect({ settled: r.settled(), code: r.code() }).toEqual({ settled: true, code: 130 });
  });

  test("M27: a first Stop on a session whose host already went does not settle it either", async () => {
    // The end of the host's leftovers polls through `sleep`: its first call says that wait has begun (N54: no fixed sleep).
    let leftoverWaitBegan = false;
    const wait = {
      unverifiedWaitMs: 2_000,
      retryMs: 100,
      sleep: (ms: number): Promise<void> => {
        leftoverWaitBegan = true;
        return new Promise((r) => setTimeout(r, ms));
      },
    };
    driver.__setLeftoverWaitForTest(wait);
    const agent = await unverifiedAgent();
    const b = bare(false, undefined, HOST);
    sessions.push(b.session);
    const r = b.run("run-m27-first", id());
    const gone = onGone(b.session); // the end of the host's leftovers still waits on the agent
    await waitFor(() => leftoverWaitBegan, "the end of the host's leftovers to wait on the agent");
    await b.session.stopRun(r.entry);
    expect(r.settled()).toBe(false);
    agent.kill();
    await agent.exited;
    await gone;
    expect({ settled: r.settled(), code: r.code() }).toEqual({ settled: true, code: 130 });
  });

  test("M27 (second half): a Stop pressed while the end of the host sweeps its unsent messages still waits for the agent", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 100 });
    const agent = await unverifiedAgent();
    const b = bare(false, undefined, HOST);
    sessions.push(b.session);
    const r = b.run("run-m27-sweep", id());
    // Hold the sweep that follows the first wait, and learn when the end of the host chains onto it: by then the first wait is
    // over and found nothing stopped, so the Stop below comes in after it, never inside it (N54: placed by that, not a sleep).
    let release!: () => void;
    let chained = false;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const thenOfHeld = held.then.bind(held);
    held.then = ((ok?: (v: void) => unknown, fail?: (e: unknown) => unknown) => {
      chained = true;
      return thenOfHeld(ok, fail);
    }) as typeof held.then;
    (b.session as unknown as { sweeping: Promise<unknown> }).sweeping = held;
    const gone = onGone(b.session);
    await waitFor(() => chained, "the end of the host to reach the held sweep");
    expect(unverifiedNotes(r.chunks)).toBe(0); // the first wait had no stopped run to wait for
    r.entry.stopRequested = true;
    await b.session.stopRun(r.entry);
    expect(unverifiedNotes(r.chunks)).toBe(1); // the Stop's own answer: the host is gone, the agent is not verified
    release();
    // The second wait says so again once it finds the agent alive; without it the run settles here as cancelled.
    await waitFor(() => unverifiedNotes(r.chunks) >= 2 || r.settled(), "the second wait for the agent, or a settle");
    // The agent is not verified gone: the run stays open.
    expect(r.settled()).toBe(false);
    agent.kill();
    await agent.exited;
    await gone;
    expect({ settled: r.settled(), code: r.code() }).toEqual({ settled: true, code: 130 });
  });

  test("S70: a delete or archive is told the agent is not confirmed, and is not held by the wait", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 100 });
    const agent = await unverifiedAgent(); // a log with no state file: a host that is still "starting"
    const b = bare(false, undefined, HOST);
    sessions.push(b.session);
    const r = b.run("run-s70", id());
    const asked = b.session.stopAndConfirm(200);
    expect(await Promise.race([asked, Bun.sleep(4_000).then(() => "held" as const)])).toBe(false);
    expect(r.settled()).toBe(false);
    // Asked again, with the host already known to be gone: the same answer.
    expect(await Promise.race([b.session.stopAndConfirm(200), Bun.sleep(4_000).then(() => "held" as const)])).toBe(false);
    // The wait goes on by itself and settles the run once the agent is gone.
    agent.kill();
    await agent.exited;
    for (let i = 0; i < 100 && !r.settled(); i += 1) await Bun.sleep(50);
    expect({ settled: r.settled(), code: r.code() }).toEqual({ settled: true, code: 130 });
  });

  test("S70 sibling: a Stop on held work is not confirmed while the agent of the gone host is not verified gone", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 100 });
    await unverifiedAgent();
    const b = bare(false, undefined, HOST); // the turn is over: no run is open, the host only holds work
    sessions.push(b.session);
    expect(await Promise.race([b.session.stopAndConfirm(200), Bun.sleep(4_000).then(() => "held" as const)])).toBe(false);
  });

  test("S73: a wait that goes on says once that the agent could not be verified", async () => {
    driver.__setLeftoverWaitForTest({ unverifiedWaitMs: 100, retryMs: 50 });
    await unverifiedAgent();
    const b = bare(false, undefined, HOST);
    sessions.push(b.session);
    const r = b.run("run-s73", id());
    r.entry.stopRequested = true;
    const real = console.warn;
    const lines: string[] = [];
    console.warn = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      void onGone(b.session);
      await Bun.sleep(1_500);
    } finally {
      console.warn = real;
    }
    expect(lines.filter((l) => l.includes("could not be verified"))).toHaveLength(1);
  });
});

describe.skipIf(WINDOWS_SKIP)("M20: in a replay, a turn recorded before the run was opened is not its turn (rules 2 and 6)", () => {
  const t0 = Date.now() - 60_000;
  const m1 = id();
  // T1 (the user's message), Tn1 (the first background command's answer), then Claude is answering the second
  const lines = [
    stamped(t0, user(m1)),
    stamped(t0 + 1, said("one")),
    stamped(t0 + 10_000, said("the first command finished")),
    stamped(t0 + 20_000, said("the second command finished, and")),
  ];
  const records = [cmd(m1), turn({ uuids: [m1], at: t0 + 1_000 }), turn({ origin: "task-notification", at: t0 + 11_000 })];

  test("a reattached continuation is not ended by an earlier continuation's turn", async () => {
    const r = await attachDead({ records, lines, msgIds: [], continuation: true, openedAt: t0 + 19_000 });
    expect({ code: r.code, orphaned: r.orphaned }).toEqual({ code: undefined, orphaned: true });
  });

  test("its own turn, recorded after it was opened, still ends it", async () => {
    const r = await attachDead({ records: [...records, turn({ origin: "task-notification", at: t0 + 21_000 })], lines, msgIds: [], continuation: true, openedAt: t0 + 19_000 });
    expect({ code: r.code, orphaned: r.orphaned }).toEqual({ code: 0, orphaned: false });
  });

  test("a `claude` with no ids: an earlier turn does not end a reattached continuation either", async () => {
    const r = await attachDead({ records: [cmd(m1), turn({ at: t0 + 1_000 })], lines, msgIds: [], continuation: true, openedAt: t0 + 19_000 });
    expect({ code: r.code, orphaned: r.orphaned }).toEqual({ code: undefined, orphaned: true });
  });

  test("rule 2 for a run of ours: a turn older than the run is not matched to it, a later one is", async () => {
    const b = bare(true);
    const m2 = id();
    const { entry } = b.session.addRun({ runId: "run-2", msgId: null, msgIds: [m2], openedAt: t0, onChunk: () => {} } as never);
    b.write(user(m2));
    await b.record(cmd(m2));
    await b.record(turn({ at: t0 - 1_000 }));
    await Bun.sleep(100);
    expect(entry.settled).toBe(false);
    await b.record(turn({ at: t0 + 1_000 }));
    await Bun.sleep(100);
    expect(entry.settled).toBe(true);
  });

  test("matching by ids is unaffected: a turn that lists the run's message ends it whatever its time", async () => {
    const m3 = id();
    const r = await attachDead({ records: [cmd(m3), turn({ uuids: [m3], at: t0 })], lines: [stamped(t0 - 1, user(m3))], msgIds: [m3], openedAt: t0 + 30_000 });
    expect({ code: r.code, orphaned: r.orphaned }).toEqual({ code: 0, orphaned: false });
  });
});

// -- rule 4: which follow-ups still wait for a turn of their own ----------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("S54: a `claude` with no ids, a follow-up whose user line is written after T1's drain", () => {
  test("the turn after it is M2's own turn and ends the run", async () => {
    const b = bare(false);
    const [m1, m2] = [id(), id()];
    const r = b.run("run-1", m1);
    r.entry.msgIds.add(m2);
    b.write(user(m1), said("one"));
    await b.record(cmd(m1));
    await b.record(cmd(m2));
    await b.record(turn()); // T1: M2's line is not on disk yet
    await Bun.sleep(100);
    expect(r.settled()).toBe(false);
    b.write(user(m2, "the follow-up"), said("two"));
    await b.record(turn()); // T2: M2's own turn
    await Bun.sleep(150);
    expect({ settled: r.settled(), code: r.code() }).toEqual({ settled: true, code: 0 });
  });

  test("a turn that comes before M2's line is written (a wake-up) does not end the run", async () => {
    const b = bare(false);
    const [m1, m2] = [id(), id()];
    const r = b.run("run-1", m1);
    r.entry.msgIds.add(m2);
    b.write(user(m1), said("one"));
    await b.record(cmd(m1));
    await b.record(cmd(m2));
    await b.record(turn());
    await b.record(turn()); // still nothing of M2 on disk
    await Bun.sleep(150);
    expect(r.settled()).toBe(false);
  });
});

describe.skipIf(WINDOWS_SKIP)("rule 4: a message an earlier turn read is not waited for again", () => {
  test("three messages, one turn each: the third turn ends the run", async () => {
    const b = bare(false);
    const [m1, m2, m3] = [id(), id(), id()];
    const r = b.run("run-1", m1);
    r.entry.msgIds.add(m2);
    r.entry.msgIds.add(m3);
    for (const m of [m1, m2, m3]) await b.record(cmd(m));
    for (const [m, over] of [[m1, false], [m2, false], [m3, true]] as const) {
      b.write(user(m), said("an answer"));
      await b.record(turn({ uuids: [m] }));
      await Bun.sleep(100);
      expect(r.settled()).toBe(over);
    }
  });

  test("a turn that listed two messages: the next turn, with the third, ends the run", async () => {
    const b = bare(false);
    const [m1, m2, m3] = [id(), id(), id()];
    const r = b.run("run-1", m1);
    r.entry.msgIds.add(m2);
    r.entry.msgIds.add(m3);
    for (const m of [m1, m2, m3]) await b.record(cmd(m));
    b.write(user(m1), user(m2), said("both"));
    await b.record(turn({ uuids: [m1, m2] }));
    await Bun.sleep(100);
    expect(r.settled()).toBe(false);
    b.write(user(m3), said("three"));
    await b.record(turn({ uuids: [m3] }));
    await Bun.sleep(150);
    expect(r.settled()).toBe(true);
  });
});

describe.skipIf(WINDOWS_SKIP)("a continuation has no first message: every message folded into it counts", () => {
  test("a reattached continuation is not ended by its turn while a folded message is unread", async () => {
    const b = bare(true);
    const m = id();
    const { entry } = b.session.addRun({ runId: "run-c", msgId: null, msgIds: [m], continuation: true, onChunk: () => {} });
    await b.record(cmd(m));
    await b.record(turn({ origin: "task-notification" }));
    await Bun.sleep(100);
    expect(entry.settled).toBe(false);
    b.write(user(m), said("the follow-up's answer"));
    await b.record(turn({ uuids: [m] }));
    await Bun.sleep(100);
    expect(entry.settled).toBe(true);
  });

  test("the host dropping a folded message does not fail the continuation: the run's own end settles it", async () => {
    const b = bare(false);
    const m = id();
    const r = b.run("run-c", null, { continuation: true });
    r.entry.msgIds.add(m);
    await b.record({ k: "sdk", ev: { ev: "dropped", msg: m } });
    await Bun.sleep(100);
    expect(r.settled()).toBe(false);
  });
});

describe.skipIf(WINDOWS_SKIP)("a failed run's messages, every state in msgIds", () => {
  test("a delivered message stays delivered (no requeue, no tray, no second send); the unread one goes to the tray", async () => {
    const orchestrator = await import("./orchestrator.ts");
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const { enqueueMessage, claimForRun, markDelivered } = await import("./queued-inputs.ts");
    const b = bare(true);
    const created = await orchestrator.createTask({ title: "states", prompt: "p", agent: "claude-code", workdir: b.cwd, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    const ids: string[] = [];
    for (const raw of ["the first one", "the second one"]) {
      const row = await enqueueMessage({ taskId, harnessId: null, source: "turn", raw, expanded: raw });
      if (!row) throw new Error("no row");
      expect((await claimForRun(taskId, "run-states", { sources: ["turn"] }))?.id).toBe(row.id);
      ids.push(row.id);
    }
    await markDelivered(ids[0]!, "run-states");
    const s = new driver.SdkSession({ taskId, hostId: "0123456789ab", harnessId: "claude-code", cwd: b.cwd, sessionId: b.sessionId, readConfigDir: CONFIG, replay: true, parkAt: 0, seen: new Set() });
    opened.push(s);
    const { agent } = s.addRun({ runId: "run-states", msgId: null, msgIds: ids, onChunk: () => {} });
    let code: number | undefined;
    void agent.done.then((c) => (code = c), () => undefined);
    await s.__injectRecordForTest({ seq: (seq += 1), at: Date.now(), k: "exit", code: 1, signal: null } as never);
    await Bun.sleep(200);
    expect(code).toBe(1);
    expect((await queuedInputs.get(ids[0]!))?.state).toBe("delivered");
    expect(await queuedInputs.get(ids[1]!)).toBeNull();
    expect((await tasks.get(taskId))?.backlog.map((m) => m.text)).toEqual(["the second one"]);
    await orchestrator.deleteTask(taskId);
  });
});

describe.skipIf(WINDOWS_SKIP)("S47: a failed run's lines have the same ids when the log is replayed again", () => {
  test("stderr and the session-died status carry ids built from the host and the run", async () => {
    const [m1, hostId] = [id(), id().replaceAll("-", "").slice(0, 12)];
    const o = { records: [cmd(m1), { k: "exit", code: 1, signal: null }], lines: [user(m1)], msgIds: [m1], hostId, runId: "run-s47" };
    const ids = async (): Promise<Array<[string, string | undefined]>> =>
      (await attachDead(o)).chunks.filter((c) => c.stream === "stderr" || c.data.startsWith(SESSION_DIED_STATUS_PREFIX)).map((c) => [c.stream, c.uuid]);
    const first = await ids();
    expect(first.map(([s]) => s)).toEqual(["stderr", "status"]);
    expect(first.every(([, uuid]) => !!uuid)).toBe(true);
    expect(first[0]![1]).not.toBe(first[1]![1]);
    await driver.cleanupHostFilesWhenDead(hostId, { withTask: false, waitMs: 5_000 }); // the first replay's removal of the log is over
    expect(await ids()).toEqual(first);
  });
});

// A `sending` row the host never received (the core died between the claim and the `cmd`): the log, read to its end, says so.
describe.skipIf(WINDOWS_SKIP)("a message claimed and never sent: what the log's end decides", () => {
  /** A task with M1 and M2 claimed for one run, archived so that nothing tries to run what goes back to the queue. */
  async function claimed(): Promise<{ taskId: string; m1: string; m2: string; row: () => Promise<{ state?: string; echoedRunId?: string | null }> }> {
    const orchestrator = await import("./orchestrator.ts");
    const { queuedInputs, tasks } = await import("./db-async.ts");
    const { enqueueMessage, claimForRun } = await import("./queued-inputs.ts");
    const cwd = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
    const created = await orchestrator.createTask({ title: "never-sent", prompt: "p", agent: "claude-code", workdir: cwd, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in created) throw new Error(created.error);
    const taskId = created.task.id;
    await tasks.update(taskId, { archivedAt: Date.now() });
    const ids: string[] = [];
    for (const raw of ["the first message", "the follow-up"]) {
      const row = await enqueueMessage({ taskId, harnessId: null, source: "turn", raw, expanded: raw });
      if (!row) throw new Error("no row");
      expect((await claimForRun(taskId, `run-${taskId}`, { sources: ["turn"] }))?.id).toBe(row.id);
      ids.push(row.id);
    }
    const [m1, m2] = ids as [string, string];
    return { taskId, m1, m2, row: async () => (await queuedInputs.get(m2)) ?? {} };
  }

  const t0 = () => Date.now() - 60_000;

  test("the host is dead with no end in its log: the follow-up goes back to the queue and the turn that ended ends the run", async () => {
    const t = await claimed();
    const at = t0();
    const r = await attachDead({ taskId: t.taskId, runId: `run-${t.taskId}`, msgIds: [t.m1, t.m2], lines: [stamped(at, user(t.m1)), stamped(at + 1, said("one"))], records: [cmd(t.m1), turn({ uuids: [t.m1], at: at + 1_000 })] });
    expect({ orphaned: r.orphaned, code: r.code }).toEqual({ orphaned: false, code: 0 });
    expect(await t.row()).toMatchObject({ state: "queued", echoedRunId: null });
  });

  test("one failed read of a message does not leave it claimed for ever (N33)", async () => {
    const t = await claimed();
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let failed = false;
    rpc.op = async (name, args) => {
      if (!failed && name === "queuedInputs.get" && args[0] === t.m2) {
        failed = true;
        throw new Error("database is busy");
      }
      return op(name, args);
    };
    try {
      const at = t0();
      await attachDead({ taskId: t.taskId, runId: `run-${t.taskId}`, msgIds: [t.m1, t.m2], lines: [stamped(at, user(t.m1)), stamped(at + 1, said("one"))], records: [cmd(t.m1), turn({ uuids: [t.m1], at: at + 1_000 })] });
    } finally {
      rpc.op = op;
    }
    expect(failed).toBe(true);
    expect(await t.row()).toMatchObject({ state: "queued", echoedRunId: null });
  });

  test("S79/N33: on a live host, a message whose read failed twice is asked about again", async () => {
    const t = await claimed();
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let failures = 0;
    rpc.op = async (name, args) => {
      if (failures < 2 && name === "queuedInputs.get" && args[0] === t.m2) {
        failures += 1;
        throw new Error("database is busy");
      }
      return op(name, args);
    };
    const b = bare(true, t.taskId);
    try {
      b.write(user(t.m1), said("one"));
      b.session.addRun({ runId: `run-${t.taskId}`, msgId: null, msgIds: [t.m1, t.m2], bootReplay: true, onChunk: () => {} } as never);
      await b.record(cmd(t.m1));
      await b.record(turn({ uuids: [t.m1] }));
      // The log is read to its end: the sweep runs, the host is alive, and no `exit` will ever run it again.
      (b.session as unknown as { finishReplay(): void }).finishReplay();
      // Read around the stubbed op, so only the sweep's reads fail.
      const state = (): string | undefined => db.query<{ state: string }, [string]>("SELECT state FROM queued_inputs WHERE id = ?").get(t.m2)?.state;
      for (let i = 0; i < 70 && state() !== "queued"; i += 1) await Bun.sleep(50);
    } finally {
      rpc.op = op;
      b.session.disposeWithoutStopping();
    }
    expect(failures).toBe(2);
    expect(await t.row()).toMatchObject({ state: "queued", echoedRunId: null });
  });

  test("a turn that a later sweep ends is told to the extensions manager and the idle review", async () => {
    const t = await claimed();
    const rpc = (await import("./db-rpc.ts")).getDbRpc() as unknown as { op: (name: string, args: unknown[]) => Promise<unknown> };
    const op = rpc.op.bind(rpc);
    let failures = 0;
    rpc.op = async (name, args) => {
      if (failures < 2 && name === "queuedInputs.get" && args[0] === t.m2) {
        failures += 1;
        throw new Error("database is busy");
      }
      return op(name, args);
    };
    const told: string[] = [];
    const before = driver.setSdkDriverHooks({ openingContinuationRunId: () => null, resendUnread: async () => false, queueMayDrain: () => {}, holdChanged: () => {}, rateLimit: () => {}, sessionIdChanged: () => {} });
    driver.setSdkDriverHooks({ ...before, sessionIdle: (taskId) => void told.push(taskId) });
    const b = bare(true, t.taskId);
    try {
      b.write(user(t.m1), said("one"));
      b.session.addRun({ runId: `run-${t.taskId}`, msgId: null, msgIds: [t.m1, t.m2], bootReplay: true, onChunk: () => {} } as never);
      await b.record(cmd(t.m1));
      await b.record(turn({ uuids: [t.m1] }));
      (b.session as unknown as { finishReplay(): void }).finishReplay();
      // The first sweep could not read the follow-up, so the replay's end found the turn still open and said nothing.
      await waitFor(() => failures === 2, "the two failed reads");
      expect(told).toEqual([]);
      await waitFor(() => told.length > 0, "the end of the turn to be told", 3_000);
      expect(told).toEqual([t.taskId]);
      expect(b.session.turnOpen).toBe(false);
    } finally {
      rpc.op = op;
      driver.setSdkDriverHooks(before);
      b.session.disposeWithoutStopping();
    }
  });

  test("the agent exited after that turn: the run succeeds, not fails", async () => {
    const t = await claimed();
    const at = t0();
    const r = await attachDead({ taskId: t.taskId, runId: `run-${t.taskId}`, msgIds: [t.m1, t.m2], lines: [stamped(at, user(t.m1)), stamped(at + 1, said("one"))], records: [cmd(t.m1), turn({ uuids: [t.m1], at: at + 1_000 }), { k: "exit", code: 0, signal: null }] });
    expect(r.code).toBe(0);
    expect(r.chunks.filter((c) => c.stream === "stderr")).toEqual([]);
    expect(await t.row()).toMatchObject({ state: "queued", echoedRunId: null });
  });

  test("its `cmd` is only later in the log: the host has it, so it is never put back", async () => {
    const t = await claimed();
    const at = t0();
    const r = await attachDead({ taskId: t.taskId, runId: `run-${t.taskId}`, msgIds: [t.m1, t.m2], lines: [stamped(at, user(t.m1)), stamped(at + 1, said("one"))], records: [cmd(t.m1), turn({ uuids: [t.m1], at: at + 1_000 }), cmd(t.m2)] });
    expect(r.code).toBeUndefined();
    expect(r.orphaned).toBe(true);
    expect(await t.row()).toMatchObject({ state: "sending", echoedRunId: `run-${t.taskId}` });
  });

  test("it comes before a message the host has and read: that one is not waited for either", async () => {
    const t = await claimed();
    const { queuedInputs } = await import("./db-async.ts");
    const { enqueueMessage, claimForRun } = await import("./queued-inputs.ts");
    const third = await enqueueMessage({ taskId: t.taskId, harnessId: null, source: "turn", raw: "the third", expanded: "the third" });
    if (!third) throw new Error("no row");
    expect((await claimForRun(t.taskId, `run-${t.taskId}`, { sources: ["turn"] }))?.id).toBe(third.id);
    const at = t0();
    const r = await attachDead({
      taskId: t.taskId, runId: `run-${t.taskId}`, msgIds: [t.m1, t.m2, third.id],
      lines: [stamped(at, user(t.m1)), stamped(at + 1, said("one")), stamped(at + 2, queued(third.id)), stamped(at + 3, said("both"))],
      records: [cmd(t.m1), cmd(third.id), turn({ uuids: [t.m1], at: at + 1_000 })],
    });
    expect({ orphaned: r.orphaned, code: r.code }).toEqual({ orphaned: false, code: 0 });
    expect(await t.row()).toMatchObject({ state: "queued" });
    expect((await queuedInputs.get(third.id))?.state).toBe("delivered");
  });

  test("no `cmd`, but the transcript shows it was read: it is delivered, not put back", async () => {
    const t = await claimed();
    const at = t0();
    const r = await attachDead({ taskId: t.taskId, runId: `run-${t.taskId}`, msgIds: [t.m1, t.m2], lines: [stamped(at, user(t.m1)), stamped(at + 1, said("one")), stamped(at + 500, user(t.m2))], records: [cmd(t.m1), turn({ uuids: [t.m1], at: at + 1_000 })] });
    expect(r.code).toBe(0);
    expect(await t.row()).toMatchObject({ state: "delivered" });
  });
});
