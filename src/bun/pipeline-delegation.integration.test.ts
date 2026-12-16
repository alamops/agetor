// POSIX-only test suite (shell/tmux/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Pipeline delegation assembled (docs/architecture/pipelines.md,
// security.md): the CLI's own client against a real `Bun.serve`, the real
// orchestrator and runner, the real step token and MCP route, and fake drivers
// for the agents. One round over each channel, and one round across a core that
// is killed while its helper works: a second OS process starts the step, is
// SIGKILLed, and this process restores it the way boot does.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentProfile, DelegationRound, Task } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-delegation-assembled-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
// Unique across src/ and e2e/.
const PORT = 5241;

/** `bun test` runs every file in one process, so the fake seams other files set
 *  are cleared too (see `beforeAll`). */
const ENV: Record<string, string> = {
  AGETOR_API_PORT: String(PORT),
  AGETOR_CLAUDE_DRIVER: "fake",
  AGETOR_CLAUDE_BIN: "/bin/echo",
  AGETOR_CLAUDE_ARGS: "",
  AGETOR_CODEX_DRIVER: "fake",
  AGETOR_CODEX_BIN: "/bin/echo",
  AGETOR_CODEX_ARGS: "",
  AGETOR_CURSOR_DRIVER: "fake",
  AGETOR_CURSOR_BIN: "/bin/echo",
  AGETOR_CURSOR_ARGS: "",
  AGETOR_TMUX_BIN: "/bin/echo",
};
const savedEnv: Record<string, string | undefined> = {};

const WAIT_MS = 60_000;
const HANG = "__agetor_fake_helper_hang__";
const HANDOFF = "__agetor_fake_claude_handoff__:done";
const viaMcp = (persona: string, task: string) => `__agetor_fake_claude_mcp_delegate__[${persona}:${task}]`;
const viaBlock = (persona: string, task: string) => `__agetor_fake_claude_delegate__[${persona}:${task}]`;
/** The summaries the fake driver writes: a helper's handoff, and the step's
 *  handoff on the turn that receives the results. */
const HELPER_SUMMARY = "fake summary for done";
const STEP_SUMMARY = "fake summary after delegation";

type Stoppable = { stop: (force?: boolean) => void };
let server: Stoppable | null = null;
let db: typeof import("./db.ts");
let dataDir: string;
let cliToken: string;
let client: import("../cli/api-client.ts").AgetorClient;
let restoreHarnesses: () => void = () => {};
const parentIds: string[] = [];
const pipelineIds: string[] = [];
const profileIds: string[] = [];
const children: Array<{ kill: (signal?: NodeJS.Signals) => void }> = [];

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  const fakeSeams = Object.keys(process.env).filter((k) => k.startsWith("AGETOR_FAKE_"));
  for (const key of [...Object.keys(ENV), ...fakeSeams]) {
    savedEnv[key] = process.env[key];
    if (ENV[key] === undefined) delete process.env[key];
    else process.env[key] = ENV[key];
  }
  db = await import("./db.ts");
  // The directory the one process-wide connection really lives in.
  ({ dataDir } = await import("./db-path.ts"));
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  for (const id of ["claude-code", "codex", "cursor"]) db.harnesses.setEnabled(id, true);
  (await import("./pipeline-runner.ts")).initPipelineRunner();
  const { startApiServer } = await import("./server.ts");
  ({ CLI_TOKEN: cliToken } = await import("./api-config.ts"));
  const { AgetorClient } = await import("../cli/api-client.ts");
  server = startApiServer() as unknown as Stoppable;
  client = new AgetorClient({ port: PORT, token: cliToken });
}, 60_000);

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  const { deleteTask } = await import("./orchestrator.ts");
  for (const id of parentIds) if (db.tasks.get(id)) await deleteTask(id).catch(() => {});
  for (const id of pipelineIds) db.pipelines.delete(id);
  for (const id of profileIds) db.agentProfiles.delete(id);
  server?.stop(true);
  await Bun.sleep(300);
  restoreHarnesses();
  (await import("./agent-discovery.ts")).__testing.resetForTests();
  (await import("./model-discovery.ts")).__testing.resetForTests();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmTestDataDir(DATA_DIR);
}, 60_000);

async function waitFor<T>(fn: () => T | null | undefined | false, what: string): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > WAIT_MS) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

function makeProfile(label: string, harness: "claude-code" | "codex" | "cursor"): AgentProfile {
  const profile = db.agentProfiles.insert({
    name: `${label}-${randomUUID().slice(0, 8)}`,
    harness,
    model: "fake-model",
    effort: null,
    mode: null,
    speed: "off",
    maxMode: false,
    instructions: "",
    skills: [],
  });
  profileIds.push(profile.id);
  return profile;
}

