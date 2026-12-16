import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// quit-tasks.ts imports the orchestrator, which opens the database on load: pin it to a temp folder first.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-quit-tasks-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { rmTestDataDir } = await import("./test-data-dir.ts");
const { applyQuitTasks, createQuitAgents, decideWhileQuitting, drainQuitCore, QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS } = await import("./quit-tasks.ts");
const { QUIT_IDLE_RELEASE_MAX_MS } = await import("./quit-budget.ts");
const { createQuitSequencer, runQuitSequence } = await import("./boot-db.ts");
const { createQuitLaunchGate, decideBeforeQuit } = await import("./quit-launch-gate.ts");
const guard = await import("./quit-guard.ts");
type QuitTasksDeps = import("./quit-tasks.ts").QuitTasksDeps;

afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

// What a quit does about the agents (T62, §7.2): "keep" closes connections and nothing else, "stop" is Stop all. Every
// effect is a fake, so the order, the arguments and the bounds are what is tested.

function harness(over: Partial<QuitTasksDeps> = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: QuitTasksDeps = {
    stopAll: async () => {
      calls.push("stopAll");
    },
    detach: () => {
      calls.push("detach");
    },
    endLegacy: async (opts) => {
      calls.push(`endLegacy:${opts.stopTasks}`);
      return true;
    },
    log: (m) => logs.push(m),
    ...over,
  };
  return { deps, calls, logs };
}

describe("applyQuitTasks", () => {
  test("keep: connections are detached and the old sessions are kept; nothing is stopped", async () => {
    const h = harness();
    await applyQuitTasks("keep", h.deps);
    expect(h.calls).toEqual(["detach", "endLegacy:false"]);
  });

  test("stop: Stop all first, then the connections, then the old sessions are ended", async () => {
    const h = harness();
    await applyQuitTasks("stop", h.deps);
    expect(h.calls).toEqual(["stopAll", "detach", "endLegacy:true"]);
  });

  test("an unknown choice is never read as stop", async () => {
    const h = harness();
    await applyQuitTasks("everything" as never, h.deps);
    expect(h.calls).toEqual(["detach", "endLegacy:false"]);
  });

  test("a failing step is logged and the next one still runs; it never throws", async () => {
    const h = harness({
      stopAll: async () => {
        throw new Error("boom");
      },
      detach: () => {
        throw new Error("detach boom");
      },
    });
    await applyQuitTasks("stop", h.deps);
    expect(h.logs.length).toBe(2);
    // endLegacy still ran with stopTasks true.
    expect(h.calls).toEqual(["endLegacy:true"]);
  });

  test("a Stop all that never returns is cut at its bound and the quit goes on", async () => {
    const h = harness({ stopAll: () => new Promise<void>(() => undefined) });
    const started = Date.now();
    await applyQuitTasks("stop", h.deps);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(QUIT_STOP_ALL_MAX_MS - 50);
    expect(took).toBeLessThan(QUIT_STOP_ALL_MAX_MS + 1_500);
    expect(h.calls).toEqual(["detach", "endLegacy:true"]);
  });

  test("keep: the idle Claude sessions are asked to end first; stop does not ask (Stop all ends every session)", async () => {
    const keep = harness({ releaseIdle: async () => void keep.calls.push("releaseIdle") });
    await applyQuitTasks("keep", keep.deps);
    expect(keep.calls).toEqual(["releaseIdle", "detach", "endLegacy:false"]);
    const stop = harness({ releaseIdle: async () => void stop.calls.push("releaseIdle") });
    await applyQuitTasks("stop", stop.deps);
    expect(stop.calls).toEqual(["stopAll", "detach", "endLegacy:true"]);
  });

  test("asking the idle sessions to end that never returns is cut at its bound, and a failure is logged", async () => {
    const h = harness({ releaseIdle: () => new Promise<void>(() => undefined) });
    const started = Date.now();
    await applyQuitTasks("keep", h.deps);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(QUIT_IDLE_RELEASE_MAX_MS - 50);
    expect(took).toBeLessThan(QUIT_IDLE_RELEASE_MAX_MS + 1_500);
    expect(h.calls).toEqual(["detach", "endLegacy:false"]);
    const f = harness({ releaseIdle: async () => Promise.reject(new Error("boom")) });
    await applyQuitTasks("keep", f.deps);
    expect(f.logs.length).toBe(1);
    expect(f.calls).toEqual(["detach", "endLegacy:false"]);
  });

  test("ending the old sessions that never returns is cut at its bound", async () => {
    const h = harness({ endLegacy: () => new Promise<boolean>(() => undefined) });
    const started = Date.now();
    await applyQuitTasks("keep", h.deps);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(QUIT_LEGACY_MAX_MS - 50);
    expect(took).toBeLessThan(QUIT_LEGACY_MAX_MS + 1_500);
  });
});

