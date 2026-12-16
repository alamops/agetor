// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { AGETOR_WINDOWS_SKIP, KINDS, messagesOf, runOf, settledRun, setupAcpHostSuite, startTaskRun, waitFor } from "./orchestrator-acp-host-test-util.ts";

// The agent-host suite of the ACP kinds (`orchestrator-acp-host-test-util.ts`), fx's part: its per-kind cases, a pause that
// happened while Agetor was closed, and steering.
const { describeKind, toolDir, writeShim, arm, promptsSeen, captured, newTask } = await setupAcpHostSuite(async () => (await import("./db.ts")).db);
describeKind("fx");

// Review M15: an fx turn that pauses while Agetor is closed. The host's log holds the pause and the end; the core that opens
// next replays it, and must record the pause (badge, auto-resume) as the core that watched it would have.
describe.skipIf(AGETOR_WINDOWS_SKIP)("fx: a pause that happened while Agetor was closed (review M15)", () => {
  test("boot replays a log that ends in a resumable pause: the run fails and the pause is recorded", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, releaseBootLimitSettlements, __testing } = await import("./orchestrator.ts");
    const { tasks } = await import("./db.ts");
    const fxk = KINDS.find((x) => x.kind === "fx")!;
    const gate = path.join(toolDir, `gate-${crypto.randomUUID()}`);
    const previousBin = process.env.AGETOR_FX_BIN;
    // An fx that can still continue a pause (0.0.15 and later cannot: nothing is recorded for it).
    process.env.AGETOR_FX_BIN = writeShim("fx-continuable", path.resolve(import.meta.dir, "fixtures/fx/acp-stub.ts"), "coding agent", "0.0.14");
    try {
      arm(fxk, { FX_FAKE_SCENARIO: "recovery", FX_FAKE_GATE_FILE: gate });
      const taskId = await newTask("fx", "fx-pause-marker");
      const runId = await startTaskRun(taskId);
      await waitFor(async () => (await runOf(runId)).hostId != null, 20_000, "the host id on the run row");
      await waitFor(() => promptsSeen().length > 0, 20_000, "the stub to receive the prompt");
      const hostId = (await runOf(runId)).hostId!;
      // Agetor closes (the quit that keeps tasks) before the agent pauses.
      detachOneshotHostsOnQuit();
      __testing.dropActiveRunForTest(runId);
      writeFileSync(gate, "go");
      const { forEachLogFromAsync } = await import("./host/client.ts");
      const { dataDir: dd } = await import("./db-path.ts");
      await waitFor(async () => {
        let ended = false;
        await forEachLogFromAsync(dd, hostId, 0, (rec) => {
          if (rec.k === "out" && rec.line.includes('"stopReason":"refused"')) ended = true;
        }).catch(() => undefined);
        return ended;
      }, 30_000, "the refused turn's reply in the host log");
      expect((await runOf(runId)).status).toBe("running"); // nobody settled it
      expect(tasks.get(taskId)?.fxRecovery ?? null).toBeNull();

      await reconcileOrphans();
      // Review S4: the routes open when this returns, so the replay of the dead host's log is settled by now, not a moment later.
      expect((await runOf(runId)).status).toBe("failed");
      expect(tasks.get(taskId)?.fxRecovery?.state).toBe("paused");
      // A limit that replay found would wait for the account switch that follows `markBootReady()`, as a Claude run's does.
      expect(__testing.bootLimitHeldForTest(runId)).toBe(true);
      releaseBootLimitSettlements();
      const settled = await settledRun(runId);
      expect(settled.status).toBe("failed");
      expect(tasks.get(taskId)?.fxRecovery?.runId).toBe(runId);
    } finally {
      if (previousBin !== undefined) process.env.AGETOR_FX_BIN = previousBin;
    }
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("steering", () => {
  test("fx: a message sent mid-turn is saved first as a steer, delivered on the running run, and no second run starts", async () => {
    const { sendInput } = await import("./orchestrator.ts");
    const { runs } = await import("./db.ts");
    const fx = KINDS[1]!;
    arm(fx, { FX_FAKE_SCENARIO: "steer-absorbed" });
    const taskId = await newTask("fx", "fx-steer-first");
    const runId = await startTaskRun(taskId);
    await waitFor(() => promptsSeen().length > 0, 20_000, "the first prompt");
    const sent = await sendInput(runId, "fx-steer-text");
    expect(sent).toMatchObject({ delivered: true, runId });
    expect((await settledRun(runId)).status).toBe("succeeded");
    const rows = await messagesOf(taskId);
    expect(rows.map((m) => [m.source, m.raw, m.state, m.deliveredRunId])).toEqual([
      ["launch", "fx-steer-first", "delivered", runId],
      ["steer", "fx-steer-text", "delivered", runId],
    ]);
    expect(captured()).toContain("fx-steer-text");
    expect(await runs.listForTask(taskId)).toHaveLength(1);
  });

  test("fx: a steer the agent drops goes out as the next turn, from the same saved message", async () => {
    const { sendInput } = await import("./orchestrator.ts");
    const { runs } = await import("./db.ts");
    const fx = KINDS[1]!;
    arm(fx, { FX_FAKE_SCENARIO: "steer-dropped" });
    const taskId = await newTask("fx", "fx-drop-first");
    const runId = await startTaskRun(taskId);
    await waitFor(() => promptsSeen().length > 0, 20_000, "the first prompt");
    const sent = await sendInput(runId, "fx-drop-text");
    expect(sent.delivered).toBe(true);
    await settledRun(runId);
    await waitFor(async () => (await runs.listForTask(taskId)).length === 2, 30_000, "the second run");
    const second = (await runs.listForTask(taskId)).find((r) => r.id !== runId)!;
    await settledRun(second.id);
    const steer = (await messagesOf(taskId)).filter((m) => m.raw === "fx-drop-text");
    expect(steer.map((m) => [m.source, m.state, m.deliveredRunId, m.attempts])).toEqual([["steer", "delivered", second.id, 2]]);
    expect(steer[0]!.state).toBe("delivered");
    expect(steer[0]!.deliveredRunId).toBe(second.id);
    expect(promptsSeen()).toEqual(["fx-drop-first", "fx-drop-text"]);
  });
});
