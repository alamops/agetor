#!/usr/bin/env bun
/**
 * A stand-in for `agy acp`: speaks the ACP JSON-RPC subset the Antigravity
 * driver uses, over NDJSON on stdio. It is a REAL child process, so the driver
 * tests exercise `coreSpawn`, pipes and exit handling, not mocks.
 *
 * The default scenario reproduces what the planning probe of agy 1.5.18
 * proved (docs/plans/antigravity-acp-compliance.md §2): `initialize` answers
 * with `agentInfo`, the four auth methods and resume/load/additionalDirectories
 * capabilities. The shapes the probe could not prove (the not-signed-in error,
 * the model call, the stream shape) follow the ACP spec and are calibrated to
 * the owner's transcripts in T22.
 *
 * Environment (read from the harness env the driver passes through):
 *   AGY_STUB_VERSION   what `--version` prints (default 1.5.18).
 *   AGY_STUB_LOG       file that receives one `{"method","params"}` line per
 *                      request the stub RECEIVES (the method-allowlist proof).
 *   AGY_STUB_SCENARIO  comma-separated flags (`modes=` and `models=` take a
 *                      comma-separated list of their own, so every entry after
 *                      one belongs to it until the next flag):
 *     version=<x.y.z>      agentInfo.version (default 1.5.18)
 *     unauth               session/new fails with a "not signed in" error
 *     no-auth-methods      initialize lists no authMethods
 *     auth-fail            `authenticate` answers an error
 *     no-resume            session/resume answers an error
 *     no-load              session/load answers an error (and resume too)
 *     modes=a,b            availableModes (default default,accept-edits,plan,auto)
 *     models=a,b           availableModels (default gemini-4-neon-high,...)
 *     base-models          offer the base id (gemini-4-neon) instead of suffixed ones
 *     no-models            no `models` block at all
 *     config-models        offer models through `configOptions` only
 *     set-mode-fail        session/set_mode answers an error
 *     set-model-fail       session/set_model answers an error
 *     deltas               stream the answer as several small chunks
 *     ignore-cancel        never answer the prompt after session/cancel
 *     stop=<reason>        stopReason for a prompt (default end_turn)
 *   Prompt markers (anywhere in the prompt text):
 *     __stub_permission__  raise session/request_permission, wait for the reply
 *     __stub_tool__        a tool_call, a growing update and a completed update
 *     __stub_plan__        a plan update
 *     __stub_noise__       usage_update and other updates the driver ignores
 *     __stub_request__     an agent->client fs request (must be answered -32601)
 *     __stub_hang__        never answer the prompt
 *     __stub_handoff__[<next>]
 *                          answer with a pipeline <handoff> block whose `next`
 *                          is <next> (empty or no brackets: null), split into
 *                          5-character message chunks, as real agy splits
 *                          strings mid-token. The last marker in the prompt
 *                          wins. The pieces are logged as `stub:handoff-chunks`.
 */
import { appendFileSync } from "node:fs";

// `agy --version`, the one non-ACP call a harness status probe makes.
if (process.argv.includes("--version")) {
  console.log(process.env.AGY_STUB_VERSION ?? "1.5.18");
  process.exit(0);
}

