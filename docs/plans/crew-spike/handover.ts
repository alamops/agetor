/**
 * Can one chat move between harnesses and carry on? One task talks to the real command-line apps in turn, through
 * Agetor's own drivers and agent hosts. At each move the next agent gets the saved conversation word for word, as
 * Agetor stored it. A stand-in for the model answers with what it was shown, so nothing is taken on trust.
 *
 *   bun docs/plans/crew-spike/handover.ts <empty dir> [messages before the first move] [bytes per message]
 *
 * Needs the env that README.md lists. Not product code.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runs, tasks, trust } from "../../../src/bun/db-async.ts";
import { createTask, reconcileTaskSession, sendInput, startTask } from "../../../src/bun/orchestrator.ts";
import { promptByteOverage } from "../../../src/shared/prompt-limits.ts";
import type { AgentKind } from "../../../src/shared/types.ts";

const dir = path.resolve(process.argv[2]!);
const [before = 40, size = 1500] = process.argv.slice(3).map(Number);
const project = path.join(dir, "project");
mkdirSync(project, { recursive: true });
Bun.spawnSync(["git", "init", "-q", project]);

// A harness that already took part still has its own session, so it only needs what was said since it left. "all" sends everything anyway, which is how the doubled history was found.
const RETURN = process.env.SPIKE_RETURN ?? "since";

const HOPS: { agent: AgentKind; model: string; effort?: string }[] = [
  { agent: "codex", model: "gpt-5.5", effort: "low" }, { agent: "copilot", model: "fake" }, { agent: "gemini", model: "gemini-3.1-pro-preview" },
  { agent: "opencode", model: "standin/fake" }, { agent: "claude-code", model: "opus-5.6", effort: "low" },
];

let n = 0;
const message = (bytes = size): string => `C-${++n} ${"Please keep this in mind for later. ".repeat(Math.ceil(bytes / 36)).slice(0, bytes)}`;

await trust.add([project], "spike");
const created = await createTask({ title: "orchestrator", prompt: message(), agent: "claude-code", workdir: project, isolation: "none", model: "opus-5.6", effort: "low", mode: "ask" });
if ("error" in created) throw new Error(created.error);
const id = created.task.id;

async function settled(): Promise<string> {
  const end = Date.now() + 40_000;
  for (;;) {
    const all = await runs.listForTask(id);
    if (all.length > 0 && all.every((r) => r.status !== "running")) return all[0]!.id;
    if (Date.now() > end) throw new Error("the turn did not end");
    await Bun.sleep(40);
  }
}
type Line = { who: "user" | "assistant"; text: string };
/** The saved conversation, or only what was said after `since` last answered. */
async function chat(since?: AgentKind): Promise<Line[]> {
  const out: Line[] = [];
  const all = (await runs.listForTask(id)).reverse();
  for (const run of all.slice(since ? all.findLastIndex((r) => r.agent === since) + 1 : 0)) {
    for (const e of await runs.events(run.id)) if (e.stream === "user" || e.stream === "assistant") out.push({ who: e.stream, text: e.data });
  }
  return out;
}
async function say(text: string): Promise<Line | undefined> {
  const sent = await sendInput(await settled(), text, { verbatim: true });
  if (!sent.delivered) throw new Error(`not sent: ${sent.reason}`);
  await settled();
  return (await chat()).findLast((l) => l.who === "assistant");
}

const started = await startTask(id);
if ("error" in started) throw new Error(started.error);
await settled();
while (n < before) await say(message());
console.log(`claude-code: ${n} messages; ${(await chat()).findLast((l) => l.who === "assistant")?.text}`);

for (const hop of HOPS) {
  const had = (await runs.listForTask(id)).some((r) => r.agent === hop.agent);
  const saved = had && RETURN === "since" ? await chat(hop.agent) : await chat();
  // Earlier handovers are Agetor's own text, not something anybody said.
  const lines = saved.map((l) => (l.who === "user" ? l.text.split("\n=== New message ===\n").at(-1)! : l.text).trim());
  const transcript = saved.map((l, i) => `[${l.who}]\n${lines[i]}`).join("\n\n");
  const next = message(100);
  let text = `${had && RETURN === "since" ? "You were away from this conversation. What was said since" : "This conversation started with another agent. Go on with it. All of it so far"}:\n\n${transcript}\n\n=== New message ===\n${next}`;
  let how = "in the message";
  if (promptByteOverage(hop.agent, text)) {
    const file = path.join(project, `conversation-${hop.agent}.md`);
    writeFileSync(file, transcript);
    text = `This conversation started with another agent. Go on with it. First READ ${file}\nIt holds all of it so far.\n\n=== New message ===\n${next}`;
    how = "in a file";
  }
  const was = (await tasks.get(id))!;
  await tasks.update(id, { agent: hop.agent, model: hop.model, effort: hop.effort ?? null, mode: "ask" });
  await reconcileTaskSession(id, was, (await tasks.get(id))!, { picksReset: true });
  try {
    const first = await say(text);
    const second = await say(message(100));
    console.log(`${hop.agent}: ${Buffer.byteLength(transcript)} bytes ${how}\n   first:  ${first?.text}\n   second: ${second?.text}`);
  } catch (err) {
    console.log(`${hop.agent}: FAILED ${String(err)}`);
  }
  const last = (await runs.listForTask(id))[0]!;
  if (last.status !== "succeeded") {
    console.log(`   run ${last.status}:`, (await runs.events(last.id)).filter((e) => e.stream !== "user").map((e) => e.data.slice(0, 300)).join(" | ").slice(0, 1500));
  }
}
process.exit(0);
