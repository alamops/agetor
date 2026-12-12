// `/ask-questions/:id/answer` for an Antigravity elicitation card
// (docs/architecture/harness-antigravity.md): answering releases the driver's
// awaiter with `accept` and the option values, a skip with `cancel`, and the
// CLI token answers like the app. The card is registered directly; no agent
// runs.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-server-agy-ask-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const PRIOR_API_PORT = process.env.AGETOR_API_PORT;
process.env.AGETOR_API_PORT = "5231";

let server: { stop: (close?: boolean) => void } | null = null;
let master = "";
let cli = "";

beforeAll(async () => {
  await import("./db.ts");
  const { startApiServer } = await import("./server.ts");
  const { API_TOKEN, CLI_TOKEN } = await import("./api-config.ts");
  server = startApiServer() as unknown as { stop: (close?: boolean) => void };
  master = API_TOKEN;
  cli = CLI_TOKEN;
});

afterAll(async () => {
  server?.stop(true);
  const { __testing } = await import("./interactions.ts");
  __testing.reset();
  if (PRIOR_API_PORT === undefined) delete process.env.AGETOR_API_PORT;
  else process.env.AGETOR_API_PORT = PRIOR_API_PORT;
  rmTestDataDir(DATA_DIR);
});

beforeEach(async () => {
  const { __testing } = await import("./interactions.ts");
  __testing.reset();
});

function post(id: string, body: unknown, token = master): Promise<Response> {
  return fetch(`http://127.0.0.1:5231/ask-questions/${id}/answer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The shapes of agy 1.5.22's two-question form: a multi-select and a single
 *  choice, each with its `<q>_other` property. */
async function card(taskId: string) {
  const { registerAntigravityAskQuestions } = await import("./interactions.ts");
  const options = [{ value: "1", label: "Red" }, { value: "2", label: "Blue" }];
  return registerAntigravityAskQuestions({
    taskId,
    runId: `run-${taskId}`,
    elicitation: {
      requestId: `req-${taskId}`,
      message: "The agent has 2 questions.",
      fields: [
        { key: "q1", question: "Which colors?", multiple: true, custom: true, options, otherKey: "q1_other", type: "array" },
        { key: "q2", question: "Which one?", multiple: false, custom: true, options, otherKey: "q2_other", type: "string" },
      ],
    },
  });
}

const ANSWERS = [
  { selected: ["Red"], selectedOptionIds: ["1"] },
  { selected: ["Blue"], selectedOptionIds: ["2"] },
];

async function pendingCount(taskId: string): Promise<number> {
  const { listPendingForTask } = await import("./interactions.ts");
  return listPendingForTask(taskId).length;
}

test("answers resolve accept with the option values and clear the card", async () => {
  const a = await card("t-agy-accept");
  const res = await post(a.id, { answers: ANSWERS });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(await a.answer).toEqual({ action: "accept", content: { q1: ["1"], q2: "2" } });
  expect(await pendingCount("t-agy-accept")).toBe(0);
});

test("typed text is sent under the field's other key", async () => {
  const a = await card("t-agy-other");
  const res = await post(a.id, { answers: [ANSWERS[0], { selected: [], custom: "teal" }] });
  expect(res.status).toBe(200);
  expect(await a.answer).toEqual({ action: "accept", content: { q1: ["1"], q2_other: "teal" } });
});

test("a single choice with a pick and a note is `<q>_other: Option. Notes: note` with no `<q>`; a multiple choice keeps its picks", async () => {
  const a = await card("t-agy-note");
  const res = await post(a.id, {
    answers: [{ selected: ["Red"], selectedOptionIds: ["1"], custom: "dark" }, { selected: ["Blue"], selectedOptionIds: ["2"], custom: "  use it  " }],
  });
  expect(res.status).toBe(200);
  expect(await a.answer).toEqual({
    action: "accept",
    content: { q1: ["1"], q1_other: "dark", q2_other: "Blue. Notes: use it" },
  });
});

test("skip resolves cancel", async () => {
  const a = await card("t-agy-skip");
  const res = await post(a.id, { skip: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
  expect(await a.answer).toEqual({ action: "cancel" });
  expect(await pendingCount("t-agy-skip")).toBe(0);
});

test("the CLI token answers the card", async () => {
  const a = await card("t-agy-cli");
  const res = await post(a.id, { answers: ANSWERS }, cli);
  expect(res.status).toBe(200);
  expect((await a.answer).action).toBe("accept");
});

test("an unusable answer body is 400 and the card stays up", async () => {
  const a = await card("t-agy-bad");
  for (const body of [{}, { answers: [ANSWERS[0]] }, { answers: "Red" }]) {
    const res = await post(a.id, body);
    expect(res.status).toBe(400);
    expect(typeof (await res.json()).error).toBe("string");
  }
  expect(await pendingCount("t-agy-bad")).toBe(1);
});

test("a reason is refused: an elicitation reply carries no words", async () => {
  const a = await card("t-agy-reason");
  for (const body of [{ skip: true, message: "not now" }, { answers: ANSWERS, message: "note" }]) {
    const res = await post(a.id, body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("this question takes no reason");
  }
  expect(await pendingCount("t-agy-reason")).toBe(1);
});

test("a settled card answers ok:false, and an unknown id leaves other cards alone", async () => {
  const a = await card("t-agy-gone");
  const unknown = await post("does-not-exist", { answers: ANSWERS });
  expect(unknown.status).toBe(200);
  expect(await unknown.json()).toEqual({ ok: false });
  expect(await pendingCount("t-agy-gone")).toBe(1);
  expect((await post(a.id, { answers: ANSWERS })).status).toBe(200);
  const again = await post(a.id, { answers: ANSWERS });
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ ok: false });
});
