/**
 * One core of the long-chat spike (see README.md; started and killed by long-chat.ts). It hosts one Claude task
 * and a small prototype of the orchestrator's inbox: events saved first, sent as one message while the session is
 * idle, and never twice after a crash. The person's messages go through the ordinary send, at any time.
 *
 * Not product code: the inbox lives in its own SQLite file, which the parent process writes events into.
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { queuedInputs, runs, tasks, trust } from "../../../src/bun/db-async.ts";
import { createTask, reconcileOrphans, releaseBootLimitSettlements, sendInput, startTask } from "../../../src/bun/orchestrator.ts";

const box = new Database(process.env.SPIKE_BOX!);
box.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
const workdir = process.env.SPIKE_WORKDIR!;

await reconcileOrphans();
releaseBootLimitSettlements();

let task = (await tasks.list()).find((t) => t.title === "orchestrator") ?? null;
if (!task) {
  await trust.add([workdir], "spike");
  const created = await createTask({ title: "orchestrator", prompt: "You run this project.", agent: "claude-code", workdir, isolation: "none", model: "opus-5.6", effort: "low", mode: process.env.SPIKE_MODE ?? "ask" });
  if ("error" in created) throw new Error(created.error);
  task = created.task;
  const started = await startTask(task.id);
  if ("error" in started) throw new Error(started.error);
}
const taskId = task.id;

const messages = async () => (await queuedInputs.listByState(["queued", "sending", "delivered", "uncertain"])).filter((r) => r.taskId === taskId);

/**
 * The one rule that decides what became of a batch: `sent` is only said once the agent READ it. The core writes a
 * message's row before anything is sent, so after a crash "no row" means the agent cannot have seen the batch, and
 * a batch whose run failed before it was read goes again. Same answer while running and at boot.
 */
async function settleBatches(boot = false): Promise<void> {
  const open = box.query<{ batch: string }, []>("SELECT DISTINCT batch FROM inbox WHERE state = 'sending'").all();
  if (open.length === 0) return;
  const rows = await messages();
  const working = (await runs.listForTask(taskId)).some((r) => r.status === "running");
  for (const { batch } of open) {
    if (batch === inHand) continue;
    const row = rows.find((r) => r.raw.includes(batch));
    if (row?.state === "delivered") box.query("UPDATE inbox SET state = 'sent' WHERE batch = ?1").run(batch);
    else if (!row && !working) box.query("UPDATE inbox SET state = 'new', batch = NULL WHERE batch = ?1").run(batch);
    else continue;
    if (boot) console.log(`boot: ${batch} ${row ? "was read" : "goes again"}`);
  }
}
let inHand: string | null = null;
await settleBatches(true);
console.log("ready");

const currentRun = async (): Promise<string | null> => (await runs.listForTask(taskId))[0]?.id ?? null;

async function pumpWakes(): Promise<void> {
  const fresh = box.query<{ id: string; text: string }, []>("SELECT id, text FROM inbox WHERE kind = 'wake' AND state = 'new' ORDER BY rowid").all();
  const runId = await currentRun();
  if (fresh.length === 0 || !runId) return settleBatches();
  // One batch at a time: the next one waits until this one was read.
  if (box.query("SELECT 1 FROM inbox WHERE kind = 'wake' AND state = 'sending'").get()) return settleBatches();
  const batch = `batch-${randomUUID()}`;
  inHand = batch;
  const mark = box.query("UPDATE inbox SET state = 'sending', batch = ?1 WHERE id = ?2");
  box.transaction(() => { for (const e of fresh) mark.run(batch, e.id); })();
  const text = `Project events (${batch}):\n${fresh.map((e) => `- ${e.id}: ${e.text}`).join("\n")}`;
  const sent = await sendInput(runId, text, { verbatim: true }).finally(() => { inHand = null; });
  if (!sent.delivered) box.query("UPDATE inbox SET state = 'new', batch = NULL WHERE batch = ?1").run(batch);
  if (!sent.delivered && !sent.busy) console.log("wake refused:", sent.reason);
}

async function pumpPerson(): Promise<void> {
  const next = box.query<{ id: string; text: string }, []>("SELECT id, text FROM inbox WHERE kind = 'person' AND state = 'new' ORDER BY rowid LIMIT 1").get();
  const runId = await currentRun();
  if (!next || !runId) return;
  // The box in the app keeps a message until the core has answered, so the person's own message is retried only
  // when the core never saved it.
  const saved = (await messages()).some((r) => r.raw === next.text);
  const sent = saved ? { delivered: true } : await sendInput(runId, next.text, { typed: true });
  if (sent.delivered) box.query("UPDATE inbox SET state = 'sent' WHERE id = ?1").run(next.id);
}

const loop = async (step: () => Promise<void>): Promise<never> => {
  for (;;) {
    await step().catch((err) => console.log("error:", String(err)));
    await Bun.sleep(25);
  }
};
void loop(pumpWakes);
void loop(pumpPerson);
