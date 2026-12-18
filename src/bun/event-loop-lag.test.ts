/**
 * Unit tests for the event-loop-lag monitor (docs/plans/non-blocking-session-restore.md,
 * T3). Real timers with a small `sampleMs`, plus one injected-clock case so the
 * attribution/collapse rules are pinned without depending on wall-clock sleeps.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  beginLagLabel,
  currentLagLabel,
  setLagStallSink,
  stallEvidence,
  startLagMonitor,
  stopLagMonitor,
  type LagStall,
  type LagUsageSnapshot,
} from "./event-loop-lag";

const reports: LagStall[] = [];
const warnings: string[] = [];
let realWarn: typeof console.warn;

/** Resolve once `n` stalls have been reported (or fail the test after `ms`). */
async function waitForReports(n: number, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (reports.length < n) {
    if (Date.now() > deadline) throw new Error(`expected ${n} stall report(s), saw ${reports.length}`);
    await Bun.sleep(5);
  }
}

beforeEach(() => {
  reports.length = 0;
  warnings.length = 0;
  realWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  setLagStallSink((s) => reports.push(s));
});

afterEach(() => {
  stopLagMonitor();
  setLagStallSink(null);
  console.warn = realWarn;
});

describe("event-loop-lag monitor", () => {
  test("a Bun.sleepSync(1200) inside a label produces exactly one report naming it", async () => {
    // sampleMs 100 keeps the measured lag within 100 ms of the 1200 ms block,
    // comfortably over the 1000 ms stall bar.
    startLagMonitor({ sampleMs: 100, stallMs: 1000, force: true });
    const ctx = { taskId: "task-1", runId: "run-1" };
    const end = beginLagLabel("attach subagent watcher · task task-1", ctx);
    Bun.sleepSync(1200);
    end();
    await waitForReports(1);
    // Give a few more ticks the chance to (wrongly) double-report.
    await Bun.sleep(300);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.label).toBe("attach subagent watcher · task task-1");
    expect(reports[0]!.ctx).toEqual(ctx);
    expect(reports[0]!.lagMs).toBeGreaterThanOrEqual(1000);
    const lines = warnings.filter((w) => w.includes("core was unresponsive"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[agetor\] core was unresponsive for \d+\.\ds during attach subagent watcher · task task-1 \{.*\}$/,
    );
  });

  test("nested labels report the innermost", async () => {
    startLagMonitor({ sampleMs: 20, stallMs: 150, force: true });
    const endOuter = beginLagLabel("boot reattach · task t", { taskId: "t" });
    const endInner = beginLagLabel("attach subagent watcher · task t", { taskId: "t", runId: "r" });
    Bun.sleepSync(400);
    endInner();
    endOuter();
    await waitForReports(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.label).toBe("attach subagent watcher · task t");
    expect(reports[0]!.ctx).toEqual({ taskId: "t", runId: "r" });
  });

  test("interleaved async labels: the most recently begun wins, not the deepest", async () => {
    // Three labels that span awaits (watchers restoring several tasks at
    // once): A, B, C begin; A and B end while C is still live. A synchronous
    // call bracketed now (a native file dialog) begins at stack depth 1, below
    // C's depth 2 — it must still be the one blamed, and its context-free
    // label must not be swapped for C's task (whose run would get a status
    // line from the orchestrator's sink).
    startLagMonitor({ sampleMs: 20, stallMs: 150, force: true });
    const endA = beginLagLabel("attach subagent watcher · task a", { taskId: "a", runId: "ra" });
    const endB = beginLagLabel("attach subagent watcher · task b", { taskId: "b", runId: "rb" });
    const endC = beginLagLabel("attach subagent watcher · task c", { taskId: "c", runId: "rc" });
    endA();
    endB();
    const endDialog = beginLagLabel("native file dialog");
    Bun.sleepSync(400);
    endDialog();
    await waitForReports(1);
    endC();
    expect(reports).toHaveLength(1);
    expect(reports[0]!.label).toBe("native file dialog");
    expect(reports[0]!.ctx).toBeNull();
  });

  test("a stall with no label reports as idle", async () => {
    startLagMonitor({ sampleMs: 20, stallMs: 150, force: true });
    Bun.sleepSync(400);
    await waitForReports(1);
    expect(reports[0]!.label).toBeNull();
    expect(reports[0]!.ctx).toBeNull();
    expect(warnings.some((w) => / during idle \{/.test(w))).toBe(true);
  });

  test("an unlabelled stall is still written, with the structured detail, via console.warn", async () => {
    // No label and no runId: the sink-side status line never fires for this, so
    // the console.warn (teed into core.log) is the only trace.
    startLagMonitor({ sampleMs: 20, stallMs: 150, force: true });
    Bun.sleepSync(400);
    await waitForReports(1);
    const line = warnings.find((w) => w.includes("core was unresponsive"))!;
    expect(line).toBeDefined();
    const detail = JSON.parse(line.slice(line.indexOf("{")));
    expect(detail.label).toBe("idle");
    expect(detail.lagMs).toBeGreaterThanOrEqual(150);
    expect(detail.overlaps).toEqual([]);
    expect(detail.taskId).toBeUndefined();
  });

  test("a stall line carries what the process did during it: CPU time, major faults, involuntary switches, RSS", async () => {
    let clock = 0;
    let usage: LagUsageSnapshot = { cpuMs: 1000, majorFaults: 10, involuntarySwitches: 5 };
    startLagMonitor({
      sampleMs: 5,
      stallMs: 1000,
      now: () => clock,
      force: true,
      usage: () => usage,
      rssMb: () => 321,
    });
    // A 3 s stall in which the process used 40 ms of CPU and paged 900 times:
    // the thread was waiting on memory, not computing.
    clock += 3000;
    usage = { cpuMs: 1040.4, majorFaults: 910, involuntarySwitches: 7 };
    await waitForReports(1);
    const line = warnings.find((w) => w.includes("core was unresponsive"))!;
    const detail = JSON.parse(line.slice(line.indexOf("{")));
    expect(detail.process).toEqual({ cpuMs: 40, majorFaults: 900, involuntarySwitches: 2, rssMb: 321 });
  });

  test("the stall line has no process block when the counters cannot be read", async () => {
    let clock = 0;
    startLagMonitor({ sampleMs: 5, stallMs: 1000, now: () => clock, force: true, usage: () => null, rssMb: () => 100 });
    clock += 2000;
    await waitForReports(1);
    const line = warnings.find((w) => w.includes("core was unresponsive"))!;
    const detail = JSON.parse(line.slice(line.indexOf("{")));
    expect(detail.process).toBeUndefined();
  });

  test("stallEvidence: differences of the counters, never negative, null when a snapshot is missing", () => {
    const a = { cpuMs: 10, majorFaults: 4, involuntarySwitches: 9 };
    const b = { cpuMs: 1510.6, majorFaults: 4, involuntarySwitches: 3 };
    expect(stallEvidence(a, b, 50)).toEqual({ cpuMs: 1501, majorFaults: 0, involuntarySwitches: 0, rssMb: 50 });
    expect(stallEvidence(null, b, 50)).toBeNull();
    expect(stallEvidence(a, null, 50)).toBeNull();
    expect(stallEvidence(a, b, null)).toBeNull();
  });

  test("the default counters come from process.resourceUsage()", async () => {
    startLagMonitor({ sampleMs: 20, stallMs: 150, force: true });
    const until = performance.now() + 400;
    while (performance.now() < until) { /* hold the thread, computing */ }
    await waitForReports(1);
    const line = warnings.find((w) => w.includes("core was unresponsive"))!;
    const detail = JSON.parse(line.slice(line.indexOf("{")));
    // The thread computed all through the stall. On a loaded machine it may get
    // only part of a core, so the floor is well under the 400 ms.
    expect(detail.process.cpuMs).toBeGreaterThan(20);
    expect(detail.process.rssMb).toBeGreaterThan(0);
    expect(typeof detail.process.majorFaults).toBe("number");
  });

  test("a stall line lists every overlapping label with its overlap and the task/run ids", async () => {
    let clock = 0;
    startLagMonitor({ sampleMs: 5, stallMs: 1000, now: () => clock, force: true });
    const endOuter = beginLagLabel("boot reattach", { taskId: "t1" });
    const endInner = beginLagLabel("attach subagent watcher", { taskId: "t1", runId: "r1" });
    clock += 2000;
    endInner();
    endOuter();
    await waitForReports(1);
    const line = warnings.find((w) => w.includes("core was unresponsive"))!;
    const detail = JSON.parse(line.slice(line.indexOf("{")));
    expect(detail.label).toBe("attach subagent watcher");
    expect(detail.taskId).toBe("t1");
    expect(detail.runId).toBe("r1");
    expect(detail.overlaps.map((o: { label: string }) => o.label).sort()).toEqual([
      "attach subagent watcher",
      "boot reattach",
    ]);
    for (const o of detail.overlaps) expect(o.overlapMs).toBeGreaterThan(1900);
  });

  test("a short block under the stall bar is not reported", async () => {
    startLagMonitor({ sampleMs: 20, stallMs: 300, force: true });
    const end = beginLagLabel("quick", { taskId: "t" });
    Bun.sleepSync(80);
    end();
    await Bun.sleep(120);
    expect(reports).toHaveLength(0);
  });

  test("consecutive stalls under one label collapse into a single report", async () => {
    startLagMonitor({ sampleMs: 20, stallMs: 100, force: true });
    const end = beginLagLabel("chunked job", { taskId: "t" });
    Bun.sleepSync(200);
    // Stay inside the label across a tick boundary and block again before the
    // next sample can fire — two consecutive over-threshold samples.
    await waitForReports(1);
    Bun.sleepSync(200);
    await Bun.sleep(100);
    end();
    expect(reports).toHaveLength(1);
    expect(reports[0]!.label).toBe("chunked job");
    // A quiet sample resets the collapse: the same label stalling again later is
    // a fresh report.
    const again = beginLagLabel("chunked job", { taskId: "t" });
    Bun.sleepSync(200);
    again();
    await waitForReports(2);
    expect(reports).toHaveLength(2);
  });

  test("injected clock: label attribution follows the begin/end interval", async () => {
    let clock = 0;
    startLagMonitor({ sampleMs: 5, stallMs: 1000, now: () => clock, force: true });
    const endA = beginLagLabel("short", { taskId: "a" });
    clock += 5;
    endA();
    const endB = beginLagLabel("long", { taskId: "b" });
    clock += 2000;
    endB();
    await waitForReports(1);
    expect(reports[0]!.label).toBe("long");
    expect(reports[0]!.ctx).toEqual({ taskId: "b" });
    expect(reports[0]!.lagMs).toBe(2005 - 5);
  });

  test("a disposer is idempotent and removes exactly its own entry", () => {
    expect(currentLagLabel()).toBeNull();
    const endA = beginLagLabel("a", { taskId: "ta" });
    const endB = beginLagLabel("b");
    expect(currentLagLabel()).toEqual({ label: "b", ctx: null });
    // Dispose the OUTER first — the inner must stay current.
    endA();
    expect(currentLagLabel()).toEqual({ label: "b", ctx: null });
    endA(); // second call is a no-op and must not pop "b"
    expect(currentLagLabel()).toEqual({ label: "b", ctx: null });
    endB();
    endB();
    expect(currentLagLabel()).toBeNull();
  });

  test("a throwing sink does not break the sampler", async () => {
    setLagStallSink(() => {
      throw new Error("sink boom");
    });
    startLagMonitor({ sampleMs: 20, stallMs: 100, force: true });
    Bun.sleepSync(200);
    await Bun.sleep(80);
    expect(warnings.some((w) => w.includes("sink threw"))).toBe(true);
    // The sampler is still alive: a second, separate stall is still logged.
    await Bun.sleep(40); // a quiet tick resets the collapse
    Bun.sleepSync(200);
    await Bun.sleep(80);
    expect(warnings.filter((w) => w.includes("core was unresponsive")).length).toBe(2);
  });

  test("is disabled under bun test unless forced", async () => {
    // NODE_ENV is "test" here: startLagMonitor() without `force` must not start.
    expect(process.env.NODE_ENV).toBe("test");
    const prior = process.env.AGETOR_LAG_MONITOR;
    delete process.env.AGETOR_LAG_MONITOR;
    try {
      startLagMonitor({ sampleMs: 20, stallMs: 100 });
      Bun.sleepSync(200);
      await Bun.sleep(80);
      expect(reports).toHaveLength(0);
      // AGETOR_LAG_MONITOR=1 forces it on even under test…
      process.env.AGETOR_LAG_MONITOR = "1";
      startLagMonitor({ sampleMs: 20, stallMs: 100 });
      Bun.sleepSync(200);
      await waitForReports(1);
      stopLagMonitor();
      reports.length = 0;
      // …and =0 forces it off, even where it would otherwise run.
      process.env.AGETOR_LAG_MONITOR = "0";
      startLagMonitor({ sampleMs: 20, stallMs: 100 });
      Bun.sleepSync(200);
      await Bun.sleep(80);
      expect(reports).toHaveLength(0);
    } finally {
      if (prior === undefined) delete process.env.AGETOR_LAG_MONITOR;
      else process.env.AGETOR_LAG_MONITOR = prior;
    }
  });

  test("startLagMonitor is idempotent and stopLagMonitor stops the sampler", async () => {
    startLagMonitor({ sampleMs: 20, stallMs: 100, force: true });
    startLagMonitor({ sampleMs: 20, stallMs: 100, force: true }); // no second timer chain
    Bun.sleepSync(200);
    await waitForReports(1);
    await Bun.sleep(80);
    expect(reports).toHaveLength(1); // a doubled sampler would have reported twice
    stopLagMonitor();
    reports.length = 0;
    Bun.sleepSync(250);
    await Bun.sleep(80);
    expect(reports).toHaveLength(0);
  });
});
