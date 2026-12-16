// POSIX-only test suite (temp files and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { test, expect, afterAll } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { snapshotTestEnv } from "./test-data-dir.ts";

// The transcript mapper reaches the tailer's helpers through its test util, which loads db.ts.
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR"]);
process.env.AGETOR_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-transcript-map-"));
afterAll(restoreEnv);

const { CLAUDE_API_ERROR_STATUS_PREFIX, mapJsonlEventToChunks } = await import("./claude-transcript.ts");

interface Record { stream: string; data: string }
function recorder(): {
  out: Record[];
  onChunk: (s: Record["stream"], d: string) => void;
} {
  const out: Record[] = [];
  return {
    out,
    onChunk: (stream, data) => out.push({ stream, data }),
  };
}


test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: assistant text block → `assistant` stream, no end-of-turn", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: {
      content: [{ type: "text", text: "hello world" }],
      stop_reason: "tool_use", // still going
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(false);
  expect(out).toEqual([{ stream: "assistant", data: "hello world" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: thinking block emits on `thinking` stream verbatim (no prefix)", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "thinking", thinking: "let me consider…" }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]).toEqual({ stream: "thinking", data: "let me consider…" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: redacted_thinking emits a placeholder so the user knows reasoning happened", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "redacted_thinking", data: "..." }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]).toEqual({ stream: "thinking", data: "[redacted thinking]" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: tool_use block emits `tool_use` stream with JSON {id,name,input}", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: {
      content: [{
        type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls -la" },
      }],
    },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]!.stream).toBe("tool_use");
  const parsed = JSON.parse(out[0]!.data);
  expect(parsed).toMatchObject({ id: "toolu_1", name: "Bash", input: { command: "ls -la" } });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: server_tool_use rides the same stream with serverSide=true", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "server_tool_use", id: "srv_1", name: "web_search", input: { q: "x" } }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]!.stream).toBe("tool_use");
  expect(JSON.parse(out[0]!.data).serverSide).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: image content block surfaces as a placeholder so the UI shows something", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "..." } }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]).toEqual({ stream: "assistant", data: "[image]" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: assistant with stop_reason=end_turn signals endOfTurn (no banner — banner is emitted by dispatchLine on confirmation)", () => {
  // mapJsonlEventToChunks now returns endOfTurn:true as a STAGING signal, not
  // a fire signal. The "turn complete" banner is emitted by firePendingEndTurn
  // in dispatchLine once the next line confirms the turn is really over. This
  // prevents spurious banners when claude stamps end_turn on every split line
  // of a response (thinking, text, tool_use) including mid-flight ones.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "done" }], stop_reason: "end_turn" },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(true);
  // Text chunk emitted normally.
  expect(out.some((r) => r.stream === "assistant" && r.data === "done")).toBe(true);
  // Banner NOT emitted here — dispatchLine emits it when confirmed.
  expect(out.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: stop_reason=end_turn with a tool_use block returns endOfTurn:true (staging signal) but no banner", () => {
  // All end_turn lines — regardless of content type — return endOfTurn:true as
  // a staging signal for dispatchLine. The "turn complete" banner is NOT emitted
  // here; dispatchLine suppresses it until the next line confirms the turn is
  // over (i.e., is not a same-message continuation or a tool_result). The
  // tool_use chunk itself is still streamed normally.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: {
      content: [{ type: "tool_use", id: "t1", name: "Bash", input: { cmd: "ls" } }],
      stop_reason: "end_turn",
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(true);
  // tool_use chunk still emitted — it carries real work.
  expect(out.some((r) => r.stream === "tool_use")).toBe(true);
  // Banner NOT emitted; dispatchLine emits it when confirmed.
  expect(out.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: stop_reason=end_turn with text+tool_use still returns endOfTurn:true (staging) with no banner", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "let me check that" },
        { type: "tool_use", id: "t2", name: "Read", input: {} },
      ],
      stop_reason: "end_turn",
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(true);
  expect(out.some((r) => r.stream === "assistant" && r.data === "let me check that")).toBe(true);
  expect(out.some((r) => r.stream === "status" && r.data === "turn complete")).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: synthetic isApiErrorMessage line emits an api-error status and signals endOfTurn so the run resolves", () => {
  // Without this branch the run would sit in `running` forever — claude
  // stamps stop_reason: "stop_sequence" (not end_turn) on API-error
  // messages, so the regular end_turn detection misses them. The
  // orchestrator's chunk handler pattern-matches on the api-error status
  // prefix to flip the task to the `blocked` column.
  //
  // Uses a uuid-aware recorder (the shared `recorder()` drops the third
  // arg) because this test specifically asserts that the status chunk is
  // emitted with `uuid: undefined` so the partial unique index on
  // `(run_id, line_uuid)` doesn't drop the row.
  const out: { stream: string; data: string; uuid: string | undefined }[] = [];
  const onChunk = (stream: Record["stream"], data: string, uuid?: string) => out.push({ stream, data, uuid });
  const line = JSON.stringify({
    type: "assistant",
    uuid: "err-1",
    isApiErrorMessage: true,
    apiErrorStatus: 529,
    message: {
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment." }],
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(true);
  // The user-facing error text still rides the regular assistant stream
  // with the JSONL line uuid (so it dedups on reattach).
  const assistantRow = out.find((r) => r.stream === "assistant" && r.data.startsWith("API Error: 529"));
  expect(assistantRow).toBeDefined();
  expect(assistantRow!.uuid).toBe("err-1");
  // Sentinel status chunk the orchestrator pattern-matches on. Must start
  // with the full prefix (trailing space/colon rules out a hypothetical
  // future status that begins with the word "api").
  const status = out.find((r) => r.stream === "status" && r.data.startsWith(CLAUDE_API_ERROR_STATUS_PREFIX));
  expect(status).toBeDefined();
  expect(status!.data).toContain("HTTP 529");
  // Critically: emitted with uuid:undefined. If we reused the assistant
  // line's uuid the partial unique index would silently drop this row via
  // INSERT OR IGNORE and the breadcrumb would vanish on panel reload.
  expect(status!.uuid).toBeUndefined();
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isApiErrorMessage without apiErrorStatus still emits a sentinel status (HTTP suffix omitted)", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "assistant",
    uuid: "err-2",
    isApiErrorMessage: true,
    message: {
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "API Error: connection reset" }],
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(true);
  const status = out.find((r) => r.stream === "status" && r.data.startsWith(CLAUDE_API_ERROR_STATUS_PREFIX));
  expect(status).toBeDefined();
  expect(status!.data).not.toContain("HTTP");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: system{subtype:turn_duration} emits the duration as a status breadcrumb", () => {
  // Claude 2.1.x writes a `system{subtype:"turn_duration"}` line right
  // after the assistant end_turn. The end_turn itself already produced
  // "turn complete"; this just adds the duration so the user sees at a
  // glance whether the turn was quick or long.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "system",
    subtype: "turn_duration",
    durationMs: 52647,
    uuid: "9e139a67-4473-4578-bae0-9ce18c651c76",
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(false);
  expect(out).toEqual([{ stream: "status", data: "turn duration: 53s" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: system{subtype:away_summary} stays silent (resumption context, not user-relevant)", () => {
  // away_summary is claude's own recap of what just happened, written for
  // its future-self on resume. Surfacing it as a breadcrumb would just
  // duplicate the assistant text the user already read.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "system",
    subtype: "away_summary",
    content: "Goal was building the X feature; finished applying review fixes.",
    uuid: "f85ee077-f89c-494e-9c50-951d29c76ddd",
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: queue-operation enqueue with a task-notification payload becomes a background-task breadcrumb", () => {
  // Claude 2.1.x delivers background-task completion notifications via
  // `queue-operation` events; older versions delivered the same content
  // as synthetic `user` entries with `origin.kind: "task-notification"`.
  // The user-facing breadcrumb is the same — extract the `<summary>` and
  // prefix with `background task:`.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    content: "<task-notification>\n<task-id>bt7k1k0qf</task-id>\n<summary>Background command \"Wait for dev server ready\" completed (exit code 0)</summary>\n</task-notification>",
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{
    stream: "status",
    data: `background task: Background command "Wait for dev server ready" completed (exit code 0)`,
  }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: queue-operation remove stays silent (just the dequeue half of an enqueue/remove pair)", () => {
  // The `remove` half is claude popping the notification off its input
  // queue once it's been processed — it carries no content the user
  // hasn't already seen from the matching `enqueue`.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "queue-operation", operation: "remove" });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: queue-operation enqueue with a task-notification but no <summary> emits a generic 'completed' breadcrumb", () => {
  // Mirrors the existing user/origin.kind handler's fallback so both
  // delivery paths (synthetic user entry vs. queue-operation) produce
  // the same UX for the same logical event. Without this, a 2.1.x
  // task-notification payload missing its `<summary>` would go dark in
  // the run panel even though something measurable completed.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    content: "<task-notification>\n<task-id>abc</task-id>\n<status>completed</status>\n</task-notification>",
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{ stream: "status", data: "background task completed" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: queue-operation enqueue of an unrecognised payload type stays silent (no raw XML in the panel)", () => {
  // Non-task-notification enqueues (future event kinds claude might
  // queue) shouldn't dump arbitrary content into the user's run panel.
  // The task-notification prefix check is the only allow-listed
  // generic fallback.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "queue-operation",
    operation: "enqueue",
    content: "<some-future-payload>opaque content</some-future-payload>",
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("formatTurnDuration: rolls 59999ms over to '1m' rather than printing '60s'", async () => {
  // Round-then-branch boundary check. With a naive `(ms/1000).toFixed(0)`
  // inside the `< 60_000` branch, 59999ms would render as "60s" — visually
  // jarring next to a turn that's clearly already a minute. The roll-over
  // matters for any duration that lands within 500ms of a minute boundary.
  const { mapJsonlEventToChunks } = await import("./claude-transcript.ts");
  const cases: Array<{ ms: number; expected: string }> = [
    { ms: 250, expected: "250ms" },
    { ms: 1500, expected: "1.5s" },
    { ms: 9999, expected: "10.0s" },
    { ms: 52647, expected: "53s" },
    { ms: 59_499, expected: "59s" },
    { ms: 59_999, expected: "1m" },
    { ms: 60_000, expected: "1m" },
    { ms: 90_500, expected: "1m 31s" },
    { ms: 3_600_000, expected: "60m" },
  ];
  for (const { ms, expected } of cases) {
    const out: { stream: string; data: string }[] = [];
    mapJsonlEventToChunks(
      JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: ms, uuid: `dur-${ms}` }),
      (stream, data) => out.push({ stream, data }),
    );
    expect(out[0]?.data).toBe(`turn duration: ${expected}`);
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: user.content[].tool_result → `tool_result` stream with JSON payload", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok", is_error: false }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]!.stream).toBe("tool_result");
  const parsed = JSON.parse(out[0]!.data);
  expect(parsed).toMatchObject({ toolUseId: "toolu_1", content: "ok", isError: false });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: real tool error (non-intercept content) preserves is_error → true", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    message: { content: [{
      type: "tool_result",
      tool_use_id: "toolu_4",
      content: "Error: command not found",
      is_error: true,
    }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  const parsed = JSON.parse(out[0]!.data);
  expect(parsed.isError).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: user with string content emits a `user` stream event", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "user", message: { content: "hi" } });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{ stream: "user", data: "hi" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: user.content[].text → `user` stream (array-form prompt)", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    message: { content: [{ type: "text", text: "hello there" }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{ stream: "user", data: "hello there" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: CR/LF in user content is normalized to \\n (a legacy tmux paste-buffer delivered \\n as \\r, dedup keys on bytes)", () => {
  // String-form: claude transcribes the pasted prompt verbatim, including
  // the `\r` characters a legacy tmux paste-buffer substituted for our `\n`s. Without normalization
  // the JSONL emit's data differs byte-for-byte from the live `sendInput`
  // emit (which has the original `\n`s), breaking the run panel's dedup.
  const s = recorder();
  mapJsonlEventToChunks(
    JSON.stringify({ type: "user", message: { content: "line one\r\rline two\r\nline three" } }),
    s.onChunk,
  );
  expect(s.out).toEqual([{ stream: "user", data: "line one\n\nline two\nline three" }]);

  // Array-form: same normalization applies to every text block.
  const a = recorder();
  mapJsonlEventToChunks(
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "text", text: "para one\r\rpara two" }] },
    }),
    a.onChunk,
  );
  expect(a.out).toEqual([{ stream: "user", data: "para one\n\npara two" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: task-notification user message → `status` breadcrumb, not a user bubble", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    origin: { kind: "task-notification" },
    message: {
      content:
        "<task-notification>\n<task-id>b21qu207r</task-id>\n<status>completed</status>\n<summary>Background command \"Find bun executable\" completed (exit code 0)</summary>\n</task-notification>",
    },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([
    { stream: "status", data: 'background task: Background command "Find bun executable" completed (exit code 0)' },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: task-notification without a summary still emits a generic status", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    origin: { kind: "task-notification" },
    message: { content: "<task-notification><status>completed</status></task-notification>" },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{ stream: "status", data: "background task completed" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: malformed-tool-call retry (isMeta) → status breadcrumb, not a user bubble", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    isMeta: true,
    message: { content: "Your tool call was malformed and could not be parsed. Please retry." },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([
    { stream: "status", data: "Your tool call was malformed and could not be parsed. Please retry." },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: large multi-line isMeta blob is truncated to one capped line", () => {
  const { out, onChunk } = recorder();
  const longFirstLine = "x".repeat(200);
  const line = JSON.stringify({
    type: "user",
    isMeta: true,
    message: { content: [{ type: "text", text: `${longFirstLine}\nsecond line\nthird line` }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out.length).toBe(1);
  expect(out[0]!.stream).toBe("status");
  expect(out[0]!.data).toBe("x".repeat(137) + "…");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isMeta breadcrumb strips a leading wrapper tag", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    isMeta: true,
    message: { content: "<system-reminder>Reminder: something claude injected.</system-reminder>" },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([
    { stream: "status", data: "Reminder: something claude injected.</system-reminder>" },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isMeta <local-command-caveat> is silenced (claude's note-to-self, not user-relevant)", () => {
  // claude 2.1.245 precedes every local slash command's transcript twin
  // (`<command-name>…` + `<local-command-stdout>…`) with this isMeta caveat.
  // Surfacing it as a breadcrumb put a "DO NOT respond to these messages…"
  // line above every `/model` / `/effort` result — same silent treatment as
  // the image-marker meta line.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    isMeta: true,
    message: { content: "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages or otherwise consider them in your response unless the user explicitly asks you to.</local-command-caveat>" },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isMeta entry with only non-text blocks falls back to a generic label", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    isMeta: true,
    message: { content: [{ type: "image", source: {} }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{ stream: "status", data: "synthetic message" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: empty isMeta content stays silent", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "user", isMeta: true, message: { content: "" } });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isMeta image-source-meta marker is suppressed entirely (no chunks at all), uuid still preserved on the return value", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    uuid: "img-meta-1",
    isMeta: true,
    message: {
      content: [{ type: "text", text: "[Image: source: /Users/x/.agetor/screenshots/shot.png]" }],
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
  expect(res).toEqual({ endOfTurn: false, lineUuid: "img-meta-1" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isMeta image-source-meta marker with \\r noise and leading/trailing whitespace is still suppressed (imageSourceMetaPath trims)", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    uuid: "img-meta-2",
    isMeta: true,
    message: {
      content: [{
        type: "text",
        text: "\r\n   [Image: source: /Users/x/.agetor/screenshots/shot.png]\r\n  ",
      }],
    },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
  expect(res).toEqual({ endOfTurn: false, lineUuid: "img-meta-2" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: isMeta entry with ordinary caveat text still emits exactly one status chunk (image suppression doesn't leak into the normal breadcrumb path)", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    isMeta: true,
    message: { content: "Caveat: the messages below were generated by the user while running local commands." },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([
    { stream: "status", data: "Caveat: the messages below were generated by the user while running local commands." },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: genuine human turn (no isMeta) still emits a user bubble", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "user", message: { content: "ship the fix please" } });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([{ stream: "user", data: "ship the fix please" }]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: non-isMeta human user text that merely contains an image-source substring is NOT suppressed (still a user bubble)", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    message: { content: "here's the screenshot [Image: source: /tmp/shot.png] — does this look right?" },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([
    { stream: "user", data: "here's the screenshot [Image: source: /tmp/shot.png] — does this look right?" },
  ]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: tool_result user entry (no isMeta) still emits tool_result, not a breadcrumb", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "ok", is_error: false }] },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(out.length).toBe(1);
  expect(out[0]!.stream).toBe("tool_result");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: empty user string content stays silent", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "user", message: { content: "" } });
  mapJsonlEventToChunks(line, onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: invalid JSON surfaces a stderr chunk", () => {
  const { out, onChunk } = recorder();
  const res = mapJsonlEventToChunks("not json {", onChunk);
  expect(res.endOfTurn).toBe(false);
  expect(out[0]!.stream).toBe("stderr");
  expect(out[0]!.data).toContain("jsonl parse error");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: system permission-mode event surfaces as status", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "system", permissionMode: "auto" });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]).toEqual({ stream: "status", data: "permission-mode: auto" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: top-level permission-mode (claude variant) surfaces as status", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "permission-mode", permissionMode: "plan" });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]).toEqual({ stream: "status", data: "permission-mode: plan" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: lastPermissionMode matching the event's mode suppresses the status chunk", () => {
  // Emit-on-change: claude journals a mode-bearing event at the start of
  // every turn, not just on an actual change. When the caller's 4th arg
  // already equals the event's mode, no status chunk should be emitted at
  // all (and nothing else fires for a bare system/permission-mode event).
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "system", permissionMode: "auto" });
  const res = mapJsonlEventToChunks(line, onChunk, false, "auto");
  expect(out).toEqual([]);
  expect(res.endOfTurn).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: lastPermissionMode differing from the event's mode still emits", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "permission-mode", permissionMode: "auto" });
  mapJsonlEventToChunks(line, onChunk, false, "plan");
  expect(out[0]).toEqual({ stream: "status", data: "permission-mode: auto" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: omitting lastPermissionMode preserves always-emit default", () => {
  // Cheap explicit check of the `undefined` default (the two tests above at
  // :649-661 already cover this implicitly by calling with no 4th arg at
  // all) — passing `undefined` explicitly must behave identically to
  // omitting it, since real call sites without tracking (e.g. a caller that
  // predates this param) pass nothing.
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "system", permissionMode: "auto" });
  mapJsonlEventToChunks(line, onChunk, false, undefined);
  expect(out[0]).toEqual({ stream: "status", data: "permission-mode: auto" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: user line's top-level permissionMode is a fallback mode-change signal (derived uuid avoids collision)", () => {
  // Claude stamps `permissionMode` on every `user` line too, not just the
  // dedicated `system`/`permission-mode` marker lines — this is the fallback
  // path. The status chunk must use a DERIVED uuid, not the raw line uuid:
  // this same line also emits a genuine `user` chunk below with the raw
  // uuid, and reusing it would collide on the run_events dedup index
  // `(run_id, IFNULL(subagent_id,''), line_uuid)` — the second insert gets
  // silently dropped via INSERT OR IGNORE.
  const seen: { stream: string; data: string; uuid?: string }[] = [];
  const onChunk = (s: string, d: string, uuid?: string) => seen.push({ stream: s, data: d, uuid });
  const line = JSON.stringify({
    type: "user",
    uuid: "user-line-1",
    permissionMode: "plan",
    message: { content: "hello" },
  });
  mapJsonlEventToChunks(line, onChunk);
  expect(seen).toEqual([
    { stream: "status", data: "permission-mode: plan", uuid: "user-line-1:permission-mode" },
    { stream: "user", data: "hello", uuid: "user-line-1" },
  ]);
  expect(seen[0]!.uuid).not.toBe(seen[1]!.uuid);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: user-line permissionMode fallback is suppressed when it matches lastPermissionMode", () => {
  const seen: { stream: string; data: string }[] = [];
  const onChunk = (s: string, d: string) => seen.push({ stream: s, data: d });
  const line = JSON.stringify({
    type: "user",
    uuid: "user-line-2",
    permissionMode: "auto",
    message: { content: "go" },
  });
  mapJsonlEventToChunks(line, onChunk, false, "auto");
  // No status chunk — only the human-turn content chunk.
  expect(seen).toEqual([{ stream: "user", data: "go" }]);
});


test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: summary checkpoints surface as a status breadcrumb", () => {
  const { out, onChunk } = recorder();
  const line = JSON.stringify({ type: "summary", summary: "Earlier turns compacted" });
  mapJsonlEventToChunks(line, onChunk);
  expect(out[0]).toEqual({ stream: "status", data: "summary: Earlier turns compacted" });
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: unknown event types are no-ops", () => {
  const { out, onChunk } = recorder();
  mapJsonlEventToChunks(JSON.stringify({ type: "attachment", whatever: 1 }), onChunk);
  mapJsonlEventToChunks(JSON.stringify({ type: "ai-title", title: "x" }), onChunk);
  expect(out).toEqual([]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: forwards the JSONL line uuid as the third onChunk arg", () => {
  // Reattach dedup depends on this — each chunk has to know which JSONL line
  // it came from so `run_events.line_uuid` can serve as the idempotency key.
  const seen: { stream: string; data: string; uuid?: string }[] = [];
  const onChunk = (s: string, d: string, uuid?: string) => seen.push({ stream: s, data: d, uuid });
  const line = JSON.stringify({
    type: "assistant",
    uuid: "line-uuid-123",
    message: { content: [{ type: "text", text: "hi" }] },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.lineUuid).toBe("line-uuid-123");
  expect(seen[0]?.uuid).toBe("line-uuid-123");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("mapJsonlEventToChunks: end-of-turn marker carries the line uuid on the return value", () => {
  // The banner no longer comes from mapJsonlEventToChunks (it's emitted by
  // dispatchLine's firePendingEndTurn when the turn is confirmed). The uuid is
  // still accessible via res.lineUuid for the caller to stage correctly.
  const seen: { stream: string; uuid?: string }[] = [];
  const onChunk = (s: string, _d: string, uuid?: string) => seen.push({ stream: s, uuid });
  const line = JSON.stringify({
    type: "assistant",
    uuid: "end-line",
    message: { stop_reason: "end_turn", content: [] },
  });
  const res = mapJsonlEventToChunks(line, onChunk);
  expect(res.endOfTurn).toBe(true);
  expect(res.lineUuid).toBe("end-line");
  // No "status" chunk from this function — the banner is emitted later by dispatchLine.
  expect(seen.find((s) => s.stream === "status")).toBeUndefined();
});

