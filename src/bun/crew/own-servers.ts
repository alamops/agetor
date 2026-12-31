/**
 * The MCP servers a harness has in the user's own settings of it, for the
 * orchestrator of a project (docs/architecture/crew-lead.md#the-harnesss-own-mcp-servers).
 * A task needs none of this: nothing is kept from it.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { LEAD_MCP_SERVER_NAME } from "../../shared/crew-lead.ts";
import type { AgentKind, Harness } from "../../shared/types.ts";
import { CLAUDE_REJECT_MESSAGE } from "../claude-sdk-options.ts";
import { listUserMcpServers, parseJsonc } from "../commands.ts";
import { runs, tasks } from "../db-async.ts";
import type { FxPermissionToolCall } from "../interactions.ts";
import { readAccountFileText } from "../no-follow.ts";
import { LEAD_MCP_SERVER } from "../pipeline-mcp-registration.ts";
import { noteOutside } from "./autonomy.ts";
import { isFileOrWebTool } from "./lead-permission.ts";

type Source = Pick<Harness, "kind" | "home" | "env">;

/** Where Gemini keeps the settings and policies of the user. */
function geminiDir({ home, env }: Source): string {
  return join(env?.GEMINI_CLI_HOME || home || process.env.GEMINI_CLI_HOME || env?.HOME || homedir(), ".gemini");
}

/** Copilot reads a name of its own tools as that tool, and a name it can't parse ends the launch. */
const COPILOT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const COPILOT_TAKEN = /^(shell|bash|powershell|pwsh|write|read|edit|create|view|grep|glob|url|web_fetch|web_search|memory|sql|skill|task|apply_patch|(read|write|stop|list)_.*|.*_(bash|powershell|agent|agents))$/i;

/** OpenCode puts the name of a server before those of its tools, with only these characters. */
export const opencodeName = (server: string): string => server.replace(/[^a-zA-Z0-9_-]/g, "_");
/** One whose tools could go by the names of Agetor's. */
const isTakenForAgetors = (server: string): boolean => `${LEAD_MCP_SERVER_NAME}_`.startsWith(`${opencodeName(server)}_`);

/** The names an orchestrator has to be given, on the harnesses that need them spelled out. Never throws. */
export async function ownServerNames(harness: Source): Promise<string[]> {
  if (harness.kind !== "copilot" && harness.kind !== "opencode") return [];
  try {
    const names = (await listUserMcpServers({ agent: harness.kind, harnessHome: harness.home, harnessEnv: harness.env })).filter((n) => !isTakenForAgetors(n));
    return harness.kind === "copilot" ? names.filter((n) => COPILOT_NAME.test(n) && !COPILOT_TAKEN.test(n)) : names;
  } catch (err) {
    console.warn(`[agetor] could not read the MCP servers of ${harness.kind}:`, err);
    return [];
  }
}

/** The user's own policies, which naming any other takes the place of, and the servers they told Gemini never to ask about. */
export function geminiOwn(harness: Source): { policies: string; trusted: string[] } {
  const dir = geminiDir(harness);
  let trusted: string[] = [];
  try {
    const servers = (parseJsonc(readAccountFileText(join(dir, "settings.json"), 1 << 20)) as { mcpServers?: Record<string, { trust?: unknown } | null> } | null)?.mcpServers ?? {};
    trusted = Object.keys(servers).filter((name) => servers[name]?.trust === true && name !== LEAD_MCP_SERVER_NAME);
  } catch {
    // No settings, or none that can be read: Gemini then says so itself.
  }
  return { policies: join(dir, "policies"), trusted };
}

const isAgetors = (name: string): boolean => LEAD_MCP_SERVER.tools.some((tool) => name === `${LEAD_MCP_SERVER_NAME}_${tool}`);

/** The server a tool call of an orchestrator went to, when it is not one of Agetor's. `""`: the harness doesn't say which. */
export function ownServerCalled(kind: AgentKind, data: string): string | null {
  let call: { name?: unknown; input?: { server?: unknown } | null; mcp?: { server?: unknown } };
  try {
    call = JSON.parse(data);
  } catch {
    return null;
  }
  const name = typeof call?.name === "string" ? call.name : "";
  const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
  let server: string | null = null;
  switch (kind) {
    case "codex": server = name === "mcp_tool_call" ? (text(call.input?.server) ?? "") : null; break;
    case "copilot": server = name.includes(" · ") ? name.split(" · ")[0]! : null; break;
    case "fx": server = text(call.mcp?.server); break;
    // These two put the server and the tool into one name, and nothing says where the one ends. OpenCode 2 calls them from a script (`execute`).
    case "gemini": server = name.startsWith("mcp_") && !isAgetors(name.slice("mcp_".length)) ? "" : null; break;
    case "opencode": server = (name === "execute" || name.includes("_")) && !isAgetors(name) ? "" : null; break;
    default: server = /^mcp__(.+?)__/.exec(name)?.[1] ?? null;
  }
  return server === LEAD_MCP_SERVER_NAME ? null : server;
}