describe("createQuitAgents (review S46)", () => {
  test("a stop asked for while the keep was being applied is applied after it; a stop alone is applied once", async () => {
    const a = harness();
    let choice: "keep" | "stop" = "keep";
    const deps = {
      ...a.deps,
      detach: () => {
        a.calls.push("detach");
        choice = "stop"; // the second Stop all arrives while the connections close
      },
    };
    await createQuitAgents(() => choice, deps).apply();
    expect(a.calls).toEqual(["detach", "endLegacy:false", "stopAll", "detach", "endLegacy:true"]);

    const b = harness();
    const agents = createQuitAgents(() => "stop", b.deps);
    await Promise.all([agents.apply(), agents.apply()]);
    await agents.apply();
    expect(b.calls).toEqual(["stopAll", "detach", "endLegacy:true"]);
  });
});

/**
 * The desktop quit wired as `index.ts` wires it: the real sequencer and sequence around the agents' step and the drain,
 * with the drain's two halves (the log flush and the database close) faked so a choice can arrive inside each.
 */
function desktopQuit(during: { flush?: () => void; close?: () => void }) {
  const h = harness();
  let finished: () => void = () => {};
  const done = new Promise<void>((r) => (finished = r));
  const sequencer = createQuitSequencer({
    run: (wanted) => {
      const agents = createQuitAgents(() => wanted.tasks(), h.deps);
      return runQuitSequence({
        effects: () => agents.apply(),
        drain: () =>
          drainQuitCore(() => agents.apply(), {
            flush: async () => {
              h.calls.push("flush");
              during.flush?.();
            },
            close: async () => {
              during.close?.();
              h.calls.push("close");
            },
          }),
      });
    },
    requeue: () => finished(),
  });
  return { h, sequencer, done };
}

const KEEP = ["detach", "endLegacy:false"];
const STOP = ["stopAll", "detach", "endLegacy:true"];

describe("a Stop all chosen while the quit drains (review S46)", () => {
  test("chosen while core.log flushes: applied before the database closes, once", async () => {
    const q: ReturnType<typeof desktopQuit> = desktopQuit({ flush: () => void q.sequencer.allowQuit(false, "stop") });
    expect(q.sequencer.allowQuit(false, "keep")).toBe(false);
    await q.done;
    expect(q.h.calls).toEqual([...KEEP, "flush", ...STOP, "close"]);
  });

  test("chosen while the database closes: still applied before the quit goes on", async () => {
    const q: ReturnType<typeof desktopQuit> = desktopQuit({ close: () => void q.sequencer.allowQuit(false, "stop") });
    q.sequencer.allowQuit(false, "keep");
    await q.done;
    expect(q.h.calls).toEqual([...KEEP, "flush", "close", ...STOP]);
  });

  test("a stop already applied is not applied again, and a keeping quit stays one", async () => {
    const a: ReturnType<typeof desktopQuit> = desktopQuit({ flush: () => void a.sequencer.allowQuit(false, "stop") });
    a.sequencer.allowQuit(false, "stop");
    await a.done;
    expect(a.h.calls).toEqual([...STOP, "flush", "close"]);
    const b = desktopQuit({});
    b.sequencer.allowQuit(false, "keep");
    await b.done;
    expect(b.h.calls).toEqual([...KEEP, "flush", "close"]);
  });
});

