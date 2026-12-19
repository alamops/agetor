// POSIX-only suite (executable stdio stubs and a detached host).
import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  AGETOR_WINDOWS_SKIP, KINDS, messagesOf, setupAcpHostSuite, settledRun, startTaskRun, statusLinesOf, waitFor,
} from "./orchestrator-acp-host-test-util.ts";

const { describeKind, arm, newTask, captured, promptsSeen } = await setupAcpHostSuite(async () => (await import("./db.ts")).db);
const rovo = KINDS.find((k) => k.kind === "rovo")!;
describeKind("rovo");

describe.skipIf(AGETOR_WINDOWS_SKIP)("Rovo CLI ACP", () => {
  test("immediate and queued turns keep typed @refs while sending the expanded path", async () => {
    const { sendInput } = await import("./orchestrator.ts");
    const { tasks } = await import("./db-async.ts");
    const interactions = await import("./interactions.ts");
    arm(rovo);
    const taskId = await newTask("rovo", "first");
    const file = path.join((await tasks.get(taskId))!.workdir, "ref.txt");
    writeFileSync(file, "example");
    const first = await settledRun(await startTaskRun(taskId));
    const immediate = await sendInput(first.id, "[permission] @ref.txt");
    if (!immediate.delivered) throw new Error(immediate.reason);
    const pending = () => interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
    await waitFor(() => !!pending());
    expect((await sendInput(immediate.runId, "follow @ref.txt")).delivered).toBe(true);
    const turns = (await messagesOf(taskId)).filter((m) => m.source === "turn");
    expect(turns.map((m) => m.raw)).toEqual(["[permission] @ref.txt", "follow @ref.txt"]);
    expect(turns[1]!.state).toBe("queued");
    expect(interactions.answerFxPermission(pending()!.id, { optionId: "reject" })).toBe(true);
    await waitFor(() => promptsSeen().length === 3);
    expect(promptsSeen()).toEqual(["first", `[permission] ${file}`, `follow ${file}`]);
  });

  test("settlement saves the Rovo binding when the early session write fails", async () => {
    const { db } = await import("./db.ts");
    const { sendInput } = await import("./orchestrator.ts");
    arm(rovo);
    const taskId = await newTask("rovo", "first");
    // Reject the standalone session update, but allow a single write of the id and final status.
    db.run(`CREATE TRIGGER fail_early_rovo_id BEFORE UPDATE ON runs
      WHEN NEW.status = 'running' AND OLD.rovo_session_id IS NULL AND NEW.rovo_session_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'early session write failed'); END`);
    try {
      const first = await settledRun(await startTaskRun(taskId));
      expect(first.status).toBe("succeeded");
      expect(first.rovoSessionId).toBe("rovo-stub-session");
      const next = await sendInput(first.id, "continue");
      if (!next.delivered) throw new Error(next.reason);
      expect((await settledRun(next.runId)).status).toBe("succeeded");
      const calls = captured().trim().split("\n").map((line) => JSON.parse(line));
      expect(calls.filter((m) => m.method === "session/new")).toHaveLength(1);
      expect(calls.find((m) => m.method === "session/load").params.sessionId).toBe(first.rovoSessionId);
    } finally {
      db.run("DROP TRIGGER fail_early_rovo_id");
    }
  });

  test("load resumes this session without adding its history to the next run", async () => {
    const { sendInput } = await import("./orchestrator.ts");
    const { runs } = await import("./db-async.ts");
    arm(rovo);
    const first = await settledRun(await startTaskRun(await newTask("rovo", "[tool]")));
    expect(first.rovoSessionId).toBe("rovo-stub-session");
    const events = await runs.events(first.id);
    expect(events.filter((e) => e.stream === "thinking").map((e) => e.data)).toEqual(["Looking up the file"]);
    expect(JSON.parse(events.find((e) => e.stream === "tool_use")!.data)).toMatchObject({ id: "read-1", name: "Read", input: { path: "example.txt" } });
    expect(JSON.parse(events.find((e) => e.stream === "tool_result")!.data)).toMatchObject({ toolUseId: "read-1", content: "contents", isError: false });

    const sent = await sendInput(first.id, "next turn");
    if (!sent.delivered) throw new Error(sent.reason);
    const second = await settledRun(sent.runId);
    expect(second.status).toBe("succeeded");
    expect(second.rovoSessionId).toBe(first.rovoSessionId);
    expect((await runs.events(second.id)).filter((e) => e.stream === "assistant").map((e) => e.data)).toEqual(["Rovo stub replied"]);
    const calls = captured().trim().split("\n").map((line) => JSON.parse(line));
    expect(calls.map((m) => m.method)).toEqual(["initialize", "session/new", "session/prompt", "initialize", "session/load", "session/prompt"]);
    expect(calls[0].params.clientCapabilities).toEqual({ terminal: false, fs: { readTextFile: false, writeTextFile: false } });
    expect(calls[4].params).toMatchObject({ sessionId: first.rovoSessionId, mcpServers: [] });
  });

  test("a queued follow-up returns to the Rovo session after switching away and back", async () => {
    const { findLastSessionIdForHarness, reconcileTaskSession, sendInput } = await import("./orchestrator.ts");
    const { tasks, runs } = await import("./db-async.ts");
    const { DEFAULT_MODEL, DEFAULT_EFFORT } = await import("../shared/types.ts");
    arm(rovo);
    const taskId = await newTask("rovo", "first");
    const first = await settledRun(await startTaskRun(taskId));
    expect(first.rovoSessionId).toBeTruthy();
    expect(await findLastSessionIdForHarness(taskId, "rovo_session_id", "another-account")).toBeNull();
    const cursor = KINDS.find((k) => k.kind === "cursor")!;
    arm(cursor, cursor.hold.env);
    const before = (await tasks.get(taskId))!;
    const moved = (await tasks.update(taskId, {
      agent: "cursor", model: DEFAULT_MODEL.cursor, mode: "auto", effort: DEFAULT_EFFORT.cursor,
    }))!;
    await reconcileTaskSession(taskId, before, moved, { picksReset: true });
    const sent = await sendInput(first.id, "switch away");
    if (!sent.delivered) throw new Error(sent.reason);
    await waitFor(() => promptsSeen().length === 1);
    expect((await sendInput(sent.runId, "back to Rovo")).delivered).toBe(true);
    const from = (await tasks.get(taskId))!;
    arm(rovo);
    const back = (await tasks.update(taskId, {
      agent: "rovo", model: "auto", mode: "ask", effort: null,
    }))!;
    await reconcileTaskSession(taskId, from, back, { picksReset: true });
    await waitFor(async () => (await runs.listForTask(taskId)).length === 3);
    const next = (await runs.listForTask(taskId)).find((r) => r.id !== first.id && r.id !== sent.runId)!;
    expect((await settledRun(next.id)).status).toBe("succeeded");
    expect(captured()).toContain('"session/load"');
    expect(captured()).not.toContain('"session/new"');
    expect(promptsSeen()).toEqual(["back to Rovo"]);
  });

  test("a permission survives core restart with the same id and no automatic answer", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    arm(rovo);
    const taskId = await newTask("rovo", "[permission]");
    const runId = await startTaskRun(taskId);
    const pending = () => interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
    await waitFor(() => !!pending());
    const card = pending()!;
    expect(card).toMatchObject({ harness: "rovo", mode: "ask" });
    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    await waitFor(() => !!pending());
    expect(pending()!.id).toBe(card.id);
    expect(captured()).not.toContain('"outcome"');
    expect(interactions.answerFxPermission(card.id, { optionId: "reject" })).toBe(true);
    expect((await settledRun(runId)).status).toBe("succeeded");
    expect(captured().match(/"optionId":"reject"/g)).toHaveLength(1);
    expect(promptsSeen()).toHaveLength(1);
  });

  test("a follow-up with a missing queued prompt stays live and answerable on log-only replay", async () => {
    const orch = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const { db } = await import("./db.ts");
    arm(rovo);
    const taskId = await newTask("rovo", "first");
    const first = await settledRun(await startTaskRun(taskId));
    const sent = await orch.sendInput(first.id, "[permission]");
    if (!sent.delivered) throw new Error(sent.reason);
    const pending = () => interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
    await waitFor(() => !!pending());
    const card = pending()!;
    await waitFor(() => !!db.query("SELECT 1 FROM queued_inputs WHERE delivered_run_id = ?").get(sent.runId));
    orch.detachOneshotHostsOnQuit();
    orch.__testing.dropActiveRunForTest(sent.runId);
    interactions.__testing.reset();
    const removed = db.run("DELETE FROM queued_inputs WHERE delivered_run_id = ?", [sent.runId]);
    expect(removed.changes).toBe(1);
    await orch.reconcileOrphans();
    await waitFor(() => !!pending());
    expect(pending()!.id).toBe(card.id);
    expect(interactions.answerFxPermission(card.id, { optionId: "allow" })).toBe(true);
    const result = await settledRun(sent.runId);
    expect(result.status).toBe("succeeded");
    expect(result.rovoSessionId).toBe(first.rovoSessionId);
    expect(promptsSeen()).toHaveLength(2);
  });

  test("authentication failure directs the user to login without sending the prompt", async () => {
    arm(rovo, { ROVO_STUB_SCENARIO: "unauth" });
    const run = await settledRun(await startTaskRun(await newTask("rovo", "private")));
    expect(run.status).toBe("failed");
    expect((await statusLinesOf(run.id)).join("\n")).toContain("rovo login");
    expect(promptsSeen()).toEqual([]);
  });

  for (const scenario of ["no-load", "missing"]) {
    test(`a failed resume (${scenario}) never sends the follow-up into a fresh session`, async () => {
      const { sendInput } = await import("./orchestrator.ts");
      arm(rovo);
      const first = await settledRun(await startTaskRun(await newTask("rovo", "initial")));
      arm(rovo, { ROVO_STUB_SCENARIO: scenario });
      const sent = await sendInput(first.id, "continue");
      if (!sent.delivered) throw new Error(sent.reason);
      expect((await settledRun(sent.runId)).status).toBe("failed");
      expect(captured()).not.toContain("session/new");
      expect(promptsSeen()).toEqual([]);
    });
  }
});
