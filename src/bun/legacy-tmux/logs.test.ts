// T54, plan §7.5 rows 1 to 3 (one-shot runs: Codex, Gemini, Copilot, OpenCode 1.x) over fake processes and real files.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv } from "../test-data-dir.ts";

// Pinned before anything that reads them is loaded (the old drivers read the data folder at import).
const ROOT = mkdtempSync(path.join(tmpdir(), "agt-t54-logs-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
process.env.HOME = ROOT;
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
const DATA = process.env.AGETOR_DATA_DIR;

const { followOneShot, oneShotPaths } = await import("./logs.ts");
const { FakeProcs } = await import("./test-table.ts");
const { SESSION_DIED_STATUS_PREFIX } = await import("../../shared/types.ts");
type Follow = Awaited<ReturnType<typeof followOneShot>>;

const { rmTestRoot } = await import("../test-data-dir.ts");
afterAll(() => {
  rmTestRoot(ROOT, DATA);
  restoreEnv();
});

type Chunk = [string, string, string | undefined];
let chunks: Chunk[];
let seen: Set<string>;
let procs: InstanceType<typeof FakeProcs>;
let settled: number;
let counter = 0;
const newRun = (): string => `run-${process.pid}-${++counter}`;

beforeEach(() => {
  chunks = [];
  seen = new Set();
  procs = new FakeProcs();
  settled = 0;
});

const onChunk = (stream: string, data: string, uuid?: string): void => { chunks.push([stream, data, uuid]); };
const fast = { pollMs: 15, livenessMs: 30, graceMs: 10, exitFileWaitMs: 150 };

function writeLog(kind: "codex" | "gemini" | "copilot" | "opencode", runId: string, lines: unknown[]): string {
  const p = oneShotPaths(kind, DATA, runId);
  mkdirSync(path.dirname(p.log), { recursive: true });
  writeFileSync(p.log, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l)) + "\n").join(""));
  return p.log;
}

/** Our tmux server (pid 100) with an agent below it that holds the run's log open (pid 200). */
function liveAgent(cmd = "codex exec --json --color never -"): void {
  procs.add(100, 1, "tmux -L agetor-test new-session -d -s agetor-old1 sh -c exec codex");
  procs.add(101, 100, "sleep 0.5");
  procs.add(200, 100, cmd);
}

function follow(kind: "codex" | "gemini" | "copilot" | "opencode", runId: string, holders: number[] | "lookup-failed" = [200], extra: object = {}): Promise<Follow> {
  return followOneShot({
    kind,
    runId,
    dataDirPath: DATA,
    deps: procs.deps(holders),
    onChunk,
    seenLineUuids: seen,
    afterSettle: async () => { settled += 1; },
    ...fast,
    ...extra,
  });
}

const HELLO = { type: "item.completed", item: { id: "i1", type: "agent_message", text: "hello" } };
const DONE = { type: "turn.completed" };

