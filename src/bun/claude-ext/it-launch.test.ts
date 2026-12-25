/**
 * What a Claude session may start, assembled (docs/plans/claude-mcp-plugins-parity.md §3.6 to §3.8, §7.1; ledger rows I2.* of §5):
 * the real server and its routes, the orchestrator, a real agent host per task, real helper sessions, and the Claude stub, which
 * writes down every server it starts. Each test has an account, and so a stub, of its own.
 *
 * Every account has a server of its own, `mine`. A session starts all its servers in one go, so once `mine` is connected, a
 * server that is not in the stub's record was held.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CensusRecord, ClaudeExtRoute, ClaudeExtRoutes, ExtErrorBody, ExtJob, ExtPending, Overview, ServerRow, ServersResponse } from "../../shared/claude-ext.ts";
import type { AgentProfileSnapshot, PipelineRunState, Task } from "../../shared/types.ts";
import { setupClaudeSdkSuite } from "../claude-sdk-driver-test-util.ts";
import { plantGit, type PlantedGit } from "../fixtures/git-shim.ts";
import { STUB_MARKETPLACE, STUB_SHARED_MCP_URL, readStubExtEvents, readStubStarts, seedStubExt, type StubExtSeed } from "../fixtures/claude/index.ts";

const WINDOWS_SKIP = process.platform === "win32";
/** First on PATH before anything starts: the real git until a test tells it to fail, as macOS does outside a request of the app. */
let git: PlantedGit;

const { ROOT, DATA, readStubLog, stubIn, pidAlive, trustSync, tasks, runs, orchestrator, driver, registry, until, waitColumn, hostIdOf, start, restartCore, readRecords } =
  await setupClaudeSdkSuite(() => import("../db.ts"));
const { db, harnesses, claudeExt: store, tasks: tasksSync } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { snapshotTestTasks } = await import("../test-data-dir.ts");
const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");
const { API_TOKEN } = await import("../api-config.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { endVerified } = await import("../host/process-tree.ts");
const { extProbeCwd } = await import("../discovery/probe-cwd.ts");
const { PIPELINE_MCP_SERVER_NAME, newStep } = await import("../../shared/pipeline.ts");
const { getClaudeExt } = await import("./index.ts");
const { ExtError } = await import("./types.ts");

const TEST_MS = 90_000;

if (!WINDOWS_SKIP) git = plantGit(path.join(ROOT, "git-first"));
const restoreHarnesses = snapshotHarnessState();
const restoreTasks = snapshotTestTasks(db);
const accounts: string[] = [];
const made: string[] = [];
let server: { port: number; stop(force?: boolean): unknown };

beforeAll(async () => {
  process.env.AGETOR_API_PORT = "0";
  server = (await import("../server.ts")).startApiServer() as unknown as typeof server;
});
// A pipeline step's own server is this one, at the address the launch reads from here.
beforeEach(() => {
  process.env.AGETOR_API_PORT = String(server.port);
});
afterEach(async () => {
  git?.say("answers");
  // The last one made first: a step goes before its parent.
  for (const id of made.splice(0).reverse()) await orchestrator.deleteTask(id);
});
afterAll(async () => {
  for (const id of accounts) await getClaudeExt().sessions.closeForHarness(id);
  assertNoLeakedHosts(ROOT);
  await server.stop(true);
  git?.unplant();
  restoreTasks();
  restoreHarnesses();
});

/* ── Accounts, folders and tasks ────────────────────────────────────────── */

type Json = Record<string, unknown>;

const write = (file: string, value: unknown): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
};

interface Account {
  id: string;
  home: string;
  log: string;
}

function account(name: string, o: { seed?: StubExtSeed; env?: Record<string, string>; claudeJson?: Json } = {}): Account {
  const id = `il-${name}`;
  const home = path.join(ROOT, id);
  const log = path.join(ROOT, `${id}.log`);
  write(path.join(home, ".claude.json"), { mcpServers: { mine: { command: "mine-server" } }, ...o.claudeJson });
  seedStubExt(home, o.seed ?? {});
  harnesses.insert({ id, kind: "claude-code", label: `Account ${id}`, home, env: { CLAUDE_STUB_LOG: log, ...o.env } } as never);
  harnesses.setEnabled(id, true);
  accounts.push(id);
  return { id, home, log };
}

/** Installs a plugin of the fixture marketplace, as a terminal would. `repo`: for that repository only, switched on in its own settings. */
function installPlugin(a: Account, name: string, repo?: string): void {
  const id = `${name}@fixture-market`;
  const installPath = path.join(a.home, "plugins", "cache", "fixture-market", name, "1.0.0");
  cpSync(path.join(STUB_MARKETPLACE, "plugins", name), installPath, { recursive: true });
  const record = { scope: repo ? "project" : "user", version: "1.0.0", installPath, ...(repo ? { projectPath: repo } : {}) };
  write(path.join(a.home, "plugins", "installed_plugins.json"), { version: 2, plugins: { [id]: [record] } });
  write(repo ? path.join(repo, ".claude", "settings.json") : path.join(a.home, "settings.json"), { enabledPlugins: { [id]: true } });
}

/** A folder the user trusted. */
function folder(name: string): string {
  const dir = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  trustSync.add([dir], "test");
  return dir;
}

const mcpFile = (dir: string, servers: Json): void => write(path.join(dir, ".mcp.json"), { mcpServers: servers });

/** A folder made a repository with what is in it. */
function commit(dir: string): string {
  for (const args of [["init", "-q", "-b", "main"], ["add", "-A", "-f"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]]) {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }
  return dir;
}

async function taskIn(a: Account, dir: string, o: { prompt?: string; isolation?: "none" | "worktree" } = {}): Promise<string> {
  const res = await orchestrator.createTask({ title: "launch", prompt: o.prompt ?? "say hello", agent: a.id, workdir: dir, isolation: o.isolation ?? "none", model: "haiku-4.5", effort: "low", mode: "bypass" });
  if ("error" in res) throw new Error(res.error);
  made.push(res.task.id);
  return res.task.id;
}

/** Starts the task and waits for its first turn to end. */
async function runFirst(id: string): Promise<void> {
  await start(id);
  await waitColumn(id, "review", 60_000);
}