/** Every flag without a value: what ends a `modes=` / `models=` list. */
const BARE_FLAGS = new Set([
  "unauth", "no-auth-methods", "auth-fail", "no-resume", "no-load", "base-models", "no-models",
  "config-models", "set-mode-fail", "set-model-fail", "deltas", "ignore-cancel",
]);
const flags: string[] = [];
let inList = false;
for (const token of (process.env.AGY_STUB_SCENARIO ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
  if (inList && !token.includes("=") && !BARE_FLAGS.has(token)) {
    flags[flags.length - 1] += `,${token}`;
    continue;
  }
  inList = token.startsWith("modes=") || token.startsWith("models=");
  flags.push(token);
}
const scenario = new Set(flags);
const flagValue = (name: string): string | undefined => {
  for (const f of scenario) if (f.startsWith(`${name}=`)) return f.slice(name.length + 1);
  return undefined;
};
const logPath = process.env.AGY_STUB_LOG;

function log(method: string, params: unknown): void {
  if (!logPath) return;
  try {
    appendFileSync(logPath, `${JSON.stringify({ method, params })}\n`);
  } catch {
    /* the log is best effort */
  }
}

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const version = flagValue("version") ?? "1.5.18";
const modeIds = (flagValue("modes") ?? "default,accept-edits,plan,auto").split(",").filter(Boolean);
const defaultModels = scenario.has("base-models")
  ? ["gemini-4-neon", "gemini-3.1-pro", "claude-opus-5-5"]
  : ["gemini-4-neon-high", "gemini-4-neon-low", "gemini-3.1-pro-high", "claude-opus-5-5-high"];
const modelIds = (flagValue("models") ?? defaultModels.join(",")).split(",").filter(Boolean);

let sessionId = "";
let promptId: unknown = null;
let cancelled = false;
let nextAgentRequestId = 9000;
const waiting = new Map<unknown, (reply: Record<string, unknown>) => void>();

function sessionBlock(): Record<string, unknown> {
  const out: Record<string, unknown> = {
    sessionId,
    modes: {
      currentModeId: modeIds[0] ?? "default",
      availableModes: modeIds.map((id) => ({ id, name: id })),
    },
  };
  if (scenario.has("config-models")) {
    out.configOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: modelIds[0],
        options: modelIds.map((value) => ({ value, name: value })),
      },
      {
        id: "thought_level",
        name: "Thought level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
      },
    ];
  } else if (!scenario.has("no-models")) {
    out.models = {
      currentModelId: modelIds[0],
      availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
    };
  }
  return out;
}

function update(u: Record<string, unknown>): void {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
}

function chunks(text: string): string[] {
  if (!scenario.has("deltas")) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += 3) out.push(text.slice(i, i + 3));
  return out;
}

/** The final message for `__stub_handoff__`, or null without the marker. The
 *  last one wins: a step's own instructions follow the pipeline's goal. */
function handoffAnswer(text: string): string | null {
  const last = [...text.matchAll(/__stub_handoff__(?:\[([^\]\n]*)\])?/g)].pop();
  if (!last) return null;
  const handoff = {
    schemaVersion: 1,
    purpose: "stub purpose",
    summary: "the stub finished its step",
    reason: "stub reason",
    next: last[1]?.trim() || null,
    artifacts: [],
    openQuestions: [],
    status: "done",
  };
  return `The step is finished.\n<handoff>\n${JSON.stringify(handoff)}\n</handoff>`;
}

