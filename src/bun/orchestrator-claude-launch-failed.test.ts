// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

// Review M12: a Claude launch that fails leaves its message `sending` (the run fails, the card goes to Ready, and the panel
// shows "Sending" with a spinner until the next core restart). The message of a run that never launched must not stay there:
// the first prompt (a `launch` row) is dropped, a follow-up goes to the tray.

const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_FAKE_CLAUDE_SPAWN_FAILS", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-launch-failed-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = DATA_DIR;
process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "claude");
process.env.CODEX_HOME = path.join(DATA_DIR, "codex");
// The probe runs only in a config folder Claude has created, and reads the login from the stub below.
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "{}");
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}");
process.env.AGETOR_CLAUDE_DRIVER = "fake";
const BIN_DIR = mkdtempSync(path.join(tmpdir(), "agetor-claude-launch-failed-bin-"));
const CLAUDE_BIN = path.join(BIN_DIR, "claude");
writeFileSync(
  CLAUDE_BIN,
  `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.326 (Claude Code)"; exit 0; fi\nif [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{"loggedIn": true, "authMethod": "claude.ai"}'; exit 0; fi\nexit 1\n`,
);
chmodSync(CLAUDE_BIN, 0o755);
process.env.AGETOR_CLAUDE_BIN = CLAUDE_BIN;
process.env.AGETOR_FAKE_CLAUDE_SPAWN_FAILS = "1";

afterAll(() => {
  restoreEnv();
  rmTestDataDir(DATA_DIR);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a failed Claude launch settles its message (review M12)", () => {
  test("the first prompt's launch row is dropped, and no message is left `sending`", async () => {
    const { createTask, startTask } = await import("./orchestrator.ts");
    const { runs, queuedInputs } = await import("./db.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-claude-launch-failed-wd-"));
    const created = await createTask({ title: "launch fails", prompt: "do the thing", agent: "claude-code", workdir: dir, isolation: "none", taskType: "task" });
    if ("error" in created) throw new Error(String(created.error));
    const started = await startTask(created.task.id);
    expect("error" in started ? started.error : "").toContain("failed to start agent");
    const settled = await waitFor(() => runs.listForTask(created.task.id).find((r) => r.status === "failed"));
    expect(settled.status).toBe("failed");
    const left = (await queuedInputs.list(created.task.id)).filter((m) => m.state === "sending");
    expect(left).toEqual([]);
  });

  test("a follow-up's message goes to the tray, not left `sending`", async () => {
    const { createTask, startTask, sendInput } = await import("./orchestrator.ts");
    const { tasks, runs, queuedInputs } = await import("./db.ts");
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-claude-launch-failed-wd-"));
    const created = await createTask({ title: "follow-up fails", prompt: "first", agent: "claude-code", workdir: dir, isolation: "none", taskType: "task" });
    if ("error" in created) throw new Error(String(created.error));
    const id = created.task.id;
    await startTask(id);
    const first = await waitFor(() => runs.listForTask(id).find((r) => r.status === "failed"));
    await sendInput(first.id, "a follow-up that cannot start");
    await waitFor(() => runs.listForTask(id).filter((r) => r.status === "failed").length >= 2);
    await waitFor(async () => (await queuedInputs.list(id)).every((m) => m.state !== "sending"));
    expect((tasks.get(id)?.backlog ?? []).some((b) => b.text === "a follow-up that cannot start")).toBe(true);
  });
});

async function waitFor<T>(fn: () => T | undefined | false | null | Promise<T | undefined | false | null>, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
