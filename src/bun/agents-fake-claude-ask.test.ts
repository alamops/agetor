// POSIX-only test suite (a /bin/echo stub): skipped on win32.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * T7 — docs/plans/claude-answer-notes.md. The fake claude driver's
 * `__agetor_fake_claude_ask__` marker registers a REAL `claude-fake` question card and
 * holds the turn until the answer route hands it the answer an agent host would be sent
 * (`questionAnswer`), which the turn then reports as `ask answer: <JSON>`. Inert without
 * AGETOR_CLAUDE_DRIVER=fake.
 * ────────────────────────────────────────────────────────────────────────── */

// `bun test` runs every file in one process: all three are restored in afterAll.
const ENV_KEYS = ["AGETOR_DATA_DIR", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN"] as const;
const savedEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
// Set here, not in beforeAll: db.ts opens on the imports below.
const testDataDir = mkdtempSync(path.join(tmpdir(), "agetor-fake-claude-ask-"));
process.env.AGETOR_DATA_DIR = testDataDir;

const { spawnAgent, FAKE_CLAUDE_ASK_PROMPT_MARKER, answerFakeClaudeAsk } = await import("./agents.ts");
const { questionAnswer } = await import("./claude-cards.ts");
const { activeAskQuestionsForTask, resolveAskQuestions } = await import("./interactions.ts");
const { tasks, runs } = await import("./db.ts");
const { makeTask } = await import("../cli/test-fixtures.ts");

if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
  process.env.AGETOR_CLAUDE_DRIVER = "fake";
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
});

// The restore is not guarded: AGETOR_DATA_DIR is set on every platform, and restoring a value that
// never changed is a no-op.
afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (!AGETOR_WINDOWS_SKIP) rmTestDataDir(testDataDir);
});

const HARNESS = { id: "claude-code", kind: "claude-code", label: "Claude Code", isBuiltin: true, home: null, bin: null, env: {}, enabled: true } as never;

async function start(marker: string) {
  const taskId = randomUUID();
  const runId = randomUUID();
  tasks.insert(makeTask({ id: taskId, runId: null, column: "running" }));
  runs.insert({
    id: runId, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null,
    fxSessionId: null, antigravitySessionId: null,
  } as never);
  tasks.update(taskId, { runId });
  const chunks: Array<{ stream: string; data: string }> = [];
  const agent = await spawnAgent({
    taskId, runId, harness: HARNESS, prompt: `${marker} hello`, cwd: tmpdir(),
    onChunk: (stream, data) => { chunks.push({ stream, data }); },
    opts: { mode: null, model: "sonnet", effort: "high" },
  });
  const deadline = Date.now() + 5_000;
  while (activeAskQuestionsForTask(taskId).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const cleanup = (): void => {
    agent.kill();
    for (const card of activeAskQuestionsForTask(taskId)) resolveAskQuestions(card.id);
    try { tasks.delete(taskId); } catch { /* gone */ }
  };
  return { taskId, agent, chunks, cleanup };
}

const answerOf = (chunks: Array<{ stream: string; data: string }>): unknown => {
  const line = chunks.find((c) => c.stream === "assistant" && c.data.startsWith("ask answer: "));
  return line ? JSON.parse(line.data.slice("ask answer: ".length)) : null;
};

/** What the route does with a body: the host's answer for these picks and notes, handed to the turn holding the card. */
function answer(cardId: string, questions: string[], answers: Array<{ selected: string[]; custom?: string }>): boolean {
  const made = questionAnswer(questions, { answers });
  if (!made.ok) throw new Error(made.error);
  return answerFakeClaudeAsk(cardId, made.answer);
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("fake Claude question card", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the plain marker registers one ordinary claude-fake card; a pick + note is answered as the host's answer and the turn reports it", async () => {
    const t = await start(FAKE_CLAUDE_ASK_PROMPT_MARKER);
    try {
      const [card] = activeAskQuestionsForTask(t.taskId);
      expect(card!.source).toBe("claude-fake");
      expect(card!.questions).toHaveLength(1);
      expect(card!.questions[0]!.question).toBe("Which color?");
      expect(answer(card!.id, card!.questions.map((q) => q.question), [{ selected: ["Green"], custom: "darker please" }])).toBe(true);
      expect(await t.agent.done).toBe(0);
      expect(answerOf(t.chunks)).toEqual({
        answers: { "Which color?": "Green" },
        annotations: { "Which color?": { notes: "darker please" } },
      });
      expect(activeAskQuestionsForTask(t.taskId)).toHaveLength(0);
    } finally {
      t.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)(":preview is the preview layout and a pick without a note carries no annotation", async () => {
    const t = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:preview`);
    try {
      const [card] = activeAskQuestionsForTask(t.taskId);
      const q = card!.questions[0]!;
      expect(q.options.every((o) => (o.preview ?? "").length > 0)).toBe(true);
      expect(answer(card!.id, [q.question], [{ selected: ["Topbar"] }])).toBe(true);
      await t.agent.done;
      expect(answerOf(t.chunks)).toEqual({ answers: { [q.question]: "Topbar" } });
    } finally {
      t.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)(":two registers a preview question then an ordinary one, and :multi a multiple choice", async () => {
    const two = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:two`);
    try {
      const [card] = activeAskQuestionsForTask(two.taskId);
      expect(card!.questions.map((q) => q.options.some((o) => o.preview !== undefined))).toEqual([true, false]);
    } finally {
      two.cleanup();
    }
    const multi = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:multi`);
    try {
      const [card] = activeAskQuestionsForTask(multi.taskId);
      expect(card!.questions[0]!.multiSelect).toBe(true);
      expect(answer(card!.id, [card!.questions[0]!.question], [{ selected: ["Ham", "Cheese"] }])).toBe(true);
      await multi.agent.done;
      expect(answerOf(multi.chunks)).toEqual({ answers: { "Which toppings?": "Ham, Cheese" } });
    } finally {
      multi.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("killing the turn withdraws its card, and an answer for a card no turn holds is refused", async () => {
    const t = await start(FAKE_CLAUDE_ASK_PROMPT_MARKER);
    try {
      const [card] = activeAskQuestionsForTask(t.taskId);
      t.agent.kill();
      await t.agent.done.catch(() => undefined);
      expect(activeAskQuestionsForTask(t.taskId)).toHaveLength(0);
      expect(answer(card!.id, card!.questions.map((q) => q.question), [{ selected: ["Red"] }])).toBe(false);
      expect(answerOf(t.chunks)).toBeNull();
    } finally {
      t.cleanup();
    }
  });
});
