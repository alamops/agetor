// T54, plan §7.5 rows 4 to 9 (old Claude runs) over fake processes and a real transcript file.

import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv } from "../test-data-dir.ts";

// Pinned before anything that reads them is loaded (the tailer reaches the database through db-async).
const ROOT = mkdtempSync(path.join(tmpdir(), "agt-t54-claude-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
process.env.HOME = ROOT;
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
const CONFIG = path.join(ROOT, "config");
const CWD = path.join(ROOT, "work");

const { followClaudeRun, followKeptClaude, sweepIdleClaude, QuestionScanner, toolShellsOf, transcriptIsAtRest } = await import("./claude.ts");
const { jsonlPathFor } = await import("../claude-session-path.ts");
const { FakeProcs } = await import("./test-table.ts");
const { rmTestRoot } = await import("../test-data-dir.ts");
type Follow = Awaited<ReturnType<typeof followClaudeRun>>;

afterAll(() => {
  rmTestRoot(ROOT, process.env.AGETOR_DATA_DIR!);
  restoreEnv();
});

const SID = "5b0e2a52-6f6a-4a64-9d8a-0c4d4a8f1c11";
const ts = (): string => new Date().toISOString();
const user = (text: string, uuid = "u1"): unknown => ({ type: "user", uuid, timestamp: ts(), message: { role: "user", content: text } });
const working = (text: string, uuid = "a1"): unknown => ({
  type: "assistant", uuid, timestamp: ts(),
  message: { id: `m-${uuid}`, role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text }] },
});
const end = (text: string, uuid = "a9"): unknown => ({
  type: "assistant", uuid, timestamp: ts(),
  message: { id: `m-${uuid}`, role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] },
});
const toolUse = (id: string, name: string, uuid: string): unknown => ({
  type: "assistant", uuid, timestamp: ts(),
  message: { id: `m-${uuid}`, role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input: {} }] },
});
const toolResult = (id: string, uuid: string): unknown => ({
  type: "user", uuid, timestamp: ts(),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
});

let n = 0;
let chunks: Array<[string, string]>;
let procs: InstanceType<typeof FakeProcs>;
let seen: Set<string>;
let current: Set<string>;
let running: boolean; // a running subagent row
let settled: number;
let taskId: string;
let runId: string;
let file: string;

beforeEach(() => {
  n += 1;
  chunks = [];
  procs = new FakeProcs();
  seen = new Set();
  current = new Set();
  running = false;
  settled = 0;
  taskId = `task-claude-${process.pid}-${n}`;
  runId = `run-claude-${process.pid}-${n}`;
  file = jsonlPathFor(CWD, SID, CONFIG);
  rmSync(file, { force: true });
  mkdirSync(path.dirname(file), { recursive: true });
});

function writeTranscript(lines: unknown[]): void {
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
}
const append = (...lines: unknown[]): void => { appendFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join("")); };

function claudeUp(): void {
  procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
  procs.add(101, 100, "sleep 0.5");
  procs.add(200, 100, `claude --session-id ${SID} --model sonnet`);
}
const toolShell = (): void => { procs.add(300, 200, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-1.sh && eval 'sleep 99'"); };

function follow(extra: Partial<Parameters<typeof followClaudeRun>[0]> = {}): Promise<Follow> {
  return followClaudeRun({
    deps: procs.deps(),
    taskId, runId, cwd: CWD, sessionId: SID, configDir: CONFIG, mode: null,
    onChunk: (s, d) => { chunks.push([s, d]); },
    seenLineUuids: seen,
    currentRunLineUuids: current,
    hasRunningSubagents: async () => running,
    afterSettle: async () => { settled += 1; },
    pollMs: 20,
    ...extra,
  });
}

async function within<T>(p: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new Error(`not settled in ${ms} ms`)), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function until(what: () => boolean, ms = 5000): Promise<boolean> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) { if (what()) return true; await Bun.sleep(20); }
  return what();
}
function must(out: Follow): Extract<Follow, { kind: "follow" }> {
  if (out.kind !== "follow") throw new Error(`expected follow, got ${JSON.stringify(out)}`);
  return out;
}

