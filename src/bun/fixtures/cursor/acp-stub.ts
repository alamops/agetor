// A stand-in for `cursor-agent acp`: newline-delimited JSON-RPC 2.0 over stdio, a REAL child process
// (`bun acp-stub.ts`), scenario-controlled. Extracted unchanged from cursor-acp.test.ts (T24); the
// only additions are the `session/resume` refusal, `session/cancel` and the `hold` scenario.
//
// What it does, in order of the real agent's handshake (live-checked shape; F34: the driver's
// handshake is an `await` chain, so the order the stub RECEIVES the requests in is observable):
//   initialize          -> { protocolVersion: 1 }
//   session/new         -> { sessionId: "sess-new" }
//   session/load        -> { sessionId: <the id sent> }     (`replay` scenario: replays first)
//   session/resume      -> JSON-RPC error -32601 (methodNotFound), as the real cursor-agent answers
//                          (docs/architecture/harness-cursor.md); a driver resumes with session/load
//   session/set_config_option, session/set_mode -> {}
//   session/prompt      -> per scenario; the reply carries the request's own id
//   session/cancel      -> a notification, no reply; only `hold` reacts (see below)
// The stub speaks only after it is spoken to: it writes nothing at start and answers a request
// only with that request's own id. A reply for an id it never sent is recorded and does nothing.
//
// Environment:
//   CURSOR_FAKE_SCENARIO   the scenario (default `plain`)
//   CURSOR_FAKE_CAPTURE    a file that receives one `{label, msg}` line per inbound message (label
//                          `in`, in arrival order) and per `ask-result` / `permission-result`
//   CURSOR_FAKE_EXIT_FILE  `ask-exit` ends the process with code 1 once this file exists
//   CURSOR_FAKE_GATE_FILE  `permission` asks once this file exists
//   CURSOR_FAKE_EOF_LINGER_MS  how long the stub lives after its stdin closes (default 0: it leaves as soon as nothing
//                          else keeps it). An agent whose host was killed outlives its pipes; a test of the step that
//                          ends such a leftover sets this high, so that only that step can end it in time. When set, how
//                          the stub left is captured: `{label: "exit", msg: {reason: "EOF" | "SIGTERM"}}`
//
// Scenarios (`plain` and any unknown one: every prompt ends `end_turn` at once):
//   ask, ask-newline, skip, cancel   cursor/ask_question (tool_call first), the result is captured
//   ask-no-id            the same without a tool call id
//   ask-grow             growing `askQuestion` tool updates, no request
//   two                  two ask_question requests at once
//   thinking             thought and message chunks
//   usage                the prompt reply carries `usage`
//   plan                 a `createPlan` tool call and its completion
//   tool, tool-after-result, tool-failed   shell tool call updates
//   replay               session/new|load replay history before the reply, then one live turn
//   permission           session/request_permission (allow-once / reject-once); the result is captured
//   permission-mcp       the same for a tool of an MCP server of the user's own
//   ask-exit             an ask_question, then exit code 1 when CURSOR_FAKE_EXIT_FILE exists
//   ask-after-kill       a tool call and an ask_question in one chunk; stays 500 ms after SIGTERM
//   hold                 the prompt is not answered until `session/cancel` arrives, then it is
//                        answered `{ stopReason: "cancelled" }`
import fs from "node:fs";

/** argv that runs the stub: `[bun, <this file>]`. */
export function cursorAcpStubArgv(): string[] {
  return [process.execPath, import.meta.path];
}

export interface CursorAcpStubOptions {
  scenario?: string;
  /** Where the stub appends every inbound message. */
  capture?: string;
  /** `ask-exit`, `permission`: the stub exits 1 once this file exists. */
  exitFile?: string;
}

/** The environment variables the stub reads, for the options given. */
export function cursorAcpStubEnv(opts: CursorAcpStubOptions = {}): Record<string, string> {
  const env: Record<string, string> = {};
  if (opts.scenario !== undefined) env.CURSOR_FAKE_SCENARIO = opts.scenario;
  if (opts.capture !== undefined) env.CURSOR_FAKE_CAPTURE = opts.capture;
  if (opts.exitFile !== undefined) env.CURSOR_FAKE_EXIT_FILE = opts.exitFile;
  return env;
}

/** One line of the capture file. */
export interface CursorAcpCaptured { label: string; msg: unknown }

/** Reads a capture file; a missing file is an empty capture. */
export function readCursorAcpCapture(file: string): CursorAcpCaptured[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as CursorAcpCaptured);
}

