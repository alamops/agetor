// POSIX-only test suite (real host processes, shell and bun stubs).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GlobalEvent, Run } from "../shared/types.ts";

// Case K13 (docs/plans/agent-host-claude-sdk.md section 5 ledger, task T81): Stop, delete, archive and a harness switch
// in the middle of a turn, for each of the nine kinds: Claude, Codex, Gemini, Copilot, OpenCode 1.x, OpenCode 2.x, Cursor,
// fx and Antigravity. The per-kind tests of orchestrator-oneshot-host.test.ts, orchestrator-acp-host*.test.ts,
// orchestrator-opencode-server.test.ts and claude-sdk-driver*.test.ts each pin one mechanism on one family; this file runs the
// SAME five assertions over the whole table, on the same stubs, so a kind or a mechanism cannot be left out:
//
//   1. the host is ended: its recorded host and agent pids are gone and the registry says dead (OpenCode 2.x: the session
//      is no longer executing, the orchestrator forgot the turn, and the server this test started is gone with the test);
//   2. its files are removed (`<id>.json`, `.launch`, `.log`, socket);
//   3. the run is settled once: exactly one `run-status` event for it, `cancelled` (a delete may emit none: the row is gone,
//      but never two, and never `succeeded` or `failed`), and the run row says cancelled for Stop, archive and switch;
//   4. no notification: the notification policy (`headlessNotificationFor`) maps every global event of the task to nothing,
//      because a run the user ended is not "Task failed" (its table says "cancelled -> none"); the ledger's "notification
//      once" for a mid-turn stop is therefore one `run-status` and zero OS notifications;
//   5. no process of THIS test is left: `assertNoLeakedHosts` over the test's data folder.
//
// The mechanism's own result is checked too: Stop leaves the card in Ready, archive archives it, delete removes the rows,
// a switch moves the task to the other harness and starts nothing.
//
// Every process here is one this file's orchestrator started on stubs (fixtures/oneshot, cursor, fx, antigravity, claude,
// opencode); nothing signals by name or pattern.

setDefaultTimeout(150_000);

const { rmTestRoot, snapshotTestEnv } = await import("./test-data-dir.ts");
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "k13-")));
const DATA_DIR = path.join(ROOT, "data");
const restoreEnv = snapshotTestEnv([
  "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME", "AGETOR_DATA_DIR",
  "AGETOR_CLAUDE_BIN", "AGETOR_CLAUDE_ARGS", "AGETOR_CLAUDE_DRIVER", "AGETOR_CODEX_BIN", "AGETOR_GEMINI_BIN", "AGETOR_COPILOT_BIN",
  "AGETOR_OPENCODE_BIN", "AGETOR_CURSOR_BIN", "AGETOR_FX_BIN", "AGETOR_ANTIGRAVITY_BIN",
  "AGETOR_CODEX_DRIVER", "AGETOR_GEMINI_DRIVER", "AGETOR_COPILOT_DRIVER", "AGETOR_OPENCODE_DRIVER", "AGETOR_CURSOR_DRIVER",
  "AGETOR_FX_DRIVER", "AGETOR_ANTIGRAVITY_DRIVER", "AGETOR_OPENCODE_TRANSPORT", "AGETOR_OPENCODE_SERVER_HOST", "AGETOR_HARNESS_AUTO_ENABLE",
  "ONESHOT_STUB_LOG", "ONESHOT_STUB_STATE_DIR", "CLAUDE_STUB_LOG", "CLAUDE_STUB_STEP_MS",
  "CURSOR_FAKE_SCENARIO", "CURSOR_FAKE_CAPTURE", "FX_FAKE_SCENARIO", "FX_FAKE_CAPTURE_FILE", "AGY_STUB_LOG", "AGY_STUB_SCENARIO", "AGY_STUB_VERSION",
  "FAKE_OC_BUN", "FAKE_OC_SPEED", "FAKE_OC_HEARTBEAT_MS", "AGETOR_HOST_STATE_CHECK_MS",
]);
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.COPILOT_HOME = path.join(ROOT, "copilot-home");
process.env.AGETOR_DATA_DIR = DATA_DIR;
for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, DATA_DIR]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}"); // an account that has been used: the login pre-flight reads it
for (const k of ["CLAUDE", "CODEX", "GEMINI", "COPILOT", "OPENCODE", "CURSOR", "FX", "ANTIGRAVITY"]) delete process.env[`AGETOR_${k}_DRIVER`];
delete process.env.AGETOR_OPENCODE_TRANSPORT;
process.env.AGETOR_HARNESS_AUTO_ENABLE = "0";
process.env.AGETOR_CLAUDE_ARGS = "";
// A host whose `<id>.json` is gone ends itself at its next check; none of these cases takes the file away.
process.env.AGETOR_HOST_STATE_CHECK_MS = "600000";

