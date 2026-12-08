// The one-shot runner (docs/plans/agent-host-claude-sdk.md T41): the single path every host record takes,
// shown with a small adapter of its own so that nothing here depends on one CLI. The Codex adapter over real
// hosts is `codex-exec.test.ts`.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "osh-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const { OneshotHostLostError, createOneshotRun, findHostsOfRun, hostProcessGone, oneshotChunkId } = await import("./oneshot-host.ts");
const { ensureHostsDir, hostPaths } = await import("./host/paths.ts");
type OneshotAdapter = import("./oneshot-host.ts").OneshotAdapter;
type OneshotParser = import("./oneshot-host.ts").OneshotParser;
type HostRecord = import("./host/protocol.ts").HostRecord;
type HostRecordInput = import("./host/protocol.ts").HostRecordInput;
type RunEventStream = import("../shared/types.ts").RunEventStream;

type Row = { stream: RunEventStream; data: string; id: string | undefined };

/** A toy CLI: `S:<id>` reports a session, `A:a,b` makes one chunk each, `K:<key>:<text>` an updatable row, `X` throws,
 *  `T:<code>` ends the turn, anything else is a stderr chunk. */
function toyAdapter(over: Partial<OneshotParser> = {}): OneshotAdapter {
  return {
    kind: "toy",
    createParser: () => {
      let terminal: number | null = null;
      return {
        line(_stream, text, emit) {
          if (text.startsWith("S:")) return { sessionId: text.slice(2) };
          if (text.startsWith("A:")) {
            for (const part of text.slice(2).split(",")) emit("assistant", part);
            return;
          }
          if (text.startsWith("K:")) {
            const [, key, value] = text.split(":");
            emit("tool_use", value!, `row:${key}`);
            return;
          }
          if (text === "X") throw new Error("boom");
          if (text.startsWith("T:")) {
            terminal = Number(text.slice(2));
            return;
          }
          emit("stderr", text);
        },
        exit({ code, stopped }, emit) {
          if (terminal !== null) return terminal;
          if (!stopped) emit("status", "ended unexpectedly");
          return code ?? 1;
        },
        finished: () => terminal,
        ...over,
      };
    },
  };
}

let seq = 0;
const rec = (r: HostRecordInput): HostRecord => ({ seq: (seq += 1), at: 1, ...r }) as HostRecord;
const out = (line: string) => rec({ k: "out", line });
const err = (line: string) => rec({ k: "err", line });
const exit = (code: number | null, signal: string | null = null) => rec({ k: "exit", code, signal });

function newRun(adapter = toyAdapter(), runId = "r1") {
  seq = 0;
  const rows: Row[] = [];
  const sessions: string[] = [];
  const launches: unknown[] = [];
  const finishes: number[] = [];
  const run = createOneshotRun({
    adapter,
    runId,
    onChunk: (stream, data, id) => rows.push({ stream, data, id }),
    onSessionId: (id) => sessions.push(id),
    onLaunched: (a) => launches.push(a),
    onFinished: (code) => finishes.push(code),
  });
  return { run, rows, sessions, launches, finishes };
}

