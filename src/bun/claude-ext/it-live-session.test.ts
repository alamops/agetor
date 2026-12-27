/**
 * The manager on a running task session, put together (docs/plans/claude-mcp-plugins-parity.md §5, rows I1.*): the real routes, the
 * real agent host and SDK, and the Claude stub behind them. One test per ledger row, named after it. Every task works in a
 * worktree of its own repository and on an account of its own, so nothing a case stores reaches another one.
 */

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type {
  CapabilitiesResult,
  ClaudeExtRoute,
  ClaudeExtRoutes,
  ExtChangeResult,
  ExtErrorBody,
  ExtPending,
  McpStatusRow,
  Overview,
  ProjectServerDecisionResponse,
  ServerRow,
  ServersResponse,
  ServerStatusResponse,
  SignInStartResponse,
} from "../../shared/claude-ext.ts";
import type { HostState } from "../host/protocol.ts";
import { readStubExtEvents, readStubStarts, seedStubExt, type StubExtSeed } from "../fixtures/claude/index.ts";
import { snapshotTestEnv } from "../test-data-dir.ts";
import { setupClaudeSdkSuite } from "../claude-sdk-driver-test-util.ts";

// What a `claude` this run was started from left in the environment would reach the stub.
const inherited = Object.keys(process.env).filter((k) => /^CLAUDE(?!_STUB_)/.test(k));
const restoreInherited = snapshotTestEnv(inherited);
for (const key of inherited) delete process.env[key];

const {
  ROOT, DATA, pidAlive, readRecords, orchestrator, driver, interactions, promptCardsOf, trustSync, until: untilAsync, waitColumn,
  hostIdOf, hostPidOf, start, untilHanging, forceDisconnect, restartCore,
} = await setupClaudeSdkSuite(() => import("../db.ts"));
const { db, harnesses, claudeExt: store } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { snapshotTestTasks } = await import("../test-data-dir.ts");
const { API_TOKEN } = await import("../api-config.ts");
const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");
const { hostPaths } = await import("../host/paths.ts");
const { getClaudeExt } = await import("./index.ts");
const { FIRST_LOOK_MS } = await import("./notices.ts");
const { MCP_SIGN_IN_MS } = await import("./servers.ts");

setDefaultTimeout(90_000);
const restoreHarnesses = snapshotHarnessState();
const restoreTasks = snapshotTestTasks(db);
const ext = getClaudeExt();
let server: { port: number; stop: (force?: boolean) => void };
const tasksMade: string[] = [];

beforeAll(async () => {
  const before = process.env.AGETOR_API_PORT;
  process.env.AGETOR_API_PORT = "0"; // any free one: other runs on this computer have theirs
  server = (await import("../server.ts")).startApiServer() as unknown as typeof server;
  if (before === undefined) delete process.env.AGETOR_API_PORT;
  else process.env.AGETOR_API_PORT = before;
});

afterEach(async () => {
  setSystemTime();
  for (const id of tasksMade.splice(0)) await orchestrator.deleteTask(id);
  for (const h of harnesses.list()) if (h.id.startsWith("it-live-")) await ext.sessions.closeForHarness(h.id);
  assertNoLeakedHosts(ROOT);
});

afterAll(() => {
  server?.stop(true);
  restoreTasks();
  restoreHarnesses();
  restoreInherited();
});

/* ── What every case uses ───────────────────────────────────────────────── */

/** A condition on the real clock: some cases stop `Date`. */
async function until(check: () => unknown, what: string, ms = 20_000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

interface Account {
  id: string;
  home: string;
  /** Changes the stub's seed file; what the stub wrote there stays. */
  reseed(change: (seed: StubExtSeed) => void): void;
}

let accounts = 0;
function account(o: { mcpServers?: Record<string, unknown>; seed?: StubExtSeed; env?: Record<string, string> } = {}): Account {
  const id = `it-live-${(accounts += 1)}`;
  const home = path.join(ROOT, id);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: o.mcpServers ?? {} }));
  seedStubExt(home, o.seed ?? {});
  harnesses.insert({ id, kind: "claude-code", label: id, home, ...(o.env ? { env: o.env } : {}) });
  return {
    id,
    home,
    reseed(change) {
      const seed = JSON.parse(readFileSync(path.join(home, ".stub-ext.json"), "utf8")) as StubExtSeed;
      change(seed);
      seedStubExt(home, seed);
    },
  };
}

let repos = 0;
/** A trusted repository, with the servers its `.mcp.json` asks for. */
function repository(projectServers?: Record<string, unknown>): string {
  const made = path.join(ROOT, `repo-${(repos += 1)}`);
  mkdirSync(made, { recursive: true });
  const dir = realpathSync(made);
  writeFileSync(path.join(dir, "README.md"), "fixture\n");
  if (projectServers) writeFileSync(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: projectServers }));
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "first"]]) {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }
  trustSync.add([dir], "test");
  return dir;
}

