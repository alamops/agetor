// POSIX-only: a real host (a detached process, `launchHost`) runs the T24 fx stub (`bun acp-stub.ts`).
// Windows runs its cross-platform core suites via `bun run test:win`; this file skips explicitly on win32.
//
// What is pinned (docs/plans/agent-host-claude-sdk.md §3.1 "Replaying an ACP log", T51, the fx twin of
// acp-host-transport.test.ts): each replay rule against a REAL host and the stub; the same rows from a
// crashed-and-reattached run as from an uninterrupted one; no cut-off row after a mid-message disconnect; ids that
// depend only on the run and the host record; the host's policy answering a permission request in `yolo` and a card
// in `auto`; a steer and a Stop in the log; the step token never in the host's files; a settled run never starting a
// second auto-resume.
const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "afh-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { fxAcpStubArgv, fxAcpStubEnv, readFxAcpCapture } = await import("./fixtures/fx/acp-stub.ts");
const { db, runs, tasks } = await import("./db.ts");
const { makeTask } = await import("../cli/test-fixtures.ts");
const { appendAndEmit } = await import("./run-emit-queue.ts");
const { readHostLog } = await import("./host/log.ts");
const { hostPaths, newHostId, hostsDir } = await import("./host/paths.ts");
const { readHostState } = await import("./host/registry.ts");
const { HostClient } = await import("./host/client.ts");
const { launchHost } = await import("./host/launcher.ts");
const { makeDataDir, pidAlive, waitUntil } = await import("./host/host-test-util.ts");
const acp = await import("./acp-host-transport.ts");
const fx = await import("./fx-acp.ts");
const { acpMcpServer } = await import("./pipeline-mcp-registration.ts");
const { FX_RECOVERY_STATUS_PREFIX } = await import("../shared/types.ts");
const { isFxRecoveryResumable, parseFxRecoveryPayload } = await import("../shared/fx-recovery.ts");
import type { FxPermissionAnswer } from "./interactions.ts";
import type { FxAgent, FxHandshakeOrders, FxHostAgent, FxMode, FxRegisterPermission } from "./fx-acp.ts";
import type { SpawnedAgent } from "./agent-types.ts";
import type { HostCommand, HostRecord } from "./host/protocol.ts";

const dirs: string[] = [ROOT];
const pids = new Set<number>(); // hosts and agents this file started, ended in afterAll by pid only
const disposers: Array<() => void> = [];

afterAll(() => {
  for (const d of disposers) {
    try {
      d();
    } catch {
      /* already closed */
    }
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  restoreEnv();
  for (const d of dirs) {
    if (d === ROOT) rmTestRoot(ROOT, path.join(ROOT, "data"));
    else rmSync(d, { recursive: true, force: true });
  }
});

const HOST_FAST_ENV = {
  AGETOR_HOST_STATE_CHECK_MS: "600000",
  AGETOR_HOST_TERM_WAIT_MS: "500",
  AGETOR_HOST_PIPE_DRAIN_MS: "500",
  AGETOR_HOST_EXIT_FLUSH_MS: "500",
  AGETOR_HOST_STDIN_CLOSE_GRACE_MS: "500",
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// -- a run's rows ---------------------------------------------------------------------------------------------------

interface Row {
  stream: string;
  data: string;
  lineUuid: string | null;
}

function newRun(taskId?: string): { taskId: string; runId: string } {
  const tid = taskId ?? `task-${crypto.randomUUID()}`;
  const runId = `run-${crypto.randomUUID()}`;
  if (!taskId) tasks.insert(makeTask({ id: tid, runId: null, column: "running" }));
  runs.insert({
    id: runId, taskId: tid, agent: "fx", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null,
    fxSessionId: null, antigravitySessionId: null,
  } as never);
  return { taskId: tid, runId };
}

/** Saves chunks the way the orchestrator's chunk handler does: through the run's emit queue, `INSERT OR IGNORE`. */
function sink(runId: string) {
  const emitted: Array<{ stream: string; data: string; lineUuid: string | undefined }> = [];
  const onChunk = (stream: string, data: string, lineUuid?: string): void => {
    emitted.push({ stream, data, lineUuid });
    void appendAndEmit(
      runId,
      async () => runs.appendEvent(runId, stream as never, data, lineUuid ?? null),
      () => {},
    );
  };
  const flush = async (): Promise<void> => {
    await appendAndEmit(runId, async () => null, () => {});
  };
  return { onChunk, flush, emitted };
}

function rowsOf(runId: string): Row[] {
  return db
    .query<{ stream: string; data: string; lineUuid: string | null }, [string]>(
      `SELECT stream, data, line_uuid AS lineUuid FROM run_events WHERE run_id = ? ORDER BY id ASC`,
    )
    .all(runId);
}

/** Rows with the run id taken out of the ids, so two runs of the same script compare equal. */
function normalized(runId: string): Row[] {
  return rowsOf(runId).map((r) => ({ ...r, lineUuid: r.lineUuid === null ? null : r.lineUuid.split(runId).join("RUN") }));
}

// -- a run on a real host ------------------------------------------------------------------------------------------------

const FIRST_MSG = "msg-first";
const FIRST_TEXT = "hello";
const STEER_MSG = "msg-steer";
const STEER_TEXT = "steer text";

interface Cards {
  list: Array<{ cardId: string; options: string[]; answer: (a: FxPermissionAnswer) => void }>;
  register: FxRegisterPermission;
}

function scriptedCards(): Cards {
  const list: Cards["list"] = [];
  const register: FxRegisterPermission = (args) => {
    let resolve!: (a: FxPermissionAnswer) => void;
    const answer = new Promise<FxPermissionAnswer>((r) => {
      resolve = r;
    });
    list.push({ cardId: args.cardId, options: args.options.map((o) => o.optionId), answer: resolve });
    return { id: args.cardId, answer };
  };
  return { list, register };
}

const stubEnv = (scenario: string, capture: string, extra?: Record<string, string>): Record<string, string> => ({
  PATH: process.env.PATH ?? "",
  ...fxAcpStubEnv({ scenario, capture, ...(extra ? { extra } : {}) }),
});

const steerTextOf = async (msg: string): Promise<string | null> => (msg === FIRST_MSG ? FIRST_TEXT : msg === STEER_MSG ? STEER_TEXT : null);

function hostRecords(dataDir: string, hostId: string): HostRecord[] {
  return readHostLog(hostPaths(dataDir, hostId).log).records;
}

const sentOf = (recs: HostRecord[], method: string) => recs.filter((r) => r.k === "sent" && r.method === method);
const stubReceived = (capture: string, label: string) => readFxAcpCapture(capture).filter((r) => r.label === label);
const stubMethod = (capture: string, method: string) => stubReceived(capture, method);

function hostPid(dataDir: string, hostId: string): number | null {
  const st = readHostState(dataDir, hostId);
  return st.kind === "ok" ? st.state.host.pid : null;
}

interface HostRun {
  dataDir: string;
  taskId: string;
  runId: string;
  hostId: string;
  capture: string;
  agent: FxHostAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: Cards;
  mode: FxMode;
}

interface StartOpts {
  mode?: FxMode;
  effort?: string | null;
  stallMs?: number;
  extra?: Record<string, string>;
  mcpServers?: Parameters<typeof fx.spawnFxOnHost>[0]["mcpServers"];
  pipelineStepTaskId?: string;
  resumeSessionId?: string;
  hostOrdinal?: number;
}

/** `spawnFxOnHost`: the entry point T60 calls. */
async function startOnHost(scenario: string, o: StartOpts = {}): Promise<HostRun> {
  const dataDir = makeDataDir("ah-");
  dirs.push(dataDir);
  const ids = newRun();
  const capture = path.join(dataDir, `cap-${ids.runId}.jsonl`);
  const chunks = sink(ids.runId);
  const cards = scriptedCards();
  const mode = o.mode ?? "yolo";
  const r = await fx.spawnFxOnHost({
    dataDir,
    taskId: ids.taskId,
    runId: ids.runId,
    argv: fxAcpStubArgv(),
    env: stubEnv(scenario, capture, o.extra),
    cwd: dataDir,
    promptText: FIRST_TEXT,
    firstMsg: FIRST_MSG,
    mode,
    effort: o.effort ?? null,
    onChunk: chunks.onChunk,
    steerText: steerTextOf,
    registerPermission: cards.register,
    onSteerDropped: () => true,
    ...(o.mcpServers ? { mcpServers: o.mcpServers } : {}),
    ...(o.pipelineStepTaskId ? { pipelineStepTaskId: o.pipelineStepTaskId } : {}),
    ...(o.resumeSessionId ? { resumeSessionId: o.resumeSessionId } : {}),
    ...(o.hostOrdinal !== undefined ? { hostOrdinal: o.hostOrdinal } : {}),
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
    hostOptions: { hostEnv: { ...HOST_FAST_ENV, AGETOR_HOST_TMP_BASE: dataDir } },
  });
  if (r.outcome !== "ready") throw new Error(`host launch failed: ${r.message}`);
  const state = readHostState(dataDir, r.hostId);
  if (state.kind === "ok") {
    pids.add(state.state.host.pid);
    if (state.state.agent) pids.add(state.state.agent.pid);
  }
  disposers.push(() => r.agent.dispose());
  return { dataDir, ...ids, hostId: r.hostId, capture, agent: r.agent, transport: r.transport, chunks, cards, mode };
}

// -- a host with no driver, and a driver attached to it ---------------------------------------------------------------------

interface Raw {
  dataDir: string;
  hostId: string;
  taskId: string;
  runId: string;
  capture: string;
  mode: FxMode;
  effort: string | null;
  speed: "fast" | "ultrafast" | null;
  resumeSessionId?: string;
  continueRecovery: boolean;
}

interface LaunchOpts {
  mode?: FxMode;
  effort?: string | null;
  speed?: "fast" | "ultrafast" | null;
  resumeSessionId?: string;
  continueRecovery?: boolean;
  frozenVersion?: number;
  taskId?: string;
  extra?: Record<string, string>;
}

async function launchRaw(scenario: string, o: LaunchOpts = {}): Promise<Raw> {
  const dataDir = makeDataDir("ah-");
  dirs.push(dataDir);
  const ids = newRun(o.taskId);
  const capture = path.join(dataDir, `cap-${ids.runId}.jsonl`);
  const mode = o.mode ?? "yolo";
  const effort = o.effort ?? null;
  const speed = o.speed ?? null;
  const continueRecovery = o.continueRecovery === true;
  const frozen = {
    ...fx.freezeFxDriver({
      ...ids,
      cwd: dataDir,
      mode,
      effort,
      speed,
      continueRecovery,
      ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}),
    }),
    ...(o.frozenVersion !== undefined ? { version: o.frozenVersion } : {}),
  };
  const r = await launchHost({
    dataDir,
    mode: "acp",
    taskId: ids.taskId,
    runId: ids.runId,
    argv: fxAcpStubArgv(),
    cwd: dataDir,
    env: stubEnv(scenario, capture, o.extra),
    first: { msg: FIRST_MSG, text: continueRecovery ? "" : FIRST_TEXT },
    driver: frozen,
    acp: { autoReply: fx.fxHostAutoReply(mode), redact: [] },
    idleMs: null,
    hostEnv: { ...HOST_FAST_ENV, AGETOR_HOST_TMP_BASE: dataDir },
  });
  if (r.outcome === "failed") throw new Error(`host launch failed: ${r.message}`);
  if (r.pid !== null) pids.add(r.pid);
  if (r.outcome === "launched") pids.add(r.agent.pid);
  return {
    dataDir, hostId: r.id, ...ids, capture, mode, effort, speed, continueRecovery,
    ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}),
  };
}

