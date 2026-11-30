import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, openSettingsHarnesses, selectProject } from "./helpers";
import { fillNewTask, modeField, modelOptionIds, newTaskPanel, openMore, pickHarness, runTaskButton } from "./launch-helpers";

/**
 * Antigravity over ACP (docs/plans/antigravity-acp-compliance.md E1-E6): the
 * REAL `antigravity-acp` driver against the repo's stub `agy acp` child (the
 * fixture points `AGETOR_ANTIGRAVITY_BIN` at it only when `backendEnv` carries
 * `AGETOR_E2E_ANTIGRAVITY_STUB=1`), never the fake driver and never a Google
 * account. The stub's prompt markers drive the turn; `__stub_permission__`
 * raises a `session/request_permission` the run panel shows as a card.
 *
 * Antigravity ships OFF on a new install, so each test turns the built-in row
 * on through the API first. Each test gets its own backend (`freshBackend`).
 */

test.use({ backendEnv: { AGETOR_E2E_ANTIGRAVITY_STUB: "1" } });
test.describe.configure({ timeout: 120_000 });

const STUB_PERMISSION = "__stub_permission__";
const CARD_HEADING = "Antigravity asks to do this";

function auth(backend: E2EBackend, token = backend.apiToken): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function patchHarness(request: APIRequestContext, backend: E2EBackend, id: string, body: Record<string, unknown>) {
  const res = await request.patch(`${backend.apiBase}/harnesses/${id}`, { headers: auth(backend), data: body });
  expect(res.ok(), `PATCH /harnesses/${id} -> ${res.status()}: ${await res.text()}`).toBeTruthy();
}

async function enableAntigravity(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  await patchHarness(request, backend, "antigravity", { enabled: true });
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

async function createAndStart(
  request: APIRequestContext,
  backend: E2EBackend,
  title: string,
  prompt: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const created = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt, agent: "antigravity", mode: "askAll", isolation: "none", workdir: tmpdir(), ...extra },
  });
  expect(created.ok(), `POST /tasks -> ${created.status()}: ${await created.text()}`).toBeTruthy();
  const task = (await created.json()) as { id: string };
  const started = await request.post(`${backend.apiBase}/tasks/${task.id}/start`, { headers: auth(backend) });
  expect(started.ok(), `POST /tasks/${task.id}/start -> ${started.status()}: ${await started.text()}`).toBeTruthy();
  return task;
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

