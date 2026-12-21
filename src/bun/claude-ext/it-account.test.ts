/**
 * TI3 (docs/plans/claude-mcp-plugins-parity.md §5, rows I3.*): an account's side of the Claude extensions manager, assembled.
 * Requests go over HTTP to the real server with the CLI token; the real services answer them with a real `ext-session` child and
 * with the subcommands of the Claude stub, whose own records say what reached a `claude`. Each test has an account of its own.
 *
 * Only the clocks of ten seconds and more are moved by hand (`movableClock`); everything else is waited for.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  CLAUDE_CONNECTORS_URL, EXT_MASK, isExtPending,
  type ClaudeExtRoute, type ClaudeExtRoutes, type ExtErrorBody, type ExtJob, type ExtPending, type ExtScope, type HookRow, type ServerRow, type SkillState,
} from "../../shared/claude-ext.ts";
import type { AppEvent, Task } from "../../shared/types.ts";
import { setupClaudeSdkSuite } from "../claude-sdk-driver-test-util.ts";
import {
  claudeStubPath, readStubCommands, readStubExtEvents, readStubStarts, seedStubExt, STUB_MARKETPLACE, type StubExtSeed,
} from "../fixtures/claude/index.ts";

const WINDOWS_SKIP = process.platform === "win32";

const { ROOT, DATA, orchestrator, pidAlive, readStubLog, start, trustSync, until, waitColumn, workdir } = await setupClaudeSdkSuite(() => import("../db.ts"));
const { db, harnesses, tasks } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { snapshotTestEnv, snapshotTestTasks } = await import("../test-data-dir.ts");
const { API_TOKEN, CLI_TOKEN } = await import("../api-config.ts");
const { extProbeCwd } = await import("../discovery/probe-cwd.ts");
const { endVerified, readProcIdRetry } = await import("../host/process-tree.ts");
const { subscribeAppEvents } = await import("../quit-guard.ts");
const { everyRoute } = await import("../route-policy.ts");
const { getClaudeExt } = await import("./index.ts");
const { settingsFileIo } = await import("./settings-files.ts");

const restoreEnv = snapshotTestEnv(["AGETOR_API_PORT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_SSH_COMMAND", "PATH"]);
const restoreHarnesses = snapshotHarnessState();
const restoreTasks = snapshotTestTasks(db);
const accounts: string[] = [];
const closing: Promise<unknown>[] = [];
let base = "";
let server: { port: number; stop(force?: boolean): unknown };

beforeAll(async () => {
  process.env.GIT_CONFIG_GLOBAL = path.join(ROOT, "no-gitconfig");
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.AGETOR_API_PORT = "0";
  server = (await import("../server.ts")).startApiServer() as unknown as typeof server;
  base = `http://127.0.0.1:${server.port}`;
});
// Children left for their two minutes would pile up. One takes two seconds to leave, which the next test need not wait for.
afterEach(() => void closing.push(...accounts.splice(0).map((id) => getClaudeExt().sessions.closeForHarness(id))));
afterAll(async () => {
  await Promise.all(closing);
  server?.stop(true);
  restoreTasks();
  restoreHarnesses();
  restoreEnv();
}, 30_000);

/* ── Requests ───────────────────────────────────────────────────────────── */

type Answer<R extends ClaudeExtRoute> = Exclude<ClaudeExtRoutes[R]["response"], ExtPending>;
interface Ask {
  /** The route's `:name` or `:id`. */
  param?: string;
  body?: unknown;
  query?: string;
  token?: string;
}

