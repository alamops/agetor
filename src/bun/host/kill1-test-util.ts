// Test-only: the harness of kill1-*.it.test.ts (T80a). docs/plans/agent-host-claude-sdk.md section 5, ledger K1 to K11.
//
// What kill.it.test.ts does for one Claude task, this does for a whole file's cases: a REAL core (`bun src/bun/headless.ts`
// as a child process) on a temp data folder, a real detached host and a stub agent behind it, a core that gets SIGKILL,
// and a second core that boots on the same folder, port and token. It also reads the facts a case compares (runs,
// events with their ids, messages) straight from the data folder's database, read-only, so a live core is not disturbed.
//
// The caller owns the pins: `createKill1Harness` pins HOME, CLAUDE_CONFIG_DIR, CODEX_HOME and AGETOR_DATA_DIR to
// folders of its own temp root (call it at the top level of the test file, before anything imports db.ts) and
// `restoreEnv()` puts the old values back in afterAll. Nothing here signals a process the test did not start: cores
// are the harness's own children; a host or an agent is signalled only after its identity (pid and command line) was
// checked against the host's own state file in this harness's data folder.

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect } from "bun:test";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

export const KILL1_REPO = path.resolve(import.meta.dir, "..", "..", "..");
const GATE_SCRIPT = path.join(import.meta.dir, "kill1-oneshot-gate-test-util.ts");

export interface Kill1Core {
  proc: ReturnType<typeof Bun.spawn>;
  pid: number;
}
export interface Kill1Run {
  id: string;
  status: string;
  exitCode: number | null;
  hostId: string | null;
}
export interface Kill1Event {
  stream: string;
  data: string;
  lineUuid: string | null;
}
export interface Kill1Message {
  id: string;
  state: string;
  source: string;
  raw: string;
  attempts: number;
  deliveredRunId: string | null;
}
export interface Kill1TaskOptions {
  title: string;
  prompt: string;
  agent: string;
  mode?: string;
  model?: string;
  effort?: string;
}

export interface Kill1Options {
  /** A short prefix for the temp root (the unix socket path must stay short). */
  prefix: string;
  /** One static port per test file (CLAUDE.md). */
  port: number;
}

export type Kill1Harness = Awaited<ReturnType<typeof createKill1Harness>>;

