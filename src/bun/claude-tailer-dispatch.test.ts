// POSIX-only test suite (temp files and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv } from "./test-data-dir.ts";

// The tailer imports db.ts, which opens its sqlite connection at module load: pin the data dir first.
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-tailer-dispatch-"));
afterAll(restoreEnv);

const { rebuildEventsFromJsonl, replayJsonlLines } = await import("./claude-session-tailer.ts");

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: a `user` line's permissionMode fallback shares the same emit-on-change dedup tracker as the `system`/`permission-mode` marker lines", async () => {
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-mode-user-fallback";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  const emitted: { stream: string; data: string }[] = [];
  state.lastChunk = (stream, data) => emitted.push({ stream, data });
  const statusChunks = () => emitted.filter((e) => e.stream === "status" && e.data.startsWith("permission-mode: "));

  // A `user` line reports "auto" first — nothing has announced it yet, so
  // this is a genuine change and must emit, and it advances the dedup tracker
  // (`lastAnnouncedPermissionMode`).
  __forTest.dispatchLine(state, JSON.stringify({
    type: "user", uuid: "u1", permissionMode: "auto", message: { content: "hi" },
  }));
  expect(statusChunks()).toEqual([{ stream: "status", data: "permission-mode: auto" }]);
  expect(state.lastAnnouncedPermissionMode).toBe("auto");

  // The dedicated marker line reporting the SAME mode right after is
  // suppressed — the `user` line already announced it.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "u2", permissionMode: "auto",
  }));
  expect(statusChunks()).toEqual([{ stream: "status", data: "permission-mode: auto" }]);
  expect(state.lastAnnouncedPermissionMode).toBe("auto");

  // A genuine change — the marker line reporting "plan" — still emits.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "permission-mode", uuid: "u3", permissionMode: "plan",
  }));
  expect(statusChunks()).toEqual([
    { stream: "status", data: "permission-mode: auto" },
    { stream: "status", data: "permission-mode: plan" },
  ]);
  expect(state.lastAnnouncedPermissionMode).toBe("plan");

  // A `user` line reporting the OLD mode ("auto") after that is a real change
  // as far as the tracker can tell (it is the journal's latest word), so it
  // announces again; the tracker follows the journal line by line.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "user", uuid: "u4", permissionMode: "auto", message: { content: "again" },
  }));
  expect(statusChunks().at(-1)).toEqual({ stream: "status", data: "permission-mode: auto" });
  expect(state.lastAnnouncedPermissionMode).toBe("auto");
  __forTest.uninstallSession(taskId);
});


