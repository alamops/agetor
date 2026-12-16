// POSIX-only test suite (fake drivers, POSIX paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * T61 (docs/plans/agent-host-claude-sdk.md): every message queue is `queued_inputs` rows and one pump per task starts
 * the head row when the task is idle. Over the real orchestrator and the in-process fake drivers: a message typed while
 * a turn runs is a `queued` row in the task's queue payload, the turn it starts keeps the same message id (P20), Stop
 * and archive leave no message behind, a crash leaves each message delivered, uncertain or started again exactly once,
 * and the queue routes (reorder, take back, send again, dismiss) change rows in one place.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

const restoreEnv = snapshotTestEnv([
  "AGETOR_DATA_DIR",
  "AGETOR_API_PORT",
  "AGETOR_CODEX_DRIVER",
  "AGETOR_CODEX_BIN",
  "AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS",
  "AGETOR_GEMINI_DRIVER",
  "AGETOR_GEMINI_BIN",
  "AGETOR_CURSOR_DRIVER",
  "AGETOR_CURSOR_BIN",
]);
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-queue-pump-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "4777";
process.env.AGETOR_CODEX_DRIVER = "fake";
process.env.AGETOR_CODEX_BIN = "/bin/echo";
// A fake codex turn stays in flight this long, so a message sent meanwhile is deterministically queued behind it.
process.env.AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS = "500";
process.env.AGETOR_GEMINI_DRIVER = "fake";
process.env.AGETOR_GEMINI_BIN = "/bin/echo";
process.env.AGETOR_CURSOR_DRIVER = "fake";
process.env.AGETOR_CURSOR_BIN = "/bin/echo";

const BASE = "http://127.0.0.1:4777";

let orch: typeof import("./orchestrator.ts");
let dbm: typeof import("./db.ts");
let qm: typeof import("./queued-inputs.ts");
let server: { stop: () => void } | null = null;
let token = "";
// The messages left waiting here would be read by the boot sweep of a later file in the same process (S60).
let dropNewTasks = () => {};

if (!AGETOR_WINDOWS_SKIP) {
  beforeAll(async () => {
    orch = await import("./orchestrator.ts");
    dbm = await import("./db.ts");
    dropNewTasks = snapshotTestTasks(dbm.db);
    qm = await import("./queued-inputs.ts");
    for (const k of ["codex", "gemini", "cursor"] as const) dbm.harnesses.setEnabled(k, true);
    const { startApiServer, API_TOKEN } = await import("./server.ts");
    server = startApiServer() as unknown as { stop: () => void };
    token = API_TOKEN;
  });
  afterAll(() => {
    server?.stop?.();
    dropNewTasks();
    restoreEnv();
    rmTestDataDir(DATA_DIR);
  });
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 8000, why = "the condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor: ${why} not met within ${timeoutMs}ms`);
}

type Kind = "codex" | "gemini" | "cursor";

async function newTask(kind: Kind, title: string): Promise<string> {
  const created = await orch.createTask({ title, prompt: "turn one", agent: kind, workdir: process.cwd(), isolation: "none", taskType: "task" });
  if ("error" in created) throw new Error(created.error);
  return created.task.id;
}

/** Start a codex task whose first turn stays in flight (`AGETOR_FAKE_CODEX_RESOLVE_DELAY_MS`). */
async function startHeldCodex(title: string): Promise<{ taskId: string; runId: string }> {
  const taskId = await newTask("codex", title);
  const started = await orch.startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  return { taskId, runId: started.runId };
}

const allRows = (taskId: string) => qm.listAllForTask(taskId);
const quiet = async (taskId: string) => (await dbm.runs.listForTask(taskId)).every((r) => r.status !== "running");

