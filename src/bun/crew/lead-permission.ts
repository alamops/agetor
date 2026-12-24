/**
 * What a project's orchestrator may do where its harness asks before it uses a
 * tool (docs/architecture/crew-lead.md#who-leads-it): its own tools and
 * reading inside the project's folders are allowed, changing something is
 * refused, and the user is asked about the rest.
 */
import { isAbsolute, relative, resolve } from "node:path";
import { LEAD_MCP_SERVER_NAME, LEAD_TOOLS } from "../../shared/crew-lead.ts";
import type { FxPermissionToolCall, PermissionPolicy } from "../interactions.ts";

const OWN_TOOLS = Object.values(LEAD_TOOLS).map((t) => t.name);
const CHANGES = ["execute", "edit", "delete", "move"];
const READS = ["read", "search"];

/** Every text in the arguments of a tool, at any depth. */
function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(texts) : [];
}

const NAME_FIELDS = ["server", "serverName", "server_name", "tool", "toolName", "tool_name", "name"];
/** What a harness calls the tool. Every one spells it its own way. */
const nameOf = (tool: FxPermissionToolCall): string => {
  const raw = (tool.rawInput ?? {}) as Record<string, unknown>;
  return [tool.title, ...NAME_FIELDS.map((k) => raw[k])].filter((v) => typeof v === "string").join(" ");
};

/** A name and nothing else: a longer one can hold what the agent wrote, such as the words of a search. */
function isOwnTool(name: string): boolean {
  return name.includes(LEAD_MCP_SERVER_NAME) && OWN_TOOLS.some((own) => name.includes(own))
    && !/[?&=]|\.\w+\//.test(name) && name.split(/[^\w]+/).filter(Boolean).length <= 8;
}

/** Searching the internet is a "search" to some harnesses, as searching files is. */
const isOnline = (name: string, args: string[]): boolean =>
  /(?<![a-z])web(?![a-z])|web_?search|internet|google/i.test(name) || [name, ...args].some((t) => t.includes("://"));

export function judgeLeadRequest(tool: FxPermissionToolCall, folders: readonly string[], cwd: string): "allow" | "refuse" | "ask" {
  const kind = tool.kind ?? "";
  const name = nameOf(tool);
  // A command can be written to look like one of its tools.
  if (CHANGES.includes(kind)) return isOwnTool(name) ? "ask" : "refuse";
  if (!READS.includes(kind)) return kind !== "fetch" && isOwnTool(name) ? "allow" : "ask";
  if (tool.rawInput === undefined) return "ask";
  const args = texts(tool.rawInput);
  if (isOnline(name, args)) return "ask";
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
    // Never "always": a harness keeps that in the user's own settings.
    const option = options.find((o) => o.kind === (verdict === "allow" ? "allow_once" : "reject_once"));
    if (option) return { optionId: option.optionId };
    return verdict === "refuse" ? { cancelled: true } : null;
  };
}
