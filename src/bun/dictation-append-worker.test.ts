/**
 * `drafts.append` on a REAL database worker thread (docs/plans/agetor-whisper.md T3 / §7.4, TT2).
 *
 * Dictated text that finishes after the user left the task is appended to the task's draft in one transaction, so it
 * can race the composer's whole-draft `PUT /tasks/:id/draft` (`drafts.set`) without losing text or tearing the draft.
 * Like `db-rpc-worker.test.ts`, the worker opens its own temp database file, never the db.ts singleton. Three kinds of
 * proof:
 *
 *   • the op's contract: no draft, a draft, references, blank text, a missing task, an archived task, the 256 KB cap;
 *   • linearizability against a model: a burst of appends and whole-draft writes issued without awaiting is applied in
 *     call order, and every answer is the model's state after its own step;
 *   • atomicity across connections: two workers on one database file appending at once lose nothing (a read-then-write
 *     outside `BEGIN IMMEDIATE` would).
 *
 * AGETOR_DB_MODE is forced to `worker` while the tests run and restored afterwards.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "../shared/types.ts";
import { DRAFT_TEXT_MAX_LENGTH, type DraftAppendRefused } from "./db-core/ops/backlog-ops.ts";
import { makeTask } from "./db-rpc-test-util.ts";
import { createCoreWorker } from "./worker-entry.ts";

// Set before db-path.ts (imported by db-rpc.ts) reads it. db-path freezes this directory for the whole `bun test`
// process, so a later file's db.ts opens its sqlite file here: this file must never delete it.
const dataDir = process.env.AGETOR_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "agetor-dictation-append-data-"));
process.env.AGETOR_DATA_DIR = dataDir;

const savedEnv = {
  AGETOR_DB_MODE: process.env.AGETOR_DB_MODE,
  AGETOR_CORE_WORKER_ENTRY: process.env.AGETOR_CORE_WORKER_ENTRY,
};
process.env.AGETOR_DB_MODE = "worker";
process.env.AGETOR_CORE_WORKER_ENTRY = path.join(import.meta.dir, "core-worker.ts");

type RpcModule = typeof import("./db-rpc.ts");
type Rpc = ReturnType<RpcModule["createDbRpc"]>;
let rpcm: RpcModule;
const tmpDirs: string[] = [];
const clients: Rpc[] = [];

function newClient(dbPath: string): Rpc {
  const rpc = rpcm.createDbRpc({ mode: "worker", dbPath, workerFactory: (p) => createCoreWorker("db", { dbPath: p }) });
  clients.push(rpc);
  return rpc;
}

function freshDbPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-dictation-append-"));
  tmpDirs.push(dir);
  return path.join(dir, "agetor.sqlite");
}

const append = (rpc: Rpc, id: string, text: string) => rpc.op("drafts.append", [id, text]) as Promise<Task | DraftAppendRefused | null>;
const setDraft = (rpc: Rpc, id: string, draft: Task["draft"]) =>
  rpc.call("drafts", "set", [id, draft]) as Promise<Task | null>;
const getTask = async (rpc: Rpc, id: string) => (await rpc.call("tasks", "get", [id])) as Task | null;
const draftText = async (rpc: Rpc, id: string) => (await getTask(rpc, id))?.draft?.text ?? null;

async function newTask(rpc: Rpc): Promise<string> {
  const t = makeTask();
  await rpc.call("tasks", "insert", [t]);
  return t.id;
}

beforeAll(async () => {
  rpcm = await import("./db-rpc.ts");
});

afterAll(async () => {
  for (const c of clients) await c.closeDb({ timeoutMs: 1000 }).catch(() => {});
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("the op's contract", () => {
  test("no draft -> the text; a draft -> a blank line then the text, references kept; the result is the updated Task", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    const first = (await append(rpc, id, "first dictation")) as Task;
    expect(first.id).toBe(id);
    expect(first.draft).toEqual({ text: "first dictation", references: [] });
    expect(await draftText(rpc, id)).toBe("first dictation");

    await setDraft(rpc, id, { text: "typed by hand", references: [{ path: "/tmp/ref.txt", isDirectory: false }] });
    const second = (await append(rpc, id, "then spoken")) as Task;
    expect(second.draft).toEqual({ text: "typed by hand\n\nthen spoken", references: [{ path: "/tmp/ref.txt", isDirectory: false }] });
    expect((await getTask(rpc, id))!.draft).toEqual(second.draft);
  });

  test("a draft that only holds references (blank text) takes the text without a blank line, and keeps them", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    await setDraft(rpc, id, { text: "   ", references: [{ path: "/tmp/only-ref.txt", isDirectory: false }] });
    const out = (await append(rpc, id, "spoken")) as Task;
    expect(out.draft).toEqual({ text: "spoken", references: [{ path: "/tmp/only-ref.txt", isDirectory: false }] });
  });

  test("a draft of replies alone takes the text and keeps them", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    const replies = [{ id: "r1", quote: "the index is missing", text: "make it stop" }];
    await rpc.call("drafts", "set", [id, { text: "", references: [], replies }]);
    expect(((await append(rpc, id, "spoken")) as Task).draft).toEqual({ text: "spoken", references: [], replies });
  });

  test("blank text changes nothing and returns the task as it is", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    const none = (await append(rpc, id, "  \n\t ")) as Task;
    expect(none.draft).toBeNull();
    await append(rpc, id, "kept");
    const same = (await append(rpc, id, "   ")) as Task;
    expect(same.draft?.text).toBe("kept");
    expect((await getTask(rpc, id))!.updatedAt).toBe(same.updatedAt);
  });

  test("the text is appended as given: inner line breaks and spaces survive, nothing is trimmed", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    await append(rpc, id, " one\ntwo ");
    const out = (await append(rpc, id, "three  four\n")) as Task;
    expect(out.draft!.text).toBe(" one\ntwo \n\nthree  four\n");
  });

  test("an unknown task is null and writes nothing", async () => {
    const rpc = newClient(freshDbPath());
    expect(await append(rpc, "no-such-task", "text")).toBeNull();
    expect(await rpc.call("tasks", "get", ["no-such-task"])).toBeNull();
  });

  test("an archived task takes an append, like PUT /tasks/:id/draft", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    await rpc.call("tasks", "update", [id, { archivedAt: Date.now() }]);
    expect(((await getTask(rpc, id))!).archivedAt).not.toBeNull();
    const out = (await append(rpc, id, "late dictation")) as Task;
    expect(out.draft?.text).toBe("late dictation");
  });

  test("the cap: a joined draft of exactly 256 KB is accepted, one character more is refused, and a refusal leaves the draft untouched", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    const head = "a".repeat(DRAFT_TEXT_MAX_LENGTH - 3);
    await setDraft(rpc, id, { text: head, references: [] });
    // head + "\n\n" + "b" is exactly the cap.
    const fits = (await append(rpc, id, "b")) as Task;
    expect(fits.draft!.text.length).toBe(DRAFT_TEXT_MAX_LENGTH);

    const id2 = await newTask(rpc);
    await setDraft(rpc, id2, { text: head, references: [{ path: "/tmp/r", isDirectory: false }] });
    const refused = await append(rpc, id2, "bb");
    expect(refused).toEqual({ ok: false, reason: "too-large" });
    const after = (await getTask(rpc, id2))!;
    expect(after.draft!.text).toBe(head);
    expect(after.draft!.references).toHaveLength(1);
    // The refusal is not a write: the revision and the timestamp did not move.
    const before = (await getTask(rpc, id2))!;
    await append(rpc, id2, "cc");
    expect((await getTask(rpc, id2))!.updatedAt).toBe(before.updatedAt);
  });

  test("the replies of the draft count toward the cap", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    const reply = { id: "r1", quote: "q", text: "a" };
    const rest = DRAFT_TEXT_MAX_LENGTH - "r1qa".length;
    await setDraft(rpc, id, { text: "", references: [], replies: [reply] });
    expect(await append(rpc, id, "x".repeat(rest + 1))).toEqual({ ok: false, reason: "too-large" });
    expect((await getTask(rpc, id))!.draft).toEqual({ text: "", references: [], replies: [reply] });
    expect(((await append(rpc, id, "x".repeat(rest))) as Task).draft!.replies).toEqual([reply]);
  });

  test("a single text over the cap is refused even on an empty draft", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    expect(await append(rpc, id, "x".repeat(DRAFT_TEXT_MAX_LENGTH + 1))).toEqual({ ok: false, reason: "too-large" });
    expect(await draftText(rpc, id)).toBeNull();
    const exact = (await append(rpc, id, "x".repeat(DRAFT_TEXT_MAX_LENGTH))) as Task;
    expect(exact.draft!.text.length).toBe(DRAFT_TEXT_MAX_LENGTH);
  });

  test("an append moves the task's revision and updatedAt, so the board's delta poll sees it", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    await rpc.dbReady();
    const seen: number[] = [];
    const stop = rpc.onRevChanged((rev) => seen.push(rev));
    const before = rpc.currentRev();
    const t0 = (await getTask(rpc, id))!.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    const out = (await append(rpc, id, "board sees me")) as Task;
    stop();
    expect(out.updatedAt).toBeGreaterThanOrEqual(t0);
    expect(rpc.currentRev()).toBeGreaterThan(before);
    expect(seen.length).toBeGreaterThan(0);
    // And the delta feed lists the task as changed.
    type Delta = { tasks: Array<{ id: string; draft: { text: string } | null }> };
    const snap = (await rpc.op("tasks.changedSince", [null, "exclude", []])) as { epoch: string; rev: number };
    await append(rpc, id, "second");
    const delta = (await rpc.op("tasks.changedSince", [{ epoch: snap.epoch, rev: snap.rev }, "exclude", []])) as Delta;
    expect(delta.tasks.find((t) => t.id === id)?.draft?.text).toBe("board sees me\n\nsecond");
  });
});

describe("racing the composer's whole-draft write on one worker", () => {
  /** What the draft holds after each step, in call order: the model `drafts.set` and `drafts.append` implement. */
  type Step = { kind: "append"; text: string } | { kind: "put"; text: string };
  function model(initial: string | null, steps: Step[]): Array<string | null> {
    let cur = initial;
    const states: Array<string | null> = [];
    for (const s of steps) {
      if (s.kind === "put") cur = s.text.trim() ? s.text : null;
      else if (s.text.trim()) cur = cur && cur.trim() ? `${cur}\n\n${s.text}` : s.text;
      states.push(cur);
    }
    return states;
  }

  test("an append and a PUT issued back to back are applied in call order, whichever way round", async () => {
    const rpc = newClient(freshDbPath());
    const a = await newTask(rpc);
    // append first, PUT second: the PUT replaces the whole draft.
    const p1 = append(rpc, a, "dictated");
    const p2 = setDraft(rpc, a, { text: "composer text", references: [] });
    await Promise.all([p1, p2]);
    expect(await draftText(rpc, a)).toBe("composer text");

    const b = await newTask(rpc);
    // PUT first, append second: the dictation lands after the composer's text, nothing is lost.
    const q1 = setDraft(rpc, b, { text: "composer text", references: [] });
    const q2 = append(rpc, b, "dictated");
    await Promise.all([q1, q2]);
    expect(await draftText(rpc, b)).toBe("composer text\n\ndictated");
  });

  test("a hundred random steps issued without awaiting match the model after every step", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    // A small deterministic generator, so a failure is reproducible.
    let seed = 20261207;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const steps: Step[] = Array.from({ length: 100 }, (_, i) => {
      const r = rand();
      if (r < 0.25) return { kind: "put", text: `put ${i}` };
      if (r < 0.3) return { kind: "put", text: "" };
      if (r < 0.35) return { kind: "append", text: "  " };
      return { kind: "append", text: `spoken ${i}` };
    });
    const expected = model(null, steps);
    const answers = steps.map((s) =>
      s.kind === "put" ? setDraft(rpc, id, s.text.trim() ? { text: s.text, references: [] } : null) : append(rpc, id, s.text),
    );
    const results = (await Promise.all(answers)) as Array<Task | DraftAppendRefused | null>;
    results.forEach((r, i) => {
      expect(r, `step ${i}`).not.toBeNull();
      expect((r as Task).draft?.text ?? null, `step ${i} ${steps[i]!.kind}`).toBe(expected[i]!);
    });
    expect(await draftText(rpc, id)).toBe(expected.at(-1)!);
  });

  test("forty concurrent appends: every text is in the draft exactly once, separated by blank lines, none lost", async () => {
    const rpc = newClient(freshDbPath());
    const id = await newTask(rpc);
    await setDraft(rpc, id, { text: "typed first", references: [] });
    const texts = Array.from({ length: 40 }, (_, i) => `dictation-${String(i).padStart(2, "0")}`);
    await Promise.all(texts.map((t) => append(rpc, id, t)));
    const parts = (await draftText(rpc, id))!.split("\n\n");
    expect(parts[0]).toBe("typed first");
    expect(parts.slice(1).sort()).toEqual([...texts].sort());
    // On one connection the order is the call order.
    expect(parts.slice(1)).toEqual(texts);
  });
});

