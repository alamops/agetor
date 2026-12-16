// POSIX-only: a real host (a detached process, `launchHost`) runs the T24 Cursor stub (`bun acp-stub.ts`).
// Windows runs its cross-platform core suites via `bun run test:win`; this file skips explicitly on win32.
//
// What is pinned (docs/plans/agent-host-claude-sdk.md §3.1 "Replaying an ACP log", T40): each replay rule against
// a REAL host and the stub; the same rows from a crashed-and-reattached run as from an uninterrupted one; no cut-off
// row after a mid-message disconnect; ids that depend only on the run and the host record; the host's policy
// answering a permission request with no core connected.
const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "aht-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { cursorAcpStubArgv, cursorAcpStubEnv, readCursorAcpCapture } = await import("./fixtures/cursor/acp-stub.ts");
const { db, runs, tasks } = await import("./db.ts");
// The rows this file adds would be read by later files of the same process (S60).
const dropNewTasks = snapshotTestTasks(db);
const { makeTask } = await import("../cli/test-fixtures.ts");
const { appendAndEmit } = await import("./run-emit-queue.ts");
const { readHostLog } = await import("./host/log.ts");
const { hostPaths, newHostId } = await import("./host/paths.ts");
const { readHostState } = await import("./host/registry.ts");
const { HostClient } = await import("./host/client.ts");
const { launchHost } = await import("./host/launcher.ts");
const { makeDataDir, pidAlive, waitUntil } = await import("./host/host-test-util.ts");
const acp = await import("./acp-host-transport.ts");
const cursor = await import("./cursor-acp.ts");
import type { CursorAskAnswer } from "./interactions.ts";
import type { CursorHostAgent, CursorRegisterAsk } from "./cursor-acp.ts";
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
  dropNewTasks();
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

function newRun(): { taskId: string; runId: string } {
  const taskId = `task-${crypto.randomUUID()}`;
  const runId = `run-${crypto.randomUUID()}`;
  tasks.insert(makeTask({ id: taskId, runId: null, column: "running" }));
  runs.insert({
    id: runId, taskId, agent: "cursor", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
    tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null,
    fxSessionId: null, antigravitySessionId: null,
  } as never);
  return { taskId, runId };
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

interface HostRun {
  dataDir: string;
  taskId: string;
  runId: string;
  hostId: string;
  capture: string;
  agent: CursorHostAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: Array<{ cardId: string; answer: (a: CursorAskAnswer) => void }>;
}

const FIRST_MSG = "msg-first";
const FIRST_TEXT = "hello";

function scriptedAsk(cards: HostRun["cards"]): CursorRegisterAsk {
  return (args) => {
    let resolve!: (a: CursorAskAnswer) => void;
    const answer = new Promise<CursorAskAnswer>((r) => {
      resolve = r;
    });
    cards.push({ cardId: args.cardId, answer: resolve });
    return { answer };
  };
}

const stubEnv = (scenario: string, capture: string): Record<string, string> => ({ PATH: process.env.PATH ?? "", ...cursorAcpStubEnv({ scenario, capture }) });

async function startOnHost(scenario: string, over: { mode?: string | null; stallMs?: number; dataDir?: string; ids?: { taskId: string; runId: string } } = {}): Promise<HostRun> {
  const dataDir = over.dataDir ?? makeDataDir("ah-");
  if (!over.dataDir) dirs.push(dataDir);
  const ids = over.ids ?? newRun();
  const capture = path.join(dataDir, `cap-${ids.runId}.jsonl`);
  const chunks = sink(ids.runId);
  const cards: HostRun["cards"] = [];
  const r = await cursor.spawnCursorOnHost({
    dataDir,
    taskId: ids.taskId,
    runId: ids.runId,
    argv: cursorAcpStubArgv(),
    env: stubEnv(scenario, capture),
    cwd: dataDir,
    promptText: FIRST_TEXT,
    firstMsg: FIRST_MSG,
    mode: over.mode ?? "auto",
    model: "composer-1",
    onChunk: chunks.onChunk,
    steerText: async (msg) => (msg === FIRST_MSG ? FIRST_TEXT : null),
    registerAsk: scriptedAsk(cards),
    ...(over.stallMs !== undefined ? { stallMs: over.stallMs } : {}),
    hostOptions: { hostEnv: { ...HOST_FAST_ENV, AGETOR_HOST_TMP_BASE: dataDir } },
  });
  if (r.outcome !== "ready") throw new Error(`host launch failed: ${r.message}`);
  const state = readHostState(dataDir, r.hostId);
  if (state.kind === "ok") {
    pids.add(state.state.host.pid);
    if (state.state.agent) pids.add(state.state.agent.pid);
  }
  disposers.push(() => r.agent.dispose());
  return { dataDir, ...ids, hostId: r.hostId, capture, agent: r.agent, transport: r.transport, chunks, cards };
}

function hostRecords(dataDir: string, hostId: string): HostRecord[] {
  return readHostLog(hostPaths(dataDir, hostId).log).records;
}

const sentOf = (recs: HostRecord[], method: string) => recs.filter((r) => r.k === "sent" && r.method === method);
const stubReceived = (capture: string, method: string) =>
  readCursorAcpCapture(capture).filter((r) => r.label === "in" && (r.msg as { method?: string }).method === method);

function hostPid(dataDir: string, hostId: string): number | null {
  const st = readHostState(dataDir, hostId);
  return st.kind === "ok" ? st.state.host.pid : null;
}

// -- a host with no driver, and a driver attached to it ---------------------------------------------------------------------

interface Raw {
  dataDir: string;
  hostId: string;
  taskId: string;
  runId: string;
  capture: string;
}

async function launchRaw(scenario: string, o: { frozenVersion?: number; dataDir?: string; resumeSessionId?: string } = {}): Promise<Raw> {
  const dataDir = o.dataDir ?? makeDataDir("ah-");
  if (!o.dataDir) dirs.push(dataDir);
  const ids = newRun();
  const capture = path.join(dataDir, `cap-${ids.runId}.jsonl`);
  const frozen = { ...cursor.freezeCursorDriver({ ...ids, cwd: dataDir, mode: "plan", model: "composer-1", ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}) }), ...(o.frozenVersion !== undefined ? { version: o.frozenVersion } : {}) };
  const r = await launchHost({
    dataDir,
    mode: "acp",
    taskId: ids.taskId,
    runId: ids.runId,
    argv: cursorAcpStubArgv(),
    cwd: dataDir,
    env: stubEnv(scenario, capture),
    first: { msg: FIRST_MSG, text: FIRST_TEXT },
    driver: frozen,
    acp: { autoReply: cursor.CURSOR_HOST_ACP_POLICY.autoReply, redact: [] },
    idleMs: null,
    hostEnv: { ...HOST_FAST_ENV, AGETOR_HOST_TMP_BASE: dataDir },
  });
  if (r.outcome === "failed") throw new Error(`host launch failed: ${r.message}`);
  if (r.pid !== null) pids.add(r.pid);
  if (r.outcome === "launched") pids.add(r.agent.pid);
  return { dataDir, hostId: r.id, ...ids, capture };
}

interface Attached {
  agent: SpawnedAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: HostRun["cards"];
}

interface AttachOpts {
  /** Drive another (empty) run from this host's log: the rows go to that run. */
  as?: { taskId: string; runId: string };
  mode?: string | null;
  model?: string;
  frozenVersion?: number;
  currentVersion?: number;
  stallMs?: number;
  steerText?: (msg: string) => Promise<string | null>;
  source?: (real: ReturnType<typeof acp.hostClientSource>) => ReturnType<typeof acp.hostClientSource>;
  chunks?: ReturnType<typeof sink>;
  pageRecords?: number;
  resumeSessionId?: string;
  driverVersion?: number;
  handshakeOrders?: Parameters<typeof cursor.spawnCursorViaAcp>[0]["handshakeOrders"];
}