const toolDir = path.join(ROOT, "bin");
const WORK = realpathSync(mkdtempSync(path.join(ROOT, "work-")));
mkdirSync(toolDir, { recursive: true });
const STUB_LOG = path.join(ROOT, "oneshot.log");
const CLAUDE_LOG = path.join(ROOT, "claude.log");
writeFileSync(STUB_LOG, "");
process.env.ONESHOT_STUB_LOG = STUB_LOG;
process.env.ONESHOT_STUB_STATE_DIR = path.join(ROOT, "oneshot-state");
process.env.CLAUDE_STUB_LOG = CLAUDE_LOG;
process.env.CLAUDE_STUB_STEP_MS = "60";

const { writeOneshotShim } = await import("./fixtures/oneshot/index.ts");
const { claudeStubPath } = await import("./fixtures/claude/index.ts");
process.env.AGETOR_CLAUDE_BIN = claudeStubPath();
process.env.AGETOR_CODEX_BIN = writeOneshotShim(toolDir, "codex");
process.env.AGETOR_GEMINI_BIN = writeOneshotShim(toolDir, "gemini");
process.env.AGETOR_COPILOT_BIN = writeOneshotShim(toolDir, "copilot");
const OPENCODE1_BIN = writeOneshotShim(toolDir, "opencode1");

