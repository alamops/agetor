import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, openSettingsHarnesses, selectProject } from "./helpers";
import {
  openNewTask,
  fillNewTask,
  modeField,
  modelOptionIds,
  openMore,
  pickHarness,
  pickModel,
  expectModel,
  runTaskButton,
  setPrimaryMode,
} from "./launch-helpers";

/**
 * Antigravity over ACP (docs/architecture/harness-antigravity.md): the REAL
 * `antigravity-acp` driver against the repo's stub `agy acp` child, never the
 * fake driver and never a Google account. Every caller, mode and model is open
 * on every sign-in class; the class only decides the default mode.
 *
 * The built-in row ships off and turns itself on once `agy` is found, so this
 * file runs with auto-enable on and every other auto-enable kind pointed at a
 * binary that doesn't exist. `agy` here is a wrapper around the stub that also
 * answers `agy models`, with the model ids the stub's sessions offer, so the
 * picker has a discovered catalog that includes a non-Gemini row. It also has
 * the stub record every request in the backend's own data dir: the built-in row
 * can't be edited, so no per-harness env could ask for that. Each test gets its
 * own backend (`freshBackend`), thrown away with everything it wrote.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stubDir = mkdtempSync(path.join(tmpdir(), "agy-e2e-bin-"));
const agyBin = path.join(stubDir, "agy");
writeFileSync(
  agyBin,
  [
    "#!/bin/sh",
    'if [ "$1" = "models" ]; then',
    "  printf 'gemini-4-neon-high\\tGemini 4 Neon (High)\\n'",
    "  printf 'gemini-4-neon-low\\tGemini 4 Neon (Low)\\n'",
    "  printf 'gemini-3.1-pro-high\\tGemini 3.1 Pro (High)\\n'",
    "  printf 'claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n'",
    "  exit 0",
    "fi",
    'export AGY_STUB_LOG="$AGETOR_DATA_DIR/agy-stub.log"',
    `exec bun "${path.join(REPO_ROOT, "src", "bun", "fixtures", "antigravity", "agy-acp-stub.ts")}" "$@"`,
    "",
  ].join("\n"),
);
chmodSync(agyBin, 0o755);
const missing = path.join(stubDir, "not-installed");

test.use({
  backendEnv: {
    AGETOR_E2E_ANTIGRAVITY_STUB: "1",
    AGETOR_ANTIGRAVITY_BIN: agyBin,
    AGETOR_HARNESS_AUTO_ENABLE: "1",
    AGETOR_CODEX_BIN: missing,
    AGETOR_CURSOR_BIN: missing,
    AGETOR_GEMINI_BIN: missing,
    AGETOR_FX_BIN: missing,
    AGETOR_OPENCODE_BIN: missing,
  },
});
test.describe.configure({ timeout: 120_000 });

test.afterAll(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

const STUB_PERMISSION = "__stub_permission__";
const STUB_HANDOFF = "__stub_handoff__";
// Mirrors `FAKE_CLAUDE_HANDOFF_PROMPT_MARKER` in `src/bun/agents.ts`.
const FAKE_CLAUDE_HANDOFF = "__agetor_fake_claude_handoff__";
const CARD_HEADING = "Antigravity asks to do this";
const TERMS_URL = "https://antigravity.google/terms/";
const CONVERGE = 45_000;

function auth(backend: E2EBackend, token = backend.apiToken): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

interface HarnessRow {
  id: string;
  enabled: boolean;
  env: Record<string, string>;
}

async function harnessRows(request: APIRequestContext, backend: E2EBackend, token?: string): Promise<HarnessRow[]> {
  const res = await request.get(`${backend.apiBase}/harnesses`, { headers: auth(backend, token) });
  expect(res.ok(), `GET /harnesses -> ${res.status()}`).toBeTruthy();
  return ((await res.json()) as { harnesses: HarnessRow[] }).harnesses;
}

/** Waits for the built-in row to turn itself on: nothing here enables it. */
async function enableAntigravity(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  await expect
    .poll(async () => (await harnessRows(request, backend)).find((h) => h.id === "antigravity")?.enabled, {
      message: "the built-in Antigravity row turns itself on once agy is found",
      timeout: CONVERGE,
    })
    .toBe(true);
}

