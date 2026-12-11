/* ────────────────────────────────────────────────────────────────────────── *
 * Rules of the transcript reader (`claude-session-tailer.ts`) that the agent-host build kept or added and that the
 * ported tests of the terminal driver never pinned (T82; the ledger is in the commit messages of T70).
 *
 *   1. A task-notification adoption on an agent host arms no clock (a quiet transcript says nothing about whether the
 *      host's turn is working, §7.8); on a backend without a host it still does.
 *   2. After `/clear` the lines of the new file are tagged with its session id, except the echoes of messages the driver
 *      itself sent: those keep their bare id, so the saved echo and the transcript's own line are one row.
 *   3. A user-interrupt marker with no turn open ends nothing and says nothing; with a turn open it ends it.
 *   4. A session death cancels an armed continuation watchdog (nothing keeps ticking on a dead session).
 * ────────────────────────────────────────────────────────────────────────── */

import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Pin every home the code under test could touch before any dynamic import: the tailer reaches db-async (and so db.ts)
// through claude-subagents.
const ENV_KEYS = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"] as const;
const SAVED_ENV = new Map<string, string | undefined>(ENV_KEYS.map((k) => [k, process.env[k]]));
const root = mkdtempSync(path.join(tmpdir(), "agetor-tailer-rules-"));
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
  // One db.ts singleton serves every file of a `bun test` process: keep the folder that holds the live sqlite.
  const dataDir = process.env.AGETOR_DATA_DIR!;
  for (const [k, v] of SAVED_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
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

function backendOf(kind: string): import("./claude-session-tailer.ts").SessionBackend {
  return {
    kind,
    describe: () => `fake ${kind}`,
    liveness: async () => "alive",
    agentPid: () => 4242,
    interrupt: async () => {},
    close: async () => {},
  };
}

function newState(opts: { kind?: string; sessionId?: string; jsonlPath?: string } = {}) {
  const dir = mkdtempSync(path.join(root, "t-"));
  const jsonlPath = opts.jsonlPath ?? path.join(dir, `${randomUUID()}.jsonl`);
  const state = tailer.makeTailerState({
    taskId: `task-${randomUUID()}`,
    jsonlPath,
    ...(opts.kind ? { backend: backendOf(opts.kind) } : {}),
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
  });
  return { state, dir };
}

const notificationLine = (uuid: string) => JSON.stringify({
  type: "user",
  uuid,
  origin: { kind: "task-notification" },
  message: { content: "<task-notification><task-id>bg-1</task-id><summary>build finished</summary></task-notification>" },
});

/** Run `body` with a continuation factory that records what was adopted; the previous factory is always put back. */
async function withFactory<T>(body: (adopted: { triggers: string[]; chunks: Chunk[] }) => Promise<T> | T): Promise<T> {
  const adopted = { triggers: [] as string[], chunks: [] as Chunk[] };
  const rec = recorder();
  adopted.chunks = rec.out;
  const prev = tailer.setContinuationRunFactory((_taskId, trigger) => {
    adopted.triggers.push(String(trigger));
    return { onChunk: rec.onChunk, onAdopted: () => {} };
  });
  try {
    return await body(adopted);
  } finally {
    tailer.setContinuationRunFactory(prev);
  }
}

test("a notification adoption on an agent host arms no clock; on a backend with no host it arms the watchdog", async () => {
  await withFactory(async (adopted) => {
    // On the agent host the host's own `turn` record ends the adopted run: no timer of the transcript's may.
    const host = newState({ kind: "sdk-host" });
    tailer.dispatchLine(host.state, notificationLine("n-host"));
    expect(adopted.triggers).toEqual(["notification"]);
    expect(host.state.turnQueue.length).toBe(1);
    expect(host.state.continuationWatchdog).toBeNull();

    // The same line on a state with no host: adopted the same way, and the watchdog is armed for the adopted slot.
    const bare = newState({ kind: "detached" });
    try {
      tailer.dispatchLine(bare.state, notificationLine("n-bare"));
      expect(adopted.triggers).toEqual(["notification", "notification"]);
      expect(bare.state.turnQueue.length).toBe(1);
      expect(bare.state.continuationWatchdog).not.toBeNull();
      expect(bare.state.continuationWatchdog!.slot).toBe(bare.state.turnQueue[0]!);
    } finally {
      tailer.clearContinuationWatchdog(bare.state);
    }
  });
});

test("after /clear a line keeps its bare id when the driver sent that message, every other line carries the new file's id", async () => {
  const SID_A = "11111111-1111-4111-8111-111111111111";
  const SID_B = "22222222-2222-4222-8222-222222222222";
  const dir = mkdtempSync(path.join(root, "clear-"));
  const a = path.join(dir, `${SID_A}.jsonl`);
  const b = path.join(dir, `${SID_B}.jsonl`);
  writeFileSync(a, "");
  const { state } = newState({ jsonlPath: a, sessionId: SID_A });
  state.driver = { ownsMessageId: (uuid: string) => uuid === "msg-ours" };
  const rec = recorder();
  state.lastChunk = rec.onChunk;

  writeFileSync(b, [
    JSON.stringify({ type: "user", uuid: "msg-ours", message: { role: "user", content: "sent by the driver" } }),
    JSON.stringify({ type: "assistant", uuid: "line-theirs", message: { id: "m-1", role: "assistant", content: [{ type: "text", text: "claude's own line" }], stop_reason: "tool_use" } }),
  ].join("\n") + "\n");
  await tailer.switchFile(state, SID_B);
  await tailer.flush(state);

  expect(rec.out.map((c) => c.uuid)).toEqual(["msg-ours", `line-theirs@${SID_B}`]);
  // The dedupe set holds the ids as they were dispatched: the saved echo and the transcript's line are one row.
  expect(state.seenLineUuids.has("msg-ours")).toBe(true);
  expect(state.seenLineUuids.has(`msg-ours@${SID_B}`)).toBe(false);
  // The tag comes off again for whoever needs the transcript's own id.
  expect(tailer.untagLineUuid(`line-theirs@${SID_B}`)).toBe("line-theirs");
  expect(tailer.untagLineUuid("msg-ours")).toBe("msg-ours");
});

test("a user-interrupt marker ends the turn that is open, and with no turn open ends nothing and says nothing", () => {
  const marker = (uuid: string) => JSON.stringify({
    type: "user",
    uuid,
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[Request interrupted by user for tool use]" }] },
  });

  // No turn in flight, a slot popped earlier left its handler behind: nothing is settled and no banner appears.
  const idle = newState();
  const idleRec = recorder();
  idle.state.lastChunk = idleRec.onChunk;
  tailer.dispatchLine(idle.state, marker("int-idle"));
  expect(idleRec.out.some((c) => c.stream === "status" && c.data === "turn complete")).toBe(false);
  expect(idle.state.turnQueue.length).toBe(0);

  // A turn open: the marker ends it (claude stops and waits), once.
  const open = newState();
  const openRec = recorder();
  const ended: { code: number | null } = { code: null };
  tailer.openTurnSlot(open.state, { onChunk: openRec.onChunk, resolve: (c) => { ended.code = c; }, reject: () => {} });
  tailer.dispatchLine(open.state, marker("int-open"));
  expect(ended.code).toBe(0);
  expect(open.state.turnQueue.length).toBe(0);
  expect(openRec.out.filter((c) => c.stream === "status" && c.data === "turn complete").length).toBe(1);
});

const apiErrorLine = (uuid: string) => JSON.stringify({
  type: "assistant",
  uuid,
  isApiErrorMessage: true,
  apiErrorStatus: 529,
  message: { id: `m-${uuid}`, role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: 529 overloaded" }], stop_reason: "stop_sequence" },
});
const plainUserLine = (uuid: string) => JSON.stringify({ type: "user", uuid, message: { role: "user", content: "next" } });

test("an API-error line ends the turn: the sentinel status once, the end staged, the slot resolved when the next line confirms it", () => {
  const { state } = newState();
  const rec = recorder();
  const ended: { code: number | null } = { code: null };
  tailer.openTurnSlot(state, { onChunk: rec.onChunk, resolve: (c) => { ended.code = c; }, reject: () => {} });

  tailer.dispatchLine(state, apiErrorLine("err-live"));
  const sentinels = rec.out.filter((c) => c.stream === "status" && c.data.startsWith("api error: "));
  expect(sentinels.length).toBe(1);
  expect(sentinels[0]!.data).toContain("529");
  expect(state.pendingEndTurn?.emitBanner).toBe(true);
  expect(ended.code).toBeNull(); // staged, not yet confirmed

  tailer.dispatchLine(state, plainUserLine("u-after"));
  expect(ended.code).toBe(0);
  expect(state.turnQueue.length).toBe(0);
});

test("an API-error line the run already saved (a reattach replay) still stages the end of the turn, with no banner, and fires the hook once", () => {
  const { state } = newState();
  const rec = recorder();
  state.lastChunk = rec.onChunk;
  let fired = 0;
  state.onEndOfTurn = () => { fired++; };
  state.seenLineUuids.add("err-replayed");

  tailer.dispatchLine(state, apiErrorLine("err-replayed"));
  expect(state.pendingEndTurn).not.toBeNull();
  expect(state.pendingEndTurn!.emitBanner).toBe(false);
  expect(fired).toBe(0);

  tailer.dispatchLine(state, plainUserLine("u-after-replay"));
  expect(fired).toBe(1);
  expect(rec.out.some((c) => c.data === "turn complete")).toBe(false);
});

test("a session that dies while a notification-adopted turn waits for content cancels the watchdog and settles the turn", async () => {
  await withFactory(async () => {
    const { state } = newState({ kind: "detached" });
    try {
      tailer.dispatchLine(state, notificationLine("n-die"));
      expect(state.continuationWatchdog).not.toBeNull();
      tailer.signalSessionDeath(state);
      expect(state.continuationWatchdog).toBeNull();
      expect(state.turnQueue.length).toBe(0);
    } finally {
      tailer.clearContinuationWatchdog(state);
    }
  });
});