/** A CLI shim: answers the version and help probes, runs the ACP stub for `acp`, and fails anything else. */
function writeShim(name: string, stub: string, help: string): string {
  const file = path.join(toolDir, name);
  writeFileSync(
    file,
    `#!/bin/sh\ncase "$1" in\n  --version) echo "2026.05.01"; exit 0;;\n  --help) echo "${help}"; exit 0;;\nesac\nfor a in "$@"; do\n  if [ "$a" = "acp" ]; then exec "${process.execPath}" "${stub}" "$@"; fi\ndone\nexit 1\n`,
  );
  chmodSync(file, 0o755);
  return file;
}
process.env.AGETOR_CURSOR_BIN = writeShim("cursor-agent", path.resolve(import.meta.dir, "fixtures/cursor/acp-stub.ts"), "cursor agent");
process.env.AGETOR_FX_BIN = writeShim("fx", path.resolve(import.meta.dir, "fixtures/fx/acp-stub.ts"), "coding agent");
const AGY = path.join(toolDir, "agy");
writeFileSync(AGY, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts")}" "$@"\n`);
chmodSync(AGY, 0o755);
process.env.AGETOR_ANTIGRAVITY_BIN = AGY;
process.env.AGY_STUB_VERSION = "1.5.22";
// OpenCode 2.x: the fake server, hosted as a child of this process (the harness's own `bin` names the stub).
const OC2_BIN = path.resolve(import.meta.dir, "fixtures/opencode/stub-opencode.sh");
process.env.AGETOR_OPENCODE_SERVER_HOST = "direct";
process.env.FAKE_OC_BUN = process.execPath;
process.env.FAKE_OC_SPEED = "0.1";
process.env.FAKE_OC_HEARTBEAT_MS = "2000";

const dbm = await import("./db.ts");
const { dataDir: DATA } = await import("./db-path.ts"); // the folder the shared db.ts singleton really uses
const orch = await import("./orchestrator.ts");
const driver = await import("./claude-sdk-driver.ts");
const registry = await import("./host/registry.ts");
const { hostPaths } = await import("./host/paths.ts");
const { pidAlive } = await import("./host/host-test-util.ts");
const { assertNoLeakedHosts } = await import("../test-host-sweep.ts");
const { headlessNotificationFor } = await import("./notification-events.ts");
const interactions = await import("./interactions.ts");
const serverMod = await import("./opencode-server.ts");
const hubMod = await import("./opencode-hub.ts");
const http = await import("./opencode-http.ts");
const { FAKE_OC_MARKERS } = await import("./fixtures/opencode/fake-serve.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { readStubLog, stubIn } = await import("./fixtures/claude/index.ts");
const restoreHarnesses = snapshotHarnessState();
driver.__setHostEnvForTest({ AGETOR_HOST_STATE_CHECK_MS: "600000", AGETOR_HOST_TERM_WAIT_MS: "500", AGETOR_HOST_PIPE_DRAIN_MS: "500", AGETOR_HOST_EXIT_FLUSH_MS: "500" });

// -- what the orchestrator announced ------------------------------------------------------------------------------------

const seen: GlobalEvent[] = [];
let unsubscribe: (() => void) | null = null;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  for (const k of ["claude-code", "codex", "gemini", "copilot", "cursor", "fx", "antigravity"]) dbm.harnesses.setEnabled(k, true);
  // The other kind a switch moves a task to: a second Codex account, so no case switches to itself.
  dbm.harnesses.insert({ id: "k13-codex-alt", kind: "codex", label: "Codex (K13 alt)" });
  dbm.harnesses.setEnabled("k13-codex-alt", true);
  // The OpenCode 1.x cases run on a harness whose binary is the one-shot stub, which reports a 1.x version.
  dbm.harnesses.insert({ id: "k13-opencode-1x", kind: "opencode", label: "OpenCode 1.x (K13)", bin: OPENCODE1_BIN });
  dbm.harnesses.setEnabled("k13-opencode-1x", true);
  unsubscribe = orch.subscribeGlobal((ev) => { seen.push(ev); });
  interactions.__testing.reset();
  // The OpenCode 2.x driver: servers adopted, orphans reconciled, then the wake handler (boot order).
  await serverMod.adoptOpencodeServers();
  await orch.reconcileOrphans();
  orch.startOpencodeServerDriver();
});

const taskIds: string[] = [];
const oc2Harnesses: string[] = [];

if (!AGETOR_WINDOWS_SKIP) afterEach(async () => {
  orch.__resetLaunchFreezeForTest();
  // A case that failed half way must not leave a `running` run for the next case's boot-time scans, nor a process behind.
  for (const id of taskIds.splice(0)) {
    for (const r of dbm.runs.listForTask(id)) if (r.status === "running") await orch.cancelRun(r.id).catch(() => undefined);
    await orch.deleteTask(id).catch(() => undefined);
  }
  for (const id of oc2Harnesses.splice(0)) await serverMod.stopOpencodeServer(id).catch(() => undefined);
  interactions.__testing.reset();
  assertNoLeakedHosts(ROOT);
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  unsubscribe?.();
  orch.stopOpencodeServerDriver();
  hubMod.closeOpencodeHub();
  hubMod.__forTest.resetBackoff();
  driver.__disposeSdkDriverForTest();
  for (const id of await registry.listHosts(DATA).then((l) => l.map((h) => h.id)).catch(() => [] as string[])) {
    await registry.stopHost(DATA, id, { force: true }).catch(() => undefined);
  }
  await orch.stopAllOnQuit({ waitMs: 2000 }).catch(() => undefined);
  for (const id of oc2Harnesses.splice(0)) await serverMod.stopOpencodeServer(id).catch(() => undefined);
  serverMod.__forTest.reapDirect();
  serverMod.__forTest.forget();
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

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 30_000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor: ${what} not met within ${timeoutMs}ms`);
}

// -- one table row per kind: how to start a turn that stays open on its agent until something ends it --------------------

interface Started {
  taskId: string;
  runId: string;
  /** The harness the task runs on, when the case makes one per run. */
  harness?: string;
}
interface KindCase {
  /** The label of the case. */
  name: string;
  /** The harness id the task runs on. */
  harness: string;
  /** Hosted by `host/` (every kind but OpenCode 2.x, whose agent is a server the harness shares). */
  hosted: boolean;
  /** Begin a turn and return once the agent has the prompt and is working on it. */
  start(): Promise<Started>;
}

