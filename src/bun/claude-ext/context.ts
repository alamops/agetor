/**
 * What every list of the Claude extensions manager says about the scope it was asked for (docs/plans/claude-mcp-plugins-parity.md
 * §3.5, §3.10): the account, its stack, the session's state, and whether something can be kept for the task's repository.
 *
 * It starts no session. `project` follows the same rule as the session that would answer (`session.ts`), so a list never offers
 * a repository whose folder no child may run in.
 */

import type { ExtContext, ExtProjectAccess, ExtScope, ExtStackView } from "../../shared/claude-ext.ts";
import { isMultiRepoTask } from "../../shared/multi-repo.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { taskDirExists } from "../task-dir-fs.ts";
import { preparedFolder } from "./session.ts";
import { ExtError, type ExtSession, type ExtSessions } from "./types.ts";

export interface ContextDeps {
  sessions: Pick<ExtSessions, "live" | "turnOpen" | "hasConversation">;
  getTask(id: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `isClaudeTrusted` of `claude-trust.ts`. */
  isTrusted(task: Task): Promise<boolean>;
  /** `makeStackView()` of `account-write.ts`. */
  stackView(harnessId: string): Promise<ExtStackView | null>;
  /** The version already known for the account's `claude` (`peekCachedCliVersion`); it starts nothing. */
  claudeVersion(harness: Harness): string | null;
  /** Who is signed in, from the account's own files; null when they do not say. */
  email(harness: Harness): string | null;
  /** Tests only. */
  folderExists?: (folder: string) => Promise<boolean>;
}

export type ContextOf = (scope: ExtScope) => Promise<ExtContext>;

export function makeContext(deps: ContextDeps): ContextOf {
  const folderExists = deps.folderExists ?? taskDirExists;

  async function claudeAccount(id: string, refusal: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    if (harness.kind !== "claude-code") throw new ExtError("invalid", refusal);
    return harness;
  }

  async function projectOf(task: Task, live: ExtSession | undefined): Promise<ExtProjectAccess> {
    if (isMultiRepoTask(task)) return "multi-repository";
    const folder = preparedFolder(task);
    if (folder === null) return "not-started";
    const [trusted, there] = await Promise.all([
      deps.isTrusted(task).catch(() => false),
      // A removed worktree is made again by the next start. A live session stands in its folder.
      live ? true : folderExists(folder).catch(() => false),
    ]);
    if (!trusted) return "untrusted";
    return there ? "listed" : "not-started";
  }

  async function describe(harness: Harness, task: Task | null, live: ExtSession | undefined): Promise<ExtContext> {
    const [project, stack] = await Promise.all([task ? projectOf(task, live) : ("account" as const), deps.stackView(harness.id)]);
    return {
      harnessId: harness.id,
      harnessLabel: harness.label,
      email: deps.email(harness),
      taskId: task?.id ?? null,
      answeredBy: live ? "live" : "files",
      project,
      scopes: project === "listed" ? ["user", "local", "project"] : ["user"],
      turnOpen: live ? deps.sessions.turnOpen(live) : false,
      hasConversation: live ? deps.sessions.hasConversation(live) : false,
      claudeVersion: deps.claudeVersion(harness),
      stack,
    };
  }

  return async (scope) => {
    if ("harness" in scope) return describe(await claudeAccount(scope.harness, "That account is not a Claude Code account"), null, undefined);
    const task = await deps.getTask(scope.task);
    if (!task) throw new ExtError("not-found", "That task no longer exists");
    const own = await claudeAccount(task.agent, "That task does not run on Claude Code");
    // A live session keeps the account it was started on when the task is moved to another one.
    const live = deps.sessions.live().find((s) => s.taskId === task.id);
    const harness = live && live.harnessId !== own.id ? await claudeAccount(live.harnessId, "That task does not run on Claude Code") : own;
    return describe(harness, task, live);
  };
}
