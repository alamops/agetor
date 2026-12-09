// POSIX-only test suite (shell/tmux/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// What is left of the follow-up routing tests after T60: the pure launch-effort pin of `spawnClaudeViaTmux`, which T70
// removes with claude-tmux.ts. The routing of a follow-up (an existing terminal session or a resume pre-kill, a deferred
// large paste, the fold-vs-mint decision around a tmux probe) no longer exists: every Claude message goes through the
// task's agent host (`sendSdkTurn`), which claude-sdk-driver.test.ts and orchestrator-claude-send.test.ts cover.

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-turn-routing-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

const saved: Record<string, string | undefined> = {};
function restoreEnv(key: string) {
  if (saved[key] === undefined) delete process.env[key];
  else process.env[key] = saved[key];
}

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  for (const k of ["AGETOR_TMUX_BIN", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN"]) {
    saved[k] = process.env[k];
  }
  await import("./db.ts");
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  restoreEnv("AGETOR_TMUX_BIN");
  restoreEnv("AGETOR_CLAUDE_DRIVER");
  restoreEnv("AGETOR_CLAUDE_BIN");
});

/** A fake tmux that logs each call and answers a `has-session` probe with `probeCode` and `probeStderr`; anything else exits 0. */
function fakeRoutingTmuxBin(probeCode: number, probeStderr: string): { bin: string; logPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-routing-tmux-"));
  const bin = path.join(dir, "tmux");
  const logPath = path.join(dir, "log.jsonl");
  writeFileSync(
    bin,
    `#!${process.execPath}\n` +
      `import { appendFileSync } from "node:fs";\n` +
      `const argv = process.argv.slice(2);\n` +
      `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ argv }) + "\\n");\n` +
      `if (argv.includes("has-session")) {\n` +
      `  process.stderr.write(${JSON.stringify(probeStderr)});\n` +
      `  process.exit(${probeCode});\n` +
      `}\n` +
      `process.exit(0);\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logPath };
}

// ─── launchEffort (wave 5): the effort a live session was actually launched
// with, read back off the launch env rather than re-derived — see
// `SessionState.launchEffort` / `getSessionLaunchEffort`'s doc in
// claude-tmux.ts. Drives `spawnClaudeViaTmux` directly (bypassing agents.ts/
// orchestrator entirely) since `launchEffort` is pinned synchronously, before
// spawnClaudeViaTmux's async boot-wait IIFE even starts — no need for the
// heavier sendInput/orchestrator harness the tests above use. The JSONL path
// is pre-created (same trick the "gone"/"large prompt" tests above use for a
// *resume* spawn) purely so the async boot-wait settles promptly instead of
// leaving a ~30s BOOT_TIMEOUT_MS poller dangling past this test's lifetime —
// getSessionLaunchEffort's own value doesn't depend on that at all. ───

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnClaudeViaTmux pins state.launchEffort from CLAUDE_CODE_EFFORT_LEVEL in the launch env; getSessionLaunchEffort mirrors it and clears on dispose", async () => {
  const { bin } = fakeRoutingTmuxBin(1, "can't find session: =agetor-launch-effort");
  process.env.AGETOR_TMUX_BIN = bin;

  const { __forTest, spawnClaudeViaTmux, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");

  const taskId = `task-launch-effort-${randomUUID()}`;
  const sessionId = randomUUID();
  const cwd = mkdtempSync(path.join(tmpdir(), "agetor-launch-effort-"));
  const jsonlPath = jsonlPathFor(cwd, sessionId, null);
  mkdirSync(path.dirname(jsonlPath), { recursive: true });
  writeFileSync(jsonlPath, "");

  try {
    // spawnClaudeViaTmux is itself async now (killTaskSession/
    // ensureInstalledForCwd/`tmux new-session` are all awaited internally),
    // but launchEffort is still pinned before it kicks off the fire-and-
    // forget boot-wait IIFE (BOOT_TIMEOUT_MS poller) and returns — awaiting
    // the call resolves well ahead of that background poller, which is what
    // still lets this assert the pin without waiting out any boot timeout.
    const agent = await spawnClaudeViaTmux({
      taskId,
      argv: ["claude", "--session-id", sessionId, "hello"],
      env: { CLAUDE_CODE_EFFORT_LEVEL: "high" },
      cwd,
      onChunk: () => {},
      sessionId,
      configDir: null,
      mode: null,
    });
    agent.done.catch(() => {}); // never resolves in this fake-tmux harness — not under test here

    expect(__forTest.getSessionLaunchEffort(taskId)).toBe("high");

    // Let the boot-wait poller notice the pre-created JSONL and settle
    // (attachTailer) before tearing down, so cleanup doesn't race a
    // still-in-flight boot IIFE.
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await dropSession(taskId);
    // Torn-down session's pinned effort is gone — getSessionLaunchEffort
    // reads live SessionState, not a cached snapshot.
    expect(__forTest.getSessionLaunchEffort(taskId)).toBeNull();
    rmSync(path.dirname(jsonlPath), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("spawnClaudeViaTmux with no CLAUDE_CODE_EFFORT_LEVEL in the launch env leaves getSessionLaunchEffort null (a model that declines effort)", async () => {
  const { bin } = fakeRoutingTmuxBin(1, "can't find session: =agetor-launch-effort-none");
  process.env.AGETOR_TMUX_BIN = bin;

  const { __forTest, spawnClaudeViaTmux, dropSession } = await import("./claude-tmux.ts");
  const { jsonlPathFor } = await import("./claude-session-path.ts");

  const taskId = `task-launch-effort-none-${randomUUID()}`;
  const sessionId = randomUUID();
  const cwd = mkdtempSync(path.join(tmpdir(), "agetor-launch-effort-none-"));
  const jsonlPath = jsonlPathFor(cwd, sessionId, null);
  mkdirSync(path.dirname(jsonlPath), { recursive: true });
  writeFileSync(jsonlPath, "");

  try {
    // See the sibling test above for why `await` here still checks the pin
    // ahead of the fire-and-forget boot-wait poller.
    const agent = await spawnClaudeViaTmux({
      taskId,
      argv: ["claude", "--session-id", sessionId, "hello"],
      env: {},
      cwd,
      onChunk: () => {},
      sessionId,
      configDir: null,
      mode: null,
    });
    agent.done.catch(() => {});

    expect(__forTest.getSessionLaunchEffort(taskId)).toBeNull();

    await new Promise((r) => setTimeout(r, 300));
  } finally {
    await dropSession(taskId);
    expect(__forTest.getSessionLaunchEffort(taskId)).toBeNull();
    rmSync(path.dirname(jsonlPath), { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
