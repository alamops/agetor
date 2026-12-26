// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

/**
 * Which launches the orchestrator registers the `pipeline` MCP server for, and
 * what it does with a pipeline helper's profile and prompt
 * (docs/architecture/pipelines.md). The fake drivers' MCP marker calls the
 * registered server, so a stub server shows what a launch was given.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AGENT_OPTIONS, type AgentKind, type AgentProfileSnapshot, type Harness, type PipelineRunState, type Task } from "../shared/types.ts";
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
  // An empty one of the file's own: a codex account with no home of its own
  // otherwise has its clash check read the machine's `~/.codex/config.toml`.
  CODEX_HOME: mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-codex-")),
};
const previousEnv: Record<string, string | undefined> = {};
for (const key of [...Object.keys(ENV), "AGETOR_API_PORT"]) previousEnv[key] = process.env[key];

const { db, tasks, runs, harnesses } = await import("./db.ts");
const { snapshotHarnessState } = await import("./test-harness-state.ts");
const { startTask, sendInput, deleteTask, archiveTask, effectiveAgentProfile, __testing } = await import("./orchestrator.ts");
const { FAKE_CLAUDE_MCP_DELEGATE_PROMPT_MARKER } = await import("./agents.ts");
const { PIPELINE_MCP_SETUP_FAILED_STATUS, pipelineMcpRegistration, releasePipelineMcp } = await import("./pipeline-mcp-registration.ts");
const { stepTokenFor } = await import("./pipeline-mcp.ts");
const { composeStepPrompt, delegationChannelFor, newStep } = await import("../shared/pipeline.ts");
const { disclaimEnabled, getDisclaimSwitch, setDisclaimSwitch } = await import("./disclaim.ts");
const { dataDir } = await import("./db-path.ts");

const restoreHarnesses = snapshotHarnessState();
const mcpFile = (name: string) => path.join(dataDir, `pipeline-mcp.${name}`);

if (!AGETOR_WINDOWS_SKIP) beforeAll(() => {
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

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  await server.stop(true);
  restoreHarnesses();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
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
  [`${taskId}.claude.json`, `${taskId}.codex.env`].filter((f) => existsSync(mcpFile(f)));

describe.skipIf(AGETOR_WINDOWS_SKIP)("registration at spawn", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("only the kinds that delegate over MCP are registered, the same split the step prompt reads", async () => {
    const step = makeStep(makeParent());
    const kinds: AgentKind[] = ["claude-code", "codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode"];
    const registered: AgentKind[] = [];
    for (const kind of kinds) {
      const mcp = await __testing.pipelineMcpFor({
        taskId: step.id,
        harness: { kind },
        cwd: WORKDIR,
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
    expect(registered).toEqual(["claude-code", "codex", "fx", "copilot"]);
    expect(registered).toEqual(kinds.filter((kind) => delegationChannelFor(kind) === "mcp"));
    await releasePipelineMcp(step.id);
  });

  // docs/architecture/harness-opencode.md
  test.skipIf(AGETOR_WINDOWS_SKIP)("OpenCode 2 gets the browser from its own server and OpenCode 1 from a settings file, unless the user names one", async () => {
    const task = makeTask({ agent: "opencode" });
    const saved = process.env.AGETOR_BROWSER_BIN;
    process.env.AGETOR_BROWSER_BIN = "/bin/echo";
    const file = mcpFile(`${task.id}.opencode.json`);
    const launch = (cliVersion: string, env: Record<string, string> = {}) =>
      __testing.pipelineMcpFor({ taskId: task.id, harness: { kind: "opencode", env }, cwd: WORKDIR, onChunk: () => {}, opts: { cliVersion } } as unknown as Parameters<typeof __testing.pipelineMcpFor>[0]);
    try {
      const onServer = await launch("opencode v2.1.3");
      expect(onServer).toMatchObject({ token: stepTokenFor(task.id), server: { name: "project_tools" } });
      expect(onServer!.configPath).toBeUndefined();
      expect(existsSync(file)).toBe(false);
      expect((await launch("1.19.6"))!.configPath).toBe(file);
      expect(await launch("1.19.6", { OPENCODE_CONFIG: "/their/own.json" })).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.AGETOR_BROWSER_BIN;
      else process.env.AGETOR_BROWSER_BIN = saved;
      await releasePipelineMcp(task.id);
    }
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a claude step with personas is given the server on the core's port, with its step token in a 0600 file", async () => {
    const step = makeStep(makeParent());
    const { status, text } = await runToEnd(step.id);
    expect(status).toBe("succeeded");
    expect(callsFor(step.id)).toEqual([
      { path: `/mcp/pipeline/${step.id}`, auth: `Bearer ${stepTokenFor(step.id)}` },
    ]);
    expect(statSync(mcpFile(`${step.id}.claude.json`)).mode & 0o777).toBe(0o600);
    expect(text).not.toContain(stepTokenFor(step.id));
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a follow-up that spawns the step again rewrites the token file", async () => {
    const step = makeStep(makeParent());
    await runToEnd(step.id);
    const config = mcpFile(`${step.id}.claude.json`);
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

  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex step gets the server and its env file; a gemini step, which delegates with a block, gets neither", async () => {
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

  test.skipIf(AGETOR_WINDOWS_SKIP)("no server for a step without personas, a helper, or a task outside a pipeline", async () => {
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

  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex step whose project config already has a `pipeline` server is not registered, and says why", async () => {
    const project = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-clash-"));
    try {
      mkdirSync(path.join(project, ".codex"));
      writeFileSync(path.join(project, ".codex", "config.toml"), '[mcp_servers.pipeline]\ncommand = "their-server"\n');
      const step = makeStep(makeParent(), { agent: "codex", workdir: project });
      const { text } = await runToEnd(step.id);
      expect(text).toContain('already defines an MCP server named "pipeline"');
      expect(text).toContain("delegate with a block instead");
      expect(text).toContain(NOT_REGISTERED);
      expect(callsFor(step.id)).toEqual([]);
      expect(filesFor(step.id)).toEqual([]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }, 20_000);

  // A dotfiles setup: the account's config.toml is a symlink. With the disclaim
  // switch on the core may not follow it itself, and must still see the clash.
  test.skipIf(AGETOR_WINDOWS_SKIP)("a symlinked account config with a `pipeline` server is seen with the disclaim switch on", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-link-"));
    const stub = path.join(dir, "disclaim-stub.sh");
    writeFileSync(stub, '#!/bin/sh\nexec "$@"\n');
    chmodSync(stub, 0o755);
    mkdirSync(path.join(dir, "home", ".codex"), { recursive: true });
    writeFileSync(path.join(dir, "config.toml"), '[mcp_servers.pipeline]\ncommand = "their-server"\n');
    symlinkSync(path.join(dir, "config.toml"), path.join(dir, "home", ".codex", "config.toml"));
    const id = `codex-linked-${randomUUID().slice(0, 8)}`;
    harnesses.insert({ id, kind: "codex", label: id, home: path.join(dir, "home"), env: {} });
    harnesses.setEnabled(id, true);
    const savedBin = process.env.AGETOR_DISCLAIM_BIN;
    const savedSwitch = getDisclaimSwitch();
    process.env.AGETOR_DISCLAIM_BIN = stub;
    setDisclaimSwitch(true);
    try {
      expect(disclaimEnabled()).toBe(true);
      const step = makeStep(makeParent(), { agent: id });
      const { text } = await runToEnd(step.id);
      expect(text).toContain('already defines an MCP server named "pipeline"');
      expect(callsFor(step.id)).toEqual([]);
    } finally {
      if (savedBin === undefined) delete process.env.AGETOR_DISCLAIM_BIN;
      else process.env.AGETOR_DISCLAIM_BIN = savedBin;
      setDisclaimSwitch(savedSwitch);
      db.run("DELETE FROM harnesses WHERE id = ?", [id]);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a CLI older than the registration floor is not registered, and says which version it needs", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-old-"));
    const bin = path.join(dir, "claude");
    writeFileSync(bin, '#!/bin/sh\necho "1.0.100 (Claude Code)"\n');
    chmodSync(bin, 0o755);
    process.env.AGETOR_CLAUDE_BIN = bin;
    try {
      const step = makeStep(makeParent());
      const { text } = await runToEnd(step.id);
      expect(text).toContain("needs version 2.0.0 or later");
      expect(text).toContain(NOT_REGISTERED);
      expect(callsFor(step.id)).toEqual([]);
      expect(filesFor(step.id)).toEqual([]);
    } finally {
      process.env.AGETOR_CLAUDE_BIN = ENV.AGETOR_CLAUDE_BIN;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("a registration that fails still launches, and the transcript says the tool isn't there", async () => {
    const step = makeStep(makeParent());
    // A directory where the config file goes: the rename into place fails.
    const blocked = mcpFile(`${step.id}.claude.json`);
    mkdirSync(path.join(blocked, "occupied"), { recursive: true });
    try {
      const { text } = await runToEnd(step.id);
      expect(text).toContain(PIPELINE_MCP_SETUP_FAILED_STATUS);
      expect(text).toContain(NOT_REGISTERED);
      expect(callsFor(step.id)).toEqual([]);
    } finally {
      rmSync(blocked, { recursive: true, force: true });
    }
  }, 20_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("which CLIs, configs and kinds a launch registers on", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-floor-"));
  /** No `.codex/config.toml`: nothing of the project's blocks a launch. */
  const emptyProject = mkdtempSync(path.join(tmpdir(), "agetor-orch-pipeline-mcp-project-"));
  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(emptyProject, { recursive: true, force: true });
  });

  /** A harness of `kind` whose CLI is a script running `versionScript`, with a
   *  home of its own, so no config of this machine's is ever read. Each gets a
   *  fresh id and path: the version cache is keyed by both. */
  function harnessWith(kind: AgentKind, versionScript: string): Harness {
    const id = `${kind}-floor-${randomUUID().slice(0, 8)}`;
    const dir = path.join(scratch, id);
    mkdirSync(path.join(dir, "home"), { recursive: true });
    const bin = path.join(dir, "cli");
    writeFileSync(bin, `#!/bin/sh\n${versionScript}\n`);
    chmodSync(bin, 0o755);
    return { id, kind, label: id, isBuiltin: false, home: path.join(dir, "home"), bin, env: {}, enabled: true };
  }

  /** Whether one spawn of a step with personas on `harness` gets the server, and
   *  the status lines it wrote. */
  async function register(harness: Harness, cwd = emptyProject): Promise<{ registered: boolean; status: string[] }> {
    const step = makeStep(makeParent());
    const status: string[] = [];
    const mcp = await __testing.pipelineMcpFor({
      taskId: step.id,
      harness,
      cwd,
      onChunk: (stream: string, data: string) => {
        if (stream === "status") status.push(data);
      },
    } as unknown as Parameters<typeof __testing.pipelineMcpFor>[0]);
    await releasePipelineMcp(step.id);
    return { registered: mcp !== undefined, status };
  }

  test.skipIf(AGETOR_WINDOWS_SKIP)("the CLI floors are inclusive: claude 2.0.0 and codex 0.166.0 register, the patch below doesn't, and an unknown version does", async () => {
    const needs = (floor: string) => [
      `the pipeline tool needs version ${floor} or later of this agent's CLI; delegate with a block instead`,
    ];
    const rows: Array<{ kind: AgentKind; version: string; registered: boolean; status: string[] }> = [
      { kind: "claude-code", version: 'echo "2.0.0 (Claude Code)"', registered: true, status: [] },
      { kind: "claude-code", version: 'echo "1.99.99 (Claude Code)"', registered: false, status: needs("2.0.0") },
      { kind: "codex", version: 'echo "codex-cli 0.166.0"', registered: true, status: [] },
      { kind: "codex", version: 'echo "codex-cli 0.165.99"', registered: false, status: needs("0.166.0") },
      // Unknown fails open, as every version pre-flight does (cli-version.ts):
      // a banner with no version in it, and a probe that fails.
      { kind: "claude-code", version: 'echo "claude (development build)"', registered: true, status: [] },
      { kind: "claude-code", version: "exit 1", registered: true, status: [] },
      { kind: "codex", version: 'echo "codex-cli dev"', registered: true, status: [] },
      { kind: "codex", version: "exit 1", registered: true, status: [] },
    ];
    const seen: typeof rows = [];
    for (const row of rows) seen.push({ ...row, ...(await register(harnessWith(row.kind, row.version))) });
    expect(seen).toEqual(rows);
    for (const line of seen.flatMap((r) => r.status)) expect(line).not.toMatch(/agetor/i);
  }, 30_000);

  // The project's config is covered by a run above; this is the account's own
  // `config.toml` as a plain file, read in-process with the disclaim switch off.
  test.skipIf(AGETOR_WINDOWS_SKIP)("a codex account config naming a server `pipeline` blocks the launch and says why; another name doesn't", async () => {
    const write = (harness: Harness, server: string) => {
      mkdirSync(path.join(harness.home!, ".codex"), { recursive: true });
      writeFileSync(path.join(harness.home!, ".codex", "config.toml"), `[mcp_servers.${server}]\ncommand = "their-server"\n`);
    };
    expect(disclaimEnabled()).toBe(false);
    const clashing = harnessWith("codex", 'echo "codex-cli 0.166.0"');
    write(clashing, "pipeline");
    expect(await register(clashing)).toEqual({
      registered: false,
      status: [
        'the codex config already defines an MCP server named "pipeline", so the pipeline tool wasn\'t added; '
          + "delegate with a block instead",
      ],
    });
    const other = harnessWith("codex", 'echo "codex-cli 0.166.0"');
    write(other, "pipeline-ci");
    expect(await register(other)).toEqual({ registered: true, status: [] });
  }, 20_000);

  // Every kind, not a list: a kind added later is checked too. The prompt and
  // the launch must agree, or a step is told about a tool it doesn't have (or
  // never told about one it does).
  test.skipIf(AGETOR_WINDOWS_SKIP)("every agent kind: the step prompt describes the tool exactly when the launch registers it", async () => {
    const kinds = Object.keys(AGENT_OPTIONS) as AgentKind[];
    const TOOL = "call the `delegate` tool of the MCP server named `pipeline`";
    const BLOCK = "end your message with exactly one block";
    const rows: Array<{ kind: AgentKind; tool: boolean; block: boolean; registered: boolean }> = [];
    for (const kind of kinds) {
      const prompt = composeStepPrompt({
        pipelineName: "P",
        step: newStep({ name: "with" }),
        stepIndex: 1,
        stepCap: 5,
        goal: "goal",
        previous: [],
        outgoing: [],
        transition: "choose",
        subagentProfiles: [profile("p1", kind)],
        subagentCap: null,
        delegationChannel: delegationChannelFor(kind),
        inlineHandoff: true,
        parallelSiblings: [],
      });
      // A CLI at its registration floor, so only the kind decides.
      const version = kind === "codex" ? 'echo "codex-cli 0.166.0"' : 'echo "2.0.0"';
      const { registered } = await register(harnessWith(kind, version));
      rows.push({ kind, tool: prompt.includes(TOOL), block: prompt.includes(BLOCK), registered });
    }
    expect(rows).toEqual(kinds.map((kind) => {
      const registered = rows.find((r) => r.kind === kind)!.registered;
      return { kind, tool: registered, block: !registered, registered };
    }));
    // Not vacuous: both channels are in use, and cursor (whose driver always
    // sends `mcpServers: []`) is told about the block.
    expect(rows.some((r) => r.registered)).toBe(true);
    expect(rows.some((r) => !r.registered)).toBe(true);
    expect(rows.find((r) => r.kind === "cursor")).toEqual({ kind: "cursor", tool: false, block: true, registered: false });
  }, 30_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("boot", () => {
  // A core that died between a launch and its settle left these behind.
  test.skipIf(AGETOR_WINDOWS_SKIP)("reconcile sweeps the launch files of steps with no live run, and keeps a live step's own", async () => {
    const { reconcilePipelineRuns } = await import("./pipeline-runner.ts");
    const parent = makeParent();
    const live = makeStep(parent);
    const dead = makeStep(parent);
    for (const step of [live, dead]) {
      for (const kind of ["claude-code", "codex"] as const) {
        pipelineMcpRegistration(kind, { url: "http://127.0.0.1:1/mcp", token: "boot-sweep-synthetic-token", stepTaskId: step.id });
      }
    }
    expect(filesFor(dead.id)).toHaveLength(2);
    const runId = `run-${randomUUID()}`;
    __testing.registerActiveRunForTest(runId, live.id);
    try {
      await reconcilePipelineRuns();
    } finally {
      __testing.dropActiveRunForTest(runId);
    }
    expect(filesFor(dead.id)).toEqual([]);
    expect(filesFor(live.id)).toEqual([`${live.id}.claude.json`, `${live.id}.codex.env`]);
    await releasePipelineMcp(live.id);
  });
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("teardown", () => {
  const configOf = (taskId: string) => mcpFile(`${taskId}.claude.json`);

  test.skipIf(AGETOR_WINDOWS_SKIP)("deleting a step task removes its token files", async () => {
    const step = makeStep(makeParent());
    await runToEnd(step.id);
    expect(existsSync(configOf(step.id))).toBe(true);
    await deleteTask(step.id, { fromPipeline: true });
    expect(existsSync(configOf(step.id))).toBe(false);
  }, 20_000);

  test.skipIf(AGETOR_WINDOWS_SKIP)("archiving a step task removes its token files", async () => {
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

describe.skipIf(AGETOR_WINDOWS_SKIP)("pipeline helpers", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a helper's effective profile is its persona from the parent's snapshot", async () => {
    const parent = makeParent();
    const helper = makeTask({ pipelineParentId: parent.id, helperOfTaskId: "step", helperRound: 1, helperProfileId: "p1" });
    expect(await effectiveAgentProfile(tasks.get(helper.id)!)).toMatchObject({
      source: "snapshot",
      profile: profile("p1", "codex"),
    });
    const stranger = makeTask({ pipelineParentId: parent.id, helperOfTaskId: "step", helperRound: 1, helperProfileId: "gone" });
    expect(await effectiveAgentProfile(tasks.get(stranger.id)!)).toBeNull();
  });

  test.skipIf(AGETOR_WINDOWS_SKIP)("a helper's prompt is not expanded for @ references, unlike any other task's", async () => {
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
