/* ────────────────────────────────────────────────────────────────────────── *
 * The Claude session-file reader behind `SessionBackend` (T20).
 *
 * Nothing here starts tmux: a state is built with `makeTailerState` and a fake
 * backend, and fed real files in a temp directory. What is pinned:
 *   1. the tailer module imports nothing from tmux-control / tmux-attach;
 *   2. `drainUntil`: only lines stamped up to a time (§3.4 rule 1, replay);
 *   3. `drainForTurnEnd`: the rest of the file, bounded in time (rule 1, live);
 *   4. `switchFile`: `/clear` moves the conversation to a new session file (F8);
 *   5. `hasRead`: a message id is a user line `uuid` or a `queued_command`
 *      attachment's `source_uuid` (rule 4, F5);
 *   6. the death watch asks the backend, not tmux, and names the backend's host.
 * ────────────────────────────────────────────────────────────────────────── */

import { afterAll, afterEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SESSION_DIED_STATUS_PREFIX } from "../shared/types.ts";

// Pin every home the code under test could touch before any dynamic import:
// the tailer reaches db-async (and so db.ts) through claude-subagents.
const root = mkdtempSync(path.join(tmpdir(), "agetor-tailer-"));
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.CODEX_HOME = path.join(root, "codex");
process.env.AGETOR_DATA_DIR = path.join(root, "data");
for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME, process.env.AGETOR_DATA_DIR]) {
  mkdirSync(d, { recursive: true });
}

const tailer = await import("./claude-session-tailer.ts");
const { rmTestDataDir } = await import("./test-data-dir.ts");

afterAll(() => {
  // `bun test` runs every file in one process on one db.ts singleton, opened in
  // whichever file imported it first: when this file's data dir holds the live
  // sqlite, `rmTestDataDir` keeps it, and so must the rest of the cleanup, or
  // the files after this one lose their database (SQLITE_IOERR_VNODE).
  const dataDir = process.env.AGETOR_DATA_DIR!;
  const removed = rmTestDataDir(dataDir);
  for (const entry of readdirSync(root)) {
    if (!removed && path.join(root, entry) === dataDir) continue;
    rmSync(path.join(root, entry), { recursive: true, force: true });
  }
  if (removed) rmSync(root, { recursive: true, force: true });
});

type Chunk = { stream: string; data: string; uuid?: string };

function recorder() {
  const out: Chunk[] = [];
  return { out, onChunk: (stream: string, data: string, uuid?: string) => { out.push({ stream, data, uuid }); } };
}

function tmpDir(): string {
  return mkdtempSync(path.join(root, "t-"));
}

/** A backend with a scripted liveness, recording what the tailer asks of it. */
function fakeBackend(script: { liveness?: () => "alive" | "gone" | "unreachable" } = {}) {
  const calls = { liveness: 0, interrupt: 0, close: 0 };
  const backend: import("./claude-session-tailer.ts").SessionBackend = {
    kind: "fake",
    describe: () => "fake host H1",
    liveness: async () => { calls.liveness++; return script.liveness?.() ?? "alive"; },
    agentPid: () => 4242,
    interrupt: async () => { calls.interrupt++; },
    close: async () => { calls.close++; },
  };
  return { backend, calls };
}

