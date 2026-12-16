// POSIX-only test suite (temp files and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { CLAUDE_MODE_ACCEPT_EDITS, CLAUDE_MODE_AUTO, CLAUDE_MODE_BYPASS, CLAUDE_MODE_DEFAULT, CLAUDE_MODE_PLAN, toClaudeModeString } from "./claude-modes.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("toClaudeModeString translates agetor shorthand to canonical claude strings", () => {
  expect(toClaudeModeString("bypass")).toBe(CLAUDE_MODE_BYPASS);
  expect(toClaudeModeString("ask")).toBe(CLAUDE_MODE_DEFAULT);
  // Already canonical / unknown — pass through verbatim.
  expect(toClaudeModeString("auto")).toBe(CLAUDE_MODE_AUTO);
  expect(toClaudeModeString("acceptEdits")).toBe(CLAUDE_MODE_ACCEPT_EDITS);
  expect(toClaudeModeString("plan")).toBe(CLAUDE_MODE_PLAN);
  expect(toClaudeModeString("dontAsk")).toBe("dontAsk");
});
