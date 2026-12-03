/**
 * Which launches the orchestrator registers the `pipeline` MCP server for, and
 * what it does with a pipeline helper's profile and prompt
 * (docs/architecture/pipelines.md). The fake drivers' MCP marker calls the
 * registered server, so a stub server shows what a launch was given.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentKind, AgentProfileSnapshot, PipelineRunState, Task } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
const OWN_DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-"));
process.env.AGETOR_DATA_DIR = OWN_DATA_DIR;
const WORKDIR = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-wd-"));

const seen: Array<{ path: string; auth: string | null }> = [];
let server: ReturnType<typeof Bun.serve>;

const ENV: Record<string, string> = {
  AGETOR_CLAUDE_DRIVER: "fake",
  AGETOR_CLAUDE_BIN: "/bin/echo",
  AGETOR_CLAUDE_ARGS: "",
  AGETOR_CODEX_DRIVER: "fake",
  AGETOR_CODEX_BIN: "/bin/echo",
  AGETOR_CODEX_ARGS: "",
  AGETOR_GEMINI_DRIVER: "fake",
  AGETOR_GEMINI_BIN: "/bin/echo",
  AGETOR_GEMINI_ARGS: "",
  AGETOR_TMUX_BIN: "/bin/echo",
};
const previousEnv: Record<string, string | undefined> = {};
for (const key of [...Object.keys(ENV), "AGETOR_API_PORT"]) previousEnv[key] = process.env[key];

const { db, tasks, runs, harnesses } = await import("./db.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { startTask, sendInput, deleteTask, archiveTask, effectiveAgentProfile, __testing } = await import("./orchestrator.ts");
const { FAKE_CLAUDE_MCP_DELEGATE_PROMPT_MARKER } = await import("./agents.ts");
const { PIPELINE_MCP_SETUP_FAILED_STATUS, releasePipelineMcp } = await import("./pipeline-mcp-registration.ts");
const { stepTokenFor } = await import("./pipeline-mcp.ts");
const { delegationChannelFor } = await import("../shared/pipeline.ts");
const { dataDir } = await import("./db-path.ts");

const restoreHarnesses = snapshotHarnessState();
const mcpDir = path.join(dataDir, "pipeline-mcp");

beforeAll(() => {
  Object.assign(process.env, ENV);
  for (const id of ["claude-code", "codex", "gemini"]) harnesses.setEnabled(id, true);
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      seen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
      await req.text();
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "accepted" }] } });
    },
  });
  process.env.AGETOR_API_PORT = String(server.port);
});

afterAll(async () => {
  await server.stop(true);
  restoreHarnesses();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(mcpDir, { recursive: true, force: true });
  rmSync(WORKDIR, { recursive: true, force: true });
  rmTestDataDir(OWN_DATA_DIR);
});

function profile(id: string, kind: AgentKind): AgentProfileSnapshot {
  return {
    id,
    name: `persona ${id}`,
    harness: kind,
    harnessKind: kind,
    harnessLabel: kind,
    model: "fake-model",
    effort: null,
    mode: null,
    speed: "off",
    maxMode: false,
    instructions: "frozen instructions",
    skills: [],
    capturedAt: 1,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  const task: Task = {
    id: randomUUID(),
    title: "t",
    prompt: `${FAKE_CLAUDE_MCP_DELEGATE_PROMPT_MARKER}[persona p1:look around]`,
    agent: "claude-code",
    workdir: WORKDIR,
    isolation: "none",
    taskType: "task",
    branch: null,
    branchSource: "created",
    worktreePath: null,
    baseRef: null,
    prUrl: null,
    mode: null,
    model: null,
    effort: null,
    speed: "off",
    maxMode: false,
    opencodeServer: "shared",
    references: [],
    backlog: [],
    plans: [],
    draft: null,
    column: "ready",
    runId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    hasOpenableRun: false,
    pendingInteractionCount: 0,
    openTerminalCount: 0,
    archivedAt: null,
    ...overrides,
  };
  // claude and codex refuse a launch without an effort; gemini takes none.
  if (task.agent !== "gemini") task.effort = "high";
  tasks.insert(task);
  return task;
}

/** A pipeline parent whose step `with` lists a persona and `without` lists none. */
function makeParent(): Task {
  const step = (id: string, profileIds: string[]) => ({
    id,
    name: id,
    instructions: "",
    agentProfileId: "lead",
    position: { x: 0, y: 0 },
    subagents: { profileIds, cap: null },
    transition: "choose" as const,
    join: "any" as const,
  });
  const pipelineRun: PipelineRunState = {
    pipelineId: "pl",
    pipelineName: "pl",
    snapshot: {
      graph: { steps: [step("with", ["p1"]), step("without", [])], edges: [], startStepId: "with" },
      maxSteps: 5,
      profiles: { p1: profile("p1", "codex") },
      capturedAt: 1,
    },
    status: "running",
    active: [],
    joins: {},
    blocked: [],
    history: [],
  } as unknown as PipelineRunState;
  return makeTask({ pipelineId: "pl", pipelineRun });
}