function userLine(uuid: string, text: string, ts: string): string {
  return JSON.stringify({ type: "user", uuid, timestamp: ts, message: { role: "user", content: text } });
}
function assistantLine(uuid: string, text: string, ts: string, messageId = `m-${uuid}`): string {
  return JSON.stringify({
    type: "assistant", uuid, timestamp: ts,
    message: { id: messageId, role: "assistant", content: [{ type: "text", text }], stop_reason: "tool_use" },
  });
}
function endTurnLine(uuid: string, text: string, ts: string): string {
  return JSON.stringify({
    type: "assistant", uuid, timestamp: ts,
    message: { id: `m-${uuid}`, role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
  });
}
function queuedCommandLine(uuid: string, sourceUuid: string, ts: string): string {
  return JSON.stringify({
    type: "attachment", uuid, timestamp: ts,
    attachment: { type: "queued_command", prompt: "more", source_uuid: sourceUuid },
  });
}

function newState(jsonlPath: string, extra: Partial<import("./claude-session-tailer.ts").MakeTailerStateOpts> = {}) {
  const rec = recorder();
  const state = tailer.makeTailerState({ taskId: `task-${randomUUID()}`, jsonlPath, ...extra });
  state.lastChunk = rec.onChunk;
  return { state, rec };
}

const SID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

afterEach(() => {
  delete process.env.AGETOR_TURN_STALL_MS;
});

/* ── 1. no tmux ─────────────────────────────────────────────────────────── */

test("the tailer module imports nothing from tmux-control, tmux-attach or tmux-resolution", () => {
  const source = readFileSync(path.join(import.meta.dir, "claude-session-tailer.ts"), "utf8");
  const imports = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
  expect(imports.length).toBeGreaterThan(5);
  for (const spec of imports) {
    expect(spec).not.toMatch(/tmux-(control|attach|resolution)/);
    expect(spec).not.toMatch(/claude-tmux/);
  }
});

/* ── 2. drainUntil ──────────────────────────────────────────────────────── */

test("drainUntil dispatches only the lines stamped up to the given time and leaves the rest unread", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  const lines = [
    userLine("u1", "first", iso(0)),
    assistantLine("a1", "one", iso(1_000)),
    endTurnLine("a2", "two", iso(2_000)),
    userLine("u2", "second", iso(3_000)),
    endTurnLine("a3", "three", iso(4_000)),
  ];
  writeFileSync(file, lines.join("\n") + "\n");
  const { state, rec } = newState(file);

  const first = await tailer.drainUntil(state, T0 + 2_000);
  expect(first.dispatched).toBe(3);
  expect(first.stoppedAtTimestamp).toBe(true);
  expect(first.atEnd).toBe(false);
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["one", "two"]);
  // The cursor sits in front of the first later line, byte for byte.
  expect(state.offset).toBe(Buffer.byteLength(lines.slice(0, 3).join("\n") + "\n"));

  const rest = await tailer.drainUntil(state, T0 + 10_000);
  expect(rest.dispatched).toBe(2);
  expect(rest.atEnd).toBe(true);
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["one", "two", "three"]);
  expect(state.offset).toBe(Buffer.byteLength(lines.join("\n") + "\n"));
});

test("drainUntil stops in front of the first later line even when a line with no timestamp follows it", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  const stampless = JSON.stringify({ type: "permission-mode", permissionMode: "auto" });
  writeFileSync(file, [assistantLine("a1", "in", iso(0)), assistantLine("a2", "later", iso(5_000)), stampless].join("\n") + "\n");
  const { state, rec } = newState(file);
  const r = await tailer.drainUntil(state, T0 + 1_000);
  expect(r.dispatched).toBe(1);
  expect(r.stoppedAtTimestamp).toBe(true);
  expect(rec.out.some((c) => c.data === "later")).toBe(false);
  // The stamp-less line behind the stop is not read ahead of it.
  expect(rec.out.some((c) => c.data.includes("permission-mode"))).toBe(false);
});

test("drainUntil reads a transcript larger than one step, multi-byte text included, without losing or repeating a line", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "big.jsonl");
  const count = 1_500;
  const filler = "é漢字🙂".repeat(60);
  const all: string[] = [];
  for (let i = 0; i < count; i++) all.push(assistantLine(`a${i}`, `line-${i}-${filler}`, iso(i)));
  writeFileSync(file, all.join("\n") + "\n");
  expect(Buffer.byteLength(all.join("\n"))).toBeGreaterThan(3 * 256 * 1024);
  const { state, rec } = newState(file);
  const r = await tailer.drainUntil(state, T0 + count + 1);
  expect(r.dispatched).toBe(count);
  expect(r.atEnd).toBe(true);
  const seen = rec.out.filter((c) => c.stream === "assistant").map((c) => c.uuid);
  expect(seen.length).toBe(count);
  expect(new Set(seen).size).toBe(count);
  expect(seen[0]).toBe("a0");
  expect(seen[count - 1]).toBe(`a${count - 1}`);
});

test("drainUntil leaves a half-written last line for later", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  const whole = assistantLine("a1", "whole", iso(0));
  const half = assistantLine("a2", "half", iso(1));
  writeFileSync(file, whole + "\n" + half.slice(0, 20));
  const { state, rec } = newState(file);
  const r = await tailer.drainUntil(state, T0 + 10_000);
  expect(r.dispatched).toBe(1);
  expect(r.atEnd).toBe(true);
  expect(state.offset).toBe(Buffer.byteLength(whole + "\n"));
  appendFileSync(file, half.slice(20) + "\n");
  await tailer.drainUntil(state, T0 + 10_000);
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["whole", "half"]);
});

