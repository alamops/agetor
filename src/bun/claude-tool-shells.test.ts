// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { isToolShellCommand } from "./claude-tool-shells.ts";

test.skipIf(AGETOR_WINDOWS_SKIP)("isToolShellCommand matches claude's snapshot-sourcing Bash shells only", () => {
  expect(
    isToolShellCommand(
      "/bin/zsh -c source /Users/u/.claude/shell-snapshots/snapshot-zsh-1796057177726-0wkzh4.sh 2>/dev/null || true && eval 'bun test'",
    ),
  ).toBe(true);
  expect(isToolShellCommand("node /usr/local/lib/node_modules/some-mcp-server/dist/index.js")).toBe(false);
  expect(isToolShellCommand("/bin/zsh -c 'echo hi'")).toBe(false);
});
