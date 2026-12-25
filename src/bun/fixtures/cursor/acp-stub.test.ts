// POSIX-only test suite (the stub is run as a real child process with a /bin/sh-style environment).
// Windows runs its cross-platform core suites via `bun run test:win`; this file skips explicitly there.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cursorAcpStubArgv, cursorAcpStubEnv, readCursorAcpCapture } from "./acp-stub.ts";
import { snapshotTestEnv, rmTestRoot } from "../../test-data-dir.ts";

// Pinned before anything is spawned: the stub never touches a real home, config or data folder.
const root = mkdtempSync(path.join(tmpdir(), "agetor-cursor-stub-"));
// `bun test` shares one process: every pin below is put back in `afterAll` (S60).
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
process.env.HOME = path.join(root, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
process.env.CODEX_HOME = path.join(root, "codex");
process.env.AGETOR_DATA_DIR = path.join(root, "data");

const { coreSpawn } = await import("../../core-spawn.ts");

afterAll(() => {
  rmTestRoot(root, path.join(root, "data"));
  restoreEnv();
});

type Msg = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: unknown };

/** The stub as a real child: lines in, lines out, and every inbound line in its capture file. */
function startStub(scenario: string) {
  const dir = mkdtempSync(path.join(root, "run-"));
  const capture = path.join(dir, "capture.jsonl");
  const exitFile = path.join(dir, "exit");
  const proc = coreSpawn(cursorAcpStubArgv(), {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", ...cursorAcpStubEnv({ scenario, capture, exitFile }) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const out: Msg[] = [];
  let buf = "";
  const pump = (async () => {
    const stdout = proc.stdout as unknown as AsyncIterable<Uint8Array>;
    const decoder = new TextDecoder();
    for await (const chunk of stdout) {
      buf += decoder.decode(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) out.push(JSON.parse(line) as Msg);
      }
    }
  })();
  const stdin = proc.stdin as unknown as { write(s: string): number; flush(): void };
  return {
    out,
    capture,
    exitFile,
    proc,
    send(msg: unknown) {
      stdin.write(`${JSON.stringify(msg)}\n`);
      stdin.flush();
    },
    async until(predicate: () => boolean, ms = 4000): Promise<void> {
      const start = Date.now();
      while (!predicate()) {
        if (Date.now() - start > ms) throw new Error(`timed out; got ${JSON.stringify(out)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    async reply(id: number | string): Promise<Msg> {
      await this.until(() => out.some((m) => m.id === id && m.method === undefined));
      return out.find((m) => m.id === id && m.method === undefined)!;
    },
    async stop(): Promise<void> {
      proc.kill();
      await proc.exited;
      await pump;
    },
  };
}

const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));
const methodsIn = (capture: string) => readCursorAcpCapture(capture).filter((r) => r.label === "in").map((r) => (r.msg as Msg).method);

test.skipIf(AGETOR_WINDOWS_SKIP)("the env helper names only what it is given, with the variables the script reads", () => {
  expect(cursorAcpStubEnv()).toEqual({});
  expect(cursorAcpStubEnv({ scenario: "ask", capture: "/c", exitFile: "/e" })).toEqual({
    CURSOR_FAKE_SCENARIO: "ask",
    CURSOR_FAKE_CAPTURE: "/c",
    CURSOR_FAKE_EXIT_FILE: "/e",
  });
  const argv = cursorAcpStubArgv();
  expect(argv[0]).toBe(process.execPath);
  expect(argv[1]!.endsWith(path.join("cursor", "acp-stub.ts"))).toBe(true);
  expect(existsSync(argv[1]!)).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("each reply carries the id of its request, number or string, and the handshake results have the pinned shape", async () => {
  const stub = startStub("plain");
  try {
    stub.send({ jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: 1 } });
    stub.send({ jsonrpc: "2.0", id: "abc", method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    stub.send({ jsonrpc: "2.0", id: 9, method: "session/load", params: { sessionId: "sess-old", cwd: "/x", mcpServers: [] } });
    stub.send({ jsonrpc: "2.0", id: 10, method: "session/resume", params: { sessionId: "sess-old2", cwd: "/x", mcpServers: [] } });
    stub.send({ jsonrpc: "2.0", id: 11, method: "session/set_mode", params: { sessionId: "sess-new", modeId: "agent" } });
    stub.send({ jsonrpc: "2.0", id: 12, method: "session/set_config_option", params: { sessionId: "sess-new", configId: "model", value: "m" } });
    expect((await stub.reply(7)).result).toEqual({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
    expect((await stub.reply("abc")).result).toEqual({ sessionId: "sess-new" });
    expect((await stub.reply(9)).result).toEqual({ sessionId: "sess-old" });
    // The real cursor-agent has no session/resume: methodNotFound, with the request's own id.
    const resumed = await stub.reply(10);
    expect(resumed.result).toBeUndefined();
    expect(resumed.error).toEqual({ code: -32601, message: "Method not found" });
    expect((await stub.reply(11)).result).toEqual({});
    expect((await stub.reply(12)).result).toEqual({});
    // Replies come in the order the requests arrived, one per request, nothing else.
    expect(stub.out.map((m) => m.id)).toEqual([7, "abc", 9, 10, 11, 12]);
    expect(stub.out.every((m) => (m as { jsonrpc?: string }).jsonrpc === "2.0")).toBe(true);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/prompt is answered with its own id and a stopReason; usage and thinking scenarios add what the driver maps", async () => {
  const plain = startStub("plain");
  try {
    plain.send({ jsonrpc: "2.0", id: 21, method: "session/prompt", params: { sessionId: "sess-new", prompt: [{ type: "text", text: "hi" }] } });
    expect((await plain.reply(21)).result).toEqual({ stopReason: "end_turn" });
  } finally {
    await plain.stop();
  }
  const usage = startStub("usage");
  try {
    usage.send({ jsonrpc: "2.0", id: 22, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    expect((await usage.reply(22)).result).toEqual({
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 4, cachedReadTokens: 1, cachedWriteTokens: 2 },
    });
  } finally {
    await usage.stop();
  }
  const thinking = startStub("thinking");
  try {
    thinking.send({ jsonrpc: "2.0", id: 23, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    await thinking.reply(23);
    // The four chunks are written before the reply, in order.
    const kinds = thinking.out.map((m) => (m.params as { update?: { sessionUpdate?: string; content?: { text?: string } } } | undefined)?.update?.content?.text ?? `reply:${m.id}`);
    expect(kinds).toEqual(["hmm", " ok", "Hi", " there", "reply:23"]);
  } finally {
    await thinking.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/request_permission is a request with its own id; the client's reply is captured and the prompt waits for it", async () => {
  const stub = startStub("permission");
  try {
    stub.send({ jsonrpc: "2.0", id: 31, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    await stub.until(() => stub.out.some((m) => m.method === "session/request_permission"));
    const req = stub.out.find((m) => m.method === "session/request_permission")!;
    expect(typeof req.id).toBe("number");
    expect((req.params as { options: Array<{ optionId: string; kind: string }> }).options.map((o) => o.kind)).toEqual(["allow_once", "reject_once"]);
    // No answer to the prompt while the request is open.
    await quiet(150);
    expect(stub.out.some((m) => m.id === 31)).toBe(false);
    const answer = { outcome: { outcome: "selected", optionId: "allow-once" } };
    stub.send({ jsonrpc: "2.0", id: req.id, result: answer });
    expect((await stub.reply(31)).result).toEqual({ stopReason: "end_turn" });
    await stub.until(() => readCursorAcpCapture(stub.capture).some((r) => r.label === "permission-result"));
    expect(readCursorAcpCapture(stub.capture).find((r) => r.label === "permission-result")!.msg).toEqual(answer);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/cancel is a notification with no reply; in `hold` it ends the waiting prompt as cancelled, and elsewhere it changes nothing", async () => {
  const stub = startStub("hold");
  try {
    stub.send({ jsonrpc: "2.0", id: 41, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    await quiet(200);
    expect(stub.out).toEqual([]);
    stub.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } });
    const reply = await stub.reply(41);
    expect(reply.result).toEqual({ stopReason: "cancelled" });
    await quiet(100);
    expect(stub.out.length).toBe(1);
    expect(methodsIn(stub.capture)).toEqual(["session/prompt", "session/cancel"]);
  } finally {
    await stub.stop();
  }
  const plain = startStub("plain");
  try {
    plain.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "sess-new" } });
    await quiet(150);
    expect(plain.out).toEqual([]);
  } finally {
    await plain.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("F34: the stub is silent until spoken to, answers only requests it received, and the handshake order it saw is in the capture", async () => {
  const stub = startStub("plain");
  try {
    await quiet(200);
    expect(stub.out).toEqual([]);
    // A reply for a request the stub never sent (the shape a driver feeds too early) is recorded and acted on by nothing.
    stub.send({ jsonrpc: "2.0", id: 424242, result: { outcome: { outcome: "selected", optionId: "x" } } });
    await quiet(150);
    expect(stub.out).toEqual([]);
    // The handshake, sent one step at a time: initialize, session/new, session/prompt.
    stub.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await stub.reply(1);
    stub.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await stub.reply(2);
    stub.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    await stub.reply(3);
    expect(stub.out.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(methodsIn(stub.capture)).toEqual([undefined, "initialize", "session/new", "session/prompt"]);
    const stray = readCursorAcpCapture(stub.capture)[0]!;
    expect(stray.label).toBe("in");
    expect((stray.msg as Msg).id).toBe(424242);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("replay: history is written before the session result of session/load", async () => {
  for (const method of ["session/load"]) {
    const stub = startStub("replay");
    try {
      stub.send({ jsonrpc: "2.0", id: 51, method, params: { sessionId: "sess-r", cwd: "/x", mcpServers: [] } });
      await stub.until(() => stub.out.some((m) => (m.params as { update?: { content?: { text?: string } } } | undefined)?.update?.content?.text === "AFTER_RESOLVE"));
      const idx = stub.out.findIndex((m) => m.id === 51);
      const replayed = stub.out.slice(0, idx).map((m) => (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate);
      expect(replayed, method).toEqual(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"]);
      expect(stub.out[idx]!.result, method).toEqual({ sessionId: "sess-r" });
    } finally {
      await stub.stop();
    }
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("ask: cursor/ask_question blocks the prompt until the client answers, and the answer is captured", async () => {
  const stub = startStub("ask");
  try {
    stub.send({ jsonrpc: "2.0", id: 61, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    await stub.until(() => stub.out.some((m) => m.method === "cursor/ask_question"));
    const req = stub.out.find((m) => m.method === "cursor/ask_question")!;
    expect((req.params as { toolCallId: string }).toolCallId).toBe("call-1");
    await quiet(100);
    expect(stub.out.some((m) => m.id === 61)).toBe(false);
    const answer = { outcome: { outcome: "answered", answers: [{ questionId: "q1", selectedOptionIds: ["a"] }] } };
    stub.send({ jsonrpc: "2.0", id: req.id, result: answer });
    expect((await stub.reply(61)).result).toEqual({ stopReason: "end_turn" });
    expect(readCursorAcpCapture(stub.capture).find((r) => r.label === "ask-result")!.msg).toEqual(answer);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("ask-exit ends the process with code 1 once the exit file exists", async () => {
  const stub = startStub("ask-exit");
  try {
    stub.send({ jsonrpc: "2.0", id: 71, method: "session/prompt", params: { sessionId: "sess-new", prompt: [] } });
    await stub.until(() => stub.out.some((m) => m.method === "cursor/ask_question"));
    await quiet(120);
    expect(stub.proc.exitCode).toBeNull();
    writeFileSync(stub.exitFile, "x");
    expect(await stub.proc.exited).toBe(1);
  } finally {
    await stub.stop();
  }
});
