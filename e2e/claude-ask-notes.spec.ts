import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * Mirrors `FAKE_CLAUDE_ASK_PROMPT_MARKER` in `src/bun/agents.ts` (a literal, not an
 * import: `src/bun/*.ts` pulls in `bun:sqlite`, which Playwright's Node loader cannot
 * resolve). Suffixes: `:preview`, `:multi`, `:two` (see its doc comment).
 */
const MARKER = "__agetor_fake_claude_ask__";

/**
 * E2E for notes beside a picked option on Claude's question card
 * (docs/plans/claude-answer-notes.md). The fake claude driver registers a REAL
 * `claude-fake` card and hands the answer an agent host would be sent
 * (`questionAnswer`: the picks, and a note beside a pick as that question's
 * annotation) to the turn, which reports it as `ask answer: <JSON>`: what is proven
 * here is the real card, the real `POST /ask-questions/:id/answer` route and the real
 * mapping. The real host and Claude path is pinned in claude-sdk-driver.test.ts.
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

/** The answer the fake turn was handed, read from its `ask answer:` assistant line. */
async function askAnswer(panel: Locator): Promise<unknown> {
  const line = panel.getByText(/^ask answer: /).first();
  await expect(line).toBeVisible({ timeout: 20_000 });
  const text = (await line.textContent()) ?? "";
  return JSON.parse(text.slice("ask answer: ".length));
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

    await expect(text).toHaveAttribute("placeholder", /^Type your own answer/);
    await expect(review).toBeDisabled();
    await red.check();
    await expect(text).toHaveAttribute("placeholder", /^Add a note \(optional\)/);
    await expect(review).toBeEnabled();
    // Clicking the picked option again unselects it; Space does the same.
    await red.click();
    await expect(red).not.toBeChecked();
    await expect(review).toBeDisabled();
    await expect(text).toHaveAttribute("placeholder", /^Type your own answer/);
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
    await expect(text).toHaveAttribute("placeholder", /^Type your own answer/);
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
    expect(await askAnswer(panel)).toEqual({
      answers: { "Which color?": "Green" },
      annotations: { "Which color?": { notes: note } },
    });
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
    await expect(layoutNote).toHaveAttribute("placeholder", /^Add a note \(optional\)/);
    await expect(colorNote).toHaveAttribute("placeholder", /^Type your own answer/);
    await red.check();

    await review.click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Topbar");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveText("Note: keep it narrow");
    await expect(card.getByTestId("ask-questions-review-answer-1")).toHaveText("→ Red");
    await expect(card.getByTestId("ask-questions-review-note-1")).toHaveText("Note: use a darker shade");
    await card.getByRole("button", { name: "Submit answers" }).click();

    expect(await askAnswer(panel)).toEqual({
      answers: { "Which layout do you prefer?": "Topbar", "Which color?": "Red" },
      annotations: {
        "Which layout do you prefer?": { notes: "keep it narrow" },
        "Which color?": { notes: "use a darker shade" },
      },
    });
    await expect.poll(() => column(request, backend, taskId), { timeout: 15_000 }).toBe("review");
  });

  test("a multiple choice sends its ticks as the answer and the text as the note beside them", async ({ page, request, backend }) => {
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
    expect(await askAnswer(panel)).toEqual({
      answers: { "Which toppings?": "Ham, Cheese" },
      annotations: { "Which toppings?": { notes: "extra crispy" } },
    });
  });

  test("an option with a note is answered with the note beside it, and the turn goes on", async ({ page, request, backend }) => {
    const title = `claude-ask-note ${randomUUID()}`;
    const taskId = await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);

    await card.getByRole("radio", { name: "Green" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("use a darker shade");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await expect(card.getByTestId("ask-questions-review-answer-0")).toHaveText("→ Green");
    await expect(card.getByTestId("ask-questions-review-note-0")).toHaveText("Note: use a darker shade");
    await card.getByRole("button", { name: "Submit answers" }).click();

    expect(await askAnswer(panel)).toEqual({
      answers: { "Which color?": "Green" },
      annotations: { "Which color?": { notes: "use a darker shade" } },
    });
    await expect(card).toBeHidden({ timeout: 15_000 });
    await expect.poll(() => column(request, backend, taskId), { timeout: 15_000 }).toBe("review");
  });

  test("a pick alone is answered with no note", async ({ page, request, backend }) => {
    const title = `claude-ask-pick ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);
    await card.getByRole("radio", { name: "Blue" }).check();
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    expect(await askAnswer(panel)).toEqual({ answers: { "Which color?": "Blue" } });
  });

  test("text alone is the answer, with no note", async ({ page, request, backend }) => {
    const title = `claude-ask-text ${randomUUID()}`;
    await createAndStart(request, backend, MARKER, title);
    const { panel, card } = await openTask(page, backend, title);
    await card.getByTestId("ask-questions-custom-0").fill("something else");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    expect(await askAnswer(panel)).toEqual({ answers: { "Which color?": "something else" } });
  });

  test("the preview layout answers with the note beside the pick", async ({ page, request, backend }) => {
    const title = `claude-ask-preview ${randomUUID()}`;
    await createAndStart(request, backend, `${MARKER}:preview`, title);
    const { panel, card } = await openTask(page, backend, title);

    await card.getByRole("radio", { name: "Topbar" }).check();
    await card.getByTestId("ask-questions-custom-0").fill("keep it narrow");
    await card.getByRole("button", { name: "Review answers →" }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    expect(await askAnswer(panel)).toEqual({
      answers: { "Which layout do you prefer?": "Topbar" },
      annotations: { "Which layout do you prefer?": { notes: "keep it narrow" } },
    });
  });
});
