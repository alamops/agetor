// T54: the entry points T60 calls (plan §3.3 row 9, §7.5): follow a run, the note, the queue gate, drop, sweep,
// and the OpenCode server hook. Fake process table, real files.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = mkdtempSync(path.join(tmpdir(), "agt-t54-index-"));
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
  test("a Claude turn running: a handle (done, kill, writeInput), the note, and the gate for a new message", async () => {
    transcript(user, working);
    claudeUp();
    const run = claudeRun();
    const out = await legacy.followLegacyRun(run, deps());
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(out.note).toBe(legacy.LEGACY_STARTED_BEFORE_UPDATE_NOTE);
    expect(out.note).toBe("Started before the update. If it looks stuck, press Stop; your next message continues it.");
    expect(legacy.legacyNoteFor(run.runId)).toBe(legacy.LEGACY_STARTED_BEFORE_UPDATE_NOTE);
    expect(out.agent.writeInput("hello")).toBe(false); // the orchestrator queues it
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
    for (const file of ["../index.ts", "../headless.ts"]) {
      expect(readFileSync(path.join(import.meta.dir, file), "utf8")).toMatch(/applyQuitTasks\(/);
    }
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
