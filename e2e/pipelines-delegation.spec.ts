import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * E2e coverage for pipeline delegation (docs/plans/pipeline-subagents-v2.md,
 * docs/plans/antigravity-tos-update.md §5 row TE3): a step asks for helpers
 * over the `<delegate>` block or the `delegate` MCP tool, hidden helper tasks
 * run as the personas' agents, the canvas satellites follow them, and one
 * results message resumes the step. Details dialog → helper panel, the cap,
 * a whole-run Stop, a failed helper and a helper asking a question.
 *
 * Every agent is a fake driver (`src/bun/agents.ts`). The markers below are
 * literal copies of that module's constants (specs can't import `src/bun`):
 * the delegate markers take `[<persona>:<task>]`, and a `<task>` may carry a
 * marker of its own that scripts the helper's turn.
 */

const DELEGATE = "__agetor_fake_claude_delegate__";
const MCP_DELEGATE = "__agetor_fake_claude_mcp_delegate__";
const HELPER_HANG = "__agetor_fake_helper_hang__";
const HANDOFF = "__agetor_fake_claude_handoff__";
const FX_PERMISSION = "__agetor_fake_fx_permission__";
/** `FAKE_CLAUDE_LIMIT_PROMPT_MARKER`: the turn hits an account limit. On a
 *  lone account there is nothing to switch to, so the run fails. */
const LIMIT = "__agetor_fake_claude_limit__";

/** Long enough that a helper's `working` satellite is seen before it ends.
 *  Only the handoff scenario reads it, so a delegating turn stays quick. */
const HELPER_RUN_MS = "5000";
const CONVERGE_TIMEOUT = 30_000;

function auth(backend: E2EBackend): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" };
}

async function rest<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: auth(backend),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

interface Round {
  seq: number;
  source: "mcp" | "block";
  deliveredAt: number | null;
  helpers: { taskId: string; persona: string; status: string; summary?: string; error?: string }[];
  rejected: { persona: string; reason: string }[];
}

interface TaskRow {
  id: string;
  title: string;
  column: string;
  agent: string;
  pendingInteractionCount?: number;
  pipelineParentId?: string | null;
  pipelineStepId?: string | null;
  helperOfTaskId?: string | null;
  helperProfileId?: string | null;
  pipelineRun: {
    status: string;
    history: {
      stepId: string;
      taskId: string;
      outcome?: string | null;
      responseKind?: string | null;
      delegations?: Round[];
    }[];
    blocked?: { taskId: string | null; kind: string }[];
  } | null;
}

async function createProfile(
  backend: E2EBackend,
  name: string,
  agent: { harness?: string; model?: string; mode?: string } = {},
): Promise<string> {
  const { id } = await rest<{ id: string }>(backend, "POST", "/agent-profiles", {
    name,
    harness: agent.harness ?? "claude-code",
    model: agent.model ?? "opus-5",
    mode: agent.mode ?? null,
    instructions: "",
    skills: [],
  });
  return id;
}

interface StepSpec {
  name: string;
  profileId: string;
  instructions: string;
  personas?: string[];
  cap?: number | null;
}

/** A linear pipeline over the REST API, plus one task for it (not started). */
async function createRun(
  backend: E2EBackend,
  specs: StepSpec[],
): Promise<{ taskId: string; title: string; stepIds: string[] }> {
  const steps = specs.map((spec, i) => ({
    id: randomUUID(),
    name: spec.name,
    instructions: spec.instructions,
    agentProfileId: spec.profileId,
    position: { x: i * 300, y: 0 },
    subagents: { profileIds: spec.personas ?? [], cap: spec.cap ?? null },
    transition: "choose",
    join: "any",
  }));
  const pipeline = await rest<{ id: string }>(backend, "POST", "/pipelines", {
    name: "Delegating",
    description: "",
    graph: {
      steps,
      edges: steps.slice(1).map((s, i) => ({ id: randomUUID(), from: steps[i]!.id, to: s.id, label: "" })),
      startStepId: steps[0]!.id,
    },
    maxSteps: 25,
  });
  const title = `Delegation ${randomUUID()}`;
  const task = await rest<TaskRow>(backend, "POST", "/tasks", {
    title,
    prompt: "Do the thing.",
    isolation: "none",
    workdir: tmpdir(),
    pipelineId: pipeline.id,
  });
  return { taskId: task.id, title, stepIds: steps.map((s) => s.id) };
}