describe("chunk ids", () => {
  test("`<kind>:<run>:<record seq>:<index>`: the index counts the chunks of one line, and every kind of line has an id", () => {
    const { run, rows } = newRun();
    run.feed(out("A:one,two,three"));
    run.feed(err("not json at all"));
    run.feed(out("A:four"));
    expect(rows.map((r) => r.id)).toEqual(["toy:r1:1:0", "toy:r1:1:1", "toy:r1:1:2", "toy:r1:2:0", "toy:r1:3:0"]);
    expect(rows.every((r) => r.id !== undefined)).toBe(true);
    expect(oneshotChunkId("toy", "r1", 7, 2)).toBe("toy:r1:7:2");
  });

  test("a line that emits nothing leaves no gap that matters: the next line's ids still come from its own record", () => {
    const { run, rows } = newRun();
    run.feed(out("S:abc"));
    run.feed(out("A:x"));
    expect(rows.map((r) => r.id)).toEqual(["toy:r1:2:0"]);
  });

  test("the same output in another run, or another turn of the same thread, never gives the same id", () => {
    const a = newRun(toyAdapter(), "run-a");
    a.run.feed(out("A:item_0"));
    const b = newRun(toyAdapter(), "run-b");
    b.run.feed(out("A:item_0"));
    expect(a.rows[0]!.data).toBe(b.rows[0]!.data);
    expect(a.rows[0]!.id).not.toBe(b.rows[0]!.id);
  });

  test("a row an adapter updates in place has one id per run (`<kind>:<run>:<key>`), whatever record carries it", () => {
    const { run, rows } = newRun();
    run.feed(out("K:call1:started"));
    run.feed(out("K:call1:finished"));
    expect(rows.map((r) => r.id)).toEqual(["toy:r1:row:call1", "toy:r1:row:call1"]);
  });

  test("the whole log fed again from record 1 gives the same rows and ids (replay is idempotent for the store)", () => {
    seq = 0;
    const records = [rec({ k: "starting" }), rec({ k: "launched", agent: { pid: 9, start: "x", cmd: "y" } }), out("S:s1"), out("A:a,b"), err("warn"), out("T:0"), exit(0)];
    const first = newRun();
    for (const r of records) first.run.feed(r);
    const second = newRun();
    for (const r of records) second.run.feed(r);
    expect(second.rows).toEqual(first.rows);
    expect(first.rows).toHaveLength(3);
  });
});

describe("the session id", () => {
  test("it is reported when it first appears, again as the same value never, and again when it changes", () => {
    const { run, sessions } = newRun();
    run.feed(out("S:a"));
    run.feed(out("S:a"));
    run.feed(out("S:b"));
    expect(sessions).toEqual(["a", "b"]);
  });

  test("it is reported while replaying, before the run has any end, so an early crash loses nothing", () => {
    const { run, sessions } = newRun();
    run.feed(out("S:early"));
    expect(run.settled).toBe(false);
    expect(sessions).toEqual(["early"]);
  });
});

describe("settling", () => {
  test("the terminal event settles the run at once, the owner is told once, and the lines after it still become rows until `exit`", async () => {
    const { run, rows, finishes } = newRun();
    run.feed(out("T:0"));
    expect(run.settled).toBe(true); // not waiting for an agent that may linger
    expect(finishes).toEqual([0]);
    run.feed(err("late stderr"));
    run.feed(out("T:3")); // a second terminal-looking line changes neither the code nor the notice
    expect(finishes).toEqual([0]);
    expect(rows.map((r) => r.data)).toEqual(["late stderr"]);
    expect(run.hasEnd).toBe(false); // the exit record is still to come
    run.feed(exit(null, "SIGINT"));
    expect(await run.done).toBe(0);
    expect(run.hasEnd).toBe(true);
    await run.ended;
  });

  test("a run with no terminal event is not settled by its lines, and its owner is not told", async () => {
    const { run, finishes } = newRun();
    run.feed(out("A:x"));
    run.feed(err("noise"));
    expect(run.settled).toBe(false);
    expect(finishes).toEqual([]);
    run.feed(exit(4));
    expect(await run.done).toBe(4);
    expect(finishes).toEqual([]);
  });

  test("a replayed log with the terminal event settles during the replay and reports the notice once", async () => {
    const { run, finishes } = newRun();
    for (const r of [out("S:thr"), out("A:hello"), out("T:0"), exit(0)]) run.feed(r);
    expect(await run.done).toBe(0);
    expect(finishes).toEqual([0]);
  });

  test("with no terminal event the exit code is the real one, with what the adapter adds", async () => {
    const { run, rows } = newRun();
    run.feed(out("A:partial"));
    run.feed(exit(9));
    expect(await run.done).toBe(9);
    expect(rows.map((r) => r.data)).toEqual(["partial", "ended unexpectedly"]);
    expect(rows[1]!.id).toBe("toy:r1:2:0"); // the exit record's own seq
  });

  test("a stop in the log (a `cmd` record of type stop) is known to the adapter, live or replayed", async () => {
    const { run, rows } = newRun();
    run.feed(rec({ k: "cmd", id: "stop-r1", type: "stop" }));
    run.feed(exit(null, "SIGINT"));
    expect(await run.done).toBe(1);
    expect(rows).toEqual([]); // no "ended unexpectedly" for a run the user stopped
  });

  test("an exit that needs time settles when it is done, and records after the end change nothing", async () => {
    const { run } = newRun(toyAdapter({ exit: async () => (await Promise.resolve(), 4) }));
    run.feed(exit(1));
    run.feed(exit(2));
    expect(await run.done).toBe(4);
  });

  test("`fail` settles with 1 and the message (default text), or the adapter's own", async () => {
    const a = newRun();
    a.run.feed(rec({ k: "fail", message: "no such file" }));
    expect(await a.run.done).toBe(1);
    expect(a.rows).toEqual([{ stream: "stderr", data: "failed to start toy: no such file", id: "toy:r1:1:0" }]);
    const b = newRun(toyAdapter({ fail: (m, emit) => (emit("stderr", `custom ${m}`), 77) }));
    b.run.feed(rec({ k: "fail", message: "x" }));
    expect(await b.run.done).toBe(77);
    expect(b.rows[0]!.data).toBe("custom x");
  });

  test("a parser that throws on a line costs that line, not the run", async () => {
    const { run, rows } = newRun();
    run.feed(out("X"));
    run.feed(out("A:after"));
    run.feed(out("T:0"));
    run.feed(exit(0));
    expect(await run.done).toBe(0);
    expect(rows.map((r) => r.data)).toEqual(["could not read a line of toy output: boom", "after"]);
  });

  test("an adapter whose exit throws still settles, with the real code", async () => {
    const { run, rows } = newRun(toyAdapter({ exit: () => { throw new Error("no"); } }));
    run.feed(exit(6));
    expect(await run.done).toBe(6);
    expect(rows[0]!.data).toBe("could not settle the toy run: no");
  });

  test("`launched` is reported once, and starting and launched are remembered", () => {
    const { run, launches } = newRun();
    expect(run.sawStarting).toBe(false);
    run.feed(rec({ k: "starting" }));
    expect(run.sawStarting).toBe(true);
    expect(run.sawLaunched).toBe(false);
    run.feed(rec({ k: "launched", agent: { pid: 4, start: "s", cmd: "c" } }));
    run.feed(rec({ k: "launched", agent: { pid: 5, start: "s", cmd: "c" } }));
    expect(run.sawLaunched).toBe(true);
    expect(launches).toEqual([{ pid: 4, start: "s", cmd: "c" }]);
  });
});