/* ── 3. drainForTurnEnd ─────────────────────────────────────────────────── */

test("drainForTurnEnd waits for a half-written last line to finish, within its bound", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  const full = assistantLine("a1", "tail", iso(0));
  writeFileSync(file, full.slice(0, 15));
  const { state, rec } = newState(file);
  setTimeout(() => appendFileSync(file, full.slice(15) + "\n"), 80);
  const started = Date.now();
  const r = await tailer.drainForTurnEnd(state, 1_500);
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["tail"]);
  expect(r.timedOut).toBe(false);
  expect(Date.now() - started).toBeLessThan(1_400);
});

test("drainForTurnEnd gives up at its bound when the last line never finishes", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, assistantLine("a1", "x", iso(0)).slice(0, 12));
  const { state, rec } = newState(file);
  const started = Date.now();
  const r = await tailer.drainForTurnEnd(state, 120);
  const took = Date.now() - started;
  expect(r.timedOut).toBe(true);
  expect(r.dispatched).toBe(0);
  expect(took).toBeGreaterThanOrEqual(100);
  expect(took).toBeLessThan(1_000);
  expect(rec.out.length).toBe(0);
});

test("drainForTurnEnd on a caught-up file returns at once and a missing file is nothing to read", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, assistantLine("a1", "x", iso(0)) + "\n");
  const { state } = newState(file);
  await tailer.drainForTurnEnd(state);
  const started = Date.now();
  const again = await tailer.drainForTurnEnd(state);
  expect(again.atEnd).toBe(true);
  expect(again.dispatched).toBe(0);
  expect(Date.now() - started).toBeLessThan(200);
  const { state: missing } = newState(path.join(dir, "absent.jsonl"));
  const gone = await tailer.drainForTurnEnd(missing);
  expect(gone.atEnd).toBe(true);
  expect(gone.dispatched).toBe(0);
});

/* ── 4. switchFile ──────────────────────────────────────────────────────── */

test("switchFile drains the old file, starts the new one at its first byte and keeps the turn slot", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, userLine("ua", "hello", iso(0)) + "\n");
  const { state, rec } = newState(a, { sessionId: SID_A });
  let resolved = false;
  const slot = { onChunk: rec.onChunk, resolve: () => { resolved = true; }, reject: () => {}, slashCommand: null };
  state.turnQueue.push(slot);
  // The old file still has an unread line when the switch is announced.
  appendFileSync(a, assistantLine("aa1", "old tail", iso(10)) + "\n");

  writeFileSync(b, userLine("ub", "after clear", iso(100)) + "\n" + assistantLine("ab1", "new", iso(110)) + "\n");
  const r = await tailer.switchFile(state, SID_B);
  expect(r.jsonlPath).toBe(b);
  expect(r.drained?.atEnd).toBe(true);
  // Old tail was read before the switch (nothing is lost), then the new file from byte 0.
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["old tail"]);
  await tailer.flush(state);
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["old tail", "new"]);
  expect(state.jsonlPath).toBe(b);
  expect(state.sessionId).toBe(SID_B);
  expect(state.offset).toBe(Buffer.byteLength(readFileSync(b, "utf8")));
  // The slot and the turn in flight survive the move.
  expect(state.turnQueue[0]).toBe(slot);
  expect(tailer.turnInFlight(state)).toBe(true);
  expect(resolved).toBe(false);
});

test("a line the new file shares with the old one is a new event: ids carry the file", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  const shared = assistantLine("shared-uuid", "same words", iso(0), "msg-shared");
  writeFileSync(a, shared + "\n");
  writeFileSync(b, shared + "\n");
  const { state, rec } = newState(a, { sessionId: SID_A });
  await tailer.flush(state);
  expect(rec.out.map((c) => c.uuid)).toEqual(["shared-uuid"]);

  await tailer.switchFile(state, SID_B);
  await tailer.flush(state);
  // Without the file in the id, the dedupe set would drop the second line.
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["same words", "same words"]);
  expect(rec.out.map((c) => c.uuid)).toEqual(["shared-uuid", `shared-uuid@${SID_B}`]);
  expect(state.seenLineUuids.has("shared-uuid")).toBe(true);
  expect(state.seenLineUuids.has(`shared-uuid@${SID_B}`)).toBe(true);

  // Replaying the new file again is still deduped: the tag is stable.
  state.offset = 0;
  const before = rec.out.length;
  await tailer.flush(state);
  expect(rec.out.length).toBe(before);
});