interface StubCall {
  method: string;
  params: Record<string, unknown> & { modeId?: string; modelId?: string; prompt?: Array<{ text?: string }> };
}

/** Every request the stub children of this backend have received, in order. */
function stubCalls(backend: E2EBackend): StubCall[] {
  const logPath = path.join(backend.dataDir, "agy-stub.log");
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StubCall);
}

function promptTexts(calls: StubCall[]): string[] {
  return calls
    .filter((c) => c.method === "session/prompt")
    .map((c) => (c.params.prompt ?? []).map((b) => b.text ?? "").join("\n"));
}

async function registerProject(backend: E2EBackend, name: string): Promise<void> {
  const dir = path.join(backend.dataDir, "e2e-projects", randomUUID().slice(0, 12));
  mkdirSync(dir, { recursive: true });
  const res = await fetch(`${backend.apiBase}/projects`, {
    method: "POST",
    headers: auth(backend),
    body: JSON.stringify({ path: dir, name }),
  });
  if (!res.ok) throw new Error(`POST /projects -> ${res.status}: ${await res.text()}`);
}

interface TaskRow {
  id: string;
  title: string;
  agent: string;
  column: string;
  pipelineRun: {
    status: string;
    history: { stepId: string; taskId: string; outcome: string | null; responseKind?: string | null }[];
  } | null;
}

async function getTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<TaskRow> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  expect(res.ok(), `GET /tasks/${id} -> ${res.status()}`).toBeTruthy();
  return (await res.json()) as TaskRow;
}

async function createTask(
  request: APIRequestContext,
  backend: E2EBackend,
  body: Record<string, unknown>,
  token?: string,
): Promise<TaskRow> {
  const created = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend, token),
    data: { isolation: "none", workdir: tmpdir(), ...body },
  });
  expect(created.ok(), `POST /tasks -> ${created.status()}: ${await created.text()}`).toBeTruthy();
  return (await created.json()) as TaskRow;
}

async function startTask(
  request: APIRequestContext,
  backend: E2EBackend,
  id: string,
  token?: string,
): Promise<{ runId: string }> {
  const started = await request.post(`${backend.apiBase}/tasks/${id}/start`, { headers: auth(backend, token) });
  expect(started.ok(), `POST /tasks/${id}/start -> ${started.status()}: ${await started.text()}`).toBeTruthy();
  return (await started.json()) as { runId: string };
}

function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

async function openTask(page: Page, title: string): Promise<Locator> {
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  await expect(panel.locator("textarea")).toBeVisible();
  return panel;
}

/** The CLI-scoped token the headless backend wrote for the `agetor` CLI. */
function cliToken(backend: E2EBackend): string {
  const creds = JSON.parse(readFileSync(path.join(backend.dataDir, "agetor-core.json"), "utf8")) as { token: string };
  return creds.token;
}

