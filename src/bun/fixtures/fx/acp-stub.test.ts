// POSIX-only test suite (the stub is run as a real child process with a /bin/sh-style environment).
// Windows runs its cross-platform core suites via `bun run test:win`; this file skips explicitly there.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fxAcpStubArgv, fxAcpStubEnv, readFxAcpCapture } from "./acp-stub.ts";
import { snapshotTestEnv, rmTestRoot } from "../../test-data-dir.ts";

// Pinned before anything is spawned: the stub never touches a real home, config or data folder.
const root = mkdtempSync(path.join(tmpdir(), "agetor-fx-stub-"));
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

/** The `fx acp` stub as a real child: lines in, lines out, and every inbound line in its capture file. */
function startStub(scenario: string, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(root, "run-"));
  const capture = path.join(dir, "capture.jsonl");
    const proc = coreSpawn(fxAcpStubArgv(), {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", ...fxAcpStubEnv({ scenario, capture, extra }) },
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
    proc,
    send(msg: unknown) {
      this.sendRaw(JSON.stringify(msg));
    },
    sendRaw(line: string) {
      stdin.write(`${line}\n`);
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
const labels = (capture: string) => readFxAcpCapture(capture).map((r) => r.label);
const prompt = (id: number) => ({ jsonrpc: "2.0", id, method: "session/prompt", params: { sessionId: "s", prompt: [{ type: "text", text: "hi" }] } });
const text = (m: Msg) => (m.params as { update?: { content?: { text?: string } } } | undefined)?.update?.content?.text;

test.skipIf(AGETOR_WINDOWS_SKIP)("the env helper names only what it is given and passes the extra variables through", () => {
  expect(fxAcpStubEnv()).toEqual({});
  expect(fxAcpStubEnv({ scenario: "happy", capture: "/c", extra: { FX_FAKE_MCP_HTTP: "1" } })).toEqual({
    FX_FAKE_SCENARIO: "happy",
    FX_FAKE_CAPTURE_FILE: "/c",
    FX_FAKE_MCP_HTTP: "1",
  });
  const argv = fxAcpStubArgv();
  expect(argv[0]).toBe(process.execPath);
  expect(argv[1]!.endsWith(path.join("fx", "acp-stub.ts"))).toBe(true);
  expect(existsSync(argv[1]!)).toBe(true);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("each reply carries the id of its request; session/new, resume and load answer the pinned shapes", async () => {
  const stub = startStub("happy");
  try {
    stub.send({ jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: 1 } });
    stub.send({ jsonrpc: "2.0", id: "abc", method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    stub.send({ jsonrpc: "2.0", id: 9, method: "session/resume", params: { sessionId: "old", cwd: "/x", mcpServers: [] } });
    stub.send({ jsonrpc: "2.0", id: 10, method: "session/load", params: { sessionId: "old", cwd: "/x", mcpServers: [] } });
    stub.send({ jsonrpc: "2.0", id: 11, method: "session/set_mode", params: { sessionId: "s", modeId: "full-access" } });
    stub.send({ jsonrpc: "2.0", id: 12, method: "session/set_mode", params: { sessionId: "s", modeId: "bogus" } });
    stub.send({ jsonrpc: "2.0", id: 13, method: "nope/method", params: {} });
    expect((await stub.reply(7)).result).toEqual({});
    const created = (await stub.reply("abc")).result as { sessionId: string; modes: { currentModeId: string; availableModes: Array<{ id: string }> } };
    expect(created.sessionId).toBe("sess-happy-1");
    expect(created.modes.availableModes.map((m) => m.id)).toEqual(["auto", "ask", "full-access"]);
    expect((await stub.reply(9)).result).toEqual({ modes: created.modes });
    expect((await stub.reply(10)).result).toEqual({});
    expect((await stub.reply(11)).result).toEqual({});
    expect(((await stub.reply(12)) as { error: { code: number } }).error.code).toBe(-32602);
    expect(((await stub.reply(13)) as { error: { code: number; message: string } }).error).toEqual({ code: -32601, message: "method not found (fake): nope/method" });
    expect(stub.out.map((m) => m.id)).toEqual([7, "abc", 9, 10, 11, 12, 13]);
    // A second session/new in one process gets the next id.
    stub.send({ jsonrpc: "2.0", id: 14, method: "session/new", params: {} });
    expect(((await stub.reply(14)).result as { sessionId: string }).sessionId).toBe("sess-happy-2");
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/prompt streams its updates, then answers with its own id and a stopReason", async () => {
  const stub = startStub("happy");
  try {
    stub.send(prompt(21));
    expect((await stub.reply(21)).result).toEqual({ stopReason: "end_turn" });
    const updates = stub.out.filter((m) => m.method === "session/update").map((m) => (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate);
    expect(updates).toEqual(["agent_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"]);
    // All the updates were written before the reply.
    expect(stub.out.findIndex((m) => m.id === 21)).toBe(stub.out.length - 1);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/request_permission has the id perm-1; the client's reply is captured and the prompt ends only after it", async () => {
  const stub = startStub("permission");
  try {
    stub.send(prompt(31));
    await stub.until(() => stub.out.some((m) => m.method === "session/request_permission"));
    const req = stub.out.find((m) => m.method === "session/request_permission")!;
    expect(req.id).toBe("perm-1");
    expect((req.params as { options: Array<{ kind: string }> }).options.map((o) => o.kind)).toEqual(["allow_always", "allow_once", "reject_once"]);
    await quiet(150);
    expect(stub.out.some((m) => m.id === 31)).toBe(false);
    const answer = { outcome: { outcome: "selected", optionId: "allow-once" } };
    stub.send({ jsonrpc: "2.0", id: "perm-1", result: answer });
    expect((await stub.reply(31)).result).toEqual({ stopReason: "end_turn" });
    const reply = readFxAcpCapture(stub.capture).find((r) => r.label === "reply")!;
    expect(reply.msg).toEqual({ jsonrpc: "2.0", id: "perm-1", result: answer });
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("session/cancel: `kill-cancel` answers the waiting prompt `cancelled`, once, and the cancel gets no reply of its own", async () => {
  const stub = startStub("kill-cancel");
  try {
    stub.send(prompt(41));
    await stub.until(() => stub.out.some((m) => text(m) === "working..."));
    await quiet(150);
    expect(stub.out.some((m) => m.id === 41)).toBe(false);
    stub.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } });
    expect((await stub.reply(41)).result).toEqual({ stopReason: "cancelled" });
    await quiet(100);
    expect(stub.out.filter((m) => m.id === 41).length).toBe(1);
    expect(labels(stub.capture)).toEqual(["session/prompt", "session/cancel"]);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("F34: the stub is silent until spoken to, acts on no reply it did not ask for, and the handshake order it saw is in the capture", async () => {
  const stub = startStub("permission");
  try {
    await quiet(200);
    expect(stub.out).toEqual([]);
    // The answer to a permission request, written before the request exists (before any prompt), is
    // recorded and ends nothing; so does a reply for an id the stub never used.
    stub.send({ jsonrpc: "2.0", id: "perm-1", result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    stub.send({ jsonrpc: "2.0", id: "ghost", result: {} });
    await quiet(150);
    expect(stub.out).toEqual([]);
    stub.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    await stub.reply(1);
    stub.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/x", mcpServers: [] } });
    await stub.reply(2);
    stub.send({ jsonrpc: "2.0", id: 3, method: "session/set_mode", params: { sessionId: "s", modeId: "auto" } });
    await stub.reply(3);
    stub.send(prompt(4));
    await stub.until(() => stub.out.some((m) => m.method === "session/request_permission"));
    // The early answer did not end the prompt that came after it.
    await quiet(150);
    expect(stub.out.some((m) => m.id === 4)).toBe(false);
    expect(labels(stub.capture)).toEqual(["reply", "reply", "initialize", "session/new", "session/set_mode", "session/prompt"]);
  } finally {
    await stub.stop();
  }
});

test.skipIf(AGETOR_WINDOWS_SKIP)("scenarios and variables: unauth fails initialize, the MCP capability follows its variable, a malformed line is recorded", async () => {
  const unauth = startStub("unauth");
  try {
    unauth.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(((await unauth.reply(1)) as { error: { code: number } }).error.code).toBe(-32600);
  } finally {
    await unauth.stop();
  }
  const mcp = startStub("happy", { FX_FAKE_MCP_HTTP: "1" });
  try {
    mcp.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect((await mcp.reply(1)).result).toEqual({ agentCapabilities: { mcpCapabilities: { http: true, sse: false } } });
  } finally {
    await mcp.stop();
  }
  const raw = startStub("happy");
  try {
    raw.sendRaw("not json");
    await raw.until(() => labels(raw.capture).includes("malformed-inbound"));
    expect(raw.out).toEqual([]);
  } finally {
    await raw.stop();
  }
});
