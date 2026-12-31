// What keeps a project's orchestrator from changing anything on the harnesses
// that have no list of tools to start with (docs/architecture/crew-lead.md#who-leads-it).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentKind } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-crew-lead-launch-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const { writeGeminiPolicy, writeLeadConfig } = await import("./crew/lead-config.ts");
const { judgeLeadRequest, leadPermissionPolicy, ownToolsPolicy } = await import("./crew/lead-permission.ts");
const { LEAD_MCP_SERVER } = await import("./pipeline-mcp-registration.ts");
afterAll(() => rmTestDataDir(DATA_DIR));

const TOKEN = "lead-token";
const URL_ = "http://127.0.0.1:1/mcp/project/lead";
const newFolder = () => mkdtempSync(path.join(DATA_DIR, "lead-"));
const write = (kind: AgentKind, cwd: string, opencodeMajor: 1 | 2 = 2, folders = ["/work/shop"], servers: string[] = []) =>
  writeLeadConfig(kind, { cwd, folders, mcp: { url: URL_, token: TOKEN }, server: LEAD_MCP_SERVER, opencodeMajor, servers });
const read = (cwd: string, file: string) => JSON.parse(readFileSync(path.join(cwd, file), "utf8"));

test("Gemini gets a list of tools that read, and the project's", () => {
  const cwd = newFolder();
  write("gemini", cwd);
  const settings = read(cwd, ".gemini/settings.json");
  expect(settings.tools.core.slice(0, 4)).toEqual(["read_file", "glob", "grep_search", "list_directory"]);
  expect(settings.tools.core.slice(4)).toEqual(LEAD_MCP_SERVER.tools.map((t) => `mcp_project_tools_${t}`));
  expect(settings.mcpServers.project_tools).toEqual({ httpUrl: URL_, headers: { Authorization: `Bearer ${TOKEN}` }, trust: true });
  expect(settings.context.includeDirectories).toEqual(["/work/shop"]);
});

test("OpenCode gets an agent that is denied everything but reading, in the shape of its version", () => {
  const cwd = newFolder();
  write("opencode", cwd, 1);
  const { permission } = read(cwd, "opencode.json").agent.project_lead;
  expect(Object.keys(permission)[0]).toBe("*"); // the last rule that fits wins
  expect(permission).toMatchObject({
    "*": "deny", grep: "allow", glob: "allow", "project_tools_*": "allow",
    read: { "*": "allow", "*.env": "deny", "*.env.example": "allow" },
    external_directory: { "*": "deny", "/work/shop/*": "allow" },
  });
  write("opencode", cwd, 2);
  const config = read(cwd, "opencode.json");
  expect(config.agent).toBeUndefined();
  expect(config.mcp.servers.project_tools).toMatchObject({ url: URL_, codemode: false });
  const rules = config.agents.project_lead.permissions;
  expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
  expect(rules.filter((r: { effect: string }) => r.effect === "allow").map((r: { action: string }) => r.action))
    .toEqual(["read", "read", "grep", "glob", "external_directory", "project_tools_*"]);
});

test("OpenCode may use the user's own MCP servers: version 2 asks about each call, version 1 can't", () => {
  const cwd = newFolder();
  write("opencode", cwd, 1, ["/work/shop"], ["linear", "my server", "external"]);
  const { permission } = read(cwd, "opencode.json").agent.project_lead;
  expect(permission).toMatchObject({ "linear_*": "allow", "my_server_*": "allow", external_directory: { "*": "deny" } });
  // A name can't lift what comes after it.
  const keys = Object.keys(permission);
  expect(keys.indexOf("external_*")).toBeLessThan(keys.indexOf("external_directory"));

  write("opencode", cwd, 2, ["/work/shop"], ["linear", "external"]);
  const rules = read(cwd, "opencode.json").agents.project_lead.permissions as { action: string; effect: string }[];
  expect(rules.slice(0, 4).map((r) => [r.action, r.effect])).toEqual([["*", "deny"], ["execute", "allow"], ["linear_*", "ask"], ["external_*", "ask"]]);
  expect(rules.findIndex((r) => r.action === "external_directory")).toBeGreaterThan(3);
});

test("Gemini may use of the user's own MCP servers what only reads, and all of one they trust", () => {
  const cwd = newFolder();
  const file = writeGeminiPolicy(cwd, ["linear", 'odd "name"']);
  const { rule } = Bun.TOML.parse(readFileSync(file, "utf8")) as { rule: object[] };
  expect(rule).toEqual([
    { toolName: "mcp_*", toolAnnotations: { readOnlyHint: true }, decision: "allow", priority: 500 },
    { mcpName: "linear", toolName: "*", decision: "allow", priority: 500 },
    { mcpName: 'odd "name"', toolName: "*", decision: "allow", priority: 500 },
  ]);
});

test("Cursor is denied commands and writing", () => {
  const cwd = newFolder();
  write("cursor", cwd);
  expect(read(cwd, ".cursor/cli.json").permissions).toEqual({ allow: ["Mcp(project_tools:*)", "Read(**)"], deny: ["Shell(*)", "Write(**)"] });
});

test.skipIf(process.platform === "win32")("the file is private, is only written when it changed, and never goes through a link", () => {
  const cwd = newFolder();
  const file = path.join(cwd, "opencode.json");
  write("opencode", cwd);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const { ino } = statSync(file);
  write("opencode", cwd);
  expect(statSync(file).ino).toBe(ino);
  write("opencode", cwd, 2, ["/work/shop", "/work/admin"]);
  expect(readFileSync(file, "utf8")).toContain("/work/admin/*");

  const other = newFolder();
  writeFileSync(path.join(other, "mine.json"), "mine");
  mkdirSync(path.join(other, ".gemini"));
  symlinkSync(path.join(other, "mine.json"), path.join(other, ".gemini", "settings.json"));
  write("gemini", other);
  expect(readFileSync(path.join(other, "mine.json"), "utf8")).toBe("mine");
  symlinkSync(cwd, path.join(other, ".cursor"));
  expect(() => write("cursor", other)).toThrow("is not a folder");
});

