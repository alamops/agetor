import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, injectSseFrame, installSseInjector } from "./helpers";
import { showDoneTasks, openNewTask, tasksWith } from "./launch-helpers";

/**
 * E2e coverage for actually RUNNING a pipeline (docs/plans/pipelines.md
 * §5 row E2): New Task's Pipeline picker, the board's pipeline badge,
 * the full-page run view (node/edge visual states, history, blocked +
 * manual advance, Stop + Retry, fan-out/join, per-step delegation guidance in
 * the composed step prompt and what the persona satellites follow;
 * `e2e/pipelines-delegation.spec.ts` owns the delegation flows themselves),
 * clicking a step node to open
 * its RunPanel with the pipeline strip, Settings' pipelines link, and the
 * step-attention highlight + "attention" landings
 * (docs/plans/pipeline-blocked-step-highlight.md, the "step attention"
 * describes at the end of the file).
 *
 * `e2e/pipelines-editor.spec.ts` owns building/saving/deleting pipelines in
 * the canvas editor — every pipeline here is created directly over the REST
 * API so this file can focus purely on run behavior.
 *
 * The fake claude driver (`AGETOR_CLAUDE_DRIVER=fake`, wired by
 * `e2e/fixtures.ts` on every worker backend) drives each step task via
 * `FAKE_CLAUDE_HANDOFF_PROMPT_MARKER` (`src/bun/agents.ts`): the marker's
 * optional `:<token>` suffix picks the scripted outcome, and the LAST
 * occurrence in a step's fully-composed prompt (goal text, then that step's
 * own instructions) wins — so a plain marker in the task's goal prompt
 * gives every step the same default outcome, and a step whose own
 * `instructions` field repeats the marker with a different suffix overrides
 * it for that one step. See `src/shared/pipeline.ts`'s `composeStepPrompt`
 * for the exact section ordering that makes "last occurrence wins" work.
 *
 * Every run-behavior scenario uses `freshBackend` with a widened
 * `AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS` (default in the fake driver is
 * ~30ms — too fast for `expect.poll`/UI screenshots to reliably observe an
 * "active" node, and far too fast to reliably click Stop mid-turn) rather
 * than the worker-shared `backend` other spec files use — a nice side
 * effect is that each test's pipeline/profile/task data is torn down for
 * free with the backend, so there's no manual REST cleanup to do for those
 * scenarios (only the lightweight New-Task-picker scenario, which never
 * starts a run, uses the shared `backend` and cleans up after itself).
 */

const FAKE_CLAUDE_HANDOFF_PROMPT_MARKER = "__agetor_fake_claude_handoff__";
// Mirrors `FAKE_CLAUDE_SENT_FILES_PROMPT_MARKER` in `src/bun/agents.ts`: a
// fake claude turn that delivers two files via `SendUserFile`.
const FAKE_CLAUDE_SENT_FILES_PROMPT_MARKER = "__agetor_fake_claude_sent_files__";
// Mirrors `FAKE_CLAUDE_SUBAGENT_PROMPT_MARKER` in `src/bun/agents.ts` (literal
// copy — see that constant's doc comment): inside a fake handoff turn, spawn
// one harness subagent row for `:<ms>` described as `[<text>]`, then hand off.
const FAKE_CLAUDE_SUBAGENT_PROMPT_MARKER = "__agetor_fake_claude_subagent__";
// Long enough that the run view's 2s poll reliably delivers the step row with
// its harness subagent still running, even under load.
const SUBAGENT_RUN_MS = 8000;
// Mirrors `FAKE_CLAUDE_DELEGATE_PROMPT_MARKER`: the turn carrying
// `[<persona>:<task>]` ends with a `<delegate>` block, the results turn hands off.
const FAKE_CLAUDE_DELEGATE_PROMPT_MARKER = "__agetor_fake_claude_delegate__";
// Wide enough that a step's "active" visual is observable at all — the fake
// driver's default (~30ms) resolves before the run view could even poll it.
// Tests that assert on "active" additionally open the run view BEFORE
// starting the task (see the linear scenario), since even 3s is not enough
// headroom for a full page load under parallel-run load.
const RESOLVE_DELAY_MS = "3000";
const CONVERGE_TIMEOUT = 20_000;
// A "handoff-missing"/"handoff-invalid" classification now costs TWO
// fake-driver turns before the run actually blocks (65f8a75): the original
// turn, then the runner's one automatic reminder round-trip (a fresh
// `sendInput` turn on the same step task, which itself pays the same
// RESOLVE_DELAY_MS). Scenarios that exercise that reminder path need extra
// headroom over the single-turn CONVERGE_TIMEOUT above.
const REMINDER_TIMEOUT = 35_000;

function auth(backend: E2EBackend): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" };
}

interface StepInput {
  id: string;
  name: string;
  instructions?: string;
  agentProfileId: string;
  transition?: "choose" | "all";
  join?: "any" | "all";
  subagents?: { profileIds: string[]; cap: number | null };
}

function makeStep(input: StepInput) {
  return {
    id: input.id,
    name: input.name,
    instructions: input.instructions ?? "",
    agentProfileId: input.agentProfileId,
    position: { x: 0, y: 0 },
    subagents: input.subagents ?? { profileIds: [], cap: null },
    transition: input.transition ?? "choose",
    join: input.join ?? "any",
  };
}

async function createProfileRest(
  backend: E2EBackend,
  name: string,
  opts: { instructions?: string; skills?: string[] } = {},
): Promise<string> {
  const res = await fetch(`${backend.apiBase}/agent-profiles`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({
      name,
      harness: "claude-code",
      model: "opus-5",
      instructions: opts.instructions ?? "",
      skills: opts.skills ?? [],
    }),
  });
  if (!res.ok) throw new Error(`POST /agent-profiles -> ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

async function createPipelineRest(
  backend: E2EBackend,
  name: string,
  steps: ReturnType<typeof makeStep>[],
  edges: { from: string; to: string }[],
  maxSteps = 25,
): Promise<string> {
  // Space steps out left-to-right — `makeStep` defaults every step's
  // position to the origin, and without this every node in a
  // REST-constructed graph would stack exactly on top of the others,
  // making the run view's canvas nodes unclickable (whichever one happens
  // to render on top intercepts every click).
  const positionedSteps = steps.map((s, i) => ({ ...s, position: { x: i * 300, y: 0 } }));
  const res = await fetch(`${backend.apiBase}/pipelines`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({
      name,
      description: "",
      graph: {
        steps: positionedSteps,
        edges: edges.map((e) => ({ id: randomUUID(), from: e.from, to: e.to, label: "" })),
        startStepId: steps[0]?.id ?? null,
      },
      maxSteps,
    }),
  });
  if (!res.ok) throw new Error(`POST /pipelines -> ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

interface TaskRow {
  id: string;
  title: string;
  column: string;
  pendingInteractionCount?: number;
  pipelineId: string | null;
  pipelineParentId?: string | null;
  pipelineRun: {
    status: string;
    startedAt: number | null;
    active: { stepId: string; taskId: string }[];
    blocked: { taskId: string | null; stepId: string | null; kind: string; message: string }[];
    history: { stepId: string; taskId: string; outcome: string | null; startedAt: number }[];
  } | null;
}

async function createPipelineTaskRest(
  backend: E2EBackend,
  title: string,
  pipelineId: string,
  prompt: string,
): Promise<TaskRow> {
  const res = await fetch(`${backend.apiBase}/tasks`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({ title, prompt, isolation: "none", workdir: tmpdir(), pipelineId }),
  });
  if (!res.ok) throw new Error(`POST /tasks -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as TaskRow;
}

async function startTaskRest(backend: E2EBackend, id: string): Promise<void> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}/start`, { method: "POST", headers: auth(backend) });
  if (!res.ok) throw new Error(`POST /tasks/${id}/start -> ${res.status}: ${await res.text()}`);
}