async function attach(h: { dataDir: string; hostId: string; taskId: string; runId: string }, o: AttachOpts = {}): Promise<Attached> {
  const ids = o.as ?? { taskId: h.taskId, runId: h.runId };
  const chunks = o.chunks ?? sink(ids.runId);
  const cards: HostRun["cards"] = [];
  const mode = o.mode === undefined ? "plan" : o.mode;
  const model = o.model ?? "composer-1";
  const frozen = { ...cursor.freezeCursorDriver({ ...ids, cwd: h.dataDir, mode, model, ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}) }), ...(o.frozenVersion !== undefined ? { version: o.frozenVersion } : {}) };
  const plain = acp.hostClientSource(new HostClient({ dataDir: h.dataDir, id: h.hostId }), { dataDir: h.dataDir, id: h.hostId }, { ...(o.pageRecords !== undefined ? { pageRecords: o.pageRecords } : {}) });
  const real = o.source ? o.source(plain) : undefined;
  const made = await acp.createAcpHostTransport({
    dataDir: h.dataDir,
    taskId: ids.taskId,
    runId: ids.runId,
    currentDriverVersion: o.currentVersion ?? cursor.CURSOR_ACP_DRIVER_VERSION,
    driver: frozen,
    how: { attach: { hostId: h.hostId, acp: { autoReply: cursor.CURSOR_HOST_ACP_POLICY.autoReply } } },
    steerText: o.steerText ?? (async (msg) => (msg === FIRST_MSG ? FIRST_TEXT : null)),
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
    ...(real ? { source: real } : {}),
  });
  if (made.outcome !== "ready") throw new Error(`attach failed: ${made.message}`);
  const agent = cursor.spawnCursorViaAcp({
    taskId: ids.taskId,
    runId: ids.runId,
    cwd: h.dataDir,
    promptText: FIRST_TEXT,
    mode,
    model,
    onChunk: chunks.onChunk,
    transport: made.transport,
    registerAsk: scriptedAsk(cards),
    ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}),
    ...(o.driverVersion !== undefined ? { driverVersion: o.driverVersion } : {}),
    ...(o.handshakeOrders ? { handshakeOrders: o.handshakeOrders } : {}),
  });
  disposers.push(() => made.transport.dispose());
  return { agent, transport: made.transport, chunks, cards };
}

/** A whole turn on a real host, attached by the same path a restarted core takes. */
async function liveRun(scenario: string): Promise<Raw & { rows: Row[] }> {
  const h = await launchRaw(scenario);
  const a = await attach(h);
  expect(await finish(a)).toBe(0);
  a.transport.dispose();
  return { ...h, rows: normalized(h.runId) };
}

const liveCache = new Map<string, Promise<Raw & { rows: Row[] }>>();
const live = (scenario: string): Promise<Raw & { rows: Row[] }> => {
  let p = liveCache.get(scenario);
  if (!p) {
    p = liveRun(scenario);
    liveCache.set(scenario, p);
  }
  return p;
};

// -- a record source driven by the test --------------------------------------------------------------------------------------

interface Scripted {
  source: ReturnType<typeof acp.hostClientSource>;
  sent: HostCommand[];
  closed: () => boolean;
  /** Delivers the records and `connected`; called by `start` unless `manual`. */
  deliver: () => void;
}

function scriptedSource(records: HostRecord[], o: { upTo?: number; manual?: boolean; gone?: boolean } = {}): Scripted {
  const sent: HostCommand[] = [];
  let closed = false;
  let handlers: Parameters<ReturnType<typeof acp.hostClientSource>["start"]>[0] | null = null;
  const deliver = (): void => {
    const slice = records.slice(0, o.upTo ?? records.length);
    const scan = new acp.AcpWindowScanner();
    for (const r of slice) scan.add(r);
    handlers!.window(scan.info());
    for (const r of slice) handlers!.record(r);
  };
  return {
    source: {
      start(h) {
        handlers = h;
        if (!o.manual) setImmediate(deliver);
      },
      send: async (cmd) => {
        sent.push(cmd);
      },
      close() {
        closed = true;
      },
    },
    sent,
    closed: () => closed,
    deliver,
  };
}

interface Driven {
  agent: SpawnedAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: HostRun["cards"];
  script: Scripted;
}

/** The cursor driver over a scripted log (`upTo` records of it). */
function drive(records: HostRecord[], run: { taskId: string; runId: string }, o: { upTo?: number; manual?: boolean; stallMs?: number; frozen?: number; model?: string } = {}): Driven {
  const script = scriptedSource(records, { ...(o.upTo !== undefined ? { upTo: o.upTo } : {}), ...(o.manual ? { manual: true } : {}) });
  const transport = new acp.AcpHostTransport({
    source: script.source,
    runId: run.runId,
    firstMsg: FIRST_MSG,
    steerText: async (msg) => (msg === FIRST_MSG ? FIRST_TEXT : null),
    driverVersion: { frozen: o.frozen ?? cursor.CURSOR_ACP_DRIVER_VERSION, current: cursor.CURSOR_ACP_DRIVER_VERSION },
    answersPermissions: true,
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
  });
  const chunks = sink(run.runId);
  const cards: HostRun["cards"] = [];
  const agent = cursor.spawnCursorViaAcp({
    taskId: run.taskId,
    runId: run.runId,
    cwd: "/work",
    promptText: FIRST_TEXT,
    mode: "plan",
    model: o.model ?? "composer-1",
    onChunk: chunks.onChunk,
    transport,
    registerAsk: scriptedAsk(cards),
  });
  disposers.push(() => transport.dispose());
  return { agent, transport, chunks, cards, script };
}

/** The turn's end, then the end of the replay (a tool row's in-place rewrite waits for it), then the saves. */
async function finish(x: { agent: SpawnedAgent; transport: InstanceType<typeof acp.AcpHostTransport>; chunks: ReturnType<typeof sink> }): Promise<number> {
  const code = await x.agent.done;
  await waitUntil(() => !x.transport.replaying, 10_000, "the replay to end");
  await x.chunks.flush();
  return code;
}

const notReplaying = (d: Driven) => waitUntil(() => !d.transport.replaying, 10_000, "the replay to end");

// ======================================================================================================================
// ids: `<kind>:<run>:<record seq>:<index>`, tool rows `tool_call:<run>:<id>:<phase>`
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("event ids", () => {
  test("text, thinking and status rows are named after the host record they come from; every row has an id", async () => {
    const t = await live("thinking");
    const u = await live("usage");
    const recs = hostRecords(t.dataDir, t.hostId);
    const seqOf = (needle: string) => recs.find((r) => r.k === "out" && r.line.includes(needle))!.seq;
    const rows = rowsOf(t.runId);
    expect(rows.map((r) => [r.stream, r.data, r.lineUuid])).toEqual([
      ["thinking", "hmm ok", `thinking:${t.runId}:${seqOf("hmm")}:0`],
      ["assistant", "Hi there", `assistant:${t.runId}:${seqOf('"Hi"')}:0`],
    ]);
    const urecs = hostRecords(u.dataDir, u.hostId);
    const reply = urecs.filter((r) => r.k === "out" && r.line.includes('"inputTokens"'))[0]!;
    const urows = rowsOf(u.runId);
    expect(urows).toHaveLength(1);
    expect(urows[0]!.stream).toBe("status");
    expect(urows[0]!.data.startsWith((await import("../shared/types.ts")).FX_USAGE_STATUS_PREFIX)).toBe(true);
    expect(urows[0]!.lineUuid).toBe(`status:${u.runId}:${reply.seq}:0`);
    for (const r of [...rows, ...urows]) expect(r.lineUuid).not.toBeNull();
  }, 60_000);

  test("tool rows carry the run id, and the started row is rewritten in place to the last payload", async () => {
    const t = await live("tool");
    const rows = rowsOf(t.runId);
    expect(rows.map((r) => [r.stream, r.lineUuid])).toEqual([
      ["tool_use", `tool_call:${t.runId}:sh-1:started`],
      ["tool_result", `tool_call:${t.runId}:sh-1:completed`],
    ]);
    expect(JSON.parse(rows[0]!.data).input).toEqual({ command: "ls" });
  }, 60_000);

  test("two runs of the same script save the same rows apart from the run id", async () => {
    const a = await live("thinking");
    const b = await liveRun("thinking");
    // the record numbers of two real hosts agree: same stub, same script
    expect(b.rows).toEqual(a.rows);
    const tool = await live("tool");
    expect(tool.rows).toEqual((await liveRun("tool")).rows);
  }, 60_000);
});

