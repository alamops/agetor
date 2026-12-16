// T31 (docs/plans/agent-host-claude-sdk.md §3.3, §3.4, §5 ledger K1-K5): a core is killed for real.
//
// Integration with a SEPARATE core process, not a simulated restart: `bun src/bun/headless.ts` is started as a child
// (the T24 `claude` stub as `claude`, a temp data folder, never ~/.agetor), a Claude task
// runs on a real detached host, the core gets SIGKILL, and a second core boots on the same folder, port and token.
// The host and the agent are not children of the core's address space and must keep running; the new core reattaches
// the run (live) or settles it from the host's log (the turn ended meanwhile), once.
//
//   K1  mid-turn kill: host and agent keep running, the new core reattaches the run, one settle, one notification
//   K2  the turn finishes while the core is away: the new core settles it with the real result, once
//   K3  an open question: the new core re-creates the card (same id), the answer continues the same turn
//   K4  kill as the host comes up (before the agent has a session id): one launch, one run, one delivery
//   K5  kill between a message's send and its acknowledgement: delivered once, never twice
//   Core crash x C, D, F (section 7.2): a turn over with a background command, an idle host, a frozen host (E is K4b)
//   K10-shaped leak check: after every case the task is deleted and no host or agent of the data folder remains
//
// Windows is skipped: the host tests, the stub (a `#!/usr/bin/env bun` script the SDK executes) and the signals this
// file sends are POSIX; the Windows rows of these cases are T86's (packaged, `windows-latest`).

const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