async function getTask(backend: E2EBackend, id: string): Promise<TaskRow> {
  const res = await fetch(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  if (!res.ok) throw new Error(`GET /tasks/${id} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as TaskRow;
}

async function waitForColumn(backend: E2EBackend, id: string, expected: string): Promise<TaskRow> {
  let last: TaskRow | null = null;
  await expect(async () => {
    last = await getTask(backend, id);
    expect(last.column).toBe(expected);
  }).toPass({ timeout: CONVERGE_TIMEOUT });
  return last!;
}

async function waitForPipelineStatus(backend: E2EBackend, id: string, expected: string): Promise<TaskRow> {
  let last: TaskRow | null = null;
  await expect(async () => {
    last = await getTask(backend, id);
    expect(last.pipelineRun?.status).toBe(expected);
  }).toPass({ timeout: CONVERGE_TIMEOUT });
  return last!;
}

function boardCard(page: Page, title: string): Locator {
  return page.locator("[data-task-id]").filter({ has: page.getByText(title, { exact: true }) });
}

function stepNode(page: Page, stepId: string): Locator {
  return page.locator(`[data-testid="pipeline-step-node"][data-step-id="${stepId}"]`);
}

// `run.history` renders newest-first (`[...run.history].reverse()` in
// PipelineRunView), so a linear pipeline's history rows are NOT in step
// execution order — pick a step's own row by the "#<seq> <stepName>" text
// `HistoryRow` renders at the start of its button, rather than relying on
// list position. No `\b`/whitespace after the step name: the button's
// "#<seq> <stepName>" span and the outcome span right after it
// (`succeeded · 3s`) are separate DOM text nodes with no literal space
// between them, so `textContent` glues them together (e.g. "#1 Asucceeded
// · 6s") — a trailing `\b` would never match. The step names used in this
// file are single, non-prefixing letters (A/B/C/D), so a bare prefix match
// is unambiguous.
function historyRowFor(page: Page, stepName: string): Locator {
  return page
    .locator('[data-testid="pipeline-run-history-row"]')
    .filter({ hasText: new RegExp(`^#\\d+ ${stepName}`) });
}

async function openPipelineRunFromBoard(page: Page, backend: E2EBackend, title: string): Promise<void> {
  await gotoApp(page, backend.bootBase);
  await boardCard(page, title).click();
  await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
}

// ---------------------------------------------------------------------------
// Scenario 1: New Task form's Pipeline picker (no run started) — shared
// worker backend, since it never starts a task.
// ---------------------------------------------------------------------------

test.describe("pipelines run: New Task form picker", () => {
  const createdPipelineIds: string[] = [];

  test.afterAll(async ({ backend }) => {
    for (const id of createdPipelineIds.splice(0)) {
      await fetch(`${backend.apiBase}/pipelines/${id}`, { method: "DELETE", headers: auth(backend) }).catch(
        () => {},
      );
    }
  });

  test("picking a pipeline shows its summary and hides the manual Agent block; clearing restores it", async ({
    page,
    backend,
  }) => {
    const pipelineName = `Picker Pipeline ${randomUUID()}`;
    const step = { ...makeStep({ id: randomUUID(), name: "Only step", agentProfileId: "unused" }), agentProfileId: null };
    const id = await createPipelineRest(backend, pipelineName, [step as never], []);
    createdPipelineIds.push(id);

    await gotoApp(page, backend.bootBase);
    await openNewTask(page);
    const form = page.getByTestId("new-task-panel");
    const picker = form.getByTestId("launch-pipeline-picker").getByTestId("pipeline-picker");
    await expect(form.getByTestId("agent-profile-picker")).toBeVisible();

    await picker.getByTestId("pipeline-picker-trigger").click();
    const popover = page.getByTestId("pipeline-picker-popover");
    await expect(popover).toBeVisible();
    await popover.locator(`[data-testid="pipeline-picker-row"][data-pipeline-id="${id}"]`).click();
    await expect(popover).toBeHidden();

    const summary = form.getByTestId("launch-pipeline-summary");
    await expect(summary).toBeVisible();
    await expect(summary).toContainText(pipelineName);
    await expect(summary).toContainText("1 step");
    await expect(form.getByTestId("agent-profile-picker")).toHaveCount(0);

    await summary.getByTestId("launch-pipeline-change").click();
    await expect(form.getByTestId("launch-pipeline-summary")).toHaveCount(0);
    await expect(form.getByTestId("agent-profile-picker")).toBeVisible();
    await expect(picker.getByTestId("pipeline-picker-trigger")).toContainText("No pipeline");
  });
});

// ---------------------------------------------------------------------------
// Scenarios 2-6: actually running a pipeline — each gets its own fresh
// backend with a widened fake-driver resolve delay (see file header).
// ---------------------------------------------------------------------------

test.describe("pipelines run: executing a run", () => {
  test.use({ backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS } });

  // Fixed regression (was `test.fixme`): `PipelineRunView` used to throw a
  // React "Maximum update depth exceeded" error — reproducible on every run
  // of this test, and of the "blocked on a missing handoff" and
  // "fan-out/join" tests below — as soon as the run view had to re-render a
  // graph with at least one EDGE and a step transition/advance actually
  // happened (React Flow's `<StoreUpdater>` fed a perpetually-new `edges`
  // reference because `latestTransition(run)` was computed inline in the
  // render body). Root-caused and fixed in `PipelineRunView.tsx` — see its
  // class doc comment for the full three-part fix (content-stable
  // `transition`, signature-keyed merge effects, identity-stable mergers).
  test("linear A->B->C run: board badge, node/edge visuals, history, ends in Review; opening a done step's RunPanel", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId });
    const B = makeStep({ id: randomUUID(), name: "B", agentProfileId: profileId });
    const C = makeStep({ id: randomUUID(), name: "C", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(
      backend,
      "Linear Pipeline",
      [A, B, C],
      [
        { from: A.id, to: B.id },
        { from: B.id, to: C.id },
      ],
    );
    const title = `Linear Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    // Open the run view FIRST (a pipeline card routes to the run view even
    // before its first run — the view falls back to the live graph until a
    // snapshot exists), THEN start: otherwise the page load can outlast the
    // fake driver's RESOLVE_DELAY_MS under parallel-run load and the first
    // step is already "done" by the time this test looks for "active".
    await openPipelineRunFromBoard(page, backend, title);

    // The top bar leads with the task's title, then the pipeline's name, on one line.
    const header = page.getByTestId("pipeline-run-header");
    await expect(header.getByTestId("pipeline-run-task-title")).toHaveText(title);
    await expect(header.getByTestId("pipeline-run-pipeline-name")).toHaveText("Linear Pipeline");
    const [titleBox, nameBox] = await Promise.all([
      header.getByTestId("pipeline-run-task-title").boundingBox(),
      header.getByTestId("pipeline-run-pipeline-name").boundingBox(),
    ]);
    expect(titleBox!.x + titleBox!.width).toBeLessThanOrEqual(nameBox!.x);
    expect(Math.abs(titleBox!.y + titleBox!.height / 2 - (nameBox!.y + nameBox!.height / 2))).toBeLessThan(4);
    await expect(header.getByRole("button", { name: "Back to tasks" })).toBeVisible();
    await startTaskRest(backend, task.id);
    await expect(header.getByTestId("pipeline-run-progress-bar")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // Node visuals cycle: A active, then B active (A done), then C active
    // (B done), then all done.
    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });
    await expect(stepNode(page, B.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });
    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "done");
    await expect(stepNode(page, C.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });
    await expect(stepNode(page, B.id)).toHaveAttribute("data-visual", "done");
    await expect(stepNode(page, C.id)).toHaveAttribute("data-visual", "done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done");

    // A narrow window shrinks the title, pipeline name and progress text; none of
    // them runs under the actions (Move to Done, Restart).
    const fullViewport = page.viewportSize()!;
    await page.setViewportSize({ width: 900, height: fullViewport.height });
    await expect(header.getByTestId("pipeline-run-restart")).toBeVisible();
    const actionsBox = (await header.getByTestId("pipeline-run-actions").boundingBox())!;
    for (const id of ["pipeline-run-status", "pipeline-run-progress", "pipeline-run-pipeline-name", "pipeline-run-task-title"]) {
      const box = (await header.getByTestId(id).boundingBox())!;
      expect({ id, right: Math.min(box.x + box.width, actionsBox.x) }).toEqual({ id, right: box.x + box.width });
    }
    await page.setViewportSize(fullViewport);

    // The handoff token rides the LATEST transition's edge — after the run
    // settles that's B->C (C's own record is terminal), so exactly one
    // token is painted, on that edge, and both edges read traversed.
    const tokens = page.locator('[data-testid="pipeline-step-edge-token"]');
    await expect(tokens).toHaveCount(1);
    await expect(page.locator('[data-testid="pipeline-step-edge"][data-visual="traversed"]')).toHaveCount(2);

    const historyRows = page.locator('[data-testid="pipeline-run-history-row"]');
    await expect(historyRows).toHaveCount(3);
    // 65f8a75 added a response-kind chip under each row's toggle button
    // (`responseKind` is now stamped on every settled record, not just a
    // reminded one), which grew the row's height enough that a plain
    // click on the row's own center can miss the button — click the
    // button itself instead of relying on that coincidence.
    await historyRows.first().getByRole("button").first().click();
    await expect(historyRows.first().getByTestId("pipeline-run-history-handoff")).toBeVisible();
    await expect(historyRows.first().getByTestId("pipeline-run-history-handoff")).toContainText("fake summary for");

    await waitForColumn(backend, task.id, "review");

    // Board badge — checked once the run has settled, on a fresh load of
    // the board (a badge doesn't depend on run status, so checking it here
    // rather than mid-run avoids racing the fake driver's resolve delay).
    await page.getByTestId("pipeline-run-back").click();
    await expect(boardCard(page, title).getByTestId("task-card-pipeline")).toBeVisible();
    await boardCard(page, title).click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();

    // Click a done node -> RunPanel with the pipeline strip.
    await stepNode(page, A.id).click();
    const panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toBeVisible();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toContainText("Linear Pipeline");
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toContainText("A");
    // "Open pipeline" closes the RunPanel before navigating (m22b: the
    // run view would otherwise open behind the non-portaled `<aside>`,
    // reading as if the click did nothing) — so there's no panel left to
    // close afterward; go straight back to the board.
    await panel.getByTestId("run-panel-open-pipeline").click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();

    // Back to board -> card is visible (in Review).
    await page.getByTestId("pipeline-run-back").click();
    await expect(boardCard(page, title)).toBeVisible();
  });

  // A step's preset agents are its delegation list: the composed prompt carries
  // a `## Delegation` section naming each persona (name / harness / model /
  // effort / instructions / skills), the cap and how to ask (claude-code: the
  // `delegate` tool), and none at all when the step has no preset agents. The
  // composed prompt is what `startTask`'s prompt echo renders as the step
  // task's first user bubble, so opening a step's RunPanel from the run view is
  // the one surface that proves what the agent was actually told. The persona
  // satellites follow the helper tasks the step launched.
  test("step delegation: the step task's prompt names its personas, cap and channel, none for a step without delegates; satellites follow the helper tasks", async ({
    page,
    freshBackend,
  }) => {
    // Several 20s converge waits plus a delegation round. Under a full-suite
    // worker the default 30s expires while the step strip is still loading.
    test.setTimeout(90_000);
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const helperOneId = await createProfileRest(backend, "Helper One", {
      instructions: "Review every test file twice before reporting.",
      skills: ["code-review"],
    });
    const helperTwoId = await createProfileRest(backend, "Helper Two");
    const A = makeStep({
      id: randomUUID(),
      name: "A",
      agentProfileId: profileId,
      // A's own instructions make the fake driver ask for one Helper One
      // helper, whose task scripts a clean handoff.
      instructions: `${FAKE_CLAUDE_DELEGATE_PROMPT_MARKER}[Helper One:review the tests ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done]`,
      subagents: { profileIds: [helperOneId, helperTwoId], cap: 2 },
    });
    const B = makeStep({ id: randomUUID(), name: "B", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Delegation Pipeline", [A, B], [{ from: A.id, to: B.id }]);
    const title = `Delegation Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    // Open the run view FIRST (see the linear scenario for why), then start.
    await openPipelineRunFromBoard(page, backend, title);
    // Satellites render from the pipeline's graph before the first run:
    // A's two personas + none for B, all idle, each linked to its step.
    const helperOneNode = page.locator(`[data-testid="pipeline-subagent-node"][data-profile-id="${helperOneId}"]`);
    const helperTwoNode = page.locator(`[data-testid="pipeline-subagent-node"][data-profile-id="${helperTwoId}"]`);
    await expect(helperOneNode).toHaveAttribute("data-step-id", A.id);
    await expect(helperOneNode).toHaveAttribute("data-visual", "idle");
    await expect(helperTwoNode).toHaveAttribute("data-visual", "idle");
    await expect(page.locator(`[data-testid="pipeline-subagent-node"][data-step-id="${B.id}"]`)).toHaveCount(0);
    await expect(page.locator('[data-testid="pipeline-subagent-edge"]')).toHaveCount(2);
    await startTaskRest(backend, task.id);

    // While A's helper task runs, Helper One's satellite (and only that one)
    // animates as working — its edge marches too — then reads done once the
    // helper handed off, and stays done after the whole run ends.
    await expect(helperOneNode).toHaveAttribute("data-visual", "working", { timeout: CONVERGE_TIMEOUT });
    await expect(helperTwoNode).toHaveAttribute("data-visual", "idle");
    await expect(
      page.locator(`[data-testid="pipeline-subagent-edge"][data-visual="working"]`),
    ).toHaveCount(1);
    await expect(helperOneNode).toHaveAttribute("data-visual", "done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await waitForColumn(backend, task.id, "review");
    await expect(helperOneNode).toHaveAttribute("data-visual", "done");
    await expect(helperTwoNode).toHaveAttribute("data-visual", "idle");

    // Clicking a satellite opens that persona's details: its profile, the
    // step that delegates to it, and every helper launched for it — here one,
    // finished, openable as its own task.
    await helperOneNode.click({ force: true });
    const details = page.getByTestId("subagent-details-dialog");
    await expect(details).toBeVisible();
    await expect(details.getByTestId("subagent-details-name")).toHaveText("Helper One");
    await expect(details.getByTestId("subagent-details-instructions")).toContainText("Review every test file twice");
    await expect(details).toContainText("at most 2 subagents");
    const instance = details.locator('[data-testid="subagent-details-instance"]');
    await expect(instance).toHaveCount(1);
    await expect(instance).toHaveAttribute("data-status", "succeeded");
    await expect(instance).toContainText("review the tests");
    await details.getByTestId("subagent-details-open-transcript").click();
    await expect(details).toBeHidden();
    const helperPanel = page.locator("aside").last();
    await expect(helperPanel.getByTestId("run-panel-pipeline-strip")).toContainText(
      "Helper for step A · persona Helper One",
      { timeout: CONVERGE_TIMEOUT },
    );
    await helperPanel.getByTestId("run-panel-open-pipeline").click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();

    // Helper Two never ran: its details say so and list no helpers.
    await helperTwoNode.click({ force: true });
    await expect(details).toBeVisible();
    await expect(details.getByTestId("subagent-details-name")).toHaveText("Helper Two");
    await expect(details.getByTestId("subagent-details-none")).toBeVisible();
    await details.getByTestId("subagent-details-close").click();
    await expect(details).toBeHidden();

    // B has no preset agents -> no Delegation section at all (no ban on
    // subagents either), and none of A's helper names leak into B's prompt.
    await stepNode(page, B.id).click();
    let panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toContainText("step B", {
      timeout: CONVERGE_TIMEOUT,
    });
    let log = panel.getByTestId("transcript-log");
    await expect(log).toContainText("Handoff (required)", { timeout: CONVERGE_TIMEOUT });
    // (The handoff warning names the Delegation section in passing, so
    // check for the section's content rather than the word.)
    await expect(log).not.toContainText("You may delegate");
    await expect(log).not.toContainText("Helper One");
    await panel.getByTestId("run-panel-open-pipeline").click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();

    // A: the cap line, one row per persona with Helper One's instructions and
    // skill rendered, and the tool channel claude-code was given.
    await stepNode(page, A.id).click();
    panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toContainText("step A", {
      timeout: CONVERGE_TIMEOUT,
    });
    log = panel.getByTestId("transcript-log");
    const limit = "Limit: 2 helper(s) for this step, in total.";
    await expect(log).toContainText("You may delegate parts of this step to helpers.", { timeout: CONVERGE_TIMEOUT });
    await expect(log).toContainText(limit);
    await expect(log).toContainText("Helper One");
    await expect(log).toContainText("Helper Two");
    await expect(log).toContainText("Review every test file twice before reporting.");
    await expect(log).toContainText("/code-review");
    await expect(log).toContainText(/call the\s+delegate\s+tool of the MCP server named\s+pipeline/);
    await expect(log).toContainText("Do not write the handoff block while you are waiting for helpers");

    // Leave the guidance on screen for the end-of-test screenshot: expand
    // the (long) prompt bubble if it's folded, then scroll the section into
    // view.
    const showMore = log.getByRole("button", { name: "Show more", exact: true });
    if ((await showMore.count()) > 0) await showMore.first().click();
    await log.getByText(limit).first().scrollIntoViewIfNeeded();
  });

  // Fixed regression (was `test.fixme`) — same "Maximum update depth
  // exceeded" / React Flow `StoreUpdater` crash documented on the "linear
  // A->B->C run" test above, which used to strike right after the manual
  // Advance here (a real edge/step transition).
  //
  // 65f8a75: a "handoff-missing" response no longer blocks the run
  // immediately — the runner first sends ONE automatic reminder (an
  // ordinary follow-up `sendInput` turn on A's own step task) and only
  // blocks if A's NEXT reply still lacks a valid `<handoff>`. A's own
  // `:missing` marker (from the goal text, unqualified by any
  // `-then-<token>` suffix) behaves identically on every turn, so the
  // reminder doesn't fix anything here — it just costs one extra
  // RESOLVE_DELAY_MS round trip before the run actually blocks.
  test("blocked on a missing handoff: sends one reminder, then blocks with 'handoff-missing'; manual advance to the next step finishes the run", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId });
    // B overrides the goal's ":missing" marker with its own ":done" so a
    // manual advance to it actually finishes the run cleanly.
    const B = makeStep({
      id: randomUUID(),
      name: "B",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    });
    const pipelineId = await createPipelineRest(backend, "Missing Handoff Pipeline", [A, B], [{ from: A.id, to: B.id }]);
    const title = `Missing Handoff ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:missing`,
    );
    await startTaskRest(backend, task.id);

    await openPipelineRunFromBoard(page, backend, title);

    // The reminder round-trip: A's first reply lacks a `<handoff>`, so the
    // runner sends the one automatic reminder and the execution stays
    // active (no block yet) — the reminder chip lands on A's own history
    // row well before the run ever reaches "Blocked".
    await expect(page.getByTestId("pipeline-run-reminder")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(
      page.locator('[data-testid="pipeline-run-response-kind"][data-kind="handoff-missing"]'),
    ).toBeVisible();

    // A's second reply is still marker-less (`:missing` has no `-then-`
    // suffix, so it behaves the same on every turn) — the run now blocks,
    // and the message is prefixed to say a reminder already went out.
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Blocked", { timeout: REMINDER_TIMEOUT });
    const blocked = page.getByTestId("pipeline-run-blocked");
    await expect(blocked).toBeVisible();
    await expect(blocked).toContainText("handoff-missing");
    await expect(blocked).toContainText("after one reminder");

    // Step A's own board column is "review" (the generic exit-0 settle
    // path) even though the pipeline itself never advanced past it — but
    // `PipelineRunView`'s `reviewActive` deliberately excludes any active
    // execution that ALSO has a `run.blocked` entry for the same taskId (a
    // fixed dedup finding: it used to render a second "Awaiting review"
    // Advance form for the same execution already shown in the blocked
    // section above). So the "Awaiting review" section does NOT appear
    // here — only the one Advance form, inside the blocked entry itself.
    await expect(page.getByTestId("pipeline-run-review")).toHaveCount(0);

    const advance = blocked.getByTestId("pipeline-run-advance");
    await advance.getByRole("button", { name: "Pick next step(s)…" }).click();
    await advance.getByRole("button", { name: "B", exact: true }).click();
    // Close the popover before hitting Advance.
    await page.keyboard.press("Escape");
    await advance.getByRole("button", { name: "Advance", exact: true }).click();

    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(2);
    await waitForColumn(backend, task.id, "review");
  });

  // 65f8a75: same one-reminder-then-block flow as the "missing handoff"
  // scenario above — A's plain `:invalid` marker (no `-then-` suffix)
  // behaves identically across both turns, so this still ends up blocked,
  // just after one extra RESOLVE_DELAY_MS round trip for the reminder.
  test("blocked on an invalid handoff shows 'handoff-invalid' after the one reminder", async ({ page, freshBackend }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId });
    const B = makeStep({ id: randomUUID(), name: "B", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Invalid Handoff Pipeline", [A, B], [{ from: A.id, to: B.id }]);
    const title = `Invalid Handoff ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:invalid`,
    );
    await startTaskRest(backend, task.id);

    await openPipelineRunFromBoard(page, backend, title);
    await expect(page.getByTestId("pipeline-run-reminder")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Blocked", { timeout: REMINDER_TIMEOUT });
    const blocked = page.getByTestId("pipeline-run-blocked");
    await expect(blocked).toContainText("handoff-invalid");
    await expect(blocked).toContainText("after one reminder");
  });

  // 65f8a75: `:missing-then-done` behaves like `:missing` (no `<handoff>`
  // block) on a step task's FIRST fake-driver turn, and like `:done` (a
  // valid terminal handoff) on every turn after — i.e. exactly what the
  // runner's one automatic reminder is supposed to fix. A only carries the
  // marker via its own `instructions` (not the shared goal text), so B
  // never sees it and needs its own `:done` override to finish cleanly.
  test("missing-then-done: A gets one automatic reminder, then hands off cleanly with no blocked banner", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({
      id: randomUUID(),
      name: "A",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:missing-then-done`,
    });
    const B = makeStep({
      id: randomUUID(),
      name: "B",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    });
    const pipelineId = await createPipelineRest(
      backend,
      "Missing Then Done Pipeline",
      [A, B],
      [{ from: A.id, to: B.id }],
    );
    const title = `Missing Then Done ${randomUUID()}`;
    const task = await createPipelineTaskRest(backend, title, pipelineId, "Do the thing.");
    // Open the run view FIRST (a pipeline card routes to the run view even
    // before its first run — the view falls back to the live graph until a
    // snapshot exists), THEN start: otherwise the page load can outlast the
    // fake driver's RESOLVE_DELAY_MS under parallel-run load and the first
    // step is already "done" by the time this test looks for "active".
    await openPipelineRunFromBoard(page, backend, title);
    await startTaskRest(backend, task.id);

    // A goes active, misses the handoff on its first reply, and gets
    // reminded while still active — the glyph only renders on an ACTIVE
    // node, so poll for it rather than a one-shot check.
    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });
    await expect(stepNode(page, A.id).getByTestId("pipeline-step-reminded")).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });

    // The reminder fixes it: A's second reply carries a valid handoff, the
    // run advances to B, and B finishes the whole thing — no blocked
    // banner anywhere along the way.
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: REMINDER_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-blocked")).toHaveCount(0);
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(2);

    const rowA = historyRowFor(page, "A");
    await expect(rowA).toHaveCount(1);
    await expect(rowA.getByTestId("pipeline-run-reminder")).toBeVisible();
    await expect(rowA.locator('[data-testid="pipeline-run-response-kind"][data-kind="handoff"]')).toBeVisible();

    // Opening A's step RunPanel shows the reminder itself as an ordinary
    // user bubble — the runner delivers it through `sendInput`, exactly
    // like a human-typed follow-up.
    await stepNode(page, A.id).click();
    const panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toBeVisible();
    // The marker line itself is hidden from the rendered bubble (display-only);
    // the bubble carries an "Automatic handoff reminder" badge instead, and
    // the body still shows the contract the reminder repeats.
    await expect(panel.getByTestId("handoff-reminder-badge").first()).toBeVisible();
    const reminderBubble = panel
      .locator("div.rounded-2xl.rounded-br-md")
      .filter({ hasText: "Reply with ONLY the handoff block" });
    await expect(reminderBubble.first()).toBeVisible();

    await waitForColumn(backend, task.id, "review");
  });

  // A background-task continuation replaces the step's current run before
  // the first reply — which has no `<handoff>` — is classified. The
  // continuation writes the handoff. The run must finish with no reminder
  // chip and no blocked banner. `:continue-then-done` opens that second
  // run through the same factory a stray JSONL line uses.
  test("continuation writes the handoff: no reminder, then the next step finishes the run", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({
      id: randomUUID(),
      name: "A",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:continue-then-done`,
    });
    const B = makeStep({
      id: randomUUID(),
      name: "B",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    });
    const pipelineId = await createPipelineRest(
      backend,
      "Continuation Handoff Pipeline",
      [A, B],
      [{ from: A.id, to: B.id }],
    );
    const title = `Continuation Handoff ${randomUUID()}`;
    const task = await createPipelineTaskRest(backend, title, pipelineId, "Do the thing.");
    await openPipelineRunFromBoard(page, backend, title);
    await startTaskRest(backend, task.id);

    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });

    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-blocked")).toHaveCount(0);
    await expect(page.getByTestId("pipeline-run-reminder")).toHaveCount(0);
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(2);

    const rowA = historyRowFor(page, "A");
    await expect(rowA).toHaveCount(1);
    await expect(rowA.locator('[data-testid="pipeline-run-response-kind"][data-kind="handoff"]')).toBeVisible();
    await expect(rowA.getByTestId("pipeline-run-reminder")).toHaveCount(0);

    await stepNode(page, A.id).click();
    const panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toBeVisible();
    await expect(panel.getByTestId("handoff-reminder-badge")).toHaveCount(0);
    // The chat holds what the agent said, and no line about how the turns of the two runs went on or ended.
    const transcript = panel.getByTestId("transcript-log");
    await expect(transcript.getByText(/^started — /)).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
    await expect(transcript.getByText(/auto-continued|turn complete/)).toHaveCount(0);

    await waitForColumn(backend, task.id, "review");
  });

  // The incident shape (docs/plans/handoff-identification-fix.md §3.6):
  // A's first reply has no `<handoff>`; a background-task continuation (B)
  // writes the real handoff but is displaced as the step's current run by a
  // later continuation (C) that ends without one. B settles first, C last.
  // The runner must wait while any run of the step is live, then take the
  // handoff from B when C settles — no reminder, no block — and record
  // where it came from: the history row's handoff-source chip names B, and
  // B's own transcript carries the "newer run had none" status line.
  test("overlapping continuations: the handoff on a displaced run advances the step, with a source chip and no reminder", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({
      id: randomUUID(),
      name: "A",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:continue-overlap`,
    });
    const B = makeStep({
      id: randomUUID(),
      name: "B",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    });
    const pipelineId = await createPipelineRest(
      backend,
      "Overlapping Continuations Pipeline",
      [A, B],
      [{ from: A.id, to: B.id }],
    );
    const title = `Overlapping Continuations ${randomUUID()}`;
    const task = await createPipelineTaskRest(backend, title, pipelineId, "Do the thing.");
    await openPipelineRunFromBoard(page, backend, title);
    await startTaskRest(backend, task.id);

    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });

    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-blocked")).toHaveCount(0);
    await expect(page.getByTestId("pipeline-run-reminder")).toHaveCount(0);
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(2);

    // The supplier is the step task's earliest-started continuation run (B).
    const parent = await getTask(backend, task.id);
    const stepTaskId = parent.pipelineRun?.history.find((h) => h.stepId === A.id)?.taskId;
    expect(stepTaskId).toBeTruthy();
    const runsRes = await fetch(`${backend.apiBase}/tasks/${stepTaskId}/runs`, { headers: auth(backend) });
    expect(runsRes.ok).toBe(true);
    const stepRuns = (await runsRes.json()) as { id: string; origin?: string | null; startedAt: number }[];
    const continuations = stepRuns
      .filter((r) => r.origin === "continuation")
      .sort((a, b) => a.startedAt - b.startedAt);
    expect(continuations.length).toBe(2);
    const supplierRunId = continuations[0]!.id;

    const rowA = historyRowFor(page, "A");
    await expect(rowA).toHaveCount(1);
    await expect(rowA.locator('[data-testid="pipeline-run-response-kind"][data-kind="handoff"]')).toBeVisible();
    await expect(rowA.getByTestId("pipeline-run-reminder")).toHaveCount(0);
    const chip = rowA.getByTestId("pipeline-run-handoff-source");
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute("title", supplierRunId);
    await expect(chip).toHaveText(`Handoff from run ${supplierRunId.slice(0, 8)}`);

    await stepNode(page, A.id).click();
    const panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toBeVisible();
    await expect(panel.getByTestId("handoff-reminder-badge")).toHaveCount(0);
    await expect(panel.getByTestId("transcript-log")).toContainText(
      "handoff taken from this run — the step's newer run had none",
      { timeout: CONVERGE_TIMEOUT },
    );

    await waitForColumn(backend, task.id, "review");
  });

  // 65f8a75: `:invalid-then-done` is `:invalid`'s two-turn sibling — an
  // unparsable `<handoff>` JSON on the first turn, a valid one on the
  // second. Single-step pipeline (no B) so the final history record is
  // unambiguous: one row, carrying both the reminder and the eventual
  // "handoff" classification.
  test("invalid-then-done: one automatic reminder after an unparsable handoff, then hands off cleanly", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({
      id: randomUUID(),
      name: "A",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:invalid-then-done`,
    });
    const pipelineId = await createPipelineRest(backend, "Invalid Then Done Pipeline", [A], []);
    const title = `Invalid Then Done ${randomUUID()}`;
    const task = await createPipelineTaskRest(backend, title, pipelineId, "Do the thing.");
    await startTaskRest(backend, task.id);

    await openPipelineRunFromBoard(page, backend, title);
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: REMINDER_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-blocked")).toHaveCount(0);

    const rows = page.locator('[data-testid="pipeline-run-history-row"]');
    await expect(rows).toHaveCount(1);
    await expect(rows.locator('[data-testid="pipeline-run-response-kind"][data-kind="handoff"]')).toBeVisible();
    await expect(rows.getByTestId("pipeline-run-reminder")).toBeVisible();

    await waitForColumn(backend, task.id, "review");
  });

  // Fixed regression (was `test.fixme`) — same "Maximum update depth
  // exceeded" / React Flow `StoreUpdater` crash documented on the "linear
  // A->B->C run" test above. This pipeline has four edges and two real
  // transitions (the fan-out and the join), so it used to hit the crash too.
  test("fan-out/join: A fans out to B and C in parallel; both show active at once; D (join: all) runs once and finishes", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId, transition: "all" });
    const B = makeStep({ id: randomUUID(), name: "B", agentProfileId: profileId });
    const C = makeStep({ id: randomUUID(), name: "C", agentProfileId: profileId });
    const D = makeStep({ id: randomUUID(), name: "D", agentProfileId: profileId, join: "all" });
    const pipelineId = await createPipelineRest(
      backend,
      "Fan-out Join Pipeline",
      [A, B, C, D],
      [
        { from: A.id, to: B.id },
        { from: A.id, to: C.id },
        { from: B.id, to: D.id },
        { from: C.id, to: D.id },
      ],
    );
    const title = `Fan Out Join ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    // Open the run view FIRST (a pipeline card routes to the run view even
    // before its first run — the view falls back to the live graph until a
    // snapshot exists), THEN start: otherwise the page load can outlast the
    // fake driver's RESOLVE_DELAY_MS under parallel-run load and the first
    // step is already "done" by the time this test looks for "active".
    await openPipelineRunFromBoard(page, backend, title);
    await startTaskRest(backend, task.id);

    // A active, then fans out: both B and C active at the same time.
    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });
    await expect
      .poll(
        async () => page.locator('[data-testid="pipeline-step-node"][data-visual="active"]').count(),
        { timeout: CONVERGE_TIMEOUT },
      )
      .toBe(2);
    await expect(stepNode(page, B.id)).toHaveAttribute("data-visual", "active");
    await expect(stepNode(page, C.id)).toHaveAttribute("data-visual", "active");
    // One fan-out record launched BOTH branches, so a handoff token is
    // painted on each of A's outgoing edges — not just the first target.
    // Asserted in the same tick as the two-active observation above (the
    // tokens derive from the same fetched run), before either branch can
    // hand off to D and move the latest transition.
    await expect(page.locator('[data-testid="pipeline-step-edge-token"]')).toHaveCount(2);

    // D only runs once both arrive, then the whole run finishes.
    await expect(stepNode(page, D.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(4);

    const finalTask = await getTask(backend, task.id);
    expect(finalTask.pipelineRun?.history.filter((h) => h.stepId === D.id)).toHaveLength(1);
  });

  // A subagent the step's own harness spawns is not a helper: the satellites
  // follow helper tasks only, even when the subagent's description names a
  // persona, and it gets no node of its own.
  test("a harness's own subagent lights no satellite and adds none", async ({ page, freshBackend }) => {
    test.setTimeout(60_000);
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const helperOneId = await createProfileRest(backend, "Helper One");
    const A = makeStep({
      id: randomUUID(),
      name: "A",
      agentProfileId: profileId,
      instructions: `${FAKE_CLAUDE_SUBAGENT_PROMPT_MARKER}:${SUBAGENT_RUN_MS}[Helper One: review the tests]`,
      subagents: { profileIds: [helperOneId], cap: null },
    });
    const pipelineId = await createPipelineRest(backend, "Own Subagent Pipeline", [A], []);
    const title = `Own Subagent Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await openPipelineRunFromBoard(page, backend, title);
    const satellites = page.locator('[data-testid="pipeline-subagent-node"]');
    const helperOneNode = page.locator(`[data-testid="pipeline-subagent-node"][data-profile-id="${helperOneId}"]`);
    await expect(helperOneNode).toHaveAttribute("data-visual", "idle");

    // Positive control: the run view itself has been told the step runs a
    // subagent before "no satellite moved" is asserted.
    const viewSawSubagent = page.waitForResponse(
      async (res) => {
        if (new URL(res.url()).pathname !== `/tasks/${task.id}/pipeline` || !res.ok()) return false;
        const body = (await res.json()) as { steps: { runningSubagents?: number }[] };
        return body.steps.some((step) => (step.runningSubagents ?? 0) > 0);
      },
      { timeout: CONVERGE_TIMEOUT },
    );
    await startTaskRest(backend, task.id);
    await viewSawSubagent;
    // The view never overlaps its fetches, so its next request means that
    // response has been applied to what is on screen.
    await page.waitForRequest((req) => new URL(req.url()).pathname === `/tasks/${task.id}/pipeline`);
    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active");
    await expect(satellites).toHaveCount(1);
    await expect(helperOneNode).toHaveAttribute("data-visual", "idle");
    await expect(helperOneNode).toHaveAttribute("data-instance-count", "0");
    await expect(page.locator('[data-testid="pipeline-subagent-edge"][data-visual="working"]')).toHaveCount(0);

    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(satellites).toHaveCount(1);
    await expect(helperOneNode).toHaveAttribute("data-visual", "idle");
  });

  test("Stop cancels the run; Retry re-runs the same step task and it finishes", async ({ page, freshBackend }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Retry Pipeline", [A], []);
    const title = `Retry Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    // Open the run view FIRST (a pipeline card routes to the run view even
    // before its first run — the view falls back to the live graph until a
    // snapshot exists), THEN start: otherwise the page load can outlast the
    // fake driver's RESOLVE_DELAY_MS under parallel-run load and the first
    // step is already "done" by the time this test looks for "active".
    await openPipelineRunFromBoard(page, backend, title);
    await startTaskRest(backend, task.id);
    await expect(stepNode(page, A.id)).toHaveAttribute("data-visual", "active", { timeout: CONVERGE_TIMEOUT });

    await page.getByTestId("pipeline-run-stop").click();
    const stopDialog = page.getByRole("dialog").filter({ hasText: "Stop this run?" });
    await expect(stopDialog).toBeVisible();
    await stopDialog.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Cancelled", { timeout: CONVERGE_TIMEOUT });
    await waitForColumn(backend, task.id, "ready");

    const beforeRetry = await getTask(backend, task.id);
    expect(beforeRetry.pipelineRun?.active).toHaveLength(1);

    await page.getByTestId("pipeline-run-retry").click();
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Running", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });

    const finalTask = await getTask(backend, task.id);
    expect(finalTask.pipelineRun?.history).toHaveLength(1);
    expect(finalTask.column).toBe("review");
  });

  test("Restart runs a finished pipeline again from the top: confirm dialog, status cycles running->done, history restarts", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Restart Pipeline", [A], []);
    const title = `Restart Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await startTaskRest(backend, task.id);

    await openPipelineRunFromBoard(page, backend, title);
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(1);

    const beforeRestart = await getTask(backend, task.id);
    const firstRunStartedAt = beforeRestart.pipelineRun?.startedAt ?? null;
    const firstHistoryStartedAt = beforeRestart.pipelineRun?.history[0]?.startedAt ?? null;
    expect(firstRunStartedAt).not.toBeNull();
    expect(firstHistoryStartedAt).not.toBeNull();

    await page.getByTestId("pipeline-run-restart").click();
    const confirmDialog = page.getByRole("dialog").filter({ hasText: "Restart this pipeline?" });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole("button", { name: "Restart", exact: true }).click();
    await expect(confirmDialog).toBeHidden();

    // A genuine fresh run: status cycles back through "Running" (`launchStep`
    // pushes a new, still-`outcome: null` history record the moment the
    // restarted step launches, so the history list is never observably
    // empty — it's a FRESH single-entry list from the very first tick, not
    // the same list emptied out) and back to "Done" once the single step
    // re-completes, still with exactly one history row — not two, which
    // would mean the old run's history survived instead of being replaced.
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Running", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.locator('[data-testid="pipeline-run-history-row"]')).toHaveCount(1);
    await waitForColumn(backend, task.id, "review");

    // Not a no-op: the run's own `startedAt` and its (sole) history entry's
    // `startedAt` both moved forward, proving a fresh run actually happened
    // rather than the prior run's state being redisplayed untouched.
    const afterRestart = await getTask(backend, task.id);
    expect(afterRestart.pipelineRun?.startedAt).not.toBe(firstRunStartedAt);
    expect(afterRestart.pipelineRun?.history[0]?.startedAt).not.toBe(firstHistoryStartedAt);

    // Restart is offered again once the new run has itself finished.
    await expect(page.getByTestId("pipeline-run-restart")).toBeVisible();
  });

  test("Done column: the run view and the board card park a finished pipeline in Done", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Done Pipeline", [A], []);
    const prompt = `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`;
    const viewTitle = `Done View ${randomUUID()}`;
    const cardTitle = `Done Card ${randomUUID()}`;
    const viewTask = await createPipelineTaskRest(backend, viewTitle, pipelineId, prompt);
    const cardTask = await createPipelineTaskRest(backend, cardTitle, pipelineId, prompt);
    await startTaskRest(backend, viewTask.id);
    await startTaskRest(backend, cardTask.id);
    await waitForPipelineStatus(backend, viewTask.id, "done");
    await waitForPipelineStatus(backend, cardTask.id, "done");
    await waitForColumn(backend, viewTask.id, "review");
    await waitForColumn(backend, cardTask.id, "review");

    await openPipelineRunFromBoard(page, backend, viewTitle);
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done");
    await expect(page.getByTestId("pipeline-run-done")).toBeVisible();
    await page.getByTestId("pipeline-run-done").click();
    await waitForColumn(backend, viewTask.id, "done");
    await expect(page.getByTestId("pipeline-run-done")).toHaveCount(0);

    await page.getByTestId("pipeline-run-back").click();
    const cardIn = (status: "review" | "done", title: string) =>
      tasksWith(page, status).locator("[data-task-id]").filter({ has: page.getByText(title, { exact: true }) });
    await showDoneTasks(page);
    await expect(cardIn("done", viewTitle)).toBeVisible();

    await cardIn("review", cardTitle).getByRole("button", { name: "Done" }).click();
    await waitForColumn(backend, cardTask.id, "done");
    await expect(cardIn("done", cardTitle)).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Stopping ONE branch of a fan-out from that step's own RunPanel (the
// ordinary per-task Stop, not the run view's whole-pipeline Stop): the
// runner records a per-task `step-failed` "was stopped" block on that
// execution so the run reads Blocked — never Cancelled (the sibling branch
// is still genuinely live), and never a silently-stuck Running. Its own
// describe so the fake driver's resolve delay can be widened well past the
// other scenarios': the branch has to still be mid-turn when the panel's
// Stop is clicked, after the run view observed both branches active and
// the branch's RunPanel finished opening.
// ---------------------------------------------------------------------------

const BRANCH_STOP_RESOLVE_DELAY_MS = "10000";

test.describe("pipelines run: stopping one fan-out branch", () => {
  test.use({ backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: BRANCH_STOP_RESOLVE_DELAY_MS } });
  // Three fake turns of BRANCH_STOP_RESOLVE_DELAY_MS each (A, then the B/C
  // fan-out) plus the settle round-trips already exceed the default 30 s
  // budget under parallel-run load — the sibling C's "done" is the last
  // thing asserted and lands ~25 s in on a quiet machine.
  test.setTimeout(90_000);

  test("Stop on one branch's step task records a 'was stopped' block; the run reads Blocked while the sibling finishes", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId, transition: "all" });
    const B = makeStep({ id: randomUUID(), name: "B", agentProfileId: profileId });
    const C = makeStep({ id: randomUUID(), name: "C", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(
      backend,
      "Branch Stop Pipeline",
      [A, B, C],
      [
        { from: A.id, to: B.id },
        { from: A.id, to: C.id },
      ],
    );
    const title = `Branch Stop Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await openPipelineRunFromBoard(page, backend, title);
    await startTaskRest(backend, task.id);

    // A finishes (one resolve delay), then B and C run in parallel.
    await expect
      .poll(
        async () => page.locator('[data-testid="pipeline-step-node"][data-visual="active"]').count(),
        { timeout: CONVERGE_TIMEOUT },
      )
      .toBe(2);
    await expect(stepNode(page, B.id)).toHaveAttribute("data-visual", "active");
    await expect(stepNode(page, C.id)).toHaveAttribute("data-visual", "active");

    // Open B's own RunPanel and press ITS Stop (the per-task cancel).
    await stepNode(page, B.id).click();
    const panel = page.locator("aside").last();
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toContainText("B");
    await panel.getByRole("button", { name: "Stop", exact: true }).click();
    // Back to the run view (the panel sits on top of it).
    await panel.getByTestId("run-panel-open-pipeline").click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();

    // The stopped branch is blocked with the runner's "was stopped" copy;
    // the run reads Blocked — not Cancelled, since C is still live.
    await expect(page.getByTestId("pipeline-run-blocked")).toContainText("was stopped", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Blocked");
    await expect(stepNode(page, B.id)).toHaveAttribute("data-visual", "blocked");
    await expect(page.getByTestId("pipeline-run-stop")).toBeVisible(); // C is still running

    // C finishes on its own; the block just sits there until a Retry or an
    // Advance resolves it, so the run stays Blocked rather than flipping to
    // Done or Cancelled.
    await expect(stepNode(page, C.id)).toHaveAttribute("data-visual", "done", { timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Blocked");
    await expect(page.getByTestId("pipeline-run-blocked")).toContainText("was stopped");

    const finalTask = await waitForPipelineStatus(backend, task.id, "blocked");
    const stoppedBlock = finalTask.pipelineRun?.blocked.find((b) => b.message.includes("was stopped"));
    expect(stoppedBlock?.taskId).toBeTruthy();
    expect(stoppedBlock?.stepId).toBe(B.id);
    expect(finalTask.pipelineRun?.status).toBe("blocked");
  });
});

// ---------------------------------------------------------------------------
// Step attention (docs/plans/pipeline-blocked-step-highlight.md): a step
// that needs the user wears the board card's amber look on the run-view
// canvas (`data-attention` + the `pipeline-step-attention` chip), and the
// "attention" paths — the card's amber Answer/Review button and the toasts —
// land on the run view PLUS that step's RunPanel, while the card body stays a
// run-view-only "browse" path that closes any leftover panel.
// ---------------------------------------------------------------------------

// Mirrors `FAKE_FX_PERMISSION_PROMPT_MARKER` in `src/bun/agents.ts` (literal
// copy, same reason as the handoff marker above): a fake turn whose prompt
// carries it registers a real pending `fx_permission` card on its task and
// only resolves once that card is answered — so a step whose own
// instructions carry it sits mid-turn "asking the user", aggregated onto the
// pipeline parent's `pendingInteractionCount`. Checked AFTER the handoff
// marker, so the goal text of these scenarios must not carry one.
const FAKE_FX_PERMISSION_PROMPT_MARKER = "__agetor_fake_fx_permission__";
// The fake driver registers that card the instant its turn spawns — before
// the runner's own post-launch `persist`, whose `pipeline` event (status
// `running`) makes App drop the parent's pending "Waiting on you" toast.
// Delaying the fake SPAWN past `SPAWN_RESPONSE_BUDGET_MS` (1.5 s) lets the
// launch return `pending` and persist first, so the question — and its
// toast — land afterwards, the way a real agent's question does.
const ASK_SPAWN_DELAY_MS = "3000";

/** Open the board and wait until the app's single global-events
 *  stream (`GET /events`) has been requested — toasts are live-only,
 *  so a task started before the subscription exists never toasts. Waits on
 *  the REQUEST, not a response: see `e2e/sent-files.spec.ts`'s identical
 *  wait for why. */
async function gotoAppSubscribed(page: Page, backend: E2EBackend): Promise<void> {
  const globalEventsRequested = page.waitForRequest((r) => new URL(r.url()).pathname === "/events");
  await gotoApp(page, backend.bootBase);
  await globalEventsRequested;
}

async function waitForPendingCount(backend: E2EBackend, id: string, expected: number): Promise<void> {
  await expect(async () => {
    const row = await getTask(backend, id);
    expect(row.pendingInteractionCount ?? 0).toBe(expected);
  }).toPass({ timeout: CONVERGE_TIMEOUT });
}

/** Wait until the board has been DELIVERED a step row of `parentId` (with a
 *  pending question, when `pending` is set). The attention landings resolve
 *  the step from App's already-merged list and never fetch (plan D13), so a
 *  click before the board merged the step lands on the run view alone, by
 *  design, and a test clicking an attention path waits first. The board
 *  follows the core by `?delta=1` + push, so an old poll response can no
 *  longer be matched (a delta carries only what changed): ask the core
 *  directly until the state exists, then wait for a board `/tasks` request
 *  that STARTED after that moment to finish; the board has merged it by then. */
async function waitForPolledStep(page: Page, parentId: string, opts: { pending?: boolean } = {}): Promise<void> {
  const hash = new URLSearchParams(page.url().slice(page.url().indexOf("#") + 1));
  const apiBase = `http://127.0.0.1:${hash.get("api")}`;
  const headers = { authorization: `Bearer ${hash.get("token")}` };
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`${apiBase}/tasks?delta=1`, { headers });
        const body = (await res.json()) as { tasks: TaskRow[] };
        return body.tasks.some(
          (t) => t.pipelineParentId === parentId && (!opts.pending || (t.pendingInteractionCount ?? 0) > 0),
        );
      },
      { timeout: CONVERGE_TIMEOUT },
    )
    .toBe(true);
  const since = Date.now();
  await page.waitForResponse(
    (r) => {
      const u = new URL(r.url());
      return r.request().method() === "GET" && u.pathname === "/tasks" && r.request().timing().startTime >= since;
    },
    { timeout: CONVERGE_TIMEOUT },
  );
  await page.waitForTimeout(300);
}

