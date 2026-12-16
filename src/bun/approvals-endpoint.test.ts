// POSIX-only test suite (a real Bun.serve on a local port).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import. Set both the
// data dir and an isolated API port BEFORE any sibling test in the same
// process imports server.ts / db.ts.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-approvals-endpoint-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "4411";

let server: { stop: () => void } | null = null;
let token: string;
const url = (p: string) => `http://127.0.0.1:4411${p}`;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  await import("./db.ts");
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  token = API_TOKEN;
});

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  server?.stop?.();
});

/* ── /ask-questions: the fake Claude driver's cards (an agent host's are pinned in claude-sdk-driver.test.ts) ──────── */

async function seedFakeClaudeAsk(args: {
  taskId: string;
  questions: { question: string; multiSelect?: boolean; options: { label: string }[] }[];
}): Promise<{ id: string }> {
  const cwd = mkdtempSync(path.join(tmpdir(), `agetor-askq-${args.taskId}-`));
  const { tasks } = await import("./db.ts");
  tasks.insert({
    id: args.taskId, title: args.taskId, prompt: "", column: "running",
    agent: "claude-code", workdir: cwd, isolation: "none", taskType: "task",
    branch: null, branchSource: "created", worktreePath: null, baseRef: null, prUrl: null, mode: null,
    model: "opus-4.7", effort: null, speed: "off", maxMode: false, opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null, runId: "run-askq",
    createdAt: Date.now(), updatedAt: Date.now(), hasOpenableRun: false,
    pendingInteractionCount: 0, openTerminalCount: 0, archivedAt: null,
  });
  const { registerAskQuestions } = await import("./interactions.ts");
  const req = registerAskQuestions({
    taskId: args.taskId, runId: "run-askq", questions: args.questions, fingerprint: `fp-${args.taskId}`,
  });
  return { id: req.id };
}

const answerPost = (id: string, body: unknown) => fetch(url(`/ask-questions/${id}/answer`), {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(body),
});

test.skipIf(AGETOR_WINDOWS_SKIP)("POST /ask-questions — a fake-Claude card answered with no answers is a 400 and the card stays", async () => {
  const { __testing, listPendingForTask } = await import("./interactions.ts");
  __testing.reset();
  const { id } = await seedFakeClaudeAsk({
    taskId: "t-askq-empty",
    questions: [{ question: "Pick", multiSelect: false, options: [{ label: "Red" }, { label: "Green" }] }],
  });
  const res = await answerPost(id, { answers: [] });
  expect(res.status).toBe(400);
  expect((await res.json()).error).toBe("answers required");
  const blank = await answerPost(id, { answers: [{ selected: [] }] });
  expect(blank.status).toBe(400);
  expect(listPendingForTask("t-askq-empty")).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("POST /ask-questions — a fake-Claude card no fake turn holds answers ok:false and the card stays", async () => {
  const { __testing, listPendingForTask } = await import("./interactions.ts");
  __testing.reset();
  const { id } = await seedFakeClaudeAsk({
    taskId: "t-askq-nowhere",
    questions: [{ question: "Pick", multiSelect: false, options: [{ label: "Red" }, { label: "Green" }] }],
  });
  const res = await answerPost(id, { answers: [{ selected: ["Green"] }] });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: false });
  expect(listPendingForTask("t-askq-nowhere")).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("POST /ask-questions — unknown id returns ok:false (no hook-sourced cards exist)", async () => {
  // There is no PreToolUse hook any more, so the only ask cards are
  // the fake driver's and a host's. An id that matches no pending card has nothing
  // to answer — the route reports ok:false rather than blocking on a promise.
  const { __testing } = await import("./interactions.ts");
  __testing.reset();
  const res = await fetch(url(`/ask-questions/does-not-exist/answer`), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ answers: [{ selected: ["B"] }] }),
  });
  expect(res.status).toBe(200);
  expect((await res.json()).ok).toBe(false);
});
