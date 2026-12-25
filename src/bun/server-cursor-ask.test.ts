import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-cursor-ask-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "5515";
process.env.AGETOR_CURSOR_DRIVER = "fake";
process.env.AGETOR_SKIP_CLI_VERSION_FLOOR = "1";

let server: { stop: () => void } | null = null;
let token: string;
const url = (p: string) => `http://127.0.0.1:5515${p}`;

// Only the rows this file adds are dropped at the end: a blanket delete hides what earlier files left, or exposes it, by order (N34).
let dropNewTasks: (() => void) | undefined;
beforeAll(async () => {
  dropNewTasks = (await import("./test-data-dir.ts")).snapshotTestTasks((await import("./db.ts")).db);
});

beforeAll(async () => {
  const db = await import("./db.ts");
  db.harnesses.setEnabled("cursor", true);
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  token = API_TOKEN;
});

afterAll(() => {
  server?.stop?.();
});

function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function seedCursorTask(taskId: string, runId: string): Promise<void> {
  const { tasks, runs } = await import("./db.ts");
  const cwd = mkdtempSync(path.join(tmpdir(), `agetor-cursor-ask-${taskId}-`));
  tasks.insert({
    id: taskId, title: taskId, prompt: "do the thing", column: "ready",
    agent: "cursor", workdir: cwd, isolation: "none", taskType: "task",
    branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: "auto",
    model: "composer-1", effort: null, speed: "off", maxMode: false, opencodeServer: "shared",
    references: [], backlog: [], plans: [], draft: null, runId: null,
    createdAt: Date.now(), updatedAt: Date.now(), hasOpenableRun: false,
    pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: null,
  });
  runs.insert({
    id: runId,
    taskId,
    agent: "cursor",
    status: "orphaned",
    startedAt: Date.now(),
    endedAt: Date.now(),
    exitCode: null,
    tmuxSession: null,
    claudeSessionId: null,
    codexSessionId: null,
    cursorSessionId: null,
    geminiSessionId: null,
    fxSessionId: null,
  });
}

