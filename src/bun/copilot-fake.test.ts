// The scripted GitHub Copilot fake (`AGETOR_COPILOT_DRIVER=fake`, copilot-fake.ts) plays canned turns through the
// real mapper, ported from the old tmux driver's test file (docs/plans/agent-host-claude-sdk.md T70).
import { test, expect, describe, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FX_USAGE_STATUS_PREFIX } from "../shared/types.ts";
import type { RunEventStream } from "../shared/types.ts";
import type { CopilotSubagentSink } from "./copilot-events.ts";
import { rmTestRoot, snapshotTestEnv } from "./test-data-dir.ts";

// copilot-fake.ts reaches db-path.ts through copilot-events.ts: pin the data dir (and the homes) to a temp dir first.
const restoreEnv = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "AGETOR_DATA_DIR"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "cpfk-"));
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
process.env.AGETOR_DATA_DIR = path.join(ROOT, "data");
mkdirSync(process.env.HOME, { recursive: true });
afterAll(() => {
  restoreEnv();
  rmTestRoot(ROOT, path.join(ROOT, "data"));
});

const { COPILOT_LOGIN_STATUS_TEXT, COPILOT_PLAN_TOOL_NAME } = await import("./copilot-events.ts");
const fake = await import("./copilot-fake.ts");

const scratch = mkdtempSync(path.join(tmpdir(), "agetor-copilot-scratch-"));
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type Chunk = { stream: RunEventStream; data: string; lineUuid?: string };
function collect() {
  const chunks: Chunk[] = [];
  const onChunk = (stream: RunEventStream, data: string, lineUuid?: string) =>
    chunks.push({ stream, data, lineUuid });
  return { chunks, onChunk };
}

type SinkCall =
  | { kind: "started"; info: Parameters<CopilotSubagentSink["started"]>[0] }
  | { kind: "event"; parent: string; stream: RunEventStream; data: string; lineUuid: string }
  | { kind: "settled"; toolCallId: string; status: string }
  | { kind: "settleAll"; status: string };
function recordingSink() {
  const calls: SinkCall[] = [];
  const sink: CopilotSubagentSink = {
    started: (info) => calls.push({ kind: "started", info }),
    event: (parent, stream, data, lineUuid) => calls.push({ kind: "event", parent, stream, data, lineUuid }),
    settled: (toolCallId, status) => calls.push({ kind: "settled", toolCallId, status }),
    settleAll: (status) => calls.push({ kind: "settleAll", status }),
  };
  return { sink, calls };
}

/* ────────────────────────────────────────────────────────────────────────── *
 * copilot-fake: scripted turns play through the real mapper.
 * ────────────────────────────────────────────────────────────────────────── */

