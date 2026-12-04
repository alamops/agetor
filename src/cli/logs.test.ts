import { test, expect, mock, afterAll } from "bun:test";
import type { AgetorClient } from "./api-client.ts";
import type { GlobalEvent, RunEvent, Task } from "../shared/types.ts";
import { FX_RECOVERY_STATUS_PREFIX, FX_USAGE_STATUS_PREFIX, PERMISSION_MODE_STATUS_PREFIX } from "../shared/types.ts";
import { fxRecoveryNoticeText, parseFxRecoveryPayload } from "../shared/fx-recovery.ts";
import { LOGS_STREAM_GAP_NOTICE } from "../shared/task-stream-resume.ts";

/**
 * `formatEvent`/`shouldSkipEvent`/`createLineRenderer` (in commands/logs.ts)
 * aren't exported — only `cmdLogs` is. Most of this suite drives `cmdLogs`'s
 * `--rebuild` branch, which calls `client.rebuildEvents(...)` once and
 * formats the result synchronously — no SSE involved, so only `./context.ts`
 * (for `getClient`) and `./output.ts` (to capture `out()`) need mocking for
 * those tests. A handful of fx-recovery tests below additionally exercise the
 * streaming (`--no-follow`) path — proving `createLineRenderer` is the SAME
 * renderer both branches share — by mocking `./sse.ts` the way
 * `Dashboard.test.tsx` does, capturing the `/tasks/:id/events` subscription's
 * `onEvent` callback so the test can push synthetic `RunEvent`s by hand.
 *
 * All three mocked modules are snapshotted before mocking and restored in
 * `afterAll` — `mock.module` overwrites the module record in place (Bun's
 * documented behavior for already-loaded modules), and other test files in
 * the same `bun test` process import these same modules.
 */

import * as realContext from "./context.ts";
import * as realOutput from "./output.ts";
import * as realSse from "./sse.ts";
import * as realNotify from "./notify.ts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };
const realSseSnapshot = { ...realSse };
const realNotifySnapshot = { ...realNotify };

let currentClient: AgetorClient | null = null;
const outputs: string[] = [];
const errLines: string[] = [];
let onTaskNamed: ((event: string, data: string) => void) | undefined;
let onTaskEvents: ((e: RunEvent) => void) | null = null;
let onGlobalEvents: ((e: GlobalEvent) => void) | null = null;
const osNotifyCalls: Array<{ n: Parameters<typeof realNotify.osNotify>[0]; deps: Parameters<typeof realNotify.osNotify>[1] }> = [];

void mock.module("./context.ts", () => ({
  ...realContextSnapshot,
  getClient: async () => {
    if (!currentClient) throw new Error("no fake client set for this test");
    return currentClient;
  },
}));

void mock.module("./output.ts", () => ({
  ...realOutputSnapshot,
  c: {
    dim: (s: string) => s,
    bold: (s: string) => s,
    red: (s: string) => s,
    green: (s: string) => s,
    yellow: (s: string) => s,
    cyan: (s: string) => s,
    gray: (s: string) => s,
    magenta: (s: string) => s,
    blue: (s: string) => s,
  },
  out: (msg = "") => {
    outputs.push(msg);
  },
  errln: (msg = "") => {
    errLines.push(msg);
  },
}));

void mock.module("./sse.ts", () => ({
  ...realSseSnapshot,
  streamSse: (
    pathname: string,
    onEvent: (e: unknown) => void,
    opts?: { onNamedEvent?: (event: string, data: string) => void },
  ) => {
    if (pathname.startsWith("/tasks/") && pathname.includes("/events")) {
      onTaskEvents = onEvent as (e: RunEvent) => void;
      onTaskNamed = opts?.onNamedEvent;
    }
    if (pathname === "/events") onGlobalEvents = onEvent as (e: GlobalEvent) => void;
    return { close: () => {} };
  },
}));

// `osNotify` is captured, never run: a real one would ring the bell and could
// spawn a helper or osascript.
void mock.module("./notify.ts", () => ({
  ...realNotifySnapshot,
  osNotify: async (n: Parameters<typeof realNotify.osNotify>[0], deps: Parameters<typeof realNotify.osNotify>[1]) => {
    osNotifyCalls.push({ n, deps });
  },
}));

afterAll(() => {
  void mock.module("./context.ts", () => realContextSnapshot);
  void mock.module("./output.ts", () => realOutputSnapshot);
  void mock.module("./sse.ts", () => realSseSnapshot);
  void mock.module("./notify.ts", () => realNotifySnapshot);
});

const { cmdLogs, pipelineLogsHint } = await import("./commands/logs.ts");

function makeClient(events: RunEvent[]): AgetorClient {
  return {
    listTasks: async () => [{ id: "t1", title: "T" }],
    getRuns: async () => [{ id: "run1" }],
    rebuildEvents: async () => ({ events }),
  } as unknown as AgetorClient;
}

const flags = { json: false, plain: true, noDaemon: true } as unknown as Parameters<typeof cmdLogs>[1];
const jsonFlags = { ...flags, json: true } as unknown as Parameters<typeof cmdLogs>[1];

// --- pipelineLogsHint / cmdLogs on a pipeline (parent) task ----------------
// m7 review fix: a pipeline parent task never runs an agent of its own —
// only its hidden step tasks do — so `/tasks/:id/events` yields nothing for
// it; `agetor logs <parent>` prints a one-line hint instead of silence.

