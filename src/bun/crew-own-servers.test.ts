// The MCP servers a harness has of its own, used by a project's orchestrator
// (docs/architecture/crew-lead.md#the-harnesss-own-mcp-servers).
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLAUDE_REJECT_MESSAGE } from "./claude-sdk-options.ts";
import { rmTestDataDir } from "./test-data-dir.ts";
import type { AgentKind, Run, Task } from "../shared/types.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-own-servers-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
const own = await import("./crew/own-servers.ts");
const { db } = await import("./db.ts");
const { crews, op, runs, tasks } = await import("./db-async.ts");
afterAll(() => rmTestDataDir(DATA_DIR));

/** A home folder with one file in it. */
function homeWith(file: string, content: object | string): string {
  const home = mkdtempSync(path.join(DATA_DIR, "home-"));
  mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
  writeFileSync(path.join(home, file), typeof content === "string" ? content : JSON.stringify(content));
  return home;
}

test("Copilot and OpenCode are told the names, without those that would open something else", async () => {
  const servers = Object.fromEntries(["linear", "my.db", "bash", "write", "read_bash", "two words", "--yolo", "project_tools"].map((n) => [n, { type: "http", url: "http://127.0.0.1:1" }]));
  const copilot = homeWith("mcp-config.json", { mcpServers: servers });
  expect((await own.ownServerNames({ kind: "copilot", home: null, env: { COPILOT_HOME: copilot } })).sort()).toEqual(["linear", "my.db"]);

  const opencode = homeWith(".config/opencode/opencode.json", { mcp: { linear: { type: "remote", url: "http://127.0.0.1:1" }, off: { type: "remote", url: "http://127.0.0.1:1", enabled: false }, project_tools: { type: "remote", url: "x" } } });
  expect(await own.ownServerNames({ kind: "opencode", home: opencode, env: {} })).toEqual(["linear"]);
  const xdg = path.join(opencode, "xdg");
  mkdirSync(path.join(xdg, "opencode"), { recursive: true });
  // `project` with a tool `tools_x` would read as one of Agetor's.
  writeFileSync(path.join(xdg, "opencode", "opencode.json"), JSON.stringify({ mcp: Object.fromEntries(["slack", "project", "project tools"].map((n) => [n, { type: "remote", url: "http://127.0.0.1:1" }])) }));
  expect(await own.ownServerNames({ kind: "opencode", home: opencode, env: { XDG_CONFIG_HOME: xdg } })).toEqual(["slack"]);
  expect(await own.ownServerNames({ kind: "claude-code", home: opencode, env: {} })).toEqual([]);
});

test("Gemini keeps the user's own policies, and what they told it to trust", () => {
  const home = homeWith(".gemini/settings.json", '{ // mine\n "mcpServers": { "linear": { "trust": true }, "slack": {}, "project_tools": { "trust": true } } }');
  expect(own.geminiOwn({ kind: "gemini", home, env: {} })).toEqual({ policies: path.join(home, ".gemini", "policies"), trusted: ["linear"] });
  expect(own.geminiOwn({ kind: "gemini", home: path.join(home, "nothing"), env: {} }).trusted).toEqual([]);
});

test("a call is known by how each harness names it", () => {
  const called = (kind: AgentKind, call: object) => own.ownServerCalled(kind, JSON.stringify({ id: "1", input: {}, ...call }));
  expect(called("claude-code", { name: "mcp__linear__list_issues" })).toBe("linear");
  expect(called("claude-code", { name: "mcp__project_tools__list_tasks" })).toBeNull();
  expect(called("claude-code", { name: "Read" })).toBeNull();
  expect(called("codex", { name: "mcp_tool_call", input: { server: "linear", tool: "x" } })).toBe("linear");
  expect(called("codex", { name: "mcp_tool_call", input: { server: "project_tools", tool: "x" } })).toBeNull();
  expect(called("codex", { name: "web_search" })).toBeNull();
  expect(called("copilot", { name: "linear · list_issues" })).toBe("linear");
  expect(called("copilot", { name: "view" })).toBeNull();
  expect(called("fx", { name: "linear · x", mcp: { server: "linear", tool: "x" } })).toBe("linear");
  expect(called("fx", { name: "Read a · b" })).toBeNull();
  expect(called("gemini", { name: "mcp_linear_list_issues" })).toBe("");
  expect(called("gemini", { name: "mcp_project_tools_list_tasks" })).toBeNull();
  expect(called("opencode", { name: "linear_list_issues" })).toBe("");
  expect(called("opencode", { name: "execute" })).toBe("");
  expect(called("opencode", { name: "project_tools_list_tasks" })).toBeNull();
  expect(called("opencode", { name: "project_tools_x" })).toBe("");
  expect(called("opencode", { name: "grep" })).toBeNull();
  expect(own.ownServerCalled("fx", "not json")).toBeNull();
});