interface Attached {
  agent: FxAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: Cards;
  dropped: Array<{ text: string; info: { msg?: string; replayed: boolean } | undefined }>;
}

interface AttachOpts {
  /** Drive another (empty) run from this host's log: the rows go to that run. */
  as?: { taskId: string; runId: string };
  frozenVersion?: number;
  currentVersion?: number;
  stallMs?: number;
  steerText?: (msg: string) => Promise<string | null>;
  source?: (real: ReturnType<typeof acp.hostClientSource>) => ReturnType<typeof acp.hostClientSource>;
  chunks?: ReturnType<typeof sink>;
  driverVersion?: number;
  handshakeOrders?: FxHandshakeOrders;
  mode?: FxMode;
}

async function attach(h: Raw, o: AttachOpts = {}): Promise<Attached> {
  const ids = o.as ?? { taskId: h.taskId, runId: h.runId };
  const chunks = o.chunks ?? sink(ids.runId);
  const cards = scriptedCards();
  const dropped: Attached["dropped"] = [];
  const mode = o.mode ?? h.mode;
  const frozen = {
    ...fx.freezeFxDriver({
      ...ids, cwd: h.dataDir, mode, effort: h.effort, speed: h.speed, continueRecovery: h.continueRecovery,
      ...(h.resumeSessionId !== undefined ? { resumeSessionId: h.resumeSessionId } : {}),
    }),
    ...(o.frozenVersion !== undefined ? { version: o.frozenVersion } : {}),
  };
  const plain = acp.hostClientSource(new HostClient({ dataDir: h.dataDir, id: h.hostId }), { dataDir: h.dataDir, id: h.hostId }, {});
  const real = o.source ? o.source(plain) : undefined;
  const made = await acp.createAcpHostTransport({
    dataDir: h.dataDir,
    taskId: ids.taskId,
    runId: ids.runId,
    currentDriverVersion: o.currentVersion ?? fx.FX_ACP_DRIVER_VERSION,
    driver: frozen,
    how: { attach: { hostId: h.hostId, acp: { autoReply: fx.fxHostAutoReply(mode) } } },
    steerText: o.steerText ?? steerTextOf,
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
    ...(real ? { source: real } : {}),
  });
  if (made.outcome !== "ready") throw new Error(`attach failed: ${made.message}`);
  const agent = fx.spawnFxViaAcp({
    taskId: ids.taskId,
    runId: ids.runId,
    cwd: h.dataDir,
    promptText: h.continueRecovery ? "" : FIRST_TEXT,
    mode,
    effort: h.effort,
    speed: h.speed,
    continueRecovery: h.continueRecovery,
    ...(h.resumeSessionId !== undefined ? { resumeSessionId: h.resumeSessionId } : {}),
    onChunk: chunks.onChunk,
    transport: made.transport,
    registerPermission: cards.register,
    onSteerDropped: (text, info) => {
      dropped.push({ text, info });
      return true;
    },
    ...(o.driverVersion !== undefined ? { driverVersion: o.driverVersion } : {}),
    ...(o.handshakeOrders ? { handshakeOrders: o.handshakeOrders } : {}),
  });
  disposers.push(() => made.transport.dispose());
  return { agent, transport: made.transport, chunks, cards, dropped };
}

/** The turn's end, then the end of the replay, then the saves. */
async function finish(x: { agent: SpawnedAgent; transport: InstanceType<typeof acp.AcpHostTransport>; chunks: ReturnType<typeof sink> }): Promise<number> {
  const code = await x.agent.done;
  await waitUntil(() => !x.transport.replaying, 10_000, "the replay to end");
  await x.chunks.flush();
  return code;
}

interface Live extends Raw {
  rows: Row[];
  code: number;
}

/** A whole turn on a real host, attached by the same path a restarted core takes. */
async function liveRun(scenario: string, o: LaunchOpts = {}): Promise<Live> {
  const h = await launchRaw(scenario, o);
  const a = await attach(h);
  const code = await finish(a);
  a.transport.dispose();
  return { ...h, rows: normalized(h.runId), code };
}

const liveCache = new Map<string, Promise<Live>>();
const live = (scenario: string, o: LaunchOpts = {}): Promise<Live> => {
  const key = `${scenario}|${JSON.stringify(o)}`;
  let p = liveCache.get(key);
  if (!p) {
    p = liveRun(scenario, o);
    liveCache.set(key, p);
  }
  return p;
};

// -- a record source driven by the test --------------------------------------------------------------------------------------

interface Scripted {
  source: ReturnType<typeof acp.hostClientSource>;
  sent: HostCommand[];
}

function scriptedSource(records: HostRecord[], o: { upTo?: number; fullWindow?: boolean } = {}): Scripted {
  const sent: HostCommand[] = [];
  return {
    source: {
      start(h) {
        setImmediate(() => {
          const slice = records.slice(0, o.upTo ?? records.length);
          const scan = new acp.AcpWindowScanner();
          // `fullWindow`: the window reaches the log's last record but only `upTo` of them arrive yet (a replay still under way).
          for (const r of o.fullWindow ? records : slice) scan.add(r);
          h.window(scan.info());
          for (const r of slice) h.record(r);
        });
      },
      send: async (cmd) => {
        sent.push(cmd);
      },
      close() {},
    },
    sent,
  };
}

