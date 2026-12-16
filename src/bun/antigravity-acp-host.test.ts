// POSIX-only: a real host (a detached process, `launchHost`) runs the Antigravity ACP stub (`bun agy-acp-stub.ts`).
// Windows runs its cross-platform core suites via `bun run test:win`; this file skips explicitly on win32.
//
// What is pinned (docs/plans/agent-host-claude-sdk.md §3.1 "Replaying an ACP log", T50): the T40 replay tests, redone
// for Antigravity against a REAL host and the stub: a steer and a Stop in the log, a crash at every handshake point
// (a fresh transport and driver save the rows an uninterrupted run saves), log-only mode, the prefix property, F37,
// ids that depend only on the run and the host record, a bare `end_turn` after a steer not ending the turn, and the
// Antigravity key never reaching a host log.
const WINDOWS_SKIP = process.platform === "win32";

import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestRoot, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

// Every pin below is put back in afterAll: `bun test` shares one process, and a leaked HOME or
// CLAUDE_CONFIG_DIR makes the next file's claude login probe read this file's empty home.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "aag-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");

const { db, runs, tasks } = await import("./db.ts");
// The rows this file adds would be read by later files of the same process (S60).
const dropNewTasks = snapshotTestTasks(db);
const { makeTask } = await import("../cli/test-fixtures.ts");
const { appendAndEmit } = await import("./run-emit-queue.ts");
const { readHostLog } = await import("./host/log.ts");
const { hostPaths, hostsDir, newHostId } = await import("./host/paths.ts");
const { readHostState } = await import("./host/registry.ts");
const { HostClient } = await import("./host/client.ts");
const { launchHost } = await import("./host/launcher.ts");
const { makeDataDir, pidAlive, waitUntil } = await import("./host/host-test-util.ts");
const acp = await import("./acp-host-transport.ts");
const agy = await import("./antigravity-acp.ts");
const events = await import("./antigravity-events.ts");
const { AGY_INTERNAL_FLAGS } = await import("../shared/antigravity-gate.ts");
const { FX_USAGE_STATUS_PREFIX } = await import("../shared/types.ts");
import type { AntigravityElicitationReply, AntigravityHostAgent, AntigravityRegisterPermission } from "./antigravity-acp.ts";
import type { HostCommand, HostRecord } from "./host/protocol.ts";

const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");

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

/** The key the key tests put in the agent's environment; it must appear in no host file. */
const KEY = "AIzaSyTEST-key-0123456789abcdef";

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
    id: runId, taskId, agent: "antigravity", status: "running", startedAt: Date.now(), endedAt: null, exitCode: null,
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

/** Rows with the run id taken out of the ids (and out of a plan row's body, which carries its own id), so two runs of the same script compare equal. */
function normalized(runId: string): Row[] {
  return rowsOf(runId).map((r) => ({
    ...r,
    data: r.data.split(runId).join("RUN"),
    lineUuid: r.lineUuid === null ? null : r.lineUuid.split(runId).join("RUN"),
  }));
}

// -- scenarios --------------------------------------------------------------------------------------------------------

interface Scn {
  /** The first prompt's text (its markers pick what the stub does). */
  prompt: string;
  /** `AGY_STUB_SCENARIO`. */
  stub?: string;
}

const SCN = {
  text: { prompt: "hello" },
  deltas: { prompt: "hello", stub: "deltas" },
  tool: { prompt: "__stub_tool__" },
  plan: { prompt: "__stub_plan__" },
  noise: { prompt: "__stub_noise__" },
  hold: { prompt: "__stub_hang__" },
  steer: { prompt: "__stub_steerable__" },
  permission: { prompt: "__stub_permission__" },
  elicit: { prompt: "__stub_elicit__" },
  key: { prompt: "__stub_echo_key__" },
  splitKey: { prompt: "__stub_split_key__" },
} satisfies Record<string, Scn>;

type ScnName = keyof typeof SCN;

const FIRST_MSG = "msg-first";
const STEER_MSG = "msg-steer";
const STEER_TEXT = "steer text";

const textFor = (scn: Scn) => async (msg: string): Promise<string | null> =>
  msg === FIRST_MSG ? scn.prompt : msg === STEER_MSG ? STEER_TEXT : null;

// -- cards the driver raises --------------------------------------------------------------------------------------------

interface Card {
  cardId: string;
  answer: (a: any) => void;
}

function scriptedPermission(cards: Card[]): AntigravityRegisterPermission {
  return (args) => {
    let resolve!: (a: any) => void;
    const answer = new Promise<any>((r) => {
      resolve = r;
    });
    cards.push({ cardId: args.cardId, answer: resolve });
    return { answer };
  };
}

function scriptedQuestion(cards: Card[]) {
  return (q: { cardId?: string; requestId: string }): Promise<AntigravityElicitationReply> =>
    new Promise<AntigravityElicitationReply>((resolve) => {
      cards.push({ cardId: q.cardId ?? "", answer: resolve });
    });
}

const ALLOW = { optionId: "allow_once" };
const ANSWER: AntigravityElicitationReply = { action: "accept", content: { q1: "2" } };

// -- the stub's environment and what it received -----------------------------------------------------------------------

const stubArgv = (): string[] => [process.execPath, STUB, "acp"];

function stubEnv(scn: Scn, capture: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", AGY_STUB_LOG: capture, AGY_STUB_SCENARIO: scn.stub ?? "", ...extra };
}

function stubCalls(capture: string): Array<{ method: string; params: any }> {
  try {
    return readFileSync(capture, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

const stubReceived = (capture: string, method: string) => stubCalls(capture).filter((c) => c.method === method);

function hostRecords(dataDir: string, hostId: string): HostRecord[] {
  return readHostLog(hostPaths(dataDir, hostId).log).records;
}

const sentOf = (recs: HostRecord[], method: string) => recs.filter((r) => r.k === "sent" && r.method === method);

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
  scn: Scn;
  cls: "google-account" | "api-key";
}

interface LaunchRawOpts {
  dataDir?: string;
  cls?: "google-account" | "api-key";
  resumeSessionId?: string;
  frozenVersion?: number;
  rawDriver?: Record<string, unknown>;
  redact?: string[];
  env?: Record<string, string>;
  question?: boolean;
}

function frozenFor(ids: { taskId: string; runId: string }, cwd: string, o: { cls?: "google-account" | "api-key"; resumeSessionId?: string; question?: boolean } = {}) {
  return agy.freezeAntigravityDriver({
    ...ids,
    cwd,
    mode: "ask",
    acpMode: "accept-edits",
    signInClass: o.cls ?? "google-account",
    modelId: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    effort: "high",
    modelIsDefault: false,
    resumeSessionId: o.resumeSessionId,
    onQuestion: o.question ? (async () => ({ action: "cancel" }) as AntigravityElicitationReply) : undefined,
  });
}

async function launchRaw(scn: Scn, o: LaunchRawOpts = {}): Promise<Raw> {
  const dataDir = o.dataDir ?? makeDataDir("ag-");
  if (!o.dataDir) dirs.push(dataDir);
  const ids = newRun();
  const capture = path.join(dataDir, `cap-${ids.runId}.jsonl`);
  const cls = o.cls ?? "google-account";
  const frozen = o.rawDriver ?? {
    ...frozenFor(ids, dataDir, { cls, ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}), ...(o.question !== undefined ? { question: o.question } : {}) }),
    ...(o.frozenVersion !== undefined ? { version: o.frozenVersion } : {}),
  };
  const env = { ...stubEnv(scn, capture), ...(o.env ?? {}) };
  const r = await launchHost({
    dataDir,
    mode: "acp",
    taskId: ids.taskId,
    runId: ids.runId,
    argv: stubArgv(),
    cwd: dataDir,
    env,
    first: { msg: FIRST_MSG, text: scn.prompt },
    driver: frozen as never,
    acp: { autoReply: agy.antigravityHostAutoReply("ask"), redact: o.redact ?? agy.antigravityRedactStrings(env) },
    idleMs: null,
    hostEnv: { ...HOST_FAST_ENV, AGETOR_HOST_TMP_BASE: dataDir },
  });
  if (r.outcome === "failed") throw new Error(`host launch failed: ${r.message}`);
  if (r.pid !== null) pids.add(r.pid);
  if (r.outcome === "launched") pids.add(r.agent.pid);
  return { dataDir, hostId: r.id, ...ids, capture, scn, cls };
}

