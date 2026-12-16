// A database failure never loses a row the subagent watcher decided on, and no
// database wait holds the watcher's stall label
// (docs/architecture/core-responsiveness.md).
//
// The watcher's memory decides what a row says and the database follows: a
// write that fails is owed, and every pass writes it again until it lands. The
// tests fail one write (or lose only its reply, after it committed) by patching
// the `db.ts` module the in-process client runs on, as a restarting database
// worker would.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RunEvent, SubagentEvent } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = process.env.AGETOR_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "agetor-owed-rows-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

type Hook = (taskId: string) => unknown;
let realEmitter: ((e: RunEvent) => void) | null = null;
let realSettleHook: Hook | null = null;
let realParked: Hook | null = null;

beforeAll(async () => {
  await import("./db.ts");
  const m = await import("./claude-subagents.ts");
  realEmitter = m.setSubagentEmitter(null);
  realSettleHook = m.setSubagentSettleHook(null);
  realParked = m.setParkedDiscoveryHandler(null);
});

afterAll(() => {
  rmTestDataDir(DATA_DIR);
});

const taskIds: string[] = [];
const undo: Array<() => void> = [];

afterEach(async () => {
  for (const u of undo.splice(0).reverse()) u();
  const m = await import("./claude-subagents.ts");
  m.setSubagentEmitter(realEmitter);
  m.setSubagentSettleHook(realSettleHook as never);
  m.setParkedDiscoveryHandler(realParked);
  const { tasks } = await import("./db.ts");
  for (const id of taskIds.splice(0)) {
    m.detachWatcherFor(id);
    tasks.delete(id);
  }
});

async function seed() {
  const { tasks, runs } = await import("./db.ts");
  const taskId = `task-owed-${randomUUID()}`;
  const runId = `run-owed-${randomUUID()}`;
  taskIds.push(taskId);
  const now = Date.now();
  tasks.insert({
    id: taskId, title: "t", prompt: "p", column: "running", agent: "claude-code",
    workdir: "/tmp", isolation: "none", taskType: "task", branch: null, branchSource: "created", worktreePath: null,
    baseRef: null, mode: null, model: null, effort: null,
    speed: "off", maxMode: false, opencodeServer: "shared", references: [], backlog: [], plans: [], draft: null, runId,
    prUrl: null,
    hasOpenableRun: false, pendingInteractionCount: 0, openTerminalCount: 0,
    archivedAt: null, createdAt: now, updatedAt: now,
  });
  // Terminal, so reconcileOrphans() in another file never picks it up.
  runs.insert({
    id: runId, taskId, agent: "claude-code", status: "succeeded", startedAt: now,
    endedAt: now, exitCode: 0, tmuxSession: null, claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
  });
  const sessionId = randomUUID();
  const proj = path.join(DATA_DIR, "projects", "encoded");
  const subagentsDir = path.join(proj, sessionId, "subagents");
  mkdirSync(subagentsDir, { recursive: true });
  const jsonlPath = path.join(proj, `${sessionId}.jsonl`);
  writeFileSync(jsonlPath, "");
  return { taskId, runId, jsonlPath, subagentsDir };
}

/** What the app was told: lifecycle frames as `<phase>:<id>`, hook calls. */
async function listen(taskId: string) {
  const m = await import("./claude-subagents.ts");
  const told = { frames: [] as string[], settleHooks: 0, parkedHooks: 0 };
  m.setSubagentEmitter((e) => {
    if (e.taskId !== taskId || e.stream !== "subagent") return;
    const { phase, subagent } = JSON.parse(e.data) as SubagentEvent;
    told.frames.push(`${phase}:${subagent.id}`);
  });
  m.setSubagentSettleHook(() => { told.settleHooks++; });
  m.setParkedDiscoveryHandler(() => { told.parkedHooks++; });
  return told;
}

/** A watcher driven by hand: `pass()` runs one full pass. */
async function watch(s: { taskId: string; jsonlPath: string }) {
  const m = await import("./claude-subagents.ts");
  const handle = m.attachSubagentWatcher({ taskId: s.taskId, jsonlPath: s.jsonlPath, manual: true });
  await handle.ready;
  let t = Date.now();
  return {
    handle,
    async pass(n = 1, stepMs = 1) {
      for (let i = 0; i < n; i++) await handle.pump((t += stepMs));
    },
  };
}

type SubagentsModule = (typeof import("./db.ts"))["subagents"];

