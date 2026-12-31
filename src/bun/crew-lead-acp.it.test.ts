/**
 * A project led by a harness that speaks ACP (docs/architecture/crew-lead.md#who-leads-it),
 * through the real launcher and a real detached host, on the stubs of the CLIs:
 * it gets the project's tools, Agetor refuses what would change something, and
 * it is told how to ask for its tools when it never connected to them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Crew } from "../shared/crew.ts";
import { AGETOR_WINDOWS_SKIP, KINDS, type Kind, messagesOf, runOf, settledRun, setupAcpHostSuite, statusLinesOf, waitFor } from "./orchestrator-acp-host-test-util.ts";

const { arm, captured, promptsSeen } = await setupAcpHostSuite(async () => (await import("./db.ts")).db);

/** What makes each stub ask before it runs something, and the answer that refuses it. */
const ASKS: Record<Kind, { prompt: string; env: Record<string, string>; refused: string }> = {
  cursor: { prompt: "do it", env: { CURSOR_FAKE_SCENARIO: "permission" }, refused: "reject-once" },
  fx: { prompt: "do it", env: { FX_FAKE_SCENARIO: "permission", FX_FAKE_MCP_HTTP: "1" }, refused: "reject-once" },
  antigravity: { prompt: "__stub_permission__", env: { AGY_STUB_SCENARIO: "mcp-http" }, refused: "reject_once" },
  rovo: { prompt: "[permission]", env: {}, refused: "reject" },
};
const kindOf = (kind: Kind) => KINDS.find((k) => k.kind === kind)!;