interface Attached {
  agent: ReturnType<typeof agy.spawnAntigravityViaAcp>;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: Card[];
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
  pageRecords?: number;
  resumeSessionId?: string;
  driverVersion?: number;
  handshakeOrders?: Parameters<typeof agy.spawnAntigravityViaAcp>[0]["handshakeOrders"];
  question?: boolean;
}

async function attach(h: { dataDir: string; hostId: string; taskId: string; runId: string; scn: Scn; cls: "google-account" | "api-key" }, o: AttachOpts = {}): Promise<Attached> {
  const ids = o.as ?? { taskId: h.taskId, runId: h.runId };
  const chunks = o.chunks ?? sink(ids.runId);
  const cards: Card[] = [];
  const question = o.question ?? h.scn.prompt.includes("__stub_elicit__");
  const frozen = {
    ...frozenFor(ids, h.dataDir, { cls: h.cls, question, ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}) }),
    ...(o.frozenVersion !== undefined ? { version: o.frozenVersion } : {}),
  };
  const plain = acp.hostClientSource(new HostClient({ dataDir: h.dataDir, id: h.hostId }), { dataDir: h.dataDir, id: h.hostId }, { ...(o.pageRecords !== undefined ? { pageRecords: o.pageRecords } : {}) });
  const real = o.source ? o.source(plain) : undefined;
  const made = await acp.createAcpHostTransport({
    dataDir: h.dataDir,
    taskId: ids.taskId,
    runId: ids.runId,
    currentDriverVersion: o.currentVersion ?? agy.ANTIGRAVITY_ACP_DRIVER_VERSION,
    driver: frozen,
    how: { attach: { hostId: h.hostId, acp: { autoReply: agy.antigravityHostAutoReply("ask") } } },
    steerText: o.steerText ?? textFor(h.scn),
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
    ...(real ? { source: real } : {}),
  });
  if (made.outcome !== "ready") throw new Error(`attach failed: ${made.message}`);
  const agent = agy.spawnAntigravityViaAcp({
    taskId: ids.taskId,
    runId: ids.runId,
    cwd: h.dataDir,
    promptText: h.scn.prompt,
    mode: "ask",
    acpMode: "accept-edits",
    signInClass: h.cls,
    modelId: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    effort: "high",
    ...(o.resumeSessionId !== undefined ? { resumeSessionId: o.resumeSessionId } : {}),
    onChunk: chunks.onChunk,
    transport: made.transport,
    registerPermission: scriptedPermission(cards),
    advertiseElicitation: question,
    ...(question ? { onQuestion: scriptedQuestion(cards) } : {}),
    ...(o.driverVersion !== undefined ? { driverVersion: o.driverVersion } : {}),
    ...(o.handshakeOrders ? { handshakeOrders: o.handshakeOrders } : {}),
  });
  disposers.push(() => made.transport.dispose());
  return { agent, transport: made.transport, chunks, cards };
}

/** The turn's end, then the end of the replay (a tool row's in-place rewrite waits for it), then the saves. */
async function finish(x: { agent: { done: Promise<number> }; transport: InstanceType<typeof acp.AcpHostTransport>; chunks: ReturnType<typeof sink> }): Promise<number> {
  const code = await x.agent.done;
  await waitUntil(() => !x.transport.replaying, 10_000, "the replay to end");
  await x.chunks.flush();
  return code;
}

const notReplaying = (d: { transport: InstanceType<typeof acp.AcpHostTransport> }) => waitUntil(() => !d.transport.replaying, 10_000, "the replay to end");

/** A whole turn on a real host, attached by the same path a restarted core takes; a steer scenario is steered once. */
async function liveRun(name: ScnName): Promise<Raw & { rows: Row[] }> {
  const scn = SCN[name] as Scn;
  const h = await launchRaw(scn, { question: name === "elicit" });
  const a = await attach(h);
  await driveToEnd(name, h, a);
  a.transport.dispose();
  return { ...h, rows: normalized(h.runId) };
}

/** What the person does during a run: steer it, answer its card. */
async function driveToEnd(name: ScnName, h: Raw, a: Attached): Promise<void> {
  if (name === "steer") {
    await waitUntil(() => hostRecords(h.dataDir, h.hostId).some((r) => r.k === "out" && r.line.includes("counting 1 2")), 10_000, "the first text");
    await notReplaying(a);
    expect(await a.agent.steer(STEER_TEXT, STEER_MSG)).toBe(true);
  } else if (name === "permission" || name === "elicit") {
    await waitUntil(() => a.cards.length === 1, 10_000, "the card");
    a.cards[0]!.answer(name === "permission" ? ALLOW : ANSWER);
  }
  expect(await finish(a)).toBe(0);
}

const liveCache = new Map<string, Promise<Raw & { rows: Row[] }>>();
const live = (name: ScnName): Promise<Raw & { rows: Row[] }> => {
  let p = liveCache.get(name);
  if (!p) {
    p = liveRun(name);
    liveCache.set(name, p);
  }
  return p;
};

// -- a run started the way T60 starts one (spawnAntigravityOnHost) ---------------------------------------------------------

interface HostRun extends Raw {
  agent: AntigravityHostAgent;
  transport: InstanceType<typeof acp.AcpHostTransport>;
  chunks: ReturnType<typeof sink>;
  cards: Card[];
}