interface Driven {
  agent: FxAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: Cards;
  script: Scripted;
}

/** The fx driver over a scripted log (`upTo` records of it), with the options the live run had. */
function drive(h: Raw, records: HostRecord[], run: { taskId: string; runId: string }, o: { upTo?: number; mode?: FxMode; fullWindow?: boolean } = {}): Driven {
  const mode = o.mode ?? h.mode;
  const script = scriptedSource(records, { ...(o.upTo !== undefined ? { upTo: o.upTo } : {}), ...(o.fullWindow ? { fullWindow: true } : {}) });
  const transport = new acp.AcpHostTransport({
    source: script.source,
    runId: run.runId,
    firstMsg: FIRST_MSG,
    steerText: steerTextOf,
    driverVersion: { frozen: fx.FX_ACP_DRIVER_VERSION, current: fx.FX_ACP_DRIVER_VERSION },
    answersPermissions: fx.fxHostAutoReply(mode).kind !== "none",
  });
  const chunks = sink(run.runId);
  const cards = scriptedCards();
  const agent = fx.spawnFxViaAcp({
    taskId: run.taskId,
    runId: run.runId,
    cwd: h.dataDir,
    promptText: h.continueRecovery ? "" : FIRST_TEXT,
    mode,
    effort: h.effort,
    speed: h.speed,
    continueRecovery: h.continueRecovery,
    ...(h.resumeSessionId !== undefined ? { resumeSessionId: h.resumeSessionId } : {}),
    onChunk: chunks.onChunk,
    transport,
    registerPermission: cards.register,
    onSteerDropped: () => true,
  });
  disposers.push(() => transport.dispose());
  return { agent, transport, chunks, cards, script };
}

const notReplaying = (d: Driven) => waitUntil(() => !d.transport.replaying, 10_000, "the replay to end");

// ======================================================================================================================
// ids: `<kind>:<run>:<record seq>:<index>`, tool rows `fx:tool:<run>:<call>:<phase>`
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("event ids", () => {
  test("text, thinking and status rows are named after the host record they come from; tool rows carry the run id; every row has an id", async () => {
    const l = await live("happy");
    expect(l.code).toBe(0);
    const recs = hostRecords(l.dataDir, l.hostId);
    const seqOf = (needle: string) => recs.find((r) => r.k === "out" && r.line.includes(needle))!.seq;
    const rows = rowsOf(l.runId);
    expect(rows.map((r) => [r.stream, r.lineUuid])).toEqual([
      // the prose is closed by the thought that follows it, and takes the id of its first delta's record
      ["assistant", `assistant:${l.runId}:${seqOf("Hello ")}:0`],
      ["thinking", `thinking:${l.runId}:${seqOf("thinking...")}:0`],
      ["tool_use", `fx:tool:${l.runId}:tc-42:use`],
      ["tool_result", `fx:tool:${l.runId}:tc-42:result`],
    ]);
    expect(rows[0]!.data).toBe("Hello world");
    for (const r of rows) expect(r.lineUuid).not.toBeNull();
  }, 60_000);

  test("a status row is named after the record that raised it; a usage line after the prompt's reply record", async () => {
    const l = await live("prompt-usage");
    const recs = hostRecords(l.dataDir, l.hostId);
    const reply = recs.find((r) => r.k === "out" && r.line.includes('"inputTokens"'))!;
    const status = rowsOf(l.runId).filter((r) => r.stream === "status");
    expect(status.length).toBeGreaterThan(0);
    for (const s of status) expect(s.lineUuid).toMatch(new RegExp(`^status:${l.runId}:${reply.seq}:\\d+$`));
  }, 60_000);

  test("two runs of the same script save the same rows apart from the run id, and the counter is not what names them", async () => {
    const a = await live("happy");
    const b = await liveRun("happy");
    // the record numbers of two real hosts agree: same stub, same script
    expect(b.rows).toEqual(a.rows);
    // the ids hold the record number: a counter shared by the process would differ between the two runs
    for (const r of a.rows) expect(r.lineUuid).toMatch(/^(assistant|thinking|status):RUN:\d+:\d+$|^fx:tool:RUN:/);
  }, 60_000);
});

// ======================================================================================================================
// F37, §3.1 rule 2: a steer in the log reaches the driver's own steer; a Stop ends the replayed run
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 2: a steer and a Stop in the log", () => {
  test("a steer is sent once, and a core that replays the log steers again from the log, not from the agent", async () => {
    const h = await launchRaw("steer-dropped");
    const a = await attach(h);
    await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    expect(a.agent.steer(STEER_TEXT, STEER_MSG)).toBe(true);
    expect(await finish(a)).toBe(0);
    a.transport.dispose();
    // fx did not take the steer before the turn ended: it is handed back, and the row says so
    expect(a.dropped).toEqual([{ text: STEER_TEXT, info: { msg: STEER_MSG, replayed: false } }]);
    const expected = normalized(h.runId);
    expect(expected.map((r) => r.data)).toEqual([fx.FX_STEER_DROPPED_STATUS]);
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").map((r) => (r.k === "sent" ? r.msg : null))).toEqual([FIRST_MSG, STEER_MSG]);

    const fresh = newRun();
    const b = await attach(h, { as: fresh });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(false);
    expect(normalized(fresh.runId)).toEqual(expected);
    expect(b.dropped).toEqual([{ text: STEER_TEXT, info: { msg: STEER_MSG, replayed: true } }]);
    await sleep(150);
    // nothing was sent twice: the host's log and the agent both saw one prompt and one steer
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt")).toHaveLength(2);
    expect(stubMethod(h.capture, "session/prompt")).toHaveLength(1);
    expect(stubReceived(h.capture, "steer")).toHaveLength(1);
    expect(stubMethod(h.capture, "initialize")).toHaveLength(1);
  }, 60_000);

  test("an absorbed steer costs no row, and the replay does not send it again", async () => {
    const h = await launchRaw("steer-absorbed");
    const a = await attach(h);
    await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    expect(a.agent.steer(STEER_TEXT, STEER_MSG)).toBe(true);
    expect(await finish(a)).toBe(0);
    a.transport.dispose();
    expect(a.dropped).toEqual([]);
    expect(rowsOf(h.runId)).toEqual([]);

    const b = await attach(h, { as: newRun() });
    expect(await finish(b)).toBe(0);
    expect(b.dropped).toEqual([]);
    await sleep(150);
    expect(stubReceived(h.capture, "steer")).toHaveLength(1);
    expect(stubMethod(h.capture, "session/prompt")).toHaveLength(1);
  }, 60_000);

  test("S27: a steer sent while the log is replayed is declined (it would take the request id of a recorded steer); the caller queues it", async () => {
    const h = await launchRaw("steer-absorbed");
    const a = await attach(h);
    await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    expect(a.agent.steer(STEER_TEXT, STEER_MSG)).toBe(true);
    expect(await finish(a)).toBe(0);
    a.transport.dispose();
    // A core that replays the log up to the first prompt: the steer's record is still ahead, so the turn is in flight and replaying.
    const records = hostRecords(h.dataDir, h.hostId);
    const prompt = records.find((r) => r.k === "sent" && r.method === "session/prompt")!;
    const d = drive(h, records, newRun(), { upTo: prompt.seq, fullWindow: true });
    await sleep(300);
    expect(d.transport.replaying).toBe(true);
    expect(d.agent.steer("a second steer", "msg-second")).toBe(false);
    d.transport.dispose();
  }, 60_000);

  test("a steer over a host needs the id of its queued message: without one it is declined and the caller queues it", async () => {
    const run = await startOnHost("steer-absorbed");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    expect(run.agent.steer(STEER_TEXT)).toBe(false);
    expect(stubReceived(run.capture, "steer")).toHaveLength(0);
    expect(await finish(run)).toBe(0);
  }, 60_000);

  test("a steer whose text is gone from queued_inputs goes log-only: the rows still come from the log", async () => {
    const h = await launchRaw("steer-dropped");
    const a = await attach(h);
    await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    a.agent.steer(STEER_TEXT, STEER_MSG);
    expect(await finish(a)).toBe(0);
    a.transport.dispose();

    const fresh = newRun();
    const b = await attach(h, { as: fresh, steerText: async (m) => (m === FIRST_MSG ? FIRST_TEXT : null) });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain(STEER_MSG);
    await sleep(100);
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt")).toHaveLength(2);
  }, 60_000);

  test("a Stop recorded while no core was there ends the replayed run the way a Stop does, and the cancel is not sent again", async () => {
    const run = await startOnHost("kill-cancel");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose(); // the core goes away
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-1", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-kill-cancel-1" } }) });
    raw.close();
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/cancel").length === 1, 10_000, "the recorded Stop");

    const h: Raw = { dataDir: run.dataDir, hostId: run.hostId, taskId: run.taskId, runId: run.runId, capture: run.capture, mode: "yolo", effort: null, speed: null, continueRecovery: false };
    const b = await attach(h);
    expect(await b.agent.done).toBe(1);
    const recs = hostRecords(run.dataDir, run.hostId);
    expect(sentOf(recs, "session/cancel")).toHaveLength(1);
    expect(stubMethod(run.capture, "session/cancel")).toHaveLength(1);

    // The Stop ends the driver by itself: with the log cut at the recorded Stop (the agent's reply is not in
    // it) the driver is done at once, and the cancel it wrote is the one the log holds, not a second one.
    const cancel = recs.find((r) => r.k === "sent" && r.method === "session/cancel")!;
    const d = drive(h, recs, newRun(), { upTo: cancel.seq });
    expect(await d.agent.done).toBe(1);
    await waitUntil(() => !d.transport.replaying, 10_000, "the replay to end");
    expect(d.script.sent.filter((c) => c.type === "stdin-line")).toEqual([]);
  }, 60_000);

  test("a Stop from the core is one cancel to the agent, and the replay of that log is the same Stop with the same rows", async () => {
    const h = await launchRaw("kill-cancel");
    const a = await attach(h);
    await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    a.agent.kill();
    expect(await finish(a)).toBe(1);
    a.transport.dispose();
    const expected = normalized(h.runId);

    const fresh = newRun();
    const b = await attach(h, { as: fresh });
    expect(await finish(b)).toBe(1);
    expect(normalized(fresh.runId)).toEqual(expected);
    expect(stubMethod(h.capture, "session/cancel")).toHaveLength(1);
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/cancel")).toHaveLength(1);
  }, 60_000);
});

