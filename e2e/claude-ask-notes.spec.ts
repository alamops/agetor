import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * Mirrors `FAKE_CLAUDE_ASK_PROMPT_MARKER` in `src/bun/agents.ts` (a literal, not an
 * import: `src/bun/*.ts` pulls in `bun:sqlite`, which Playwright's Node loader cannot
 * resolve). Suffixes: `:preview`, `:multi`, `:two`, `:fail` (see its doc comment).
 */
const MARKER = "__agetor_fake_claude_ask__";

/**
 * E2E for notes beside a picked option on Claude's question card
 * (docs/plans/claude-answer-notes.md). The fake claude driver registers a REAL
 * `scraper` card and hands the plan `driveAskAnswers` would type into tmux to the
 * turn, which reports it as `ask steps: <JSON>`: what is proven here is the real
 * card, the real `POST /ask-questions/:id/answer` route and the real planner. The
 * real tmux and Claude path is the live check (plan §10).
 */
test.describe.configure({ mode: "serial", timeout: 90_000 });

const auth = (backend: E2EBackend) => ({ authorization: `Bearer ${backend.apiToken}` });

async function createAndStart(request: APIRequestContext, backend: E2EBackend, marker: string, title: string): Promise<string> {
  const create = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt: `${marker} ${title}`, isolation: "none", workdir: tmpdir() },
  });
  expect(create.ok(), `POST /tasks -> ${create.status()}: ${await create.text()}`).toBeTruthy();
  const task = (await create.json()) as { id: string };
  const start = await request.post(`${backend.apiBase}/tasks/${task.id}/start`, { headers: auth(backend) });
  expect(start.ok(), `POST /tasks/${task.id}/start -> ${start.status()}: ${await start.text()}`).toBeTruthy();
  return task.id;
}

function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

async function openTask(page: Page, backend: E2EBackend, title: string): Promise<{ panel: Locator; card: Locator }> {
  await gotoApp(page, backend.bootBase);
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  const card = panel.getByTestId("ask-questions-card").first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  return { panel, card };
}

/** The steps the fake turn was handed, read from its `ask steps:` assistant line. */
async function askSteps(panel: Locator): Promise<unknown> {
  const line = panel.getByText(/^ask steps: /).first();
  await expect(line).toBeVisible({ timeout: 20_000 });
  const text = (await line.textContent()) ?? "";
  return JSON.parse(text.slice("ask steps: ".length));
}

async function column(request: APIRequestContext, backend: E2EBackend, id: string): Promise<string> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  return ((await res.json()) as { column: string }).column;
}