async function startOnHost(name: ScnName, over: { cls?: "google-account" | "api-key"; env?: Record<string, string> } = {}): Promise<HostRun> {
  const scn = SCN[name] as Scn;
  const dataDir = makeDataDir("ag-");
  dirs.push(dataDir);
  const ids = newRun();
  const capture = path.join(dataDir, `cap-${ids.runId}.jsonl`);
  const chunks = sink(ids.runId);
  const cards: Card[] = [];
  const cls = over.cls ?? "google-account";
  const question = name === "elicit";
  const r = await agy.spawnAntigravityOnHost({
    dataDir,
    taskId: ids.taskId,
    runId: ids.runId,
    argv: stubArgv(),
    env: stubEnv(scn, capture, over.env ?? {}),
    cwd: dataDir,
    promptText: scn.prompt,
    firstMsg: FIRST_MSG,
    mode: "ask",
    acpMode: "accept-edits",
    signInClass: cls,
    modelId: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    effort: "high",
    onChunk: chunks.onChunk,
    steerText: textFor(scn),
    registerPermission: scriptedPermission(cards),
    ...(question ? { onQuestion: scriptedQuestion(cards) } : {}),
    hostOptions: { hostEnv: { ...HOST_FAST_ENV, AGETOR_HOST_TMP_BASE: dataDir } },
  });
  if (r.outcome !== "ready") throw new Error(`host launch failed: ${r.outcome === "failed" ? r.message : r.message}`);
  const state = readHostState(dataDir, r.hostId);
  if (state.kind === "ok") {
    pids.add(state.state.host.pid);
    if (state.state.agent) pids.add(state.state.agent.pid);
  }
  disposers.push(() => r.agent.dispose());
  return { dataDir, ...ids, hostId: r.hostId, capture, scn, cls, agent: r.agent, transport: r.transport, chunks, cards };
}

// -- a record source driven by the test --------------------------------------------------------------------------------------

interface Scripted {
  source: ReturnType<typeof acp.hostClientSource>;
  sent: HostCommand[];
  deliver: () => void;
}

function scriptedSource(records: HostRecord[], o: { upTo?: number; manual?: boolean } = {}): Scripted {
  const sent: HostCommand[] = [];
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
      close() {},
    },
    sent,
    deliver,
  };
}

interface Driven extends Attached {
  script: Scripted;
}

/** The Antigravity driver over a scripted log (`upTo` records of it). */
function drive(records: HostRecord[], run: { taskId: string; runId: string }, scn: Scn, o: { upTo?: number; manual?: boolean; stallMs?: number; frozen?: number; resume?: string; question?: boolean } = {}): Driven {
  const script = scriptedSource(records, { ...(o.upTo !== undefined ? { upTo: o.upTo } : {}), ...(o.manual ? { manual: true } : {}) });
  const question = o.question ?? scn.prompt.includes("__stub_elicit__");
  const transport = new acp.AcpHostTransport({
    source: script.source,
    runId: run.runId,
    firstMsg: FIRST_MSG,
    steerText: textFor(scn),
    driverVersion: { frozen: o.frozen ?? agy.ANTIGRAVITY_ACP_DRIVER_VERSION, current: agy.ANTIGRAVITY_ACP_DRIVER_VERSION },
    answersPermissions: false,
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
  });
  const chunks = sink(run.runId);
  const cards: Card[] = [];
  const agent = agy.spawnAntigravityViaAcp({
    taskId: run.taskId,
    runId: run.runId,
    cwd: "/work",
    promptText: scn.prompt,
    mode: "ask",
    acpMode: "accept-edits",
    signInClass: "google-account",
    modelId: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    effort: "high",
    ...(o.resume !== undefined ? { resumeSessionId: o.resume } : {}),
    onChunk: chunks.onChunk,
    transport,
    registerPermission: scriptedPermission(cards),
    advertiseElicitation: question,
    ...(question ? { onQuestion: scriptedQuestion(cards) } : {}),
  });
  disposers.push(() => transport.dispose());
  return { agent, transport, chunks, cards, script };
}

// ======================================================================================================================
// ids: `<kind>:<run>:<record seq>:<index>`, tool rows `tool_call:<run>:<id>:<phase>`
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("event ids", () => {
  test("text, thinking and status rows are named after the host record they come from; every row has an id", async () => {
    const t = await live("text");
    const u = await live("noise");
    const recs = hostRecords(t.dataDir, t.hostId);
    const seqOf = (needle: string) => recs.find((r) => r.k === "out" && r.line.includes(needle))!.seq;
    const rows = rowsOf(t.runId);
    expect(rows.map((r) => [r.stream, r.data, r.lineUuid])).toEqual([
      ["thinking", "thinking about it", `thinking:${t.runId}:${seqOf("thinking about it")}:0`],
      ["assistant", "Hello from the stub. You said: hello", `assistant:${t.runId}:${seqOf("Hello from the stub")}:0`],
    ]);
    const urecs = hostRecords(u.dataDir, u.hostId);
    const usage = urecs.find((r) => r.k === "out" && r.line.includes('"used":10'))!;
    const status = rowsOf(u.runId).filter((r) => r.stream === "status");
    expect(status).toHaveLength(1);
    expect(status[0]!.data.startsWith(FX_USAGE_STATUS_PREFIX)).toBe(true);
    expect(status[0]!.lineUuid).toBe(`status:${u.runId}:${usage.seq}:0`);
    for (const r of [...rows, ...rowsOf(u.runId)]) expect(r.lineUuid).not.toBeNull();
  }, 60_000);

  test("tool rows carry the run id, and the started row is rewritten in place to the last payload", async () => {
    const t = await live("tool");
    const rows = rowsOf(t.runId).filter((r) => r.stream === "tool_use" || r.stream === "tool_result");
    expect(rows.map((r) => [r.stream, r.lineUuid])).toEqual([
      ["tool_use", `tool_call:${t.runId}:tc-1:started`],
      ["tool_result", `tool_call:${t.runId}:tc-1:completed`],
    ]);
    expect(JSON.parse(rows[0]!.data).input).toEqual({ command: "ls -la" });
  }, 60_000);

  test("a plan row is named after its record, and two runs of the same script save the same rows apart from the run id", async () => {
    const p = await live("plan");
    const recs = hostRecords(p.dataDir, p.hostId);
    const plan = recs.find((r) => r.k === "out" && r.line.includes('"sessionUpdate":"plan"'))!;
    expect(rowsOf(p.runId).find((r) => r.lineUuid === `plan:${p.runId}:${plan.seq}:0`)).toBeDefined();
    for (const name of ["text", "tool", "plan"] as const) {
      const a = await live(name);
      const b = await liveRun(name);
      // the record numbers of two real hosts agree: same stub, same script
      expect(b.rows).toEqual(a.rows);
    }
  }, 120_000);
});

