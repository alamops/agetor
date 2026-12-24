#!/usr/bin/env bun
/**
 * A stand-in for `gemini`: `gemini -m <model> --output-format stream-json [--session-id <id> |
 * --resume <id>] (--yolo | --approval-mode plan) --skip-trust`, the argv `buildCommand`
 * (agents.ts) builds, with the prompt on stdin. A prompt after `-p` is taken too, and then
 * stdin is not read. The stdout is the `stream-json` NDJSON `mapGeminiEvent`
 * (gemini-events.ts) reads, in the shapes recorded from CLI 0.54.0:
 *
 *   {"type":"init","session_id":"<id>","model":"<m>"}
 *   {"type":"message","role":"user","content":"<prompt>"}
 *   {"type":"message","role":"assistant","content":"...","delta":true}
 *   {"type":"result","status":"success","stats":{...}}      the only terminal event
 *
 * The session id is self-issued by the caller: `--session-id` on the first turn, the same id
 * with `--resume` on a follow-up. The stub reports whichever it was given in `init`, and
 * issues a fresh uuid only when given neither. A resume of an id the stub never saw is
 * accepted (the stub does not model gemini's own session store).
 *
 * Also: `--version` prints `0.54.0`.
 * Markers: see stub-util.ts (success, long, permission, error, crash, silent, hang, linger), and
 *   permission   a `write_file` tool call: it succeeds under `--yolo`; in plan mode (no
 *                `--yolo`) its `tool_result` has status `error` and the turn still ends with
 *                a successful `result`
 *   linger       the success turn including its `result`, then the process keeps running until a
 *                signal ends it
 *   error        a top-level `error` event and a `result` with status `error`, exit 1
 *   __stub_untrusted__
 *                what gemini does in a directory it does not trust when `--skip-trust` is
 *                missing: text on stderr, exit 55, no JSON at all
 */
import { randomUUID } from "node:crypto";
import {
  errLine, flagValue, hangForever, LONG_LINE_COUNT, logInvocation, longText, outLine, parseScenario, readStdin,
} from "./stub-util.ts";

const argv = process.argv.slice(2);
const version = argv.includes("--version");
const stdin = version || argv.includes("-p") ? null : await readStdin();
logInvocation("gemini", stdin);

if (version) {
  await outLine("0.54.0");
} else {
  const prompt = stdin ?? flagValue(argv, "-p") ?? "";
  const sessionId = flagValue(argv, "--resume") ?? flagValue(argv, "--session-id") ?? randomUUID();
  const model = flagValue(argv, "-m") ?? "auto";
  const scenario = parseScenario(prompt);
  const yolo = argv.includes("--yolo");
  const ts = (): string => new Date().toISOString();
  const assistant = async (content: string, delta = true): Promise<void> => {
    await outLine(JSON.stringify({ type: "message", role: "assistant", content, delta, timestamp: ts() }));
  };
  if (prompt.includes("__stub_untrusted__")) {
    await errLine("Gemini CLI is not running in a trusted directory. To proceed, either use `--skip-trust`, set the `GEMINI_CLI_TRUST_WORKSPACE=true` environment variable, or trust this directory in interactive mode.");
    process.exitCode = 55;
  } else if (scenario.kind !== "silent") {
    await outLine(JSON.stringify({ type: "init", timestamp: ts(), session_id: sessionId, model }));
    await outLine(JSON.stringify({ type: "message", role: "user", content: prompt, timestamp: ts() }));
    const stats = { total_tokens: 1200, input_tokens: 1100, output_tokens: 100, tool_calls: 0 };
    switch (scenario.kind) {
      case "hang":
        hangForever();
        break;
      case "crash":
        await assistant("working on it");
        await errLine("gemini stub: crashed");
        process.exitCode = scenario.code;
        break;
      case "error":
        await outLine(JSON.stringify({ type: "error", error: { message: "stub: the model returned an error" } }));
        await outLine(JSON.stringify({ type: "result", status: "error", error: { message: "stub: the model returned an error" }, stats, timestamp: ts() }));
        process.exitCode = 1;
        break;
      case "long":
        for (let i = 0; i < LONG_LINE_COUNT; i++) await assistant(longText(i), false);
        await outLine(JSON.stringify({ type: "result", status: "success", stats, timestamp: ts() }));
        break;
      case "permission": {
        const toolId = "write_file__stub0001";
        await outLine(JSON.stringify({
          type: "tool_use", tool_name: "write_file", tool_id: toolId, parameters: { file_path: "stub-file.txt", content: "DONE" }, timestamp: ts(),
        }));
        if (yolo) {
          await outLine(JSON.stringify({ type: "tool_result", tool_id: toolId, status: "success", timestamp: ts() }));
          await assistant("Created stub-file.txt.");
        } else {
          await outLine(JSON.stringify({
            type: "tool_result", tool_id: toolId, status: "error", output: "Tool execution denied by approval mode plan", error: { type: "permission_denied", message: "Tool execution denied by approval mode plan" }, timestamp: ts(),
          }));
          await assistant("The write was not allowed in plan mode.");
        }
        await outLine(JSON.stringify({ type: "result", status: "success", stats: { ...stats, tool_calls: 1 }, timestamp: ts() }));
        break;
      }
      default:
        await assistant("Hello from the gemini stub.");
        await outLine(JSON.stringify({ type: "result", status: "success", stats, timestamp: ts() }));
    }
    // A CLI that prints its terminal event and then does not leave (a child holding its pipes, a hung shutdown).
    if (scenario.kind === "linger") hangForever();
  }
}