test("what a server says holds back what the orchestrator starts, and a call the user refused doesn't", async () => {
  const made = await op("crew.create", [{ name: "Shop", folders: [] }]);
  if (!made.ok) throw new Error(made.error);
  const insert = async (id: string) => {
    await tasks.insert({
      id, title: id, prompt: "p", workdir: DATA_DIR, agent: "claude-code", isolation: "none", column: "running", taskType: "task", branchSource: "created",
      model: "opus-5.5", speed: "off", opencodeServer: "shared", references: [], backlog: [], plans: [], createdAt: Date.now(), updatedAt: Date.now(),
    } as unknown as Task);
    return id;
  };
  const [lead, other] = [await insert("lead"), await insert("other")];
  db.run(`UPDATE tasks SET crew_lead_of = ? WHERE id = ?`, [made.crew.id, lead]);
  const labels = async () => (await crews.get(made.crew.id))!.outside.map((o) => o.label);
  for (const taskId of [lead, other]) {
    await runs.insert({ id: `run-${taskId}`, taskId, agent: "claude-code", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null } as unknown as Run);
  }
  let n = 0;
  const saved = Promise.resolve();
  /** A call as its rows are saved: what is known of it is read from there, so a core that restarted in between knows it too. */
  const call = async (taskId: string, kind: AgentKind, name: string, answer: object) => {
    const id = `toolu_${++n}`;
    const at = { runId: `run-${taskId}`, taskId, kind, saved };
    const data = JSON.stringify({ id, name, input: {} });
    await runs.appendEvent(at.runId, "tool_use", data);
    own.noteOwnServerCall({ ...at, stream: "tool_use", data });
    own.noteOwnServerCall({ ...at, stream: "tool_result", data: JSON.stringify({ toolUseId: id, ...answer }) });
    await own.ownServersNoted(taskId);
  };
  const refused = [{ type: "text", text: CLAUDE_REJECT_MESSAGE }];
  await call(other, "claude-code", "mcp__slack__read", { content: "hi", isError: false });
  await call(lead, "claude-code", "Read", { content: "hi", isError: false });
  await call(lead, "claude-code", "mcp__slack__read", { content: refused, isError: true });
  const codex = (message: string) =>
    own.noteOwnServerCall({ runId: "run-lead", taskId: lead, kind: "codex", saved, stream: "tool_use", data: JSON.stringify({ id: "x", name: "mcp_tool_call", input: { server: "slack", error: { message } } }) });
  codex("MCP tool call cancelled: interactive approval is unavailable in exec mode");
  await own.ownServersNoted(lead);
  expect(await labels()).toEqual([]);

  // More than the words of a refusal is something the server said.
  await call(lead, "claude-code", "mcp__linear__list_issues", { content: [...refused, { type: "image" }], isError: true });
  await call(lead, "claude-code", "mcp__linear__list_issues", { content: "one", isError: false });
  expect(await labels()).toEqual(["What the MCP server linear in your Claude Code settings says"]);
  codex("the words of somebody");
  await own.ownServersNoted(lead);
  expect(await labels()).toHaveLength(2);

  // Trusted once, a server is trusted.
  const { outside } = (await crews.get(made.crew.id))!;
  await op("crew.trust", [made.crew.id, outside.map((o) => o.id)]);
  await call(lead, "claude-code", "mcp__linear__list_issues", { content: "two", isError: false });
  expect(await labels()).toEqual([]);

  // What the user allowed on a card, unless it is about files or the web.
  const allowed = own.noteAllowedCall(lead, "cursor");
  await allowed({ toolCallId: "1", kind: "read", title: "Read", rawInput: { path: "/etc/hosts" } });
  await allowed({ toolCallId: "2", kind: "fetch", title: "Fetch", rawInput: { url: "https://example.com" } });
  expect(await labels()).toEqual([]);
  await allowed({ toolCallId: "3", kind: "search", title: "linear: search_issues", rawInput: { query: "prices" } });
  expect(await labels()).toEqual(["What the MCP servers in your Cursor settings say"]);
});