async function within<T>(p: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_, rej) => { timer = setTimeout(() => rej(new Error(`not settled in ${ms} ms`)), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

describe("§7.5 one-shot run, process alive: follow its log; settle when it ends", () => {
  test("codex: found by its open log, the output is loaded, the end settles it and the leftover process is ended", async () => {
    const id = newRun();
    const log = writeLog("codex", id, [{ type: "thread.started", thread_id: "t1" }, HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    expect(out.kind).toBe("follow");
    if (out.kind !== "follow") return;
    // the old line id, so a row saved before the update is the same row
    expect(chunks).toEqual([["assistant", "hello", "item.completed:i1"]]);
    let done: number | null = null;
    void out.done.then((c) => { done = c; });
    await Bun.sleep(150);
    expect(done).toBeNull(); // nothing ends it but the log
    expect(procs.signals).toEqual([]);
    appendFileSync(log, JSON.stringify(DONE) + "\n");
    expect(await within(out.done)).toBe(0);
    expect(procs.signalled(200)).toBe(true); // codex may linger after its end: ended, verified
    expect(procs.signalled(100)).toBe(false); // the server still holds the control pane, it is the sweep's, not this call's
    expect(settled).toBe(1);
  });

  test("copilot and opencode alive: the exit file appearing is the end", async () => {
    const copilot = { sessionId: "s1", copilotHome: path.join(ROOT, "copilot"), mode: "auto", model: null, turnStartedAt: Date.now() };
    for (const kind of ["copilot", "opencode"] as const) {
      procs = new FakeProcs();
      const id = newRun();
      writeLog(kind, id, [kind === "copilot" ? { type: "assistant.message", id: "m1", data: { content: "partial" } } : { type: "step_start", sessionID: "ses_1" }]);
      liveAgent(`${kind} run`);
      const out = await follow(kind, id, [200], { copilot, opencode: { major: 1 } });
      if (out.kind !== "follow") throw new Error("expected follow");
      let done: number | null = null;
      void out.done.then((c) => { done = c; });
      await Bun.sleep(100);
      expect(done).toBeNull();
      writeFileSync(oneShotPaths(kind, DATA, id).exit!, "0\n");
      expect(await within(out.done)).toBe(0);
    }
  });

  test("a turn that failed settles with its code and its message", async () => {
    const id = newRun();
    const log = writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    if (out.kind !== "follow") throw new Error("expected follow");
    appendFileSync(log, JSON.stringify({ type: "turn.failed", error: { message: "boom" } }) + "\n");
    expect(await within(out.done)).toBe(1);
    expect(chunks.some(([s, d]) => s === "stderr" && d === "boom")).toBe(true);
  });

  test("a line saved before the update is not saved again", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO, DONE]);
    seen.add("item.completed:i1");
    const out = await follow("codex", id, []);
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(0);
    expect(chunks).toEqual([]);
  });

  test("a line that is not JSON is emitted with no id, as the old Codex and Gemini drivers did, and a line with an id is deduped", async () => {
    for (const kind of ["codex", "gemini"] as const) {
      chunks = [];
      seen.clear();
      const id = newRun();
      writeLog(kind, id, kind === "codex" ? ["Reading prompt from stdin...", HELLO, DONE] : ["YOLO mode is enabled.", { type: "message", role: "assistant", content: "hi", delta: true }, { type: "result", status: "success", stats: {} }]);
      seen.add("item.completed:i1"); // the codex HELLO row, saved before the update
      const out = await follow(kind, id, []);
      if (out.kind !== "follow") throw new Error("expected follow");
      await within(out.done);
      const stray = chunks.filter(([s, d]) => s === "stderr" && /Reading prompt|YOLO/.test(d));
      expect(stray).toHaveLength(1);
      expect(stray[0]![2]).toBeUndefined(); // an id of ours would never match a row the old build saved
      expect(chunks.some(([, , u]) => typeof u === "string" && u.startsWith("legacy:line:"))).toBe(false);
      if (kind === "codex") expect(chunks.some(([, d]) => d.includes("hello"))).toBe(false);
    }
  });

  test("a codex the open-file lookup cannot place is followed, not orphaned (the lookup failing is not 'gone')", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id, "lookup-failed");
    expect(out.kind).toBe("follow");
    if (out.kind === "follow") out.kill();
  });

  test("no clock ends a run that is alive and quiet", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    if (out.kind !== "follow") throw new Error("expected follow");
    let done = false;
    void out.done.then(() => { done = true; });
    await Bun.sleep(600); // forty polls, many liveness reads
    expect(done).toBe(false);
    expect(procs.signals).toEqual([]);
    out.kill();
    await within(out.done);
  });

  test("the process goes mid-turn with no end: the old build's sentinel, and the run fails", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    if (out.kind !== "follow") throw new Error("expected follow");
    procs.remove(200);
    expect(await within(out.done)).toBe(1);
    expect(chunks.some(([s, d]) => s === "status" && d.startsWith(SESSION_DIED_STATUS_PREFIX))).toBe(true);
  });

  test("the process goes after writing its end: the real result, no sentinel", async () => {
    const id = newRun();
    const log = writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    if (out.kind !== "follow") throw new Error("expected follow");
    appendFileSync(log, JSON.stringify(DONE) + "\n");
    procs.remove(200);
    expect(await within(out.done)).toBe(0);
    expect(chunks.some(([s]) => s === "status")).toBe(false);
  });

  test("Stop: the verified process is ended and the run settles", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    if (out.kind !== "follow") throw new Error("expected follow");
    out.kill();
    await within(out.done);
    expect(procs.signalled(200)).toBe(true);
    expect(procs.signalled(100)).toBe(false);
  });

  test("Stop with a process that no longer verifies leaves it alone", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO]);
    liveAgent();
    const out = await follow("codex", id);
    if (out.kind !== "follow") throw new Error("expected follow");
    procs.procs.find((p) => p.pid === 200)!.cmd = "a-different-program --now";
    out.kill();
    await within(out.done);
    expect(procs.signals).toEqual([]);
  });
});

