// T54: the entry points T60 calls (plan §3.3 row 9, §7.5): follow a run, the note, the queue gate, drop, sweep,
// and the OpenCode server hook. Fake process table, real files.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv } from "../test-data-dir.ts";

const ROOT = mkdtempSync(path.join(tmpdir(), "agt-t54-index-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
process.env.HOME = ROOT;
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
const DATA = process.env.AGETOR_DATA_DIR;
const CONFIG = path.join(ROOT, "config");
const CWD = path.join(ROOT, "work");

const legacy = await import("./index.ts");
const { jsonlPathFor } = await import("../claude-session-path.ts");
const { oneShotPaths } = await import("./logs.ts");
const { FakeProcs } = await import("./test-table.ts");
const { rmTestRoot } = await import("../test-data-dir.ts");
type Deps = Parameters<typeof legacy.followLegacyRun>[1] & object;

afterAll(() => {
  rmTestRoot(ROOT, DATA);
  restoreEnv();
});

const SID = "5b0e2a52-6f6a-4a64-9d8a-0c4d4a8f1c11";
let procs: InstanceType<typeof FakeProcs>;
let running: boolean;
let n = 0;
let chunks: Array<[string, string]>;

beforeEach(() => {
  n += 1;
  procs = new FakeProcs();
  running = false;
  chunks = [];
});

const ids = (): { runId: string; taskId: string } => ({ runId: `run-idx-${process.pid}-${n}`, taskId: `task-idx-${process.pid}-${n}` });
function deps(holders: number[] = [], known: Record<string, string[]> = {}): Deps {
  return {
    process: procs.deps(holders),
    dataDirPath: DATA,
    hasRunningSubagents: async () => running,
    taskIdsForSession: async (sid) => known[sid] ?? [],
    runLineUuids: async () => new Set(),
    transcriptsOf: async () => [jsonlPathFor(CWD, SID, CONFIG)],
  };
}
const onChunk = (stream: string, data: string): void => { chunks.push([stream, data]); };
function transcript(...lines: unknown[]): string {
  const file = jsonlPathFor(CWD, SID, CONFIG);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return file;
}
const user = { type: "user", uuid: "u1", timestamp: new Date().toISOString(), message: { role: "user", content: "go" } };
const working = { type: "assistant", uuid: "a1", timestamp: new Date().toISOString(), message: { id: "m1", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "working" }] } };
const claudeRun = (extra: object = {}) => ({
  ...ids(), kind: "claude-code" as const, harnessId: "h1", cwd: CWD, mode: null, onChunk,
  seenLineUuids: new Set<string>(), claudeSessionId: SID, configDir: CONFIG, ...extra,
});
function claudeUp(): void {
  procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
  procs.add(101, 100, "sleep 0.5");
  procs.add(200, 100, `claude --session-id ${SID}`);
}
async function within<T>(p: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new Error(`not settled in ${ms} ms`)), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

