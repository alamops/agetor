// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";
import { cursorAcpStubArgv, cursorAcpStubEnv, readCursorAcpCapture } from "./fixtures/cursor/acp-stub.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const dataDir = mkdtempSync(path.join(tmpdir(), "agetor-cursor-acp-"));
process.env.AGETOR_DATA_DIR = dataDir;
// A test never reads or writes the real home or an agent's own config dirs.
const homeRoot = mkdtempSync(path.join(tmpdir(), "agetor-cursor-acp-home-"));
process.env.HOME = path.join(homeRoot, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(homeRoot, "claude");
process.env.CODEX_HOME = path.join(homeRoot, "codex");

const scratch = mkdtempSync(path.join(tmpdir(), "agetor-cursor-acp-peer-"));
const [, fakeScript = ""] = cursorAcpStubArgv();

let spawnCursorViaAcp: typeof import("./cursor-acp.ts").spawnCursorViaAcp;
let spawnFakeCursorAsk: typeof import("./cursor-acp.ts").spawnFakeCursorAsk;
let rebuildOpenCursorAsks: typeof import("./cursor-acp.ts").rebuildOpenCursorAsks;
let cursorAskResultWriteCount: typeof import("./cursor-acp.ts").cursorAskResultWriteCount;
let FAKE_CURSOR_ASK_PROMPT_MARKER: typeof import("./cursor-acp.ts").FAKE_CURSOR_ASK_PROMPT_MARKER;
let answerCursorAsk: typeof import("./interactions.ts").answerCursorAsk;
let listPendingForTask: typeof import("./interactions.ts").listPendingForTask;
let __testing: typeof import("./interactions.ts").__testing;
let insertCursorAsk: typeof import("./db.ts").insertCursorAsk;
let listOpenCursorAsks: typeof import("./db.ts").listOpenCursorAsks;
let FX_USAGE_STATUS_PREFIX: string;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  ({ spawnCursorViaAcp, spawnFakeCursorAsk, rebuildOpenCursorAsks, cursorAskResultWriteCount, FAKE_CURSOR_ASK_PROMPT_MARKER } = await import("./cursor-acp.ts"));
  ({ answerCursorAsk, listPendingForTask, __testing } = await import("./interactions.ts"));
  ({ insertCursorAsk, listOpenCursorAsks } = await import("./db.ts"));
  ({ FX_USAGE_STATUS_PREFIX } = await import("../shared/types.ts"));
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  restoreEnv();
  rmSync(scratch, { recursive: true, force: true });
  rmSync(homeRoot, { recursive: true, force: true });
  // Never a raw rmSync of the data dir: bun test shares one db.ts singleton, and
  // when this file opened it the sqlite lives here (CLAUDE.md test rules).
  rmTestDataDir(dataDir);
});

type Chunk = { stream: string; data: string; lineUuid?: string };

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

const readCapture = readCursorAcpCapture;