describe("§7.5 one-shot run, process gone, the log has the end: settle with the real result", () => {
  test("codex completed", async () => {
    const id = newRun();
    writeLog("codex", id, [HELLO, DONE]);
    const out = await follow("codex", id, []);
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(0);
    expect(chunks.map((c) => c[1])).toEqual(["hello"]);
    expect(procs.signals).toEqual([]);
  });

  test("gemini failed", async () => {
    const id = newRun();
    writeLog("gemini", id, [
      { type: "message", role: "assistant", content: "hi", delta: true },
      { type: "result", status: "error", error: { message: "quota" } },
    ]);
    const out = await follow("gemini", id, []);
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(1);
    expect(chunks).toContainEqual(["assistant", "hi", "message:0"]);
    expect(chunks.some(([s, d]) => s === "stderr" && d === "quota")).toBe(true);
  });

  test("copilot: its result, and its exit file", async () => {
    const id = newRun();
    writeLog("copilot", id, [{ type: "result", exitCode: 0, sessionId: "s1" }]);
    writeFileSync(oneShotPaths("copilot", DATA, id).exit!, "0\n");
    const out = await follow("copilot", id, [], {
      copilot: { sessionId: "s1", copilotHome: path.join(ROOT, "copilot"), mode: "auto", model: null, turnStartedAt: Date.now() },
    });
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(0);
  });

  test("copilot: an exit file that says failure beats a log that says success", async () => {
    const id = newRun();
    writeLog("copilot", id, [{ type: "result", exitCode: 0, sessionId: "s1" }]);
    writeFileSync(oneShotPaths("copilot", DATA, id).exit!, "3\n");
    const out = await follow("copilot", id, [], {
      copilot: { sessionId: "s1", copilotHome: path.join(ROOT, "copilot"), mode: "auto", model: null, turnStartedAt: Date.now() },
    });
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(1);
  });

  test("copilot: no result in the log, only an exit file: that is the end, and its code is the code", async () => {
    const copilot = { sessionId: "s1", copilotHome: path.join(ROOT, "copilot"), mode: "auto", model: null, turnStartedAt: Date.now() };
    for (const [exit, code] of [["0", 0], ["3", 1]] as const) {
      const id = newRun();
      writeLog("copilot", id, [{ type: "assistant.message", id: "m1", data: { content: "partial" } }]);
      writeFileSync(oneShotPaths("copilot", DATA, id).exit!, `${exit}\n`);
      const out = await follow("copilot", id, [], { copilot });
      if (out.kind !== "follow") throw new Error("expected follow");
      expect(await within(out.done)).toBe(code);
    }
  });

  test("opencode: ends in its exit file, and a non-zero code says so", async () => {
    const id = newRun();
    writeLog("opencode", id, [{ type: "text", sessionID: "ses_1", part: { id: "p1", type: "text", text: "hi" } }]);
    writeFileSync(oneShotPaths("opencode", DATA, id).exit!, "2\n");
    const out = await follow("opencode", id, [], { opencode: { major: 1 } });
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(2);
    expect(chunks.some(([s, d]) => s === "status" && d === "opencode: exited with code 2")).toBe(true);
  });

  test("opencode: the turn-end hook runs before the run settles", async () => {
    const id = newRun();
    writeLog("opencode", id, [{ type: "text", sessionID: "ses_1", part: { id: "p1", type: "text", text: "hi" } }]);
    writeFileSync(oneShotPaths("opencode", DATA, id).exit!, "0\n");
    const seenBy: Array<{ code: number; sessionId: string | null }> = [];
    const out = await follow("opencode", id, [], {
      opencode: { major: 1, beforeSettle: async (info: { code: number; sessionId: string | null }) => { seenBy.push(info); } },
    });
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done)).toBe(0);
    expect(seenBy).toEqual([{ code: 0, sessionId: "ses_1" }]);
  });
});