describe("followLegacyRun: what T60 gets back", () => {
  test("a Claude turn running: a handle (done, kill), the note, and the gate for a new message", async () => {
    transcript(user, working);
    claudeUp();
    const run = claudeRun();
    const out = await legacy.followLegacyRun(run, deps());
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(out.note).toBe(legacy.LEGACY_STARTED_BEFORE_UPDATE_NOTE);
    expect(out.note).toBe("Started before the update. If it looks stuck, press Stop; a message you send waits until it ends.");
    expect(legacy.legacyNoteFor(run.runId)).toBe(legacy.LEGACY_STARTED_BEFORE_UPDATE_NOTE);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    let waited = false;
    void legacy.whenLegacyGone(run.taskId).then(() => { waited = true; });
    await Bun.sleep(150);
    expect(waited).toBe(false); // a message for the task waits for the old session
    // Stop
    out.agent.kill();
    await expect(within(out.agent.done)).rejects.toThrow("cancelled");
    await within(legacy.whenLegacyGone(run.taskId));
    expect(waited).toBe(true);
    expect(legacy.legacyBusy(run.taskId)).toBe(false);
    expect(legacy.legacyNoteFor(run.runId)).toBeNull();
    expect(procs.signalled(200)).toBe(true);
    expect(procs.signalled(100)).toBe(true); // claude was the last agent: only the control session was left, so the server went too
  });

  test("Claude gone, no end in the transcript: an orphan, with the output loaded", async () => {
    transcript(user, working);
    const out = await legacy.followLegacyRun(claudeRun(), deps());
    expect(out).toEqual({ kind: "orphan", reason: "gone-no-end" });
    expect(chunks.some(([s, d]) => s === "assistant" && d === "working")).toBe(true);
  });

  test("a Claude run with no session id has nothing to follow", async () => {
    expect(await legacy.followLegacyRun(claudeRun({ claudeSessionId: null }), deps())).toEqual({ kind: "orphan", reason: "no-transcript" });
  });

  test("a one-shot run: the handle settles when the log ends; nothing is queued behind it afterwards", async () => {
    const run = { ...ids(), kind: "codex" as const, harnessId: "h1", cwd: CWD, mode: null, onChunk, seenLineUuids: new Set<string>() };
    const p = oneShotPaths("codex", DATA, run.runId);
    mkdirSync(path.dirname(p.log), { recursive: true });
    writeFileSync(p.log, JSON.stringify({ type: "turn.completed" }) + "\n");
    const out = await legacy.followLegacyRun(run, deps());
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(out.note).toBeNull();
    expect(await within(out.agent.done)).toBe(0);
    await within(legacy.whenLegacyGone(run.taskId));
    expect(legacy.legacyBusy(run.taskId)).toBe(false);
  });

  test("a one-shot run alive: Stop ends its process, verified, through dropLegacyTask (delete, archive, switch)", async () => {
    const run = { ...ids(), kind: "codex" as const, harnessId: "h1", cwd: CWD, mode: null, onChunk, seenLineUuids: new Set<string>() };
    const p = oneShotPaths("codex", DATA, run.runId);
    mkdirSync(path.dirname(p.log), { recursive: true });
    writeFileSync(p.log, JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "hi" } }) + "\n");
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c codex");
    procs.add(200, 100, "codex exec --json -");
    const out = await legacy.followLegacyRun(run, deps([200]));
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    await within(legacy.dropLegacyTask(run.taskId));
    await within(out.agent.done);
    expect(procs.signalled(200)).toBe(true);
    expect(legacy.legacyBusy(run.taskId)).toBe(false);
  });

  test("dropLegacyTask for a task with nothing old is a no-op", async () => {
    await legacy.dropLegacyTask("task-with-nothing");
    expect(procs.signals).toEqual([]);
  });

  test("endAllLegacy (Stop all and quit) ends every held session", async () => {
    transcript(user, working);
    claudeUp();
    const run = claudeRun();
    const out = await legacy.followLegacyRun(run, deps());
    if (out.kind !== "follow") throw new Error("expected follow");
    void out.agent.done.catch(() => undefined);
    await within(legacy.endAllLegacy());
    expect(procs.signalled(200)).toBe(true);
    expect(legacy.legacyBusy(run.taskId)).toBe(false);
  });

  test("a plain quit or a daemon stop keeps a followed old session working (§7.5); only an explicit stop-tasks choice ends it", async () => {
    transcript(user, working);
    claudeUp();
    const run = claudeRun();
    const out = await legacy.followLegacyRun(run, deps());
    if (out.kind !== "follow") throw new Error("expected follow");
    void out.agent.done.catch(() => undefined);
    // What both quit paths do today (`index.ts`, `headless.ts`): no stop-tasks choice exists, so none is passed.
    expect(await within(legacy.endLegacyOnQuit({ stopTasks: false }))).toBe(false);
    expect(procs.signals).toEqual([]);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    // The explicit choice (T62's "Stop all and quit", `daemon stop --stop-tasks`) ends it.
    expect(await within(legacy.endLegacyOnQuit({ stopTasks: true }))).toBe(true);
    expect(procs.signalled(200)).toBe(true);
    expect(legacy.legacyBusy(run.taskId)).toBe(false);
  });

  test("both quit paths reach the old processes only through quit-tasks.ts's endLegacyOnQuit, never endAllLegacy directly", async () => {
    const { readFileSync } = await import("node:fs");
    for (const file of ["../index.ts", "../headless.ts", "../quit-tasks.ts"]) {
      const source = readFileSync(path.join(import.meta.dir, file), "utf8");
      expect(source).not.toMatch(/\bendAllLegacy\(/);
    }
    expect(readFileSync(path.join(import.meta.dir, "../quit-tasks.ts"), "utf8")).toMatch(/endLegacyOnQuit\(opts\)/);
    expect(readFileSync(path.join(import.meta.dir, "../quit-tasks.ts"), "utf8")).toMatch(/deps\.endLegacy\(\{ stopTasks \}\)/);
    // the app applies the choice through `createQuitAgents` (which calls `applyQuitTasks`), the headless core through
    // `endAgentsOnShutdown` (its `applyTasks` dependency is `applyQuitTasks`)
    expect(readFileSync(path.join(import.meta.dir, "../index.ts"), "utf8")).toMatch(/createQuitAgents\(/);
    expect(readFileSync(path.join(import.meta.dir, "../quit-tasks.ts"), "utf8")).toMatch(/await applyQuitTasks\(wanted, deps\)/);
    expect(readFileSync(path.join(import.meta.dir, "../headless.ts"), "utf8")).toMatch(/applyQuitTasks\(choice\)/);
  });

  test("cursor's retired tmux driver: what is left of it is ended by its log, then the run is an orphan", async () => {
    const run = { ...ids(), kind: "cursor" as const, harnessId: "h1", cwd: CWD, mode: null, onChunk, seenLineUuids: new Set<string>() };
    const log = path.join(DATA, "cursor-logs", `${run.runId}.jsonl`);
    mkdirSync(path.dirname(log), { recursive: true });
    writeFileSync(log, "");
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c cursor-agent");
    procs.add(200, 100, "cursor-agent --print");
    procs.add(201, 100, "cursor-agent --print"); // another run's
    expect(await legacy.followLegacyRun(run, deps([200]))).toEqual({ kind: "orphan", reason: "retired-driver" });
    expect(procs.signals.map((s) => s.pid)).toEqual([200]);
  });

  test("antigravity and fx never ran in a tmux session a run can name: an orphan, nothing signalled", async () => {
    for (const kind of ["antigravity", "fx"] as const) {
      procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c agy");
      procs.add(200, 100, "agy -p");
      const out = await legacy.followLegacyRun({ ...ids(), kind, harnessId: "h1", cwd: CWD, mode: null, onChunk, seenLineUuids: new Set() }, deps());
      expect(out).toEqual({ kind: "orphan", reason: "retired-driver" });
    }
    expect(procs.signals).toEqual([]);
  });
});