async function askAgentToClient(method: string, params: unknown): Promise<Record<string, unknown>> {
  const id = nextAgentRequestId++;
  return await new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function runPrompt(id: unknown, text: string): Promise<void> {
  promptId = id;
  cancelled = false;
  if (text.includes("__stub_hang__")) return;
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about it" } });
  if (text.includes("__stub_noise__")) {
    update({ sessionUpdate: "usage_update", used: 10, size: 1000 });
    update({ sessionUpdate: "available_commands_update", availableCommands: [] });
    update({ sessionUpdate: "current_mode_update", currentModeId: "plan" });
    update({ sessionUpdate: "session_info_update", title: "x" });
    update({ sessionUpdate: "totally_unknown_update", foo: 1 });
  }
  if (text.includes("__stub_plan__")) {
    update({
      sessionUpdate: "plan",
      entries: [
        { content: "Read the code", status: "completed", priority: "high" },
        { content: "Write the fix", status: "in_progress", priority: "high" },
      ],
    });
  }
  if (text.includes("__stub_tool__")) {
    update({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Run ls", kind: "execute", status: "pending", rawInput: {} });
    update({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "in_progress", rawInput: { command: "ls -la" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: { stdout: "a b c" } });
  }
  if (text.includes("__stub_request__")) {
    const reply = await askAgentToClient("fs/read_text_file", { sessionId, path: "/etc/hosts" });
    log("client-reply:fs/read_text_file", reply);
  }
  if (text.includes("__stub_permission__")) {
    update({ sessionUpdate: "tool_call", toolCallId: "tc-p", title: "Run rm -rf build", kind: "execute", status: "pending", rawInput: { command: "rm -rf build" } });
    const reply = await askAgentToClient("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: "tc-p", title: "Run rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
    log("client-reply:session/request_permission", reply);
    const outcome = (reply.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
    if (outcome?.outcome === "selected" && outcome.optionId === "allow_once") {
      update({ sessionUpdate: "tool_call_update", toolCallId: "tc-p", status: "completed", rawOutput: "done" });
    } else {
      update({ sessionUpdate: "tool_call_update", toolCallId: "tc-p", status: "failed", rawOutput: "skipped" });
    }
  }
  if (cancelled) {
    if (scenario.has("ignore-cancel")) return;
    send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
    return;
  }
  const handoff = handoffAnswer(text);
  const pieces = handoff === null
    ? chunks(`Hello from the stub. You said: ${text.slice(0, 40)}`)
    : (handoff.match(/[\s\S]{1,5}/g) ?? []);
  if (handoff !== null) log("stub:handoff-chunks", { pieces });
  for (const c of pieces) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: c } });
  }
  send({ jsonrpc: "2.0", id, result: { stopReason: flagValue("stop") ?? "end_turn" } });
}

function handle(msg: Record<string, unknown>): void {
  const id = msg.id;
  const method = msg.method as string | undefined;
  const params = (msg.params ?? {}) as Record<string, unknown>;
  if (method === undefined) {
    // A reply to something the stub asked.
    const w = waiting.get(id);
    if (w) {
      waiting.delete(id);
      w(msg);
    }
    return;
  }
  log(method, params);
  const ok = (result: unknown): void => send({ jsonrpc: "2.0", id, result });
  const err = (code: number, message: string): void => send({ jsonrpc: "2.0", id, error: { code, message } });
  switch (method) {
    case "initialize":
      ok({
        protocolVersion: 1,
        agentInfo: { name: "agy", version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
          promptCapabilities: { image: true, embeddedContext: true },
          auth: { logout: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
        authMethods: scenario.has("no-auth-methods")
          ? []
          : [
              { id: "oauth-personal", name: "Log in with Google" },
              { id: "oauth-business", name: "Log in with Gemini Enterprise" },
              { id: "gemini-api-key", name: "Use Gemini API key" },
              { id: "agent-platform", name: "Gemini Enterprise Agent Platform" },
            ],
      });
      return;
    case "authenticate":
      if (scenario.has("auth-fail")) err(-32000, "authentication failed");
      else ok({});
      return;
    case "session/new":
      if (scenario.has("unauth")) {
        err(-32000, "Authentication required: not signed in");
        return;
      }
      sessionId = `stub-session-${process.pid}`;
      ok(sessionBlock());
      return;
    case "session/resume":
      if (scenario.has("no-resume") || scenario.has("no-load")) {
        err(-32002, "Resource not found: session");
        return;
      }
      sessionId = String(params.sessionId);
      ok(sessionBlock());
      return;
    case "session/load":
      if (scenario.has("no-load")) {
        err(-32002, "Resource not found: session");
        return;
      }
      sessionId = String(params.sessionId);
      // The replay of the prior transcript arrives BEFORE the result.
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED-OLD-TURN" } });
      ok(sessionBlock());
      return;
    case "session/set_mode":
      if (scenario.has("set-mode-fail") || !modeIds.includes(String(params.modeId))) err(-32602, "invalid mode");
      else ok({});
      return;
    case "session/set_model":
      if (scenario.has("set-model-fail") || !modelIds.includes(String(params.modelId))) err(-32602, "invalid model");
      else ok({});
      return;
    case "session/set_config_option":
      ok({});
      return;
    case "session/prompt": {
      const blocks = Array.isArray(params.prompt) ? (params.prompt as Array<{ text?: string }>) : [];
      void runPrompt(id, blocks.map((b) => b.text ?? "").join("\n"));
      return;
    }
    case "session/cancel":
      cancelled = true;
      if (promptId !== null && !scenario.has("ignore-cancel")) {
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
        promptId = null;
      }
      return;
    default:
      if (id !== undefined) err(-32601, "Method not found");
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    try {
      handle(JSON.parse(line) as Record<string, unknown>);
    } catch {
      /* ignore a malformed line */
    }
  }
});
process.stdin.on("end", () => {
  process.exit(0);
});