function launch(
  scenario: string,
  extra: { mode?: string | null; model?: string; resumeSessionId?: string; killOnTool?: boolean; hostOrdinal?: number } = {},
) {
  __testing.reset();
  const taskId = `task-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const capture = path.join(scratch, `cap-${runId}.jsonl`);
  const exitFile = path.join(scratch, `exit-${runId}`);
  const chunks: Chunk[] = [];
  const sessionIds: string[] = [];
  let agent!: ReturnType<typeof spawnCursorViaAcp>;
  agent = spawnCursorViaAcp({
    taskId,
    runId,
    argv: cursorAcpStubArgv(),
    env: {
      PATH: process.env.PATH ?? "",
      ...cursorAcpStubEnv({ scenario, capture, exitFile }),
    },
    cwd: scratch,
    promptText: "hello",
    mode: extra.mode ?? "auto",
    model: extra.model ?? "composer-1",
    resumeSessionId: extra.resumeSessionId,
    ...(extra.hostOrdinal !== undefined ? { hostOrdinal: extra.hostOrdinal } : {}),
    onChunk: (stream, data, lineUuid) => {
      chunks.push({ stream, data, lineUuid });
      // The tool_use and the ask request share one stdout chunk. Killing
      // here runs before the reader parses the next line.
      if (extra.killOnTool && stream === "tool_use") agent.kill();
    },
    onSessionId: (id) => sessionIds.push(id),
  });
  return { agent, taskId, runId, capture, chunks, sessionIds, exitFile };
}

test.skipIf(AGETOR_WINDOWS_SKIP)("ask blocks until the card is answered, then the turn succeeds", async () => {
  const { agent, taskId, runId, capture, chunks, sessionIds } = launch("ask");
  await waitFor(() => listPendingForTask(taskId).length === 1);
  const pending = listPendingForTask(taskId)[0]!;
  expect(pending.kind).toBe("ask_questions");
  if (pending.kind !== "ask_questions") return;
  expect(pending.source).toBe("cursor");
  expect(pending.delivery).toBe("live");
  expect(answerCursorAsk(pending.id, {
    outcome: "answered",
    answers: [{ questionId: "q1", selectedOptionIds: ["b"] }],
  })).toBe(true);
  expect(await agent.done).toBe(0);
  expect(sessionIds).toEqual(["sess-new"]);
  const tool = chunks.find((c) => c.stream === "tool_use");
  expect(tool?.lineUuid).toBe(`tool_call:${runId}:call-1:started`);
  const parsed = JSON.parse(tool!.data) as { name: string; input: { askQuestionToolCall: { args: { title: string } } } };
  expect(parsed.name).toBe("askQuestionToolCall");
  expect(parsed.input.askQuestionToolCall.args.title).toBe("Pick one");
  const toolUses = chunks.filter((c) => c.stream === "tool_use");
  expect(toolUses).toHaveLength(1);
  expect(toolUses[0]!.data).toContain("askQuestionToolCall");
  expect(toolUses[0]!.data).not.toContain("should-not-replace-the-ask");
  const resultChunk = chunks.find((c) => c.stream === "tool_result");
  expect(resultChunk?.lineUuid).toBe(`tool_call:${runId}:call-1:completed`);
  expect(JSON.parse(resultChunk!.data)).toEqual({
    toolUseId: "call-1",
    content: { answered: true },
    isError: false,
  });
  await waitFor(() => readCapture(capture).some((row) => row.label === "ask-result"));
  const result = readCapture(capture).find((row) => row.label === "ask-result")!.msg as {
    outcome: { outcome: string; answers: Array<{ questionId: string; selectedOptionIds: string[] }> };
  };
  expect(result.outcome.outcome).toBe("answered");
  expect(result.outcome.answers).toEqual([{ questionId: "q1", selectedOptionIds: ["b"] }]);
  agent.kill();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("an ask without a tool call id is cancelled without creating a card", async () => {
  const { agent, taskId, capture, chunks } = launch("ask-no-id");
  expect(await agent.done).toBe(0);
  expect(readCapture(capture).find((row) => row.label === "ask-result")?.msg).toEqual({ outcome: { outcome: "cancelled" } });
  expect(listPendingForTask(taskId)).toHaveLength(0);
  expect(listOpenCursorAsks().some((row) => row.taskId === taskId)).toBe(false);
  expect(chunks.some((chunk) => chunk.stream === "tool_use")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a larger ask update replaces the pin and a shorter one does not", async () => {
  const { agent, runId, chunks } = launch("ask-grow");
  expect(await agent.done).toBe(0);
  const uses = chunks.filter((c) => c.stream === "tool_use");
  expect(uses).toHaveLength(2);
  expect(uses.every((c) => c.lineUuid === `tool_call:${runId}:call-1:started`)).toBe(true);
  const last = JSON.parse(uses[1]!.data) as {
    input: { askQuestionToolCall: { args: { questions: Array<{ prompt: string; options: Array<{ label: string }> }> } } };
  };
  expect(last.input.askQuestionToolCall.args.questions[0]?.prompt).toBe("Which option, really?");
  expect(last.input.askQuestionToolCall.args.questions[0]?.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
  expect(uses[1]!.data).not.toContain("shrunk");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a newline in the tool-call id is preserved on the card and the line uuid", async () => {
  const { agent, taskId, runId, chunks } = launch("ask-newline");
  await waitFor(() => listPendingForTask(taskId).length === 1);
  const pending = listPendingForTask(taskId)[0]!;
  if (pending.kind !== "ask_questions") throw new Error("expected ask");
  expect(pending.toolCallId).toBe("call\n1");
  answerCursorAsk(pending.id, { outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] });
  expect(await agent.done).toBe(0);
  expect(chunks.some((c) => c.lineUuid === `tool_call:${runId}:call\n1:started`)).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("skip sends the nested skipped outcome and the turn succeeds", async () => {
  const { agent, taskId, capture } = launch("skip");
  await waitFor(() => listPendingForTask(taskId).length === 1);
  const pending = listPendingForTask(taskId)[0]!;
  answerCursorAsk(pending.id, { outcome: "skipped" });
  expect(await agent.done).toBe(0);
  await waitFor(() => readCapture(capture).some((row) => row.label === "ask-result"));
  const result = readCapture(capture).find((row) => row.label === "ask-result")!.msg as { outcome: { outcome: string } };
  expect(result.outcome).toEqual({ outcome: "skipped" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a skipped reply with a reason sends it in the nested outcome and the turn succeeds", async () => {
  const { agent, taskId, capture } = launch("skip");
  await waitFor(() => listPendingForTask(taskId).length === 1);
  const pending = listPendingForTask(taskId)[0]!;
  const reason = 'Here are my answers: "Which option?"="Beta. Notes: darker".';
  answerCursorAsk(pending.id, { outcome: "skipped", reason });
  expect(await agent.done).toBe(0);
  await waitFor(() => readCapture(capture).some((row) => row.label === "ask-result"));
  const result = readCapture(capture).find((row) => row.label === "ask-result")!.msg as { outcome: { outcome: string; reason?: string } };
  expect(result.outcome).toEqual({ outcome: "skipped", reason });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cancel sends the nested cancelled outcome and does not succeed", async () => {
  const { agent, taskId, capture } = launch("cancel");
  await waitFor(() => listPendingForTask(taskId).length === 1);
  const pending = listPendingForTask(taskId)[0]!;
  answerCursorAsk(pending.id, { outcome: "cancelled" });
  expect(await agent.done).toBe(1);
  await waitFor(() => readCapture(capture).some((row) => row.label === "ask-result"));
  const result = readCapture(capture).find((row) => row.label === "ask-result")!.msg as { outcome: { outcome: string } };
  expect(result.outcome).toEqual({ outcome: "cancelled" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("two ask requests register two cards", async () => {
  const { agent, taskId } = launch("two");
  await waitFor(() => listPendingForTask(taskId).length === 2);
  const pending = listPendingForTask(taskId);
  expect(pending.map((p) => p.kind === "ask_questions" ? p.title : "")).toEqual(["Pick one", "Pick two"]);
  for (const card of pending) {
    if (card.kind !== "ask_questions") continue;
    const qid = card.questions[0]?.id;
    const opt = card.questions[0]?.options[0]?.id;
    answerCursorAsk(card.id, { outcome: "answered", answers: [{ questionId: qid ?? "", selectedOptionIds: [opt ?? ""] }] });
  }
  expect(await agent.done).toBe(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("contiguous thought and message deltas each flush as one chunk", async () => {
  const { agent, chunks } = launch("thinking");
  expect(await agent.done).toBe(0);
  const thinking = chunks.filter((c) => c.stream === "thinking").map((c) => c.data);
  const assistant = chunks.filter((c) => c.stream === "assistant").map((c) => c.data);
  expect(thinking).toEqual(["hmm ok"]);
  expect(assistant).toEqual(["Hi there"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("prompt usage is one status chunk with cache token names renamed", async () => {
  const { agent, chunks } = launch("usage");
  expect(await agent.done).toBe(0);
  const usage = chunks.find((c) => c.stream === "status" && c.data.startsWith(FX_USAGE_STATUS_PREFIX));
  expect(usage).toBeTruthy();
  const body = JSON.parse(usage!.data.slice(FX_USAGE_STATUS_PREFIX.length)) as { turn: Record<string, number> };
  expect(body.turn).toEqual({ inputTokens: 3, outputTokens: 4, cacheReadTokens: 1, cacheWriteTokens: 2 });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("createPlan tool_call matches the pinned shape", async () => {
  const { agent, runId, chunks } = launch("plan");
  expect(await agent.done).toBe(0);
  const tool = chunks.find((c) => c.stream === "tool_use");
  const parsed = JSON.parse(tool!.data) as {
    name: string;
    input: { createPlanToolCall: { args: { name: string; plan: string } } };
  };
  expect(parsed.name).toBe("createPlanToolCall");
  expect(parsed.input.createPlanToolCall.args).toEqual({ name: "Ship it", plan: "do the thing" });
  expect(tool?.lineUuid).toBe(`tool_call:${runId}:plan-1:started`);
  expect(chunks.filter((c) => c.stream === "tool_use")).toHaveLength(1);
  const planResult = chunks.find((c) => c.stream === "tool_result");
  expect(planResult?.lineUuid).toBe(`tool_call:${runId}:plan-1:completed`);
  expect(JSON.parse(planResult!.data).content).toEqual({ planUri: "" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("tool_call_update grows rawInput and emits rawOutput as the tool_result", async () => {
  const { agent, runId, chunks } = launch("tool");
  expect(await agent.done).toBe(0);
  const uses = chunks.filter((c) => c.stream === "tool_use");
  expect(uses.map((c) => JSON.parse(c.data).input)).toEqual([{ command: "l" }, { command: "ls" }]);
  expect(uses.every((c) => c.lineUuid === `tool_call:${runId}:sh-1:started`)).toBe(true);
  const result = chunks.find((c) => c.stream === "tool_result");
  expect(result?.lineUuid).toBe(`tool_call:${runId}:sh-1:completed`);
  expect(JSON.parse(result!.data)).toEqual({
    toolUseId: "sh-1",
    content: { stdout: "a.ts\n", exitCode: 0 },
    isError: false,
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a growing tool call, rewritten in place, drops its own task's cached todo rows", async () => {
  const { hasTodoRows, todoRowsEntry, forgetTodoRows } = await import("./todo-rows-cache.ts");
  const { runs } = await import("./db.ts");
  const real = runs.replaceMainEventDataByLineUuid;
  const rewritten: string[] = [];
  runs.replaceMainEventDataByLineUuid = (runId, lineUuid) => { rewritten.push(`${runId} ${lineUuid}`); return true; };
  try {
    const { agent, taskId, runId } = launch("tool");
    todoRowsEntry(taskId);
    todoRowsEntry("cursor-other-task");
    expect(await agent.done).toBe(0);
    await waitFor(() => rewritten.length > 0);
    await waitFor(() => !hasTodoRows(taskId));
    expect(rewritten).toEqual([`${runId} tool_call:${runId}:sh-1:started`]);
    expect(hasTodoRows("cursor-other-task")).toBe(true);
  } finally {
    runs.replaceMainEventDataByLineUuid = real;
    forgetTodoRows("cursor-other-task");
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a tool_call_update after the result does not emit another tool_use", async () => {
  const { agent, chunks } = launch("tool-after-result");
  expect(await agent.done).toBe(0);
  const uses = chunks.filter((c) => c.stream === "tool_use");
  expect(uses.map((c) => JSON.parse(c.data).input)).toEqual([{ command: "l" }, { command: "ls" }]);
  const resultAt = chunks.findIndex((c) => c.stream === "tool_result");
  expect(resultAt).toBeGreaterThan(-1);
  expect(chunks.findIndex((c) => c === uses[uses.length - 1])).toBeLessThan(resultAt);
  expect(chunks.some((c) => c.data.includes("ls -la"))).toBe(false);
  expect(chunks.filter((c) => c.stream === "tool_result")).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a failed tool_call_update with no prior tool_call still pairs a tool_result", async () => {
  const { agent, chunks } = launch("tool-failed");
  expect(await agent.done).toBe(0);
  expect(chunks.some((c) => c.stream === "tool_use" && c.data.includes("Run rm"))).toBe(true);
  const result = chunks.find((c) => c.stream === "tool_result");
  expect(JSON.parse(result!.data)).toEqual({
    toolUseId: "sh-2",
    content: { stderr: "no" },
    isError: true,
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/request_permission is allow-once, not method-not-found", async () => {
  const { agent, capture } = launch("permission", { mode: "plan" });
  expect(await agent.done).toBe(0);
  await waitFor(() => readCapture(capture).some((row) => row.label === "permission-result"));
  const result = readCapture(capture).find((row) => row.label === "permission-result")!.msg as {
    outcome: { outcome: string; optionId?: string };
  };
  expect(result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/load replay is dropped; an update after the result line is kept", async () => {
  const { agent, runId, chunks } = launch("replay", { resumeSessionId: "sess-old" });
  expect(await agent.done).toBe(0);
  const joined = chunks.map((c) => c.data).join("\n");
  expect(joined).not.toContain("REPLAY_ASSISTANT");
  expect(joined).not.toContain("REPLAY_THOUGHT");
  expect(joined).not.toContain("replayed-cmd");
  expect(joined).not.toContain("replayed-out");
  expect(joined).toContain("AFTER_RESOLVE");
  expect(joined).toContain("LIVE_TURN");
  expect(joined).toContain("live-cmd");
  expect(chunks.some((c) => c.lineUuid === `tool_call:${runId}:replay-1:started`)).toBe(false);
  expect(chunks.some((c) => c.lineUuid === `tool_call:${runId}:live-1:started`)).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/new drops updates until its result line", async () => {
  const { agent, chunks } = launch("replay");
  expect(await agent.done).toBe(0);
  const joined = chunks.map((c) => c.data).join("\n");
  expect(joined).not.toContain("REPLAY_ASSISTANT");
  expect(joined).not.toContain("REPLAY_THOUGHT");
  expect(joined).not.toContain("replayed-cmd");
  expect(joined).toContain("AFTER_RESOLVE");
  expect(joined).toContain("LIVE_TURN");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("plan mode sends session/set_mode and auto does not; model is a config option; resume is session/load", async () => {
  const planned = launch("plain", { mode: "plan", model: "gpt-5" });
  expect(await planned.agent.done).toBe(0);
  const plannedIn = readCapture(planned.capture).filter((r) => r.label === "in").map((r) => r.msg as { method?: string; params?: { modeId?: string; configId?: string; value?: string } });
  expect(plannedIn.some((m) => m.method === "session/set_mode" && m.params?.modeId === "plan")).toBe(true);
  expect(plannedIn.some((m) => m.method === "session/set_config_option" && m.params?.configId === "model" && m.params?.value === "gpt-5")).toBe(true);

  const auto = launch("plain", { mode: "auto" });
  expect(await auto.agent.done).toBe(0);
  const autoMethods = readCapture(auto.capture).filter((r) => r.label === "in").map((r) => (r.msg as { method?: string }).method);
  expect(autoMethods).not.toContain("session/set_mode");

  const resumed = launch("plain", { resumeSessionId: "sess-old" });
  expect(await resumed.agent.done).toBe(0);
  expect(resumed.sessionIds).toEqual(["sess-old"]);
  const load = readCapture(resumed.capture).filter((r) => r.label === "in").map((r) => r.msg as { method?: string });
  expect(load.some((m) => m.method === "session/load")).toBe(true);
  expect(load.some((m) => m.method === "session/new")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("fake ask marker blocks until the card is answered", async () => {
  __testing.reset();
  const taskId = `task-${randomUUID()}`;
  const chunks: Chunk[] = [];
  const agent = spawnFakeCursorAsk({
    taskId,
    runId: "run-fake",
    prompt: FAKE_CURSOR_ASK_PROMPT_MARKER,
    onChunk: (stream, data, lineUuid) => chunks.push({ stream, data, lineUuid }),
  });
  await waitFor(() => listPendingForTask(taskId).length === 1);
  let finished = false;
  void agent.done.then(() => { finished = true; });
  await new Promise((r) => setTimeout(r, 40));
  expect(finished).toBe(false);
  const pending = listPendingForTask(taskId)[0]!;
  answerCursorAsk(pending.id, { outcome: "skipped" });
  expect(await agent.done).toBe(0);
  expect(chunks.some((c) => c.stream === "tool_use" && c.data.includes("askQuestionToolCall"))).toBe(true);
  const result = chunks.find((c) => c.stream === "tool_result");
  expect(result?.lineUuid).toBe("tool_call:run-fake:fake-ask-1:completed");
  expect(JSON.parse(result?.data ?? "{}")).toEqual({
    toolUseId: "fake-ask-1",
    content: "skipped",
    isError: false,
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("fake ask result shows the reason of a skipped reply, and a plain skip stays the bare word", async () => {
  __testing.reset();
  const taskId = `task-${randomUUID()}`;
  const chunks: Chunk[] = [];
  const agent = spawnFakeCursorAsk({
    taskId,
    runId: "run-fake-reason",
    prompt: FAKE_CURSOR_ASK_PROMPT_MARKER,
    onChunk: (stream, data, lineUuid) => chunks.push({ stream, data, lineUuid }),
  });
  await waitFor(() => listPendingForTask(taskId).length === 1);
  const pending = listPendingForTask(taskId)[0]!;
  const reason = 'Here are my answers: "Pick one"="Alpha. Notes: x".';
  answerCursorAsk(pending.id, { outcome: "skipped", reason });
  expect(await agent.done).toBe(0);
  const result = chunks.find((c) => c.stream === "tool_result");
  expect(JSON.parse(result?.data ?? "{}")).toEqual({
    toolUseId: "fake-ask-1",
    content: { skipped: true, reason },
    isError: false,
  });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("fake :2 marker registers two cards and cancel does not succeed", async () => {
  __testing.reset();
  const taskId = `task-${randomUUID()}`;
  const agent = spawnFakeCursorAsk({
    taskId,
    runId: "run-fake-2",
    prompt: `${FAKE_CURSOR_ASK_PROMPT_MARKER}:2`,
    onChunk: () => {},
  });
  await waitFor(() => listPendingForTask(taskId).length === 2);
  agent.kill();
  expect(await agent.done).toBe(1);
  expect(listPendingForTask(taskId)).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("cursor/ask_question read after kill answers cancelled and does not register a card", async () => {
  const { agent, taskId, capture, chunks } = launch("ask-after-kill", { killOnTool: true });
  expect(await agent.done).toBe(1);
  expect(listPendingForTask(taskId)).toEqual([]);
  expect(listOpenCursorAsks().some((row) => row.taskId === taskId)).toBe(false);
  expect(chunks.some((c) => c.data.includes("call-late"))).toBe(false);
  await waitFor(() => readCapture(capture).some((row) => row.label === "ask-result"));
  const result = readCapture(capture).find((row) => row.label === "ask-result")!.msg as {
    outcome: { outcome: string };
  };
  expect(result.outcome).toEqual({ outcome: "cancelled" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("rebuildOpenCursorAsks re-registers open rows as restart follow-ups without a second insert", async () => {
  __testing.reset();
  insertCursorAsk({
    taskId: "task-rebuild",
    toolCallId: "call-rebuild",
    runId: "run-rebuild",
    payload: {
      title: "Pick one",
      questions: [{ id: "q1", prompt: "Which option?", allowMultiple: false, options: [{ id: "a", label: "Alpha" }] }],
    },
  });
  expect(listOpenCursorAsks()).toHaveLength(1);
  await rebuildOpenCursorAsks();
  expect(listOpenCursorAsks()).toHaveLength(1);
  const pending = listPendingForTask("task-rebuild");
  expect(pending).toHaveLength(1);
  const card = pending[0]!;
  if (card.kind !== "ask_questions") throw new Error("expected ask");
  expect(card.delivery).toBe("restart-followup");
  expect(card.followupCause).toBe("restart");
  expect(card.source).toBe("cursor");
  expect(card.questions[0]?.question).toBe("Which option?");
  await rebuildOpenCursorAsks();
  expect(listPendingForTask("task-rebuild")).toHaveLength(1);
  expect(listOpenCursorAsks()).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("peer exit while a live ask is pending retargets that run's card and does not deliver", async () => {
  const { agent, taskId, exitFile } = launch("ask-exit");
  await waitFor(() => {
    const pending = listPendingForTask(taskId);
    const card = pending[0];
    return pending.length === 1 && card?.kind === "ask_questions" && card.delivery === "live";
  });
  const writes = cursorAskResultWriteCount();
  writeFileSync(exitFile, "x");
  expect(await agent.done).toBe(1);
  const pending = listPendingForTask(taskId);
  expect(pending).toHaveLength(1);
  const card = pending[0]!;
  if (card.kind !== "ask_questions") throw new Error("expected ask");
  expect(card.delivery).toBe("restart-followup");
  expect(card.followupCause).toBe("child-exit");
  expect(card.toolCallId).toBe("call-1");
  expect(listOpenCursorAsks().some((row) => row.taskId === taskId && row.toolCallId === "call-1")).toBe(true);
  expect(answerCursorAsk(card.id, {
    outcome: "answered",
    answers: [{ questionId: "q1", selectedOptionIds: ["a"] }],
  })).toBe(true);
  await new Promise((r) => setTimeout(r, 30));
  expect(cursorAskResultWriteCount()).toBe(writes);
  expect(listOpenCursorAsks().some((row) => row.taskId === taskId && row.toolCallId === "call-1")).toBe(false);
});

// cursor delegates with the block (`delegationChannelFor`) and its driver has
// no way to hand ACP an MCP server: a launch given a step's server, through
// `spawnAgent` and the real driver, sends none and never the step token.
test.skipIf(AGETOR_WINDOWS_SKIP)("a cursor launch handed a pipeline server sends mcpServers [] on session/new and session/load, and never the token", async () => {
  const { spawnAgent } = await import("./agents.ts");
  const { delegationChannelFor } = await import("../shared/pipeline.ts");
  expect(delegationChannelFor("cursor")).toBe("block");
  const token = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00";
  const wrapper = path.join(scratch, "cursor-agent-wrapper.sh");
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fakeScript}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  const prevDriver = process.env.AGETOR_CURSOR_DRIVER;
  delete process.env.AGETOR_CURSOR_DRIVER;
  try {
    for (const resumeSessionId of [undefined, "sess-old"]) {
      const capture = path.join(scratch, `cap-mcp-${randomUUID()}.jsonl`);
      const agent = await spawnAgent({
        taskId: `task-${randomUUID()}`,
        runId: `run-${randomUUID()}`,
        harness: {
          id: "cursor-pipeline-mcp",
          kind: "cursor",
          label: "cursor",
          isBuiltin: false,
          home: null,
          bin: wrapper,
          env: cursorAcpStubEnv({ scenario: "plain", capture }),
          enabled: true,
        },
        prompt: "hello",
        cwd: scratch,
        onChunk: () => {},
        opts: {
          mode: "auto",
          model: "composer-1",
          resumeSessionId,
          pipelineMcp: { url: "http://127.0.0.1:4317/mcp/pipeline/step-1", token, stepTaskId: "step-1" },
        },
      });
      expect(await agent.done).toBe(0);
      const sent = readCapture(capture)
        .filter((r) => r.label === "in")
        .map((r) => r.msg as { method?: string; params?: { mcpServers?: unknown } });
      const method = resumeSessionId ? "session/load" : "session/new";
      expect(sent.find((m) => m.method === method)?.params?.mcpServers, method).toEqual([]);
      expect(JSON.stringify(sent)).not.toContain(token);
    }
  } finally {
    if (prevDriver !== undefined) process.env.AGETOR_CURSOR_DRIVER = prevDriver;
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("row ids are a function of the run and of the stdout line, with no clock, random number or shared counter", async () => {
  const a = launch("thinking");
  const b = launch("thinking");
  expect(await a.agent.done).toBe(0);
  expect(await b.agent.done).toBe(0);
  const idsOf = (c: { chunks: Chunk[]; runId: string }) => c.chunks.map((x) => [x.stream, x.data, x.lineUuid?.split(c.runId).join("RUN")]);
  expect(idsOf(a)).toEqual(idsOf(b));
  expect(a.chunks.map((c) => c.stream)).toEqual(["thinking", "assistant"]);
  for (const c of a.chunks) expect(c.lineUuid).toMatch(new RegExp(`^(thinking|assistant):${a.runId}:\\d+:0$`));
  // the thinking text starts on the first stdout line after the handshake replies, then the assistant text
  const [thinking, assistant] = a.chunks.map((c) => Number(c.lineUuid!.split(":")[2]));
  expect(assistant!).toBeGreaterThan(thinking!);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("every status and stderr row has an id, and a usage row is named after the prompt reply", async () => {
  const { agent, runId, chunks } = launch("usage");
  expect(await agent.done).toBe(0);
  const status = chunks.filter((c) => c.stream === "status");
  expect(status).toHaveLength(1);
  expect(status[0]!.data.startsWith(FX_USAGE_STATUS_PREFIX)).toBe(true);
  expect(status[0]!.lineUuid).toMatch(new RegExp(`^status:${runId}:\\d+:0$`));
  for (const c of chunks) expect(c.lineUuid, c.stream).toBeTruthy();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a failed handshake saves a status and a stderr row, both named after the line that failed it", async () => {
  const chunks: Chunk[] = [];
  const failing = spawnCursorViaAcp({
    taskId: `task-${randomUUID()}`,
    runId: "run-fail",
    argv: ["/bin/sh", "-c", `echo '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"boom"}}'; sleep 1`],
    env: { PATH: process.env.PATH ?? "" },
    cwd: scratch,
    promptText: "hello",
    mode: "auto",
    model: "",
    onChunk: (stream, data, lineUuid) => chunks.push({ stream, data, lineUuid }),
  });
  expect(await failing.done).toBe(1);
  expect(chunks).toEqual([
    { stream: "status", data: "boom", lineUuid: "status:run-fail:1:0" },
    { stream: "stderr", data: "boom", lineUuid: "stderr:run-fail:1:0" },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the ask card is registered with an id every replay of the request derives again", async () => {
  __testing.reset();
  const taskId = `task-${randomUUID()}`;
  const runId = `run-${randomUUID()}`;
  const cardIds: string[] = [];
  const agent = spawnCursorViaAcp({
    taskId,
    runId,
    argv: cursorAcpStubArgv(),
    env: { PATH: process.env.PATH ?? "", ...cursorAcpStubEnv({ scenario: "ask" }) },
    cwd: scratch,
    promptText: "hello",
    mode: "auto",
    model: "composer-1",
    onChunk: () => {},
    registerAsk: (args) => {
      cardIds.push(args.cardId);
      return { answer: Promise.resolve({ outcome: "skipped" as const }) };
    },
  });
  expect(await agent.done).toBe(0);
  expect(cardIds).toHaveLength(1);
  expect(cardIds[0]).toMatch(new RegExp(`^cursor-ask:${runId}:number:\\d+$`));
});

// S12: a second host of a run (§3.3 row 6) numbers its records from 1 again; its rows carry the ordinal so they are not dropped as the first host's.
test.skipIf(AGETOR_WINDOWS_SKIP)("the rows of the second host of a run carry its ordinal; the first host's ids are the ones an earlier build wrote", async () => {
  const first = launch("thinking");
  expect(await first.agent.done).toBe(0);
  for (const c of first.chunks.filter((x) => x.stream === "thinking" || x.stream === "assistant")) expect(c.lineUuid).toMatch(new RegExp(`^(thinking|assistant):${first.runId}:\\d+:0$`));
  const second = launch("thinking", { hostOrdinal: 2 });
  expect(await second.agent.done).toBe(0);
  const rows = second.chunks.filter((x) => x.stream === "thinking" || x.stream === "assistant");
  expect(rows.length).toBeGreaterThan(0);
  for (const c of rows) expect(c.lineUuid).toMatch(new RegExp(`^(thinking|assistant):${second.runId}:h2:\\d+:0$`));
});

test("the ordinal is frozen with the host's driver options (above 1 only), and options an earlier build froze read as the first host", async () => {
  const { freezeCursorDriver, parseFrozenCursorDriver } = await import("./cursor-acp.ts");
  const base = { taskId: "t", runId: "r", cwd: "/w", mode: "plan", model: "m" };
  const second = freezeCursorDriver({ ...base, hostOrdinal: 2 });
  expect(second.hostOrdinal).toBe(2);
  expect(parseFrozenCursorDriver(JSON.parse(JSON.stringify(second)))?.hostOrdinal).toBe(2);
  expect("hostOrdinal" in freezeCursorDriver(base)).toBe(false);
  expect("hostOrdinal" in freezeCursorDriver({ ...base, hostOrdinal: 1 })).toBe(false);
  expect(parseFrozenCursorDriver({ version: 1, ...base, resumeSessionId: null })?.hostOrdinal).toBeUndefined();
});

test("a launch with neither a transport nor an argv and env is refused", () => {
  expect(() =>
    spawnCursorViaAcp({ taskId: "t", runId: "r", cwd: scratch, promptText: "x", mode: null, model: "", onChunk: () => {} }),
  ).toThrow(TypeError);
});

test("the frozen driver options carry a version, and parseFrozenCursorDriver refuses what is not ours", async () => {
  const { freezeCursorDriver, parseFrozenCursorDriver, CURSOR_ACP_DRIVER_VERSION, CURSOR_HOST_ACP_POLICY } = await import("./cursor-acp.ts");
  const frozen = freezeCursorDriver({ taskId: "t", runId: "r", cwd: "/w", mode: "plan", model: "m" });
  expect(frozen).toEqual({ version: CURSOR_ACP_DRIVER_VERSION, taskId: "t", runId: "r", cwd: "/w", mode: "plan", model: "m", resumeSessionId: null });
  expect(parseFrozenCursorDriver(JSON.parse(JSON.stringify(frozen)))).toEqual(frozen);
  expect(parseFrozenCursorDriver({ ...frozen, version: 0 })).toBeNull();
  expect(parseFrozenCursorDriver({ ...frozen, version: "1" })).toBeNull();
  expect(parseFrozenCursorDriver({ ...frozen, mode: 3 })).toBeNull();
  expect(parseFrozenCursorDriver(null)).toBeNull();
  // the host answers permissions with the option the driver itself answers a direct child with
  expect(CURSOR_HOST_ACP_POLICY.autoReply).toEqual({ kind: "fixed-option", optionId: "allow-once", cancelWhenStopped: true });
});
