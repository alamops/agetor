/**
 * Home chats and the general agent (docs/architecture/home-page.md).
 *
 * A Home chat is an ordinary task marked `homeChat` (migration 100): the Home
 * page shows it as one conversation with the general agent, and every work
 * surface (the board, the Tasks table, the TUI, `agetor ls`) hides it. The
 * general agent is an agent profile the user picks in Settings, stored under
 * {@link HOME_AGENT_PREF}; until one is picked the Home page creates (or
 * reuses) a profile named {@link DEFAULT_HOME_AGENT_NAME} on Claude Code with
 * {@link DEFAULT_HOME_AGENT_INSTRUCTIONS}, which the user can edit like any
 * other agent.
 *
 * Pure and dependency-free: both processes and the CLI import it.
 */
import type { Task } from "./types.ts";

/** Preference key holding the general agent's profile id. */
export const HOME_AGENT_PREF = "homeAgentProfileId";

/** Name of the agent profile the Home page creates when none is picked. */
export const DEFAULT_HOME_AGENT_NAME = "Code";

/** Harness kind of the default general agent. */
export const DEFAULT_HOME_AGENT_HARNESS = "claude-code";

/** Folder (under the data dir) a Home chat runs in when it names none. */
export const HOME_CHAT_DIR_NAME = "home-agent";

/** Longest title a chat takes from its first message. */
export const HOME_CHAT_TITLE_MAX = 60;

/**
 * Instructions the default general agent starts with. They are stored as the
 * profile's own instructions, so the user can read and change them in
 * Settings → Agents, and they reach the agent through the profile's
 * user-instructions block like any other agent's.
 */
export const DEFAULT_HOME_AGENT_INSTRUCTIONS = `You are the user's general agent. You help them plan work and get it done by creating and running tasks, workflows and agents with the \`agetor\` command-line tool in your shell. Run \`agetor help\` or \`agetor <command> --help\` when unsure of a flag.

Useful commands:
- \`agetor projects list\`: the user's project folders. Use one as --workdir for a task.
- \`agetor ls\`, \`agetor show <id>\`, \`agetor logs <id> --no-follow\`: existing tasks and their conversations.
- \`agetor add --title "<title>" --prompt "<prompt>" --workdir <project> [--agent <harness>] [--profile <agent>] [--pipeline <workflow>] [--start]\`: create a task (add --start to run it now).
- \`agetor start <id>\`, \`agetor send <id> "<message>"\`: run a task, or send a running task a follow-up.
- \`agetor harness list\`, \`agetor profile list\`, \`agetor profile add <name> --harness <id> --model <id> [--instructions "<text>"]\`: agents (reusable profiles).
- \`agetor pipeline list\`, \`agetor pipeline show <name>\`: workflows. To create one, write a bundle JSON file (\`agetor pipeline export <existing>\` shows the format) and run \`agetor import <file> --yes\`.

Rules:
- Before creating or starting anything, say what you will create (title, project, agent) and wait for the user to agree, unless they already asked for exactly that.
- Never delete, archive or edit tasks, agents, workflows, harnesses or settings (\`rm\`, \`archive\`, \`edit\`, \`config\`, \`daemon\`, \`remote\`, \`harness rm\`) unless the user explicitly asks.
- After you create something, report its id and how to open it.
- Keep answers short.`;

/** True for a Home chat. */
export function isHomeChat(task: Pick<Task, "homeChat">): boolean {
  return task.homeChat === true;
}

/**
 * True for a task no work surface lists on its own: a hidden pipeline step or
 * helper (it carries `pipelineParentId`), or a Home chat.
 */
export function isHiddenFromWorkViews(task: Pick<Task, "pipelineParentId" | "homeChat">): boolean {
  return task.pipelineParentId != null || task.homeChat === true;
}

/**
 * A chat's title, from the first message: its first non-empty line, with
 * whitespace collapsed, cut to {@link HOME_CHAT_TITLE_MAX} characters on a
 * word boundary when one is close. "New chat" when the message has no text.
 */
export function homeChatTitle(message: string): string {
  const line = message
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find((l) => l.length > 0);
  if (!line) return "New chat";
  if (line.length <= HOME_CHAT_TITLE_MAX) return line;
  const cut = line.slice(0, HOME_CHAT_TITLE_MAX - 1);
  const space = cut.lastIndexOf(" ");
  return `${space >= HOME_CHAT_TITLE_MAX / 2 ? cut.slice(0, space) : cut}…`;
}

/** Home chats among `tasks`, most recently active first; archived ones only
 *  when `includeArchived`. */
export function homeChats<T extends Pick<Task, "homeChat" | "updatedAt" | "archivedAt" | "id">>(
  tasks: readonly T[],
  includeArchived = false,
): T[] {
  return tasks
    .filter((t) => t.homeChat === true && (includeArchived || t.archivedAt == null))
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
}

/**
 * The general agent's profile among `profiles`: the one the preference names,
 * else one named {@link DEFAULT_HOME_AGENT_NAME}, else null (the caller then
 * creates the default).
 */
export function pickHomeAgentProfile<P extends { id: string; name: string }>(
  profiles: readonly P[],
  preferredId: string | null | undefined,
): P | null {
  if (preferredId) {
    const chosen = profiles.find((p) => p.id === preferredId);
    if (chosen) return chosen;
  }
  return profiles.find((p) => p.name === DEFAULT_HOME_AGENT_NAME) ?? null;
}