// ======================================================================================================================
// rule 2: a steer and a Stop in the log are replayed through the driver's own calls
// ======================================================================================================================

interface Mini {
  steer(msg: string, text: string): void;
  steered: Array<[string, string]>;
  logOnly: { n: number };
  cancels: { n: number };
  replies: number[];
}

/** The smallest ACP driver: initialize, session/new, session/prompt, and `steer` writes another session/prompt. */
function miniDriver(transport: InstanceType<typeof acp.AcpHostTransport>, o: { hasSteer: boolean }): Mini {
  let next = 1;
  const mini: Mini = { steer: () => {}, steered: [], logOnly: { n: 0 }, cancels: { n: 0 }, replies: [] };
  const send = (method: string, params: unknown, msg?: string): void => {
    transport.writeLine(JSON.stringify({ jsonrpc: "2.0", id: next++, method, params }), msg !== undefined ? { msg } : {});
  };
  mini.steer = (msg, text) => send("session/prompt", { sessionId: "sess-new", prompt: [{ type: "text", text }] }, msg);
  transport.onStdout((line) => {
    const m = JSON.parse(line) as { id?: number };
    if (m.id === undefined) return;
    mini.replies.push(m.id);
    if (m.id === 1) send("session/new", { cwd: "/x", mcpServers: [] });
    else if (m.id === 2) send("session/prompt", { sessionId: "sess-new", prompt: [{ type: "text", text: FIRST_TEXT }] });
  });
  transport.onStdoutEnd(() => {});
  transport.onStderr(() => {});
  transport.onFatal(() => {});
  transport.start({
    cancel: () => {
      mini.cancels.n++;
    },
    ...(o.hasSteer
      ? {
          steer: (msg: string, text: string) => {
            mini.steered.push([msg, text]);
            mini.steer(msg, text);
          },
        }
      : {}),
    logOnly: () => {
      mini.logOnly.n++;
    },
    detached: () => {},
  });
  send("initialize", {});
  return mini;
}

async function attachMini(h: Raw, o: { hasSteer: boolean; steerText?: (msg: string) => Promise<string | null> }) {
  const made = await acp.createAcpHostTransport({
    dataDir: h.dataDir,
    taskId: h.taskId,
    runId: h.runId,
    currentDriverVersion: 1,
    driver: { version: 1 },
    how: { attach: { hostId: h.hostId, acp: { autoReply: cursor.CURSOR_HOST_ACP_POLICY.autoReply } } },
    ...(o.steerText ? { steerText: o.steerText } : {}),
    stallMs: 600,
  });
  if (made.outcome !== "ready") throw new Error("attach failed");
  disposers.push(() => made.transport.dispose());
  return { transport: made.transport, mini: miniDriver(made.transport, o) };
}

describe.skipIf(WINDOWS_SKIP)("rule 2: a steer and a Stop in the log", () => {
  test("a steer in the log reaches the driver's own steer with the text of its queued message, and is sent only once", async () => {
    const h = await launchRaw("plain");
    const a = await attachMini(h, { hasSteer: true, steerText: async (m) => (m === "msg-steer" ? "steer text" : null) });
    await waitUntil(() => a.mini.replies.includes(3), 10_000, "the first prompt's reply");
    a.mini.steer("msg-steer", "steer text");
    await waitUntil(() => a.mini.replies.includes(4), 10_000, "the steer's reply");
    a.transport.dispose();
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").map((r) => (r.k === "sent" ? r.msg : null))).toEqual([FIRST_MSG, "msg-steer"]);

    const b = await attachMini(h, { hasSteer: true, steerText: async (m) => (m === "msg-steer" ? "steer text" : null) });
    await waitUntil(() => !b.transport.replaying, 10_000, "the replay to end");
    expect(b.mini.steered).toEqual([["msg-steer", "steer text"]]);
    expect(b.transport.logOnly).toBe(false);
    expect(b.mini.replies).toEqual([1, 2, 3, 4]);
    await sleep(150);
    // nothing was sent twice: the host's log and the agent both saw two prompts
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt")).toHaveLength(2);
    expect(stubReceived(h.capture, "session/prompt")).toHaveLength(2);
    expect(stubReceived(h.capture, "initialize")).toHaveLength(1);
    b.transport.dispose();
  }, 60_000);

  test("a steer whose text is gone from queued_inputs, or a driver that cannot steer, goes log-only", async () => {
    const h = await launchRaw("plain");
    const a = await attachMini(h, { hasSteer: true });
    await waitUntil(() => a.mini.replies.includes(3), 10_000, "the first prompt's reply");
    a.mini.steer("msg-steer", "steer text");
    await waitUntil(() => a.mini.replies.includes(4), 10_000, "the steer's reply");
    a.transport.dispose();

    const missing = await attachMini(h, { hasSteer: true, steerText: async () => null });
    await waitUntil(() => !missing.transport.replaying, 10_000, "the replay to end");
    expect(missing.transport.logOnly).toBe(true);
    expect(missing.transport.logOnlyWhy).toContain("msg-steer");
    expect(missing.mini.logOnly.n).toBe(1);
    expect(missing.mini.steered).toEqual([]);
    missing.transport.dispose();

    const noSteer = await attachMini(h, { hasSteer: false });
    await waitUntil(() => !noSteer.transport.replaying, 10_000, "the replay to end");
    expect(noSteer.transport.logOnly).toBe(true);
    expect(noSteer.mini.logOnly.n).toBe(1);
    noSteer.transport.dispose();
    await sleep(100);
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt")).toHaveLength(2);
  }, 60_000);

  test("a Stop in the log ends the replayed run the way a Stop does, and the cancel is not sent again", async () => {
    const run = await startOnHost("hold", { mode: "plan" });
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose(); // the core goes away
    // The Stop, recorded while no core is there.
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-1", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } }) });
    raw.close();
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/cancel").length === 1, 10_000, "the recorded Stop");

    const b = await attach(run);
    expect(await b.agent.done).toBe(1);
    await waitUntil(() => hostRecords(run.dataDir, run.hostId).some((r) => r.k === "cmd" && r.type === "stop"), 10_000, "the host's stop");
    const recs = hostRecords(run.dataDir, run.hostId);
    expect(sentOf(recs, "session/cancel")).toHaveLength(1);
    expect(stubReceived(run.capture, "session/cancel")).toHaveLength(1);

    // The Stop ends the driver by itself: with the log cut at the recorded Stop (the agent's reply is not in
    // it) the driver is done at once, and the cancel it wrote is the one the log holds, not a second one.
    const cancel = recs.find((r) => r.k === "sent" && r.method === "session/cancel")!;
    const fresh = newRun();
    const d = drive(recs, fresh, { upTo: cancel.seq });
    expect(await finish(d)).toBe(1);
    expect(d.script.sent.filter((c) => c.type === "stdin-line")).toEqual([]);
    expect(d.script.sent.filter((c) => c.type === "stop")).toHaveLength(1);
  }, 60_000);
});

// ======================================================================================================================
// rules 1 and 3: sending off while replaying, then what the driver produced and the log does not hold is sent
// ======================================================================================================================

const rec = (seq: number, body: Record<string, unknown>): HostRecord => ({ seq, at: 0, ...body }) as HostRecord;
const ok = (id: number, result: unknown = {}) => JSON.stringify({ jsonrpc: "2.0", id, result });