describe.skipIf(AGETOR_WINDOWS_SKIP)("the orchestrator of a project", () => {
  let crew: Crew;

  beforeEach(async () => {
    const { op, projects } = await import("./db-async.ts");
    const news = await import("./crew/news.ts");
    news.__resetCrewNewsForTest({ togetherMs: 20 });
    await news.initCrewNews();
    const folder = mkdtempSync(path.join(tmpdir(), "agetor-lead-shop-"));
    await projects.upsert(folder, "shop");
    const made = await op("crew.create", [{ name: `Shop ${crypto.randomUUID()}`, folders: [{ path: folder, base: null }] }]);
    if (!made.ok) throw new Error(made.error);
    crew = made.crew;
  });

  afterEach(async () => {
    (await import("./crew/news.ts")).__resetCrewNewsForTest();
    const lead = await (await import("./db-async.ts")).tasks.leadOf(crew.id);
    if (lead?.runId) await (await import("./orchestrator.ts")).cancelRun(lead.runId);
    await (await import("./crew/lead.ts")).deleteCrew(crew.id);
    delete process.env.CURSOR_FAKE_GATE_FILE;
    delete process.env.FX_FAKE_MCP_HTTP;
  });

  async function say(kind: Kind, text: string): Promise<{ taskId: string; runId: string }> {
    const sent = await (await import("./crew/lead.ts")).messageLead(crew.id, { text, agent: kind });
    if (!sent.ok) throw new Error(sent.error);
    return sent;
  }

  for (const k of KINDS) {
    test(`${k.kind}: it gets the project's tools, is refused what changes something, and learns to ask for tools that did not load`, async () => {
      const { hostPaths } = await import("./host/paths.ts");
      const { dataDir } = await import("./db-path.ts");
      const { listPendingForTask } = await import("./interactions.ts");
      const { leadTokenFor } = await import("./pipeline-mcp.ts");
      const ask = ASKS[k.kind];
      arm(k, ask.env);
      const { taskId, runId } = await say(k.kind, ask.prompt);
      await waitFor(() => promptsSeen().length > 0, 30_000, "the stub to get the message");
      const hostLog = readFileSync(hostPaths(dataDir, (await runOf(runId)).hostId!).log, "utf8");
      expect((await settledRun(runId)).status).toBe("succeeded");

      const token = leadTokenFor(taskId);
      const opened = captured().split("\n").find((line) => line.includes('"mcpServers"'));
      expect(opened).toContain(`/mcp/project/${taskId}`);
      expect(opened).toContain(`Bearer ${token}`);
      expect(hostLog).not.toBe("");
      expect(hostLog).not.toContain(token);
      expect(listPendingForTask(taskId)).toEqual([]);
      expect(captured()).toContain(`"optionId":"${ask.refused}"`);
      expect(captured()).not.toContain('"optionId":"allow');

      // The stub never spoke to the tools: the next message says how to use them without, once.
      await waitFor(async () => (await messagesOf(taskId))[1]?.state === "delivered", 30_000, "the news to arrive");
      const news = (await messagesOf(taskId))[1]!;
      expect(news.raw).toStartWith("<project_news");
      expect(news.raw).toContain("Your harness did not load your tools");
      expect(news.raw).toContain("list_tasks: ");
      await settledRun(news.deliveredRunId!);
      await Bun.sleep(300);
      expect(await messagesOf(taskId)).toHaveLength(2);
    });
  }

  test("cursor: the user is asked about a tool of an MCP server of their own, and what it says counts as text from outside", async () => {
    const { answerFxPermission, listPendingForTask } = await import("./interactions.ts");
    const { crews } = await import("./db-async.ts");
    arm(kindOf("cursor"), { CURSOR_FAKE_SCENARIO: "permission-mcp" });
    const { taskId, runId } = await say("cursor", "make an issue of it");
    await waitFor(() => listPendingForTask(taskId).length > 0, 30_000, "the card");
    const [card] = listPendingForTask(taskId);
    expect(card).toMatchObject({ kind: "fx_permission", harness: "cursor", runId, toolCall: { title: "linear: create_issue", rawInput: { title: "Prices" } } });
    expect(captured()).not.toContain("permission-result");
    expect(answerFxPermission(card!.id, { optionId: "allow-once" })).toBe(true);
    expect((await settledRun(runId)).status).toBe("succeeded");
    expect(captured()).toContain('"optionId":"allow-once"');
    expect((await crews.get(crew.id))!.outside.map((o) => o.label)).toEqual(["What the MCP servers in your Cursor settings say"]);
  });

  test("cursor: a card goes when the agent ends, and allows nothing any more", async () => {
    const { answerFxPermission, listPendingForTask } = await import("./interactions.ts");
    const { crews } = await import("./db-async.ts");
    const exitFile = path.join(mkdtempSync(path.join(tmpdir(), "agetor-cursor-exit-")), "exit");
    arm(kindOf("cursor"), { CURSOR_FAKE_SCENARIO: "permission-mcp", CURSOR_FAKE_EXIT_FILE: exitFile });
    const { taskId, runId } = await say("cursor", "make an issue of it");
    await waitFor(() => listPendingForTask(taskId).length > 0, 30_000, "the card");
    const [card] = listPendingForTask(taskId);
    writeFileSync(exitFile, "");
    expect((await settledRun(runId)).status).toBe("failed");
    expect(listPendingForTask(taskId)).toEqual([]);
    expect(answerFxPermission(card!.id, { optionId: "allow-once" })).toBe(false);
    expect((await crews.get(crew.id))!.outside).toEqual([]);
  });

  test("cursor: a restarted core still refuses what changes something", async () => {
    const { reconcileOrphans, detachOneshotHostsOnQuit, __testing } = await import("./orchestrator.ts");
    const gate = path.join(mkdtempSync(path.join(tmpdir(), "agetor-lead-gate-")), "open");
    arm(kindOf("cursor"), { ...ASKS.cursor.env, CURSOR_FAKE_GATE_FILE: gate });
    const { runId } = await say("cursor", "do it");
    await waitFor(() => promptsSeen().length > 0, 30_000, "the stub to get the message");
    detachOneshotHostsOnQuit();
    __testing.dropActiveRunForTest(runId);
    await reconcileOrphans();
    expect(await statusLinesOf(runId)).toContain("reconnected to the agent host after agetor restart");
    writeFileSync(gate, "");
    expect((await settledRun(runId)).status).toBe("succeeded");
    expect(captured()).toContain('"optionId":"reject-once"');
    expect(captured()).not.toContain('"optionId":"allow');
  });
});