describe("§7.5 Claude turn running: follow the transcript; settle at its end; then end claude", () => {
  test("the end of the turn settles the run, then claude (idle, nothing running) is ended, verified", async () => {
    writeTranscript([user("go"), working("step one")]);
    claudeUp();
    const out = must(await follow());
    expect(chunks.some(([s, d]) => s === "assistant" && d === "step one")).toBe(true);
    let done: number | null = null;
    void out.agent.done.then((c) => { done = c; });
    await Bun.sleep(200);
    expect(done).toBeNull();
    expect(procs.signals).toEqual([]);
    append(end("all done"));
    expect(await within(out.agent.done)).toBe(0);
    await within(out.session.whenGone);
    expect(chunks.some(([s, d]) => s === "assistant" && d === "all done")).toBe(true);
    expect(procs.signalled(200)).toBe(true);
    expect(procs.signalled(100)).toBe(false); // the tmux server is the sweep's, and holds the control pane
    expect(out.session.alive()).toBe(false);
    expect(settled).toBe(1);
  });

  test("the transcript's own end for an EARLIER run does not settle this one", async () => {
    writeTranscript([user("old"), end("old answer", "old-end"), user("go", "u2"), working("step", "a2")]);
    seen.add("old-end"); // saved on an earlier run of the task
    claudeUp();
    const out = must(await follow());
    let done = false;
    void out.agent.done.then(() => { done = true; }, () => undefined);
    await Bun.sleep(1500); // longer than the tailer's quiet window for a staged end
    expect(done).toBe(false);
    expect(procs.signals).toEqual([]);
    await out.session.endNow().catch(() => undefined);
    await out.agent.done.catch(() => undefined);
  });
});

describe("§7.5 Claude waiting on a question: end it; the next message resumes", () => {
  test("an unanswered question in the transcript: the question is loaded, claude is ended, the run settles", async () => {
    writeTranscript([user("go"), toolUse("q1", "AskUserQuestion", "a1")]);
    claudeUp();
    const out = must(await follow());
    expect(await within(out.agent.done)).toBe(0);
    await within(out.session.whenGone);
    expect(chunks.some(([s, d]) => s === "tool_use" && d.includes("AskUserQuestion"))).toBe(true);
    expect(procs.signalled(200)).toBe(true);
  });

  test("a question that was answered is not a question", async () => {
    writeTranscript([user("go"), toolUse("q1", "AskUserQuestion", "a1"), toolResult("q1", "u2"), working("thanks", "a2")]);
    claudeUp();
    const out = must(await follow());
    await Bun.sleep(400);
    expect(procs.signals).toEqual([]);
    await out.session.endNow();
    await out.agent.done.catch(() => undefined);
  });

  test("a question that appears while following ends the run too", async () => {
    writeTranscript([user("go"), working("thinking")]);
    claudeUp();
    const out = must(await follow());
    await Bun.sleep(100);
    expect(procs.signals).toEqual([]);
    append(toolUse("q1", "AskUserQuestion", "a2"));
    expect(await within(out.agent.done)).toBe(0);
    await within(out.session.whenGone);
    expect(procs.signalled(200)).toBe(true);
  });

  test("the scanner: open, answered, and a person's own message after it", async () => {
    writeTranscript([toolUse("q1", "AskUserQuestion", "a1")]);
    const s = new QuestionScanner(file);
    expect(await s.scan()).toBe(true);
    append(toolResult("q1", "u2"));
    expect(await s.scan()).toBe(false);
    append(toolUse("q2", "AskUserQuestion", "a3"));
    expect(await s.scan()).toBe(true);
    append(user("never mind, just do it", "u4"));
    expect(await s.scan()).toBe(false);
    append(toolUse("t1", "Bash", "a5")); // another tool is not a question
    expect(await s.scan()).toBe(false);
  });
});

