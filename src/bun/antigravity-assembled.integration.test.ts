// POSIX-only test suite (shell/ssh stubs and macOS paths).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// A Google-account Antigravity harness driven end to end by the CLI token
// (docs/architecture/harness-antigravity.md): the CLI's own client against a
// real `Bun.serve`, the real orchestrator and ACP driver, and the `agy acp`
// stub as the child. Create, start, a follow-up, a question card and its answer;
// then the pipeline runner launching an Antigravity helper for a step that
// delegated (docs/architecture/pipelines.md). The claude step is the fake
// driver; nothing here reaches a real CLI.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { rmTestDataDir, snapshotTestEnv } from "./test-data-dir.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-agy-assembled-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
// Turns here run the stub on real agent hosts: HOME and the other agents' folders are this file's own (S40).
const restorePins = snapshotTestEnv(["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
if (!AGETOR_WINDOWS_SKIP) {
  process.env.HOME = path.join(DATA_DIR, "pinned-home");
  process.env.CLAUDE_CONFIG_DIR = path.join(DATA_DIR, "pinned-claude");
  process.env.CODEX_HOME = path.join(DATA_DIR, "pinned-codex");
  for (const d of [process.env.HOME, process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]) mkdirSync(d, { recursive: true });
  // The pipeline case's lead is a (fake-driver) Claude step: with no `.claude.json` here the login pre-flight refuses it.
  writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json"), "{}");
}
// Unique across src/ and e2e/.
const PORT = 5242;

// The one binary an Antigravity turn may run here. The wrapper pins the stub's
// own variables, so another file's leftovers can't change what it does.
const STUB = path.resolve(import.meta.dir, "fixtures/antigravity/agy-acp-stub.ts");
const WRAPPER = path.join(DATA_DIR, "agy");
const STUB_LOG = path.join(DATA_DIR, "agy-stub.log");
writeFileSync(
  WRAPPER,
  `#!/bin/sh\nunset AGY_STUB_SCENARIO AGY_STUB_USAGE_JSON\n`
    + `export AGY_STUB_VERSION=1.5.22 AGY_STUB_LOG='${STUB_LOG}'\nexec "${process.execPath}" "${STUB}" "$@"\n`,
);
chmodSync(WRAPPER, 0o755);

/** `undefined` removes the variable for this file's tests. `bun test` runs every
 *  file in one process, so another file may have left any of these set. */
const ENV: Record<string, string | undefined> = {
  AGETOR_API_PORT: String(PORT),
  // The real ACP driver, against the stub.
  AGETOR_ANTIGRAVITY_DRIVER: undefined,
  AGETOR_ANTIGRAVITY_BIN: WRAPPER,
  AGETOR_CLAUDE_DRIVER: "fake",
  AGETOR_CLAUDE_BIN: "/bin/echo",
  AGETOR_CLAUDE_ARGS: "",
};
const savedEnv: Record<string, string | undefined> = {};

const STUB_REPLY = "Hello from the stub";
const WAIT_MS = 60_000;

type Stoppable = { stop: (force?: boolean) => void };
let server: Stoppable | null = null;
let db: typeof import("./db.ts");
let client: import("../cli/api-client.ts").AgetorClient;
let restoreHarnesses: () => void = () => {};
const taskIds: string[] = [];
const pipelineIds: string[] = [];
const profileIds: string[] = [];

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const fakeSeams = Object.keys(process.env).filter((k) => k.startsWith("AGETOR_FAKE_"));
  for (const key of [...Object.keys(ENV), ...fakeSeams]) {
    savedEnv[key] = process.env[key];
    const value = ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  db = await import("./db.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  db.harnesses.setEnabled("antigravity", true);
  db.harnesses.setEnabled("claude-code", true);
  (await import("./pipeline-runner.ts")).initPipelineRunner();
  const { startApiServer } = await import("./server.ts");
  const { CLI_TOKEN } = await import("./api-config.ts");
  const { AgetorClient } = await import("../cli/api-client.ts");
  server = startApiServer() as unknown as Stoppable;
  client = new AgetorClient({ port: PORT, token: CLI_TOKEN });
}, 60_000);

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  const { deleteTask } = await import("./orchestrator.ts");
  for (const id of taskIds) if (db.tasks.get(id)) await deleteTask(id).catch(() => {});
  for (const id of pipelineIds) db.pipelines.delete(id);
  for (const id of profileIds) db.agentProfiles.delete(id);
  server?.stop(true);
  // A turn's settle reads usage and probes status in the background.
  await Bun.sleep(500);
  restoreHarnesses();
  (await import("./usage/antigravity-usage.ts")).__testing.reset();
  (await import("./agent-discovery.ts")).__testing.resetForTests();
  (await import("./model-discovery.ts")).__testing.resetForTests();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  restorePins();
  rmTestDataDir(DATA_DIR);
}, 60_000);

async function waitFor<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, what: string): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > WAIT_MS) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

interface StubCall {
  method: string;
  params: any;
}

function stubCalls(): StubCall[] {
  if (!existsSync(STUB_LOG)) return [];
  return readFileSync(STUB_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StubCall);
}