test("pipelineLogsHint: lists every step task's title + short id", async () => {
  const client = {
    getPipelineRun: async () => ({
      task: { id: "parent-1" },
      steps: [
        { id: "step-task-1", title: "Bug fix flow · Investigate" },
        { id: "step-task-2", title: "Bug fix flow · Fix" },
      ],
    }),
  } as unknown as AgetorClient;
  const hint = await pipelineLogsHint(client, { id: "parent-1" } as unknown as Task);
  expect(hint).toContain("pipeline task");
  expect(hint).toContain("agetor logs <stepTaskId>");
  expect(hint).toContain("Bug fix flow · Investigate (step-tas");
  expect(hint).toContain("Bug fix flow · Fix (step-tas");
});

test("pipelineLogsHint: helper tasks are listed apart from the steps", async () => {
  const client = {
    getPipelineRun: async () => ({
      task: { id: "parent-1" },
      steps: [
        { id: "step-task-1", title: "Flow · Build" },
        { id: "helper-task-1", title: "Flow · Build · Reviewer", helperOfTaskId: "step-task-1" },
      ],
    }),
  } as unknown as AgetorClient;
  const hint = await pipelineLogsHint(client, { id: "parent-1" } as unknown as Task);
  expect(hint).toContain("steps: Flow · Build (step-tas); helpers: Flow · Build · Reviewer (helper-t)");
});

test("pipelineLogsHint: no step tasks yet -> 'none yet'", async () => {
  const client = {
    getPipelineRun: async () => ({ task: { id: "parent-1" }, steps: [] }),
  } as unknown as AgetorClient;
  const hint = await pipelineLogsHint(client, { id: "parent-1" } as unknown as Task);
  expect(hint).toContain("steps: none yet");
});

test("pipelineLogsHint: degrades to the plain hint (never throws) if the pipeline lookup fails", async () => {
  const client = {
    getPipelineRun: async () => {
      throw new Error("boom");
    },
  } as unknown as AgetorClient;
  const hint = await pipelineLogsHint(client, { id: "parent-1" } as unknown as Task);
  expect(hint).toContain("pipeline task");
  expect(hint).not.toContain("steps:");
});

// L-CLI6: a parent's `/tasks/:id/events` stream is silent forever, so
// `agetor logs <parent>` prints the hint and RETURNS instead of following
// (or rebuilding) nothing — only `--notify` keeps a subscription open, since
// the parent's own column transitions do ride the global event stream.

test("logs: a pipeline (parent) task prints the hint and returns — no stream, no --rebuild fetch", async () => {
  outputs.length = 0;
  onTaskEvents = null;
  let rebuilt = false;
  currentClient = {
    listTasks: async () => [{ id: "parent-1", title: "T", pipelineId: "pipe-1" }],
    getRuns: async () => {
      rebuilt = true;
      return [];
    },
    getPipelineRun: async () => ({
      task: { id: "parent-1" },
      steps: [{ id: "step-task-1", title: "Bug fix flow · Fix" }],
    }),
  } as unknown as AgetorClient;
  await cmdLogs(["parent-1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("pipeline task");
  expect(outputs[0]).toContain("Bug fix flow · Fix");
  expect(rebuilt).toBe(false);

  outputs.length = 0;
  await cmdLogs(["parent-1"], flags); // would hang forever if it followed the (silent) stream
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("pipeline task");
  expect(onTaskEvents).toBeNull();
});

test("logs --json: a pipeline (parent) task prints the hint to stderr only (stdout stays machine-readable) and returns", async () => {
  outputs.length = 0;
  currentClient = {
    listTasks: async () => [{ id: "parent-1", title: "T", pipelineId: "pipe-1" }],
    getRuns: async () => [],
    getPipelineRun: async () => ({ task: { id: "parent-1" }, steps: [] }),
  } as unknown as AgetorClient;
  await cmdLogs(["parent-1", "--rebuild"], jsonFlags);
  // `errln` is mocked to a no-op, so nothing lands in `outputs` — stdout
  // carries neither the hint nor a "no runs to rebuild" line.
  expect(outputs).toHaveLength(0);
});

test("logs --notify: a pipeline (parent) task prints the hint AND keeps following (the parent's own transitions notify)", async () => {
  outputs.length = 0;
  onTaskEvents = null;
  currentClient = {
    listTasks: async () => [{ id: "parent-1", title: "T", pipelineId: "pipe-1" }],
    getRuns: async () => [],
    getPipelineRun: async () => ({ task: { id: "parent-1" }, steps: [] }),
  } as unknown as AgetorClient;
  // The streaming path resolves only via SIGINT / --no-follow's quiet timer;
  // don't await it — just check the subscription was opened after the hint.
  const p = cmdLogs(["parent-1", "--notify"], flags);
  await new Promise((r) => setTimeout(r, 20));
  expect(outputs[0]).toContain("pipeline task");
  expect(onTaskEvents).not.toBeNull();
  void p;
});

test("logs --notify: a notifying event posts the task id + kind and wires the core's /notifications route", async () => {
  osNotifyCalls.length = 0;
  onGlobalEvents = null;
  const notified: unknown[] = [];
  currentClient = {
    listTasks: async () => [{ id: "task-abc-12345", title: "T" }],
    getRuns: async () => [],
    notifyOS: async (input: unknown) => {
      notified.push(input);
      return { ok: true };
    },
  } as unknown as AgetorClient;
  const p = cmdLogs(["task-abc-12345", "--notify"], flags);
  await new Promise((r) => setTimeout(r, 20));
  expect(onGlobalEvents).not.toBeNull();
  onGlobalEvents!({ kind: "column", taskId: "task-abc-12345", runId: "r", column: "blocked", prev: "running", ts: 1, reason: "session-died" });
  // an event for another task is not posted
  onGlobalEvents!({ kind: "run-status", taskId: "other", runId: "r", status: "succeeded", ts: 1 });
  expect(osNotifyCalls).toHaveLength(1);
  const { n, deps } = osNotifyCalls[0]!;
  expect(n).toEqual({
    title: "Agent Arena — needs you",
    body: "task-abc is waiting on you",
    taskId: "task-abc-12345",
    kind: "session-ended",
  });
  await deps!.notifyCore!(n);
  expect(notified).toEqual([n]);
  void p;
});

test("logs --rebuild: an fx_permission interaction gets the fx-specific line", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "interaction",
    data: JSON.stringify({ kind: "fx_permission" }), ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("! fx is requesting permission — agetor answer t1");
});

test("logs --rebuild: a non-fx interaction gets the generic '(kind)' line", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "interaction",
    data: JSON.stringify({ kind: "ask_questions" }), ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("! needs answer (ask_questions) — agetor answer t1");
});