describe("§7.5 Claude waiting on a permission: never ended by a clock", () => {
  test("a tool call with no result stays followed, for as long as it likes; Stop ends it", async () => {
    writeTranscript([user("go"), toolUse("t1", "Bash", "a1")]);
    claudeUp();
    const out = must(await follow());
    let done = false;
    void out.agent.done.then(() => { done = true; }, () => { done = true; });
    await Bun.sleep(1800); // far past the tailer's quiet window and ninety poll ticks
    expect(done).toBe(false);
    expect(procs.signals).toEqual([]);
    expect(out.session.alive()).toBe(true);
    out.agent.kill(); // "press Stop"
    await expect(within(out.agent.done)).rejects.toThrow("cancelled");
    await within(out.session.whenGone);
    expect(procs.signalled(200)).toBe(true);
  });
});

describe("§7.5 Claude turn over, background work still running: follow until nothing runs, then end it", () => {
  test("a tool shell of claude keeps it; when the shell is gone, claude is ended", async () => {
    writeTranscript([user("go"), working("started a server")]);
    claudeUp();
    toolShell();
    const out = must(await follow());
    append(end("started"));
    expect(await within(out.agent.done)).toBe(0); // the run settles at the end of the turn
    await Bun.sleep(500);
    expect(procs.signals).toEqual([]); // but its background work is still running
    expect(out.session.alive()).toBe(true);
    procs.remove(300);
    await within(out.session.whenGone);
    expect(procs.signalled(200)).toBe(true);
  });

  test("a running subagent keeps it too; the process table alone does not decide", async () => {
    writeTranscript([user("go"), working("spawned a subagent")]);
    claudeUp();
    running = true;
    const out = must(await follow());
    append(end("spawned"));
    expect(await within(out.agent.done)).toBe(0);
    await Bun.sleep(500);
    expect(procs.signals).toEqual([]);
    running = false;
    await within(out.session.whenGone);
    expect(procs.signalled(200)).toBe(true);
  });

  test("a new message for the task waits on whenGone (the old session is still there)", async () => {
    writeTranscript([user("go"), working("bg")]);
    claudeUp();
    toolShell();
    const out = must(await follow());
    append(end("bg"));
    await within(out.agent.done);
    let released = false;
    void out.session.whenGone.then(() => { released = true; });
    await Bun.sleep(300);
    expect(released).toBe(false);
    procs.remove(300);
    await within(out.session.whenGone);
    expect(released).toBe(true);
  });

  test("tool shells are claude's direct children that source a shell snapshot, and no other child", () => {
    claudeUp();
    toolShell();
    procs.add(301, 200, "node /x/mcp-server.js"); // an MCP server is not work
    procs.add(302, 300, "sleep 99"); // below a shell: its shell is the one counted
    expect(toolShellsOf(200, procs.procs)).toEqual([300]);
  });
});

describe("§7.5 Claude gone at the start", () => {
  test("its transcript has the end of this run: settle with the real result", async () => {
    writeTranscript([user("go"), end("finished while closed")]);
    const out = must(await follow());
    expect(await within(out.agent.done)).toBe(0);
    expect(chunks.some(([, d]) => d === "finished while closed")).toBe(true);
    expect(out.session.alive()).toBe(false);
    expect(procs.signals).toEqual([]);
  });

  test("no end: the output is loaded and the run is an orphan", async () => {
    writeTranscript([user("go"), working("half way")]);
    expect(await follow()).toEqual({ kind: "orphan", reason: "gone-no-end" });
    expect(chunks.some(([s, d]) => s === "assistant" && d === "half way")).toBe(true);
  });

  test("an end that belongs to an earlier run is no end of this one", async () => {
    writeTranscript([user("old"), end("old answer", "old-end"), user("go", "u2"), working("half way", "a2")]);
    seen.add("old-end");
    expect(await follow()).toEqual({ kind: "orphan", reason: "gone-no-end" });
  });

  test("a transcript that is a link is unreadable: orphan, nothing loaded", async () => {
    const real = path.join(ROOT, "elsewhere.jsonl");
    writeFileSync(real, JSON.stringify(user("secret")) + "\n" + JSON.stringify(end("secret answer")) + "\n");
    rmSync(file, { force: true });
    (await import("node:fs")).symlinkSync(real, file);
    const out = await follow();
    // The reason, not only the kind: "unreadable" orphans with its own text at boot, never as "no end" (an unread file proves no end).
    expect(out).toEqual({ kind: "orphan", reason: "unreadable" });
    expect(chunks).toEqual([]);
  });

  test("S17: no transcript where this core looks, claude alive: the run is an orphan and the process is left alone, never signalled", async () => {
    rmSync(file, { force: true });
    claudeUp();
    const out = await follow();
    expect(out).toMatchObject({ kind: "orphan", reason: "no-transcript" });
    // The caller keeps the process held (`leftRunning`), so nothing starts a second host beside it.
    expect((out as { leftRunning?: Array<{ proc: { pid: number } }> }).leftRunning?.map((m) => m.proc.pid)).toEqual([200]);
    expect(procs.signals).toEqual([]);
  });

  test("no transcript at all and no claude: an orphan with nothing to hold", async () => {
    rmSync(file, { force: true });
    expect(await follow()).toEqual({ kind: "orphan", reason: "no-transcript" });
    expect(procs.signals).toEqual([]);
  });
});

