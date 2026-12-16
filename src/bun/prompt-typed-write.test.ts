import { test, expect, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir } from "./test-data-dir.ts";

// Top-level so db.ts captures our throwaway dir on first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-prompt-typed-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

// `tasks.prompt_typed` (migration 104) is written in the same statement as the prompt: by `insert` for a new task and by
// `update`'s `keepPromptTyped` for an edit, so no other write can land between the check and the change.
test("insert records a typed prompt in the same row write, only for exactly that text", async () => {
  const { tasks } = await import("./db.ts");
  const { makeTask } = await import("./db-rpc-test-util.ts");
  tasks.insert(makeTask({ id: "typed-insert", prompt: "hello" }), { typedPrompt: "hello" });
  expect(tasks.promptTyped("typed-insert", "hello")).toBe(true);
  tasks.insert(makeTask({ id: "typed-insert-other", prompt: "hello" }), { typedPrompt: "something else" });
  expect(tasks.promptTyped("typed-insert-other", "hello")).toBe(false);
  tasks.insert(makeTask({ id: "typed-insert-none", prompt: "hello" }));
  expect(tasks.promptTyped("typed-insert-none", "hello")).toBe(false);
});

test("update keeps the flag the row holds when asked, never sets one it lacks, and clears it otherwise", async () => {
  const { tasks } = await import("./db.ts");
  const { makeTask } = await import("./db-rpc-test-util.ts");
  tasks.insert(makeTask({ id: "typed-update", prompt: "one" }), { typedPrompt: "one" });
  tasks.update("typed-update", { prompt: "two" }, { keepPromptTyped: true });
  expect(tasks.promptTyped("typed-update", "two")).toBe(true);
  tasks.update("typed-update", { title: "renamed" });
  expect(tasks.promptTyped("typed-update", "two")).toBe(true);
  tasks.update("typed-update", { prompt: "three" });
  expect(tasks.promptTyped("typed-update", "three")).toBe(false);
  tasks.update("typed-update", { prompt: "four" }, { keepPromptTyped: true });
  expect(tasks.promptTyped("typed-update", "four")).toBe(false);
});