// The test process itself touches no data folder; the pins keep anything it imports away from the machine's own.
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "kit-")));
// Named for this run: a real core derives the socket its legacy follower reads from the data folder's name (S40), and a name nobody else uses is a private one.
const DATA = path.join(ROOT, `${path.basename(ROOT)}-data`);
const HOME_DIR = path.join(ROOT, "home");
const CLAUDE_CONFIG = path.join(ROOT, "claude-config");
const CODEX_HOME_DIR = path.join(ROOT, "codex-home");
const STUB_LOG = path.join(ROOT, "stub.log");
const NOTIFIER_LOG = path.join(ROOT, "notifier.log");
for (const d of [DATA, HOME_DIR, CLAUDE_CONFIG, CODEX_HOME_DIR]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(CLAUDE_CONFIG, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
writeFileSync(NOTIFIER_LOG, "");
const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
const restoreEnv = snapshotTestEnv(ENV_KEYS);
process.env.AGETOR_DATA_DIR = DATA;
process.env.HOME = HOME_DIR;
process.env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG;
process.env.CODEX_HOME = CODEX_HOME_DIR;

const { claudeStubPath, readStubLog, stubIn } = await import("../fixtures/claude/index.ts");
const { pidAlive, readRecords, waitUntil } = await import("./host-test-util.ts");
const { readHostState } = await import("./registry.ts");
const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const PORT = 4546; // one static port per bun test file (CLAUDE.md)
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = `kill-it-${crypto.randomUUID()}`;
const NOTIFIER = path.join(REPO, "e2e", "notification-stub.ts");
const HOST_CLOCKS = {
  AGETOR_HOST_STATE_CHECK_MS: "600000",
  AGETOR_HOST_TERM_WAIT_MS: "500",
  AGETOR_HOST_PIPE_DRAIN_MS: "500",
  AGETOR_HOST_EXIT_FLUSH_MS: "500",
};

// -- the core as a child process -----------------------------------------------------------------------------------

interface Core {
  proc: ReturnType<typeof Bun.spawn>;
  pid: number;
}

const cores: Core[] = [];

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
    AGETOR_API_PORT: String(PORT),
    AGETOR_API_TOKEN: TOKEN,
    AGETOR_DAEMON_IDLE_MS: "0", // never idle-exit while a test thinks
    AGETOR_E2E_HARNESS_SEAMS: "1", // lets the host take its short clocks from the environment
    AGETOR_CLAUDE_BIN: claudeStubPath(),
    // No other agent CLI either: unpinned, the core's harness checks would run whatever is on PATH.
    AGETOR_CODEX_BIN: "/nonexistent/agetor-test-codex",
    AGETOR_GEMINI_BIN: "/nonexistent/agetor-test-gemini",
    AGETOR_CURSOR_BIN: "/nonexistent/agetor-test-cursor",
    AGETOR_FX_BIN: "/nonexistent/agetor-test-fx",
    AGETOR_ANTIGRAVITY_BIN: "/nonexistent/agetor-test-agy",
    AGETOR_COPILOT_BIN: "/nonexistent/agetor-test-copilot",
    AGETOR_OPENCODE_BIN: "/nonexistent/agetor-test-opencode",
    AGETOR_CLAUDE_ARGS: "",
    AGETOR_HARNESS_AUTO_ENABLE: "0",
    AGETOR_HEADLESS_NOTIFICATIONS: "1",
    AGETOR_NOTIFIER_BIN: NOTIFIER,
    AGETOR_E2E_NOTIFIER_LOG: NOTIFIER_LOG,
    CLAUDE_STUB_LOG: STUB_LOG,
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

/** Starts a core and waits until boot is over (`GET /tasks` waits for the boot gate, so a 200 means reconcile ran). */
async function startCore(extra: Record<string, string> = {}): Promise<Core> {
  if (await healthy()) throw new Error(`something already answers on port ${PORT}`);
  const proc = Bun.spawn(["bun", "src/bun/headless.ts"], { cwd: REPO, env: coreEnv(extra), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const core: Core = { proc, pid: proc.pid };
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

function tailOf(file: string): string {
  try {
    return readFileSync(file, "utf8").slice(-1500);
  } catch {
    return `<no ${file}>`;
  }
}

/** The real thing: SIGKILL, no handler runs, nothing is flushed or settled. Resolves once the process is gone. */
async function killCore(core: Core): Promise<void> {
  core.proc.kill("SIGKILL");
  await core.proc.exited;
  expect(core.proc.signalCode).toBe("SIGKILL");
  expect(pidAlive(core.pid)).toBe(false);
  // the port is released only when the kernel lets go of it
  await waitUntil(() => !pidAlive(core.pid), 5_000, "the killed core to be gone");
  for (let i = 0; i < 100 && (await healthy()); i++) await Bun.sleep(50);
}

async function quitCore(core: Core): Promise<void> {
  if (core.proc.exitCode !== null || core.proc.signalCode !== null) return;
  try {
    await fetch(`${BASE}/daemon/shutdown`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(5_000) });
  } catch {
    /* it may already be going */
  }
  const gone = await Promise.race([core.proc.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
  if (!gone) core.proc.kill("SIGKILL");
  await core.proc.exited;
}

// After each case: the cores go (a failed case leaves one running on the port), then every host and agent of the data
// folder must be gone. A host a case forgot to stop is ended and fails THAT case, not a later one.
afterEach(async () => {
  for (const c of cores.splice(0)) await quitCore(c).catch(() => undefined);
  assertNoLeakedHosts(ROOT);
});

afterAll(async () => {
  for (const c of cores.splice(0)) await quitCore(c).catch(() => undefined);
  let leak: unknown = null;
  try {
    assertNoLeakedHosts(ROOT);
  } catch (e) {
    leak = e;
  }
  restoreEnv();
  // One db.ts singleton serves a whole `bun test` run: when its sqlite (or the pinned data dir) is this file's, the data dir stays.
  if (process.env.AGETOR_TEST_RETAIN_TMPDIR !== "1") rmTestRoot(ROOT, DATA); // kept for inspection on request
  if (leak) throw leak;
});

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

interface RunRow {
  id: string;
  status: string;
  hostId?: string | null;
  origin?: string | null;
}
interface EventRow {
  stream: string;
  data: string;
  runId: string;
}
interface Pending {
  kind: string;
  id: string;
  taskId: string;
  questions?: Array<{ question: string; options: Array<{ label: string }> }>;
}

async function createTask(title: string, prompt: string, mode = "bypass"): Promise<string> {
  const workdir = realpathSync(mkdtempSync(path.join(ROOT, "w-")));
  // A folder Claude was never trusted in asks first (a card, plan §7.3): these tests are about the host, so the folder is a trusted one.
  const db = new Database(path.join(DATA, "agetor.sqlite"));
  try {
    db.run("PRAGMA busy_timeout = 10000");
    db.query("INSERT OR IGNORE INTO trusted_repositories (path, source, created_at) VALUES (?, 'test', ?)").run(workdir, Date.now());
  } finally {
    db.close();
  }
  const res = await api<{ id: string }>("POST", "/tasks", { title, prompt, agent: "claude-code", workdir, isolation: "none", model: "haiku-4.5", effort: "low", mode });
  expect(res.status).toBe(200);
  return res.json.id;
}

async function startTask(id: string): Promise<void> {
  const res = await api("POST", `/tasks/${id}/start`);
  expect(res.status).toBe(200);
}

const runsOf = async (id: string): Promise<RunRow[]> => (await api<RunRow[]>("GET", `/tasks/${id}/runs`)).json;
const columnOf = async (id: string): Promise<string> => (await api<{ column: string }>("GET", `/tasks/${id}`)).json.column;
const pendingOf = async (id: string): Promise<Pending[]> => (await api<Pending[]>("GET", `/tasks/${id}/interactions/pending`)).json;

async function eventsOf(id: string): Promise<EventRow[]> {
  const res = await api<{ events: EventRow[] }>("GET", `/tasks/${id}/events/page?beforeId=${Number.MAX_SAFE_INTEGER}&limit=2000`);
  return res.json.events;
}

async function until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

/** Review, with nothing still running. */
async function untilSettled(id: string, ms = 40_000): Promise<void> {
  await until(async () => (await columnOf(id)) === "review" && !(await runsOf(id)).some((r) => r.status === "running"), ms, `${id} settled in review`).catch(
    async (e) => {
      throw new Error(`${(e as Error).message} (column ${await columnOf(id)}, runs ${JSON.stringify(await runsOf(id))})`);
    },
  );
}

// -- facts read from the disk ------------------------------------------------------------------------------------------

/** The host of a task: the one `hosts/<id>.json` that names it. */
function hostOfTask(taskId: string): { id: string; hostPid: number; agentPid: number | null } | null {
  const dir = path.join(DATA, "hosts");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  for (const n of names.filter((f) => /^[0-9a-f]{12}\.json$/.test(f))) {
    const id = n.slice(0, 12);
    const st = readHostState(DATA, id);
    if (st.kind === "ok" && st.state.taskId === taskId) return { id, hostPid: st.state.host.pid, agentPid: st.state.agent?.pid ?? null };
  }
  return null;
}

async function untilHost(taskId: string): Promise<{ id: string; hostPid: number; agentPid: number }> {
  let found: { id: string; hostPid: number; agentPid: number | null } | null = null;
  await until(() => {
    found = hostOfTask(taskId);
    return found !== null && found.agentPid !== null;
  }, 30_000, `the host of ${taskId} with its agent`);
  return found as unknown as { id: string; hostPid: number; agentPid: number };
}

/** Like `untilHost`, but for the moment the agent has been spawned (`launched` is in the host's log): its pid is known, its session id may not be. */
async function untilHostLaunched(taskId: string): Promise<{ id: string; hostPid: number; agentPid: number }> {
  let found: { id: string; hostPid: number; agentPid: number | null } | null = null;
  await until(() => {
    found = hostOfTask(taskId);
    return found !== null && found.agentPid !== null && readRecords(DATA, found.id).some((r) => r.k === "launched")
      // The stub writes its own launch line a moment after the host has logged `launched`, so the wait covers both.
      && readStubLog(STUB_LOG).some((e) => e.dir === "argv" && e.pid === found!.agentPid);
  }, 30_000, `the host of ${taskId} with its agent launched`);
  return found as unknown as { id: string; hostPid: number; agentPid: number };
}

/** The conversation id a run row holds, or null while none was saved (read-only, so a live core is not disturbed). */
function runSessionId(runId: string): string | null {
  const db = new Database(path.join(DATA, "agetor.sqlite"), { readonly: true });
  try {
    return db.query<{ sid: string | null }, [string]>("SELECT claude_session_id AS sid FROM runs WHERE id = ?").get(runId)?.sid ?? null;
  } finally {
    db.close();
  }
}

/** Agent launches the stub saw: a stream session of the SDK. `auth status`, `--version` and the core's model-discovery
 *  probe (`claude -p --input-format stream-json`, once per boot) are not launches of a task's agent. */
function agentLaunches(): number {
  return readStubLog(STUB_LOG).filter((e) => e.dir === "argv" && e.argv.includes("--input-format") && !e.argv.includes("-p")).length;
}

/** How many times the stub was handed the user message `uuid`. */
function timesStubReceived(uuid: string): number {
  return stubIn(readStubLog(STUB_LOG)).filter((m) => m.uuid === uuid).length;
}

interface MessageRow {
  id: string;
  state: string;
  raw: string;
  attempts: number;
}

/** The task's saved messages, read from the database file of the data folder (read-only, so a live core is not disturbed). */
function messagesOf(taskId: string): MessageRow[] {
  const db = new Database(path.join(DATA, "agetor.sqlite"), { readonly: true });
  try {
    return db.query<MessageRow, [string]>("SELECT id, state, raw, attempts FROM queued_inputs WHERE task_id = ? ORDER BY pos, created_at, id").all(taskId);
  } finally {
    db.close();
  }
}

function notifierPosts(taskId: string): Array<{ kind?: string }> {
  return readFileSync(NOTIFIER_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { op: string; id?: string; kind?: string })
    .filter((e) => e.op === "post" && e.id === `agetor.task.${taskId}`);
}

/** The notifier's posts for a task once they have gone quiet: waits for the first, then a second without another. */
async function settledPosts(taskId: string): Promise<Array<{ kind?: string }>> {
  await until(() => notifierPosts(taskId).length > 0, 10_000, `a notification for ${taskId}`).catch(() => undefined);
  await Bun.sleep(1_500);
  return notifierPosts(taskId);
}

function turnRecords(hostId: string): number {
  return readRecords(DATA, hostId).filter((r) => r.k === "turn").length;
}

/** The settle path of a run writes one `exit:` status event; two would be two settles. */
async function exitEvents(taskId: string): Promise<string[]> {
  return (await eventsOf(taskId)).filter((e) => e.stream === "status" && e.data.startsWith("exit:")).map((e) => e.data);
}

/** The host and its agent are untouched by the core's death. */
function expectRunningWithoutCore(host: { hostPid: number; agentPid: number }): void {
  expect(pidAlive(host.hostPid)).toBe(true);
  expect(pidAlive(host.agentPid)).toBe(true);
}

/** Delete the task (that stops its host) and wait until the host and the agent are gone and the files with them. */
async function removeTask(taskId: string, host: { id: string; hostPid: number; agentPid: number | null }): Promise<void> {
  const res = await api("DELETE", `/tasks/${taskId}`);
  expect([200, 204]).toContain(res.status);
  await until(() => !pidAlive(host.hostPid) && (host.agentPid === null || !pidAlive(host.agentPid)), 20_000, "the deleted task's host and agent to end");
}

// ----------------------------------------------------------------------------------------------------------------------

describe.skipIf(WINDOWS_SKIP)("a core killed with SIGKILL: Claude on a real host (K1-K5)", () => {
  test(
    "K1: kill mid-turn: host and agent keep running, the new core reattaches the live run, one settle, one notification",
    async () => {
      const first = await startCore();
      const id = await createTask("k1", "work on it __stub_sleep_7000__");
      await startTask(id);
      await until(async () => (await eventsOf(id)).some((e) => e.data.includes("stub sleep")), 30_000, "the turn's tool call");
      const host = await untilHost(id);
      const runs = await runsOf(id);
      expect(runs.length).toBe(1);
      const launches = agentLaunches();
      const [message] = messagesOf(id);
      expect(message).toBeDefined(); // saved before anything was launched (P20); still `sending` until the agent's read is proved

      await killCore(first);
      expectRunningWithoutCore(host); // the host is not the core's child: nothing about the kill reached it
      await Bun.sleep(1_000);
      expectRunningWithoutCore(host);
      expect(notifierPosts(id)).toEqual([]); // the first core never saw the end

      await startCore();
      // reattached: the same run is still `running` (the turn has seconds to go) and the board shows the task running
      const after = await runsOf(id);
      expect(after.map((r) => r.id)).toEqual(runs.map((r) => r.id));
      expect((await columnOf(id)) === "running" || (await columnOf(id)) === "review").toBe(true);
      expectRunningWithoutCore(host);

      await untilSettled(id);
      const done = await runsOf(id);
      expect(done.length).toBe(1);
      expect(done[0]!.status).toBe("succeeded");
      expect(done[0]!.id).toBe(runs[0]!.id);
      expect((await eventsOf(id)).map((e) => e.data).join("\n")).toContain("stub reply");
      expect(await exitEvents(id)).toHaveLength(1); // one settle
      expect(turnRecords(host.id)).toBe(1);
      expect(agentLaunches()).toBe(launches); // no second agent, no restart of the turn
      expect(timesStubReceived(message!.id)).toBe(1);
      const posts = await settledPosts(id);
      expect(posts.length).toBe(1); // one notification path: the new core's, for the finished turn
      expect(posts[0]!.kind).toBe("succeeded");
      await removeTask(id, host);
    },
    120_000,
  );

  test(
    "K2: the turn finishes while the core is away: the new core settles it with the real result, once",
    async () => {
      const first = await startCore();
      const id = await createTask("k2", "short work __stub_sleep_1200__");
      await startTask(id);
      await until(async () => (await eventsOf(id)).some((e) => e.data.includes("stub sleep")), 30_000, "the turn's tool call");
      const host = await untilHost(id);
      const runId = (await runsOf(id))[0]!.id;
      const launches = agentLaunches();

      await killCore(first);
      // nobody is listening, and the host logs the end of the turn by itself
      await waitUntil(() => turnRecords(host.id) === 1, 30_000, "the host to log the turn while the core is away");
      expect(notifierPosts(id)).toEqual([]);

      await startCore();
      await untilSettled(id);
      const done = await runsOf(id);
      expect(done.length).toBe(1);
      expect(done[0]!.id).toBe(runId);
      expect(done[0]!.status).toBe("succeeded"); // the real result, not an orphan
      expect((await eventsOf(id)).map((e) => e.data).join("\n")).toContain("stub reply");
      expect(await exitEvents(id)).toHaveLength(1);
      expect(turnRecords(host.id)).toBe(1);
      expect(agentLaunches()).toBe(launches);
      expect((await settledPosts(id)).length).toBe(1);
      expect(messagesOf(id).every((m) => m.state === "delivered")).toBe(true);
      await removeTask(id, host);
    },
    120_000,
  );

  test(
    "K3: an open question: the new core re-creates the card with the same id and the answer continues the same turn",
    async () => {
      const first = await startCore();
      const id = await createTask("k3", "ask me __stub_ask__", "ask");
      await startTask(id);
      await until(async () => (await pendingOf(id)).some((p) => p.kind === "ask_questions"), 30_000, "the question card");
      const card = (await pendingOf(id)).find((p) => p.kind === "ask_questions")!;
      const host = await untilHost(id);
      const runId = (await runsOf(id))[0]!.id;

      await killCore(first);
      expectRunningWithoutCore(host); // the host holds the question open with no timeout

      await startCore();
      await until(async () => (await pendingOf(id)).some((p) => p.kind === "ask_questions"), 30_000, "the question card again");
      const again = (await pendingOf(id)).filter((p) => p.kind === "ask_questions");
      expect(again.length).toBe(1); // one card, not two
      expect(again[0]!.id).toBe(card.id); // the same card id derivation

      const answers = card.questions!.map((q) => ({ selected: [q.options[0]!.label], custom: "use the blue one" }));
      const res = await api("POST", `/ask-questions/${again[0]!.id}/answer`, { answers });
      expect(res.status).toBe(200);
      await untilSettled(id);
      const done = await runsOf(id);
      expect(done.length).toBe(1);
      expect(done[0]!.id).toBe(runId); // the SAME run and turn
      expect((await eventsOf(id)).map((e) => e.data).join("\n")).toContain("use the blue one");
      expect(readRecords(DATA, host.id).filter((r) => r.k === "answered").length).toBe(1); // answered once
      expect((await pendingOf(id)).length).toBe(0);
      expect(await exitEvents(id)).toHaveLength(1);
      await removeTask(id, host);
    },
    120_000,
  );

  test(
    "K4: kill while the agent is being started and has no session id: one launch, one run, one delivery",
    async () => {
      // The window is held, not raced: the stub reads its stdin but answers nothing (no `initialize`, so no session id reaches the host) until
      // the gate file exists. The host is up and has spawned the agent (`launched` is in its log), the run row names no session, and
      // the core dies there. The new core finds the host and the agent exactly in that state; opening the gate lets the handshake go on.
      const gate = path.join(ROOT, `start-gate-${crypto.randomUUID()}`);
      const first = await startCore({ CLAUDE_STUB_START_GATE_FILE: gate });
      const id = await createTask("k4", "start of the world");
      const launchesBefore = agentLaunches();
      await startTask(id);
      const host = await untilHostLaunched(id);
      const runId = (await runsOf(id))[0]!.id;
      expect(readRecords(DATA, host.id).some((r) => r.k === "session"), "the agent has told the host no session id yet").toBe(false);
      expect(runSessionId(runId), "no session id on the run row").toBeNull();
      expect(agentLaunches()).toBe(launchesBefore + 1); // the agent is up and silent

      await killCore(first);
      expectRunningWithoutCore({ hostPid: host.hostPid, agentPid: host.agentPid! });
      await startCore({ CLAUDE_STUB_START_GATE_FILE: gate });
      await Bun.sleep(1_500);
      expect((await runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]); // found, not failed or orphaned
      expect(readRecords(DATA, host.id).some((r) => r.k === "session")).toBe(false); // still inside the window
      expect(agentLaunches()).toBe(launchesBefore + 1); // nothing started a second agent over it
      writeFileSync(gate, "open\n");

      await untilSettled(id, 60_000);
      const runs = await runsOf(id);
      expect(runs.length).toBe(1); // never two runs for one start
      expect(runs[0]!.id).toBe(runId);
      expect(runs[0]!.status).toBe("succeeded");
      const messages = messagesOf(id);
      expect(messages.length).toBe(1);
      expect(messages[0]!.state).toBe("delivered");
      expect(timesStubReceived(messages[0]!.id)).toBe(1); // the agent was handed the message once
      expect(agentLaunches()).toBe(launchesBefore + 1); // one agent for the one start
      expect((await eventsOf(id)).map((e) => e.data).join("\n")).toContain("stub reply: start of the world");
      expect(await exitEvents(id)).toHaveLength(1);
      expect((await settledPosts(id)).length).toBe(1);
      await removeTask(id, host);
    },
    120_000,
  );

  test(
    "K4b: kill while the host's .launch is written and the host is not up: one run, kept while the host is unknown, one delivery",
    async () => {
      // The window is held, not raced: the host process is started and waits (a Bun preload that only holds a process started with
      // `--data-dir`, i.e. a host) before it reads its launch file. `hosts/<id>.launch` exists, `hosts/<id>.json` does not, and the core dies.
      const hold = path.join(ROOT, `hold-host-${crypto.randomUUID()}`);
      const preload = path.join(ROOT, `hold-preload-${crypto.randomUUID()}.ts`);
      writeFileSync(hold, "");
      writeFileSync(preload, `import { existsSync } from "node:fs";\nif (process.argv.includes("--data-dir")) while (existsSync(${JSON.stringify(hold)})) await Bun.sleep(20);\n`);
      const env = { BUN_OPTIONS: `--preload ${preload}` };
      const first = await startCore(env);
      const id = await createTask("k4b", "start of the world");
      // Only a session's agent counts: the model-catalog probe a core runs now and then also starts the stub, without a session id.
      const sessionLaunches = (): number => readStubLog(STUB_LOG).filter((e) => e.dir === "argv" && e.argv.includes("--input-format") && e.argv.some((a) => a.startsWith("--session-id"))).length;
      const launchesBefore = sessionLaunches();
      const hostsDir = path.join(DATA, "hosts");
      const launchFiles = (): string[] => {
        try {
          return readdirSync(hostsDir).filter((n) => n.endsWith(".launch"));
        } catch {
          return [];
        }
      };
      try {
        const starting = startTask(id).catch(() => undefined); // the core dies under this request
        await until(() => launchFiles().length > 0, 30_000, "the host's launch file");
        // The window itself: a launch file, no state file, no agent.
        expect(readdirSync(hostsDir).filter((n) => n.endsWith(".json"))).toEqual([]);
        expect(sessionLaunches()).toBe(launchesBefore);
        await killCore(first);
        await starting;

        await startCore(env);
        await Bun.sleep(1_500);
        // The host is "unknown (starting)" for as long as it is held: never `failed`, never orphaned, and no second launch.
        expect((await runsOf(id)).map((r) => r.status)).toEqual(["running"]);
        expect(readdirSync(hostsDir).filter((n) => n.endsWith(".json"))).toEqual([]);
      } finally {
        rmSync(hold, { force: true }); // the held host reads its launch file now, whatever happened above
      }
      await untilSettled(id, 100_000);
      const runs = await runsOf(id);
      expect(runs.length).toBe(1);
      expect(runs[0]!.status).toBe("succeeded");
      const messages = messagesOf(id);
      expect(messages.length).toBe(1);
      expect(messages[0]!.state).toBe("delivered");
      expect(timesStubReceived(messages[0]!.id)).toBe(1);
      expect(sessionLaunches()).toBe(launchesBefore + 1);
      expect((await eventsOf(id)).map((e) => e.data).join("\n")).toContain("stub reply: start of the world");
      expect(await exitEvents(id)).toHaveLength(1);
      expect((await settledPosts(id)).length).toBe(1);
      const host = hostOfTask(id);
      if (host) await removeTask(id, host);
      else expect([200, 204]).toContain((await api("DELETE", `/tasks/${id}`)).status);
    },
    180_000,
  );

  test(
    "K5: kill between a message's send and its acknowledgement: it is `sending` at the kill, and is delivered once, never twice",
    async () => {
      // The window is held, not timed: while the hold file exists the agent keeps a message "read, not yet queued" (the window between the
      // host's send and the proof of delivery). The core dies inside it, and the state at the kill is exactly `sending`.
      const hold = path.join(ROOT, `read-hold-${crypto.randomUUID()}`);
      const launchesBefore = agentLaunches();
      const first = await startCore({ CLAUDE_STUB_READ_HOLD_FILE: hold });
      const id = await createTask("k5", "long work __stub_sleep_12000__");
      await startTask(id);
      await until(async () => (await eventsOf(id)).some((e) => e.data.includes("stub sleep")), 30_000, "the turn's tool call");
      const host = await untilHost(id);
      const runId = (await runsOf(id))[0]!.id;
      writeFileSync(hold, "held\n"); // the first prompt was read long ago; the next message is held from here on
      const sent = await api<{ delivered?: boolean }>("POST", `/runs/${runId}/input`, { line: "and also this one" });
      expect(sent.status).toBe(200);
      await waitUntil(() => readRecords(DATA, host.id).some((r) => r.k === "cmd" && "msg" in r && r.msg !== undefined && r.msg !== ""), 20_000, "the host to log the sent message");
      const second = messagesOf(id).find((m) => m.raw === "and also this one");
      expect(second).toBeDefined();
      expect(second!.state, "sent to the agent, not yet proved read: the window K5 names").toBe("sending");

      await killCore(first);
      expectRunningWithoutCore(host);

      await startCore({ CLAUDE_STUB_READ_HOLD_FILE: hold });
      // The new core found the same message in the same state and did not send it again.
      expect(messagesOf(id).find((m) => m.id === second!.id)).toMatchObject({ state: "sending", attempts: 1 });
      rmSync(hold, { force: true }); // the agent reads it now
      await untilSettled(id, 60_000);
      const done = await runsOf(id);
      expect(done.length).toBe(1);
      expect(done[0]!.status).toBe("succeeded");
      const messages = messagesOf(id);
      expect(messages.length).toBe(2);
      expect(messages.every((m) => m.state === "delivered")).toBe(true);
      for (const m of messages) expect(timesStubReceived(m.id)).toBe(1); // each reached the agent exactly once
      expect(messages.find((m) => m.id === second!.id)!.attempts).toBe(1); // sent once; boot did not send it again
      expect(await exitEvents(id)).toHaveLength(1);
      expect(agentLaunches()).toBe(launchesBefore + 1);
      expect((await settledPosts(id)).length).toBe(1);
      await removeTask(id, host);
    },
    120_000,
  );

  // The cells of docs/plans/agent-host-claude-sdk.md section 7.2, row "Core crash, reopen", that need a real kill and are not K1 to K5:
  // C (the turn is over and a background command runs), D (an idle host) and F (the host is frozen, so the new core cannot ask it).
  // E is K4b. The same cells restarted inside one process (`restartCore()`) are in the claude-sdk-driver*.test.ts files and say so.
  test(
    "Core crash x C: the turn is over, a background command runs: the new core keeps the card in Running, the same run, no second agent",
    async () => {
      const first = await startCore();
      const id = await createTask("c-bg", "__stub_bg_300000__");
      await startTask(id);
      await until(async () => (await runsOf(id)).some((r) => r.status === "succeeded"), 30_000, "the turn to end");
      const host = await untilHost(id);
      await until(async () => (await columnOf(id)) === "running", 10_000, "the card to be held in Running");
      const runId = (await runsOf(id))[0]!.id;
      const launches = agentLaunches();

      await killCore(first);
      expectRunningWithoutCore(host); // the command is the host's, not the core's
      await startCore();
      await Bun.sleep(2_000); // long enough for a core that forgot the command to release the card to Review
      expect((await runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "succeeded"]]);
      expect(await columnOf(id)).toBe("running"); // still held: the command is running
      expectRunningWithoutCore(host);
      expect(agentLaunches()).toBe(launches);
      expect(await exitEvents(id)).toHaveLength(1); // settled once, by the first core, and not again by the second
      await removeTask(id, host);
    },
    120_000,
  );

  test(
    "Core crash x D: an idle host: the new core reconnects to the same host, and the next message starts a run on it with no second agent",
    async () => {
      const first = await startCore();
      const id = await createTask("d-idle", "say hello");
      await startTask(id);
      await untilSettled(id);
      const host = await untilHost(id);
      const firstRun = (await runsOf(id))[0]!;
      const launches = agentLaunches();

      await killCore(first);
      expectRunningWithoutCore(host);
      await startCore();
      expect((await runsOf(id)).map((r) => [r.id, r.status])).toEqual([[firstRun.id, "succeeded"]]); // a restart over an idle host opens no run
      expect(await columnOf(id)).toBe("review");
      expectRunningWithoutCore(host);

      const sent = await api<{ delivered?: boolean }>("POST", `/runs/${firstRun.id}/input`, { line: "and again" });
      expect(sent.status).toBe(200);
      await until(async () => (await runsOf(id)).length === 2, 30_000, "the second run");
      await untilSettled(id);
      const runs = await runsOf(id);
      expect(runs.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      expect(runs[1]!.hostId).toBe(host.id); // the same host served it
      expect(agentLaunches()).toBe(launches); // the same agent: the new core reattached, it did not start another
      expect((await eventsOf(id)).map((e) => e.data).join("\n")).toContain("stub reply: and again");
      await removeTask(id, host);
    },
    120_000,
  );

  test(
    "Core crash x F: the host is frozen when the new core boots (alive, and nobody answers): the run stays running, never failed or orphaned, and is followed once the host answers",
    async () => {
      const first = await startCore();
      const id = await createTask("f-frozen", "hold here __stub_hang__");
      await startTask(id);
      await until(async () => (await eventsOf(id)).some((e) => e.stream === "tool_use"), 30_000, "the turn's tool call");
      const host = await untilHost(id);
      const runId = (await runsOf(id))[0]!.id;
      const launches = agentLaunches();

      await killCore(first);
      // The host's pid is the one this core's own state file names, and only a process whose command line still names this data folder and host is signalled.
      const cmd = Bun.spawnSync(["/bin/ps", "-o", "command=", "-p", String(host.hostPid)]).stdout.toString();
      expect(cmd).toContain(`--id ${host.id}`);
      expect(cmd).toContain(DATA);
      process.kill(host.hostPid, "SIGSTOP");
      try {
        await startCore();
        await Bun.sleep(3_000); // the registry says unknown (the process is the recorded one and nothing answers) for as long as it is frozen
        expect(pidAlive(host.hostPid)).toBe(true);
        expect((await runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "running"]]); // an unknown host never fails or orphans a run
        expect(await columnOf(id)).toBe("running");
        expect(agentLaunches()).toBe(launches); // and nothing was started over it
      } finally {
        process.kill(host.hostPid, "SIGCONT");
      }
      // The host answers again: the same run is followed by this core. Proof that the connection is made: Stop, a command only a core attached to
      // the host can carry out, ends the turn on the host and settles the same run as cancelled.
      await until(async () => (await api("POST", `/runs/${runId}/cancel`)).status === 200, 60_000, "the thawed host to take the Stop");
      await until(async () => (await runsOf(id))[0]!.status !== "running", 60_000, "the stopped run to settle");
      expect((await runsOf(id)).map((r) => [r.id, r.status])).toEqual([[runId, "cancelled"]]);
      expect(agentLaunches()).toBe(launches);
      await removeTask(id, host);
    },
    150_000,
  );
});