describe("§7.5 Claude dies while followed", () => {
  test("mid-turn: the old build's sentinel, and the run settles", async () => {
    writeTranscript([user("go"), working("half way")]);
    const past = new Date(Date.now() - 60_000);
    utimesSync(file, past, past); // a transcript written a moment ago would veto a death
    claudeUp();
    const out = must(await follow());
    procs.remove(200);
    expect(await within(out.agent.done, 10_000)).toBe(0);
    expect(chunks.some(([s, d]) => s === "status" && d.startsWith("session ended: "))).toBe(true);
  }, 15_000);
});

describe("§7.5 Claude idle, no background work: end it, if its session id is in this database", () => {
  const SIDS = {
    mine: "11111111-1111-4111-8111-111111111111",
    notMine: "22222222-2222-4222-8222-222222222222",
    shell: "33333333-3333-4333-8333-333333333333",
    sub: "44444444-4444-4444-8444-444444444444",
    followed: "55555555-5555-4555-8555-555555555555",
  };

  test("only the idle one whose session id is known is ended", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(101, 100, "sleep 0.5");
    procs.add(201, 100, `claude --session-id ${SIDS.mine}`);
    procs.add(202, 100, `claude --session-id ${SIDS.notMine}`);
    procs.add(203, 100, `claude --resume ${SIDS.shell}`);
    procs.add(303, 203, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-9.sh && eval 'make'");
    procs.add(204, 100, `claude --session-id ${SIDS.sub}`);
    procs.add(205, 100, `claude --session-id ${SIDS.followed}`);
    // the production socket's claude, and one that is not below any tmux at all
    procs.add(600, 1, "tmux -L agetor new-session -d -s x sh");
    procs.add(601, 600, `claude --session-id ${SIDS.mine}`);
    procs.add(700, 1, `claude --session-id ${SIDS.mine}`);
    writeTranscript([user("go"), end("done")]); // every session here is at rest
    const known = new Map<string, string[]>([
      [SIDS.mine, ["t-mine"]], [SIDS.shell, ["t-shell"]], [SIDS.sub, ["t-sub"]], [SIDS.followed, ["t-followed"]],
    ]);
    const result = await sweepIdleClaude({
      deps: procs.deps(),
      followed: new Set([SIDS.followed]),
      taskIdsForSession: async (sid) => known.get(sid) ?? [],
      hasRunningSubagents: async (t) => t === "t-sub",
      transcriptsOf: async () => [file],
    });
    expect(result).toEqual({ ended: 1, kept: 3 });
    expect(procs.signals.map((s) => s.pid).sort()).toEqual([201]);
    expect(procs.signalled(601)).toBe(false);
    expect(procs.signalled(700)).toBe(false);
    expect(procs.signalled(100)).toBe(false);
  });

  async function sweepOne(lines: unknown[] | null, mtimeAgoMs = 0): Promise<{ ended: number; kept: number }> {
    procs = new FakeProcs();
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(201, 100, `claude --session-id ${SIDS.mine}`);
    rmSync(file, { force: true });
    if (lines) {
      writeTranscript(lines);
      const when = new Date(Date.now() - mtimeAgoMs);
      utimesSync(file, when, when);
    }
    return sweepIdleClaude({
      deps: procs.deps(),
      followed: new Set(),
      taskIdsForSession: async () => ["t-mine"],
      hasRunningSubagents: async () => false,
      transcriptsOf: async () => [file],
    });
  }

  test("a session whose last turn is still running is kept, however quiet its transcript is (§7.8: no clock decides)", async () => {
    const hourAgo = 3_600_000;
    for (const lines of [
      [user("go"), working("thinking")], // an assistant message that stopped for a tool
      [user("go"), end("done"), user("and now this", "u2")], // a person typed after the last end of turn
      [user("go"), toolUse("t1", "Bash", "a1"), toolResult("t1", "u2")], // a tool answered, the model has not replied
    ]) {
      expect(await sweepOne(lines, hourAgo)).toEqual({ ended: 0, kept: 1 });
      expect(procs.signals).toEqual([]);
    }
  });

  test("a session whose last turn ended is ended, even when its transcript was written a moment ago", async () => {
    expect(await sweepOne([user("go"), end("done")], 0)).toEqual({ ended: 1, kept: 0 });
    expect(procs.signalled(201)).toBe(true);
  });

  test("no transcript, or an empty one, proves nothing: kept", async () => {
    expect(await sweepOne(null)).toEqual({ ended: 0, kept: 1 });
    writeFileSync(file, "");
    procs = new FakeProcs();
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(201, 100, `claude --session-id ${SIDS.mine}`);
    const out = await sweepIdleClaude({ deps: procs.deps(), followed: new Set(), taskIdsForSession: async () => ["t"], hasRunningSubagents: async () => false, transcriptsOf: async () => [file] });
    expect(out).toEqual({ ended: 0, kept: 1 });
    expect(procs.signals).toEqual([]);
  });

  test("a claude started by another claude's tool is not a session of its own: only the topmost is judged, and ended with what is below it", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(200, 100, `claude --session-id ${SIDS.mine}`);
    procs.add(250, 200, `claude --session-id ${SIDS.notMine}`); // not in this database; below the first
    writeTranscript([user("go"), end("done")]);
    const out = await sweepIdleClaude({
      deps: procs.deps(),
      followed: new Set(),
      taskIdsForSession: async (sid) => (sid === SIDS.mine ? ["t-mine"] : []),
      hasRunningSubagents: async () => false,
      transcriptsOf: async () => [file],
    });
    expect(out).toEqual({ ended: 1, kept: 0 }); // the nested one is not counted as a session left alone
    expect(procs.signals.map((s) => s.pid)).toEqual([250, 200]);
  });
});