test.skipIf(AGETOR_WINDOWS_SKIP)("system event updates state.lastAnnouncedPermissionMode (dispatchLine path)", async () => {
  // Use the test harness for SessionState since the watcher path needs a
  // real fs but we only care that dispatchLine routes the permissionMode
  // off `system` events into the tailer state.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-mode-track";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  expect(state.lastAnnouncedPermissionMode).toBeNull();
  __forTest.dispatchLine(
    state,
    JSON.stringify({ type: "system", permissionMode: "acceptEdits" }),
  );
  expect(state.lastAnnouncedPermissionMode).toBe("acceptEdits");
  // Subsequent permission-mode events overwrite.
  __forTest.dispatchLine(
    state,
    JSON.stringify({ type: "permission-mode", permissionMode: "auto" }),
  );
  expect(state.lastAnnouncedPermissionMode).toBe("auto");
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: repeated same-mode events emit one status chunk; a mode change emits a second", async () => {
  // End-to-end emit-on-change through the real dispatch path (mirrors the
  // spam scenario: claude journals a mode-bearing event at the start of
  // every turn). Three mode-bearing lines with distinct uuids so dedup
  // can't suppress them on its own — only the emit-on-change comparison
  // against the tailer's lastAnnouncedPermissionMode should.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-mode-emit-on-change";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  const emitted: { stream: string; data: string }[] = [];
  state.lastChunk = (stream, data) => emitted.push({ stream, data });

  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "mode-uuid-1", permissionMode: "auto",
  }));
  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "mode-uuid-2", permissionMode: "auto",
  }));
  const statusChunks = () => emitted.filter((e) => e.stream === "status" && e.data.startsWith("permission-mode: "));
  expect(statusChunks()).toEqual([{ stream: "status", data: "permission-mode: auto" }]);

  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "mode-uuid-3", permissionMode: "plan",
  }));
  expect(statusChunks()).toEqual([
    { stream: "status", data: "permission-mode: auto" },
    { stream: "status", data: "permission-mode: plan" },
  ]);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: replayed mode-bearing line rehydrates state without emitting, so the next genuinely-new same-mode line stays suppressed", async () => {
  // Guards the mirror-above-dedup invariant: on reattach, `seenLineUuids` is
  // pre-seeded from `run_events`, so the replayed line takes the dedup
  // early-return (no chunk emission) — but the permissionMode update runs
  // BEFORE that early-return, so the tracker is still rehydrated.
  // A later, genuinely-new line carrying the SAME mode must therefore also
  // stay suppressed, not spuriously re-emit because the tracker looked empty.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-mode-reattach-replay";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  const emitted: { stream: string; data: string }[] = [];
  state.lastChunk = (stream, data) => emitted.push({ stream, data });

  // Pre-seed the dedup set as boot reconciliation does for an already-persisted line.
  state.seenLineUuids.add("mode-uuid-replayed");
  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "mode-uuid-replayed", permissionMode: "auto",
  }));
  const statusChunks = () => emitted.filter((e) => e.stream === "status" && e.data.startsWith("permission-mode: "));
  expect(statusChunks()).toEqual([]);
  expect(state.lastAnnouncedPermissionMode).toBe("auto");

  // A brand-new line (not deduped) with the SAME mode must still be suppressed.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "mode-uuid-fresh", permissionMode: "auto",
  }));
  expect(statusChunks()).toEqual([]);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: already-seen end_turn still fires onEndOfTurn (reattach + crashed-before-status-update path)", async () => {
  // Reattach scenario where agetor died in the narrow window between persisting
  // the end_turn to `run_events` and updating the run row to `succeeded`. On
  // restart seenLineUuids is pre-seeded, so the replayed end_turn hits the
  // dedup path. It must STILL drive popEndOfTurn (via staging + firing on the
  // next non-continuation line) so the run row transitions. Without this the
  // run stays `running` (badge stuck "in progress") forever.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-end-turn-dedup-reattach";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  let endOfTurnFired = false;
  state.onEndOfTurn = () => { endOfTurnFired = true; };
  state.seenLineUuids.add("end-turn-uuid-1");

  const emitted: { stream: string; data: string }[] = [];
  state.lastChunk = (stream, data) => emitted.push({ stream, data });

  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant",
    uuid: "end-turn-uuid-1",
    message: { id: "msg-R", role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
  }));

  // Staged, not yet fired — needs a confirming next line.
  expect(endOfTurnFired).toBe(false);
  expect(state.pendingEndTurn?.messageId).toBe("msg-R");

  // Non-continuation line fires it.  emitBanner:false so no "turn complete" emitted.
  __forTest.dispatchLine(state, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000 }));
  expect(endOfTurnFired).toBe(true);
  // Prior process already emitted "turn complete" — no duplicate.
  expect(emitted.some((e) => e.data === "turn complete")).toBe(false);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: historical end_turn outside currentRunLineUuids does not fire onEndOfTurn", async () => {
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-end-turn-other-run";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  let endOfTurnFired = false;
  state.onEndOfTurn = () => { endOfTurnFired = true; };
  state.seenLineUuids.add("hist-end");
  state.currentRunLineUuids = new Set(["live-uuid"]);
  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant",
    uuid: "hist-end",
    message: { id: "msg-H", role: "assistant", content: [{ type: "text", text: "old" }], stop_reason: "end_turn" },
  }));
  __forTest.dispatchLine(state, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 10 }));
  expect(endOfTurnFired).toBe(false);
  expect(state.pendingEndTurn).toBeNull();
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: end_turn uuid in currentRunLineUuids still fires onEndOfTurn", async () => {
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-end-turn-this-run";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  let endOfTurnFired = false;
  state.onEndOfTurn = () => { endOfTurnFired = true; };
  state.seenLineUuids.add("live-end");
  state.currentRunLineUuids = new Set(["live-end"]);
  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant",
    uuid: "live-end",
    message: { id: "msg-L", role: "assistant", content: [{ type: "text", text: "now" }], stop_reason: "end_turn" },
  }));
  expect(endOfTurnFired).toBe(false);
  __forTest.dispatchLine(state, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 10 }));
  expect(endOfTurnFired).toBe(true);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("replayJsonlLines yields and matches the sync rebuild", async () => {
  const lines = [
    JSON.stringify({ type: "assistant", uuid: "u1",
      message: { id: "msg-A", role: "assistant", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" } }),
    JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000 }),
  ].join("\n");
  const sync: { stream: string; data: string }[] = [];
  rebuildEventsFromJsonl(lines, (stream, data) => sync.push({ stream, data }));
  const coop: { stream: string; data: string }[] = [];
  const queue = lines.split("\n").map((line) => ({ line, bytes: Buffer.byteLength(line) + 1 }));
  const pending = replayJsonlLines(() => queue.shift() ?? null, (stream, data) => coop.push({ stream, data }), { sliceMs: 0 });
  // sliceMs 0 awaits setImmediate after the first line. A microtask runs
  // before that macrotask, so the replay is still in progress here.
  let midCount = 0;
  await new Promise<void>((r) => queueMicrotask(() => { midCount = coop.length; r(); }));
  await pending;
  expect(midCount).toBeGreaterThan(0);
  expect(midCount).toBeLessThan(sync.length);
  expect(coop).toEqual(sync);
  expect(coop.filter((r) => r.data === "turn complete")).toHaveLength(1);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: end_turn staging — tool_use line stages but tool_result cancels, slot never popped", async () => {
  // The core of the fix: claude stamps end_turn on a tool_use split line.
  // dispatchLine STAGES the pending end_turn (doesn't pop the slot yet).
  // When the tool_result arrives on the next dispatchLine call, isEndTurnContinuation
  // returns true → the pending is cancelled. The slot stays alive — the turn isn't over.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-staging-tooluse-cancel";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  // The buggy end_turn+tool_use line — should stage, not fire.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant",
    uuid: "et-tu",
    message: { id: "msg-abc", role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
      stop_reason: "end_turn" },
  }));
  expect(state.pendingEndTurn?.messageId).toBe("msg-abc");
  expect(state.turnQueue.length).toBe(1); // not popped yet

  // tool_result arrives → continuation → cancel the pending
  __forTest.dispatchLine(state, JSON.stringify({
    type: "user",
    uuid: "tr-1",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  }));
  expect(state.pendingEndTurn).toBeNull();
  expect(state.turnQueue.length).toBe(1); // still alive
  expect(recorded.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(false);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: a user-INTERRUPT tool_result FIRES the staged turn-end (run resolves — the ExitPlanMode reject fix)", async () => {
  // Esc'ing a modal (or Ctrl+C) makes claude write a cancel tool_result. Unlike
  // a normal tool_result (which continues the turn), this ENDS it. The staged
  // end_turn must FIRE — otherwise the run hangs "Agent is working" forever
  // (the bug behind rejecting an ExitPlanMode plan).
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-staging-interrupt-fires";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  // ExitPlanMode tool_use with end_turn → staged.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant", uuid: "ep-1",
    message: { id: "msg-plan", role: "assistant",
      content: [{ type: "tool_use", id: "plan1", name: "ExitPlanMode", input: { plan: "x" } }],
      stop_reason: "end_turn" },
  }));
  expect(state.pendingEndTurn?.messageId).toBe("msg-plan");
  expect(state.turnQueue.length).toBe(1);

  // Interrupt tool_result (Esc) → must FIRE the end_turn, not cancel it.
  __forTest.dispatchLine(state, JSON.stringify({
    type: "user", uuid: "int-1",
    message: { content: [{ type: "tool_result", tool_use_id: "plan1",
      content: "The user doesn't want to proceed with this tool use. The tool use was rejected." }] },
  }));
  expect(state.pendingEndTurn).toBeNull();   // fired, not lingering
  expect(state.turnQueue.length).toBe(0);    // slot popped → the run resolves
  expect(recorded.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(true);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: SendUserFile success tool_result forwards sanitized attachments from the top-level toolUseResult", async () => {
  // Claude stamps a top-level `toolUseResult` object (sibling of `message`)
  // on the `user` JSONL line alongside the `tool_result` content block.
  // For SendUserFile it's `{ caption, display, attachments: [...] }` — the
  // `attachments[]` array is what gets forwarded (sanitized), never the raw
  // object wholesale. `pathValidated`/`file_uuid` are dropped by the
  // sanitizer; `line_uuid` (the third onChunk arg) still threads through.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-sent-files-success";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string; lineUuid?: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data, lineUuid) => recorded.push({ stream, data, lineUuid }));

  __forTest.dispatchLine(state, JSON.stringify({
    type: "user",
    uuid: "sf-success-1",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_sendfile_1",
        content: "1 file delivered to user.\n  /private/tmp/claude-501/chart.png → file_uuid: file-abc-123\n",
        is_error: false,
      }],
    },
    toolUseResult: {
      caption: "Here's the chart",
      display: "render",
      attachments: [{
        path: "/private/tmp/claude-501/chart.png",
        size: 2048,
        isImage: true,
        media_type: "image/png",
        pathValidated: true,
        file_uuid: "file-abc-123",
      }],
    },
  }));

  const evt = recorded.find((r) => r.stream === "tool_result");
  expect(evt).toBeDefined();
  expect(evt!.lineUuid).toBe("sf-success-1");
  const parsed = JSON.parse(evt!.data);
  expect(parsed).toEqual({
    toolUseId: "toolu_sendfile_1",
    content: "1 file delivered to user.\n  /private/tmp/claude-501/chart.png → file_uuid: file-abc-123\n",
    isError: false,
    attachments: [{
      path: "/private/tmp/claude-501/chart.png",
      size: 2048,
      isImage: true,
      mediaType: "image/png",
    }],
  });
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: SendUserFile error tool_result (string toolUseResult) never adds an attachments key", async () => {
  // On error claude stamps a bare STRING at the top-level `toolUseResult`
  // (not an object), e.g. because a directory path was rejected — there is
  // nothing to sanitize, and the emitted JSON must omit the key entirely
  // rather than carry `attachments: null` or similar.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-sent-files-error";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  __forTest.dispatchLine(state, JSON.stringify({
    type: "user",
    uuid: "sf-error-1",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_sendfile_2",
        content: "<tool_use_error>Attachment \"/private/tmp/claude-501/agetor-sent\" is not a regular file.</tool_use_error>",
        is_error: true,
      }],
    },
    toolUseResult: "Error: Attachment \"/private/tmp/claude-501/agetor-sent\" is not a regular file.",
  }));

  const evt = recorded.find((r) => r.stream === "tool_result");
  expect(evt).toBeDefined();
  const parsed = JSON.parse(evt!.data);
  expect(parsed.isError).toBe(true);
  expect(parsed.content).toBe(
    "<tool_use_error>Attachment \"/private/tmp/claude-501/agetor-sent\" is not a regular file.</tool_use_error>",
  );
  expect("attachments" in parsed).toBe(false);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: a tool_result whose object toolUseResult has no attachments array stays unchanged", async () => {
  // Other tools' `toolUseResult` shapes are plain objects too (e.g. Read's
  // file-content envelope) but carry no `attachments` field at all — the
  // sanitizer returns null for a missing/non-array value, so the emitted
  // event must be byte-identical to before this feature landed (no key).
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-sent-files-no-attachments";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  __forTest.dispatchLine(state, JSON.stringify({
    type: "user",
    uuid: "sf-read-1",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "toolu_read_1",
        content: "line 1\nline 2\n",
        is_error: false,
      }],
    },
    toolUseResult: {
      type: "text",
      file: { filePath: "/private/tmp/claude-501/notes.txt", content: "line 1\nline 2\n", numLines: 2 },
    },
  }));

  const evt = recorded.find((r) => r.stream === "tool_result");
  expect(evt).toBeDefined();
  const parsed = JSON.parse(evt!.data);
  expect(parsed).toEqual({ toolUseId: "toolu_read_1", content: "line 1\nline 2\n", isError: false });
  expect("attachments" in parsed).toBe(false);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: end_turn staging — thinking/text split lines stage+cancel, real end fires on confirmation", async () => {
  // Reproduces the EXACT Guest Mode failure sequence:
  // line 120: end_turn [thinking]  → stage (was previously STILL_FIRES with hasPendingToolUse fix)
  // line 121: end_turn [text]      → same message.id → cancel staged, re-stage
  // line 122: end_turn [tool_use]  → same message.id → cancel, re-stage
  // line 123: user [tool_result]   → continuation    → cancel
  // No slot pop at any point — the turn is still in progress.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-staging-thinking-cancel";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  const donePromise = __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  const mkLine = (blk: object, uuid: string) => JSON.stringify({
    type: "assistant", uuid,
    message: { id: "msg-XYZ", role: "assistant", content: [blk], stop_reason: "end_turn" },
  });

  __forTest.dispatchLine(state, mkLine({ type: "thinking", thinking: "hmm" }, "u1"));
  expect(state.pendingEndTurn?.messageId).toBe("msg-XYZ");
  expect(state.turnQueue.length).toBe(1);

  __forTest.dispatchLine(state, mkLine({ type: "text", text: "I'll check" }, "u2"));
  expect(state.pendingEndTurn?.messageId).toBe("msg-XYZ"); // re-staged
  expect(state.turnQueue.length).toBe(1);

  __forTest.dispatchLine(state, mkLine({ type: "tool_use", id: "t1", name: "Bash", input: {} }, "u3"));
  expect(state.pendingEndTurn?.messageId).toBe("msg-XYZ"); // re-staged
  expect(state.turnQueue.length).toBe(1);

  __forTest.dispatchLine(state, JSON.stringify({
    type: "user", uuid: "u4",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
  }));
  expect(state.pendingEndTurn).toBeNull(); // cancelled
  expect(state.turnQueue.length).toBe(1); // still alive

  // Now a new different message arrives (a real turn end) → pending is null already,
  // so no spurious fire. Verify no banner was emitted throughout.
  expect(recorded.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(false);

  // Cleanup: the donePromise never resolves (turn didn't end); that's correct.
  // Reject it to avoid test hanging.
  state.turnQueue[0]?.reject?.(new Error("cleanup"));
  await donePromise.catch(() => {});
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: pending end_turn fires when next line is a non-continuation (real turn end confirmed)", async () => {
  // When a real end_turn is followed by a non-tool_result, non-same-message
  // line (e.g. a new user text prompt, or a last-prompt event), the pending
  // fires: emits "turn complete" banner and pops the slot.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-staging-fires-on-confirm";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  const donePromise = __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant", uuid: "et-real",
    message: { id: "msg-REAL", role: "assistant",
      content: [{ type: "text", text: "all done!" }], stop_reason: "end_turn" },
  }));
  expect(state.pendingEndTurn?.messageId).toBe("msg-REAL");
  expect(state.turnQueue.length).toBe(1); // not popped yet

  // Non-continuation line (a system event — different type, no same message.id)
  __forTest.dispatchLine(state, JSON.stringify({
    type: "system", uuid: "sys-1", subtype: "turn_duration", durationMs: 5000,
  }));

  // Pending fired: banner emitted, slot popped
  expect(state.pendingEndTurn).toBeNull();
  expect(state.turnQueue.length).toBe(0);
  expect(recorded.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(true);
  expect(await donePromise).toBe(0);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: already-seen end_turn (reattach/dedup) is staged and fires on next non-continuation line", async () => {
  // The crash-between-persist-and-status-update case: an already-seen end_turn
  // is staged (not fired immediately). On the next call with a non-continuation
  // line, it fires — no banner (emitBanner:false), but popEndOfTurn runs so
  // the run-row transitions correctly.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-dedup-et-staged";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  let endOfTurnFired = false;
  state.onEndOfTurn = () => { endOfTurnFired = true; };
  state.seenLineUuids.add("seen-et-uuid");

  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant", uuid: "seen-et-uuid",
    message: { id: "msg-SEEN", role: "assistant",
      content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
  }));
  // Staged, not fired yet.
  expect(state.pendingEndTurn?.messageId).toBe("msg-SEEN");
  expect(endOfTurnFired).toBe(false);

  // Next non-continuation line fires it (emitBanner:false since it was dedup).
  __forTest.dispatchLine(state, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000 }));
  expect(state.pendingEndTurn).toBeNull();
  expect(endOfTurnFired).toBe(true);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: already-seen end_turn tool_use (dedup) cancelled by next tool_result — onEndOfTurn never fires", async () => {
  // Dedup + tool_use: the pending is staged with emitBanner:false. If the
  // next line is a tool_result (continuation), the pending is cancelled and
  // onEndOfTurn never fires. The run SHOULD NOT be marked done here.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-dedup-tooluse-cancel";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  let endOfTurnFired = false;
  state.onEndOfTurn = () => { endOfTurnFired = true; };
  state.seenLineUuids.add("seen-tu-uuid");

  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant", uuid: "seen-tu-uuid",
    message: { id: "msg-TU", role: "assistant",
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
      stop_reason: "end_turn" },
  }));
  expect(state.pendingEndTurn?.messageId).toBe("msg-TU");

  __forTest.dispatchLine(state, JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
  }));
  expect(state.pendingEndTurn).toBeNull();
  expect(endOfTurnFired).toBe(false);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: already-seen NON-end_turn line does NOT touch the turn queue or fire onEndOfTurn", async () => {
  // Inverse of the end_turn carve-out: only end_turn lines should drive
  // queue bookkeeping on the dedup path. A replayed tool_use or text
  // assistant line must skip cleanly, leaving turnQueue + onEndOfTurn
  // untouched. Guards against accidental over-trigger if isEndOfTurnEvent
  // ever gets widened (e.g. to other stop_reason values).
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-non-end-turn-dedup";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  // Push a slot and install an onEndOfTurn — both should survive the dispatch.
  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => {
    recorded.push({ stream, data });
  });
  let endOfTurnFired = false;
  state.onEndOfTurn = () => { endOfTurnFired = true; };

  state.seenLineUuids.add("tool-use-uuid");
  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant",
    uuid: "tool-use-uuid",
    message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }], stop_reason: "tool_use" },
  }));

  // Slot still queued, listener still armed, no chunk re-emitted.
  expect(state.turnQueue.length).toBe(1);
  expect(state.onEndOfTurn).not.toBeNull();
  expect(endOfTurnFired).toBe(false);
  expect(recorded).toEqual([]);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: already-seen end_turn pops the head turn slot after next confirming line (mid-pipeline dedup edge case)", async () => {
  // Duplicate end_turn (watcher + sync-flush reaching same offset): the slot
  // must be popped exactly once after the confirming next line. With staging,
  // the dedup'd end_turn stages the pending (emitBanner:false), and the next
  // non-continuation line fires it — resolving done and popping the slot.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-end-turn-dedup-live";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");

  const recorded: { stream: string; data: string }[] = [];
  const donePromise = __forTest.pushTurnSlot(state, (stream, data) => {
    recorded.push({ stream, data });
  });

  state.seenLineUuids.add("end-turn-uuid-2");

  __forTest.dispatchLine(state, JSON.stringify({
    type: "assistant",
    uuid: "end-turn-uuid-2",
    message: { id: "msg-D2", role: "assistant", content: [], stop_reason: "end_turn" },
  }));

  // Staged — not popped yet.
  expect(state.turnQueue.length).toBe(1);
  expect(state.pendingEndTurn?.messageId).toBe("msg-D2");

  // Confirming next line (a system event — not a continuation).
  __forTest.dispatchLine(state, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 100 }));

  // Slot now popped; no duplicate chunks; done resolves.
  expect(state.turnQueue.length).toBe(0);
  expect(state.pendingEndTurn).toBeNull();
  // No "turn complete" re-emitted (emitBanner:false on the dedup path).
  expect(recorded.some((r) => r.data === "turn complete")).toBe(false);
  expect(await donePromise).toBe(0);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("flush: fires a staged end_turn after END_TURN_IDLE_FIRE_MS with no new data (idle path)", async () => {
  // Edge case: end_turn is the very last write to the JSONL — no following
  // last-prompt, mode event, or tool_result arrives to trigger the fire
  // via normal continuation logic. flush() detects idle (no new bytes +
  // stagedAt age ≥ END_TURN_IDLE_FIRE_MS) and fires the pending directly.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync("/tmp/agetor-flush-idle-test-");
  const jsonlPath = join(dir, "session.jsonl");
  // Write a single end_turn line — this is the whole file.
  writeFileSync(jsonlPath, JSON.stringify({
    type: "assistant", uuid: "et-idle",
    message: { id: "msg-IDLE", role: "assistant",
      content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
  }) + "\n");

  const taskId = "task-flush-idle";
  const state = __forTest.installSession(taskId, jsonlPath);
  const recorded: { stream: string; data: string }[] = [];
  const donePromise = __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));

  // First flush: reads the end_turn line, stages the pending.
  await __forTest.flush(state);
  expect(state.pendingEndTurn?.messageId).toBe("msg-IDLE");
  expect(state.turnQueue.length).toBe(1); // not popped yet

  // Second flush with no new data but NOT yet past the idle threshold — still pending.
  await __forTest.flush(state);
  expect(state.pendingEndTurn).not.toBeNull(); // still waiting

  // Backdate stagedAt past the idle threshold, then flush again with no data.
  const pending = state.pendingEndTurn;
  if (!pending) throw new Error("expected pending end_turn before idle backdate");
  pending.stagedAt -= 1000; // older than END_TURN_IDLE_FIRE_MS (800ms)
  await __forTest.flush(state);

  // Idle path fires: pending cleared, slot popped, banner emitted, done resolves.
  expect(state.pendingEndTurn).toBeNull();
  expect(state.turnQueue.length).toBe(0);
  expect(recorded.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(true);
  expect(await donePromise).toBe(0);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("staging: a cancelled run drops its pending end_turn so a late JSONL line cannot fire a stale banner", async () => {
  // Race condition the prior review flagged: after the staging refactor,
  // there's a window between staging an end_turn and the next line confirming
  // it. If the user cancels in that window, the kill paths must drop
  // state.pendingEndTurn — otherwise the late line fires firePendingEndTurn,
  // emitting a "turn complete" banner via state.lastChunk on a run the
  // orchestrator has already marked `cancelled`.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-cancel-clears-pending";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  const recorded: { stream: string; data: string }[] = [];
  state.lastChunk = (stream, data) => recorded.push({ stream, data });

  // Stage a pending end_turn manually (mirrors what dispatchLine does after
  // an end_turn line arrives but before the next line confirms it).
  state.pendingEndTurn = {
    messageId: "msg-CANCEL",
    uuid: "uuid-cancelled",
    emitBanner: true,
    stagedAt: Date.now(),
  };

  // Simulate the cancel cleanup the kill paths do.
  state.pendingEndTurn = null;
  for (const slot of state.turnQueue.splice(0)) slot.reject?.(new Error("cancelled"));

  // Now a late JSONL line arrives (e.g., claude's response to Ctrl+C, or the
  // idle-fire path in flush). Without the cleanup the staged pending would
  // fire here; with it, firePendingEndTurn becomes a no-op.
  __forTest.firePendingEndTurn(state);
  __forTest.dispatchLine(state, JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 100 }));

  // No "turn complete" banner emitted on the cancelled run.
  expect(recorded.some((r) => r.data === "turn complete")).toBe(false);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("rebuildEventsFromJsonl: emits 'turn complete' for a real turn end (rebuild endpoint parity)", () => {
  // The /runs/:id/rebuild-events endpoint must produce the SAME event shape
  // as the live SSE path — including "turn complete" banners. Looping
  // mapJsonlEventToChunks per-line would emit zero banners after the staging
  // refactor (banner moved to firePendingEndTurn). rebuildEventsFromJsonl
  // drives a synthetic SessionState through the same dispatch pipeline so the
  // banner survives.
  const lines = [
    JSON.stringify({ type: "assistant", uuid: "u1",
      message: { id: "msg-A", role: "assistant", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn" } }),
    JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000 }),
  ].join("\n");
  const out: { stream: string; data: string }[] = [];
  rebuildEventsFromJsonl(lines, (stream, data) => out.push({ stream, data }));
  // Text emitted, banner emitted (in correct order: text then turn complete then duration).
  expect(out.some((r) => r.stream === "assistant" && r.data === "hello")).toBe(true);
  expect(out.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(true);
  expect(out.some((r) => r.stream === "status" && r.data === "turn duration: 1.0s")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("rebuildEventsFromJsonl: suppresses spurious 'turn complete' for split-line end_turn (Guest Mode quirk)", () => {
  // Same staging guarantee on the rebuild path: an end_turn line followed by
  // a tool_result (continuation) must NOT produce a "turn complete" banner.
  // Without this the rebuild would emit the same spurious dividers the live
  // tailer used to emit before the staging fix.
  const lines = [
    JSON.stringify({ type: "assistant", uuid: "u1",
      message: { id: "msg-A", role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
        stop_reason: "end_turn" } }),
    JSON.stringify({ type: "user", uuid: "u2",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
  ].join("\n");
  const out: { stream: string; data: string }[] = [];
  rebuildEventsFromJsonl(lines, (stream, data) => out.push({ stream, data }));
  expect(out.some((r) => r.stream === "tool_use")).toBe(true);
  expect(out.some((r) => r.stream === "tool_result")).toBe(true);
  expect(out.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("rebuildEventsFromJsonl: fires staged end_turn at EOF (last line is the turn end)", () => {
  // Edge case mirrors flush()'s idle-fire path: if the JSONL's last line is
  // an end_turn (no following line to confirm via continuation check), the
  // EOF fire in rebuildEventsFromJsonl must still emit the banner so the
  // rebuilt stream isn't missing the closing divider.
  const lines = [
    JSON.stringify({ type: "assistant", uuid: "u1",
      message: { id: "msg-A", role: "assistant",
        content: [{ type: "text", text: "all done" }], stop_reason: "end_turn" } }),
  ].join("\n");
  const out: { stream: string; data: string }[] = [];
  rebuildEventsFromJsonl(lines, (stream, data) => out.push({ stream, data }));
  expect(out.some((r) => r.stream === "assistant" && r.data === "all done")).toBe(true);
  expect(out.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("rebuildEventsFromJsonl: emits exactly one permission-mode status entry per mode CHANGE, not per event", () => {
  // rebuildEventsFromJsonl drives dispatchLine against a synthetic state, so
  // it inherits the same emit-on-change suppression — this is the "already
  // persisted spam renders collapsed" acceptance criterion from the plan,
  // exercised directly against a spammy JSONL: repeated same-mode events
  // interleaved with unrelated (non-mode) events must collapse to one chip
  // per actual change (auto -> plan -> auto = 3 chips, not 6).
  const lines = [
    JSON.stringify({ type: "system", uuid: "r1", permissionMode: "auto" }),
    JSON.stringify({ type: "assistant", uuid: "r2",
      message: { id: "msg-A", role: "assistant", content: [{ type: "text", text: "hi" }], stop_reason: "tool_use" } }),
    JSON.stringify({ type: "system", uuid: "r3", permissionMode: "auto" }),
    JSON.stringify({ type: "permission-mode", uuid: "r4", permissionMode: "plan" }),
    JSON.stringify({ type: "system", uuid: "r5", permissionMode: "plan" }),
    JSON.stringify({ type: "system", uuid: "r6", permissionMode: "auto" }),
  ].join("\n");
  const out: { stream: string; data: string }[] = [];
  rebuildEventsFromJsonl(lines, (stream, data) => out.push({ stream, data }));
  const modeChips = out.filter((r) => r.stream === "status" && r.data.startsWith("permission-mode: "));
  expect(modeChips.map((r) => r.data)).toEqual([
    "permission-mode: auto",
    "permission-mode: plan",
    "permission-mode: auto",
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispatchLine: the mode tracker still updates when the event's uuid is already in seenLineUuids (reattach path)", async () => {
  // On reattach, seenLineUuids is pre-seeded from run_events.line_uuid so
  // the user-facing chunk replay stays idempotent. The mode tracking
  // (`lastAnnouncedPermissionMode`) has to run BEFORE that dedup check —
  // otherwise the field would stay null until claude journaled a fresh mode
  // line, and the first same-mode line after a restart would announce again.
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const taskId = "task-mode-track-dedup";
  const state = __forTest.installSession(taskId, "/tmp/never-read.jsonl");
  state.seenLineUuids.add("system-event-uuid-1");
  __forTest.dispatchLine(state, JSON.stringify({
    type: "system",
    uuid: "system-event-uuid-1",
    permissionMode: "bypassPermissions",
  }));
  expect(state.lastAnnouncedPermissionMode).toBe("bypassPermissions");
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resumeJsonlOffset: returns EOF for an existing JSONL so the tailer skips historical content", async () => {
  // Pins the resume fix: when claude --resume reopens an existing JSONL,
  // the tailer must NOT re-dispatch historical end_turn markers, or the
  // freshly-pushed turn slot for the new prompt would pop on a stale
  // event and flip the new run to `succeeded` before claude has even
  // processed the prompt. The fix is to anchor state.offset at the file
  // size at spawn time; this test verifies the helper that produces it.
  const { mkdtempSync, writeFileSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { __forTest } = await import("./claude-tailer-test-util.ts");

  const dir = mkdtempSync(path.join(tmpdir(), "agetor-resume-offset-"));
  const jsonlPath = path.join(dir, "session.jsonl");
  const historical = [
    JSON.stringify({ type: "system", uuid: "u1", permissionMode: "default" }),
    JSON.stringify({ type: "user", uuid: "u2", message: { role: "user", content: "hi" } }),
    JSON.stringify({ type: "assistant", uuid: "u3", message: { role: "assistant", content: [], stop_reason: "end_turn" } }),
  ].join("\n") + "\n";
  writeFileSync(jsonlPath, historical);
  const fileSize = statSync(jsonlPath).size;

  // Offset must point at EOF so the tailer skips the historical end_turn
  // marker on u3 — that was the source of the spurious `succeeded` flip.
  expect(__forTest.resumeJsonlOffset(jsonlPath)).toBe(fileSize);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("resumeJsonlOffset: returns 0 for a missing JSONL so a fresh spawn behaves like a cold start", async () => {
  // Fresh-spawn path: the JSONL doesn't exist yet (claude creates it on
  // boot), so the helper must return 0 — the tailer then reads from the
  // very beginning when claude writes its first events.
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-resume-missing-"));
  expect(__forTest.resumeJsonlOffset(path.join(dir, "session.jsonl"))).toBe(0);
});


test.skipIf(AGETOR_WINDOWS_SKIP)("review S47: a line that cannot be parsed, or a file that cannot be read, is said once, with an id a replay finds again", async () => {
  const { dispatchLine, flush, makeTailerState } = await import("./claude-session-tailer.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-tailer-s47-"));
  const rows: Array<[string, string | undefined]> = [];
  const seen = new Set<string>(); // the ids the task's saved rows hold: what a boot replay starts from
  const onChunk = (_stream: string, data: string, lineUuid?: string): void => {
    rows.push([data, lineUuid]);
  };
  // A path below a plain file: every open of it fails (ENOTDIR).
  const plain = path.join(dir, "plain");
  writeFileSync(plain, "x");
  const state = () => makeTailerState({ taskId: "task-s47", jsonlPath: path.join(plain, "s47.jsonl"), seenLineUuids: seen, lastChunk: onChunk as never, turnQueue: [{ onChunk, resolve: null } as never] });
  const cut = '{"type":"assistant","mess'; // a line a SIGKILL cut off
  dispatchLine(state(), cut);
  dispatchLine(state(), cut); // the next boot reads it again
  await flush(state());
  await flush(state());
  expect(rows.map((r) => r[0].split(":")[0])).toEqual(["jsonl parse error", "jsonl read error"]);
  for (const [, id] of rows) expect(id).toBeTruthy();
});

/** `n` assistant text lines of about `bytes` each, numbered in their text. */
function textLines(n: number, bytes: number, from = 0): string {
  let out = "";
  for (let i = from; i < from + n; i++) {
    out += JSON.stringify({
      type: "assistant", uuid: `bl-${i}`,
      message: { id: `msg-bl-${i}`, role: "assistant", content: [{ type: "text", text: `line ${i} ${"y".repeat(bytes)}` }], stop_reason: null },
    }) + "\n";
  }
  return out;
}

function lineNumbers(recorded: { stream: string; data: string }[]): number[] {
  return recorded
    .filter((r) => r.stream === "assistant")
    .map((r) => /line (\d+) /.exec(r.data)?.[1])
    .filter((m): m is string => m !== undefined)
    .map(Number);
}

test.skipIf(AGETOR_WINDOWS_SKIP)("flush: a backlog over 1 MB is drained in steps, every line once and in order", async () => {
  const { __forTest } = await import("./claude-tailer-test-util.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-flush-backlog-"));
  const jsonlPath = path.join(dir, "session.jsonl");
  writeFileSync(jsonlPath, textLines(1500, 2000)); // ~3 MB
  const taskId = "task-flush-backlog";
  const state = __forTest.installSession(taskId, jsonlPath);
  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));
  // A second flush while the first drains (a poll tick) must not dispatch anything twice.
  let done = false;
  const seen: number[] = [];
  const sample = () => { seen.push(lineNumbers(recorded).length); if (!done) setImmediate(sample); };
  setImmediate(sample);
  const first = __forTest.flush(state);
  const second = __forTest.flush(state);
  await Promise.all([first, second]);
  done = true;
  await __forTest.flush(state);
  expect(lineNumbers(recorded)).toEqual(Array.from({ length: 1500 }, (_, i) => i));
  // The event loop ran while the backlog was part-way through: never one 3 MB dispatch.
  expect(seen.some((n) => n > 0 && n < 1500)).toBe(true);
  expect(state.offset).toBe(Bun.file(jsonlPath).size);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("drain: a line longer than a read step is read whole, and the lines after it still arrive in order", async () => {
  const { __forTest, drainTranscript } = await import("./claude-tailer-test-util.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-drain-long-line-"));
  const jsonlPath = path.join(dir, "session.jsonl");
  // Line 0 is ~1.2 MB (several 256 KB steps), then 600 short lines.
  writeFileSync(jsonlPath, textLines(1, 1_200_000) + textLines(600, 500, 1));
  const taskId = "task-drain-long-line";
  const state = __forTest.installSession(taskId, jsonlPath);
  const recorded: { stream: string; data: string }[] = [];
  void __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data }));
  const res = await drainTranscript(state);
  expect(res.atEnd).toBe(true);
  expect(lineNumbers(recorded)).toEqual(Array.from({ length: 601 }, (_, i) => i));
  expect(state.offset).toBe(Bun.file(jsonlPath).size);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("drain: after a line longer than a read step, the steps go back to their normal size", async () => {
  const { __forTest, drainTranscript } = await import("./claude-tailer-test-util.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-drain-step-"));
  const jsonlPath = path.join(dir, "session.jsonl");
  // Line 0 (~1.2 MB) grows the step to 2 MB; ~3 MB of short lines follow.
  writeFileSync(jsonlPath, textLines(1, 1_200_000) + textLines(3000, 1000, 1));
  const taskId = "task-drain-step";
  const state = __forTest.installSession(taskId, jsonlPath);
  // The cursor moves once per step, before the step's lines are dispatched.
  const cursors = new Set<number>([0]);
  void __forTest.pushTurnSlot(state, () => { cursors.add(state.offset); });
  await drainTranscript(state);
  const ends = [...cursors];
  const steps = ends.slice(1).map((end, i) => end - ends[i]!);
  expect(steps[0]!).toBeGreaterThan(1_200_000);
  expect(steps.length).toBeGreaterThan(5);
  // Each of these is one dispatch with no yield inside it.
  expect(Math.max(...steps.slice(1))).toBeLessThanOrEqual(256 * 1024);
  __forTest.uninstallSession(taskId);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("flush: disposing the session stops a backlog drain, which dispatches nothing more", async () => {
  const { __forTest, disposeTailerState } = await import("./claude-tailer-test-util.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-flush-dispose-"));
  const jsonlPath = path.join(dir, "session.jsonl");
  writeFileSync(jsonlPath, textLines(1500, 2000)); // ~3 MB
  const taskId = "task-flush-dispose";
  const state = __forTest.installSession(taskId, jsonlPath);
  let dispatched = 0;
  let atDispose = -1;
  const turn = __forTest.pushTurnSlot(state, (stream) => {
    if (stream !== "assistant") return;
    dispatched++;
    // Between two steps of the drain, as a Stop or a delete would land.
    if (atDispose < 0) { atDispose = 0; setImmediate(() => { atDispose = dispatched; disposeTailerState(state); }); }
  }).catch(() => "disposed");
  await __forTest.flush(state);
  expect(await turn).toBe("disposed");
  expect(atDispose).toBeGreaterThan(0);
  expect(atDispose).toBeLessThan(1500);
  // The cursor is where the last dispatched step ended: nothing was read past
  // the dispose, so nothing could open a run for lines with no turn slot.
  expect(state.offset).toBeLessThan(Bun.file(jsonlPath).size);
  expect(dispatched).toBe(atDispose);
  __forTest.uninstallSession(taskId);
});

/** Run `fn` with a continuation factory that only counts: each call is a run
 *  the orchestrator would have opened. */
async function withCountedContinuations(fn: (opened: () => number) => Promise<void>): Promise<void> {
  const { setContinuationRunFactory } = await import("./claude-session-tailer.ts");
  let opened = 0;
  const real = setContinuationRunFactory(() => { opened++; return null; });
  try {
    await fn(() => opened);
  } finally {
    setContinuationRunFactory(real);
  }
}

// What a Stop or a delete leaves behind: the turn queue is emptied, so a line
// dispatched now would look like Claude going on by itself and open a run.
for (const [name, lines, bytes] of [["a few lines", 5, 10], ["a 3 MB backlog", 1500, 2000]] as const) {
  for (const read of ["flush", "drainTranscript", "drainForTurnEnd", "switchFile"] as const) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(`dispose: ${read} still reading ${name} dispatches nothing and opens no run`, async () => {
      const tailer = await import("./claude-tailer-test-util.ts");
      const { __forTest, disposeTailerState } = tailer;
      const dir = mkdtempSync(path.join(tmpdir(), "agetor-dispose-read-"));
      const jsonlPath = path.join(dir, "session.jsonl");
      writeFileSync(jsonlPath, textLines(lines, bytes));
      const taskId = `task-dispose-${read}-${lines}`;
      const state = __forTest.installSession(taskId, jsonlPath);
      const recorded: { stream: string; data: string }[] = [];
      const turn = __forTest.pushTurnSlot(state, (stream, data) => recorded.push({ stream, data })).catch(() => "disposed");
      await withCountedContinuations(async (opened) => {
        const reading = read === "switchFile"
          ? tailer.switchFile(state, "11111111-2222-4333-8444-555555555555")
          : tailer[read](state);
        disposeTailerState(state); // the read is waiting for the file
        await reading;
        expect(await turn).toBe("disposed");
        expect(opened()).toBe(0);
        expect(recorded).toEqual([]);
        // Not one line was dispatched, whatever else a line would have set off, and the cursor stays.
        expect(state.seenLineUuids.size).toBe(0);
        expect(state.offset).toBe(0);
        expect(state.jsonlPath).toBe(jsonlPath); // a dead session does not move on to a new file
      });
      __forTest.uninstallSession(taskId);
    });
  }
}

test.skipIf(AGETOR_WINDOWS_SKIP)("dispose: from inside a batch, the rest of the batch is not dispatched", async () => {
  const { __forTest, disposeTailerState, drainTranscript } = await import("./claude-tailer-test-util.ts");
  for (const read of [__forTest.flush, drainTranscript]) {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-dispose-batch-"));
    const jsonlPath = path.join(dir, "session.jsonl");
    writeFileSync(jsonlPath, textLines(5, 10));
    const state = __forTest.installSession("task-dispose-batch", jsonlPath);
    let dispatched = 0;
    const turn = __forTest.pushTurnSlot(state, (stream) => {
      if (stream !== "assistant") return;
      dispatched++;
      disposeTailerState(state);
    }).catch(() => "disposed");
    await withCountedContinuations(async (opened) => {
      await read(state);
      expect(await turn).toBe("disposed");
      expect(opened()).toBe(0);
      expect(dispatched).toBe(1);
      expect(state.seenLineUuids.size).toBe(1);
    });
    __forTest.uninstallSession("task-dispose-batch");
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("dispose: no path can open a run for a disposed session, not even a line handed over directly", async () => {
  const { __forTest, disposeTailerState } = await import("./claude-tailer-test-util.ts");
  const state = __forTest.installSession("task-dispose-direct", path.join(tmpdir(), "agetor-none.jsonl"));
  await withCountedContinuations(async (opened) => {
    __forTest.dispatchLine(state, textLines(1, 10).trim());
    expect(opened()).toBe(1); // a live session with no turn: Claude went on by itself
    disposeTailerState(state);
    __forTest.dispatchLine(state, textLines(1, 10, 1).trim());
    expect(opened()).toBe(1);
  });
  __forTest.uninstallSession("task-dispose-direct");
});
