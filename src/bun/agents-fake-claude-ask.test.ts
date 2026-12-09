// POSIX-only test suite (a /bin/echo stub): skipped on win32.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

/* ────────────────────────────────────────────────────────────────────────── *
 * T7 — docs/plans/claude-answer-notes.md. The fake claude driver's
 * `__agetor_fake_claude_ask__` marker registers a REAL `scraper` question card and
 * holds the turn until the answer route's `driveAskAnswers` hands it the plan,
 * which the turn then reports as `ask steps: <JSON>`. Inert without
 * AGETOR_CLAUDE_DRIVER=fake.
 * ────────────────────────────────────────────────────────────────────────── */

const testDataDir = mkdtempSync(path.join(tmpdir(), "agetor-fake-claude-ask-"));
process.env.AGETOR_DATA_DIR = testDataDir;
// `bun test` runs every file in one process: both restored in afterAll.
const savedDriver = process.env.AGETOR_CLAUDE_DRIVER;
const savedClaudeBin = process.env.AGETOR_CLAUDE_BIN;
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";

const { spawnAgent, FAKE_CLAUDE_ASK_PROMPT_MARKER } = await import("./agents.ts");
const { driveAskAnswers } = await import("./claude-tmux.ts");
const { planAskAnswers, formatAnswersMessage } = await import("./claude-questions.ts");
const { activeAskQuestionsForTask, resolveScrapedAskQuestions } = await import("./interactions.ts");
const { tasks, runs } = await import("./db.ts");
const { makeTask } = await import("../cli/test-fixtures.ts");

if (!AGETOR_WINDOWS_SKIP) afterAll(() => {
  if (savedDriver === undefined) delete process.env.AGETOR_CLAUDE_DRIVER;
  else process.env.AGETOR_CLAUDE_DRIVER = savedDriver;
  if (savedClaudeBin === undefined) delete process.env.AGETOR_CLAUDE_BIN;
  else process.env.AGETOR_CLAUDE_BIN = savedClaudeBin;
  rmTestDataDir(testDataDir);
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
  return { taskId, agent, chunks, cleanup: () => { try { tasks.delete(taskId); } catch { /* gone */ } } };
}

const stepsOf = (chunks: Array<{ stream: string; data: string }>): unknown => {
  const line = chunks.find((c) => c.stream === "assistant" && c.data.startsWith("ask steps: "));
  return line ? JSON.parse(line.data.slice("ask steps: ".length)) : null;
};

describe.skipIf(AGETOR_WINDOWS_SKIP)("fake Claude question card", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the plain marker registers one ordinary scraper card; a pick + note is driven and reported as steps", async () => {
    const t = await start(FAKE_CLAUDE_ASK_PROMPT_MARKER);
    try {
      const [card] = activeAskQuestionsForTask(t.taskId);
      expect(card!.source).toBe("scraper");
      expect(card!.questions).toHaveLength(1);
      expect(card!.questions[0]!.hasTypeRow).toBe(true);
      const specs = card!.questions.map((q) => ({ question: q.question, multiSelect: !!q.multiSelect, options: q.options.map((o) => o.label), hasTypeRow: q.hasTypeRow }));
      const plan = planAskAnswers(specs, [{ selected: ["Green"], custom: "darker please" }]);
      expect(plan.mode).toBe("drive");
      if (plan.mode !== "drive") return;
      expect(await driveAskAnswers(t.taskId, plan)).toBe(true);
      expect(await t.agent.done).toBe(0);
      expect(stepsOf(t.chunks)).toEqual(["Down", "Down", "Down", { type: "text", text: "Green. Notes: darker please" }, "Enter"]);
      resolveScrapedAskQuestions(card!.id);
    } finally {
      t.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)(":preview is the preview layout (no Type row) and a note becomes a note step", async () => {
    const t = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:preview`);
    try {
      const [card] = activeAskQuestionsForTask(t.taskId);
      const q = card!.questions[0]!;
      expect(q.hasTypeRow).toBe(false);
      expect(q.options.every((o) => (o.preview ?? "").length > 0)).toBe(true);
      const specs = [{ question: q.question, multiSelect: false, options: q.options.map((o) => o.label), hasTypeRow: false }];
      const plan = planAskAnswers(specs, [{ selected: ["Topbar"], custom: "keep it narrow" }]);
      if (plan.mode !== "drive") throw new Error("expected a drive plan");
      expect(await driveAskAnswers(t.taskId, plan)).toBe(true);
      await t.agent.done;
      expect(stepsOf(t.chunks)).toEqual([{ type: "notes-settle" }, "Down", { type: "note", text: "keep it narrow", index: 1 }, "Enter"]);
      resolveScrapedAskQuestions(card!.id);
    } finally {
      t.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)(":two registers a preview question then an ordinary one, and :multi a multiple choice", async () => {
    const two = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:two`);
    try {
      const [card] = activeAskQuestionsForTask(two.taskId);
      expect(card!.questions.map((q) => q.hasTypeRow)).toEqual([false, true]);
      two.agent.kill();
    } finally {
      two.cleanup();
    }
    const multi = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:multi`);
    try {
      expect(activeAskQuestionsForTask(multi.taskId)[0]!.questions[0]!.multiSelect).toBe(true);
      multi.agent.kill();
    } finally {
      multi.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)(":fail answers notes-abort once, keeps the turn open, and registers the same questions again", async () => {
    const t = await start(`${FAKE_CLAUDE_ASK_PROMPT_MARKER}:preview:fail`);
    try {
      const [first] = activeAskQuestionsForTask(t.taskId);
      const q = first!.questions[0]!;
      const specs = [{ question: q.question, multiSelect: false, options: q.options.map((o) => o.label), hasTypeRow: false }];
      const answers = [{ selected: ["Sidebar"], custom: "a note" }];
      const plan = planAskAnswers(specs, answers);
      if (plan.mode !== "drive") throw new Error("expected a drive plan");
      expect(await driveAskAnswers(t.taskId, plan)).toBe("notes-abort");
      expect(stepsOf(t.chunks)).toBeNull(); // nothing was "typed"
      // The route resolves the failed card; the fake then shows the same questions again.
      resolveScrapedAskQuestions(first!.id);
      const deadline = Date.now() + 3_000;
      while (activeAskQuestionsForTask(t.taskId).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      const [again] = activeAskQuestionsForTask(t.taskId);
      expect(again!.id).not.toBe(first!.id);
      expect(again!.questions).toEqual(first!.questions);
      // The message the route would save keeps the option and the note.
      expect(formatAnswersMessage(specs, answers)).toContain("Sidebar. Notes: a note");
      expect(await driveAskAnswers(t.taskId, plan)).toBe(true); // second drive succeeds
      await t.agent.done;
      expect(stepsOf(t.chunks)).toEqual([{ type: "notes-settle" }, "Down", "Up", { type: "note", text: "a note", index: 0 }, "Enter"]);
      resolveScrapedAskQuestions(again!.id);
    } finally {
      t.cleanup();
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a task without a fake card is not intercepted: driveAskAnswers goes to tmux and finds no session", async () => {
    expect(await driveAskAnswers(`no-such-${randomUUID()}`, { steps: ["Enter"], confirmsReview: false })).toBe(false);
  });
});