describe.skipIf(WINDOWS_SKIP)("rules 1 and 3: sending is off while replaying; the rest is sent at the end", () => {
  test("nothing is sent before the log is walked, and then only what the log does not hold, in order", async () => {
    const run = newRun();
    const records: HostRecord[] = [
      rec(1, { k: "cmd", id: FIRST_MSG, type: "prompt", msg: FIRST_MSG }),
      rec(2, { k: "starting" }),
      rec(3, { k: "launched", agent: { pid: 1, start: "s", cmd: "c" } }),
      rec(4, { k: "sent", rpc: 1, method: "initialize" }),
      rec(5, { k: "out", line: ok(1, { protocolVersion: 1 }) }),
    ];
    const d = drive(records, run, { manual: true });
    await sleep(50);
    expect(d.transport.replaying).toBe(true);
    expect(d.script.sent).toEqual([]); // initialize is held, not sent
    d.script.deliver();
    await notReplaying(d);
    await sleep(30);
    expect(d.transport.replaying).toBe(false);
    // initialize is in the log, so it is not sent again; session/new was never sent, so it is, now
    expect(d.script.sent.map((c) => [c.id, c.type, JSON.parse(String(c.line)).method])).toEqual([[`acp:${run.runId}:req:2:session/new`, "stdin-line", "session/new"]]);
    d.transport.dispose();
  }, 30_000);

  test("a handshake request is not answered before the driver has produced the request it answers (F34)", async () => {
    const run = newRun();
    // The transport holds the log's `sent session/new` until the driver writes it, and feeds the reply after
    // that, never before: the driver (no model, mode plan) goes on with set_mode on the session the log opened.
    const records: HostRecord[] = [
      rec(1, { k: "cmd", id: FIRST_MSG, type: "prompt", msg: FIRST_MSG }),
      rec(2, { k: "sent", rpc: 1, method: "initialize" }),
      rec(3, { k: "out", line: ok(1, { protocolVersion: 1 }) }),
      rec(4, { k: "sent", rpc: 2, method: "session/new" }),
      rec(5, { k: "out", line: ok(2, { sessionId: "sess-new" }) }),
    ];
    const d = drive(records, run, { model: "" });
    await notReplaying(d);
    // session/new was produced after the initialize reply was fed, and its reply came after it: the session id is known
    await waitUntil(() => d.script.sent.length > 0, 5_000, "the first line after the replay");
    const methods = d.script.sent.map((c) => JSON.parse(String(c.line)).method);
    expect(methods).toEqual(["session/set_mode"]);
    expect(JSON.parse(String(d.script.sent[0]!.line)).params.sessionId).toBe("sess-new");
    d.transport.dispose();
  }, 30_000);
});

// ======================================================================================================================
// rule 4: an inbound request nobody answered becomes a card again; an answered one does not
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 4: an unanswered request becomes a card again", () => {
  test("a question open when the core went away is a card again, with the same id, and its answer reaches the agent once", async () => {
    const run = await startOnHost("ask", { mode: "plan" });
    await waitUntil(() => run.cards.length === 1, 10_000, "the first card");
    const first = run.cards[0]!.cardId;
    run.agent.dispose(); // crash: the card is open

    const b = await attach(run);
    await waitUntil(() => b.cards.length === 1, 10_000, "the card again");
    const req = hostRecords(run.dataDir, run.hostId).find((r) => r.k === "out" && r.line.includes("cursor/ask_question"))!;
    const rpcId = (JSON.parse((req as { line: string }).line) as { id: number }).id;
    expect(b.cards[0]!.cardId).toBe(first);
    expect(first).toBe(cursor.cursorCardId(run.runId, rpcId));
    b.cards[0]!.answer({ outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["b"] }] });
    expect(await b.agent.done).toBe(0);
    await waitUntil(() => readCursorAcpCapture(run.capture).some((r) => r.label === "ask-result"), 10_000, "the answer");
    expect(readCursorAcpCapture(run.capture).filter((r) => r.label === "ask-result")).toHaveLength(1);
    const answered = hostRecords(run.dataDir, run.hostId).filter((r) => r.k === "sent" && r.rpc === rpcId && r.outcome !== undefined);
    expect(answered).toHaveLength(1);
  }, 60_000);

  test("a question the log holds an answer for makes no card, and the answer is not written again", async () => {
    const run = await startOnHost("ask", { mode: "plan" });
    await waitUntil(() => run.cards.length === 1, 10_000, "the card");
    run.cards[0]!.answer({ outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] });
    expect(await finish(run)).toBe(0);
    const expected = normalized(run.runId);

    const fresh = newRun();
    const b = await attach(run, { as: fresh });
    expect(await finish(b)).toBe(0);
    expect(b.cards).toEqual([]);
    expect(normalized(fresh.runId)).toEqual(expected);
    expect(readCursorAcpCapture(run.capture).filter((r) => r.label === "ask-result")).toHaveLength(1);
  }, 60_000);
});

// ======================================================================================================================
// F35, P7: the host answers a permission request with no core connected
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("a permission request is answered by the host's policy", () => {
  test("the agent gets allow-once with no core connected; a core that joins later makes no card and sends no answer", async () => {
    const h = await launchRaw("permission");
    const client = new HostClient({ dataDir: h.dataDir, id: h.hostId });
    await client.connect(0);
    const line = (o: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...o });
    await client.send({ id: "r1", type: "stdin-line", line: line({ id: 1, method: "initialize", params: {} }) });
    await client.send({ id: "r2", type: "stdin-line", line: line({ id: 2, method: "session/new", params: { cwd: h.dataDir, mcpServers: [] } }) });
    await client.send({ id: "r3", type: "stdin-line", line: line({ id: 3, method: "session/set_config_option", params: { sessionId: "sess-new", configId: "model", value: "composer-1" } }) });
    await client.send({ id: "r4", type: "stdin-line", line: line({ id: 4, method: "session/set_mode", params: { sessionId: "sess-new", modeId: "plan" } }) });
    await client.send({ id: "r5", type: "stdin-line", msg: FIRST_MSG, line: line({ id: 5, method: "session/prompt", params: { sessionId: "sess-new", prompt: [{ type: "text", text: FIRST_TEXT }] } }) });
    client.close(); // no core from here on

    const got = await waitUntil(() => readCursorAcpCapture(h.capture).find((r) => r.label === "permission-result"), 15_000, "the agent's permission result");
    expect(got.msg).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    await waitUntil(() => hostRecords(h.dataDir, h.hostId).some((r) => r.k === "out" && r.line.includes('"id":5')), 10_000, "the prompt's reply");
    const answers = hostRecords(h.dataDir, h.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined);
    expect(answers.map((r) => (r.k === "sent" ? r.outcome : ""))).toEqual(["selected:allow-once"]);

    const b = await attach(h, { mode: "plan" });
    expect(await b.agent.done).toBe(0);
    expect(b.cards).toEqual([]);
    expect(readCursorAcpCapture(h.capture).filter((r) => r.label === "permission-result")).toHaveLength(1);
    // the agent was told once, by the host: the driver wrote no answer of its own
    await sleep(200);
    const answersSeen = readCursorAcpCapture(h.capture).filter((r) => r.label === "in" && (r.msg as { result?: unknown }).result !== undefined);
    expect(answersSeen).toHaveLength(1);
    expect(hostRecords(h.dataDir, h.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined)).toHaveLength(1);
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "initialize")).toHaveLength(1);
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
  // initialize, session/new, set_config_option, set_mode, session/prompt: five lines, so six places to crash
  for (const scenario of ["thinking", "tool"]) {
    for (let n = 0; n <= 5; n++) {
      test(`${scenario}: the core goes away after ${n} of 5 lines were sent; a fresh transport and driver save the rows an uninterrupted run saves`, async () => {
        const expected = (await live(scenario)).rows;
        const h = await launchRaw(scenario);
        const holder: { transport: InstanceType<typeof acp.AcpHostTransport> | null } = { transport: null };
        const a = await attach(h, { source: (real) => crashingSource(real, n, () => holder.transport?.dispose()) });
        holder.transport = a.transport;
        if (n === 0) a.transport.dispose(); // before a single line was sent
        else await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), n === 5 ? "session/prompt" : "initialize").length > 0, 10_000, "the line");
        await sleep(100);
        a.transport.dispose();
        await a.chunks.flush();

        const b = await attach(h);
        expect(await finish(b)).toBe(0);
        expect(normalized(h.runId)).toEqual(expected);
        // each request went to the agent exactly once, whoever sent it
        for (const method of ["initialize", "session/new", "session/set_config_option", "session/set_mode", "session/prompt"]) {
          expect(stubReceived(h.capture, method)).toHaveLength(1);
        }
      }, 60_000);
    }
  }
});

