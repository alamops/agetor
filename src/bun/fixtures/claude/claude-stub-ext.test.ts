// The stub's MCP servers, plugins, skills, rules, hooks and sign-in (ext-state.ts, ext-cli.ts), one test or more per
// fact of docs/plans/claude-mcp-plugins-parity.md section 2.2. scripts/claude-ext-facts.ts runs the same questions
// against a real `claude` and against this stub. POSIX-only: the stub is a real child.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "cstub-ext-"));
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude-config");
process.env.CODEX_HOME = path.join(root, "codex-home");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

import { childEnv, coreSpawn } from "../../core-spawn.ts";
import { rmTestRoot, snapshotTestEnv } from "../../test-data-dir.ts";
import { makeStubDirs, STREAM_ARGS, StubProc, type Msg, type StubDirs } from "./claude-stub-test-util.ts";
import { type ClaudeStubEnvOptions, claudeStubEnv, claudeStubPath, readStubCommands, readStubExtEvents, readStubStarts, readTranscript, seedStubExt, STUB_MARKETPLACE, STUB_SHARED_MCP_URL, transcriptPath } from "./index.ts";

const open: StubProc[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.finish()));
  rmTestRoot(root, path.join(root, "data"));
  restoreEnv();
});

let counter = 0;
const dirs = (): StubDirs => makeStubDirs(root, `e${++counter}`);
const t = test.skipIf(AGETOR_WINDOWS_SKIP);

type Ext = NonNullable<ClaudeStubEnvOptions["ext"]>;

interface SessionOptions {
  settings?: Msg;
  args?: string[];
  ext?: Ext;
  env?: Partial<ClaudeStubEnvOptions>;
  extraEnv?: Record<string, string>;
  cwd?: string;
}

function session(d: StubDirs, o: SessionOptions = {}): StubProc {
  const args = [...STREAM_ARGS, ...(o.settings ? ["--settings", JSON.stringify(o.settings)] : []), ...(o.args ?? [])];
  const s = new StubProc({ ...d, cwd: o.cwd ?? d.cwd }, { args, env: { ...o.env, ext: o.ext }, extraEnv: o.extraEnv });
  open.push(s);
  return s;
}

const write = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};
const readJson = (file: string): Msg => JSON.parse(readFileSync(file, "utf8")) as Msg;
const claudeJson = (d: StubDirs): Msg => readJson(path.join(d.configDir, ".claude.json"));

/** A server the stub only pretends to run; `def` tells two definitions of one name apart. */
const fake = (def = "v1"): Msg => ({ command: "npx", args: ["fixture-server", def] });
const remote = (host: string): Msg => ({ type: "http", url: `https://${host}/mcp` });
const mcpJson = (dir: string, servers: Msg): void => write(path.join(dir, ".mcp.json"), { mcpServers: servers });

const status = async (s: StubProc): Promise<Msg[]> => (await s.request("mcp_status")).response!.mcpServers as Msg[];
const row = async (s: StubProc, name: string): Promise<Msg | undefined> => (await status(s)).find((r) => r.name === name);
const names = async (s: StubProc): Promise<string[]> => (await status(s)).map((r) => `${String(r.name)}:${String(r.status)}`).sort();

