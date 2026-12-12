import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// quit-tasks.ts imports the orchestrator, which opens the database on load: pin it to a temp folder first.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-quit-tasks-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { rmTestDataDir } = await import("./test-data-dir.ts");
const { applyQuitTasks, applyQuitTasksStrongest, QUIT_LEGACY_MAX_MS, QUIT_STOP_ALL_MAX_MS } = await import("./quit-tasks.ts");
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

  test("ending the old sessions that never returns is cut at its bound", async () => {
    const h = harness({ endLegacy: () => new Promise<boolean>(() => undefined) });
    const started = Date.now();
    await applyQuitTasks("keep", h.deps);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(QUIT_LEGACY_MAX_MS - 50);
    expect(took).toBeLessThan(QUIT_LEGACY_MAX_MS + 1_500);
  });
});

describe("applyQuitTasksStrongest (review S46)", () => {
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
    await applyQuitTasksStrongest(() => choice, deps);
    expect(a.calls).toEqual(["detach", "endLegacy:false", "stopAll", "detach", "endLegacy:true"]);

    const b = harness();
    await applyQuitTasksStrongest(() => "stop", b.deps);
    expect(b.calls).toEqual(["stopAll", "detach", "endLegacy:true"]);
  });
});
