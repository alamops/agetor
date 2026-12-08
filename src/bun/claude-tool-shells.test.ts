// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  hasLiveToolShells,
  isToolShellCommand,
  parseLsofTaskOutputs,
  parsePsTable,
  probeClaudeToolShells,
  probeToolShellsOfPid,
  setClaudePanePidResolver,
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

test.skipIf(AGETOR_WINDOWS_SKIP)("parsePsTable reads pid, ppid and the full command line", () => {
  const rows = parsePsTable(
    "    1     0 /sbin/launchd\n22195 18696 /bin/zsh -c source /x/shell-snapshots/snapshot-zsh-1.sh && eval 'a  b'\ngarbage\n",
  );
  expect(rows).toEqual([
    { pid: 1, ppid: 0, command: "/sbin/launchd" },
    { pid: 22195, ppid: 18696, command: "/bin/zsh -c source /x/shell-snapshots/snapshot-zsh-1.sh && eval 'a  b'" },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("parseLsofTaskOutputs keeps only claude task output files, by id", () => {
  const out = [
    "p22195",
    "n/dev/ttys004",
    "n/private/tmp/claude-501/-Users-u-proj/f6801c80-b803-45ff-9688-31fe5430e3b9/tasks/bj8i12d8y.output",
    "n/private/tmp/claude-501/-Users-u-proj/f6801c80-b803-45ff-9688-31fe5430e3b9/tasks/bj8i12d8y.output",
    "n/Users/u/proj/run.log",
    "n/tmp/other/tasks/notes.txt",
  ].join("\n");
  expect([...parseLsofTaskOutputs(out)]).toEqual(["bj8i12d8y"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("hasLiveToolShells is false for an unreadable probe and an empty one", () => {
  expect(hasLiveToolShells(null)).toBe(false);
  expect(hasLiveToolShells({ toolShellPids: [], liveOutputIds: new Set() })).toBe(false);
  expect(hasLiveToolShells({ toolShellPids: [1], liveOutputIds: new Set() })).toBe(true);
  expect(hasLiveToolShells({ toolShellPids: [], liveOutputIds: new Set(["b1"]) })).toBe(true);
});

// The real `ps` + `lsof` against a live process tree shaped like claude's:
// a parent whose child holds `tasks/<id>.output` open as its stdout.
test.skipIf(AGETOR_WINDOWS_SKIP || !existsSync("/usr/sbin/lsof") || !existsSync("/bin/ps"))(
  "probeToolShellsOfPid sees a child that holds a task output file open, and stops seeing it once it exits",
  async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-tool-shells-"));
    const tasksDir = path.join(dir, "tasks");
    mkdirSync(tasksDir);
    const out = path.join(tasksDir, "bprobe1.output");
    // The parent stands in for claude; its background child for the tool shell.
    const parent = Bun.spawn(["/bin/sh", "-c", `/bin/sleep 30 > '${out}' 2>&1 & echo $!; wait`], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const reader = parent.stdout.getReader();
    const first = await reader.read();
    reader.releaseLock();
    const childPid = Number(new TextDecoder().decode(first.value).trim());
    try {
      let probe = null as Awaited<ReturnType<typeof probeToolShellsOfPid>>;
      for (let i = 0; i < 40; i++) {
        probe = await probeToolShellsOfPid(parent.pid);
        if (probe?.liveOutputIds.has("bprobe1")) break;
        await Bun.sleep(50);
      }
      expect(probe).not.toBeNull();
      expect(probe!.liveOutputIds.has("bprobe1")).toBe(true);
      // `sleep` isn't a snapshot-sourcing shell.
      expect(probe!.toolShellPids).toEqual([]);
      expect(hasLiveToolShells(probe)).toBe(true);
    } finally {
      parent.kill("SIGKILL");
      await parent.exited;
    }
    // The orphaned `sleep` is no longer the parent's child.
    const after = await probeToolShellsOfPid(parent.pid);
    expect(after?.liveOutputIds.has("bprobe1") ?? false).toBe(false);
    try {
      process.kill(childPid, "SIGKILL");
    } catch {
      /* already gone */
    }
    rmSync(dir, { recursive: true, force: true });
  },
);

test.skipIf(AGETOR_WINDOWS_SKIP)("probeClaudeToolShells finds the claude process through the registered pane resolver, and can't tell without one", async () => {
  const asked: string[] = [];
  // claude-tmux.ts registers the real resolver at load, when a sibling test file loaded it.
  const registered = __testing.panePidResolver();
  try {
    setClaudePanePidResolver(null);
    expect(await probeClaudeToolShells("task-a")).toBeNull();

    // No pane for the task: the probe can't tell.
    setClaudePanePidResolver(async (taskId) => {
      asked.push(taskId);
      return null;
    });
    expect(await probeClaudeToolShells("task-b")).toBeNull();
    expect(asked).toEqual(["task-b"]);

    // A pane pid: the process table of that pid is read (this test process
    // runs no claude tool shells, so the answer is a readable, empty probe).
    setClaudePanePidResolver(async () => process.pid);
    const probe = await probeClaudeToolShells("task-c");
    expect(probe).not.toBeNull();
    expect(probe!.toolShellPids).toEqual([]);
  } finally {
    setClaudePanePidResolver(registered);
  }
});