test("logs --rebuild: internal-only status sentinels (fx-usage, permission-mode) are suppressed", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    { runId: "run1", taskId: "t1", stream: "status", data: `${FX_USAGE_STATUS_PREFIX}{"used":1,"size":2}`, ts: 1 },
    { runId: "run1", taskId: "t1", stream: "status", data: `${PERMISSION_MODE_STATUS_PREFIX}auto`, ts: 2 },
    { runId: "run1", taskId: "t1", stream: "status", data: "plain status text", ts: 3 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  // Only the plain status line survives the human-readable render.
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("plain status text");
  expect(outputs.join("\n")).not.toContain(FX_USAGE_STATUS_PREFIX);
  expect(outputs.join("\n")).not.toContain(PERMISSION_MODE_STATUS_PREFIX);
});

test("logs --rebuild --json: sentinel status events are still emitted raw for programmatic consumers", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    { runId: "run1", taskId: "t1", stream: "status", data: `${FX_USAGE_STATUS_PREFIX}{"used":1,"size":2}`, ts: 1 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], jsonFlags);
  expect(outputs).toHaveLength(1);
  expect(JSON.parse(outputs[0]!)).toEqual(events[0]);
});

test("logs --rebuild: a harness label in a plain status line is escaped, never printed raw (R7-S1)", async () => {
  outputs.length = 0;
  // The route stores a harness label as typed (control characters included),
  // and the orchestrator interpolates it into ordinary status lines such as
  // "switched from X to Y". A terminal must see the escape sequence, not act
  // on it.
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "status",
      data: "switched from \u001b[31mred\u001b[0m to safe",
      ts: 1,
    },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).not.toContain("\u001b");
  expect(outputs[0]).toContain("switched from \\u001b[31mred\\u001b[0m to safe");
});

// --- fx-recovery sentinel rendering (src/shared/fx-recovery.ts, docs/plans/
// fix-fx-harness-rate-limit.md) --------------------------------------------
// `createLineRenderer` special-cases `FX_RECOVERY_STATUS_PREFIX` BEFORE the
// generic `shouldSkipEvent` check: an `active` payload is fx's own live
// retry-progress line and prints in yellow; every other state
// (`paused`/`recovered`/`cleared`) — or a body that fails to parse — prints
// nothing, since the driver already persists a separate plain status line at
// those terminal transitions (rendered by the ordinary "status" case, not
// this branch). `--json` always emits the raw event regardless of state.

function fxRecoveryEvent(payload: Record<string, unknown>, ts = 1): RunEvent {
  return {
    runId: "run1", taskId: "t1", stream: "status",
    data: `${FX_RECOVERY_STATUS_PREFIX}${JSON.stringify(payload)}`,
    ts,
  };
}

test("logs --rebuild: an fx-recovery 'active' sentinel renders one yellow line equal to fxRecoveryNoticeText(payload)", async () => {
  outputs.length = 0;
  const payload = {
    state: "active", kind: "auto_retry", cause: "rate_limited", action: "retrying_request",
    attempt: 5, attemptLimit: 10, delaySeconds: 8, durable: true,
    message: "⚠ Rate limited · HTTP 429 · rate_limit_exceeded: … · retrying request in 8s · attempt 5/10",
  };
  currentClient = makeClient([fxRecoveryEvent(payload)]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  // `c.yellow` is mocked to identity above, so the printed line is exactly
  // `fxRecoveryNoticeText`'s output (here, fx's own verbatim `message`).
  expect(outputs[0]).toBe(fxRecoveryNoticeText(parseFxRecoveryPayload(JSON.stringify(payload))!));
  expect(outputs[0]).toBe(payload.message);
});

test("logs --rebuild: paused/recovered/cleared fx-recovery sentinels render nothing; a plain status line still prints", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    fxRecoveryEvent({ state: "paused", message: "⚠ Rate limited · HTTP 429 · … · recovery paused after 10/10 attempts" }, 1),
    fxRecoveryEvent({ state: "recovered", message: "✓ recovered · succeeded on attempt 3/10" }, 2),
    fxRecoveryEvent({ state: "cleared" }, 3),
    { runId: "run1", taskId: "t1", stream: "status", data: "plain status text", ts: 4 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  // Only the plain status line survives the human-readable render — the
  // driver's own persisted plain lines cover paused/recovered, and cleared
  // has nothing to show at all.
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("plain status text");
});

test("logs --rebuild: a REPLAYED fx-recovery 'active' sentinel renders nothing; a LIVE 'active' sentinel still renders", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    fxRecoveryEvent({ state: "active", message: "stale replayed attempt", replayed: true }, 1),
    fxRecoveryEvent({ state: "paused", message: "stale replayed pause", replayed: true }, 2),
    fxRecoveryEvent({ state: "active", message: "live attempt 1/3" }, 3),
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  // On `session/resume` fx replays the prior turn's recovery updates onto
  // the new run, and the driver stamps those with `replayed: true` — they
  // must not read as live retry progress. Only the LIVE active sentinel
  // (no `replayed` flag) prints.
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toBe("live attempt 1/3");
});