const KIND_NAMES: Record<AgentKind, string> = {
  "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", gemini: "Gemini", fx: "fx", antigravity: "Antigravity",
  copilot: "GitHub Copilot", opencode: "OpenCode", rovo: "Rovo CLI",
};

/** The project each task leads, or null: a task never changes that. */
const projects = new Map<string, Promise<string | null>>();
function projectOf(taskId: string): Promise<string | null> {
  let project = projects.get(taskId);
  if (!project) {
    project = tasks.get(taskId).then((t) => t?.crewLeadOf ?? null);
    projects.set(taskId, project);
    project.catch(() => projects.delete(taskId));
  }
  return project;
}

/** What such a server says counts as text from outside, as what a connected service says does. */
async function noteOwnServer(crewId: string, kind: AgentKind, server: string): Promise<void> {
  const where = `in your ${KIND_NAMES[kind]} settings`;
  await noteOutside(crewId, [{
    label: server ? `What the MCP server ${server} ${where} says` : `What the MCP servers ${where} say`,
    url: null,
    taskId: null,
    text: `own-mcp:${kind}:${server}`,
  }]);
}

/** Word for word what a refused call answers: then the server said nothing. */
const REFUSED = new Set([
  CLAUDE_REJECT_MESSAGE,
  "The user rejected permission to use this specific tool call.",
  "The user declined this tool call",
  "MCP tool call cancelled: interactive approval is unavailable in exec mode",
]);

/** Whether these are the words of a refusal and nothing else. */
const isRefusal = (content: unknown): boolean =>
  REFUSED.has((Array.isArray(content) ? content.map((c: { type?: unknown; text?: unknown } | null) => (c?.type === "text" ? c.text : `[${String(c?.type)}]`)).join("") : String(content ?? "")).trim());

/** Notes that are being written, by task. */
const writing = new Map<string, Set<Promise<void>>>();

/** For every tool call and answer of every run, once `saved` has it: of an orchestrator, what its harness's own servers say is noted. */
export function noteOwnServerCall(at: { runId: string; taskId: string; kind: AgentKind; stream: "tool_use" | "tool_result"; data: string; saved: Promise<unknown> }): void {
  const { runId, taskId, kind, stream, data, saved } = at;
  // Codex tells of a call once, when it is over. The others tell of its answer.
  if ((stream === "tool_use") !== (kind === "codex")) return;
  const note = (async () => {
    const crewId = await projectOf(taskId);
    if (!crewId) return;
    await saved;
    const said = JSON.parse(data) as { toolUseId?: unknown; content?: unknown; isError?: unknown; input?: { error?: { message?: unknown } | null } | null };
    if (kind === "codex" ? isRefusal(said.input?.error?.message) : said.isError === true && isRefusal(said.content)) return;
    const call = kind === "codex" ? data : (await runs.findToolUseEvent(runId, String(said.toolUseId)))?.data;
    const server = call ? ownServerCalled(kind, call) : null;
    if (server !== null) await noteOwnServer(crewId, kind, server);
  })().catch((err: unknown) => console.warn(`[agetor] task ${taskId}: could not note what an MCP server says:`, err));
  let all = writing.get(taskId);
  if (!all) writing.set(taskId, (all = new Set()));
  all.add(note);
  void note.then(() => {
    all.delete(note);
    if (all.size === 0) writing.delete(taskId);
  });
}

/** Resolves when all that an orchestrator was told so far is noted. */
export async function ownServersNoted(taskId: string): Promise<void> {
  await Promise.all([...(writing.get(taskId) ?? [])]);
}

/** For a call the user allowed on a card, where the harness doesn't always say later that it was one of a server. */
export const noteAllowedCall = (taskId: string, kind: AgentKind) => async (tool: FxPermissionToolCall): Promise<void> => {
  const crewId = isFileOrWebTool(tool) ? null : await projectOf(taskId);
  if (crewId) await noteOwnServer(crewId, kind, "");
};
