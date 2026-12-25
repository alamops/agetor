/**
 * The settings file Gemini, OpenCode and Cursor read from the folder of a
 * project's orchestrator (docs/architecture/crew-lead.md#who-leads-it): its
 * tools, and that it may only read. The folder is Agetor's own, so no file of
 * the user is touched. Written before every launch, and only when it changed:
 * OpenCode reads it again as it does.
 */
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { LEAD_AGENT } from "../../shared/crew-lead.ts";
import type { AgentKind } from "../../shared/types.ts";
import { readTextNoFollow } from "../no-follow.ts";
import { type AgentMcpServer, writePrivateFile } from "../pipeline-mcp-registration.ts";

export interface LeadConfigInput {
  /** The orchestrator's own folder. */
  cwd: string;
  /** The folders of the project. */
  folders: readonly string[];
  mcp: { url: string; token: string };
  server: AgentMcpServer;
  opencodeMajor: 1 | 2;
}

function geminiSettings({ folders, mcp, server }: LeadConfigInput): object {
  return {
    // The whole list of what it has: `core` replaces the user's own.
    tools: { core: ["read_file", "glob", "grep_search", "list_directory", ...server.tools.map((t) => `mcp_${server.name}_${t}`)] },
    mcpServers: { [server.name]: { httpUrl: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` }, trust: true } },
    context: { includeDirectories: folders },
  };
}

function opencodeConfig({ mcp, server, opencodeMajor, folders }: LeadConfigInput): object {
  const remote = { type: "remote", url: mcp.url, headers: { Authorization: `Bearer ${mcp.token}` }, oauth: false };
  const elsewhere = folders.map((f) => `${f}/*`);
  const secrets = ["*.env", "*.env.*"];
  if (opencodeMajor === 1) {
    const allow = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, "allow"]));
    return {
      mcp: { [server.name]: remote },
      agent: {
        [LEAD_AGENT]: {
          mode: "primary",
          permission: {
            "*": "deny",
            read: { "*": "allow", ...Object.fromEntries(secrets.map((s) => [s, "deny"])), "*.env.example": "allow" },
            ...allow(["grep", "glob", "list", `${server.name}_*`]),
            external_directory: { "*": "deny", ...allow(elsewhere) },
          },
        },
      },
    };
  }
  const rule = (effect: "allow" | "deny", action: string, resource = "*") => ({ action, resource, effect });
  return {
    // `codemode: false`: the tools themselves, not one that runs scripts which call them.
    mcp: { servers: { [server.name]: { ...remote, codemode: false } } },
    agents: {
      [LEAD_AGENT]: {
        mode: "primary",
        permissions: [
          rule("deny", "*"),
          rule("allow", "read"),
          ...secrets.map((s) => rule("deny", "read", s)),
          rule("allow", "read", "*.env.example"),
          rule("allow", "grep"),
          rule("allow", "glob"),
          ...elsewhere.map((f) => rule("allow", "external_directory", f)),
          rule("allow", `${server.name}_*`),
        ],
      },
    },
  };
}

const cursorPermissions = ({ server }: LeadConfigInput): object => ({
  permissions: { allow: [`Mcp(${server.name}:*)`, "Read(**)"], deny: ["Shell(*)", "Write(**)"] },
});

const FILES: Partial<Record<AgentKind, { file: string; content: (input: LeadConfigInput) => object }>> = {
  gemini: { file: ".gemini/settings.json", content: geminiSettings },
  opencode: { file: "opencode.json", content: opencodeConfig },
  cursor: { file: ".cursor/cli.json", content: cursorPermissions },
};

/** Throws when the file can't be written safely. */
export function writeLeadConfig(kind: AgentKind, input: LeadConfigInput): void {
  const config = FILES[kind];
  if (!config) return;
  const file = join(input.cwd, config.file);
  const text = JSON.stringify(config.content(input), null, 2);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  if (!lstatSync(dirname(file)).isDirectory()) throw new Error(`${dirname(file)} is not a folder`);
  try {
    if (readTextNoFollow(file, { maxBytes: 1 << 20 }) === text) return;
  } catch {
    // Not there yet, or not a plain file: it is replaced.
  }
  writePrivateFile(file, text);
}