async function until<T>(what: string, probe: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  const end = Date.now() + 8000;
  for (;;) {
    const hit = await probe();
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const reaches = (s: StubProc, name: string, wanted: string): Promise<Msg> =>
  until(`${name} to be ${wanted}`, async () => {
    const r = await row(s, name);
    return r?.status === wanted ? r : undefined;
  });
const startsOf = (d: StubDirs, name: string): string[] =>
  readStubStarts(d.configDir).flatMap((r) => (r.name === name ? [String((r.definition.args as string[] | undefined)?.[1] ?? r.definition.url)] : []));

interface Cli {
  code: number;
  stdout: string;
  stderr: string;
  json: Msg;
}

async function cli(d: StubDirs, args: string[], o: { stdin?: string; env?: Record<string, string>; ext?: Ext; cwd?: string } = {}): Promise<Cli> {
  const env = childEnv({ CLAUDECODE: undefined, CLAUDE_CODE_CHILD_SESSION: undefined, ...claudeStubEnv({ configDir: d.configDir, ext: o.ext }), ...o.env });
  const p = coreSpawn([process.execPath, claudeStubPath(), ...args], { cwd: o.cwd ?? d.cwd, env, stdin: new Blob([o.stdin ?? ""]), stdout: "pipe", stderr: "pipe" }) as Bun.Subprocess<Blob, "pipe", "pipe">;
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let json: Msg = {};
  try {
    json = JSON.parse(stdout) as Msg;
  } catch {
    /* a command that prints text */
  }
  return { code, stdout, stderr, json };
}
const addJson = (d: StubDirs, name: string, def: Msg, ...more: string[]): Promise<Cli> => cli(d, ["mcp", "add-json", name, "-", ...more], { stdin: JSON.stringify(def) });
async function withPlugins(d: StubDirs, ...plugins: string[]): Promise<void> {
  for (const args of [["marketplace", "add", STUB_MARKETPLACE], ...plugins.map((p) => ["install", `${p}@fixture-market`])]) {
    const r = await cli(d, ["plugin", ...args, "--json"]);
    if (r.code !== 0) throw new Error(`${args.join(" ")}: ${r.stdout}${r.stderr}`);
  }
}

/** A main checkout and a worktree of it, as git lays them out. */
function checkouts(d: StubDirs): { main: string; tree: string } {
  const main = path.join(d.root, "main");
  const tree = path.join(d.root, "tree");
  write(path.join(main, ".git", "worktrees", "tree", "commondir"), "../..\n");
  write(path.join(tree, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "tree")}\n`);
  return { main: realpathSync(main), tree: realpathSync(tree) };
}

const CONNECTOR = { name: "claude.ai Tickets", id: "conn-1", url: `${STUB_SHARED_MCP_URL}/?from=web` };

describe("which servers a session starts", () => {
  t("F1, F2, F26: a connector hides a plugin's server with its address; a deny entry given at launch brings it back", async () => {
    const d = dirs();
    await withPlugins(d, "tickets");
    seedStubExt(d.configDir, { connectors: [CONNECTOR] });
    write(path.join(d.configDir, "settings.json"), { ...readJson(path.join(d.configDir, "settings.json")), deniedMcpServers: [{ serverName: "mine" }] });
    mcpJson(d.cwd, { mine: fake(), control: fake() });

    const s = session(d);
    expect(await reaches(s, CONNECTOR.name, "connected")).toMatchObject({ scope: "claudeai", config: { type: "claudeai-proxy", url: CONNECTOR.url, id: "conn-1" } });
    expect(await names(s)).toEqual(["claude.ai Tickets:connected", "control:connected"]);
    // Neither switching the connector off nor a deny list on a running session gives the plugin its server.
    await s.request("mcp_toggle", { serverName: CONNECTOR.name, enabled: false });
    await s.request("apply_flag_settings", { settings: { deniedMcpServers: [{ serverName: CONNECTOR.name }] } });
    expect((await s.request("reload_plugins")).response?.mcpServers).toHaveLength(2);
    expect(await row(s, "plugin:tickets:api")).toBeUndefined();

    const denied = session(d, { settings: { deniedMcpServers: [{ serverName: CONNECTOR.name }] } });
    expect(await reaches(denied, "plugin:tickets:api", "connected")).toMatchObject({ scope: "dynamic", source: "plugin", config: { url: STUB_SHARED_MCP_URL } });
    // F2: the user's own entry still counts.
    expect(await names(denied)).toEqual(["control:connected", "plugin:tickets:api:connected"]);
  });

  t("F3, F4, F28: an allow-list holds nothing; a name in disabledMcpjsonServers never starts and has no row", async () => {
    const d = dirs();
    mcpJson(d.cwd, { one: fake(), two: fake() });
    const s = session(d, { settings: { enabledMcpjsonServers: ["one"], enableAllProjectMcpServers: false } });
    await reaches(s, "one", "connected");
    await reaches(s, "two", "connected");

    for (const file of ["settings.json", "settings.local.json"]) write(path.join(d.cwd, ".claude", file), { enableAllProjectMcpServers: true, enabledMcpjsonServers: ["one", "two"] });
    const held = session(d, { settings: { disabledMcpjsonServers: ["two"] } });
    await reaches(held, "one", "connected");
    expect(await names(held)).toEqual(["one:connected"]);
    expect(startsOf(d, "two")).toHaveLength(1);
  });

  t("F5, F6, LF9: a held name is not found, whatever lifts the hold, until setMcpServers gives its definition", async () => {
    const d = dirs();
    mcpJson(d.cwd, { held: fake("file"), control: fake() });
    const flagged = path.join(d.root, "extra.json");
    write(flagged, { mcpServers: { flagged: fake() } });
    const s = session(d, { settings: { disabledMcpjsonServers: ["held"] }, args: ["--mcp-config", flagged] });
    await reaches(s, "control", "connected");
    for (const [subtype, body] of [["mcp_toggle", { enabled: true }], ["mcp_reconnect", {}]] as const) {
      expect(await s.request(subtype, { serverName: "held", ...body })).toMatchObject({ subtype: "error", error: "Server not found: held" });
    }
    await s.request("apply_flag_settings", { settings: { disabledMcpjsonServers: [] } });
    await s.request("reload_plugins");
    expect(await row(s, "held")).toBeUndefined();
    expect(startsOf(d, "held")).toEqual([]);

    expect((await s.request("mcp_set_servers", { servers: { held: fake("approved") } })).response).toEqual({ added: ["held"], removed: [], errors: {} });
    expect(await row(s, "held")).toMatchObject({ status: "connected", scope: "dynamic" });
    expect(await reaches(s, "flagged", "connected")).toMatchObject({ scope: "dynamic" });
    await s.request("reload_plugins");
    await s.request("mcp_reconnect", { serverName: "held" });
    expect(startsOf(d, "held")).toEqual(["approved", "approved"]); // the reload left it alone; the reconnect kept its definition

    // The next call replaces that set, and only that set.
    expect((await s.request("mcp_set_servers", { servers: { other: fake() } })).response).toEqual({ added: ["other"], removed: ["held"], errors: {} });
    expect(await names(s)).toEqual(["control:connected", "flagged:connected", "other:connected"]);
  });

  t("X3: a held project name does not stop the user's own server of that name", async () => {
    const d = dirs();
    await addJson(d, "shared", fake("user"), "--scope", "user");
    mcpJson(d.cwd, { shared: fake("project") });
    expect((await reaches(session(d), "shared", "connected")).scope).toBe("project");
    expect((await reaches(session(d, { settings: { disabledMcpjsonServers: ["shared"] } }), "shared", "connected")).scope).toBe("user");
    expect(startsOf(d, "shared")).toEqual(["project", "user"]);
  });

  t("a remote server's row shows the values of its headers", async () => {
    const d = dirs();
    mcpJson(d.cwd, { api: { ...remote("api.example.invalid"), headers: { "X-Key": "planted-secret" } } });
    const s = session(d);
    expect(await reaches(s, "api", "connected")).toMatchObject({ transport: "http", urlHost: "api.example.invalid", config: { type: "http", headers: { "X-Key": "planted-secret" } } });
  });

  t("F7: .mcp.json of the folder and of every parent, the nearest one for a name in both", async () => {
    const d = dirs();
    const inner = path.join(d.cwd, "a", "b");
    mcpJson(d.cwd, { top: fake(), same: fake("parent") });
    mcpJson(inner, { here: fake(), same: fake("nearest") });
    const s = session(d, { cwd: inner });
    for (const n of ["top", "here", "same"]) expect((await reaches(s, n, "connected")).scope).toBe("project");
    expect(startsOf(d, "same")).toEqual(["nearest"]);
  });

  t("F7, X5: a .mcp.json with a byte order mark loads, and `claude mcp add-json` keeps what it holds", async () => {
    const d = dirs();
    const file = path.join(d.cwd, ".mcp.json");
    write(file, `\uFEFF${JSON.stringify({ mcpServers: { marked: fake() } })}`);
    const s = session(d);
    expect((await reaches(s, "marked", "connected")).scope).toBe("project");
    expect((await addJson(d, "second", fake(), "--scope", "project")).code).toBe(0);
    expect(Object.keys(readJson(file).mcpServers as Msg)).toEqual(["marked", "second"]);
  });

  t("F1, X5: a plugin's servers come from its .mcp.json, wrapped or bare, and from its manifest's map, path or list", async () => {
    const d = dirs();
    const plugin = (name: string, mcp: unknown, listed: unknown): string => {
      const dir = path.join(d.root, "plugins", name);
      write(path.join(dir, ".claude-plugin", "plugin.json"), { name, version: "1.0.0", mcpServers: listed });
      write(path.join(dir, ".mcp.json"), mcp);
      write(path.join(dir, "more.json"), { mcpServers: { more: fake() } });
      return dir;
    };
    const wrapped = { mcpServers: { file: fake() } };
    const map = plugin("map", { file: fake() }, { manifest: fake() });
    const args = ["--plugin-dir", map, `--plugin-dir=${plugin("path", wrapped, "./more.json")}`, "--plugin-dir", plugin("list", wrapped, ["./more.json", { manifest: fake() }])];
    const expected = ["list:file", "list:manifest", "list:more", "map:file", "map:manifest", "path:file", "path:more"].map((n) => `plugin:${n}:connected`);
    const s = session(d, { args: [...args, "--setting-sources", "project"] });
    for (const n of expected) await reaches(s, n.replace(/:connected$/, ""), "connected");
    expect(await names(s)).toEqual(expected);
    const reloaded = (await s.request("reload_plugins")).response;
    expect((reloaded?.plugins as Msg[]).map((p) => p.name)).toEqual(["map", "path", "list"]);
    expect(await names(s)).toEqual(expected);

    // An installed plugin is read the same way.
    write(path.join(d.configDir, "plugins", "installed_plugins.json"), { version: 2, plugins: { "map@fixture-market": [{ scope: "user", installPath: map, version: "1.0.0" }] } });
    const installed = session(d);
    for (const n of ["plugin:map:file", "plugin:map:manifest"]) expect(await reaches(installed, n, "connected")).toMatchObject({ scope: "dynamic", source: "plugin" });
    expect(await names(installed)).toEqual(["plugin:map:file:connected", "plugin:map:manifest:connected"]);
  });

  t("F27: strict starts the --mcp-config servers only, and a reload adds none", async () => {
    const d = dirs();
    await addJson(d, "mine", fake(), "--scope", "user");
    mcpJson(d.cwd, { project: fake() });
    const s = session(d, { args: ["--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { given: fake() } })] });
    await reaches(s, "given", "connected");
    await s.request("reload_plugins");
    expect(await names(s)).toEqual(["given:connected"]);
    expect(await status(session(d, { args: ["--strict-mcp-config"] }))).toEqual([]);
  });

  t("F29: ${VAR} is expanded for a file's server and literal for a dynamic one, which is waited for", async () => {
    const d = dirs();
    const templated = { command: "npx", args: ["fixture-server", "${FIXTURE_VAR}"], env: { VALUE: "${FIXTURE_VAR}" } };
    mcpJson(d.cwd, { loaded: templated });
    const s = session(d, { extraEnv: { FIXTURE_VAR: "expanded" }, ext: { connectMs: 400 } });
    const sent = Date.now();
    await s.request("mcp_set_servers", { servers: { given: templated } });
    expect(Date.now() - sent).toBeGreaterThanOrEqual(390);
    expect(await row(s, "given")).toMatchObject({ status: "connected" });
    await reaches(s, "loaded", "connected");
    const definitions = Object.fromEntries(readStubStarts(d.configDir).map((r) => [r.name, r.definition]));
    expect(definitions.loaded).toMatchObject({ args: ["fixture-server", "expanded"], env: { VALUE: "expanded" } });
    expect(definitions.given).toMatchObject(templated);
  });

  t("F29: a connect slower than the limit answers CONNECT_TIMEOUT at the limit, not after the connect", async () => {
    const d = dirs();
    seedStubExt(d.configDir, { servers: { slow: { connectMs: 60_000 } } });
    const s = session(d, { ext: { connectTimeoutMs: 300 } });
    const sent = Date.now();
    const answer = (await s.request("mcp_set_servers", { servers: { slow: fake(), quick: fake() } })).response;
    expect(Date.now() - sent).toBeGreaterThanOrEqual(290);
    const error = 'MCP server "[redacted]" connection timed out after 300ms';
    expect(answer).toEqual({ added: ["slow", "quick"], removed: [], errors: { slow: error }, error_codes: { slow: "CONNECT_TIMEOUT" } });
    expect(await row(s, "slow")).toMatchObject({ status: "failed", error });
    expect((await row(s, "quick"))?.status).toBe("connected");
  });

  t("statuses come from the seed, from the address, or from a server that is really started", async () => {
    const d = dirs();
    const record = path.join(d.root, "real.txt");
    const server = path.join(d.root, "server.mjs");
    write(
      server,
      `import { appendFileSync } from "node:fs"; import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(record)}, process.env.VALUE + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l); if (m.id) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: m.method === "initialize" ? { serverInfo: { version: "9.9" } } : { tools: [{ name: "real" }] } })); }).on("close", () => process.exit(0));`,
    );
    seedStubExt(d.configDir, { servers: { seeded: { status: "failed", error: "no such host" }, tooled: { tools: ["search"], version: "3.1" }, slow: { status: "pending" } } });
    mcpJson(d.cwd, {
      seeded: fake(),
      tooled: fake(),
      slow: fake(),
      locked: remote("needs-auth.example.invalid"),
      real: { command: process.execPath, args: [server], env: { VALUE: "hello" } },
      missing: { command: path.join(d.root, "no-such-program") },
    });
    const s = session(d);
    expect(await reaches(s, "seeded", "failed")).toMatchObject({ error: "no such host" });
    expect(await reaches(s, "tooled", "connected")).toMatchObject({ serverInfo: { version: "3.1" }, tools: [{ name: "search" }] });
    await reaches(s, "locked", "needs-auth");
    await reaches(s, "missing", "failed");
    const real = await reaches(s, "real", "connected");
    expect(real).toMatchObject({ serverInfo: { version: "9.9" }, tools: [{ name: "real" }] });
    expect(Object.keys(real).sort()).toEqual(["config", "name", "scope", "serverInfo", "source", "status", "tools", "transport"]);
    expect(real.config).toEqual({ type: "stdio", command: process.execPath, args: [server] }); // the row leaves `env` out
    expect(readFileSync(record, "utf8")).toBe("hello\n");
    expect((await row(s, "slow"))?.status).toBe("pending");
    // Switching a server off answers when its process is gone.
    const { serverPid } = readStubStarts(d.configDir).find((r) => r.name === "real")!;
    expect(() => process.kill(serverPid!, 0)).not.toThrow();
    await s.request("mcp_toggle", { serverName: "real", enabled: false });
    expect(() => process.kill(serverPid!, 0)).toThrow();
  });
});

describe("changes under a running session", () => {
  t("F8, X1: a hold made live keeps a new server from starting, and lifts; a connected one stays connected", async () => {
    const d = dirs();
    mcpJson(d.cwd, { running: fake() });
    const s = session(d);
    await reaches(s, "running", "connected");
    mcpJson(d.cwd, { running: fake(), added: fake(), proof: fake() });
    await s.request("apply_flag_settings", { settings: { disabledMcpjsonServers: ["added", "running"] } });
    await s.request("reload_plugins");
    await reaches(s, "proof", "connected");
    expect(await names(s)).toEqual(["proof:connected", "running:connected"]);
    expect([startsOf(d, "added").length, startsOf(d, "running").length]).toEqual([0, 1]);
    // LF10: while a name is held, a reconnect does not find it and it goes on running.
    expect(await s.request("mcp_reconnect", { serverName: "running" })).toMatchObject({ error: "Server not found: running" });
    expect((await row(s, "running"))?.status).toBe("connected");

    // Off works on a held name, on does not, and the failed call changes nothing.
    expect((await s.request("mcp_toggle", { serverName: "running", enabled: false })).subtype).toBe("success");
    expect(await s.request("mcp_toggle", { serverName: "running", enabled: true })).toMatchObject({ error: "Server not found: running" });
    expect((await row(s, "running"))?.status).toBe("disabled");

    mcpJson(d.cwd, { running: fake("new"), added: fake(), proof: fake() });
    await s.request("apply_flag_settings", { settings: { disabledMcpjsonServers: [] } });
    await s.request("reload_plugins");
    await reaches(s, "added", "connected");
    // Off and on starts the definition the file has now.
    expect((await s.request("mcp_toggle", { serverName: "running", enabled: true })).subtype).toBe("success");
    expect(startsOf(d, "running")).toEqual(["v1", "new"]);
  });

  t("F9, LF14: a changed definition runs after a reconnect only; an entry gone from the file keeps running", async () => {
    const d = dirs();
    mcpJson(d.cwd, { api: fake("old"), gone: fake() });
    const s = session(d);
    await reaches(s, "api", "connected");
    await reaches(s, "gone", "connected");
    mcpJson(d.cwd, { api: fake("new") });
    await s.request("reload_plugins");
    expect(startsOf(d, "api")).toEqual(["old"]);
    expect(await names(s)).toEqual(["api:connected", "gone:connected"]);
    expect(await s.request("mcp_reconnect", { serverName: "api" })).toMatchObject({ subtype: "success" });
    expect(startsOf(d, "api")).toEqual(["old", "new"]);
    expect(await s.request("mcp_reconnect", { serverName: "gone" })).toMatchObject({ error: "Server not found: gone" });
    await s.request("mcp_toggle", { serverName: "gone", enabled: false });
    expect(await names(s)).toEqual(["api:connected", "gone:disabled"]);
  });

  t("F10: the calls answer during a turn; a reload can refuse a busy session or hold for its prompt cache", async () => {
    const d = dirs();
    await withPlugins(d);
    mcpJson(d.cwd, { api: fake() });
    const s = session(d);
    await reaches(s, "api", "connected");
    expect((await s.request("reload_plugins", { hold_on_cache_impact: true })).response).toMatchObject({ held: false });
    s.user("__stub_hang__");
    await s.until((o) => o.find((m) => m.type === "assistant"));
    for (const [subtype, body] of [["mcp_reconnect", {}], ["mcp_toggle", { enabled: false }], ["mcp_toggle", { enabled: true }]] as const) {
      expect(await s.request(subtype, { serverName: "api", ...body })).toMatchObject({ subtype: "success" });
    }
    for (const more of [{}, { hold_on_cache_impact: true }]) expect(await s.request("reload_plugins", { refuse_if_busy: true, ...more })).toMatchObject({ subtype: "error", error_code: "reload_plugins_busy" });
    expect((await s.request("mcp_set_servers", { servers: { approved: fake() } })).response).toMatchObject({ added: ["approved"] });
    expect((await row(s, "approved"))?.status).toBe("connected");
    expect(s.results()).toEqual([]);
    await s.request("interrupt");
    await s.result();

    const installed = await cli(d, ["plugin", "install", "tickets@fixture-market", "--json"]);
    expect(installed.code).toBe(0);
    const held = (await s.request("reload_plugins", { hold_on_cache_impact: true, refuse_if_busy: true })).response;
    expect(held).toMatchObject({ held: true, cache_impact: { mcp_servers_added: ["plugin:tickets:api"], mcp_servers_removed: [] } });
    expect(await row(s, "plugin:tickets:api")).toBeUndefined();
    expect((await s.request("reload_plugins")).response).not.toHaveProperty("held");
    await reaches(s, "plugin:tickets:api", "connected");
  });

  t("F11: a server added or removed with `claude mcp` reaches a session with its next reload", async () => {
    const d = dirs();
    const s = session(d);
    expect(await status(s)).toEqual([]);
    expect(await addJson(d, "api", fake(), "--scope", "user")).toMatchObject({ code: 0, stdout: "Added stdio MCP server api to user config\n" });
    expect(await status(s)).toEqual([]);
    await s.request("reload_plugins");
    expect((await reaches(s, "api", "connected")).scope).toBe("user");
    expect((await cli(d, ["mcp", "remove", "api", "--scope", "user"])).code).toBe(0);
    expect(await names(s)).toEqual(["api:connected"]);
    await s.request("reload_plugins");
    expect(await status(s)).toEqual([]);
  });

  t("F12: a sign-in and an on/off made in one session reach another only when that one calls", async () => {
    const d = dirs();
    await addJson(d, "locked", remote("needs-auth.example.invalid"), "--scope", "user");
    await addJson(d, "api", fake(), "--scope", "user");
    const [a, b] = [session(d, { ext: { authDoneMs: 20 } }), session(d)];
    for (const s of [a, b]) {
      await reaches(s, "locked", "needs-auth");
      await reaches(s, "api", "connected");
    }
    await a.request("mcp_authenticate", { serverName: "locked" });
    await reaches(a, "locked", "connected");
    await a.request("mcp_toggle", { serverName: "api", enabled: false });
    await b.request("reload_plugins");
    expect(await names(b)).toEqual(["api:connected", "locked:needs-auth"]);
    expect(await b.request("mcp_reconnect", { serverName: "locked" })).toMatchObject({ subtype: "success" });
    expect(await b.request("mcp_reconnect", { serverName: "api" })).toMatchObject({ error: "Server status: disabled" });
    expect(await names(b)).toEqual(["api:disabled", "locked:connected"]);
  });

  t("F13: on/off and a local-scope server made in a worktree are kept under the main checkout", async () => {
    const d = dirs();
    const { main, tree } = checkouts(d);
    mcpJson(tree, { intree: fake() });
    const s = session(d, { cwd: tree });
    await reaches(s, "intree", "connected");
    await s.request("mcp_set_servers", { servers: { dyn: fake() } });
    for (const serverName of ["intree", "dyn"]) await s.request("mcp_toggle", { serverName, enabled: false });
    const added = await cli(d, ["mcp", "add-json", "mine", "-"], { stdin: JSON.stringify(fake()), cwd: tree });
    expect(added.stdout).toBe("Added stdio MCP server mine to local config\n");
    expect(Object.keys(claudeJson(d).projects as Msg)).toEqual([main]);
    expect((claudeJson(d).projects as Msg)[main]).toMatchObject({ disabledMcpServers: ["intree", "dyn"], mcpServers: { mine: fake() } });
    const next = session(d, { cwd: tree });
    expect((await reaches(next, "mine", "connected")).scope).toBe("local");
    expect((await row(next, "intree"))?.status).toBe("disabled");
    expect(startsOf(d, "intree")).toHaveLength(1);
  });
});

describe("MCP sign-in (F14)", () => {
  const stateOf = (answer: Msg | undefined): string => new URL(String(answer?.authUrl)).searchParams.get("state") ?? "";

  t("an address on a test host, then the pasted callback and a reconnect; signing out needs a sign-in again", async () => {
    const d = dirs();
    mcpJson(d.cwd, { locked: remote("needs-auth.example.invalid") });
    const s = session(d);
    await reaches(s, "locked", "needs-auth");
    const answer = (await s.request("mcp_authenticate", { serverName: "locked" })).response;
    expect(answer).toMatchObject({ callbackExpected: true, requiresUserAction: true });
    expect(new URL(String(answer?.authUrl)).hostname).toEndWith(".invalid");
    const submit = (query: string) => s.request("mcp_oauth_callback_url", { serverName: "locked", callbackUrl: `http://localhost:41999/callback?${query}` });
    expect((await submit(`state=${stateOf(answer)}`)).error).toStartWith("Invalid callback URL: missing authorization code");
    expect((await submit("code=1&state=other")).error).toStartWith("Callback URL not accepted: it belongs to a different sign-in attempt");
    expect(await submit(`code=1&state=${stateOf(answer)}`)).toMatchObject({ subtype: "success" });
    expect((await row(s, "locked"))?.status).toBe("needs-auth");
    expect(await s.request("mcp_reconnect", { serverName: "locked" })).toMatchObject({ subtype: "success" });
    await s.request("mcp_clear_auth", { serverName: "locked" });
    await reaches(s, "locked", "needs-auth");
    expect((await submit("code=1&state=x")).error).toBe("No active OAuth flow for server: locked");
  });

  t("refused on a server that is off and on a stdio one; a connector expects no callback here", async () => {
    const d = dirs();
    seedStubExt(d.configDir, { connectors: [{ ...CONNECTOR, status: "needs-auth" }] });
    mcpJson(d.cwd, { locked: remote("needs-auth.example.invalid"), local: fake() });
    const s = session(d, { ext: { authDoneMs: 10 } });
    await reaches(s, "locked", "needs-auth");
    await s.request("mcp_toggle", { serverName: "locked", enabled: false });
    expect((await s.request("mcp_authenticate", { serverName: "locked" })).error).toContain("enable it in /mcp before authenticating");
    expect((await s.request("mcp_authenticate", { serverName: "local" })).error).toBe('Server type "stdio" does not support OAuth authentication');
    expect((await s.request("mcp_authenticate", { serverName: CONNECTOR.name })).response).toMatchObject({ callbackExpected: false, requiresUserAction: true });
    // The account is signed in, and the row still does not know.
    await until("the connector's sign-in", () => (readJson(path.join(d.configDir, ".stub-ext.json")).auth as Msg | undefined)?.[CONNECTOR.name] === "in");
    expect((await row(s, CONNECTOR.name))?.status).toBe("needs-auth");
    await s.request("mcp_reconnect", { serverName: CONNECTOR.name });
    expect((await row(s, CONNECTOR.name))?.status).toBe("connected");
  });
});

