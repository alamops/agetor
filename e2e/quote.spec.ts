import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type APIRequestContext, type E2EBackend, type Page } from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * E2E coverage for quote-on-select in the run panel's messages list
 * (docs/plans/quote-messages-list.md, §5 TT2). Runs Chromium against the
 * real webview + real Bun API/orchestrator (a per-worker instance
 * provisioned by the `backend` fixture in e2e/fixtures.ts) — no mocked
 * fetches, no component harness standing in for the actual DOM.
 *
 * Producing a rendered message without a real `claude` CLI: the
 * backend fixture sets `AGETOR_CLAUDE_DRIVER=fake` (see the comment there),
 * which makes `spawnAgent`'s claude-code branch return an in-process fake
 * agent (`makeFakeAgent` in `src/bun/agents.ts`) instead of launching a
 * real agent. That fake emits a plain `stdout` chunk — `"fake response to:
 * <prompt>"` — ~5ms after start, which the run panel renders through the
 * generic `RawText` block (`RunPanel.tsx`'s `case "stdout"`), i.e. plain
 * selectable text inside a `[data-evid]` wrapper. `AGETOR_CLAUDE_BIN`
 * points at `/bin/echo` only to satisfy `checkHarness`'s
 * start-task pre-flight probe (which is a separate code path from the driver
 * override and always resolves a claude-shaped binary) — the fake
 * driver never actually spawns it.
 *
 * Selection is simulated by building a `Range` over the rendered text node
 * via `page.evaluate` and adding it to `window.getSelection()`, rather than
 * a pixel-level drag — `selectionchange` fires automatically on `addRange`
 * in Chromium, which opens the box without its focus. What a selection made
 * with the mouse adds has its own test, with a real drag. No pixel or
 * screenshot assertions (WKWebView, the app's real target, renders
 * differently from Chromium) — everything here asserts DOM state: the
 * reply box's `data-quote-open` marker, its field, menu and buttons, the
 * reply cards, what is sent, and the composer textarea's value/caret.
 *
 * `test.describe.configure({ mode: "serial" })` below: the tests share the
 * same worker's backend/DB (per e2e/fixtures.ts), the reply box's default
 * action included, and could race each other without serial mode. `theme.spec.ts` runs
 * as a separate file (its own worker, browser context, and its own headless
 * backend) and never starts a run, so the two specs don't observe each
 * other's state regardless.
 */

test.describe.configure({ mode: "serial" });

interface TaskRow {
  id: string;
  title: string;
}

/** Create a task (isolation "none", a plain non-git temp dir as workdir —
 *  the fake driver never touches the filesystem, so it doesn't need to be a
 *  real repo) and start it. Returns the created task row. Fails loudly (via
 *  `expect`) rather than leaving a silent 400 for a later step to trip on. */
async function createAndStartFakeClaudeTask(
  request: APIRequestContext,
  backend: E2EBackend,
  prompt: string,
): Promise<TaskRow> {
  const auth = { authorization: `Bearer ${backend.apiToken}` };
  const createRes = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth,
    data: { title: prompt, prompt, isolation: "none", workdir: tmpdir() },
  });
  expect(createRes.ok(), `POST /tasks -> ${createRes.status()}: ${await createRes.text()}`).toBeTruthy();
  const task = (await createRes.json()) as TaskRow;

  const startRes = await request.post(`${backend.apiBase}/tasks/${task.id}/start`, {
    headers: auth,
  });
  expect(
    startRes.ok(),
    `POST /tasks/${task.id}/start -> ${startRes.status()}: ${await startRes.text()}`,
  ).toBeTruthy();

  return task;
}

/** The run panel's slide-over `<aside>`. `RunPanel` is mounted after
 *  `NewTaskForm` (whose own `<aside>` sidebar is always present) in
 *  `App.tsx`'s JSX, so once a task is open there are exactly two `<aside>`
 *  elements and the run panel is the later one in DOM order. */
function runPanel(page: Page) {
  return page.locator("aside").last();
}