// ======================================================================================================================
// a crash at every handshake point
// ======================================================================================================================

/** A source that runs `crash` the moment the host has acknowledged the `n`th line this driver sent. */
function crashingSource(real: ReturnType<typeof acp.hostClientSource>, n: number, crash: () => void): ReturnType<typeof acp.hostClientSource> {
  let acked = 0;
  return {
    start: (h) => real.start(h),
    close: () => real.close(),
    send: async (cmd) => {
      await real.send(cmd);
      if (cmd.type === "stdin-line" && ++acked === n) crash();
    },
  };
}

describe.skipIf(WINDOWS_SKIP)("a crash at every handshake point", () => {
  // initialize, session/new, set_config_option (the effort), session/prompt: four lines, so five places to crash
  const METHODS = ["initialize", "session/new", "session/set_config_option", "session/prompt"];
  for (let n = 0; n <= METHODS.length; n++) {
    test(`the core goes away after ${n} of ${METHODS.length} lines were sent; a fresh transport and driver save the rows an uninterrupted run saves`, async () => {
      const expected = (await live("effort-set", { effort: "high" })).rows;
      expect(expected.length).toBeGreaterThan(2);
      const h = await launchRaw("effort-set", { effort: "high" });
      const holder: { transport: InstanceType<typeof acp.AcpHostTransport> | null } = { transport: null };
      const a = await attach(h, { source: (real) => crashingSource(real, n, () => holder.transport?.dispose()) });
      holder.transport = a.transport;
      if (n === 0) a.transport.dispose(); // before a single line was sent
      else await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), METHODS[n - 1]!).length > 0, 10_000, "the line");
      await sleep(100);
      a.transport.dispose();
      await a.chunks.flush();

      const b = await attach(h);
      expect(await finish(b)).toBe(0);
      expect(normalized(h.runId)).toEqual(expected);
      // each request went to the agent exactly once, whoever sent it
      for (const method of METHODS) expect(stubMethod(h.capture, method === "session/set_config_option" ? "session/set_config_option" : method)).toHaveLength(1);
    }, 60_000);
  }

  test("a crash at the session/resume then session/load fallback: both requests reach the agent once, the rows are the live run's", async () => {
    const opts = { resumeSessionId: "sess-old" };
    const expected = (await live("resume-fallback", opts)).rows;
    expect(expected.some((r) => r.data.includes("REPLAYED"))).toBe(false);
    const sentMethods = ["initialize", "session/resume", "session/load", "session/prompt"];
    for (let n = 1; n <= sentMethods.length; n++) {
      const h = await launchRaw("resume-fallback", opts);
      const holder: { transport: InstanceType<typeof acp.AcpHostTransport> | null } = { transport: null };
      const a = await attach(h, { source: (real) => crashingSource(real, n, () => holder.transport?.dispose()) });
      holder.transport = a.transport;
      await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), sentMethods[n - 1]!).length > 0, 10_000, "the line");
      await sleep(100);
      a.transport.dispose();
      const b = await attach(h);
      expect(await finish(b)).toBe(0);
      expect(normalized(h.runId)).toEqual(expected);
      for (const m of sentMethods) expect(stubMethod(h.capture, m)).toHaveLength(1);
    }
  }, 120_000);
});

