// POSIX-only test suite (shell stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.

import { describe, expect, test } from "bun:test";
import { AGETOR_WINDOWS_SKIP, KINDS, runOf, settledRun, setupAcpHostSuite, startTaskRun, waitFor } from "./orchestrator-acp-host-test-util.ts";

// The agent-host suite of the ACP kinds (`orchestrator-acp-host-test-util.ts`), Antigravity's part, plus the cards of all
// three kinds across a restart.
const { describeKind, arm, captured, newTask } = await setupAcpHostSuite(async () => (await import("./db.ts")).db);
describeKind("antigravity");

describe.skipIf(AGETOR_WINDOWS_SKIP)("cards: stable ids that survive a restart", () => {
  test("fx `auto` makes a permission card and `yolo` is answered by the host; the card keeps its id when the core restarts, and its answer reaches the agent", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const fx = KINDS[1]!;

    // yolo: no card, the host answers, the turn ends.
    arm(fx, { FX_FAKE_SCENARIO: "permission" });
    const yoloTask = await newTask("fx", "fx-yolo-marker", "yolo");
    const yoloRun = await startTaskRun(yoloTask);
    expect((await settledRun(yoloRun)).status).toBe("succeeded");
    expect(interactions.listPendingForTask(yoloTask)).toEqual([]);

    // auto: a card, with an id that is a function of the run and the request.
    arm(fx, { FX_FAKE_SCENARIO: "permission" });
    const taskId = await newTask("fx", "fx-card-marker", "auto");
    const runId = await startTaskRun(taskId);
    const card = await (async () => {
      let found: ReturnType<typeof interactions.listPendingForTask>[number] | undefined;
      await waitFor(() => {
        found = interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
        return found !== undefined;
      }, 20_000, "the permission card");
      return found!;
    })();
    const cardId = card.id;

    // The core restarts: its card registry is empty, the host goes on, and the replay makes the card again, the same one.
    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    expect(interactions.listPendingForTask(taskId)).toEqual([]);
    await reconcileOrphans();
    await waitFor(() => interactions.listPendingForTask(taskId).some((r) => r.kind === "fx_permission"), 20_000, "the permission card after the restart");
    const after = interactions.listPendingForTask(taskId).filter((r) => r.kind === "fx_permission");
    expect(after.map((r) => r.id)).toEqual([cardId]);

    // Answering it reaches the agent, and the run ends.
    interactions.answerFxPermission(cardId, { optionId: "allow-once" });
    expect((await settledRun(runId)).status).toBe("succeeded");
    expect(interactions.listPendingForTask(taskId)).toEqual([]);
    expect(captured()).toContain('"outcome":"selected","optionId":"allow-once"');
  });

  test("an fx card that was answered is not made again by the replay after a restart", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, cancelRun, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const fx = KINDS[1]!;
    // `permission-stop`: the turn stays open after the reply, so the run is still live when the core restarts.
    arm(fx, { FX_FAKE_SCENARIO: "permission-stop" });
    const taskId = await newTask("fx", "fx-answered-marker", "auto");
    const runId = await startTaskRun(taskId);
    let cardId = "";
    await waitFor(() => {
      const c = interactions.listPendingForTask(taskId).find((r) => r.kind === "fx_permission");
      if (c) cardId = c.id;
      return c !== undefined;
    }, 20_000, "the permission card");
    interactions.answerFxPermission(cardId, { optionId: "allow-once" });
    await waitFor(() => captured().includes('"id":"perm-stop"'), 20_000, "the reply to reach the agent");
    expect(interactions.listPendingForTask(taskId)).toEqual([]);

    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    expect((await runOf(runId)).status).toBe("running");
    // The replay reads the request and its answer in the log: no card is made, and the agent is sent no second reply.
    await Bun.sleep(500);
    expect(interactions.listPendingForTask(taskId)).toEqual([]);
    expect(captured().split("\n").filter((l) => l.includes('"id":"perm-stop"'))).toHaveLength(1);
    expect(await cancelRun(runId)).toBe(true);
    await settledRun(runId);
  });

  test("a Cursor question is one card with a stable id across the restart, made again by the replay as a live question", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const cursor = KINDS[0]!;
    arm(cursor, { CURSOR_FAKE_SCENARIO: "ask" });
    const taskId = await newTask("cursor", "cursor-ask-marker");
    const runId = await startTaskRun(taskId);
    let cardId = "";
    await waitFor(() => {
      const c = interactions.listPendingForTask(taskId).find((r) => r.kind === "ask_questions");
      if (c) cardId = c.id;
      return c !== undefined;
    }, 20_000, "the question card");

    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    await waitFor(() => interactions.listPendingForTask(taskId).some((r) => r.kind === "ask_questions"), 20_000, "the question card after the restart");
    const cards = interactions.listPendingForTask(taskId).filter((r) => r.kind === "ask_questions");
    expect(cards.map((r) => r.id)).toEqual([cardId]);
    // The replay made it: it is a live question, not the "restart" follow-up the rebuild of a saved row makes.
    const only = cards[0]!;
    if (only.kind === "ask_questions") expect(only.delivery).not.toBe("restart-followup");
  });

  test("an Antigravity question is one card with a stable id across the restart", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const interactions = await import("./interactions.ts");
    const agy = KINDS[2]!;
    arm(agy);
    const taskId = await newTask("antigravity", "agy-ask __stub_elicit__");
    const runId = await startTaskRun(taskId);
    let cardId = "";
    await waitFor(() => {
      const c = interactions.listPendingForTask(taskId).find((r) => r.kind === "ask_questions");
      if (c) cardId = c.id;
      return c !== undefined;
    }, 20_000, "the question card");

    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    interactions.__testing.reset();
    await reconcileOrphans();
    await waitFor(() => interactions.listPendingForTask(taskId).some((r) => r.kind === "ask_questions"), 20_000, "the question card after the restart");
    expect(interactions.listPendingForTask(taskId).filter((r) => r.kind === "ask_questions").map((r) => r.id)).toEqual([cardId]);
  });
});