// ======================================================================================================================
// rule 2: a steer and a Stop in the log are replayed through the driver's own calls
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 2: a steer and a Stop in the log", () => {
  test("a steer is recorded with its queued message id, and its text reaches the answer; the replay sends nothing twice", async () => {
    const l = await live("steer");
    const recs = hostRecords(l.dataDir, l.hostId);
    expect(sentOf(recs, "session/prompt").map((r) => (r.k === "sent" ? r.msg : null))).toEqual([FIRST_MSG, STEER_MSG]);
    // The bare `end_turn` that acknowledged the steer did not end the turn: the text after it is in the row.
    const assistant = rowsOf(l.runId).filter((r) => r.stream === "assistant");
    expect(assistant).toHaveLength(1);
    expect(assistant[0]!.data).toBe(`counting 1 2 3 done counting\n\nSTEERED: ${STEER_TEXT}`);

    const fresh = newRun();
    const b = await attach(l, { as: fresh });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(false);
    expect(normalized(fresh.runId)).toEqual(l.rows);
    await sleep(150);
    expect(sentOf(hostRecords(l.dataDir, l.hostId), "session/prompt")).toHaveLength(2);
    expect(stubReceived(l.capture, "session/prompt")).toHaveLength(2);
    expect(stubReceived(l.capture, "initialize")).toHaveLength(1);
  }, 60_000);

  test("a steer whose text is gone from queued_inputs goes log-only, ends from the log, and sends nothing", async () => {
    const l = await live("steer");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, steerText: async (m) => (m === FIRST_MSG ? l.scn.prompt : null) });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain(STEER_MSG);
    expect(normalized(fresh.runId)).toEqual(l.rows);
    expect(stubReceived(l.capture, "session/prompt")).toHaveLength(2);
  }, 60_000);

  test("a steer the driver cannot take while a replay runs, or without its message id, is declined", async () => {
    const run = await startOnHost("steer");
    await waitUntil(() => hostRecords(run.dataDir, run.hostId).some((r) => r.k === "out" && r.line.includes("counting 1 2")), 10_000, "the first text");
    await notReplaying(run);
    // over a host a steer without the id of its queued message is refused: the log could not hand it back
    expect(await run.agent.steer(STEER_TEXT)).toBe(false);
    expect(sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt")).toHaveLength(1);
    expect(await run.agent.steer(STEER_TEXT, STEER_MSG)).toBe(true);
    expect(await finish(run)).toBe(0);
  }, 60_000);

  test("a Stop in the log ends the replayed run the way a Stop does, and the cancel is not sent again", async () => {
    const run = await startOnHost("hold");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose(); // the core goes away
    // The Stop, recorded while no core is there.
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: "stop-1", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: `stub-session-${await stubPid(run)}` } }) });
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
    const d = drive(recs, fresh, SCN.hold, { upTo: cancel.seq });
    expect(await finish(d)).toBe(1);
    expect(d.script.sent.filter((c) => c.type === "stdin-line")).toEqual([]);
    expect(d.script.sent.filter((c) => c.type === "stop")).toHaveLength(1);
  }, 60_000);

  test("a Stop given to the live driver is replayed to the same rows by a fresh driver, and is sent to the agent once", async () => {
    const run = await startOnHost("hold");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.kill();
    expect(await finish(run)).toBe(1);
    const expected = normalized(run.runId);
    expect(expected.some((r) => r.data === "Antigravity turn cancelled")).toBe(true);
    run.agent.dispose();

    const fresh = newRun();
    const b = await attach(run, { as: fresh });
    expect(await finish(b)).toBe(1);
    expect(normalized(fresh.runId)).toEqual(expected);
    expect(stubReceived(run.capture, "session/cancel")).toHaveLength(1);
    expect(sentOf(hostRecords(run.dataDir, run.hostId), "session/cancel")).toHaveLength(1);
  }, 60_000);
});

async function stubPid(run: Raw): Promise<number> {
  const st = readHostState(run.dataDir, run.hostId);
  if (st.kind !== "ok" || !st.state.agent) throw new Error("no agent");
  return st.state.agent.pid;
}

// ======================================================================================================================
// a bare end_turn after a steer is not the end of the turn
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("a bare end_turn after a steer does not end the turn", () => {
  test("replaying the log up to the bare reply leaves the turn running; the rest of the log ends it with the live rows", async () => {
    const l = await live("steer");
    const records = hostRecords(l.dataDir, l.hostId);
    const bare = records.find((r) => r.k === "out" && r.line.includes('"end_turn"') && !r.line.includes('"usage"'))!;
    const final = records.find((r) => r.k === "out" && r.line.includes('"usage"'))!;
    expect(bare.seq).toBeLessThan(final.seq);
    const run = newRun();
    const a = drive(records, run, SCN.steer, { upTo: bare.seq });
    await notReplaying(a);
    let ended = false;
    void a.agent.done.then(() => {
      ended = true;
    });
    await sleep(300);
    expect(ended).toBe(false);
    a.transport.dispose();

    const b = drive(records, run, SCN.steer);
    expect(await finish(b)).toBe(0);
    expect(normalized(run.runId)).toEqual(l.rows);
  }, 60_000);

  test("the same in log-only mode: the bare reply is not the end, the reply with usage is", async () => {
    const l = await live("steer");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, frozenVersion: 2, currentVersion: 1 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(true);
    expect(normalized(fresh.runId)).toEqual(l.rows);
    expect(rowsOf(fresh.runId).find((r) => r.stream === "assistant")!.data).toContain("STEERED");
  }, 60_000);
});