test("switchFile keeps a staged end_turn and the slot: the new file's first line decides it", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, endTurnLine("a-end", "done", iso(0)) + "\n");
  const { state, rec } = newState(a, { sessionId: SID_A });
  let code = null as number | null;
  state.turnQueue.push({ onChunk: rec.onChunk, resolve: (c) => { code = c; }, reject: () => {}, slashCommand: null });
  await tailer.flush(state);
  expect(state.pendingEndTurn).not.toBeNull();
  expect(code).toBeNull();

  writeFileSync(b, userLine("b-user", "next", iso(50)) + "\n");
  await tailer.switchFile(state, SID_B);
  await tailer.flush(state);
  // Something unrelated started in the new file: the staged end_turn fired.
  expect(code).toBe(0);
  expect(state.pendingEndTurn).toBeNull();
});

test("switching to a file that is not there yet is not an error; the stamp waits for the file", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, userLine("ua", "hi", iso(0)) + "\n");
  const { state, rec } = newState(a, { sessionId: SID_A });
  const stamped: string[] = [];
  const r = await tailer.switchFile(state, SID_B, { onSessionFileReady: (id) => stamped.push(id) });
  expect(r.jsonlPath).toBe(b);
  await tailer.flush(state);
  await tailer.flush(state);
  expect(rec.out.filter((c) => c.stream === "stderr")).toEqual([]);
  expect(stamped).toEqual([]);
  expect(state.awaitingFile).toBe(true);

  writeFileSync(b, assistantLine("ab", "late file", iso(5)) + "\n");
  await tailer.flush(state);
  expect(rec.out.filter((c) => c.stream === "assistant").map((c) => c.data)).toEqual(["late file"]);
  expect(stamped).toEqual([SID_B]);
  expect(state.awaitingFile).toBe(false);
  // Stamped once, not on every read.
  appendFileSync(b, assistantLine("ab2", "more", iso(6)) + "\n");
  await tailer.flush(state);
  expect(stamped).toEqual([SID_B]);
});

test("a read that was in flight when the file switched does not dispatch the old file's bytes into the new one", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, assistantLine("a1", "old-file line", iso(0)) + "\n");
  writeFileSync(b, "");
  const { state, rec } = newState(a, { sessionId: SID_A });
  // A poll's `flush` has started reading `a` from offset 0…
  const pending = tailer.flush(state);
  // …and the switch lands before that read returns (no drain: it ends at once),
  // leaving the cursor at 0 of the new file: the same number the read started from.
  await tailer.switchFile(state, SID_B, { drainMaxMs: 0 });
  expect(state.jsonlPath).toBe(b);
  expect(state.offset).toBe(0);
  await pending;
  // The old file's line is not the new file's: not dispatched, cursor untouched.
  expect(rec.out.length).toBe(0);
  expect(state.offset).toBe(0);
  // The new file is read from its first byte as usual.
  appendFileSync(b, assistantLine("b1", "new-file line", iso(5)) + "\n");
  await tailer.flush(state);
  expect(rec.out.map((c) => c.data)).toEqual(["new-file line"]);
});

test("switching to the file already followed does nothing", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  writeFileSync(a, assistantLine("a1", "x", iso(0)) + "\n");
  const { state } = newState(a, { sessionId: SID_A });
  await tailer.flush(state);
  const offset = state.offset;
  const r = await tailer.switchFile(state, SID_A);
  expect(r.drained).toBeNull();
  expect(state.offset).toBe(offset);
  expect(state.fileEpoch).toBe(0);
  expect(state.fileTag).toBeNull();
});

test("a replay that switched files and drains with no poll attached still stamps the new session id", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, userLine("ua", "hi", iso(0)) + "\n");
  writeFileSync(b, userLine("ub", "after clear", iso(10)) + "\n" + assistantLine("ab", "new file", iso(20)) + "\n");
  const { state, rec } = newState(a, { sessionId: SID_A });
  const stamped: string[] = [];
  // Not attached: no poll timer, no watcher, nothing calls `flush`.
  expect(state.pollTimer).toBeNull();
  await tailer.switchFile(state, SID_B, { onSessionFileReady: (id) => stamped.push(id) });
  expect(state.awaitingFile).toBe(true);
  expect(stamped).toEqual([]);
  const r = await tailer.drainUntil(state, T0 + 60_000);
  expect(r.dispatched).toBe(2);
  expect(rec.out.some((c) => c.data === "new file")).toBe(true);
  expect(stamped).toEqual([SID_B]);
  expect(state.awaitingFile).toBe(false);
  // Once.
  await tailer.drainUntil(state, T0 + 60_000);
  expect(stamped).toEqual([SID_B]);
});