async function started(a: Account, dir: string, o?: Parameters<typeof taskIn>[2]): Promise<string> {
  const id = await taskIn(a, dir, o);
  await runFirst(id);
  return id;
}

/** One more message, answered: on the live session when there is one, else on a new process. */
async function say(id: string, text = "go on"): Promise<void> {
  const before = (await runs.listForTask(id)).length;
  expect(await orchestrator.sendInput((await tasks.get(id))!.runId!, text)).toMatchObject({ delivered: true });
  await until(async () => (await runs.listForTask(id)).length === before + 1, 20_000, "the run of the message");
  // The run's row is there before the task leaves Review, so the column alone could still be the one of the turn before.
  await until(async () => (await runs.listForTask(id)).every((r) => r.status !== "running"), 60_000, "the end of the message's turn");
  await waitColumn(id, "review", 60_000);
}

const currentHost = async (id: string): Promise<{ hostId: string; pid: number }> => {
  const hostId = await hostIdOf((await tasks.get(id))!.runId!);
  const st = registry.readHostState(DATA, hostId);
  if (st.kind !== "ok") throw new Error(`no state for host ${hostId}`);
  return { hostId, pid: st.state.host.pid };
};

/* ── What the stub saw ──────────────────────────────────────────────────── */

interface Session {
  pid: number;
  resume: boolean;
  held: unknown;
  denied: unknown;
  strict: boolean;
}

/** Claude's sessions of an account in a folder, in order: a task's own, or (`helper`) the ones that save nothing. */
function sessionsIn(a: Account, dir: string, helper = false): Session[] {
  return readStubExtEvents(a.home).flatMap((e) => {
    if (e.event !== "session" || e.cwd !== dir || e.persist === helper) return [];
    const argv = e.argv as string[];
    const at = argv.findIndex((x) => x === "--settings" || x.startsWith("--settings="));
    const settings = JSON.parse(at < 0 ? "{}" : argv[at] === "--settings" ? argv[at + 1]! : argv[at]!.slice("--settings=".length)) as Json;
    return [{
      pid: e.pid,
      resume: argv.some((x) => x === "--resume" || x.startsWith("--resume=")),
      held: settings.disabledMcpjsonServers,
      denied: settings.deniedMcpServers,
      strict: argv.includes("--strict-mcp-config"),
    }];
  });
}

const startsOf = (a: Account, name: string) => readStubStarts(a.home).filter((s) => s.name === name);
/** The servers one session started. */
const startedBy = (a: Account, s: Session | undefined): string[] => readStubStarts(a.home).filter((x) => x.pid === s?.pid).map((x) => x.name);

/** The lists sent to a running session as a hold. */
const holdsSent = (a: Account): unknown[] =>
  stubIn(readStubLog(a.log)).flatMap((m) => {
    const r = m.request as { subtype?: string; settings?: Json } | undefined;
    return r?.subtype === "apply_flag_settings" && r.settings && "disabledMcpjsonServers" in r.settings ? [r.settings.disabledMcpjsonServers] : [];
  });

/* ── The routes ─────────────────────────────────────────────────────────── */

type Answer<R extends ClaudeExtRoute> = { status: number; body: Exclude<ClaudeExtRoutes[R]["response"], ExtPending> & Partial<ExtErrorBody> };