// ======================================================================================================================
// rule 4: an inbound request nobody answered becomes a card again; an answered one does not
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 4: an unanswered request becomes a card again", () => {
  test("a permission request is not answered by the host, and is a card again with the same id; its answer reaches the agent once", async () => {
    const run = await startOnHost("permission");
    await waitUntil(() => run.cards.length === 1, 10_000, "the first card");
    const first = run.cards[0]!.cardId;
    // the policy is `none`: nothing answered it
    expect(hostRecords(run.dataDir, run.hostId).filter((r) => r.k === "sent" && r.outcome !== undefined)).toHaveLength(0);
    run.agent.dispose(); // crash: the card is open

    const b = await attach(run);
    await waitUntil(() => b.cards.length === 1, 10_000, "the card again");
    const req = hostRecords(run.dataDir, run.hostId).find((r) => r.k === "out" && r.line.includes("session/request_permission"))!;
    const rpcId = (JSON.parse((req as { line: string }).line) as { id: string }).id;
    expect(b.cards[0]!.cardId).toBe(first);
    expect(first).toBe(events.antigravityCardId(run.runId, "permission", rpcId));
    b.cards[0]!.answer(ALLOW);
    expect(await finish(b)).toBe(0);
    await waitUntil(() => stubReceived(run.capture, "client-reply:session/request_permission").length > 0, 10_000, "the answer");
    expect(stubReceived(run.capture, "client-reply:session/request_permission")).toHaveLength(1);
    expect(hostRecords(run.dataDir, run.hostId).filter((r) => r.k === "sent" && String(r.rpc) === rpcId && r.outcome !== undefined)).toHaveLength(1);
    const expected = normalized(run.runId);

    // The log holds the answer now: a driver that replays it makes no card, and writes no second answer.
    const fresh = newRun();
    const c = await attach(run, { as: fresh });
    expect(await finish(c)).toBe(0);
    expect(c.cards).toEqual([]);
    expect(normalized(fresh.runId)).toEqual(expected);
    expect(stubReceived(run.capture, "client-reply:session/request_permission")).toHaveLength(1);
  }, 60_000);

  test("a question open when the core went away is a card again, with the same id; the one the log holds an answer for makes none", async () => {
    const run = await startOnHost("elicit");
    await waitUntil(() => run.cards.length === 1, 10_000, "the first card");
    const first = run.cards[0]!.cardId;
    run.agent.dispose();

    const b = await attach(run);
    await waitUntil(() => b.cards.length === 1, 10_000, "the card again");
    expect(b.cards[0]!.cardId).toBe(first);
    expect(first.startsWith(`antigravity-question:${run.runId}:`)).toBe(true);
    b.cards[0]!.answer(ANSWER);
    expect(await finish(b)).toBe(0);
    const expected = normalized(run.runId);
    expect(stubReceived(run.capture, "client-reply:elicitation/create")).toHaveLength(1);

    const fresh = newRun();
    const c = await attach(run, { as: fresh });
    expect(await finish(c)).toBe(0);
    expect(c.cards).toEqual([]);
    expect(normalized(fresh.runId)).toEqual(expected);
    expect(stubReceived(run.capture, "client-reply:elicitation/create")).toHaveLength(1);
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
  // initialize, session/new, set_mode, set_model, session/prompt: five lines, so six places to crash
  for (const name of ["text", "tool"] as const) {
    for (let n = 0; n <= 5; n++) {
      test(`${name}: the core goes away after ${n} of 5 lines were sent; a fresh transport and driver save the rows an uninterrupted run saves`, async () => {
        const expected = (await live(name)).rows;
        const h = await launchRaw(SCN[name]);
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
        for (const method of ["initialize", "session/new", "session/set_mode", "session/set_model", "session/prompt"]) {
          expect(stubReceived(h.capture, method)).toHaveLength(1);
        }
      }, 60_000);
    }
  }

  // initialize, authenticate, session/new, set_mode, set_model, session/prompt
  for (let n = 0; n <= 6; n++) {
    test(`an API-key account: the core goes away after ${n} of 6 lines were sent; the rows are those of an uninterrupted run`, async () => {
      const env = { GEMINI_API_KEY: KEY };
      const full = await launchRaw(SCN.text, { cls: "api-key", env });
      const whole = await attach(full);
      expect(await finish(whole)).toBe(0);
      whole.transport.dispose();
      const expected = normalized(full.runId);

      const h = await launchRaw(SCN.text, { cls: "api-key", env });
      const holder: { transport: InstanceType<typeof acp.AcpHostTransport> | null } = { transport: null };
      const a = await attach(h, { source: (real) => crashingSource(real, n, () => holder.transport?.dispose()) });
      holder.transport = a.transport;
      if (n === 0) a.transport.dispose();
      else await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), n === 6 ? "session/prompt" : "initialize").length > 0, 10_000, "the line");
      await sleep(100);
      a.transport.dispose();
      await a.chunks.flush();

      const b = await attach(h);
      expect(await finish(b)).toBe(0);
      expect(normalized(h.runId)).toEqual(expected);
      for (const method of ["initialize", "authenticate", "session/new", "session/set_mode", "session/set_model", "session/prompt"]) {
        expect(stubReceived(h.capture, method)).toHaveLength(1);
      }
    }, 60_000);
  }

  test("steer: the core goes away once the steer is sent; a fresh driver replays it and saves the uninterrupted run's rows", async () => {
    const expected = (await live("steer")).rows;
    const h = await launchRaw(SCN.steer);
    const a = await attach(h);
    await waitUntil(() => hostRecords(h.dataDir, h.hostId).some((r) => r.k === "out" && r.line.includes("counting 1 2")), 10_000, "the first text");
    await notReplaying(a);
    void a.agent.steer(STEER_TEXT, STEER_MSG);
    await waitUntil(() => sentOf(hostRecords(h.dataDir, h.hostId), "session/prompt").length === 2, 10_000, "the steer");
    a.transport.dispose();
    await a.chunks.flush();

    const b = await attach(h);
    expect(await finish(b)).toBe(0);
    expect(normalized(h.runId)).toEqual(expected);
    expect(stubReceived(h.capture, "session/prompt")).toHaveLength(2);
  }, 60_000);
});

// ======================================================================================================================
// the prefix property: a prefix of the log replayed, then the whole log, gives the rows of the live run
// ======================================================================================================================

const PREFIX_SCENARIOS = ["text", "tool", "plan", "noise", "steer", "permission", "elicit"] as const;