/** Fail the first `times` calls of `subagents.<method>` whose arguments match.
 *  `afterCommit` runs the real call first, so only its reply is lost. */
async function failCalls(
  method: keyof SubagentsModule,
  matches: (...args: never[]) => boolean,
  opts: { times?: number; afterCommit?: boolean } = {},
) {
  const { subagents } = await import("./db.ts");
  const { DbRestartingError } = await import("./db-rpc.ts");
  const target = subagents as unknown as Record<string, (...args: never[]) => unknown>;
  const real = target[method]!;
  const state = { failed: 0 };
  target[method] = (...args: never[]) => {
    if (state.failed >= (opts.times ?? 1) || !matches(...args)) return real(...args);
    state.failed++;
    if (opts.afterCommit) real(...args);
    throw new DbRestartingError("worker exited");
  };
  undo.push(() => { target[method] = real; });
  return state;
}
const isId = (id: string) => ((got: string) => got === id) as (...args: never[]) => boolean;
const isRow = (id: string) => ((row: { id: string }) => row.id === id) as (...args: never[]) => boolean;

const L = (o: unknown) => JSON.stringify(o) + "\n";
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  L({ type: "user", uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: "user", content }, ...extra });
const toolUse = (id: string, name: string, input: unknown) =>
  L({ type: "assistant", uuid: randomUUID(), message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });

const toolResult = (toolUseId: string) => user([{ type: "tool_result", tool_use_id: toolUseId, content: "done" }]);
const notification = (id: string, event = "") => L({
  type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(),
  content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>done</summary>\n${event && `<event>${event}</event>\n`}</task-notification>`,
});

type Kind = "shell" | "monitor" | "workflow";
const LAUNCHES: Record<Kind, (id: string, subagentsDir: string) => string> = {
  shell: (id) =>
    toolUse(`toolu_${id}`, "Bash", { command: "x", description: "the build", timeout: 600_000, run_in_background: true })
    + user([{ type: "tool_result", tool_use_id: `toolu_${id}`, content: `Command running in background with ID: ${id}.` }],
      { toolUseResult: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: id } }),
  monitor: (id) =>
    toolUse(`toolu_${id}`, "Monitor", { command: "tail -f x", description: "the build", timeout_ms: 600_000, persistent: false })
    + user([{ type: "tool_result", tool_use_id: `toolu_${id}`, content: `Monitor started (task ${id}, timeout 600000ms).` }],
      { toolUseResult: { taskId: id, timeoutMs: 600_000, persistent: false } }),
  workflow: (id, subagentsDir) =>
    user([{ type: "tool_result", tool_use_id: `toolu_${id}`, content: "started" }],
      { toolUseResult: { status: "async_launched", taskType: "local_workflow", taskId: id, transcriptDir: path.join(subagentsDir, "workflows", id), workflowName: "the build" } }),
};
const KINDS: Kind[] = ["shell", "monitor", "workflow"];

function sidechain(text: string, stopReason: string | null): string {
  return L({ type: "assistant", isSidechain: true, uuid: randomUUID(), message: { role: "assistant", stop_reason: stopReason, content: [{ type: "text", text }] } });
}
function writeAgent(dir: string, id: string, body = sidechain("working", null)): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ agentType: "g", description: "w", spawnDepth: 1, toolUseId: `toolu_${id}` }));
  const file = path.join(dir, `agent-${id}.jsonl`);
  writeFileSync(file, body);
  return file;
}

describe("a settle whose write fails", () => {
  for (const kind of KINDS) {
    test(`${kind}: the notification's settle lands on the next pass, and the hold is checked once`, async () => {
      const { subagents } = await import("./db.ts");
      const s = await seed();
      const id = `${kind}-${randomUUID().slice(0, 8)}`;
      writeFileSync(s.jsonlPath, LAUNCHES[kind](id, s.subagentsDir));
      const told = await listen(s.taskId);
      const w = await watch(s);
      await w.pass();
      expect(subagents.get(id)!.status).toBe("running");

      const fail = await failCalls("markSettledById", isId(id));
      appendFileSync(s.jsonlPath, notification(id));
      await w.pass();
      expect(fail.failed).toBe(1);
      expect(subagents.get(id)!.status).toBe("running");
      expect(told.settleHooks).toBe(0); // nothing to release yet
      await w.pass(); // nothing new on disk
      expect(subagents.get(id)!.status).toBe("completed");
      expect(subagents.get(id)!.endedAt).not.toBeNull();
      expect(told.frames).toEqual([`started:${id}`, `finished:${id}`]);
      expect(told.settleHooks).toBe(1);
      await w.pass(3);
      expect(told.settleHooks).toBe(1); // written once, then no longer owed
    });
  }

  test("a write that landed and only lost its reply still sends the frame and fires the hook", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const id = `lost${randomUUID().slice(0, 8)}`;
    writeAgent(s.subagentsDir, id);
    writeFileSync(s.jsonlPath, toolResult(`toolu_${id}`));
    const told = await listen(s.taskId);
    const fail = await failCalls("markSettledById", isId(id), { afterCommit: true });
    const w = await watch(s);
    await w.pass(2);
    expect(fail.failed).toBe(1);
    expect(subagents.get(id)!.status).toBe("completed");
    expect(told.frames).toEqual([`started:${id}`, `finished:${id}`]);
    expect(told.settleHooks).toBe(1);
  });

  test("a settle that landed but whose row could not be read back is announced on the next pass", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const id = `unread${randomUUID().slice(0, 8)}`;
    writeAgent(s.subagentsDir, id);
    writeFileSync(s.jsonlPath, toolResult(`toolu_${id}`));
    const told = await listen(s.taskId);
    const fail = await failCalls("get", isId(id));
    const w = await watch(s);
    await w.pass(2);
    expect(fail.failed).toBe(1);
    expect(subagents.get(id)!.status).toBe("completed");
    expect(told.frames).toEqual([`started:${id}`, `finished:${id}`]);
    expect(told.settleHooks).toBe(1);
  });

  test("there is no limit on how long the database may be away", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const id = `shell-${randomUUID().slice(0, 8)}`;
    writeFileSync(s.jsonlPath, LAUNCHES.shell(id, s.subagentsDir));
    const w = await watch(s);
    await w.pass();
    await failCalls("markSettledById", isId(id), { times: Infinity });
    const rewrites = await failCalls("setStatus", isId(id), { times: 100 }); // a minute of 600 ms passes
    appendFileSync(s.jsonlPath, notification(id));
    await w.pass(101);
    expect(rewrites.failed).toBe(100);
    expect(subagents.get(id)!.status).toBe("running");
    await w.pass();
    expect(subagents.get(id)!.status).toBe("completed");
  });

  test("a journal receipt's settle lands on the next pass", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const wf = `wf-${randomUUID().slice(0, 8)}`;
    const agent = `wfa${randomUUID().slice(0, 8)}`;
    const dir = path.join(s.subagentsDir, "workflows", wf);
    writeFileSync(s.jsonlPath, LAUNCHES.workflow(wf, s.subagentsDir));
    writeAgent(dir, agent);
    const w = await watch(s);
    await w.pass();
    expect(subagents.get(agent)!.status).toBe("running");
    const fail = await failCalls("markSettledById", isId(agent));
    writeFileSync(path.join(dir, "journal.jsonl"), L({ type: "result", key: "k", agentId: agent, result: "ok" }));
    await w.pass(2);
    expect(fail.failed).toBe(1);
    expect(subagents.get(agent)!.status).toBe("completed");
  });

  test("a container whose agents could not be listed releases them on the next pass", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const wf = `wf-${randomUUID().slice(0, 8)}`;
    const agent = `wfa${randomUUID().slice(0, 8)}`;
    writeFileSync(s.jsonlPath, LAUNCHES.workflow(wf, s.subagentsDir));
    writeAgent(path.join(s.subagentsDir, "workflows", wf), agent);
    const w = await watch(s);
    await w.pass();
    const fail = await failCalls("listForTask", isId(s.taskId));
    appendFileSync(s.jsonlPath, notification(wf));
    await w.pass();
    expect(fail.failed).toBe(1);
    expect(subagents.get(wf)!.status).toBe("completed");
    expect(subagents.get(agent)!.status).toBe("running");
    await w.pass();
    expect(subagents.get(agent)!.status).toBe("completed");
    expect(subagents.hasRunning(s.taskId)).toBe(false);
  });
});