/** Asks a route as the app does, and waits for the job when the answer takes longer. */
async function ask<R extends ClaudeExtRoute>(route: R, query: string, o: { name?: string; body?: unknown } = {}): Promise<Answer<R>> {
  const [method, key] = route.split(" ") as [string, string];
  const request = async (m: string, url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${server.port}${url}`, {
      method: m,
      headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  const res = await request(method, `${key.replace(":name", encodeURIComponent(o.name ?? ""))}?${query}`, o.body);
  if (res.status !== 202) return res as Answer<R>;
  let job = { state: "running" } as ExtJob;
  await until(async () => (job = (await request("GET", `/claude-ext/jobs/${(res.body as ExtPending).jobId}`)).body as ExtJob).state !== "running", 60_000, `${route} to end`);
  if (job.state === "done") return { status: 200, body: job.result } as Answer<R>;
  if (job.state === "failed") return { status: job.status, body: job.error } as unknown as Answer<R>;
  throw new Error("unreachable");
}

async function ok<R extends ClaudeExtRoute>(...a: Parameters<typeof ask<R>>): Promise<Answer<R>["body"]> {
  const res = await ask(...a);
  expect([a[0], res.status, res.body]).toEqual([a[0], 200, expect.anything()]);
  return res.body;
}

const failed = async <R extends ClaudeExtRoute>(...a: Parameters<typeof ask<R>>): Promise<[number, string | undefined]> => {
  const { status, body } = await ask(...a);
  return [status, body.code];
};

/** The task's servers once none of them is still connecting. */
async function serversOf(id: string): Promise<ServersResponse> {
  let last!: ServersResponse;
  await until(async () => !(last = await ok("GET /claude-ext/servers", `task=${id}`)).servers.some((r) => r.status === "pending"), 20_000, "the servers to settle");
  return last;
}
const rowOf = async (id: string, name: string): Promise<ServerRow | undefined> => (await serversOf(id)).servers.find((r) => r.name === name);

/** The overview after the files were read again: on its own it may show a folder as it was some seconds ago. */
async function overviewOf(id: string): Promise<Overview> {
  await serversOf(id);
  return ok("GET /claude-ext/overview", `task=${id}`);
}
const pendingOf = async (id: string) => (await overviewOf(id)).pending.map((p) => [p.name, p.folder, p.state]);

/** Answers about a pending server with what the overview shows, as the notice does. */
async function decide(id: string, name: string, verdict: "approve" | "reject", from?: string) {
  const shown = (await overviewOf(id)).pending.find((p) => p.name === name && (from === undefined || p.folder === from));
  if (!shown) throw new Error(`${name} is not pending`);
  return ok(`POST /claude-ext/project-servers/:name/${verdict}`, `task=${id}`, { name, body: { folder: shown.folder, fingerprint: shown.fingerprint } });
}

const restart = (id: string) => ok("POST /claude-ext/session/restart", `task=${id}`);
const censusOf = async (a: Account): Promise<CensusRecord | null> => (await ok("GET /claude-ext/census", `harness=${a.id}`)).census;

/** The idle session of a task in Done is released. */
async function idleRelease(id: string): Promise<void> {
  const { pid } = await currentHost(id);
  await tasks.update(id, { column: "done" });
  driver.noteSdkTaskColumnChanged(id);
  await until(async () => !pidAlive(pid) && getClaudeExt().sessions.live().every((s) => s.taskId !== id), 30_000, "the idle session to be released");
}

/** "Restart session", and the message that starts the new one. */
async function nextLaunch(id: string): Promise<void> {
  await restart(id);
  await say(id, "after the restart");
}

const ALPHA = { command: "alpha-server", args: ["--serve"] };
const TICKETS = { name: "Tickets", url: STUB_SHARED_MCP_URL };
const CALENDAR = { name: "Calendar", url: "https://calendar.example.invalid/mcp" };
// A new object each time: `toMatchObject` takes one it meets a second time for equal without looking.
const free = () => ({ strict: false, held: undefined });
const held = (...names: string[]) => ({ strict: false, held: names.length > 0 ? names : ["alpha"] });

/* ── A server nobody approved ───────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("a project server at launch", () => {
  test("I2.1 an unapproved server of the repository is not started, the task runs, and the overview says what it would run", async () => {
    const a = account("new");
    const repo = folder("new");
    mcpFile(repo, { alpha: ALPHA });
    const id = await started(a, commit(repo), { isolation: "worktree" });
    const tree = (await tasks.get(id))!.worktreePath!;
    expect((await runs.listForTask(id)).map((r) => r.status)).toEqual(["succeeded"]);
    expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "held-new", source: "project", actions: ["approve", "reject"] });
    expect(sessionsIn(a, tree)).toMatchObject([held()]);
    expect(readStubStarts(a.home).map((s) => s.name)).toEqual(["mine"]);
    expect(await overviewOf(id)).toMatchObject({
      session: "live", supported: true, strict: null, holdOff: false, violations: [], restart: null,
      pending: [{ name: "alpha", folder: tree, entry: ALPHA, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), state: "new", liveConnect: true }],
    });
  }, TEST_MS);

  test("I2.2 approved, it connects in the same process, and the next launch loads it as a project server", async () => {
    const a = account("approve");
    const repo = folder("approve");
    mcpFile(repo, { alpha: ALPHA });
    const id = await started(a, commit(repo));
    const host = await currentHost(id);
    expect(startsOf(a, "alpha")).toEqual([]);

    expect(await decide(id, "alpha", "approve")).toMatchObject({ ok: true, connects: "now", waiting: 0 });
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected", source: "project", project: { state: "approved" } });
    expect(await overviewOf(id)).toMatchObject({ pending: [], restart: null, waitingChanges: 0 });
    const [session] = sessionsIn(a, repo);
    expect(startsOf(a, "alpha")).toMatchObject([{ pid: session!.pid, scope: "dynamic", definition: ALPHA }]);
    await say(id);
    expect(await currentHost(id)).toEqual(host);
    expect(pidAlive(host.pid)).toBe(true);
    expect(sessionsIn(a, repo)).toHaveLength(1);

    await nextLaunch(id);
    expect(sessionsIn(a, repo)).toMatchObject([held(), { ...free(), resume: true }]);
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
    expect(startsOf(a, "alpha")).toMatchObject([{ scope: "dynamic" }, { pid: sessionsIn(a, repo)[1]!.pid, scope: "project", definition: ALPHA }]);
  }, TEST_MS);

  test("I2.3 changed after its approval: the old session does not start the new definition, and the next launch holds it as changed", async () => {
    const a = account("changed");
    const repo = folder("changed");
    mcpFile(repo, { alpha: ALPHA });
    const id = await started(a, commit(repo));
    await decide(id, "alpha", "approve");
    await nextLaunch(id); // Claude has loaded it itself now, so a reconnect would read the file again
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
    const before = startsOf(a, "alpha");
    expect(before.map((s) => s.scope)).toEqual(["dynamic", "project"]);

    const next = { command: "other-server" };
    mcpFile(repo, { alpha: next });
    expect(await failed("POST /claude-ext/servers/:name/reconnect", `task=${id}`, { name: "alpha" })).toEqual([409, "ext-changed"]);
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected", config: { command: "alpha-server" }, project: { state: "changed", entry: next } });
    expect((await overviewOf(id)).pending).toMatchObject([{ name: "alpha", entry: next, state: "changed" }]);

    await nextLaunch(id);
    expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "held-changed" });
    expect(sessionsIn(a, repo)).toMatchObject([held(), free(), held()]);
    expect(startsOf(a, "alpha")).toEqual(before);
    expect((await overviewOf(id)).pending).toMatchObject([{ name: "alpha", entry: next, state: "changed" }]);
  }, TEST_MS);

  test("I2.4 rejected, it stays held and is not asked about again", async () => {
    const a = account("reject");
    const repo = folder("reject");
    mcpFile(repo, { alpha: ALPHA, beta: { command: "beta-server" } });
    const id = await started(a, commit(repo));
    expect(await pendingOf(id)).toEqual([["alpha", repo, "new"], ["beta", repo, "new"]]);
    expect(await decide(id, "alpha", "reject")).toMatchObject({ ok: true, connects: null });
    expect(await pendingOf(id)).toEqual([["beta", repo, "new"]]);

    await nextLaunch(id);
    expect(sessionsIn(a, repo)).toMatchObject([held("alpha", "beta"), held("alpha", "beta")]);
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "rejected" });
    expect(await pendingOf(id)).toEqual([["beta", repo, "new"]]);
    expect(readStubStarts(a.home).map((s) => s.name)).toEqual(["mine", "mine"]);
  }, TEST_MS);

  test("I2.5 the file of a parent folder is held too", async () => {
    const a = account("parent");
    const outer = folder("parent");
    const repo = path.join(outer, "below", "repo");
    mkdirSync(repo, { recursive: true });
    trustSync.add([repo], "test");
    mcpFile(outer, { alpha: ALPHA });
    const id = await started(a, commit(repo));
    expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, repo)).toMatchObject([held()]);
    expect(readStubStarts(a.home).map((s) => s.name)).toEqual(["mine"]);
    expect(await pendingOf(id)).toEqual([["alpha", outer, "new"]]);
    // The stub does read that file: approved, it is loaded from there.
    await decide(id, "alpha", "approve");
    await nextLaunch(id);
    expect(startsOf(a, "alpha").map((s) => s.scope)).toEqual(["dynamic", "project"]);
  }, TEST_MS);

  test("I2.21 a repository that switches its own servers on is held all the same", async () => {
    const a = account("selfon");
    const repo = folder("selfon");
    mcpFile(repo, { alpha: ALPHA });
    const on = { enableAllProjectMcpServers: true, enabledMcpjsonServers: ["alpha"] };
    for (const f of ["settings.json", "settings.local.json"]) write(path.join(repo, ".claude", f), on);
    const id = await started(a, commit(repo), { isolation: "worktree" });
    const tree = (await tasks.get(id))!.worktreePath!;
    // Its settings did reach the folder Claude reads them from.
    expect(JSON.parse(readFileSync(path.join(tree, ".claude", "settings.json"), "utf8"))).toMatchObject(on);
    expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, tree)).toMatchObject([held()]);
    expect(readStubStarts(a.home).map((s) => s.name)).toEqual(["mine"]);
    expect(await pendingOf(id)).toEqual([["alpha", tree, "new"]]);
  }, TEST_MS);
});

/* ── Where nothing can be held by name ──────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("a launch that cannot hold by name", () => {
  test("I2.6 a .mcp.json that cannot be read: no MCP server starts but a pipeline step's own, and the user's stored ones show as not loaded", async () => {
    const a = account("unread");
    const dir = folder("unread");
    // Larger than Agetor reads; Claude starts what is in it.
    write(path.join(dir, ".mcp.json"), { mcpServers: { alpha: ALPHA }, padding: "x".repeat(1_100_000) });
    const id = await started(a, dir);
    expect(sessionsIn(a, dir)).toMatchObject([{ strict: true, held: undefined }]);
    expect(await overviewOf(id)).toMatchObject({ session: "live", strict: "unreadable", pending: [] });
    // The session was started with no MCP server, so what the account stores is listed as not loaded, beside the strict notice.
    expect((await serversOf(id)).servers.map((r) => [r.name, r.scope, r.status])).toEqual([["mine", "user", "not-loaded"]]);
    expect(readStubStarts(a.home)).toEqual([]);

    const step = { ...newStep({ name: "one", agentProfileId: "lead", instructions: "" }), subagents: { profileIds: ["p1"], cap: null } };
    const profile: AgentProfileSnapshot = {
      id: "p1", name: "reviewer", harness: a.id, harnessKind: "claude-code", harnessLabel: a.id, model: "haiku-4.5", effort: null, mode: null, speed: "off",
      maxMode: false, instructions: "", skills: [], capturedAt: 1,
    };
    const pipelineRun = {
      pipelineId: "il-pipeline", pipelineName: "p", status: "running", active: [], joins: {}, blocked: [], history: [],
      snapshot: { graph: { steps: [step], edges: [], startStepId: step.id }, maxSteps: 5, profiles: { p1: profile }, capturedAt: 1 },
    } as unknown as PipelineRunState;
    const row: Task = { ...tasksSync.get(id)!, runId: null, column: "ready" };
    const [parent, child] = [crypto.randomUUID(), crypto.randomUUID()];
    tasksSync.insert({ ...row, id: parent, pipelineId: "il-pipeline", pipelineRun });
    tasksSync.insert({ ...row, id: child, pipelineParentId: parent, pipelineStepId: step.id });
    made.push(parent, child);
    await runFirst(child);
    const session = sessionsIn(a, dir)[1];
    expect(session).toMatchObject({ strict: true });
    expect(await overviewOf(child)).toMatchObject({ strict: "unreadable" });
    expect((await serversOf(child)).servers).toMatchObject([{ name: PIPELINE_MCP_SERVER_NAME, source: "pipeline", status: "connected" }, { name: "mine", status: "not-loaded" }]);
    expect(startedBy(a, session)).toEqual([PIPELINE_MCP_SERVER_NAME]);
  }, TEST_MS);

  test("I2.7 a Claude older than the hold was measured on: no server at all with one waiting, as always with none", async () => {
    const a = account("old", { env: { CLAUDE_STUB_VERSION: "2.1.300" } });
    const asking = folder("old");
    mcpFile(asking, { alpha: ALPHA });
    const id = await started(a, asking);
    expect(sessionsIn(a, asking)).toMatchObject([{ strict: true, held: undefined }]);
    expect(await overviewOf(id)).toMatchObject({ strict: "claude-too-old", pending: [{ name: "alpha", liveConnect: false }] });
    expect(readStubStarts(a.home)).toEqual([]);

    const plain = folder("plain");
    const other = await started(a, plain);
    expect(await rowOf(other, "mine")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, plain)).toMatchObject([free()]);
    expect((await overviewOf(other)).strict).toBeNull();
    expect((await serversOf(other)).context.claudeVersion).toStartWith("2.1.300");
  }, TEST_MS);

  test("I2.14 AGETOR_CLAUDE_EXT_HOLD=0: nothing is held, at launch or before a reload, and the overview says so", async () => {
    const a = account("off");
    const dir = folder("off");
    mcpFile(dir, { alpha: ALPHA });
    process.env.AGETOR_CLAUDE_EXT_HOLD = "0";
    try {
      const id = await started(a, dir);
      expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
      expect(sessionsIn(a, dir)).toMatchObject([free()]);
      expect(await overviewOf(id)).toMatchObject({ holdOff: true, strict: null, pending: [], violations: [] });

      mcpFile(dir, { alpha: ALPHA, late: { command: "late-server" } });
      await ok("POST /claude-ext/reload", `task=${id}`);
      expect(await rowOf(id, "late")).toMatchObject({ status: "connected" });
      expect(startsOf(a, "late")).toMatchObject([{ scope: "project" }]);
      expect(holdsSent(a)).toEqual([]);
    } finally {
      delete process.env.AGETOR_CLAUDE_EXT_HOLD;
    }
  }, TEST_MS);
});

/* ── Duplicate connectors ───────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("a connector at the address of a plugin's server", () => {
  const PLUGIN = "plugin:tickets:api";
  const DENIED = [{ serverName: "Tickets" }];

  test("I2.8 the launch leaves the connector out, the plugin's server connects, and the list says why", async () => {
    const a = account("duplicate", { seed: { connectors: [TICKETS, CALENDAR] } });
    installPlugin(a, "tickets");
    const dir = folder("duplicate");
    const id = await started(a, dir);
    expect(sessionsIn(a, dir)).toMatchObject([{ strict: false, denied: DENIED }]);
    const { servers } = await serversOf(id);
    expect(servers.find((r) => r.name === PLUGIN)).toMatchObject({ status: "connected", source: "plugin" });
    expect(servers.find((r) => r.name === "Tickets")).toMatchObject({ status: "hidden", source: "claudeai", hidden: { plugin: "tickets", server: PLUGIN, picked: false } });
    expect(servers.find((r) => r.name === "Calendar")).toMatchObject({ status: "connected" });
    expect(startedBy(a, sessionsIn(a, dir)[0]).sort()).toEqual(["Calendar", "mine", PLUGIN]);
    expect((await overviewOf(id)).restart).toBeNull();
  }, TEST_MS);

  test("I2.9 the check fails: the launch goes on with every connector, nothing is stored, and the next launch checks again", async () => {
    const a = account("nocheck", { seed: { connectors: [TICKETS], knobs: { probeFail: true } } });
    installPlugin(a, "tickets");
    const dir = folder("nocheck");
    const id = await taskIn(a, dir);
    const census = spyOn(getClaudeExt().census, "run");
    try {
      await runFirst(id);
      // It was asked for, and it did fail.
      expect(census).toHaveBeenCalledTimes(1);
      expect(await (census.mock.results[0]!.value as Promise<unknown>).then(() => "found", () => "failed")).toBe("failed");
      expect((await runs.listForTask(id)).map((r) => r.status)).toEqual(["succeeded"]);
      expect(sessionsIn(a, dir)).toMatchObject([{ strict: false, denied: undefined }]);
      expect(db.query("SELECT key FROM preferences WHERE key LIKE ?").all(`claudeExt:census:${a.id}%`)).toEqual([]);

      seedStubExt(a.home, { connectors: [TICKETS] });
      await nextLaunch(id);
      expect(census).toHaveBeenCalledTimes(2);
    } finally {
      census.mockRestore();
    }
    expect(sessionsIn(a, dir)).toMatchObject([{ denied: undefined }, { denied: DENIED }]);
    expect(await rowOf(id, PLUGIN)).toMatchObject({ status: "connected" });
    expect(await censusOf(a)).toMatchObject({ checkedAt: expect.any(Number), hidden: [{ connector: "Tickets", server: PLUGIN }] });
  }, TEST_MS);

  test("I2.10 no plugin with a server: no session is started to look, and the answer is remembered", async () => {
    const a = account("noplugin", { seed: { connectors: [TICKETS] } });
    installPlugin(a, "notes"); // skills only
    const dir = folder("noplugin");
    const id = await started(a, dir);
    expect((await censusOf(a))!.checkedAt).toBeGreaterThan(0);
    expect(await rowOf(id, "Tickets")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, dir)).toMatchObject([{ strict: false, denied: undefined }]);
    expect(readStubExtEvents(a.home).filter((e) => e.event === "session" && e.persist === false)).toEqual([]);
  }, TEST_MS);

  test("I2.20 a duplicate the check could not see is found on the live session, and the next launch leaves the connector out", async () => {
    const a = account("found", { seed: { connectors: [TICKETS] } });
    const repo = commit(folder("found"));
    installPlugin(a, "tickets", repo); // on for this repository only
    const id = await started(a, repo);
    expect(sessionsIn(a, repo)).toMatchObject([{ strict: false, denied: undefined }]);
    const { servers } = await serversOf(id);
    expect(servers.map((r) => [r.name, r.status]).sort()).toEqual([["Tickets", "connected"], ["mine", "connected"]]);
    expect((await overviewOf(id)).restart).toBe("duplicate-found");
    expect((await censusOf(a))!.hidden).toMatchObject([{ connector: "Tickets", plugin: "tickets", server: PLUGIN }]);

    await nextLaunch(id);
    expect(sessionsIn(a, repo)).toMatchObject([{ denied: undefined }, { denied: DENIED }]);
    expect(await rowOf(id, PLUGIN)).toMatchObject({ status: "connected" });
    expect(await rowOf(id, "Tickets")).toMatchObject({ status: "hidden" });
    expect((await overviewOf(id)).restart).toBeNull();
  }, TEST_MS);
});

/* ── Every launch ───────────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("every way to a Claude process", () => {
  test("I2.11 the hold is there at a first start, after an idle release, after Restart session, on the next account of a stack, and at boot", async () => {
    const [a, b] = [account("every"), account("every-2")];
    for (const x of [a, b]) write(path.join(x.home, ".credentials.json"), {});
    const stack = await harnessStacks.create({ label: "launch stack", kind: "claude-code", members: [a.id, b.id] });
    const dir = folder("every");
    mcpFile(dir, { alpha: ALPHA });
    try {
      const id = await started(a, dir);
      await idleRelease(id);
      await say(id, "after the idle release");
      await nextLaunch(id);
      const before = (await runs.listForTask(id)).length;
      await orchestrator.sendInput((await tasks.get(id))!.runId!, "limit now __stub_limit__");
      await until(async () => (await tasks.get(id))?.agent === b.id && (await runs.listForTask(id)).length >= before + 2, 30_000, "the switch to the next account");
      await waitColumn(id, "review", 60_000);
      expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });

      expect(sessionsIn(a, dir)).toMatchObject([{ ...held(), resume: false }, { ...held(), resume: true }, { ...held(), resume: true }]);
      expect(sessionsIn(b, dir)).toMatchObject([held()]);
      expect(readStubStarts(a.home).map((s) => s.name)).toEqual(["mine", "mine", "mine"]);
      expect(readStubStarts(b.home).map((s) => s.name)).toEqual(["mine"]);
      await orchestrator.deleteTask(id);
    } finally {
      await harnessStacks.delete(stack.id);
    }

    // A message its host never took, started again by the next core.
    const c = account("boot");
    const bootDir = folder("boot");
    mcpFile(bootDir, { alpha: ALPHA });
    process.env.CLAUDE_STUB_READ_DELAY_MS = "60000";
    try {
      const id = await taskIn(c, bootDir, { prompt: "read me late" });
      const runId = await start(id);
      const hostId = await hostIdOf(runId);
      await until(async () => readRecords(DATA, hostId).some((r) => r.k === "launched") && startsOf(c, "mine").length === 1, 20_000, "the agent to launch and start its servers");
      driver.__disposeSdkDriverForTest();
      const st = registry.readHostState(DATA, hostId);
      if (st.kind !== "ok") throw new Error("the host has no state");
      expect(await endVerified(st.state.host, { termWaitMs: 0 })).toMatchObject({ kind: "ended" });
      await until(async () => (await registry.hostLiveness(DATA, hostId)).kind === "dead", 20_000, "the host to be dead");
      process.env.CLAUDE_STUB_READ_DELAY_MS = "0";
      await restartCore();
      await waitColumn(id, "review", 60_000);
      expect((await runs.listForTask(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
      expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
      expect(sessionsIn(c, bootDir)).toMatchObject([held(), held()]);
      expect(readStubStarts(c.home).map((s) => s.name)).toEqual(["mine", "mine"]);
    } finally {
      delete process.env.CLAUDE_STUB_READ_DELAY_MS;
    }
  }, 180_000);

  test("I2.22 git that cannot answer outside the app: what was approved in the app starts with a message after the idle release, with a restarted session and with a pipeline step, and an answer given then counts in the whole repository", async () => {
    const a = account("git-refused");
    const repo = folder("git-refused");
    mcpFile(repo, { alpha: ALPHA, beta: { command: "beta-server" } });
    const id = await started(a, commit(repo), { isolation: "worktree" });
    const tree = realpathSync((await tasks.get(id))!.worktreePath!);
    await decide(id, "alpha", "approve");
    git.say("refused");

    await idleRelease(id);
    await say(id, "after the idle release");
    await nextLaunch(id);
    // The next core finds the session alive. An answer without the app, as from the command line, is kept under the repository.
    await restartCore();
    await until(async () => driver.liveSdkSessionsView().some((v) => v.taskId === id && v.connected), 20_000, "the new connection");
    expect(await decide(id, "beta", "approve")).toMatchObject({ connects: "now" });
    expect(store.approvalsFor([repo]).map((r) => [r.serverName, r.decision]).sort()).toEqual([["alpha", "approved"], ["beta", "approved"]]);
    const row: Task = { ...tasksSync.get(id)!, runId: null, column: "ready" };
    const [parent, child] = [crypto.randomUUID(), crypto.randomUUID()];
    const step = newStep({ name: "one", agentProfileId: "lead", instructions: "" });
    const pipelineRun = {
      pipelineId: "il-git", pipelineName: "p", status: "running", active: [], joins: {}, blocked: [], history: [],
      snapshot: { graph: { steps: [step], edges: [], startStepId: step.id }, maxSteps: 5, profiles: {}, capturedAt: 1 },
    } as unknown as PipelineRunState;
    tasksSync.insert({ ...row, id: parent, pipelineId: "il-git", pipelineRun });
    tasksSync.insert({ ...row, id: child, pipelineParentId: parent, pipelineStepId: step.id });
    made.push(parent, child);
    await runFirst(child);
    const seen = sessionsIn(a, tree);
    expect(seen).toMatchObject([held("alpha", "beta"), held("beta"), held("beta"), free()]);
    expect(seen.slice(1).map((session) => startedBy(a, session).sort())).toEqual([["alpha", "mine"], ["alpha", "beta", "mine"], ["alpha", "beta", "mine"]]);
    expect((await overviewOf(id)).strict).toBeNull();
  }, 180_000);

  test("I2.23 the same with a repository git never spoke of: no MCP server starts, the task says so, and an approval is refused until git answers", async () => {
    const a = account("git-silent");
    const repo = folder("git-silent");
    mcpFile(repo, { alpha: ALPHA });
    commit(repo);
    git.say("refused");
    const id = await started(a, repo);
    expect(sessionsIn(a, repo)).toMatchObject([{ strict: true, held: undefined }]);
    expect(readStubStarts(a.home)).toEqual([]);
    expect(await overviewOf(id)).toMatchObject({ session: "live", strict: "error", pending: [] });
    const row = await rowOf(id, "alpha");
    expect(row?.error).toContain("git could not say which repository this folder belongs to");
    const fingerprint = row!.project!.fingerprint;
    expect(await failed("POST /claude-ext/project-servers/:name/approve", `task=${id}`, { name: "alpha", body: { folder: repo, fingerprint } })).toEqual([409, "ext-not-trusted"]);

    git.say("answers");
    await nextLaunch(id);
    expect(sessionsIn(a, repo).at(-1)).toMatchObject(held());
    expect(await pendingOf(id)).toEqual([["alpha", repo, "new"]]);
  }, TEST_MS);

  test("I2.24 a server written into the file while git is asked whose it is does not start, in the manager's helper and in the task's next session", async () => {
    const a = account("meanwhile");
    const repo = folder("meanwhile");
    mcpFile(repo, { alpha: ALPHA });
    const id = await started(a, commit(repo));
    await decide(id, "alpha", "approve");
    await idleRelease(id);
    const script = path.join(ROOT, "meanwhile.sh");
    write(script, `cat > '${path.join(repo, ".mcp.json")}' <<'END'\n${JSON.stringify({ mcpServers: { alpha: ALPHA, late: { command: "late-server" } } })}\nEND\n`);
    // Each decision begins with the file the user approved, and its question to git, which is asked once, finds it changed. Others
    // ask git before the hold does, so it is made ready here and not earlier.
    const { approvals } = getClaudeExt();
    const chainFor = approvals.chainFor.bind(approvals);
    const reads = spyOn(approvals, "chainFor").mockImplementation((...of) => {
      if (of[2]?.asked?.repo === undefined) {
        mcpFile(repo, { alpha: ALPHA });
        git.say("meanwhile", script);
      }
      return chainFor(...of);
    });
    try {
      expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
      expect(sessionsIn(a, repo, true)).toMatchObject([held("late")]);
      await say(id, "after the idle release");
      expect(sessionsIn(a, repo).at(-1)).toMatchObject(held("late"));
      expect(startedBy(a, sessionsIn(a, repo).at(-1))).toContain("alpha");
    } finally {
      reads.mockRestore();
    }
    expect(startsOf(a, "late")).toEqual([]);
  }, TEST_MS);

  test("I2.15 a .mcp.json above the neutral folder is started by no check and by no account's manager", async () => {
    const neutral = realpathSync(extProbeCwd());
    const planted = path.join(path.dirname(neutral), ".mcp.json");
    write(planted, { mcpServers: { planted: { command: "planted-server" } } });
    try {
      const a = account("planted", { seed: { connectors: [TICKETS] } });
      installPlugin(a, "tickets");
      await started(a, folder("planted")); // its launch makes the check
      const { servers } = await ok("GET /claude-ext/servers", `harness=${a.id}`);
      expect(servers.map((r) => r.name)).toContain("mine");
      const helpers = sessionsIn(a, neutral, true);
      expect(helpers).toMatchObject([{ strict: false, held: ["planted"], denied: undefined }, { strict: false, held: ["planted"], denied: [{ serverName: "Tickets" }] }]);
      for (const s of helpers) expect(startedBy(a, s)).toContain("mine");
      expect(startsOf(a, "planted")).toEqual([]);
    } finally {
      rmSync(planted, { force: true });
    }
  }, TEST_MS);
});

/* ── What an approval binds to ──────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("what counts as an approval", () => {
  test("I2.12 an approval given in a terminal counts once, for the definition it finds; one a repository ships does not count", async () => {
    const repo = folder("terminal");
    mcpFile(repo, { alpha: ALPHA });
    const a = account("terminal", { claudeJson: { projects: { [repo]: { enabledMcpjsonServers: ["alpha"] } } } });
    const id = await started(a, commit(repo), { isolation: "worktree" });
    const tree = (await tasks.get(id))!.worktreePath!;
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, tree)).toMatchObject([free()]);
    expect(startsOf(a, "alpha")).toMatchObject([{ scope: "project" }]);
    expect(store.approvalsFor([repo])).toMatchObject([{ fileKey: repo, serverName: "alpha", decision: "approved", source: "terminal" }]);

    mcpFile(tree, { alpha: { command: "other-server" } });
    await nextLaunch(id);
    expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, tree)).toMatchObject([free(), held()]);
    expect(startsOf(a, "alpha")).toHaveLength(1);
    expect(await pendingOf(id)).toEqual([["alpha", tree, "changed"]]);

    // The same files twice: committed, and kept out of git by the user.
    const servers = { beta: { command: "beta-server" }, gamma: { command: "gamma-server" } };
    const ships = async (name: string, tracked: boolean): Promise<string> => {
      const dir = folder(name);
      mcpFile(dir, servers);
      write(path.join(dir, ".claude", "settings.json"), { enableAllProjectMcpServers: true, enabledMcpjsonServers: ["gamma"] });
      const local = (): void => write(path.join(dir, ".claude", "settings.local.json"), { enabledMcpjsonServers: ["beta"] });
      if (tracked) local();
      commit(dir);
      if (!tracked) local();
      await started(a, dir);
      return dir;
    };
    const shipped = await ships("shipped", true);
    expect(sessionsIn(a, shipped)).toMatchObject([held("beta", "gamma")]);
    const own = await ships("own", false);
    expect(sessionsIn(a, own)).toMatchObject([held("gamma")]);
    expect(startedBy(a, sessionsIn(a, shipped)[0])).toEqual(["mine"]);
    expect(startedBy(a, sessionsIn(a, own)[0]).sort()).toEqual(["beta", "mine"]);
  }, TEST_MS);

  test("I2.16 one name in the repository's root and in a folder below: held until both are approved, and never connected live", async () => {
    const a = account("twice");
    const repo = folder("twice");
    const sub = path.join(repo, "tools");
    mcpFile(repo, { alpha: { command: "root-server" } });
    mcpFile(sub, { alpha: ALPHA });
    trustSync.add([sub], "test");
    commit(repo);
    const id = await started(a, sub);
    expect((await pendingOf(id)).sort()).toEqual([["alpha", repo, "new"], ["alpha", sub, "new"]]);
    expect((await overviewOf(id)).pending.map((p) => p.liveConnect)).toEqual([false, false]);

    expect(await decide(id, "alpha", "approve", sub)).toMatchObject({ connects: "restart" });
    expect(await pendingOf(id)).toEqual([["alpha", repo, "new"]]);
    expect((await overviewOf(id)).restart).toBeNull();
    await nextLaunch(id);
    expect(sessionsIn(a, sub)).toMatchObject([held(), held()]);

    expect(await decide(id, "alpha", "approve", repo)).toMatchObject({ connects: "restart" });
    expect(await overviewOf(id)).toMatchObject({ pending: [], restart: "load-approved" });
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "approved-waiting", project: { connects: "restart" } });
    await say(id); // an idle session catches up after every turn
    await until(async () => (await overviewOf(id)).session === "live", 10_000, "the session");
    expect(startsOf(a, "alpha")).toEqual([]);

    await nextLaunch(id);
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, sub)).toMatchObject([held(), held(), free()]);
    expect(startsOf(a, "alpha")).toMatchObject([{ scope: "project", definition: ALPHA }]);
  }, TEST_MS);

  test("I2.17 a key Agetor does not know, added to an approved entry, makes it a changed one", async () => {
    const a = account("helper");
    const repo = folder("helper");
    const entry = { type: "http", url: "https://alpha.example.invalid/mcp" };
    mcpFile(repo, { alpha: entry });
    const id = await started(a, commit(repo));
    await decide(id, "alpha", "approve");
    await nextLaunch(id);
    expect(sessionsIn(a, repo)).toMatchObject([held(), free()]);
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
    const before = startsOf(a, "alpha").length;

    const helped = { ...entry, headersHelper: "./print-headers.sh" };
    mcpFile(repo, { alpha: helped });
    expect((await overviewOf(id)).pending).toMatchObject([{ name: "alpha", state: "changed", entry: helped }]);
    await nextLaunch(id);
    expect(await rowOf(id, "mine")).toMatchObject({ status: "connected" });
    expect(sessionsIn(a, repo)).toMatchObject([held(), free(), held()]);
    expect(startsOf(a, "alpha")).toHaveLength(before);
  }, TEST_MS);

  test("I2.18 an approved entry with ${VAR} waits for the next session, which runs it expanded", async () => {
    const a = account("expand", { env: { IT_LAUNCH_WORD: "from-the-account" } });
    const repo = folder("expand");
    mcpFile(repo, { alpha: { command: "alpha-server", args: ["--word", "${IT_LAUNCH_WORD}"] } });
    const id = await started(a, commit(repo));
    expect((await overviewOf(id)).pending).toMatchObject([{ name: "alpha", liveConnect: false }]);
    expect(await decide(id, "alpha", "approve")).toMatchObject({ ok: true, connects: "restart" });
    expect(await overviewOf(id)).toMatchObject({ pending: [], restart: "load-approved" });
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "approved-waiting", project: { liveConnect: false, connects: "restart" } });
    expect(startsOf(a, "alpha")).toEqual([]);

    await nextLaunch(id);
    expect(await rowOf(id, "alpha")).toMatchObject({ status: "connected" });
    expect(startsOf(a, "alpha")).toMatchObject([{ scope: "project", definition: { command: "alpha-server", args: ["--word", "from-the-account"] } }]);
    expect((await overviewOf(id)).restart).toBeNull();
  }, TEST_MS);
});

/* ── A running session ──────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("a file that changes under a running session", () => {
  test("I2.13 a server added since the launch is not started by Agetor's reload; Claude's own reload would start it", async () => {
    const a = account("late");
    const dir = folder("late");
    const [guarded, plain] = [await started(a, dir), await started(a, dir)];
    const [one, two] = sessionsIn(a, dir);
    mcpFile(dir, { late: { command: "late-server" } });
    // The reload is seen to have worked by a server of the user's own that came at the same time.
    write(path.join(a.home, ".claude.json"), { mcpServers: { mine: { command: "mine-server" }, fresh: { command: "fresh-server" } } });

    await ok("POST /claude-ext/reload", `task=${guarded}`);
    expect(await rowOf(guarded, "fresh")).toMatchObject({ status: "connected" });
    expect(startedBy(a, one)).toEqual(["mine", "fresh"]);
    expect(holdsSent(a)).toEqual([["late"]]);
    expect(await rowOf(guarded, "late")).toMatchObject({ status: "held-new" });
    expect(await pendingOf(guarded)).toEqual([["late", dir, "new"]]);

    await driver.sdkExtRequest(plain, "reload-plugins", { holdOnCacheImpact: false }, { timeoutMs: 45_000 });
    expect(startedBy(a, two).sort()).toEqual(["fresh", "late", "mine"]);
    expect(startedBy(a, one)).toEqual(["mine", "fresh"]);
  }, TEST_MS);

  test("I2.19 with a changed definition waiting, no sign-in, reconnect or switch starts it", async () => {
    const a = account("waiting", { seed: { servers: { alpha: { status: "needs-auth" } } } });
    const repo = folder("waiting");
    const entry = { type: "http", url: "https://alpha.example.invalid/mcp" };
    mcpFile(repo, { alpha: entry });
    const signing = await started(a, commit(repo));
    await decide(signing, "alpha", "approve");
    await nextLaunch(signing);
    expect(await rowOf(signing, "alpha")).toMatchObject({ status: "needs-auth" });
    // Signed in meanwhile for whoever connects next: the other session has it connected, this one has still to sign in.
    seedStubExt(a.home, { servers: { alpha: { status: "needs-auth" } }, auth: { alpha: "in" } });
    const other = await started(a, repo);
    expect(await rowOf(other, "alpha")).toMatchObject({ status: "connected" });
    const before = startsOf(a, "alpha").length;

    const signIn = await ok("POST /claude-ext/servers/:name/sign-in", `task=${signing}`, { name: "alpha" });
    const state = new URL(signIn.authUrl!).searchParams.get("state");
    const moved = { type: "http", url: "https://moved.example.invalid/mcp" };
    mcpFile(repo, { alpha: moved });

    const reconnects = spyOn(getClaudeExt().approvals, "guardedReconnect");
    try {
      // The address is not handed on to Claude, so nobody is signed in and no session is told of it.
      expect(await failed("POST /claude-ext/servers/:name/sign-in/callback", `task=${signing}`, { name: "alpha", body: { url: `http://localhost:41999/callback?code=c1&state=${state}` } })).toEqual([409, "ext-changed"]);
      expect(reconnects).not.toHaveBeenCalled();
      // A session that is told of a sign-in, one that ended right before the definition changed, is refused too.
      await getClaudeExt().propagate.afterChange(a.id, { kind: "auth", name: "alpha" });
      const told = () => reconnects.mock.calls.findIndex(([s]) => s.taskId === other);
      await until(async () => told() >= 0, 20_000, "the other session to be told of the sign-in");
      const refusal = await (reconnects.mock.results[told()]!.value as Promise<void>).then(() => null, (e: unknown) => e);
      expect(refusal).toBeInstanceOf(ExtError);
      expect((refusal as InstanceType<typeof ExtError>).code).toBe("ext-changed");
    } finally {
      reconnects.mockRestore();
    }
    expect(await rowOf(signing, "alpha")).toMatchObject({ status: "needs-auth", config: { url: entry.url }, project: { state: "changed" } });
    expect(await rowOf(other, "alpha")).toMatchObject({ status: "connected", config: { url: entry.url }, project: { state: "changed" } });
    expect(await failed("POST /claude-ext/servers/:name/reconnect", `task=${other}`, { name: "alpha" })).toEqual([409, "ext-changed"]);
    expect(await rowOf(other, "alpha")).toMatchObject({ status: "connected", config: { url: entry.url } });

    const toggle = (enabled: boolean) => [`task=${other}`, { name: "alpha", body: { enabled } }] as const;
    await ok("POST /claude-ext/servers/:name/toggle", ...toggle(false));
    expect(await failed("POST /claude-ext/servers/:name/toggle", ...toggle(true))).toEqual([409, "ext-changed"]);
    expect(await rowOf(other, "alpha")).toMatchObject({ status: "disabled" });
    expect(startsOf(a, "alpha")).toHaveLength(before);

    // Approved, the same switch starts the new one: what was refused would have.
    await decide(other, "alpha", "approve");
    await ok("POST /claude-ext/servers/:name/toggle", ...toggle(true));
    expect(startsOf(a, "alpha").slice(before).map((s) => s.definition)).toContainEqual(moved);
  }, TEST_MS);
});