describe("a host that is gone", () => {
  test("with no end in the log: done rejects with whether the agent was started (§3.3 rows 6 and 8), nothing is invented", async () => {
    const started = newRun();
    started.run.feed(rec({ k: "starting" }));
    started.run.lose("h1", "process-gone");
    const e1 = await started.run.done.then(() => null, (e: unknown) => e);
    expect(e1).toBeInstanceOf(OneshotHostLostError);
    expect(e1).toMatchObject({ hostId: "h1", reason: "process-gone", sawStarting: true, sawLaunched: false });
    expect(started.rows).toEqual([]);
    await started.run.ended; // a stop() waiting on the end is released too

    const launched = newRun();
    launched.run.feed(rec({ k: "starting" }));
    launched.run.feed(rec({ k: "launched", agent: { pid: 4, start: "s", cmd: "c" } }));
    launched.run.lose("h2", "process-gone");
    expect(await launched.run.done.then(() => null, (e: unknown) => e)).toMatchObject({ sawStarting: true, sawLaunched: true });
  });

  test("after the turn's own end was seen, a lost host is an answer: the run settles with it", async () => {
    const { run } = newRun();
    run.feed(out("T:0"));
    run.lose("h1", "process-gone");
    expect(await run.done).toBe(0);
  });

  test("after `exit` it changes nothing", async () => {
    const { run } = newRun();
    run.feed(exit(2));
    run.lose("h1", "process-gone");
    expect(await run.done).toBe(2);
  });
});