describe("a new row whose insert fails", () => {
  for (const kind of KINDS) {
    for (const afterCommit of [false, true]) {
      test(`${kind}: it is inserted on the next pass, as its launch described it${afterCommit ? " (only the reply was lost)" : ""}`, async () => {
        const { subagents } = await import("./db.ts");
        const s = await seed();
        const id = `${kind}-${randomUUID().slice(0, 8)}`;
        const told = await listen(s.taskId);
        const w = await watch(s);
        await w.pass();
        const fail = await failCalls("insertIfAbsent", isRow(id), { afterCommit });
        appendFileSync(s.jsonlPath, LAUNCHES[kind](id, s.subagentsDir));
        await w.pass(2);
        expect(fail.failed).toBe(1);
        const row = subagents.get(id)!;
        expect(row.status).toBe("running");
        expect(row.description).toBe("the build");
        expect(row.toolUseId).toBe(`toolu_${id}`);
        expect(told.frames).toEqual([`started:${id}`]);
        expect(told.parkedHooks).toBe(1);
      });
    }

    test(`${kind}: one that also finished before it could be inserted is saved as finished`, async () => {
      const { subagents } = await import("./db.ts");
      const s = await seed();
      const id = `${kind}-${randomUUID().slice(0, 8)}`;
      const told = await listen(s.taskId);
      const w = await watch(s);
      await w.pass();
      await failCalls("insertIfAbsent", isRow(id));
      appendFileSync(s.jsonlPath, LAUNCHES[kind](id, s.subagentsDir) + notification(id));
      await w.pass(2);
      expect(subagents.get(id)!.status).toBe("completed");
      expect(subagents.hasRunning(s.taskId)).toBe(false);
      expect(told.settleHooks).toBe(1);
    });
  }

  test("a discovered subagent and a workflow agent are inserted on the next pass", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const wf = `wf-${randomUUID().slice(0, 8)}`;
    const plain = `plain${randomUUID().slice(0, 8)}`;
    const inner = `inner${randomUUID().slice(0, 8)}`;
    writeFileSync(s.jsonlPath, LAUNCHES.workflow(wf, s.subagentsDir));
    const w = await watch(s);
    await w.pass();
    const fails = [await failCalls("insertIfAbsent", isRow(plain)), await failCalls("insertIfAbsent", isRow(inner))];
    writeAgent(s.subagentsDir, plain);
    writeAgent(path.join(s.subagentsDir, "workflows", wf), inner);
    await w.pass(2);
    expect(fails.map((f) => f.failed)).toEqual([1, 1]);
    expect(subagents.get(plain)!.status).toBe("running");
    expect(subagents.get(inner)!.status).toBe("running");
  });
});

describe("a settle made outside the watcher while it writes the row again", () => {
  test("a receipt settle that lands between the two writes of an owed insert is written again, not overwritten", async () => {
    const { subagents } = await import("./db.ts");
    const m = await import("./claude-subagents.ts");
    const s = await seed();
    const id = `monitor-${randomUUID().slice(0, 8)}`;
    await listen(s.taskId);
    const w = await watch(s);
    await w.pass();
    await failCalls("insertIfAbsent", isRow(id));
    appendFileSync(s.jsonlPath, LAUNCHES.monitor(id, s.subagentsDir));
    await w.pass(); // the insert fails: the running row is owed

    // The retry inserts the row; before its status write, a receipt settles it
    // in the database, and reads the row back only after the retry is done.
    // Sequenced on the database client, which every caller goes through.
    const { getDbRpc } = await import("./db-rpc.ts");
    const rpc = getDbRpc();
    const realCall = rpc.call;
    let marked!: () => void;
    const markedP = new Promise<void>((r) => { marked = r; });
    let openGet!: () => void;
    const getGate = new Promise<void>((r) => { openGet = r; });
    let settle: Promise<boolean> | null = null;
    rpc.call = (async (module: string, prop: string, args: unknown[]) => {
      if (module === "subagents" && args[0] === id) {
        if (prop === "setStatus" && args[1] === "running" && !settle) {
          settle = m.settleSubagentById(id, "completed", "receipt");
          await markedP;
        } else if (prop === "markSettledById") {
          const r = await realCall.call(rpc, module, prop, args);
          marked();
          return r;
        } else if (prop === "get" && settle) {
          await getGate;
        }
      }
      return realCall.call(rpc, module, prop, args);
    }) as typeof rpc.call;
    undo.push(() => { rpc.call = realCall; });

    await w.pass();
    expect(settle).not.toBeNull();
    openGet();
    await settle;
    rpc.call = realCall;
    await w.pass();
    expect(subagents.get(id)!.status).toBe("completed");
    expect(subagents.hasRunning(s.taskId)).toBe(false);
  });
});

