import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * Cursor `cursor/ask_question` uses the same ask card as Claude Code.
 * The worker backend already sets `AGETOR_CURSOR_DRIVER=fake` (e2e/fixtures.ts),
 * so the prompt marker never launches a real `cursor-agent`.
 */
const FAKE_CURSOR_ASK_PROMPT_MARKER = "__agetor_fake_cursor_ask__";

function auth(backend: E2EBackend): { authorization: string } {
  return { authorization: `Bearer ${backend.apiToken}` };
}

async function setCursorEnabled(backend: E2EBackend, enabled: boolean): Promise<void> {
  const res = await fetch(`${backend.apiBase}/harnesses/cursor`, {
    method: "PATCH",
    headers: { ...auth(backend), "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  if (!res.ok) throw new Error(`PATCH /harnesses/cursor -> ${res.status}: ${await res.text()}`);
}

async function getTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<Record<string, unknown>> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  expect(res.ok(), `GET /tasks/${id} -> ${res.status()}`).toBeTruthy();
  return (await res.json()) as Record<string, unknown>;
}

function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

test.describe("cursor ask card (worker backend)", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });
  const createdTaskIds: string[] = [];

  test.beforeAll(async ({ backend }) => {
    await setCursorEnabled(backend, true);
  });

  test.afterAll(async ({ backend }) => {
    for (const id of createdTaskIds) {
      await fetch(`${backend.apiBase}/tasks/${id}`, { method: "DELETE", headers: auth(backend) }).catch(() => {});
    }
    await setCursorEnabled(backend, false).catch(() => {});
  });

  async function launch(
    request: APIRequestContext,
    backend: E2EBackend,
    title: string,
    prompt: string,
  ): Promise<string> {
    const createRes = await request.post(`${backend.apiBase}/tasks`, {
      headers: auth(backend),
      data: {
        title,
        prompt,
        agent: "cursor",
        isolation: "none",
        workdir: tmpdir(),
      },
    });
    expect(createRes.ok(), `POST /tasks -> ${createRes.status()}: ${await createRes.text()}`).toBeTruthy();
    const task = (await createRes.json()) as { id: string };
    createdTaskIds.push(task.id);
    const startRes = await request.post(`${backend.apiBase}/tasks/${task.id}/start`, { headers: auth(backend) });
    expect(startRes.ok(), `POST /tasks/${task.id}/start -> ${startRes.status()}: ${await startRes.text()}`).toBeTruthy();
    return task.id;
  }

  /** Opens the task's panel and returns its card once the fake driver has registered it. */
  async function openCard(
    page: Page,
    backend: E2EBackend,
    taskId: string,
    title: string,
  ): Promise<{ panel: Locator; card: Locator }> {
    await gotoApp(page, backend.bootBase);
    const board = page.locator(`[data-task-id="${taskId}"]`);
    await expect(board.getByRole("button", { name: "Answer", exact: true })).toBeVisible({ timeout: 20_000 });
    await board.getByText(title, { exact: true }).click();
    const panel = runPanel(page);
    const card = panel.getByTestId("ask-questions-card");
    await expect(card).toBeVisible({ timeout: 15_000 });
    return { panel, card };
  }

  /** The answer a finished card left behind is the tool result: the fake driver writes the
   *  reply it was given (the reason of a skipped reply, whole) into it, and the block is
   *  collapsed once nothing waits on it. */
  async function expectResultToContain(panel: Locator, text: string): Promise<void> {
    await panel.getByRole("button", { name: /askQuestionToolCall/ }).click();
    await expect(panel.locator("pre").filter({ hasText: text }).first()).toBeVisible({ timeout: 15_000 });
  }

  test("the card shows Cursor is waiting; typed text alone reaches Review; an option with a note finishes the run and its reason is visible", async ({
    page,
    request,
    backend,
  }) => {
    const title = `cursor-ask-e2e ${randomUUID()}`;
    const taskId = await launch(request, backend, title, `${FAKE_CURSOR_ASK_PROMPT_MARKER} ${title}`);
    const { panel, card } = await openCard(page, backend, taskId, title);

    const heading = card.getByTestId("ask-questions-title");
    await expect(heading).toHaveText(/Cursor is waiting/);
    await expect(heading).not.toHaveText(/Claude is asking/);
    await expect(card.getByText("Which option?", { exact: true })).toBeVisible();
    await expect(card.getByText("Alpha", { exact: true })).toBeVisible();
    await expect(card.getByText("Beta", { exact: true })).toBeVisible();
    await expect(card.getByTestId("ask-questions-skip")).toBeVisible();

    // The text box is on the card with its placeholder as its label, and nothing says it is refused.
    const text = card.getByTestId("ask-questions-custom-0");
    await expect(text).toHaveAttribute("placeholder", /^Type your own answer/);
    await expect(text).toHaveAttribute("aria-label", "Type your own answer");
    await expect(card.getByPlaceholder("Type your own answer")).toBeVisible();
    await expect(card.getByText(/can't accept typed text/)).toHaveCount(0);

    const tool = panel.getByTestId("cursor-ask-tool-body");
    await expect(tool).toContainText("Pick one");
    await expect(tool).toContainText("Which option?");
    await expect(tool).toContainText("Alpha");

    // Nothing answered: Review is disabled. Typed text alone is an answer now.
    const review = card.getByRole("button", { name: "Review answers →" });
    await expect(review).toBeDisabled();
    await text.fill("typed only");
    await expect(review).toBeEnabled();
    await review.click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ typed only");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveCount(0);
    // Back keeps the text.
    await card.getByRole("button", { name: "← Back" }).click();
    await expect(text).toHaveValue("typed only");

    // Picking an option turns the same text into a note, and keeps it.
    await card.getByRole("radio", { name: "Alpha" }).check();
    await expect(text).toHaveValue("typed only");
    await expect(text).toHaveAttribute("placeholder", /^Add a note \(optional\)/);
    await expect(text).toHaveAttribute("aria-label", "Add a note (optional)");
    await text.fill("use a darker shade");
    await review.click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Alpha");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveText("Note: use a darker shade");
    await card.getByRole("button", { name: "Submit answers" }).click();
    await expect(card).toBeHidden({ timeout: 15_000 });
    await expect.poll(async () => (await getTask(request, backend, taskId)).column, { timeout: 15_000 }).toBe("review");
    await expectResultToContain(panel, "use a darker shade");
  });

  test("typed text alone is submitted as the answer and finishes the run", async ({ page, request, backend }) => {
    const title = `cursor-ask-text-e2e ${randomUUID()}`;
    const taskId = await launch(request, backend, title, `${FAKE_CURSOR_ASK_PROMPT_MARKER} ${title}`);
    const { panel, card } = await openCard(page, backend, taskId, title);

    await card.getByTestId("ask-questions-custom-0").fill("neither, use Gamma");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    await expect(card).toBeHidden({ timeout: 15_000 });
    await expect.poll(async () => (await getTask(request, backend, taskId)).column, { timeout: 15_000 }).toBe("review");
    await expectResultToContain(panel, "neither, use Gamma");
  });

  test("clicking the picked option again, or pressing Space on it, unselects it and keeps the text", async ({
    page,
    request,
    backend,
  }) => {
    const title = `cursor-ask-unselect-e2e ${randomUUID()}`;
    const taskId = await launch(request, backend, title, `${FAKE_CURSOR_ASK_PROMPT_MARKER} ${title}`);
    const { card } = await openCard(page, backend, taskId, title);

    const alpha = card.getByRole("radio", { name: "Alpha" });
    const beta = card.getByRole("radio", { name: "Beta" });
    const text = card.getByTestId("ask-questions-custom-0");
    const review = card.getByRole("button", { name: "Review answers →" });

    // Nothing picked, no text: Review is disabled.
    await expect(review).toBeDisabled();

    // Pick, then click the picked option again: unpicked, Review disabled again.
    await alpha.check();
    await expect(review).toBeEnabled();
    await alpha.click();
    await expect(alpha).not.toBeChecked();
    await expect(review).toBeDisabled();
    await expect(text).toHaveAttribute("placeholder", /^Type your own answer/);

    // The same through the keyboard: Space on a picked radio.
    await alpha.check();
    await alpha.press("Space");
    await expect(alpha).not.toBeChecked();
    await expect(review).toBeDisabled();

    // A fast double-click on an unpicked option is two clicks: it ends unpicked.
    await beta.dblclick();
    await expect(beta).not.toBeChecked();
    await expect(review).toBeDisabled();

    // The text survives every change of the pick, and answers when nothing is picked.
    await text.fill("kept note");
    await alpha.check();
    await expect(text).toHaveValue("kept note");
    await beta.check();
    await expect(alpha).not.toBeChecked();
    await expect(text).toHaveValue("kept note");
    await beta.click();
    await expect(beta).not.toBeChecked();
    await expect(text).toHaveValue("kept note");
    await expect(review).toBeEnabled();
  });

  test("Skip closes the card and the run finishes", async ({ page, request, backend }) => {
    const title = `cursor-ask-skip-e2e ${randomUUID()}`;
    const taskId = await launch(request, backend, title, `${FAKE_CURSOR_ASK_PROMPT_MARKER} ${title}`);

    await gotoApp(page, backend.bootBase);
    const board = page.locator(`[data-task-id="${taskId}"]`);
    await expect(board.getByRole("button", { name: "Answer", exact: true })).toBeVisible({ timeout: 20_000 });
    await board.getByText(title, { exact: true }).click();

    const panel = runPanel(page);
    const card = panel.getByTestId("ask-questions-card");
    await expect(card.getByTestId("ask-questions-title")).toHaveText(/Cursor is waiting/);
    await expect(card.getByTestId("ask-questions-title")).not.toHaveText(/Claude is asking/);
    await card.getByTestId("ask-questions-skip").click();
    await expect(card).toBeHidden({ timeout: 15_000 });
    await expect.poll(async () => (await getTask(request, backend, taskId)).column, { timeout: 15_000 }).toBe("review");
  });

  test("the :2 marker shows two cards at once", async ({ page, request, backend }) => {
    const title = `cursor-ask-two-e2e ${randomUUID()}`;
    const taskId = await launch(request, backend, title, `${FAKE_CURSOR_ASK_PROMPT_MARKER}:2 ${title}`);

    await gotoApp(page, backend.bootBase);
    const board = page.locator(`[data-task-id="${taskId}"]`);
    await expect(board.getByRole("button", { name: "Answer (2)", exact: true })).toBeVisible({ timeout: 20_000 });
    await board.getByText(title, { exact: true }).click();

    const panel = runPanel(page);
    const cards = panel.getByTestId("ask-questions-card");
    await expect(cards).toHaveCount(2, { timeout: 15_000 });
    await expect(cards.nth(0).getByTestId("ask-questions-title")).toHaveText(/Cursor is waiting/);
    await expect(cards.nth(1).getByTestId("ask-questions-title")).toHaveText(/Cursor is waiting/);
    await expect(panel.getByText("Claude is asking")).toHaveCount(0);
    await expect(cards.nth(0).getByText("Which option?", { exact: true })).toBeVisible();
    await expect(cards.nth(1).getByText("Which other?", { exact: true })).toBeVisible();
    const tools = panel.getByTestId("cursor-ask-tool-body");
    await expect(tools).toHaveCount(2);
    await expect(tools.nth(0)).toContainText("Which option?");
    await expect(tools.nth(1)).toContainText("Which other?");

    await cards.nth(0).getByTestId("ask-questions-skip").click();
    await expect(cards).toHaveCount(1);
    await cards.nth(0).getByTestId("ask-questions-skip").click();
    await expect(cards).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(async () => (await getTask(request, backend, taskId)).column, { timeout: 15_000 }).toBe("review");
  });
});