async function pipelineView(backend: E2EBackend, id: string): Promise<{ task: TaskRow; steps: TaskRow[] }> {
  return rest(backend, "GET", `/tasks/${id}/pipeline`);
}

/** Every delegation round recorded on the executions of one step. */
function roundsOf(task: TaskRow, stepId: string): Round[] {
  return (task.pipelineRun?.history ?? [])
    .filter((h) => h.stepId === stepId)
    .flatMap((h) => h.delegations ?? []);
}

function boardCard(page: Page, title: string): Locator {
  return page.locator("[data-task-id]").filter({ has: page.getByText(title, { exact: true }) });
}

function stepNode(page: Page, stepId: string): Locator {
  return page.locator(`[data-testid="pipeline-step-node"][data-step-id="${stepId}"]`);
}

function satellite(page: Page, profileId: string): Locator {
  return page.locator(`[data-testid="pipeline-subagent-node"][data-profile-id="${profileId}"]`);
}

function satelliteEdges(page: Page, visual: string): Locator {
  return page.locator(`[data-testid="pipeline-subagent-edge"][data-visual="${visual}"]`);
}

/** The run view first, then Start, so no early state is missed. */
async function openRunAndStart(page: Page, backend: E2EBackend, run: { taskId: string; title: string }): Promise<void> {
  await gotoApp(page, backend.bootBase);
  await boardCard(page, run.title).click();
  await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
  await rest(backend, "POST", `/tasks/${run.taskId}/start`);
}

async function expectRunStatus(page: Page, status: string): Promise<void> {
  await expect(page.getByTestId("pipeline-run-status")).toHaveText(status, { timeout: CONVERGE_TIMEOUT });
}

/** Open a step node's panel and return it with its transcript. */
async function openStepPanel(page: Page, stepId: string): Promise<{ panel: Locator; log: Locator }> {
  await stepNode(page, stepId).click();
  const panel = page.locator("aside").last();
  await expect(panel.getByTestId("run-panel-pipeline-strip")).toHaveAttribute("data-strip-kind", "step", {
    timeout: CONVERGE_TIMEOUT,
  });
  return { panel, log: panel.getByTestId("transcript-log") };
}

async function openDetails(page: Page, profileId: string): Promise<Locator> {
  await satellite(page, profileId).click({ force: true });
  const details = page.getByTestId("subagent-details-dialog");
  await expect(details).toBeVisible();
  return details;
}

async function closeDetails(page: Page): Promise<void> {
  await page.getByTestId("subagent-details-close").click();
  await expect(page.getByTestId("subagent-details-dialog")).toBeHidden();
}