function attentionChip(page: Page, stepId: string): Locator {
  return stepNode(page, stepId).getByTestId("pipeline-step-attention");
}

function waitingToast(page: Page): Locator {
  return page.locator("[data-sonner-toaster] [data-sonner-toast]").filter({ hasText: "Waiting on you" });
}

/** "No run panel at all" — RunPanel returns null once closed (after its
 *  exit animation), so its resize handle is the reliable probe. */
function runPanelHandle(page: Page): Locator {
  return page.getByTestId("run-panel-resize");
}

/** Pipeline "Asker" -> "Follower" whose first step asks the user mid-turn
 *  (a pending `fx_permission` card), with the goal text carrying no
 *  handoff marker. */
async function createAskingPipelineTask(
  backend: E2EBackend,
): Promise<{ asker: ReturnType<typeof makeStep>; follower: ReturnType<typeof makeStep>; task: TaskRow; title: string }> {
  const profileId = await createProfileRest(backend, "Runner");
  const asker = makeStep({
    id: randomUUID(),
    name: "Asker",
    agentProfileId: profileId,
    instructions: `Ask before writing. ${FAKE_FX_PERMISSION_PROMPT_MARKER}`,
  });
  const follower = makeStep({ id: randomUUID(), name: "Follower", agentProfileId: profileId });
  const pipelineId = await createPipelineRest(
    backend,
    "Attention Pipeline",
    [asker, follower],
    [{ from: asker.id, to: follower.id }],
  );
  const title = `Attention Run ${randomUUID()}`;
  const task = await createPipelineTaskRest(backend, title, pipelineId, "Do the thing.");
  return { asker, follower, task, title };
}