describe("two workers on one database file", () => {
  test("appends from both at once lose nothing: every text is present exactly once", async () => {
    const dbPath = freshDbPath();
    const one = newClient(dbPath);
    const two = newClient(dbPath);
    await one.dbReady();
    await two.dbReady();
    const id = await newTask(one);
    const fromOne = Array.from({ length: 30 }, (_, i) => `one-${String(i).padStart(2, "0")}`);
    const fromTwo = Array.from({ length: 30 }, (_, i) => `two-${String(i).padStart(2, "0")}`);
    // Interleaved issue order, so the two workers genuinely contend.
    const calls: Array<Promise<unknown>> = [];
    for (let i = 0; i < 30; i++) {
      calls.push(append(one, id, fromOne[i]!));
      calls.push(append(two, id, fromTwo[i]!));
    }
    const results = (await Promise.all(calls)) as Array<Task | DraftAppendRefused | null>;
    expect(results.every((r) => r !== null && !("ok" in r))).toBe(true);
    const parts = (await draftText(one, id))!.split("\n\n");
    expect(parts).toHaveLength(60);
    expect([...parts].sort()).toEqual([...fromOne, ...fromTwo].sort());
    // Per connection the order is kept: a worker's own appends land in the order it made them.
    expect(parts.filter((p) => p.startsWith("one-"))).toEqual(fromOne);
    expect(parts.filter((p) => p.startsWith("two-"))).toEqual(fromTwo);
    // The other connection sees the same draft.
    expect(await draftText(two, id)).toBe(parts.join("\n\n"));
  }, 30_000);

  test("appends racing whole-draft writes from another worker never tear the draft: it is always one writer's text plus whole appends", async () => {
    const dbPath = freshDbPath();
    const dictation = newClient(dbPath);
    const composer = newClient(dbPath);
    await dictation.dbReady();
    await composer.dbReady();
    const id = await newTask(dictation);
    const calls: Array<Promise<unknown>> = [];
    const puts = Array.from({ length: 10 }, (_, i) => `composer-${i}`);
    const spoken = Array.from({ length: 30 }, (_, i) => `spoken-${String(i).padStart(2, "0")}`);
    for (let i = 0; i < 30; i++) {
      calls.push(append(dictation, id, spoken[i]!));
      if (i % 3 === 0) calls.push(setDraft(composer, id, { text: puts[i / 3]!, references: [] }));
    }
    await Promise.all(calls);
    const parts = (await draftText(dictation, id))!.split("\n\n");
    // The head is one of the composer's texts (or, if no PUT came after the first append, the first spoken text); every other part is a
    // whole spoken text, once.
    const head = parts[0]!;
    expect(puts.includes(head) || spoken.includes(head)).toBe(true);
    const tail = parts.slice(1);
    expect(new Set(tail).size).toBe(tail.length);
    for (const part of tail) expect(spoken).toContain(part);
  }, 30_000);

  test("concurrent appends near the cap: the draft never passes 256 KB, a refusal changes nothing, and what was accepted is all there", async () => {
    const dbPath = freshDbPath();
    const one = newClient(dbPath);
    const two = newClient(dbPath);
    await one.dbReady();
    await two.dbReady();
    const id = await newTask(one);
    const chunk = "x".repeat(60 * 1024);
    // Four 60 KB texts fit (4 x 60 KB + 3 separators < 256 KB); the fifth and sixth cannot.
    const calls = [one, two, one, two, one, two].map((rpc, i) => append(rpc, id, `${i}${chunk}`));
    const results = await Promise.all(calls);
    const accepted = results.filter((r): r is Task => r !== null && !("ok" in r));
    const refused = results.filter((r) => r !== null && "ok" in r);
    expect(accepted).toHaveLength(4);
    expect(refused).toHaveLength(2);
    const text = (await draftText(one, id))!;
    expect(text.length).toBeLessThanOrEqual(DRAFT_TEXT_MAX_LENGTH);
    expect(text.split("\n\n")).toHaveLength(4);
  }, 30_000);
});