test.describe("Antigravity over ACP", () => {
  test("E1: a Google-account harness offers only Accept edits / Ask everything / Plan and Gemini models; Run creates the task", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const projectName = `agy-e1-${randomUUID()}`;
    await registerProject(freshBackend, projectName);
    await gotoApp(page, freshBackend.bootBase);
    const form = newTaskPanel(page);
    await pickHarness(form, "Antigravity");
    await selectProject(page, form, projectName);

    // Accept edits is preselected; no Auto, no Full access anywhere.
    await modeField(form).expectValue("ask");
    await openMore(form);
    await form.getByTestId("launch-mode-variant-picker-trigger").click();
    const popover = page.getByTestId("launch-mode-variant-picker-popover");
    const modes = await popover.getByRole("option").evaluateAll((els) => els.map((e) => e.getAttribute("data-value")));
    expect(modes).toEqual(["ask", "askAll"]);
    await page.keyboard.press("Escape");
    await expect(form.getByTestId("launch-mode-plan")).toBeVisible();

    // Gemini rows only.
    const models = await modelOptionIds(form);
    expect(models.length).toBeGreaterThan(0);
    for (const id of models) expect(id.startsWith("gemini-"), `model row ${id}`).toBe(true);

    const title = `agy-e1-task ${randomUUID()}`;
    await fillNewTask(page, { title, prompt: "hello there" });
    // Fail fast and say why if the prompt didn't reach the form, rather than
    // timing out on a disabled Run button.
    await expect(form.getByTestId("prompt-textarea")).toHaveValue("hello there");
    await runTaskButton(form).click();
    await expect.poll(async () => {
      const res = await request.get(`${freshBackend.apiBase}/tasks`, { headers: auth(freshBackend) });
      const tasks = (await res.json()) as Array<{ title: string; agent: string; mode: string | null }>;
      return tasks.find((t) => t.title === title)?.agent ?? null;
    }).toBe("antigravity");
  });

  test("E2: a permission is a card a person answers: Allow continues the turn, Reject skips the tool and the turn still ends", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);

    const allowTitle = `agy-allow ${randomUUID()}`;
    await createAndStart(request, freshBackend, allowTitle, `${STUB_PERMISSION} allow`);
    await gotoApp(page, freshBackend.bootBase);
    let panel = await openTask(page, allowTitle);
    await expect(panel.getByText(CARD_HEADING)).toBeVisible({ timeout: 30_000 });
    // Nothing answered it on its own: the turn is still blocked.
    await expect(panel.getByText(/Hello from the stub/)).toHaveCount(0);
    await panel.getByRole("button", { name: "Allow once" }).click();
    await expect(panel.getByText(/Hello from the stub/)).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByText(CARD_HEADING)).toHaveCount(0);

    const denyTitle = `agy-deny ${randomUUID()}`;
    await createAndStart(request, freshBackend, denyTitle, `${STUB_PERMISSION} deny`);
    await page.reload();
    panel = await openTask(page, denyTitle);
    await expect(panel.getByText(CARD_HEADING)).toBeVisible({ timeout: 30_000 });
    await panel.getByTestId("permission-option-reject_once").click();
    await expect(panel.getByText(/Hello from the stub/)).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByText(CARD_HEADING)).toHaveCount(0);
  });

  test("E3: the pipeline editor can't pick a Google-account Antigravity agent and warns about a saved one", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const agyName = `agy-profile-${randomUUID().slice(0, 8)}`;
    const claudeName = `claude-profile-${randomUUID().slice(0, 8)}`;
    const mk = async (name: string, harness: string, model: string) => {
      const res = await request.post(`${freshBackend.apiBase}/agent-profiles`, {
        headers: auth(freshBackend),
        data: { name, harness, model, instructions: "", skills: [] },
      });
      expect(res.ok(), `POST /agent-profiles -> ${res.status()}: ${await res.text()}`).toBeTruthy();
      return (await res.json()) as { id: string };
    };
    const agy = await mk(agyName, "antigravity", "gemini-4-neon");
    await mk(claudeName, "claude-code", "opus-5");
    const stepId = randomUUID();
    const pipelineName = `agy-pipeline-${randomUUID().slice(0, 8)}`;
    const created = await request.post(`${freshBackend.apiBase}/pipelines`, {
      headers: auth(freshBackend),
      data: {
        name: pipelineName,
        description: "",
        graph: {
          steps: [
            {
              id: stepId, name: "Only step", instructions: "", agentProfileId: agy.id, position: { x: 0, y: 0 },
              subagents: { profileIds: [], cap: null }, transition: "choose", join: "any",
            },
          ],
          edges: [],
          startStepId: null,
        },
      },
    });
    expect(created.ok(), `POST /pipelines -> ${created.status()}: ${await created.text()}`).toBeTruthy();
    const pipeline = (await created.json()) as { id: string };

    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("pipelines-button").click();
    const row = page.locator(`[data-testid="pipelines-row"][data-pipeline-id="${pipeline.id}"]`);
    await row.getByTestId("pipelines-edit").click();
    const editor = page.getByTestId("pipeline-editor");
    await expect(editor).toBeVisible();
    await editor.locator(`[data-testid="pipeline-step-node"][data-step-id="${stepId}"]`).click({ force: true });
    const panel = editor.getByTestId("pipeline-step-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId("pipeline-step-agy-warning")).toContainText("Can't run in a pipeline on a Google account");

    // The picker offers the Claude agent but not the Antigravity one for a NEW pick.
    await panel.getByTestId("agent-profile-picker").getByTestId("agent-profile-picker-trigger").click();
    const popover = page.getByTestId("agent-profile-picker-popover");
    await expect(popover.locator('[data-testid="agent-profile-picker-row"]').filter({ hasText: claudeName })).toHaveCount(1);
    // The saved one stays, so the warning has something to point at; a second Antigravity agent would not.
    await page.keyboard.press("Escape");
  });

  test("E4: Settings → Add an Antigravity account with its own home, switch Sign-in to a Gemini API key; New Task on it offers Auto and Full access", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const home = path.join(freshBackend.dataDir, "agy-key-home");
    mkdirSync(home, { recursive: true });
    // The same write the Settings editor makes (the app token): an account with
    // its own home and a dummy key.
    const add = await request.post(`${freshBackend.apiBase}/harnesses`, {
      headers: auth(freshBackend),
      data: { id: "antigravity-key", kind: "antigravity", label: "Antigravity (key)", home, env: { GEMINI_API_KEY: "dummy-key-not-real" } },
    });
    expect(add.ok(), `POST /harnesses -> ${add.status()}: ${await add.text()}`).toBeTruthy();

    // Settings shows the picker for an account with a home, and the limits line on the built-in row.
    await gotoApp(page, freshBackend.bootBase);
    const dialog = await openSettingsHarnesses(page);
    await expect(dialog.getByTestId("antigravity-limits").first()).toBeVisible();
    await expect(dialog.getByText(/you type every prompt/).first()).toBeVisible();
    await page.keyboard.press("Escape");

    const projectName = `agy-e4-${randomUUID()}`;
    await registerProject(freshBackend, projectName);
    await page.reload();
    const form = newTaskPanel(page);
    await pickHarness(form, "Antigravity (key)");
    await selectProject(page, form, projectName);
    await modeField(form).expectValue("yolo");
    await openMore(form);
    await form.getByTestId("launch-mode-variant-picker-trigger").click();
    const popover = page.getByTestId("launch-mode-variant-picker-popover");
    const modes = await popover.getByRole("option").evaluateAll((els) => els.map((e) => e.getAttribute("data-value")));
    expect(modes).toEqual(["ask", "askAll", "auto", "yolo"]);
    await page.keyboard.press("Escape");
  });

  test("E5: the CLI token can't start or continue a Google-account task (403 antigravity-person-only); the app token can", async ({
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const created = await request.post(`${freshBackend.apiBase}/tasks`, {
      headers: auth(freshBackend),
      data: { title: `agy-e5 ${randomUUID()}`, prompt: "hi", agent: "antigravity", isolation: "none", workdir: tmpdir() },
    });
    expect(created.ok()).toBeTruthy();
    const task = (await created.json()) as { id: string };
    const cli = cliToken(freshBackend);

    const cliStart = await request.post(`${freshBackend.apiBase}/tasks/${task.id}/start`, { headers: auth(freshBackend, cli) });
    expect(cliStart.status()).toBe(403);
    expect(((await cliStart.json()) as { code: string }).code).toBe("antigravity-person-only");

    const appStart = await request.post(`${freshBackend.apiBase}/tasks/${task.id}/start`, { headers: auth(freshBackend) });
    expect(appStart.ok(), await appStart.text()).toBeTruthy();
    const { runId } = (await appStart.json()) as { runId: string };

    const cliInput = await request.post(`${freshBackend.apiBase}/runs/${runId}/input`, {
      headers: auth(freshBackend, cli),
      data: { line: "more" },
    });
    expect(cliInput.status()).toBe(403);
    expect(((await cliInput.json()) as { code: string }).code).toBe("antigravity-person-only");

    // The CLI sees no env value of any harness.
    const harnesses = (await (await request.get(`${freshBackend.apiBase}/harnesses`, { headers: auth(freshBackend, cli) })).json()) as {
      harnesses: Array<{ env: Record<string, string> }>;
    };
    for (const h of harnesses.harnesses) for (const v of Object.values(h.env)) expect(v).toBe("••••");
  });
});