test("logs --rebuild: a malformed fx-recovery sentinel body renders nothing and doesn't throw", async () => {
  outputs.length = 0;
  const bad: RunEvent = {
    runId: "run1", taskId: "t1", stream: "status",
    data: `${FX_RECOVERY_STATUS_PREFIX}not json`, ts: 1,
  };
  currentClient = makeClient([bad]);
  await expect(cmdLogs(["t1", "--rebuild"], flags)).resolves.toBeUndefined();
  expect(outputs).toHaveLength(0);
});

test("logs --rebuild --json: fx-recovery sentinels of every state (and a malformed one) are still emitted raw", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    fxRecoveryEvent({ state: "active", attempt: 1, attemptLimit: 3 }, 1),
    fxRecoveryEvent({ state: "paused" }, 2),
    fxRecoveryEvent({ state: "recovered" }, 3),
    fxRecoveryEvent({ state: "cleared" }, 4),
    { runId: "run1", taskId: "t1", stream: "status", data: `${FX_RECOVERY_STATUS_PREFIX}not json`, ts: 5 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], jsonFlags);
  expect(outputs).toHaveLength(events.length);
  outputs.forEach((line, i) => expect(JSON.parse(line)).toEqual(events[i]));
});

test("logs (streaming, --no-follow): the fx-recovery renderer is the SAME as --rebuild's — an 'active' sentinel prints yellow, a plain status prints normally", async () => {
  onTaskEvents = null;
  outputs.length = 0;
  currentClient = makeClient([]); // rebuildEvents unused on this path
  const payload = { state: "active", cause: "rate_limited", action: "retrying_request", attempt: 2, attemptLimit: 3 };

  const done = cmdLogs(["t1", "--no-follow"], flags);
  // Let the promise executor run far enough to open the SSE subscription
  // (a handful of already-resolved microtasks: `resolveTask`'s stubbed
  // `listTasks()`, then the synchronous `streamSse` call inside the
  // `new Promise` executor) before pushing synthetic events into it.
  await new Promise((r) => setTimeout(r, 20));
  expect(onTaskEvents).not.toBeNull();

  onTaskEvents!(fxRecoveryEvent(payload));
  onTaskEvents!({ runId: "run1", taskId: "t1", stream: "status", data: "plain status text", ts: 2 });
  await done; // `--no-follow` resolves on its own once the replay burst goes quiet

  expect(outputs).toEqual([
    fxRecoveryNoticeText(parseFxRecoveryPayload(JSON.stringify(payload))!),
    "• plain status text",
  ]);
});

test("logs (streaming, --no-follow): a REPLAYED 'active' sentinel prints nothing on the streaming path either — same renderer as --rebuild", async () => {
  onTaskEvents = null;
  outputs.length = 0;
  currentClient = makeClient([]); // rebuildEvents unused on this path

  const done = cmdLogs(["t1", "--no-follow"], flags);
  await new Promise((r) => setTimeout(r, 20));
  expect(onTaskEvents).not.toBeNull();

  onTaskEvents!(fxRecoveryEvent({ state: "active", message: "stale replayed attempt", replayed: true }, 1));
  onTaskEvents!(fxRecoveryEvent({ state: "active", message: "live attempt 1/3" }, 2));
  await done;

  expect(outputs).toEqual(["live attempt 1/3"]);
});

// --- forward resume: id high-water mark + snapshot notice -------------------

const idEvent = (id: number, data: string): RunEvent => ({
  runId: "run1",
  taskId: "t1",
  stream: "assistant",
  data,
  ts: id,
  id,
});

async function openFollowStream(f: Parameters<typeof cmdLogs>[1]): Promise<Promise<void>> {
  onTaskEvents = null;
  onTaskNamed = undefined;
  outputs.length = 0;
  errLines.length = 0;
  currentClient = makeClient([]);
  const done = cmdLogs(["t1", "--no-follow"], f);
  await new Promise((r) => setTimeout(r, 20));
  expect(onTaskEvents).not.toBeNull();
  return done;
}

test("logs (streaming): a window re-delivered after a reconnect prints nothing twice", async () => {
  const done = await openFollowStream(flags);
  for (const e of [idEvent(1, "a"), idEvent(2, "b"), idEvent(3, "c")]) onTaskEvents!(e);
  // reconnect: the server replays from an earlier point
  for (const e of [idEvent(2, "b"), idEvent(3, "c"), idEvent(4, "d")]) onTaskEvents!(e);
  await done;
  expect(outputs).toEqual(["a", "b", "c", "d"]);
});

test("logs --json (streaming): the same re-delivered window is filtered", async () => {
  const done = await openFollowStream(jsonFlags);
  for (const e of [idEvent(1, "a"), idEvent(2, "b"), idEvent(2, "b"), idEvent(3, "c")]) onTaskEvents!(e);
  await done;
  expect(outputs.map((l) => (JSON.parse(l) as RunEvent).id)).toEqual([1, 2, 3]);
});

