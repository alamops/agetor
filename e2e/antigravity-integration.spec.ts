import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * What Antigravity's ACP features look like in the app
 * (docs/architecture/harness-antigravity.md): question forms, a follow-up sent
 * mid-turn, the context chip, usage read from `agy usage --json`, and agy's own
 * subagents. The REAL `antigravity-acp` driver runs against the repo's stub
 * `agy` child, never the fake driver and never a Google account.
 *
 * The wrapper makes the stub record what it receives in the backend's own data
 * dir (the built-in row can't be edited, so no per-harness env could ask for
 * that). The stub prints `AGY_STUB_VERSION` for `--version`; usage needs agy
 * 1.5.22 or newer, so that is the version here unless a test says otherwise.
 * Each test gets its own backend (`freshBackend`).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const stubDir = mkdtempSync(path.join(tmpdir(), "agy-e2e-int-bin-"));
const agyBin = path.join(stubDir, "agy");
writeFileSync(
  agyBin,
  [
    "#!/bin/sh",
    'export AGY_STUB_LOG="$AGETOR_DATA_DIR/agy-stub.log"',
    `exec bun "${path.join(REPO_ROOT, "src", "bun", "fixtures", "antigravity", "agy-acp-stub.ts")}" "$@"`,
    "",
  ].join("\n"),
);
chmodSync(agyBin, 0o755);
const missing = path.join(stubDir, "not-installed");

function stubEnv(version: string): Record<string, string> {
  return {
    AGETOR_E2E_ANTIGRAVITY_STUB: "1",
    AGETOR_ANTIGRAVITY_BIN: agyBin,
    AGY_STUB_VERSION: version,
    AGETOR_HARNESS_AUTO_ENABLE: "1",
    AGETOR_CODEX_BIN: missing,
    AGETOR_CURSOR_BIN: missing,
    AGETOR_GEMINI_BIN: missing,
    AGETOR_FX_BIN: missing,
    AGETOR_OPENCODE_BIN: missing,
  };
}

test.use({ backendEnv: stubEnv("1.5.22") });
test.describe.configure({ timeout: 120_000 });

test.afterAll(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

const CONVERGE = 45_000;
const UPDATE_REASON = "Update agy to 1.5.22 or newer to see usage.";

function auth(backend: E2EBackend): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" };
}

async function apiGet<T>(request: APIRequestContext, backend: E2EBackend, route: string): Promise<T> {
  const res = await request.get(`${backend.apiBase}${route}`, { headers: auth(backend) });
  expect(res.ok(), `GET ${route} -> ${res.status()}`).toBeTruthy();
  return (await res.json()) as T;
}

/** Waits for the built-in row to turn itself on once the stub is found. */
async function enableAntigravity(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  await expect
    .poll(
      async () => {
        const body = await apiGet<{ harnesses: Array<{ id: string; enabled: boolean }> }>(request, backend, "/harnesses");
        return body.harnesses.find((h) => h.id === "antigravity")?.enabled;
      },
      { message: "the built-in Antigravity row turns itself on once agy is found", timeout: CONVERGE },
    )
    .toBe(true);
}

interface StubCall {
  method: string;
  params: {
    prompt?: Array<{ text?: string }>;
    argv?: string[];
    result?: unknown;
  };
}

/** Everything the stub children of this backend have logged, in order. */
function stubCalls(backend: E2EBackend): StubCall[] {
  const logPath = path.join(backend.dataDir, "agy-stub.log");
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as StubCall);
}

function callsOf(backend: E2EBackend, method: string): StubCall[] {
  return stubCalls(backend).filter((c) => c.method === method);
}

function promptTexts(backend: E2EBackend): string[] {
  return callsOf(backend, "session/prompt").map((c) => (c.params.prompt ?? []).map((b) => b.text ?? "").join("\n"));
}

/** What the stub got back for each question form it asked. */
function formReplies(backend: E2EBackend): unknown[] {
  return callsOf(backend, "client-reply:elicitation/create").map((c) => c.params.result);
}

async function runTask(
  request: APIRequestContext,
  backend: E2EBackend,
  label: string,
  prompt: string,
): Promise<{ id: string; title: string }> {
  const title = `${label} ${randomUUID().slice(0, 8)}`;
  const created = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt, agent: "antigravity", isolation: "none", workdir: tmpdir() },
  });
  expect(created.ok(), `POST /tasks -> ${created.status()}: ${await created.text()}`).toBeTruthy();
  const { id } = (await created.json()) as { id: string };
  const started = await request.post(`${backend.apiBase}/tasks/${id}/start`, { headers: auth(backend) });
  expect(started.ok(), `POST /tasks/${id}/start -> ${started.status()}: ${await started.text()}`).toBeTruthy();
  return { id, title };
}

