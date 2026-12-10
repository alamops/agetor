#!/usr/bin/env bun
/**
 * A stand-in for `codex`: `codex exec --json ... [resume <thread>] -`, the argv `buildCommand`
 * (agents.ts) builds. The prompt comes on stdin (`-` is codex's stdin sentinel). The stdout is
 * the `--json` JSONL `mapCodexEvent` (codex-events.ts) reads:
 *
 *   {"type":"thread.started","thread_id":"<id>"}   first line; carries the session id
 *   {"type":"turn.started"}
 *   {"type":"item.completed","item":{"id":"item_0",...}}
 *   {"type":"turn.completed","usage":{...}}        terminal; `turn.failed` on failure
 *
 * Item ids restart at `item_0` on every turn, as real codex does (plan F36): a second turn of
 * one thread repeats the ids of the first. A resume keeps the thread id and prints it again.
 * Resuming an id this stub never issued fails like codex: a line on stderr, exit 1, no JSON.
 *
 * Also: `--version` prints `codex-cli 0.166.0`.
 * Markers: see stub-util.ts (success, long, permission, error, crash, silent, hang, linger).
 *   permission  a shell command the read-only sandbox blocks (command_execution, exit 1); with
 *               `--sandbox workspace-write` or `danger-full-access` the command succeeds
 *   error       `error` then `turn.failed`, exit 1
 */
import { randomUUID } from "node:crypto";
import {
  errLine, flagValue, hangForever, knowsSession, LONG_LINE_COUNT, logInvocation, longText, outLine, parseScenario,
  readStdin, rememberSession,
} from "./stub-util.ts";

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  await outLine("codex-cli 0.166.0");
} else if (argv[0] !== "exec") {
  logInvocation("codex", null);
  await errLine(`codex stub: unsupported command: ${argv.join(" ")}`);
  process.exitCode = 2;
} else {
  const prompt = await readStdin();
  logInvocation("codex", prompt);
  const resumeAt = argv.indexOf("resume");
  const resumeId = resumeAt >= 0 ? (argv[resumeAt + 1] ?? null) : null;
  if (resumeId !== null && !knowsSession("codex", resumeId)) {
    await errLine(`Error: thread/resume failed: no rollout found for thread id ${resumeId}`);
    process.exitCode = 1;
  } else {
    await runTurn(resumeId ?? randomUUID(), prompt);
  }
}

async function runTurn(threadId: string, prompt: string): Promise<void> {
  const scenario = parseScenario(prompt);
  if (scenario.kind === "silent") return;
  if (!knowsSession("codex", threadId)) rememberSession("codex", threadId);
  const sandbox = flagValue(argv, "--sandbox") ?? "workspace-write";
  let n = 0;
  const message = async (text: string): Promise<void> => {
    await outLine(JSON.stringify({ type: "item.completed", item: { id: `item_${n++}`, type: "agent_message", text } }));
  };
  await outLine(JSON.stringify({ type: "thread.started", thread_id: threadId }));
  await outLine(JSON.stringify({ type: "turn.started" }));
  switch (scenario.kind) {
    case "hang":
      hangForever();
      return;
    case "crash":
      await message("working on it");
      await errLine("codex stub: crashed");
      process.exitCode = scenario.code;
      return;
    case "error":
      await outLine(JSON.stringify({ type: "error", message: "stub: the model returned an error" }));
      await outLine(JSON.stringify({ type: "turn.failed", error: { message: "stub: the model returned an error" } }));
      process.exitCode = 1;
      return;
    case "long":
      for (let i = 0; i < LONG_LINE_COUNT; i++) await message(longText(i));
      break;
    case "permission": {
      const blocked = sandbox === "read-only";
      const id = `item_${n++}`;
      await outLine(JSON.stringify({
        type: "item.started",
        item: { id, type: "command_execution", command: "/bin/sh -lc 'touch stub-file.txt'", aggregated_output: "", exit_code: null, status: "in_progress" },
      }));
      await outLine(JSON.stringify({
        type: "item.completed",
        item: {
          id,
          type: "command_execution",
          command: "/bin/sh -lc 'touch stub-file.txt'",
          aggregated_output: blocked ? "touch: stub-file.txt: Operation not permitted\n" : "",
          exit_code: blocked ? 1 : 0,
          status: blocked ? "failed" : "completed",
        },
      }));
      await message(blocked ? "The sandbox blocked the command." : "Created stub-file.txt.");
      break;
    }
    default:
      await message("Hello from the codex stub.");
  }
  await outLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 0, output_tokens: 40 } }));
  if (scenario.kind === "linger") hangForever();
}