/** A one-step pipeline task with one persona, created by the CLI's client and
 *  not started. */
async function createRun(opts: {
  lead: "claude-code" | "cursor";
  personaHarness: "codex" | "cursor";
  instructions: (persona: string) => string;
}) {
  const lead = makeProfile("Lead", opts.lead);
  const persona = makeProfile("Reviewer", opts.personaHarness);
  const { newStep } = await import("../shared/pipeline.ts");
  const step = {
    ...newStep({ name: "A", agentProfileId: lead.id, instructions: opts.instructions(persona.name) }),
    subagents: { profileIds: [persona.id], cap: null },
  };
  const pipeline = db.pipelines.insert({
    name: `delegation-assembled-${randomUUID()}`,
    graph: { steps: [step], edges: [], startStepId: step.id },
    maxSteps: 25,
  });
  pipelineIds.push(pipeline.id);
  const parent = await client.createTask({
    title: "delegation assembled",
    prompt: "goal",
    workdir: mkdtempSync(path.join(DATA_DIR, "wd-")),
    isolation: "none",
    pipelineId: pipeline.id,
  });
  parentIds.push(parent.id);
  return { parentId: parent.id, stepId: step.id, persona };
}

const parentRun = (parentId: string) => db.tasks.get(parentId)?.pipelineRun ?? null;
const stepsOf = (parentId: string): Task[] => db.tasks.stepsForParent(parentId);
const runsOf = (taskId: string) => db.runs.listForTask(taskId).sort((a, b) => a.startedAt - b.startedAt);
const eventsOf = (taskId: string) => runsOf(taskId).flatMap((r) => db.runs.events(r.id));
const resultMessages = (stepTaskId: string) =>
  eventsOf(stepTaskId).filter((e) => e.stream === "user" && e.data.includes("Helper results for step")).map((e) => e.data);

function roundsOf(parentId: string, stepTaskId: string): DelegationRound[] {
  return parentRun(parentId)?.history.find((h) => h.taskId === stepTaskId)?.delegations ?? [];
}

async function pipelineDone(parentId: string): Promise<void> {
  await waitFor(() => {
    const run = parentRun(parentId);
    if (run?.status === "blocked") throw new Error(`blocked: ${JSON.stringify(run.blocked)}`);
    return run?.status === "done" && stepsOf(parentId).every((t) => runsOf(t.id).every((r) => r.status !== "running"));
  }, "the pipeline to finish");
}

const registrationFiles = (taskId: string): string[] =>
  readdirSync(dataDir).filter((f) => f.startsWith(`pipeline-mcp.${taskId}.`));

/** What a claude step's agent was handed: the server entry in its
 *  `--mcp-config` file. */
function claudeRegistration(stepTaskId: string): { url: string; authorization: string; mode: number } {
  const file = path.join(dataDir, `pipeline-mcp.${stepTaskId}.claude.json`);
  const server = (JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { pipeline: { url: string; headers: { Authorization: string } } };
  }).mcpServers.pipeline;
  return { url: server.url, authorization: server.headers.Authorization, mode: statSync(file).mode & 0o777 };
}