async function createTask(agent: string, prompt: string, extra: Partial<Parameters<typeof orch.createTask>[0]> = {}): Promise<string> {
  const created = await orch.createTask({ title: `k13 ${agent}`, prompt, agent, workdir: WORK, isolation: "none", taskType: "task", ...extra });
  if ("error" in created) throw new Error(created.error);
  taskIds.push(created.task.id);
  return created.task.id;
}
async function startRun(taskId: string): Promise<string> {
  const started = await orch.startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  if (!("runId" in started)) throw new Error("no runId");
  return started.runId;
}
const oneshotInvocations = (): string[] =>
  readFileSync(STUB_LOG, "utf8").split("\n").filter(Boolean).map((l) => { const j = JSON.parse(l) as { argv: string[]; stdin: string }; return `${j.stdin}\u0000${j.argv.join(" ")}`; });

/** A one-shot kind: the stub hangs on `__stub_hang__` until it is ended. */
function oneshotCase(kind: "codex" | "gemini" | "copilot" | "opencode"): KindCase {
  const harness = kind === "opencode" ? "k13-opencode-1x" : kind;
  return {
    name: kind === "opencode" ? "OpenCode 1.x" : kind[0]!.toUpperCase() + kind.slice(1),
    harness,
    hosted: true,
    async start() {
      const marker = `k13-${kind}-${crypto.randomUUID().slice(0, 8)}`;
      const taskId = await createTask(harness, `${marker} __stub_hang__`);
      const runId = await startRun(taskId);
      await waitFor(() => oneshotInvocations().some((p) => p.includes(marker)), 30_000, `the ${kind} stub to receive the prompt`);
      return { taskId, runId };
    },
  };
}

/** An ACP kind: the stub holds the turn open (the scenario variables name how). */
function acpCase(kind: "cursor" | "fx" | "antigravity"): KindCase {
  const hold = {
    cursor: { capture: "CURSOR_FAKE_CAPTURE", env: { CURSOR_FAKE_SCENARIO: "hold" } as Record<string, string>, mode: null as string | null, name: "Cursor" },
    fx: { capture: "FX_FAKE_CAPTURE_FILE", env: { FX_FAKE_SCENARIO: "kill-cancel" }, mode: null, name: "fx" },
    antigravity: { capture: "AGY_STUB_LOG", env: {}, mode: "askAll", name: "Antigravity" },
  }[kind];
  const prompt = kind === "antigravity" ? "agy-hold __stub_permission__ __stub_steerable__[2]" : `${kind}-hold`;
  return {
    name: hold.name,
    harness: kind,
    hosted: true,
    async start() {
      const capture = path.join(toolDir, `capture-${crypto.randomUUID()}.jsonl`);
      writeFileSync(capture, "");
      for (const v of ["CURSOR_FAKE_SCENARIO", "FX_FAKE_SCENARIO", "AGY_STUB_SCENARIO"]) delete process.env[v];
      process.env[hold.capture] = capture;
      for (const [n, v] of Object.entries(hold.env)) process.env[n] = v;
      const taskId = await createTask(kind, prompt, hold.mode !== null ? { mode: hold.mode } : {});
      const runId = await startRun(taskId);
      await waitFor(() => readFileSync(capture, "utf8").includes("session/prompt"), 30_000, `the ${kind} stub to receive the prompt`);
      return { taskId, runId };
    },
  };
}

const claudeCase: KindCase = {
  name: "Claude",
  harness: "claude-code",
  hosted: true,
  async start() {
    dbm.trust.add([WORK], "test"); // a folder Claude was already trusted in: a new one waits for the user's answer first
    const marker = `k13-claude-${crypto.randomUUID().slice(0, 8)}`;
    const taskId = await createTask("claude-code", `${marker} __stub_hang__`, { model: "haiku-4.5", effort: "low", mode: "bypass" });
    const runId = await startRun(taskId);
    await waitFor(() => stubIn(readStubLog(CLAUDE_LOG)).some((m) => JSON.stringify(m).includes(marker)), 30_000, "the Claude stub to receive the prompt");
    // The turn is in its hanging tool call.
    await waitFor(() => dbm.runs.events(runId).some((e) => /Bash|Read/.test(e.data)), 30_000, "the hanging tool call");
    return { taskId, runId };
  },
};