test("a Claude card is answered by its own branch, not the Cursor one: no turn holds it, so the answer has nowhere to go", async () => {
  const { __testing, registerAskQuestions, listPendingForTask } = await import("./interactions.ts");
  __testing.reset();
  const cwd = mkdtempSync(path.join(tmpdir(), "agetor-cursor-ask-claude-"));
  const { tasks } = await import("./db.ts");
  tasks.insert({
    id: "t-claude-card", title: "t-claude-card", prompt: "", column: "running",
    agent: "claude-code", workdir: cwd, isolation: "none", taskType: "task",
    branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: null,
    model: "opus-4.7", effort: null, speed: "off", maxMode: false, opencodeServer: "shared",
    references: [], backlog: [], plans: [], draft: null, runId: "run-claude-card",
    createdAt: Date.now(), updatedAt: Date.now(), hasOpenableRun: false,
    pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: null,
  });
  const req = registerAskQuestions({
    taskId: "t-claude-card", runId: "run-claude-card", fingerprint: "fp-claude-card",
    questions: [{ question: "Pick", multiSelect: false, options: [{ label: "Red" }, { label: "Green" }] }],
  });
  const res = await fetch(url(`/ask-questions/${req.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Green"] }] }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: false });
  expect(listPendingForTask("t-claude-card")).toHaveLength(1);
});

test("cursor submit maps the label to the option id", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-map",
    runId: "run-map",
    toolCallId: "call-map",
    title: "Pick one",
    delivery: "live",
    questions: [{
      id: "q1",
      prompt: "Which option?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  });
  const pending = registered.answer;
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Beta"] }] }),
  });
  expect(res.status).toBe(200);
  expect((await res.json()).ok).toBe(true);
  const reply = await pending;
  expect(reply).toEqual({ outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["b"] }] });
  // Byte-identical to the reply a pick alone has always produced: no `text`, no `reason`.
  expect(JSON.stringify(reply)).toBe('{"outcome":"answered","answers":[{"questionId":"q1","selectedOptionIds":["b"]}]}');
  const { cursorAskRpcResult } = await import("./cursor-acp.ts");
  expect(JSON.stringify(cursorAskRpcResult(reply)))
    .toBe('{"outcome":{"outcome":"answered","answers":[{"questionId":"q1","selectedOptionIds":["b"]}]}}');
});

test("cursor rejects a partially answered card and leaves it pending", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask, answerCursorAsk } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-partial", runId: "run-partial", toolCallId: "call-partial", delivery: "live",
    questions: [
      { id: "q1", prompt: "First?", options: [{ id: "a", label: "Alpha" }] },
      { id: "q2", prompt: "Second?", options: [{ id: "b", label: "Beta" }] },
    ],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST", headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Alpha"] }, { selected: [] }] }),
  });
  expect(res.status).toBe(400);
  expect(listPendingForTask("t-partial")).toHaveLength(1);
  answerCursorAsk(registered.id, { outcome: "cancelled" });
});

test("cursor skip posts { skip: true }", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-skip",
    runId: "run-skip",
    toolCallId: "call-skip",
    delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ skip: true }),
  });
  expect(res.status).toBe(200);
  const body = await res.json() as { ok?: boolean; delivery?: string };
  expect(body.ok).toBe(true);
  expect(body.delivery).toBeUndefined();
  const reply = await registered.answer;
  expect(reply).toEqual({ outcome: "skipped" });
  expect(Object.keys(reply)).toEqual(["outcome"]);
  const { cursorAskRpcResult } = await import("./cursor-acp.ts");
  expect(JSON.stringify(cursorAskRpcResult(reply))).toBe('{"outcome":{"outcome":"skipped"}}');
});

function cursorBody(answers: unknown[]): string {
  return JSON.stringify({ answers });
}

test("an unknown option with text is refused 400 and the card stays open", async () => {
  const { __testing, registerCursorAskQuestions, answerCursorAsk, listPendingForTask } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-unknown", runId: "run-unknown", toolCallId: "call-unknown", delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  for (const answer of [{ selected: ["Gone"], custom: "note" }, { selected: [], selectedOptionIds: ["gone"], custom: "note" }]) {
    const res = await fetch(url(`/ask-questions/${registered.id}/answer`), { method: "POST", headers: authHeaders(), body: cursorBody([answer]) });
    expect(res.status).toBe(400);
  }
  expect(listPendingForTask("t-unknown")).toHaveLength(1);
  answerCursorAsk(registered.id, { outcome: "cancelled" });
});

test("a custom-only answer is a skipped reply whose reason is the answer", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-custom",
    runId: "run-custom",
    toolCallId: "call-custom",
    delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: cursorBody([{ selected: [], custom: "something else" }]),
  });
  expect(res.status).toBe(200);
  expect(await registered.answer).toEqual({
    outcome: "skipped",
    reason: 'Here are my answers: "Which?"="something else".',
  });
  expect(listPendingForTask("t-custom")).toHaveLength(0);
});

test("multiple-choice picks plus text are a skipped reply that lists both, with no Notes:", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-multi-custom",
    runId: "run-multi-custom",
    toolCallId: "call-multi-custom",
    delivery: "live",
    questions: [{
      id: "q1",
      prompt: "Which?",
      allowMultiple: true,
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: cursorBody([{ selected: ["Alpha", "Beta"], custom: "also typed" }]),
  });
  expect(res.status).toBe(200);
  expect(await registered.answer).toEqual({
    outcome: "skipped",
    reason: 'Here are my answers: "Which?"="Alpha, Beta, also typed".',
  });
});

test("an option plus a note is a skipped reply with `Option. Notes: note`, and the stored outcome is skipped", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-custom-and-option",
    runId: "run-custom-and-option",
    toolCallId: "call-custom-and-option",
    delivery: "live",
    questions: [{
      id: "q1",
      prompt: "Which?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  });
  const pending = registered.answer;
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: cursorBody([{ selected: ["Beta"], custom: "leftover typed text" }]),
  });
  expect(res.status).toBe(200);
  expect(await pending).toEqual({
    outcome: "skipped",
    reason: 'Here are my answers: "Which?"="Beta. Notes: leftover typed text".',
  });
  const row = db.query<{ outcome: string }, [string, string]>(
    `SELECT outcome FROM cursor_asks WHERE task_id = ? AND tool_call_id = ?`,
  ).get("t-custom-and-option", "call-custom-and-option");
  expect(row?.outcome).toBe("skipped");
});

test("one custom answer on a two-question card still names both questions and both answers", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-two",
    runId: "run-two",
    toolCallId: "call-two",
    delivery: "live",
    questions: [
      { id: "q1", prompt: "First?", options: [{ id: "a", label: "Alpha" }] },
      { id: "q2", prompt: "Second?", options: [{ id: "b", label: "Beta" }] },
    ],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: cursorBody([{ selected: ["Alpha"] }, { selected: [], custom: "my own" }]),
  });
  expect(res.status).toBe(200);
  expect(await registered.answer).toEqual({
    outcome: "skipped",
    reason: 'Here are my answers: "First?"="Alpha", "Second?"="my own".',
  });
});

test("blank text on a picked question is not a note: the reply is the plain answered one", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-blank", runId: "run-blank", toolCallId: "call-blank", delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST", headers: authHeaders(), body: cursorBody([{ selected: ["Alpha"], custom: "   " }]),
  });
  expect(res.status).toBe(200);
  expect(await registered.answer).toEqual({ outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] });
});

test("text over the reply cap is a 400 and the card stays up", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask, answerCursorAsk } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-long", runId: "run-long", toolCallId: "call-long", delivery: "live",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST", headers: authHeaders(), body: cursorBody([{ selected: ["Alpha"], custom: "x".repeat(4097) }]),
  });
  expect(res.status).toBe(400);
  expect((await res.json() as { error: string }).error).toContain("too long");
  expect(listPendingForTask("t-long")).toHaveLength(1);
  answerCursorAsk(registered.id, { outcome: "cancelled" });
});

test("restart follow-up submit sends the answer message without a live child", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  await seedCursorTask("t-restart", "run-restart");
  const registered = registerCursorAskQuestions({
    taskId: "t-restart",
    runId: "run-restart",
    toolCallId: "call-restart",
    title: "Pick one",
    delivery: "restart-followup",
    questions: [{
      id: "q1",
      prompt: "Which option?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Beta"] }] }),
  });
  const body = await res.json() as { ok?: boolean; reason?: string };
  expect(res.status).toBe(200);
  expect(body.ok).toBe(true);
  const rows = db.query<{ data: string }, [string]>(
    `SELECT data FROM run_events WHERE data LIKE ?`,
  ).all("%Here are my answers%");
  expect(rows.some((row) => row.data.includes("Which option?") && row.data.includes("Beta"))).toBe(true);
  const result = db.query<{ data: string }, [string, string]>(
    `SELECT data FROM run_events WHERE run_id = ? AND stream = ?`,
  ).get("run-restart", "tool_result");
  expect(JSON.parse(result?.data ?? "{}")).toMatchObject({
    toolUseId: "call-restart",
    isError: false,
  });
  expect(result?.data).toContain("Beta");
});

test("restart follow-up with an option and a note sends the option and the note", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  await seedCursorTask("t-restart-leftover", "run-restart-leftover");
  const registered = registerCursorAskQuestions({
    taskId: "t-restart-leftover",
    runId: "run-restart-leftover",
    toolCallId: "call-restart-leftover",
    title: "Pick one",
    delivery: "restart-followup",
    questions: [{
      id: "q1",
      prompt: "Which option?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Beta"], custom: "leftover typed text" }] }),
  });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { delivery?: string }).delivery).toBe("message");
  const answer = 'Here are my answers: "Which option?"="Beta. Notes: leftover typed text".';
  const rows = db.query<{ data: string }, [string]>(
    `SELECT data FROM run_events WHERE data LIKE ?`,
  ).all("%Here are my answers%");
  expect(rows.some((row) => row.data === answer)).toBe(true);
  const result = db.query<{ data: string }, [string, string]>(
    `SELECT data FROM run_events WHERE run_id = ? AND stream = ?`,
  ).get("run-restart-leftover", "tool_result");
  expect(JSON.parse(result?.data ?? "{}").content).toBe(answer);
});

test("restart follow-up with a custom answer and no pick sends that answer", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  await seedCursorTask("t-restart-custom", "run-restart-custom");
  const registered = registerCursorAskQuestions({
    taskId: "t-restart-custom", runId: "run-restart-custom", toolCallId: "call-restart-custom",
    delivery: "restart-followup",
    questions: [{ id: "q1", prompt: "Which option?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST", headers: authHeaders(), body: cursorBody([{ selected: [], custom: "neither" }]),
  });
  expect(res.status).toBe(200);
  const rows = db.query<{ data: string }, [string]>(`SELECT data FROM run_events WHERE data LIKE ?`).all("%Here are my answers%");
  expect(rows.some((row) => row.data === 'Here are my answers: "Which option?"="neither".')).toBe(true);
});

test("restart follow-up keeps the option id when two options share a label", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  await seedCursorTask("t-restart-dup", "run-restart-dup");
  const registered = registerCursorAskQuestions({
    taskId: "t-restart-dup",
    runId: "run-restart-dup",
    toolCallId: "call-restart-dup",
    title: "Pick one",
    delivery: "restart-followup",
    questions: [{
      id: "q1",
      prompt: "Which Alpha?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "a2", label: "Alpha" }],
    }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Alpha"], selectedOptionIds: ["a2"] }] }),
  });
  expect(res.status).toBe(200);
  const answer = 'Here are my answers: "Which Alpha?"="Alpha (a2)".';
  const rows = db.query<{ data: string }, [string]>(
    `SELECT data FROM run_events WHERE data LIKE ?`,
  ).all("%Here are my answers%");
  expect(rows.some((row) => row.data === answer)).toBe(true);
  const result = db.query<{ data: string }, [string, string]>(
    `SELECT data FROM run_events WHERE run_id = ? AND stream = ?`,
  ).get("run-restart-dup", "tool_result");
  expect(JSON.parse(result?.data ?? "{}").content).toBe(answer);
});

test("restart follow-up skip sends the print-mode skip sentence", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  await seedCursorTask("t-restart-skip", "run-restart-skip");
  const registered = registerCursorAskQuestions({
    taskId: "t-restart-skip",
    runId: "run-restart-skip",
    toolCallId: "call-restart-skip",
    delivery: "restart-followup",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ skip: true }),
  });
  const body = await res.json() as { ok?: boolean; reason?: string };
  expect(res.status).toBe(200);
  expect(body.ok).toBe(true);
  const rows = db.query<{ data: string }, []>(
    `SELECT data FROM run_events WHERE data LIKE '%Questions skipped by the user%'`,
  ).all();
  expect(rows.some((row) => row.data === "Questions skipped by the user, continue with the information you already have")).toBe(true);
  const result = db.query<{ data: string }, [string, string]>(
    `SELECT data FROM run_events WHERE run_id = ? AND stream = ?`,
  ).get("run-restart-skip", "tool_result");
  const parsed = JSON.parse(result?.data ?? "{}") as { toolUseId?: string; content?: string; isError?: boolean };
  expect(parsed.toolUseId).toBe("call-restart-skip");
  expect(parsed.isError).toBe(false);
  expect(parsed.content).toBe("Questions skipped by the user, continue with the information you already have");
});

test("duplicate labels submit the option id the card picked", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-dup",
    runId: "run-dup",
    toolCallId: "call-dup",
    delivery: "live",
    questions: [{
      id: "q1",
      prompt: "Which Alpha?",
      allowMultiple: false,
      options: [{ id: "a", label: "Alpha" }, { id: "a2", label: "Alpha" }],
    }],
  });
  const pending = registered.answer;
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Alpha"], selectedOptionIds: ["a2"] }] }),
  });
  expect(res.status).toBe(200);
  expect(await pending).toEqual({
    outcome: "answered",
    answers: [{ questionId: "q1", selectedOptionIds: ["a2"] }],
  });
});

test("a live skip whose child exits during the wait sends the follow-up before it writes skipped", async () => {
  const { __testing, registerCursorAskQuestions, retargetLiveCursorAsksForRun, listPendingForTask } = await import("./interactions.ts");
  const { db } = await import("./db.ts");
  __testing.reset();
  process.env.AGETOR_TEST_HOLD_CURSOR_ASK_MS = "500";
  try {
    await seedCursorTask("t-live-skip-exit", "run-live-skip-exit");
    const registered = registerCursorAskQuestions({
      taskId: "t-live-skip-exit",
      runId: "run-live-skip-exit",
      toolCallId: "call-live-skip-exit",
      delivery: "live",
      questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
    });
    const driver = registered.answer;
    const resPromise = fetch(url(`/ask-questions/${registered.id}/answer`), {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ skip: true }),
    });
    await new Promise((r) => setTimeout(r, 40));
    retargetLiveCursorAsksForRun("run-live-skip-exit");
    expect(await driver).toEqual({ outcome: "cancelled" });
    const res = await resPromise;
    const body = await res.json() as { ok?: boolean; delivery?: string; error?: string };
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.delivery).toBe("message");
    const rows = db.query<{ data: string }, [string, string]>(
      `SELECT e.data AS data FROM run_events e
       JOIN runs r ON r.id = e.run_id
       WHERE r.task_id = ? AND e.stream = 'user' AND e.data = ?`,
    ).all("t-live-skip-exit", "Questions skipped by the user, continue with the information you already have");
    expect(rows).toHaveLength(1);
    const result = db.query<{ data: string }, [string, string]>(
      `SELECT data FROM run_events WHERE run_id = ? AND stream = ?`,
    ).get("run-live-skip-exit", "tool_result");
    const parsed = JSON.parse(result?.data ?? "{}") as { toolUseId?: string; content?: string };
    expect(parsed.toolUseId).toBe("call-live-skip-exit");
    expect(parsed.content).toBe("Questions skipped by the user, continue with the information you already have");
    const outcome = db.query<{ outcome: string }, [string, string]>(
      `SELECT outcome FROM cursor_asks WHERE task_id = ? AND tool_call_id = ?`,
    ).get("t-live-skip-exit", "call-live-skip-exit");
    expect(outcome?.outcome).toBe("skipped");
    expect(listPendingForTask("t-live-skip-exit")).toHaveLength(0);
  } finally {
    delete process.env.AGETOR_TEST_HOLD_CURSOR_ASK_MS;
  }
});

test("a restart follow-up whose send is refused stays open", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask } = await import("./interactions.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-restart-miss",
    runId: "run-does-not-exist",
    toolCallId: "call-restart-miss",
    title: "Pick one",
    delivery: "restart-followup",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Alpha"] }] }),
  });
  expect(res.status).toBe(400);
  const body = await res.json() as { error?: string };
  expect(body.error).toBe("run not found");
  expect(listPendingForTask("t-restart-miss")).toHaveLength(1);
  const { listOpenCursorAsks } = await import("./db.ts");
  expect(listOpenCursorAsks().some((row) => row.toolCallId === "call-restart-miss")).toBe(true);
});

test("a restart follow-up with a note whose send is refused stays open and writes nothing", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask } = await import("./interactions.ts");
  const { db, listOpenCursorAsks } = await import("./db.ts");
  __testing.reset();
  const registered = registerCursorAskQuestions({
    taskId: "t-restart-miss-note",
    runId: "run-does-not-exist-note",
    toolCallId: "call-restart-miss-note",
    delivery: "restart-followup",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST", headers: authHeaders(), body: cursorBody([{ selected: ["Alpha"], custom: "a note" }]),
  });
  expect(res.status).toBe(400);
  expect(listPendingForTask("t-restart-miss-note")).toHaveLength(1);
  expect(listOpenCursorAsks().some((row) => row.toolCallId === "call-restart-miss-note")).toBe(true);
  const row = db.query<{ outcome: string | null }, [string]>(
    `SELECT outcome FROM cursor_asks WHERE tool_call_id = ?`,
  ).get("call-restart-miss-note");
  expect(row?.outcome ?? null).toBeNull();
});

test("a restart follow-up on a task that moved to another agent is not answered there, and a skip closes it silently", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask } = await import("./interactions.ts");
  const { runs, tasks, listOpenCursorAsks } = await import("./db.ts");
  __testing.reset();
  await seedCursorTask("t-moved", "run-moved");
  tasks.update("t-moved", { agent: "opencode" });
  const registered = registerCursorAskQuestions({
    taskId: "t-moved",
    runId: "run-moved",
    toolCallId: "call-moved",
    delivery: "restart-followup",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const answer = (body: unknown) => fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  const isOpen = () => listOpenCursorAsks().some((row) => row.toolCallId === "call-moved");

  const refused = await answer({ answers: [{ selected: ["Alpha"] }] });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { error: string }).error).toContain("Switch it back to Cursor");
  expect(listPendingForTask("t-moved")).toHaveLength(1);
  expect(isOpen()).toBe(true);

  const skipped = await answer({ skip: true });
  expect(await skipped.json()).toEqual({ ok: true });
  expect(listPendingForTask("t-moved")).toHaveLength(0);
  expect(isOpen()).toBe(false);
  expect(runs.listForTask("t-moved").map((r) => r.id)).toEqual(["run-moved"]);
  expect(runs.eventsForTask("t-moved").map((e) => e.stream)).toEqual(["tool_result"]);
});

// The switch lands after each read of the task that a Skip makes, in turn.
test("a skip closes the card whenever the task leaves Cursor during it", async () => {
  const { __testing, registerCursorAskQuestions, listPendingForTask } = await import("./interactions.ts");
  const { queuedInputs, tasks } = await import("./db.ts");
  __testing.reset();
  const realGet = tasks.get;
  let silent = 0;
  for (let nth = 1; nth <= 12; nth += 1) {
    const id = `t-skip-race-${nth}`;
    await seedCursorTask(id, `run-skip-race-${nth}`);
    const registered = registerCursorAskQuestions({
      taskId: id,
      runId: `run-skip-race-${nth}`,
      toolCallId: `call-skip-race-${nth}`,
      delivery: "restart-followup",
      questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
    });
    let reads = 0;
    tasks.get = ((taskId: string) => {
      const task = realGet.call(tasks, taskId);
      if (taskId === id && (reads += 1) === nth) tasks.update(id, { agent: "opencode" });
      return task;
    }) as typeof tasks.get;
    try {
      const res = await fetch(url(`/ask-questions/${registered.id}/answer`), {
        method: "POST", headers: authHeaders(), body: JSON.stringify({ skip: true }),
      });
      const body = (await res.json()) as { ok?: boolean; delivery?: string };
      expect({ nth, status: res.status, ok: body.ok }).toEqual({ nth, status: 200, ok: true });
      expect(listPendingForTask(id)).toHaveLength(0);
      if (body.delivery === undefined) {
        silent += 1;
        expect(queuedInputs.list(id)).toHaveLength(0);
      }
    } finally {
      tasks.get = realGet;
    }
  }
  expect(silent).toBeGreaterThan(1);
});

test("a second submit while the restart follow-up is in flight is 409", async () => {
  const { __testing, registerCursorAskQuestions } = await import("./interactions.ts");
  __testing.reset();
  process.env.AGETOR_TEST_HOLD_CURSOR_ASK_MS = "200";
  await seedCursorTask("t-inflight", "run-inflight");
  const registered = registerCursorAskQuestions({
    taskId: "t-inflight",
    runId: "run-inflight",
    toolCallId: "call-inflight",
    delivery: "restart-followup",
    questions: [{ id: "q1", prompt: "Which?", options: [{ id: "a", label: "Alpha" }] }],
  });
  const post = () => fetch(url(`/ask-questions/${registered.id}/answer`), {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ answers: [{ selected: ["Alpha"] }] }),
  });
  const [first, second] = await Promise.all([post(), post()]);
  delete process.env.AGETOR_TEST_HOLD_CURSOR_ASK_MS;
  const statuses = [first.status, second.status].sort();
  expect(statuses).toEqual([200, 409]);
});

// A `running` row left here is read by the files after this one (boot reconcile, the daemon's idle check).
afterAll(() => dropNewTasks?.());
