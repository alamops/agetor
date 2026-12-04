// Home chats (migration 100, docs/architecture/home-page.md): a task marked
// `homeChat` at create time runs without a worktree in `<dataDir>/home-agent`
// when it names no folder, and no generic update can set or clear the mark.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// db.ts opens on first import: the data dir must be set at the top level,
// before any test imports it (CLAUDE.md, "Persistence"). `bun test` runs
// every file in one process, so an earlier file may have opened the singleton
// on its own dir: the assertions read the effective `dataDir`, not this one.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-home-chat-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

afterAll(async () => {
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  rmTestDataDir(DATA_DIR);
});

test("a Home chat with no folder runs in <dataDir>/home-agent, never in a worktree", async () => {
  const { createTask } = await import("./orchestrator.ts");
  const { dataDir } = await import("./db.ts");
  const result = await createTask({
    title: "Plan the release",
    prompt: "Plan the release",
    agent: "claude-code",
    isolation: "worktree",
    homeChat: true,
  });
  if ("error" in result) throw new Error(result.error);
  expect(result.task.homeChat).toBe(true);
  expect(result.task.isolation).toBe("none");
  expect(result.task.workdir).toBe(path.join(dataDir, "home-agent"));
  expect(existsSync(path.join(dataDir, "home-agent"))).toBe(true);
});

test("a Home chat keeps a folder it names", async () => {
  const { createTask } = await import("./orchestrator.ts");
  const folder = mkdtempSync(path.join(tmpdir(), "agetor-home-chat-dir-"));
  const result = await createTask({ title: "t", prompt: "p", agent: "claude-code", workdir: folder, homeChat: true });
  if ("error" in result) throw new Error(result.error);
  expect(result.task.workdir).toBe(folder);
  expect(result.task.isolation).toBe("none");
});

test("an ordinary task is not a chat, and a generic update can't make it one or unmake a chat", async () => {
  const { createTask } = await import("./orchestrator.ts");
  const { tasks } = await import("./db.ts");
  const folder = mkdtempSync(path.join(tmpdir(), "agetor-home-chat-plain-"));
  const plain = await createTask({ title: "t", prompt: "p", agent: "claude-code", workdir: folder, isolation: "none" });
  if ("error" in plain) throw new Error(plain.error);
  expect(plain.task.homeChat).toBe(false);
  tasks.update(plain.task.id, { homeChat: true, title: "renamed" });
  const after = tasks.get(plain.task.id);
  expect(after?.title).toBe("renamed");
  expect(after?.homeChat).toBe(false);

  const chat = await createTask({ title: "c", prompt: "p", agent: "claude-code", homeChat: true });
  if ("error" in chat) throw new Error(chat.error);
  tasks.update(chat.task.id, { homeChat: false });
  expect(tasks.get(chat.task.id)?.homeChat).toBe(true);
});
