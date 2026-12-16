// T81: the shared setup of host/lifecycle*.it.test.ts (docs/plans/agent-host-claude-sdk.md section 7.2): environment pinned to a
// temp root, the six states of a Claude host, the mechanisms. Imported by the test files; it has no tests of its own.

export const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GlobalEvent } from "../../shared/types.ts";
import { rmTestRoot, snapshotTestEnv } from "../test-data-dir.ts";

// Both lifecycle files share this module's one instance in a `bun test` process of several files: everything a file needs
// again after the one before it cleaned up is in `pinEnv` or `installHooks`, never only at the top level here.

export const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "lc-")));
const DATA_DIR = path.join(ROOT, "data");
const CONFIG = path.join(ROOT, "claude-config");
const ALT_CONFIG = path.join(ROOT, "claude-config-alt");
const STUB_LOG = path.join(ROOT, "stub.log");
const HOLD = path.join(ROOT, "hold-host");
const PRELOAD = path.join(ROOT, "hold-preload.ts");
const restoreEnv = snapshotTestEnv([
  "AGETOR_DATA_DIR", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_ARGS",
  "AGETOR_HARNESS_AUTO_ENABLE", "AGETOR_CLAUDE_BIN", "AGETOR_HOST_STATE_CHECK_MS",
]);
const { claudeStubPath, readStubLog, stubIn } = await import("../fixtures/claude/index.ts");
function pinEnv(): void {
  for (const d of [DATA_DIR, CONFIG, ALT_CONFIG, path.join(ROOT, "home"), path.join(ROOT, "codex")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(CONFIG, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
  writeFileSync(path.join(ALT_CONFIG, ".claude.json"), "{}");
  process.env.AGETOR_DATA_DIR = DATA_DIR;
  process.env.HOME = path.join(ROOT, "home");
  process.env.CLAUDE_CONFIG_DIR = CONFIG;
  process.env.CODEX_HOME = path.join(ROOT, "codex");
  process.env.CLAUDE_STUB_LOG = STUB_LOG;
  process.env.CLAUDE_STUB_STEP_MS = "60";
  delete process.env.AGETOR_CLAUDE_DRIVER;
  process.env.AGETOR_CLAUDE_ARGS = "";
  process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
  process.env.AGETOR_HOST_STATE_CHECK_MS = "600000"; // a host whose `.json` is held away must not end itself meanwhile
  process.env.AGETOR_CLAUDE_BIN = claudeStubPath(); // never the installed `claude`: `restoreEnv` takes this back after each file
  // A host process that waits for a file before it does anything (BUN_OPTIONS=--preload): the "host starting" state.
  writeFileSync(PRELOAD, `import { existsSync } from "node:fs";\nwhile (existsSync(${JSON.stringify(HOLD)})) await Bun.sleep(20);\n`);
}
pinEnv();
const { pidAlive } = await import("./host-test-util.ts");
// `db.ts` is the synchronous module tests keep (production code may not import it, and this file is not a `.test.ts`): the test
// file imports it after this module has pinned the environment and hands it over here.
// (typed from the caller's module, so the guard that scans for imports of it has nothing to find here.)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let dbm!: any;
export function bindDb(m: unknown): void {
  dbm = m;
}
const { dataDir: DATA } = await import("../db-path.ts"); // the folder the shared db.ts singleton really uses
const orch = await import("../orchestrator.ts");
const driver = await import("../claude-sdk-driver.ts");
const { claudeLimits } = await import("../claude-sdk-options.ts");
const interactions = await import("../interactions.ts");
const registry = await import("./registry.ts");
const { hostPaths } = await import("./paths.ts");
const { assertNoLeakedHosts } = await import("../../test-host-sweep.ts");
const { headlessNotificationFor } = await import("../notification-events.ts");
const { listAllForTask } = await import("../queued-inputs.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const restoreHarnesses = snapshotHarnessState();

export const FAST_HOST = { AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" };
driver.__setHostEnvForTest(FAST_HOST);

export const seen: GlobalEvent[] = [];
let unsubscribe: (() => void) | null = null;
export const taskIds: string[] = [];
export const resume: number[] = []; // hosts this file froze: continued (or killed) by pid at the end of every test

/** Registers the hooks of one test file: one set per file, so every file leaves nothing behind. */
export function installHooks(): void {
  setDefaultTimeout(150_000); // per file: a call at this module's top level would reach only the file that loaded it first
  beforeAll(async () => {
    pinEnv();
    driver.__setHostEnvForTest(FAST_HOST);
    // A second Claude account: the harness a switch moves a task to (a change of harness drops the session, whatever the kind).
    if (!dbm.harnesses.get("lc-claude-alt")) dbm.harnesses.insert({ id: "lc-claude-alt", kind: "claude-code", label: "Claude (lifecycle alt)", home: ALT_CONFIG });
    dbm.harnesses.setEnabled("lc-claude-alt", true);
    dbm.harnesses.setEnabled("claude-code", true);
    unsubscribe = orch.subscribeGlobal((ev) => { seen.push(ev); });
    await orch.reconcileOrphans();
  });

  // A cell that failed half way must leave nothing to the next one: no running run for a boot scan, no frozen host, no process.
  beforeEach(() => {
    rmSyncQuiet(HOLD);
    driver.__setHostEnvForTest(FAST_HOST);
  });

  afterEach(async () => {
    rmSyncQuiet(HOLD);
    for (const pid of resume.splice(0)) {
      try { process.kill(pid, "SIGCONT"); } catch { /* gone */ }
    }
    for (const id of taskIds.splice(0)) {
      for (const r of dbm.runs.listForTask(id)) if (r.status === "running") await orch.cancelRun(r.id).catch(() => undefined);
      await orch.deleteTask(id).catch(() => undefined);
    }
    assertNoLeakedHosts(ROOT);
  });

  afterAll(async () => {
    unsubscribe?.();
    driver.__disposeSdkDriverForTest();
    for (const id of await registry.listHosts(DATA).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
      await registry.stopHost(DATA, id, { force: true }).catch(() => undefined);
    }
    restoreHarnesses();
    restoreEnv();
    let leak: unknown = null;
    try {
      assertNoLeakedHosts(ROOT);
    } catch (e) {
      leak = e;
    }
    rmTestRoot(ROOT, DATA);
    if (leak) throw leak;
  });
}

export function rmSyncQuiet(file: string): void {
  try {
    require("node:fs").rmSync(file, { force: true });
  } catch {
    /* gone */
  }
}

export async function until(check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

// -- making the six situations --------------------------------------------------------------------------------------------

export type State = "A" | "B" | "C" | "D" | "E" | "F";
export const STATE_NAMES: Record<State, string> = {
  A: "A turn running", B: "B question open", C: "C turn over, background work", D: "D idle Claude host", E: "E host starting", F: "F host unknown",
};
export const STATES = Object.keys(STATE_NAMES) as State[];

export interface Cell {
  state: State;
  taskId: string;
  runId: string;
  hostId: string;
  /** Null in E: the host has no state file yet. */
  hostPid: number | null;
  agentPid: number | null;
  workdir: string;
}

export function workdir(name: string): string {
  const d = realpathSync(mkdtempSync(path.join(ROOT, `${name}-`)));
  dbm.trust.add([d], "test"); // a folder Claude was already trusted in: a new one waits for the user's answer first
  return d;
}

export async function createTask(prompt: string, mode: string | null): Promise<{ id: string; dir: string }> {
  const dir = workdir("w");
  const created = await orch.createTask({ title: `lc ${prompt.slice(0, 20)}`, prompt, agent: "claude-code", workdir: dir, isolation: "none", model: "haiku-4.5", effort: "low", mode });
  if ("error" in created) throw new Error(created.error);
  taskIds.push(created.task.id);
  return { id: created.task.id, dir };
}

export async function startRun(id: string): Promise<string> {
  const res = await orch.startTask(id);
  if ("error" in res) throw new Error(res.error);
  return res.runId;
}

export const hostIdOf = async (runId: string): Promise<string> => {
  await until(() => (dbm.runs.get(runId) as { hostId?: string | null } | null)?.hostId != null, 20_000, "the host id on the run row");
  return (dbm.runs.get(runId) as { hostId: string }).hostId;
};

export function readPids(hostId: string): { hostPid: number; agentPid: number | null } | null {
  const st = registry.readHostState(DATA, hostId);
  if (st.kind !== "ok") return null;
  return { hostPid: st.state.host.pid, agentPid: st.state.agent?.pid ?? null };
}

export function hostFilesOf(hostId: string): string[] {
  const p = hostPaths(DATA, hostId);
  return [p.launch, p.state, p.log, p.sock].filter((f) => existsSync(f));
}

export function stubLaunches(): Array<{ pid: number }> {
  return readStubLog(STUB_LOG).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [{ pid: e.pid }] : []));
}

/** The host's processes are one tree under a state file: the host's pid and the agent's pid, both alive. */
export async function withPids(c: Omit<Cell, "hostPid" | "agentPid">): Promise<Cell> {
  let pids: { hostPid: number; agentPid: number | null } | null = null;
  await until(() => {
    pids = readPids(c.hostId);
    return pids !== null && pids.agentPid !== null;
  }, 30_000, "the host's state with its agent");
  const got = pids as unknown as { hostPid: number; agentPid: number };
  expect(pidAlive(got.hostPid)).toBe(true);
  expect(pidAlive(got.agentPid)).toBe(true);
  return { ...c, hostPid: got.hostPid, agentPid: got.agentPid };
}

export async function setup(state: State, extra: { queued?: string } = {}): Promise<Cell> {
  const marker = `lc-${state}-${crypto.randomUUID().slice(0, 8)}`;
  if (state === "E") {
    // The host process is spawned and held before it reads its launch file.
    writeFileSync(HOLD, "");
    driver.__setHostEnvForTest({ ...FAST_HOST, BUN_OPTIONS: `--preload ${PRELOAD}` });
    const { id, dir } = await createTask(`${marker} start me`, "bypass");
    const runId = await startRun(id);
    // The launch file names the task; no state file exists while the host waits.
    let hostId = "";
    await until(() => {
      const hostsDir = path.join(DATA, "hosts");
      if (!existsSync(hostsDir)) return false;
      for (const f of readdirSync(hostsDir)) {
        if (!f.endsWith(".launch")) continue;
        try {
          if ((JSON.parse(readFileSync(path.join(hostsDir, f), "utf8")) as { taskId?: string }).taskId === id) { hostId = f.slice(0, -".launch".length); return true; }
        } catch { /* being written */ }
      }
      return false;
    }, 20_000, "the held host's launch file");
    expect(registry.readHostState(DATA, hostId).kind).not.toBe("ok");
    expect(dbm.runs.get(runId)?.status).toBe("running");
    return { state, taskId: id, runId, hostId, hostPid: null, agentPid: null, workdir: dir };
  }
  const prompt = { A: "__stub_hang__", B: "__stub_ask__", C: "__stub_bg_300000__", D: "say hello", F: "__stub_hang__" }[state];
  const { id, dir } = await createTask(`${marker} ${prompt}`, state === "B" ? "ask" : "bypass");
  const runId = await startRun(id);
  const hostId = await hostIdOf(runId);
  if (state === "A" || state === "F") {
    await until(() => stubIn(readStubLog(STUB_LOG)).some((m) => JSON.stringify(m).includes(marker)), 30_000, "the agent to receive the prompt");
    await until(() => dbm.runs.events(runId).some((e: { data: string }) => /Bash|Read/.test(e.data)), 30_000, "the hanging tool call");
  } else if (state === "B") {
    await until(() => interactions.activeAskQuestionsForTask(id).length === 1, 30_000, "the question card");
    if (extra.queued) {
      // A message sent while a question is open waits in the queue until the card is answered (7.4).
      const sent = await orch.sendInput(runId, extra.queued);
      expect(sent.delivered).toBe(true);
      expect((await listAllForTask(id)).find((m) => m.raw === extra.queued)?.state).toBe("queued");
    }
  } else if (state === "C") {
    await until(() => dbm.runs.get(runId)?.status === "succeeded", 30_000, "the turn to end");
    await until(() => driver.__sdkSessionForTest(id)?.tasksNow.some((t) => t.ambient !== true) === true, 20_000, "the host to list the command");
    expect(dbm.tasks.get(id)?.column).toBe("running"); // held: the card stays in Running while the command runs
  } else if (state === "D") {
    await until(() => dbm.runs.get(runId)?.status === "succeeded" && dbm.tasks.get(id)?.column === "review", 30_000, "the turn to end");
    expect(driver.sdkSessionOpen(id)).toBe(true); // the host serves the task and is waiting
  }
  const cell = await withPids({ state, taskId: id, runId, hostId, workdir: dir });
  if (state === "F") {
    // Frozen host, dropped connection: the process is the recorded one, and nobody answers.
    const client = driver.__sdkSessionForTest(id)!.client as unknown as { conn: unknown; endConnection(c: unknown): void; connected: boolean };
    process.kill(cell.hostPid!, "SIGSTOP");
    resume.push(cell.hostPid!);
    client.endConnection(client.conn);
    await until(() => !client.connected, 5_000, "the connection to drop");
    expect(pidAlive(cell.hostPid!)).toBe(true);
    // Not dead, and not alive: unknown.
    const t0 = Date.now();
    await until(async () => (await registry.hostLiveness(DATA, cell.hostId)).kind === "unknown", 60_000, "the registry to say unknown");
  }
  return cell;
}

// -- the mechanisms ----------------------------------------------------------------------------------------------------------

/** What every cell checks about the host once the mechanism is over: the processes, the files, and no leftovers. */
export async function expectHostGone(c: Cell, o: { lazyFiles?: boolean } = {}): Promise<void> {
  await until(async () => (await registry.hostLiveness(DATA, c.hostId)).kind === "dead", 60_000, "the host to be verified dead");
  if (c.hostPid !== null) await until(() => !pidAlive(c.hostPid!), 30_000, "the host process to be gone");
  if (c.agentPid !== null) await until(() => !pidAlive(c.agentPid!), 30_000, "the agent process to be gone");
  if (o.lazyFiles && !process.env.LC_WAIT_FILES) {
    // A host that was frozen (F) is verified dead by a poll: its `.log` and `.sock` are removed about 25 s later (one test of
    // the file, "Delete x F", waits for that). What must be true at once is that no state or launch file is left to be read as a host.
    await until(() => hostFilesOf(c.hostId).every((f) => !/\.(json|launch)$/.test(f)), 30_000, "the state and launch files to be removed");
    return;
  }
  await until(() => hostFilesOf(c.hostId).length === 0, 60_000, "the host's files to be removed");
}

/** Release the held host start (E): the process then reads (or fails to find) its launch file. */
export function releaseHold(): void {
  rmSyncQuiet(HOLD);
}

/**
 * Run `mechanism`, and in E also let go of the held host start. A mechanism that must WAIT for the start (delete: "wait for start,
 * then stop") needs the host to go on; one that cancels the launch (Stop) must not need it. So the hold is released only when the
 * mechanism has not finished on its own after a long poll, and the test then proves the outcome is the same either way.
 */
export async function runMechanism(c: Cell, run: () => Promise<unknown>): Promise<{ waitedForStart: boolean }> {
  const p = run();
  if (c.state !== "E") {
    await p;
    return { waitedForStart: false };
  }
  let done = false;
  void p.then(() => { done = true; }, () => { done = true; });
  const end = Date.now() + 4_000;
  while (!done && Date.now() < end) await Bun.sleep(25);
  const waitedForStart = !done;
  releaseHold();
  await p;
  releaseHold();
  return { waitedForStart };
}

export const taskEvents = (taskId: string, mark: number) => seen.slice(mark).filter((ev) => "taskId" in ev && ev.taskId === taskId);
export const settlesOf = (taskId: string, runId: string, mark: number) =>
  taskEvents(taskId, mark).flatMap((ev) => (ev.kind === "run-status" && ev.runId === runId ? [ev.status] : []));

/** A run the user ended makes no notification (its table: "cancelled -> none"). */
export function expectNoNotification(taskId: string, mark: number): void {
  for (const ev of taskEvents(taskId, mark)) expect(headlessNotificationFor(ev, () => ({ title: "lc" }))).toBeNull();
}

export { claudeStubPath, readStubLog, stubIn, pidAlive, DATA, orch, driver, claudeLimits, interactions, registry, hostPaths, assertNoLeakedHosts, headlessNotificationFor, listAllForTask, DATA_DIR };

