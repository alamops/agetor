/**
 * TI4 (docs/plans/claude-mcp-plugins-parity.md §5, ledger I4.*): a change made through the routes reaches the other live sessions,
 * the other accounts of a stack and the notices. Real agent hosts, real `ext-session` children, the real database and API server,
 * and the Claude stub as `claude`.
 *
 * Nothing here waits for a time to pass. A session that must NOT have taken something is first asked for its turn
 * (`passDone`): what was marked on it before has run, or was left for the end of its turn, when that resolves.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CapabilitiesResult, ExtChangeResult, ExtJob, ExtSettingsResult, McpStatusRow, Overview, ProjectServerDecisionResponse, RulesResponse, ServerAddResponse, ServersResponse,
  SignInStartResponse,
} from "../../shared/claude-ext.ts";
import { isExtPending } from "../../shared/claude-ext.ts";
import type { AppEvent, HarnessStack, MirrorPreview, MirrorRestoreResult } from "../../shared/types.ts";
import { setupClaudeSdkSuite } from "../claude-sdk-driver-test-util.ts";
import { readStubCommands, readStubStarts, seedStubExt, STUB_MARKETPLACE, stubIn, type StubExtSeed } from "../fixtures/claude/index.ts";
import { snapshotTestEnv } from "../test-data-dir.ts";

const WINDOWS_SKIP = process.platform === "win32";
setDefaultTimeout(120_000);

// A session that started these tests must not reach the stub (F30). What the suite pins itself is put back by the suite.
const inherited = Object.keys(process.env).filter((k) => /^CLAUDE(?!_STUB_)/.test(k));
const restoreEnv = snapshotTestEnv([...inherited, "AGETOR_API_PORT"]);
for (const k of inherited) delete process.env[k];

// Registered before the suite's own, which ends every host and removes the folders.
let cleanUp = async (): Promise<void> => {};
afterAll(() => cleanUp());

const { ROOT, readStubLog, orchestrator, driver, interactions, until, waitColumn, hostIdOf, start, restartCore, workdir, trustSync } = await setupClaudeSdkSuite(() => import("../db.ts"));
afterAll(restoreEnv);

const { db, harnesses, tasks } = await import("../db.ts");
const { API_TOKEN } = await import("../api-config.ts");
const { startApiServer } = await import("../server.ts");
const { subscribeAppEvents } = await import("../quit-guard.ts");
const { harnessStacks } = await import("../harness-stacks.ts");
const { readKeyBackups } = await import("../harness-mirror-backup.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { snapshotTestTasks } = await import("../test-data-dir.ts");
const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");
const { getClaudeExt } = await import("./index.ts");
const ext = getClaudeExt();

const WAIT_MS = 45_000;

/* ── What a test made, and ends ───────────────────────────────────────── */

const restoreHarnesses = snapshotHarnessState();
const restoreTasks = snapshotTestTasks(db);
const made = { tasks: [] as string[], accounts: [] as string[], stacks: [] as string[] };
const events: Extract<AppEvent, { type: "claude_ext_changed" }>[] = [];
let unsubscribe = (): void => {};
let base = "";
let server: { stop(force?: boolean): unknown } | null = null;

async function endAll(): Promise<void> {
  for (const id of made.tasks.splice(0)) await orchestrator.deleteTask(id);
  for (const id of made.stacks.splice(0)) await harnessStacks.delete(id);
  for (const id of made.accounts.splice(0)) await ext.sessions.closeForHarness(id);
}

beforeAll(() => {
  // A free port: other suites run on this machine at the same time.
  process.env.AGETOR_API_PORT = "0";
  const started = startApiServer();
  server = started;
  base = `http://127.0.0.1:${started.port}`;
  unsubscribe = subscribeAppEvents((e) => void (e.type === "claude_ext_changed" && events.push(e)));
});
afterEach(async () => {
  await endAll();
  assertNoLeakedHosts(ROOT);
});
cleanUp = async () => {
  await endAll();
  unsubscribe();
  await server?.stop(true);
  restoreTasks();
  restoreHarnesses();
};

/* ── Accounts, repositories, tasks ────────────────────────────────────── */

type Json = Record<string, unknown>;
const readJson = (file: string): Json => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : {});

interface Account {
  id: string;
  home: string;
  claudeJson(): { mcpServers?: Json; projects?: Record<string, { disabledMcpServers?: string[]; enabledMcpServers?: string[] }> };
  settings(): { skillOverrides?: Json; permissions?: { allow?: string[] } };
  seed(): StubExtSeed;
  /** Changes what the account's servers do from their next connect on. */
  setServers(servers: NonNullable<StubExtSeed["servers"]>): void;
  /** How many requests of this kind its processes received. */
  requests(subtype: string): number;
}