describe("which definition a finished MCP sign-in connects (not measured: a knob)", () => {
  const next = { type: "http", url: "https://needs-auth.example.invalid/next" };
  for (const [knob, wanted] of [[undefined, "https://needs-auth.example.invalid/mcp"], ["old", "https://needs-auth.example.invalid/mcp"], ["current", next.url]] as const) {
    t(`${knob ?? "by default"}: the definition changed while the sign-in was open, and ${wanted.endsWith("/next") ? "the one the files give now" : "the one it was started for"} connects`, async () => {
      const d = dirs();
      mcpJson(d.cwd, { locked: remote("needs-auth.example.invalid") });
      const s = session(d, { ext: { authDoneMs: 150 }, ...(knob === undefined ? {} : { extraEnv: { CLAUDE_STUB_EXT_AUTH_CONNECTS: knob } }) });
      await reaches(s, "locked", "needs-auth");
      expect((await s.request("mcp_authenticate", { serverName: "locked" })).response).toMatchObject({ callbackExpected: true });
      mcpJson(d.cwd, { locked: next });
      await reaches(s, "locked", "connected");
      expect(startsOf(d, "locked").at(-1)).toBe(wanted);
    });
  }

  t("current: a name the files no longer give is not connected", async () => {
    const d = dirs();
    mcpJson(d.cwd, { locked: remote("needs-auth.example.invalid") });
    // Long enough for the file to be changed before the sign-in is done, on a busy computer too.
    const s = session(d, { ext: { authDoneMs: 500 }, extraEnv: { CLAUDE_STUB_EXT_AUTH_CONNECTS: "current" } });
    await reaches(s, "locked", "needs-auth");
    const before = startsOf(d, "locked").length;
    await s.request("mcp_authenticate", { serverName: "locked" });
    mcpJson(d.cwd, {});
    const seed = path.join(d.configDir, ".stub-ext.json");
    await until("the sign-in to finish", () => existsSync(seed) && (readJson(seed).auth as Msg | undefined)?.locked === "in");
    await new Promise((r) => setTimeout(r, 50));
    expect(startsOf(d, "locked")).toHaveLength(before);
    expect((await row(s, "locked"))?.status).toBe("needs-auth");
  });
});