describe("a status the watcher decided on itself", () => {
  test("a finished transcript's settle lands on the next pass", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const id = `done${randomUUID().slice(0, 8)}`;
    writeAgent(s.subagentsDir, id, sidechain("all done", "end_turn"));
    const told = await listen(s.taskId);
    const fail = await failCalls("setStatus", isId(id));
    const w = await watch(s);
    await w.pass();
    await w.pass(1, 60_000); // quiet long enough: the settle's write fails
    expect(fail.failed).toBe(1);
    expect(subagents.get(id)!.status).toBe("running");
    expect(told.settleHooks).toBe(0);
    await w.pass();
    expect(subagents.get(id)!.status).toBe("completed");
    expect(told.settleHooks).toBe(1);
  });

  test("an API error's settle lands on the next pass, and the lines after it are still read", async () => {
    const { subagents, runs } = await import("./db.ts");
    const s = await seed();
    const id = `err${randomUUID().slice(0, 8)}`;
    const file = writeAgent(s.subagentsDir, id);
    const w = await watch(s);
    await w.pass();
    const fail = await failCalls("setStatus", isId(id));
    appendFileSync(file, L({
      type: "assistant", isSidechain: true, isApiErrorMessage: true, error: "unknown", apiErrorStatus: 529, uuid: randomUUID(),
      message: { role: "assistant", stop_reason: null, content: [{ type: "text", text: "API Error: overloaded" }] },
    }));
    await w.pass(2);
    expect(fail.failed).toBe(1);
    expect(subagents.get(id)!.status).toBe("failed");
    expect(runs.eventsForTask(s.taskId).some((e) => e.subagentId === id && e.data.includes("overloaded"))).toBe(true);
  });

  test("a Stop orphans a row that is still running only in the watcher's memory", async () => {
    const { subagents } = await import("./db.ts");
    const { orphanRunningSubagents } = await import("./claude-subagents.ts");
    const s = await seed();
    const id = `shell-${randomUUID().slice(0, 8)}`;
    const w = await watch(s);
    await w.pass();
    await failCalls("insertIfAbsent", isRow(id));
    appendFileSync(s.jsonlPath, LAUNCHES.shell(id, s.subagentsDir));
    await w.pass();
    expect(subagents.get(id)).toBeNull();
    await orphanRunningSubagents(s.taskId);
    await w.pass();
    expect(subagents.get(id)!.status).toBe("orphaned"); // not brought back as running
  });

  test("a Stop whose own write fails still orphans the rows", async () => {
    const { subagents } = await import("./db.ts");
    const { orphanRunningSubagents } = await import("./claude-subagents.ts");
    const s = await seed();
    const id = `shell-${randomUUID().slice(0, 8)}`;
    writeFileSync(s.jsonlPath, LAUNCHES.shell(id, s.subagentsDir));
    const w = await watch(s);
    await w.pass();
    await failCalls("orphanRunning", isId(s.taskId));
    await orphanRunningSubagents(s.taskId);
    expect(subagents.get(id)!.status).toBe("running");
    await w.pass();
    expect(subagents.get(id)!.status).toBe("orphaned");
  });
});