test("a replay drain of a new file claude has not written yet stamps nothing until the file is read", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, "");
  const { state } = newState(a, { sessionId: SID_A });
  const stamped: string[] = [];
  await tailer.switchFile(state, SID_B, { onSessionFileReady: (id) => stamped.push(id) });
  const early = await tailer.drainUntil(state, T0 + 60_000);
  expect(early.atEnd).toBe(true);
  expect(early.unreadable).toBe(false);
  expect(stamped).toEqual([]);
  expect(state.awaitingFile).toBe(true);
  writeFileSync(b, assistantLine("ab", "late", iso(1)) + "\n");
  await tailer.drainUntil(state, T0 + 60_000);
  expect(stamped).toEqual([SID_B]);
});

test("switchFile accepts only a session id: a path, an empty string or a non-UUID is refused and nothing moves", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  writeFileSync(a, "");
  const { state } = newState(a, { sessionId: SID_A });
  for (const bad of ["", "bbb", "../" + SID_B, `${SID_B}/../x`, `${SID_B}.jsonl`, "/etc/passwd", `${SID_B}\n`, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbbX"]) {
    await expect(tailer.switchFile(state, bad)).rejects.toThrow(/not a session id/);
  }
  expect(state.jsonlPath).toBe(a);
  expect(state.sessionId).toBe(SID_A);
  expect(state.fileEpoch).toBe(0);
  expect(state.awaitingFile).toBe(false);
  // A real id is still fine.
  await tailer.switchFile(state, SID_B);
  expect(state.jsonlPath).toBe(path.join(dir, `${SID_B}.jsonl`));
});

test("disposing the state while the subagent watcher waits for the task row leaves no watcher behind", async () => {
  const dir = tmpDir();
  const file = path.join(dir, `${SID_A}.jsonl`);
  writeFileSync(file, "");
  const { state } = newState(file, { sessionId: SID_A });
  state.backend = fakeBackend().backend;
  try {
    const attached = tailer.attachTailer(state);
    // Disposed in the gap between arming and the task lookup coming back.
    tailer.disposeTailerState(state);
    const r = await attached;
    expect(r.watcherMs).toBe(0);
    expect(state.subagentWatcher).toBeNull();
    expect(state.pollTimer).toBeNull();
    expect(state.deathTimer).toBeNull();
  } finally {
    state.subagentWatcher?.detach();
    state.subagentWatcher = null;
  }
});

test("a second arm supersedes one still waiting: one watcher, the later one", async () => {
  const dir = tmpDir();
  const file = path.join(dir, `${SID_A}.jsonl`);
  writeFileSync(file, "");
  const { state } = newState(file, { sessionId: SID_A });
  state.backend = fakeBackend().backend;
  try {
    const first = tailer.attachTailer(state);
    const second = tailer.attachTailer(state);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.watcherMs).toBe(0);
    expect(state.subagentWatcher).not.toBeNull();
    expect(typeof r2.watcherMs).toBe("number");
  } finally {
    tailer.disposeTailerState(state);
  }
});

test("drain says unreadable for a symlinked, special or unreadable transcript, not end of file", async () => {
  const dir = tmpDir();
  const real = path.join(dir, "real.jsonl");
  writeFileSync(real, assistantLine("a1", "secret tail", iso(0)) + "\n");
  const link = path.join(dir, "link.jsonl");
  symlinkSync(real, link);
  const { state: viaLink, rec } = newState(link);
  const r = await tailer.drainUntil(viaLink, T0 + 60_000);
  expect(r.unreadable).toBe(true);
  expect(r.atEnd).toBe(false);
  expect(r.dispatched).toBe(0);
  expect(rec.out.length).toBe(0);

  const { state: viaDir } = newState(dir);
  const d = await tailer.drainForTurnEnd(viaDir, 200);
  expect(d.unreadable).toBe(true);
  expect(d.atEnd).toBe(false);

  // A file that is not there is not unreadable: it has nothing to read yet.
  const { state: missing } = newState(path.join(dir, "absent.jsonl"));
  const m = await tailer.drainUntil(missing, T0);
  expect(m.unreadable).toBe(false);
  expect(m.atEnd).toBe(true);

  // A readable file after dispatching some lines is not unreadable either.
  const { state: ok } = newState(real);
  const k = await tailer.drainUntil(ok, T0 + 60_000);
  expect(k.unreadable).toBe(false);
  expect(k.atEnd).toBe(true);
  expect(k.dispatched).toBe(1);

  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = path.join(dir, "locked.jsonl");
    writeFileSync(locked, assistantLine("a2", "x", iso(0)) + "\n");
    chmodSync(locked, 0o000);
    try {
      const { state: lockedState } = newState(locked);
      const l = await tailer.drainUntil(lockedState, T0 + 60_000);
      expect(l.unreadable).toBe(true);
      expect(l.atEnd).toBe(false);
    } finally {
      chmodSync(locked, 0o600);
    }
  }
});

