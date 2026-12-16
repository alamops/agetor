import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Which idle Claude sessions end (docs/architecture/agent-host.md, "Idle Claude sessions"). The driver imports the database
// modules, which open on load: pin the data folder first.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-idle-sessions-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { rmTestDataDir } = await import("./test-data-dir.ts");
const { pickIdleSessionsToRelease, IDLE_SESSION_CAP } = await import("./claude-sdk-driver.ts");
const { readFileSync } = await import("node:fs");

afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

const idle = (taskId: string, idleSince: number, done = false) => ({ taskId, idleSince, done });

describe("pickIdleSessionsToRelease", () => {
  test("keep (While Agetor is open): up to the cap stay, past it the ones idle the longest end", () => {
    expect(IDLE_SESSION_CAP).toBe(8);
    const ten = Array.from({ length: 10 }, (_, i) => idle(`t${i}`, 1_000 + ((i * 7) % 10)));
    const out = pickIdleSessionsToRelease(ten, "keep");
    const oldestTwo = [...ten].sort((a, b) => a.idleSince - b.idleSince).slice(0, 2).map((s) => s.taskId);
    expect(out.sort()).toEqual(oldestTwo.sort());
    expect(pickIdleSessionsToRelease(ten.slice(0, 8), "keep")).toEqual([]);
  });

  test("keep: a task in Done keeps no idle session, and it does not count against the cap", () => {
    const sessions = [idle("a", 1, true), idle("b", 2), idle("c", 3)];
    expect(pickIdleSessionsToRelease(sessions, "keep", 2)).toEqual(["a"]);
    expect(pickIdleSessionsToRelease(sessions, "keep", 1)).toEqual(["a", "b"]);
  });

  test("end (While tasks are running, Off): every idle session ends", () => {
    const sessions = [idle("a", 1), idle("b", 2, true)];
    expect(pickIdleSessionsToRelease(sessions, "end")).toEqual(["a", "b"]);
  });

  test("a cap of 0 keeps none; nothing idle ends nothing", () => {
    expect(pickIdleSessionsToRelease([idle("a", 1)], "keep", 0)).toEqual(["a"]);
    expect(pickIdleSessionsToRelease([], "keep")).toEqual([]);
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
