/**
 * A stand-in for the model behind every harness, so a check can prove what a harness showed its model without an account.
 * It speaks the Anthropic, Gemini, OpenAI chat and OpenAI Responses formats on one port.
 *
 *   PORT=7805 bun docs/plans/crew-spike/stand-in-model.ts [log file]
 *
 * It answers with the message codes ("C-1", "C-2", …) it can see in the whole request. "ASK-PING" in the last message makes
 * it call the tool named ping, "ASK-PATCH" makes it try to write a file (Codex only). Not product code.
 */
import { appendFileSync } from "node:fs";

type Json = Record<string, unknown>;
type Call = { name: string; namespace?: string; args: Json };
const log = process.argv[2];
let count = 0;

/** Every string in a value, so a message is found wherever a format puts it. */
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

/** Tool names in any of the four formats; a Codex namespace is written "namespace.tool". */
function toolNames(tools: Json[] = []): string[] {
  return tools.flatMap((t) => {
    if (Array.isArray(t.functionDeclarations)) return t.functionDeclarations.map((f: Json) => String(f.name));
    if (Array.isArray(t.tools)) return t.tools.map((x: Json) => `${String(t.name)}.${String(x.name)}`);
    return [String(t.name ?? (t.function as Json | undefined)?.name ?? t.type)];
  });
}

const json = (body: unknown) => Response.json(body);
const stream = (events: [string | null, unknown][]) =>
  new Response(events.map(([type, data]) => `${type ? `event: ${type}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

function anthropic(id: number, body: Json, size: number, text: string, call: Call | null): Response {
  const usage = { input_tokens: Math.ceil(size / 4), output_tokens: 5 };
  const block = call ? { type: "tool_use", id: `toolu_${id}`, name: call.name, input: call.args } : { type: "text", text };
  const stop_reason = call ? "tool_use" : "end_turn";
  const message = { id: `msg_${id}`, type: "message", role: "assistant", model: body.model, content: [block], stop_reason, stop_sequence: null, usage };
  if (!body.stream) return json(message);
  const delta = call ? { type: "input_json_delta", partial_json: JSON.stringify(call.args) } : { type: "text_delta", text };
  return stream([
    ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: call ? { ...block, input: {} } : { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }],
    ["message_stop", { type: "message_stop" }],
  ]);
}

function gemini(url: string, text: string, call: Call | null): Response {
  const part = call ? { functionCall: { name: call.name, args: call.args } } : { text };
  const body = {
    candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  };
  return url.includes("stream") ? stream([[null, body]]) : json(body);
}

function chat(id: number, body: Json, text: string, call: Call | null): Response {
  const base = { id: `chat_${id}`, object: "chat.completion.chunk", created: 1, model: body.model };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const message = call
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { role: "assistant", content: text };
  const finish_reason = call ? "tool_calls" : "stop";
  if (!body.stream) return json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason }], usage });
  return stream([
    [null, { ...base, choices: [{ index: 0, delta: message, finish_reason: null }] }],
    [null, { ...base, choices: [{ index: 0, delta: {}, finish_reason }], usage }],
    [null, "[DONE]"],
  ]);
}

function responses(id: number, body: Json, item: Json): Response {
  const response = {
    id: `resp_${id}`, object: "response", status: "completed", model: body.model, output: [item],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
  };
  if (!body.stream) return json(response);
  return stream([
    ["response.created", { type: "response.created", response: { ...response, status: "in_progress", output: [] } }],
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    ["response.completed", { type: "response.completed", response }],
  ]);
}

/** What Codex's model does next. Codex shows it an MCP tool only after it searched for one. */
function responsesItem(id: number, last: string, tools: string[], text: string, call: Call | null, asksPing: boolean): Json {
  const done = { status: "completed" };
  const fn = (name: string, namespace?: string): Json => ({ type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name, ...(namespace ? { namespace } : {}), arguments: "{}", ...done });
  if (last.includes("ASK-PATCH")) {
    return { type: "custom_tool_call", id: `ct_${id}`, call_id: `ct_${id}`, name: "apply_patch", input: "*** Begin Patch\n*** Add File: written.txt\n+hi\n*** End Patch\n", ...done };
  }
  if (last.includes("tool_search_output")) return fn("ping", last.match(/mcp__[a-z]+/)?.[0]);
  if (call) return fn(call.name, call.namespace);
  if (asksPing && tools.includes("tool_search")) {
    return { type: "tool_search_call", id: `ts_${id}`, call_id: `ts_${id}`, execution: "client", arguments: { query: "ping", limit: 8 }, ...done };
  }
  return { type: "message", id: `m_${id}`, role: "assistant", content: [{ type: "output_text", text, annotations: [] }], ...done };
}

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 7805),
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/models")) return json({ object: "list", data: [{ id: "fake", object: "model" }], models: [] });
    const raw = await req.text();
    const body = (raw ? JSON.parse(raw) : {}) as Json;
    if (/count_?tokens/i.test(path)) return json({ input_tokens: 10, totalTokens: 10 });

    const id = ++count;
    const input = (body.messages ?? body.contents ?? body.input ?? []) as Json[];
    const seen = strings(input).join("\n");
    const last = JSON.stringify(input.at(-1) ?? "");
    const codes = [...new Set([...seen.matchAll(/C-(\d+)\b/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
    const missing = codes.some((c, i) => c !== i + 1);
    const tools = toolNames(body.tools as Json[] | undefined);
    const isResult = /tool_result|functionResponse|function_call_output|custom_tool_call_output|"role":"tool"/.test(last);
    const asksPing = !isResult && seen.includes("ASK-PING");
    const ping = tools.find((t) => /ping/i.test(t));
    const [name, namespace] = (ping ?? "").split(".").reverse();
    const call: Call | null = asksPing && ping ? { name: name!, ...(namespace ? { namespace } : {}), args: {} } : null;
    const result = isResult ? ` Tool said: ${last.match(/pong|rejected|Success/)?.[0] ?? "something else"}.` : "";
    const text = `I can see ${codes.length} codes, ${missing ? "SOME MISSING" : "none missing"}, the last is C-${codes.at(-1) ?? 0}, in ${seen.length} characters.${result}`;
    if (log) appendFileSync(log, `${JSON.stringify({ id, path, codes: codes.length, missing, characters: seen.length, tools, call: call?.name ?? null, isResult })}\n`);

    if (path.endsWith("/messages")) return anthropic(id, body, raw.length, text, call);
    if (/generateContent/i.test(path)) return gemini(path, text, call);
    if (path.endsWith("/responses")) return responses(id, body, responsesItem(id, last, tools, text, call, asksPing));
    if (path.endsWith("/completions")) return chat(id, body, text, call);
    return new Response("no such route", { status: 404 });
  },
});