test("a drain that dispatched lines and then lost the file reports what it read and unreadable", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  // Bigger than one step, so the file can be swapped for a symlink between steps.
  const filler = "x".repeat(1_000);
  const lines: string[] = [];
  for (let i = 0; i < 400; i++) lines.push(assistantLine(`a${i}`, filler, iso(i)));
  writeFileSync(file, lines.join("\n") + "\n");
  const { state } = newState(file);
  let swapped = false;
  state.lastChunk = (stream: string) => {
    if (swapped || stream !== "assistant") return;
    swapped = true;
    const other = path.join(dir, "other.jsonl");
    writeFileSync(other, "");
    rmSync(file);
    symlinkSync(other, file);
  };
  const r = await tailer.drainUntil(state, T0 + 60_000);
  expect(r.dispatched).toBeGreaterThan(0);
  expect(r.dispatched).toBeLessThan(400);
  expect(r.unreadable).toBe(true);
  expect(r.atEnd).toBe(false);
});

/* ── 5. hasRead ─────────────────────────────────────────────────────────── */

test("lineReadsMessage: found as a user line uuid", () => {
  const id = randomUUID();
  expect(tailer.lineReadsMessage({ type: "user", uuid: id, message: { content: "hi" } }, id)).toBe(true);
});

test("lineReadsMessage: found as a queued_command attachment's source_uuid", () => {
  const id = randomUUID();
  const evt = { type: "attachment", uuid: randomUUID(), attachment: { type: "queued_command", source_uuid: id, prompt: "x" } };
  expect(tailer.lineReadsMessage(evt, id)).toBe(true);
});

test("lineReadsMessage: not found when the id is somewhere else", () => {
  const id = randomUUID();
  // An assistant line, another attachment kind, a user line that only mentions the id, an unrelated source_uuid.
  expect(tailer.lineReadsMessage({ type: "assistant", uuid: id }, id)).toBe(false);
  expect(tailer.lineReadsMessage({ type: "attachment", attachment: { type: "hook_success", source_uuid: id } }, id)).toBe(false);
  expect(tailer.lineReadsMessage({ type: "user", uuid: randomUUID(), message: { content: `see ${id}` } }, id)).toBe(false);
  expect(tailer.lineReadsMessage({ type: "attachment", attachment: { type: "queued_command", source_uuid: randomUUID() } }, id)).toBe(false);
  expect(tailer.lineReadsMessage(null, id)).toBe(false);
  expect(tailer.lineReadsMessage({ type: "user", uuid: "" }, "")).toBe(false);
});

test("transcriptHasRead reads the file: user uuid, source_uuid, and not found", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  const asUser = randomUUID();
  const asFolded = randomUUID();
  const absent = randomUUID();
  writeFileSync(file, [
    userLine(asUser, "first message", iso(0)),
    assistantLine("a1", `mentions ${absent} in prose`, iso(1)),
    queuedCommandLine("att-1", asFolded, iso(2)),
    "not json at all " + absent,
  ].join("\n") + "\n");
  expect(await tailer.transcriptHasRead(file, asUser)).toBe(true);
  expect(await tailer.transcriptHasRead(file, asFolded)).toBe(true);
  expect(await tailer.transcriptHasRead(file, absent)).toBe(false);
  const { state } = newState(file);
  expect(await tailer.hasRead(state, asFolded)).toBe(true);
  expect(await tailer.hasRead(state, absent)).toBe(false);
});

