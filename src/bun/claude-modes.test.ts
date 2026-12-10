// POSIX-only test suite (temp files and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { CLAUDE_MODE_ACCEPT_EDITS, CLAUDE_MODE_AUTO, CLAUDE_MODE_BYPASS, CLAUDE_MODE_DEFAULT, CLAUDE_MODE_PLAN, cycleDistance, cycleOrderFor, toClaudeModeString } from "./claude-modes.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("toClaudeModeString translates agetor shorthand to canonical claude strings", () => {
  expect(toClaudeModeString("bypass")).toBe(CLAUDE_MODE_BYPASS);
  expect(toClaudeModeString("ask")).toBe(CLAUDE_MODE_DEFAULT);
  // Already canonical / unknown — pass through verbatim.
  expect(toClaudeModeString("auto")).toBe(CLAUDE_MODE_AUTO);
  expect(toClaudeModeString("acceptEdits")).toBe(CLAUDE_MODE_ACCEPT_EDITS);
  expect(toClaudeModeString("plan")).toBe(CLAUDE_MODE_PLAN);
  expect(toClaudeModeString("dontAsk")).toBe("dontAsk");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cycleOrderFor: base 3 modes always present; bypass only when enabled; auto always at the end", () => {
  expect(cycleOrderFor(false)).toEqual([
    CLAUDE_MODE_DEFAULT,
    CLAUDE_MODE_ACCEPT_EDITS,
    CLAUDE_MODE_PLAN,
    CLAUDE_MODE_AUTO,
  ]);
  expect(cycleOrderFor(true)).toEqual([
    CLAUDE_MODE_DEFAULT,
    CLAUDE_MODE_ACCEPT_EDITS,
    CLAUDE_MODE_PLAN,
    CLAUDE_MODE_BYPASS,
    CLAUDE_MODE_AUTO,
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cycleDistance returns press count via forward cycle", () => {
  const cycle = cycleOrderFor(false); // default, acceptEdits, plan, auto
  expect(cycleDistance(cycle, CLAUDE_MODE_DEFAULT, CLAUDE_MODE_ACCEPT_EDITS)).toBe(1);
  expect(cycleDistance(cycle, CLAUDE_MODE_DEFAULT, CLAUDE_MODE_PLAN)).toBe(2);
  expect(cycleDistance(cycle, CLAUDE_MODE_DEFAULT, CLAUDE_MODE_AUTO)).toBe(3);
  // wrap-around: from auto to default is one press, not three back.
  expect(cycleDistance(cycle, CLAUDE_MODE_AUTO, CLAUDE_MODE_DEFAULT)).toBe(1);
  // same mode → 0 presses (caller can skip).
  expect(cycleDistance(cycle, CLAUDE_MODE_PLAN, CLAUDE_MODE_PLAN)).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cycleDistance returns null when target isn't in the cycle (e.g. bypass without launch flag)", () => {
  const cycle = cycleOrderFor(false); // bypass NOT included
  expect(cycleDistance(cycle, CLAUDE_MODE_DEFAULT, CLAUDE_MODE_BYPASS)).toBeNull();
  // Same for an unrecognized mode.
  expect(cycleDistance(cycle, CLAUDE_MODE_DEFAULT, "dontAsk")).toBeNull();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cycleDistance with bypass enabled: order goes plan → bypass → auto", () => {
  const cycle = cycleOrderFor(true);
  // From bypass: one press lands on auto, two presses on default.
  expect(cycleDistance(cycle, CLAUDE_MODE_BYPASS, CLAUDE_MODE_AUTO)).toBe(1);
  expect(cycleDistance(cycle, CLAUDE_MODE_BYPASS, CLAUDE_MODE_DEFAULT)).toBe(2);
  // plan → bypass is exactly one press (the new neighbour).
  expect(cycleDistance(cycle, CLAUDE_MODE_PLAN, CLAUDE_MODE_BYPASS)).toBe(1);
});

