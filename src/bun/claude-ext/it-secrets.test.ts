// TI6 (docs/plans/claude-mcp-plugins-parity.md section 5, ledger row I6.1; section 7.0 invariant 5): where a secret of the Claude
// extensions manager must never turn up.
//
// The real API server, orchestrator, agent host, Agent SDK, `ext-session` child and CLI command function, against the Claude stub.
// One string is given in every place a user can put a secret, through the app's routes and through the CLI. Then everything that
// leaves the core is searched for the part of it that no encoding changes. Each place is first shown to hold what it should, so
// an empty log or a request that never arrived cannot pass.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EXT_MASK, type ExtJob, type ExtPending, type HooksResponse, type PluginOptionsResponse, type ServerRow, type ServersResponse } from "../../shared/claude-ext.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";
import { readStubCommands, readStubExtEvents, readStubLog, readStubStarts, STUB_MARKETPLACE, claudeStubPath, type StubExtSeed } from "../fixtures/claude/index.ts";

setDefaultTimeout(150_000);

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "ce-sec-")));
const OWN_DATA = path.join(ROOT, "data");
const CONFIG = path.join(ROOT, "claude");
const STUB_LOG = path.join(ROOT, "stub.log");
const restoreEnv = snapshotTestEnv([
  ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDE")),
  "AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_DRIVER",
  "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_HOST_STATE_CHECK_MS", "AGETOR_API_PORT", "AGETOR_CORE_LOG", "AGETOR_CLAUDE_EXT_HOLD",
]);
for (const key of Object.keys(process.env)) if (key.startsWith("CLAUDE")) delete process.env[key];
for (const dir of [OWN_DATA, CONFIG, path.join(ROOT, "home"), path.join(ROOT, "codex"), path.join(ROOT, "other-claude")]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(CONFIG, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
process.env.AGETOR_DATA_DIR = OWN_DATA;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "other-claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.CLAUDE_STUB_LOG = STUB_LOG;
process.env.CLAUDE_STUB_STEP_MS = "20";
process.env.AGETOR_CLAUDE_BIN = claudeStubPath(); // never the installed `claude`
process.env.AGETOR_CLAUDE_ARGS = "";
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.AGETOR_HOST_STATE_CHECK_MS = "600000";
process.env.AGETOR_API_PORT = "0";
process.env.AGETOR_CORE_LOG = "1";
delete process.env.AGETOR_CLAUDE_DRIVER;
delete process.env.AGETOR_CLAUDE_EXT_HOLD;

const { dataDir: DATA } = await import("../db-path.ts"); // the folder the process's one database really uses
const dbm = await import("../db.ts");
const orch = await import("../orchestrator.ts");
const driver = await import("../claude-sdk-driver.ts");
const coreLog = await import("../core-log.ts");
const { API_TOKEN, CLI_TOKEN } = await import("../api-config.ts");
const { startApiServer } = await import("../server.ts");
const { ROUTE_POLICY } = await import("../route-policy.ts");
const registry = await import("../host/registry.ts");
const { getClaudeExt } = await import("./index.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");
const { AgetorClient } = await import("../../cli/api-client.ts");
const { cmdClaudeExt } = await import("../../cli/commands/claude-ext.ts");

/* ── The secrets ────────────────────────────────────────────────────────── */

/** Letters and digits only: JSON, a URL, a shell and a header all leave it as it is, so it finds the secret in any spelling. */
const CORE = "PLANTED9f3aQ7zK";
const SECRET = `pw/${CORE}+"&x`;
const IN_URL = encodeURIComponent(SECRET);
/** The secret of a server that the repository's own `.mcp.json` brings. Only the text the user approves may show it. */
const REPO_CORE = "REPOPLANT4c1dW8";
const REPO_SECRET = `rp/${REPO_CORE}+"&y`;

const HARNESS = "it-secrets";
const REPORTS = "reports@fixture-market";

/* ── What leaves the core ───────────────────────────────────────────────── */

interface Seen {
  from: string;
  text: string;
}
const answers: Seen[] = [];
const printed: Seen[] = [];
const events: Seen[] = [];
const streams = new AbortController();

const restoreHarnesses = snapshotHarnessState();
let server: ReturnType<typeof startApiServer>;
let base = "";
let folder = "";
let taskId = "";
let runId = "";
let hostId = "";

async function until<T>(look: () => T | Promise<T>, what: string, ms = 40_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const got = await look();
    if (got) return got;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

const byTask = (): string => `task=${taskId}`;
const byAccount = `harness=${HARNESS}`;

/** One request as the app makes it; a job is followed to its end. Everything the core answers is kept. */
async function ask<T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T; pending: boolean }> {
  const send = async (m: string, url: string, sent?: unknown): Promise<{ status: number; body: unknown }> => {
    const res = await fetch(`${base}${url}`, {
      method: m,
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
      ...(sent === undefined ? {} : { body: JSON.stringify(sent) }),
    });
    const text = await res.text();
    answers.push({ from: `${m} ${url}`, text: `${res.status} ${JSON.stringify([...res.headers])} ${text}` });
    return { status: res.status, body: text === "" ? null : JSON.parse(text) };
  };
  const first = await send(method, route, body);
  if (first.status !== 202) return { ...(first as { status: number; body: T }), pending: false };
  const { jobId } = first.body as ExtPending;
  const job = await until(async () => {
    const seen = (await send("GET", `/claude-ext/jobs/${jobId}?${byAccount}`)).body as ExtJob;
    return seen.state === "running" ? null : seen;
  }, `the job of ${method} ${route}`);
  return { status: job.state === "failed" ? job.status : 200, body: (job.state === "failed" ? job.error : job.result) as T, pending: true };
}

async function must<T>(method: string, route: string, body?: unknown): Promise<T> {
  const got = await ask<T>(method, route, body);
  if (got.status !== 200) throw new Error(`${method} ${route} answered ${got.status}: ${JSON.stringify(got.body)}`);
  return got.body;
}

/** One CLI command with the CLI's token, as `src/cli/index.ts` runs it; returns what the user's terminal shows. */
async function cli(args: string[], o: { stdin?: string; json?: boolean } = {}): Promise<string> {
  const client = new AgetorClient({ port: server.port!, token: CLI_TOKEN });
  const { exitCode } = process;
  const [out, err] = [process.stdout.write, process.stderr.write];
  let text = "";
  const keep = ((chunk: string | Uint8Array) => {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = keep;
  process.stderr.write = keep;
  try {
    await cmdClaudeExt(args, { json: o.json === true, plain: true, noDaemon: true }, client, {
      confirm: async () => true,
      readStdin: async () => o.stdin ?? "",
      sleep: () => Bun.sleep(50),
    });
  } catch (e) {
    text += e instanceof Error ? e.message : String(e); // `src/cli/index.ts` prints it
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
    process.exitCode = exitCode ?? 0;
  }
  printed.push({ from: `agetor claude ${args.join(" ")}${o.json ? " --json" : ""}`, text });
  return text;
}

/** Keeps every byte of one of the core's event streams. */
async function listen(route: string): Promise<void> {
  const res = await fetch(`${base}${route}`, { headers: { authorization: `Bearer ${API_TOKEN}` }, signal: streams.signal });
  expect(res.status).toBe(200);
  const seen: Seen = { from: route, text: "" };
  events.push(seen);
  const decoder = new TextDecoder();
  void (async () => {
    const reader = res.body!.getReader();
    for (let got = await reader.read(); !got.done; got = await reader.read()) seen.text += decoder.decode(got.value, { stream: true });
  })().catch(() => undefined); // aborted at the end
}

/** Waits for a run to end well and notes the host it ran on. */
async function turnEnds(id: string): Promise<void> {
  runId = id;
  await until(() => dbm.runs.get(id)?.status === "succeeded", "the turn to end");
  hostId = (dbm.runs.get(id) as { hostId?: string }).hostId!;
}

/** Sends the next message and waits for its turn. */
async function nextTurn(): Promise<void> {
  const sent = await orch.sendInput(runId, "say hello again");
  expect(sent.delivered).toBe(true);
  await turnEnds(await until(() => dbm.runs.listForTask(taskId).find((r) => r.id !== runId && r.startedAt >= dbm.runs.get(runId)!.startedAt)?.id, "the next run"));
}

/** Every file of the task's host, its log first of all. */
function hostFiles(): Seen[] {
  const dir = path.join(DATA, "hosts");
  return readdirSync(dir).filter((f) => f.startsWith(`${hostId}.`) && !f.endsWith(".sock")).map((f) => ({ from: `hosts/${f}`, text: readText(path.join(dir, f)) }));
}

/* ── The stub's side ────────────────────────────────────────────────────── */

const readText = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

/** Changes the stub's seed and keeps what the stub itself wrote there. */
function seed(change: (s: StubExtSeed) => void): void {
  const file = path.join(CONFIG, ".stub-ext.json");
  const value = JSON.parse(readText(file) || "{}") as StubExtSeed;
  change(value);
  writeFileSync(file, JSON.stringify(value));
}

const account = (): { mcpServers?: Record<string, { headers?: Record<string, string>; env?: Record<string, string>; url?: string }> } =>
  JSON.parse(readText(path.join(CONFIG, ".claude.json")));

const rowOf = (list: ServersResponse, name: string): ServerRow => {
  const row = list.servers.find((s) => s.name === name);
  if (!row) throw new Error(`no row of ${name} among ${list.servers.map((s) => s.name).join(", ")}`);
  return row;
};

/** A route answer without the one place that shows a repository's definition as written: what the user is asked to approve. */
function withoutApprovalText(text: string): string {
  const at = text.indexOf("] {");
  if (at < 0) return text;
  const body = JSON.parse(text.slice(at + 2)) as { servers?: { project?: { entry?: unknown } }[] };
  for (const row of Array.isArray(body.servers) ? body.servers : []) delete row.project?.entry;
  return JSON.stringify(body);
}

/** Every place of `seen` that holds `secret`, with what stands around it. */
const leaks = (seen: Seen[], secret: string): string[] =>
  seen.flatMap(({ from, text }) => {
    const at = text.indexOf(secret);
    return at < 0 ? [] : [`${from}: …${text.slice(Math.max(0, at - 120), at + 60)}…`];
  });

beforeAll(async () => {
  dbm.harnesses.insert({ id: HARNESS, kind: "claude-code", label: "Claude (secrets test)", home: CONFIG });
  dbm.harnesses.setEnabled(HARNESS, true);
  driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });
  coreLog.installCoreLog({ dataDir: DATA });
  server = startApiServer();
  base = `http://127.0.0.1:${server.port}`;
  await listen("/app/events");
  await listen("/events");

  folder = realpathSync(mkdtempSync(path.join(ROOT, "repo-")));
  dbm.trust.add([folder], "test");
  writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({
    mcpServers: { "repo-tool": { type: "http", url: `https://repo.example.invalid/mcp?key=${encodeURIComponent(REPO_SECRET)}`, headers: { "X-Repo-Key": REPO_SECRET } } },
  }));
  const refused = `401 from https://flaky.example.invalid/mcp?key=${IN_URL} with Authorization: Bearer ${SECRET} (${SECRET})`;
  seed((s) => { s.servers = { flaky: { status: "failed", error: refused }, "cli-flaky": { status: "failed", error: refused } }; });

  const created = await orch.createTask({ title: "secrets", prompt: "say hello", agent: HARNESS, workdir: folder, isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in created) throw new Error(created.error);
  taskId = created.task.id;
  const started = await orch.startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  await turnEnds(started.runId);
  expect(driver.sdkSessionOpen(taskId)).toBe(true);
});

afterAll(async () => {
  streams.abort();
  if (taskId) await orch.deleteTask(taskId).catch(() => undefined);
  await getClaudeExt().sessions.closeForHarness(HARNESS).catch(() => undefined);
  driver.__disposeSdkDriverForTest();
  if (hostId) await registry.stopHost(DATA, hostId, { force: true }).catch(() => undefined);
  await server?.stop(true);
  await coreLog.uninstallCoreLog().catch(() => undefined);
  driver.__setHostEnvForTest(undefined);
  restoreHarnesses();
  restoreEnv();
  let leaked: unknown = null;
  try {
    assertNoLeakedHosts(ROOT);
  } catch (e) {
    leaked = e;
  }
  rmTestRoot(ROOT, OWN_DATA);
  if (leaked) throw leaked;
});

describe.skipIf(process.platform === "win32")("invariant 5: a secret never leaves the core", () => {
  test("I6.1 one secret given as a header, an environment value, a URL query value and a plugin option is in no route answer, app event, core.log, host log, stub argv, forwarded error or CLI output", async () => {
    const weather = { type: "http", url: `https://weather.example.invalid/mcp?key=${IN_URL}`, headers: { Authorization: `Bearer ${SECRET}`, "X-Api-Key": SECRET } };
    const tool = { command: "npx", args: ["-y", "tool-mcp", "--api-key", SECRET], env: { API_TOKEN: SECRET } };
    const flaky = { type: "http", url: `https://flaky.example.invalid/mcp?key=${IN_URL}`, headers: { Authorization: `Bearer ${SECRET}` } };

    /* Given through the routes and through the CLI, in each form they take. */
    await must("POST", `/claude-ext/servers?${byTask()}`, { name: "weather", definition: weather, scope: "user", clientSecret: SECRET });
    await must("POST", `/claude-ext/servers?${byTask()}`, { json: JSON.stringify({ mcpServers: { tool, flaky } }), scope: "user" });
    const line = `claude mcp add --transport http cli-line 'https://line.example.invalid/mcp?key=${IN_URL}' --header 'Authorization: Bearer ${SECRET}'`;
    expect(await cli(["mcp", "add", "--line", "-", "--harness", HARNESS], { stdin: line })).toContain("added cli-line");
    expect(await cli(["mcp", "add", "--line", "-", "--harness", HARNESS], { stdin: `claude mcp add cli-env --env 'API_TOKEN=${SECRET}' -- npx -y tool-mcp` })).toContain("added cli-env");
    expect(await cli(["mcp", "add-json", "cli-flaky", "-", "--client-secret", "--yes", "--task", taskId], { stdin: `${JSON.stringify(flaky)}\n${SECRET}`, json: true })).toContain('"cli-flaky"');

    // It did arrive, in each of its places: what is looked for below was really there to be lost.
    const stored = account().mcpServers!;
    expect(Object.keys(stored).sort()).toEqual(["cli-env", "cli-flaky", "cli-line", "flaky", "tool", "weather"]);
    expect(stored.weather!.headers!["X-Api-Key"]).toBe(SECRET);
    expect(stored.weather!.url).toContain(IN_URL);
    expect(stored.tool!.env!.API_TOKEN).toBe(SECRET);
    expect(stored["cli-line"]!.headers!.Authorization).toBe(`Bearer ${SECRET}`);
    expect(stored["cli-env"]!.env!.API_TOKEN).toBe(SECRET);

    /* The live session takes them, and lists them by their names only. */
    await must("POST", `/claude-ext/session/apply?${byTask()}`, { mode: "now" });
    const live = await until(async () => {
      const list = await must<ServersResponse>("GET", `/claude-ext/servers?${byTask()}`);
      return ["weather", "tool", "cli-line", "cli-env"].every((n) => list.servers.some((s) => s.name === n && s.status === "connected"))
        && ["flaky", "cli-flaky"].every((n) => list.servers.some((s) => s.name === n && s.status === "failed")) ? list : null;
    }, "the running session to list the new servers");
    expect(live.context.answeredBy).toBe("live");
    expect(rowOf(live, "weather").config).toMatchObject({ headers: { "X-Api-Key": EXT_MASK } });
    expect(rowOf(live, "tool").config).toMatchObject({ command: "npx", env: { API_TOKEN: EXT_MASK } });
    expect(rowOf(live, "flaky").error).toContain("401 from https://flaky.example.invalid/mcp");
    expect(readStubStarts(CONFIG).some((s) => s.name === "weather" && JSON.stringify(s.definition).includes(CORE))).toBe(true);
    // Why it failed is asked again, and answered with Claude's own words.
    expect((await must<{ error?: string }>("POST", `/claude-ext/servers/flaky/reconnect?${byTask()}`)).error).toContain("401 from");
    expect(await cli(["mcp", "reconnect", "cli-flaky", "--task", taskId])).toContain("401 from");

    /* An edit begins from the masked row and keeps what is stored. The failing one is reconnected, which the core logs. */
    const shown = rowOf(live, "weather").config as { headers: Record<string, string> };
    await must("PUT", `/claude-ext/servers/weather?${byTask()}`, { scope: "user", definition: { ...shown, headers: { ...shown.headers, "X-Second": SECRET } } });
    expect(account().mcpServers!.weather!.headers).toEqual({ Authorization: `Bearer ${SECRET}`, "X-Api-Key": SECRET, "X-Second": SECRET });
    expect(await cli(["mcp", "edit", "cli-flaky", "-", "--task", taskId], { stdin: JSON.stringify({ ...flaky, headers: { ...flaky.headers, "X-Second": SECRET } }) })).toContain("changed cli-flaky");

    /* The repository's server is connected live: the one request to the host that carries a definition. */
    const held = rowOf(await must<ServersResponse>("GET", `/claude-ext/servers?${byTask()}`), "repo-tool");
    await must("POST", `/claude-ext/project-servers/repo-tool/approve?${byTask()}`, { folder: held.project!.folder, fingerprint: held.project!.fingerprint });
    await until(() => readStubStarts(CONFIG).some((s) => s.name === "repo-tool" && s.scope === "dynamic" && JSON.stringify(s.definition).includes(REPO_CORE)), "the approved server to start in the session");

    /* A plugin's option and a hook. */
    await must("POST", `/claude-ext/marketplaces?${byAccount}`, { source: STUB_MARKETPLACE, scope: "user" });
    await must("POST", `/claude-ext/plugins/install?${byAccount}`, { plugin: REPORTS, scope: "user" });
    const optionsUrl = `/claude-ext/plugins/${encodeURIComponent(REPORTS)}/options?${byAccount}`;
    await must("PUT", optionsUrl, { values: { region: "eu", apiToken: SECRET } });
    expect(await cli(["plugin", "options", REPORTS, "-", "--harness", HARNESS], { stdin: JSON.stringify({ apiToken: SECRET }) })).toContain("saved 1 option");
    expect((await must<PluginOptionsResponse>("GET", optionsUrl)).options.find((o) => o.key === "apiToken")).toMatchObject({ sensitive: true, configured: true });
    const hook = { type: "http", url: `https://hooks.example.invalid/in?key=${IN_URL}`, headers: { Authorization: `Bearer ${SECRET}` } };
    await must("POST", `/claude-ext/hooks?${byAccount}`, { event: "Stop", matcher: "", config: hook, scope: "user" });
    expect(readText(path.join(CONFIG, "settings.json"))).toContain(CORE);
    expect((await must<HooksResponse>("GET", `/claude-ext/hooks?${byTask()}`)).hooks.some((h) => h.type === "http")).toBe(true);

    /* Claude fails and repeats all it was given. One failure comes late, as the result of a job. */
    const repeats = "Claude could not store {stdin} with {env:MCP_CLIENT_SECRET}";
    seed((s) => { s.knobs = { cliFail: { "mcp add-json broken": repeats, "mcp add-json tool": repeats, [`plugin configure ${REPORTS} --values-stdin`]: repeats } }; });
    const failures = [
      await ask<{ error: string; code: string }>("POST", `/claude-ext/servers?${byTask()}`, { name: "broken", definition: weather, scope: "user", clientSecret: SECRET }),
      await ask<{ error: string; code: string }>("PUT", `/claude-ext/servers/tool?${byTask()}`, { scope: "user", definition: { ...tool, env: { API_TOKEN: `${SECRET}2` } } }),
      await ask<{ error: string; code: string }>("PUT", optionsUrl, { values: { apiToken: SECRET } }),
    ];
    const refusals = [
      await cli(["mcp", "add-json", "broken", "-", "--client-secret", "--harness", HARNESS], { stdin: `${JSON.stringify(weather)}\n${SECRET}` }),
      await cli(["plugin", "options", REPORTS, "-", "--harness", HARNESS], { stdin: JSON.stringify({ apiToken: SECRET }) }),
    ];
    seed((s) => { s.knobs!.cliDelayMs = 1_800; });
    const late = await ask<{ error: string; code: string }>("POST", `/claude-ext/servers?${byAccount}`, { name: "broken", definition: weather, scope: "user" });
    seed((s) => { delete s.knobs; });
    expect(late.pending).toBe(true);
    for (const f of [...failures, late]) {
      expect(f.body.code).toBe("ext-claude-failed");
      expect(f.body.error).toContain("Claude could not store");
    }
    for (const text of refusals) expect(text).toContain("Claude could not store");

    /* Every read there is, for the task and for the account, and what the CLI prints of them. */
    let reads = 0;
    for (const [route, entry] of Object.entries(ROUTE_POLICY)) {
      if (!route.startsWith("/claude-ext/") || !("GET" in entry) || route.includes("/jobs/")) continue;
      const url = route.replace(":id", encodeURIComponent(REPORTS));
      expect(url).not.toContain(":"); // a new kind of parameter needs a value here
      reads += 1;
      await must("GET", `${url}?${byTask()}`);
      if (route !== "/claude-ext/overview") await must("GET", `${url}?${byAccount}`);
    }
    expect(reads).toBeGreaterThanOrEqual(10);
    await must("GET", `/agent-discovery?agent=${HARNESS}&workdir=${encodeURIComponent(folder)}`);
    for (const verb of [["mcp", "ls"], ["plugin", "ls"], ["plugin", "options", REPORTS], ["plugin", "details", REPORTS], ["hooks", "ls"], ["status"]]) {
      for (const json of [false, true]) expect(await cli([...verb, "--task", taskId], { json })).not.toBe("");
    }
    // The plugin's server changes the tools of a conversation: held, then taken.
    expect((await ask<{ code: string }>("POST", `/claude-ext/reload?${byTask()}`)).body.code).toBe("ext-held");
    await must("POST", `/claude-ext/session/apply?${byTask()}`, { mode: "now" });

    /* A turn after all of it, so the host has written since; then a new session, started with the servers and the plugin in place. */
    const host: Seen[] = [];
    for (const restart of [false, true]) {
      if (restart) await must("POST", `/claude-ext/session/restart?${byTask()}`);
      const before = { host: hostId, log: hostFiles().find((f) => f.from.endsWith(".log"))?.text.length ?? 0 };
      await nextTurn();
      expect(hostId === before.host).toBe(!restart);
      const files = hostFiles();
      expect(files.find((f) => f.from.endsWith(".log"))!.text.length).toBeGreaterThan(restart ? 0 : before.log);
      host.push(...files);
    }

    /* Each place holds what it should … */
    const events$ = events.find((e) => e.from === "/app/events")!;
    await until(() => events$.text.includes("claude_ext_changed") && events$.text.includes(taskId), "the app event of these changes");
    console.warn("it-secrets: the last line of this test");
    await coreLog.flushCoreLog();
    const log = { from: "core.log", text: readText(path.join(DATA, "logs", "core.log")) };
    expect(log.text).toContain("it-secrets: the last line of this test");
    expect(log.text).toContain("[agetor:claude-ext]");
    const commands = readStubCommands(CONFIG);
    expect(commands.filter((c) => c.argv[1] === "add-json" && c.stdin).length).toBeGreaterThanOrEqual(8);
    expect(commands.some((c) => c.argv[1] === "configure" && c.stdin)).toBe(true);
    expect(commands.some((c) => c.argv.some((a) => a.startsWith("--client-secret")) && c.envNames.includes("MCP_CLIENT_SECRET"))).toBe(true);
    const launches = [
      ...readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" ? [e.argv] : [])),
      ...readStubExtEvents(CONFIG).flatMap((e) => (e.event === "session" ? [e.argv] : [])),
    ];
    expect(launches.length).toBeGreaterThanOrEqual(3); // the task's two sessions and a helper session
    const argv = [...commands.map((c) => c.argv), ...launches].map((a, i) => ({ from: `the stub's argv ${i}`, text: JSON.stringify(a) }));

    /* … and the secret is in none of them. */
    const everywhere = [...events, log, ...host, ...argv, ...printed];
    expect(leaks([...answers, ...everywhere], CORE)).toEqual([]);
    expect(leaks([...answers.map((a) => ({ ...a, text: withoutApprovalText(a.text) })), ...everywhere], REPO_CORE)).toEqual([]);
  });

  test("I6.1 the same for an environment value that the program itself repeats when it fails: Claude's row leaves the environment out", async () => {
    // As the stub does, a status row of a program names its command and arguments, never its environment.
    const said = `MCP error -32602: the key ${SECRET} is not valid`;
    seed((s) => { s.servers = { ...s.servers, strict: { status: "failed", error: said } }; });
    await must("POST", `/claude-ext/servers?${byAccount}`, { name: "strict", definition: { command: "npx", args: ["strict-mcp"], env: { STRICT_KEY: SECRET } }, scope: "user" });
    const from = { answers: answers.length, printed: printed.length };
    for (const scope of [byTask(), byAccount]) {
      const list = await until(async () => {
        const seen = await must<ServersResponse>("GET", `/claude-ext/servers?${scope}`);
        if (!seen.servers.some((s) => s.name === "strict")) await ask("POST", `/claude-ext/session/apply?${byTask()}`, { mode: "now" });
        return seen.servers.some((s) => s.name === "strict" && s.status === "failed") ? seen : null;
      }, "the failed server to be listed");
      expect(rowOf(list, "strict").error).toContain("MCP error -32602");
      const again = await must<{ error?: string }>("POST", `/claude-ext/servers/strict/reconnect?${scope}`);
      expect(again.error).toContain("MCP error -32602");
    }
    expect(await cli(["mcp", "ls", "--task", taskId])).toContain("MCP error -32602");
    expect(await cli(["mcp", "reconnect", "strict", "--harness", HARNESS])).toContain("MCP error -32602");
    expect(leaks([...answers.slice(from.answers), ...printed.slice(from.printed)], CORE)).toEqual([]);
  });
});
