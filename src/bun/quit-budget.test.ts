import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

// quit-tasks.ts and orchestrator.ts open the database on load: every path they read is pinned to a temp folder first.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-quit-budget-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
process.env.HOME = DATA_DIR;
const { QUIT_DRAIN_MAX_MS: bootDrain, QUIT_SEQUENCE_MAX_MS: bootSequence } = await import("./boot-db.ts");
afterAll(() => {
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});
import {
  QUIT_DRAIN_MAX_MS,
  QUIT_EFFECTS_MAX_MS,
  QUIT_FREEZE_WAIT_MS,
  QUIT_GATEWAY_STOP_MS,
  QUIT_LEGACY_MAX_MS,
  QUIT_SEQUENCE_MAX_MS,
  QUIT_STOP_ALL_MAX_MS,
  QUIT_TASKS_MAX_MS,
  STOP_ALL_WAIT_MS,
} from "./quit-budget.ts";

/**
 * The cap of the whole quit sequence must cover the steps it runs. At 8 s it was below their sum (freeze 3 s, gateway 1 s,
 * Stop all 4.5 s, the old sessions 3 s, then the 5 s drain): a Stop all that was slow but inside its own bound was cut
 * short by the sequence and the app quit anyway.
 */
describe("the quit's time budget", () => {
  test("the sequence cap is at least the sum of every bounded step it runs, drain included", () => {
    const steps = [QUIT_FREEZE_WAIT_MS, QUIT_GATEWAY_STOP_MS, QUIT_STOP_ALL_MAX_MS, QUIT_LEGACY_MAX_MS, QUIT_DRAIN_MAX_MS];
    expect(QUIT_SEQUENCE_MAX_MS).toBeGreaterThanOrEqual(steps.reduce((a, b) => a + b, 0));
    expect(QUIT_EFFECTS_MAX_MS).toBeGreaterThanOrEqual(QUIT_FREEZE_WAIT_MS + QUIT_GATEWAY_STOP_MS + QUIT_TASKS_MAX_MS);
    expect(QUIT_TASKS_MAX_MS).toBeGreaterThanOrEqual(QUIT_STOP_ALL_MAX_MS + QUIT_LEGACY_MAX_MS);
  });

  test("what the sequencer and `applyQuitTasks` use is this budget, not a copy of it", async () => {
    expect(bootSequence).toBe(QUIT_SEQUENCE_MAX_MS);
    expect(bootDrain).toBe(QUIT_DRAIN_MAX_MS);
    const quitTasks = await import("./quit-tasks.ts");
    expect(quitTasks.QUIT_STOP_ALL_MAX_MS).toBe(QUIT_STOP_ALL_MAX_MS);
    expect(quitTasks.QUIT_LEGACY_MAX_MS).toBe(QUIT_LEGACY_MAX_MS);
    const orchestrator = await import("./orchestrator.ts");
    expect(orchestrator.STOP_ALL_WAIT_MS).toBe(STOP_ALL_WAIT_MS);
  });

  test("the quit effects of index.ts wait by these constants, so a step cannot grow past the cap unnoticed", () => {
    const src = readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
    expect(src).toContain("Bun.sleep(QUIT_FREEZE_WAIT_MS)");
    expect(src).toContain("Bun.sleep(QUIT_GATEWAY_STOP_MS)");
    expect(src).not.toMatch(/launchesFreezing, Bun\.sleep\(\d/);
  });

  /** What each `Bun.sleep(...)` of the quit effects in index.ts waits for, in milliseconds, read from the source. */
  async function effectWaits(): Promise<number[]> {
    const src = readFileSync(path.join(import.meta.dir, "index.ts"), "utf8");
    const start = src.indexOf("effects: async () => {");
    const effects = src.slice(start, src.indexOf("removeCoreCreds(dataDir);", start));
    const budget = (await import("./quit-budget.ts")) as unknown as Record<string, number | undefined>;
    // A literal counts as itself; a name the budget doesn't export is NaN, which no comparison below accepts.
    return [...effects.matchAll(/Bun\.sleep\(([^)]*)\)/g)].map((m) => budget[m[1]!] ?? Number(m[1]!.replaceAll("_", "")));
  }

  test("every step the quit effects wait on fits the cap, the dictation close included (S56)", async () => {
    const waits = await effectWaits();
    expect(waits.length).toBeGreaterThanOrEqual(3); // the freeze, the gateway and dictation: an empty scan must not pass
    const sum = waits.reduce((a, b) => a + b, 0) + QUIT_TASKS_MAX_MS + QUIT_DRAIN_MAX_MS;
    expect(sum).toBeLessThanOrEqual(QUIT_SEQUENCE_MAX_MS);
  });

  test("a Stop all asked for during a keeping quit still fits: the keep pass, then the whole stop pass (S46)", async () => {
    const waits = await effectWaits();
    const keepPass = QUIT_LEGACY_MAX_MS; // `applyQuitTasks("keep")` waits for the old sessions only
    const sum = waits.reduce((a, b) => a + b, 0) + keepPass + QUIT_TASKS_MAX_MS + QUIT_DRAIN_MAX_MS;
    expect(sum).toBeLessThanOrEqual(QUIT_SEQUENCE_MAX_MS);
  });
});