describe("a quit that arrives while the quit sequence runs (review S59)", () => {
  afterEach(() => {
    guard.consumeForceQuit();
    guard.consumeQuitCompletely();
    guard.consumeQuitStopTasks();
  });

  /** `before-quit` as `index.ts` applies it, over the real flags, gate and sequencer; a task is running throughout. */
  function app() {
    let running = false;
    let confirms = 0;
    const seen: Array<{ tasks: () => string; completely: boolean[] }> = [];
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const requeued: Array<{ completely: boolean }> = [];
    let onRequeue: () => void = () => {};
    const sequenceDone = new Promise<void>((r) => (onRequeue = r));
    const sequencer = createQuitSequencer({
      run: (wanted) => {
        running = true;
        seen.push({ tasks: () => wanted.tasks(), completely: [] });
        return held;
      },
      requeue: (o) => {
        running = false;
        requeued.push(o);
        onRequeue();
      },
    });
    const gate = createQuitLaunchGate({ launchesInFlight: () => 0, waitForLaunchesToSettle: async () => true, freezeLaunches: () => {}, requeueQuit: () => {}, timeoutMs: 1_000 });
    /** `Utils.quit()`: fires `before-quit` synchronously. */
    const quit = (): "veto" | "allow" => {
      const deps = {
        consumeForceQuit: guard.consumeForceQuit,
        consumeQuitCompletely: guard.consumeQuitCompletely,
        consumeQuitStopTasks: guard.consumeQuitStopTasks,
        gate,
        hasSupervisor: false,
        runningTaskIds: () => ["t1"],
      };
      const d = running ? decideWhileQuitting(deps) : decideBeforeQuit(deps);
      if (d.kind === "confirm") confirms += 1;
      if (d.kind !== "allow") return "veto";
      return sequencer.allowQuit(d.completely, d.tasks) ? "allow" : "veto";
    };
    return { quit, confirms: () => confirms, seen, release, requeued, sequenceDone };
  }

  test("the update's own second quit() is vetoed without the dialog, and the agents are kept", async () => {
    const a = app();
    guard.armForceQuit({ completely: false, tasks: "keep" }); // what `applyUpdate` arms, once
    expect(a.quit()).toBe("veto"); // the first quit() of Electrobun's updater starts the sequence
    expect(a.quit()).toBe("veto"); // the second one, in the same tick
    expect(a.confirms()).toBe(0);
    expect(a.seen.map((s) => s.tasks())).toEqual(["keep"]);
  });

  test("a --stop-tasks request and a 'Quit completely' made meanwhile are kept, still without a dialog", async () => {
    const a = app();
    guard.armForceQuit({ completely: false, tasks: "keep" });
    a.quit();
    guard.requestQuitCompletely();
    guard.requestQuitStopTasks();
    expect(a.quit()).toBe("veto");
    expect(a.confirms()).toBe(0);
    expect(a.seen[0]!.tasks()).toBe("stop");
    a.release();
    await a.sequenceDone;
    expect(a.requeued).toEqual([{ completely: true }]);
    // Spent: not left for a later quit.
    expect(guard.consumeQuitStopTasks()).toBe(false);
  });

  test("index.ts decides by whether its sequence is running, and hands the drain the late stop", () => {
    const src = readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
    expect(src).toMatch(/quitSequenceRunning \? decideWhileQuitting\(deps\) : decideBeforeQuit\(deps\)/);
    expect(src).toMatch(/drain: \(\) => drainQuitCore\(\(\) => agents\.apply\(\)\)/);
    expect(src).toMatch(/const agents = createQuitAgents\(\(\) => wanted\.tasks\(\)\)/);
    // The flag itself: up as the sequence starts, down before it asks to quit again (N26).
    expect(src).toMatch(/run: \(wanted\) => \{\s*quitSequenceRunning = true;/);
    expect(src).toMatch(/requeue: \(\{ completely \}\) => \{\s*quitSequenceRunning = false;[\s\S]{0,120}?Utils\.quit\(\);/);
  });
});