async function http(method: string, url: string, o: { token?: string; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${o.token ?? CLI_TOKEN}`, ...(o.body === undefined ? {} : { "content-type": "application/json" }) },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>), text };
}

function send(route: ClaudeExtRoute, scope: ExtScope, { param, body, query, token }: Ask = {}): ReturnType<typeof http> {
  const [method, key] = route.split(" ") as [string, string];
  const url = key.replace(/:(?:name|id)/, () => encodeURIComponent(param!));
  const who = "task" in scope ? `task=${scope.task}` : `harness=${scope.harness}`;
  return http(method, `${url}?${who}${query ? `&${query}` : ""}`, { token, body });
}

async function jobEnd(jobId: string): Promise<Exclude<ExtJob, { state: "running" }>> {
  let ended: Exclude<ExtJob, { state: "running" }> | undefined;
  await until(async () => {
    const job = (await http("GET", `/claude-ext/jobs/${jobId}`)).body as unknown as ExtJob;
    if (job.state !== "running") ended = job;
    return ended !== undefined;
  }, 60_000, "the job to end");
  return ended!;
}

/** The final answer, also when it came as a job: which one a change gets depends on how busy the machine is. */
async function settled(route: ClaudeExtRoute, scope: ExtScope, o?: Ask): Promise<{ status: number; body: unknown }> {
  const res = await send(route, scope, o);
  if (!isExtPending(res.body)) return res;
  const job = await jobEnd(res.body.jobId);
  return job.state === "done" ? { status: 200, body: job.result } : { status: job.status, body: job.error };
}

async function ok<R extends ClaudeExtRoute>(route: R, scope: ExtScope, o?: Ask): Promise<Answer<R>> {
  const { status, body } = await settled(route, scope, o);
  if (status !== 200) throw new Error(`${route} answered ${status}: ${JSON.stringify(body)}`);
  return body as Answer<R>;
}

async function refused(route: ClaudeExtRoute, scope: ExtScope, o?: Ask): Promise<ExtErrorBody & { status: number }> {
  const { status, body } = await settled(route, scope, o);
  return { status, ...(body as ExtErrorBody) };
}

/* ── Fixtures ───────────────────────────────────────────────────────────── */

const readJson = (file: string): Record<string, never> => JSON.parse(readFileSync(file, "utf8")) as Record<string, never>;

function put(file: string, content: string | object, mode = 0o644): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { mode });
  return file;
}

interface Account {
  id: string;
  scope: { harness: string };
  home: string;
  settings: string;
  /** Every stream session this account's `claude` ever ran, oldest first. */
  claudePids(): number[];
  /** What its servers are in Claude's own file. */
  stored(): Record<string, { url?: string; headers?: Record<string, string>; env?: Record<string, string> }>;
}

function account(id: string, seed: StubExtSeed = {}): Account {
  const home = path.join(ROOT, id);
  const log = path.join(ROOT, `${id}.log`);
  put(path.join(home, ".claude.json"), {});
  seedStubExt(home, seed);
  harnesses.insert({ id, kind: "claude-code", label: `Account ${id}`, home, env: { CLAUDE_STUB_LOG: log } });
  accounts.push(id);
  return {
    id, scope: { harness: id }, home, settings: path.join(home, "settings.json"),
    claudePids: () => readStubLog(log).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [e.pid] : [])),
    stored: () => (readJson(path.join(home, ".claude.json")).mcpServers ?? {}) as ReturnType<Account["stored"]>,
  };
}

const argvOf = (a: Account): string[][] => readStubCommands(a.home).map((c) => c.argv);
const serverRows = async (scope: ExtScope): Promise<Map<string, ServerRow>> => new Map((await ok("GET /claude-ext/servers", scope)).servers.map((s) => [s.name, s]));

function git(args: string[], cwd: string): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
}

/** A trusted repository with one commit. */
function repository(name: string, files: Record<string, string | object> = {}): string {
  const dir = workdir(name);
  put(path.join(dir, "README.md"), "x\n");
  for (const [file, content] of Object.entries(files)) put(path.join(dir, file), content);
  git(["init"], dir);
  git(["add", "."], dir);
  git(["commit", "-m", "init"], dir);
  return dir;
}

async function newTask(a: Account, o: { workdir: string; repositories?: { path: string }[]; isolation?: Task["isolation"] }): Promise<{ task: string }> {
  const made = await orchestrator.createTask({ title: "t", prompt: "p", agent: a.id, isolation: "none", ...o });
  if ("error" in made) throw new Error(made.error);
  return { task: made.task.id };
}

/** A task whose worktree is where Agetor puts one, as after its first run, and no session is left. */
async function worktreeTask(a: Account, repo: string): Promise<{ task: string; tree: string }> {
  const { task } = await newTask(a, { workdir: repo, isolation: "worktree" });
  const tree = path.join(realpathSync(DATA), "worktrees", task);
  const branch = `agetor/${task.slice(0, 8)}`;
  mkdirSync(path.dirname(tree), { recursive: true });
  git(["worktree", "add", "-b", branch, tree], repo);
  tasks.update(task, { worktreePath: tree, branch });
  return { task, tree };
}

const parentOf = (pid: number): number => Number(Bun.spawnSync(["/bin/ps", "-o", "ppid=", "-p", String(pid)]).stdout.toString());

/** Moves the clock of this process. Short timers run by themselves; a long one also runs when `ahead` reaches its time. */
function movableClock(): { ahead(ms: number): void; restore(): void } {
  const { setTimeout: later, clearTimeout: cancel } = globalThis;
  const now = Date.now;
  let moved = 0;
  const waiting = new Map<unknown, { due: number; fire(): void }>();
  Date.now = () => now() + moved;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const fire = (): void => {
      waiting.delete(timer);
      fn(...args);
    };
    const timer = later(fire, ms);
    if (ms >= 10_000) waiting.set(timer, { due: Date.now() + ms, fire });
    return timer;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((timer: Timer | undefined) => {
    waiting.delete(timer);
    cancel(timer);
  }) as typeof clearTimeout;
  return {
    ahead(ms) {
      moved += ms;
      for (const [timer, t] of [...waiting]) {
        if (t.due > Date.now() || !waiting.has(timer)) continue;
        cancel(timer as Timer);
        t.fire();
      }
    },
    restore: () => void Object.assign(globalThis, { setTimeout: later, clearTimeout: cancel }, (Date.now = now, {})),
  };
}

/* ── The rows ───────────────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("an account, over the real routes", () => {
  test("I3.1 one child answers every request for an account; it closes after two idle minutes; a killed one is replaced", async () => {
    const a = account("it3-child");
    const clock = movableClock();
    try {
      // At the same moment, and of three tabs.
      await Promise.all([ok("GET /claude-ext/servers", a.scope), ok("GET /claude-ext/rules", a.scope), ok("GET /claude-ext/account", a.scope)]);
      await ok("GET /claude-ext/skills", a.scope);
      expect(a.claudePids()).toHaveLength(1);
      const [first] = a.claudePids() as [number];

      // Not yet two minutes: the same one answers, which starts its two minutes again.
      clock.ahead(119_000);
      await ok("GET /claude-ext/servers", a.scope);
      clock.ahead(119_000);
      await ok("GET /claude-ext/servers", a.scope);
      expect(a.claudePids()).toEqual([first]);
      expect(pidAlive(first)).toBe(true);

      clock.ahead(120_000);
      await until(async () => !pidAlive(first), 15_000, "the idle child to leave");
      await ok("GET /claude-ext/servers", a.scope);
      const second = a.claudePids()[1]!;
      expect(a.claudePids()).toEqual([first, second]);
      expect(pidAlive(second)).toBe(true);

      const helper = await readProcIdRetry(parentOf(second));
      if (helper === null || helper === "lookup-failed") throw new Error("the helper session's own process was not found");
      expect(helper.cmd).toContain("ext-session");
      expect((await endVerified(helper)).kind).toBe("ended");
      await ok("GET /claude-ext/servers", a.scope);
      expect(a.claudePids()).toHaveLength(3);
      expect(a.claudePids().filter(pidAlive)).toEqual([a.claudePids()[2]!]);
    } finally {
      clock.restore();
    }
  }, 60_000);

  test("I3.2 a server added from a form, from JSON and from a line: no secret in an argument or an answer, and the rows are masked", async () => {
    const a = account("it3-add");
    const secret = { form: "Bearer form-value-1", json: "json-value-2", env: "env-value-3", line: "Bearer line-value-4", client: "client-value-5" };
    const answers: unknown[] = [];
    const add = async (body: object): Promise<string[]> => {
      const answer = await ok("POST /claude-ext/servers", a.scope, { body });
      answers.push(answer);
      expect(answer.failed).toEqual([]);
      return answer.added;
    };
    expect(await add({
      scope: "user", name: "form", clientSecret: secret.client,
      definition: { type: "http", url: "https://form.example.invalid/mcp", headers: { Authorization: secret.form }, oauth: { clientId: "c1" } },
    })).toEqual(["form"]);
    expect(await add({
      scope: "user",
      json: JSON.stringify({ mcpServers: { remote: { type: "http", url: "https://json.example.invalid/mcp", headers: { "X-Api-Key": secret.json } }, local: { command: "npx", args: ["tool"], env: { TOOL_TOKEN: secret.env } } } }),
    })).toEqual(["remote", "local"]);
    expect(await add({ line: `claude mcp add --scope user --transport http lined https://line.example.invalid/mcp --header "Authorization: ${secret.line}"` })).toEqual(["lined"]);

    // Each one arrived, with its secret, and by stdin.
    expect(a.stored()).toMatchObject({
      form: { headers: { Authorization: secret.form } }, remote: { headers: { "X-Api-Key": secret.json } },
      local: { env: { TOOL_TOKEN: secret.env } }, lined: { headers: { Authorization: secret.line } },
    });
    const commands = readStubCommands(a.home);
    expect(commands.map((c) => c.argv)).toEqual([
      ["mcp", "add-json", "form", "-", "--scope", "user", "--client-secret"],
      ["mcp", "add-json", "remote", "-", "--scope", "user"],
      ["mcp", "add-json", "local", "-", "--scope", "user"],
      ["mcp", "add-json", "lined", "-", "--scope", "user"],
    ]);
    expect(commands.map((c) => [c.stdin, c.envNames.includes("MCP_CLIENT_SECRET")])).toEqual([[true, true], [true, false], [true, false], [true, false]]);

    const listed = await send("GET /claude-ext/servers", a.scope);
    const rows = new Map((listed.body as unknown as Answer<"GET /claude-ext/servers">).servers.map((s) => [s.name, s]));
    expect([...rows.keys()].sort()).toEqual(["form", "lined", "local", "remote"]);
    expect(rows.get("form")).toMatchObject({ scope: "user", config: { url: "https://form.example.invalid/mcp", headers: { Authorization: EXT_MASK } } });
    expect(rows.get("remote")).toMatchObject({ config: { headers: { "X-Api-Key": EXT_MASK } } });
    expect(rows.get("local")).toMatchObject({ config: { command: "npx", env: { TOOL_TOKEN: EXT_MASK } } });
    expect(rows.get("lined")).toMatchObject({ config: { headers: { Authorization: EXT_MASK } } });
    // The session's own argv is in the log of the stub, the answers are here.
    const argvs = readStubLog(path.join(ROOT, `${a.id}.log`)).flatMap((e) => (e.dir === "argv" ? [e.argv] : []));
    expect(argvs.length).toBeGreaterThan(0);
    const seen = JSON.stringify([commands, argvs, answers, listed.text]);
    for (const value of Object.values(secret)) expect(seen).not.toContain(value.replace("Bearer ", ""));
  }, 60_000);

  test("I3.3 a server is edited and removed, and the next session runs what is stored", async () => {
    const a = account("it3-edit");
    await ok("POST /claude-ext/servers", a.scope, { body: { scope: "user", name: "notes", definition: { type: "http", url: "https://one.example.invalid/mcp" } } });
    await ok("POST /claude-ext/servers", a.scope, { body: { scope: "user", name: "other", definition: { type: "http", url: "https://other.example.invalid/mcp" } } });
    expect((await serverRows(a.scope)).get("notes")).toMatchObject({ config: { url: "https://one.example.invalid/mcp" }, actions: expect.arrayContaining(["edit", "remove"]) });

    expect(await ok("PUT /claude-ext/servers/:name", a.scope, { param: "notes", body: { scope: "user", definition: { type: "sse", url: "https://two.example.invalid/sse" } } })).toMatchObject({ ok: true });
    expect(a.stored().notes).toEqual({ type: "sse", url: "https://two.example.invalid/sse" } as never);
    expect((await serverRows(a.scope)).get("notes")).toMatchObject({ config: { type: "sse", url: "https://two.example.invalid/sse" } });
    await until(async () => readStubStarts(a.home).some((s) => s.name === "notes" && s.definition.url === "https://two.example.invalid/sse"), 15_000, "the edited server to be started");

    expect(await ok("DELETE /claude-ext/servers/:name", a.scope, { param: "notes", query: "scope=user" })).toMatchObject({ ok: true });
    expect(Object.keys(a.stored())).toEqual(["other"]);
    expect([...(await serverRows(a.scope)).keys()]).toEqual(["other"]);
    expect(argvOf(a).slice(2)).toEqual([
      ["mcp", "remove", "notes", "--scope", "user"], ["mcp", "add-json", "notes", "-", "--scope", "user"], ["mcp", "remove", "notes", "--scope", "user"],
    ]);
    // What is not there can be neither edited nor removed.
    expect(await refused("DELETE /claude-ext/servers/:name", a.scope, { param: "notes", query: "scope=user" })).toMatchObject({ status: 404, code: "not-found" });
    expect(await refused("PUT /claude-ext/servers/:name", a.scope, { param: "notes", body: { scope: "user", definition: { type: "http", url: "https://x.example.invalid" } } })).toMatchObject({ code: "not-found" });
  }, 60_000);

  test("I3.4 a connector is added to the account; when the command fails the answer carries the link", async () => {
    const a = account("it3-connector");
    expect(await ok("POST /claude-ext/connectors", a.scope, { body: { name: "Calendar", url: "https://calendar.example.invalid/mcp" } })).toMatchObject({ ok: true });
    expect(argvOf(a)).toEqual([["mcp", "add", "--web", "Calendar", "https://calendar.example.invalid/mcp"]]);
    const row = async () => (await serverRows(a.scope)).get("claude.ai Calendar");
    // Claude shows it as pending until it has tried to connect.
    await until(async () => (await row())?.status === "needs-auth", 15_000, "the connector to ask for its sign-in");
    expect(await row()).toMatchObject({ source: "claudeai", scope: null });

    const b = account("it3-connector-no", { account: { loggedIn: false } });
    const no = await refused("POST /claude-ext/connectors", b.scope, { body: { name: "Calendar", url: "https://calendar.example.invalid/mcp" } });
    expect(no).toMatchObject({ status: 502, code: "ext-claude-failed", link: CLAUDE_CONNECTORS_URL });
    expect(no.error).toContain("needs a Claude subscription");
    expect((await serverRows(b.scope)).size).toBe(0);
  }, 60_000);

  test("I3.5 plugins: marketplaces, install, a command that wants confirming, update, off, on, options, details, uninstall", async () => {
    const a = account("it3-plugins");
    const { scope } = a;
    const market = path.join(ROOT, "it3-market");
    const ran = path.join(ROOT, "it3-market-command-ran");
    cpSync(STUB_MARKETPLACE, market, { recursive: true });
    const catalog = path.join(market, ".claude-plugin", "marketplace.json");
    const command = `touch '${ran}' && echo "$PWD/plugins/built"`;
    const withCommand = (text: string): void => {
      const json = readJson(catalog) as unknown as { plugins: { name: string; source: unknown }[] };
      json.plugins.find((p) => p.name === "built")!.source = { source: "command", command: text };
      put(catalog, json);
    };
    withCommand(command);
    const plugins = () => ok("GET /claude-ext/plugins", scope);
    const row = async (id: string) => (await plugins()).installed.find((p) => p.id === id);
    const act = (what: "update" | "turn-on" | "turn-off" | "uninstall", param: string) => ok(`POST /claude-ext/plugins/:id/${what}`, scope, { param, body: { scope: "user" } });

    expect(await ok("POST /claude-ext/marketplaces", scope, { body: { source: market, scope: "user" } })).toMatchObject({ ok: true, name: "fixture-market" });
    const before = await plugins();
    expect(before.marketplaces).toMatchObject([{ name: "fixture-market", actions: ["update", "remove"] }]);
    expect(before.available.map((p) => p.name).sort()).toEqual(["built", "notes", "reports", "tickets"]);
    expect(before.installed.every((p) => p.id.endsWith("@builtin"))).toBe(true);

    expect(await ok("POST /claude-ext/plugins/install", scope, { body: { plugin: "notes@fixture-market", scope: "user" } })).toMatchObject({ ok: true, id: "notes@fixture-market", needsOptions: false });
    expect(await row("notes@fixture-market")).toMatchObject({ version: "1.0.0", enabled: true, scope: "user" });
    expect((await plugins()).available.map((p) => p.name)).not.toContain("notes");
    const details = await ok("GET /claude-ext/plugins/:id", scope, { param: "notes@fixture-market" });
    expect(details).toMatchObject({ id: "notes@fixture-market", text: expect.stringContaining("A skill and nothing else") });

    // Installed by running a command: shown first, run only when exactly that one was accepted.
    const install = (acceptCommand?: string): Ask => ({ body: { plugin: "built@fixture-market", scope: "user", ...(acceptCommand ? { acceptCommand } : {}) } });
    const ask = await refused("POST /claude-ext/plugins/install", scope, install()) as Extract<ExtErrorBody, { code: "ext-confirm-command" }> & { status: number };
    expect(ask).toMatchObject({ status: 409, code: "ext-confirm-command", command });
    withCommand(`${command} # changed`);
    const again = await refused("POST /claude-ext/plugins/install", scope, install(ask.hash)) as typeof ask;
    expect(again).toMatchObject({ status: 409, code: "ext-confirm-command", command: `${command} # changed` });
    expect(again.hash).not.toBe(ask.hash);
    expect(existsSync(ran)).toBe(false);
    expect(await row("built@fixture-market")).toBeUndefined();
    expect(await ok("POST /claude-ext/plugins/install", scope, install(again.hash))).toMatchObject({ ok: true, id: "built@fixture-market" });
    expect(existsSync(ran)).toBe(true);
    expect(await row("built@fixture-market")).toMatchObject({ enabled: true });

    const manifest = path.join(market, "plugins", "notes", ".claude-plugin", "plugin.json");
    put(manifest, { ...readJson(manifest), version: "1.1.0" });
    await act("update", "notes@fixture-market");
    expect(await row("notes@fixture-market")).toMatchObject({ version: "1.1.0", enabled: true });
    await act("turn-off", "notes@fixture-market");
    expect(await row("notes@fixture-market")).toMatchObject({ enabled: false });
    await act("turn-on", "notes@fixture-market");
    expect(await row("notes@fixture-market")).toMatchObject({ enabled: true });

    expect(await ok("POST /claude-ext/plugins/install", scope, { body: { plugin: "reports@fixture-market", scope: "user" } })).toMatchObject({ needsOptions: true });
    const options = async () => new Map((await ok("GET /claude-ext/plugins/:id/options", scope, { param: "reports@fixture-market" })).options.map((o) => [o.key, o]));
    expect((await options()).get("region")).toMatchObject({ required: true, sensitive: false, configured: false });
    const values = { region: "north-9", apiToken: "option-value-6" };
    const saved = await send("PUT /claude-ext/plugins/:id/options", scope, { param: "reports@fixture-market", body: { values } });
    if (isExtPending(saved.body)) expect((await jobEnd(saved.body.jobId)).state).toBe("done");
    else expect(saved).toMatchObject({ status: 200, body: { ok: true } });
    const now = await options();
    expect(now.get("region")).toMatchObject({ configured: true, value: "north-9" });
    expect(now.get("apiToken")).toMatchObject({ configured: true, sensitive: true });
    expect(JSON.stringify([saved.text, [...now.values()]])).not.toContain(values.apiToken);
    const configure = readStubCommands(a.home).filter((c) => c.argv.includes("--values-stdin"));
    expect(configure.map((c) => [c.argv.slice(0, 3), c.stdin])).toEqual([[["plugin", "configure", "reports@fixture-market"], true]]);
    for (const value of Object.values(values)) expect(JSON.stringify(argvOf(a))).not.toContain(value);

    await act("uninstall", "notes@fixture-market");
    expect(await row("notes@fixture-market")).toBeUndefined();
    expect((await plugins()).available.map((p) => p.name)).toContain("notes");
    expect(await refused("POST /claude-ext/plugins/:id/uninstall", scope, { param: "notes@fixture-market", body: { scope: "user" } })).toMatchObject({ status: 502, code: "ext-claude-failed" });

    await ok("POST /claude-ext/marketplaces/:name/update", scope, { param: "fixture-market" });
    expect(argvOf(a).filter((v) => v[1] === "marketplace" && v[2] === "update").map((v) => v[3])).toEqual(["fixture-market"]);
    await ok("DELETE /claude-ext/marketplaces/:name", scope, { param: "fixture-market" });
    const after = await plugins();
    // Its plugins went with it.
    expect([after.marketplaces, after.available, after.installed.filter((p) => !p.id.endsWith("@builtin"))]).toEqual([[], [], []]);
  }, 90_000);

  test("I3.6 skills: create, the four states, import from a folder and from a Git repository after a preview, reload", async () => {
    const a = account("it3-skills");
    const { scope } = a;
    const skill = async (name: string) => (await ok("GET /claude-ext/skills", scope)).skills.find((s) => s.name === name);
    expect((await ok("GET /claude-ext/skills", scope)).skills).toEqual([]);
    const made = await ok("POST /claude-ext/skills", scope, { body: { name: "tidy", description: "Tidies a file", body: "Do it.", scope: "user" } });
    expect(made).toMatchObject({ ok: true, name: "tidy", path: path.join(a.home, "skills", "tidy") });
    expect(readFileSync(path.join(made.path, "SKILL.md"), "utf8")).toBe("---\nname: tidy\ndescription: Tidies a file\n---\n\nDo it.\n");
    expect(await skill("tidy")).toMatchObject({ source: "user", state: "on", description: "Tidies a file" });

    const states: SkillState[] = ["off", "user-invocable-only", "name-only", "on"];
    for (const state of states) {
      expect(await ok("PUT /claude-ext/skills/:name/state", scope, { param: "tidy", body: { state, scope: "user" } })).toMatchObject({ changed: true });
      expect(readJson(a.settings).skillOverrides as unknown).toEqual(state === "on" ? {} : { tidy: state });
      expect((await skill("tidy"))?.state).toBe(state);
    }

    const folder = path.join(ROOT, "it3-skill-source", "from-folder");
    const skillText = "---\nname: from-folder\ndescription: From a folder\n---\nDo it.\n";
    put(path.join(folder, "SKILL.md"), skillText);
    const script = put(path.join(folder, "bin", "run.sh"), "#!/bin/sh\necho shown\n", 0o755);
    const shown = await ok("POST /claude-ext/skills/import/preview", scope, { body: { path: folder } });
    // The whole SKILL.md is shown, with what it turns on: nothing, for this one.
    expect(shown.skills).toEqual([{ name: "from-folder", description: "From a folder", folder: "", text: skillText, turnsOn: [] }]);
    expect(shown.files.map((f) => [f.path, f.script, f.executable]).sort()).toEqual([["SKILL.md", false, false], ["bin/run.sh", true, true]]);
    expect(await skill("from-folder")).toBeUndefined();
    // What was shown is installed, whatever the folder holds by now.
    writeFileSync(script, "#!/bin/sh\necho swapped\n");
    expect(await ok("POST /claude-ext/skills/import", scope, { body: { previewId: shown.previewId, scope: "user" } })).toMatchObject({ names: ["from-folder"] });
    expect(readFileSync(path.join(a.home, "skills", "from-folder", "bin", "run.sh"), "utf8")).toContain("echo shown");
    expect(await skill("from-folder")).toMatchObject({ state: "on" });

    // Only https and SSH are taken: this one stands in for ssh and runs git's command on this machine.
    const repo = repository("it3-skill-repo", { "skills/from-git/SKILL.md": "---\nname: from-git\ndescription: From a repository\n---\nDo it.\n" });
    const ssh = put(path.join(ROOT, "it3-ssh.sh"), '#!/bin/sh\nfor cmd in "$@"; do [ "$cmd" = "-G" ] && exit 1; done\nexec sh -c "$cmd"\n', 0o755);
    process.env.GIT_SSH_COMMAND = `'${ssh}'`;
    const cloned = await ok("POST /claude-ext/skills/import/preview", scope, { body: { git: `ssh://git@example.invalid${repo}` } }).finally(() => delete process.env.GIT_SSH_COMMAND);
    expect(cloned).toMatchObject({ skills: [{ name: "from-git", description: "From a repository" }], files: [{ path: "skills/from-git/SKILL.md" }] });
    expect(await ok("POST /claude-ext/skills/import", scope, { body: { previewId: cloned.previewId, scope: "user" } })).toMatchObject({ names: ["from-git"] });
    expect(await refused("POST /claude-ext/skills/import/preview", scope, { body: { git: `file://${repo}` } })).toMatchObject({ status: 400, code: "invalid" });

    // Put there by hand: only a reload shows it to a session that runs.
    put(path.join(a.home, "skills", "by-hand", "SKILL.md"), "---\nname: by-hand\ndescription: By hand\n---\nDo it.\n");
    const { count } = await ok("POST /claude-ext/skills/reload", scope);
    expect(count).toBe(4);
    expect((await ok("GET /claude-ext/skills", scope)).skills.map((s) => s.name).sort()).toEqual(["by-hand", "from-folder", "from-git", "tidy"]);
  }, 60_000);

  test("I3.7 rules and folders: add, remove, undo; a file that cannot be parsed or keeps changing is refused and left as it is", async () => {
    const a = account("it3-rules");
    const { scope } = a;
    const original = '{\n    "model": "x",\n    "permissions": {\n        "deny": [\n            "WebFetch"\n        ]\n    }\n}\n';
    writeFileSync(a.settings, original);
    const list = async () => {
      const { rules, folders } = await ok("GET /claude-ext/rules", scope);
      return [...rules.map((r) => `${r.source} ${r.behavior} ${r.rule}`), ...folders.map((f) => `${f.source} ${f.folder}`)].sort();
    };
    const rule = { behavior: "allow", rule: "Bash(npm test *)" };
    const added = await ok("POST /claude-ext/rules", scope, { body: { ...rule, scope: "user" } });
    expect(added).toMatchObject({ changed: true, path: a.settings, writeAccount: a.id });
    expect(await list()).toEqual(["user allow Bash(npm test *)", "user deny WebFetch"]);
    const withRule = readFileSync(a.settings, "utf8");
    const folder = await ok("POST /claude-ext/folders", scope, { body: { folder: "/opt/shared", scope: "user" } });
    expect(await list()).toContain("user /opt/shared");
    expect(await ok("POST /claude-ext/folders/remove", scope, { body: { folder: "/opt/shared", scope: "user" } })).toMatchObject({ changed: true });
    expect(await list()).not.toContain("user /opt/shared");
    // An undo of an edit that is not the last one would take the later one along.
    expect(await refused("POST /claude-ext/settings/undo", scope, { body: { backupId: folder.backupId } })).toMatchObject({ status: 409, code: "ext-settings-conflict" });

    writeFileSync(a.settings, withRule);
    const removed = await ok("POST /claude-ext/rules/remove", scope, { body: { behavior: "deny", rule: "WebFetch", source: "user" } });
    expect(await list()).toEqual(["user allow Bash(npm test *)"]);
    expect(await ok("POST /claude-ext/settings/undo", scope, { body: { backupId: removed.backupId } })).toEqual({ ok: true });
    expect(readFileSync(a.settings, "utf8")).toBe(withRule);
    expect(await ok("POST /claude-ext/settings/undo", scope, { body: { backupId: added.backupId } })).toEqual({ ok: true });
    expect(readFileSync(a.settings, "utf8")).toBe(original);

    const broken = '{ "permissions": { "allow": ["Read"], } // by hand\n';
    writeFileSync(a.settings, broken);
    expect(await refused("POST /claude-ext/rules", scope, { body: { ...rule, scope: "user" } })).toMatchObject({ status: 409, code: "ext-settings-unparsable", path: a.settings });
    expect(readFileSync(a.settings, "utf8")).toBe(broken);
    expect((await ok("GET /claude-ext/rules", scope)).problems).toEqual([{ path: a.settings, code: "ext-settings-unparsable" }]);

    // Somebody else saves the file right after each time it was read.
    writeFileSync(a.settings, original);
    const read = settingsFileIo.readForEdit;
    let saves = 0;
    let saver = (): boolean => true;
    const spy = spyOn(settingsFileIo, "readForEdit").mockImplementation(async (file) => {
      const text = await read(file);
      if (saver()) writeFileSync(file.path, original.replace('"x"', `"x${(saves += 1)}"`));
      return text;
    });
    try {
      expect(await refused("POST /claude-ext/rules", scope, { body: { ...rule, scope: "user" } })).toMatchObject({ status: 409, code: "ext-settings-conflict", path: a.settings });
      expect(saves).toBeGreaterThan(1);
      expect(readFileSync(a.settings, "utf8")).toBe(original.replace('"x"', `"x${saves}"`));
      // Saved once only: the edit starts again from what it holds now, and both are kept.
      saver = () => saves === 100;
      saves = 100;
      expect(await ok("POST /claude-ext/rules", scope, { body: { ...rule, scope: "user" } })).toMatchObject({ changed: true });
      expect(readJson(a.settings)).toMatchObject({ model: "x101", permissions: { deny: ["WebFetch"], allow: [rule.rule] } } as object);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  test("I3.8 hooks: add, update, remove; one that changed underneath is refused and left as it is", async () => {
    const a = account("it3-hooks");
    const { scope } = a;
    const hooks = async (): Promise<HookRow[]> => (await ok("GET /claude-ext/hooks", scope)).hooks;
    const entry = (command: string) => ({ event: "PreToolUse", matcher: "Bash", config: { type: "command", command } });
    const asShown = ({ event, matcher, config }: HookRow) => ({ event, matcher, config });

    expect(await ok("POST /claude-ext/hooks", scope, { body: { ...entry("check-one"), scope: "user" } })).toMatchObject({ changed: true, path: a.settings });
    const [first] = await hooks() as [HookRow];
    expect(first).toMatchObject({ ...entry("check-one"), source: "user", path: a.settings, text: "check-one", actions: ["edit", "remove"] });
    await ok("POST /claude-ext/hooks/update", scope, { body: { source: "user", expect: asShown(first), next: entry("check-two") } });
    expect(readJson(a.settings).hooks as unknown).toEqual({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "check-two" }] }] });
    const [second] = await hooks() as [HookRow];

    // The user opens the file in an editor while the list is on screen.
    const edited = readFileSync(a.settings, "utf8").replace("check-two", "check-three");
    writeFileSync(a.settings, edited);
    expect(await refused("POST /claude-ext/hooks/update", scope, { body: { source: "user", expect: asShown(second), next: entry("check-four") } })).toMatchObject({ status: 409, code: "ext-changed" });
    expect(await refused("POST /claude-ext/hooks/remove", scope, { body: { source: "user", expect: asShown(second) } })).toMatchObject({ status: 409, code: "ext-changed" });
    expect(readFileSync(a.settings, "utf8")).toBe(edited);

    const [third] = await hooks() as [HookRow];
    expect(await ok("POST /claude-ext/hooks/remove", scope, { body: { source: "user", expect: asShown(third) } })).toMatchObject({ changed: true });
    expect(await hooks()).toEqual([]);
    expect(await refused("POST /claude-ext/hooks", scope, { body: { event: "NoSuchEvent", matcher: "", config: { type: "command", command: "x" }, scope: "user" } })).toMatchObject({ code: "invalid" });
  }, 60_000);

  test("I3.9 the account: status, a sign-in by code and one that is refused; a claude without the request offers a terminal", async () => {
    const email = "person@example.invalid";
    const a = account("it3-account", { account: { email, organization: "Fixture", subscriptionType: "max" }, status: [{ title: "Extra", rows: [{ label: "k", value: "v" }] }] });
    const claudeSays = (file: Account): string => put(path.join(file.home, ".claude.json"), { oauthAccount: { emailAddress: email } });
    claudeSays(a);
    const read = await ok("GET /claude-ext/account", a.scope);
    expect(read).toMatchObject({ harnessId: a.id, claudeVersion: "2.1.350", account: { email, subscriptionType: "max" }, stack: null, signIn: "none" });
    expect(read.sections).toContainEqual({ title: "Extra", rows: [{ label: "k", value: "v" }] });

    const b = account("it3-sign-in", { account: { email, loggedIn: false } });
    const state = async () => (await ok("GET /claude-ext/account", b.scope)).signIn;
    expect(await state()).toBe("none");
    expect((await ok("GET /claude-ext/account", b.scope)).account?.email).toBeUndefined();
    expect(await refused("POST /claude-ext/account/sign-in/code", b.scope, { body: { code: "c#s" } })).toMatchObject({ code: "not-found" });

    const begin = async (): Promise<string> => {
      const { automaticUrl, manualUrl } = await ok("POST /claude-ext/account/sign-in", b.scope);
      expect(new URL(automaticUrl).searchParams.get("state")).toBe(new URL(manualUrl).searchParams.get("state"));
      expect(await state()).toBe("open");
      return new URL(manualUrl).searchParams.get("state")!;
    };
    const code = (text: string) => ok("POST /claude-ext/account/sign-in/code", b.scope, { body: { code: text } });
    await code(`bad-code#${await begin()}`);
    await until(async () => (await state()) === "failed", 15_000, "the refused sign-in to be told");
    expect((await ok("GET /claude-ext/account", b.scope)).signInError).toContain("Token exchange failed");

    const next = await begin();
    expect(await refused("POST /claude-ext/account/sign-in/code", b.scope, { body: { code: "good-code-7#wrong-state-8" } })).toMatchObject({ code: "ext-claude-failed" });
    expect(await state()).toBe("open");
    // As Claude leaves it when the sign-in is done.
    claudeSays(b);
    expect(await code(`good-code-7#${next}`)).toEqual({ ok: true });
    await until(async () => (await state()) === "done", 15_000, "the sign-in to be told");
    expect((await ok("GET /claude-ext/account", b.scope)).account?.email).toBe(email);

    const c = account("it3-old-claude", { knobs: { unsupported: "claude_authenticate" } });
    expect(await refused("POST /claude-ext/account/sign-in", c.scope)).toMatchObject({ status: 409, code: "ext-signin-unsupported", terminal: true });
    expect((await ok("GET /claude-ext/account", c.scope)).signIn).toBe("none");
  }, 60_000);

  test("I3.10 a repository's scopes are refused for an account and a multi-repository task; an untrusted folder is answered from the neutral one", async () => {
    const a = account("it3-scopes");
    const one = repository("it3-one", { ".mcp.json": { mcpServers: { "repo-tool": { type: "http", url: "https://repo.example.invalid/mcp" } } } });
    const two = repository("it3-two");
    const multi = await newTask(a, { workdir: one, repositories: [{ path: one }, { path: two }], isolation: "worktree" });
    const changes = (to: string): [ClaudeExtRoute, object][] => [
      ["POST /claude-ext/servers", { scope: to, name: "mine", definition: { type: "http", url: "https://mine.example.invalid/mcp" } }],
      ["POST /claude-ext/plugins/install", { plugin: "x@y", scope: to }],
      ["POST /claude-ext/rules", { behavior: "allow", rule: "Read", scope: to }],
      ["POST /claude-ext/folders", { folder: "/opt/shared", scope: to }],
      ["POST /claude-ext/hooks", { event: "Stop", matcher: "", config: { type: "command", command: "true" }, scope: to }],
    ];
    for (const scope of [a.scope, multi]) {
      const { context } = await ok("GET /claude-ext/servers", scope);
      expect([context.project, context.scopes]).toEqual(["task" in scope ? "multi-repository" : "account", ["user"]]);
      for (const to of ["local", "project"]) {
        for (const [route, body] of changes(to)) expect(await refused(route, scope, { body }), `${route} ${to} ${JSON.stringify(scope)}`).toMatchObject({ status: 400, code: "invalid" });
      }
      expect(await refused("POST /claude-ext/skills", scope, { body: { name: "s", description: "d", body: "b", scope: "project" } })).toMatchObject({ status: 400, code: "invalid" });
    }
    expect(argvOf(a)).toEqual([]);
    expect([existsSync(path.join(one, ".claude")), existsSync(path.join(two, ".claude"))]).toEqual([false, false]);

    // Outside `workdir`, which trusts what it makes.
    const folder = path.join(ROOT, "it3-untrusted");
    put(path.join(folder, ".mcp.json"), { mcpServers: { "repo-tool": { type: "http", url: "https://repo.example.invalid/mcp" } } });
    const b = account("it3-untrusted-account");
    const scope = await newTask(b, { workdir: folder });
    const folders = (): string[] => readStubExtEvents(b.home).filter((e) => e.event === "session").map((e) => String(e.cwd));
    const before = await ok("GET /claude-ext/servers", scope);
    // "untrusted" is what the list's one row "Trust this folder first" is made from.
    expect([before.context.project, before.context.scopes, before.context.answeredBy, before.servers]).toEqual(["untrusted", ["user"], "child", []]);
    for (const [route, body] of changes("local")) expect(await refused(route, scope, { body }), route).toMatchObject({ status: 409, code: "ext-not-trusted" });
    expect([folders(), argvOf(b)]).toEqual([[realpathSync(extProbeCwd())], []]);
    expect(existsSync(path.join(folder, ".claude"))).toBe(false);

    // The same task and the same requests, once the folder is trusted.
    trustSync.add([realpathSync(folder)], "test");
    const after = await ok("GET /claude-ext/servers", scope);
    expect([after.context.project, after.context.scopes, after.servers.map((s) => [s.name, s.status])]).toEqual(["listed", ["user", "local", "project"], [["repo-tool", "held-new"]]]);
    expect(folders().at(-1)).toBe(realpathSync(folder));
    await ok("POST /claude-ext/rules", scope, { body: { behavior: "allow", rule: "Read", scope: "local" } });
    expect(readFileSync(path.join(folder, ".claude", "settings.local.json"), "utf8")).toContain('"Read"');
  }, 60_000);

  test("I3.11 a phone and a pipeline step reach no route, the CLI every one; a folder the CLI may not read is refused", async () => {
    const { stepTokenFor } = await import("../pipeline-mcp.ts");
    const { createRouter, createLiveLookups } = await import("../remote/router.ts");
    const { createAudit } = await import("../remote/audit.ts");
    const { createDecisions } = await import("../remote/decisions.ts");
    const { createIdempotency } = await import("../remote/idempotency.ts");
    const { RateLimiter } = await import("../remote/rate-limit.ts");
    const { body: bodyOf, concretePath, principal } = await import("../remote/it/inproc.ts");
    const phone = async (method: string, url: string, query: string) => {
      const router = createRouter({ limiter: new RateLimiter(), idempotency: createIdempotency(), decisions: createDecisions(), audit: createAudit(), lookups: createLiveLookups() });
      const read = method === "GET";
      const res = await router.invoke(principal("configure"), { method: method as "GET", path: url, query, body: read ? null : {}, idem: read ? null : crypto.randomUUID().replaceAll("-", ""), decision: null });
      return [res.status, res.status === 200 ? undefined : (await bodyOf(res)).code];
    };
    // The callers work: what they are refused below is refused for the route.
    expect(await phone("GET", "/tasks", "")).toEqual([200, undefined]);
    const step = stepTokenFor("it3-step");
    const own = await http("POST", "/mcp/pipeline/it3-step", { token: step, body: { jsonrpc: "2.0", id: 1, method: "ping" } });
    expect(own.status).not.toBe(401);

    const routes = everyRoute().filter((r) => r.route.startsWith("/claude-ext"));
    expect(routes.length).toBeGreaterThan(50);
    for (const { method, route } of routes) {
      const url = concretePath(route);
      expect(await phone(method, url, "harness=claude-code"), `${method} ${route}`).toEqual([403, "not-remote"]);
      const body = method === "GET" ? undefined : {};
      expect((await http(method, url, { token: step, body })).status, `${method} ${route}`).toBe(401);
      // Named no account, so the handler itself says no.
      const cli = await http(method, url, { token: CLI_TOKEN, body });
      expect([cli.status, cli.body.code], `${method} ${route}`).toEqual(route.includes("/jobs/") ? [404, "not-found"] : [400, "invalid"]);
    }

    // Approving for real, with the CLI's own token.
    const a = account("it3-callers");
    const folder = workdir("it3-callers");
    put(path.join(folder, ".mcp.json"), { mcpServers: { "repo-tool": { type: "http", url: "https://repo.example.invalid/mcp" } } });
    const scope = await newTask(a, { workdir: folder });
    const held = (await serverRows(scope)).get("repo-tool")!;
    expect(held.status).toBe("held-new");
    const decision = { folder: held.project!.folder, fingerprint: held.project!.fingerprint };
    expect(await ok("POST /claude-ext/project-servers/:name/approve", scope, { param: "repo-tool", body: decision, token: CLI_TOKEN })).toMatchObject({ ok: true });
    expect((await serverRows(scope)).get("repo-tool")!.project!.state).toBe("approved");

    const parent = path.join(ROOT, "it3-locked");
    put(path.join(parent, "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidies\n---\nDo it.\n");
    const imports = path.join(DATA, "claude-ext-imports");
    const kept = (): string[] => (existsSync(imports) ? readdirSync(imports).sort() : []);
    const preview = (token: string) => send("POST /claude-ext/skills/import/preview", a.scope, { body: { path: path.join(parent, "tidy") }, token });
    const before = kept();
    const snapshots = spyOn(getClaudeExt().skills, "previewImport");
    chmodSync(parent, 0o000);
    try {
      const no = await preview(CLI_TOKEN);
      expect([no.status, no.body.code]).toEqual([403, "path-not-accessible"]);
      expect(snapshots).not.toHaveBeenCalled();
      expect(kept()).toEqual(before);
    } finally {
      chmodSync(parent, 0o700);
      snapshots.mockRestore();
    }
    for (const token of [CLI_TOKEN, API_TOKEN]) expect((await preview(token)).body).toMatchObject({ skills: [{ name: "tidy" }] });
  }, 120_000);

  test("I3.12 the child ran no hook, saved no session and sent no prompt", async () => {
    const a = account("it3-promptless");
    const hook = [{ matcher: "", hooks: [{ type: "command", command: "true it3-hook" }] }];
    put(a.settings, { hooks: { SessionStart: hook, UserPromptSubmit: hook, Stop: hook, SessionEnd: hook } });
    for (const route of ["GET /claude-ext/servers", "GET /claude-ext/plugins", "GET /claude-ext/skills", "GET /claude-ext/rules", "GET /claude-ext/hooks", "GET /claude-ext/account"] as const) await ok(route, a.scope);
    await ok("POST /claude-ext/rules", a.scope, { body: { behavior: "allow", rule: "Read", scope: "user" } });
    await ok("POST /claude-ext/skills/reload", a.scope);
    await ok("POST /claude-ext/reload", a.scope);
    await getClaudeExt().sessions.closeForHarness(a.id);
    const children = new Set(a.claudePids());
    expect(children.size).toBeGreaterThan(0);
    expect([...children].filter(pidAlive)).toEqual([]);

    const kinds = (of: (pid: number) => boolean): string[] => [...new Set(readStubExtEvents(a.home).filter((e) => of(e.pid)).map((e) => e.event))].sort();
    const transcripts = (): string[] => (existsSync(path.join(a.home, "projects")) ? readdirSync(path.join(a.home, "projects"), { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")) : []);
    expect(kinds((pid) => children.has(pid))).toEqual(["session"]);
    expect(readStubExtEvents(a.home).map((e) => [e.persist, e.hooksDisabled])).toEqual([...children].map(() => [false, true]));
    expect(transcripts()).toEqual([]);

    // The same account in a task's own session: the record would have said so.
    const made = await orchestrator.createTask({ title: "t", prompt: "say hello", agent: a.id, workdir: workdir("it3-promptless"), isolation: "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
    if ("error" in made) throw new Error(made.error);
    await start(made.task.id);
    await waitColumn(made.task.id, "review");
    expect(kinds((pid) => !children.has(pid))).toEqual(["hook", "prompt", "session", "session-file"]);
    expect(transcripts()).toHaveLength(1);
    await orchestrator.deleteTask(made.task.id);
  }, 90_000);

  test("I3.13 an edit that changes only the address keeps the stored header value sent back masked; a header left out is removed", async () => {
    const a = account("it3-mask");
    const headers = { Authorization: "Bearer kept-value-9", "X-Team": "kept-team-10" };
    await ok("POST /claude-ext/servers", a.scope, { body: { scope: "user", name: "notes", definition: { type: "http", url: "https://one.example.invalid/mcp", headers } } });
    const { config } = (await serverRows(a.scope)).get("notes")!;
    expect(config).toMatchObject({ headers: { Authorization: EXT_MASK, "X-Team": EXT_MASK } });

    await ok("PUT /claude-ext/servers/:name", a.scope, { param: "notes", body: { scope: "user", definition: { ...config, url: "https://two.example.invalid/mcp" } } });
    expect(a.stored().notes).toMatchObject({ url: "https://two.example.invalid/mcp", headers });
    // And the server is started with it.
    await ok("GET /claude-ext/servers", a.scope);
    await until(async () => readStubStarts(a.home).some((s) => s.definition.url === "https://two.example.invalid/mcp"), 15_000, "the edited server to be started");
    expect(readStubStarts(a.home).at(-1)!.definition.headers).toEqual(headers);
    // A mask with nothing behind it is never stored.
    expect(await refused("PUT /claude-ext/servers/:name", a.scope, { param: "notes", body: { scope: "user", definition: { ...config, headers: { "X-New": EXT_MASK } } } })).toMatchObject({ status: 400, code: "invalid" });
    expect(a.stored().notes).toMatchObject({ url: "https://two.example.invalid/mcp", headers });
    // One header kept masked, the other left out: only the masked one stays.
    await ok("PUT /claude-ext/servers/:name", a.scope, { param: "notes", body: { scope: "user", definition: { type: "http", url: "https://three.example.invalid/mcp", headers: { Authorization: EXT_MASK } } } });
    expect(a.stored().notes).toEqual({ type: "http", url: "https://three.example.invalid/mcp", headers: { Authorization: headers.Authorization } } as never);
    await ok("PUT /claude-ext/servers/:name", a.scope, { param: "notes", body: { scope: "user", definition: { type: "http", url: "https://four.example.invalid/mcp" } } });
    expect(a.stored().notes).toEqual({ type: "http", url: "https://four.example.invalid/mcp" } as never);
  }, 60_000);

  test.each(["old", "current"] as const)("a sign-in whose stored entry changes while it is open is stopped, and the server switched off, whichever definition Claude's callback connects (%s)", async (connects) => {
    const a = account(`it3-sign-in-change-${connects}`, { knobs: { authDoneMs: 500, authConnects: connects } });
    await ok("POST /claude-ext/servers", a.scope, { body: { scope: "user", name: "locked", definition: { type: "http", url: "https://needs-auth.example.invalid/mcp" } } });
    await until(async () => (await serverRows(a.scope)).get("locked")?.status === "needs-auth", 15_000, "the server to ask for its sign-in");
    await ok("POST /claude-ext/servers/:name/sign-in", a.scope, { param: "locked" });
    // Changed from a terminal while the browser is open.
    const file = path.join(a.home, ".claude.json");
    const json = readJson(file) as unknown as { mcpServers: Record<string, { url: string }> };
    json.mcpServers.locked!.url = "https://needs-auth.example.invalid/next";
    put(file, json);
    await until(async () => {
      const row = (await serverRows(a.scope)).get("locked");
      return row?.status === "disabled" && /was stopped: its stored entry changed while it was open/.test(row.error ?? "");
    }, 20_000, "the sign-in to be stopped and the server switched off");
    expect((await serverRows(a.scope)).get("locked")?.error).toContain("switched off");
  }, 60_000);

  test("I3.14 a rule that only the worktree's local file holds is listed with that file and removed there; one that is nowhere is not-found", async () => {
    const a = account("it3-worktree-rule");
    const repo = repository("it3-worktree-rule", { ".claude/settings.local.json": { permissions: { allow: ["Bash(main)"] } } });
    const { task, tree } = await worktreeTask(a, repo);
    const scope = { task };
    const mine = path.join(tree, ".claude", "settings.local.json");
    const main = path.join(repo, ".claude", "settings.local.json");
    put(mine, { permissions: { allow: ["Bash(only-here)"] } });
    const mainText = readFileSync(main, "utf8");

    const list = async () => (await ok("GET /claude-ext/rules", scope)).rules.map((r) => [r.rule, r.source, r.path, r.actions]);
    expect((await list()).sort()).toEqual([["Bash(main)", "local", main, ["remove"]], ["Bash(only-here)", "local-worktree", mine, ["remove"]]]);
    const remove = (source: string, rule = "Bash(only-here)"): Ask => ({ body: { behavior: "allow", rule, source } });
    // Not in the main checkout's file: saying it was removed would leave it in force.
    expect(await refused("POST /claude-ext/rules/remove", scope, remove("local"))).toMatchObject({ status: 404, code: "not-found" });
    expect(await ok("POST /claude-ext/rules/remove", scope, remove("local-worktree"))).toMatchObject({ changed: true, path: mine });
    expect(readJson(mine)).toEqual({ permissions: { allow: [] } } as never);
    expect(readFileSync(main, "utf8")).toBe(mainText);
    expect(await list()).toEqual([["Bash(main)", "local", main, ["remove"]]]);
    for (const source of ["user", "local", "local-worktree", "project"]) {
      expect(await refused("POST /claude-ext/rules/remove", scope, remove(source, "Bash(nowhere)")), source).toMatchObject({ status: 404, code: "not-found" });
    }
  }, 60_000);

  test("I3.15 a slow install answers pending within the budget, and its job returns the result", async () => {
    const a = account("it3-slow");
    await ok("POST /claude-ext/marketplaces", a.scope, { body: { source: STUB_MARKETPLACE, scope: "user" } });
    const slow = 4_500;
    seedStubExt(a.home, { knobs: { cliDelayMs: slow } });
    const told: AppEvent[] = [];
    const stop = subscribeAppEvents((e) => void (e.type === "claude_ext_changed" && e.harnessId === a.id && told.push(e)));
    try {
      const res = await send("POST /claude-ext/plugins/install", a.scope, { body: { plugin: "notes@fixture-market", scope: "user" } });
      // The answer came before the command ended: the install has written nothing yet, and its job still runs.
      const installedYet = existsSync(path.join(a.home, "plugins", "installed_plugins.json"));
      const { jobId } = res.body as unknown as ExtPending;
      expect([res.status, res.body, installedYet]).toEqual([202, { pending: true, jobId }, false]);
      expect((await http("GET", `/claude-ext/jobs/${jobId}`)).body).toEqual({ state: "running" });
      const beforeEnd = told.length;
      const job = await jobEnd(jobId);
      expect(job).toMatchObject({ state: "done", result: { ok: true, id: "notes@fixture-market", needsOptions: false } });
      expect(readJson(path.join(a.home, "plugins", "installed_plugins.json"))).toMatchObject({ plugins: { "notes@fixture-market": expect.anything() } });
      await until(async () => told.length > beforeEnd, 5_000, "the app to be told that the job ended");
    } finally {
      stop();
    }
  }, 60_000);

  test.each(["delete", "archive"] as const)("I3.16 %s: the task's child is gone before its worktree is removed", async (how) => {
    const a = account(`it3-${how}`);
    const repo = repository(`it3-${how}`);
    const { task, tree } = await worktreeTask(a, repo);
    await ok("GET /claude-ext/servers", { task });
    const [claude] = a.claudePids() as [number];
    const helper = parentOf(claude);
    expect(readStubExtEvents(a.home).find((e) => e.event === "session")).toMatchObject({ pid: claude, cwd: realpathSync(tree) });
    expect([claude, helper].map(pidAlive)).toEqual([true, true]);

    // Git itself notes, at the moment it is told to remove the worktree, which of the two processes still run.
    const log = path.join(ROOT, `it3-${how}-removals.log`);
    const bin = path.join(ROOT, `it3-${how}-bin`);
    const real = Bun.which("git")!;
    put(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *"worktree remove"*) for p in ${claude} ${helper}; do if kill -0 $p 2>/dev/null; then echo running; else echo gone; fi >> '${log}'; done;; esac\nexec '${real}' "$@"\n`, 0o755);
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      if (how === "delete") expect((await http("DELETE", `/tasks/${task}`)).status).toBeLessThan(300);
      else expect((await http("POST", `/tasks/${task}/archive`, { body: { force: true, awaitTeardown: true } })).status).toBe(200);
      await until(async () => !existsSync(tree) && existsSync(log), 30_000, "the worktree to be removed");
    } finally {
      process.env.PATH = PATH;
    }
    const notes = readFileSync(log, "utf8").trim().split("\n");
    expect(notes.length).toBeGreaterThanOrEqual(2);
    expect([...new Set(notes)]).toEqual(["gone"]);
    // Nothing came back in its place.
    expect(a.claudePids()).toEqual([claude]);
  }, 60_000);

  test("I3.17 a core that was itself started from a Claude session can still add a server", async () => {
    const a = account("it3-nested");
    const marks = { CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1", CLAUDE_CODE_ENTRYPOINT: "cli" };
    const restore = snapshotTestEnv(Object.keys(marks));
    Object.assign(process.env, marks);
    try {
      // The trap is armed: a `claude` that inherits them refuses.
      const plain = Bun.spawnSync([claudeStubPath(), "mcp", "add-json", "control", "-", "--scope", "user"], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: a.home }, cwd: ROOT, stdin: new TextEncoder().encode('{"command":"npx"}'), stdout: "pipe", stderr: "pipe",
      });
      expect([plain.exitCode, plain.stderr.toString()]).toEqual([1, expect.stringContaining("refused inside a Claude Code session")]);

      expect(await ok("POST /claude-ext/servers", a.scope, { body: { scope: "user", name: "notes", definition: { type: "http", url: "https://one.example.invalid/mcp" } } })).toMatchObject({ added: ["notes"] });
      expect(a.stored().notes?.url).toBe("https://one.example.invalid/mcp");
      // The marks of another session are not passed on; CLAUDECODE stays, as a terminal would keep it, and refuses nothing.
      expect(readStubCommands(a.home).at(-1)!.envNames.filter((n) => n in marks)).toEqual(["CLAUDECODE"]);
      expect([...(await serverRows(a.scope)).keys()]).toEqual(["notes"]);
    } finally {
      restore();
    }
  }, 60_000);

  test("I3.18 a settings.json that is a symbolic link is refused, and the link and what it points to stay as they are", async () => {
    const a = account("it3-link");
    const target = put(path.join(ROOT, "it3-dotfiles", "settings.json"), { permissions: { allow: ["Read"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "true" }] }] } });
    put(path.join(a.home, "skills", "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidies\n---\nDo it.\n");
    symlinkSync(target, a.settings);
    const text = readFileSync(target, "utf8");
    const hook = { event: "Stop", matcher: "", config: { type: "command", command: "true" } };
    const edits: [ClaudeExtRoute, Ask][] = [
      ["POST /claude-ext/rules", { body: { behavior: "allow", rule: "Bash(ls)", scope: "user" } }],
      ["POST /claude-ext/rules/remove", { body: { behavior: "allow", rule: "Read", source: "user" } }],
      ["POST /claude-ext/folders", { body: { folder: "/opt/shared", scope: "user" } }],
      ["POST /claude-ext/hooks", { body: { ...hook, config: { type: "command", command: "other" }, scope: "user" } }],
      ["POST /claude-ext/hooks/remove", { body: { source: "user", expect: hook } }],
      ["PUT /claude-ext/skills/:name/state", { param: "tidy", body: { state: "off", scope: "user" } }],
    ];
    const unchanged = (): void => {
      expect(lstatSync(a.settings).isSymbolicLink()).toBe(true);
      expect([readlinkSync(a.settings), readFileSync(target, "utf8")]).toEqual([target, text]);
    };
    for (const [route, o] of edits) {
      expect(await refused(route, a.scope, o), route).toMatchObject({ status: 409, code: "ext-settings-symlink", path: a.settings });
      unchanged();
    }
    expect((await ok("GET /claude-ext/rules", a.scope)).problems).toEqual([{ path: a.settings, code: "ext-settings-symlink" }]);
    // The same edit on the file itself is taken.
    renameSync(a.settings, `${a.settings}.link`);
    cpSync(target, a.settings);
    expect(await ok(...([edits[0]![0], a.scope, edits[0]![1]] as const))).toMatchObject({ changed: true });
    expect(readFileSync(target, "utf8")).toBe(text);
  }, 60_000);
});
