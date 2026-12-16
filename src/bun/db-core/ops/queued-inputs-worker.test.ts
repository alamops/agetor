// POSIX-only, like orchestrator-ops-worker.test.ts: Windows runs its cross-platform
// core suites via `bun run test:win`; this file skips explicitly on win32.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * The agent-host ops (queued inputs, `runs.startWithMessage`, trust, and the
 * run host columns) against a REAL database worker thread, the way production
 * runs them: arguments and results cross the thread as structured clones and
 * each op is one transaction in the worker. Like db-rpc-worker.test.ts, this
 * file opens its own temp database in the worker and imports neither db.ts nor
 * anything that opens a connection on the main thread.
 */
import { test, expect, beforeAll, afterAll, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeRun, makeTask } from "../../db-rpc-test-util.ts";
import { snapshotTestEnv } from "../../test-data-dir.ts";
import { createCoreWorker } from "../../worker-entry.ts";
import type { Run, Task } from "../../../shared/types.ts";
import type { QueuedInput } from "./queued-inputs.ts";

// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_DB_MODE", "AGETOR_CORE_WORKER_ENTRY"]);
const dataDir = process.env.AGETOR_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "agetor-qi-worker-data-"));
process.env.AGETOR_DATA_DIR = dataDir;
process.env.AGETOR_DB_MODE = "worker";
process.env.AGETOR_CORE_WORKER_ENTRY = path.join(import.meta.dir, "../../core-worker.ts");

type RpcModule = typeof import("../../db-rpc.ts");
type AsyncModule = typeof import("../../db-async.ts");
let rpc: ReturnType<RpcModule["createDbRpc"]>;
let facade: ReturnType<AsyncModule["createDbAsync"]>;
const tmpDir = mkdtempSync(path.join(tmpdir(), "agetor-qi-worker-"));

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const rpcm = await import("../../db-rpc.ts");
  const asyncm = await import("../../db-async.ts");
  rpc = rpcm.createDbRpc({
    mode: "worker",
    dbPath: path.join(tmpDir, "agetor.sqlite"),
    workerFactory: (p) => createCoreWorker("db", { dbPath: p }),
  });
  await rpc.dbReady();
  facade = asyncm.createDbAsync(() => rpc);
});

if (AGETOR_WINDOWS_SKIP) afterAll(restoreEnv);
if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  await rpc.closeDb({ timeoutMs: 1000 }).catch(() => {});
  rmSync(tmpDir, { recursive: true, force: true });
  restoreEnv();
});

async function insertTask(overrides: Partial<Task> = {}): Promise<Task> {
  const task = makeTask(overrides);
  await rpc.call("tasks", "insert", [task]);
  return task;
}
const getTask = async (id: string) => (await rpc.call("tasks", "get", [id])) as Task | null;
const getRun = async (id: string) => (await rpc.call("runs", "get", [id])) as (Run & { hostId?: string | null; awaitingTrust?: boolean }) | null;

