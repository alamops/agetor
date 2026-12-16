// Test-only helper (imported only from the claude-sdk-driver*.test.ts files that run a real host).
//
// T30 acceptance (docs/plans/agent-host-claude-sdk.md §3.3, §3.4, §7.2): a Claude task runs for real on an agent host.
// Integration: the real launcher, a real detached host, the real Agent SDK against the T24 `claude` stub, the real
// orchestrator and database. A core restart is simulated by disposing the driver's clients and calling the boot
// path again against the same hosts folder and database.
//
// Every Claude run is on a host (no switch); the data folder is a temp one, never ~/.agetor.
//
// The suite takes minutes, close to what one CI unit may take (`--unit-timeout-ms`), so it has several entry files (review
// S61). Each calls `setupClaudeSdkSuite` once, at its top level.

import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Pin this test file's folders and the stub, load the core and register the hooks. `loadDb` imports db.ts for the caller. */
export async function setupClaudeSdkSuite(loadDb: () => Promise<{ trust: { add(dirs: string[], source: string): unknown }; db: Database }>) {
  const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "csd-")));
  const WANTED_DATA = path.join(ROOT, "data");
  // `bun test` runs every file in one process and the data folder is fixed by the first import of the config: restore what this file changes.
  const ENV_KEYS = ["AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS", "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_API_PORT", "AGETOR_CLAUDE_BIN", "CLAUDE_STUB_READ_DELAY_MS", "CLAUDE_STUB_READ_HOLD_FILE", "CODEX_HOME"];
  const SAVED_ENV = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  const CONFIG = path.join(ROOT, "claude-config");
  const STUB_LOG = path.join(ROOT, "stub.log");
  mkdirSync(WANTED_DATA, { recursive: true });
  mkdirSync(CONFIG, { recursive: true });
  process.env.AGETOR_DATA_DIR = WANTED_DATA;
  process.env.HOME = path.join(ROOT, "home");
  mkdirSync(process.env.HOME, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = CONFIG;
  process.env.CODEX_HOME = path.join(ROOT, "codex");
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  // An account that has been used: the login pre-flight reads `.claude.json`, and the stub has no `auth status` (unknown fails open).
  writeFileSync(path.join(CONFIG, ".claude.json"), "{}");
  process.env.CLAUDE_STUB_LOG = STUB_LOG;
  process.env.CLAUDE_STUB_STEP_MS = "60";
  delete process.env.AGETOR_CLAUDE_DRIVER; // every Claude run is on a host; only "fake" is a different driver
  process.env.AGETOR_CLAUDE_ARGS = "";
  process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
  process.env.AGETOR_API_PORT = "4467";

  // Other files of the same `bun test` process set their own values for these when they are loaded, which can be after this
  // file's top level: take them back before each of this file's tests (beforeEach); afterAll hands back what was there before this file loaded.
  const OURS = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  beforeEach(() => {
    for (const [k, v] of OURS) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const { claudeStubPath, readStubLog, stubIn } = await import("./fixtures/claude/index.ts");
  process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
  OURS.set("AGETOR_CLAUDE_BIN", process.env.AGETOR_CLAUDE_BIN);


  const { pidAlive, waitUntil, readRecords } = await import("./host/host-test-util.ts");
  const { dataDir: DATA } = await import("./db-path.ts");
  OURS.set("AGETOR_DATA_DIR", DATA); // the folder the shared db.ts singleton really uses
  const { tasks, runs, queuedInputs } = await import("./db-async.ts");
  const { trust: trustSync } = await loadDb();
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  const { parseClaudeSignInStatus } = await import("../shared/types.ts");
  const { claudeLimits: claudeLimitsForTest } = await import("./claude-sdk-options.ts");
  const orchestrator = await import("./orchestrator.ts");
  const driver = await import("./claude-sdk-driver.ts");
  const interactions = await import("./interactions.ts");
  /** The `tmux_prompt` cards (permission, plan, MCP link) a task has open. */
  const promptCardsOf = (taskId: string) => interactions.listPendingForTask(taskId).filter((r): r is import("./interactions.ts").TmuxPromptRequest => r.kind === "tmux_prompt");
  const registry = await import("./host/registry.ts");

  driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

  const workdirs: string[] = [];
  function workdir(name: string): string {
    const d = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
    workdirs.push(d);
    // A folder Claude was already trusted in: a run in a new one waits for the user's answer (§7.3, claude-trust).
    trustSync.add([d], "test");
    return d;
  }

  let server: { stop: () => void } | null = null;
  const BASE = "http://127.0.0.1:4467";
  function post(p: string, body: unknown): Promise<Response> {
    server ??= startApiServer() as unknown as { stop: () => void };
    return fetch(`${BASE}${p}`, { method: "POST", headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  afterAll(async () => {
    server?.stop();
    driver.__disposeSdkDriverForTest();
    for (const id of await registry.listHosts(DATA).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
      await registry.stopHost(DATA, id, { force: true }).catch(() => undefined);
    }
    for (const [k, v] of SAVED_ENV) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    // One db.ts singleton serves every file of the run: when its sqlite lives in this file's data dir, `rmTestDataDir` keeps
    // it, and so must the rest of the cleanup (removing the folder under the open connection fails the files after this one
    // with SQLITE_IOERR_VNODE).
    const { rmTestDataDir } = await import("./test-data-dir.ts");
    const removed = rmTestDataDir(DATA);
    const dataRoot = realpathSync(path.dirname(DATA)) === ROOT ? DATA : null;
    for (const entry of readdirSync(ROOT)) {
      if (!removed && dataRoot !== null && path.join(ROOT, entry) === dataRoot) continue;
      rmSync(path.join(ROOT, entry), { recursive: true, force: true });
    }
    if (removed) rmSync(ROOT, { recursive: true, force: true });
  });

  async function newTask(title: string, prompt: string, mode: string | null = "bypass"): Promise<string> {
    const created = await orchestrator.createTask({ title, prompt, agent: "claude-code", workdir: workdir("w"), isolation: "none", model: "haiku-4.5", effort: "low", mode });
    if ("error" in created) throw new Error(created.error);
    return created.task.id;
  }

  async function columnOf(taskId: string): Promise<string | undefined> {
    return (await tasks.get(taskId))?.column;
  }

  /** `waitUntil` takes a synchronous predicate: this one polls an async one. */
  async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
    const end = Date.now() + ms;
    for (;;) {
      if (await check()) return;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await Bun.sleep(20);
    }
  }

  async function waitColumn(taskId: string, column: string, ms = 20_000): Promise<void> {
    await until(async () => (await columnOf(taskId)) === column && !(await runs.listForTask(taskId)).some((r) => r.status === "running"), ms, `${taskId} in ${column}`).catch(async (e) => {
      throw new Error(`${(e as Error).message} (column ${await columnOf(taskId)}, runs ${JSON.stringify((await runs.listForTask(taskId)).map((r) => [r.id.slice(0, 6), r.status]))})`);
    });
  }

  async function eventsOf(taskId: string, stream?: string): Promise<string[]> {
    const out: string[] = [];
    for (const r of await runs.listForTask(taskId)) {
      for (const e of await runs.events(r.id)) if (!stream || e.stream === stream) out.push(e.data);
    }
    return out;
  }


  /** What the stub saw, per launch: `argv` lines of the shared log. */
  function stubLaunches(): Array<{ pid: number; argv: string[] }> {
    // `claude --version` probes (the harness checks) log an argv line too: only a stream session is a launch
    return readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [{ pid: e.pid, argv: e.argv }] : []));
  }

  async function hostIdOf(runId: string): Promise<string> {
    // The start answers before the launch is done (a bounded spawn): the host's id is written when the launcher returns.
    const end = Date.now() + 10_000;
    for (;;) {
      const run = (await runs.get(runId)) as (Awaited<ReturnType<typeof runs.get>> & { hostId?: string | null }) | null;
      if (run?.hostId) return run.hostId;
      if (Date.now() > end) throw new Error(`run ${runId} has no host`);
      await Bun.sleep(20);
    }
  }

  async function start(id: string): Promise<string> {
    const res = await orchestrator.startTask(id);
    if ("error" in res) throw new Error(res.error);
    return res.runId;
  }

  /** A simulated core restart, NOT a crash: the driver's clients and tailers are dropped (the hosts keep running), then boot runs again in this same process. The real SIGKILL of a core is kill.it.test.ts and the kill-*.it.test.ts files. */
  async function restartCore(opts: { release?: boolean } = {}): Promise<void> {
    driver.__disposeSdkDriverForTest();
    await orchestrator.reconcileOrphans();
    // `markBootReady()` is next in a real boot: a limit the replay found switches accounts only after it.
    if (opts.release !== false) orchestrator.releaseBootLimitSettlements();
  }

  /** The control responses the stub received (permission and plan answers), in order. */
  function answersSeen(): Array<{ behavior?: string; message?: string; interrupt?: boolean; updatedPermissions?: Array<{ mode?: string }> }> {
    return stubIn(readStubLog(STUB_LOG)).flatMap((m) => {
      const r = (m.response as { response?: Record<string, unknown> } | undefined)?.response;
      return m.type === "control_response" && r && typeof r.behavior === "string" ? [r as never] : [];
    });
  }

  function stubTexts(): string {
    return JSON.stringify(readStubLog(STUB_LOG).filter((e) => e.dir === "out"));
  }

  async function trayTexts(taskId: string): Promise<string[]> {
    return ((await tasks.get(taskId))?.backlog ?? []).map((m) => m.text);
  }

  async function messagesOf(taskId: string): Promise<Array<{ id: string; state: string; raw: string; attempts: number }>> {
    const rows = await queuedInputs.listByState(["queued", "sending", "delivered", "uncertain"]);
    return rows.filter((r) => r.taskId === taskId).map((r) => ({ id: r.id, state: r.state, raw: r.raw, attempts: r.attempts }));
  }

  async function enqueueMessageForTest(taskId: string, prompt: string, source: "launch" | "turn" = "launch"): Promise<string> {
    const { enqueueMessage } = await import("./queued-inputs.ts");
    const row = await enqueueMessage({ taskId, harnessId: "claude-code", source, raw: prompt, expanded: prompt });
    if (!row) throw new Error("no task");
    return row.id;
  }

  function hostFilesOf(hostId: string): string[] {
    const dir = path.join(DATA, "hosts");
    return existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith(hostId)) : [];
  }

  async function hostPidOf(hostId: string): Promise<number> {
    const st = registry.readHostState(DATA, hostId);
    if (st.kind !== "ok") throw new Error(`no state file for host ${hostId}`);
    return st.state.host.pid;
  }

  /** Wait until the hanging tool call of a `__stub_hang__` turn is in the transcript. */
  async function untilHanging(id: string): Promise<void> {
    await until(async () => (await eventsOf(id)).some((e) => e.includes("Bash") || e.includes("Read")), 30_000, "the hanging tool call");
  }

  let injectedSeq = 1_000_000;
  const nextSeq = (): number => ++injectedSeq;
  function turnRecord(extra: Record<string, unknown>): never {
    injectedSeq += 1;
    return { seq: injectedSeq, at: Date.now(), k: "turn", uuids: [], ok: true, ...extra } as never;
  }

  /**
   * Wait until a message sent during a turn is carried by the run (its id is in the run's `msgIds`). A test that injects the
   * host's `turn` record right after `sendInput` would otherwise race the fold: a turn that arrives before the message is on
   * the run ends the run the way rule 2 says, and the assertion about rule 3 or 4 would be about a different situation.
   */
  async function untilFolded(session: NonNullable<ReturnType<typeof driver.__sdkSessionForTest>>, taskId: string, raw: string): Promise<void> {
    await until(async () => {
      const row = (await messagesOf(taskId)).find((m) => m.raw === raw);
      return row !== undefined && session.runs.some((r) => r.msgIds.has(row.id));
    }, 10_000, `"${raw}" to be folded into the run`);
  }

  async function forceDisconnect(taskId: string): Promise<void> {
    const client = driver.__sdkSessionForTest(taskId)!.client as unknown as { conn: unknown; endConnection(c: unknown): void; connected: boolean };
    client.endConnection(client.conn);
    await until(async () => !client.connected, 2000, "the connection to drop");
  }

  async function hostPidOfRun(runId: string): Promise<number> {
    return hostPidOf(await hostIdOf(runId));
  }

  function authedFetch(method: string, p: string): Promise<Response> {
    server ??= startApiServer() as unknown as { stop: () => void };
    return fetch(`${BASE}${p}`, { method, headers: { authorization: `Bearer ${API_TOKEN}` } });
  }

  /** The app-wide run-status events of one task, collected until `stop()`. */
  function watchRunStatus(taskId: string): { seen: Array<{ status: string; reason?: string; runId: string }>; stop: () => void } {
    const seen: Array<{ status: string; reason?: string; runId: string }> = [];
    const off = orchestrator.subscribeGlobal((e) => {
      if (e.kind === "run-status" && e.taskId === taskId) seen.push({ status: e.status, ...(e.reason ? { reason: e.reason } : {}), runId: e.runId });
    });
    return { seen, stop: off };
  }

  async function backgroundOf(taskId: string): Promise<{ tasks: Array<{ id: string; ambient: boolean; type: string }>; wakeups: number }> {
    const res = await authedFetch("GET", `/tasks/${taskId}/background-tasks`);
    expect(res.status).toBe(200);
    return (await res.json()) as never;
  }

  /**
   * The state a crash leaves while a trust card is open: the process is gone (the first start's wait ends, and with it the run
   * and the message's tray move a LIVE withdrawal makes), so the database is put back to what it was before: the run `running`
   * and awaiting the answer, the card's message `sending`, the card of this process gone.
   */
  async function crashDuringTrustCard(taskId: string, runId: string): Promise<void> {
    const { db } = await loadDb();
    const { trustCardId } = await import("./claude-cards.ts");
    const savedMessages = db.query("SELECT * FROM queued_inputs WHERE task_id = ?").all(taskId) as Array<Record<string, unknown>>;
    const savedBacklog = (db.query("SELECT backlog FROM tasks WHERE id = ?").get(taskId) as { backlog: string | null }).backlog;
    const { __testing } = await import("./claude-trust.ts");
    __testing.resetWaiters();
    await until(async () => (await runs.get(runId))?.status === "cancelled", 15_000, "the first start's wait to end");
    db.query("DELETE FROM queued_inputs WHERE task_id = ?").run(taskId);
    for (const row of savedMessages) {
      const cols = Object.keys(row);
      db.query(`INSERT INTO queued_inputs (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(cols.map((c) => row[c]) as never[]));
    }
    db.query("UPDATE tasks SET backlog = ? WHERE id = ?").run(savedBacklog, taskId);
    db.query("UPDATE runs SET status = 'running', ended_at = NULL, exit_code = NULL, awaiting_trust = 1 WHERE id = ?").run(runId);
    db.query("UPDATE tasks SET \"column\" = 'running', run_id = ? WHERE id = ?").run(runId, taskId);
    interactions.answerTmuxPrompt(trustCardId(runId), { key: "__external__" });
  }

  /** The card id of a host's request. */
  function cardOfReq(hostId: string, req: string): string {
    return driver.hostCardId(hostId, req);
  }

  function permissionAsk(req: string): never {
    return { seq: ++injectedSeq, at: Date.now(), k: "ask", req, kind: "permission", payload: { toolName: "Bash", displayName: "Bash", input: { command: `echo ${req}` } } } as never;
  }

  /** A task that ran one turn and is in Review with its host idle. */
  async function idleTask(name: string): Promise<{ id: string; runId: string; hostId: string; session: NonNullable<ReturnType<typeof driver.__sdkSessionForTest>> }> {
    const id = await newTask(name, "say hello");
    const runId = await start(id);
    await waitColumn(id, "review");
    return { id, runId, hostId: await hostIdOf(runId), session: driver.__sdkSessionForTest(id)! };
  }

  /** A finished background task, as Claude writes it: the line that opens a continuation turn. */
  function appendNotification(session: { tailer: { jsonlPath: string } }, taskTag: string): void {
    writeFileSync(
      session.tailer.jsonlPath,
      readFileSync(session.tailer.jsonlPath, "utf8") +
        JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), content: `<task-notification>\n<task-id>${taskTag}</task-id>\n<status>completed</status>\n<summary>${taskTag} finished</summary>\n</task-notification>` }) +
        "\n",
    );
  }

  async function runningRunOf(taskId: string): Promise<string | null> {
    return (await runs.listForTask(taskId)).find((r) => r.status === "running")?.id ?? null;
  }

  return {
    ROOT, STUB_LOG, CONFIG, DATA, readStubLog, stubIn, pidAlive, readRecords, tasks, runs, queuedInputs, trustSync,
    parseClaudeSignInStatus, claudeLimitsForTest, orchestrator, driver, interactions, registry, promptCardsOf,
    workdir, post, newTask, columnOf, until, waitColumn, eventsOf, stubLaunches, hostIdOf, start, restartCore,
    answersSeen, stubTexts, trayTexts, messagesOf, enqueueMessageForTest, hostFilesOf, hostPidOf, untilHanging,
    nextSeq, turnRecord, untilFolded, forceDisconnect, hostPidOfRun, authedFetch, watchRunStatus, backgroundOf,
    crashDuringTrustCard, cardOfReq, permissionAsk, idleTask, appendNotification, runningRunOf,
  };
}