// ======================================================================================================================
// the prefix property: a prefix of the log replayed, then the whole log, gives the rows of the live run
// ======================================================================================================================

const PREFIX_SCENARIOS = ["thinking", "tool", "plan", "usage", "tool-after-result", "ask"];

describe.skipIf(WINDOWS_SKIP)("the prefix property", () => {
  for (const scenario of PREFIX_SCENARIOS) {
    test(`${scenario}: for every prefix of the host's log, replaying it and then the whole log saves the live run's rows`, async () => {
      let expected: Row[];
      let records: HostRecord[];
      let source: { dataDir: string; hostId: string };
      if (scenario === "ask") {
        const run = await startOnHost("ask", { mode: "plan" });
        await waitUntil(() => run.cards.length === 1, 10_000, "the card");
        run.cards[0]!.answer({ outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["b"] }] });
        expect(await finish(run)).toBe(0);
        expected = normalized(run.runId);
        records = hostRecords(run.dataDir, run.hostId);
        source = run;
      } else {
        const l = await live(scenario);
        expected = l.rows;
        records = hostRecords(l.dataDir, l.hostId);
        source = l;
      }
      expect(records.length).toBeGreaterThan(8);
      const cardIds = new Set<string>();
      for (let k = 0; k <= records.length; k++) {
        const run = newRun();
        const a = drive(records, run, { upTo: k });
        await notReplaying(a);
        a.transport.dispose();
        await a.chunks.flush();
        for (const c of a.cards) cardIds.add(c.cardId.split(run.runId).join("RUN"));
        // what the prefix saved is a prefix of the live run's rows (same order, same ids)
        const partial = normalized(run.runId);
        expect(partial.map((r) => r.lineUuid)).toEqual(expected.slice(0, partial.length).map((r) => r.lineUuid));

        const b = drive(records, run);
        expect(await finish(b)).toBe(0);
        for (const c of b.cards) cardIds.add(c.cardId.split(run.runId).join("RUN"));
        const rows = normalized(run.runId);
        expect(rows).toEqual(expected);
        for (const r of rows) expect(r.lineUuid).not.toBeNull();
        // with the whole log nothing is left to send but a Stop to the host
        expect(b.script.sent.filter((c) => c.type === "stdin-line")).toEqual([]);
      }
      // a card made again is the same card
      expect(cardIds.size).toBeLessThanOrEqual(1);
      void source;
    }, 120_000);
  }
});

// ======================================================================================================================
// F37: no cut-off row
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("F37: no cut-off row after a disconnect in the middle of a message", () => {
  test("a message half received when the core lets go is not saved; the whole of it is, under its id, by the next driver", async () => {
    const l = await live("thinking");
    const records = hostRecords(l.dataDir, l.hostId);
    const cut = records.find((r) => r.k === "out" && r.line.includes('"Hi"'))!; // " there" has not arrived
    const run = newRun();
    const a = drive(records, run, { upTo: cut.seq });
    await notReplaying(a);
    a.transport.dispose(); // the disconnect
    // Whatever ends the old driver afterwards (a Stop, its own timer) must not flush half a message.
    a.agent.kill();
    await sleep(100);
    await a.chunks.flush();
    expect(rowsOf(run.runId).some((r) => r.data.includes("Hi"))).toBe(false);
    expect(a.chunks.emitted.some((c) => c.data.includes("Hi"))).toBe(false);

    const b = drive(records, run);
    expect(await finish(b)).toBe(0);
    expect(normalized(run.runId)).toEqual(l.rows);
    expect(rowsOf(run.runId).find((r) => r.stream === "assistant")!.data).toBe("Hi there");
  }, 60_000);

  test("a turn that ends (the reply, a tool call) still saves the text before it", async () => {
    const l = await live("thinking");
    const records = hostRecords(l.dataDir, l.hostId);
    const run = newRun();
    const d = drive(records, run);
    expect(await finish(d)).toBe(0);
    expect(rowsOf(run.runId).map((r) => r.data)).toEqual(["hmm ok", "Hi there"]);
  }, 60_000);
});