function runCursorAcpStub(): void {
  const scenario = process.env.CURSOR_FAKE_SCENARIO || "plain";
  const captureFile = process.env.CURSOR_FAKE_CAPTURE || "";
  if (scenario === "ask-after-kill") {
    // The parent kill() sends SIGTERM before it writes the cancelled ask
    // result. Stay up long enough to record that result.
    process.on("SIGTERM", () => {
      setTimeout(() => process.exit(0), 500);
    });
  }
  let buf = "";
  const waiting = new Map<number, (result: unknown) => void>();
  let nextId = 10000;
  let promptId: number | string | null = null;

  function send(msg: unknown): void {
    process.stdout.write(JSON.stringify(msg) + "\n");
  }
  function capture(label: string, msg: unknown): void {
    if (!captureFile) return;
    fs.appendFileSync(captureFile, JSON.stringify({ label, msg }) + "\n");
  }
  function request(method: string, params: unknown): Promise<unknown> {
    const id = nextId++;
    return new Promise<unknown>((resolve) => {
      waiting.set(id, resolve);
      send({ jsonrpc: "2.0", id, method, params });
    });
  }
  function notify(update: unknown): void {
    send({ jsonrpc: "2.0", method: "session/update", params: { update } });
  }
  function replayBeforeSessionResult(id: unknown, sessionId: unknown): void {
    notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAY_ASSISTANT" } });
    notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "REPLAY_THOUGHT" } });
    notify({
      sessionUpdate: "tool_call",
      toolCallId: "replay-1",
      title: "replayed tool",
      rawInput: { command: "replayed-cmd" },
    });
    notify({
      sessionUpdate: "tool_call_update",
      toolCallId: "replay-1",
      status: "completed",
      rawOutput: { stdout: "replayed-out" },
    });
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId } }) + "\n" +
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AFTER_RESOLVE" } } } }) + "\n"
    );
  }
  function endPrompt(result: unknown): void {
    send({ jsonrpc: "2.0", id: promptId, result });
  }

  const Q1 = {
    id: "q1",
    prompt: "Which option?",
    options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }],
    allowMultiple: false,
  };
  const Q2 = {
    id: "q2",
    prompt: "Which other?",
    options: [{ id: "c", label: "Gamma" }, { id: "d", label: "Delta" }],
    allowMultiple: false,
  };

  async function onPrompt() {
    if (scenario === "hold") return;
    if (scenario === "ask-no-id") {
      const result = await request("cursor/ask_question", { title: "Pick one", questions: [Q1] });
      capture("ask-result", result);
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "ask" || scenario === "ask-newline" || scenario === "skip" || scenario === "cancel") {
      const toolCallId = scenario === "ask-newline" ? "call\n1" : "call-1";
      notify({
        sessionUpdate: "tool_call",
        toolCallId,
        rawInput: { _toolName: "askQuestion", title: "Pick one", questions: [Q1] },
      });
      const result = await request("cursor/ask_question", { toolCallId, title: "Pick one", questions: [Q1] });
      capture("ask-result", result);
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawInput: { command: "should-not-replace-the-ask" },
        rawOutput: { answered: true },
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "ask-grow") {
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        rawInput: { _toolName: "askQuestion", title: "Pick", questions: [{ id: "q1", prompt: "Short?", options: [{ id: "a", label: "Alpha" }], allowMultiple: false }] },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        rawInput: { _toolName: "askQuestion", title: "Pick", questions: [{ id: "q1", prompt: "Which option, really?", options: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }], allowMultiple: false }] },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        rawInput: { _toolName: "askQuestion", title: "Pick", questions: [{ id: "q1", prompt: "shrunk", options: [{ id: "a", label: "Alpha" }], allowMultiple: false }] },
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "two") {
      const first = request("cursor/ask_question", { toolCallId: "call-1", title: "Pick one", questions: [Q1] });
      const second = request("cursor/ask_question", { toolCallId: "call-2", title: "Pick two", questions: [Q2] });
      const results = await Promise.all([first, second]);
      capture("ask-result", results);
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "thinking") {
      notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } });
      notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " ok" } });
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } });
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " there" } });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "usage") {
      endPrompt({
        stopReason: "end_turn",
        usage: { inputTokens: 3, outputTokens: 4, cachedReadTokens: 1, cachedWriteTokens: 2 },
      });
      return;
    }
    if (scenario === "plan") {
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "plan-1",
        rawInput: { _toolName: "createPlan", name: "Ship it", plan: "do the thing" },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "plan-1",
        status: "completed",
        rawInput: { command: "should-not-replace-the-plan" },
        rawOutput: { planUri: "" },
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "tool") {
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "sh-1",
        title: "Run ls",
        rawInput: { command: "l" },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-1",
        status: "in_progress",
        rawInput: { command: "ls" },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-1",
        status: "completed",
        rawInput: { command: "ls" },
        rawOutput: { stdout: "a.ts\n", exitCode: 0 },
        content: [{ type: "content", content: { type: "text", text: "ignored" } }],
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "tool-after-result") {
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "sh-3",
        title: "Run ls",
        rawInput: { command: "l" },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-3",
        status: "completed",
        rawInput: { command: "ls" },
        rawOutput: { stdout: "a.ts\n" },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-3",
        status: "completed",
        rawInput: { command: "ls -la" },
        rawOutput: { stdout: "late\n" },
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "tool-failed") {
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "sh-2",
        title: "Run rm",
        status: "failed",
        rawOutput: { stderr: "no" },
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "replay") {
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LIVE_TURN" } });
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "live-1",
        title: "live tool",
        rawInput: { command: "live-cmd" },
      });
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "permission" || scenario === "permission-mcp") {
      const gate = process.env.CURSOR_FAKE_GATE_FILE;
      while (gate && !fs.existsSync(gate)) await new Promise((r) => setTimeout(r, 20));
      const exitFile = process.env.CURSOR_FAKE_EXIT_FILE;
      const exit = exitFile ? setInterval(() => fs.existsSync(exitFile) && process.exit(1), 20) : undefined;
      const result = await request("session/request_permission", {
        sessionId: "sess-new",
        toolCall: scenario === "permission-mcp"
          ? { toolCallId: "mcp-1", title: "linear: create_issue", kind: "other", rawInput: { title: "Prices" } }
          : { toolCallId: "sh-1", title: "Run ls", kind: "execute" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      });
      clearInterval(exit);
      capture("permission-result", result);
      endPrompt({ stopReason: "end_turn" });
      return;
    }
    if (scenario === "ask-exit") {
      const toolCallId = "call-1";
      notify({
        sessionUpdate: "tool_call",
        toolCallId,
        rawInput: { _toolName: "askQuestion", title: "Pick one", questions: [Q1] },
      });
      const id = nextId++;
      waiting.set(id, (result: unknown) => capture("ask-result", result));
      send({
        jsonrpc: "2.0",
        id,
        method: "cursor/ask_question",
        params: { toolCallId, title: "Pick one", questions: [Q1] },
      });
      const exitFile = process.env.CURSOR_FAKE_EXIT_FILE || "";
      const started = Date.now();
      const poll = () => {
        if (exitFile && fs.existsSync(exitFile)) {
          process.exit(1);
          return;
        }
        if (Date.now() - started > 4000) {
          process.exit(1);
          return;
        }
        setTimeout(poll, 15);
      };
      poll();
      return;
    }
    if (scenario === "ask-after-kill") {
      const id = nextId++;
      const ask = {
        jsonrpc: "2.0",
        id,
        method: "cursor/ask_question",
        params: { toolCallId: "call-late", title: "Pick one", questions: [Q1] },
      };
      waiting.set(id, (result: unknown) => capture("ask-result", result));
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "pre-kill",
              title: "before",
              rawInput: { command: "echo hi" },
            },
          },
        }) + "\n" + JSON.stringify(ask) + "\n"
      );
      return;
    }
    endPrompt({ stopReason: "end_turn" });
  }

  function onLine(line: string): void {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    capture("in", msg);
    if (msg.id !== undefined && waiting.has(msg.id) && (Object.prototype.hasOwnProperty.call(msg, "result") || Object.prototype.hasOwnProperty.call(msg, "error"))) {
      const resolve = waiting.get(msg.id);
      waiting.delete(msg.id);
      resolve?.(msg.result);
      return;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      return;
    }
    if (msg.method === "session/new") {
      if (scenario === "replay") {
        replayBeforeSessionResult(msg.id, "sess-new");
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-new" } });
      return;
    }
    if (msg.method === "session/resume") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (msg.method === "session/load") {
      if (scenario === "replay") {
        replayBeforeSessionResult(msg.id, msg.params.sessionId);
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
      return;
    }
    if (msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    }
    if (msg.method === "session/prompt") {
      promptId = msg.id;
      void onPrompt();
      return;
    }
    if (msg.method === "session/cancel") {
      // A notification: no reply. Only `hold` is waiting on it.
      if (scenario === "hold" && promptId !== null) endPrompt({ stopReason: "cancelled" });
      return;
    }
  }

  const eofLingerMs = Number(process.env.CURSOR_FAKE_EOF_LINGER_MS ?? 0);
  if (eofLingerMs > 0) {
    const leave = (reason: "EOF" | "SIGTERM", code: number): void => {
      capture("exit", { reason });
      process.exit(code);
    };
    process.stdin.on("end", () => setTimeout(() => leave("EOF", 0), eofLingerMs));
    process.on("SIGTERM", () => leave("SIGTERM", 143));
  }

  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  });
}

if (import.meta.main) runCursorAcpStub();