interface Live {
  id: string;
  account: Account;
  repo: string;
  runId: string;
  hostId: string;
  pid: number;
}

async function startLive(acct: Account, o: { repo?: string; prompt?: string } = {}): Promise<Live> {
  const repo = o.repo ?? repository();
  const made = await orchestrator.createTask({
    title: "live", prompt: o.prompt ?? "say hello", agent: acct.id, workdir: repo, isolation: "worktree", model: "haiku-4.5", effort: "low", mode: "ask",
  });
  if ("error" in made) throw new Error(made.error);
  const { id } = made.task;
  tasksMade.push(id);
  const runId = await start(id);
  const hostId = await hostIdOf(runId);
  return { id, account: acct, repo, runId, hostId, pid: await hostPidOf(hostId) };
}

/** Its first turn is over and the session waits for the next one. */
async function idleLive(acct: Account, o: { repo?: string } = {}): Promise<Live> {
  const t = await startLive(acct, o);
  await waitColumn(t.id, "review");
  await until(() => viewOf(t)?.turnOpen === false, "the turn to be over");
  return t;
}

const viewOf = (t: Live) => driver.liveSdkSessionsView().find((s) => s.taskId === t.id);
/** The user moves the cards to Done: from there an idle session ends as soon as nobody needs it. */
async function moveToDone(...live: Live[]): Promise<void> {
  for (const t of live) expect((await http("PATCH", `/tasks/${t.id}`, { column: "done" })).status).toBe(200);
}
const hostAlive = (t: Live): boolean => pidAlive(t.pid);

type Answer<R extends ClaudeExtRoute> = Exclude<ClaudeExtRoutes[R]["response"], ExtPending>;
interface Answered<T> {
  status: number;
  body: T;
  text: string;
}