describe.skipIf(WINDOWS_SKIP)("the prefix property", () => {
  for (const name of PREFIX_SCENARIOS) {
    test(`${name}: for every prefix of the host's log, replaying it and then the whole log saves the live run's rows`, async () => {
      const l = await live(name);
      const expected = l.rows;
      const records = hostRecords(l.dataDir, l.hostId);
      expect(records.length).toBeGreaterThan(8);
      const scn = SCN[name] as Scn;
      const cardIds = new Set<string>();
      for (let k = 0; k <= records.length; k++) {
        const run = newRun();
        const a = drive(records, run, scn, { upTo: k });
        await notReplaying(a);
        a.transport.dispose();
        await a.chunks.flush();
        for (const c of a.cards) cardIds.add(c.cardId.split(run.runId).join("RUN"));
        // what the prefix saved is a prefix of the live run's rows (same order, same ids)
        const partial = normalized(run.runId);
        expect(partial.map((r) => r.lineUuid)).toEqual(expected.slice(0, partial.length).map((r) => r.lineUuid));

        const b = drive(records, run, scn);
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
    }, 180_000);
  }
});

// ======================================================================================================================
// F37: no cut-off row
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("F37: no cut-off row after a disconnect in the middle of a message", () => {
  test("a message half received when the core lets go is not saved; the whole of it is, under its id, by the next driver", async () => {
    const l = await live("deltas");
    const records = hostRecords(l.dataDir, l.hostId);
    const chunkRecs = records.filter((r) => r.k === "out" && r.line.includes('"agent_message_chunk"'));
    expect(chunkRecs.length).toBeGreaterThan(3); // the stub streamed it in small pieces
    const cut = chunkRecs[2]!; // the rest of the message has not arrived
    const run = newRun();
    const a = drive(records, run, SCN.deltas, { upTo: cut.seq });
    await notReplaying(a);
    a.transport.dispose(); // the disconnect
    // Whatever ends the old driver afterwards (a Stop, its own timer) must not flush half a message. The kill
    // grace is short so that a timer that wrongly survived the disconnect would have fired by the time we look.
    const restoreGrace = agy.__testing.setGraceMs(40, 40);
    try {
      a.agent.kill();
      await sleep(300);
    } finally {
      restoreGrace();
    }
    await a.chunks.flush();
    expect(rowsOf(run.runId).some((r) => r.stream === "assistant")).toBe(false);
    expect(a.chunks.emitted.some((c) => c.stream === "assistant")).toBe(false);

    const b = drive(records, run, SCN.deltas);
    expect(await finish(b)).toBe(0);
    expect(normalized(run.runId)).toEqual(l.rows);
    expect(rowsOf(run.runId).find((r) => r.stream === "assistant")!.data).toBe("Hello from the stub. You said: hello");
  }, 60_000);

  test("thinking cut off by a disconnect is not saved either", async () => {
    const l = await live("deltas");
    const records = hostRecords(l.dataDir, l.hostId);
    const thought = records.find((r) => r.k === "out" && r.line.includes('"agent_thought_chunk"'))!;
    const run = newRun();
    const a = drive(records, run, SCN.deltas, { upTo: thought.seq });
    await notReplaying(a);
    a.transport.dispose();
    const restoreGrace = agy.__testing.setGraceMs(40, 40);
    try {
      a.agent.kill();
      await sleep(300);
    } finally {
      restoreGrace();
    }
    await a.chunks.flush();
    expect(rowsOf(run.runId)).toEqual([]);
  }, 60_000);

  test("a turn that ends (the reply, a tool call) still saves the text before it", async () => {
    const l = await live("tool");
    expect(l.rows.map((r) => r.stream)).toEqual(["thinking", "tool_use", "tool_result", "assistant"]);
    const records = hostRecords(l.dataDir, l.hostId);
    const run = newRun();
    const d = drive(records, run, SCN.tool);
    expect(await finish(d)).toBe(0);
    expect(normalized(run.runId)).toEqual(l.rows);
  }, 60_000);
});

// ======================================================================================================================
// rule 5: log-only
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("rule 5: log-only", () => {
  for (const name of ["text", "tool", "plan", "noise", "steer", "permission", "elicit"] as const) {
    test(`${name}: a driver version newer than this code maps the log and ends the turn from it, with the live run's rows`, async () => {
      const l = await live(name);
      const fresh = newRun();
      const b = await attach(l, { as: fresh, frozenVersion: 2, currentVersion: 1 });
      expect(await finish(b)).toBe(0);
      expect(b.transport.logOnly).toBe(true);
      expect(b.transport.logOnlyWhy).toContain("newer");
      expect(b.cards).toEqual([]); // the log holds every answer
      expect(normalized(fresh.runId)).toEqual(l.rows);
    }, 60_000);
  }

  test("a driver version older than this code keeps its own order and replays normally", async () => {
    const l = await live("text");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, frozenVersion: 1, currentVersion: 2 });
    expect(await finish(b)).toBe(0);
    expect(b.transport.logOnly).toBe(false);
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a replay that makes no progress goes log-only after the stall limit and still ends from the log", async () => {
    const l = await live("text");
    const fresh = newRun();
    const started = Date.now();
    // This driver sends set_mode before the log's session/new reply is there to answer: hold the walk with a
    // handshake whose order differs from the log's.
    const b = await attach(l, {
      as: fresh,
      stallMs: 300,
      driverVersion: 7,
      handshakeOrders: { 7: ["initialize", "authenticate", "session", "model", "mode"] },
    });
    expect(await finish(b)).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
    expect(b.transport.logOnly).toBe(true);
    expect(b.transport.logOnlyWhy).toContain("no progress");
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);

  test("a working agent is never ended by log-only: the run goes on until the agent's own reply", async () => {
    const run = await startOnHost("hold");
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
    await raw.send({ id: "stop-2", type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: `stub-session-${await stubPid(run)}` } }) });
    raw.close();
    expect(await b.agent.done).toBe(1);
  }, 60_000);

  test("log-only with no prompt sent stops the host and reports restart-needed", async () => {
    const h = await launchRaw(SCN.text);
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

  test("the history session/load replays is not this run's: a resumed run saves the live run's rows in every mode", async () => {
    for (const stub of ["no-resume", ""]) {
      const scn: Scn = { prompt: "hello", stub };
      const h = await launchRaw(scn, { resumeSessionId: "old-sess" });
      const a = await attach(h, { resumeSessionId: "old-sess" });
      expect(await finish(a)).toBe(0);
      a.transport.dispose();
      const expected = normalized(h.runId);
      expect(expected.some((r) => r.data.includes("REPLAYED-OLD-TURN"))).toBe(false);
      expect(stub === "no-resume" ? stubReceived(h.capture, "session/load") : stubReceived(h.capture, "session/resume")).toHaveLength(1);

      const fresh = newRun();
      const b = await attach(h, { as: fresh, resumeSessionId: "old-sess", frozenVersion: 2, currentVersion: 1 });
      expect(await finish(b)).toBe(0);
      expect(b.transport.logOnly).toBe(true);
      expect(normalized(fresh.runId)).toEqual(expected);
      expect(rowsOf(fresh.runId).some((r) => r.data.includes("REPLAYED-OLD-TURN"))).toBe(false);

      const stalled = newRun();
      const c = await attach(h, { as: stalled, resumeSessionId: "old-sess", stallMs: 300, driverVersion: 7, handshakeOrders: { 7: ["initialize", "authenticate", "session", "model", "mode"] } });
      expect(await finish(c)).toBe(0);
      expect(normalized(stalled.runId)).toEqual(expected);
    }
  }, 120_000);
});