async function column(request: APIRequestContext, backend: E2EBackend, id: string): Promise<string> {
  return (await apiGet<{ column: string }>(request, backend, `/tasks/${id}`)).column;
}

async function runsOf(
  request: APIRequestContext,
  backend: E2EBackend,
  id: string,
): Promise<Array<{ status: string }>> {
  return apiGet(request, backend, `/tasks/${id}/runs`);
}

function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

/** Loads the app afresh and opens the task's run panel. */
async function openTask(page: Page, backend: E2EBackend, title: string): Promise<Locator> {
  // Leave first: `goto` to the URL the page is already on only moves the hash,
  // and a panel left open would cover the board.
  await page.goto("about:blank");
  await gotoApp(page, backend.bootBase);
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  await expect(panel.locator("textarea").first()).toBeVisible({ timeout: CONVERGE });
  await expect(panel.getByTestId("transcript-loading")).toHaveCount(0, { timeout: CONVERGE });
  return panel;
}

test.describe("Antigravity question forms", () => {
  test("a form is a card; the picked option and the typed text reach agy as accept content", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const task = await runTask(request, freshBackend, "agy-form", "__stub_elicit_multi__ ask me");
    const panel = await openTask(page, freshBackend, task.title);

    const card = panel.getByTestId("ask-questions-card");
    await expect(card).toBeVisible({ timeout: CONVERGE });
    await expect(card.getByTestId("ask-questions-title")).toHaveText("Antigravity is asking");
    // The form's `message`, as the stub words it for every form.
    await expect(card.getByTestId("ask-questions-args-title")).toHaveText("The agent has a question.");
    await expect(card.getByText("Which colors do you like?", { exact: true })).toBeVisible();
    await expect(card.getByText("Which size?", { exact: true })).toBeVisible();
    // The child is blocked on the card: nothing answered for the person.
    expect(formReplies(freshBackend)).toEqual([]);

    await card.getByRole("checkbox", { name: "Red" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("teal");
    await card.getByRole("radio", { name: "Large" }).check();
    await card.getByRole("button", { name: /Review answers/ }).click();
    await card.getByRole("button", { name: "Submit answers", exact: true }).click();

    await expect.poll(() => formReplies(freshBackend), { timeout: CONVERGE }).toEqual([
      // Option consts, not their titles; typed text under agy's `<q>_other`.
      { action: "accept", content: { q1: ["1"], q1_other: "teal", q2: "2" } },
    ]);
    await expect(card).toHaveCount(0);
    // The turn went on with the answer.
    await expect(panel.getByTestId("transcript-log").getByText(/Hello from the stub.*Your answer:/)).toBeVisible({
      timeout: CONVERGE,
    });
    await expect.poll(() => column(request, freshBackend, task.id), { timeout: CONVERGE }).toBe("review");
  });

  test("a single choice with a note is sent as one write-in answer, and unselecting it keeps the note", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    const task = await runTask(request, freshBackend, "agy-note", "__stub_elicit__ ask me");
    const panel = await openTask(page, freshBackend, task.title);
    const card = panel.getByTestId("ask-questions-card");
    await expect(card).toBeVisible({ timeout: CONVERGE });

    const blue = card.getByRole("radio", { name: "Blue" });
    const text = card.getByTestId("ask-questions-custom-0");
    await blue.check();
    await expect(text).toHaveAttribute("placeholder", /^Add a note \(optional\)/);
    await text.fill("the darker one");
    // Clicking the picked option again unselects it and keeps the note.
    await blue.click();
    await expect(blue).not.toBeChecked();
    await expect(text).toHaveValue("the darker one");
    await blue.check();
    await card.getByRole("button", { name: /Review answers/ }).click();
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveText("Note: the darker one");
    await card.getByRole("button", { name: "Submit answers", exact: true }).click();

    await expect.poll(() => formReplies(freshBackend), { timeout: CONVERGE }).toEqual([
      // One write-in answer carrying the pick and the note, with the option left out.
      { action: "accept", content: { q1_other: "Blue. Notes: the darker one" } },
    ]);
    await expect(card).toHaveCount(0);
    await expect.poll(() => column(request, freshBackend, task.id), { timeout: CONVERGE }).toBe("review");
  });

  test("Skip answers agy with cancel and the turn still ends", async ({ page, request, freshBackend }) => {
    await enableAntigravity(request, freshBackend);
    const task = await runTask(request, freshBackend, "agy-skip", "__stub_elicit__ ask me");
    const panel = await openTask(page, freshBackend, task.title);

    const card = panel.getByTestId("ask-questions-card");
    await expect(card).toBeVisible({ timeout: CONVERGE });
    await expect(card.getByText("Which color should I use?", { exact: true })).toBeVisible();
    expect(formReplies(freshBackend)).toEqual([]);
    await card.getByTestId("ask-questions-skip").click();

    await expect.poll(() => formReplies(freshBackend), { timeout: CONVERGE }).toEqual([{ action: "cancel" }]);
    await expect(card).toHaveCount(0);
    await expect.poll(() => column(request, freshBackend, task.id), { timeout: CONVERGE }).toBe("review");
  });
});