test.describe("pipelines delegation", () => {
  // The codex stub makes the Codex row "installed", for a cross-harness persona.
  test.use({
    backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: HELPER_RUN_MS, AGETOR_E2E_CODEX_STUB: "1" },
  });
  test.setTimeout(120_000);

  test("block channel: a claude step delegates to a codex persona, waits, gets the results and hands off", async ({
    page,
    freshBackend: backend,
  }) => {
    await rest(backend, "PATCH", "/harnesses/codex", { enabled: true });
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Codex Helper", { harness: "codex", model: "gpt-6.1-sol" });
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions: `${DELEGATE}[Codex Helper:check the tests ${HANDOFF}:done]`,
        personas: [helper],
      },
      { name: "B", profileId: runner, instructions: `${HANDOFF}:done` },
    ]);
    const [a, b] = run.stepIds as [string, string];

    await gotoApp(page, backend.bootBase);
    await boardCard(page, run.title).click();
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "idle");
    await expect(satellite(page, helper)).toHaveAttribute("data-instance-count", "0");
    await rest(backend, "POST", `/tasks/${run.taskId}/start`);

    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });
    await expect(satellite(page, helper)).toHaveAttribute("data-instance-count", "1");
    await expect(satelliteEdges(page, "working")).toHaveCount(1);
    // A's own turn is over, but the execution waits: still active, still
    // stoppable, "Delegated" in the history, and B not started.
    await expect(
      page.locator('[data-testid="pipeline-run-response-kind"][data-kind="delegate"]'),
    ).toHaveText("Delegated");
    await expect(stepNode(page, a)).toHaveAttribute("data-visual", "active");
    await expect(stepNode(page, b)).not.toHaveAttribute("data-visual", "active");
    await expect(page.getByTestId("pipeline-run-stop")).toBeVisible();

    const during = await pipelineView(backend, run.taskId);
    const stepA = during.steps.find((t) => t.pipelineStepId === a)!;
    const helperRows = during.steps.filter((t) => t.helperOfTaskId);
    expect(helperRows).toHaveLength(1);
    expect(helperRows[0]).toMatchObject({
      agent: "codex",
      helperOfTaskId: stepA.id,
      helperProfileId: helper,
      pipelineParentId: run.taskId,
      pipelineStepId: null,
    });

    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "done", { timeout: CONVERGE_TIMEOUT });
    await expectRunStatus(page, "Done");
    await expect(stepNode(page, a)).toHaveAttribute("data-visual", "done");
    await expect(stepNode(page, b)).toHaveAttribute("data-visual", "done");
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "done");
    await expect(satelliteEdges(page, "done")).toHaveCount(1);
    await expect(page.locator('[data-testid="pipeline-run-response-kind"][data-kind="delegate"]')).toHaveCount(0);

    const { task } = await pipelineView(backend, run.taskId);
    const rounds = roundsOf(task, a);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.source).toBe("block");
    expect(rounds[0]!.deliveredAt).not.toBeNull();
    expect(rounds[0]!.helpers).toMatchObject([
      { persona: "Codex Helper", status: "succeeded", summary: "fake summary for done" },
    ]);

    // The step's transcript: its request, then the one results message, then
    // the handoff that finished it.
    const { panel, log } = await openStepPanel(page, a);
    await expect(log).toContainText("Delegating.", { timeout: CONVERGE_TIMEOUT });
    await expect(log).toContainText('Helper results for step "A" — round 1.');
    await expect(log).toContainText("Codex Helper: succeeded");
    await expect(log).toContainText("fake summary for done");
    await expect(log).toContainText("fake summary after delegation");
    await panel.getByTestId("run-panel-open-pipeline").click();

    // The helper is a hidden task: no card of its own on the board.
    await page.getByTestId("pipeline-run-back").click();
    await expect(boardCard(page, run.title)).toBeVisible();
    await expect(page.getByText(helperRows[0]!.title, { exact: true })).toHaveCount(0);
  });

  test("MCP channel: the step calls the delegate tool on the real endpoint and is resumed with the results", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Reviewer");
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions: `${MCP_DELEGATE}[Reviewer:review the change ${HANDOFF}:done]`,
        personas: [helper],
      },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);

    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-stop")).toBeVisible();
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "done", { timeout: CONVERGE_TIMEOUT });
    await expectRunStatus(page, "Done");

    const { task } = await pipelineView(backend, run.taskId);
    const rounds = roundsOf(task, a);
    expect(rounds).toHaveLength(1);
    // Only the endpoint records a round as "mcp".
    expect(rounds[0]!.source).toBe("mcp");
    expect(rounds[0]!.deliveredAt).not.toBeNull();
    expect(rounds[0]!.helpers).toMatchObject([{ persona: "Reviewer", status: "succeeded" }]);

    const { log } = await openStepPanel(page, a);
    // The prompt described the tool channel, and the call succeeded.
    await expect(log).toContainText(/call the\s+delegate\s+tool of the MCP server named\s+pipeline/, {
      timeout: CONVERGE_TIMEOUT,
    });
    await expect(log).toContainText("Delegated; waiting for the helpers.");
    await expect(log).not.toContainText("fake delegate call failed");
    await expect(log).toContainText('Helper results for step "A" — round 1.');
    await expect(log).toContainText("Reviewer: succeeded");
    await expect(log).toContainText("fake summary after delegation");
  });

  test("a satellite's details open the helper's own panel, with the helper strip and a way back", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Reviewer");
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions: `${DELEGATE}[Reviewer:read the diff ${HANDOFF}:done]`,
        personas: [helper],
        cap: 3,
      },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);
    await expectRunStatus(page, "Done");
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "done");

    const details = await openDetails(page, helper);
    await expect(details.getByTestId("subagent-details-name")).toHaveText("Reviewer");
    await expect(details).toContainText("at most 3 subagents");
    await expect(details.getByTestId("subagent-details-status")).toHaveText(
      "Finished — 1 helper ran for this persona in this execution.",
    );
    const instance = details.getByTestId("subagent-details-instance");
    await expect(instance).toHaveCount(1);
    await expect(instance).toHaveAttribute("data-status", "succeeded");
    await expect(instance).toContainText("read the diff");
    const helperTaskId = (await instance.getAttribute("data-task-id"))!;
    const view = await pipelineView(backend, run.taskId);
    expect(view.steps.find((t) => t.id === helperTaskId)?.helperProfileId).toBe(helper);

    await instance.getByTestId("subagent-details-open-transcript").click();
    await expect(details).toBeHidden();
    const panel = page.locator("aside").last();
    const strip = panel.getByTestId("run-panel-pipeline-strip");
    await expect(strip).toHaveAttribute("data-strip-kind", "helper");
    await expect(strip.getByTestId("run-panel-pipeline-strip-text")).toHaveText(
      "Helper for step A · persona Reviewer",
      { timeout: CONVERGE_TIMEOUT },
    );
    const log = panel.getByTestId("transcript-log");
    // The helper's own conversation, not the step's.
    await expect(log).toContainText('helper for step "A" as "Reviewer"', { timeout: CONVERGE_TIMEOUT });
    await expect(log).toContainText("fake summary for done");
    await expect(log).not.toContainText("fake summary after delegation");

    await strip.getByTestId("run-panel-open-pipeline").click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("run-panel-resize")).toHaveCount(0);

    // "Open step" from the same dialog lands on the step task, whose strip
    // names the step again (one RunPanel instance, switched between them).
    await (await openDetails(page, helper)).getByTestId("subagent-details-open-step").click();
    await expect(strip).toHaveAttribute("data-strip-kind", "step");
    await expect(strip.getByTestId("run-panel-pipeline-strip-text")).toHaveText(
      "Part of pipeline Delegating · step A (1/1)",
      { timeout: CONVERGE_TIMEOUT },
    );
    await expect(log).toContainText("fake summary after delegation", { timeout: CONVERGE_TIMEOUT });
    await expect(stepNode(page, a)).toHaveAttribute("data-visual", "done");
  });

  test("cap 1 with two requests: one helper runs and the step is told the other was rejected", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const first = await createProfile(backend, "Helper One");
    const second = await createProfile(backend, "Helper Two");
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions:
          `${DELEGATE}[Helper One:first part ${HANDOFF}:done] ` + `${DELEGATE}[Helper Two:second part ${HANDOFF}:done]`,
        personas: [first, second],
        cap: 1,
      },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);

    await expect(satellite(page, first)).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });
    await expect(satellite(page, second)).toHaveAttribute("data-visual", "idle");
    await expectRunStatus(page, "Done");
    await expect(satellite(page, first)).toHaveAttribute("data-visual", "done");
    await expect(satellite(page, second)).toHaveAttribute("data-visual", "idle");
    await expect(satellite(page, second)).toHaveAttribute("data-instance-count", "0");

    const view = await pipelineView(backend, run.taskId);
    expect(view.steps.filter((t) => t.helperOfTaskId)).toHaveLength(1);
    const rounds = roundsOf(view.task, a);
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.helpers.map((h) => h.persona)).toEqual(["Helper One"]);
    expect(rounds[0]!.rejected).toEqual([{ persona: "Helper Two", reason: "cap reached" }]);

    const { log } = await openStepPanel(page, a);
    await expect(log).toContainText("Rejected requests", { timeout: CONVERGE_TIMEOUT });
    await expect(log).toContainText('"Helper Two": cap reached');
    await expect(log).toContainText("Helper One: succeeded");
  });

  test("Stop while a helper is still running cancels it, and nothing is delivered to the step", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Slow Helper");
    const run = await createRun(backend, [
      { name: "A", profileId: runner, instructions: `${DELEGATE}[Slow Helper:${HELPER_HANG}]`, personas: [helper] },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);

    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });
    const during = await pipelineView(backend, run.taskId);
    const helperRow = during.steps.find((t) => t.helperOfTaskId)!;
    const stepRow = during.steps.find((t) => t.pipelineStepId === a)!;
    // The step's own turn has ended: only the helper is live, and Stop is
    // still offered for it.
    await expect
      .poll(async () => (await rest<TaskRow>(backend, "GET", `/tasks/${stepRow.id}`)).column, {
        timeout: CONVERGE_TIMEOUT,
      })
      .not.toBe("running");
    const helperRunStatus = async () =>
      (await rest<{ status: string }[]>(backend, "GET", `/tasks/${helperRow.id}/runs`))[0]?.status;
    await expect.poll(helperRunStatus, { timeout: CONVERGE_TIMEOUT }).toBe("running");

    await page.getByTestId("pipeline-run-stop").click();
    const dialog = page.getByRole("dialog").filter({ hasText: "Stop this run?" });
    await dialog.getByRole("button", { name: "Stop", exact: true }).click();
    await expectRunStatus(page, "Cancelled");
    await expect.poll(helperRunStatus, { timeout: CONVERGE_TIMEOUT }).toBe("cancelled");
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "idle", { timeout: CONVERGE_TIMEOUT });
    await expect(satelliteEdges(page, "working")).toHaveCount(0);
    await expect(page.getByTestId("pipeline-run-stop")).toHaveCount(0);
    // The step sits in Review but never finished: nothing to Advance.
    await expect(page.getByTestId("pipeline-run-review")).toHaveCount(0);
    await expect(page.getByTestId("pipeline-run-advance")).toHaveCount(0);

    const details = await openDetails(page, helper);
    await expect(details.getByTestId("subagent-details-instance")).toHaveAttribute("data-status", "cancelled");
    await expect(details.getByTestId("subagent-details-status")).toHaveText(
      "Stopped — 1 of 1 helper cancelled in this execution.",
    );
    await closeDetails(page);

    const { task } = await pipelineView(backend, run.taskId);
    expect(roundsOf(task, a)[0]!.helpers).toMatchObject([{ status: "cancelled" }]);
    const { log } = await openStepPanel(page, a);
    await expect(log).toContainText("Delegating.", { timeout: CONVERGE_TIMEOUT });
    await expect(log).not.toContainText("Helper results for step");
    expect((await rest<unknown[]>(backend, "GET", `/tasks/${stepRow.id}/runs`)).length).toBe(1);
  });

  test("Retry after a Stop: the satellite counts only the new attempt's helpers, and the run finishes", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Slow Helper");
    // Cap 1: the retried turn asks again, is told the cap is reached (it counts
    // the helper launched before the Retry) and hands off, so the new attempt
    // has no helper of its own.
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions: `${DELEGATE}[Slow Helper:${HELPER_HANG}]`,
        personas: [helper],
        cap: 1,
      },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });

    await page.getByTestId("pipeline-run-stop").click();
    const dialog = page.getByRole("dialog").filter({ hasText: "Stop this run?" });
    await dialog.getByRole("button", { name: "Stop", exact: true }).click();
    await expectRunStatus(page, "Cancelled");

    await page.getByTestId("pipeline-run-retry").click();
    await expectRunStatus(page, "Done");

    const { task } = await pipelineView(backend, run.taskId);
    const rounds = roundsOf(task, a);
    expect(rounds.map((r) => r.helpers.map((h) => h.status))).toEqual([["cancelled"], []]);
    // The earlier attempt's cancelled helper is not this attempt's.
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "idle");
    const details = await openDetails(page, helper);
    await expect(details.getByTestId("subagent-details-instance")).toHaveCount(0);
    await expect(details.getByTestId("subagent-details-status")).toHaveText(/^Available/);
  });

  // A failed step keeps its helpers until Retry or Stop, so the run is blocked
  // with nothing to answer while a helper still works: Stop stays on the run
  // view, and on the card face in place of Review.
  test("a step that fails while its helper works keeps Stop on the run view and the card, and Stop cancels the helper", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Slow Helper");
    const run = await createRun(backend, [
      { name: "A", profileId: runner, instructions: `${DELEGATE}[Slow Helper:${HELPER_HANG}]`, personas: [helper] },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });

    const during = await pipelineView(backend, run.taskId);
    const helperRow = during.steps.find((t) => t.helperOfTaskId)!;
    const stepRow = during.steps.find((t) => t.pipelineStepId === a)!;
    const runsOf = (id: string) => rest<{ id: string; status: string }[]>(backend, "GET", `/tasks/${id}/runs`);
    const helperRunStatus = async () => (await runsOf(helperRow.id))[0]?.status;
    await expect.poll(helperRunStatus, { timeout: CONVERGE_TIMEOUT }).toBe("running");
    const record = async () => (await pipelineView(backend, run.taskId)).task.pipelineRun!.history.find((h) => h.stepId === a)!;

    // The step's delegating turn is over. Its next turn, a message sent to the
    // step, hits a limit on its only account and fails.
    await expect.poll(async () => (await runsOf(stepRow.id))[0]?.status, { timeout: CONVERGE_TIMEOUT }).toBe("succeeded");
    const [delegated] = await runsOf(stepRow.id);
    await rest(backend, "POST", `/runs/${delegated!.id}/input`, { line: `keep going ${LIMIT}` });
    await expectRunStatus(page, "Blocked");
    await expect.poll(async () => (await record()).outcome, { timeout: CONVERGE_TIMEOUT }).toBe("failed");
    expect((await record()).delegations!.flatMap((r) => r.helpers.map((h) => h.status))).toEqual(["running"]);
    expect(await helperRunStatus()).toBe("running");

    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "working");
    await expect(page.getByTestId("pipeline-run-stop")).toBeVisible();
    const details = await openDetails(page, helper);
    await expect(details.getByTestId("subagent-details-status")).toHaveText(
      "Working now — 1 helper running for this persona.",
    );
    await expect(details).toContainText("no total limit on subagents");
    await closeDetails(page);

    await page.getByTestId("pipeline-run-back").click();
    const card = boardCard(page, run.title);
    const stop = card.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(card.getByRole("button", { name: "Review", exact: true })).toHaveCount(0);

    await stop.click();
    await page.getByRole("dialog").filter({ hasText: "Stop this pipeline?" })
      .getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(helperRunStatus, { timeout: CONVERGE_TIMEOUT }).toBe("cancelled");
    await expect
      .poll(async () => (await record()).delegations!.flatMap((r) => r.helpers.map((h) => h.status)), {
        timeout: CONVERGE_TIMEOUT,
      })
      .toEqual(["cancelled"]);
    // The failure is still the user's to deal with; nothing is left to stop.
    await expect(card.getByRole("button", { name: "Review", exact: true })).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(stop).toHaveCount(0);
    await card.click();
    await expectRunStatus(page, "Blocked");
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "idle", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-stop")).toHaveCount(0);
  });

  test("a helper that ends without a handoff reads failed, and the step still gets its results", async ({
    page,
    freshBackend: backend,
  }) => {
    const runner = await createProfile(backend, "Runner");
    const helper = await createProfile(backend, "Flaky Helper");
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions: `${DELEGATE}[Flaky Helper:try it ${HANDOFF}:missing]`,
        personas: [helper],
      },
    ]);
    const [a] = run.stepIds as [string];
    await openRunAndStart(page, backend, run);

    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "failed", { timeout: CONVERGE_TIMEOUT });
    // The node carries the failure; its delegate edge just stops marching.
    await expect(satelliteEdges(page, "idle")).toHaveCount(1);
    // The step is resumed with the failure and finishes on its own.
    await expectRunStatus(page, "Done");
    await expect(satellite(page, helper)).toHaveAttribute("data-visual", "failed");

    const details = await openDetails(page, helper);
    await expect(details.getByTestId("subagent-details-instance")).toHaveAttribute("data-status", "failed");
    await expect(details.getByTestId("subagent-details-error")).toHaveText("ended without a handoff");
    await expect(details.getByTestId("subagent-details-status")).toHaveText(
      "Failed — 1 of 1 helper failed in this execution.",
    );
    await closeDetails(page);

    const { log } = await openStepPanel(page, a);
    await expect(log).toContainText("Flaky Helper: failed", { timeout: CONVERGE_TIMEOUT });
    await expect(log).toContainText("ended without a handoff");
  });

  test("a helper's question marks its satellite, and the card's Answer lands on the helper's panel", async ({
    page,
    freshBackend: backend,
  }) => {
    await rest(backend, "PATCH", "/harnesses/fx", { enabled: true });
    const runner = await createProfile(backend, "Runner");
    // fx's default mode allows everything; `auto` is the one that asks.
    const helper = await createProfile(backend, "Careful Helper", {
      harness: "fx",
      model: "deepseek/deepseek-v4-flash",
      mode: "auto",
    });
    const run = await createRun(backend, [
      {
        name: "A",
        profileId: runner,
        instructions: `${DELEGATE}[Careful Helper:write the file ${FX_PERMISSION}]`,
        personas: [helper],
      },
    ]);
    await openRunAndStart(page, backend, run);

    const node = satellite(page, helper);
    await expect(node).toHaveAttribute("data-attention", "answer", { timeout: CONVERGE_TIMEOUT });
    await expect(node.getByTestId("pipeline-subagent-attention")).toBeVisible();
    await expect(node).toHaveAttribute("data-visual", "working");

    const details = await openDetails(page, helper);
    await expect(details.getByTestId("subagent-details-instance")).toContainText("waiting for your answer");
    await closeDetails(page);

    await page.getByTestId("pipeline-run-back").click();
    await boardCard(page, run.title).getByRole("button", { name: "Answer", exact: true }).click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    const strip = page.getByTestId("run-panel-pipeline-strip");
    await expect(strip.getByTestId("run-panel-pipeline-strip-text")).toHaveText(
      "Helper for step A · persona Careful Helper",
      { timeout: CONVERGE_TIMEOUT },
    );
    await page.getByRole("button", { name: "Dismiss (reject)" }).click();
    await expect(node).not.toHaveAttribute("data-attention", /.+/, { timeout: CONVERGE_TIMEOUT });
    // The answered helper ends (without a handoff) and the step moves on.
    await expectRunStatus(page, "Done");
    await expect(node).toHaveAttribute("data-visual", "failed");
  });
});
