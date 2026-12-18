import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Which idle Claude sessions end (docs/architecture/agent-host.md, "Idle Claude sessions"). The driver imports the database
// modules, which open on load: pin the data folder first.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-idle-sessions-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { rmTestDataDir } = await import("./test-data-dir.ts");
const driver = await import("./claude-sdk-driver.ts");
const { pickIdleSessionsToRelease } = driver;
const { readFileSync } = await import("node:fs");

afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

const idle = (taskId: string, done = false) => ({ taskId, done });

describe("pickIdleSessionsToRelease", () => {
  test("only a task in Done gives up its idle session: Running, Review and Blocked keep theirs, however many are idle", () => {
    const many = Array.from({ length: 20 }, (_, i) => idle(`t${i}`));
    expect(pickIdleSessionsToRelease(many)).toEqual([]);
    expect(pickIdleSessionsToRelease([idle("a", true), idle("b"), idle("c", true)])).toEqual(["a", "c"]);
    expect(pickIdleSessionsToRelease([])).toEqual([]);
  });

  test("the keep-awake setting no longer ends idle sessions, and there is no cap", () => {
    expect("setIdleSessionsFollow" in driver).toBe(false);
    expect("IDLE_SESSION_CAP" in driver).toBe(false);
  });
});

describe("no idle clock", () => {
  test("a Claude host is launched with idleMs null, and claudeLimits has no idle time", async () => {
    const { claudeLimits } = await import("./claude-sdk-options.ts");
    expect("idleMs" in claudeLimits).toBe(false);
    const src = readFileSync(path.join(import.meta.dir, "claude-sdk-driver.ts"), "utf8");
    expect(src).toMatch(/\n\s+idleMs: null,/);
    expect(src).not.toMatch(/idleMs: claudeLimits/);
  });
});