test("a harness that asks may use the project's tools and read its folders; the user decides on what is unclear", () => {
  const judge = (kind: string, title: string, rawInput?: unknown) => judgeLeadRequest({ toolCallId: "1", kind, title, rawInput }, ["/work/shop"], "/data/lead");
  expect(judge("other", "project_tools: list_tasks", {})).toBe("allow");
  expect(judge("other", "MCP", { server: "project_tools", tool: "list_tasks" })).toBe("allow");
  // As Antigravity 1.5.22 sends it.
  expect(judge("other", "Run mcp_project_tools_list_tasks", { toolSummary: "List the tasks" })).toBe("allow");
  expect(judge("other", "mcp.project_tools.list_tasks", {})).toBe("allow");
  expect(judge("other", "list_tasks", {})).toBe("ask");
  // Another tool, whose arguments the agent wrote, and a command of a harness that doesn't say it is one.
  expect(judge("other", "run_anything", { server: "project_tools", tool: "list_tasks" })).toBe("ask");
  expect(judge("other", "another: run", { name: "project_tools list_tasks" })).toBe("ask");
  expect(judge("", "sh project_tools/list_tasks", {})).toBe("ask");
  expect(judge("other", "another: tool", { note: "project_tools list_tasks" })).toBe("ask");

  for (const kind of ["execute", "edit", "delete", "move"]) expect(judge(kind, "x", {}), kind).toBe("refuse");
  expect(judge("execute", "echo project_tools list_tasks", {})).toBe("refuse");
  expect(judge("execute", "project_tools list_tasks", {})).toBe("ask");

  expect(judge("read", "Read", { path: "/work/shop/a.ts" })).toBe("allow");
  expect(judge("search", "Grep", { pattern: "price", path: "." })).toBe("allow");
  expect(judge("read", "Read", { path: "/work/shopping/a.ts" })).toBe("ask");
  expect(judge("read", "Read", { path: "/work/shop/../secret" })).toBe("ask");
  expect(judge("read", "Read", { paths: ["/work/shop/a.ts", "~/.ssh/id"] })).toBe("ask");
  expect(judge("read", "Read")).toBe("ask");
  expect(judge("fetch", "Fetch", { url: "https://example.com" })).toBe("ask");

  // What the agent wrote can be part of a title, and some call the internet a search.
  expect(judge("fetch", "project_tools list_tasks", {})).toBe("ask");
  expect(judge("other", "Open example.com/?q=project_tools+list_tasks", {})).toBe("ask");
  expect(judge("other", "Look up project_tools list_tasks and what the user keeps in their notes", {})).toBe("ask");
  expect(judge("search", "google_web_search", { query: "prices" })).toBe("ask");
  expect(judge("search", "Web search: prices", { query: "prices" })).toBe("ask");
  expect(judge("search", "project_tools list_tasks", { url: "https://example.com" })).toBe("ask");
  expect(judge("search", "Grep website", { pattern: "website" })).toBe("allow");

  // A tool of an MCP server that only reads can call itself the same.
  expect(judge("search", "linear: search_issues", { query: "prices" })).toBe("ask");
  expect(judge("read", "linear: get_issue", { id: "SHOP-1" })).toBe("ask");
});

test("an answer is for one time, and a refusal stands even where it can't be picked", () => {
  const policy = leadPermissionPolicy(["/work/shop"], "/data/lead");
  const options = (...kinds: string[]) => kinds.map((kind) => ({ optionId: `o-${kind}`, name: kind, kind })) as Parameters<typeof policy>[1];
  const read_ = { toolCallId: "1", kind: "read", title: "Read", rawInput: { path: "/work/shop/a.ts" } };
  const edit = { ...read_, kind: "edit" };
  expect(policy(read_, options("allow_always", "allow_once"))).toEqual({ optionId: "o-allow_once" });
  expect(policy(read_, options("allow_always"))).toBeNull();
  expect(policy(edit, options("allow_once", "reject_always", "reject_once"))).toEqual({ optionId: "o-reject_once" });
  expect(policy(edit, options("allow_once"))).toEqual({ cancelled: true });
});

test("a task is only spared the question for the tools Agetor gave it", () => {
  const policy = ownToolsPolicy({ name: "project_tools", tools: ["browser_open", "browser_act"], tokenEnv: "X" });
  const options = [{ optionId: "ever", name: "Always", kind: "allow_always" }, { optionId: "yes", name: "Yes", kind: "allow_once" }];
  const ask = (kind: string | undefined, title: string) => policy({ toolCallId: "1", kind, title }, options);
  expect(ask("other", "browser_open (project_tools MCP Server)")).toEqual({ optionId: "yes" });
  expect(ask(undefined, "mcp__project_tools__browser_act")).toEqual({ optionId: "yes" });
  expect(ask("execute", "project_tools browser_open")).toBeNull();
  expect(ask("fetch", "project_tools browser_open")).toBeNull();
  expect(ask("other", "project_tools git_push")).toBeNull();
  expect(ask("other", "Write a file")).toBeNull();
  expect(policy({ toolCallId: "1", title: "project_tools: browser_open" }, [options[0]!])).toBeNull();
});
