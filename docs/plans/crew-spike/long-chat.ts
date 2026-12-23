/**
 * Does one session take project events and the person's messages in turn, over a long chat, with the core killed in
 * between? Runs the real core, agent host and `claude`, with a stand-in for the model. See README.md.
 *
 *   bun docs/plans/crew-spike/long-chat.ts <empty dir> [events] [messages] [kills]
 */
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const dir = path.resolve(process.argv[2]!);
const [events = 300, messages = 100, kills = 8] = process.argv.slice(3).map(Number);
const at = (...p: string[]) => path.join(dir, ...p);
for (const d of ["home", "data", "claude", "project"]) mkdirSync(at(d), { recursive: true });

const box = new Database(at("inbox.sqlite"));
box.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000");
box.exec("CREATE TABLE inbox (id TEXT PRIMARY KEY, kind TEXT, text TEXT, state TEXT DEFAULT 'new', batch TEXT)");
const add = (id: string, kind: string, text: string) => box.query("INSERT INTO inbox (id, kind, text) VALUES (?1, ?2, ?3)").run(id, kind, text);

// Nothing of this shell reaches the agent: not a sign-in, not a session it may itself run in.
const env = {
  PATH: process.env.PATH!, HOME: at("home"), CLAUDE_CONFIG_DIR: at("claude"), AGETOR_DATA_DIR: at("data"),
  AGETOR_HARNESS_AUTO_ENABLE: "0", AGETOR_DB_MODE: "inprocess", ANTHROPIC_BASE_URL: process.env.SPIKE_MODEL_URL ?? "http://127.0.0.1:7805",
  ANTHROPIC_API_KEY: "stand-in-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
  AGETOR_CLAUDE_BIN: process.env.AGETOR_CLAUDE_BIN ?? "claude", SPIKE_BOX: at("inbox.sqlite"), SPIKE_WORKDIR: at("project"),
};
const out = Bun.file(at("core.log")).writer();
async function startCore() {
  const core = Bun.spawn([process.execPath, path.join(import.meta.dir, "long-chat-core.ts")], { env, stdout: "pipe", stderr: "inherit" });
  const reader = core.stdout.getReader();
  const ready = Promise.withResolvers<void>();
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return ready.reject(new Error("the core ended"));
      out.write(value);
      out.flush();
      if (new TextDecoder().decode(value).includes("ready")) ready.resolve();
    }
  })().catch(ready.reject);
  await ready.promise;
  return core;
}

let core = await startCore();
const total = events + messages;
const order = [...Array(events).fill("wake"), ...Array(messages).fill("person")].sort(() => Math.random() - 0.5);
const killAt = new Set(Array.from({ length: kills }, (_, i) => Math.floor(((i + 1) * total) / (kills + 1))));
let w = 0;
let u = 0;
for (let i = 0; i < total; i++) {
  if (order[i] === "wake") add(`W${++w}`, "wake", "a task finished");
  else add(`U${++u}`, "person", `U${u} what is the state of things?`);
  await Bun.sleep(Math.random() * 120);
  if (killAt.has(i)) {
    core.kill("SIGKILL"); // this script's own child
    await core.exited.catch(() => {});
    core = await startCore();
  }
}
const deadline = Date.now() + 180_000;
const left = () => box.query<{ n: number }, []>("SELECT count(*) n FROM inbox WHERE state != 'sent'").get()!.n;
while (left() > 0 && Date.now() < deadline) await Bun.sleep(100);
await Bun.sleep(4000);

// What the agent really read, from claude's own transcript. Messages that wait together arrive as one, a line each.
const projects = at("claude", "projects");
const files = readdirSync(projects).flatMap((d) => readdirSync(path.join(projects, d)).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(projects, d, f)));
const read: { text: string; human: boolean }[] = [];
for (const line of files.flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean))) {
  const e = JSON.parse(line);
  const queued = e.type === "attachment" && e.attachment?.type === "queued_command" ? e.attachment : null;
  const content = queued ? queued.prompt : e.type === "user" && !e.isMeta ? e.message?.content : null;
  const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((p) => p.type === "text").map((p) => p.text).join("\n") : "";
  if (text) read.push({ text, human: (queued?.origin ?? e.origin)?.kind === "human" });
}
const ids = (kind: "W" | "U") => read.flatMap((m) => {
  const own = kind === "W" ? m.text.startsWith("Project events") : /^U\d+ /.test(m.text);
  return own ? [...m.text.matchAll(kind === "W" ? /^- W(\d+):/gm : /^U(\d+) /gm)].map((x) => Number(x[1])) : [];
});
const check = (got: number[], n: number) => ({
  sent: n, read: got.length, missing: Array.from({ length: n }, (_, i) => i + 1).filter((i) => !got.includes(i)).length,
  twice: got.length - new Set(got).size, inOrder: got.every((x, i) => i === 0 || x > got[i - 1]!),
});
console.log(JSON.stringify({
  events: check(ids("W"), events), messages: check(ids("U"), messages), unsent: left(),
  eventMessages: read.filter((m) => m.text.startsWith("Project events")).length,
  sessions: files.length, coreStarts: kills + 1,
  eventsMarkedAsThePersons: read.filter((m) => m.text.startsWith("Project events") && m.human).length,
  messagesNotMarkedAsThePersons: read.filter((m) => /^U\d+ /.test(m.text) && !m.human).length,
  eventsAndMessagesInOne: read.filter((m) => /^Project events/m.test(m.text) && /^U\d+ /m.test(m.text)).length,
}, null, 1));
core.kill("SIGTERM");
process.exit(0);