async function createProfile(
  request: APIRequestContext,
  backend: E2EBackend,
  name: string,
  harness: string,
  model: string,
): Promise<string> {
  const res = await request.post(`${backend.apiBase}/agent-profiles`, {
    headers: auth(backend),
    data: { name, harness, model, instructions: "", skills: [] },
  });
  expect(res.ok(), `POST /agent-profiles -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

interface StepInput {
  id: string;
  name: string;
  instructions?: string;
  agentProfileId: string;
}

async function createPipeline(
  request: APIRequestContext,
  backend: E2EBackend,
  name: string,
  steps: StepInput[],
): Promise<string> {
  const res = await request.post(`${backend.apiBase}/pipelines`, {
    headers: auth(backend),
    data: {
      name,
      description: "",
      graph: {
        // Spread left to right so no node covers another on the canvas.
        steps: steps.map((s, i) => ({
          instructions: "",
          ...s,
          position: { x: i * 300, y: 0 },
          subagents: { profileIds: [], cap: null },
          transition: "choose",
          join: "any",
        })),
        // A linear chain in the order given.
        edges: steps.slice(1).map((s, i) => ({ id: randomUUID(), from: steps[i]!.id, to: s.id, label: "" })),
        startStepId: steps[0]!.id,
      },
    },
  });
  expect(res.ok(), `POST /pipelines -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

function stepNode(scope: Page | Locator, stepId: string): Locator {
  return scope.locator(`[data-testid="pipeline-step-node"][data-step-id="${stepId}"]`);
}

/** The mode ids the Approvals picker offers (Plan is its own toggle). */
async function modeVariants(page: Page, form: Locator): Promise<Array<string | null>> {
  await openMore(form);
  await form.getByTestId("launch-mode-variant-picker-trigger").click();
  const popover = page.getByTestId("launch-mode-variant-picker-popover");
  await expect(popover.getByRole("option").first()).toBeVisible();
  const modes = await popover.getByRole("option").evaluateAll((els) => els.map((e) => e.getAttribute("data-value")));
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  return modes;
}

test.describe("Antigravity over ACP", () => {
  test("E1: the row turns itself on; a Google account offers all five modes, Auto by default, every model; Run runs a non-Gemini pick", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const calls = () => stubCalls(freshBackend);
    // The catalog `agy models` reported, before the form reads it.
    await expect
      .poll(
        async () => {
          const res = await request.get(`${freshBackend.apiBase}/agent-models/harnesses`, { headers: auth(freshBackend) });
          const body = (await res.json()) as { byHarness: Record<string, Array<{ id: string }>> };
          return (body.byHarness.antigravity ?? []).map((m) => m.id);
        },
        { timeout: CONVERGE },
      )
      .toContain("claude-opus-5-5");

    const projectName = `agy-e1-${randomUUID()}`;
    await registerProject(freshBackend, projectName);
    await gotoApp(page, freshBackend.bootBase);
    const form = await openNewTask(page);
    await pickHarness(form, "Antigravity");
    await selectProject(page, form, projectName);
    // The scratch project is not a git repo, so no worktree.
    await form.getByLabel("Isolate (worktree)", { exact: true }).click();
    await expect(form.getByLabel("Isolate (worktree)", { exact: true })).not.toBeChecked();

    // Auto is preselected; with the Plan toggle that makes all five modes.
    await modeField(form).expectValue("auto");
    expect(await modeVariants(page, form)).toEqual(["auto", "ask", "askAll", "yolo"]);
    await expect(form.getByTestId("launch-mode-plan")).toBeVisible();

    // What agy reported comes first, in its order, then the curated rows.
    const models = await modelOptionIds(form);
    expect(models.slice(0, 3)).toEqual(["gemini-4-neon", "gemini-3.1-pro", "claude-opus-5-5"]);
    expect(models).toEqual(expect.arrayContaining(["gemini-4-carbon", "gemini-4-hydrogen"]));
    await pickModel(form, "claude-opus-5-5");

    const title = `agy-e1-task ${randomUUID()}`;
    await fillNewTask(page, { title, prompt: "hello there" });
    // Fail fast and say why if the prompt didn't reach the form, rather than
    // timing out on a disabled Run button.
    await expect(form.getByTestId("prompt-textarea")).toHaveValue("hello there");
    // The pick survived: nothing reset a non-Gemini model on a Google account.
    await expectModel(form, "claude-opus-5-5");
    await runTaskButton(form).click();
    await expect
      .poll(async () => {
        const res = await request.get(`${freshBackend.apiBase}/tasks`, { headers: auth(freshBackend) });
        const tasks = (await res.json()) as TaskRow[];
        return tasks.find((t) => t.title === title)?.agent ?? null;
      })
      .toBe("antigravity");

    // The child was told the mode and model the form showed, then prompted.
    await expect.poll(() => promptTexts(calls()).join("\n"), { timeout: CONVERGE }).toContain("hello there");
    expect(calls().find((c) => c.method === "session/set_mode")?.params.modeId).toBe("auto");
    expect(calls().find((c) => c.method === "session/set_model")?.params.modelId).toBe("claude-opus-5-5-high");
    const panel = await openTask(page, title);
    await expect(panel.getByText(/Hello from the stub/)).toBeVisible({ timeout: CONVERGE });
  });

  test("E2: a permission is a card a person answers: Allow continues the turn, Reject skips the tool and the turn still ends", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const askAll = async (title: string, prompt: string) => {
      const task = await createTask(request, freshBackend, { title, prompt, agent: "antigravity", mode: "askAll" });
      await startTask(request, freshBackend, task.id);
    };

    const allowTitle = `agy-allow ${randomUUID()}`;
    await askAll(allowTitle, `${STUB_PERMISSION} allow`);
    await gotoApp(page, freshBackend.bootBase);
    let panel = await openTask(page, allowTitle);
    await expect(panel.getByText(CARD_HEADING)).toBeVisible({ timeout: CONVERGE });
    // Nothing answered it on its own: the turn is still blocked.
    await expect(panel.getByText(/Hello from the stub/)).toHaveCount(0);
    await panel.getByRole("button", { name: "Allow once" }).click();
    await expect(panel.getByText(/Hello from the stub/)).toBeVisible({ timeout: CONVERGE });
    await expect(panel.getByText(CARD_HEADING)).toHaveCount(0);

    const denyTitle = `agy-deny ${randomUUID()}`;
    await askAll(denyTitle, `${STUB_PERMISSION} deny`);
    await page.reload();
    panel = await openTask(page, denyTitle);
    await expect(panel.getByText(CARD_HEADING)).toBeVisible({ timeout: CONVERGE });
    await panel.getByTestId("permission-option-reject_once").click();
    await expect(panel.getByText(/Hello from the stub/)).toBeVisible({ timeout: CONVERGE });
    await expect(panel.getByText(CARD_HEADING)).toHaveCount(0);
  });

  test("E3: the pipeline editor picks a Google-account Antigravity agent, with no warning, and saves it", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const agyName = `agy-profile-${randomUUID().slice(0, 8)}`;
    const agyId = await createProfile(request, freshBackend, agyName, "antigravity", "gemini-4-neon");
    const claudeId = await createProfile(request, freshBackend, `claude-profile-${randomUUID().slice(0, 8)}`, "claude-code", "opus-5");
    const stepId = randomUUID();
    const pipelineId = await createPipeline(request, freshBackend, `agy-pipeline-${randomUUID().slice(0, 8)}`, [
      { id: stepId, name: "Only step", agentProfileId: claudeId },
    ]);

    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("pipelines-button").click();
    const row = page.locator(`[data-testid="pipelines-row"][data-pipeline-id="${pipelineId}"]`);
    await row.getByTestId("pipelines-edit").click();
    const editor = page.getByTestId("pipeline-editor");
    await expect(editor).toBeVisible();
    await stepNode(editor, stepId).click({ force: true });
    const panel = editor.getByTestId("pipeline-step-panel");
    await expect(panel).toBeVisible();

    const picker = panel.getByTestId("agent-profile-picker");
    await picker.getByTestId("agent-profile-picker-trigger").click();
    await page.locator(`[data-testid="agent-profile-picker-row"][data-profile-id="${agyId}"]`).click();
    await expect(picker.getByTestId("agent-profile-picker-trigger")).toContainText(agyName);
    // The pick has rendered, so a warning about it would be here by now.
    await expect(panel).not.toContainText(/Google account/i);

    await editor.getByTestId("pipeline-save").click();
    await expect
      .poll(async () => {
        const res = await request.get(`${freshBackend.apiBase}/pipelines/${pipelineId}`, { headers: auth(freshBackend) });
        const saved = (await res.json()) as { graph: { steps: Array<{ agentProfileId: string | null }> } };
        return saved.graph.steps[0]?.agentProfileId;
      })
      .toBe(agyId);
  });

  test("E4: Settings switches an account's sign-in to a Gemini API key; New Task on it defaults to Full access and Code stays there", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const home = path.join(freshBackend.dataDir, "agy-key-home");
    mkdirSync(home, { recursive: true });
    const add = await request.post(`${freshBackend.apiBase}/harnesses`, {
      headers: auth(freshBackend),
      data: { id: "antigravity-key", kind: "antigravity", label: "Antigravity (key)", home },
    });
    expect(add.ok(), `POST /harnesses -> ${add.status()}: ${await add.text()}`).toBeTruthy();

    await gotoApp(page, freshBackend.bootBase);
    await openNewTask(page);
    const dialog = await openSettingsHarnesses(page);
    // Both rows say how they sign in and link the terms.
    const lines = dialog.getByTestId("antigravity-sign-in-line");
    await expect(lines).toHaveCount(2);
    await expect(lines.filter({ hasText: "Sign-in: Google account." })).toHaveCount(2);
    await expect(lines.first().getByTestId("antigravity-terms-link")).toHaveAttribute("href", TERMS_URL);

    await dialog.getByRole("button", { name: "Edit Antigravity (key)" }).click();
    const field = dialog.getByTestId("antigravity-sign-in");
    await expect(field.getByText("How this account signs in", { exact: true })).toBeVisible();
    await expect(field.getByTestId("antigravity-terms-link")).toHaveAttribute("href", TERMS_URL);
    await field.getByTestId("antigravity-sign-in-api-key").click();
    // Picking the choice has to offer the key field: it is how a key is entered.
    await expect(field.getByTestId("antigravity-api-key")).toBeVisible();
    await field.getByTestId("antigravity-api-key").fill("dummy-key-not-real");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(lines.filter({ hasText: "Sign-in: Gemini API key." })).toHaveCount(1);
    await expect(lines.filter({ hasText: "Sign-in: Google account." })).toHaveCount(1);
    await page.keyboard.press("Escape");

    const projectName = `agy-e4-${randomUUID()}`;
    await registerProject(freshBackend, projectName);
    await page.reload();
    const form = await openNewTask(page);
    await pickHarness(form, "Antigravity (key)");
    await selectProject(page, form, projectName);
    await modeField(form).expectValue("yolo");
    expect(await modeVariants(page, form)).toEqual(["auto", "ask", "askAll", "yolo"]);
    await setPrimaryMode(form, "plan");
    await modeField(form).expectValue("plan");
    await setPrimaryMode(form, "code");
    await modeField(form).expectValue("yolo");
  });

  test("E5: the CLI token creates, starts and sends on a Google-account task, and still reads no env value", async ({
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const calls = () => stubCalls(freshBackend);
    const cli = cliToken(freshBackend);

    const task = await createTask(
      request,
      freshBackend,
      { title: `agy-e5 ${randomUUID()}`, prompt: "first from the CLI", agent: "antigravity" },
      cli,
    );
    const { runId } = await startTask(request, freshBackend, task.id, cli);
    await expect.poll(async () => (await getTask(request, freshBackend, task.id)).column, { timeout: CONVERGE }).toBe("review");
    expect(promptTexts(calls())).toHaveLength(1);

    const input = await request.post(`${freshBackend.apiBase}/runs/${runId}/input`, {
      headers: auth(freshBackend, cli),
      data: { line: "second from the CLI" },
    });
    expect(input.ok(), `POST /runs/${runId}/input -> ${input.status()}: ${await input.text()}`).toBeTruthy();
    // The follow-up reached a child as its own turn, and that turn finished.
    await expect.poll(() => promptTexts(calls()).length, { timeout: CONVERGE }).toBe(2);
    expect(promptTexts(calls())[1]).toContain("second from the CLI");
    await expect.poll(async () => (await getTask(request, freshBackend, task.id)).column, { timeout: CONVERGE }).toBe("review");

    // The CLI sees no env value of any harness. An account with a value of its
    // own first, so the loop below can't pass on empty envs.
    const add = await request.post(`${freshBackend.apiBase}/harnesses`, {
      headers: auth(freshBackend),
      data: { id: "antigravity-extra", kind: "antigravity", label: "Antigravity (extra)", env: { EXTRA_SETTING: "plain-value" } },
    });
    expect(add.ok(), `POST /harnesses -> ${add.status()}: ${await add.text()}`).toBeTruthy();
    const rows = await harnessRows(request, freshBackend, cli);
    expect(rows.find((h) => h.id === "antigravity-extra")?.env.EXTRA_SETTING).toBe("••••");
    for (const h of rows) for (const v of Object.values(h.env)) expect(v).toBe("••••");
  });

  test("E6: a pipeline runs a Google-account Antigravity step through to the next step, and its handoff renders as a card", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const calls = () => stubCalls(freshBackend);
    const agyId = await createProfile(request, freshBackend, "Agy step agent", "antigravity", "gemini-4-neon");
    const claudeId = await createProfile(request, freshBackend, "Claude step agent", "claude-code", "opus-5");
    const first = randomUUID();
    const second = randomUUID();
    const pipelineId = await createPipeline(request, freshBackend, `agy-run-${randomUUID().slice(0, 8)}`, [
      { id: first, name: "A", agentProfileId: agyId, instructions: `${STUB_HANDOFF}[B]` },
      { id: second, name: "B", agentProfileId: claudeId, instructions: `${FAKE_CLAUDE_HANDOFF}:done` },
    ]);
    const title = `agy-e6 ${randomUUID()}`;
    const res = await request.post(`${freshBackend.apiBase}/tasks`, {
      headers: auth(freshBackend),
      data: { title, prompt: "Do the thing.", isolation: "none", workdir: tmpdir(), pipelineId },
    });
    expect(res.ok(), `POST /tasks -> ${res.status()}: ${await res.text()}`).toBeTruthy();
    const task = (await res.json()) as TaskRow;
    const started = await request.post(`${freshBackend.apiBase}/tasks/${task.id}/start`, { headers: auth(freshBackend) });
    expect(started.ok(), `POST start -> ${started.status()}: ${await started.text()}`).toBeTruthy();

    await expect
      .poll(async () => (await getTask(request, freshBackend, task.id)).pipelineRun?.status, { timeout: CONVERGE })
      .toBe("done");
    const done = await getTask(request, freshBackend, task.id);
    expect(done.pipelineRun!.history.map((h) => h.stepId).sort()).toEqual([first, second].sort());
    // One Antigravity turn did it (no handoff reminder), in the Google default
    // mode, and its answer arrived in many small chunks.
    expect(promptTexts(calls())).toHaveLength(1);
    expect(calls().find((c) => c.method === "session/set_mode")?.params.modeId).toBe("auto");
    const pieces = calls().find((c) => c.method === "stub:handoff-chunks")?.params.pieces as string[] | undefined;
    expect(pieces?.length ?? 0).toBeGreaterThan(10);

    await gotoApp(page, freshBackend.bootBase);
    await page.locator("[data-task-id]").filter({ has: page.getByText(title, { exact: true }) }).click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(stepNode(page, second)).toHaveAttribute("data-visual", "done");
    await stepNode(page, first).click();
    const panel = runPanel(page);
    await expect(panel.getByTestId("run-panel-pipeline-strip")).toBeVisible();

    const card = panel.locator('[data-testid="handoff-card"][data-variant="transcript"]');
    await expect(card).toHaveCount(1, { timeout: CONVERGE });
    await expect(card).toHaveAttribute("data-status", "done");
    await expect(card.getByTestId("handoff-card-next")).toContainText("→ B");
    await expect(card.getByTestId("handoff-card-summary")).toContainText("the stub finished its step");
    // The card replaces the block: no raw tag or JSON in that rendered event.
    // (The step's prompt bubble quotes the contract, so this is scoped.)
    const event = card.locator("xpath=ancestor::*[@data-evid][1]");
    await expect(event).toContainText("The step is finished.");
    await expect(event).not.toContainText("<handoff>");
    await expect(event).not.toContainText("schemaVersion");
  });
});
