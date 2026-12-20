import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AcpLineMeta, AcpReplayHooks, AcpTransport } from "./acp-host-transport.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const dir = mkdtempSync(path.join(tmpdir(), "agetor-rovo-acp-"));
process.env.AGETOR_DATA_DIR = dir;
const { driveRovo } = await import("./rovo-acp.ts");
afterAll(() => { rmTestDataDir(dir); });

/** The wire as seen by the driver, with the host's replay annotations. */
function driver(logOnly = false, resumeSessionId: string | null = null) {
  let line!: (line: string, meta: AcpLineMeta) => void;
  let hooks!: AcpReplayHooks;
  let seq = 0;
  let killed = false;
  const sent: Record<string, unknown>[] = [];
  const rows: Array<[string, string, string | undefined]> = [];
  const transport: AcpTransport = {
    kind: "host", answersPermissions: false, replaying: true, exited: new Promise(() => {}),
    writeLine: (message) => { sent.push(JSON.parse(message)); },
    kill: () => { killed = true; },
    onStdout: (cb) => { line = cb; },
    start: (cb) => { hooks = cb; if (logOnly) hooks.logOnly(); },
    dispose: () => hooks.detached(),
    onLive() {}, onStdoutEnd() {}, onStderr() {}, onFatal() {}, closeStdin() {},
  };
  const agent = driveRovo(transport, {
    version: 1, taskId: "task", runId: "run", cwd: dir, resumeSessionId,
  }, "prompt", { onChunk: (stream, data, key) => rows.push([stream, data, key]) });
  const receive = (body: object, meta: Partial<AcpLineMeta> = {}) =>
    line(JSON.stringify({ jsonrpc: "2.0", ...body }), { seq: ++seq, logOnly, replay: true, ...meta });
  const message = (text: string) => receive({
    method: "session/update",
    params: { sessionId: "sid", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  });
  const end = () => receive({ id: 3, result: { stopReason: "end_turn" } }, { promptReply: true, allPromptsReplied: true });
  return { agent, sent, rows, receive, message, end, killed: () => killed };
}

function replay(logOnly = false) {
  const r = driver(logOnly);
  r.receive({ id: 1, result: { protocolVersion: 1 } });
  r.receive({ id: 2, result: logOnly ? {} : { sessionId: "sid" } }, { sessionReply: true });
  return r;
}

test("a previously answered card is still a text boundary and produces no second answer", async () => {
  const r = replay();
  r.message("before");
  r.receive({ id: 7, method: "session/request_permission", params: { sessionId: "sid" } }, { answered: "selected:reject" });
  r.message("after");
  r.end();
  expect(await r.agent.done).toBe(0);
  expect(r.rows).toEqual([["assistant", "before", "rovo:run:1:assistant:3"], ["assistant", "after", "rovo:run:1:assistant:5"]]);
  expect(r.sent.map((m) => m.method)).toEqual(["initialize", "session/new", "session/prompt"]);
});

test("malformed permission choices, other sessions and unsupported requests cannot grant access", () => {
  const r = replay();
  const option = { optionId: "allow", kind: "allow_once", name: "Allow once" };
  const params = { sessionId: "sid", toolCall: { toolCallId: "edit" }, options: [option] };
  r.receive({ id: 7, method: "session/request_permission", params: { ...params, options: [option, option] } });
  r.receive({ id: 8, method: "session/request_permission", params: { ...params, sessionId: "other" } });
  r.receive({ id: 9, method: "fs/read_text_file", params: { sessionId: "sid" } });
  r.receive({ id: 10, method: "terminal/create", params: { sessionId: "sid" } });
  const cancelled = { outcome: { outcome: "cancelled" } };
  expect(r.sent.slice(3)).toMatchObject([
    { id: 7, result: cancelled }, { id: 8, result: cancelled },
    { id: 9, error: { code: -32601 } }, { id: 10, error: { code: -32601 } },
  ]);
  r.agent.kill();
  expect(r.sent.at(-1)).toMatchObject({ method: "session/cancel", params: { sessionId: "sid" } });
});

test("log-only playback without a known session id waits for the prompt result", async () => {
  const r = replay(true);
  expect(r.killed()).toBe(false);
  r.end();
  expect(await r.agent.done).toBe(0);
  expect(r.sent.some((m) => m.method === "session/prompt")).toBe(false);
});

for (const [method, error, detail] of [
  ["initialize", { code: -32000, message: "Unauthorized" }, "Unauthorized Run `rovo login` in a terminal and try again."],
  ["session/new", { code: -32603, message: "Session creation failed" }, "Session creation failed"],
  ["session/load", { code: -32602, message: "Session not found" }, "Session not found"],
] as const) {
  test(`log-only ${method} error ends the turn without waiting for a prompt reply`, async () => {
    const r = driver(true, method === "session/load" ? "sid" : null);
    if (method === "initialize") r.receive({ id: 1, error });
    else {
      r.receive({ id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      r.receive({ id: 2, error }, { sessionReply: true });
    }
    expect(r.killed()).toBe(true);
    expect(await r.agent.done).toBe(1);
    expect(r.agent.sessionIdForSettlement).toBeNull();
    expect(r.rows).toEqual([
      ["status", `Rovo CLI: ${detail}`, "rovo:run:1:status"],
      ["stderr", `Rovo CLI: ${detail}`, "rovo:run:1:error"],
    ]);
    expect(r.sent.map((m) => m.method)).toEqual(["initialize"]);
  });
}

test("log-only session/load success restores the id and waits for the recorded prompt reply", async () => {
  const r = driver(true, "sid");
  r.receive({ id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  r.receive({ id: 2, result: {} }, { sessionReply: true });
  expect(r.agent.sessionIdForSettlement).toBe("sid");
  expect(r.killed()).toBe(false);
  r.message("answer");
  r.end();
  expect(await r.agent.done).toBe(0);
  expect(r.rows).toEqual([["assistant", "answer", "rovo:run:1:assistant:3"]]);
  expect(r.sent.map((m) => m.method)).toEqual(["initialize"]);
});