test("a message sent mid-turn is steered into the running turn: shown once, one run", async ({
  page,
  request,
  freshBackend,
}) => {
  await enableAntigravity(request, freshBackend);
  const task = await runTask(request, freshBackend, "agy-steer", "__stub_steerable__ count slowly");
  const panel = await openTask(page, freshBackend, task.title);
  // The first prompt is open and stays open until a second one arrives.
  await expect.poll(() => promptTexts(freshBackend).length, { timeout: CONVERGE }).toBe(1);
  expect(await column(request, freshBackend, task.id)).toBe("running");

  const steer = `also mention pineapple ${randomUUID().slice(0, 8)}`;
  const textarea = panel.getByTestId("send-textarea");
  await expect(textarea).toBeEnabled({ timeout: CONVERGE });
  await textarea.fill(steer);
  await panel.getByRole("button", { name: "Send", exact: true }).click();

  const log = panel.getByTestId("transcript-log");
  await expect(log.getByText(new RegExp(`STEERED: ${steer}`))).toBeVisible({ timeout: CONVERGE });
  await expect.poll(() => column(request, freshBackend, task.id), { timeout: CONVERGE }).toBe("review");

  const runs = await runsOf(request, freshBackend, task.id);
  expect(runs.map((r) => r.status)).toEqual(["succeeded"]);
  // Both prompts went to one session of one child, and nothing was re-queued
  // as a turn of its own.
  expect(promptTexts(freshBackend)).toHaveLength(2);
  expect(promptTexts(freshBackend)[1]).toBe(steer);
  expect(callsOf(freshBackend, "session/new")).toHaveLength(1);
  expect(callsOf(freshBackend, "session/resume")).toHaveLength(0);

  // The panel settles with the run: no heartbeat is left behind.
  await expect(panel.getByTestId("task-panel-status")).toHaveAttribute("data-status", "review", { timeout: CONVERGE });
  await expect(panel.getByText("Agent is working…")).toHaveCount(0);
  // One bubble for the message, live and again from the persisted history.
  await expect(log.getByText(steer, { exact: true })).toHaveCount(1);
  const reopened = await openTask(page, freshBackend, task.title);
  const history = reopened.getByTestId("transcript-log");
  await expect(history.getByText(new RegExp(`STEERED: ${steer}`))).toBeVisible({ timeout: CONVERGE });
  await expect(history.getByText(steer, { exact: true })).toHaveCount(1);
});

test("the run shows the context chip from agy's usage_update", async ({ page, request, freshBackend }) => {
  await enableAntigravity(request, freshBackend);
  // A control first: a turn that sends no usage_update draws no chip.
  const quiet = await runTask(request, freshBackend, "agy-nochip", "hello quietly");
  let panel = await openTask(page, freshBackend, quiet.title);
  await expect(panel.getByTestId("transcript-log").getByText(/Hello from the stub/)).toBeVisible({ timeout: CONVERGE });
  await expect.poll(() => column(request, freshBackend, quiet.id), { timeout: CONVERGE }).toBe("review");
  await expect(panel.getByTestId("fx-usage-chip")).toHaveCount(0);

  const noisy = await runTask(request, freshBackend, "agy-chip", "__stub_noise__ hello");
  panel = await openTask(page, freshBackend, noisy.title);
  const chip = panel.getByTestId("fx-usage-chip");
  // The stub reports `used: 0` first, then 10 of 1000: only the reading shows.
  await expect(chip).toHaveText("10/1k", { timeout: CONVERGE });
  await expect(chip).toHaveAttribute("title", "usage: 10/1,000 tokens");
});

