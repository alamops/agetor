/**
 * What a project's orchestrator may do where its harness asks before it uses a
 * tool (docs/architecture/crew-lead.md#who-leads-it): its own tools and
 * reading inside the project's folders are allowed, changing something is
 * refused, and the user is asked about the rest.
 */
import { isAbsolute, relative, resolve } from "node:path";
import type { FxPermissionOption, FxPermissionToolCall, PermissionPolicy } from "../interactions.ts";
import { type AgentMcpServer, LEAD_MCP_SERVER } from "../pipeline-mcp-registration.ts";

const CHANGES = ["execute", "edit", "delete", "move"];
const READS = ["read", "search"];

/** Every text in the arguments of a tool, at any depth. */
function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** What harnesses put around the name of a tool. */
const AROUND = new Set(["mcp", "tool", "server", "run", "call", "use", "using", "from", "the", "on", "of", "in"]);
const isOnlyAround = (words: string): boolean => words.toLowerCase().split(/[^\p{L}\p{N}]+/u).every((w) => w === "" || AROUND.has(w));

/** A harness names a tool and its server in the title, each in its own way. A title that says more holds what the agent wrote, such as a command. */
function isNamedIn(title: string, server: AgentMcpServer): boolean {
  return title.includes(server.name) && server.tools.some((own) => title.includes(own) && isOnlyAround(title.replaceAll(server.name, " ").replaceAll(own, " ")));
}

/** Whether this is a tool of `server`. Its arguments count only where the title names no tool: otherwise they are those of that tool, and the agent wrote them. */
function isToolOf(server: AgentMcpServer, { title, rawInput }: FxPermissionToolCall): boolean {
  if (isNamedIn(title ?? "", server)) return true;
  const raw = (rawInput ?? {}) as Record<string, unknown>;
  return isOnlyAround(title ?? "") && [raw.server, raw.serverName, raw.server_name].includes(server.name)
    && server.tools.includes(text(raw.tool) || text(raw.toolName) || text(raw.tool_name) || text(raw.name));
}

const isOwnTool = (tool: FxPermissionToolCall): boolean => isToolOf(LEAD_MCP_SERVER, tool);

// Never "always": a harness keeps that in the user's own settings.
const once = (options: readonly FxPermissionOption[], kind: "allow_once" | "reject_once") => {
  const option = options.find((o) => o.kind === kind);
  return option ? { optionId: option.optionId } : null;
};

/** For the agent of a task: only the tools Agetor gave it are allowed without asking. */
export const ownToolsPolicy = (server: AgentMcpServer): PermissionPolicy => (tool, options) =>
  !CHANGES.includes(tool.kind ?? "") && tool.kind !== "fetch" && isToolOf(server, tool) ? once(options, "allow_once") : null;

/** Searching the internet is a "search" to some harnesses, as searching files is. */
const isOnline = (name: string, args: string[]): boolean =>
  /(?<![a-z])web(?![a-z])|web_?search|internet|google/i.test(name) || [name, ...args].some((t) => t.includes("://"));

/** Where a tool that reads files is told which: an MCP server's tool that only reads can call itself the same kind. */
const PLACE = /^(file|files|.*(paths?|pattern|glob|regex|directory|dir|folder|_file))$/i;
const namesPlace = (value: unknown): boolean =>
  !!value && typeof value === "object" && Object.entries(value).some(([key, v]) => (PLACE.test(key) && texts(v).length > 0) || namesPlace(v));

/** Whether a request is about files or the web, and not about a tool of an MCP server. */
export function isFileOrWebTool({ kind, title, rawInput }: FxPermissionToolCall): boolean {
  if (kind === "fetch") return texts(rawInput).some((t) => t.includes("://"));
  return READS.includes(kind ?? "") && (namesPlace(rawInput) || /web[ _-]?(search|fetch)/i.test(text(title)));
}

export function judgeLeadRequest(tool: FxPermissionToolCall, folders: readonly string[], cwd: string): "allow" | "refuse" | "ask" {
  const kind = tool.kind ?? "";
  // A command can be written to look like one of its tools.
  if (CHANGES.includes(kind)) return isOwnTool(tool) ? "ask" : "refuse";
  if (!READS.includes(kind)) return kind !== "fetch" && isOwnTool(tool) ? "allow" : "ask";
  if (!namesPlace(tool.rawInput)) return "ask";
  const args = texts(tool.rawInput);
  if (isOnline([text(tool.title), text((tool.rawInput as { name?: unknown } | null)?.name)].join(" "), args)) return "ask";
  const inside = (path: string) => [cwd, ...folders].some((folder) => {
    const from = relative(folder, resolve(cwd, path));
    return !isAbsolute(from) && from.split(/[\\/]/)[0] !== "..";
  });
  const paths = args.filter((t) => isAbsolute(t) || t.startsWith("~") || t.split(/[\\/]/).includes(".."));
  return paths.every((p) => !p.startsWith("~") && inside(p)) ? "allow" : "ask";
}

export function leadPermissionPolicy(folders: readonly string[], cwd: string): PermissionPolicy {
  return (tool, options) => {
    const verdict = judgeLeadRequest(tool, folders, cwd);
    if (verdict === "ask") return null;
    return once(options, verdict === "allow" ? "allow_once" : "reject_once") ?? (verdict === "refuse" ? { cancelled: true } : null);
  };
}