test.describe("pipelines run: step attention — a step asking mid-turn", () => {
  test.use({
    backendEnv: {
      AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS,
      AGETOR_FAKE_CLAUDE_SPAWN_DELAY_MS: ASK_SPAWN_DELAY_MS,
    },
  });

  test("the card's Answer opens the run view plus the asking step's panel; the node reads Answer in amber", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const { asker, follower, task, title } = await createAskingPipelineTask(backend);
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);
    await waitForPendingCount(backend, task.id, 1);
    // The question raised the parent-keyed "Waiting on you" toast.
    await expect(waitingToast(page)).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await waitForPolledStep(page, task.id, { pending: true });

    const answer = boardCard(page, title).getByRole("button", { name: "Answer", exact: true });
    await expect(answer).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await answer.click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Asker");
    // Amber over blue: the asking step is still mid-turn (`data-visual`
    // stays "active"), but it wears the attention look and says Answer.
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-attention", "answer", { timeout: CONVERGE_TIMEOUT });
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-visual", "active");
    await expect(attentionChip(page, asker.id)).toHaveText("Answer");
    await expect(attentionChip(page, asker.id)).toHaveAttribute("title", "Waiting for your answer");
    await expect(stepNode(page, follower.id)).not.toHaveAttribute("data-attention", /.+/);
    // Landing on the step dismissed the parent-keyed toast too.
    await expect(waitingToast(page)).toHaveCount(0);
  });

  test("the card body stays a run-view-only path: no step panel opens, and entering the run view clears the parent's toast", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const { asker, task, title } = await createAskingPipelineTask(backend);
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);
    await waitForPendingCount(backend, task.id, 1);
    await expect(waitingToast(page)).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await waitForPolledStep(page, task.id, { pending: true });
    await expect(boardCard(page, title).getByRole("button", { name: "Answer", exact: true })).toBeVisible({
      timeout: CONVERGE_TIMEOUT,
    });

    await boardCard(page, title).getByText(title, { exact: true }).click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-attention", "answer", { timeout: CONVERGE_TIMEOUT });
    await expect(runPanelHandle(page)).toHaveCount(0);
    // Entering the run view counts as opening the task (D6a/D12/D16, plan
    // §8 Q1): the parent-keyed toast is gone even though no step panel opened,
    // while the asking node still reads Answer.
    await expect(waitingToast(page)).toHaveCount(0);
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-attention", "answer");
    await expect(attentionChip(page, asker.id)).toHaveText("Answer");

    // Opening the asking step's own panel afterwards keeps the toast gone.
    await stepNode(page, asker.id).click();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Asker");
    await expect(waitingToast(page)).toHaveCount(0);
  });

  test("the 'Waiting on you' toast's Open lands on the step that asked", async ({ page, freshBackend }) => {
    const backend = freshBackend;
    const { asker, task, title } = await createAskingPipelineTask(backend);
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);

    const toastEl = waitingToast(page);
    await expect(toastEl).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    // Retargeted at the parent: its title, with the asking step named.
    await expect(toastEl).toContainText(title);
    await waitForPolledStep(page, task.id);
    await toastEl.getByRole("button", { name: "Open", exact: true }).click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Asker");
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-attention", "answer", { timeout: CONVERGE_TIMEOUT });
    await expect(waitingToast(page)).toHaveCount(0);
  });

  test("an attention landing over a dirty pipeline editor: cancelling the discard confirm opens nothing (D16)", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const { task } = await createAskingPipelineTask(backend);
    await gotoAppSubscribed(page, backend);

    // A dirty draft in the pipeline editor.
    await page.getByTestId("pipelines-button").click();
    await page.getByTestId("pipelines-new").click();
    const editor = page.getByTestId("pipeline-editor");
    await expect(editor).toBeVisible();
    await editor.getByTestId("pipeline-name").fill(`E2E Dirty Draft ${randomUUID()}`);

    await startTaskRest(backend, task.id);
    const toastEl = waitingToast(page);
    await expect(toastEl).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await waitForPolledStep(page, task.id, { pending: true });
    await toastEl.getByRole("button", { name: "Open", exact: true }).click();

    const discardDialog = page.getByRole("dialog").filter({ hasText: "Discard unsaved pipeline changes?" });
    await expect(discardDialog).toBeVisible();
    await discardDialog.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expect(discardDialog).toBeHidden();

    // Still editing; no run view, and no step panel opened over the editor.
    await expect(editor).toBeVisible();
    await expect(page.getByTestId("pipeline-run-view")).toHaveCount(0);
    await expect(runPanelHandle(page)).toHaveCount(0);
  });
});