test("an agy subagent is a tab titled by its role, holding the prompt it was given", async ({
  page,
  request,
  freshBackend,
}) => {
  await enableAntigravity(request, freshBackend);
  // The open question keeps the turn, and so the tab strip, alive.
  const task = await runTask(request, freshBackend, "agy-sub", "__stub_subagent__ __stub_elicit__ delegate it");
  const panel = await openTask(page, freshBackend, task.title);
  const card = panel.getByTestId("ask-questions-card");
  await expect(card).toBeVisible({ timeout: CONVERGE });

  const tab = panel.getByTestId("subagent-tab");
  await expect(tab).toHaveCount(1, { timeout: CONVERGE });
  // The role, once: not "File Reader · File Reader".
  await expect(tab).toHaveText("File Reader");
  await tab.click();
  const log = panel.getByTestId("transcript-log");
  await expect(log.getByText("Read note.txt and return its contents.", { exact: true })).toBeVisible();
  // agy sends nothing from a subagent, and the tab says so under the prompt.
  await expect(log.getByTestId("subagent-no-output")).toContainText("Antigravity reports no output for a subagent.");
  await panel.getByRole("button", { name: "Back to Main" }).click();

  const subagentRows = () =>
    apiGet<Array<{ parentKind: string; status: string; agentType: string | null }>>(
      request,
      freshBackend,
      `/tasks/${task.id}/subagents`,
    );
  expect(await subagentRows()).toMatchObject([
    { parentKind: "antigravity_subagent", status: "running", agentType: "File Reader" },
  ]);

  await card.getByTestId("ask-questions-skip").click();
  await expect.poll(() => column(request, freshBackend, task.id), { timeout: CONVERGE }).toBe("review");
  await expect.poll(async () => (await subagentRows())[0]?.status, { timeout: CONVERGE }).toBe("completed");
});

/** Opens the Harnesses panel and resolves with the on-open usage read it asks
 *  for (`?force=0`). */
async function openHarnessesPanel(page: Page): Promise<Locator> {
  const asked = page.waitForResponse(
    (res) => res.url().includes("/harnesses/antigravity/usage/refresh?force=0") && res.request().method() === "POST",
    { timeout: CONVERGE },
  );
  await page.getByRole("banner").getByRole("button", { name: "Harnesses", exact: true }).click();
  expect((await asked).ok()).toBeTruthy();
  const panel = page.getByTestId("harnesses-panel");
  await expect(panel).toBeVisible();
  return panel;
}

/** Leaves Antigravity as the only enabled account, so the app bar's headroom
 *  figure can only come from it. */
async function onlyAntigravity(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  for (const id of ["claude-code", "copilot"]) {
    const res = await request.patch(`${backend.apiBase}/harnesses/${id}`, {
      headers: auth(backend),
      data: { enabled: false },
    });
    expect(res.ok(), `PATCH /harnesses/${id} -> ${res.status()}`).toBeTruthy();
  }
}

test.describe("Antigravity usage", () => {
  test("opening the Harnesses panel reads `agy usage --json` once and lists every meter", async ({
    page,
    request,
    freshBackend,
  }) => {
    await enableAntigravity(request, freshBackend);
    await onlyAntigravity(request, freshBackend);
    await gotoApp(page, freshBackend.bootBase);
    // The boot discovery already ran the stub, and no usage was asked of it:
    // that is on demand only.
    await expect.poll(() => callsOf(freshBackend, "cli:models").length, { timeout: CONVERGE }).toBeGreaterThan(0);
    expect(callsOf(freshBackend, "cli:usage")).toHaveLength(0);

    let panel = await openHarnessesPanel(page);
    const account = panel.getByTestId("harnesses-panel-account-antigravity");
    // `remaining_fraction` 0.75 / 0.5 / 1 / 1 reads as the share used.
    await expect(account).toContainText("Weekly · Gemini Models25%", { timeout: CONVERGE });
    await expect(account).toContainText("Session (5h) · Gemini Models50%");
    await expect(account).toContainText("Weekly · Claude and GPT models0%");
    await expect(account).toContainText("Session (5h) · Claude and GPT models0%");
    // The two untouched buckets report the epoch, which is no reset time.
    await expect(account.getByText(/^resets in /)).toHaveCount(2);
    expect(callsOf(freshBackend, "cli:usage").map((c) => c.params.argv)).toEqual([["usage", "--json"]]);
    // No meter is blocking, so the app bar shows no headroom figure.
    await expect(page.getByTestId("harnesses-button-meter")).toHaveCount(0);

    // A second open inside the freshness floor asks again and spawns nothing.
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    panel = await openHarnessesPanel(page);
    await expect(panel.getByTestId("harnesses-panel-account-antigravity")).toContainText("Gemini Models25%");
    expect(callsOf(freshBackend, "cli:usage")).toHaveLength(1);
  });

  test.describe("on agy 1.5.21", () => {
    test.use({ backendEnv: stubEnv("1.5.21") });

    test("the panel says to update agy, and `agy usage` is never run", async ({ page, request, freshBackend }) => {
      await enableAntigravity(request, freshBackend);
      await gotoApp(page, freshBackend.bootBase);
      const panel = await openHarnessesPanel(page);
      const account = panel.getByTestId("harnesses-panel-account-antigravity");
      await expect(account).toContainText(UPDATE_REASON, { timeout: CONVERGE });
      await expect(account).not.toContainText("Gemini Models");
      expect(callsOf(freshBackend, "cli:usage")).toHaveLength(0);
    });
  });
});