describe("sweepLegacyTmux: the idle sessions, then the idle server", () => {
  test("an idle Claude of this database is ended, then the server with only the control session goes", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(101, 100, "sleep 0.5");
    procs.add(200, 100, `claude --session-id ${SID}`);
    transcript(user, { type: "assistant", uuid: "a9", timestamp: new Date().toISOString(), message: { id: "m9", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
    const out = await legacy.sweepLegacyTmux(deps([], { [SID]: ["t1"] }));
    expect(out.claude).toEqual({ ended: 1, kept: 0 });
    expect(out.servers).toEqual({ ended: 1, kept: 0 });
    expect(procs.signals.map((s) => s.pid)).toEqual([200, 101, 100]);
  });

  test("an idle-looking Claude whose transcript shows a turn running is left alone, and so is its server", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(200, 100, `claude --session-id ${SID}`);
    transcript(user, working);
    const out = await legacy.sweepLegacyTmux(deps([], { [SID]: ["t1"] }));
    expect(out.claude).toEqual({ ended: 0, kept: 1 });
    expect(out.servers).toEqual({ ended: 0, kept: 1 });
    expect(procs.signals).toEqual([]);
    await legacy.dropLegacyTask("t1"); // it was held (M17): Stop ends it
    expect(procs.signalled(200)).toBe(true);
  });

  test("a Claude this database does not know is left alone, and so is the server it lives under", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(200, 100, `claude --session-id ${SID}`);
    const out = await legacy.sweepLegacyTmux(deps());
    expect(out.claude).toEqual({ ended: 0, kept: 1 });
    expect(out.servers).toEqual({ ended: 0, kept: 1 });
    expect(procs.signals).toEqual([]);
  });

  test("a session a run follows is not swept from under it", async () => {
    transcript(user, working);
    claudeUp();
    const run = claudeRun();
    const out = await legacy.followLegacyRun(run, deps());
    if (out.kind !== "follow") throw new Error("expected follow");
    void out.agent.done.catch(() => undefined);
    const swept = await legacy.sweepLegacyTmux(deps([], { [SID]: [run.taskId] }));
    expect(swept.claude).toEqual({ ended: 0, kept: 0 });
    expect(procs.signals).toEqual([]);
    await legacy.dropLegacyTask(run.taskId);
  });
});

