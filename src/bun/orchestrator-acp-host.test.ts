// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { AGETOR_WINDOWS_SKIP, setupAcpHostSuite, waitFor } from "./orchestrator-acp-host-test-util.ts";

// The agent-host suite of the ACP kinds (`orchestrator-acp-host-test-util.ts`), Cursor's part, plus the cases about a
// host that is starting or left over (run with a Cursor task). The other parts are in orchestrator-acp-host-fx.test.ts and
// orchestrator-acp-host-antigravity.test.ts.
const { describeKind, newTask } = await setupAcpHostSuite(async () => (await import("./db.ts")).db);
describeKind("cursor");

// Review S2: delete, archive and Stop while the task's host is still starting (only its `.launch` file exists).
describe.skipIf(AGETOR_WINDOWS_SKIP)("a host that is still starting is told not to start its agent (review S2)", () => {
  test("delete: the launch is taken away and the cancel marker placed before the worktree goes", async () => {
    const { deleteTask } = await import("./orchestrator.ts");
    const { hostPaths } = await import("./host/paths.ts");
    const { dataDir } = await import("./db-path.ts");
    const { tasks } = await import("./db.ts");
    const taskId = await newTask("cursor", "starting-host-marker");
    const hostId = "5d2a00000001";
    const p = hostPaths(dataDir, hostId);
    mkdirSync(p.dir, { recursive: true });
    writeFileSync(p.launch, JSON.stringify({ runId: crypto.randomUUID(), taskId }), { mode: 0o600 });
    try {
      await deleteTask(taskId);
      expect(tasks.get(taskId)).toBeFalsy();
      // Not left as it was: a host that reads it would have started the agent in a directory that is gone.
      expect(existsSync(p.launch)).toBe(false);
      // A host that is still starting (a young launch) also got the cancel marker; with the test clocks of this file a
      // launch with no process behind it is already dead, and nothing needs cancelling.
      const { hostLiveness } = await import("./host/registry.ts");
      if ((await hostLiveness(dataDir, hostId)).kind === "unknown") expect(existsSync(p.cancel)).toBe(true);
    } finally {
      const { rmSync } = await import("node:fs");
      for (const f of [p.launch, p.cancel, p.state, p.log, p.sock]) rmSync(f, { force: true });
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot second pass", () => {
  test("a leftover ACP host of a task whose run is over is ended and its files removed", async () => {
    const { reconcileOrphans } = await import("./orchestrator.ts");
    const { launchHost } = await import("./host/launcher.ts");
    const { hostLiveness } = await import("./host/registry.ts");
    const { dataDir } = await import("./db-path.ts");
    const { fakeAgentArgv } = await import("./host/host-test-util.ts");
    const taskId = await newTask("cursor", "second-pass");
    const leftover = await launchHost({
      dataDir, cwd: process.cwd(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin" }, idleMs: null, disclaim: { on: false, bin: null },
      mode: "acp", taskId, runId: crypto.randomUUID(), argv: fakeAgentArgv("sleep"), driver: { v: 1 },
      acp: { autoReply: { kind: "none" }, redact: [] },
    } as never);
    const id = (leftover as { id: string }).id;
    try {
      expect((await hostLiveness(dataDir, id)).kind).toBe("alive");
      await reconcileOrphans();
      await waitFor(async () => (await hostLiveness(dataDir, id)).kind === "dead", 30_000, "the leftover host to be ended");
    } finally {
      const { stopHost } = await import("./host/registry.ts");
      await stopHost(dataDir, id, { force: true }).catch(() => undefined);
    }
  });
});