/** A Claude account with a folder and a stub log of its own. `servers`: its "All my projects" servers. */
function account(id: string, servers: Json = {}): Account {
  const home = path.join(ROOT, id);
  const log = path.join(ROOT, `${id}.log`);
  const seedFile = path.join(home, ".stub-ext.json");
  mkdirSync(home);
  writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: `${id}@example.invalid` }, mcpServers: servers }));
  seedStubExt(home, {});
  harnesses.insert({ id, kind: "claude-code", label: `Account ${id}`, home, env: { CLAUDE_STUB_LOG: log } });
  made.accounts.push(id);
  return {
    id,
    home,
    claudeJson: () => readJson(path.join(home, ".claude.json")),
    settings: () => readJson(path.join(home, "settings.json")),
    seed: () => readJson(seedFile) as StubExtSeed,
    setServers: (next) => seedStubExt(home, { ...(readJson(seedFile) as StubExtSeed), servers: next }),
    requests: (subtype) => stubIn(readStubLog(log)).filter((m) => (m.request as Json | undefined)?.subtype === subtype).length,
  };
}

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString()}`);
}

/** A trusted repository with one commit, and these servers in its `.mcp.json`. */
function repository(name: string, servers?: Json): string {
  const dir = workdir(name);
  writeFileSync(path.join(dir, "README.md"), "fixture\n");
  if (servers) writeMcpJson(dir, servers);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  trustSync.add([dir], "test");
  return dir;
}
const writeMcpJson = (folder: string, mcpServers: Json): void => writeFileSync(path.join(folder, ".mcp.json"), JSON.stringify({ mcpServers }));

interface Session {
  id: string;
  runId: string;
  /** Its worktree. */
  cwd: string;
  rows(): Promise<McpStatusRow[]>;
  status(server: string): Promise<McpStatusRow["status"] | "absent">;
  caps(): Promise<CapabilitiesResult>;
}

/** Each session's title, and so its branch, is its own: several start at once in one repository. */
let launched = 0;
async function launch(agent: string, repo: string, prompt: string, mode: string): Promise<Session> {
  const created = await orchestrator.createTask({ title: `session ${++launched}`, prompt, agent, workdir: repo, isolation: "worktree", model: "haiku-4.5", effort: "low", mode });
  if ("error" in created) throw new Error(created.error);
  const { id } = created.task;
  made.tasks.push(id);
  const runId = await start(id);
  await hostIdOf(runId);
  const rows = (): Promise<McpStatusRow[]> => driver.sdkExtRequest(id, "status", undefined, { timeoutMs: 15_000 }) as Promise<McpStatusRow[]>;
  return {
    id,
    runId,
    cwd: tasks.get(id)!.worktreePath!,
    rows,
    status: async (server) => (await rows()).find((r) => r.name === server)?.status ?? "absent",
    caps: () => driver.sdkExtRequest(id, "capabilities", undefined, { timeoutMs: 15_000 }) as Promise<CapabilitiesResult>,
  };
}

/** A live session whose first turn is over: it has a conversation, and no turn is open. */
async function idleSession(agent: string, repo: string): Promise<Session> {
  const s = await launch(agent, repo, "say hello", "bypass");
  await waitColumn(s.id, "review", WAIT_MS);
  await passDone(s);
  return s;
}

/** A live session in the middle of a turn, which goes on for as long as its question is not answered. */
async function busySession(agent: string, repo: string): Promise<Session> {
  const s = await launch(agent, repo, "ask me __stub_ask__", "ask");
  await questionOpen(s);
  return s;
}
const questionOpen = (s: Session) => until(async () => interactions.activeAskQuestionsForTask(s.id).length === 1, WAIT_MS, "the question card");
const turnOpen = (s: Session): boolean | undefined => driver.liveSdkSessionsView().find((v) => v.taskId === s.id)?.turnOpen;

async function endTurn(s: Session): Promise<void> {
  const card = interactions.activeAskQuestionsForTask(s.id)[0]!;
  const res = await fetch(`${base}/ask-questions/${card.id}/answer`, {
    method: "POST", headers: HEADERS, body: JSON.stringify({ answers: card.questions.map((q) => ({ selected: [q.options[0]!.label] })) }),
  });
  expect(res.status).toBe(200);
  await waitColumn(s.id, "review", WAIT_MS);
}

/** Resolves when the session has taken what it was marked with before this call, or has left it for the end of its turn. */
const passDone = (s: Session): Promise<void> => ext.propagate.sessionIdle(s.id);
const untilStatus = (s: Session, server: string, status: McpStatusRow["status"] | "absent", why: string) =>
  until(async () => (await s.status(server)) === status, WAIT_MS, `${server} to be ${status}: ${why}`);

/* ── The routes, with the app's token ─────────────────────────────────── */

const HEADERS = { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" };
type Scope = { id: string; home?: string };

/** One request in the scope of a task or an account. A long one is followed to its end, as the app and the CLI do. */
async function ask<T>(on: Scope, method: "GET" | "POST" | "PUT", route: string, body?: unknown): Promise<T> {
  const scope = on.home === undefined ? `task=${on.id}` : `harness=${on.id}`;
  const url = `${base}/claude-ext/${route}${route.includes("?") ? "&" : "?"}${scope}`;
  const res = await fetch(url, { method, headers: HEADERS, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let answer = (await res.json()) as unknown;
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${JSON.stringify(answer)}`);
  if (isExtPending(answer)) {
    const { jobId } = answer;
    await until(async () => {
      const job = (await (await fetch(`${base}/claude-ext/jobs/${jobId}`, { headers: HEADERS })).json()) as ExtJob;
      if (job.state === "failed") throw new Error(`${method} ${route}: ${job.status} ${JSON.stringify(job.error)}`);
      if (job.state !== "done") return false;
      answer = job.result;
      return true;
    }, WAIT_MS, `${method} ${route} to end`);
  }
  return answer as T;
}
const overview = (s: Session): Promise<Overview> => ask(s, "GET", "overview");