describe("§7.5 one-shot run, process gone, no end: load the output, then orphan", () => {
  for (const kind of ["codex", "gemini", "copilot", "opencode"] as const) {
    test(`${kind}: orphan, and what the log holds is loaded first`, async () => {
      const id = newRun();
      const line = kind === "codex" ? HELLO
        : kind === "gemini" ? { type: "message", role: "assistant", content: "hello" }
        : kind === "copilot" ? { type: "assistant.message", id: "m1", data: { content: "hello" } }
        : { type: "text", sessionID: "ses_1", part: { id: "p1", type: "text", text: "hello" } };
      writeLog(kind, id, [line]);
      const out = await follow(kind, id, [], {
        copilot: { sessionId: "s1", copilotHome: path.join(ROOT, "copilot"), mode: "auto", model: null, turnStartedAt: Date.now() },
        opencode: { major: 1 },
      });
      expect(out).toEqual({ kind: "orphan", reason: "gone-no-end" });
      expect(chunks.some(([s, d]) => s === "assistant" && d === "hello")).toBe(true);
      expect(procs.signals).toEqual([]);
    });
  }

  test("a codex that printed a usage-limit error and exited: that is its end, with the limit", async () => {
    const id = newRun();
    writeLog("codex", id, [{ type: "error", message: "You've hit your usage limit. Try again at 3:00 PM." }]);
    const out = await follow("codex", id, []);
    if (out.kind !== "follow") throw new Error("a limit error ends the run, it is not an orphan");
    expect(await within(out.done)).toBe(1);
    expect(chunks.some(([s, d]) => s === "status" && d.startsWith("harness-limit: "))).toBe(true);
  });

  test("a missing log is no end either", async () => {
    expect(await follow("codex", newRun(), [])).toEqual({ kind: "orphan", reason: "gone-no-end" });
  });

  test("a log that is a link is not followed (agent-writable files are read with no-follow)", async () => {
    const id = newRun();
    const secret = path.join(ROOT, "secret.jsonl");
    writeFileSync(secret, JSON.stringify(HELLO) + "\n" + JSON.stringify(DONE) + "\n");
    const p = oneShotPaths("codex", DATA, id);
    mkdirSync(path.dirname(p.log), { recursive: true });
    symlinkSync(secret, p.log);
    expect(await follow("codex", id, [])).toEqual({ kind: "orphan", reason: "gone-no-end" });
    expect(chunks).toEqual([]);
  });

  test("a long log never holds the core: no stall longer than a slice while it is loaded", async () => {
    const id = newRun();
    const lines = Array.from({ length: 4_000 }, (_, i) => ({ type: "item.completed", item: { id: `i${i}`, type: "agent_message", text: "x".repeat(40) } }));
    writeLog("codex", id, [...lines, DONE]);
    let last = performance.now();
    let worst = 0;
    const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 1);
    let got = 0;
    const out = await follow("codex", id, [], {
      // each row costs half a millisecond of the core's time, as a saved row does
      onChunk: () => { got += 1; const until = performance.now() + 0.5; while (performance.now() < until) { /* spin */ } },
    });
    clearInterval(timer);
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done, 20_000)).toBe(0);
    expect(got).toBe(4_000);
    expect(worst).toBeLessThan(200); // one 64 KB step is about 700 rows, 350 ms, if nothing yields in between
  }, 30_000);

  test("one huge line is dropped, not accumulated: the lines around it still arrive", async () => {
    const id = newRun();
    const log = writeLog("codex", id, [HELLO]);
    appendFileSync(log, "z".repeat(9 * 1024 * 1024) + "\n");
    appendFileSync(log, JSON.stringify(DONE) + "\n");
    const out = await follow("codex", id, []);
    if (out.kind !== "follow") throw new Error("expected follow");
    expect(await within(out.done, 20_000)).toBe(0);
    expect(chunks.some(([, d]) => d.includes("hello"))).toBe(true);
    expect(chunks.some(([, d]) => d.startsWith("zzzz"))).toBe(false);
  }, 30_000);
});
