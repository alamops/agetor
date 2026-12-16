// Test-only helpers for the kill tests of T80b (`kill-acp.it.test.ts`, `kill-opencode-server.it.test.ts`; imported only from
// *.test.ts, so the core-spawn allowlist skips it by its `-test-util.ts` name). The approach is that of `kill.it.test.ts`:
// a REAL second core process (`bun src/bun/headless.ts`) on a temp data folder is killed with SIGKILL while a real detached
// host runs a stub, then a new core boots on the same folder, port and token.
//
// `setupKill2` pins HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and AGETOR_DATA_DIR to temp folders FIRST (the caller awaits it at the
// top level of its file, before any import of db or orchestrator), and gives back the whole toolbox: core processes, API calls,
// read-only reads of the database file, host facts read from the data folder, the notifier's log, and the comparable
// "snapshot" of a task that the tests use to say "equal to an uninterrupted run".

import { afterEach, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

export interface Kill2Options {
  /** A short prefix for the temp root (unix socket paths have a length limit). */
  prefix: string;
  /** One static port per bun test file (CLAUDE.md). */
  port: number;
}

export interface Core {
  proc: ReturnType<typeof Bun.spawn>;
  pid: number;
}

export interface RunRow {
  id: string;
  status: string;
  hostId?: string | null;
  origin?: string | null;
  exitCode?: number | null;
}

export interface Pending {
  kind: string;
  id: string;
  taskId: string;
  runId?: string;
  questions?: Array<{ question: string; options: Array<{ label: string }> }>;
}

export interface MessageRow {
  id: string;
  state: string;
  source: string;
  raw: string;
  attempts: number;
  delivered_run_id: string | null;
}

export interface EventRowRaw {
  id: number;
  run_id: string;
  stream: string;
  data: string;
  line_uuid: string | null;
  subagent_id: string | null;
}

export const REPO = path.resolve(import.meta.dir, "..", "..", "..");

const HOST_CLOCKS = {
  AGETOR_HOST_STATE_CHECK_MS: "600000",
  AGETOR_HOST_TERM_WAIT_MS: "500",
  AGETOR_HOST_PIPE_DRAIN_MS: "500",
  AGETOR_HOST_EXIT_FLUSH_MS: "500",
};

export async function setupKill2(o: Kill2Options) {
  const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), o.prefix)));
  // Named for this run: a real core derives the socket its legacy follower reads from the data folder's name (S40), and a name nobody else uses is a private one.
  const DATA = path.join(ROOT, `${path.basename(ROOT)}-data`);
  const HOME_DIR = path.join(ROOT, "home");
  const CLAUDE_CONFIG = path.join(ROOT, "claude-config");
  const CODEX_HOME_DIR = path.join(ROOT, "codex-home");
  const NOTIFIER_LOG = path.join(ROOT, "notifier.log");
  const TOOLS = path.join(ROOT, "tools");
  for (const d of [DATA, HOME_DIR, CLAUDE_CONFIG, CODEX_HOME_DIR, TOOLS]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(CLAUDE_CONFIG, ".claude.json"), "{}");
  writeFileSync(NOTIFIER_LOG, "");
  const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
  process.env.AGETOR_DATA_DIR = DATA;
  process.env.HOME = HOME_DIR;
  process.env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG;
  process.env.CODEX_HOME = CODEX_HOME_DIR;

  const { pidAlive, readRecords, waitUntil } = await import("./host-test-util.ts");
  const { readHostState } = await import("./registry.ts");
  const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");

  const PORT = o.port;
  const BASE = `http://127.0.0.1:${PORT}`;
  const TOKEN = `kill2-${crypto.randomUUID()}`;
  const NOTIFIER = path.join(REPO, "e2e", "notification-stub.ts");
  const cores: Core[] = [];

  // -- the core as a child process ---------------------------------------------------------------------------------

  /** Variables every core of this file gets; a test adds its own through `coreExtra` (the same ones for every core it starts). */
  const coreExtra: Record<string, string> = {};

  function coreEnv(extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    delete env.NODE_ENV; // a real core is not a test process: the database worker is a real thread
    return {
      ...env,
      AGETOR_DATA_DIR: DATA,
      HOME: HOME_DIR,
      CLAUDE_CONFIG_DIR: CLAUDE_CONFIG,
      CODEX_HOME: CODEX_HOME_DIR,
      AGETOR_API_PORT: String(PORT),
      AGETOR_API_TOKEN: TOKEN,
      AGETOR_DAEMON_IDLE_MS: "0",
      AGETOR_E2E_HARNESS_SEAMS: "1",
      AGETOR_HARNESS_AUTO_ENABLE: "0",
      AGETOR_HEADLESS_NOTIFICATIONS: "1",
      AGETOR_NOTIFIER_BIN: NOTIFIER,
      AGETOR_E2E_NOTIFIER_LOG: NOTIFIER_LOG,
      ...HOST_CLOCKS,
      ...coreExtra,
      ...extra,
    };
  }

  function tailOf(file: string): string {
    try {
      return readFileSync(file, "utf8").slice(-1500);
    } catch {
      return `<no ${file}>`;
    }
  }

  async function healthy(): Promise<boolean> {
    try {
      return (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(500) })).ok;
    } catch {
      return false;
    }
  }

  /** Starts a core and waits until boot is over (`GET /tasks` waits for the boot gate, so a 200 means reconcile ran). */
  async function startCore(extra: Record<string, string> = {}): Promise<Core> {
    if (await healthy()) throw new Error(`something already answers on port ${PORT}`);
    const proc = Bun.spawn(["bun", "src/bun/headless.ts"], { cwd: REPO, env: coreEnv(extra), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const core: Core = { proc, pid: proc.pid };
    cores.push(core);
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`the core exited early (code ${proc.exitCode}, signal ${proc.signalCode}); ${tailOf(path.join(DATA, "daemon.log"))}`);
      if (await healthy()) break;
      if (Date.now() > deadline) throw new Error(`the core never became healthy; ${tailOf(path.join(DATA, "daemon.log"))}`);
      await Bun.sleep(100);
    }
    const res = await fetch(`${BASE}/tasks`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(90_000) });
    if (!res.ok) throw new Error(`GET /tasks after boot answered ${res.status}`);
    return core;
  }

  /** The real thing: SIGKILL, no handler runs, nothing is flushed or settled. Resolves once the process is gone. */
  async function killCore(core: Core): Promise<void> {
    core.proc.kill("SIGKILL");
    await core.proc.exited;
    expect(core.proc.signalCode).toBe("SIGKILL");
    expect(pidAlive(core.pid)).toBe(false);
    await waitUntil(() => !pidAlive(core.pid), 5_000, "the killed core to be gone");
    for (let i = 0; i < 100 && (await healthy()); i++) await Bun.sleep(50);
  }

  /** A quit that keeps the tasks (`POST /daemon/shutdown`, mode stop, no stopTasks). Resolves when the process has exited. */
  async function quitCore(core: Core): Promise<void> {
    if (core.proc.exitCode !== null || core.proc.signalCode !== null) return;
    try {
      await fetch(`${BASE}/daemon/shutdown`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(5_000) });
    } catch {
      /* it may already be going */
    }
    const gone = await Promise.race([core.proc.exited.then(() => true), Bun.sleep(15_000).then(() => false)]);
    if (!gone) core.proc.kill("SIGKILL");
    await core.proc.exited;
  }

  async function cleanupCores(): Promise<void> {
    for (const c of cores.splice(0)) await quitCore(c).catch(() => undefined);
  }

  // -- the API -----------------------------------------------------------------------------------------------------

  async function api<T = unknown>(method: string, route: string, body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${BASE}${route}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
  }

  const runsOf = async (id: string): Promise<RunRow[]> => (await api<RunRow[]>("GET", `/tasks/${id}/runs`)).json;
  const columnOf = async (id: string): Promise<string> => (await api<{ column: string }>("GET", `/tasks/${id}`)).json.column;
  const pendingOf = async (id: string): Promise<Pending[]> => (await api<Pending[]>("GET", `/tasks/${id}/interactions/pending`)).json;

  async function until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
    const end = Date.now() + ms;
    for (;;) {
      if (await check()) return;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }

  /** Review (or Ready/Blocked: `columns`), with nothing still running. */
  async function untilSettled(id: string, ms = 60_000, columns: string[] = ["review"]): Promise<void> {
    await until(async () => columns.includes(await columnOf(id)) && !(await runsOf(id)).some((r) => r.status === "running"), ms, `${id} settled in ${columns.join("/")}`).catch(
      async (e) => {
        throw new Error(`${(e as Error).message} (column ${await columnOf(id)}, runs ${JSON.stringify(await runsOf(id))})`);
      },
    );
  }

  async function enableHarness(id: string): Promise<void> {
    const res = await api("PATCH", `/harnesses/${id}`, { enabled: true });
    expect(res.status).toBe(200);
  }

  async function createTask(agent: string, title: string, prompt: string, mode?: string): Promise<string> {
    const workdir = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
    const res = await api<{ id: string }>("POST", "/tasks", { title, prompt, agent, workdir, isolation: "none", ...(mode !== undefined ? { mode } : {}) });
    expect(res.status).toBe(200);
    return res.json.id;
  }

  async function startTask(id: string): Promise<void> {
    const res = await api("POST", `/tasks/${id}/start`);
    expect(res.status).toBe(200);
  }

  // -- the database file, read-only ----------------------------------------------------------------------------------

  function withDb<T>(fn: (db: Database) => T): T {
    const db = new Database(path.join(DATA, "agetor.sqlite"), { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 10000");
      return fn(db);
    } finally {
      db.close();
    }
  }

  function messagesOf(taskId: string): MessageRow[] {
    return withDb((db) =>
      db
        .query<MessageRow, [string]>("SELECT id, state, source, raw, attempts, delivered_run_id FROM queued_inputs WHERE task_id = ? ORDER BY pos, created_at, id")
        .all(taskId),
    );
  }

  /** Every saved row of every run of the task, oldest first, the way the transcript is built. */
  function eventsRawOf(taskId: string): EventRowRaw[] {
    return withDb((db) =>
      db
        .query<EventRowRaw, [string]>(
          "SELECT e.id, e.run_id, e.stream, e.data, e.line_uuid, e.subagent_id FROM run_events e JOIN runs r ON r.id = e.run_id WHERE r.task_id = ? ORDER BY e.id",
        )
        .all(taskId),
    );
  }

  interface RunDbRow {
    id: string;
    status: string;
    exit_code: number | null;
    host_id: string | null;
    origin: string | null;
    cursor_session_id: string | null;
    fx_session_id: string | null;
    antigravity_session_id: string | null;
    opencode_session_id: string | null;
    started_at: number;
  }

  function runRowsOf(taskId: string): RunDbRow[] {
    return withDb((db) =>
      db
        .query<RunDbRow, [string]>(
          "SELECT id, status, exit_code, host_id, origin, cursor_session_id, fx_session_id, antigravity_session_id, opencode_session_id, started_at FROM runs WHERE task_id = ? ORDER BY started_at, id",
        )
        .all(taskId),
    );
  }

  /**
   * What "the same as an uninterrupted run" compares: the saved rows of the task's runs with each run id replaced by its
   * order (R1, R2...), in the order they were saved, each as stream, data, dedup key and subagent; the runs (status, exit,
   * origin; whether a session id was saved); the messages (source, raw text, state, attempts, whether a run confirmed it).
   * `dropStatus` removes status lines that only a killed core writes (the reconnect breadcrumb) and returns them.
   */
  function snapshotOf(taskId: string, dropStatus: (data: string) => boolean = () => false) {
    const runs = runRowsOf(taskId);
    const label = (id: string | null): string | null => {
      if (id === null) return null;
      const i = runs.findIndex((r) => r.id === id);
      return i < 0 ? "R?" : `R${i + 1}`;
    };
    const events = eventsRawOf(taskId);
    // A message's id is random per run of a test: it is named by its place in the queue (M1, M2...).
    const msgs = messagesOf(taskId);
    const norm = (text: string, runId: string): string => {
      let out = text.split(runId).join(label(runId) ?? "R?");
      msgs.forEach((m, i) => {
        out = out.split(m.id).join(`M${i + 1}`);
      });
      return out;
    };
    const dropped: string[] = [];
    const rows = events
      .filter((e) => {
        if (e.stream === "status" && dropStatus(e.data)) {
          dropped.push(e.data);
          return false;
        }
        return true;
      })
      .map((e) => ({
        run: label(e.run_id),
        stream: e.stream,
        data: norm(e.data, e.run_id),
        key: e.line_uuid === null ? null : norm(e.line_uuid, e.run_id),
        sub: e.subagent_id,
      }));
    return {
      dropped,
      view: {
        runs: runs.map((r) => ({
          status: r.status,
          exit: r.exit_code,
          origin: r.origin,
          hasHost: r.host_id !== null,
          hasSession: [r.cursor_session_id, r.fx_session_id, r.antigravity_session_id, r.opencode_session_id].some((s) => s !== null && s !== ""),
        })),
        messages: messagesOf(taskId).map((m) => ({ source: m.source, raw: m.raw, state: m.state, attempts: m.attempts, confirmed: label(m.delivered_run_id) })),
        events: rows,
      },
    };
  }

  // -- the notifier ----------------------------------------------------------------------------------------------------

  function notifierPosts(taskId: string): Array<{ kind?: string }> {
    return readFileSync(NOTIFIER_LOG, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { op: string; id?: string; kind?: string })
      .filter((e) => e.op === "post" && e.id === `agetor.task.${taskId}`);
  }

  /** The notifier's posts for a task once they have gone quiet: waits for the first, then a pause without another. */
  async function settledPosts(taskId: string): Promise<Array<{ kind?: string }>> {
    await until(() => notifierPosts(taskId).length > 0, 15_000, `a notification for ${taskId}`).catch(() => undefined);
    await Bun.sleep(1_500);
    return notifierPosts(taskId);
  }

  // -- hosts, read from the data folder ------------------------------------------------------------------------------

  interface HostFacts {
    id: string;
    hostPid: number;
    agentPid: number | null;
  }

  function hostsOfTask(taskId: string): HostFacts[] {
    const dir = path.join(DATA, "hosts");
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const out: HostFacts[] = [];
    for (const n of names.filter((f) => /^[0-9a-f]{12}\.json$/.test(f))) {
      const id = n.slice(0, 12);
      const st = readHostState(DATA, id);
      if (st.kind === "ok" && st.state.taskId === taskId) out.push({ id, hostPid: st.state.host.pid, agentPid: st.state.agent?.pid ?? null });
    }
    return out;
  }

  async function untilHost(taskId: string): Promise<{ id: string; hostPid: number; agentPid: number }> {
    let found: HostFacts | null = null;
    await until(() => {
      found = hostsOfTask(taskId)[0] ?? null;
      return found !== null && found.agentPid !== null;
    }, 45_000, `the host of ${taskId} with its agent`);
    return found as unknown as { id: string; hostPid: number; agentPid: number };
  }

  function expectRunningWithoutCore(host: { hostPid: number; agentPid: number }): void {
    expect(pidAlive(host.hostPid)).toBe(true);
    expect(pidAlive(host.agentPid)).toBe(true);
  }

  async function removeTask(taskId: string, hosts: Array<{ hostPid: number; agentPid: number | null }>): Promise<void> {
    const res = await api("DELETE", `/tasks/${taskId}`);
    expect([200, 204]).toContain(res.status);
    await until(() => hosts.every((h) => !pidAlive(h.hostPid) && (h.agentPid === null || !pidAlive(h.agentPid))), 30_000, "the deleted task's hosts and agents to end");
  }

  // -- the database write lock (K5) ----------------------------------------------------------------------------------

  /**
   * Holds the database's write lock from this process (BEGIN IMMEDIATE on a second connection). A core's worker that wants to
   * write waits on it. The test uses it to keep a message in `sending` after the host's log already shows it was sent, which is
   * exactly the window between a send and its acknowledgement. Returns the release function (idempotent).
   */
  function holdWriteLock(): () => void {
    const db = new Database(path.join(DATA, "agetor.sqlite"));
    db.run("PRAGMA busy_timeout = 20000");
    db.run("BEGIN IMMEDIATE");
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      try {
        db.run("ROLLBACK");
      } finally {
        db.close();
      }
    };
  }

  // -- stubs -----------------------------------------------------------------------------------------------------------

  /** A tool shim in the tools folder. */
  function writeTool(name: string, body: string): string {
    const file = path.join(TOOLS, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
    return file;
  }

  /** Every line of a capture file, parsed; a missing file is an empty capture. */
  function readJsonl(file: string): any[] {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
  }

  function hostRecords(hostId: string) {
    return readRecords(DATA, hostId);
  }

  /** Hosts of this data folder that serve no task (an OpenCode server host): they outlive a core on purpose, so a case ends them itself. */
  function hostsOfServers(): Array<{ id: string; hostPid: number; agentPid: number | null }> {
    let names: string[];
    try {
      names = readdirSync(path.join(DATA, "hosts"));
    } catch {
      return [];
    }
    const out: Array<{ id: string; hostPid: number; agentPid: number | null }> = [];
    for (const n of names.filter((f) => /^[0-9a-f]{12}\.json$/.test(f))) {
      const st = readHostState(DATA, n.slice(0, 12));
      if (st.kind === "ok" && st.state.mode === "server") out.push({ id: n.slice(0, 12), hostPid: st.state.host.pid, agentPid: st.state.agent?.pid ?? null });
    }
    return out;
  }

  /**
   * Ends every server host of the folder: each is stopped through the registry (which checks pid, start time and command line
   * before it signals anything), and the call returns when the host and its server are gone. A quitting core only RELEASES a
   * server (it removes the host's state file and the host ends itself at its next state check), so `known` lets a caller name
   * the hosts it saw before the quit.
   */
  async function stopServerHosts(known: Array<{ id: string; hostPid: number; agentPid: number | null }> = []): Promise<void> {
    const { stopHost } = await import("./registry.ts");
    const all = [...known];
    for (const h of hostsOfServers()) if (!all.some((x) => x.id === h.id)) all.push(h);
    for (const h of hostsOfServers()) await stopHost(DATA, h.id, { force: true }).catch(() => undefined);
    await until(() => all.every((h) => !pidAlive(h.hostPid) && (h.agentPid === null || !pidAlive(h.agentPid))), 60_000, "the server hosts to be gone");
  }

  function afterEachCase(opts: { leakGraceMs?: number } = {}): void {
    afterEach(async () => {
      const servers = hostsOfServers();
      await cleanupCores();
      await stopServerHosts(servers);
      assertNoLeakedHosts(ROOT, { graceMs: opts.leakGraceMs ?? 2_000 });
    }, 120_000);
  }

  async function afterAllCase(): Promise<void> {
    const servers = hostsOfServers();
    await cleanupCores();
    await stopServerHosts(servers).catch(() => undefined);
    let leak: unknown = null;
    try {
      assertNoLeakedHosts(ROOT);
    } catch (e) {
      leak = e;
    }
    restoreEnv();
    if (process.env.AGETOR_TEST_RETAIN_TMPDIR !== "1") rmTestRoot(ROOT, DATA);
    if (leak) throw leak;
  }

  return {
    ROOT, DATA, PORT, BASE, TOKEN, TOOLS,
    coreExtra, startCore, killCore, quitCore, healthy,
    api, runsOf, columnOf, pendingOf, until, untilSettled, enableHarness, createTask, startTask,
    messagesOf, eventsRawOf, runRowsOf, snapshotOf, notifierPosts, settledPosts,
    hostsOfTask, hostsOfServers, stopServerHosts, untilHost, expectRunningWithoutCore, removeTask, holdWriteLock,
    writeTool, readJsonl, hostRecords, afterEachCase, afterAllCase,
    pidAlive, readRecords, waitUntil,
  };
}

export type Kill2 = Awaited<ReturnType<typeof setupKill2>>;