/** The whole MCP sign-in of a server through the routes: the address, and the one the browser ended on. */
async function signIn(on: Scope, name: string): Promise<void> {
  const { authUrl, requiresUserAction } = await ask<SignInStartResponse>(on, "POST", `servers/${name}/sign-in`);
  expect(requiresUserAction).toBe(true);
  const back = new URL("http://localhost:41999/callback");
  back.searchParams.set("code", "fixture-code");
  back.searchParams.set("state", new URL(authUrl!).searchParams.get("state")!);
  expect(await ask<{ status: string | null }>(on, "POST", `servers/${name}/sign-in/callback`, { url: back.href })).toMatchObject({ status: "connected" });
}

const http = (host: string): Json => ({ type: "http", url: `https://${host}/mcp` });

/* ── The ledger ───────────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("a change reaches the other sessions", () => {
  test("I4.1 a sign-in in A makes the account's idle session B reconnect, and a busy one at the end of its turn", async () => {
    const acct = account("p1", { notes: http("needs-auth.notes.example.invalid") });
    const [a, b, busy] = await Promise.all([idleSession(acct.id, repository("p1-a")), idleSession(acct.id, repository("p1-b")), busySession(acct.id, repository("p1-c"))]);
    for (const s of [a, b, busy]) await untilStatus(s, "notes", "needs-auth", "nobody has signed in");

    await signIn(a, "notes");
    await untilStatus(b, "notes", "connected", "B is idle");
    expect(await a.status("notes")).toBe("connected");
    // B was reconnected, once: its launch and that.
    expect(readStubStarts(acct.home).filter((x) => x.name === "notes" && x.cwd === b.cwd)).toHaveLength(2);

    await passDone(busy);
    expect([turnOpen(busy), await busy.status("notes")]).toEqual([true, "needs-auth"]);
    await endTurn(busy);
    await untilStatus(busy, "notes", "connected", "its turn is over");
  });

  test("I4.2 on/off in A reaches B in the same repository and not C in another", async () => {
    const acct = account("p2", { notes: http("notes.example.invalid") });
    const repo = repository("p2-shared");
    const other = repository("p2-other");
    const [a, b, c] = await Promise.all([idleSession(acct.id, repo), idleSession(acct.id, repo), idleSession(acct.id, other)]);
    expect(a.cwd).not.toBe(b.cwd);
    for (const s of [a, b, c]) await untilStatus(s, "notes", "connected", "the account has it");

    await ask<ExtChangeResult>(a, "POST", "servers/notes/toggle", { enabled: false });
    expect(await a.status("notes")).toBe("disabled");
    await untilStatus(b, "notes", "disabled", "same repository");
    await passDone(c);
    expect(await c.status("notes")).toBe("connected");
    expect(acct.claudeJson().projects?.[repo]?.disabledMcpServers).toEqual(["notes"]);
    expect(acct.claudeJson().projects?.[other]?.disabledMcpServers ?? []).toEqual([]);

    await ask<ExtChangeResult>(a, "POST", "servers/notes/toggle", { enabled: true });
    await untilStatus(b, "notes", "connected", "switched on again");
    expect(await a.status("notes")).toBe("connected");
  });

  test("I4.3 a config change: idle B is guarded and reloaded now, busy C at the end of its turn", async () => {
    const acct = account("p3");
    const [a, b, c] = await Promise.all([idleSession(acct.id, repository("p3-a")), idleSession(acct.id, repository("p3-b")), busySession(acct.id, repository("p3-c"))]);
    // Added since the launch, so no launch holds it: only the guard before the reload keeps it from starting.
    for (const s of [b, c]) writeMcpJson(s.cwd, { "repo-tool": { command: "npx", args: ["tool"] } });
    const started = (s: Session, name: string): number => readStubStarts(acct.home).filter((x) => x.cwd === s.cwd && x.name === name).length;

    expect(await ask<ExtChangeResult>(a, "POST", "servers", { scope: "user", name: "notes", definition: http("notes.example.invalid") })).toMatchObject({ ok: true, waiting: 0, held: false });
    await untilStatus(b, "notes", "connected", "B is idle");
    await passDone(b);
    expect((await b.caps()).hold).toEqual(["repo-tool"]);
    expect([started(b, "notes"), started(b, "repo-tool"), await b.status("repo-tool")]).toEqual([1, 0, "absent"]);

    await passDone(c);
    expect([turnOpen(c), await c.status("notes"), (await c.caps()).hold]).toEqual([true, "absent", null]);
    await endTurn(c);
    await untilStatus(c, "notes", "connected", "its turn is over");
    await passDone(c);
    expect((await c.caps()).hold).toEqual(["repo-tool"]);
    expect([started(c, "notes"), started(c, "repo-tool"), await c.status("repo-tool")]).toEqual([1, 0, "absent"]);
  });

  test("I4.4 a held reload counts in waitingChanges; \"Apply now\" reloads, \"From the next session\" clears it and the next session has it", async () => {
    const acct = account("p4");
    const TICKETS = "plugin:tickets:api";
    const [a, b] = await Promise.all([idleSession(acct.id, repository("p4-a")), idleSession(acct.id, repository("p4-b"))]);
    expect((await overview(a)).waitingChanges).toBe(0);

    // A plugin's server changes the tools under a cached conversation, which is what Claude holds a reload for (F10).
    await ask(acct, "POST", "marketplaces", { source: STUB_MARKETPLACE, scope: "user" });
    await ask(acct, "POST", "plugins/install", { plugin: "tickets@fixture-market", scope: "user" });
    for (const s of [a, b]) {
      await until(async () => (await overview(s)).waitingChanges === 1, WAIT_MS, "the held reload to be counted");
      expect(await s.status(TICKETS)).toBe("absent");
    }

    expect(await ask<ExtChangeResult>(a, "POST", "session/apply", { mode: "now" })).toMatchObject({ waiting: 0, held: false });
    await untilStatus(a, TICKETS, "connected", "applied at its cost");
    expect((await overview(a)).waitingChanges).toBe(0);

    expect(await ask<ExtChangeResult>(b, "POST", "session/apply", { mode: "next-session" })).toMatchObject({ waiting: 0, held: false });
    expect((await overview(b)).waitingChanges).toBe(0);
    // It is not taken up again by the next turn of this session.
    expect((await orchestrator.sendInput(b.runId, "once more")).delivered).toBe(true);
    await until(async () => driver.liveSdkSessionsView().find((v) => v.taskId === b.id)?.finishedTurns === 2, WAIT_MS, "the second turn");
    await passDone(b);
    expect([(await overview(b)).waitingChanges, await b.status(TICKETS)]).toEqual([0, "absent"]);

    await ask(b, "POST", "session/restart");
    expect((await orchestrator.sendInput(b.runId, "in a new session")).delivered).toBe(true);
    await until(async () => driver.liveSdkSessionsView().some((v) => v.taskId === b.id && v.connected), WAIT_MS, "the new session");
    await untilStatus(b, TICKETS, "connected", "the next session loads it");
    await waitColumn(b.id, "review", WAIT_MS);
  });

  test("I4.6 after a core restart every live session is caught up once, the busy one when its turn ends", async () => {
    // One account per session, so each one's requests can be counted.
    const accounts = [account("p6a"), account("p6b"), account("p6c")] as const;
    const [a, b, c] = await Promise.all([idleSession("p6a", repository("p6-a")), idleSession("p6b", repository("p6-b")), busySession("p6c", repository("p6-c"))]);
    const reloads = (): number[] => accounts.map((x) => x.requests("reload_plugins"));
    expect(reloads()).toEqual([0, 0, 0]);

    // The core is gone and knows nothing afterwards; meanwhile a server is added in a terminal, which tells nobody.
    driver.__disposeSdkDriverForTest();
    // A new core knows nothing of these sessions: what the old one had worked out for them goes.
    for (const s of [a, b, c]) ext.propagate.forgetTask(s.id);
    for (const x of accounts) writeFileSync(path.join(x.home, ".claude.json"), JSON.stringify({ ...x.claudeJson(), mcpServers: { notes: http("notes.example.invalid") } }));
    await restartCore();

    for (const s of [a, b]) await untilStatus(s, "notes", "connected", "caught up after the restart");
    await questionOpen(c);
    await passDone(c);
    expect([turnOpen(c), await c.status("notes")]).toEqual([true, "absent"]);
    expect(reloads()).toEqual([1, 1, 0]);

    await endTurn(c);
    await untilStatus(c, "notes", "connected", "its turn is over");
    // Once: every later idle moment finds nothing left to do.
    for (const s of [a, b, c]) await passDone(s);
    expect((await orchestrator.sendInput(a.runId, "once more")).delivered).toBe(true);
    await until(async () => driver.liveSdkSessionsView().find((v) => v.taskId === a.id)?.finishedTurns === 2, WAIT_MS, "another turn");
    await passDone(a);
    expect(reloads()).toEqual([1, 1, 1]);
  });

  test("I4.7 an approval reaches a session of another account in the same repository, and no other repository", async () => {
    account("p7a");
    account("p7b");
    const tool = { "repo-tool": { command: "npx", args: ["tool"] } };
    const repo = repository("p7-shared", tool);
    const [a, b, elsewhere] = await Promise.all([idleSession("p7a", repo), idleSession("p7b", repo), idleSession("p7b", repository("p7-other", tool))]);
    for (const s of [a, b, elsewhere]) {
      expect((await overview(s)).pending).toMatchObject([{ name: "repo-tool", state: "new" }]);
      expect(await s.status("repo-tool")).toBe("absent");
    }

    const { folder, fingerprint } = (await overview(a)).pending[0]!;
    expect(await ask<ProjectServerDecisionResponse>(a, "POST", "project-servers/repo-tool/approve", { folder, fingerprint })).toMatchObject({ connects: "now", waiting: 0 });
    expect(await a.status("repo-tool")).toBe("connected");

    // B has a conversation whose tools would change, so it asks first (owner decision D31).
    await until(async () => (await overview(b)).waitingChanges === 1, WAIT_MS, "the approval to wait in B");
    expect((await overview(b)).pending).toEqual([]);
    expect(await b.status("repo-tool")).toBe("absent");
    expect(await ask<ExtChangeResult>(b, "POST", "session/apply", { mode: "now" })).toMatchObject({ waiting: 0, held: false });
    await untilStatus(b, "repo-tool", "connected", "applied");
    expect((await b.caps()).dynamic).toEqual([{ name: "repo-tool", fingerprint }]);

    await passDone(elsewhere);
    const there = await overview(elsewhere);
    expect([there.pending.map((p) => p.name), there.waitingChanges, await elsewhere.status("repo-tool")]).toEqual([["repo-tool"], 0, "absent"]);
  });
});

describe.skipIf(WINDOWS_SKIP)("a stack", () => {
  test("I4.5 a change asked on a backup is written on the first account and copied; a sign-in is not; safe mode keeps rules on the first", async () => {
    const first = account("s1");
    const second = account("s2");
    const own = (a: Account): string => JSON.stringify({ mcpOAuth: { fixture: `only on ${a.id}` } });
    for (const a of [first, second]) writeFileSync(path.join(a.home, ".credentials.json"), own(a));
    const repo = repository("stack");
    const [onFirst, onSecond] = await Promise.all([idleSession(first.id, repo), idleSession(second.id, repo)]);
    const stack = await harnessStacks.create({ label: "fixture stack", kind: "claude-code", members: [first.id, second.id] });
    made.stacks.push(stack.id);

    // A server: the command runs on the first account only, the copy is the mirror's.
    await ask(second, "POST", "servers", { scope: "user", name: "notes", definition: http("needs-auth.notes.example.invalid") });
    expect(readStubCommands(first.home).filter((c) => c.argv[1] === "add-json").map((c) => c.argv[2])).toEqual(["notes"]);
    expect(readStubCommands(second.home).filter((c) => c.argv[1] === "add-json")).toEqual([]);
    for (const a of [first, second]) expect(a.claudeJson().mcpServers, a.id).toEqual({ notes: http("needs-auth.notes.example.invalid") });

    // A skill and its switch.
    await ask(second, "POST", "skills", { name: "greet", description: "Greets", body: "Say hello.", scope: "user" });
    expect(await ask<ExtSettingsResult>(second, "PUT", "skills/greet/state", { state: "off", scope: "user" })).toMatchObject({ changed: true, mirrored: true, writeAccount: first.id });
    for (const a of [first, second]) {
      expect(existsSync(path.join(a.home, "skills", "greet", "SKILL.md")), a.id).toBe(true);
      expect(a.settings().skillOverrides, a.id).toEqual({ greet: "off" });
    }

    // On/off, from the first account and from the backup. Both sessions have taken the new server by now.
    const off = (): (string[] | undefined)[] => [first, second].map((a) => a.claudeJson().projects?.[repo]?.disabledMcpServers ?? []);
    for (const s of [onFirst, onSecond]) await untilStatus(s, "notes", "needs-auth", "the config change reaches the whole stack");
    await ask<ExtChangeResult>(onFirst, "POST", "servers/notes/toggle", { enabled: false });
    expect(off()).toEqual([["notes"], ["notes"]]);
    // A switch made on a stack is the whole stack's: the backup's running session takes it too.
    await untilStatus(onSecond, "notes", "disabled", "the switch reaches the backup's session");
    const back = await ask<ExtChangeResult>(onFirst, "POST", "servers/notes/toggle", { enabled: true });
    expect([back.note, off()]).toEqual([undefined, [[], []]]);
    // Before the backup's own switch: taken after it, this one would switch the server on again.
    await untilStatus(onSecond, "notes", "needs-auth", "the switch back reaches the backup's session");
    const onBackup = await ask<ExtChangeResult>(onSecond, "POST", "servers/notes/toggle", { enabled: false });
    expect([onBackup.note, off()]).toEqual([undefined, [["notes"], ["notes"]]]);
    expect(await onSecond.status("notes")).toBe("disabled");
    await ask<ExtChangeResult>(onSecond, "POST", "servers/notes/toggle", { enabled: true });
    expect(off()).toEqual([[], []]);

    // A sign-in stays where it was made, also after the next copy.
    await signIn(second, "notes");
    await ask(second, "POST", "servers", { scope: "user", name: "after", definition: http("after.example.invalid") });
    expect(Object.keys(second.claudeJson().mcpServers ?? {}).sort()).toEqual(["after", "notes"]);
    expect([first.seed().auth, second.seed().auth]).toEqual([undefined, { notes: "in" }]);
    for (const a of [first, second]) expect(readFileSync(path.join(a.home, ".credentials.json"), "utf8"), a.id).toBe(own(a));
    const statusOn = async (a: Account): Promise<string | undefined> => (await ask<ServersResponse>(a, "GET", "servers")).servers.find((s) => s.name === "notes")?.status;
    await until(async () => (await statusOn(first)) === "needs-auth" && (await statusOn(second)) === "connected", WAIT_MS, "the two accounts to differ");

    // Rules: copied in full mode, kept on the first account in safe mode, where the copy itself still happens.
    expect(await ask<ExtSettingsResult>(second, "POST", "rules", { behavior: "allow", rule: "Bash(ls)", scope: "user" })).toMatchObject({ mirrored: true, writeAccount: first.id });
    for (const a of [first, second]) expect(a.settings().permissions?.allow, a.id).toEqual(["Bash(ls)"]);
    await harnessStacks.update(stack.id, { mirrorMode: "safe" });
    expect(await ask<ExtSettingsResult>(second, "POST", "rules", { behavior: "allow", rule: "Bash(pwd)", scope: "user" })).toMatchObject({ changed: true, mirrored: false, writeAccount: first.id });
    await ask(second, "PUT", "skills/greet/state", { state: "name-only", scope: "user" });
    expect(second.settings().skillOverrides).toEqual({ greet: "name-only" });
    expect(first.settings().permissions?.allow).toEqual(["Bash(ls)", "Bash(pwd)"]);
    expect(second.settings().permissions?.allow ?? []).not.toContain("Bash(pwd)");
    const listed = await ask<RulesResponse>(second, "GET", "rules");
    expect(listed.context.stack).toEqual({ writeAccount: first.id, members: [first.id, second.id], mirrorsSettings: false });
    expect(listed.rules.filter((r) => r.rule === "Bash(pwd)").map((r) => r.path)).toEqual([path.join(first.home, "settings.json")]);
  });
});

/* ── The stack's own routes, as Settings calls them ───────────────────── */