/** Click a task card by its exact title (cards render `task.title` verbatim,
 *  and the card's `onClick` opens the run panel) and wait for the composer
 *  textarea to mount as proof the panel is open.
 *
 *  `.first()`: `TaskCard` also shows `task.prompt` as a preview line below
 *  the title (`line-clamp-2`), and this test uses the same string for both
 *  title and prompt — so the exact-text match resolves two elements. Either
 *  one bubbles the click up to the same `Card`'s `onClick`, so picking the
 *  first (the `CardTitle`, which renders first in DOM order) is enough. */
async function openTask(page: Page, title: string) {
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  await expect(panel.locator("textarea")).toBeVisible();
  return panel;
}

function quotePill(page: Page) {
  return page.locator("[data-quote-open]");
}

/** Build a native `Range` over the first text node anywhere in the document
 *  whose content includes `needle`, and install it as the window's live
 *  selection — the DOM end-state of a real text-drag, without simulating
 *  pixel-level mouse movement. Returns whether a match was found. */
async function selectTextContaining(page: Page, needle: string): Promise<boolean> {
  return page.evaluate((marker) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (node.textContent && node.textContent.includes(marker)) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const sel = window.getSelection();
        if (!sel) return false;
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
      }
    }
    return false;
  }, needle);
}

test.describe("quote-on-select", () => {
  test("selecting a rendered message shows the reply box; its Quote button, pressed twice, stacks blockquotes in the composer", async ({
    page,
    request,
    backend,
  }) => {
    const prompt = `quote-e2e ${randomUUID()}`;
    await createAndStartFakeClaudeTask(request, backend, prompt);
    // The fake driver's canned reply — see the fake-response comment atop
    // this file. Unique per test via the prompt's uuid — this worker's
    // backend/DB is shared across every test in the file for the whole run
    // (per e2e/fixtures.ts), so if this file gains more tests the uuid keeps
    // the tree-walking text search below from matching another test's task.
    const responseMarker = `fake response to: ${prompt}`;

    await gotoApp(page, backend.bootBase);
    const panel = await openTask(page, prompt);

    // Replayed over the task's unified SSE event stream regardless of
    // whether the (very fast, ~20ms) fake turn already finished before we
    // navigated here.
    await expect(page.getByText(responseMarker)).toBeVisible();

    const textarea = panel.locator("textarea");
    await expect(textarea).toHaveValue("");

    // --- (1) selecting the message text shows the floating reply box -----
    const found1 = await selectTextContaining(page, responseMarker);
    expect(found1, `no text node containing "${responseMarker}" to select`).toBeTruthy();

    const pill = quotePill(page);
    await expect(pill).toBeVisible();
    await expect(pill).toHaveAttribute("data-quote-open", "");
    // Portaled to document.body (not left under RunPanel's transformed
    // `<aside>`) — see QuoteSelectionButton's doc comment on why that
    // matters for `position: fixed` to be viewport-relative.
    expect(await pill.evaluate((el) => el.parentElement === document.body)).toBe(true);

    const pillButton = page.getByRole("button", { name: "Quote", exact: true });
    await expect(pillButton).toBeVisible();

    // --- (2) clicking it inserts a markdown blockquote into the composer -
    await pillButton.click();
    await expect(quotePill(page)).toHaveCount(0);

    const quotedLine = `> ${responseMarker}`;
    const afterFirst = `${quotedLine}\n\n`;
    await expect(textarea).toHaveValue(afterFirst);

    // Caret-before-focus (RunPanel.tsx's handleQuote) both happen inside a
    // requestAnimationFrame callback scheduled the moment the click handler
    // runs — after `toHaveValue` above resolves, `setInput` has definitely
    // committed, but the rAF callback isn't guaranteed to have fired yet
    // (headless Chromium can delay a frame relative to Playwright's own
    // polling cadence). Poll for focus rather than reading state exactly
    // once right after the value settles.
    await expect
      .poll(() => textarea.evaluate((el: HTMLTextAreaElement) => document.activeElement === el))
      .toBe(true);

    const first = await textarea.evaluate((el: HTMLTextAreaElement) => ({
      value: el.value,
      selectionStart: el.selectionStart,
    }));
    expect(first.selectionStart).toBe(first.value.length);

    // --- (3) quoting a second time stacks a second `> ` block below it ---
    const found2 = await selectTextContaining(page, responseMarker);
    expect(found2, `no text node containing "${responseMarker}" to select (second pass)`).toBeTruthy();
    await expect(quotePill(page)).toBeVisible();

    await page.getByRole("button", { name: "Quote", exact: true }).click();
    await expect(quotePill(page)).toHaveCount(0);

    const afterSecond = `${quotedLine}\n\n${quotedLine}\n\n`;
    await expect(textarea).toHaveValue(afterSecond);

    const second = await textarea.evaluate((el: HTMLTextAreaElement) => ({
      value: el.value,
      selectionStart: el.selectionStart,
    }));
    expect(second.selectionStart).toBe(second.value.length);
  });

  const box = (page: Page) => page.getByTestId("reply-box");
  const field = (page: Page) => page.getByTestId("reply-input");
  const cards = (page: Page) => page.getByTestId("reply-card");
  const send = (page: Page) => runPanel(page).getByRole("button", { name: "Send", exact: true });

  /** Opens a task with one answer in it. `sent` collects the body of every message the page sends. */
  async function openAnswered(page: Page, request: APIRequestContext, backend: E2EBackend) {
    const prompt = `reply-e2e ${randomUUID()}`;
    const task = await createAndStartFakeClaudeTask(request, backend, prompt);
    const sent: { line: string; typed?: boolean }[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/runs\/[^/]+\/input$/.test(new URL(r.url()).pathname)) sent.push(r.postDataJSON());
    });
    await gotoApp(page, backend.bootBase);
    const panel = await openTask(page, prompt);
    const answer = `fake response to: ${prompt}`;
    await expect(page.getByText(answer)).toBeVisible();
    // The newest line of the conversation holding `needle`: an older one can be scrolled out of view, where a selection gets no box.
    const select = async (needle = answer) => {
      const found = await page.evaluate((marker) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let last: Node | null = null;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (node.textContent?.includes(marker) && node.parentElement?.closest("[data-evid]")) last = node;
        }
        if (!last) return false;
        const range = document.createRange();
        range.selectNodeContents(last);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        return true;
      }, needle);
      expect(found, `no conversation text containing "${needle}"`).toBe(true);
      await expect(box(page)).toBeVisible();
    };
    return { task, prompt, answer, sent, select, message: panel.getByTestId("send-textarea") };
  }

  test("a written reply becomes a card above the message box, survives a reload, and goes out with the message under its quote", async ({ page, request, backend }) => {
    const { task, prompt, answer, sent, select, message } = await openAnswered(page, request, backend);
    await select();
    await field(page).click();
    // The live selection went to the field; the box stays, and keeps the quote.
    await field(page).pressSequentially("first reply");
    await field(page).press("Shift+Enter");
    await field(page).pressSequentially("on two lines");
    await field(page).press("Enter");
    await expect(box(page)).toHaveCount(0);
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page)).toContainText("on two lines");
    await expect(cards(page)).toContainText("Reply to “fake response to:");
    await expect(message).toHaveValue("");
    await expect(message).toBeFocused();
    await expect(send(page)).toBeEnabled();

    await select();
    await field(page).fill("second reply");
    await page.getByTestId("reply-send").click();
    await expect(cards(page)).toHaveCount(2);
    await cards(page).filter({ hasText: "second reply" }).getByRole("button", { name: "Remove reply" }).click();
    await expect(cards(page)).toHaveCount(1);

    await expect
      .poll(async () => ((await (await request.get(`${backend.apiBase}/tasks/${task.id}`, { headers: { authorization: `Bearer ${backend.apiToken}` } })).json()) as { draft: { replies?: { text: string }[] } | null }).draft?.replies?.map((r) => r.text))
      .toEqual(["first reply\non two lines"]);
    await page.reload();
    await openTask(page, prompt);
    await expect(cards(page)).toHaveCount(1);

    await message.fill("and this too");
    await message.press("Enter");
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0]!.line).toBe(`> ${answer}\n\nfirst reply\non two lines\n\nand this too`);
    expect(sent[0]!.typed).not.toBe(true); // part of it is the agent's words
    await expect(cards(page)).toHaveCount(0);
    await expect(message).toHaveValue("");
  });

  test("the menu sends a reply at once and leaves the message box alone; Default swaps what Enter and Cmd/Ctrl+Enter do", async ({ page, request, backend }) => {
    const { prompt, answer, sent, select, message } = await openAnswered(page, request, backend);
    await message.fill("unfinished");
    await select();
    await field(page).fill("right now");
    await page.getByTestId("reply-menu-button").click();
    await expect(page.getByTestId("reply-menu-default")).toContainText("Add to message");
    await page.getByTestId("reply-menu-send").click();
    await expect.poll(() => sent.map((s) => s.line)).toEqual([`> ${answer}\n\nright now`]);
    await expect(box(page)).toHaveCount(0);
    await expect(cards(page)).toHaveCount(0);
    await expect(message).toHaveValue("unfinished");

    await expect(page.getByText(`fake response to: > ${answer}`)).toBeVisible();
    await select("fake response to: >");
    await field(page).fill("by default");
    await page.getByTestId("reply-menu-button").click();
    await page.getByTestId("reply-menu-default").click();
    await expect(page.getByTestId("reply-menu-default-add")).toHaveAttribute("aria-checked", "true");
    const saved = page.waitForResponse((r) => r.url().endsWith("/preferences/selectionReplyDefault"));
    await page.getByTestId("reply-menu-default-send").click();
    expect((await saved).ok()).toBe(true);
    // Choosing a default does nothing else: the reply is still being written.
    await expect(field(page)).toHaveValue("by default");
    await expect(field(page)).toBeFocused();
    await expect(page.getByRole("button", { name: "Send now" })).toBeVisible();
    await field(page).press("Enter");
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[1]!.line).toMatch(/^> fake response to: > [^]*\n\nby default$/);
    await expect(box(page)).toHaveCount(0);

    // Kept across a launch, with the other action on the other keys.
    await page.reload();
    await openTask(page, prompt);
    await expect(page.getByText("by default").last()).toBeVisible();
    await select("by default");
    await field(page).fill("for later");
    await expect(page.getByRole("button", { name: "Send now" })).toBeVisible();
    await field(page).press("ControlOrMeta+Enter");
    await expect(cards(page)).toHaveText([/for later/]);
    expect(sent.length).toBe(2);
  });

  test("written text outlives a click elsewhere and another tab; Escape drops it and leaves the panel open", async ({ page, request, backend }) => {
    const { prompt, select, message } = await openAnswered(page, request, backend);
    // An empty box goes with a click elsewhere.
    await select();
    await field(page).click();
    await message.click();
    await expect(box(page)).toHaveCount(0);

    await select();
    await field(page).fill("half a thought");
    await message.click();
    await expect(field(page)).toHaveValue("half a thought");
    await runPanel(page).getByRole("tab", { name: "Details" }).click();
    await expect(box(page)).toBeHidden();
    await runPanel(page).getByRole("tab", { name: "Conversation" }).click();
    await expect(field(page)).toBeVisible();
    await expect(field(page)).toHaveValue("half a thought");

    // One layer at a time: the menu, then the box, then the panel.
    await page.getByTestId("reply-menu-button").click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("reply-menu")).toHaveCount(0);
    await expect(field(page)).toHaveValue("half a thought");
    await page.keyboard.press("Escape");
    await expect(box(page)).toHaveCount(0);
    await expect(cards(page)).toHaveCount(0);
    await expect(message).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(runPanel(page)).not.toHaveClass(/translate-x-0/);

    // Out of view, the box is no layer: one Escape closes the panel.
    await openTask(page, prompt);
    await select();
    await field(page).fill("another thought");
    await runPanel(page).getByRole("tab", { name: "Details" }).click();
    await page.keyboard.press("Escape");
    await expect(runPanel(page)).not.toHaveClass(/translate-x-0/);
  });

  /** Where the newest `text` of the conversation is: its middle line, a few pixels in from each end. */
  async function spot(page: Page, text: string) {
    const rect = await page.evaluate((marker) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let last: Node | null = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent?.includes(marker) && node.parentElement?.closest("[data-evid]")) last = node;
      }
      const range = document.createRange();
      range.setStart(last!, last!.textContent!.indexOf(marker));
      range.setEnd(last!, last!.textContent!.indexOf(marker) + marker.length);
      const r = range.getClientRects()[0]!;
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    }, text);
    return { left: rect.left + 1, right: rect.right - 1, y: rect.y };
  }

  const liveSelection = (page: Page) => page.evaluate(() => window.getSelection()!.toString());

  test("a selection made with the mouse puts the caret in the reply field: typing writes the reply, and copying still copies the text", async ({ page, request, backend, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    // An earlier test chose the other default.
    const reset = await request.put(`${backend.apiBase}/preferences/selectionReplyDefault`, { headers: { authorization: `Bearer ${backend.apiToken}` }, data: { value: "add" } });
    expect(reset.ok()).toBe(true);
    const { answer, select, message } = await openAnswered(page, request, backend);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

    // Dragged over: nothing while the button is down, then the box with its field focused.
    const words = await spot(page, "fake response");
    await page.mouse.move(words.left, words.y);
    await page.mouse.down();
    await page.mouse.move(words.right, words.y, { steps: 5 });
    await expect.poll(() => liveSelection(page)).toBe("fake response");
    await expect(box(page)).toHaveCount(0);
    await page.mouse.up();
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(clipboard).toBe("fake response");
    await page.keyboard.type("why fake?");
    // Text selected in the field is the field's own to copy.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(clipboard).toBe("why fake?");
    await page.keyboard.press("Enter");
    await expect(cards(page)).toHaveText([/why fake\?.*fake response/s]);
    await expect(message).toBeFocused();

    // A word by double-click, then the whole line by a third click.
    const word = await spot(page, "response");
    await page.mouse.dblclick(word.left + 5, word.y);
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(async () => (await clipboard()).trim()).toBe("response");
    await message.click();
    await expect(box(page)).toHaveCount(0);
    await page.mouse.click(word.left + 5, word.y, { clickCount: 3 });
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(clipboard).toContain(answer);

    // Shift+click moves the end of the selection, though the field has the focus.
    await message.click();
    await page.mouse.dblclick(words.left + 5, words.y);
    await expect(field(page)).toBeFocused();
    await page.keyboard.down("Shift");
    await page.mouse.click(words.right, words.y);
    await page.keyboard.up("Shift");
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(clipboard).toBe("fake response");

    // The same for one made from right to left: what moves is its left end.
    await message.click();
    const back = await spot(page, "response");
    await page.mouse.move(back.right, back.y);
    await page.mouse.down();
    await page.mouse.move(back.left, back.y, { steps: 5 });
    await page.mouse.up();
    await expect(field(page)).toBeFocused();
    await page.keyboard.down("Shift");
    await page.mouse.click(words.left, words.y);
    await page.keyboard.up("Shift");
    await expect(field(page)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+c");
    await expect.poll(clipboard).toBe("fake response");
    // The copy keeps the formatting the text has here, and the focus comes back.
    const html = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      return item!.types.includes("text/html") ? (await item!.getType("text/html")).text() : "";
    });
    expect(html).toMatch(/white-space:\s*pre-wrap/);
    await expect(field(page)).toBeFocused();

    // Escape closes the box and leaves the text selected, ready to copy.
    await page.keyboard.press("Escape");
    await expect(box(page)).toHaveCount(0);
    expect(await liveSelection(page)).toBe("fake response");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(box(page)).toHaveCount(0);
    await page.mouse.dblclick(words.left + 5, words.y);
    await page.keyboard.down("Shift");
    await page.mouse.click(words.right, words.y);
    await page.keyboard.up("Shift");
    await expect(field(page)).toBeFocused();

    // A right-click finds the text selected, so the system's menu offers Copy; the box is there, without the focus.
    await page.mouse.click(words.left + 5, words.y, { button: "right" });
    await expect.poll(async () => (await liveSelection(page)).trim()).toBe("fake response");
    await expect(box(page)).toBeVisible();
    await expect(field(page)).not.toBeFocused();
    await page.keyboard.press("Escape");
    await expect(box(page)).toHaveCount(0);

    // A selection made without the mouse keeps the focus where it was, also when a button is pressed next.
    await select();
    await expect(field(page)).not.toBeFocused();
    expect(await liveSelection(page)).toBe(answer);
    const tab = (await runPanel(page).getByRole("tab", { name: "Conversation" }).boundingBox())!;
    await page.mouse.click(tab.x + tab.width / 2, tab.y + tab.height / 2);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(field(page).and(page.locator(":focus"))).toHaveCount(0);
  });

  test("a painted selection is emptied before it is dropped, so WebKit does not leave it on screen beside the next one", async ({ page, request, backend }) => {
    const { message } = await openAnswered(page, request, backend);
    // Chromium removes the paint either way, so this looks at the highlight itself: WebKit draws the text again only when its ranges go.
    const painted = () => page.evaluateHandle(() => CSS.highlights.get("agetor-reply"));
    const ranges = (handle: Awaited<ReturnType<typeof painted>>) => handle.evaluate((h) => h?.size);
    const drag = async (text: string) => {
      const at = await spot(page, text);
      await page.mouse.move(at.left, at.y);
      await page.mouse.down();
      await page.mouse.move(at.right, at.y, { steps: 5 });
      await page.mouse.up();
      await expect(field(page)).toBeFocused();
    };
    await drag("fake");
    const first = await painted();
    expect(await ranges(first)).toBe(1);

    // Another selection right after it, then a click elsewhere.
    await drag("response");
    const second = await painted();
    expect(await ranges(first)).toBe(0);
    expect(await ranges(second)).toBe(1);
    await message.click();
    await expect(box(page)).toHaveCount(0);
    expect(await ranges(second)).toBe(0);
    expect(await ranges(await painted())).toBeUndefined();
  });

  test("an empty reply box goes when its text is scrolled out of view, and one with words stays", async ({ page, request, backend }) => {
    const { answer, message } = await openAnswered(page, request, backend);
    // Something to scroll.
    await message.fill(Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n"));
    await message.press("Enter");
    await expect(page.getByText("line 79").last()).toBeVisible();
    const scroll = async (top: number) => page.locator("[data-evid]").first().evaluate((el, to) => {
      let at: HTMLElement | null = el as HTMLElement;
      while (at && !(at.scrollHeight > at.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(at).overflowY))) at = at.parentElement;
      at!.scrollTop = to;
    }, top);
    const pick = async () => {
      await scroll(0);
      await expect(page.getByText(answer, { exact: true }).first()).toBeInViewport();
      const at = (await page.getByText(answer, { exact: true }).first().boundingBox())!;
      await page.mouse.dblclick(at.x + 10, at.y + 8);
      await expect(field(page)).toBeFocused();
    };
    await pick();
    await scroll(100_000);
    await expect(box(page)).toHaveCount(0);
    // Still selected, so it can be copied or extended from there.
    expect((await liveSelection(page)).trim()).toBe("fake");
    await pick();
    await page.keyboard.type("still here");
    await scroll(100_000);
    await expect(field(page)).toHaveValue("still here");
    await expect(field(page)).toBeFocused();
  });
});