describe("findHostsOfRun", () => {
  test("the hosts whose state names the run and is a one-shot, newest first; other runs, other modes and unreadable files are ignored", async () => {
    const dd = mkdtempSync(path.join(ROOT, "fh-"));
    ensureHostsDir(dd);
    const state = (id: string, over: Record<string, unknown>, mtimeSec: number): void => {
      const file = hostPaths(dd, id).state;
      writeFileSync(
        file,
        JSON.stringify({ v: 1, id, key: "k".repeat(32), mode: "oneshot", endpoint: `unix:/nowhere/${id}.sock`, taskId: "t", runId: "run-x", host: { pid: 2, start: "s", cmd: "c" }, agent: null, driver: { v: 1 }, ...over }),
        { mode: 0o600 },
      );
      utimesSync(file, mtimeSec, mtimeSec);
    };
    state("aaaaaaaaaaaa", {}, 1000);
    state("bbbbbbbbbbbb", {}, 3000);
    state("cccccccccccc", {}, 2000);
    state("dddddddddddd", { runId: "run-y" }, 4000);
    state("eeeeeeeeeeee", { mode: "acp" }, 5000);
    writeFileSync(hostPaths(dd, "ffffffffffff").state, "{not json", { mode: 0o600 });
    expect(await findHostsOfRun(dd, "run-x")).toEqual(["bbbbbbbbbbbb", "cccccccccccc", "aaaaaaaaaaaa"]);
    expect(await findHostsOfRun(dd, "run-y")).toEqual(["dddddddddddd"]);
    expect(await findHostsOfRun(dd, "nobody")).toEqual([]);
  });
});

describe("hostProcessGone waits with a growing pause, not a fixed short one", () => {
  const stateFor = (dd: string, id: string): void => {
    ensureHostsDir(dd);
    writeFileSync(
      hostPaths(dd, id).state,
      JSON.stringify({ v: 1, id, key: "k".repeat(32), mode: "oneshot", endpoint: `unix:/nowhere/${id}.sock`, taskId: "t", runId: "r", host: { pid: 2, start: "s", cmd: "c" }, agent: null, driver: { v: 1 } }),
      { mode: 0o600 },
    );
  };
  /** A clock that only the fake sleep moves. */
  function fakeTime() {
    let t = 0;
    const pauses: number[] = [];
    return { pauses, now: () => t, sleep: async (ms: number): Promise<void> => void ((t += ms), pauses.push(ms)) };
  }

  test("a host that stays is looked for a few times, pauses 40, 80, 160 and then 250 ms, and the wait ends at the limit", async () => {
    const dd = mkdtempSync(path.join(ROOT, "hg-"));
    stateFor(dd, "aaaaaaaaaaaa");
    const time = fakeTime();
    let lookups = 0;
    await hostProcessGone(dd, "aaaaaaaaaaaa", 3000, {
      readProc: async () => (lookups += 1, { pid: 2, start: "s", cmd: "c" }), // the same process: still there
      sleep: time.sleep,
      now: time.now,
    });
    expect(time.pauses.slice(0, 5)).toEqual([40, 80, 160, 250, 250]);
    expect(time.pauses.reduce((a, b) => a + b, 0)).toBe(3000);
    expect(lookups).toBeLessThan(20); // a fixed 40 ms pause would look 75 times
  });

  test("it returns at once when the host is gone, or its pid belongs to another process now, and when there is no state file", async () => {
    const dd = mkdtempSync(path.join(ROOT, "hg-"));
    stateFor(dd, "bbbbbbbbbbbb");
    const time = fakeTime();
    await hostProcessGone(dd, "bbbbbbbbbbbb", 3000, { readProc: async () => null, sleep: time.sleep, now: time.now });
    await hostProcessGone(dd, "bbbbbbbbbbbb", 3000, { readProc: async () => ({ pid: 2, start: "other", cmd: "c" }), sleep: time.sleep, now: time.now });
    let looked = false;
    await hostProcessGone(dd, "cccccccccccc", 3000, { readProc: async () => ((looked = true), null), sleep: time.sleep, now: time.now });
    expect(time.pauses).toEqual([]);
    expect(looked).toBe(false);
  });

  test("a host that goes after a while is noticed at the next look", async () => {
    const dd = mkdtempSync(path.join(ROOT, "hg-"));
    stateFor(dd, "dddddddddddd");
    const time = fakeTime();
    let lookups = 0;
    await hostProcessGone(dd, "dddddddddddd", 3000, {
      readProc: async () => ((lookups += 1) < 4 ? { pid: 2, start: "s", cmd: "c" } : null),
      sleep: time.sleep,
      now: time.now,
    });
    expect(lookups).toBe(4);
    expect(time.pauses).toEqual([40, 80, 160]);
  });
});