const paramsOf = (calls: StubCall[], method: string) => calls.filter((c) => c.method === method).map((c) => c.params);

function eventsText(runId: string, stream?: string): string {
  return db.runs
    .events(runId)
    .filter((e) => !stream || e.stream === stream)
    .map((e) => e.data)
    .join("\n");
}

async function settled(runId: string) {
  return waitFor(() => {
    const r = db.runs.get(runId);
    return r && r.status !== "running" ? r : null;
  }, `run ${runId} to settle`);
}

const runsOf = (taskId: string) => db.runs.listForTask(taskId).sort((a, b) => a.startedAt - b.startedAt);

describe.skipIf(AGETOR_WINDOWS_SKIP)("the CLI token drives a Google-account Antigravity task on the stub child", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("create, start, send, and answer the question card: both turns run on agy", async () => {
    const harnessList = (await (await fetch(`http://127.0.0.1:${PORT}/harnesses`, {
      headers: { authorization: `Bearer ${(await import("./api-config.ts")).CLI_TOKEN}` },
    })).json()) as { harnesses: Array<{ id: string; antigravitySignIn?: string }> };
    expect(harnessList.harnesses.find((h) => h.id === "antigravity")?.antigravitySignIn).toBe("google-account");

    const before = stubCalls().length;
    // No mode and no model: the class default and the stored default model.
    const task = await client.createTask({
      title: "agy assembled",
      prompt: "look around",
      agent: "antigravity",
      workdir: mkdtempSync(path.join(DATA_DIR, "wd-")),
      isolation: "none",
    });
    taskIds.push(task.id);

    const started = await client.startTask(task.id);
    if (started.queued) throw new Error("the task has no project to wait in");
    const first = await settled(started.runId);
    expect({ status: first.status, text: eventsText(first.id) }).toMatchObject({ status: "succeeded" });
    expect(eventsText(first.id, "assistant")).toContain(`${STUB_REPLY}. You said: look around`);

    const turn1 = stubCalls().slice(before);
    expect(paramsOf(turn1, "initialize")[0].clientCapabilities.elicitation).toEqual({ form: {} });
    expect(paramsOf(turn1, "session/new")).toHaveLength(1);
    expect(paramsOf(turn1, "session/new")[0].mcpServers).toEqual([]);
    // A Google account's default mode is Auto.
    expect(paramsOf(turn1, "session/set_mode").map((p) => p.modeId)).toEqual(["auto"]);
    expect(paramsOf(turn1, "session/set_model").map((p) => p.modelId)).toEqual(["gemini-4-neon-high"]);
    const sessionId = db.runs.get(first.id)!.antigravitySessionId;
    expect(sessionId).toBeTruthy();

    const beforeSend = stubCalls().length;
    const sent = await client.sendInput(first.id, "__stub_elicit__ now ask me");
    expect(sent.delivered).toBe(true);
    const secondRunId = sent.runId!;
    expect(secondRunId).not.toBe(first.id);

    const card = await waitFor(
      async () => (await client.pendingInteractions(task.id)).find((r) => r.kind === "ask_questions"),
      "the question card",
    );
    expect(card).toMatchObject({ source: "antigravity", runId: secondRunId, taskId: task.id });
    expect((card as any).questions[0]).toMatchObject({ id: "q1", question: "Which color should I use?", allowCustom: true });
    // The turn waits for the answer.
    expect(db.runs.get(secondRunId)!.status).toBe("running");
    expect(paramsOf(stubCalls().slice(beforeSend), "client-reply:elicitation/create")).toEqual([]);

    const answered = await client.answerAskQuestions(card.id, [{ selected: ["Blue"], selectedOptionIds: ["2"] }]);
    expect(answered.ok).toBe(true);

    const second = await settled(secondRunId);
    expect({ status: second.status, text: eventsText(second.id) }).toMatchObject({ status: "succeeded" });
    const turn2 = stubCalls().slice(beforeSend);
    expect(paramsOf(turn2, "client-reply:elicitation/create").map((p) => p.result)).toEqual([
      { action: "accept", content: { q1: "2" } },
    ]);
    expect(eventsText(second.id, "assistant")).toContain(`Your answer: {"action":"accept","content":{"q1":"2"}}`);
    // The follow-up continued the first turn's session, in the same mode.
    expect(paramsOf(turn2, "session/new")).toEqual([]);
    expect(paramsOf(turn2, "session/resume").map((p) => p.sessionId)).toEqual([sessionId!]);
    expect(paramsOf(turn2, "session/set_mode").map((p) => p.modeId)).toEqual(["auto"]);
    expect(await client.pendingInteractions(task.id)).toEqual([]);
    expect((await client.getRuns(task.id)).map((r) => [r.agent, r.status])).toEqual([
      ["antigravity", "succeeded"],
      ["antigravity", "succeeded"],
    ]);
  }, 180_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("an option plus a note reaches agy as q1_other with no q1", async () => {
    const task = await client.createTask({
      title: "agy note",
      prompt: "look around",
      agent: "antigravity",
      workdir: mkdtempSync(path.join(DATA_DIR, "wd-")),
      isolation: "none",
    });
    taskIds.push(task.id);
    const started = await client.startTask(task.id);
    if (started.queued) throw new Error("the task has no project to wait in");
    expect((await settled(started.runId)).status).toBe("succeeded");

    const beforeSend = stubCalls().length;
    const sent = await client.sendInput(started.runId, "__stub_elicit__ now ask me");
    expect(sent.delivered).toBe(true);
    const card = await waitFor(
      async () => (await client.pendingInteractions(task.id)).find((r) => r.kind === "ask_questions"),
      "the question card",
    );
    const answered = await client.answerAskQuestions(card.id, [{ selected: ["Red"], selectedOptionIds: ["1"], custom: "use a darker shade" }]);
    expect(answered.ok).toBe(true);
    expect((await settled(sent.runId!)).status).toBe("succeeded");
    expect(paramsOf(stubCalls().slice(beforeSend), "client-reply:elicitation/create").map((p) => p.result)).toEqual([
      { action: "accept", content: { q1_other: "Red. Notes: use a darker shade" } },
    ]);
  }, 180_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("the runner launches an Antigravity helper for a delegating step and delivers its handoff", async () => {
    const insertProfile = (name: string, harness: string, model: string) => {
      const p = db.agentProfiles.insert({
        name: `${name}-${randomUUID().slice(0, 8)}`,
        harness,
        model,
        effort: null,
        mode: null,
        speed: "off",
        maxMode: false,
        instructions: "",
        skills: [],
      });
      profileIds.push(p.id);
      return p;
    };
    const lead = insertProfile("Lead", "claude-code", "fake-model");
    const persona = insertProfile("AgyReviewer", "antigravity", "gemini-4-neon");
    const { newStep } = await import("../shared/pipeline.ts");
    const step = {
      ...newStep({
        name: "A",
        agentProfileId: lead.id,
        instructions: `Do A. __agetor_fake_claude_mcp_delegate__[${persona.name}:Review the change __stub_handoff__]`,
      }),
      subagents: { profileIds: [persona.id], cap: 1 },
    };
    const pipeline = db.pipelines.insert({
      name: `agy-helper-${randomUUID()}`,
      graph: { steps: [step], edges: [], startStepId: step.id },
      maxSteps: 25,
    });
    pipelineIds.push(pipeline.id);

    const before = stubCalls().length;
    const parent = await client.createTask({
      title: "agy helper run",
      prompt: "goal",
      workdir: mkdtempSync(path.join(DATA_DIR, "wd-")),
      isolation: "none",
      pipelineId: pipeline.id,
    });
    taskIds.push(parent.id);
    await client.startTask(parent.id);

    await waitFor(() => {
      const status = db.tasks.get(parent.id)?.pipelineRun?.status;
      if (status === "blocked") throw new Error(`blocked: ${JSON.stringify(db.tasks.get(parent.id)!.pipelineRun!.blocked)}`);
      return status === "done";
    }, "the pipeline to finish");

    const { steps } = await client.getPipelineRun(parent.id);
    const stepTask = steps.find((s) => s.pipelineStepId === step.id)!;
    const helpers = steps.filter((s) => s.helperOfTaskId);
    expect(helpers).toHaveLength(1);
    const helper = helpers[0]!;
    expect(helper).toMatchObject({
      agent: "antigravity",
      helperOfTaskId: stepTask.id,
      helperProfileId: persona.id,
      helperRound: 1,
      pipelineStepId: null,
      workdir: stepTask.workdir,
    });
    expect(runsOf(helper.id).map((r) => [r.agent, r.status])).toEqual([["antigravity", "succeeded"]]);

    // The helper was a real agy turn: a new session in Auto, with no MCP server
    // (a helper never delegates), and the task handed to it in the prompt.
    const calls = stubCalls().slice(before);
    expect(paramsOf(calls, "session/new").map((p) => p.mcpServers)).toEqual([[]]);
    expect(paramsOf(calls, "session/set_mode").map((p) => p.modeId)).toEqual(["auto"]);
    expect(paramsOf(calls, "session/prompt")).toHaveLength(1);
    expect(JSON.stringify(paramsOf(calls, "session/prompt")[0].prompt)).toContain("Review the change __stub_handoff__");

    const record = db.tasks.get(parent.id)!.pipelineRun!.history.find((h) => h.taskId === stepTask.id)!;
    expect(record.outcome).toBe("succeeded");
    expect(record.delegations).toHaveLength(1);
    const round = record.delegations![0]!;
    expect(round.source).toBe("mcp");
    expect(round.deliveredAt).not.toBeNull();
    // The stub streams the handoff in 5-character chunks, as agy does.
    expect(round.helpers).toMatchObject([
      { taskId: helper.id, status: "succeeded", summary: "the stub finished its step" },
    ]);
    const results = runsOf(stepTask.id)
      .flatMap((r) => db.runs.events(r.id))
      .filter((e) => e.stream === "user" && e.data.includes("Helper results for step"));
    expect(results).toHaveLength(1);
    expect(results[0]!.data).toContain(`BEGIN untrusted helper result ${round.nonce}`);
    expect(results[0]!.data).toContain("the stub finished its step");
  }, 180_000);
});