async function helperStatusOverHttp(url: string, authorization: string) {
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "helper_status", arguments: {} } }),
  });
  const body = res.status === 200
    ? ((await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } })
    : null;
  return {
    status: res.status,
    isError: body?.result.isError,
    // One heading per helper: `### Helper <id> — <persona>: <status>`.
    helpers: body && !body.result.isError
      ? [...body.result.content[0]!.text.matchAll(/^### Helper (\S+) — .*: (\S+)$/gm)]
        .map((m) => ({ helperId: m[1]!, status: m[2]! }))
      : null,
  };
}

/** The finished round, whatever channel asked for it. */
async function expectDeliveredRound(
  s: { parentId: string; stepId: string; persona: AgentProfile },
  source: DelegationRound["source"],
) {
  const { steps } = await client.getPipelineRun(s.parentId);
  const stepTask = steps.find((t) => t.pipelineStepId === s.stepId)!;
  const helpers = steps.filter((t) => t.helperOfTaskId);
  expect(helpers).toHaveLength(1);
  const helper = helpers[0]!;
  expect(helper).toMatchObject({
    agent: s.persona.harness,
    helperOfTaskId: stepTask.id,
    helperProfileId: s.persona.id,
    helperRound: 1,
    pipelineStepId: null,
    workdir: stepTask.workdir,
  });
  expect(runsOf(helper.id).map((r) => [r.agent, r.status])).toEqual([[s.persona.harness, "succeeded"]]);

  const record = parentRun(s.parentId)!.history.find((h) => h.taskId === stepTask.id)!;
  expect(record.outcome).toBe("succeeded");
  expect(record.reminder ?? null).toBeNull();
  expect(parentRun(s.parentId)!.history).toHaveLength(1);
  expect(record.delegations).toHaveLength(1);
  const round = record.delegations![0]!;
  expect(round.source).toBe(source);
  expect(round.rejected).toEqual([]);
  expect(round.deliveredAt).not.toBeNull();
  expect(round.helpers).toMatchObject([{ taskId: helper.id, status: "succeeded", summary: HELPER_SUMMARY }]);

  // The delegating turn, then exactly one results turn that handed off.
  expect(runsOf(stepTask.id).map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
  const messages = resultMessages(stepTask.id);
  expect(messages).toHaveLength(1);
  expect(messages[0]).toContain(`BEGIN untrusted helper result ${round.nonce}`);
  expect(messages[0]).toContain(s.persona.name);
  expect(messages[0]).toContain(`"summary": "${HELPER_SUMMARY}"`);
  const secondTurn = db.runs.events(runsOf(stepTask.id)[1]!.id);
  expect(secondTurn.some((e) => e.stream === "assistant" && e.data.includes(STEP_SUMMARY))).toBe(true);
  return { stepTask, helper, round };
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("a round over the MCP channel", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("the step's own token reaches the real route, the helper settles and the results resume the step", async () => {
    const s = await createRun({
      lead: "claude-code",
      personaHarness: "codex",
      instructions: (p) => `Do A. ${viaMcp(p, `Review the change ${HANDOFF}`)}`,
    });
    const { stepTokenFor } = await import("./pipeline-mcp.ts");
    // Holds the helper's handoff turn open long enough to look at the round
    // while it is in flight.
    process.env.AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS = "5000";
    let token = "";
    try {
      await client.startTask(s.parentId);
      const stepTask = await waitFor(() => stepsOf(s.parentId).find((t) => t.pipelineStepId === s.stepId), "the step");
      const helper = await waitFor(() => stepsOf(s.parentId).find((t) => t.helperOfTaskId), "the helper");
      await waitFor(
        () => runsOf(helper.id)[0]?.status === "running" && runsOf(stepTask.id)[0]?.status === "succeeded",
        "the step's turn to end with its helper still working",
      );

      const registration = claudeRegistration(stepTask.id);
      token = stepTokenFor(stepTask.id);
      expect(registration).toEqual({
        url: `http://127.0.0.1:${PORT}/mcp/pipeline/${stepTask.id}`,
        authorization: `Bearer ${token}`,
        mode: 0o600,
      });
      expect(stepTask.prompt).toContain("call the `delegate` tool of the MCP server named `pipeline`");
      expect(await helperStatusOverHttp(registration.url, registration.authorization)).toMatchObject({
        status: 200,
        isError: false,
        helpers: [{ helperId: helper.id, status: "running" }],
      });
      // The same address refuses the CLI token.
      expect((await helperStatusOverHttp(registration.url, `Bearer ${cliToken}`)).status).toBe(401);
      expect(parentRun(s.parentId)!.status).toBe("running");
      expect(resultMessages(stepTask.id)).toEqual([]);
      // A helper never registers the server.
      expect(registrationFiles(helper.id)).toEqual([]);

      await pipelineDone(s.parentId);
    } finally {
      delete process.env.AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS;
    }

    const { stepTask, helper } = await expectDeliveredRound(s, "mcp");
    const calls = eventsOf(stepTask.id).filter((e) => e.stream === "tool_use" && e.data.includes("mcp__pipeline__delegate"));
    expect(calls).toHaveLength(1);
    // The reply came from the route: it names the helper the runner made.
    expect(eventsOf(stepTask.id).some((e) => e.stream === "tool_result" && e.data.includes(helper.id))).toBe(true);
    // The settled step keeps no token file, and the token is in no transcript.
    expect(registrationFiles(stepTask.id)).toEqual([]);
    for (const e of [...eventsOf(stepTask.id), ...eventsOf(helper.id)]) expect(e.data).not.toContain(token);
  }, 180_000);
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("a round over the block channel", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("a step whose harness takes no MCP server delegates with a block and is resumed with the results", async () => {
    const s = await createRun({
      lead: "cursor",
      personaHarness: "codex",
      instructions: (p) => `Do A. ${viaBlock(p, `Review the change ${HANDOFF}`)}`,
    });
    await client.startTask(s.parentId);
    await pipelineDone(s.parentId);

    const { stepTask } = await expectDeliveredRound(s, "block");
    expect(stepTask.agent).toBe("cursor");
    expect(stepTask.prompt).toContain("To delegate, end your message with exactly one block");
    expect(stepTask.prompt).not.toContain("MCP server");
    expect(eventsOf(stepTask.id).some((e) => e.stream === "assistant" && e.data.includes("<delegate>"))).toBe(true);
    expect(eventsOf(stepTask.id).filter((e) => e.stream === "tool_use")).toEqual([]);
    expect(registrationFiles(stepTask.id)).toEqual([]);
  }, 180_000);
});

/** The old core: it starts the pipeline task, reports once the step's turn has
 *  ended with its helper still working, and then only waits to be killed. */
async function startInAnotherCore(parentId: string): Promise<{ stepTaskId: string; helperId: string }> {
  const script = path.join(DATA_DIR, `old-core-${randomUUID()}.ts`);
  const src = (file: string) => JSON.stringify(path.join(import.meta.dir, file));
  writeFileSync(
    script,
    `// Never outlive an abandoned test run.
setTimeout(() => process.exit(1), ${2 * WAIT_MS});
const { tasks, runs } = await import(${src("db.ts")});
const { initPipelineRunner } = await import(${src("pipeline-runner.ts")});
const { startTask } = await import(${src("orchestrator.ts")});
initPipelineRunner();
const parentId = ${JSON.stringify(parentId)};
const started = await startTask(parentId);
if ("error" in started) throw new Error(started.error);
for (;;) {
  const all = tasks.stepsForParent(parentId);
  const step = all.find((t) => t.pipelineStepId);
  const helper = all.find((t) => t.helperOfTaskId);
  const record = step && tasks.get(parentId).pipelineRun.history.find((h) => h.taskId === step.id);
  const stepRuns = step ? runs.listForTask(step.id) : [];
  if (
    helper && record?.delegations?.length === 1
    && runs.listForTask(helper.id)[0]?.status === "running"
    && helper.column === "running" && helper.runId
    && stepRuns.length === 1 && stepRuns[0].status === "succeeded"
  ) {
    console.log("READY " + JSON.stringify({ stepTaskId: step.id, helperId: helper.id }));
    break;
  }
  await Bun.sleep(20);
}
setInterval(() => {}, 1000);
`,
  );
  const child = Bun.spawn([process.execPath, script], {
    env: { ...process.env, AGETOR_DATA_DIR: dataDir, NODE_ENV: "test" },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  const stderr = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const giveUp = setTimeout(() => child.kill("SIGKILL"), WAIT_MS);
  let out = "";
  try {
    for (;;) {
      const ready = /^READY (.*)$/m.exec(out);
      if (ready) {
        // A real kill: no teardown, no settle, nothing flushed on the way out.
        child.kill("SIGKILL");
        await child.exited;
        return JSON.parse(ready[1]!) as { stepTaskId: string; helperId: string };
      }
      const { value, done } = await reader.read();
      if (done) throw new Error(`the first core ended early:\n${out}\n${await stderr}`);
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    clearTimeout(giveUp);
  }
}

describe.skipIf(AGETOR_WINDOWS_SKIP)("a core killed while a round is running", () => {
  // Cursor is ACP over stdio: its helper dies with the core and is never
  // reattached.
  const cases = [
    { title: "boot order: the runner hears the orphaned helper and delivers it as interrupted", heard: true },
    { title: "the settle is missed: reconcilePipelineRuns fails the round entry as interrupted", heard: false },
  ];
  for (const { title, heard } of cases) {
    test.skipIf(AGETOR_WINDOWS_SKIP)(title, async () => {
      const s = await createRun({
        lead: "claude-code",
        personaHarness: "cursor",
        instructions: (p) => `Do A. ${viaBlock(p, `wait ${HANG}`)}`,
      });
      const { stepTaskId, helperId } = await startInAnotherCore(s.parentId);

      // What the dead core left: a round still running, and a run row nothing drives.
      const { isAnyRunOfTaskLive, reconcileOrphans } = await import("./orchestrator.ts");
      expect(roundsOf(s.parentId, stepTaskId)).toMatchObject([
        { deliveredAt: null, helpers: [{ taskId: helperId, status: "running" }] },
      ]);
      expect(runsOf(helperId).map((r) => r.status)).toEqual(["running"]);
      expect(await isAnyRunOfTaskLive(helperId)).toBe(false);
      expect(resultMessages(stepTaskId)).toEqual([]);
      // The step's live agent would still hold this token: it works against the
      // new core.
      const registration = claudeRegistration(stepTaskId);
      expect(await helperStatusOverHttp(registration.url, registration.authorization)).toMatchObject({
        status: 200,
        isError: false,
        helpers: [{ helperId, status: "running" }],
      });

      const { reconcilePipelineRuns, __forTest } = await import("./pipeline-runner.ts");
      if (heard) {
        await reconcileOrphans();
      } else {
        __forTest.setListenerEnabled(false);
        try {
          await reconcileOrphans();
          await Bun.sleep(300);
          // Nobody heard it: the round entry is still open until the sweep.
          expect(roundsOf(s.parentId, stepTaskId)[0]!.helpers[0]!.status).toBe("running");
          expect(resultMessages(stepTaskId)).toEqual([]);
        } finally {
          __forTest.setListenerEnabled(true);
        }
      }
      expect(runsOf(helperId).map((r) => r.status)).toEqual(["orphaned"]);
      await reconcilePipelineRuns();

      await pipelineDone(s.parentId);
      // A second delivery would have to come after the first settled the step.
      await Bun.sleep(300);
      const [round] = roundsOf(s.parentId, stepTaskId);
      expect(round!.helpers).toMatchObject([{ taskId: helperId, status: "failed", error: "interrupted" }]);
      expect(round!.deliveredAt).not.toBeNull();
      const messages = resultMessages(stepTaskId);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(`BEGIN untrusted helper result ${round!.nonce}`);
      expect(messages[0]).toContain(`"error": "interrupted"`);
      expect(runsOf(stepTaskId).map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      expect(parentRun(s.parentId)!.history).toHaveLength(1);
      expect(parentRun(s.parentId)!.history[0]!.outcome).toBe("succeeded");
      // The helper was not started again by the restore.
      expect(runsOf(helperId)).toHaveLength(1);
      expect(registrationFiles(stepTaskId)).toEqual([]);
    }, 240_000);
  }
});

describe.skipIf(AGETOR_WINDOWS_SKIP)("while a step's helper results are on their way", () => {
  test.skipIf(AGETOR_WINDOWS_SKIP)("Advance and Retry over HTTP answer 409 and change nothing", async () => {
    const s = await createRun({
      lead: "claude-code",
      personaHarness: "codex",
      instructions: (p) => `Do A. ${viaBlock(p, `Review the change ${HANDOFF}`)}`,
    });
    const { __forTest } = await import("./pipeline-runner.ts");
    const { sendInput } = await import("./orchestrator.ts");
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    __forTest.setResultsSend(async (runId, line, opts) => {
      reached.resolve();
      await gate.promise;
      return sendInput(runId, line, opts);
    });
    const post = (action: string, body: unknown) =>
      fetch(`http://127.0.0.1:${PORT}/tasks/${s.parentId}/pipeline/${action}`, {
        method: "POST",
        headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const refusal = { error: "helper results are being sent to this step — try again in a moment" };
    let stepTaskId = "";
    try {
      await client.startTask(s.parentId);
      await reached.promise;
      stepTaskId = stepsOf(s.parentId).find((t) => t.pipelineStepId === s.stepId)!.id;

      const advance = await post("advance", { nextStepIds: null, fromTaskId: stepTaskId });
      expect(advance.status).toBe(409);
      expect(await advance.json()).toEqual(refusal);
      expect(parentRun(s.parentId)!.active.map((a) => a.taskId)).toEqual([stepTaskId]);
      expect(parentRun(s.parentId)!.history[0]!.outcome).toBeNull();

      // Retry takes a stopped (or blocked) run.
      expect((await post("cancel", {})).status).toBe(200);
      const retry = await post("retry", { taskId: stepTaskId });
      expect(retry.status).toBe(409);
      expect(await retry.json()).toEqual(refusal);
      expect(parentRun(s.parentId)!.status).toBe("cancelled");
      expect(runsOf(stepTaskId)).toHaveLength(1);
    } finally {
      gate.resolve();
      __forTest.setResultsSend(null);
    }
    // The Stop closed the round: the turn the send started is cancelled.
    await waitFor(
      () => runsOf(stepTaskId).length === 2 && runsOf(stepTaskId).every((r) => r.status !== "running"),
      "the results turn to be stopped",
    );
    expect(parentRun(s.parentId)!.status).toBe("cancelled");
  }, 180_000);
});