// ======================================================================================================================
// the key never reaches a host file
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("the Antigravity key never reaches a host log", () => {
  test("a program that echoes the key finds it redacted in every record, row and file the host keeps", async () => {
    const run = await startOnHost("key", { cls: "api-key", env: { GEMINI_API_KEY: KEY } });
    expect(await finish(run)).toBe(0);
    run.agent.dispose();
    // Positive control: the agent really saw and printed the key.
    expect(JSON.stringify(stubCalls(run.capture))).not.toContain(KEY); // the stub's own log never holds it
    const recs = hostRecords(run.dataDir, run.hostId);
    expect(recs.some((r) => r.k === "out" && r.line.includes("key=[redacted]"))).toBe(true);
    expect(recs.some((r) => r.k === "err" && r.line.includes("using the key [redacted]"))).toBe(true);
    // the log, the state, the launch (gone) and every other file under hosts/
    const files = readdirSync(hostsDir(run.dataDir));
    expect(files.some((f) => f.endsWith(".log"))).toBe(true);
    expect(files.some((f) => f.endsWith(".launch"))).toBe(false);
    for (const f of files) {
      if (f.endsWith(".sock")) continue;
      expect(readFileSync(path.join(hostsDir(run.dataDir), f), "utf8")).not.toContain(KEY);
    }
    // the rows the driver saved, and what its handler saw
    for (const r of rowsOf(run.runId)) expect(r.data).not.toContain(KEY);
    expect(rowsOf(run.runId).some((r) => r.data.includes("[redacted]"))).toBe(true);
    for (const c of run.chunks.emitted) expect(c.data).not.toContain(KEY);
    // the frozen options hold no secret
    const st = readHostState(run.dataDir, run.hostId);
    expect(JSON.stringify(st.kind === "ok" ? st.state : {})).not.toContain(KEY);
  }, 60_000);

  test("S31: a key the model quotes back in two message chunks reaches no host file in either half, and the saved row reads whole", async () => {
    const run = await startOnHost("splitKey", { cls: "api-key", env: { GEMINI_API_KEY: KEY } });
    expect(await finish(run)).toBe(0);
    run.agent.dispose();
    const half = Math.floor(KEY.length / 2);
    for (const f of readdirSync(hostsDir(run.dataDir))) {
      if (f.endsWith(".sock")) continue;
      const bytes = readFileSync(path.join(hostsDir(run.dataDir), f), "utf8");
      expect(bytes).not.toContain(KEY.slice(0, half));
      expect(bytes).not.toContain(KEY.slice(half));
    }
    // Positive control: the stub printed the key in two chunks, and the host logged both chunks.
    const outs = hostRecords(run.dataDir, run.hostId).filter((r) => r.k === "out").map((r) => (r as { line: string }).line);
    expect(outs.some((l) => l.includes("the key is [redacted]"))).toBe(true);
    expect(outs.some((l) => l.includes(" and that is all"))).toBe(true);
    // Ordinary text of the same turn is as the agent wrote it.
    expect(outs.some((l) => l.includes('"text":"thinking about it"'))).toBe(true);
    const assistant = rowsOf(run.runId).filter((r) => r.stream === "assistant").map((r) => r.data).join("");
    expect(assistant).toContain("the key is [redacted] and that is all");
    expect(assistant).not.toContain(KEY);
    for (const c of run.chunks.emitted) expect(c.data).not.toContain(KEY);
  }, 60_000);

  test("a host launched with no redact list WOULD hold the key (so the list is what hides it)", async () => {
    const env = { GEMINI_API_KEY: KEY };
    const h = await launchRaw(SCN.key, { cls: "api-key", env, redact: [] });
    const a = await attach(h);
    expect(await finish(a)).toBe(0);
    a.transport.dispose();
    expect(readFileSync(hostPaths(h.dataDir, h.hostId).log, "utf8")).toContain(KEY);
  }, 60_000);

  test("antigravityRedactStrings lists the key variables at any length and other secret-looking values from eight characters", () => {
    expect(agy.antigravityRedactStrings({ GEMINI_API_KEY: "k", GOOGLE_API_KEY: "short", PATH: "/usr/bin", HOME: "/h" }).sort()).toEqual(["k", "short"]);
    expect(agy.antigravityRedactStrings({ MY_SERVICE_TOKEN: "abcdefgh12", OTHER_SECRET: "tiny", GEMINI_API_KEY: "  " })).toEqual(["abcdefgh12"]);
    expect(agy.antigravityRedactStrings({})).toEqual([]);
  });

  test("the frozen driver options and the host policy carry no key", () => {
    const ids = { taskId: "t", runId: "r" };
    const frozen = frozenFor(ids, "/w", { cls: "api-key" });
    expect(JSON.stringify(frozen)).not.toContain("KEY");
    expect(frozen.signInClass).toBe("api-key");
    for (const mode of ["ask", "askAll", "plan", "auto", "yolo"]) expect(agy.antigravityHostAutoReply(mode)).toEqual({ kind: "none" });
  });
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
  /** The run is working (its prompt was sent and not answered), the core that started it is gone. */
  async function workingHost(): Promise<HostRun> {
    const run = await startOnHost("hold");
    await waitUntil(() => sentOf(hostRecords(run.dataDir, run.hostId), "session/prompt").length === 1, 10_000, "the prompt");
    run.agent.dispose();
    return run;
  }

  const fallbackOf = (run: HostRun) => ({
    taskId: run.taskId,
    runId: run.runId,
    cwd: run.dataDir,
    mode: "ask",
    acpMode: "accept-edits" as const,
    signInClass: "google-account" as const,
    modelId: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    effort: "high",
    modelIsDefault: false,
    resumeSessionId: null,
    elicitation: false,
  });

  /** Follows the run log-only: nothing new reaches the agent, the host is not stopped, the run is not restarted, and the agent's own end ends it. */
  async function expectFollowedLogOnly(run: HostRun, r: Awaited<ReturnType<typeof agy.reattachAntigravityOnHost>>): Promise<void> {
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    const before = stubCalls(run.capture).length;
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
    expect(stubCalls(run.capture).length).toBe(before);
    // the agent's own end reaches the log-only driver as a record, and the run ends with it
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: `stop-${run.runId}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: `stub-session-${await stubPid(run)}` } }) });
    raw.close();
    expect(await r.agent.done).toBe(1);
    expect(restarted).toBe(false);
  }

  test("an unparseable driver block: without the run's own facts it is `bad-driver` (the caller waits); with them the live run is followed log-only", async () => {
    const run = await workingHost();
    corruptDriverBlock(run.dataDir, run.hostId, { version: 1, unrelated: true });
    const chunks = sink(run.runId);
    const common = { dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: textFor(SCN.hold) };
    expect(await agy.reattachAntigravityOnHost(common)).toEqual({ outcome: "bad-driver" });
    expect(hostRecords(run.dataDir, run.hostId).some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    const r = await agy.reattachAntigravityOnHost({ ...common, logOnlyFallback: fallbackOf(run) });
    await expectFollowedLogOnly(run, r);
  }, 60_000);

  test("a first prompt whose text is gone from queued_inputs: `no-first-prompt` without the run's facts, log-only with them; the prompt is never sent again", async () => {
    const run = await workingHost();
    const chunks = sink(run.runId);
    const common = { dataDir: run.dataDir, hostId: run.hostId, onChunk: chunks.onChunk, steerText: async () => null };
    expect(await agy.reattachAntigravityOnHost(common)).toEqual({ outcome: "no-first-prompt" });
    const r = await agy.reattachAntigravityOnHost({ ...common, logOnlyFallback: fallbackOf(run) });
    if (r.outcome === "ready") expect(r.frozen.version).toBeGreaterThan(agy.ANTIGRAVITY_ACP_DRIVER_VERSION);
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
    const r = await agy.reattachAntigravityOnHost({ dataDir: run.dataDir, hostId: starting, onChunk: chunks.onChunk, logOnlyFallback: fallbackOf(run) });
    expect(r).toEqual({ outcome: "no-first-prompt" });
    expect(hostRecords(run.dataDir, run.hostId).some((x) => x.k === "cmd" && x.type === "stop")).toBe(false);
    expect(pidAlive(hostPid(run.dataDir, run.hostId)!)).toBe(true);
    // end the working agent so the host exits by itself
    const raw = new HostClient({ dataDir: run.dataDir, id: run.hostId });
    await raw.connect(0);
    await raw.send({ id: `stop-${run.runId}`, type: "stdin-line", line: JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: `stub-session-${await stubPid(run)}` } }) });
    raw.close();
  }, 60_000);
});

describe.skipIf(WINDOWS_SKIP)("the entry points T60 calls", () => {
  test("reattachAntigravityOnHost rebuilds the driver from the host's frozen options and the first prompt, and replays the log", async () => {
    const l = await live("tool");
    const chunks = sink(l.runId);
    const r = await agy.reattachAntigravityOnHost({
      dataDir: l.dataDir,
      hostId: l.hostId,
      onChunk: chunks.onChunk,
      steerText: textFor(l.scn),
    });
    if (r.outcome !== "ready") throw new Error(`not ready: ${r.outcome}`);
    disposers.push(() => r.agent.dispose());
    expect(r.frozen).toMatchObject({ version: agy.ANTIGRAVITY_ACP_DRIVER_VERSION, taskId: l.taskId, runId: l.runId, mode: "ask", signInClass: "google-account", resumeSessionId: null });
    expect(await finish({ agent: r.agent, transport: r.transport, chunks })).toBe(0);
    expect(normalized(l.runId)).toEqual(l.rows); // the same rows, none added
  }, 60_000);

  test("reattachAntigravityOnHost reports a host with no state, a driver that is not ours, and a first prompt it cannot find", async () => {
    const l = await live("text");
    const chunks = sink(l.runId);
    expect(await agy.reattachAntigravityOnHost({ dataDir: l.dataDir, hostId: newHostId(), onChunk: chunks.onChunk })).toMatchObject({ outcome: "no-state" });
    expect(await agy.reattachAntigravityOnHost({ dataDir: l.dataDir, hostId: l.hostId, onChunk: chunks.onChunk, steerText: async () => null })).toEqual({ outcome: "no-first-prompt" });
    const other = await launchRaw(SCN.text, { rawDriver: { version: 1, unrelated: true } });
    expect(await agy.reattachAntigravityOnHost({ dataDir: other.dataDir, hostId: other.hostId, onChunk: chunks.onChunk, steerText: textFor(SCN.text) })).toEqual({ outcome: "bad-driver" });
  }, 60_000);

  test("spawnAntigravityOnHost launches the host, runs the turn and ends it; the frozen options carry the driver version", async () => {
    const run = await startOnHost("text");
    expect(await finish(run)).toBe(0);
    const st = readHostState(run.dataDir, run.hostId);
    expect(st.kind === "ok" && st.state.driver).toMatchObject({ version: agy.ANTIGRAVITY_ACP_DRIVER_VERSION, runId: run.runId, mode: "ask", acpMode: "accept-edits" });
    expect(st.kind === "ok" && st.state.mode).toBe("acp");
    expect(rowsOf(run.runId).map((r) => r.data)).toEqual(["thinking about it", "Hello from the stub. You said: hello"]);
    expect(agy.parseFrozenAntigravityDriver(st.kind === "ok" ? st.state.driver : null)).not.toBeNull();
    for (const bad of [null, {}, { version: 0 }, { ...(st.kind === "ok" ? (st.state.driver as object) : {}), signInClass: "other" }]) {
      expect(agy.parseFrozenAntigravityDriver(bad)).toBeNull();
    }
    run.agent.dispose();
  }, 60_000);

  test("S12: the host ordinal is frozen with the options (above 1 only); options an earlier build froze read as the first host", () => {
    const base = { taskId: "t", runId: "r", cwd: "/w", mode: "ask", acpMode: "accept-edits" as const, signInClass: "google-account" as const, modelId: "m-high", baseModel: "m", effort: "high", modelIsDefault: false };
    const second = agy.freezeAntigravityDriver({ ...base, hostOrdinal: 2 });
    expect(second.hostOrdinal).toBe(2);
    expect(agy.parseFrozenAntigravityDriver(JSON.parse(JSON.stringify(second)))?.hostOrdinal).toBe(2);
    expect("hostOrdinal" in agy.freezeAntigravityDriver(base)).toBe(false);
    expect(agy.parseFrozenAntigravityDriver(JSON.parse(JSON.stringify(agy.freezeAntigravityDriver(base))))?.hostOrdinal).toBeUndefined();
  });

  test("a launch that fails closed starts no host: a banned flag, or an API-key account with no key", async () => {
    for (const [argvExtra, cls, env, why] of [
      [[AGY_INTERNAL_FLAGS[0]!], "google-account", {}, "Google-internal flag"],
      [[], "api-key", { GEMINI_API_KEY: "  " }, "GEMINI_API_KEY is empty"],
      [[], "api-key", {}, "GEMINI_API_KEY is empty"],
    ] as const) {
      const dataDir = makeDataDir("ag-");
      dirs.push(dataDir);
      const ids = newRun();
      const chunks = sink(ids.runId);
      const r = await agy.spawnAntigravityOnHost({
        dataDir,
        ...ids,
        argv: [...stubArgv(), ...argvExtra],
        env: { PATH: process.env.PATH ?? "", ...env },
        cwd: dataDir,
        promptText: "hello",
        firstMsg: FIRST_MSG,
        mode: "ask",
        acpMode: "accept-edits",
        signInClass: cls,
        modelId: "gemini-4-neon-high",
        baseModel: "gemini-4-neon",
        effort: "high",
        onChunk: chunks.onChunk,
      });
      expect(r.outcome).toBe("refused");
      expect(r.outcome === "refused" && r.message).toContain(why);
      expect(readdirSync(hostsDir(dataDir))).toEqual([]);
      await chunks.flush();
      expect(rowsOf(ids.runId).map((x) => [x.stream, x.lineUuid])).toEqual([
        ["status", `status:${ids.runId}:0:0`],
        ["stderr", `stderr:${ids.runId}:0:0`],
      ]);
    }
  }, 60_000);

  test("antigravityHandshakeOrder: each version's own order, and the current one for a version with no entry", () => {
    expect(agy.antigravityHandshakeOrder(1)).toEqual(["initialize", "authenticate", "session", "mode", "model"]);
    expect(agy.antigravityHandshakeOrder(99)).toEqual(agy.antigravityHandshakeOrder(agy.ANTIGRAVITY_ACP_DRIVER_VERSION));
    expect(agy.antigravityHandshakeOrder(3, { 3: ["initialize"], 1: ["session"] })).toEqual(["initialize"]);
  });
});

// ======================================================================================================================
// the history is replayed in pages of bounded size
// ======================================================================================================================

describe.skipIf(WINDOWS_SKIP)("the history is replayed in pages of bounded size", () => {
  test("a small page gives the same rows as one big one", async () => {
    const l = await live("tool");
    const fresh = newRun();
    const b = await attach(l, { as: fresh, pageRecords: 3 });
    expect(await finish(b)).toBe(0);
    expect(normalized(fresh.runId)).toEqual(l.rows);
  }, 60_000);
});