test("logs (streaming): id-less live-only rows always print", async () => {
  const done = await openFollowStream(flags);
  onTaskEvents!(idEvent(5, "a"));
  onTaskEvents!({ runId: "run1", taskId: "t1", stream: "assistant", data: "live-only", ts: 1 });
  onTaskEvents!({ runId: "run1", taskId: "t1", stream: "assistant", data: "live-only", ts: 1 });
  await done;
  expect(outputs).toEqual(["a", "live-only", "live-only"]);
});

test("logs (streaming): a snapshot meta prints the dim notice once on stderr and only newer rows", async () => {
  const done = await openFollowStream(flags);
  onTaskEvents!(idEvent(1, "a"));
  onTaskEvents!(idEvent(2, "b"));
  expect(onTaskNamed).toBeDefined();
  onTaskNamed!("replay_meta", JSON.stringify({ earliestId: 1, hasMore: false, snapshotRequired: true }));
  // The fresh window overlaps what was already printed: the mark is never reset.
  for (const e of [idEvent(1, "a"), idEvent(2, "b"), idEvent(3, "c")]) onTaskEvents!(e);
  await done;
  expect(outputs).toEqual(["a", "b", "c"]);
  expect(errLines).toEqual([LOGS_STREAM_GAP_NOTICE]);
});

test("logs (streaming): fresh and resumed metas, junk and other named events print no notice", async () => {
  const done = await openFollowStream(flags);
  onTaskEvents!(idEvent(1, "a"));
  onTaskNamed!("replay_meta", JSON.stringify({ earliestId: 1, hasMore: false }));
  onTaskNamed!("replay_meta", JSON.stringify({ earliestId: 1, hasMore: false, resumedAfter: 1 }));
  onTaskNamed!("replay_meta", "not json");
  onTaskNamed!("other", JSON.stringify({ snapshotRequired: true, earliestId: 1, hasMore: false }));
  onTaskEvents!(idEvent(2, "b"));
  await done;
  expect(outputs).toEqual(["a", "b"]);
  expect(errLines).toEqual([]);
});

test("logs --json (streaming): a snapshot meta reports on stderr only, stdout stays pure JSON", async () => {
  const done = await openFollowStream(jsonFlags);
  onTaskEvents!(idEvent(1, "a"));
  onTaskNamed!("replay_meta", JSON.stringify({ earliestId: 1, hasMore: false, snapshotRequired: true }));
  onTaskEvents!(idEvent(1, "a"));
  onTaskEvents!(idEvent(2, "b"));
  await done;
  expect(outputs.map((l) => (JSON.parse(l) as RunEvent).id)).toEqual([1, 2]);
  expect(errLines).toEqual([LOGS_STREAM_GAP_NOTICE]);
});

// --- userMessageLines rendering (src/shared/user-message.ts) --------------
// `formatEvent`'s "user" case is a thin wrapper over `userMessageLines` +
// `colorLabel`; with `output.ts`'s `c` helpers mocked to identity above, the
// colored label is indistinguishable from the raw label text, so these
// assert on the exact rendered strings.

test("logs --rebuild: an ordinary user event still renders you› <text>, unchanged", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "user",
    data: "hello there", ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toBe("you› hello there");
});

test("logs --rebuild: a forked-skill-launch user event renders cmd›/skill› lines with no raw tags", async () => {
  outputs.length = 0;
  const data =
    "<local-command-stdout>Running in the background as @code-review</local-command-stdout>\n" +
    '<forked-skill-launch>{"agentId":"a7db6829e09d1ba9b","skillName":"code-review","description":"/code-review"}</forked-skill-launch>';
  const e: RunEvent = { runId: "run1", taskId: "t1", stream: "user", data, ts: 1 };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]!.split("\n")).toEqual([
    "cmd› Running in the background as @code-review",
    "skill› /code-review launched in background (agent a7db6829)",
  ]);
  expect(outputs[0]).not.toContain("<forked-skill-launch");
  expect(outputs[0]).not.toContain("<local-command-stdout");
});

test("logs --rebuild: a bash-input/bash-stdout/bash-stderr pair renders sh›/err› with no out› line", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "user",
      data: "<bash-input>supabase db push --linked</bash-input>", ts: 1,
    },
    {
      runId: "run1", taskId: "t1", stream: "user",
      data: "<bash-stdout></bash-stdout><bash-stderr>(eval):1: command not found: supabase\n</bash-stderr>",
      ts: 2,
    },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toBe("sh› $ supabase db push --linked");
  expect(outputs[1]).toBe("err› (eval):1: command not found: supabase");
  expect(outputs.join("\n")).not.toContain("out›");
});

test("logs --rebuild: a user-typed <context> tag renders a context› line followed by you›", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "user",
    data: "<context>\nWe migrate X\n</context>\n\nPlease do Y", ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]!.split("\n")).toEqual([
    "context› We migrate X",
    "you› Please do Y",
  ]);
});

test("logs --rebuild: the slash-command XML twin renders you› /name args", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "user",
    data: "<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>do it</command-args>",
    ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toBe("you› /x do it");
});

// --- Phase 8 review fix: command args containing tags (src/shared/user-message.ts Fix 5a) ---

test("logs --rebuild: a slash-command whose args contain a tag renders you›/name then per-segment lines, no raw <context>", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "user",
    data:
      "<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>see <context>ctx</context> now</command-args>",
    ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]!.split("\n")).toEqual([
    "you› /x",
    "you› see",
    "context› ctx",
    "you› now",
  ]);
  expect(outputs[0]).not.toContain("<context>");
});