describe("listings and settings", () => {
  t("F16, F19, F20: rules of the worktree and the main checkout, read again on every call", async () => {
    const d = dirs();
    const { main, tree } = checkouts(d);
    const user = path.join(d.configDir, "settings.json");
    write(user, { permissions: { allow: ["Bash(ls:*)"], additionalDirectories: ["/extra"] } });
    write(path.join(tree, ".claude", "settings.local.json"), { permissions: { deny: ["WebFetch"] } });
    write(path.join(main, ".claude", "settings.local.json"), { permissions: { ask: ["Edit"] } });
    const s = session(d, { cwd: tree });
    const state = async (): Promise<Msg> => (await s.request("list_permission_rules")).response?.state as Msg;
    const rules = async (): Promise<string[]> => ((await state()).rules as Msg[]).map((r) => `${String(r.source)} ${String(r.behavior)} ${String(r.rule)} ${String(r.editability)}`);
    expect(await rules()).toEqual(["userSettings allow Bash(ls:*) persistent", "localSettings ask Edit persistent", "localSettings deny WebFetch persistent"]);
    expect(await state()).toMatchObject({ workspaceDirectories: [{ path: "/extra", source: "localSettings" }], originalCwd: tree, managedOnly: false, fileReach: { userSettings: [], projectSettings: [] } });
    expect(((await state()).rules as Msg[]).map((r) => Object.keys(r.description as Msg))).toEqual([["prefix", "emphasis"], ["prefix", "emphasis", "suffix"], ["prefix", "emphasis", "suffix"]]);
    write(user, { permissions: { allow: ["Read"] } });
    await until("the edit to show", async () => (await rules()).includes("userSettings allow Read persistent"));
  });

  t("R2-S12: the main checkout's local file wins a key the worktree's own sets too, as measured on claude 2.1.352", async () => {
    const d = dirs();
    const { main, tree } = checkouts(d);
    for (const name of ["alpha", "beta", "gamma"]) write(path.join(d.configDir, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\nText\n`);
    write(path.join(main, ".claude", "settings.local.json"), { skillOverrides: { alpha: "off", gamma: "off" }, permissions: { deny: ["Bash(main:*)"], ask: ["Read(main)"] } });
    write(path.join(tree, ".claude", "settings.local.json"), { skillOverrides: { alpha: "name-only", beta: "off" }, permissions: { deny: ["Bash(tree:*)"], ask: ["Read(tree)"] } });
    const s = session(d, { cwd: tree });
    const states = async (): Promise<Msg> =>
      Object.fromEntries(((await s.request("get_skills_dialog")).response?.skills as Msg[]).map((k) => [String(k.name), String(k.state)]));
    expect(await states()).toEqual({ alpha: "off", beta: "off", gamma: "off" });
    write(path.join(main, ".claude", "settings.local.json"), { skillOverrides: { alpha: "name-only" } });
    write(path.join(tree, ".claude", "settings.local.json"), { skillOverrides: { alpha: "off" } });
    expect(await states()).toEqual({ alpha: "name-only", beta: "on", gamma: "on" });
    // Rules of the two files are listed per behavior, the worktree's first (measured the same way).
    write(path.join(main, ".claude", "settings.local.json"), { permissions: { deny: ["Bash(main:*)"], ask: ["Read(main)"] } });
    write(path.join(tree, ".claude", "settings.local.json"), { permissions: { deny: ["Bash(tree:*)"], ask: ["Read(tree)"] } });
    const rules = (((await s.request("list_permission_rules")).response?.state as Msg).rules as Msg[]).map((r) => `${String(r.behavior)} ${String(r.rule)}`);
    expect(rules).toEqual(["ask Read(tree)", "ask Read(main)", "deny Bash(tree:*)", "deny Bash(main:*)"]);
  });

  t("R2-S11: project skills of every folder up to the checkout's top level; outside git up to the home folder", async () => {
    const d = dirs();
    const { main } = checkouts(d);
    const skill = (folder: string, name: string): void => write(path.join(folder, ".claude", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: x\n---\nText\n`);
    const pkg = path.join(main, "pkg");
    skill(d.root, "above");
    skill(main, "top");
    skill(pkg, "near");
    const names = async (cwd: string, extraEnv?: Record<string, string>): Promise<string[]> =>
      ((await session(d, { cwd, ...(extraEnv ? { extraEnv } : {}) }).request("get_skills_dialog")).response?.skills as Msg[]).map((k) => `${String(k.name)} ${String(k.source)}`);
    expect(await names(pkg)).toEqual(["near project", "top project"]);
    // `work` is no repository: its parent is read, unless it is the home folder.
    skill(d.cwd, "here");
    expect(await names(d.cwd)).toEqual(["here project", "above project"]);
    expect(await names(d.cwd, { HOME: d.root })).toEqual(["here project"]);
  });

  t("F19: the rules lag behind an edit by the knob's time, hooks and skills do not", async () => {
    const d = dirs();
    const user = path.join(d.configDir, "settings.json");
    const edit = (n: number): void => write(user, { permissions: { allow: [`Rule${n}`] }, hooks: { Stop: [{ hooks: [{ type: "command", command: `true ${n}` }] }] } });
    edit(1);
    const s = session(d, { ext: { rulesLagMs: 1500 } });
    const rules = async (): Promise<unknown[]> => ((((await s.request("list_permission_rules")).response?.state as Msg).rules) as Msg[]).map((r) => r.rule);
    const hooks = async (): Promise<unknown[]> => ((await s.request("get_hooks_listing")).response?.hooks as Msg[]).map((h) => h.commandText);
    expect(await rules()).toEqual(["Rule1"]); // the state at launch does not lag
    const at = Date.now();
    edit(2);
    expect(await hooks()).toEqual(["true 2"]);
    expect(await rules()).toEqual(["Rule1"]);
    await until("the rule to show", async () => (await rules()).includes("Rule2"));
    expect(Date.now() - at).toBeGreaterThanOrEqual(1490);
  });

  t("F17, F19: hooks, skills and status; disabled hooks are listed as disabled and none is recorded as run", async () => {
    const d = dirs();
    await withPlugins(d, "notes", "reports");
    const user = path.join(d.configDir, "settings.json");
    const settings = { ...readJson(user), hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "true mine", timeout: 5 }] }] } };
    write(user, settings);
    write(path.join(d.cwd, ".claude", "skills", "deploy", "SKILL.md"), "---\nname: Deploy\ndescription: Ships it\n---\nText\n");
    const s = session(d, { settings: { disableAllHooks: true } });
    const hooks = (await s.request("get_hooks_listing")).response!;
    expect(hooks.hooks).toMatchObject([
      { event: "UserPromptSubmit", matcher: "", source: "userSettings", type: "command", commandText: "true mine", timeout: 5, disabled: true, editable: { matcher: "", config: { command: "true mine" } } },
      { event: "Stop", source: "pluginHook", pluginName: "reports", commandText: "true reports-hook", disabled: true },
    ]);
    expect((hooks.hooks as Msg[])[1]).not.toHaveProperty("editable");
    expect(hooks.policy).toMatchObject({ allDisabled: true });
    expect(hooks.events).toMatchObject([{ name: "UserPromptSubmit", hookCount: 1 }, { name: "Stop", hookCount: 1 }]);
    expect(hooks.eventCatalog).toHaveLength(35);
    expect((hooks.eventCatalog as Msg[])[0]).toEqual({ name: "PreToolUse", summary: "Before tool execution", supportsMatcher: true });
    const skills = async (): Promise<string[]> => ((await s.request("get_skills_dialog")).response?.skills as Msg[]).map((k) => `${String(k.name)} ${String(k.source)} ${String(k.state)} ${String(k.advertised)}`);
    // claude 2.1.352 names the account's and the repository's skills `user` and `project`.
    expect(await skills()).toEqual(["deploy project on true", "notes:take-notes plugin on true"]);
    write(user, { ...settings, skillOverrides: { deploy: "off" } });
    expect(await skills()).toContain("deploy project off false");
    expect(((await s.request("reload_skills")).response?.skills as Msg[]).map((k) => k.name)).toEqual(["notes:take-notes"]);
    const sections = (await s.request("get_status")).response?.sections as Array<{ title: string; rows: Msg[] }>;
    expect(sections[0]).toMatchObject({ title: "Session", rows: [{ label: "Version", value: "2.1.350" }, { label: "Session ID" }, { label: "cwd", value: d.cwd }, { label: "Login method" }] });

    const loud = session(d);
    for (const x of [s, loud]) {
      x.user("hello");
      await x.result();
    }
    const ran = readStubExtEvents(d.configDir).filter((e) => e.event === "hook");
    expect(ran.map((e) => [e.pid, e.hookEvent, e.command])).toEqual([[loud.pid, "UserPromptSubmit", "true mine"]]);
  });

  t("F15: an unknown request, or one the knob names, is not supported", async () => {
    const s = session(dirs(), { ext: { unsupported: ["get_status", "reload_plugins"] } });
    for (const subtype of ["get_status", "reload_plugins", "no_such_request"]) {
      expect(await s.request(subtype)).toMatchObject({ subtype: "error", error: `Unsupported control request subtype: ${subtype}`, error_code: "unsupported_request" });
    }
    expect((await s.request("get_skills_dialog")).subtype).toBe("success");
    const old = session(dirs(), { ext: { unsupported: "all" }, env: { version: "2.1.300" } });
    expect((await old.request("mcp_status")).error).toStartWith("Unsupported control request subtype");
    expect((await old.request("initialize")).response).toMatchObject({ claude_code_version: "2.1.300" });
  });

  t("F18: update_settings refuses permissions, hooks and skillOverrides", async () => {
    const s = session(dirs());
    for (const key of ["permissions", "hooks", "skillOverrides"]) expect((await s.request("update_settings", { source: "userSettings", settings: { [key]: {} } })).error).toContain(key);
    expect((await s.request("update_settings", { source: "userSettings", settings: { model: "x" } })).subtype).toBe("success");
  });

  t("F17: account sign-in ends with the code, with the knob, or refused", async () => {
    const d = dirs();
    seedStubExt(d.configDir, { account: { email: "someone@example.invalid", loggedIn: false } });
    const s = session(d);
    expect((await s.request("initialize")).response?.account).toEqual({});
    expect((await s.request("claude_oauth_wait_for_completion")).error).toBe("No active claude_authenticate flow");
    const begin = async (): Promise<string> => {
      const r = (await s.request("claude_authenticate", { loginWithClaudeAi: true })).response!;
      for (const url of [r.manualUrl, r.automaticUrl]) expect(new URL(String(url)).hostname).toEndWith(".invalid");
      return new URL(String(r.manualUrl)).searchParams.get("state")!;
    };
    const state = await begin();
    expect((await s.request("claude_oauth_callback", { authorizationCode: "1", state: "other" })).subtype).toBe("error");
    const wait = s.request("claude_oauth_wait_for_completion");
    await s.request("claude_oauth_callback", { authorizationCode: "bad-code", state });
    expect((await wait).error).toStartWith("Token exchange failed");
    const second = await begin();
    await s.request("claude_oauth_callback", { authorizationCode: "1", state: second });
    expect((await s.request("claude_oauth_wait_for_completion")).subtype).toBe("success");
    expect((await session(d).request("initialize")).response?.account).toEqual({ email: "someone@example.invalid" });
    expect(await cli(d, ["auth", "status"])).toMatchObject({ code: 0, json: { loggedIn: true, email: "someone@example.invalid" } });
  });

  t("F25: a session with no persistence writes no session file, can be told to fail, and is recorded", async () => {
    const d = dirs();
    const sessionId = crypto.randomUUID();
    const s = session(d, { args: ["--session-id", sessionId, "--no-session-persistence"] });
    s.user("not kept");
    await s.result();
    expect(existsSync(transcriptPath(d.cwd, sessionId, { CLAUDE_CONFIG_DIR: d.configDir }))).toBe(false);
    const events = readStubExtEvents(d.configDir);
    expect(events.map((e) => e.event)).toEqual(["session", "prompt"]);
    expect(events[0]).toMatchObject({ persist: false, hooksDisabled: false, sessionId, cwd: d.cwd });
    const failing = session(d, { args: ["--no-session-persistence"], ext: { probeFail: true } });
    expect(await failing.exited).toBe(1);
    const kept = session(d, { args: ["--session-id", sessionId], ext: { probeFail: true } });
    kept.user("kept");
    await kept.result();
    expect(readTranscript(transcriptPath(d.cwd, sessionId, { CLAUDE_CONFIG_DIR: d.configDir })).length).toBeGreaterThan(0);
    expect(readStubExtEvents(d.configDir).filter((e) => e.event === "session-file")).toHaveLength(1);
  });

  t("a server's question reaches the host with no turn, and the answer is recorded", async () => {
    const d = dirs();
    const elicitFile = path.join(d.root, "ask.json");
    const s = session(d, { ext: { elicitFile } });
    await s.request("initialize");
    write(`${elicitFile}.tmp`, { mcp_server_name: "api", message: "Which project?", mode: "form", requested_schema: { type: "object" } });
    cpSync(`${elicitFile}.tmp`, elicitFile);
    const ask = await s.until((o) => o.find((m) => m.type === "control_request"));
    expect(ask.request).toMatchObject({ subtype: "elicitation", mcp_server_name: "api", message: "Which project?" });
    s.send({ type: "control_response", response: { subtype: "success", request_id: ask.request_id, response: { action: "decline" } } });
    const answer = await until("the answer", () => readStubExtEvents(d.configDir).find((e) => e.event === "elicitation-answer"));
    expect(answer).toMatchObject({ server: "api", answer: { action: "decline" } });
  });
});