describe("transcriptIsAtRest", () => {
  test("looks at the last record of a turn: notes, summaries and a half-written last line do not count", async () => {
    writeTranscript([user("go"), end("done"), { type: "system", subtype: "turn_duration" }, { type: "permission-mode", permissionMode: "auto" }]);
    expect(await transcriptIsAtRest(file)).toBe(true);
    appendFileSync(file, '{"type":"assistant","uuid":"half');
    expect(await transcriptIsAtRest(file)).toBe(true); // a half-written last line is not a record yet
    writeTranscript([user("go"), end("done"), user("again", "u3")]);
    expect(await transcriptIsAtRest(file)).toBe(false);
    writeTranscript([user("go"), { type: "assistant", uuid: "e", isApiErrorMessage: true, message: { id: "e", role: "assistant", stop_reason: "stop_sequence", content: [{ type: "text", text: "529" }] } }]);
    expect(await transcriptIsAtRest(file)).toBe(true);
  });

  test("a file that is a link proves nothing (no-follow)", async () => {
    const real = path.join(ROOT, "linked.jsonl");
    writeFileSync(real, JSON.stringify(end("done")) + "\n");
    rmSync(file, { force: true });
    (await import("node:fs")).symlinkSync(real, file);
    expect(await transcriptIsAtRest(file)).toBe(false);
  });
});