test("transcriptHasRead finds an id on a line that straddles a read step and on a last line with no newline", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  const needle = randomUUID();
  const filler = "x".repeat(200 * 1024);
  const body = [
    assistantLine("a0", filler, iso(0)),
    userLine(needle, "straddles the 256 KB step", iso(1)),
    assistantLine("a2", filler, iso(2)),
  ].join("\n") + "\n";
  writeFileSync(file, body);
  expect(await tailer.transcriptHasRead(file, needle)).toBe(true);

  const lastNoNewline = randomUUID();
  writeFileSync(file, assistantLine("a0", "x", iso(0)) + "\n" + queuedCommandLine("att", lastNoNewline, iso(1)));
  expect(await tailer.transcriptHasRead(file, lastNoNewline)).toBe(true);
});

test("transcriptHasRead answers false for a missing file, a directory and a symlink (no-follow)", async () => {
  const dir = tmpDir();
  const id = randomUUID();
  const real = path.join(dir, "real.jsonl");
  writeFileSync(real, userLine(id, "there", iso(0)) + "\n");
  const link = path.join(dir, "link.jsonl");
  symlinkSync(real, link);
  expect(await tailer.transcriptHasRead(real, id)).toBe(true);
  // A planted symlink is not followed: the reader never opens what it points at.
  expect(await tailer.transcriptHasRead(link, id)).toBe(false);
  expect(await tailer.transcriptHasRead(path.join(dir, "absent.jsonl"), id)).toBe(false);
  expect(await tailer.transcriptHasRead(dir, id)).toBe(false);
  expect(await tailer.transcriptHasRead(real, "")).toBe(false);
});

test("hasRead still finds a message Claude read before the /clear that moved the conversation to a new file", async () => {
  const dir = tmpDir();
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  const beforeClear = randomUUID();
  const folded = randomUUID();
  const afterClear = randomUUID();
  const never = randomUUID();
  writeFileSync(a, userLine(beforeClear, "old", iso(0)) + "\n" + queuedCommandLine("att", folded, iso(1)) + "\n");
  writeFileSync(b, userLine(afterClear, "new", iso(10)) + "\n");
  const { state } = newState(a, { sessionId: SID_A });
  expect(await tailer.hasRead(state, beforeClear)).toBe(true);
  expect(await tailer.hasRead(state, afterClear)).toBe(false);
  await tailer.switchFile(state, SID_B);
  expect(await tailer.hasRead(state, afterClear)).toBe(true);
  expect(await tailer.hasRead(state, beforeClear)).toBe(true);
  expect(await tailer.hasRead(state, folded)).toBe(true);
  expect(await tailer.hasRead(state, never)).toBe(false);
});

test("hasRead keeps looking in a bounded number of earlier files, the most recent ones", async () => {
  const dir = tmpDir();
  const ids = Array.from({ length: 11 }, () => randomUUID());
  const msgs = ids.map(() => randomUUID());
  ids.forEach((id, i) => writeFileSync(path.join(dir, `${id}.jsonl`), userLine(msgs[i]!, `m${i}`, iso(i)) + "\n"));
  const { state } = newState(path.join(dir, `${ids[0]}.jsonl`), { sessionId: ids[0]! });
  for (let i = 1; i < ids.length; i++) await tailer.switchFile(state, ids[i]!);
  expect(state.sessionId).toBe(ids[10]!);
  // The current file and the eight before it; the oldest two have dropped out.
  expect(await tailer.hasRead(state, msgs[10]!)).toBe(true);
  expect(await tailer.hasRead(state, msgs[2]!)).toBe(true);
  expect(await tailer.hasRead(state, msgs[1]!)).toBe(false);
  expect(await tailer.hasRead(state, msgs[0]!)).toBe(false);
}, 30_000);

/* ── 6. the backend ─────────────────────────────────────────────────────── */

test("signalSessionDeath names the backend's host and settles the turn", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, "");
  const { backend } = fakeBackend();
  const { state, rec } = newState(file);
  state.backend = backend;
  let stopped = 0;
  state.driver = { stopTimers: () => { stopped++; } };
  const done = new Promise<number>((resolve, reject) => {
    state.turnQueue.push({ onChunk: rec.onChunk, resolve, reject, slashCommand: null });
  });
  tailer.signalSessionDeath(state);
  expect(await done).toBe(0);
  const died = rec.out.find((c) => c.stream === "status" && c.data.startsWith(SESSION_DIED_STATUS_PREFIX));
  expect(died?.data).toBe(`${SESSION_DIED_STATUS_PREFIX}fake host H1 ended unexpectedly — task blocked`);
  expect(stopped).toBe(1);
});