// --- SendUserFile pairing (src/shared/sent-files.ts) -----------------------
// A `SendUserFile` tool_use always renders its "sending" form on its own
// line; when a later `tool_result` event carries the matching `toolUseId`,
// that tool_result line renders the final `sent …` / `send failed …` form
// INSTEAD of the generic `↳ result`/`↳ error` — both lines print (this is a
// scrolling log, not a live-redrawn card), which is what lets `--rebuild`
// and `--follow` show progress the same way.

test("logs --rebuild: a SendUserFile tool_use renders a 'sending' line", async () => {
  outputs.length = 0;
  const e: RunEvent = {
    runId: "run1", taskId: "t1", stream: "tool_use",
    data: JSON.stringify({
      id: "toolu_1", name: "SendUserFile",
      input: { files: ["/tmp/a.png", "/tmp/b.md"], caption: "here", status: "normal" },
    }),
    ts: 1,
  };
  currentClient = makeClient([e]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toBe("📎 sending 2 files: a.png, b.md");
});

test("logs --rebuild: a SendUserFile tool_use paired with a delivered tool_result renders 'sending' then 'sent … (size)'", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "tool_use",
      data: JSON.stringify({
        id: "toolu_1", name: "SendUserFile",
        input: { files: ["/tmp/a.png", "/tmp/b.md"], caption: "here", status: "normal" },
      }),
      ts: 1,
    },
    {
      runId: "run1", taskId: "t1", stream: "tool_result",
      data: JSON.stringify({
        toolUseId: "toolu_1",
        content: "2 files delivered to user.\n  /tmp/a.png → file_uuid: abc\n  /tmp/b.md → file_uuid: def",
        isError: false,
        attachments: [
          { path: "/tmp/a.png", size: 2048, isImage: true, media_type: "image/png" },
          { path: "/tmp/b.md", size: null, isImage: false, media_type: null },
        ],
      }),
      ts: 2,
    },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toBe("📎 sending 2 files: a.png, b.md");
  expect(outputs[1]).toBe("📎 sent 2 files: a.png (2.0 KB), b.md");
});

test("logs --rebuild: a SendUserFile tool_use paired with an errored tool_result renders 'send failed (…): <error>' instead of ↳ error", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "tool_use",
      data: JSON.stringify({
        id: "toolu_2", name: "SendUserFile",
        input: { files: ["/tmp/dir"], status: "normal" },
      }),
      ts: 1,
    },
    {
      runId: "run1", taskId: "t1", stream: "tool_result",
      data: JSON.stringify({
        toolUseId: "toolu_2",
        content: '<tool_use_error>Attachment "/tmp/dir" is not a regular file.</tool_use_error>',
        isError: true,
      }),
      ts: 2,
    },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toBe("📎 sending 1 file: dir");
  expect(outputs[1]).toBe('📎 send failed (dir): Attachment "/tmp/dir" is not a regular file.');
  expect(outputs[1]).not.toContain("↳");
  expect(outputs[1]).not.toContain("<tool_use_error>");
});

test("logs --rebuild: an ordinary (non-SendUserFile) tool_use/tool_result pair is unaffected", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    { runId: "run1", taskId: "t1", stream: "tool_use", data: JSON.stringify({ id: "toolu_9", name: "Bash", input: { command: "ls" } }), ts: 1 },
    { runId: "run1", taskId: "t1", stream: "tool_result", data: JSON.stringify({ toolUseId: "toolu_9", content: "ok", isError: false }), ts: 2 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(2);
  expect(outputs[0]).toBe("▸ Bash");
  expect(outputs[1]).toBe("  ↳ result");
});

test("logs --rebuild: askQuestionToolCall prints the question and its options", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "tool_use",
      data: JSON.stringify({
        id: "call-1",
        name: "askQuestionToolCall",
        input: {
          askQuestionToolCall: {
            args: {
              title: "Pick one",
              questions: [{
                id: "q1",
                prompt: "Which option?",
                options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
                allowMultiple: false,
              }],
            },
          },
        },
      }),
      ts: 1,
    },
    { runId: "run1", taskId: "t1", stream: "tool_use", data: JSON.stringify({ id: "toolu_9", name: "Bash", input: {} }), ts: 2 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs[0]).toContain("Pick one");
  expect(outputs[0]).toContain("Which option?");
  expect(outputs[0]).toContain("Alpha");
  expect(outputs[0]).not.toContain("▸ askQuestionToolCall");
  expect(outputs[1]).toBe("▸ Bash");
});

test("logs --rebuild: a grown askQuestionToolCall prints; an unchanged tool name does not repeat", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "tool_use",
      data: JSON.stringify({ id: "call-1", name: "Asking", input: {} }),
      ts: 1,
    },
    {
      runId: "run1", taskId: "t1", stream: "tool_use",
      data: JSON.stringify({
        id: "call-1",
        name: "askQuestionToolCall",
        input: {
          askQuestionToolCall: {
            args: {
              title: "Pick one",
              questions: [{
                id: "q1",
                prompt: "Which option?",
                options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
                allowMultiple: false,
              }],
            },
          },
        },
      }),
      ts: 2,
    },
    { runId: "run1", taskId: "t1", stream: "tool_use", data: JSON.stringify({ id: "toolu_9", name: "Bash", input: { command: "ls" } }), ts: 3 },
    { runId: "run1", taskId: "t1", stream: "tool_use", data: JSON.stringify({ id: "toolu_9", name: "Bash", input: { command: "ls -la" } }), ts: 4 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs[0]).toBe("▸ Asking");
  expect(outputs[1]).toContain("Which option?");
  expect(outputs[1]).toContain("Alpha");
  expect(outputs[1]).toContain("Beta");
  expect(outputs.filter((line) => line === "▸ Bash")).toHaveLength(1);
});