// ======================================================================================================================
// rule 5: log-only
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 5: log-only", () => {
  test("a driver version newer than this code maps the log and ends the turn from it, with the live run's rows", async () => {
    const l = await live("thinking");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, frozenVersion: 2, currentVersion: 1 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain("newer");
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a driver version older than this code keeps its own order and replays normally", async () => {
    const l = await live("thinking");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, frozenVersion: 1, currentVersion: 2 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(false);
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a replay that makes no progress goes log-only after the stall limit and still ends from the log", async () => {
    const l = await live("thinking");
    const fresh = newRun();
    const started = Date.now();
    // This driver sends no set_config_option, which the log holds: the walk waits for it, then gives up.
    const b = await attach(l, { as: fresh, model: "", stallMs: 300 });
    expect(await finish(b)).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain("no progress");
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a working agent is never ended by log-only: the run goes on until the agent's own reply", async () => {
    const run = await startOnHost("hold", { mode: "plan" });
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose();
    const b = await attach(run, { as: newRun(), frozenVersion: 2, currentVersion: 1 });
    let ended = false;
    void b.agent.done.then(() => {
      ended = true;
    });
    await sleep(500);
    expect(b.transport.logOnly).toBe(true);
    expect(ended).toBe(false);
    const pid = hostPid(run.dataDir, run.hostId)!;
    expect(pidAlive(pid)).toBe(true);
    expect(hostRecords(run.dataDir, run.hostId).some((r) => r.k === "cmd" && r.type === "stop")).toBe(false);
    // the agent's own end reaches the log-only driver as a record
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-2", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } }) });
    raw.close();
    expect(await b.agent.done).toBe(1);
  }, 60_000);

  test("log-only with no prompt sent stops the host and reports restart-needed", async () => {
    const h = await launchRaw("plain");
    const raw = new HostClient({ dataDir: h.dataDir, id: h.hostId });
    await raw.connect(0);
    await raw.send({ id: "r1", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
    raw.close();
    const b = await attach(h, { frozenVersion: 2, currentVersion: 1 });
    const why = await b.transport.restartNeeded;
    expect(why).toContain("newer");
    await waitUntil(() => hostRecords(h.dataDir, h.hostId).some((r) => r.k === "cmd" && r.type === "stop"), 10_000, "the host's stop");
    expect(sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt")).toHaveLength(0);
    const pid = hostPid(h.dataDir, h.hostId)!;
    await waitUntil(() => !pidAlive(pid), 10_000, "the host to end");
  }, 60_000);

  test("acpDriverVersionStatus: equal is current, lower is older, higher or unreadable is newer", () => {
    expect(acp.acpDriverVersionStatus(1, 1)).toBe("current");
    expect(acp.acpDriverVersionStatus(1, 2)).toBe("older");
    expect(acp.acpDriverVersionStatus(3, 2)).toBe("newer");
    for (const bad of [0, -1, 1.5, "1", null, undefined]) expect(acp.acpDriverVersionStatus(bad, 1)).toBe("newer");
  });
});

// ======================================================================================================================
// what T60 calls
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("the entry points T60 calls", () => {
  test("reattachCursorOnHost rebuilds the driver from the host's frozen options and the first prompt, and replays the log", async () => {
    const l = await live("tool");
    const chunks = sink(l.runId);
    const r = await cursor.reattachCursorOnHost({
      dataDir: l.dataDir,
      hostId: l.hostId,
      onChunk: chunks.onChunk,
      steerText: async (msg) => (msg === FIRST_MSG ? FIRST_TEXT : null),
    });
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    expect(r.frozen).toMatchObject({ version: cursor.CURSOR_ACP_DRIVER_VERSION, taskId: l.taskId, runId: l.runId, mode: "plan", model: "composer-1", resumeSessionId: null });
    expect(await finish({ agent: r.agent, transport: r.transport, chunks })).toBe(0);
    expect(normalized(l.runId)).toEqual(l.rows); // the same rows, none added
  }, 60_000);

  test("reattachCursorOnHost reports a host with no state, and a first prompt it cannot find", async () => {
    const l = await live("plain");
    const chunks = sink(l.runId);
    expect(await cursor.reattachCursorOnHost({ dataDir: l.dataDir, hostId: newHostId(), onChunk: chunks.onChunk })).toMatchObject({ outcome: "no-state" });
    expect(await cursor.reattachCursorOnHost({ dataDir: l.dataDir, hostId: l.hostId, onChunk: chunks.onChunk, steerText: async () => null })).toEqual({ outcome: "no-first-prompt" });
  }, 60_000);

  test("spawnCursorOnHost launches the host, runs the turn and ends it; the frozen options carry the driver version", async () => {
    const run = await startOnHost("thinking", { mode: "plan" });
    expect(await finish(run)).toBe(0);
    const st = readHostState(run.dataDir, run.hostId);
    expect(st.kind === "ok" && st.state.driver).toMatchObject({ version: cursor.CURSOR_ACP_DRIVER_VERSION, runId: run.runId, mode: "plan" });
    expect(st.kind === "ok" && st.state.mode).toBe("acp");
    expect(rowsOf(run.runId).map((r) => r.data)).toEqual(["hmm ok", "Hi there"]);
    expect(cursor.parseFrozenCursorDriver(st.kind === "ok" ? st.state.driver : null)).not.toBeNull();
    expect(cursor.parseFrozenCursorDriver({ version: 0 })).toBeNull();
    run.agent.dispose();
  }, 60_000);
});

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
  const inCount = (capture: string): number => readCursorAcpCapture(capture).filter((r) => r.label === "in").length;

  /** The run is working (its prompt was sent and not answered), the core that started it is gone. */
  async function workingHost(): Promise<Awaited<ReturnType<typeof startOnHost>>> {
    const run = await startOnHost("hold", { mode: "plan" });
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose();
    return run;
  }

  const fallbackOf = (run: { taskId: string; runId: string; dataDir: string }) => ({
    taskId: run.taskId,
    runId: run.runId,
    cwd: run.dataDir,
    mode: "plan",
    model: "composer-1",
    resumeSessionId: null,
  });

  /** Follows the run log-only: nothing new reaches the agent, the host is not stopped, the run is not restarted, and the agent's own end ends it. */
  async function expectFollowedLogOnly(run: Awaited<ReturnType<typeof workingHost>>, r: Awaited<ReturnType<typeof cursor.reattachCursorOnHost>>): Promise<void> {
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    const before = inCount(run.capture);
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
    expect(inCount(run.capture)).toBe(before);
    // the agent's own end reaches the log-only driver as a record, and the run ends with it
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: `stop-${run.runId}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } }) });
    raw.close();
    expect(await r.agent.done).toBe(1);
    expect(restarted).toBe(false);
  }

  test("an unparseable driver block: without the run's own facts it is `bad-driver` (the caller waits); with them the live run is followed log-only", async () => {
    const run = await workingHost();
    corruptDriverBlock(run.dataDir, run.hostId, { version: "x", junk: [1, 2] });
    const chunks = sink(run.runId);
    const common = { dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: async (msg: string) => (msg === FIRST_MSG ? FIRST_TEXT : null) };
    expect(await cursor.reattachCursorOnHost(common)).toEqual({ outcome: "bad-driver" });
    expect(hostRecords(run.dataDir, run.hostId).some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    const r = await cursor.reattachCursorOnHost({ ...common, logOnlyFallback: fallbackOf(run) });
    await expectFollowedLogOnly(run, r);
  }, 60_000);

  test("a driver block that is missing altogether is followed log-only too", async () => {
    const run = await workingHost();
    corruptDriverBlock(run.dataDir, run.hostId, null);
    const chunks = sink(run.runId);
    const r = await cursor.reattachCursorOnHost({
      dataDir: run.dataDir,
      hostId: run.hostId,
      onChunk: chunks.onChunk,
      steerText: async (msg) => (msg === FIRST_MSG ? FIRST_TEXT : null),
      logOnlyFallback: fallbackOf(run),
    });
    await expectFollowedLogOnly(run, r);
  }, 60_000);

  test("a first prompt whose text is gone from queued_inputs: `no-first-prompt` without the run's facts, log-only with them; the prompt is never sent again", async () => {
    const run = await workingHost();
    const chunks = sink(run.runId);
    const common = { dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: async () => null };
    expect(await cursor.reattachCursorOnHost(common)).toEqual({ outcome: "no-first-prompt" });
    const r = await cursor.reattachCursorOnHost({ ...common, logOnlyFallback: fallbackOf(run) });
    if (r.outcome === "ready") expect(r.frozen.version).toBeGreaterThan(cursor.CURSOR_ACP_DRIVER_VERSION);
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
    const r = await cursor.reattachCursorOnHost({ dataDir: run.dataDir, hostId: starting, onChunk: chunks.onChunk, logOnlyFallback: fallbackOf(run) });
    expect(r).toEqual({ outcome: "no-first-prompt" });
    expect(hostRecords(run.dataDir, run.hostId).some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    expect(pidAlive(hostPid(run.dataDir, run.hostId)!)).toBe(true);
    // end the working agent so the host exits by itself
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: `stop-${run.runId}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } }) });
    raw.close();
  }, 60_000);
});