async function settled(taskId: string, runCount: number): Promise<void> {
  await waitFor(async () => (await dbm.runs.listForTask(taskId)).length >= runCount && (await quiet(taskId)), 12_000, `${runCount} runs settled`);
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("a message typed while a turn runs is a queued row, and the turn it starts keeps its id", () => {
  test("codex: visible in the queue payload as queued, then the second run's message, delivered once, with one bubble", async () => {
    const { taskId, runId } = await startHeldCodex("pump codex");
    const sent = await orch.sendInput(runId, "typed while running");
    expect(sent).toMatchObject({ delivered: true, runId });

    const views = await orch.queuedInputViews(taskId);
    expect(views.map((v) => [v.state, v.text, v.source])).toEqual([["queued", "typed while running", "turn"]]);
    const id = views[0]!.id;
    // Not a second run yet: the first turn still holds the task.
    expect((await dbm.runs.listForTask(taskId)).length).toBe(1);

    await settled(taskId, 2);
    const rows = (await allRows(taskId)).filter((r) => r.raw === "typed while running");
    // Exactly one row for the text, the same id the queue payload showed (P20), delivered by the second run.
    expect(rows.map((r) => [r.id, r.state])).toEqual([[id, "delivered"]]);
    const second = (await dbm.runs.listForTask(taskId)).find((r) => r.id !== runId)!;
    expect(rows[0]!.deliveredRunId).toBe(second.id);
    expect(await orch.queuedInputViews(taskId)).toEqual([]);
    // The bubble was written once, on the run the message was typed into.
    const bubbles = (await dbm.runs.events(runId)).filter((e) => e.stream === "user" && e.data === "typed while running");
    expect(bubbles).toHaveLength(1);
  }, 20_000);

  for (const kind of ["gemini", "cursor"] as const) {
    test(`${kind}: the follow-up sent behind the turn starts exactly one run from that same row`, async () => {
      const taskId = await newTask(kind, `pump ${kind}`);
      const started = await orch.startTask(taskId);
      if ("error" in started) throw new Error(started.error);
      const sent = await orch.sendInput(started.runId, `queued ${kind}`);
      expect(sent.delivered).toBe(true);
      await settled(taskId, 2);
      const rows = (await allRows(taskId)).filter((r) => r.raw === `queued ${kind}`);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.state).toBe("delivered");
      const runIds = (await dbm.runs.listForTask(taskId)).map((r) => r.id);
      expect(runIds).toHaveLength(2);
      expect(rows[0]!.deliveredRunId).toBe(runIds.find((r) => r !== started.runId) ?? null);
    }, 20_000);
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("S42: a message typed behind a turn is one transcript line, not two", () => {
  for (const kind of ["codex", "gemini", "cursor"] as const) {
    test(`${kind}: the bubble written when it was typed is the only user row of the message, across the first run and the one it starts`, async () => {
      const taskId = await newTask(kind, `echo ${kind}`);
      const started = await orch.startTask(taskId);
      if ("error" in started) throw new Error(started.error);
      const text = `typed behind the ${kind} turn`;
      expect((await orch.sendInput(started.runId, text)).delivered).toBe(true);
      // The row records where its bubble is while it waits (the turn that starts from it reads this).
      const waiting = (await allRows(taskId)).find((r) => r.raw === text)!;
      expect(waiting.state).toBe("queued");
      expect(waiting.echoedRunId).toBe(started.runId);
      await settled(taskId, 2);
      const userRows = (await dbm.runs.eventsForTask(taskId)).filter((e) => e.stream === "user" && e.data === text);
      expect(userRows).toHaveLength(1);
      expect(userRows[0]!.runId).toBe(started.runId);
    }, 20_000);
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("Stop, archive and the queue agree", () => {
  test("a Stop on the running turn leaves the queued message delivered by exactly one new run, never twice", async () => {
    const { taskId, runId } = await startHeldCodex("pump stop");
    expect((await orch.sendInput(runId, "after the stop")).delivered).toBe(true);
    expect((await orch.queuedInputViews(taskId)).map((v) => v.state)).toEqual(["queued"]);
    await orch.cancelRun(runId);
    await settled(taskId, 2);
    const rows = (await allRows(taskId)).filter((r) => r.raw === "after the stop");
    expect(rows.map((r) => r.state)).toEqual(["delivered"]);
    expect((await dbm.runs.listForTask(taskId)).length).toBe(2);
    expect((await dbm.tasks.get(taskId))!.backlog.map((b) => b.text)).toEqual([]);
  }, 20_000);

  test("archiving a task with a waiting message moves it to the tray: no run starts and the queue is empty", async () => {
    const { taskId, runId } = await startHeldCodex("pump archive");
    expect((await orch.sendInput(runId, "tray me")).delivered).toBe(true);
    await dbm.tasks.update(taskId, { column: "done" });
    const archived = await orch.archiveTask(taskId, { stopRun: true, forceWorktree: true });
    expect("error" in archived).toBe(false);
    await waitFor(async () => (await dbm.tasks.get(taskId))!.backlog.some((b) => b.text === "tray me"), 8000, "the message in the tray");
    expect(await orch.queuedInputViews(taskId)).toEqual([]);
    await new Promise((r) => setTimeout(r, 700));
    expect((await dbm.runs.listForTask(taskId)).length).toBe(1);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("archive of an idle task", () => {
  test("a message that may not have been delivered, and one waiting behind it, go to the tray; nothing starts", async () => {
    const taskId = await newTask("gemini", "pump archive idle");
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, 1);
    const unsure = await qm.enqueueMessage({ taskId, harnessId: "gemini", source: "turn", raw: "maybe lost at archive", expanded: "maybe lost at archive" });
    await dbm.queuedInputs.markSending(unsure!.id, started.runId);
    await qm.markUncertain(unsure!.id, "gemini");
    await dbm.tasks.update(taskId, { column: "done" });
    const archived = await orch.archiveTask(taskId, { stopRun: true, forceWorktree: true });
    expect("error" in archived).toBe(false);
    await waitFor(async () => (await dbm.tasks.get(taskId))!.backlog.some((b) => b.text === "maybe lost at archive"), 8000, "the uncertain message in the tray");
    expect(await orch.queuedInputViews(taskId)).toEqual([]);
    await new Promise((r) => setTimeout(r, 300));
    expect((await dbm.runs.listForTask(taskId)).length).toBe(1);
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the queue routes", () => {
  const call = (p: string, init: RequestInit = {}) =>
    fetch(`${BASE}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });

  test("list, reorder, take back and send again, each answering with the queue after the change", async () => {
    const { taskId, runId } = await startHeldCodex("pump routes");
    for (const t of ["one", "two", "three"]) expect((await orch.sendInput(runId, t)).delivered).toBe(true);

    let res = await call(`/tasks/${taskId}/queue`);
    expect(res.status).toBe(200);
    let body = (await res.json()) as { queuedInputs: Array<{ id: string; text: string; state: string }> };
    expect(body.queuedInputs.map((q) => q.text)).toEqual(["one", "two", "three"]);
    const [one, two, three] = body.queuedInputs.map((q) => q.id) as [string, string, string];
    // The single-task payload carries the same queue.
    const task = (await (await call(`/tasks/${taskId}`)).json()) as { queuedInputs?: Array<{ text: string }> };
    expect(task.queuedInputs?.map((q) => q.text)).toEqual(["one", "two", "three"]);

    res = await call(`/tasks/${taskId}/queue`, { method: "PUT", body: JSON.stringify({ order: [three, one, two] }) });
    expect(res.status).toBe(200);
    body = (await res.json()) as typeof body;
    expect(body.queuedInputs.map((q) => q.text)).toEqual(["three", "one", "two"]);

    // A bad body and an id that does not wait are refused.
    expect((await call(`/tasks/${taskId}/queue`, { method: "PUT", body: JSON.stringify({ order: "x" }) })).status).toBe(400);
    expect((await call(`/tasks/${taskId}/queue`, { method: "PUT", body: JSON.stringify({ order: [randomId()] }) })).status).toBe(409);

    res = await call(`/tasks/${taskId}/queue/${one}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    body = (await res.json()) as typeof body;
    expect(body.queuedInputs.map((q) => q.text)).toEqual(["three", "two"]);
    // A status line on the run says what was taken back.
    expect((await dbm.runs.events(runId)).some((e) => e.stream === "status" && e.data.startsWith("message removed from the queue: one"))).toBe(true);
    // Taking back again, another task's id and an unknown task are refused.
    expect((await call(`/tasks/${taskId}/queue/${one}`, { method: "DELETE" })).status).toBe(404);
    expect((await call(`/tasks/${randomId()}/queue`)).status).toBe(404);
    // A waiting message cannot be "sent again" (only an uncertain one).
    expect((await call(`/tasks/${taskId}/queue/${two}/send-again`, { method: "POST" })).status).toBe(409);

    // The two that stayed are sent, in the new order, one turn each.
    await settled(taskId, 3);
    const texts = (await dbm.runs.listForTask(taskId)).length;
    expect(texts).toBe(3);
    const delivered = (await allRows(taskId)).filter((r) => r.state === "delivered").map((r) => r.raw).sort();
    // "turn one" is the launch message of the held first turn; the two that stayed follow it.
    expect(delivered).toEqual(["three", "turn one", "two"]);
  }, 30_000);

  test("an uncertain message is sent again from its place, or dismissed; neither restarts it by itself", async () => {
    const taskId = await newTask("gemini", "pump uncertain");
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, 1);
    const unsure = await qm.enqueueMessage({ taskId, harnessId: "gemini", source: "turn", raw: "maybe lost", expanded: "maybe lost" });
    const dropped = await qm.enqueueMessage({ taskId, harnessId: "gemini", source: "turn", raw: "dismiss me", expanded: "dismiss me" });
    for (const m of [unsure!, dropped!]) {
      await dbm.queuedInputs.markSending(m.id, started.runId);
      await qm.markUncertain(m.id, "gemini");
    }
    expect((await orch.queuedInputViews(taskId)).map((v) => v.state)).toEqual(["uncertain", "uncertain"]);
    // Nothing sends an uncertain message by itself.
    await new Promise((r) => setTimeout(r, 300));
    expect((await dbm.runs.listForTask(taskId)).length).toBe(1);

    let res = await call(`/tasks/${taskId}/queue/${dropped!.id}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect((await orch.queuedInputViews(taskId)).map((v) => v.text)).toEqual(["maybe lost"]);
    expect((await dbm.runs.events(started.runId)).some((e) => e.data.startsWith("message dismissed: dismiss me"))).toBe(true);

    res = await call(`/tasks/${taskId}/queue/${unsure!.id}/send-again`, { method: "POST" });
    expect(res.status).toBe(200);
    await settled(taskId, 2);
    const row = (await allRows(taskId)).find((r) => r.id === unsure!.id)!;
    expect(row.state).toBe("delivered");
    expect((await dbm.runs.listForTask(taskId)).length).toBe(2);
  }, 30_000);

  test("wrong owner: another task's message is not reachable through this task's routes; it stays where it was", async () => {
    // Two settled tasks. B holds a message that may not have been delivered: nothing sends it by itself, so any change to it
    // below could only come from a route.
    const a = await newTask("gemini", "pump owner a");
    const b = await newTask("gemini", "pump owner b");
    const startedA = await orch.startTask(a);
    const startedB = await orch.startTask(b);
    if ("error" in startedA) throw new Error(startedA.error);
    if ("error" in startedB) throw new Error(startedB.error);
    await settled(a, 1);
    await settled(b, 1);
    const theirs = await qm.enqueueMessage({ taskId: b, harnessId: "gemini", source: "turn", raw: "b's message", expanded: "b's message" });
    await dbm.queuedInputs.markSending(theirs!.id, startedB.runId);
    await qm.markUncertain(theirs!.id, "gemini");
    const before = (await allRows(b)).map((r) => [r.id, r.state]);
    expect(before).toContainEqual([theirs!.id, "uncertain"]);

    // Through task A's routes: dismissed, sent again or reordered, B's message is "not found" (or not A's to reorder).
    expect((await call(`/tasks/${a}/queue/${theirs!.id}`, { method: "DELETE" })).status).toBe(404);
    expect((await call(`/tasks/${a}/queue/${theirs!.id}/send-again`, { method: "POST" })).status).toBe(404);
    expect((await call(`/tasks/${a}/queue`, { method: "PUT", body: JSON.stringify({ order: [theirs!.id] }) })).status).toBe(409);

    // Nothing changed for B, and nothing was written on A's run.
    expect((await allRows(b)).map((r) => [r.id, r.state])).toEqual(before);
    expect((await dbm.runs.listForTask(b)).length).toBe(1);
    expect((await dbm.runs.events(startedA.runId)).filter((e) => e.stream === "status" && e.data.includes("b's message"))).toEqual([]);
    // Its owner's route reaches it (the id is real): dismissed through B, with B's status line.
    expect((await call(`/tasks/${b}/queue/${theirs!.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await orch.queuedInputViews(b)).map((v) => v.id)).not.toContain(theirs!.id);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("S24: Send again on an uncertain first prompt", () => {
  test("starts the task with that same message instead of waiting for a turn the pump never starts", async () => {
    const taskId = await newTask("gemini", "pump uncertain launch");
    const first = await orch.startTask(taskId);
    if ("error" in first) throw new Error(first.error);
    await settled(taskId, 1);
    const task = (await dbm.tasks.get(taskId))!;
    // A first prompt a one-shot host may have read: `launch` source, marked uncertain.
    const unsure = await qm.enqueueMessage({ taskId, harnessId: "gemini", source: "launch", raw: task.prompt, expanded: task.prompt });
    await dbm.queuedInputs.markSending(unsure!.id, first.runId);
    await qm.markUncertain(unsure!.id, "gemini");
    expect(await orch.sendQueuedInputAgain(taskId, unsure!.id)).toMatchObject({ ok: true });
    await settled(taskId, 2);
    const row = (await allRows(taskId)).find((r) => r.id === unsure!.id)!;
    expect(row.state).toBe("delivered");
    expect((await dbm.runs.listForTask(taskId)).length).toBe(2);
    expect((await orch.queuedInputViews(taskId)).filter((v) => v.state === "queued")).toEqual([]);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("after a crash, each message is delivered, uncertain or started again exactly once", () => {
  test("boot: an unread sending message of a dead host becomes uncertain with a visible line and is never sent again; a queued one is started with its own id", async () => {
    // A finished codex run stands for the run the crashed core had started.
    const taskId = await newTask("codex", "pump boot");
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, 1);

    const lost = await qm.enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "was handed to the dead host", expanded: "was handed to the dead host" });
    await dbm.queuedInputs.markSending(lost!.id, started.runId);
    const waiting = await qm.enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "nothing drained me", expanded: "nothing drained me" });

    await orch.reconcileOrphans();

    // The sent one: uncertain, a line on its run, and no run was started for it.
    const lostRow = (await dbm.queuedInputs.get(lost!.id))!;
    expect(lostRow.state).toBe("uncertain");
    expect((await dbm.runs.events(started.runId)).some((e) => e.stream === "status" && e.data.includes("may not have been delivered"))).toBe(true);
    // The waiting one: pumped by the boot, as a run of its own with the same message id, once.
    await settled(taskId, 2);
    const waitingRow = (await dbm.queuedInputs.get(waiting!.id))!;
    expect(waitingRow.state).toBe("delivered");
    const runs = await dbm.runs.listForTask(taskId);
    expect(runs).toHaveLength(2);
    expect(waitingRow.deliveredRunId).toBe(runs.find((r) => r.id !== started.runId)!.id);
    // A second boot sweep changes nothing: the uncertain one stays for the user, the delivered one stays delivered.
    await orch.reconcileOrphans();
    await new Promise((r) => setTimeout(r, 300));
    expect((await dbm.queuedInputs.get(lost!.id))!.state).toBe("uncertain");
    expect((await dbm.runs.listForTask(taskId)).length).toBe(2);
  }, 30_000);

  test("boot: a message held in a swap window when the core died is released into the queue and sent; an archived task's waiting message goes to its tray", async () => {
    const taskId = await newTask("gemini", "pump boot hold");
    const started = await orch.startTask(taskId);
    if ("error" in started) throw new Error(started.error);
    await settled(taskId, 1);
    const held = await qm.enqueueMessage({ taskId, harnessId: "gemini", source: "swap-hold", raw: "held in a window", expanded: "held in a window" });

    const archivedId = await newTask("gemini", "pump boot archived");
    const archivedStart = await orch.startTask(archivedId);
    if ("error" in archivedStart) throw new Error(archivedStart.error);
    await settled(archivedId, 1);
    await qm.enqueueMessage({ taskId: archivedId, harnessId: "gemini", source: "turn", raw: "for the tray", expanded: "for the tray" });
    await dbm.tasks.update(archivedId, { archivedAt: Date.now() });

    await orch.reconcileOrphans();
    await settled(taskId, 2);
    expect((await dbm.queuedInputs.get(held!.id))!.state).toBe("delivered");
    expect((await dbm.tasks.get(archivedId))!.backlog.map((b) => b.text)).toEqual(["for the tray"]);
    expect(await orch.queuedInputViews(archivedId)).toEqual([]);
    expect((await dbm.runs.listForTask(archivedId)).length).toBe(1);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a first-prompt message left queued by a launch that never happened", () => {
  test("boot removes one whose prompt is not the task's any more (or whose task is archived) and keeps the one the next start will send; none reaches the tray", async () => {
    const edited = await newTask("gemini", "pump stale launch edited"); // prompt: "turn one"
    const staleRow = await qm.enqueueMessage({ taskId: edited, harnessId: "gemini", source: "launch", raw: "the prompt before it was edited", expanded: "the prompt before it was edited" });
    const same = await newTask("gemini", "pump stale launch same");
    const sameRow = await qm.enqueueMessage({ taskId: same, harnessId: "gemini", source: "launch", raw: "turn one", expanded: "turn one" });
    const archived = await newTask("gemini", "pump stale launch archived");
    const archivedRow = await qm.enqueueMessage({ taskId: archived, harnessId: "gemini", source: "launch", raw: "turn one", expanded: "turn one" });
    await dbm.tasks.update(archived, { archivedAt: Date.now() });

    await orch.reconcileOrphans();

    expect(await dbm.queuedInputs.get(staleRow!.id)).toBeNull();
    expect(await dbm.queuedInputs.get(archivedRow!.id)).toBeNull();
    expect((await dbm.queuedInputs.get(sameRow!.id))?.state).toBe("queued"); // the next start sends it, with the same id
    for (const id of [edited, same, archived]) expect((await dbm.tasks.get(id))!.backlog).toEqual([]);
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("the direct moves of the orchestrator take the task's queue turn", () => {
  /** Let the database answer a dozen reads: a move that does not wait for the lock has run by then. */
  async function settleTicks(): Promise<void> {
    for (let i = 0; i < 12; i++) await dbm.queuedInputs.list("no-such-task");
  }

  test("handing back a message whose launch failed waits for the lock holder, then moves it to the tray once", async () => {
    const taskId = await newTask("codex", "pump unlaunched");
    const msg = await qm.enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "never launched", expanded: "never launched" });
    await dbm.queuedInputs.markSending(msg!.id, "run-that-failed");
    // Another owner (a pump mid-claim) holds the task's turn; the call comes from outside its async context.
    let release!: () => void;
    const holder = qm.withTaskQueue(taskId, () => new Promise<void>((resolve) => { release = resolve; }));
    await settleTicks();
    const settle = orch.__testing.settleUnlaunchedOneshotMessage(taskId, msg!.id);
    await settleTicks();
    // The move must not have run under the holder.
    expect((await dbm.queuedInputs.get(msg!.id))!.state).toBe("sending");
    expect((await dbm.tasks.get(taskId))!.backlog).toEqual([]);
    release();
    await holder;
    await settle;
    expect(await dbm.queuedInputs.get(msg!.id)).toBeNull();
    expect((await dbm.tasks.get(taskId))!.backlog.map((b) => b.text)).toEqual(["never launched"]);
  });

  test("stashing the unread mid-turn messages of a run waits for the lock holder too", async () => {
    const taskId = await newTask("codex", "pump unread");
    const run = (await dbm.runs.listForTask(taskId))[0] ?? null;
    const runId = run?.id ?? `unread-run-${randomId()}`;
    if (!run) {
      await dbm.runs.insert({
        id: runId, taskId, agent: "codex", status: "succeeded", startedAt: Date.now(), endedAt: Date.now(), exitCode: 0, tmuxSession: null,
        claudeSessionId: null, codexSessionId: null, cursorSessionId: null, geminiSessionId: null, fxSessionId: null,
      } as never);
    }
    const starter = await qm.enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "the run's own message", expanded: "the run's own message" });
    await dbm.queuedInputs.markSending(starter!.id, runId);
    const unread = await qm.enqueueMessage({ taskId, harnessId: "codex", source: "turn", raw: "folded in, unread", expanded: "folded in, unread" });
    await dbm.queuedInputs.markSending(unread!.id, runId);
    let release!: () => void;
    const holder = qm.withTaskQueue(taskId, () => new Promise<void>((resolve) => { release = resolve; }));
    await settleTicks();
    const stash = orch.__testing.stashUndeliveredMidTurnFollowUps(taskId, runId);
    await settleTicks();
    expect((await dbm.queuedInputs.get(unread!.id))!.state).toBe("sending");
    release();
    await holder;
    await stash;
    expect(await dbm.queuedInputs.get(unread!.id)).toBeNull();
    expect((await dbm.tasks.get(taskId))!.backlog.map((b) => b.text)).toEqual(["folded in, unread"]);
  });
});

function randomId(): string {
  return crypto.randomUUID();
}