export async function createKill1Harness(o: Kill1Options) {
  const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), o.prefix)));
  // Named for this run: a real core derives the socket its legacy follower reads from the data folder's name (S40), and a name nobody else uses is a private one.
  const DATA = path.join(ROOT, `${path.basename(ROOT)}-data`);
  const HOME_DIR = path.join(ROOT, "home");
  const CLAUDE_CONFIG = path.join(ROOT, "claude-config");
  const CODEX_HOME_DIR = path.join(ROOT, "codex-home");
  const COPILOT_HOME_DIR = path.join(ROOT, "copilot-home");
  const BIN_DIR = path.join(ROOT, "bin");
  const GATE_DIR = path.join(ROOT, "gates");
  const STUB_STATE = path.join(ROOT, "stub-state");
  const ONESHOT_LOG = path.join(ROOT, "oneshot.log");
  const CLAUDE_LOG = path.join(ROOT, "claude-stub.log");
  const NOTIFIER_LOG = path.join(ROOT, "notifier.log");
  for (const d of [DATA, HOME_DIR, CLAUDE_CONFIG, CODEX_HOME_DIR, COPILOT_HOME_DIR, BIN_DIR, GATE_DIR, STUB_STATE]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(CLAUDE_CONFIG, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
  writeFileSync(NOTIFIER_LOG, "");
  writeFileSync(ONESHOT_LOG, "");
  const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
  process.env.AGETOR_DATA_DIR = DATA;
  process.env.HOME = HOME_DIR;
  process.env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG;
  process.env.CODEX_HOME = CODEX_HOME_DIR;

  const { claudeStubPath, readStubLog, stubIn } = await import("../fixtures/claude/index.ts");
  const { oneshotStubPath } = await import("../fixtures/oneshot/index.ts");
  const { pidAlive, readRecords, waitUntil } = await import("./host-test-util.ts");
  const { readHostState } = await import("./registry.ts");
  const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");

  const BASE = `http://127.0.0.1:${o.port}`;
  const TOKEN = `kill1-${crypto.randomUUID()}`;
  const NOTIFIER = path.join(KILL1_REPO, "e2e", "notification-stub.ts");
  const HOST_CLOCKS = {
    AGETOR_HOST_STATE_CHECK_MS: "600000",
    AGETOR_HOST_TERM_WAIT_MS: "500",
    AGETOR_HOST_PIPE_DRAIN_MS: "500",
    AGETOR_HOST_EXIT_FLUSH_MS: "500",
  };

  // -- the one-shot CLIs: a shim per kind that runs the stub behind the gate, with the stub's own environment baked in. The shim does
  // not `exec`: the agent the host records is the shim's process, and its command line must stay the same for the whole run (a host's
  // leftovers are ended only while pid, start time and command line still match, plan section 3.5) ----

  type OneshotStubKind = "codex" | "gemini" | "copilot" | "opencode1";
  const shimPaths = {} as Record<OneshotStubKind, string>;
  const q = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
  for (const kind of ["codex", "gemini", "copilot", "opencode1"] as const) {
    const name = kind === "opencode1" ? "opencode" : kind;
    const file = path.join(BIN_DIR, name);
    writeFileSync(
      file,
      `#!/bin/sh\nONESHOT_STUB_LOG=${q(ONESHOT_LOG)} ONESHOT_STUB_STATE_DIR=${q(STUB_STATE)} ${q(process.execPath)} ${q(GATE_SCRIPT)} ${q(GATE_DIR)} ${q(oneshotStubPath(kind))} "$@"\n`,
    );
    chmodSync(file, 0o755);
    shimPaths[kind] = file;
  }

  // -- the core as a child process -----------------------------------------------------------------------------------

  const cores: Kill1Core[] = [];

  function coreEnv(extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    delete env.NODE_ENV; // a real core is not a test process: the database worker is a real thread, the seams come from the e2e switch
    return {
      ...env,
      AGETOR_DATA_DIR: DATA,
      HOME: HOME_DIR,
      CLAUDE_CONFIG_DIR: CLAUDE_CONFIG,
      CODEX_HOME: CODEX_HOME_DIR,
      COPILOT_HOME: COPILOT_HOME_DIR,
      AGETOR_API_PORT: String(o.port),
      AGETOR_API_TOKEN: TOKEN,
      AGETOR_DAEMON_IDLE_MS: "0", // never idle-exit while a test thinks
      AGETOR_E2E_HARNESS_SEAMS: "1", // lets the host take its short clocks from the environment
      AGETOR_CLAUDE_BIN: claudeStubPath(),
      AGETOR_CLAUDE_ARGS: "",
      AGETOR_CODEX_BIN: shimPaths.codex,
      AGETOR_GEMINI_BIN: shimPaths.gemini,
      AGETOR_COPILOT_BIN: shimPaths.copilot,
      AGETOR_OPENCODE_BIN: shimPaths.opencode1,
      // The kinds with no shim here: unpinned, the core's harness checks would run whatever is on PATH.
      AGETOR_CURSOR_BIN: "/nonexistent/agetor-test-cursor",
      AGETOR_FX_BIN: "/nonexistent/agetor-test-fx",
      AGETOR_ANTIGRAVITY_BIN: "/nonexistent/agetor-test-agy",
      AGETOR_HARNESS_AUTO_ENABLE: "0",
      AGETOR_HEADLESS_NOTIFICATIONS: "1",
      AGETOR_NOTIFIER_BIN: NOTIFIER,
      AGETOR_E2E_NOTIFIER_LOG: NOTIFIER_LOG,
      CLAUDE_STUB_LOG: CLAUDE_LOG,
      CLAUDE_STUB_STEP_MS: "60",
      ...HOST_CLOCKS,
      ...extra,
    };
  }

  async function healthy(): Promise<boolean> {
    try {
      return (await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(500) })).ok;
    } catch {
      return false;
    }
  }

  function tailOf(file: string): string {
    try {
      return readFileSync(file, "utf8").slice(-1500);
    } catch {
      return `<no ${file}>`;
    }
  }

  /** Starts a core and waits until boot is over (`GET /tasks` waits for the boot gate, so a 200 means reconcile ran). */
  async function startCore(extra: Record<string, string> = {}): Promise<Kill1Core> {
    if (await healthy()) throw new Error(`something already answers on port ${o.port}`);
    const proc = Bun.spawn(["bun", "src/bun/headless.ts"], { cwd: KILL1_REPO, env: coreEnv(extra), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const core: Kill1Core = { proc, pid: proc.pid };
    cores.push(core);
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`the core exited early (code ${proc.exitCode}, signal ${proc.signalCode}); ${tailOf(path.join(DATA, "daemon.log"))}`);
      if (await healthy()) break;
      if (Date.now() > deadline) throw new Error(`the core never became healthy; ${tailOf(path.join(DATA, "daemon.log"))}`);
      await Bun.sleep(100);
    }
    const res = await fetch(`${BASE}/tasks`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`GET /tasks after boot answered ${res.status}`);
    return core;
  }

  /** The real thing: SIGKILL, no handler runs, nothing is flushed or settled. Resolves once the process is gone. */
  async function killCore(core: Kill1Core): Promise<void> {
    core.proc.kill("SIGKILL");
    await core.proc.exited;
    expect(core.proc.signalCode).toBe("SIGKILL");
    expect(pidAlive(core.pid)).toBe(false);
    for (let i = 0; i < 100 && (await healthy()); i++) await Bun.sleep(50);
  }

  /** The core stops, the way `agetor daemon stop` / the app's quit with "keep" does: `POST /daemon/shutdown`, tasks kept. */
  async function quitCore(core: Kill1Core): Promise<void> {
    if (core.proc.exitCode !== null || core.proc.signalCode !== null) return;
    try {
      process.kill(core.pid, "SIGCONT"); // a case that failed while it had frozen this core
    } catch {
      /* gone */
    }
    try {
      await fetch(`${BASE}/daemon/shutdown`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(5_000) });
    } catch {
      /* it may already be going */
    }
    const gone = await Promise.race([core.proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
    if (!gone) core.proc.kill("SIGKILL");
    await core.proc.exited;
  }

  /** Called from afterEach: the cores go (a failed case leaves one on the port), then no host or agent of this root may remain. */
  async function afterCase(): Promise<void> {
    for (const c of cores.splice(0)) await quitCore(c).catch(() => undefined);
    assertNoLeakedHosts(ROOT);
  }

  async function afterFile(): Promise<void> {
    for (const c of cores.splice(0)) await quitCore(c).catch(() => undefined);
    let leak: unknown = null;
    try {
      assertNoLeakedHosts(ROOT);
    } catch (e) {
      leak = e;
    }
    restoreEnv();
    // One db.ts singleton serves a whole `bun test` run: when its sqlite (or the pinned data dir) is this file's, the data dir stays.
    if (process.env.AGETOR_TEST_RETAIN_TMPDIR !== "1") rmTestRoot(ROOT, DATA);
    if (leak) throw leak;
  }

  // -- the API ---------------------------------------------------------------------------------------------------------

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

  function readDb<T>(fn: (db: Database) => T): T {
    const db = new Database(path.join(DATA, "agetor.sqlite"), { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 10000");
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** The harness kinds a case uses are switched on over the API (auto-enable is off for a core that is a test's). */
  async function enableHarnesses(kinds: string[]): Promise<void> {
    for (const kind of kinds) {
      const res = await api("PATCH", `/harnesses/${kind}`, { enabled: true });
      expect(res.status).toBe(200);
    }
  }

  async function createTask(opts: Kill1TaskOptions): Promise<string> {
    const workdir = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
    // A folder Claude was never trusted in asks first (a card, plan section 7.3): these tests are about the host, so the folder is a trusted one.
    const db = new Database(path.join(DATA, "agetor.sqlite"));
    try {
      db.run("PRAGMA busy_timeout = 10000");
      db.query("INSERT OR IGNORE INTO trusted_repositories (path, source, created_at) VALUES (?, 'test', ?)").run(workdir, Date.now());
    } finally {
      db.close();
    }
    const res = await api<{ id: string }>("POST", "/tasks", {
      title: opts.title,
      prompt: opts.prompt,
      agent: opts.agent,
      workdir,
      isolation: "none",
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    });
    expect(res.status).toBe(200);
    return res.json.id;
  }

  async function startTask(id: string): Promise<void> {
    const res = await api("POST", `/tasks/${id}/start`);
    expect(res.status).toBe(200);
  }

  const columnOf = async (id: string): Promise<string> => (await api<{ column: string }>("GET", `/tasks/${id}`)).json.column;

  /** The task's runs, oldest first, with the host id each names. */
  function runsOf(taskId: string): Kill1Run[] {
    return readDb((db) =>
      db
        .query<{ id: string; status: string; exit_code: number | null; host_id: string | null }, [string]>(
          "SELECT id, status, exit_code, host_id FROM runs WHERE task_id = ? ORDER BY started_at, rowid",
        )
        .all(taskId)
        .map((r) => ({ id: r.id, status: r.status, exitCode: r.exit_code, hostId: r.host_id })),
    );
  }

  /** A run's saved events in order, with their stable ids. */
  function eventsOfRun(runId: string): Kill1Event[] {
    return readDb((db) =>
      db
        .query<{ stream: string; data: string; line_uuid: string | null }, [string]>("SELECT stream, data, line_uuid FROM run_events WHERE run_id = ? ORDER BY id")
        .all(runId)
        .map((e) => ({ stream: e.stream, data: e.data, lineUuid: e.line_uuid })),
    );
  }

  /** The conversation id a run row holds for a kind (`<kind>_session_id`), or null while none was saved. */
  function sessionIdOf(kind: "claude" | "codex" | "gemini" | "copilot" | "opencode", runId: string): string | null {
    return readDb((db) => (db.query<Record<string, string | null>, [string]>(`SELECT ${kind}_session_id AS sid FROM runs WHERE id = ?`).get(runId)?.sid ?? null));
  }

  function eventsOfTask(taskId: string): Kill1Event[] {
    return runsOf(taskId).flatMap((r) => eventsOfRun(r.id));
  }

  function messagesOf(taskId: string): Kill1Message[] {
    return readDb((db) =>
      db
        .query<{ id: string; state: string; source: string; raw: string; attempts: number; delivered_run_id: string | null }, [string]>(
          "SELECT id, state, source, raw, attempts, delivered_run_id FROM queued_inputs WHERE task_id = ? ORDER BY pos, created_at, id",
        )
        .all(taskId)
        .map((m) => ({ id: m.id, state: m.state, source: m.source, raw: m.raw, attempts: m.attempts, deliveredRunId: m.delivered_run_id })),
    );
  }

  /** The prompts still waiting in the user's tray for a task (what a core hands back instead of sending). */
  function trayOf(taskId: string): string {
    return readDb((db) => db.query<{ backlog: string | null }, [string]>("SELECT backlog FROM tasks WHERE id = ?").get(taskId)?.backlog ?? "");
  }

  async function until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
    const end = Date.now() + ms;
    for (;;) {
      if (await check()) return;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(25);
    }
  }

  /** Review (or Ready), with nothing still running: the run reached a terminal state in the database. */
  async function untilRunsSettled(id: string, ms = 60_000): Promise<void> {
    await until(() => runsOf(id).length > 0 && !runsOf(id).some((r) => r.status === "running"), ms, `${id} settled`).catch((e) => {
      throw new Error(`${(e as Error).message} (runs ${JSON.stringify(runsOf(id))})`);
    });
  }

  async function untilReview(id: string, ms = 60_000): Promise<void> {
    await untilRunsSettled(id, ms);
    await until(async () => (await columnOf(id)) === "review", ms, `${id} in review`);
  }

  // -- facts read from the host's files ----------------------------------------------------------------------------------

  function hostRecords(hostId: string) {
    return readRecords(DATA, hostId);
  }

  /** The agent's identity from the host's own `launched` record (it survives the host). */
  function agentOf(hostId: string): { pid: number; start: string; cmd: string } | null {
    const rec = hostRecords(hostId).find((r) => r.k === "launched");
    return rec && rec.k === "launched" ? rec.agent : null;
  }

  function hostStateOf(hostId: string): { hostPid: number; agentPid: number | null } | null {
    const st = readHostState(DATA, hostId);
    return st.kind === "ok" ? { hostPid: st.state.host.pid, agentPid: st.state.agent?.pid ?? null } : null;
  }

  /** The host that serves a run: the `hosts/<id>.json` naming it (the run row may not name its host yet when a core died). */
  function hostOfRun(runId: string): { id: string; hostPid: number; agentPid: number | null } | null {
    let names: string[];
    try {
      names = readdirSync(path.join(DATA, "hosts"));
    } catch {
      return null;
    }
    for (const n of names.filter((f) => /^[0-9a-f]{12}\.json$/.test(f))) {
      const id = n.slice(0, 12);
      const st = readHostState(DATA, id);
      if (st.kind === "ok" && st.state.runId === runId) return { id, hostPid: st.state.host.pid, agentPid: st.state.agent?.pid ?? null };
    }
    return null;
  }

  /** The host of a task's run (the first by default), waited for with its agent launched. */
  async function untilHostWithAgent(taskId: string, runIndex = 0): Promise<{ id: string; hostPid: number; agentPid: number }> {
    let found: { id: string; hostPid: number; agentPid: number } | null = null;
    await until(() => {
      const run = runsOf(taskId)[runIndex];
      if (!run) return false;
      const h = hostOfRun(run.id);
      if (!h || h.agentPid === null) return false;
      found = { id: h.id, hostPid: h.hostPid, agentPid: h.agentPid };
      return true;
    }, 40_000, `the host of ${taskId} with its agent`);
    return found as unknown as { id: string; hostPid: number; agentPid: number };
  }

  /** The host and its agent are untouched by the core's death. */
  function expectRunningWithoutCore(host: { hostPid: number; agentPid: number }): void {
    expect(pidAlive(host.hostPid)).toBe(true);
    expect(pidAlive(host.agentPid)).toBe(true);
  }

  /**
   * K10: the host dies by SIGKILL. The pid comes from this folder's own state file for the host id, and is signalled only when its command line
   * still names this data folder and this host id (a reused pid is never touched). Resolves once the host process is gone; the agent is NOT signalled.
   */
  async function killHost(hostId: string): Promise<number> {
    const st = hostStateOf(hostId);
    if (!st) throw new Error(`no state file for host ${hostId}`);
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(st.hostPid)], { encoding: "utf8" }).trim();
    expect(cmd).toContain(`--id ${hostId}`);
    expect(cmd).toContain(DATA);
    process.kill(st.hostPid, "SIGKILL");
    await waitUntil(() => !pidAlive(st.hostPid), 10_000, "the killed host to be gone");
    return st.hostPid;
  }

  // -- gates, stub logs, notifications ------------------------------------------------------------------------------------

  /** Open gate `name` (a prompt with `__kill1_gate_<name>__` holds its output until this file exists). */
  function openGate(name: string): void {
    writeFileSync(path.join(GATE_DIR, name), "open\n");
  }

  function oneshotInvocations(): Array<{ kind: string; argv: string[]; stdin: string | null }> {
    return readFileSync(ONESHOT_LOG, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { kind: string; argv: string[]; stdin: string | null });
  }

  /** How many times a one-shot stub was started with a prompt that contains `needle` (a `--version` probe records none). */
  function oneshotLaunchesOf(needle: string): number {
    return oneshotInvocations().filter((i) => `${i.stdin ?? ""}\u0000${i.argv.join(" ")}`.includes(needle)).length;
  }

  /** Agent launches the Claude stub saw (a stream session of the SDK; `auth status`, `--version` and the model probe are not). */
  function claudeAgentLaunches(): number {
    return readStubLog(CLAUDE_LOG).filter((e) => e.dir === "argv" && e.argv.includes("--input-format") && !e.argv.includes("-p")).length;
  }

  /** Every line the Claude stub logged (`argv` on a start, `exit` with its pid and reason on an end), each with its `t`. */
  function claudeStubLog(): Array<Record<string, any>> {
    return readStubLog(CLAUDE_LOG);
  }

  function claudeLaunchesOfSession(): number {
    return readStubLog(CLAUDE_LOG).filter((e) => e.dir === "argv" && e.argv.includes("--input-format") && e.argv.some((a: string) => a.startsWith("--session-id") || a === "--resume")).length;
  }

  /** How many times the Claude stub was handed the user message `uuid`. */
  function claudeTimesReceived(uuid: string): number {
    return stubIn(readStubLog(CLAUDE_LOG)).filter((m) => m.uuid === uuid).length;
  }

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

  /** What one settle leaves in the run's events: an `exit:` status row. Two would be two settles. */
  function exitRows(taskId: string): string[] {
    return eventsOfTask(taskId)
      .filter((e) => e.stream === "status" && e.data.startsWith("exit:"))
      .map((e) => e.data);
  }

  // -- the comparison with an uninterrupted run -------------------------------------------------------------------------------

  /** Notices a core writes when it reattaches; the uninterrupted run has none, and they are checked on their own. */
  const REATTACH_NOTICE = /reconnected to the agent host|reattached|reading what the agent host logged while agetor was away/i;

  /**
   * A task's outcome in a form two runs of the same stub can be compared in: runs (status, exit code), events (stream, data, and the
   * id with the run's own id and any uuid made neutral), messages (source, raw, state, which run delivered it) and the card's column.
   * Reattach notices are left out; every other row, in order, must be the same.
   */
  async function outcomeOf(taskId: string, fromRun = 0): Promise<unknown> {
    const allRuns = runsOf(taskId);
    const runs = allRuns.slice(fromRun);
    const runIndex = new Map(runs.map((r, i) => [r.id, i] as const));
    const neutral = (s: string | null): string | null => {
      if (s === null) return null;
      let out = s;
      for (const [id, i] of runIndex) out = out.split(id).join(`<run${i}>`);
      return out
        .replace(/__kill1_gate_[a-z0-9]+__/g, "__kill1_gate__")
        .replace(/__kill1_after_\d+__/g, "__kill1_after__")
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
        .replace(/[0-9a-f]{8}\u2026/g, "<id8>\u2026")
        .replace(/\btoolu_[A-Za-z0-9]+/g, "<toolu>")
        .replace(/@<uuid>$/, "") // the `@<session>` tag the tailer adds to a line uuid after it switched files (claude-session-tailer.ts tagLineUuid)
        .replace(/turn duration: [\d.]+m?s/g, "turn duration: <t>")
        .replace(/\bses_[A-Za-z0-9]+/g, "<ses>")
        .replace(/[0-9a-f]{12}/g, (m) => (/\d/.test(m) ? "<hex>" : m));
    };
    return {
      runs: runs.map((r) => ({ status: r.status, exitCode: r.exitCode })),
      events: runs
        .flatMap((r) => eventsOfRun(r.id))
        .filter((e) => !(e.stream === "status" && REATTACH_NOTICE.test(e.data)))
        .map((e) => [e.stream, neutral(e.data), neutral(e.lineUuid)]),
      messages: messagesOf(taskId)
        .filter((m) => m.deliveredRunId === null || runIndex.has(m.deliveredRunId))
        .map((m) => ({ source: m.source, raw: neutral(m.raw), state: m.state, run: m.deliveredRunId === null ? null : (runIndex.get(m.deliveredRunId) ?? "?") })),
      column: await columnOf(taskId),
    };
  }

  function reattachNotices(taskId: string): string[] {
    return eventsOfTask(taskId)
      .filter((e) => e.stream === "status" && REATTACH_NOTICE.test(e.data))
      .map((e) => e.data);
  }

  /** Whether any Claude transcript of this harness's own config dir holds `needle` (the dying agent's last line, for one). */
  function transcriptHas(_taskId: string, needle: string): boolean {
    const projects = path.join(CLAUDE_CONFIG, "projects");
    const walk = (dir: string): boolean => {
      let names: string[];
      try {
        names = readdirSync(dir);
      } catch {
        return false;
      }
      for (const n of names) {
        const f = path.join(dir, n);
        if (n.endsWith(".jsonl")) {
          try {
            if (readFileSync(f, "utf8").includes(needle)) return true;
          } catch {
            /* being written */
          }
        } else if (walk(f)) return true;
      }
      return false;
    };
    return walk(projects);
  }

  return {
    ROOT,
    DATA,
    transcriptHas,
    COPILOT_HOME: COPILOT_HOME_DIR,
    PORT: o.port,
    BASE,
    TOKEN,
    GATE_DIR,
    shimPaths,
    cores,
    startCore,
    killCore,
    quitCore,
    afterCase,
    afterFile,
    api,
    readDb,
    enableHarnesses,
    createTask,
    startTask,
    columnOf,
    runsOf,
    eventsOfRun,
    eventsOfTask,
    sessionIdOf,
    messagesOf,
    trayOf,
    until,
    untilRunsSettled,
    untilReview,
    hostRecords,
    agentOf,
    hostStateOf,
    hostOfRun,
    untilHostWithAgent,
    expectRunningWithoutCore,
    killHost,
    openGate,
    oneshotInvocations,
    oneshotLaunchesOf,
    claudeAgentLaunches,
    claudeStubLog,
    claudeLaunchesOfSession,
    claudeTimesReceived,
    notifierPosts,
    settledPosts,
    exitRows,
    outcomeOf,
    reattachNotices,
    pidAlive,
    waitUntil,
    existsSync,
    readdirSync,
    hostsDirPath: path.join(DATA, "hosts"),
  };
}