describe("a lookup that fails", () => {
  /** Fail `tasks.get` (the run lookup of a launch line) with `error`. */
  async function failRunLookup(times: number, error: () => Error) {
    const { tasks } = await import("./db.ts");
    const real = tasks.get;
    const state = { failed: 0 };
    tasks.get = ((id: string) => {
      if (state.failed >= times) return real(id);
      state.failed++;
      throw error();
    }) as typeof tasks.get;
    undo.push(() => { tasks.get = real; });
    return state;
  }

  test("a launch line is read again for as long as the database is away, and keeps its description", async () => {
    const { subagents } = await import("./db.ts");
    const { DbUnavailableError } = await import("./db-rpc.ts");
    const s = await seed();
    const id = `shell-${randomUUID().slice(0, 8)}`;
    // The launch is read first, on its own: only its stub is read again.
    const [launch, stub] = LAUNCHES.shell(id, s.subagentsDir).split(/(?<=\n)/);
    writeFileSync(s.jsonlPath, launch!);
    const w = await watch(s);
    await w.pass();
    const fail = await failRunLookup(40, () => new DbUnavailableError("worker restarted too often"));
    appendFileSync(s.jsonlPath, stub!);
    await w.pass(40);
    expect(fail.failed).toBe(40);
    expect(subagents.get(id)).toBeNull();
    await w.pass();
    expect(subagents.get(id)!.status).toBe("running");
    expect(subagents.get(id)!.description).toBe("the build");
  });

  test("a line that fails for its own reasons is left behind, so the signals after it still arrive", async () => {
    const { subagents } = await import("./db.ts");
    const { __forTest } = await import("./claude-subagents.ts");
    const s = await seed();
    const shell = `shell-${randomUUID().slice(0, 8)}`;
    const agent = `after${randomUUID().slice(0, 8)}`;
    writeAgent(s.subagentsDir, agent);
    await listen(s.taskId); // the orchestrator's own settle hook looks the task up too
    const w = await watch(s);
    await w.pass();
    const fail = await failRunLookup(Infinity, () => new TypeError("this line can never be handled"));
    const filler = toolUse("toolu_filler", "Read", { file_path: "x".repeat(900) }).repeat(300); // several read chunks
    appendFileSync(s.jsonlPath, LAUNCHES.shell(shell, s.subagentsDir) + filler + toolResult(`toolu_${agent}`));
    let passes = 0;
    while (subagents.get(agent)!.status === "running" && passes < 20) { await w.pass(); passes++; }
    expect(subagents.get(agent)!.status).toBe("completed");
    expect(passes).toBeGreaterThan(1); // it was read again before it was left behind
    expect(fail.failed).toBe(passes);
    __forTest.resetMainScanBytesRead();
    await w.pass();
    expect(__forTest.mainScanBytesRead()).toBe(0); // and it is not read for ever
  });

  test("a watcher attached while the database restarts tracks every row once it answers", async () => {
    const { subagents } = await import("./db.ts");
    const s = await seed();
    const ids = ["a", "b", "c"].map((n) => `shell-${n}-${randomUUID().slice(0, 8)}`);
    for (const [i, id] of ids.entries()) {
      subagents.insertIfAbsent({
        id, taskId: s.taskId, runId: s.runId, parentKind: "monitor", agentType: null, description: null, spawnDepth: 1,
        sourcePath: "", toolUseId: null, status: "running", startedAt: Date.now() + i, endedAt: null,
      });
    }
    const { runs } = await import("./db.ts");
    const { DbRestartingError } = await import("./db-rpc.ts");
    const real = runs.hasLineUuidPrefixForSubagent;
    let failed = 0;
    runs.hasLineUuidPrefixForSubagent = (taskId, id, prefix) => {
      if (id === ids[1] && failed === 0) { failed++; throw new DbRestartingError("worker exited"); }
      return real(taskId, id, prefix);
    };
    undo.push(() => { runs.hasLineUuidPrefixForSubagent = real; });
    const w = await watch(s);
    expect(failed).toBe(1);
    expect(ids.map((id) => w.handle.hasMonitor(id))).toEqual([true, true, true]);
  });
});