async function http(method: string, url: string, body?: unknown): Promise<Answered<unknown>> {
  const res = await fetch(`http://127.0.0.1:${server.port}${url}`, {
    method,
    headers: { authorization: `Bearer ${API_TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}

/** One request for a task, as the app makes it: a long one is read from its job. */
async function ask(t: Live, method: string, route: string, body?: unknown): Promise<Answered<unknown>> {
  const first = await http(method, `/claude-ext${route}?task=${t.id}`, body);
  if (first.status !== 202) return first;
  const { jobId } = first.body as ExtPending;
  let last: Answered<unknown> | null = null;
  await until(async () => {
    const job = (await http("GET", `/claude-ext/jobs/${jobId}`)).body as ClaudeExtRoutes["GET /claude-ext/jobs/:id"]["response"];
    if (job.state === "running") return false;
    last = job.state === "done" ? { status: 200, body: job.result, text: JSON.stringify(job.result) } : { status: job.status, body: job.error, text: JSON.stringify(job.error) };
    return true;
  }, `the job of ${route}`, 50_000);
  return last!;
}

async function ok<T>(t: Live, method: string, route: string, body?: unknown): Promise<T> {
  const r = await ask(t, method, route, body);
  expect([r.status, r.text]).toEqual([200, r.text]);
  return r.body as T;
}

async function refused(t: Live, method: string, route: string, body?: unknown): Promise<ExtErrorBody & Record<string, unknown>> {
  const r = await ask(t, method, route, body);
  expect([r.status >= 400, r.text]).toEqual([true, r.text]);
  return r.body as ExtErrorBody & Record<string, unknown>;
}

const listOf = (t: Live): Promise<ServersResponse> => ok<Answer<"GET /claude-ext/servers">>(t, "GET", "/servers");
const overviewOf = (t: Live): Promise<Overview> => ok<Overview>(t, "GET", "/overview");
async function rowOf(t: Live, name: string): Promise<ServerRow | undefined> {
  return (await listOf(t)).servers.find((r) => r.name === name);
}
const untilStatus = (t: Live, name: string, status: ServerRow["status"]): Promise<void> =>
  until(async () => (await rowOf(t, name))?.status === status, `${name} to be ${status}`);

/** The host's own word, past everything the core adds to it or takes away. */
const askHost = async <T>(t: Live, op: Parameters<typeof driver.sdkExtRequest>[1], args?: unknown): Promise<T> =>
  (await driver.sdkExtRequest(t.id, op, args, { timeoutMs: 45_000 })) as T;
const capsOf = (t: Live): Promise<CapabilitiesResult> => askHost<CapabilitiesResult>(t, "capabilities");
const liveNames = async (t: Live): Promise<string[]> => (await capsOf(t)).dynamic.map((d) => d.name).sort();
const startsOf = (t: Live, name: string) => readStubStarts(t.account.home).filter((s) => s.name === name);

async function decide(t: Live, name: string, verdict: "approve" | "reject"): Promise<ProjectServerDecisionResponse> {
  const project = (await rowOf(t, name))?.project;
  if (!project) throw new Error(`no project server ${name}`);
  return ok<ProjectServerDecisionResponse>(t, "POST", `/project-servers/${name}/${verdict}`, { folder: project.folder, fingerprint: project.fingerprint });
}

/** Opens a turn that stays open until `endTurn`: Claude waits for the answer to a question. */
async function openTurn(t: Live): Promise<void> {
  const sent = await orchestrator.sendInput(t.runId, "ask me __stub_ask__");
  expect(sent.delivered).toBe(true);
  await untilQuestion(t);
}
async function untilQuestion(t: Live): Promise<void> {
  await until(() => interactions.activeAskQuestionsForTask(t.id).length === 1, "the question card");
  expect(viewOf(t)?.turnOpen).toBe(true);
}
async function endTurn(t: Live): Promise<void> {
  const card = interactions.activeAskQuestionsForTask(t.id)[0]!;
  const answered = await http("POST", `/ask-questions/${card.id}/answer`, { answers: card.questions.map((q) => ({ selected: [q.options[0]!.label] })) });
  expect(answered.status).toBe(200);
  await until(() => viewOf(t)?.turnOpen === false, "the turn to be over");
}

const remote = (name: string): Record<string, unknown> => ({ type: "http", url: `https://${name}.example.invalid/mcp` });
const NEEDS_SIGN_IN = { type: "http", url: "https://needs-auth.example.invalid/mcp" };

/* ── A clock the tests move ─────────────────────────────────────────────── */

interface LongTimer {
  due: number;
  fire(): void;
}

/**
 * Runs `work` and keeps every timer of five minutes or more it sets, then lets the test move the time: `Date` jumps and the kept
 * timers that are due by then run. The services read `Date.now` and `setTimeout` as they are in production.
 */
async function withLongTimers<T>(work: () => Promise<T>): Promise<{ result: T; advance(ms: number): number }> {
  const kept = new Map<unknown, LongTimer>();
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const set = ((fn: () => void, ms?: number, ...args: unknown[]) => {
    const handle = real.set(fn, ms, ...(args as []));
    if ((ms ?? 0) >= 5 * 60_000) kept.set(handle, { due: Date.now() + ms!, fire: () => (real.clear(handle), kept.delete(handle), fn()) });
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.setTimeout = set;
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    kept.delete(handle);
    real.clear(handle);
  }) as typeof clearTimeout;
  // Watched to the end of the test: a timer that was cleared meanwhile must not be run.
  restoreTimers = () => {
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
    restoreTimers = null;
  };
  const result = await work();
  globalThis.setTimeout = real.set;
  return {
    result,
    advance(ms) {
      const now = Date.now() + ms;
      setSystemTime(new Date(now));
      const due = [...kept.values()].filter((t) => t.due <= now).sort((a, b) => a.due - b.due);
      for (const t of due) t.fire();
      return due.length;
    },
  };
}
let restoreTimers: (() => void) | null = null;
afterEach(() => restoreTimers?.());

/* ── A host of an older build ───────────────────────────────────────────── */

/**
 * Puts a relay between the core and a running host that answers a `request` as a host without that command type does, and passes
 * on everything else. The answer takes it away again.
 */
async function behindOlderHost(t: Live): Promise<() => Promise<void>> {
  const file = hostPaths(DATA, t.hostId).state;
  const before = readFileSync(file, "utf8");
  const state = JSON.parse(before) as HostState;
  const open = new Set<net.Socket>();
  const relay = net.createServer((core) => {
    const host = net.connect(state.endpoint.startsWith("unix:") ? { path: state.endpoint.slice("unix:".length) } : { host: "127.0.0.1", port: Number(state.endpoint.split(":").pop()) });
    for (const s of [core, host]) {
      open.add(s);
      s.on("error", () => {});
      s.on("close", () => (open.delete(s), core.destroy(), host.destroy()));
    }
    host.on("data", (d) => core.write(d));
    let rest = "";
    core.setEncoding("utf8");
    core.on("data", (d: string) => {
      const lines = (rest + d).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        const m = JSON.parse(line) as { t: string; id?: string; type?: string };
        if (m.t === "cmd" && m.type === "request") core.write(`${JSON.stringify({ t: "error", id: m.id, message: `unknown command type "request"` })}\n`);
        else host.write(`${line}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const reconnect = async (endpoint: string): Promise<void> => {
    writeFileSync(file, endpoint);
    await forceDisconnect(t.id);
    await until(() => viewOf(t)?.connected, "the core to reach the host again");
  };
  await reconnect(JSON.stringify({ ...state, endpoint: `tcp:127.0.0.1:${(relay.address() as net.AddressInfo).port}` }));
  return async () => {
    await reconnect(before);
    for (const s of open) s.destroy();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
  };
}

/* ── The ledger ─────────────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("a live task session", () => {
  test("I1.1 lists the session's servers, and neither the host nor a row tells a header or environment value", async () => {
    const SECRETS = ["header-secret-1", "environment-secret-2", "argument-secret-3", "query-secret-4"];
    const acct = account({
      mcpServers: {
        docs: { type: "http", url: `https://docs.example.invalid/mcp?key=${SECRETS[3]}`, headers: { "X-Api-Key": SECRETS[0] } },
        files: { command: "files-server", args: ["--root", "/srv", `--api-key=${SECRETS[2]}`], env: { FILES_PASSPHRASE: SECRETS[1] } },
        mail: NEEDS_SIGN_IN,
        broken: remote("broken"),
      },
      seed: { servers: { docs: { tools: ["search", "read"], version: "3.1.0" }, broken: { status: "failed", error: "it does not come up" } } },
    });
    const t = await idleLive(acct);
    await untilStatus(t, "docs", "connected");

    const answer = await ask(t, "GET", "/servers");
    const { context, servers } = answer.body as ServersResponse;
    expect(context).toMatchObject({ answeredBy: "live", taskId: t.id, harnessId: acct.id, project: "listed", turnOpen: false });
    expect(servers.map((r) => [r.name, r.source, r.scope, r.status, r.toolCount]).sort()).toEqual([
      ["broken", "user", "user", "failed", null],
      ["docs", "user", "user", "connected", 2],
      ["files", "user", "user", "connected", 1],
      ["mail", "user", "user", "needs-auth", null],
    ]);
    expect(servers.find((r) => r.name === "broken")?.error).toBe("it does not come up");
    expect(servers.find((r) => r.name === "docs")).toMatchObject({ serverVersion: "3.1.0", tools: ["search", "read"] });
    // Their names are there, so a value that is missing was taken out and not left behind with its field.
    expect(Object.keys(servers.find((r) => r.name === "docs")!.config!.headers as object)).toEqual(["X-Api-Key"]);
    expect(Object.keys(servers.find((r) => r.name === "files")!.config!.env as object)).toEqual(["FILES_PASSPHRASE"]);

    const given = JSON.stringify(readStubStarts(acct.home));
    const fromHost = JSON.stringify(await askHost(t, "status"));
    expect(fromHost).toContain("X-Api-Key");
    for (const secret of SECRETS) {
      expect(given).toContain(secret); // Claude did get it
      expect(fromHost).not.toContain(secret);
      expect(answer.text).not.toContain(secret);
    }
  });

  test("I1.2 a switch is made in the session, and stored under the repository and not under the task's worktree", async () => {
    const t = await idleLive(account({ mcpServers: { docs: remote("docs"), other: remote("other") } }));
    await untilStatus(t, "docs", "connected");
    const worktree = viewOf(t)!.cwd;
    expect(worktree).not.toBe(t.repo);
    const stored = (): Record<string, { disabledMcpServers?: string[] }> =>
      (JSON.parse(readFileSync(path.join(t.account.home, ".claude.json"), "utf8")) as { projects?: Record<string, { disabledMcpServers?: string[] }> }).projects ?? {};

    expect(await ok<ExtChangeResult>(t, "POST", "/servers/docs/toggle", { enabled: false })).toMatchObject({ ok: true });
    expect(await rowOf(t, "docs")).toMatchObject({ status: "disabled", actions: expect.arrayContaining(["enable"]) });
    expect((await rowOf(t, "other"))?.status).toBe("connected");
    expect(stored()[t.repo]?.disabledMcpServers).toEqual(["docs"]);
    expect(Object.keys(stored())).not.toContain(worktree);

    expect(await ok<ExtChangeResult>(t, "POST", "/servers/docs/toggle", { enabled: true })).toMatchObject({ ok: true });
    expect((await rowOf(t, "docs"))?.status).toBe("connected");
    expect(stored()[t.repo]?.disabledMcpServers).toEqual([]);
    expect(await hostPidOf(t.hostId)).toBe(t.pid);
  });

  test("I1.3 reconnecting a failed server connects it", async () => {
    const t = await idleLive(account({ mcpServers: { docs: remote("docs") }, seed: { servers: { docs: { status: "failed", error: "down for now" } } } }));
    await untilStatus(t, "docs", "failed");
    // Still down: that is the answer, with the reason.
    expect(await ok<ServerStatusResponse>(t, "POST", "/servers/docs/reconnect")).toEqual({ ok: true, status: "failed", error: "down for now" });
    t.account.reseed((s) => delete s.servers!.docs);
    expect((await rowOf(t, "docs"))?.status).toBe("failed"); // nothing connects it by itself
    expect(await ok<ServerStatusResponse>(t, "POST", "/servers/docs/reconnect")).toEqual({ ok: true, status: "connected" });
    expect((await rowOf(t, "docs"))?.status).toBe("connected");
  });

  test("I1.4 a sign-in gives an address and connects the server in the same process, and the core notes it with nobody looking", async () => {
    // The user takes longer than the core's own first look after a launch, or that look could be the one that finds the sign-in.
    const t = await idleLive(account({ mcpServers: { mail: NEEDS_SIGN_IN }, seed: { knobs: { authDoneMs: FIRST_LOOK_MS + 2_000 } } }));
    await untilStatus(t, "mail", "needs-auth");
    const seen = () => store.seen(t.account.id).filter((s) => s.serverName === "mail");
    expect(seen()).toEqual([]);

    const started = await ok<SignInStartResponse>(t, "POST", "/servers/mail/sign-in");
    expect(started).toMatchObject({ callbackExpected: true, requiresUserAction: true });
    expect(new URL(started.authUrl!).host).toBe("auth.stub.invalid");
    expect(started.expiresAt).toBeGreaterThan(Date.now());

    // No list is asked for: the window may be closed while the user is in the browser.
    await until(() => seen().length > 0, "the server to be recorded as seen");
    expect(seen()).toMatchObject([{ serverName: "mail", scopeKey: t.repo }]);
    expect((await rowOf(t, "mail"))?.status).toBe("connected");
    expect([await hostPidOf(t.hostId), viewOf(t)?.hostId, hostAlive(t)]).toEqual([t.pid, t.hostId, true]);
    expect(new Set(startsOf(t, "mail").map((s) => s.pid)).size).toBe(1); // one Claude process tried it before and after
  });

  test("I1.5 a sign-in is refused for a server that is off, and for one with no sign-in in Claude's words", async () => {
    const t = await idleLive(account({ mcpServers: { mail: NEEDS_SIGN_IN, files: { command: "files-server" } } }));
    await untilStatus(t, "mail", "needs-auth");
    await ok(t, "POST", "/servers/mail/toggle", { enabled: false });
    expect(await refused(t, "POST", "/servers/mail/sign-in")).toEqual({ code: "ext-server-off", error: expect.stringContaining('"mail" is switched off') });
    expect(await refused(t, "POST", "/servers/files/sign-in")).toEqual({ code: "ext-claude-failed", error: 'Server type "stdio" does not support OAuth authentication' });
    expect((await rowOf(t, "files"))?.status).toBe("connected"); // a refusal changes nothing
  });

  test("I1.6 a sign-out leaves the server needing a sign-in", async () => {
    const t = await idleLive(account({ mcpServers: { mail: NEEDS_SIGN_IN }, seed: { auth: { mail: "in" } } }));
    await untilStatus(t, "mail", "connected");
    expect((await rowOf(t, "mail"))?.actions).toContain("sign-out");
    expect(await ok<ExtChangeResult>(t, "POST", "/servers/mail/sign-out")).toMatchObject({ ok: true });
    await untilStatus(t, "mail", "needs-auth");
    expect((await rowOf(t, "mail"))?.actions).toContain("sign-in");
  });

  test("I1.7 during a turn the list and the switches answer, a reload is refused, and an approved server connects when the turn ends", async () => {
    const t = await idleLive(account({ mcpServers: { docs: remote("docs") } }), { repo: repository({ shared: remote("shared") }) });
    await untilStatus(t, "docs", "connected");
    await openTurn(t);

    const during = await listOf(t);
    expect(during.context).toMatchObject({ answeredBy: "live", turnOpen: true });
    expect(during.servers.map((r) => [r.name, r.status]).sort()).toEqual([["docs", "connected"], ["shared", "held-new"]]);
    await ok(t, "POST", "/servers/docs/toggle", { enabled: false });
    expect((await rowOf(t, "docs"))?.status).toBe("disabled");
    await ok(t, "POST", "/servers/docs/toggle", { enabled: true });
    expect((await rowOf(t, "docs"))?.status).toBe("connected");
    expect((await refused(t, "POST", "/reload")).code).toBe("ext-busy");

    expect(await decide(t, "shared", "approve")).toMatchObject({ ok: true, connects: "turn-end" });
    // The answer came after the session was looked at: nothing was sent to it.
    expect(await rowOf(t, "shared")).toMatchObject({ status: "approved-waiting", project: { state: "approved", connects: "turn-end" } });
    expect(await liveNames(t)).toEqual([]);
    expect(startsOf(t, "shared")).toEqual([]);
    expect(viewOf(t)?.turnOpen).toBe(true);

    await endTurn(t);
    await untilStatus(t, "shared", "connected");
    expect(await liveNames(t)).toEqual(["shared"]);
    expect(startsOf(t, "shared")).toHaveLength(1);
    expect(await hostPidOf(t.hostId)).toBe(t.pid);
  });

  test("I1.8 an open sign-in keeps an idle session until it is finished or ten minutes have passed", async () => {
    const acct = account({ mcpServers: { mail: NEEDS_SIGN_IN } });
    // A sign-in that is finished on an account ends the others of that account, so the one nobody finishes has its own.
    const abandoned = account({ mcpServers: { mail: NEEDS_SIGN_IN } });
    const [left, finished, control] = [await idleLive(abandoned), await idleLive(acct), await idleLive(acct)];
    for (const t of [left, finished]) await untilStatus(t, "mail", "needs-auth");
    const askedToEnd = (t: Live): boolean => readRecords(DATA, t.hostId).some((r) => r.k === "cmd" && r.type === "stop");
    const { result, advance } = await withLongTimers(async () => {
      await ok(left, "POST", "/servers/mail/sign-in");
      return await ok<SignInStartResponse>(finished, "POST", "/servers/mail/sign-in");
    });
    // Held like the two, but not for as long: that it ends shows that the review took the moved clock.
    driver.setSdkExtBusy(control.id, Date.now() + MCP_SIGN_IN_MS / 2);

    await moveToDone(left, finished, control);
    await driver.reviewIdleSessions();
    advance(MCP_SIGN_IN_MS - 60_000);
    await driver.reviewIdleSessions();
    await until(() => !hostAlive(control), "the session without a sign-in to end", 30_000);
    expect([left, finished].map((t) => [hostAlive(t), viewOf(t) !== undefined])).toEqual([[true, true], [true, true]]);

    // What Claude's own callback does when the user finishes in the browser: it stores the sign-in and connects the server.
    const { searchParams } = new URL(result.authUrl!);
    await askHost(finished, "auth-callback", { name: "mail", url: `${searchParams.get("redirect_uri")}?code=c-1&state=${searchParams.get("state")}` });
    await askHost(finished, "reconnect", { name: "mail" });
    await until(() => !hostAlive(finished), "the session with the finished sign-in to end", 30_000);

    // Nine minutes after it began nobody has asked it to end, and at ten the end of its time is what does.
    await driver.reviewIdleSessions();
    expect([askedToEnd(left), hostAlive(left), viewOf(left) !== undefined]).toEqual([false, true, true]);
    expect(advance(61_000)).toBeGreaterThan(0);
    await until(() => !hostAlive(left), "the session with the abandoned sign-in to end", 30_000);
  });

  test("I1.8 a session whose host refused to end while a request was open ends at a later review, whatever the clock says", async () => {
    const t = await idleLive(account({ mcpServers: { slow: remote("slow") }, seed: { knobs: { connectMs: 1_500 } } }));
    await untilStatus(t, "slow", "connected");
    const stops = () => readRecords(DATA, t.hostId).filter((r) => r.k === "cmd" && r.type === "stop");
    const session = driver.__sdkSessionForTest(t.id)!;
    // The turn is over a moment before the session is noted as idle.
    await until(() => session.idleSince !== null, "the session to be idle");
    // One idle period in which the clock does not move: nothing tells the two asks apart but the asks themselves.
    const now = Date.now();
    setSystemTime(new Date(now));
    const since = session.idleSince;
    // A request the host still works on and this core does not know of, as after a restart: only the host can refuse.
    let answered = false;
    const open = session.client.request("reconnect", { name: "slow" }, { timeoutMs: 45_000 }).finally(() => (answered = true));
    await moveToDone(t); // nothing of the core keeps it now
    await driver.reviewIdleSessions();
    expect([stops().length > 0, answered, hostAlive(t)]).toEqual([true, false, true]);
    await open;
    expect([session.idleSince, Date.now()]).toEqual([since, now]);
    await driver.reviewIdleSessions();
    await until(() => !hostAlive(t), "the session to end at the second review", 15_000);
  });

  test("I1.8 a sign-in finished with a pasted address keeps the session until the server was reconnected", async () => {
    const t = await idleLive(account({ mcpServers: { mail: NEEDS_SIGN_IN } }));
    await untilStatus(t, "mail", "needs-auth");
    const { searchParams } = new URL((await ok<SignInStartResponse>(t, "POST", "/servers/mail/sign-in")).authUrl!);
    await moveToDone(t); // only the sign-in keeps it now
    const pasted = `${searchParams.get("redirect_uri")}?code=c-1&state=${searchParams.get("state")}`;
    expect(await ok<ServerStatusResponse>(t, "POST", "/servers/mail/sign-in/callback", { url: pasted })).toEqual({ ok: true, status: "connected" });
    await until(() => !hostAlive(t), "the session with the finished sign-in to end", 30_000);
  });

  test("I1.9 a Claude or a host that does not know a request is told apart, at once", async () => {
    const t = await idleLive(account({ mcpServers: { mail: NEEDS_SIGN_IN, docs: remote("docs") } }));
    await untilStatus(t, "mail", "needs-auth");
    /** A request that hangs is given up after 15 s, which would look like an answer here. */
    const atOnce = async <T>(work: () => Promise<T>): Promise<T> => {
      const from = performance.now();
      const result = await work();
      expect(performance.now() - from).toBeLessThan(10_000);
      return result;
    };

    t.account.reseed((s) => (s.knobs = { unsupported: "mcp_authenticate,mcp_oauth_callback_url,mcp_clear_auth" }));
    for (const route of ["/servers/mail/sign-in", "/servers/mail/sign-out"]) {
      expect(await atOnce(() => refused(t, "POST", route))).toMatchObject({ code: "ext-signin-unsupported", terminal: true });
    }
    const callback = { url: "http://localhost:41999/callback?code=c&state=s" };
    expect(await atOnce(() => refused(t, "POST", "/servers/mail/sign-in/callback", callback))).toMatchObject({ code: "ext-signin-unsupported", terminal: true });
    expect((await rowOf(t, "docs"))?.status).toBe("connected"); // the rest of the tab works

    t.account.reseed((s) => (s.knobs = { unsupported: "all" }));
    for (const [method, route, body] of [["GET", "/servers"], ["POST", "/servers/docs/toggle", { enabled: false }], ["POST", "/reload"]] as const) {
      expect(await atOnce(() => refused(t, method, route, body))).toMatchObject({ code: "ext-cli-too-old", needs: "2.1.348" });
    }
    expect(await atOnce(() => overviewOf(t))).toMatchObject({ session: "live", supported: true });

    t.account.reseed((s) => delete s.knobs);
    const restore = await behindOlderHost(t);
    try {
      for (const [method, route, body] of [["GET", "/servers"], ["POST", "/servers/docs/toggle", { enabled: false }], ["POST", "/servers/mail/sign-in"]] as const) {
        expect((await atOnce(() => refused(t, method, route, body))).code).toBe("ext-unsupported");
      }
      expect(await atOnce(() => overviewOf(t))).toMatchObject({ session: "live", supported: false, pending: [], attention: [] });
    } finally {
      await restore();
    }
    expect((await rowOf(t, "docs"))?.status).toBe("connected"); // and nothing of the above was done to it
    expect(hostAlive(t)).toBe(true);
  });

  test("I1.10 requests and their replies leave nothing in the host's log", async () => {
    const t = await idleLive(account({ mcpServers: { "log-canary": remote("log-canary"), mail: NEEDS_SIGN_IN } }));
    await untilStatus(t, "log-canary", "connected");
    const log = (): string => readFileSync(hostPaths(DATA, t.hostId).log, "utf8");
    const lastSeq = (): number => readRecords(DATA, t.hostId).at(-1)!.seq;
    const before = { text: log(), seq: lastSeq() };
    expect(before.seq).toBeGreaterThan(0);

    for (let i = 0; i < 6; i += 1) {
      const rows = await askHost<McpStatusRow[]>(t, "status");
      expect(rows.map((r) => r.name)).toContain("log-canary");
      expect((await capsOf(t)).ops.status).toBe(true);
      await askHost(t, "reconnect", { name: "log-canary" });
    }
    const { authUrl } = await askHost<{ authUrl: string }>(t, "auth-start", { name: "mail" });
    await askHost(t, "hold", { disabledMcpjsonServers: ["held-canary"] });

    expect(lastSeq()).toBe(before.seq);
    expect(log()).toBe(before.text);
    for (const said of ["log-canary", "held-canary", new URL(authUrl).searchParams.get("state")!]) expect(before.text).not.toContain(said);

    // The log does take what belongs in it: a message sent now is there.
    expect((await orchestrator.sendInput(t.runId, "once more")).delivered).toBe(true);
    await until(() => readRecords(DATA, t.hostId).some((r) => r.seq > before.seq && r.k === "turn"), "the next turn in the log");
    expect(log()).not.toContain("log-canary");
  });

  test("I1.11 a new connection to the host finds the servers connected live and what the launch held", async () => {
    const project = { one: remote("one"), two: remote("two"), three: remote("three") };
    const t = await idleLive(account(), { repo: repository(project) });
    expect((await overviewOf(t)).pending.map((p) => p.name).sort()).toEqual(["one", "three", "two"]);
    for (const name of ["one", "two"]) expect((await decide(t, name, "approve")).connects).toBe("now");
    const before = { caps: await capsOf(t), client: driver.__sdkSessionForTest(t.id)!.client };
    expect(before.caps.launch).toMatchObject({ disabledMcpjsonServers: expect.arrayContaining(["one", "two", "three"]), strict: false });

    await forceDisconnect(t.id);
    await restartCore();
    ext.propagate.forgetTask(t.id); // the marks of a core are in its memory
    await until(() => viewOf(t)?.connected && viewOf(t)?.turnOpen === false, "the new connection");
    expect(driver.__sdkSessionForTest(t.id)!.client).not.toBe(before.client);

    expect(await capsOf(t)).toEqual(before.caps);
    expect((await listOf(t)).servers.map((r) => [r.name, r.status]).sort()).toEqual([["one", "connected"], ["three", "held-new"], ["two", "connected"]]);
    // It compares the session with the approvals after whatever the new connection set off, and had nothing to send.
    expect(await ok<ExtChangeResult>(t, "POST", "/session/apply", { mode: "now" })).toMatchObject({ waiting: 0, held: false });
    expect(await liveNames(t)).toEqual(["one", "two"]);
    expect(Object.keys(project).map((name) => startsOf(t, name).length)).toEqual([1, 1, 0]);
    expect(await hostPidOf(t.hostId)).toBe(t.pid);
  });

  test("I1.12 a server's request that comes with no open run is listed, and its answer reaches Claude", async () => {
    const file = path.join(ROOT, "elicit-i1-12.json");
    const t = await idleLive(account({ env: { CLAUDE_STUB_EXT_ELICIT_FILE: file } }));
    expect((await overviewOf(t)).asks).toEqual([]);
    writeFileSync(file, JSON.stringify({ mcp_server_name: "tracker", message: "Sign in to go on", mode: "url", url: "https://tracker.example.invalid/in" }));
    await until(async () => (await overviewOf(t)).asks.length > 0, "the request in the overview");
    const { asks } = await overviewOf(t);
    expect(asks).toEqual([{ id: expect.any(String), server: "tracker", message: "Sign in to go on", url: "https://tracker.example.invalid/in" }]);
    expect(promptCardsOf(t.id)).toEqual([]);

    const answers = () => readStubExtEvents(t.account.home).filter((e) => e.event === "elicitation-answer");
    expect((await refused(t, "POST", "/asks/another/answer", { action: "accept" })).code).toBe("not-found");
    expect(answers()).toEqual([]);
    await ok(t, "POST", `/asks/${asks[0]!.id}/answer`, { action: "accept" });
    await until(() => answers().length > 0, "Claude to get the answer");
    expect(answers()).toMatchObject([{ server: "tracker", answer: { action: "accept" } }]);
    await until(async () => (await overviewOf(t)).asks.length === 0, "the request to leave the overview");
  });

  test("I1.13 approvals do not undo each other, a reject takes a live server away, and one given during a turn outlives the core", async () => {
    const t = await idleLive(account(), { repo: repository({ one: remote("one"), two: remote("two"), late: remote("late") }) });
    const together = await Promise.all([decide(t, "one", "approve"), decide(t, "two", "approve")]);
    expect(together.map((r) => r.connects)).toEqual(["now", "now"]);
    expect((await listOf(t)).servers.map((r) => [r.name, r.status]).sort()).toEqual([["late", "held-new"], ["one", "connected"], ["two", "connected"]]);
    expect(await liveNames(t)).toEqual(["one", "two"]);

    expect(await decide(t, "one", "reject")).toMatchObject({ ok: true, connects: null });
    expect((await askHost<McpStatusRow[]>(t, "status")).map((r) => [r.name, r.status])).toEqual([["two", "connected"]]);
    expect(await liveNames(t)).toEqual(["two"]);
    expect((await rowOf(t, "one"))?.status).toBe("rejected");
    expect(startsOf(t, "two")).toHaveLength(1); // it was not started again for either

    await openTurn(t);
    expect((await decide(t, "late", "approve")).connects).toBe("turn-end");
    await restartCore();
    ext.propagate.forgetTask(t.id); // the marks of a core are in its memory
    await untilQuestion(t);
    expect(await liveNames(t)).toEqual(["two"]);
    await endTurn(t);
    await untilStatus(t, "late", "connected");
    expect(await liveNames(t)).toEqual(["late", "two"]);
    expect((await overviewOf(t)).waitingChanges).toBe(0);
    expect(await hostPidOf(t.hostId)).toBe(t.pid);
  });
});