describe("a follower that fails, a lookup that fails", () => {
  test("a transcript read that fails twice in a row ends the follow: the run fails, claude is ended, the task's queue is released", async () => {
    writeTranscript([user("go"), working("bg")]);
    claudeUp();
    const scan = spyOn(QuestionScanner.prototype, "scan").mockRejectedValue(Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }));
    try {
      const out = must(await follow());
      expect(await within(out.agent.done)).toBe(1);
      await within(out.session.whenGone);
      expect(out.session.alive()).toBe(false); // legacyBusy(taskId) is false from here on
      expect(procs.signalled(200)).toBe(true);
      expect(scan.mock.calls.length).toBe(2); // one retry, then over
    } finally { scan.mockRestore(); }
  });

  test("a single failed read is tried again, and the follow carries on", async () => {
    writeTranscript([user("go"), working("bg")]);
    claudeUp();
    const real = QuestionScanner.prototype.scan;
    let calls = 0;
    const scan = spyOn(QuestionScanner.prototype, "scan").mockImplementation(async function (this: InstanceType<typeof QuestionScanner>) {
      calls += 1;
      if (calls === 1) throw new Error("EIO blip");
      return real.call(this);
    });
    try {
      const out = must(await follow());
      while (calls < 3) await Bun.sleep(10);
      expect(out.session.alive()).toBe(true);
      expect(procs.signals).toEqual([]);
      append(end("done"));
      expect(await within(out.agent.done)).toBe(0);
    } finally { scan.mockRestore(); }
  });

  test("a process table that cannot be read is not a death: a live claude is not marked dead by it", async () => {
    writeTranscript([user("go"), working("half way")]);
    const past = new Date(Date.now() - 60_000);
    utimesSync(file, past, past); // an old transcript vetoes nothing
    claudeUp();
    procs.listFails = true; // the first lookup fails: nothing matched, and that is not 'gone'
    const out = must(await follow());
    let done = false;
    void out.agent.done.then(() => { done = true; }, () => { done = true; });
    await Bun.sleep(3500); // the death watch needs four definite 'gone' answers, 400 ms apart
    expect(done).toBe(false);
    expect(chunks.some(([s, d]) => s === "status" && d.startsWith("session ended: "))).toBe(false);
    expect(procs.signals).toEqual([]);
    procs.listFails = false; // the table is readable again: the live claude is found again
    await Bun.sleep(200);
    out.agent.kill();
    await expect(within(out.agent.done)).rejects.toThrow("cancelled");
    expect(procs.signalled(200)).toBe(true);
  }, 15_000);
});


describe("S16: a session is not gone until its process is confirmed gone", () => {
  test("an end that is left alone (the process stays in the table) keeps the task waiting; it is released when the process goes", async () => {
    writeTranscript([user("go"), working("bg")]);
    claudeUp();
    const out = must(await follow());
    out.agent.done.catch(() => undefined); // a Stop cancels the run
    procs.listFails = true; // the table can't be read at the end: its identity can't be confirmed, so it is left alone
    await out.session.endNow();
    expect(procs.signals).toEqual([]);
    expect(out.session.alive()).toBe(true); // legacyBusy stays true: a new message must not start a host beside it
    let gone = false;
    void out.session.whenGone.then(() => { gone = true; });
    await Bun.sleep(80);
    expect(gone).toBe(false);
    procs.listFails = false;
    procs.remove(200);
    await within(out.session.whenGone);
    expect(out.session.alive()).toBe(false);
  });

  test("an end that works releases the task at once", async () => {
    writeTranscript([user("go"), working("bg")]);
    claudeUp();
    const out = must(await follow());
    out.agent.done.catch(() => undefined); // a Stop cancels the run
    await out.session.endNow();
    expect(procs.signalled(200)).toBe(true);
    await within(out.session.whenGone);
    expect(out.session.alive()).toBe(false);
  });
});