test.describe("pipelines run: step attention — run-view-only landings", () => {
  test.use({ backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS } });

  // A panel can only be "left over" under a run-view-only landing through a
  // path that's clickable while it's open — the panel's backdrop covers the
  // board and the run view, but not the toasts. Here: another task's panel
  // is open when the "Pipeline finished" toast (a run-view-only landing)
  // is clicked.
  test("a run-view-only landing closes another task's run panel left open", async ({ page, freshBackend }) => {
    const backend = freshBackend;
    await gotoAppSubscribed(page, backend);

    const plainTitle = `Plain Task ${randomUUID()}`;
    const plainRes = await fetch(`${backend.apiBase}/tasks`, {
      method: "POST",
      headers: auth(backend),
      body: JSON.stringify({ title: plainTitle, prompt: "Just finish.", isolation: "none", workdir: tmpdir() }),
    });
    if (!plainRes.ok) throw new Error(`POST /tasks -> ${plainRes.status}: ${await plainRes.text()}`);
    const plain = (await plainRes.json()) as TaskRow;
    await startTaskRest(backend, plain.id);
    await waitForColumn(backend, plain.id, "review");

    await boardCard(page, plainTitle).getByText(plainTitle, { exact: true }).click();
    await expect(runPanelHandle(page)).toHaveCount(1);

    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "Only", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Finishing Pipeline", [A], []);
    const title = `Finishing Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await startTaskRest(backend, task.id);

    const finished = page
      .locator("[data-sonner-toaster] [data-sonner-toast]")
      .filter({ hasText: "Pipeline finished" });
    await expect(finished).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await finished.getByRole("button", { name: "Open", exact: true }).click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("pipeline-run-status")).toHaveText("Done");
    await expect(runPanelHandle(page)).toHaveCount(0);
  });
});

test.describe("pipelines run: step attention — an errored step", () => {
  // A nested `test.use` REPLACES the whole `backendEnv` object, so the
  // resolve delay has to be listed again next to the error seam.
  test.use({
    backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS, AGETOR_FAKE_CLAUDE_API_ERROR: "1" },
  });

  test("the card's Review opens the run view plus the errored step's panel; the node reads Review", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "Errored", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Error Pipeline", [A], []);
    const title = `Error Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(backend, title, pipelineId, "Do the thing.");
    await startTaskRest(backend, task.id);
    // The step's own `blocked` column lands first (a column-reasoned
    // block); the settled run then records the final `step-failed` one —
    // wait for that, since its message is what the chip's tooltip shows.
    let blockMessage = "";
    await expect(async () => {
      const row = await getTask(backend, task.id);
      const block = row.pipelineRun?.blocked.find((b) => b.stepId === A.id && b.kind === "step-failed");
      expect(block).toBeTruthy();
      expect(row.column).toBe("blocked");
      blockMessage = block!.message;
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    await gotoApp(page, backend.bootBase);
    const review = boardCard(page, title).getByRole("button", { name: "Review", exact: true });
    await expect(review).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await review.click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Errored");
    await expect(stepNode(page, A.id)).toHaveAttribute("data-attention", "review", { timeout: CONVERGE_TIMEOUT });
    await expect(attentionChip(page, A.id)).toHaveText("Review");
    await expect(attentionChip(page, A.id)).toHaveAttribute("title", blockMessage);
  });
});

test.describe("pipelines run: step attention — blocks", () => {
  test.use({ backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS } });

  test("a missing handoff: the 'Pipeline needs you' toast opens the blocked step; the node reads Review with the block message", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "Handoff", agentProfileId: profileId });
    const B = makeStep({ id: randomUUID(), name: "Next", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "No Handoff Pipeline", [A, B], [{ from: A.id, to: B.id }]);
    const title = `No Handoff Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:missing`,
    );
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);

    // One automatic reminder round-trip first, then the block.
    let blockMessage = "";
    await expect(async () => {
      const row = await getTask(backend, task.id);
      const block = row.pipelineRun?.blocked.find((b) => b.kind === "handoff-missing");
      expect(block).toBeTruthy();
      blockMessage = block!.message;
    }).toPass({ timeout: REMINDER_TIMEOUT });

    const toastEl = waitingToast(page).filter({ hasText: "Pipeline needs you" });
    await expect(toastEl).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await waitForPolledStep(page, task.id);
    await toastEl.getByRole("button", { name: "Open", exact: true }).click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Handoff");
    await expect(stepNode(page, A.id)).toHaveAttribute("data-attention", "review", { timeout: CONVERGE_TIMEOUT });
    await expect(attentionChip(page, A.id)).toHaveText("Review");
    await expect(attentionChip(page, A.id)).toHaveAttribute("title", blockMessage);
    await expect(waitingToast(page)).toHaveCount(0);
  });

  test("a run-level block (step cap) highlights the step it's stuck at; the card's Review lands on the run view only", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "First", agentProfileId: profileId });
    const B = makeStep({ id: randomUUID(), name: "Capped", agentProfileId: profileId });
    // maxSteps = 1: A's single outgoing edge is taken unconditionally, and
    // launching B hits the cap — a run-level `step-cap` block naming B,
    // with no step task of its own.
    const pipelineId = await createPipelineRest(backend, "Capped Pipeline", [A, B], [{ from: A.id, to: B.id }], 1);
    const title = `Capped Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await startTaskRest(backend, task.id);
    await expect(async () => {
      const row = await getTask(backend, task.id);
      const block = row.pipelineRun?.blocked.find((b) => b.kind === "step-cap");
      expect(block?.stepId).toBe(B.id);
      expect(block?.taskId ?? null).toBeNull();
      expect(row.column).toBe("blocked");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    await gotoApp(page, backend.bootBase);
    const review = boardCard(page, title).getByRole("button", { name: "Review", exact: true });
    await expect(review).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await review.click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(stepNode(page, B.id)).toHaveAttribute("data-attention", "review", { timeout: CONVERGE_TIMEOUT });
    await expect(attentionChip(page, B.id)).toHaveText("Review");
    await expect(stepNode(page, A.id)).not.toHaveAttribute("data-attention", /.+/);
    await expect(runPanelHandle(page)).toHaveCount(0);
  });
});

// The retargeted files-sent toast shares the parent's ONE toast slot with the
// "Pipeline needs you" toast the step's later missing-handoff block raises, so
// that block REPLACES it (no stacking, no hover-the-front workaround). The test
// therefore clicks the files-sent toast's Open before the block lands: the
// widened spawn delay lets the board's 2 s poll deliver the step row first, and
// the block needs the sent-files turn plus a whole reminder round-trip after
// the toast appears.
test.describe("pipelines run: step attention — step-named landings", () => {
  test.use({
    backendEnv: {
      AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS,
      AGETOR_FAKE_CLAUDE_SPAWN_DELAY_MS: ASK_SPAWN_DELAY_MS,
    },
  });

  test("the retargeted files-sent toast's Open lands on the run view plus the step that sent them", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "Sender", agentProfileId: profileId });
    const pipelineId = await createPipelineRest(backend, "Sending Pipeline", [A], []);
    const title = `Sending Run ${randomUUID()}`;
    // No handoff marker: the fake driver's sent-files scenario runs instead
    // (the step later blocks on its missing handoff — irrelevant here).
    const task = await createPipelineTaskRest(backend, title, pipelineId, `Send the files. ${FAKE_CLAUDE_SENT_FILES_PROMPT_MARKER}`);
    await gotoAppSubscribed(page, backend);
    // Armed BEFORE the start: the step row exists as soon as the run starts,
    // and the spawn delay holds the files-sent turn back until a poll has
    // delivered it (the landing resolves the step from App's polled list).
    const stepPolled = waitForPolledStep(page, task.id);
    await startTaskRest(backend, task.id);
    await stepPolled;

    const toastEl = page.locator("[data-sonner-toaster] [data-sonner-toast]").filter({ hasText: "files sent to you" });
    await expect(toastEl).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    // Retargeted at the parent: its title, never the hidden step's id.
    await expect(toastEl).toContainText(title);
    await toastEl.getByRole("button", { name: "Open", exact: true }).click();

    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Sender");
    await expect(page.getByTestId("sent-files-card").first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });
});

// Reading the pipeline (run view, then a step's panel) is "opening" the task:
// the parent's one toast slot is dismissed on entering the run view (D6a/D12/
// D16, plan §8 Q1), and a block that lands while the user is viewing the run
// raises no toast at all (`isSelected`). So an attention TOAST can no longer
// coexist with an open step panel of its own pipeline, and the panel the user
// is reading is never at risk from one.
test.describe("pipelines run: step attention — reading the pipeline", () => {
  test.use({ backendEnv: { AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS } });

  test("opening the run view clears the 'Pipeline needs you' toast, and the step panel the user reads stays open", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "First", agentProfileId: profileId });
    const B = makeStep({ id: randomUUID(), name: "Capped", agentProfileId: profileId });
    // maxSteps = 1: launching B hits the cap — a run-level `step-cap` block
    // with no step task, so the "Pipeline needs you" toast resolves no step.
    const pipelineId = await createPipelineRest(backend, "Capped Keep Pipeline", [A, B], [{ from: A.id, to: B.id }], 1);
    const title = `Capped Keep Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);

    const toastEl = waitingToast(page).filter({ hasText: "Pipeline needs you" });
    await expect(toastEl).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await waitForPolledStep(page, task.id);

    // Read the pipeline: the run view (card body) takes the toast with it…
    await boardCard(page, title).getByText(title, { exact: true }).click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(toastEl).toHaveCount(0);
    // …the block still shows on the canvas…
    await expect(stepNode(page, B.id)).toHaveAttribute("data-attention", "review", { timeout: CONVERGE_TIMEOUT });

    // …and the settled step's panel opens and stays open (nothing raises a
    // toast whose landing could close it).
    await stepNode(page, A.id).click();
    const strip = page.getByTestId("run-panel-pipeline-strip");
    await expect(strip).toContainText("step First");
    await expect(toastEl).toHaveCount(0);
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(runPanelHandle(page)).toHaveCount(1);
  });

  // The OS-notification click path (`open_task` AppEvent -> App.tsx's
  // `openPipelineAttention`) with a landing that resolves no step: only a
  // run-level `step-cap` block, so there is nothing to open — `landOnPipeline`
  // must keep the step panel of the SAME pipeline the user is reading. The
  // headless core has no native bridge to emit `open_task`, so the page's
  // `/app/events` fetch stream is wrapped by an init script (`installSseInjector`)
  // and the frame is enqueued into its body (the same `onMessage` path a real
  // SSE frame takes).
  test("an open_task landing that resolves no step keeps a step panel of the same pipeline open", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    await installSseInjector(page, "/app/events");
    const deliverOpenTask = (taskId: string) =>
      injectSseFrame(page, "/app/events", { type: "open_task", taskId, ts: Date.now() });

    const profileId = await createProfileRest(backend, "Runner");
    const A = makeStep({ id: randomUUID(), name: "First", agentProfileId: profileId });
    const B = makeStep({ id: randomUUID(), name: "Capped", agentProfileId: profileId });
    // maxSteps = 1: launching B hits the cap — a run-level `step-cap` block
    // with no step task, so the landing resolves no step.
    const pipelineId = await createPipelineRest(backend, "Capped Open Pipeline", [A, B], [{ from: A.id, to: B.id }], 1);
    const title = `Capped Open Run ${randomUUID()}`;
    const task = await createPipelineTaskRest(
      backend,
      title,
      pipelineId,
      `Do the thing. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done`,
    );
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);
    await expect(async () => {
      const row = await getTask(backend, task.id);
      expect(row.pipelineRun?.blocked.some((b) => b.kind === "step-cap")).toBe(true);
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    await waitForPolledStep(page, task.id);

    // Proves the delivery path: from the bare board the event opens the run
    // view (and, with no step to open, no panel).
    await expect(page.getByTestId("pipeline-run-view")).toHaveCount(0);
    await deliverOpenTask(task.id);
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(runPanelHandle(page)).toHaveCount(0);

    // Read the settled step's panel, then click the notification again.
    await stepNode(page, A.id).click();
    const strip = page.getByTestId("run-panel-pipeline-strip");
    await expect(strip).toContainText("step First");
    await deliverOpenTask(task.id);
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    // Past the panel's exit animation, had it been closed.
    await page.waitForTimeout(1000);
    await expect(runPanelHandle(page)).toHaveCount(1);
    await expect(strip).toContainText("step First");
  });
});

