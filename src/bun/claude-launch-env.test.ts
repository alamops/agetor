// POSIX-only test suite (temp files and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { buildClaudeSessionEnv, pinClaudeConfigDir } from "./claude-launch-env.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("pinClaudeConfigDir gives a home-less session this process's config dir, or unsets an inherited one", () => {
  const argv = ["claude", "--model", "claude-opus-5-5"];
  // This process has one: pass it explicitly so an inherited copy can't win.
  expect(pinClaudeConfigDir(argv, { A: "1" }, null, { CLAUDE_CONFIG_DIR: "/cfg/work" })).toEqual({
    argv,
    env: { A: "1", CLAUDE_CONFIG_DIR: "/cfg/work" },
  });
  // It has none: drop whatever was inherited, so claude uses ~/.claude
  // like jsonlPathFor(null) does. Never set it to ~/.claude explicitly.
  expect(pinClaudeConfigDir(argv, { A: "1" }, null, {})).toEqual({
    argv: ["/usr/bin/env", "-u", "CLAUDE_CONFIG_DIR", ...argv],
    env: { A: "1" },
  });
  // A harness home (already in env via harnessEnv) and a harness env map are left alone.
  expect(pinClaudeConfigDir(argv, { CLAUDE_CONFIG_DIR: "/h" }, "/h", {})).toEqual({
    argv,
    env: { CLAUDE_CONFIG_DIR: "/h" },
  });
  // A home always wins over a harness env map naming another dir, and is
  // passed even when the env omits it — the tailer reads `<home>/projects`.
  expect(pinClaudeConfigDir(argv, { CLAUDE_CONFIG_DIR: "/other" }, "/h", { CLAUDE_CONFIG_DIR: "/cfg" })).toEqual({
    argv,
    env: { CLAUDE_CONFIG_DIR: "/h" },
  });
  expect(pinClaudeConfigDir(argv, { A: "1" }, "/h", {})).toEqual({
    argv,
    env: { A: "1", CLAUDE_CONFIG_DIR: "/h" },
  });
  expect(pinClaudeConfigDir(argv, { CLAUDE_CONFIG_DIR: "/custom" }, null, { CLAUDE_CONFIG_DIR: "/cfg" })).toEqual({
    argv,
    env: { CLAUDE_CONFIG_DIR: "/custom" },
  });
});


test.skipIf(AGETOR_WINDOWS_SKIP)("buildClaudeSessionEnv pins the classic renderer and re-injects PATH", () => {
  const env = buildClaudeSessionEnv({ CLAUDE_CODE_EFFORT_LEVEL: "low" });
  // Caller env is preserved…
  expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe("low");
  // …and the classic-renderer pin is forced so a user's global `tui`
  // fullscreen setting can't flip agetor's session into the alternate
  // screen buffer (which would break the pane scraper's scrollback reads).
  expect(env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBe("1");
  // PATH is re-injected from the current process.
  expect(env.PATH).toBe(process.env.PATH ?? "");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("buildClaudeSessionEnv's classic-renderer pin is not overridable by caller env", () => {
  // A harness-level env that tried to enable fullscreen must lose: agetor's
  // pin is layered last. CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN takes precedence
  // over CLAUDE_CODE_NO_FLICKER per the docs, so the scraper stays safe even
  // when both are present.
  const env = buildClaudeSessionEnv({
    CLAUDE_CODE_NO_FLICKER: "1",
    CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN: "0",
  });
  expect(env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN).toBe("1");
});