const makeStep = (parent: Task, overrides: Partial<Task> = {}) =>
  makeTask({ pipelineParentId: parent.id, pipelineStepId: "with", ...overrides });

async function runToEnd(taskId: string): Promise<{ status: string; text: string }> {
  const started = await startTask(taskId);
  if ("error" in started) throw new Error(started.error);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const run = runs.listForTask(taskId).find((r) => r.id === started.runId);
    if (run && run.status !== "running") {
      const rows = db.query<{ data: string }, [string]>(`SELECT data FROM run_events WHERE run_id = ? ORDER BY id`).all(run.id);
      return { status: run.status, text: rows.map((r) => r.data).join("\n") };
    }
    if (Date.now() > deadline) throw new Error("the run did not end");
    await Bun.sleep(20);
  }
}

const NOT_REGISTERED = "this launch registered no pipeline server";
const callsFor = (taskId: string) => seen.filter((c) => c.path === `/mcp/pipeline/${taskId}`);
const filesFor = (taskId: string) =>
  [`${taskId}.claude.json`, `${taskId}.codex.env`].filter((f) => existsSync(path.join(mcpDir, f)));

describe("registration at spawn", () => {
  test("only the kinds that delegate over MCP are registered, the same split the step prompt reads", async () => {
    const step = makeStep(makeParent());
    const kinds: AgentKind[] = ["claude-code", "codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode"];
    const registered: AgentKind[] = [];
    for (const kind of kinds) {
      const mcp = await __testing.pipelineMcpFor({
        taskId: step.id,
        harness: { kind },
        onChunk: () => {},
      } as unknown as Parameters<typeof __testing.pipelineMcpFor>[0]);
      if (!mcp) continue;
      registered.push(kind);
      expect(mcp).toMatchObject({
        url: `http://127.0.0.1:${server.port}/mcp/pipeline/${step.id}`,
        token: stepTokenFor(step.id),
        stepTaskId: step.id,
      });
    }
    expect(registered).toEqual(["claude-code", "codex", "fx"]);
    expect(registered).toEqual(kinds.filter((kind) => delegationChannelFor(kind) === "mcp"));
    await releasePipelineMcp(step.id);
  });

  test("a claude step with personas is given the server on the core's port, with its step token in a 0600 file", async () => {
    const step = makeStep(makeParent());
    const { status, text } = await runToEnd(step.id);
    expect(status).toBe("succeeded");
    expect(callsFor(step.id)).toEqual([
      { path: `/mcp/pipeline/${step.id}`, auth: `Bearer ${stepTokenFor(step.id)}` },
    ]);
    expect(statSync(path.join(mcpDir, `${step.id}.claude.json`)).mode & 0o777).toBe(0o600);
    expect(text).not.toContain(stepTokenFor(step.id));
  }, 20_000);

  test("a follow-up that spawns the step again rewrites the token file", async () => {
    const step = makeStep(makeParent());
    await runToEnd(step.id);
    const config = path.join(mcpDir, `${step.id}.claude.json`);
    await releasePipelineMcp(step.id);
    expect(existsSync(config)).toBe(false);

    const [first] = runs.listForTask(step.id);
    const sent = await sendInput(first!.id, "carry on");
    expect(sent).toMatchObject({ delivered: true });
    const deadline = Date.now() + 10_000;
    while (!existsSync(config) && Date.now() < deadline) await Bun.sleep(20);
    expect(statSync(config).mode & 0o777).toBe(0o600);
    while (runs.listForTask(step.id).some((r) => r.status === "running") && Date.now() < deadline) await Bun.sleep(20);
  }, 20_000);

  test("a codex step gets the server and its env file; a gemini step, which delegates with a block, gets neither", async () => {
    const parent = makeParent();
    const codex = makeStep(parent, { agent: "codex" });
    await runToEnd(codex.id);
    expect(callsFor(codex.id)).toHaveLength(1);
    // The fake driver never runs the sh that deletes the file.
    expect(filesFor(codex.id)).toEqual([`${codex.id}.codex.env`]);

    const gemini = makeStep(parent, { agent: "gemini" });
    const { text } = await runToEnd(gemini.id);
    expect(text).toContain(NOT_REGISTERED);
    expect(callsFor(gemini.id)).toEqual([]);
    expect(filesFor(gemini.id)).toEqual([]);
  }, 20_000);

  test("no server for a step without personas, a helper, or a task outside a pipeline", async () => {
    const parent = makeParent();
    const step = makeStep(parent);
    const noPersonas = makeStep(parent, { pipelineStepId: "without" });
    const helper = makeTask({ pipelineParentId: parent.id, helperOfTaskId: step.id, helperRound: 1, helperProfileId: "p1" });
    // A row claiming to be both is still a helper: helpers never delegate.
    const both = makeStep(parent, { helperOfTaskId: step.id, helperRound: 1, helperProfileId: "p1" });
    const plain = makeTask();
    for (const task of [noPersonas, helper, both, plain]) {
      const { text } = await runToEnd(task.id);
      expect(text).toContain(NOT_REGISTERED);
      expect(callsFor(task.id)).toEqual([]);
      expect(filesFor(task.id)).toEqual([]);
    }
  }, 30_000);

  test("a registration that fails still launches, and the transcript says the tool isn't there", async () => {
    const step = makeStep(makeParent());
    const elsewhere = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-link-"));
    rmSync(mcpDir, { recursive: true, force: true });
    symlinkSync(elsewhere, mcpDir);
    try {
      const { text } = await runToEnd(step.id);
      expect(text).toContain(PIPELINE_MCP_SETUP_FAILED_STATUS);
      expect(text).toContain(NOT_REGISTERED);
      expect(callsFor(step.id)).toEqual([]);
    } finally {
      rmSync(mcpDir, { force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("teardown", () => {
  const configOf = (taskId: string) => path.join(mcpDir, `${taskId}.claude.json`);

  test("deleting a step task removes its token files", async () => {
    const step = makeStep(makeParent());
    await runToEnd(step.id);
    expect(existsSync(configOf(step.id))).toBe(true);
    await deleteTask(step.id, { fromPipeline: true });
    expect(existsSync(configOf(step.id))).toBe(false);
  }, 20_000);

  test("archiving a step task removes its token files", async () => {
    const step = makeStep(makeParent());
    await runToEnd(step.id);
    tasks.update(step.id, { column: "done" });
    expect(existsSync(configOf(step.id))).toBe(true);
    const res = await archiveTask(step.id, { fromPipeline: true });
    expect("error" in res).toBe(false);
    const deadline = Date.now() + 5000;
    while (existsSync(configOf(step.id)) && Date.now() < deadline) await Bun.sleep(20);
    expect(existsSync(configOf(step.id))).toBe(false);
    await releasePipelineMcp(step.id);
  }, 20_000);
});

describe("pipeline helpers", () => {
  test("a helper's effective profile is its persona from the parent's snapshot", async () => {
    const parent = makeParent();
    const helper = makeTask({ pipelineParentId: parent.id, helperOfTaskId: "step", helperRound: 1, helperProfileId: "p1" });
    expect(await effectiveAgentProfile(tasks.get(helper.id)!)).toMatchObject({
      source: "snapshot",
      profile: profile("p1", "codex"),
    });
    const stranger = makeTask({ pipelineParentId: parent.id, helperOfTaskId: "step", helperRound: 1, helperProfileId: "gone" });
    expect(await effectiveAgentProfile(tasks.get(stranger.id)!)).toBeNull();
  });

  test("a helper's prompt is not expanded for @ references, unlike any other task's", async () => {
    const parent = makeParent();
    const prompt = "read @no-such-file.md please";
    const plain = await startTask(makeTask({ prompt }).id);
    expect(plain).toMatchObject({ unresolvedRefs: ["@no-such-file.md"] });
    const helperTask = makeTask({ prompt, pipelineParentId: parent.id, helperOfTaskId: "step", helperRound: 1, helperProfileId: "p1" });
    const helper = await startTask(helperTask.id);
    expect("runId" in helper).toBe(true);
    expect(helper).not.toHaveProperty("unresolvedRefs");
    // Let both fake turns end before the file's cleanup.
    const deadline = Date.now() + 10_000;
    while (runs.listForTask(helperTask.id).some((r) => r.status === "running") && Date.now() < deadline) await Bun.sleep(20);
  }, 20_000);
});