let oc2Seq = 0;
const opencode2Case: KindCase = {
  name: "OpenCode 2.x",
  harness: "opencode-k13-2x",
  hosted: false,
  async start() {
    // A harness of its own per case, so a stopped server never carries over; `afterEach` stops it.
    const id = `opencode-k13-2x-${(oc2Seq += 1)}`;
    dbm.harnesses.insert({ id, kind: "opencode", label: `OpenCode 2.x (${id})`, bin: OC2_BIN });
    dbm.harnesses.setEnabled(id, true);
    oc2Harnesses.push(id);
    const taskId = await createTask(id, `run ${FAKE_OC_MARKERS.slow}`);
    const runId = await startRun(taskId);
    await waitFor(() => dbm.runs.events(runId).some((e) => e.stream === "tool_use"), 30_000, "the tool step");
    return { taskId, runId, harness: id };
  },
};

// The nine kinds the ledger names, in its order.
const KINDS: KindCase[] = [
  claudeCase, oneshotCase("codex"), oneshotCase("gemini"), oneshotCase("copilot"), oneshotCase("opencode"), opencode2Case,
  acpCase("cursor"), acpCase("fx"), acpCase("antigravity"),
];

// -- what a case looks at ------------------------------------------------------------------------------------------------

const MECHANISMS = ["stop", "delete", "archive", "switch"] as const;
type Mechanism = (typeof MECHANISMS)[number];

interface Snapshot {
  hostId: string | null;
  hostPid: number | null;
  agentPid: number | null;
}

async function snapshotOf(k: KindCase, runId: string): Promise<Snapshot> {
  if (!k.hosted) return { hostId: null, hostPid: null, agentPid: null };
  await waitFor(() => (dbm.runs.get(runId) as (Run & { hostId?: string | null }) | null)?.hostId != null, 30_000, "the host id on the run row");
  const hostId = (dbm.runs.get(runId) as Run & { hostId?: string | null }).hostId!;
  let hostPid = 0;
  let agentPid = 0;
  await waitFor(() => {
    const st = registry.readHostState(DATA, hostId);
    if (st.kind !== "ok" || !st.state.agent) return false;
    hostPid = st.state.host.pid;
    agentPid = st.state.agent.pid;
    return true;
  }, 30_000, "the host's state with its agent");
  expect(pidAlive(hostPid)).toBe(true);
  expect(pidAlive(agentPid)).toBe(true);
  return { hostId, hostPid, agentPid };
}

function hostFilesOf(hostId: string): string[] {
  const p = hostPaths(DATA, hostId);
  return [p.launch, p.state, p.log, p.sock].filter((f) => existsSync(f));
}

async function endIt(how: Mechanism, taskId: string, runId: string): Promise<void> {
  switch (how) {
    case "stop":
      expect(await orch.cancelRun(runId)).toBe(true);
      return;
    case "delete":
      await orch.deleteTask(taskId);
      return;
    case "archive": {
      const archived = await orch.archiveTask(taskId, { force: true, stopRun: true, awaitTeardown: true });
      if ("error" in archived) throw new Error(archived.error);
      return;
    }
    case "switch": {
      const before = dbm.tasks.get(taskId)!;
      const after = dbm.tasks.update(taskId, { agent: "k13-codex-alt" })!;
      await orch.reconcileTaskSession(taskId, before, after);
    }
  }
}

/**
 * Regressions this table found and the product now keeps fixed (each was a red cell before its fix; `title` names the finding).
 *   F-K13-1  a harness switch ended the live turn's host without marking the run cancelled: the run was saved `failed` (exit 1
 *            or 130) and the policy raised "Task failed" for a task the user switched (section 7.2: "run cancelled").
 *            Fixed in `reconcileTaskSessionNow`, which now marks the task's active handles cancelled as Stop does.
 *   F-K13-2  deleting a task whose turn was live saved the run `failed` and emitted a `run-status` `failed` (and a column
 *            move) for the task that was going away. Fixed in `deleteTask`, same mark.
 *   F-K12-1  a run Stop all and quit marked cancelled itself was announced a second time by its own done handler. Fixed in
 *            `stopAllOnQuit`: a run whose agent still settles itself is not announced by the sweep.
 */