/** A request of the app outside `/claude-ext`: the stack editor's and an account's Restore. */
async function app<T>(method: "GET" | "POST" | "PATCH", route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${route}`, { method, headers: HEADERS, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = (await res.json()) as unknown;
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${JSON.stringify(answer)}`);
  return answer as T;
}

/** The stack editor's Create: the stack is saved, and the first account's configuration is copied to the others. */
async function newStack(label: string, members: readonly Account[]): Promise<HarnessStack> {
  const { stack } = await app<{ stack: HarnessStack }>("POST", "/harness-stacks", { label, kind: "claude-code", members: members.map((m) => m.id) });
  made.stacks.push(stack.id);
  return stack;
}

/** What the account's user writes into its `.claude.json` by hand. */
function handEdit(a: Account, edit: (doc: Json) => void): void {
  const file = path.join(a.home, ".claude.json");
  const doc = readJson(file);
  edit(doc);
  writeFileSync(file, JSON.stringify(doc));
}

/** The backup's user switched the server on in the repository themselves, where Claude keeps that switch. */
const switchOnByHand = (a: Account, repo: string, name: string): void => handEdit(a, (doc) => {
  const projects = (doc.projects ?? {}) as Record<string, Json>;
  doc.projects = { ...projects, [repo]: { ...projects[repo], enabledMcpServers: [name] } };
});