// ======================================================================================================================
// rule 4: an inbound request nobody answered becomes a card again; an answered one does not (F35: the host answers `yolo`)
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("permission requests: the host's policy in yolo, a card in auto", () => {
  const replyOf = (capture: string) => readFxAcpCapture(capture).filter((r) => r.label === "reply");

  test("yolo: the host answers allow-once with no core connected; a core that joins later makes no card and sends no answer", async () => {
    const h = await launchRaw("permission", { mode: "yolo" });
    const client = new HostClient({ dataDir: h.dataDir, id: h.hostId });
    await client.connect(0);
    const line = (o: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...o });
    await client.send({ id: "r1", type: "stdin-line", line: line({ id: 1, method: "initialize", params: {} }) });
    await client.send({ id: "r2", type: "stdin-line", line: line({ id: 2, method: "session/new", params: { cwd: h.dataDir, mcpServers: [] } }) });
    await client.send({ id: "r3", type: "stdin-line", msg: FIRST_MSG, line: line({ id: 3, method: "session/prompt", params: { sessionId: "sess-permission-1", prompt: [{ type: "text", text: FIRST_TEXT }] } }) });
    client.close(); // no core from here on

    const got = await waitUntil(() => replyOf(h.capture)[0], 15_000, "the agent's permission result");
    expect(got.msg).toMatchObject({ id: "perm-1", result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    await waitUntil(() => hostRecords(h.dataDir, h.hostId).some((r) => r.k === "out" && r.line.includes('"id":3')), 10_000, "the prompt's reply");
    const answers = hostRecords(h.dataDir, h.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined);
    expect(answers.map((r) => (r.k === "sent" ? r.outcome : ""))).toEqual(["selected:allow-once"]);

    const b = await attach(h);
    expect(await finish(b)).toBe(0);
    expect(b.cards.list).toEqual([]);
    await sleep(200);
    // the agent was told once, by the host: the driver wrote no answer of its own
    expect(replyOf(h.capture)).toHaveLength(1);
    expect(hostRecords(h.dataDir, h.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined)).toHaveLength(1);
    expect(stubMethod(h.capture, "initialize")).toHaveLength(1);
  }, 60_000);

  test("yolo through the driver: the turn runs to its end with no card, the answer is the host's", async () => {
    const run = await startOnHost("permission", { mode: "yolo" });
    expect(await finish(run)).toBe(0);
    expect(run.cards.list).toEqual([]);
    expect(replyOf(run.capture)).toHaveLength(1);
    expect(replyOf(run.capture)[0]!.msg).toMatchObject({ result: { outcome: { optionId: "allow-once" } } });
  }, 60_000);

  test("auto: the host does not answer; a card with a stable id; the same card after a crash; one answer reaches the agent", async () => {
    const run = await startOnHost("permission", { mode: "auto" });
    await waitUntil(() => run.cards.list.length === 1, 10_000, "the first card");
    const first = run.cards.list[0]!.cardId;
    expect(first).toBe(fx.fxCardId(run.runId, "perm-1"));
    expect(run.cards.list[0]!.options).toEqual(["allow-always", "allow-once", "reject-once"]);
    expect(replyOf(run.capture)).toEqual([]);
    expect(hostRecords(run.dataDir, run.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined)).toEqual([]);
    run.agent.dispose(); // crash: the card is open

    const h: Raw = { dataDir: run.dataDir, hostId: run.hostId, taskId: run.taskId, runId: run.runId, capture: run.capture, mode: "auto", effort: null, speed: null, continueRecovery: false };
    const b = await attach(h);
    await waitUntil(() => b.cards.list.length === 1, 10_000, "the card again");
    expect(b.cards.list[0]!.cardId).toBe(first);
    b.cards.list[0]!.answer({ optionId: "allow-once" });
    expect(await b.agent.done).toBe(0);
    await waitUntil(() => replyOf(run.capture).length === 1, 10_000, "the answer");
    expect(replyOf(run.capture)[0]!.msg).toMatchObject({ result: { outcome: { optionId: "allow-once" } } });
    await sleep(150);
    expect(replyOf(run.capture)).toHaveLength(1);
    expect(hostRecords(run.dataDir, run.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined)).toHaveLength(1);

    // a request the log holds an answer to makes no card, and the answer is not written again
    const c = await attach(h, { as: newRun() });
    expect(await finish(c)).toBe(0);
    expect(c.cards.list).toEqual([]);
    await sleep(100);
    expect(replyOf(run.capture)).toHaveLength(1);
  }, 60_000);

  test("fxHostAutoReply: yolo is answered by the host, auto and ask by a card, an unknown mode is rejected", () => {
    expect(fx.fxHostAutoReply("yolo")).toEqual({ kind: "by-kind", prefer: ["allow_once", "allow_always"], fallbackToFirst: true, cancelWhenStopped: true });
    expect(fx.fxHostAutoReply("auto")).toEqual({ kind: "none" });
    expect(fx.fxHostAutoReply("ask")).toEqual({ kind: "none" });
    expect(fx.fxHostAutoReply("something-new")).toEqual({ kind: "by-kind", prefer: ["reject_once", "reject_always"], fallbackToFirst: false });
  });
});

// ======================================================================================================================
// the prefix property: a prefix of the log replayed, then the whole log, gives the rows of the live run
// ======================================================================================================================

const PREFIX_SCENARIOS: Array<{ name: string; scenario: string; opts?: LaunchOpts }> = [
  { name: "effort-set", scenario: "effort-set", opts: { effort: "high" } },
  { name: "permission (yolo)", scenario: "permission", opts: { mode: "yolo" } },
  { name: "recovery", scenario: "recovery" },
  { name: "resume-fallback", scenario: "resume-fallback", opts: { resumeSessionId: "sess-old" } },
  { name: "tool-meta", scenario: "tool-meta" },
];

describe.skipIf(WINDOWS_SKIP)("the prefix property", () => {
  for (const p of PREFIX_SCENARIOS) {
    test(`${p.name}: for every prefix of the host's log, replaying it and then the whole log saves the live run's rows`, async () => {
      const l = await live(p.scenario, p.opts ?? {});
      expect(l.rows.length).toBeGreaterThan(0);
      const records = hostRecords(l.dataDir, l.hostId);
      expect(records.length).toBeGreaterThan(8);
      for (let k = 0; k <= records.length; k++) {
        const run = newRun();
        const a = drive(l, records, run, { upTo: k });
        await notReplaying(a);
        a.transport.dispose();
        await a.chunks.flush();
        // what the prefix saved is a prefix of the live run's rows (same order, same ids)
        const partial = normalized(run.runId);
        expect(partial.map((r) => r.lineUuid)).toEqual(l.rows.slice(0, partial.length).map((r) => r.lineUuid));

        const b = drive(l, records, run);
        expect(await finish(b)).toBe(l.code);
        const rows = normalized(run.runId);
        expect(rows).toEqual(l.rows);
        for (const r of rows) expect(r.lineUuid).not.toBeNull();
        // with the whole log nothing is left to send but a Stop to the host
        expect(b.script.sent.filter((c) => c.type === "stdin-line")).toEqual([]);
      }
    }, 180_000);
  }
});

// ======================================================================================================================
// F37: no cut-off row
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("F37: no cut-off row after a disconnect in the middle of a message", () => {
  test("a message half received when the core lets go is not saved; the whole of it is, under its id, by the next driver", async () => {
    const l = await live("happy");
    const records = hostRecords(l.dataDir, l.hostId);
    const cut = records.find((r) => r.k === "out" && r.line.includes('"Hello "'))!; // "world" has not arrived
    const run = newRun();
    const a = drive(l, records, run, { upTo: cut.seq });
    await notReplaying(a);
    // A Stop is under way (it settles the turn after its grace, `CANCEL_WAIT_MS`, if fx has not answered) ...
    a.agent.kill();
    expect(a.script.sent.filter((c) => c.type === "stdin-line")).toHaveLength(1);
    a.transport.dispose(); // ... when the core lets go
    // Whatever ends the old driver afterwards (that Stop's own timer) must not flush half a message.
    await sleep(3_600);
    await a.chunks.flush();
    expect(rowsOf(run.runId).some((r) => r.data.includes("Hello"))).toBe(false);
    expect(a.chunks.emitted.some((c) => c.data.includes("Hello"))).toBe(false);

    const b = drive(l, records, run);
    expect(await finish(b)).toBe(0);
    expect(normalized(run.runId)).toEqual(l.rows);
    expect(rowsOf(run.runId).find((r) => r.stream === "assistant")!.data).toBe("Hello world");
  }, 60_000);

  test("a core that lets go of a live run saves no half message either, and the next one saves the whole", async () => {
    const run = await startOnHost("kill-cancel");
    await waitUntil(() => hostRecords(run.dataDir, run.hostId).some((r) => r.k === "out" && r.line.includes("working")), 10_000, "the text");
    await sleep(100);
    run.agent.dispose();
    await sleep(100);
    await run.chunks.flush();
    expect(rowsOf(run.runId).some((r) => r.data.includes("working"))).toBe(false);

    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-3", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-kill-cancel-1" } }) });
    raw.close();
    const h: Raw = { dataDir: run.dataDir, hostId: run.hostId, taskId: run.taskId, runId: run.runId, capture: run.capture, mode: "yolo", effort: null, speed: null, continueRecovery: false };
    const b = await attach(h);
    expect(await finish(b)).toBe(1);
    expect(rowsOf(run.runId).filter((r) => r.stream === "assistant").map((r) => r.data)).toEqual(["working..."]);
  }, 60_000);
});