describe("claude mcp", () => {
  t("F21: the definition comes on stdin; one given as an argument, like a header, is refused", async () => {
    const d = dirs();
    const def = { type: "http", url: "https://api.example.invalid/mcp", headers: { "X-Key": "planted-secret" } };
    const bad = await cli(d, ["mcp", "add-json", "api", JSON.stringify(def), "--scope", "user"]);
    expect([bad.code, bad.stderr.includes("as an argument")]).toEqual([1, true]);
    expect((await cli(d, ["mcp", "add", "--transport", "http", "-H", "X-Key: planted-secret", "api", "https://api.example.invalid/mcp"])).code).toBe(1);
    expect(existsSync(path.join(d.configDir, ".claude.json"))).toBe(false);
    expect((await addJson(d, "api", def, "--scope", "user")).code).toBe(0);
    expect(claudeJson(d).mcpServers).toEqual({ api: def });
    expect((await cli(d, ["mcp", "add", "plain", "--", "npx", "-y", "server"])).code).toBe(0);
    expect((await cli(d, ["mcp", "list"])).stdout).toContain("plain: npx -y server - Connected");
    // The record keeps argv as it was, so a secret in one shows; what came on stdin is only "there was something".
    const commands = readStubCommands(d.configDir);
    expect(commands.map((c) => JSON.stringify(c).includes("planted-secret"))).toEqual([true, true, false, false, false]);
    expect(commands[2]).toMatchObject({ argv: ["mcp", "add-json", "api", "-", "--scope", "user"], cwd: d.cwd, stdin: true });
  });

  t("F30: stdin is refused inside a Claude Code session, which CLAUDE_CODE_CHILD_SESSION marks", async () => {
    const d = dirs();
    const run = (env: Record<string, string>) => cli(d, ["mcp", "add-json", "api", "-", "--scope", "user"], { stdin: JSON.stringify(fake()), env });
    const refused = await run({ CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1" });
    expect([refused.code, refused.stderr.includes("refused inside a Claude Code session")]).toEqual([1, true]);
    expect((await run({ CLAUDECODE: "1" })).code).toBe(0);
    expect(readStubCommands(d.configDir).map((c) => c.envNames.includes("CLAUDE_CODE_CHILD_SESSION"))).toEqual([true, false]);
  });

  t("F31: a name that exists is refused; the client secret is read from the environment and not stored", async () => {
    const d = dirs();
    const def = { type: "http", url: "https://api.example.invalid/mcp" };
    const add = (env: Record<string, string>) => cli(d, ["mcp", "add-json", "api", "-", "--scope", "user", "--client-secret"], { stdin: JSON.stringify(def), env });
    expect((await add({})).stderr).toContain("Set MCP_CLIENT_SECRET env var instead");
    expect((await add({ MCP_CLIENT_SECRET: "planted-secret" })).code).toBe(0);
    for (const file of [".claude.json", ".stub-ext.json", ".stub-ext-commands.jsonl"]) expect(readFileSync(path.join(d.configDir, file), "utf8")).not.toContain("planted-secret");
    expect(await addJson(d, "api", def, "--scope", "user")).toMatchObject({ code: 1, stderr: "MCP server api already exists in user config\n" });
    expect((await addJson(d, "api", def, "--scope", "project")).code).toBe(0); // another scope is another server
    expect((await cli(d, ["mcp", "remove", "api"])).stderr).toContain("exists in multiple scopes: user, project");
  });

  t("F24: login needs a terminal, list calls everything connected, and get starts the server", async () => {
    const d = dirs();
    await addJson(d, "broken", { command: "/no/such/program" }, "--scope", "user");
    expect((await cli(d, ["mcp", "login", "broken"])).code).toBe(1);
    expect((await cli(d, ["mcp", "list"])).stdout).toContain("broken: /no/such/program - Connected");
    expect(readStubStarts(d.configDir)).toEqual([]);
    expect((await cli(d, ["mcp", "get", "broken"])).code).toBe(0);
    expect(readStubStarts(d.configDir)).toHaveLength(1);
  });

  t("add --web gives the account a connector; the knob makes any command fail, with what it read in the text", async () => {
    const d = dirs();
    expect((await cli(d, ["mcp", "add", "--web", "acme", "http://127.0.0.1:1/mcp"])).code).toBe(1);
    expect((await cli(d, ["mcp", "add", "--web", "acme", "https://acme.example.invalid/mcp"])).code).toBe(0);
    expect(await reaches(session(d), "claude.ai acme", "needs-auth")).toMatchObject({ scope: "claudeai" });
    expect((await cli(d, ["mcp", "remove", "claude.ai acme"])).stderr).toContain("claude.ai connectors");
    const ext = { cliFail: { "mcp add --web": "no browser", "mcp add-json": "cannot store {stdin}" } };
    expect(await cli(d, ["mcp", "add", "--web", "more", "https://more.example.invalid/mcp"], { ext })).toMatchObject({ code: 1, stderr: "no browser\n" });
    expect((await cli(d, ["mcp", "add-json", "api", "-"], { ext, stdin: "planted" })).stderr).toBe("cannot store planted\n");
  });

  t("two commands at once both keep their change", async () => {
    const d = dirs();
    const all = ["a", "b", "c", "d"];
    expect((await Promise.all(all.map((n) => addJson(d, n, fake(), "--scope", "user")))).map((r) => r.code)).toEqual([0, 0, 0, 0]);
    expect(Object.keys(claudeJson(d).mcpServers as Msg).sort()).toEqual(all);
  });
});

describe("claude plugin", () => {
  t("F22: the JSON of every command, and what a session loads after each", async () => {
    const d = dirs();
    const plugin = (...args: string[]): Promise<Cli> => cli(d, ["plugin", ...args, "--json"]);
    expect(await plugin("marketplace", "add", STUB_MARKETPLACE)).toMatchObject({ code: 0, json: { command: "marketplace-add", outcome: "ok", marketplace: "fixture-market" } });
    expect((await plugin("marketplace", "list")).json).toMatchObject([{ name: "fixture-market", source: "directory", path: realpathSync(STUB_MARKETPLACE) }]);
    expect(await plugin("install", "nothing@fixture-market")).toMatchObject({ code: 1, json: { command: "install", outcome: "failed", failureCode: "not_found" } });
    expect(await plugin("install", "notes@fixture-market")).toMatchObject({ code: 0, json: { command: "install", outcome: "ok", pluginId: "notes@fixture-market", scope: "user" } });
    expect((await plugin("install", "reports@fixture-market", "--scope", "project")).json).toMatchObject({ scope: "project", unsetOptionCount: 2 });
    const list = (await plugin("list", "--available")).json as { installed: Msg[]; available: Msg[] };
    expect(list.installed).toMatchObject([
      { id: "notes@fixture-market", version: "1.0.0", scope: "user", enabled: true },
      { id: "reports@fixture-market", scope: "project", enabled: true, projectPath: d.cwd, hasUserConfig: true },
      { id: "cc-plugin-agents-md@builtin", version: "unknown", defaultEnabled: true },
      { id: "cc-plugin-verbs@builtin" },
    ]);
    expect(list.installed[2]).not.toHaveProperty("installPath");
    expect(list.available.map((a) => a.pluginId)).toEqual(["tickets@fixture-market", "built@fixture-market"]);
    expect((await plugin("list")).json).toHaveLength(4);
    expect((await plugin("details", "notes@fixture-market")).stderr).toBe("error: unknown option '--json'\n");
    expect((await cli(d, ["plugin", "details", "notes@fixture-market"])).stdout).toContain("Version: 1.0.0");

    const s = session(d);
    const loaded = async (): Promise<unknown[]> => ((await s.request("reload_plugins")).response?.plugins as Msg[]).map((p) => p.source);
    expect(await loaded()).toEqual(["notes@fixture-market", "reports@fixture-market"]);
    expect((await plugin("disable", "notes@fixture-market", "--scope", "project")).json).toMatchObject({ outcome: "failed", failureCode: "not_installed_at_scope" });
    expect((await plugin("disable", "notes@fixture-market")).json).toMatchObject({ outcome: "ok", scope: "user" });
    expect(await loaded()).toEqual(["reports@fixture-market"]);
    expect((await plugin("enable", "notes@fixture-market")).code).toBe(0);
    expect((await plugin("uninstall", "notes@fixture-market")).json).toMatchObject({ outcome: "ok" });
    expect((await plugin("marketplace", "remove", "fixture-market")).json.message).toContain("Also uninstalled 1 plugin from this marketplace:\n  reports@fixture-market");
    expect(await loaded()).toEqual([]);
    expect((await plugin("list", "--available")).json).toMatchObject({ installed: [{ id: "cc-plugin-agents-md@builtin" }, { id: "cc-plugin-verbs@builtin" }], available: [] });
  });

  t("marketplace add declares it in the file of its scope; remove clears every scope the folder sees, and only those", async () => {
    const d = dirs();
    const elsewhere = path.join(d.root, "elsewhere");
    write(path.join(elsewhere, "x"), "");
    const files = {
      user: path.join(d.configDir, "settings.json"),
      project: path.join(d.cwd, ".claude", "settings.json"),
      local: path.join(d.cwd, ".claude", "settings.local.json"),
    };
    const declared = (): string[] =>
      Object.entries(files).flatMap(([scope, f]) => (existsSync(f) && "fixture-market" in (JSON.parse(readFileSync(f, "utf8")).extraKnownMarketplaces ?? {}) ? [scope] : []));
    const market = (args: string[], cwd = d.cwd) => cli(d, ["plugin", "marketplace", ...args, "--json"], { cwd });
    const add = (scope: string) => market(["add", STUB_MARKETPLACE, "--scope", scope]);
    const known = async () => ((await market(["list"])).json as unknown as Msg[]).length;

    await add("project");
    expect(declared()).toEqual(["project"]);
    await add("local");
    await add("user");
    expect(declared()).toEqual(["user", "project", "local"]);
    await market(["remove", "fixture-market", "--scope", "local"]);
    expect(declared()).toEqual(["user", "project"]);
    expect(await market(["remove", "fixture-market"])).toMatchObject({ code: 0, json: { outcome: "ok" } });
    expect(declared()).toEqual([]);
    expect(JSON.parse(readFileSync(files.project, "utf8"))).toEqual({ extraKnownMarketplaces: {} });
    expect(await known()).toBe(0);

    await add("project");
    expect(await market(["remove", "fixture-market"], elsewhere)).toMatchObject({ code: 0, json: { outcome: "ok" } });
    expect(await known()).toBe(0);
    expect(declared()).toEqual(["project"]);
  });

  t("update: the same version, then a newer one", async () => {
    const d = dirs();
    const market = path.join(d.root, "market");
    cpSync(STUB_MARKETPLACE, market, { recursive: true });
    seedStubExt(d.configDir, { marketplaces: { "acme/market": market } });
    await cli(d, ["plugin", "marketplace", "add", "acme/market"]);
    await cli(d, ["plugin", "install", "notes@fixture-market"]);
    const update = async (): Promise<string> => String((await cli(d, ["plugin", "update", "notes@fixture-market", "--json"])).json.message);
    expect(await update()).toContain("already at the latest version (1.0.0)");
    const manifest = path.join(market, "plugins", "notes", ".claude-plugin", "plugin.json");
    write(manifest, { ...readJson(manifest), version: "1.1.0" });
    expect(await update()).toContain("already at the latest"); // the account has its own copy of the catalog
    expect((await cli(d, ["plugin", "marketplace", "update", "fixture-market", "--json"])).json).toMatchObject({ command: "marketplace-update", outcome: "ok" });
    expect(await update()).toContain("from 1.0.0 to 1.1.0");
  });

  t("update says whether there was something newer: updateOutcome already_up_to_date, as 2.1.352 reports it, then updated (NOT MEASURED)", async () => {
    const d = dirs();
    const market = path.join(d.root, "market");
    cpSync(STUB_MARKETPLACE, market, { recursive: true });
    await cli(d, ["plugin", "marketplace", "add", market]);
    await cli(d, ["plugin", "install", "notes@fixture-market"]);
    const update = async (): Promise<Msg> => (await cli(d, ["plugin", "update", "notes@fixture-market", "--json"])).json;
    expect(await update()).toMatchObject({ outcome: "ok", updateOutcome: "already_up_to_date", oldVersion: "1.0.0", newVersion: "1.0.0" });
    const manifest = path.join(market, "plugins", "notes", ".claude-plugin", "plugin.json");
    write(manifest, { ...readJson(manifest), version: "1.1.0" });
    expect(await update()).toMatchObject({ outcome: "ok", updateOutcome: "updated", oldVersion: "1.0.0", newVersion: "1.1.0" });
    expect(await update()).toMatchObject({ updateOutcome: "already_up_to_date" });
  });

  t("marketplace remove takes every plugin from it along, another repository's too, with their options and secrets, and says so in Claude's words", async () => {
    const d = dirs();
    const other = path.join(d.root, "other-repo");
    write(path.join(other, "x"), "");
    await withPlugins(d, "notes");
    expect((await cli(d, ["plugin", "install", "reports@fixture-market", "--scope", "project", "--json"], { cwd: other })).code).toBe(0);
    const configure = (stdin: string) => cli(d, ["plugin", "configure", "reports@fixture-market", "--values-stdin", "--json"], { stdin, cwd: other });
    expect((await configure(JSON.stringify({ region: "north", apiToken: "planted-secret" }))).code).toBe(0);
    const removed = await cli(d, ["plugin", "marketplace", "remove", "fixture-market", "--json"]);
    expect(removed.json).toMatchObject({ outcome: "ok" });
    expect(removed.json.message).toBe([
      "Successfully removed marketplace: fixture-market",
      "Also uninstalled 2 plugins from this marketplace:",
      "  notes@fixture-market",
      "  reports@fixture-market",
      "The removal also deletes their saved options, secrets and data where it can.",
      "To use a plugin again, add the marketplace back and reinstall the plugin.",
    ].join("\n"));
    expect(readJson(path.join(d.configDir, "settings.json")).pluginConfigs).toEqual({});
    expect(readJson(path.join(d.configDir, ".stub-ext.json")).pluginSecrets).toEqual({});
    expect((await cli(d, ["plugin", "list", "--json"], { cwd: other })).json).toHaveLength(2); // the two built-in rows
  });

  t("configure: an empty value takes the saved one away, a secret one and a required one too (configureBlank clears, NOT MEASURED)", async () => {
    const d = dirs();
    await withPlugins(d, "reports");
    const configure = (stdin?: string, env?: Record<string, string>): Promise<Cli> =>
      cli(d, ["plugin", "configure", "reports@fixture-market", ...(stdin === undefined ? [] : ["--values-stdin"]), "--json"], { stdin, env });
    await configure(JSON.stringify({ region: "north", apiToken: "planted-secret" }));
    expect((await configure(JSON.stringify({ apiToken: "" }))).json).toMatchObject({ saved: ["apiToken"], unconfigured: ["apiToken"] });
    expect((await configure()).json).toMatchObject({ inputs: { region: "north" }, configured: ["region"] });
    // Region is required: by default it goes like any other.
    expect(await configure(JSON.stringify({ region: "" }), { CLAUDE_STUB_EXT_CONFIGURE_BLANK: "clears" })).toMatchObject({ code: 0, json: { unconfigured: ["region", "apiToken"] } });
    expect((await configure()).json).toMatchObject({ inputs: { region: "" }, configured: [] });
    expect(readJson(path.join(d.configDir, "settings.json")).pluginConfigs).toEqual({ "reports@fixture-market": { options: {} } });
  });

  t("configure with configureBlank refuses-required: an empty required value refuses the whole save, an optional one still goes (NOT MEASURED)", async () => {
    const d = dirs();
    await withPlugins(d, "reports");
    const env = { CLAUDE_STUB_EXT_CONFIGURE_BLANK: "refuses-required" };
    const configure = (stdin?: string): Promise<Cli> =>
      cli(d, ["plugin", "configure", "reports@fixture-market", ...(stdin === undefined ? [] : ["--values-stdin"]), "--json"], { stdin, env });
    await configure(JSON.stringify({ region: "north", apiToken: "planted-secret" }));
    const refused = await configure(JSON.stringify({ region: "", apiToken: "" }));
    expect(refused).toMatchObject({ code: 1, json: { outcome: "failed", failureCode: "invalid_stdin" } });
    expect(refused.stderr).toContain("region is required");
    expect((await configure()).json).toMatchObject({ inputs: { region: "north" }, configured: ["region", "apiToken"] });
    expect(await configure(JSON.stringify({ apiToken: "" }))).toMatchObject({ code: 0, json: { unconfigured: ["apiToken"] } });
    // The same knob from the seed file.
    seedStubExt(d.configDir, { knobs: { configureBlank: "refuses-required" } });
    expect((await cli(d, ["plugin", "configure", "reports@fixture-market", "--values-stdin", "--json"], { stdin: JSON.stringify({ region: "" }) })).code).toBe(1);
  });

  t("F21, F22: options are read from stdin, and a sensitive one never comes back", async () => {
    const d = dirs();
    await withPlugins(d, "reports");
    const configure = (stdin?: string): Promise<Cli> => cli(d, ["plugin", "configure", "reports@fixture-market", ...(stdin === undefined ? [] : ["--values-stdin"]), "--json"], { stdin });
    expect((await configure()).json).toMatchObject({ inputs: { region: "", apiToken: "" }, configured: [], unconfigured: ["region", "apiToken"], schema: { apiToken: { sensitive: true } } });
    expect((await configure('{"region":1}')).json).toMatchObject({ outcome: "failed", failureCode: "invalid_stdin" });
    const saved = await configure(JSON.stringify({ region: "north", apiToken: "planted-secret" }));
    expect(saved).toMatchObject({ code: 0, json: { saved: ["region", "apiToken"], unconfigured: [] } });
    const after = await configure();
    expect(after.json).toMatchObject({ inputs: { region: "north", apiToken: "" }, configured: ["region", "apiToken"], unconfigured: [] });
    for (const text of [saved.stdout, after.stdout, readFileSync(path.join(d.configDir, "settings.json"), "utf8"), readFileSync(path.join(d.configDir, ".stub-ext.json"), "utf8")]) expect(text).not.toContain("planted-secret");
    expect(await reaches(session(d), "plugin:reports:store", "connected")).toMatchObject({ config: { url: "https://north.reports.example.invalid/mcp" } });
  });

  t("F23: an install that runs a command shows it with a hash and runs it only for that hash or -y", async () => {
    const d = dirs();
    const market = path.join(d.root, "market");
    cpSync(STUB_MARKETPLACE, market, { recursive: true });
    await cli(d, ["plugin", "marketplace", "add", market]);
    const catalog = path.join(market, ".claude-plugin", "marketplace.json");
    const ran = path.join(d.root, "ran");
    const setCommand = (command: string): void => write(catalog, { ...readJson(catalog), plugins: [{ name: "built", source: { source: "command", command } }] });
    setCommand(`touch ${ran}; echo "$PWD/plugins/built"`);
    const install = (...more: string[]): Promise<Cli> => cli(d, ["plugin", "install", "built@fixture-market", "--json", ...more]);
    const first = await install();
    const shown = first.json.shownCommand as Msg;
    expect(first).toMatchObject({ code: 1, json: { command: "install", outcome: "failed", failureCode: "command_source_refused" } });
    expect(shown).toMatchObject({ kind: "command_source", pluginId: "built@fixture-market", command: `touch ${ran}; echo "$PWD/plugins/built"`, mode: "copy" });
    expect(shown.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(shown.catalogRevision).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.keys(shown)).toEqual(["kind", "pluginId", "command", "mode", "catalogRevision", "sha256"]);
    setCommand(`touch ${ran}; echo "$PWD/plugins/built" # changed`);
    const changed = await install("--accept-command", String(shown.sha256));
    expect(changed).toMatchObject({ code: 1, json: { shownCommand: { acceptCommandMatched: false } } });
    expect(existsSync(ran)).toBe(false);
    expect(await install("--accept-command", String((changed.json.shownCommand as Msg).sha256))).toMatchObject({ code: 0, json: { outcome: "ok" } });
    expect(existsSync(ran)).toBe(true);
    expect((await cli(d, ["plugin", "uninstall", "built@fixture-market"])).code).toBe(0);
    expect((await install("-y")).code).toBe(0);
    write(catalog, { ...readJson(catalog), plugins: [{ name: "packed", source: { source: "archive", url: "https://archive.example.invalid/p.zip" }, headersHelper: `touch ${ran}-helper` }] });
    const packed = await cli(d, ["plugin", "install", "packed@fixture-market", "--json"]);
    expect(packed).toMatchObject({ code: 1, json: { failureCode: "entry_helper_unconfirmed", message: "Aborted — the command was not run.", shownCommand: { kind: "entry_helper", archiveUrl: "https://archive.example.invalid/p.zip", command: `touch ${ran}-helper` } } });
    expect(existsSync(`${ran}-helper`)).toBe(false);
  });
});