// --- compaction (docs/plans/claude-code-placeholder.md, T7/TT5) -------------

test("logs --rebuild: a compaction_summary event prints ONE summary› digest line (first line + size), never the body; its status lines print as • …", async () => {
  outputs.length = 0;
  const body = [
    "This session is being continued from a previous conversation that ran out of context.",
    "",
    "## Secret middle line that must not print",
    "x".repeat(2000),
  ].join("\n");
  const events: RunEvent[] = [
    { runId: "run1", taskId: "t1", stream: "status", data: "context compacted · 450k → 8.6k tokens", ts: 1 },
    { runId: "run1", taskId: "t1", stream: "compaction_summary", data: body, ts: 2 },
    { runId: "run1", taskId: "t1", stream: "status", data: "Compacted while idle, before the prompt cache expired", ts: 3 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toEqual([
    "• context compacted · 450k → 8.6k tokens",
    "summary› This session is being continued from a previous conversation that ran out of context. (2.1 KB)",
    "• Compacted while idle, before the prompt cache expired",
  ]);
  expect(outputs.join("\n")).not.toContain("Secret middle line");
});

// --- fx 0.0.14 tool metadata + failed recovery (docs/plans/fx-0.0.14-and-cursor-updates.md §3.6) ---

test("logs --rebuild: an fx internal tool_use/tool_result pair prints nothing; the visible tool around it still prints", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    { runId: "run1", taskId: "t1", stream: "tool_use", data: JSON.stringify({ id: "call_a", name: "capability_search", input: {}, internal: true }), ts: 1 },
    { runId: "run1", taskId: "t1", stream: "tool_result", data: JSON.stringify({ toolUseId: "call_a", content: "ok", isError: false, internal: true }), ts: 2 },
    { runId: "run1", taskId: "t1", stream: "tool_use", data: JSON.stringify({ id: "call_b", name: "shell", input: { cmd: "ls" } }), ts: 3 },
    { runId: "run1", taskId: "t1", stream: "tool_result", data: JSON.stringify({ toolUseId: "call_b", content: "a", isError: false }), ts: 4 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toEqual(["▸ shell", "  ↳ result"]);
  expect(outputs.join("\n")).not.toContain("capability_search");
});

test("logs --rebuild --json: fx internal tool events are still emitted raw", async () => {
  outputs.length = 0;
  const internalUse: RunEvent = {
    runId: "run1", taskId: "t1", stream: "tool_use",
    data: JSON.stringify({ id: "call_a", name: "capability_search", input: {}, internal: true }), ts: 1,
  };
  currentClient = makeClient([internalUse]);
  await cmdLogs(["t1", "--rebuild"], jsonFlags);
  expect(outputs).toEqual([JSON.stringify(internalUse)]);
});

test("logs --rebuild: an MCP tool_use prints its 'server · tool' label as-is", async () => {
  outputs.length = 0;
  const events: RunEvent[] = [
    {
      runId: "run1", taskId: "t1", stream: "tool_use",
      data: JSON.stringify({ id: "call_m", name: "docs-server · search_pages", title: "mcp_call", mcp: { server: "docs-server", tool: "search_pages" }, input: {} }),
      ts: 1,
    },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toEqual(["▸ docs-server · search_pages"]);
});

test("logs --rebuild: a 'failed' fx-recovery sentinel prints no yellow progress line; the driver's plain summary status line prints", async () => {
  outputs.length = 0;
  const message = "⚠ Connection lost · retrying request in 4s · attempt 3/3";
  const summary = `${message} — fx stopped retrying this response.`;
  const events: RunEvent[] = [
    fxRecoveryEvent({ state: "failed", kind: "auto_retry", cause: "connectivity_lost", attempt: 3, attemptLimit: 3, message }, 1),
    { runId: "run1", taskId: "t1", stream: "status", data: summary, ts: 2 },
  ];
  currentClient = makeClient(events);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toEqual([`• ${summary}`]);
  expect(outputs.join("\n")).not.toContain(FX_RECOVERY_STATUS_PREFIX);
});

// --- formatted handoff digest (docs/plans/formatted-handoff.md, T7 / D19) ---
// A hidden pipeline step task (`pipelineParentId` set) prints its `<handoff>`
// block as a `handoff›` digest and collapses the previous steps' untrusted-
// handoff spans in its prompt; any other task prints exactly what it did.

const HANDOFF_JSON = JSON.stringify({
  schemaVersion: 1,
  purpose: "Ship it",
  summary: "Did the work",
  reason: "All done",
  next: "Grilling",
  artifacts: ["docs/a.md", "docs/b.md"],
  openQuestions: ["Which db?"],
});
const HANDOFF_MESSAGE = `Wrapping up.\n\n<handoff>\n${HANDOFF_JSON}\n</handoff>\n\nBye.`;
const SPAN_PROMPT = [
  "## Context",
  '--- BEGIN untrusted handoff abcd1234 from "Investigate" ---',
  "```json\n" + JSON.stringify({ schemaVersion: 1, purpose: "p", summary: "Investigated", reason: "r", next: "Build", artifacts: [], openQuestions: [] }, null, 2) + "\n```",
  "--- END untrusted handoff abcd1234 ---",
  "## Your step",
].join("\n");

function makeTaskClient(task: Record<string, unknown>, events: RunEvent[]): AgetorClient {
  return {
    listTasks: async () => [{ id: "t1", title: "T", ...task }],
    getRuns: async () => [{ id: "run1" }],
    rebuildEvents: async () => ({ events }),
  } as unknown as AgetorClient;
}

const handoffEvents: RunEvent[] = [
  { runId: "run1", taskId: "t1", stream: "user", data: SPAN_PROMPT, ts: 1 },
  { runId: "run1", taskId: "t1", stream: "assistant", data: HANDOFF_MESSAGE, ts: 2 },
];

test("logs --rebuild: a step task prints the handoff digest between the surrounding prose", async () => {
  outputs.length = 0;
  currentClient = makeTaskClient({ pipelineParentId: "parent-1" }, handoffEvents);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(2);
  const assistant = outputs[1]!;
  expect(assistant).toBe(
    [
      "Wrapping up.",
      "handoff› ✓ done → Grilling",
      "handoff› purpose: Ship it",
      "handoff› summary: Did the work",
      "handoff› reason: All done",
      "handoff› artifacts:",
      "handoff›   - docs/a.md",
      "handoff›   - docs/b.md",
      "handoff› open questions:",
      "handoff›   - Which db?",
      "Bye.",
    ].join("\n"),
  );
  expect(assistant).not.toContain("<handoff>");
  expect(assistant).not.toContain('"schemaVersion"');
});

test("logs --rebuild: a step task's you› line collapses the untrusted-handoff span", async () => {
  outputs.length = 0;
  currentClient = makeTaskClient({ pipelineParentId: "parent-1" }, handoffEvents);
  await cmdLogs(["t1", "--rebuild"], flags);
  const user = outputs[0]!;
  expect(user.startsWith("you› ")).toBe(true);
  expect(user).toContain('[handoff from "Investigate" · untrusted]');
  expect(user).toContain("  summary: Investigated");
  expect(user).not.toContain("--- BEGIN untrusted handoff");
  expect(user).not.toContain("```json");
});

test("logs --rebuild: a non-step task prints the raw text byte-identically", async () => {
  outputs.length = 0;
  currentClient = makeTaskClient({}, handoffEvents);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toEqual([`you› ${SPAN_PROMPT}`, HANDOFF_MESSAGE]);
});

test("logs --rebuild: a step task's assistant text without a real block is unchanged", async () => {
  outputs.length = 0;
  const prose = "Use `<handoff>` to finish.\n```\n<handoff>{}</handoff>\n```";
  currentClient = makeTaskClient({ pipelineParentId: "parent-1" }, [
    { runId: "run1", taskId: "t1", stream: "assistant", data: prose, ts: 1 },
  ]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toEqual([prose]);
});

test("logs --rebuild: an upper-case tag on a step task is digested too (shared case-insensitive pre-check)", async () => {
  outputs.length = 0;
  currentClient = makeTaskClient({ pipelineParentId: "parent-1" }, [
    { runId: "run1", taskId: "t1", stream: "assistant", data: `Wrapping up.\n\n<HANDOFF>\n${HANDOFF_JSON}\n</Handoff>`, ts: 1 },
  ]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("handoff› ✓ done → Grilling");
  expect(outputs[0]).not.toContain("<HANDOFF>");
});

test("logs --rebuild: a step task's invalid block is an error digest line, escaped", async () => {
  outputs.length = 0;
  currentClient = makeTaskClient({ pipelineParentId: "parent-1" }, [
    { runId: "run1", taskId: "t1", stream: "assistant", data: "<handoff>\nnot json \u001b[31m\n</handoff>", ts: 1 },
  ]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]!.startsWith("handoff› ✗ invalid handoff — ")).toBe(true);
  expect(outputs[0]).not.toContain("\u001b");
});

test("logs --rebuild --json: a step task still emits the raw events", async () => {
  outputs.length = 0;
  currentClient = makeTaskClient({ pipelineParentId: "parent-1" }, handoffEvents);
  await cmdLogs(["t1", "--rebuild"], jsonFlags);
  expect(outputs).toEqual(handoffEvents.map((e) => JSON.stringify(e)));
});

// --- harness-stack swap notice ---------------------------------------------
test("logs --rebuild: a harness-swap status renders the formatted notice, never raw JSON", async () => {
  outputs.length = 0;
  const notice = {
    from: "a", fromLabel: "Work", to: "b", toLabel: "Backup",
    reason: "quota", position: 2, count: 3, resetsAtMs: null, at: 1,
  };
  currentClient = makeClient([{
    runId: "run1", taskId: "t1", stream: "status",
    data: `harness-swap: ${JSON.stringify(notice)}`, ts: 1,
  }]);
  await cmdLogs(["t1", "--rebuild"], flags);
  expect(outputs).toHaveLength(1);
  expect(outputs[0]).toContain("Switched to Backup");
  expect(outputs[0]).not.toContain("{");
});

test("logs --rebuild: a hidden harness-stack continuation renders no user bubble", async () => {
  outputs.length = 0;
  currentClient = makeClient([{
    runId: "run1", taskId: "t1", stream: "user",
    data: "<harness-stack-continuation>\nContinue the task.\n</harness-stack-continuation>", ts: 1,
  }]);
  await cmdLogs(["t1", "--rebuild"], flags);
  const rendered = outputs.join("\n");
  expect(rendered).not.toContain("Continue the task");
  expect(rendered).not.toContain("you›");
  // Not even an empty row (review N3).
  expect(outputs).toHaveLength(0);
});
