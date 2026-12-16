#!/usr/bin/env bun
/**
 * A stand-in for `copilot` (GitHub Copilot CLI): `copilot --output-format json --no-color
 * --no-ask-user --session-id <id> --model <m> --mode (interactive|plan) [--allow-all]
 * --usage-output-file <path> ...`, the argv `buildCommand` (agents.ts) builds. The prompt comes
 * on stdin. The stdout is the JSONL `mapCopilotEvent` (copilot-events.ts) reads, in the shapes of
 * 1.0.104: event lines `{type, data, id, timestamp, parentId}` and a final `result` line with
 * no `data`: `{"type":"result","sessionId":"<id>","exitCode":0,"usage":{...}}`. At the end the
 * stub writes the usage JSON to the `--usage-output-file` path, as copilot does.
 *
 * Identity (the gate in agent-status.ts, which reads `--version`):
 *   `--version`                              `GitHub Copilot CLI 1.0.104.` (+ an update line)
 *   ONESHOT_STUB_COPILOT_IDENTITY=aws        `copilot version: v1.34.0`, as AWS Copilot, which
 *                                            ships a binary of the same name, and every other
 *                                            invocation fails with an AWS-style usage error
 * Also: `help config` prints the `model` list the discovery reads (only with COPILOT_OFFLINE=true,
 * as the discovery sets it).
 *
 * The session id is `--session-id`; a resume passes the same id and gets it back in `result`.
 * Markers: see stub-util.ts (success, long, permission, error, crash, silent, hang, linger), and
 *   permission  a `bash` tool call: it succeeds with `--allow-all` (or COPILOT_ALLOW_ALL=true);
 *               otherwise, with `--no-ask-user`, it fails (`success:false`, permission denied)
 *   error       copilot's not-logged-in text on stderr ("No authentication information found"),
 *               exit 1, no JSON
 *   __stub_plan__  a plan: an `exit_plan_mode.requested` event with `planContent`
 *   hang        ends on SIGINT/SIGTERM like real copilot: an `abort` event, a `result` line with
 *               exitCode 0, exit code 0
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import {
  errLine, flagValue, hangForever, LONG_LINE_COUNT, logInvocation, longText, outLine, parseScenario, readStdin,
} from "./stub-util.ts";

const argv = process.argv.slice(2);
const aws = process.env.ONESHOT_STUB_COPILOT_IDENTITY === "aws";

const HELP_CONFIG = [
  "Configuration Settings:",
  "",
  "  `model`: AI model to use for Copilot CLI; can be changed with /model",
  "    command or --model flag option.",
  '    - "claude-sonnet-5.5"',
  '    - "gpt-6.1-sol"',
  "",
].join("\n");

if (argv.includes("--version") || (aws && argv[0] === "version")) {
  logInvocation("copilot", null);
  if (aws) {
    await outLine("copilot version: v1.34.0");
  } else {
    await outLine("GitHub Copilot CLI 1.0.104.");
    await outLine("Run copilot update to check for updates.");
  }
} else if (aws) {
  logInvocation("copilot", null);
  await errLine("Error: unknown flag or command (AWS Copilot): copilot [command]");
  process.exitCode = 1;
} else if (argv[0] === "help" && argv[1] === "config") {
  logInvocation("copilot", null);
  if (process.env.COPILOT_OFFLINE !== "true") {
    await errLine("stub: COPILOT_OFFLINE must be true");
    process.exitCode = 3;
  } else {
    await outLine(HELP_CONFIG);
  }
} else {
  const prompt = await readStdin();
  logInvocation("copilot", prompt);
  await runTurn(prompt);
}

async function runTurn(prompt: string): Promise<void> {
  const scenario = parseScenario(prompt);
  if (scenario.kind === "silent") return;
  const sessionId = flagValue(argv, "--session-id") ?? randomUUID();
  const model = flagValue(argv, "--model") ?? "auto";
  const usageFile = flagValue(argv, "--usage-output-file");
  const allowAll = argv.includes("--allow-all") || process.env.COPILOT_ALLOW_ALL === "true";
  const wantsPlan = prompt.includes("__stub_plan__");
  if (scenario.kind === "error") {
    await errLine("Error: No authentication information found.");
    await errLine("");
    await errLine("Copilot can be authenticated with GitHub using an OAuth Token or a Fine-Grained Personal Access Token.");
    await errLine("To authenticate, you can use any of the following methods:");
    await errLine("  - Start 'copilot' and run the '/login' command");
    await errLine("  - Run 'copilot login'");
    process.exitCode = 1;
    return;
  }
  const picked = model === "auto" ? "claude-sonnet-5.5" : model;
  const ev = async (type: string, data: Record<string, unknown>, ephemeral = false): Promise<void> => {
    await outLine(JSON.stringify({
      type, data, id: randomUUID(), timestamp: new Date().toISOString(), parentId: null, ...(ephemeral ? { ephemeral: true } : {}),
    }));
  };
  const result = async (exitCode: number): Promise<void> => {
    await outLine(JSON.stringify({
      type: "result", timestamp: new Date().toISOString(), sessionId, exitCode,
      usage: { premiumRequests: 1, totalApiDurationMs: 900, sessionDurationMs: 1400 },
    }));
  };
  const writeUsage = (): void => {
    if (!usageFile) return;
    writeFileSync(usageFile, JSON.stringify({
      modelMetrics: { [picked]: { usage: { inputTokens: 1200, outputTokens: 340, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 60 } } },
      totalNanoAiu: 2_500_000_000,
      aiCreditsStatus: "available",
      codeChanges: { linesAdded: 0, linesRemoved: 0, filesModified: [] },
    }));
  };
  await ev("user.message", { content: prompt });
  switch (scenario.kind) {
    case "hang":
      process.on("SIGINT", () => void abortAndExit());
      process.on("SIGTERM", () => void abortAndExit());
      hangForever();
      return;
    case "crash":
      await ev("assistant.message", { messageId: "m1", content: "working on it", model: picked });
      await errLine("copilot stub: crashed");
      process.exitCode = scenario.code;
      return;
    case "long":
      for (let i = 0; i < LONG_LINE_COUNT; i++) await ev("assistant.message", { messageId: `m${i}`, content: longText(i), model: picked });
      break;
    case "permission": {
      await ev("tool.execution_start", { toolCallId: "call_1", toolName: "bash", arguments: { command: "touch stub-file.txt" } });
      if (allowAll) {
        await ev("tool.execution_complete", { toolCallId: "call_1", success: true, result: { content: "" } });
        await ev("assistant.message", { messageId: "m1", content: "Created stub-file.txt.", model: picked });
      } else {
        await ev("tool.execution_complete", {
          toolCallId: "call_1", success: false, error: { message: "Permission denied and could not request permission from user" },
        });
        await ev("assistant.message", { messageId: "m1", content: "The command was not allowed.", model: picked });
      }
      break;
    }
    default:
      if (wantsPlan) {
        await ev(
          "exit_plan_mode.requested",
          { requestId: "plan_req_1", summary: "Stub plan", planContent: "# Stub plan\n\n1. Inspect\n2. Change\n3. Test\n", actions: ["exit_only"], recommendedAction: "exit_only" },
          true,
        );
      }
      await ev("assistant.message", { messageId: "m1", content: "Hello from the copilot stub.", model: picked });
  }
  writeUsage();
  await result(0);
  // A CLI that prints its terminal event and then does not leave (a hung shutdown); no signal handler,
  // so SIGINT or SIGTERM ends it the default way.
  if (scenario.kind === "linger") hangForever();

  async function abortAndExit(): Promise<void> {
    await ev("abort", { reason: "user_abort" });
    await result(0);
    process.exit(0);
  }
}