// ======================================================================================================================
// command ids: a function of the line, so a core that restarts cannot shift them
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("command ids are a function of the line the driver writes", () => {
  test("a second card answered after a restart is run by the host: both answers reach the agent once", async () => {
    const run = await startOnHost("two", { mode: "plan" });
    await waitUntil(() => run.cards.length === 2, 10_000, "both cards");
    run.cards[0]!.answer({ outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] });
    await waitUntil(() => hostRecords(run.dataDir, run.hostId).some((r) => r.k === "sent" && r.outcome !== undefined), 10_000, "the first answer");
    run.agent.dispose(); // the core restarts with one card answered

    // The new driver does not write the answered request's reply again, so every ordinal after it would be one behind.
    const b = await attach(run);
    await waitUntil(() => b.cards.length === 1, 10_000, "the open card again");
    b.cards[0]!.answer({ outcome: "answered", answers: [{ questionId: "q2", selectedOptionIds: ["d"] }] });
    expect(await finish(b)).toBe(0);
    await waitUntil(() => readCursorAcpCapture(run.capture).some((r) => r.label === "ask-result"), 10_000, "the agent's results");
    const results = readCursorAcpCapture(run.capture).filter((r) => r.label === "ask-result");
    expect(results).toHaveLength(1);
    expect(results[0]!.msg as unknown[]).toHaveLength(2);
    const answersSeen = readCursorAcpCapture(run.capture).filter((r) => r.label === "in" && (r.msg as { result?: unknown }).result !== undefined);
    expect(answersSeen).toHaveLength(2);
    const recs = hostRecords(run.dataDir, run.hostId);
    expect(recs.filter((r) => r.k === "sent" && r.outcome !== undefined)).toHaveLength(2);
    const cmdIds = recs.filter((r) => r.k === "cmd" && r.type === "stdin-line").map((r) => (r.k === "cmd" ? r.id : ""));
    expect(cmdIds.filter((id) => id.includes(":resp:"))).toHaveLength(2);
    expect(new Set(cmdIds).size).toBe(cmdIds.length);
  }, 60_000);

  const records0: HostRecord[] = [
    rec(1, { k: "cmd", id: FIRST_MSG, type: "prompt", msg: FIRST_MSG }),
    rec(2, { k: "launched", agent: { pid: 1, start: "s", cmd: "c" } }),
    rec(3, { k: "sent", rpc: 1, method: "initialize" }),
    rec(4, { k: "out", line: ok(1, { protocolVersion: 1 }) }),
    // the agent asked for something this driver does not know; the first core answered -32601, which the log records
    rec(5, { k: "out", line: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "foo/bar", params: {} }) }),
    rec(6, { k: "sent", rpc: 7, outcome: "error" }),
  ];

  test("a request answered with -32601 in the log is not written again, and what the driver writes next has the id of its own line", async () => {
    const run = newRun();
    const d = drive(records0, run);
    await notReplaying(d);
    await sleep(30);
    // session/new, whatever came before it in the log, is `req:2:session/new`; the answered request left no gap
    expect(d.script.sent.map((c) => c.id)).toEqual([`acp:${run.runId}:req:2:session/new`]);
    d.transport.dispose();
  }, 30_000);

  test("every kind of line has its own id: responses and requests by rpc id, notifications by method and count, the rest by count", async () => {
    const run = newRun();
    const script = scriptedSource([]);
    const t = new acp.AcpHostTransport({ source: script.source, runId: run.runId, firstMsg: FIRST_MSG, driverVersion: { frozen: 1, current: 1 }, answersPermissions: true });
    t.onStdout(() => {});
    t.onStderr(() => {});
    t.onStdoutEnd(() => {});
    t.start({ cancel() {}, logOnly() {}, detached() {} });
    await waitUntil(() => !t.replaying, 5_000, "the replay to end");
    const w = (o: unknown) => t.writeLine(typeof o === "string" ? o : JSON.stringify({ jsonrpc: "2.0", ...(o as object) }));
    w({ id: 4, method: "session/prompt", params: {} });
    w({ id: 9, result: {} });
    w({ id: "abc", result: {} });
    w({ method: "session/cancel", params: {} });
    w({ method: "session/cancel", params: {} });
    w("not json at all");
    w("{still not json");
    w({ id: "x".repeat(400), method: "m" });
    await sleep(20);
    const ids = script.sent.map((c) => c.id);
    expect(ids.slice(0, 7)).toEqual([
      `acp:${run.runId}:req:4:session/prompt`,
      `acp:${run.runId}:resp:9`,
      `acp:${run.runId}:resp:s:abc`,
      `acp:${run.runId}:note:session/cancel:1`,
      `acp:${run.runId}:note:session/cancel:2`,
      `acp:${run.runId}:other:1`,
      `acp:${run.runId}:other:2`,
    ]);
    expect(ids[7]!.length).toBeLessThanOrEqual(acp.MAX_COMMAND_ID_CHARS);
    expect(new Set(ids).size).toBe(ids.length);
    t.dispose();
  }, 30_000);

  test("a line held through a replay and sent at its end has the same id in every core", async () => {
    const idsOf = async (): Promise<string[]> => {
      const run = { taskId: "t", runId: "run-fixed" };
      const d = drive(records0, run);
      await notReplaying(d);
      await sleep(30);
      const out = d.script.sent.map((c) => c.id);
      d.transport.dispose();
      return out;
    };
    expect(await idsOf()).toEqual(await idsOf());
  }, 30_000);
});