function findingOf(k: KindCase, how: Mechanism): string | null {
  if (how === "switch" && k.hosted) return "F-K13-1";
  if (how === "delete" && k.hosted) return "F-K13-2";
  return null;
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("K13: a turn in progress ends cleanly, for each mechanism and each kind", () => {
  for (const k of KINDS) {
    for (const how of MECHANISMS) {
      const finding = findingOf(k, how);
      test(`${finding ? `${finding}: ` : ""}${k.name} × ${how}: the host is ended, its files are gone, the run settles once, nobody is notified, no process is left`, async () => {
        const { taskId, runId, harness: ownHarness } = await k.start();
        const harness = ownHarness ?? k.harness;
        const snap = await snapshotOf(k, runId);
        const sessionId = k.hosted ? null : dbm.runs.sessionIdsForTask(taskId, "opencode_session_id")[0]?.sessionId ?? null;
        const mark = seen.length; // the events from here on belong to this case
        if (!k.hosted) {
          // The turn is executing on the shared server before the mechanism.
          const c = ocClient(harness);
          expect(sessionId).not.toBeNull();
          expect(sessionId! in (await c.activeSessions())).toBe(true);
        }

        await endIt(how, taskId, runId);

        // 3. The run: cancelled and saved once (a delete takes the rows with the task).
        if (how === "delete") {
          expect(dbm.tasks.get(taskId)).toBeNull();
          expect(dbm.runs.get(runId)).toBeNull();
        } else {
          await waitFor(() => dbm.runs.get(runId)?.status !== "running", 30_000, "the run to settle");
          expect(dbm.runs.get(runId)?.status).toBe("cancelled");
          expect(dbm.runs.get(runId)?.endedAt).not.toBeNull();
        }
        const task = dbm.tasks.get(taskId);
        if (how === "stop") expect(task?.column).toBe("ready");
        if (how === "archive") expect(task?.archivedAt).not.toBeNull();
        if (how === "switch") {
          expect(task?.agent).toBe("k13-codex-alt");
          expect(dbm.runs.listForTask(taskId)).toHaveLength(1); // the switch starts nothing
        }

        // 1 and 2. The host, its agent and its files (OpenCode 2.x: the session and the turn).
        if (k.hosted) {
          await waitFor(async () => (await registry.hostLiveness(DATA, snap.hostId!)).kind === "dead", 60_000, "the host to be verified dead");
          await waitFor(() => !pidAlive(snap.hostPid!) && !pidAlive(snap.agentPid!), 30_000, "the host and the agent processes to be gone");
          await waitFor(() => hostFilesOf(snap.hostId!).length === 0, 30_000, "the host's files to be removed");
        } else {
          const c = ocClient(harness);
          await waitFor(async () => !(sessionId! in (await c.activeSessions())), 30_000, "the session to stop executing");
          await waitFor(() => orch.__opencodeServerForTest.liveTurns().driving === 0, 30_000, "the turn to be forgotten");
          expect(interactions.listPendingForTask(taskId)).toEqual([]);
        }

        // 3 and 4. One settle, no notification: only this case's events are looked at.
        const mine = seen.slice(mark).filter((ev) => "taskId" in ev && ev.taskId === taskId);
        const settles = mine.filter((ev): ev is Extract<GlobalEvent, { kind: "run-status" }> => ev.kind === "run-status" && ev.runId === runId);
        if (how === "delete") {
          expect(settles.length).toBeLessThanOrEqual(1);
          for (const s of settles) expect(s.status).toBe("cancelled");
        } else {
          expect(settles.map((s) => s.status)).toEqual(["cancelled"]);
        }
        const lookup = () => ({ title: "k13", agent: harness });
        for (const ev of mine) expect(headlessNotificationFor(ev, lookup)).toBeNull();

        // The OpenCode 2.x server belongs to the harness and may outlive a turn; this case started it, so it ends with the case.
        if (!k.hosted) {
          const statePath = serverMod.__forTest.statePath(harness);
          const serverPid = existsSync(statePath) ? (JSON.parse(readFileSync(statePath, "utf8")) as { hostPid?: number }).hostPid ?? null : null;
          await serverMod.stopOpencodeServer(harness).catch(() => undefined);
          if (serverPid !== null) await waitFor(() => !pidAlive(serverPid), 30_000, "the OpenCode server this case started to be gone");
        }

        // 5. Nothing of this test's data folder is still running (the sweep ends and reports a leak, so it is also the last word).
        assertNoLeakedHosts(ROOT);
      });
    }
  }
});

/** The HTTP client of the server a harness runs (the session ids are the fake server's own). */
function ocClient(harnessId: string): ReturnType<typeof http.createOpencodeClient> {
  const h = serverMod.getOpencodeServer(harnessId);
  if (!h) throw new Error(`no OpenCode server is running for ${harnessId}`);
  return http.createOpencodeClient({ url: h.url, password: h.password });
}

// -- K12: ten tasks running, "Stop all and quit" -------------------------------------------------------------------------
//
// orchestrator-stop-all.test.ts pins the bound, the forced end, the identity checks and one task. This is the case the
// ledger names: ten live turns of every kind at once, ended by ONE `stopAllOnQuit`, with what waits in a queue going to the
// tray and nobody told that a task "failed".

describe.skipIf(AGETOR_WINDOWS_SKIP)("K12: ten tasks running, Stop all and quit", () => {
  test("F-K12-1 (a run Stop all marks cancelled is announced once, not again by its own done handler): every turn of the ten is cancelled once, its card is Ready, what waited goes to the tray, every host and its files are gone, nobody is notified", async () => {
    const cases = [...KINDS, oneshotCase("codex")]; // the nine kinds and a second Codex: ten turns
    const started: Array<{ k: KindCase; taskId: string; runId: string; harness: string; snap: Snapshot }> = [];
    for (const k of cases) {
      const s = await k.start();
      started.push({ k, taskId: s.taskId, runId: s.runId, harness: s.harness ?? k.harness, snap: await snapshotOf(k, s.runId) });
    }
    expect(started).toHaveLength(10);
    // A message that waits for the turn of a Codex task: Stop all puts it in the tray, never in a new turn.
    const codex = started.find((s) => s.k.name === "Codex")!;
    const sent = await orch.sendInput(codex.runId, "k12-waiting-message");
    expect(sent.delivered).toBe(true);
    const mark = seen.length;

    // The quit path freezes launches first (headless.ts, index.ts): a follow-up that waits must go to the tray, not start a turn.
    await orch.freezeLaunches();
    const res = await orch.stopAllOnQuit();
    expect(res.tasksStopped + res.runsMarkedCancelled).toBeGreaterThanOrEqual(10);

    for (const s of started) {
      await waitFor(() => dbm.runs.get(s.runId)?.status !== "running", 30_000, `${s.k.name}: the run to settle`);
      expect(dbm.runs.get(s.runId)?.status, s.k.name).toBe("cancelled");
      expect(dbm.tasks.get(s.taskId)?.column, s.k.name).toBe("ready");
      expect(dbm.runs.listForTask(s.taskId), s.k.name).toHaveLength(1); // nothing started again
    }
    expect((dbm.tasks.get(codex.taskId)?.backlog ?? []).map((m) => m.text)).toContain("k12-waiting-message");
    expect(await (await import("./queued-inputs.ts")).listAllForTask(codex.taskId).then((l) => l.filter((m) => m.state === "queued" || m.state === "sending"))).toEqual([]);
    orch.__resetLaunchFreezeForTest(); // the process of the test lives on; production's freeze is terminal

    for (const s of started) {
      if (s.snap.hostId === null) continue;
      await waitFor(async () => (await registry.hostLiveness(DATA, s.snap.hostId!)).kind === "dead", 60_000, `${s.k.name}: the host to be verified dead`);
      await waitFor(() => !pidAlive(s.snap.hostPid!) && !pidAlive(s.snap.agentPid!), 30_000, `${s.k.name}: the host and agent processes to be gone`);
      await waitFor(() => hostFilesOf(s.snap.hostId!).length === 0, 30_000, `${s.k.name}: the host files to be removed`);
    }

    const ours = new Set(started.map((s) => s.taskId));
    const mine = seen.slice(mark).filter((ev) => "taskId" in ev && ours.has(ev.taskId));
    for (const ev of mine) expect(headlessNotificationFor(ev, () => ({ title: "k12" }))).toBeNull();

    for (const s of started) if (!s.k.hosted) await serverMod.stopOpencodeServer(s.harness).catch(() => undefined);
    assertNoLeakedHosts(ROOT);

    // Last, so the rest of the case is proved first: each run is settled once.
    for (const s of started) {
      const settles = mine.filter((ev) => ev.kind === "run-status" && ev.runId === s.runId).map((ev) => (ev as { status: string }).status);
      expect(settles, s.k.name).toEqual(["cancelled"]);
    }
  }, 170_000);
});