describe.skipIf(AGETOR_WINDOWS_SKIP)("queued inputs through the worker", () => {
  test("enqueue, list, claim, deliver, requeue and sweep run in the worker and cross the thread as plain data", async () => {
    const task = await insertTask();
    const q = facade.queuedInputs;
    const a = (await q.enqueue({ taskId: task.id, harnessId: "claude-code", source: "launch", raw: "a", expanded: "a+refs" }))!;
    const b = (await q.enqueue({ taskId: task.id, harnessId: "claude-code", source: "behind-queue", raw: "b" }))!;
    expect((await q.list(task.id)).map((r) => r.raw)).toEqual(["a", "b"]);
    expect(await q.claimNext(task.id, "run-1")).toMatchObject({ id: a.id, state: "sending", attempts: 1, echoedRunId: "run-1", expanded: "a+refs" });
    expect(await q.markDelivered(a.id)).toMatchObject({ state: "delivered", deliveredRunId: "run-1" });
    expect(await q.markDelivered(a.id, "x")).toMatchObject({ deliveredRunId: "run-1" });
    expect(await q.markSending(b.id, "run-2")).toMatchObject({ state: "sending", attempts: 1 });
    expect((await q.sweepAfterCrash({ markUncertain: [b.id] })).uncertain).toEqual([b.id]);
    expect(await q.requeue(b.id, { front: true })).toMatchObject({ state: "queued", echoedRunId: null, attempts: 1 });
    expect(await q.setState(b.id, "delivered")).toBeNull(); // not allowed from queued
    expect((await q.moveToBacklog(task.id)).moved).toEqual([b.id]);
    expect(((await getTask(task.id))!).backlog.map((i) => i.text)).toEqual(["b"]);
    expect(await q.deleteForTask(task.id)).toBe(1);
    expect(await q.enqueue({ taskId: "no-such-task", harnessId: null, source: "turn", raw: "x" })).toBeNull();
    await expect(q.enqueue({ taskId: task.id, harnessId: null, source: "nope" as never, raw: "x" })).rejects.toThrow();
  });

  test("runs.startWithMessage inserts the run and moves the message to sending as one transaction, and a failure after the first statement writes nothing", async () => {
    const task = await insertTask({ column: "ready" });
    const q = facade.queuedInputs;
    const msg = (await q.enqueue({ taskId: task.id, harnessId: "claude-code", source: "launch", raw: "go" }))!;

    // The run id is taken: the task patch (the first statement) has run, the insert then fails.
    const taken = makeRun((await insertTask()).id);
    await rpc.call("runs", "insert", [taken]);
    const clash = { ...makeRun(task.id), id: taken.id };
    await expect(q.startRunWithMessage({
      messageId: msg.id,
      write: { taskId: task.id, taskPatch: { column: "running", runId: clash.id, branch: "agetor/y" }, run: clash },
    })).rejects.toThrow();
    expect(await getTask(task.id)).toMatchObject({ column: "ready", runId: null, branch: null });
    expect(await q.get(msg.id)).toMatchObject({ state: "queued", attempts: 0, echoedRunId: null });
    expect(((await rpc.call("runs", "countForTask", [task.id])) as number)).toBe(0);

    const run = makeRun(task.id);
    const started = await q.startRunWithMessage({
      messageId: msg.id,
      write: { taskId: task.id, taskPatch: { column: "running", runId: run.id, branch: "agetor/y" }, run },
    });
    expect(started).toEqual({ started: true, prev: "ready", attempts: 1 });
    const stored = (await q.get(msg.id)) as QueuedInput;
    expect(stored).toMatchObject({ state: "sending", attempts: 1, echoedRunId: run.id, deliveredRunId: null });
    expect((await getRun(run.id))?.status).toBe("running");
    expect(await getTask(task.id)).toMatchObject({ column: "running", runId: run.id });
  });

  test("the run host columns and the trust ops work through the worker", async () => {
    const task = await insertTask();
    const run = makeRun(task.id);
    await rpc.call("runs", "insert", [run]);
    expect(await getRun(run.id)).toMatchObject({ hostId: null, awaitingTrust: false });
    expect(await facade.runs.setHostId(run.id, "host-9")).toBe(true);
    expect(await facade.runs.setAwaitingTrust(run.id, true)).toBe(true);
    expect(await getRun(run.id)).toMatchObject({ hostId: "host-9", awaitingTrust: true });
    expect((await facade.runs.listRunningWithHost()).map((r) => r.id)).toContain(run.id);

    const t = facade.trust;
    expect(await t.has("/repos/w")).toBe(false);
    expect(await t.add(["/repos/w", "/repos/v"], "card")).toEqual(["/repos/w", "/repos/v"]);
    expect(await t.has("/repos/w")).toBe(true);
    expect(await t.missing(["/repos/w", "/repos/z"])).toEqual(["/repos/z"]);
    expect((await t.list()).map((r) => r.path).sort()).toEqual(["/repos/v", "/repos/w"]);
    await expect(t.add([""], "card")).rejects.toThrow();
  });
});
