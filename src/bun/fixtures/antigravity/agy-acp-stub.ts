#!/usr/bin/env bun
/**
 * A stand-in for `agy`: `agy acp` (the ACP JSON-RPC subset the Antigravity
 * driver uses, over NDJSON on stdio), `agy models`, `agy usage` and
 * `agy --version`. It is a REAL child process, so the driver tests exercise
 * `coreSpawn`, pipes and exit handling, not mocks.
 *
 * The handshake follows the planning probe of agy 1.5.18
 * (docs/plans/antigravity-acp-compliance.md §2). The elicitation, steering,
 * subagent, tier, usage and models shapes follow what agy 1.5.22 sends
 * (docs/plans/antigravity-acp-compliance-spike/results/VERDICTS.md, "Shapes").
 *
 * Environment (read from the harness env the driver passes through):
 *   AGY_STUB_VERSION   what `--version` prints (default 1.5.18).
 *   AGY_STUB_EOF_LINGER_MS
 *                      how long `acp` lives after its stdin closes (default 0:
 *                      it leaves at once). An agent whose host was killed
 *                      outlives its pipes; a test of the step that ends such a
 *                      leftover sets this high. When set, how it left is logged:
 *                      `{"method":"stub:exit","params":{"reason":"EOF"|"SIGTERM"}}`.
 *   AGY_STUB_LOG       file that receives one `{"method","params"}` line per
 *                      request the stub RECEIVES (the method-allowlist proof;
 *                      `session/*` params include the `mcpServers` sent), plus
 *                      `cli:models` / `cli:usage` for those subcommands.
 *   AGY_STUB_USAGE_JSON
 *                      the exact stdout of `usage --json` (any text, so a test
 *                      can print garbage); default: a reply in the 1.5.22 shape.
 *   AGY_STUB_SCENARIO  comma-separated flags (`modes=` and `models=` take a
 *                      comma-separated list of their own, so every entry after
 *                      one belongs to it until the next flag):
 *     version=<x.y.z>      agentInfo.version (default 1.5.18)
 *     unauth               session/new fails with a "not signed in" error;
 *                          `models` and `usage` exit 1
 *     no-auth-methods      initialize lists no authMethods
 *     auth-fail            `authenticate` answers an error
 *     no-resume            session/resume answers an error
 *     no-load              session/load answers an error (and resume too)
 *     modes=a,b            availableModes (default default,accept-edits,plan,auto)
 *     models=a,b           availableModels (default gemini-4-neon-high,...);
 *                          also what `models` prints
 *     base-models          offer the base id (gemini-4-neon) instead of suffixed ones
 *     no-models            no `models` block at all (with `current=`, one that
 *                          names the current model and lists none)
 *     config-models        offer models through `configOptions` only
 *     current=<id>         the session's current model (default the first)
 *     no-current           the session names no current model
 *     tier=<name>          `_meta.antigravity.tier` on session/new, resume, load
 *     mcp-http             initialize advertises `mcpCapabilities.http`
 *     set-mode-fail        session/set_mode answers an error
 *     set-model-fail       session/set_model answers an error
 *     deltas               stream the answer as several small chunks
 *     ignore-cancel        never answer the prompt after session/cancel
 *     late-update          once the client closes stdin, send a usage_update,
 *                          a tool_call and a message chunk, then the stderr
 *                          line `late updates sent`
 *     stop=<reason>        stopReason for a prompt (default end_turn)
 *     elicit               every prompt asks as `__stub_elicit__` does
 *     subagent             every prompt launches as `__stub_subagent__` does
 *     steer-error          a second prompt is answered with an error
 *     steer-ignore         a second prompt is never answered
 *     steer-late-ack       acknowledge a second prompt 300 ms after it arrives
 *     steer-ack-at-cancel  acknowledge a second prompt only as session/cancel
 *                          arrives (a Stop crossing the acknowledgement)
 *     steer-exit           acknowledge a second prompt, then exit
 *     steer-late-error     acknowledge a second prompt, then answer it an error
 *     models-fail          `models` exits 1
 *     usage-fail           `usage` exits 1
 *     usage-hang           `usage` never answers
 *   Prompt markers (anywhere in the prompt text):
 *     __stub_permission__  raise session/request_permission, wait for the reply
 *     __stub_silent_reject__
 *                          the same, but a rejection ends the turn with no text
 *     __stub_tool__        a tool_call, a growing update and a completed update
 *     __stub_plan__        a plan update
 *     __stub_noise__       usage_update (`used: 0`, then 10 of 1000) and other
 *                          updates the driver ignores
 *     __stub_request__     an agent->client fs request (must be answered -32601)
 *     __stub_hang__        never answer the prompt
 *     __stub_echo_key__    print GEMINI_API_KEY in a message chunk, in a tool
 *                          result and on stderr, as a program that echoes its
 *                          environment would (a host's redaction must hide it)
 *     __stub_steerable__[<n>]
 *                          stream "counting", wait for <n> more prompts
 *                          (default 1), finish counting, then answer each with
 *                          `STEERED: <text>`
 *     __stub_elicit__      elicitation/create with one single-choice question
 *                          and its `q1_other`; the reply is echoed in the answer
 *     __stub_elicit_multi__    the same with a multi-select and a single choice
 *     __stub_elicit_mixed__    an enum, a boolean and a string
 *     __stub_elicit_nested__   a nested object (no form can show it)
 *     __stub_elicit_long_message__
 *                          the single-choice form under a 4001-character message
 *     __stub_subagent__    an `invoke_subagent` launch that is acknowledged
 *     __stub_subagent_fail__   the same, failing
 *     __stub_subagent_long__   the same, with a role of 99 characters and an
 *                          emoji, and a prompt of 200000 characters
 *     __stub_handoff__[<next>]
 *                          answer with a pipeline <handoff> block whose `next`
 *                          is <next> (empty or no brackets: null), split into
 *                          5-character message chunks, as real agy splits
 *                          strings mid-token. The last marker in the prompt
 *                          wins. The pieces are logged as `stub:handoff-chunks`.
 *
 * A `session/prompt` that arrives while one is open behaves as agy 1.5.22 does:
 * the open one is answered at once (`end_turn`, no usage), its output goes on,
 * and the turn ends when the newest one is answered.
 */
