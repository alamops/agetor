// Slow database requests are named in core.log: the worker logs a request that
// ran long, and the main thread logs a round trip that waited long (queued
// behind others), collapsed per window (docs/architecture/core-responsiveness.md).
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";
import type { WorkerDb } from "./workers/db-handler.ts";

// db-rpc.ts resolves the database path on import: give it a data dir first.
const dataDir = process.env.AGETOR_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "agetor-db-slow-"));
process.env.AGETOR_DATA_DIR = dataDir;
const { describeDbRequest, handleDbMessage, SLOW_DB_REQUEST_MS } = await import("./workers/db-handler.ts");
const { createSlowRoundTripReporter, SLOW_DB_ROUNDTRIP_MS } = await import("./db-rpc.ts");

afterAll(() => {
  rmTestDataDir(dataDir);
});

const warnings: string[] = [];
let realWarn: typeof console.warn;

beforeEach(() => {
  warnings.length = 0;
  realWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
});

afterEach(() => {
  console.warn = realWarn;
});

/** A worker database whose only module method returns what it is given. */
function fakeDb(): WorkerDb {
  return {
    conn: null as never,
    modules: { tasks: { list: (x: unknown) => x, fail: () => { throw new Error("boom"); } } } as never,
    readRev: () => 7,
    close: () => undefined,
  };
}

describe("describeDbRequest", () => {
  test("names a module call, a named op, and nothing else", () => {
    expect(describeDbRequest({ id: 1, kind: "call", module: "tasks", method: "list", args: [] })).toBe("tasks.list");
    expect(describeDbRequest({ id: 1, kind: "op", name: "tasks.changedSince", args: [] })).toBe("op:tasks.changedSince");
    expect(describeDbRequest({ id: 1, kind: "call", module: 3, args: [] })).toBe("unknown");
    expect(describeDbRequest(null)).toBe("unknown");
  });
});

describe("handleDbMessage timing", () => {
  test("every reply carries how long the request ran and when it was done; a fast one logs nothing", () => {
    let t = 100;
    const reply = handleDbMessage(fakeDb(), { id: 4, kind: "call", module: "tasks", method: "list", args: ["secret prompt"] }, () => {
      const v = t;
      t += 12.4;
      return v;
    }, () => 1_700_000_000_123);
    expect(reply).toEqual({ id: 4, ok: true, result: "secret prompt", rev: 7, ms: 12, doneAt: 1_700_000_000_123 });
    expect(warnings).toEqual([]);
  });

  test("a request at or over the threshold is logged by name, never with its arguments", () => {
    let t = 0;
    const reply = handleDbMessage(fakeDb(), { id: 5, kind: "call", module: "tasks", method: "list", args: ["secret prompt"] }, () => {
      const v = t;
      t += SLOW_DB_REQUEST_MS;
      return v;
    });
    expect(reply.ms).toBe(SLOW_DB_REQUEST_MS);
    expect(warnings).toEqual([`[agetor] slow database request tasks.list ran ${SLOW_DB_REQUEST_MS} ms on the worker`]);
    expect(warnings.join("")).not.toContain("secret");
  });

  test("a failing request is timed and logged too", () => {
    let t = 0;
    const reply = handleDbMessage(fakeDb(), { id: 6, kind: "call", module: "tasks", method: "fail", args: [] }, () => {
      const v = t;
      t += 900;
      return v;
    });
    expect(reply.ok).toBe(false);
    expect(reply.ms).toBe(900);
    expect(warnings[0]).toContain("tasks.fail ran 900 ms");
  });
});

describe("createSlowRoundTripReporter", () => {
  function harness() {
    const lines: string[] = [];
    const timers: Array<() => void> = [];
    const reporter = createSlowRoundTripReporter({
      log: (l) => lines.push(l),
      windowMs: 10_000,
      setTimer: (fn) => {
        timers.push(fn);
        return {};
      },
    });
    return { lines, timers, reporter };
  }

  test("a round trip under the threshold is not reported", () => {
    const { lines, reporter } = harness();
    reporter.note({ name: "tasks.get", totalMs: SLOW_DB_ROUNDTRIP_MS - 1, unreadMs: 0, ranMs: 2, ahead: 0 });
    expect(lines).toEqual([]);
  });

  test("the first slow one is reported at once with its queue position and run time", () => {
    const { lines, reporter } = harness();
    reporter.note({ name: "runs.eventsForTask", totalMs: 4200.7, unreadMs: 0, ranMs: 4100, ahead: 3 });
    expect(lines).toEqual([
      "[agetor:db-rpc] slow database round trip: runs.eventsForTask answered after 4201 ms (3 ahead of it, ran 4100 ms)",
    ]);
  });

  test("time a reply lay unread is named apart and never makes a request slow", () => {
    const { lines, timers, reporter } = harness();
    reporter.note({ name: "main-was-busy", totalMs: 9000, unreadMs: 8990, ranMs: 4, ahead: 2 });
    expect(lines).toEqual([]);
    reporter.note({ name: "both", totalMs: 5000, unreadMs: 2000.4, ranMs: 2900, ahead: 1 });
    expect(lines).toEqual([
      "[agetor:db-rpc] slow database round trip: both answered after 3000 ms (1 ahead of it, ran 2900 ms, read 2000 ms later)",
    ]);
    reporter.note({ name: "slower", totalMs: 2000, unreadMs: 0, ranMs: 1900, ahead: 0 });
    reporter.note({ name: "longer unread", totalMs: 6000, unreadMs: 4500, ranMs: 1400, ahead: 0 });
    timers.shift()!();
    expect(lines[1]).toContain("2 more slow database round trip(s) in 10 s; worst: slower answered after 2000 ms");
  });

  test("the rest of the window collapses into one line naming the worst, then a new window opens", () => {
    const { lines, timers, reporter } = harness();
    reporter.note({ name: "a", totalMs: 1500, unreadMs: 0, ranMs: 1400, ahead: 0 });
    reporter.note({ name: "b", totalMs: 3000, unreadMs: 0, ranMs: 1, ahead: 9 });
    reporter.note({ name: "c", totalMs: 2000, unreadMs: 0, ranMs: null, ahead: 8 });
    expect(lines).toHaveLength(1);
    timers.shift()!();
    expect(lines[1]).toBe(
      "[agetor:db-rpc] 2 more slow database round trip(s) in 10 s; worst: b answered after 3000 ms (9 ahead of it, ran 1 ms)",
    );
    reporter.note({ name: "d", totalMs: 1200, unreadMs: 0, ranMs: 5, ahead: 1 });
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("slow database round trip: d answered after 1200 ms");
  });

  test("a window with no further slow round trips closes silently", () => {
    const { lines, timers, reporter } = harness();
    reporter.note({ name: "a", totalMs: 1500, unreadMs: 0, ranMs: 1400, ahead: 0 });
    timers.shift()!();
    expect(lines).toHaveLength(1);
  });
});
