#!/usr/bin/env bun
/** Disposable stdio ACP server for the host, orchestrator and browser tests. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv[2] === "--version") {
  console.log("Rovo CLI: 202612.18.1");
  process.exit(0);
}
if (process.argv[2] !== "acp") process.exit(2);

const scenario = process.env.ROVO_STUB_SCENARIO;
const send = (msg: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
let sessionId = "rovo-stub-session";
let promptId: number | string = 0;
const update = (update: object) => send({ method: "session/update", params: { sessionId, update } });
const text = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
function complete(suffix = "") {
  text("Rovo stub ");
  text("replied" + suffix);
  send({ id: promptId, result: { stopReason: "end_turn" } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (process.env.ROVO_STUB_LOG) appendFileSync(process.env.ROVO_STUB_LOG, line + "\n");
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: scenario !== "no-load", mcpCapabilities: { http: true } } } });
  } else if (method === "session/new") {
    if (scenario === "unauth") send({ id, error: { code: -32000, message: "Authentication required" } });
    else send({ id, result: { sessionId } });
  } else if (method === "session/load") {
    sessionId = params.sessionId;
    text("history from the previous turn");
    if (scenario === "missing") send({ id, error: { code: -32002, message: "Session not found" } });
    else send({ id, result: {} });
  } else if (method === "session/prompt") {
    promptId = id;
    const prompt = params.prompt[0].text as string;
    if (prompt.includes("[hold]")) continue;
    if (prompt.includes("[permission]")) {
      send({
        id: "permission-1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "edit-1", title: "Edit example.txt", kind: "edit", rawInput: { path: "example.txt" } },
          options: [
            { optionId: "allow", name: "Allow once", kind: "allow_once" },
            { optionId: "reject", name: "Reject once", kind: "reject_once" },
          ],
        },
      });
    } else {
      if (prompt.includes("[tool]")) {
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Looking up the file" } });
        update({ sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read", rawInput: { path: "example.txt" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed", rawOutput: "contents" });
      }
      complete();
    }
  } else if (method === "session/cancel") {
    send({ id: promptId, result: { stopReason: "cancelled" } });
  } else if (id === "permission-1" && result) {
    complete(": " + (result.outcome.optionId ?? result.outcome.outcome));
  } else {
    send({ id, error: { code: -32601, message: "Unexpected request" } });
  }
}