/**
 * Design B (owner decisions O11, O17; docs/architecture/claude-extensions.md, "Accounts in a stack"): a change made through the
 * manager never replaces a backup's own entry of a merged file. Only the stack's Save, or a swap, replaces it, saving it first.
 */
describe.skipIf(WINDOWS_SKIP)("a stack keeps what a backup has of its own", () => {
  test("I4.9 a manager change leaves a backup's own server of that name as it is, names it in kept and saves nothing of it; the stack's Save replaces it, saving it first, and Restore gives it back", async () => {
    const first = account("o1");
    const backup = account("o2");
    const stack = await newStack("design B", [first, backup]);
    const [OWN, STACK, EXTRA] = [http("own.notes.example.invalid"), http("stack.notes.example.invalid"), http("extra.example.invalid")];
    // Once the stack is there, the backup's user adds a server of their own, under the name the stack's will have.
    handEdit(backup, (doc) => void (doc.mcpServers = { notes: OWN }));
    const saved = async (): Promise<string[]> => Object.keys(await readKeyBackups(backup.id, ".claude.json"));

    // Asked on the backup's window, written on the first account. The copy brings `extra`, which the backup has nothing of.
    const added = await ask<ServerAddResponse>(backup, "POST", "servers", { scope: "user", json: JSON.stringify({ mcpServers: { notes: STACK, extra: EXTRA } }) });
    expect(added.added).toEqual(["notes", "extra"]);
    expect(readStubCommands(backup.home).filter((c) => c.argv[1] === "add-json")).toEqual([]);
    expect(first.claudeJson().mcpServers).toEqual({ notes: STACK, extra: EXTRA });
    expect(backup.claudeJson().mcpServers).toEqual({ notes: OWN, extra: EXTRA });
    expect({ mirrored: added.mirrored, kept: added.kept }).toEqual({
      mirrored: false,
      kept: [{ harnessId: backup.id, label: `Account ${backup.id}`, kind: "setting", text: "MCP server notes" }],
    });
    // Never saved as the backup's original, so nothing of the stack's can come back later as its own.
    expect(await saved()).not.toContain("mcpServers.notes");

    // The stack's Save, as the editor makes it: the dry run, which shows that the backup's own entry is replaced, then the save.
    const preview = await app<MirrorPreview>("POST", "/harness-stacks/mirror-preview", { kind: "claude-code", members: [first.id, backup.id], mirrorMode: "safe", stackId: stack.id });
    expect(preview.overwrites).toBe(true);
    expect(preview.plans.find((p) => p.harnessId === backup.id)?.backups).toContain(".claude.json:mcpServers.notes");
    const { stack: shown } = await app<{ stack: HarnessStack }>("GET", `/harness-stacks/${stack.id}`);
    await app("PATCH", `/harness-stacks/${stack.id}`, { mirrorMode: "safe", expectedUpdatedAt: shown.updatedAt });
    expect(backup.claudeJson().mcpServers?.notes).toEqual(STACK);
    expect(await saved()).toContain("mcpServers.notes");

    // Restore gives the backup its own back.
    const restored = await app<MirrorRestoreResult>("POST", `/harnesses/${backup.id}/mirror-restore`);
    expect(restored.restored).toContain(".claude.json:mcpServers.notes");
    expect(backup.claudeJson().mcpServers?.notes).toEqual(OWN);
  });

  const NOTES = { notes: http("notes.example.invalid") };

  test("I4.10 a server the backup switched on itself stays on when the first account switches it off: no opposite switch and no empty list is written there, and the answer names the backup's own switch", async () => {
    const [first, own, plain] = [account("o3", NOTES), account("o4", NOTES), account("o5", NOTES)];
    const repo = repository("own-switch");
    const onFirst = await idleSession(first.id, repo);
    await newStack("own switch", [first, own, plain]);
    switchOnByHand(own, repo, "notes");
    const ownEntry = own.claudeJson().projects?.[repo];
    expect(ownEntry?.enabledMcpServers).toEqual(["notes"]);
    await untilStatus(onFirst, "notes", "connected", "the account has it");

    const off = await ask<ExtChangeResult>(onFirst, "POST", "servers/notes/toggle", { enabled: false });
    expect(await onFirst.status("notes")).toBe("disabled");
    // The switch is the stack's: the first account has it, and so has the backup with no switch of its own.
    expect([first, plain].map((a) => a.claudeJson().projects?.[repo]?.disabledMcpServers)).toEqual([["notes"], ["notes"]]);
    // The other backup's entry is as its user left it: no opposite switch beside its own, and no empty list of the other kind.
    expect(own.claudeJson().projects?.[repo]).toEqual(ownEntry);
    expect({ mirrored: off.mirrored, kept: off.kept }).toEqual({
      mirrored: false,
      kept: [{ harnessId: own.id, label: `Account ${own.id}`, kind: "setting", text: `MCP server notes switched on in ${repo}` }],
    });
  });

  test("I4.11 the running session of a backup that kept its own switch is not switched off, while one of a backup that got the switch is", async () => {
    const [first, own, plain] = [account("o6", NOTES), account("o7", NOTES), account("o8", NOTES)];
    const repo = repository("own-switch-live");
    const [onFirst, onOwn, onPlain] = await Promise.all([idleSession(first.id, repo), idleSession(own.id, repo), idleSession(plain.id, repo)]);
    await newStack("own switch, live", [first, own, plain]);
    switchOnByHand(own, repo, "notes");
    const ownEntry = own.claudeJson().projects?.[repo];
    for (const s of [onFirst, onOwn, onPlain]) await untilStatus(s, "notes", "connected", "every account has it");

    expect(await ask<ExtChangeResult>(onFirst, "POST", "servers/notes/toggle", { enabled: false })).toMatchObject({ mirrored: false });
    await untilStatus(onPlain, "notes", "disabled", "the switch reaches the session of a backup that got it");
    expect([first, plain].map((a) => a.requests("mcp_toggle"))).toEqual([1, 1]);
    // Not told to switch it off: the session keeps it on, and the account's file, where Claude stores a session's switch, keeps
    // only the backup's own switch.
    await passDone(onOwn);
    expect([own.requests("mcp_toggle"), await onOwn.status("notes"), own.claudeJson().projects?.[repo]]).toEqual([0, "connected", ownEntry]);
  });
});