// ======================================================================================================================
// rule 5: log-only, and the request order of an older driver
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 5: log-only", () => {
  test("a driver version newer than this code maps the log and ends the turn from it, with the live run's rows", async () => {
    const l = await live("happy");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, frozenVersion: 2, currentVersion: 1 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain("newer");
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a replay that makes no progress goes log-only after the stall limit and still ends from the log", async () => {
    const l = await live("effort-set", { effort: "high" });
    const fresh = newRun();
    const started = Date.now();
    // This driver sends no set_config_option, which the log holds: the walk waits for it, then gives up.
    const b = await attach({ ...l, effort: null }, { as: fresh, stallMs: 300 });
    expect(await finish(b)).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain("no progress");
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a working agent is never ended by log-only: the run goes on until the agent's own reply", async () => {
    const run = await startOnHost("kill-cancel");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose();
    const h: Raw = { dataDir: run.dataDir, hostId: run.hostId, taskId: run.taskId, runId: run.runId, capture: run.capture, mode: "yolo", effort: null, speed: null, continueRecovery: false };
    const b = await attach(h, { as: newRun(), frozenVersion: 2, currentVersion: 1 });
    let ended = false;
    void b.agent.done.then(() => {
      ended = true;
    });
    await sleep(500);
    expect(b.transport.logOnly).toBe(true);
    expect(ended).toBe(false);
    expect(pidAlive(hostPid(run.dataDir, run.hostId)!)).toBe(true);
    expect(hostRecords(run.dataDir, run.hostId).some((r) => r.k === "cmd" && r.type === "stop")).toBe(false);
    // the agent's own end reaches the log-only driver as a record
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-2", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-kill-cancel-1" } }) });
    raw.close();
    expect(await b.agent.done).toBe(1);
  }, 60_000);

  test("log-only with no prompt sent stops the host and reports restart-needed", async () => {
    const h = await launchRaw("happy");
    const raw = new HostClient({ dataDir: h.dataDir, id: h.hostId });
    await raw.connect(0);
    await raw.send({ id: "r1", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
    raw.close();
    const b = await attach(h, { frozenVersion: 2, currentVersion: 1 });
    expect(await b.transport.restartNeeded).toContain("newer");
    await waitUntil(() => hostRecords(h.dataDir, h.hostId).some((r) => r.k === "cmd" && r.type === "stop"), 10_000, "the host's stop");
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt")).toHaveLength(0);
    const pid = hostPid(h.dataDir, h.hostId)!;
    await waitUntil(() => !pidAlive(pid), 10_000, "the host to end");
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("rule 5: an older driver keeps the request order it was frozen with", () => {
  // Version 1 sets the effort, then the speed; version 2 (the code) no longer asks for the effort, so one request
  // fewer is sent and the prompt is the 4th request instead of the 5th. (Ids are `req:<id>:<method>`, so two orders of
  // the same method could not tell the walk apart: a request that is missing or moved to another id can.)
  const ORDERS: FxHandshakeOrders = {
    1: ["initialize", "session", "effort", "speed"],
    2: ["initialize", "session", "speed"],
  };
  const configIds = (capture: string) => stubMethod(capture, "session/set_config_option").map((r) => (r.msg as { configId: string }).configId);

  test("a run frozen at version 1 and replayed by code at version 2 sends and expects the old order, with no log-only", async () => {
    const o = { effort: "high", speed: "fast" as const, extra: { FX_FAKE_SPEED_OPTS: JSON.stringify({ fast: "false" }) } };
    const h = await launchRaw("effort-set", { ...o, frozenVersion: 1 });
    const a = await attach(h, { frozenVersion: 1, currentVersion: 1, driverVersion: 1, handshakeOrders: ORDERS });
    expect(await finish(a)).toBe(0);
    expect(configIds(h.capture)).toEqual(["effort", "fast"]);
    const live1 = normalized(h.runId);

    const fresh = newRun();
    const b = await attach(h, { as: fresh, frozenVersion: 1, currentVersion: 2, driverVersion: 1, handshakeOrders: ORDERS, stallMs: 2_000 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(false);
    expect(normalized(fresh.runId)).toEqual(live1);

    // control: the new order against that log stalls and goes log-only
    const control = newRun();
    const c = await attach(h, { as: control, frozenVersion: 1, currentVersion: 2, driverVersion: 2, handshakeOrders: ORDERS, stallMs: 300 });
    expect(await finish(c)).toBe(0);
    expect(c.transport.logOnly).toBe(true);
    expect(normalized(control.runId)).toEqual(live1);
    // nothing was sent again by either
    expect(configIds(h.capture)).toEqual(["effort", "fast"]);
  }, 60_000);

  test("fxHandshakeOrder: each version's own order, and the current one for a version with no entry", () => {
    expect(fx.fxHandshakeOrder(1)).toEqual(["initialize", "session", "effort", "speed"]);
    expect(fx.fxHandshakeOrder(1)).toEqual(fx.FX_HANDSHAKE_ORDERS[1]!);
    expect(fx.fxHandshakeOrder(1, ORDERS)).toEqual(["initialize", "session", "effort", "speed"]);
    expect(fx.fxHandshakeOrder(2, ORDERS)).toEqual(["initialize", "session", "speed"]);
    expect(fx.fxHandshakeOrder(99)).toEqual(fx.FX_HANDSHAKE_ORDERS[fx.FX_ACP_DRIVER_VERSION]!);
  });

  test("acpDriverVersionStatus: equal is current, lower is older, higher or unreadable is newer", () => {
    expect(acp.acpDriverVersionStatus(1, 1)).toBe("current");
    expect(acp.acpDriverVersionStatus(1, 2)).toBe("older");
    expect(acp.acpDriverVersionStatus(3, 2)).toBe("newer");
  });
});

// ======================================================================================================================
// the step token: redacted by the host before it writes a line, recomputed on replay
// ======================================================================================================================

function hostFiles(dataDir: string): string[] {
  return readdirSync(hostsDir(dataDir)).map((f) => path.join(hostsDir(dataDir), f));
}

function filesHolding(dataDir: string, secret: string): string[] {
  const out: string[] = [];
  for (const f of hostFiles(dataDir)) {
    let text = "";
    try {
      text = readFileSync(f, "latin1");
    } catch {
      continue; // the socket
    }
    if (text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1))) out.push(f);
  }
  return out;
}

describe.skipIf(WINDOWS_SKIP)("the step token never reaches the host's files", () => {
  const TOKEN = "tok_Zq9xK3mV7nB2cL5dR8wT1yU4pA6sE0hJ";
  const STEP = "step-task-1";
  const servers = () => [acpMcpServer(`http://127.0.0.1:9/mcp/pipeline/${STEP}`, TOKEN)];

  test("fx gets the token, an error that echoes it is redacted by the host, and neither the log, the state nor the rows hold it", async () => {
    const run = await startOnHost("happy", {
      mcpServers: servers(),
      pipelineStepTaskId: STEP,
      extra: { FX_FAKE_MCP_HTTP: "1", FX_FAKE_ECHO_PARAMS_ERROR: "1" },
    });
    expect(await finish(run)).toBe(1);
    // fx received the token on its stdin (it is the agent's to have) ...
    const got = stubMethod(run.capture, "session/new");
    expect(got).toHaveLength(1);
    expect(JSON.stringify(got[0]!.msg)).toContain(TOKEN);
    // ... and echoed it back in its error, which is the line the host redacts
    expect(sentOf(hostRecords(run.dataDir, run.hostId), "session/new")).toHaveLength(1);
    const echoed = hostRecords(run.dataDir, run.hostId).find((r) => r.k === "out" && r.line.includes("bad params"));
    expect(echoed).toBeDefined();
    expect(filesHolding(run.dataDir, TOKEN)).toEqual([]);
    expect(JSON.stringify(rowsOf(run.runId))).not.toContain(TOKEN);
    expect(JSON.stringify(run.chunks.emitted)).not.toContain(TOKEN);
    // the frozen options have the step, not the token
    const st = readHostState(run.dataDir, run.hostId);
    expect(st.kind === "ok" && JSON.stringify(st.state.driver)).toContain(STEP);
  }, 60_000);

  test("a core that attaches mints the token again; the driver never read it from the log, and the files still hold none", async () => {
    const run = await startOnHost("happy", {
      mcpServers: servers(),
      pipelineStepTaskId: STEP,
      extra: { FX_FAKE_MCP_HTTP: "1", FX_FAKE_ECHO_PARAMS_ERROR: "1" },
    });
    expect(await finish(run)).toBe(1);
    const expected = normalized(run.runId);
    run.agent.dispose();

    const asked: string[] = [];
    const chunks = sink(run.runId);
    const r = await fx.reattachFxOnHost({
      dataDir: run.dataDir,
      hostId: run.hostId,
      onChunk: chunks.onChunk,
      steerText: steerTextOf,
      registerPermission: scriptedCards().register,
      mcpServers: async (step) => {
        asked.push(step);
        return servers();
      },
    });
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    expect(await finish({ agent: r.agent, transport: r.transport, chunks })).toBe(1);
    expect(asked).toEqual([STEP]);
    expect(r.agent.settledInReplay()).toBe(true);
    expect(normalized(run.runId)).toEqual(expected); // none added, none changed
    expect(filesHolding(run.dataDir, TOKEN)).toEqual([]);
    // fx was asked for the session once: the replayed request was held, not sent
    expect(stubMethod(run.capture, "session/new")).toHaveLength(1);
  }, 60_000);

  test("redactMcpSecrets: the driver scrubs a token from what it emits even where the host did not (a direct child)", async () => {
    const chunks = sink(newRun().runId);
    const agent = fx.spawnFxViaAcp({
      taskId: "t",
      runId: "r",
      argv: fxAcpStubArgv(),
      env: stubEnv("happy", path.join(ROOT, "cap-direct.jsonl"), { FX_FAKE_MCP_HTTP: "1", FX_FAKE_ECHO_PARAMS_ERROR: "1" }),
      cwd: ROOT,
      promptText: "x",
      mode: "yolo",
      mcpServers: servers(),
      onChunk: chunks.onChunk,
    });
    expect(await agent.done).toBe(1);
    expect(chunks.emitted.some((c) => c.data.includes("bad params"))).toBe(true);
    expect(JSON.stringify(chunks.emitted)).not.toContain(TOKEN);
    fx.dropFxSession("t");
  }, 60_000);
});

// ======================================================================================================================
// a settled run never starts a second auto-resume
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("a settled run never starts a second auto-resume", () => {
  const lastRecovery = async (runId: string) => {
    const data = await runs.lastStatusDataWithPrefix(runId, FX_RECOVERY_STATUS_PREFIX);
    return data ? parseFxRecoveryPayload(data.slice(FX_RECOVERY_STATUS_PREFIX.length)) : null;
  };

  test("a log that already holds a finished auto-resume, replayed again, changes nothing and settles from the log", async () => {
    // Run A: fx pauses after its retry budget (the run fails, and a pause is resumable).
    const a1 = await launchRaw("recovery");
    const liveA = await attach(a1);
    expect(await finish(liveA)).toBe(1);
    liveA.transport.dispose();
    expect(liveA.agent.settledInReplay()).toBe(false); // a live settle: the caller records the pause
    const rowsA = rowsOf(a1.runId);
    const payloadA = await lastRecovery(a1.runId);
    expect(payloadA?.state).toBe("paused");
    expect(isFxRecoveryResumable(payloadA)).toBe(true);
    const sessionA = rowsA.length > 0 ? "sess-recovery-1" : "";

    // Run B: the auto-resume (continueRecovery on the same task) recovers.
    const b1 = await launchRaw("continue", { taskId: a1.taskId, resumeSessionId: sessionA, continueRecovery: true });
    const liveB = await attach(b1);
    expect(await finish(liveB)).toBe(0);
    liveB.transport.dispose();
    const rowsB = rowsOf(b1.runId);
    const payloadB = await lastRecovery(b1.runId);
    expect(payloadB?.state).toBe("recovered");
    expect(isFxRecoveryResumable(payloadB)).toBe(false);
    expect(stubMethod(b1.capture, "session/prompt")).toHaveLength(1);

    // A core restarts, replays both logs into their own runs. Nothing is saved twice or differently, the latest
    // run's last sentinel stays not resumable, and neither replay is a live settle (so `noteFxRunSettled` is skipped).
    const replayA = await attach(a1);
    expect(await finish(replayA)).toBe(1);
    expect(replayA.agent.settledInReplay()).toBe(true);
    const replayB = await attach(b1);
    expect(await finish(replayB)).toBe(0);
    expect(replayB.agent.settledInReplay()).toBe(true);
    expect(rowsOf(a1.runId)).toEqual(rowsA);
    expect(rowsOf(b1.runId)).toEqual(rowsB);
    expect(isFxRecoveryResumable(await lastRecovery(b1.runId))).toBe(false);
    expect((await lastRecovery(a1.runId))?.state).toBe("paused"); // A's own log still says paused: B is what ended it
    // and the replay sent nothing: no second prompt reached fx for either run
    await sleep(150);
    expect(stubMethod(a1.capture, "session/prompt")).toHaveLength(1);
    expect(stubMethod(b1.capture, "session/prompt")).toHaveLength(1);
    expect(sentOf(hostRecords(b1.dataDir, b1.hostId), "session/prompt")).toHaveLength(1);
  }, 120_000);

  test("replaying the paused run's log into an empty run saves the same rows, so what the log decides is decided the same way", async () => {
    const l = await live("recovery");
    const fresh = newRun();
    const b = await attach(l, { as: fresh });
    expect(await finish(b)).toBe(1);
    expect(normalized(fresh.runId)).toEqual(l.rows);
    const payload = await lastRecovery(fresh.runId);
    expect(payload?.state).toBe("paused");
    expect(isFxRecoveryResumable(payload)).toBe(true);
    expect(b.agent.settledInReplay()).toBe(true);
  }, 60_000);

  test("every replayed log of a settled run reports settledInReplay, whichever way the turn ended, however late its awaiting code resumes", async () => {
    for (const [scenario, opts, code] of [
      ["happy", {}, 0],
      ["recovery", {}, 1],
      ["happy", { extra: { FX_FAKE_ECHO_PARAMS_ERROR: "1" } }, 1], // the handshake fails: the turn ends in `session/new`
    ] as const) {
      const l = await live(scenario, opts);
      const records = hostRecords(l.dataDir, l.hostId);
      const d = drive(l, records, newRun());
      expect(await finish(d)).toBe(code);
      expect(d.agent.settledInReplay()).toBe(true);
    }
  }, 120_000);

  test("the ids are the records': the same pause replayed into the same run cannot add a second paused row", async () => {
    const l = await live("recovery");
    const before = rowsOf(l.runId);
    for (let i = 0; i < 3; i++) {
      const b = await attach(l);
      expect(await finish(b)).toBe(1);
      b.transport.dispose();
    }
    expect(rowsOf(l.runId)).toEqual(before);
    expect(before.filter((r) => r.data.includes('"state":"paused"'))).toHaveLength(1);
  }, 60_000);
});

// ======================================================================================================================
// what T60 calls
// ======================================================================================================================

// ======================================================================================================================
// M2: a host that is alive and cannot be followed with the driver is followed log-only, never restarted or stopped
// ======================================================================================================================

/** The host's own `<id>.json` with its frozen driver block replaced (what an older or newer build, or a torn write, leaves). */
function corruptDriverBlock(dataDir: string, hostId: string, driver: unknown): void {
  const file = hostPaths(dataDir, hostId).state;
  const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  state.driver = driver;
  writeFileSync(file, JSON.stringify(state)); // in place: the file keeps its owner and mode
}

describe.skipIf(WINDOWS_SKIP)("a live host the driver cannot rebuild is followed log-only (§3.1 rule 5, M2)", () => {
  const capturedCount = (capture: string): number => readFxAcpCapture(capture).length;

  /** The run is working (its prompt was sent and not answered), the core that started it is gone. */
  async function workingHost(): Promise<HostRun> {
    const run = await startOnHost("kill-cancel");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose();
    return run;
  }

  const fallbackOf = (run: HostRun) => ({
    taskId: run.taskId,
    runId: run.runId,
    cwd: run.dataDir,
    mode: "yolo",
    model: null,
    resumeSessionId: null,
    continueRecovery: false,
    effort: null,
    speed: null,
    profileMcpServers: null,
    pipelineStepTaskId: null,
  });

  /** Follows the run log-only: nothing new reaches the agent, the host is not stopped, the run is not restarted, and the agent's own end ends it. */
  async function expectFollowedLogOnly(run: HostRun, r: Awaited<ReturnType<typeof fx.reattachFxOnHost>>): Promise<void> {
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    const before = capturedCount(run.capture);
    const recordsBefore = hostRecords(run.dataDir, run.hostId).length;
    let ended = false;
    void r.agent.done.then(() => {
      ended = true;
    });
    let restarted = false;
    void r.transport.restartNeeded.then(() => {
      restarted = true;
    });
    await sleep(600);
    expect(r.transport.logOnly).toBe(true);
    expect(ended).toBe(false);
    expect(restarted).toBe(false);
    expect(pidAlive(hostPid(run.dataDir, run.hostId)!)).toBe(true);
    const recs = hostRecords(run.dataDir, run.hostId);
    expect(recs.some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    expect(sentOf(recs, "session/prompt")).toHaveLength(1);
    expect(recs.length).toBe(recordsBefore); // the driver wrote nothing to the host
    expect(capturedCount(run.capture)).toBe(before);
    // the agent's own end reaches the log-only driver as a record, and the run ends with it
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: `stop-${run.runId}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-kill-cancel-1" } }) });
    raw.close();
    expect(await r.agent.done).toBe(1);
    expect(restarted).toBe(false);
  }

  test("an unparseable driver block: without the run's own facts it is `bad-driver` (the caller waits); with them the live run is followed log-only", async () => {
    const run = await workingHost();
    corruptDriverBlock(run.dataDir, run.hostId, { version: "x", junk: [1, 2] });
    const chunks = sink(run.runId);
    const common = { dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: steerTextOf };
    expect(await fx.reattachFxOnHost(common)).toEqual({ outcome: "bad-driver" });
    expect(hostRecords(run.dataDir, run.hostId).some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    const r = await fx.reattachFxOnHost({ ...common, logOnlyFallback: fallbackOf(run) });
    await expectFollowedLogOnly(run, r);
  }, 60_000);

  test("a first prompt whose text is gone from queued_inputs: `no-first-prompt` without the run's facts, log-only with them; the prompt is never sent again", async () => {
    const run = await workingHost();
    const chunks = sink(run.runId);
    const common = { dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: async () => null };
    expect(await fx.reattachFxOnHost(common)).toEqual({ outcome: "no-first-prompt" });
    const r = await fx.reattachFxOnHost({ ...common, logOnlyFallback: fallbackOf(run) });
    if (r.outcome === "ready") expect(r.frozen.version).toBeGreaterThan(fx.FX_ACP_DRIVER_VERSION);
    await expectFollowedLogOnly(run, r);
  }, 60_000);

  test("a host whose log holds no prompt yet (still starting) is `no-first-prompt` even with the run's facts: nothing is followed, nothing is stopped", async () => {
    const run = await workingHost();
    // The same state file under a host id whose log does not exist yet.
    const starting = newHostId();
    const file = hostPaths(run.dataDir, starting).state;
    copyFileSync(hostPaths(run.dataDir, run.hostId).state, file);
    const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    state.id = starting;
    state.driver = { junk: true };
    writeFileSync(file, JSON.stringify(state));
    const chunks = sink(run.runId);
    const r = await fx.reattachFxOnHost({ dataDir: run.dataDir, hostId: starting, onChunk: chunks.onChunk, logOnlyFallback: fallbackOf(run) });
    expect(r).toEqual({ outcome: "no-first-prompt" });
    expect(hostRecords(run.dataDir, run.hostId).some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    expect(pidAlive(hostPid(run.dataDir, run.hostId)!)).toBe(true);
    // end the working agent so the host exits by itself
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: `stop-${run.runId}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-kill-cancel-1" } }) });
    raw.close();
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("the entry points T60 calls", () => {
  test("reattachFxOnHost rebuilds the driver from the host's frozen options and the first prompt, and replays the log", async () => {
    const run = await startOnHost("happy", { effort: null });
    expect(await finish(run)).toBe(0);
    const expected = normalized(run.runId);
    run.agent.dispose();
    const chunks = sink(run.runId);
    const r = await fx.reattachFxOnHost({ dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: steerTextOf });
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    expect(r.frozen).toMatchObject({ version: fx.FX_ACP_DRIVER_VERSION, taskId: run.taskId, runId: run.runId, mode: "yolo", resumeSessionId: null, continueRecovery: false });
    expect(await finish({ agent: r.agent, transport: r.transport, chunks })).toBe(0);
    expect(normalized(run.runId)).toEqual(expected); // the same rows, none added
  }, 60_000);

  test("reattachFxOnHost reports a host with no state, and a first prompt it cannot find", async () => {
    const l = await live("happy");
    const chunks = sink(l.runId);
    expect(await fx.reattachFxOnHost({ dataDir: l.dataDir, hostId: newHostId(), onChunk: chunks.onChunk })).toMatchObject({ outcome: "no-state" });
    expect(await fx.reattachFxOnHost({ dataDir: l.dataDir, hostId: l.hostId, onChunk: chunks.onChunk, steerText: async () => null })).toEqual({ outcome: "no-first-prompt" });
  }, 60_000);

  test("reattachFxOnHost of a continue-recovery run needs no prompt text", async () => {
    const a1 = await launchRaw("recovery");
    const a = await attach(a1);
    await finish(a);
    a.transport.dispose();
    const b1 = await launchRaw("continue", { taskId: a1.taskId, resumeSessionId: "sess-recovery-1", continueRecovery: true });
    const b = await attach(b1);
    expect(await finish(b)).toBe(0);
    b.transport.dispose();
    const expected = normalized(b1.runId);
    const chunks = sink(b1.runId);
    const r = await fx.reattachFxOnHost({ dataDir: b1.dataDir, hostId: b1.hostId, onChunk: chunks.onChunk, steerText: async () => null });
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    expect(await finish({ agent: r.agent, transport: r.transport, chunks })).toBe(0);
    expect(normalized(b1.runId)).toEqual(expected);
  }, 60_000);

  test("S12: the rows of the second host of a run carry its ordinal, and it is frozen with the host's options (above 1 only)", async () => {
    const first = await startOnHost("happy", { mode: "auto" });
    expect(await finish(first)).toBe(0);
    for (const r of rowsOf(first.runId).filter((x) => x.stream === "assistant" || x.stream === "thinking")) expect(r.lineUuid).toMatch(new RegExp(`^[a-z_]+:${first.runId}:\\d+:\\d+$`));
    const second = await startOnHost("happy", { mode: "auto", hostOrdinal: 2 });
    expect(await finish(second)).toBe(0);
    const rows = rowsOf(second.runId).filter((x) => x.stream === "assistant" || x.stream === "thinking");
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.lineUuid).toMatch(new RegExp(`^[a-z_]+:${second.runId}:h2:\\d+:\\d+$`));
    const st = readHostState(second.dataDir, second.hostId);
    expect(fx.parseFrozenFxDriver(st.kind === "ok" ? st.state.driver : null)?.hostOrdinal).toBe(2);
    const base = { taskId: "t", runId: "r", cwd: "/w", mode: "yolo" as const };
    expect("hostOrdinal" in fx.freezeFxDriver(base)).toBe(false);
    expect("hostOrdinal" in fx.freezeFxDriver({ ...base, hostOrdinal: 1 })).toBe(false);
    expect(fx.parseFrozenFxDriver(JSON.parse(JSON.stringify(fx.freezeFxDriver(base))))?.hostOrdinal).toBeUndefined();
    first.agent.dispose();
    second.agent.dispose();
  }, 90_000);

  test("spawnFxOnHost launches the host, runs the turn and ends it; the frozen options carry the driver version", async () => {
    const run = await startOnHost("happy", { mode: "auto" });
    expect(await finish(run)).toBe(0);
    const st = readHostState(run.dataDir, run.hostId);
    expect(st.kind === "ok" && st.state.driver).toMatchObject({ version: fx.FX_ACP_DRIVER_VERSION, runId: run.runId, mode: "auto" });
    expect(st.kind === "ok" && st.state.mode).toBe("acp");
    expect(rowsOf(run.runId).map((r) => r.stream)).toEqual(["assistant", "thinking", "tool_use", "tool_result"]);
    expect(fx.parseFrozenFxDriver(st.kind === "ok" ? st.state.driver : null)).not.toBeNull();
    for (const bad of [{ version: 0 }, null, { version: 1 }, { ...fx.freezeFxDriver({ taskId: "t", runId: "r", cwd: "/", mode: "yolo" }), speed: "warp" }]) {
      expect(fx.parseFrozenFxDriver(bad)).toBeNull();
    }
    run.agent.dispose();
  }, 60_000);

  test("a replay of a run is not a live settle, and a live run is: settledInReplay tells T60 whether to record the pause", async () => {
    const run = await startOnHost("recovery");
    expect(await finish(run)).toBe(1);
    expect(run.agent.settledInReplay()).toBe(false);
  }, 60_000);
});

// ======================================================================================================================
// a file's own helpers: nothing here ends a process this file did not start
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("the exit hooks are gone: a host owns the agent", () => {
  test("reapLiveFxProcs only reaps direct children, and a host-run agent is not one of them", async () => {
    const run = await startOnHost("kill-cancel");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    fx.reapLiveFxProcs();
    await sleep(200);
    const agentPid = (() => {
      const st = readHostState(run.dataDir, run.hostId);
      return st.kind === "ok" && st.state.agent ? st.state.agent.pid : null;
    })();
    expect(agentPid).not.toBeNull();
    expect(pidAlive(agentPid!)).toBe(true);
    run.agent.kill();
    expect(await finish(run)).toBe(1);
  }, 60_000);
});