describe("copilot-fake", () => {
  const input = { runId: "run-fake", sessionId: "sess-fake", model: "auto", subagentMs: 30 };

  test("marker detection: last marker wins, none → basic", () => {
    expect(fake.detectFakeCopilotScenario("hi")).toBe("basic");
    expect(fake.detectFakeCopilotScenario(`x ${fake.FAKE_COPILOT_STREAM_PROMPT_MARKER}`)).toBe("stream");
    expect(fake.detectFakeCopilotScenario(`${fake.FAKE_COPILOT_PLAN_PROMPT_MARKER}`)).toBe("plan");
    expect(fake.detectFakeCopilotScenario(`${fake.FAKE_COPILOT_AUTH_PROMPT_MARKER}`)).toBe("auth");
    expect(
      fake.detectFakeCopilotScenario(`${fake.FAKE_COPILOT_STREAM_PROMPT_MARKER} then ${fake.FAKE_COPILOT_PLAN_PROMPT_MARKER}`),
    ).toBe("plan");
    expect(fake.FAKE_COPILOT_STREAM_PROMPT_MARKER).toBe("__agetor_fake_copilot_stream__");
  });

  test("subagent delay env is parsed with a default and clamp", () => {
    expect(fake.fakeCopilotSubagentMs({})).toBe(1500);
    expect(fake.fakeCopilotSubagentMs({ AGETOR_FAKE_COPILOT_SUBAGENT_MS: "250" })).toBe(250);
    expect(fake.fakeCopilotSubagentMs({ AGETOR_FAKE_COPILOT_SUBAGENT_MS: "-5" })).toBe(1500);
    expect(fake.fakeCopilotSubagentMs({ AGETOR_FAKE_COPILOT_SUBAGENT_MS: "999999" })).toBe(60_000);
  });

  test("stream scenario: thinking, tool card, auto status, subagent sink, usage sentinel", async () => {
    const script = fake.fakeCopilotScript(`go ${fake.FAKE_COPILOT_STREAM_PROMPT_MARKER}`, input);
    const { chunks, onChunk } = collect();
    const { sink, calls } = recordingSink();
    const agent = fake.playFakeCopilotTurn({
      script,
      runId: input.runId,
      sessionId: input.sessionId,
      model: "auto",
      mode: "auto",
      copilotHome: scratch,
      onChunk,
      sink,
    });
    expect(await agent.done).toBe(0);
    const streams = chunks.map((c) => c.stream);
    expect(streams).toContain("thinking");
    expect(streams).toContain("tool_use");
    expect(streams).toContain("tool_result");
    expect(chunks.some((c) => c.data === "GitHub Copilot auto picked claude-sonnet-5.5")).toBe(true);
    expect(calls.map((c) => c.kind)).toEqual(["started", "event", "event", "event", "settled", "settleAll"]);
    const usage = chunks.find((c) => c.data.startsWith(FX_USAGE_STATUS_PREFIX));
    const usagePayload = JSON.parse(usage!.data.slice(FX_USAGE_STATUS_PREFIX.length));
    expect(usagePayload.turn.inputTokens).toBe(1200);
    expect(usagePayload).not.toHaveProperty("aiCredits");
    // Not Plan mode → no plan chunk.
    expect(chunks.some((c) => c.stream === "tool_use" && c.lineUuid?.startsWith("copilot:plan:"))).toBe(false);
  });

  test("plan scenario in Plan mode ends with the copilot_plan tool_use", async () => {
    const script = fake.fakeCopilotScript(fake.FAKE_COPILOT_PLAN_PROMPT_MARKER, input);
    const { chunks, onChunk } = collect();
    const agent = fake.playFakeCopilotTurn({
      script,
      runId: input.runId,
      sessionId: input.sessionId,
      model: "auto",
      mode: "plan",
      copilotHome: scratch,
      onChunk,
    });
    expect(await agent.done).toBe(0);
    const last = chunks[chunks.length - 1]!;
    expect(last.lineUuid).toBe("copilot:plan:run-fake");
    expect(JSON.parse(last.data).input.plan).toContain("# Fake plan");
  });

  test("auth scenario fails with the login status line", async () => {
    const script = fake.fakeCopilotScript(fake.FAKE_COPILOT_AUTH_PROMPT_MARKER, input);
    const { chunks, onChunk } = collect();
    const agent = fake.playFakeCopilotTurn({
      script,
      runId: input.runId,
      sessionId: input.sessionId,
      model: "auto",
      mode: "auto",
      copilotHome: scratch,
      onChunk,
    });
    expect(await agent.done).toBe(1);
    expect(chunks.filter((c) => c.data === COPILOT_LOGIN_STATUS_TEXT)).toHaveLength(1);
  });

  test("kill() stops playback, settles subagents orphaned and resolves 1", async () => {
    const script = fake.fakeCopilotScript(fake.FAKE_COPILOT_STREAM_PROMPT_MARKER, { ...input, subagentMs: 10_000 });
    const { onChunk } = collect();
    const { sink, calls } = recordingSink();
    const agent = fake.playFakeCopilotTurn({
      script,
      runId: input.runId,
      sessionId: input.sessionId,
      model: "auto",
      mode: "auto",
      copilotHome: scratch,
      onChunk,
      sink,
    });
    await Bun.sleep(200);
    agent.kill();
    expect(await agent.done).toBe(1);
    expect(calls[calls.length - 1]).toEqual({ kind: "settleAll", status: "orphaned" });
  });
});