describe.skipIf(WINDOWS_SKIP)("notices", () => {
  test("I4.8 a server that worked and now fails is attention, one that never did is quiet; each change is told once", async () => {
    const acct = account("n1", { notes: http("notes.example.invalid"), never: http("failed.never.example.invalid") });
    const s = await idleSession(acct.id, repository("notices"));
    const toldOf = (): number => events.filter((e) => e.taskId === s.id).length;
    /** What reads the status and compares, as an open manager and the end of a turn do, until every comparison is over: an overview
     *  asked for after a comparison began ends after it, and two in a row cover one that was asked to run again. */
    async function settled(): Promise<number> {
      for (let before = -1, rounds = 0; before !== toldOf(); rounds++) {
        if (rounds === 10) throw new Error(`the app is told again and again although nothing changes: ${toldOf()} events`);
        before = toldOf();
        await ask<ServersResponse>(s, "GET", "servers");
        await ext.notices.refresh(s.id);
        for (let i = 0; i < 3; i++) await overview(s);
      }
      return toldOf();
    }
    const calm = { attention: [], quiet: 1 };
    await until(async () => (await overview(s)).quiet === 1, WAIT_MS, "the server that never connected to count as quiet");
    const start = await settled();
    expect(await overview(s)).toMatchObject(calm);

    for (const [round, status, shown] of [[1, "failed", "failed"], [2, "needs-auth", "needs-auth"]] as const) {
      acct.setServers({ notes: { status } });
      expect(await ask<{ status: string | null }>(s, "POST", "servers/notes/reconnect")).toMatchObject({ status: shown });
      await until(async () => toldOf() > start + 2 * (round - 1), WAIT_MS, "the app to be told of the failure");
      expect(await overview(s)).toMatchObject({ attention: [{ name: "notes", status: shown }], quiet: 1 });
      expect(await settled()).toBe(start + 2 * round - 1);

      acct.setServers({});
      expect(await ask<{ status: string | null }>(s, "POST", "servers/notes/reconnect")).toMatchObject({ status: "connected" });
      await until(async () => toldOf() > start + 2 * round - 1, WAIT_MS, "the app to be told that it works again");
      expect(await overview(s)).toMatchObject(calm);
      expect(await settled()).toBe(start + 2 * round);
    }
    // It never was in the notice: the same failure, on a server nobody has seen work.
    expect((await ask<ServersResponse>(s, "GET", "servers")).servers.find((x) => x.name === "never")?.status).toBe("failed");
  });
});