test("the death watch settles a turn after four `gone` answers from the backend, and not after `unreachable` ones", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, "");
  // 1. unreachable never counts
  {
    const { backend, calls } = fakeBackend({ liveness: () => "unreachable" });
    const { state, rec } = newState(file);
    state.backend = backend;
    const settled = { v: false };
    state.turnQueue.push({ onChunk: rec.onChunk, resolve: () => { settled.v = true; }, reject: () => {}, slashCommand: null });
    tailer.startDeathWatch(state);
    const deadline = Date.now() + 1_800;
    while (calls.liveness < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(calls.liveness).toBeGreaterThanOrEqual(4);
    expect(settled.v).toBe(false);
    state.deathTimer?.stop();
  }
  // 2. gone, with a stale log, settles
  {
    const { backend } = fakeBackend({ liveness: () => "gone" });
    const { state, rec } = newState(file);
    state.backend = backend;
    const done = new Promise<number>((resolve, reject) => {
      state.turnQueue.push({ onChunk: rec.onChunk, resolve, reject, slashCommand: null });
    });
    // The log was written long ago, so it vetoes nothing.
    const old = new Date(Date.now() - 60_000);
    const { utimesSync } = await import("node:fs");
    utimesSync(file, old, old);
    tailer.startDeathWatch(state);
    expect(await done).toBe(0);
    expect(rec.out.some((c) => c.data.startsWith(SESSION_DIED_STATUS_PREFIX) && c.data.includes("fake host H1"))).toBe(true);
    state.deathTimer?.stop();
  }
}, 15_000);

test("the stall line carries the backend's own hint, and nothing tmux-specific without one", async () => {
  process.env.AGETOR_TURN_STALL_MS = "10";
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, "");
  const { state, rec } = newState(file);
  state.stallFloorAt = Date.now() - 5_000;
  state.turnQueue.push({ onChunk: rec.onChunk, resolve: () => {}, reject: () => {}, slashCommand: null });
  await tailer.checkTurnStall(state);
  const plain = rec.out.find((c) => c.data.includes("no transcript activity"));
  expect(plain).toBeDefined();
  expect(plain!.data).not.toContain("tmux");
  expect(plain!.data.endsWith("while a turn is in flight")).toBe(true);

  const { state: s2, rec: r2 } = newState(file);
  s2.backend = { ...fakeBackend().backend, stallHint: () => " — open the host log" };
  s2.stallFloorAt = Date.now() - 5_000;
  s2.turnQueue.push({ onChunk: r2.onChunk, resolve: () => {}, reject: () => {}, slashCommand: null });
  await tailer.checkTurnStall(s2);
  expect(r2.out.find((c) => c.data.includes("no transcript activity"))!.data.endsWith("while a turn is in flight — open the host log")).toBe(true);
});

test("a continuation the tailer adopts is controlled through the backend when the driver has no handle of its own", async () => {
  const dir = tmpDir();
  const file = path.join(dir, "s.jsonl");
  writeFileSync(file, "");
  const { backend, calls } = fakeBackend();
  const { state } = newState(file);
  state.backend = backend;
  const adopted: Array<{ kill: () => void; writeInput: (l: string) => boolean; done: Promise<number> }> = [];
  const prev = tailer.setContinuationRunFactory((_taskId, _trigger) => ({
    onChunk: () => {},
    onAdopted: (h) => { adopted.push(h); },
  }));
  try {
    // Claude talks on its own with nothing in flight: the factory adopts a run.
    appendFileSync(file, assistantLine("c1", "continuing on its own", iso(0)) + "\n");
    await tailer.flush(state);
  } finally {
    tailer.setContinuationRunFactory(prev);
  }
  expect(adopted.length).toBe(1);
  expect(adopted[0]!.writeInput("hello")).toBe(false);
  const settled = adopted[0]!.done.then(() => "resolved", (e: Error) => e.message);
  adopted[0]!.kill();
  // The adopted run is cancelled through the backend, and its promise settles.
  expect(await settled).toBe("cancelled");
  expect(calls.interrupt).toBe(1);
  expect(state.turnQueue.length).toBe(0);
});

test("stampSessionFile calls the stamp once and swallows a throwing one", () => {
  const got: string[] = [];
  tailer.stampSessionFile("s1", (id) => got.push(id));
  expect(got).toEqual(["s1"]);
  expect(() => tailer.stampSessionFile("s2", () => { throw new Error("db busy"); })).not.toThrow();
  expect(() => tailer.stampSessionFile("s3")).not.toThrow();
});