// ======================================================================================================================
// the session/load history gate stays closed in log-only until the session reply
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("log-only does not let the history of session/load in", () => {
  test("a resumed run frozen with a newer driver saves the live run's rows, not the previous transcript", async () => {
    const h = await launchRaw("replay", { resumeSessionId: "sess-old" });
    const a = await attach(h, { resumeSessionId: "sess-old" });
    expect(await finish(a)).toBe(0);
    const liveRows = normalized(h.runId);
    expect(liveRows.map((r) => r.data).join("|")).not.toContain("REPLAY_");
    expect(liveRows.some((r) => r.data.includes("LIVE_TURN"))).toBe(true);
    // the host's log holds the replayed history before the session reply
    expect(hostRecords(h.dataDir, h.hostId).some((r) => r.k === "out" && r.line.includes("REPLAY_ASSISTANT"))).toBe(true);

    const fresh = newRun();
    const b = await attach(h, { as: fresh, resumeSessionId: "sess-old", frozenVersion: 2, currentVersion: 1 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(normalized(fresh.runId)).toEqual(liveRows);
    expect(rowsOf(fresh.runId).some((r) => r.data.includes("REPLAY_"))).toBe(false);
  }, 60_000);

  test("the same when the replay stalls after the session reply", async () => {
    const h = await launchRaw("replay", { resumeSessionId: "sess-old" });
    const a = await attach(h, { resumeSessionId: "sess-old" });
    expect(await finish(a)).toBe(0);
    const fresh = newRun();
    const b = await attach(h, { as: fresh, resumeSessionId: "sess-old", model: "", stallMs: 300 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(normalized(fresh.runId)).toEqual(normalized(h.runId));
  }, 60_000);
});

// ======================================================================================================================
// rule 5: an older driver version keeps its request order
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 5: an older driver keeps the request order it was frozen with", () => {
  // Version 1 asked for the mode before the model; version 2 (the code) asks for the model first.
  const ORDERS = {
    1: ["initialize", "session", "mode", "model"],
    2: ["initialize", "session", "model", "mode"],
  } as const;

  test("a run frozen at version 1 and replayed by code at version 2 sends and expects the old order, with no log-only", async () => {
    const h = await launchRaw("thinking");
    const a = await attach(h, { frozenVersion: 1, currentVersion: 1, driverVersion: 1, handshakeOrders: ORDERS });
    expect(await finish(a)).toBe(0);
    const sentMethods = hostRecords(h.dataDir, h.hostId).filter((r) => r.k === "sent").map((r) => (r.k === "sent" ? r.method : ""));
    expect(sentMethods).toEqual(["initialize", "session/new", "session/set_mode", "session/set_config_option", "session/prompt"]);
    const live = normalized(h.runId);

    const fresh = newRun();
    const b = await attach(h, { as: fresh, frozenVersion: 1, currentVersion: 2, driverVersion: 1, handshakeOrders: ORDERS, stallMs: 2_000 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(false);
    expect(normalized(fresh.runId)).toEqual(live);

    // control: the new order against that log stalls and goes log-only
    const control = newRun();
    const c = await attach(h, { as: control, frozenVersion: 1, currentVersion: 2, driverVersion: 2, handshakeOrders: ORDERS, stallMs: 300 });
    expect(await finish(c)).toBe(0);
    expect(c.transport.logOnly).toBe(true);
    expect(normalized(control.runId)).toEqual(live);
  }, 60_000);

  test("cursorHandshakeOrder: each version's own order, and the current one for a version with no entry", () => {
    expect(cursor.cursorHandshakeOrder(1)).toEqual(["initialize", "session", "model", "mode"]);
    expect(cursor.cursorHandshakeOrder(1)).toEqual(cursor.CURSOR_HANDSHAKE_ORDERS[1]!);
    expect(cursor.cursorHandshakeOrder(1, ORDERS)).toEqual(["initialize", "session", "mode", "model"]);
    expect(cursor.cursorHandshakeOrder(2, ORDERS)).toEqual(["initialize", "session", "model", "mode"]);
    expect(cursor.cursorHandshakeOrder(99)).toEqual(cursor.CURSOR_HANDSHAKE_ORDERS[cursor.CURSOR_ACP_DRIVER_VERSION]!);
  });
});

// ======================================================================================================================
// a card the user cancelled is a cancel to the agent over a host
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("a cancelled card cancels the turn at the agent, so the host's policy applies", () => {
  test("the agent gets session/cancel after the card's cancelled answer, once; a replay writes nothing more and does not stop the host early", async () => {
    const run = await startOnHost("ask", { mode: "plan" });
    await waitUntil(() => run.cards.length === 1, 10_000, "the card");
    run.cards[0]!.answer({ outcome: "cancelled" });
    expect(await finish(run)).toBe(1);
    const recs = hostRecords(run.dataDir, run.hostId);
    const sent = recs.filter((r) => r.k === "sent");
    const answerAt = sent.findIndex((r) => r.k === "sent" && r.outcome === "cancelled");
    const cancelAt = sent.findIndex((r) => r.k === "sent" && r.method === "session/cancel");
    expect(answerAt).toBeGreaterThanOrEqual(0);
    expect(cancelAt).toBeGreaterThan(answerAt);
    expect(sent.filter((r) => r.k === "sent" && r.method === "session/cancel")).toHaveLength(1);
    await waitUntil(() => stubReceived(run.capture, "session/cancel").length === 1, 10_000, "the agent's cancel");

    // the log cut at the recorded cancel: the driver is not ended by it (it was the card's, not a Stop)
    const cancel = recs.find((r) => r.k === "sent" && r.method === "session/cancel")!;
    const d = drive(recs, newRun(), { upTo: cancel.seq });
    let ended = false;
    void d.agent.done.then(() => {
      ended = true;
    });
    await notReplaying(d);
    await sleep(300);
    expect(ended).toBe(false);
    expect(d.script.sent.filter((c) => c.type === "stdin-line")).toEqual([]); // its cancel is the one the log holds
    // and the whole log ends it with the agent's reply
    const full = drive(recs, newRun());
    expect(await finish(full)).toBe(1);
    expect(stubReceived(run.capture, "session/cancel")).toHaveLength(1);
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("a Stop made while a card is open (N7)", () => {
  test("its session/cancel is written before the card's cancelled answer, and the replay of the log ends the run as a Stop, not as a card's cancel", async () => {
    const run = await startOnHost("ask", { mode: "plan" });
    await waitUntil(() => run.cards.length === 1, 10_000, "the card");
    run.agent.kill(); // the user's Stop writes the turn's cancel first...
    run.cards[0]!.answer({ outcome: "cancelled" }); // ...and `cancelPendingForTask` then draws the cancelled answer out of the open card
    expect(await finish(run)).toBe(1);
    const recs = hostRecords(run.dataDir, run.hostId);
    const sent = recs.filter((r) => r.k === "sent");
    const answerAt = sent.findIndex((r) => r.k === "sent" && r.outcome === "cancelled");
    const cancelAt = sent.findIndex((r) => r.k === "sent" && r.method === "session/cancel");
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(answerAt === -1 || cancelAt < answerAt).toBe(true); // a card's own cancel is the other way round (the test above)
    // The log cut after the card's cancelled answer: the agent is still working on the host. The cancel before the answer is the
    // user's Stop again, so the driver ends the run now; as a card's own cancel it would wait for the agent's reply (the old behaviour).
    const answer = recs.find((r) => r.k === "sent" && r.outcome === "cancelled")!;
    const d = drive(recs, newRun(), { upTo: answer.seq });
    expect(await Promise.race([d.agent.done, sleep(8_000).then(() => "still running" as const)])).toBe(1);
  }, 60_000);
});

// ======================================================================================================================
// the history is read in pages
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("the history is replayed in pages of bounded size", () => {
  test("no more than a page of records is ahead of the walk, the order is kept, and the rows are the live run's", async () => {
    const l = await live("thinking");
    expect(hostRecords(l.dataDir, l.hostId).length).toBeGreaterThan(10);
    const stats = { sinceDrain: 0, max: 0, pages: 0, seqs: [] as number[] };
    const fresh = newRun();
    const b = await attach(l, {
      as: fresh,
      pageRecords: 3,
      source: (real) => ({
        start: (h) =>
          real.start({
            ...h,
            record: (r) => {
              stats.sinceDrain++;
              stats.max = Math.max(stats.max, stats.sinceDrain);
              stats.seqs.push(r.seq);
              h.record(r);
            },
            drained: async () => {
              await h.drained();
              stats.sinceDrain = 0;
              stats.pages++;
            },
          }),
        send: (c) => real.send(c),
        close: () => real.close(),
      }),
    });
    expect(await finish(b)).toBe(0);
    expect(stats.max).toBeLessThanOrEqual(3);
    expect(stats.pages).toBeGreaterThanOrEqual(3);
    expect(stats.seqs).toEqual([...stats.seqs].sort((x, y) => x - y)); // in order, each once
    expect(new Set(stats.seqs).size).toBe(stats.seqs.length);
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a record the agent writes after the window arrives live, behind the pages", async () => {
    const run = await startOnHost("hold", { mode: "plan" });
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose();
    const b = await attach(run, { pageRecords: 2 });
    await waitUntil(() => !b.transport.replaying, 10_000, "the replay to end");
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-3", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } }) });
    raw.close();
    expect(await b.agent.done).toBe(1); // the agent's own cancelled reply, from the tail
  }, 60_000);
});

// S28: a line over MAX_CLASSIFY_LINE_CHARS is classified from its top-level members, wherever they sit in it.
describe("classifying a line too big to parse (S28)", () => {
  const { __testing, MAX_CLASSIFY_LINE_CHARS } = acp;
  const pad = "a".repeat(MAX_CLASSIFY_LINE_CHARS + 10);
  test("a prompt reply whose id comes after a huge result is still a reply", () => {
    expect(__testing.classify(`{"jsonrpc":"2.0","result":{"history":"${pad}","nested":[{"x":"}]\\"{"}]},"id":7}`)).toEqual({ id: 7, isReply: true });
    expect(__testing.classify(`{"jsonrpc":"2.0","id":"abc","result":{"text":"${pad}"}}`)).toEqual({ id: "abc", isReply: true });
  });
  test("an error reply is a reply; a request is a request with its method and id", () => {
    expect(__testing.classify(`{"jsonrpc":"2.0","error":{"message":"${pad}"},"id":3}`)).toEqual({ id: 3, isReply: true });
    expect(__testing.classify(`{"jsonrpc":"2.0","params":{"blob":"${pad}"},"method":"session/update","id":9}`)).toEqual({ id: 9, method: "session/update", isReply: false });
    expect(__testing.classify(`{"jsonrpc":"2.0","method":"session/update","params":{"blob":"${pad}"}}`)).toEqual({ method: "session/update", isReply: false });
  });
  test("a big line that is not an object this walk understands is not classified", () => {
    expect(__testing.classify(`{"id":1,"result":{"blob":"${pad}"`)).toBeNull(); // not closed
    expect(__testing.classify(`[${pad}]`)).toBeNull();
  });
  test("a small line is classified exactly as before", () => {
    expect(__testing.classify(`{"jsonrpc":"2.0","id":1,"result":{}}`)).toEqual({ id: 1, isReply: true });
  });
  test("N15: a reply whose `result` or `error` is a string is a reply, short or huge", () => {
    expect(__testing.classify(`{"jsonrpc":"2.0","id":4,"result":"${pad}"}`)).toEqual({ id: 4, isReply: true });
    expect(__testing.classify(`{"jsonrpc":"2.0","result":"ok","pad":"${pad}","id":5}`)).toEqual({ id: 5, isReply: true });
    expect(__testing.classify(`{"jsonrpc":"2.0","id":6,"error":"${pad}"}`)).toEqual({ id: 6, isReply: true });
  });
  test("N15: nothing but `id` and `method` is parsed: the strings of a skipped value and of other members are walked over", () => {
    const nested = Array.from({ length: 200 }, (_, n) => `"k${n}":"v${n}"`).join(",");
    const line = `{"jsonrpc":"2.0","id":"r-1","result":{${nested},"blob":"${pad}"},"trace":"short"}`;
    const real = JSON.parse;
    const parsed: string[] = [];
    JSON.parse = ((text: string) => {
      parsed.push(text);
      return real(text);
    }) as typeof JSON.parse;
    try {
      expect(__testing.classify(line)).toEqual({ id: "r-1", isReply: true });
    } finally {
      JSON.parse = real;
    }
    // Keys of the top level are read to be told apart; no value but the id.
    expect(parsed).toEqual(['"jsonrpc"', '"id"', '"r-1"', '"result"', '"trace"']);
  });
});