import { appendFileSync } from "node:fs";

// `agy --version`, the call a harness status probe makes.
if (process.argv.includes("--version")) {
  console.log(process.env.AGY_STUB_VERSION ?? "1.5.18");
  process.exit(0);
}

/** Every flag without a value: what ends a `modes=` / `models=` list. */
const BARE_FLAGS = new Set([
  "unauth", "no-auth-methods", "auth-fail", "no-resume", "no-load", "base-models", "no-models",
  "config-models", "set-mode-fail", "set-model-fail", "deltas", "ignore-cancel",
  "no-current", "mcp-http", "elicit", "subagent", "steer-error", "steer-ignore", "steer-exit",
  "steer-late-error", "steer-late-ack", "steer-ack-at-cancel", "models-fail", "usage-fail", "usage-hang",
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
const currentModel = scenario.has("no-current") ? undefined : (flagValue("current") ?? modelIds[0]);

/* ───────────────────────── `agy models`, `agy usage` ───────────────────── */

async function exitWith(code: number, stdout: string, stderr = ""): Promise<never> {
  if (stderr) process.stderr.write(stderr);
  if (stdout) await new Promise((resolve) => process.stdout.write(stdout, resolve));
  process.exit(code);
}

/** `gemini-4-neon-high` → `Gemini 4 Neon (High)`. */
function modelLabel(id: string): string {
  const effort = /-(low|medium|high|xhigh)$/.exec(id)?.[1];
  const words = (effort ? id.slice(0, -(effort.length + 1)) : id).split("-");
  const base = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  if (!effort) return base;
  return `${base} (${effort === "xhigh" ? "XHigh" : effort.charAt(0).toUpperCase() + effort.slice(1)})`;
}

const DEFAULT_USAGE = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t75%\t2030-01-08T00:00:00Z\n",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.75, reset_time: "2030-01-08T00:00:00Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.5, reset_time: "2030-01-01T05:00:00Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
};

const subcommand = process.argv[2];
if (subcommand === "models") {
  log("cli:models", { argv: process.argv.slice(2) });
  if (scenario.has("unauth") || scenario.has("models-fail")) {
    await exitWith(1, "", "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.\n");
  }
  await exitWith(0, modelIds.map((id) => `${id}\t${modelLabel(id)}\n`).join(""), "Fetching available models...\n");
}
if (subcommand === "usage") {
  log("cli:usage", { argv: process.argv.slice(2) });
  if (scenario.has("usage-hang")) {
    setInterval(() => {}, 1_000);
    await new Promise(() => {});
  }
  if (scenario.has("unauth") || scenario.has("usage-fail")) {
    await exitWith(1, "", "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n");
  }
  const json = process.argv.includes("--json");
  await exitWith(0, json ? (process.env.AGY_STUB_USAGE_JSON ?? `${JSON.stringify(DEFAULT_USAGE)}\n`) : DEFAULT_USAGE.response);
}

/* ───────────────────────── `agy acp` ───────────────────────────────────── */

/** The running turn. A later prompt takes over its reply. */
interface Turn {
  replyTo: unknown;
  /** Texts of the later prompts, answered when the turn finishes. */
  steers: string[];
  /** Prompts that arrived after the first, whatever became of them. */
  arrived: number;
  wake: (() => void) | null;
}

let sessionId = "";
let turn: Turn | null = null;
let cancelled = false;
// agy's own request ids are strings.
let nextAgentRequestId = 1;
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
        ...(currentModel ? { currentValue: currentModel } : {}),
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
      ...(currentModel ? { currentModelId: currentModel } : {}),
      availableModels: modelIds.map((modelId) => ({ modelId, name: modelId })),
    };
  } else if (flagValue("current")) {
    // A current model with no list to choose from.
    out.models = { currentModelId: currentModel };
  }
  const tier = flagValue("tier");
  if (tier) {
    out._meta = { antigravity: { tier: { name: tier, id: "stub-tier", upgradeUri: "https://example.invalid/upgrade" } } };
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

/** One question's schema, as agy writes it: the choices plus `<key>_other`. */
function choiceQuestion(key: string, title: string, labels: string[], multiple = false): Record<string, unknown> {
  const choices = labels.map((label, i) => ({ const: String(i + 1), title: label }));
  return {
    [key]: multiple ? { type: "array", title, items: { anyOf: choices } } : { type: "string", title, oneOf: choices },
    [`${key}_other`]: { type: "string", title: "Other", description: `Optional free-form answer to: ${title}` },
  };
}

/** The properties of the form the prompt asks for, or null for none. */
function elicitationFor(text: string): Record<string, unknown> | null {
  if (text.includes("__stub_elicit_nested__")) {
    return { q1: { type: "object", title: "Which settings?", properties: { depth: { type: "string" } } } };
  }
  if (text.includes("__stub_elicit_mixed__")) {
    return {
      color: { type: "string", title: "Which color should I use?", enum: ["red", "blue"] },
      tests: { type: "boolean", title: "Write tests?" },
      name: { type: "string" },
    };
  }
  if (text.includes("__stub_elicit_multi__")) {
    return {
      ...choiceQuestion("q1", "Which colors do you like?", ["Red", "Blue"], true),
      ...choiceQuestion("q2", "Which size?", ["Small", "Large"]),
    };
  }
  if (text.includes("__stub_elicit__") || text.includes("__stub_elicit_long_message__") || scenario.has("elicit")) {
    return choiceQuestion("q1", "Which color should I use?", ["Red", "Blue"]);
  }
  return null;
}

function subagentLaunch(failed: boolean, long = false): void {
  const input = {
    Prompt: long ? "p".repeat(200_000) : "Read note.txt and return its contents.",
    // The emoji's two code units straddle the 100th character.
    Role: long ? `${"r".repeat(99)}\u{1F600}tail` : "File Reader",
    TypeName: "research",
  };
  const call = { toolCallId: "tc-sub", name: "invoke_subagent", kind: "other", title: "Run invoke_subagent", args: input, rawInput: input };
  update({ sessionUpdate: "tool_call", ...call, status: "in_progress" });
  // `completed` acknowledges the launch; the child sends no output of its own.
  update({ sessionUpdate: "tool_call_update", ...call, status: failed ? "failed" : "completed" });
}

async function askAgentToClient(method: string, params: unknown): Promise<Record<string, unknown>> {
  const id = String(nextAgentRequestId++);
  return await new Promise((resolve) => {
    waiting.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

/** Answer the newest prompt, after the output each later one asked for. */
function finishTurn(running: Turn, pieces: string[]): void {
  for (const c of pieces) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: c } });
  }
  for (const steer of running.steers) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\nSTEERED: ${steer}` } });
  }
  send({
    jsonrpc: "2.0",
    id: running.replyTo,
    result: { stopReason: flagValue("stop") ?? "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
  });
  turn = null;
}

async function runPrompt(running: Turn, text: string): Promise<void> {
  cancelled = false;
  if (text.includes("__stub_hang__")) return;
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about it" } });
  if (text.includes("__stub_noise__")) {
    update({ sessionUpdate: "usage_update", used: 0, size: 1000 });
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
  if (text.includes("__stub_echo_key__")) {
    const key = process.env.GEMINI_API_KEY ?? "";
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `key=${key} ` } });
    update({ sessionUpdate: "tool_call", toolCallId: "tc-key", title: "Run env", kind: "execute", status: "pending", rawInput: { command: "env" } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "tc-key", status: "completed", rawOutput: { stdout: `GEMINI_API_KEY=${key}` } });
    process.stderr.write(`warning: using the key ${key}\n`);
  }
  if (text.includes("__stub_split_key__")) {
    // A key the model quotes back, streamed in two message chunks: no single line holds it whole.
    const key = process.env.GEMINI_API_KEY ?? "";
    const half = Math.floor(key.length / 2);
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `the key is ${key.slice(0, half)}` } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${key.slice(half)} and that is all` } });
  }
  if (text.includes("__stub_request__")) {
    const reply = await askAgentToClient("fs/read_text_file", { sessionId, path: "/etc/hosts" });
    log("client-reply:fs/read_text_file", reply);
  }
  if (text.includes("__stub_subagent_fail__")) subagentLaunch(true);
  else if (text.includes("__stub_subagent_long__")) subagentLaunch(false, true);
  else if (text.includes("__stub_subagent__") || scenario.has("subagent")) subagentLaunch(false);
  let answered = "";
  const form = elicitationFor(text);
  if (form) {
    const call = { toolCallId: "tc-ask", name: "ask_question", kind: "other", title: "Run ask_question" };
    update({ sessionUpdate: "tool_call", ...call, status: "in_progress", rawInput: {} });
    const reply = await askAgentToClient("elicitation/create", {
      sessionId,
      toolCallId: call.toolCallId,
      mode: "form",
      message: text.includes("__stub_elicit_long_message__") ? "m".repeat(4_001) : "The agent has a question.",
      requestedSchema: { type: "object", properties: form },
    });
    log("client-reply:elicitation/create", reply);
    if (cancelled) return;
    update({ sessionUpdate: "tool_call_update", ...call, status: "completed" });
    answered = ` Your answer: ${JSON.stringify(reply.result ?? reply.error)}`;
  }
  if (text.includes("__stub_permission__") || text.includes("__stub_silent_reject__")) {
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
      // agy ends the turn here without a word.
      if (text.includes("__stub_silent_reject__") && !cancelled) {
        finishTurn(running, []);
        return;
      }
    }
  }
  const steerable = /__stub_steerable__(?:\[(\d+)\])?/.exec(text);
  if (steerable) {
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "counting 1 2 " } });
    const wanted = Number(steerable[1] ?? 1);
    while (running.arrived < wanted && !cancelled) {
      await new Promise<void>((resolve) => {
        running.wake = resolve;
      });
    }
    // The turn goes on a while, so a client can Stop it with the steer unanswered.
    if (scenario.has("steer-ignore") || scenario.has("steer-ack-at-cancel")) await Bun.sleep(600);
    if (cancelled || scenario.has("steer-exit") || scenario.has("steer-late-error")) return;
    finishTurn(running, ["3 done counting"]);
    return;
  }
  // `session/cancel` has already answered the prompt.
  if (cancelled) return;
  const handoff = handoffAnswer(text);
  const pieces = handoff === null
    ? chunks(`Hello from the stub. You said: ${text.slice(0, 40)}${answered}`)
    : (handoff.match(/[\s\S]{1,5}/g) ?? []);
  if (handoff !== null) log("stub:handoff-chunks", { pieces });
  finishTurn(running, pieces);
}