test.describe("Claude question card: notes beside a pick", () => {
  test("the text box is a note once an option is picked, and clicking the pick again unselects it", async ({ page, request, backend }) => {
    const title = `claude-ask-unselect ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { card } = await openTask(page, backend, title);

    const red = card.getByRole("radio", { name: "Red" });
    const green = card.getByRole("radio", { name: "Green" });
    const text = card.getByTestId("ask-questions-custom-0");
    const review = card.getByRole("button", { name: "Review answers →" });

    await expect(text).toHaveAttribute("placeholder", "Type your own answer");
    await expect(review).toBeDisabled();
    await red.check();
    await expect(text).toHaveAttribute("placeholder", "Add a note (optional)");
    await expect(review).toBeEnabled();
    // Clicking the picked option again unselects it; Space does the same.
    await red.click();
    await expect(red).not.toBeChecked();
    await expect(review).toBeDisabled();
    await expect(text).toHaveAttribute("placeholder", "Type your own answer");
    await red.check();
    await red.press("Space");
    await expect(red).not.toBeChecked();
    // The text survives every change of the pick.
    await text.fill("kept text");
    await red.check();
    await green.check();
    await expect(text).toHaveValue("kept text");
    await green.click();
    await expect(green).not.toBeChecked();
    await expect(text).toHaveValue("kept text");
    await expect(review).toBeEnabled();
  });

  test("a double-click on an unpicked option is two clicks: it ends unpicked, and the text stays", async ({ page, request, backend }) => {
    const title = `claude-ask-dblclick ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { card } = await openTask(page, backend, title);

    const red = card.getByRole("radio", { name: "Red" });
    const text = card.getByTestId("ask-questions-custom-0");
    const review = card.getByRole("button", { name: "Review answers →" });

    await red.dblclick();
    await expect(red).not.toBeChecked();
    await expect(text).toHaveAttribute("placeholder", "Type your own answer");
    await expect(review).toBeDisabled();
    // A third click picks it, so the two before it really were one pick and one unpick.
    await red.click();
    await expect(red).toBeChecked();
    await expect(review).toBeEnabled();
    // The same on another option: the pick moves there, then goes away, and the note is kept.
    await text.fill("kept text");
    await card.getByRole("radio", { name: "Blue" }).dblclick();
    await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(text).toHaveValue("kept text");
  });

  test("a multi-line note keeps its line breaks on the review step, through Back, and in the answer", async ({ page, request, backend }) => {
    const title = `claude-ask-lines ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);

    const note = "line one\nline two;\n\nafter a blank line";
    await card.getByRole("radio", { name: "Green" }).check();
    await card.getByTestId("ask-questions-custom-0").fill(note);
    await card.getByRole("button", { name: "Review answers →" }).click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Green");
    // `innerText` is the text as laid out: without `pre-wrap` the breaks read as spaces.
    const shown = card.getByTestId("ask-questions-review-note-0");
    await expect(shown).toBeVisible();
    expect(await shown.evaluate((el) => (el as HTMLElement).innerText)).toBe(`Note: ${note}`);

    await card.getByRole("button", { name: "← Back" }).click();
    await expect(card.getByRole("radio", { name: "Green" })).toBeChecked();
    await expect(card.getByTestId("ask-questions-custom-0")).toHaveValue(note);
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    expect(await askSteps(panel)).toEqual(["Down", "Down", "Down", { type: "text", text: `Green. Notes: ${note}` }, "Enter"]);
  });

  test("a two-question card: each question keeps its own pick and note, and both are sent in one go", async ({ page, request, backend }) => {
    const title = `claude-ask-two ${randomUUID()}`;
    const taskId = await createAndStart(request, backend, `${MARKER}:two`, title);
    const { panel, card } = await openTask(page, backend, title);

    const review = card.getByRole("button", { name: "Review answers →" });
    const layoutNote = card.getByTestId("ask-questions-custom-0");
    const colorNote = card.getByTestId("ask-questions-custom-1");
    const topbar = card.getByRole("radio", { name: "Topbar" });
    const red = card.getByRole("radio", { name: "Red" });

    await topbar.check();
    await layoutNote.fill("keep it narrow");
    // One answered question is not enough.
    await expect(review).toBeDisabled();
    await red.check();
    await colorNote.fill("use a darker shade");
    await expect(review).toBeEnabled();
    // Unselecting on one question leaves the other one alone.
    await red.click();
    await expect(red).not.toBeChecked();
    await expect(topbar).toBeChecked();
    await expect(layoutNote).toHaveValue("keep it narrow");
    await expect(layoutNote).toHaveAttribute("placeholder", "Add a note (optional)");
    await expect(colorNote).toHaveAttribute("placeholder", "Type your own answer");
    await red.check();

    await review.click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Topbar");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveText("Note: keep it narrow");
    await expect(card.getByTestId("ask-questions-review-answer-1")).toHaveText("→ Red");
    await expect(card.getByTestId("ask-questions-review-note-1")).toHaveText("Note: use a darker shade");
    await card.getByRole("button", { name: "Submit answers" }).click();

    // Previews first (Claude's own notes field), then the ordinary question, then the review Enter.
    expect(await askSteps(panel)).toEqual([
      { type: "notes-settle" }, "Down", { type: "note", text: "keep it narrow", index: 1 }, "Enter",
      "Down", "Down", "Down", { type: "text", text: "Red. Notes: use a darker shade" }, "Enter",
      "Enter",
    ]);
    await expect.poll(() => column(request, backend, taskId), { timeout: 15_000 }).toBe("review");
  });

  test("a multiple choice sends its ticks and the text as one more item, with no `Notes:`", async ({ page, request, backend }) => {
    const title = `claude-ask-multi ${randomUUID()}`;
    await createAndStart(request, backend, `${MARKER}:multi`, title);
    const { panel, card } = await openTask(page, backend, title);

    const egg = card.getByRole("checkbox", { name: "Egg" });
    await card.getByRole("checkbox", { name: "Ham" }).check();
    await egg.check();
    await card.getByRole("checkbox", { name: "Cheese" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("extra crispy");
    await egg.click();
    await expect(egg).not.toBeChecked();
    await card.getByRole("button", { name: "Review answers →" }).click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Ham, Cheese, extra crispy");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveCount(0);
    await card.getByRole("button", { name: "Submit answers" }).click();
    // Tick Ham, tick Cheese, type on the Type row, then the Submit row and the review Enter.
    expect(await askSteps(panel)).toEqual([
      "Enter", "Down", "Down", "Enter", "Down", { type: "text", text: "extra crispy" }, "Down", "Enter", "Enter",
    ]);
  });

  test("an option with a note is typed as one answer, `Green. Notes: …`, and the turn goes on", async ({ page, request, backend }) => {
    const title = `claude-ask-note ${randomUUID()}`;
    const taskId = await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);

    await card.getByRole("radio", { name: "Green" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("use a darker shade");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Green");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveText("Note: use a darker shade");
    await card.getByRole("button", { name: "Submit answers" }).click();

    // `Down` × 3 to the Type row (it follows the three options), the joined text there, then Enter.
    expect(await askSteps(panel)).toEqual(["Down", "Down", "Down", { type: "text", text: "Green. Notes: use a darker shade" }, "Enter"]);
    await expect(card).toBeHidden({ timeout: 15_000 });
    await expect.poll(() => column(request, backend, taskId), { timeout: 15_000 }).toBe("review");
  });

  test("a pick alone is driven as before, with no text", async ({ page, request, backend }) => {
    const title = `claude-ask-pick ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);
    await card.getByRole("radio", { name: "Blue" }).check();
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    const picked = await askSteps(panel);
    expect(JSON.stringify(picked)).not.toContain("Notes:");
    expect(picked).toEqual(["Down", "Down", "Enter"]);
  });

  test("text alone is typed as the custom answer, with no `Notes:`", async ({ page, request, backend }) => {
    const title = `claude-ask-text ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);
    await card.getByTestId("ask-questions-custom-0").fill("something else");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    const typed = (await askSteps(panel)) as Array<string | { type: string; text: string }>;
    expect(JSON.stringify(typed)).not.toContain("Notes:");
    expect(typed).toContainEqual({ type: "text", text: "something else" });
  });

  test("the preview layout sends the note to Claude's own notes field", async ({ page, request, backend }) => {
    const title = `claude-ask-preview ${randomUUID()}`;
    await createAndStart(request, backend, `${MARKER}:preview`, title);
    const { panel, card } = await openTask(page, backend, title);

    await card.getByRole("radio", { name: "Topbar" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("keep it narrow");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    const steps = (await askSteps(panel)) as unknown[];
    expect(steps).toContainEqual({ type: "note", text: "keep it narrow", index: 1 });
    expect(JSON.stringify(steps)).not.toContain("Notes:");
  });

  test("a notes field Claude can't confirm saves the answer to the Messages tray and sends nothing", async ({ page, request, backend }) => {
    const title = `claude-ask-fail ${randomUUID()}`;
    const taskId = await createAndStart(request, backend, `${MARKER}:preview:fail`, title);
    const { panel, card } = await openTask(page, backend, title);

    await card.getByRole("radio", { name: "Sidebar" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("a careful note");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();

    // The route said so: nothing was sent, the words are in the tray.
    await expect(page.getByText(/saved in the Messages tray/i).first()).toBeVisible({ timeout: 15_000 });
    expect(await column(request, backend, taskId)).toBe("running");
    await expect(panel.getByText(/^ask steps: /)).toHaveCount(0);
    // The tray is a field of the task.
    const task = await request.get(`${backend.apiBase}/tasks/${taskId}`, { headers: auth(backend) });
    expect(JSON.stringify(await task.json())).toContain("Sidebar. Notes: a careful note");
    // The fake shows the same questions again, as the scraper would, and a second try is driven.
    const again = panel.getByTestId("ask-questions-card").first();
    await expect(again).toBeVisible({ timeout: 15_000 });
    await again.getByRole("radio", { name: "Sidebar" }).check();
    await again.getByTestId("ask-questions-custom-0").fill("a careful note");
    await again.getByRole("button", { name: "Review answers →" }).click();
    await again.getByRole("button", { name: "Submit answers" }).click();
    expect(await askSteps(panel)).toContainEqual({ type: "note", text: "a careful note", index: 0 });
  });
});