test("no database wait holds the watcher's stall label, whichever helper makes the call", async () => {
  const m = await import("./claude-subagents.ts");
  const { currentLagLabel } = await import("./event-loop-lag.ts");
  const { getDbRpc } = await import("./db-rpc.ts");
  const { subagents } = await import("./db.ts");
  const s = await seed();
  const wf = `wf-${randomUUID().slice(0, 8)}`;
  const inner = `inner${randomUUID().slice(0, 8)}`;
  const agent = `agent${randomUUID().slice(0, 8)}`;
  const monitor = `monitor-${randomUUID().slice(0, 8)}`;
  const shell = `shell-${randomUUID().slice(0, 8)}`;
  const quiet = `quiet${randomUUID().slice(0, 8)}`;
  const out = path.join(DATA_DIR, `${shell}.output`);
  writeFileSync(out, "shell output\n");

  // Every call waits on a timer first, as it would behind others in the worker's
  // queue, and notes which label is open at that moment.
  const rpc = getDbRpc();
  const realCall = rpc.call;
  const labelled = new Set<string>();
  const seen = new Set<string>();
  rpc.call = (module, method, args) => new Promise((resolve, reject) => {
    setTimeout(() => {
      seen.add(`${module}.${method}`);
      const label = currentLagLabel()?.label;
      if (label?.startsWith("attach subagent watcher") && label.includes(s.taskId)) labelled.add(`${module}.${method}`);
      realCall(module, method, args).then(resolve, reject);
    }, 2);
  });
  undo.push(() => { rpc.call = realCall; });
  let labelledSends = 0;
  let sends = 0;
  m.setSubagentEmitter((e) => {
    if (e.taskId !== s.taskId || e.stream === "subagent") return;
    if (e.subagentId !== agent) return;
    sends++;
    if (currentLagLabel()?.label.includes(s.taskId)) labelledSends++;
  });
  // The hooks read the database in production.
  const { tasks } = await import("./db-async.ts");
  m.setSubagentSettleHook((async (id: string) => { await tasks.get(id); }) as never);
  m.setParkedDiscoveryHandler(async (id) => { await tasks.get(id); });

  writeAgent(s.subagentsDir, agent);
  writeAgent(s.subagentsDir, quiet, sidechain("all done", "end_turn")); // settles by going quiet
  writeAgent(path.join(s.subagentsDir, "workflows", wf), inner);
  const shellLaunch = LAUNCHES.shell(shell, s.subagentsDir).replace(`with ID: ${shell}.`, `with ID: ${shell}. Output is being written to: ${out}.`);
  writeFileSync(s.jsonlPath,
    LAUNCHES.workflow(wf, s.subagentsDir) + shellLaunch + LAUNCHES.monitor(monitor, s.subagentsDir)
    + notification(monitor, "the build passed") + toolResult(`toolu_${agent}`));
  const handle = m.attachSubagentWatcher({ taskId: s.taskId, jsonlPath: s.jsonlPath });
  try {
    await handle.settled;
    appendFileSync(s.jsonlPath, notification(wf) + notification(shell));
    for (let i = 0; i < 5 && subagents.hasRunning(s.taskId); i++) await handle.pump(Date.now() + 60_000);
    expect(subagents.hasRunning(s.taskId)).toBe(false);
    expect([...labelled]).toEqual([]);
    // Every kind of call the passes make was seen: a helper that stops being
    // exercised here would leave its wait unchecked.
    for (const name of [
      "tasks.get", "runs.appendEvents", "runs.appendEvent", "subagents.listForTask", "subagents.get",
      "subagents.insertIfAbsent", "subagents.markSettledById", "subagents.setStatus",
    ]) expect([...seen]).toContain(name);
    // The live sends right after an insert are the watcher's own work.
    expect(sends).toBeGreaterThan(0);
    expect(labelledSends).toBe(sends);
  } finally {
    handle.detach();
  }
}, 30_000);

test("waiting behind another writer of the same run does not hold the watcher's stall label", async () => {
  const m = await import("./claude-subagents.ts");
  const { currentLagLabel } = await import("./event-loop-lag.ts");
  const { appendAndEmit } = await import("./run-emit-queue.ts");
  const { runs, subagents } = await import("./db.ts");
  const s = await seed();
  const shell = `shell-${randomUUID().slice(0, 8)}`;
  const out = path.join(DATA_DIR, `${shell}.output`);
  writeFileSync(out, "shell output\n");
  writeFileSync(s.jsonlPath, LAUNCHES.shell(shell, s.subagentsDir)
    .replace(`with ID: ${shell}.`, `with ID: ${shell}. Output is being written to: ${out}.`));
  let release!: () => void;
  const other = appendAndEmit(s.runId, () => new Promise<void>((r) => { release = r; }), () => undefined);
  // The watcher's own passes carry the label; passes driven by hand do not.
  const handle = m.attachSubagentWatcher({ taskId: s.taskId, jsonlPath: s.jsonlPath });
  const written = () => runs.eventsForTask(s.taskId).some((e) => e.subagentId === shell && e.data === "shell output\n");
  const labels = new Set<string>();
  const until = async (done: () => boolean) => {
    while (!done()) {
      await new Promise((r) => setTimeout(r, 5));
      const label = currentLagLabel()?.label;
      if (label?.includes(s.taskId)) labels.add(label);
    }
  };
  try {
    await until(() => subagents.get(shell) !== null);
    const started = Date.now();
    await until(() => Date.now() - started > 1500); // the next pass (600 ms) reads the output and waits for the other writer
    expect(written()).toBe(false);
    release();
    await until(written);
    await other;
    expect([...labels]).toEqual([]);
  } finally {
    release();
    handle.detach();
  }
}, 30_000);
