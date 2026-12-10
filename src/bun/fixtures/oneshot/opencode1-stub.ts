#!/usr/bin/env bun
/**
 * A stand-in for an OpenCode 1.x `opencode`: `opencode run --format json --thinking [-m <model>]
 * [--auto | --agent plan] [-s <session>] [--title=<t>]`, the argv `buildCommand` (agents.ts)
 * builds for the legacy transport. The prompt comes on stdin (a positional prompt would reach
 * the model wrapped in literal quotes, so the driver never sends one). The stdout is the JSONL
 * `mapOpencodeEvent` (opencode-run-events.ts) reads, in the shapes recorded from 1.19.4
 * (fixtures/opencode/v1-*.jsonl):
 *
 *   {"type":"step_start","sessionID":"ses_...","part":{...}}   the first line: the session id
 *   {"type":"text","sessionID":"ses_...","part":{"type":"text","text":"..."}}
 *   {"type":"step_finish","sessionID":"ses_...","part":{"reason":"stop","tokens":{...},"cost":0}}
 *
 * There is no terminal event: the exit code ends a turn. The session id `ses_...` exists on no
 * line before `step_start`. `-s <id>` resumes: the same id on every line. A resume of an id the
 * stub never issued prints `Error: Session not found` (with colour codes, as OpenCode does) on
 * stderr and exits 1 with no JSON, as v1 does.
 *
 * Also: `--version` prints `1.19.4`.
 * Markers: see stub-util.ts (success, long, permission, error, crash, silent, hang), and
 *   permission  a `bash` tool call: it completes with `--auto`; otherwise (the plan agent, or no
 *               flag) its `tool_use` state is `error`: "The user rejected permission to use
 *               this specific tool call." and the turn goes on
 *   error       an `error` event (name UnknownError, as the bad-model recording) and exit 1
 *   __stub_presession_error__
 *               a failure before any session exists: `Error: ...` on stderr, exit 1, no JSON
 */
import { randomBytes } from "node:crypto";
import {
  errLine, flagValue, hangForever, knowsSession, LONG_LINE_COUNT, logInvocation, longText, outLine, parseScenario,
  readStdin, rememberSession,
} from "./stub-util.ts";

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  await outLine("1.19.4");
} else if (argv[0] !== "run") {
  logInvocation("opencode1", null);
  await errLine(`opencode stub: unsupported command: ${argv.join(" ")}`);
  process.exitCode = 1;
} else {
  const prompt = await readStdin();
  logInvocation("opencode1", prompt);
  const resumeId = flagValue(argv, "-s");
  if (prompt.includes("__stub_presession_error__")) {
    await errLine("\u001b[91m\u001b[1mError: \u001b[0mUnable to connect. Is the computer able to access the url?");
    process.exitCode = 1;
  } else if (resumeId !== null && !knowsSession("opencode1", resumeId)) {
    await errLine("\u001b[91m\u001b[1mError: \u001b[0mSession not found");
    process.exitCode = 1;
  } else {
    await runTurn(resumeId ?? newSessionId(), prompt);
  }
}

/** `ses_` + 12 hex + 14 letters and digits: the shape of a recorded id. */
function newSessionId(): string {
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const tail = Array.from(randomBytes(14), (b) => alphabet[b % alphabet.length]).join("");
  return `ses_${randomBytes(6).toString("hex")}${tail}`;
}

async function runTurn(sessionId: string, prompt: string): Promise<void> {
  const scenario = parseScenario(prompt);
  if (scenario.kind === "silent") return;
  if (!knowsSession("opencode1", sessionId)) rememberSession("opencode1", sessionId);
  const auto = argv.includes("--auto");
  const idPart = (): string => `prt_${randomBytes(10).toString("hex")}`;
  const messageID = `msg_${randomBytes(10).toString("hex")}`;
  const line = async (type: string, part: Record<string, unknown>): Promise<void> => {
    await outLine(JSON.stringify({ type, timestamp: Date.now(), sessionID: sessionId, part }));
  };
  const stepStart = (): Promise<void> => line("step_start", { id: idPart(), messageID, sessionID: sessionId, snapshot: "18eb80fbbbf9160491c007668d5298f1e86cd40a", type: "step-start" });
  const stepFinish = (reason: string): Promise<void> => line("step_finish", {
    id: idPart(), reason, messageID, sessionID: sessionId, type: "step-finish",
    tokens: { total: 7926, input: 7813, output: 22, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0,
  });
  const text = (t: string): Promise<void> => line("text", { id: idPart(), messageID, sessionID: sessionId, type: "text", text: t, time: { start: Date.now(), end: Date.now() } });

  await stepStart();
  switch (scenario.kind) {
    case "hang":
      hangForever();
      return;
    case "crash":
      await text("working on it");
      await errLine("opencode stub: crashed");
      process.exitCode = scenario.code;
      return;
    case "error":
      await outLine(JSON.stringify({
        type: "error", timestamp: Date.now(), sessionID: sessionId,
        error: { name: "UnknownError", data: { message: "Unexpected server error. Check server logs for details.", ref: "err_stub0001" } },
      }));
      process.exitCode = 1;
      return;
    case "long":
      for (let i = 0; i < LONG_LINE_COUNT; i++) await text(longText(i));
      await stepFinish("stop");
      return;
    case "permission": {
      const rejected = !auto;
      await line("tool_use", {
        type: "tool", tool: "bash", callID: `call_${randomBytes(8).toString("hex")}`, id: idPart(), sessionID: sessionId, messageID,
        state: rejected
          ? { status: "error", input: { command: "touch stub-file.txt" }, error: "The user rejected permission to use this specific tool call.", time: { start: Date.now(), end: Date.now() } }
          : { status: "completed", input: { command: "touch stub-file.txt" }, output: "", metadata: { output: "", exit: 0 }, title: "touch stub-file.txt", time: { start: Date.now(), end: Date.now() } },
      });
      await stepFinish("tool-calls");
      await stepStart();
      await text(rejected ? "The command was not allowed." : "Created stub-file.txt.");
      await stepFinish("stop");
      return;
    }
    default:
      await text("Hello from the opencode stub.");
      await stepFinish("stop");
  }
}
