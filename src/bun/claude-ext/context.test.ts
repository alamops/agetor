/** context.ts (docs/plans/claude-mcp-plugins-parity.md §3.5, §3.10): who is asked and what is offered, for each kind of scope. */
import { describe, expect, test } from "bun:test";
import type { ExtStackView } from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { rejectionOf } from "../rejection-test-util.ts";
import { makeContext } from "./context.ts";
import { ExtError, type ExtSession } from "./types.ts";

const work = { id: "claude-work", kind: "claude-code", label: "Work" } as Harness;
const spare = { id: "claude-spare", kind: "claude-code", label: "Spare" } as Harness;
const codex = { id: "codex", kind: "codex", label: "Codex" } as Harness;
const STACK: ExtStackView = { writeAccount: work.id, members: [work.id, spare.id], mirrorsSettings: false };

type LiveRow = { taskId: string; harnessId?: string; turnOpen?: boolean; talked?: boolean };

function world() {
  const w = {
    tasks: new Map<string, Partial<Task>>(),
    live: [] as LiveRow[],
    trusted: true as boolean | Error,
    missing: new Set<string>(),
    stack: async (id: string): Promise<ExtStackView | null> => (id === spare.id ? STACK : null),
    task(t: Partial<Task> = {}): { task: string } {
      w.tasks.set("t1", { id: "t1", agent: work.id, isolation: "worktree", workdir: "/src/app", worktreePath: "/wt/t1", ...t });
      return { task: "t1" };
    },
  };
  const rowOf = (s: ExtSession): LiveRow | undefined => w.live.find((l) => l.taskId === s.taskId);
  const context = makeContext({
    sessions: {
      live: () => w.live.map((l) => ({ kind: "live", taskId: l.taskId, harnessId: l.harnessId ?? work.id, cwd: "/wt/t1" }) as ExtSession),
      turnOpen: (s) => rowOf(s)?.turnOpen ?? false,
      hasConversation: (s) => rowOf(s)?.talked ?? false,
    },
    getTask: async (id) => w.tasks.get(id) as Task | undefined,
    getHarness: async (id) => [work, spare, codex].find((h) => h.id === id),
    isTrusted: async () => {
      if (w.trusted instanceof Error) throw w.trusted;
      return w.trusted;
    },
    stackView: (id) => w.stack(id),
    claudeVersion: (h) => (h.id === work.id ? "2.1.350" : null),
    email: (h) => `${h.id}@example.invalid`,
    folderExists: async (folder) => !w.missing.has(folder),
  });
  return Object.assign(w, { context });
}

const ONLY_USER = ["user"];
const ALL = ["user", "local", "project"];

describe("an account", () => {
  test("fills every field, offers only the account's own scope, and says nothing about a session", async () => {
    const w = world();
    w.live.push({ taskId: "t1", turnOpen: true, talked: true });
    expect(await w.context({ harness: spare.id })).toEqual({
      harnessId: spare.id,
      harnessLabel: "Spare",
      email: "claude-spare@example.invalid",
      taskId: null,
      answeredBy: "files",
      project: "account",
      scopes: ["user"],
      turnOpen: false,
      hasConversation: false,
      claudeVersion: null,
      stack: STACK,
    });
  });
});

describe("a task", () => {
  test("started, trusted and with one repository: its repository is offered too", async () => {
    const w = world();
    expect(await w.context(w.task())).toEqual({
      harnessId: work.id,
      harnessLabel: "Work",
      email: "claude-work@example.invalid",
      taskId: "t1",
      answeredBy: "files",
      project: "listed",
      scopes: ["user", "local", "project"],
      turnOpen: false,
      hasConversation: false,
      claudeVersion: "2.1.350",
      stack: null,
    });
  });

  test("a live session answers, with its open turn and its conversation, on the account it was started on", async () => {
    const w = world();
    const scope = w.task({ agent: work.id });
    w.live.push({ taskId: "other", turnOpen: true, talked: true });
    expect(await w.context(scope)).toMatchObject({ answeredBy: "files", turnOpen: false, hasConversation: false });
    w.live.push({ taskId: "t1", harnessId: spare.id, turnOpen: true });
    expect(await w.context(scope)).toMatchObject({ answeredBy: "live", turnOpen: true, hasConversation: false, harnessId: spare.id, harnessLabel: "Spare", stack: STACK });
    w.live[1] = { taskId: "t1", talked: true };
    expect(await w.context(scope)).toMatchObject({ answeredBy: "live", turnOpen: false, hasConversation: true, harnessId: work.id });
  });

  // `trusted` is set so that a rule applied in the wrong order would answer something else.
  const rows: [string, Partial<Task>, { trusted: boolean | Error; missing?: string }, string, string[]][] = [
    ["no worktree yet, although its repository is trusted", { worktreePath: null }, { trusted: true }, "not-started", ONLY_USER],
    ["no worktree yet, not trusted", { worktreePath: null }, { trusted: false }, "not-started", ONLY_USER],
    ["works in its own folder, so it needs no worktree", { isolation: "none", worktreePath: null }, { trusted: true }, "listed", ALL],
    ["not trusted", {}, { trusted: false }, "untrusted", ONLY_USER],
    ["the trust check failed", {}, { trusted: new Error("database") }, "untrusted", ONLY_USER],
    ["its worktree was removed", {}, { trusted: true, missing: "/wt/t1" }, "not-started", ONLY_USER],
    ["several repositories, started and trusted", { multiRepo: true }, { trusted: true }, "multi-repository", ONLY_USER],
    ["several repositories, never started", { multiRepo: true, worktreePath: null }, { trusted: false }, "multi-repository", ONLY_USER],
  ];
  for (const [name, task, { trusted, missing }, project, scopes] of rows) {
    test(`${name}: ${project}`, async () => {
      const w = world();
      w.trusted = trusted;
      if (missing) w.missing.add(missing);
      const answer = await w.context(w.task(task));
      expect(answer.project as string).toBe(project);
      expect(answer.scopes as string[]).toEqual(scopes);
    });
  }
});

describe("a scope that cannot be asked", () => {
  test("unknown is not-found, another agent's is invalid, also behind a live session", async () => {
    const w = world();
    const codeOf = async (scope: Parameters<typeof w.context>[0]): Promise<string> => {
      const e = await rejectionOf(w.context(scope));
      expect(e).toBeInstanceOf(ExtError);
      return (e as ExtError).code;
    };
    expect(await codeOf({ harness: "nope" })).toBe("not-found");
    expect(await codeOf({ harness: codex.id })).toBe("invalid");
    expect(await codeOf({ task: "nope" })).toBe("not-found");
    expect(await codeOf(w.task({ agent: "gone" }))).toBe("not-found");
    w.live.push({ taskId: "t1" });
    expect(await codeOf(w.task({ agent: codex.id }))).toBe("invalid");
  });

  test("a stack that cannot be read is an error, never an account in no stack", async () => {
    const w = world();
    w.stack = async () => {
      throw new Error("database");
    };
    expect(await rejectionOf(w.context({ harness: work.id }))).toBeInstanceOf(Error);
  });
});