describe("M17: a kept session is followed until nothing runs, then ended", () => {
  const known = { hasRunningSubagents: async () => running, transcriptsOf: async () => [file] };

  test("a tool shell keeps it; when the shell is gone and the transcript is at rest it is ended (verified), and only then is the task free", async () => {
    writeTranscript([user("go"), end("done")]);
    claudeUp();
    toolShell();
    const kept = followKeptClaude({ deps: procs.deps(), proc: procs.procs.find((p) => p.pid === 200)!, server: null, sessionId: SID, taskIds: ["t"], pollMs: 20, ...known });
    await Bun.sleep(120);
    expect(kept.alive()).toBe(true);
    expect(procs.signals).toEqual([]);
    procs.remove(300); // the background server ended
    await within(kept.whenGone);
    expect(procs.signalled(200)).toBe(true);
    expect(kept.alive()).toBe(false);
  });

  test("a running subagent row, or a transcript that is not at rest, keeps it; no transcript at all keeps it for good", async () => {
    writeTranscript([user("go"), end("done")]);
    claudeUp();
    running = true;
    const kept = followKeptClaude({ deps: procs.deps(), proc: procs.procs.find((p) => p.pid === 200)!, server: null, sessionId: SID, taskIds: ["t"], pollMs: 20, ...known });
    await Bun.sleep(120);
    expect(procs.signals).toEqual([]);
    running = false;
    append(user("again", "u7")); // a turn runs again
    await Bun.sleep(120);
    expect(procs.signals).toEqual([]);
    await kept.endNow(); // the user's Stop
    expect(procs.signalled(200)).toBe(true);
    await within(kept.whenGone);

    procs = new FakeProcs();
    claudeUp();
    rmSync(file, { force: true });
    const lost = followKeptClaude({ deps: procs.deps(), proc: procs.procs.find((p) => p.pid === 200)!, server: null, sessionId: SID, taskIds: ["t"], pollMs: 20, ...known });
    await Bun.sleep(120);
    expect(procs.signals).toEqual([]);
    expect(lost.alive()).toBe(true);
    procs.remove(200); // it exits by itself
    await within(lost.whenGone);
  });

  test("a process whose identity cannot be confirmed is left alone, watched until it goes, and not signalled again by the follower", async () => {
    writeTranscript([user("go"), end("done")]);
    claudeUp();
    const base = procs.table();
    // The command line read back is not the one that was matched: `endVerified` leaves the process alone.
    const table = { ...base, read: async (pid: number) => { const p = await base.read(pid); return p && p !== "lookup-failed" ? { ...p, cmd: `${p.cmd} (different)` } : p; } };
    const kept = followKeptClaude({ deps: { ...procs.deps(), table }, proc: procs.procs.find((p) => p.pid === 200)!, server: null, sessionId: SID, taskIds: ["t"], pollMs: 20, ...known });
    await Bun.sleep(250);
    expect(procs.signals).toEqual([]); // never signalled: the identity check failed
    expect(kept.alive()).toBe(true); // so the task keeps waiting
    procs.remove(200);
    await within(kept.whenGone);
    expect(kept.alive()).toBe(false);
  });
});

describe("the idle sweep hands a busy session to the caller instead of only leaving it", () => {
  test("a tool shell, a subagent or a transcript not at rest is adopted; an idle one is ended; one that is not ours is neither", async () => {
    claudeUp();
    toolShell();
    writeTranscript([user("go"), end("done")]);
    const adopted: string[] = [];
    const result = await sweepIdleClaude({
      deps: procs.deps(), followed: new Set(), taskIdsForSession: async () => ["t"], hasRunningSubagents: async () => false, transcriptsOf: async () => [file],
      adopt: (s, tasks, o) => { adopted.push(`${s.sessionId}:${tasks.join(",")}:${o.watchOnly}`); },
    });
    expect(result).toEqual({ ended: 0, kept: 1 });
    expect(adopted).toEqual([`${SID}:t:false`]);
    expect(procs.signals).toEqual([]);
  });
});