describe("endLegacyOpencodeServer: the hook opencode-server.ts calls once an adopted legacy server is idle", () => {
  test("the server process is found by its log below our tmux, ended verified, and the idle tmux server goes with it", async () => {
    const logPath = path.join(DATA, "opencode-servers", "h1.log");
    mkdirSync(path.dirname(logPath), { recursive: true });
    writeFileSync(logPath, "");
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-opencode-h1 sh -c opencode");
    procs.add(101, 100, "sleep 0.5");
    procs.add(200, 100, "opencode serve --port 4096");
    expect(await legacy.endLegacyOpencodeServer({ harnessId: "h1", logPath }, deps([200]))).toBe("ended");
    expect(procs.signals.map((s) => s.pid)).toEqual([200, 101, 100]);
  });

  test("a server that is already gone is 'gone'; a process failing its check is left alone", async () => {
    const logPath = path.join(DATA, "opencode-servers", "h2.log");
    expect(await legacy.endLegacyOpencodeServer({ harnessId: "h2", logPath }, deps())).toBe("gone");
    expect(procs.signals).toEqual([]);
  });
});


describe("M17 §7.5 rows 7, 9 and 10: a busy old Claude the sweep keeps is held, followed and ended", () => {
  const idleTranscript = () => transcript(user, { type: "assistant", uuid: "a9", timestamp: new Date().toISOString(), message: { id: "m9", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
  const shell = (): void => { procs.add(300, 200, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-1.sh && eval 'sleep 99'"); };

  test("row 10: a task whose old session is busy is busy (a new message waits), and is released when nothing runs and the session is ended (row 7)", async () => {
    claudeUp();
    shell(); // a background dev server the turn left behind
    idleTranscript();
    const taskId = "t-kept-7";
    const out = await legacy.sweepLegacyTmux(deps([], { [SID]: [taskId] }));
    expect(out.claude).toEqual({ ended: 0, kept: 1 });
    expect(legacy.legacyBusy(taskId)).toBe(true);
    let released = false;
    void legacy.whenLegacyGone(taskId).then(() => { released = true; });
    await Bun.sleep(200);
    expect(released).toBe(false);
    expect(procs.signals).toEqual([]);
    procs.remove(300); // the server ended: nothing runs and the transcript is at rest
    await within(legacy.whenLegacyGone(taskId), 6000);
    expect(procs.signalled(200)).toBe(true);
    expect(legacy.legacyBusy(taskId)).toBe(false);
    expect(released).toBe(true);
  }, 15_000);

  test("row 9: delete, archive or a harness switch (dropLegacyTask) ends it at once, whatever it is doing", async () => {
    claudeUp();
    shell();
    idleTranscript();
    const taskId = "t-kept-9";
    await legacy.sweepLegacyTmux(deps([], { [SID]: [taskId] }));
    expect(legacy.legacyBusy(taskId)).toBe(true);
    await legacy.dropLegacyTask(taskId);
    expect(procs.signalled(200)).toBe(true);
    await within(legacy.whenLegacyGone(taskId));
    expect(legacy.legacyBusy(taskId)).toBe(false);
  });

  test("Stop all and quit (endAllLegacy) reaches a kept session too, and a plain quit does not", async () => {
    claudeUp();
    shell();
    idleTranscript();
    const taskId = "t-kept-all";
    await legacy.sweepLegacyTmux(deps([], { [SID]: [taskId] }));
    expect(await legacy.endLegacyOnQuit({ stopTasks: false })).toBe(false);
    expect(procs.signals).toEqual([]);
    expect(await legacy.endLegacyOnQuit({ stopTasks: true })).toBe(true);
    expect(procs.signalled(200)).toBe(true);
  });

  test("a session that is not in this database is not held", async () => {
    claudeUp();
    shell();
    idleTranscript();
    await legacy.sweepLegacyTmux(deps());
    expect(legacy.legacyBusy("t-not-ours")).toBe(false);
    expect(procs.signals).toEqual([]);
  });
});

describe("S17: a transcript this core cannot find does not end a live old turn", () => {
  test("the run is an orphan, claude is never signalled, and the task stays busy until it is gone", async () => {
    claudeUp();
    const run = claudeRun({ cwd: path.join(ROOT, "elsewhere") }); // the transcript is not where this core computes it
    const out = await legacy.followLegacyRun(run, deps());
    expect(out).toEqual({ kind: "orphan", reason: "no-transcript" });
    expect(procs.signals).toEqual([]);
    expect(legacy.legacyBusy(run.taskId)).toBe(true); // no second host starts beside it
    await legacy.dropLegacyTask(run.taskId); // the user's Stop
    expect(procs.signalled(200)).toBe(true);
  });
});

describe("S16: a one-shot run is not gone until its process is confirmed gone", () => {
  test("a Stop whose end is left alone resolves the run but keeps the task busy until the process goes", async () => {
    const run = { ...ids(), kind: "codex" as const, harnessId: "h1", cwd: CWD, mode: null, onChunk, seenLineUuids: new Set<string>() };
    const p = oneShotPaths("codex", DATA, run.runId);
    mkdirSync(path.dirname(p.log), { recursive: true });
    writeFileSync(p.log, JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "hi" } }) + "\n");
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c codex");
    procs.add(200, 100, "codex exec --json -");
    const out = await legacy.followLegacyRun(run, deps([200]));
    if (out.kind !== "follow") throw new Error("expected follow");
    void out.agent.done.catch(() => undefined);
    // The table cannot be read at the end: the identity check fails, so the process is left alone.
    procs.listFails = true;
    await legacy.dropLegacyTask(run.taskId);
    expect(procs.signals).toEqual([]);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    procs.listFails = false;
    procs.remove(200);
    await within(legacy.whenLegacyGone(run.taskId), 6000);
    expect(legacy.legacyBusy(run.taskId)).toBe(false);
  }, 15_000);
});

describe("review S16: a lookup that could not be made never counts as gone", () => {
  /** The fake table's deps with a holder lookup this test can switch from failing to answering. */
  function flaky(): { d: Deps; answer: (holders: number[]) => void } {
    const d = deps();
    let holders: number[] | "lookup-failed" = "lookup-failed";
    d.process.openFiles = async () => (holders === "lookup-failed" ? holders : new Set(holders));
    return { d, answer: (h) => { holders = h; } };
  }
  const oneShotRun = (kind: "codex" | "cursor") => ({ ...ids(), kind, harnessId: "h1", cwd: CWD, mode: null, onChunk, seenLineUuids: new Set<string>() });
  function oneShotLog(runId: string, ...lines: unknown[]): void {
    const p = oneShotPaths("codex", DATA, runId);
    mkdirSync(path.dirname(p.log), { recursive: true });
    writeFileSync(p.log, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  }
  function codexUp(): void {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c codex");
    procs.add(200, 100, "codex exec --json -");
  }
  const said = { type: "item.completed", item: { id: "i1", type: "agent_message", text: "hi" } };

  test("lsof failure at a Stop: still busy, and the process is ended once it can be looked for", async () => {
    const run = oneShotRun("codex");
    oneShotLog(run.runId, said);
    codexUp();
    const { d, answer } = flaky();
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    void out.agent.done.catch(() => undefined);
    await legacy.dropLegacyTask(run.taskId); // the user's Stop, with the open-file lookup failing
    await Bun.sleep(100);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    answer([200]);
    await within(legacy.whenLegacyGone(run.taskId), 6000);
    expect(procs.signalled(200)).toBe(true);
  }, 15_000);

  test("lsof failure after the turn's own end: still busy until the process can be looked for", async () => {
    const run = oneShotRun("codex");
    oneShotLog(run.runId, said, { type: "turn.completed", usage: {} });
    codexUp();
    const { d, answer } = flaky();
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    await within(out.agent.done);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    answer([200]);
    await within(legacy.whenLegacyGone(run.taskId), 6000);
    expect(procs.signalled(200)).toBe(true);
  }, 15_000);

  // M22: a followed run that is done while its process is still held shows nothing that says so, and no Stop.
  async function noted(runId: string): Promise<string | null> {
    const until = Date.now() + 2000;
    while (legacy.legacyNoteFor(runId) === null && Date.now() < until) await Bun.sleep(20);
    return legacy.legacyNoteFor(runId);
  }

  test("a followed one-shot whose run is done but whose process is still held carries the note, and Stop waits for its end", async () => {
    const run = oneShotRun("codex");
    oneShotLog(run.runId, said, { type: "turn.completed", usage: {} });
    codexUp();
    const { d, answer } = flaky();
    d.latestRunIdOfTask = async () => run.runId;
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    await within(out.agent.done);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    expect(await noted(run.runId)).toBe(legacy.LEGACY_HOLDS_TASK_NOTE);
    answer([200]);
    await within(legacy.dropLegacyTask(run.taskId));
    expect(procs.signalled(200)).toBe(true); // by the time the Stop returns
    await within(legacy.whenLegacyGone(run.taskId), 6000);
    await Bun.sleep(20);
    expect(legacy.legacyNoteFor(run.runId)).toBeNull();
  }, 15_000);

  test("a followed Claude whose turn is over while a background command runs carries the note", async () => {
    transcript(user, { type: "assistant", uuid: "a9", timestamp: new Date().toISOString(), message: { id: "m9", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
    claudeUp();
    procs.add(300, 200, "/bin/zsh -c source /c/shell-snapshots/snapshot-zsh-1.sh && eval 'sleep 99'");
    const run = claudeRun();
    const d = deps();
    d.latestRunIdOfTask = async () => run.runId;
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.agent.done)).toBe(0);
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    expect(await noted(run.runId)).toBe(legacy.LEGACY_HOLDS_TASK_NOTE);
    await within(legacy.dropLegacyTask(run.taskId));
    await within(legacy.whenLegacyGone(run.taskId));
    await Bun.sleep(20);
    expect(legacy.legacyNoteFor(run.runId)).toBeNull();
  }, 15_000);

  test("Claude with no transcript here and a process table that cannot be read: the task is held, not freed", async () => {
    claudeUp();
    procs.listFails = true;
    const run = claudeRun({ cwd: path.join(ROOT, "elsewhere-unsure") });
    expect(await legacy.followLegacyRun(run, deps())).toEqual({ kind: "orphan", reason: "no-transcript" });
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    procs.listFails = false;
    await Bun.sleep(1500);
    expect(legacy.legacyBusy(run.taskId)).toBe(true); // it is there after all
    expect(procs.signals).toEqual([]); // and was not signalled for being unreadable
    await legacy.dropLegacyTask(run.taskId); // the user's Stop
    await within(legacy.whenLegacyGone(run.taskId), 6000);
    expect(procs.signalled(200)).toBe(true);
  }, 15_000);

  test("Cursor's retired driver with a failing lookup: the task is held until the old process is found and ended", async () => {
    const run = oneShotRun("cursor");
    codexUp();
    const { d, answer } = flaky();
    expect(await legacy.followLegacyRun(run, d)).toEqual({ kind: "orphan", reason: "retired-driver" });
    expect(legacy.legacyBusy(run.taskId)).toBe(true);
    answer([200]);
    await within(legacy.whenLegacyGone(run.taskId), 6000);
    expect(procs.signalled(200)).toBe(true);
  }, 15_000);

  test("an old OpenCode server that could not be looked for is not reported gone", async () => {
    codexUp();
    const { d } = flaky();
    expect(await legacy.endLegacyOpencodeServer({ harnessId: "h9", logPath: path.join(DATA, "opencode-servers", "h9.log") }, d)).toBe("left-alone");
  });
});

describe("review N23: a kept session's folder is resolved once, not on every poll", () => {
  test("the second look at the same task asks nothing about the folder again", async () => {
    const { tasks } = await import("../db.ts");
    const { makeTask } = await import("../db-rpc-test-util.ts");
    const first = path.join(ROOT, "n23-first");
    const second = path.join(ROOT, "n23-second");
    const link = path.join(ROOT, "n23-link");
    mkdirSync(first, { recursive: true });
    mkdirSync(second, { recursive: true });
    symlinkSync(first, link);
    const task = makeTask({ workdir: link });
    tasks.insert(task);
    const real = legacy.defaultLegacyDeps();
    const [before] = await real.transcriptsOf(SID, [task.id]);
    mkdirSync(path.dirname(before!), { recursive: true });
    writeFileSync(before!, ""); // the transcript is there: the folder's name was right
    const [again] = await real.transcriptsOf(SID, [task.id]);
    // Only a new resolution could follow the link to its new target.
    rmSync(link);
    symlinkSync(second, link);
    const [afterwards] = await real.transcriptsOf(SID, [task.id]);
    expect([again, afterwards]).toEqual([before, before]);
    tasks.delete(task.id);
  });
});

describe("review S16: a sweep that cannot look proves nothing", () => {
  const atRest = { type: "assistant", uuid: "a9", timestamp: new Date().toISOString(), message: { id: "m9", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } };
  const until = async (p: () => boolean, what: string): Promise<void> => {
    for (let i = 0; i < 100 && !p(); i++) await Bun.sleep(100);
    if (!p()) throw new Error(`timed out waiting for ${what}`);
  };

  test("a process table that cannot be listed: the tasks of old runs wait, and are swept once it can", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(200, 100, `claude --session-id ${SID}`);
    transcript(user, atRest);
    const base = deps([], { [SID]: ["t-s16-list"] });
    let failing = true;
    const table = base.process.table;
    const d = {
      ...base,
      process: { ...base.process, table: { ...table, list: async () => (failing ? ("lookup-failed" as const) : table.list()) } },
      legacyTaskIds: async () => ["t-s16-list"],
    };
    await legacy.sweepLegacyTmux(d);
    expect(legacy.legacyBusy("t-s16-list")).toBe(true); // nothing may start beside a claude nobody has looked for
    expect(procs.signals).toEqual([]);
    failing = false;
    await until(() => !legacy.legacyBusy("t-s16-list"), "the retried sweep to end the idle session");
    expect(procs.signalled(200)).toBe(true);
  });

  test("N40: the note of a task held for a sweep that could not look promises no more than Stop does", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    const base = deps([], {});
    let failing = true;
    const table = base.process.table;
    const list = async () => (failing ? ("lookup-failed" as const) : table.list());
    const d = { ...base, process: { ...base.process, table: { ...table, list } }, legacyTaskIds: async () => ["t-n40-note"], latestRunIdOfTask: async () => "r-n40-note" };
    await legacy.sweepLegacyTmux(d);
    await until(() => legacy.legacyNoteFor("r-n40-note") !== null, "the note");
    expect(legacy.legacyNoteFor("r-n40-note")).toBe(legacy.LEGACY_UNSWEPT_NOTE);
    failing = false;
    await until(() => legacy.legacyNoteFor("r-n40-note") === null, "the retried sweep");
  });

  test("N40: stopping every unswept task runs one look at a time, not one per task", async () => {
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    const base = deps([], {});
    const table = base.process.table;
    const tasks = ["t-n40-a", "t-n40-b", "t-n40-c", "t-n40-d", "t-n40-e"];
    let failing = true;
    let running = 0;
    let most = 0;
    const list = async () => {
      running += 1;
      most = Math.max(most, running);
      await Bun.sleep(30);
      running -= 1;
      return failing ? ("lookup-failed" as const) : table.list();
    };
    const d = { ...base, process: { ...base.process, table: { ...table, list } }, legacyTaskIds: async () => tasks };
    await legacy.sweepLegacyTmux(d);
    most = 0;
    await Promise.all(tasks.map((t) => legacy.dropLegacyTask(t)));
    expect(most).toBe(1);
    failing = false;
    await until(() => tasks.every((t) => !legacy.legacyBusy(t)), "the retried sweep");
  });

  test("N46: a followed Claude that settles normally never shows the holding note on the way out", async () => {
    transcript(user, atRest);
    claudeUp();
    const run = claudeRun();
    const d = deps();
    d.latestRunIdOfTask = async () => run.runId;
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    let seen: string | null = null;
    let looking = true;
    const watch = (async () => {
      while (looking) {
        const note = legacy.legacyNoteFor(run.runId);
        if (note === legacy.LEGACY_HOLDS_TASK_NOTE) seen = note;
        await Bun.sleep(2);
      }
    })();
    await out.agent.done;
    await legacy.whenLegacyGone(run.taskId);
    await Bun.sleep(50);
    looking = false;
    await watch;
    expect(seen).toBeNull();
  }, 15_000);

  // N52: N46 had two halves, and each one alone hid the other's absence. One test per half.
  test("N46 (grace): a claude that takes a moment to go after its turn settled never shows the holding note", async () => {
    transcript(user, atRest);
    claudeUp();
    const run = claudeRun();
    const d = deps();
    // The process goes 250 ms after it is told to, and the end waits for it: the run is settled while its process is still there.
    const table = procs.table();
    const slow: Deps["process"] = {
      ...d.process,
      termWaitMs: 2_000,
      sleep: (ms: number) => Bun.sleep(Math.min(ms, 20)),
      table: { ...table, signal: (pid: number, signal: string) => { procs.signals.push({ pid, signal }); setTimeout(() => procs.remove(pid), 250); } } as never,
    };
    d.process = slow;
    d.latestRunIdOfTask = async () => run.runId;
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    let seen: string | null = null;
    let looking = true;
    const watch = (async () => {
      while (looking) {
        const note = legacy.legacyNoteFor(run.runId);
        if (note === legacy.LEGACY_HOLDS_TASK_NOTE) seen = note;
        await Bun.sleep(2);
      }
    })();
    await out.agent.done;
    await legacy.whenLegacyGone(run.taskId);
    await Bun.sleep(100);
    looking = false;
    await watch;
    expect(procs.signalled(200)).toBe(true); // it was ended, and took its time
    expect(seen).toBeNull();
  }, 15_000);

  test("N46 (early wake): an idle claude is ended when its turn settles, not at the next poll", async () => {
    transcript(user, working);
    claudeUp();
    const run = claudeRun();
    const d = deps();
    d.latestRunIdOfTask = async () => run.runId;
    const out = await legacy.followLegacyRun(run, d);
    if (out.kind !== "follow") throw new Error("expected follow");
    // The follower is now asleep until its next poll (1 s); the turn ends 300 ms in.
    await Bun.sleep(300);
    transcript(user, working, atRest);
    await out.agent.done;
    const settledAt = Date.now();
    await until(() => procs.signalled(200), "the idle claude to be ended");
    expect(Date.now() - settledAt).toBeLessThan(500);
    await within(legacy.whenLegacyGone(run.taskId));
  }, 15_000);

  test("a check that throws for one session does not abort the sweep: that one is held, the others are swept", async () => {
    const other = "6c1f3b63-7a7b-4b75-8e9b-1d5e5b9a2d22";
    procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c claude");
    procs.add(200, 100, `claude --session-id ${other}`);
    procs.add(300, 100, `claude --session-id ${SID}`);
    transcript(user, atRest);
    const d = {
      ...deps([], { [other]: ["t-s16-throws"], [SID]: ["t-s16-fine"] }),
      hasRunningSubagents: async (taskId: string) => {
        if (taskId === "t-s16-throws") throw new Error("database is busy");
        return false;
      },
    };
    const out = await legacy.sweepLegacyTmux(d);
    expect(out.claude).toEqual({ ended: 1, kept: 1 });
    expect(legacy.legacyBusy("t-s16-throws")).toBe(true);
    expect(procs.signalled(300)).toBe(true);
    expect(procs.signalled(200)).toBe(false);
    await legacy.dropLegacyTask("t-s16-throws");
  });
});
