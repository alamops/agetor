// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import {
  hasLiveToolShells,
  isToolShellCommand,
  probeClaudeToolShells,
  __testing,
} from "./claude-tool-shells.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("isToolShellCommand matches claude's snapshot-sourcing Bash shells only", () => {
  expect(
    isToolShellCommand(
      "/bin/zsh -c source /Users/u/.claude/shell-snapshots/snapshot-zsh-1796057177726-0wkzh4.sh 2>/dev/null || true && eval 'bun test'",
    ),
  ).toBe(true);
  expect(isToolShellCommand("node /usr/local/lib/node_modules/some-mcp-server/dist/index.js")).toBe(false);
  expect(isToolShellCommand("/bin/zsh -c 'echo hi'")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("hasLiveToolShells is false for an unreadable probe and an empty one", () => {
  expect(hasLiveToolShells(null)).toBe(false);
  expect(hasLiveToolShells({ toolShellPids: [], liveOutputIds: new Set() })).toBe(false);
  expect(hasLiveToolShells({ toolShellPids: [1], liveOutputIds: new Set() })).toBe(true);
  expect(hasLiveToolShells({ toolShellPids: [], liveOutputIds: new Set(["b1"]) })).toBe(true);
});

test("probeClaudeToolShells answers null by default (nothing can tell which pid a task's claude has), and a replaced probe is used until restored", async () => {
  expect(await probeClaudeToolShells("task-a")).toBeNull();
  const asked: string[] = [];
  __testing.setProbe(async (taskId) => {
    asked.push(taskId);
    return { toolShellPids: [1], liveOutputIds: new Set() };
  });
  try {
    expect((await probeClaudeToolShells("task-b"))?.toolShellPids).toEqual([1]);
    expect(asked).toEqual(["task-b"]);
  } finally {
    __testing.setProbe(null);
  }
  expect(await probeClaudeToolShells("task-c")).toBeNull();
});