let ackAtCancel: (() => void) | null = null;

/** A prompt that arrives while one is open. */
function steerTurn(running: Turn, id: unknown, text: string): void {
  running.arrived += 1;
  const wake = running.wake;
  running.wake = null;
  // The open prompt is answered at once; the newest one now ends the turn.
  const acknowledge = (): void => {
    send({ jsonrpc: "2.0", id: running.replyTo, result: { stopReason: "end_turn" } });
    running.replyTo = id;
    running.steers.push(text);
  };
  const fail = (): void => send({ jsonrpc: "2.0", id, error: { code: -32603, message: "the second prompt failed" } });
  if (scenario.has("steer-ack-at-cancel")) {
    ackAtCancel = acknowledge;
  } else if (scenario.has("steer-error")) {
    fail();
  } else if (scenario.has("steer-late-ack")) {
    setTimeout(() => {
      acknowledge();
      wake?.();
    }, 300);
    return;
  } else if (!scenario.has("steer-ignore")) {
    acknowledge();
    if (scenario.has("steer-exit")) setTimeout(() => process.exit(0), 200);
    if (scenario.has("steer-late-error")) setTimeout(fail, 50);
  }
  wake?.();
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
          ...(scenario.has("mcp-http") ? { mcpCapabilities: { http: true } } : {}),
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
      const text = blocks.map((b) => b.text ?? "").join("\n");
      if (turn) {
        steerTurn(turn, id, text);
        return;
      }
      turn = { replyTo: id, steers: [], arrived: 0, wake: null };
      void runPrompt(turn, text);
      return;
    }
    case "session/cancel":
      cancelled = true;
      turn?.wake?.();
      ackAtCancel?.();
      ackAtCancel = null;
      if (turn && !scenario.has("ignore-cancel")) {
        send({ jsonrpc: "2.0", id: turn.replyTo, result: { stopReason: "cancelled" } });
        turn = null;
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
const eofLingerMs = Number(process.env.AGY_STUB_EOF_LINGER_MS ?? 0);
if (eofLingerMs > 0) {
  process.on("SIGTERM", () => {
    log("stub:exit", { reason: "SIGTERM" });
    process.exit(143);
  });
}
process.stdin.on("end", () => {
  if (eofLingerMs > 0) {
    setTimeout(() => {
      log("stub:exit", { reason: "EOF" });
      process.exit(0);
    }, eofLingerMs);
    return;
  }
  if (scenario.has("late-update") && sessionId) {
    // The client settled the turn and closed stdin, and agy still has
    // something to say. The stderr line comes once those are on the pipe, so
    // a test can wait for it before checking that none of them was mapped.
    log("stub:late-update", {});
    update({ sessionUpdate: "usage_update", used: 777, size: 1000 });
    update({ sessionUpdate: "tool_call", toolCallId: "tc-late", title: "Run late", kind: "execute", status: "completed", rawInput: {} });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE AFTER SETTLE" } });
    process.stdout.write("", () => {
      setTimeout(() => {
        process.stderr.write("late updates sent\n", () => process.exit(0));
      }, 50);
    });
    return;
  }
  process.exit(0);
});