// The board card and the step node share one "waiting on you" look
// (`AWAITING_RING_CLASS` + `AwaitingGlow`, `@/lib/awaiting`): amber replaces
// the node's blue "working" pulse (plan D4), both pulses stop under reduced
// motion (D3/D7), and the highlight follows the question's own lifecycle —
// answering it drops Answer, and the step that then ends without a handoff
// reads Review.
test.describe("pipelines run: step attention — the shared look and its lifecycle", () => {
  test.use({
    backendEnv: {
      AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS: RESOLVE_DELAY_MS,
      AGETOR_FAKE_CLAUDE_SPAWN_DELAY_MS: ASK_SPAWN_DELAY_MS,
    },
  });

  const AMBER_RING = /(^|\s)ring-warning\/60(\s|$)/;
  const BLUE_PULSE = /(^|\s)animate-pipeline-pulse(\s|$)/;

  /** The `AwaitingGlow` overlay inside `host` (its last child). */
  function glowIn(host: Locator): Locator {
    return host.locator(":scope > span[aria-hidden].animate-awaiting-pulse");
  }

  async function animationName(el: Locator): Promise<string> {
    return el.evaluate((node) => getComputedStyle(node).animationName);
  }

  test("amber replaces the blue pulse on the asking node, and both glows stop under reduced motion", async ({
    page,
    freshBackend,
  }) => {
    const backend = freshBackend;
    const { asker, follower, task, title } = await createAskingPipelineTask(backend);
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);
    await waitForPendingCount(backend, task.id, 1);

    // Board card: the amber ring plus a pulsing glow overlay.
    const card = boardCard(page, title);
    await expect(card.getByRole("button", { name: "Answer", exact: true })).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(card).toHaveClass(AMBER_RING);
    await expect(glowIn(card)).toHaveCount(1);
    expect(await animationName(glowIn(card))).toBe("awaiting-pulse");
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await animationName(glowIn(card))).toBe("none");
    await page.emulateMedia({ reducedMotion: "no-preference" });

    // Run view: the asking node is still mid-turn (`data-visual="active"`)
    // but wears the card's amber look, never the blue working pulse.
    await card.getByText(title, { exact: true }).click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    const node = stepNode(page, asker.id);
    await expect(node).toHaveAttribute("data-attention", "answer", { timeout: CONVERGE_TIMEOUT });
    await expect(node).toHaveAttribute("data-visual", "active");
    await expect(node).toHaveClass(AMBER_RING);
    await expect(node).not.toHaveClass(BLUE_PULSE);
    await expect(glowIn(node)).toHaveCount(1);
    expect(await animationName(glowIn(node))).toBe("awaiting-pulse");
    // A step that needs nothing carries neither the ring nor the glow.
    await expect(stepNode(page, follower.id)).not.toHaveClass(AMBER_RING);
    await expect(glowIn(stepNode(page, follower.id))).toHaveCount(0);

    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await animationName(glowIn(node))).toBe("none");
    // The highlight itself stays — only the motion stops.
    await expect(node).toHaveClass(AMBER_RING);
    await expect(attentionChip(page, asker.id)).toHaveText("Answer");
  });

  test("answering the question in the step's panel drops Answer; the step then ends without a handoff and reads Review", async ({
    page,
    freshBackend,
  }) => {
    test.setTimeout(REMINDER_TIMEOUT * 3);
    const backend = freshBackend;
    const { asker, task, title } = await createAskingPipelineTask(backend);
    await gotoAppSubscribed(page, backend);
    await startTaskRest(backend, task.id);
    await waitForPendingCount(backend, task.id, 1);
    await waitForPolledStep(page, task.id, { pending: true });

    await boardCard(page, title).getByRole("button", { name: "Answer", exact: true }).click();
    await expect(page.getByTestId("run-panel-pipeline-strip")).toContainText("step Asker");
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-attention", "answer", { timeout: CONVERGE_TIMEOUT });

    // Answer it the way a user does: the card in the step's own panel.
    await page.getByRole("button", { name: "Dismiss (reject)" }).click();
    await waitForPendingCount(backend, task.id, 0);
    await expect(attentionChip(page, asker.id)).not.toHaveText("Answer", { timeout: CONVERGE_TIMEOUT });

    // No handoff marker in the goal: after the one automatic reminder the
    // step blocks on `handoff-missing`, and the node reads Review with the
    // block's message as its tooltip.
    let message = "";
    await expect(async () => {
      const row = await getTask(backend, task.id);
      const block = row.pipelineRun?.blocked.find((b) => b.kind === "handoff-missing");
      expect(block).toBeTruthy();
      message = block!.message;
    }).toPass({ timeout: REMINDER_TIMEOUT });
    await expect(stepNode(page, asker.id)).toHaveAttribute("data-attention", "review", { timeout: CONVERGE_TIMEOUT });
    await expect(attentionChip(page, asker.id)).toHaveText("Review");
    await expect(attentionChip(page, asker.id)).toHaveAttribute("title", message);
  });
});
