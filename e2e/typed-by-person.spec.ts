import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, selectProject } from "./helpers";
import { openNewTask, backlogButton, fillNewTask, } from "./launch-helpers";

/**
 * Which messages the webview sends as typed by the person (docs/architecture/agent-host.md, "Who typed a message"): text a
 * button put in the box (a quote, a past message, a saved prompt) is not the person's, also after the panel was closed and
 * the draft came back from the server. Asserts the bodies the real UI sends.
 */

const auth = (b: E2EBackend) => ({ authorization: `Bearer ${b.apiToken}` });

async function post<T>(backend: E2EBackend, route: string, body: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, { method: "POST", headers: { ...auth(backend), "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`POST ${route} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

async function openTask(page: Page, title: string): Promise<Locator> {
  await page.getByText(title, { exact: true }).first().click();
  const box = page.getByTestId("send-textarea");
  await expect(box).toBeVisible();
  return box;
}

/** Press Enter in the box and return the body of the send, once the box is empty again. `typed` is absent when it is not claimed. */
async function send(page: Page, box: Locator): Promise<{ line: string; typed?: boolean }> {
  const request = page.waitForRequest((r) => r.method() === "POST" && /\/runs\/[^/]+\/input$/.test(r.url()));
  await box.press("Enter");
  const body = (await request).postDataJSON() as { line: string; typed?: boolean };
  await expect(box).toHaveValue("", { timeout: 20_000 });
  await expect(box).toBeEnabled({ timeout: 20_000 });
  return body;
}

test.describe.configure({ timeout: 120_000 }); // many sends and a reload

async function startedTask(backend: E2EBackend, title: string): Promise<{ id: string }> {
  const task = await post<{ id: string }>(backend, "/tasks", { title, prompt: "first message", isolation: "none", workdir: tmpdir() });
  await post(backend, `/tasks/${task.id}/start`, {});
  return task;
}

test("a message that holds text a button inserted is not sent as typed", async ({ page, backend }) => {
  const title = `authorship-e2e ${randomUUID()}`;
  await startedTask(backend, title);

  // The in-process fake driver leaves every message in the queue list, which would cover the transcript at the default height.
  await page.setViewportSize({ width: 1280, height: 1400 });
  await gotoApp(page, backend.bootBase);
  // Each of those rows keeps a spinner, and a headless browser without a GPU spends its time drawing them.
  await page.addStyleTag({ content: "*, *::before, *::after { animation: none !important; }" });
  const box = await openTask(page, title);
  await expect(page.getByText("fake response to: first message")).toBeVisible();

  await box.fill("I typed this");
  expect(await send(page, box)).toEqual({ line: "I typed this", typed: true });

  // a past message
  await page.getByTestId("message-history-trigger").click();
  await page.getByTestId("message-history-item").filter({ hasText: "I typed this" }).first().click();
  await expect(box).toHaveValue("I typed this");
  expect((await send(page, box)).typed).toBeUndefined();

  // emptying the box ends it
  await page.getByTestId("message-history-trigger").click();
  await page.getByTestId("message-history-item").filter({ hasText: "I typed this" }).first().click();
  await expect(box).toHaveValue("I typed this");
  await box.fill("");
  await box.fill("typed after clearing");
  expect((await send(page, box)).typed).toBe(true);

  // a quote, of the newest reply (a selection scrolled out of view gets no Quote button)
  await expect(page.getByText("fake response to: typed after clearing")).toBeVisible();
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.includes("fake response to: typed after clearing")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      return;
    }
  });
  await page.getByRole("button", { name: "Quote", exact: true }).click();
  await expect(box).toHaveValue(/^> .*fake response to: typed after clearing/);
  await expect(box).toBeFocused();
  await box.press("ControlOrMeta+ArrowDown");
  await box.pressSequentially("what is this?");
  expect((await send(page, box)).typed).toBeUndefined();

  await box.fill("typed again");
  expect((await send(page, box)).typed).toBe(true);
});

test("a draft with a saved prompt in it is still not sent as typed after a reload", async ({ page, backend }) => {
  const title = `authorship-e2e ${randomUUID()}`;
  const snippet = `snippet${randomUUID().slice(0, 8)}`;
  await post(backend, "/saved-prompts", { name: snippet, content: "text of a saved prompt" });
  const task = await startedTask(backend, title);

  await gotoApp(page, backend.bootBase);
  let box = await openTask(page, title);

  // a saved prompt picked from the `/` menu, with words added to it
  await box.pressSequentially(`/${snippet}`);
  await page.getByTestId("slash-autocomplete").getByText(snippet).click();
  await expect(box).toHaveValue("text of a saved prompt ");
  await expect(box).toBeFocused(); // the insert moves the caret to the end a frame later
  const saved = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith(`/tasks/${task.id}/draft`) && r.request().postData()?.includes("and mine") === true);
  await box.press("End");
  await box.pressSequentially("and mine");
  expect((await saved).request().postDataJSON()).toMatchObject({ text: "text of a saved prompt and mine", inserted: true });
  await page.goto("about:blank"); // the same address again would not load the page anew
  await gotoApp(page, backend.bootBase);
  box = await openTask(page, title);
  await expect(box).toHaveValue("text of a saved prompt and mine");
  expect(await send(page, box)).toEqual({ line: "text of a saved prompt and mine" });
});

test("New Task: a prompt with a saved prompt in it is not sent as typed, and the next one is", async ({ page, freshBackend }) => {
  const projectName = `authorship-${randomUUID().slice(0, 8)}`;
  const snippet = `snippet${randomUUID().slice(0, 8)}`;
  await post(freshBackend, "/projects", { path: mkdtempSync(path.join(tmpdir(), "agetor-e2e-authorship-")), name: projectName });
  await post(freshBackend, "/saved-prompts", { name: snippet, content: "text of a saved prompt" });
  await gotoApp(page, freshBackend.bootBase);
  const panel = await openNewTask(page);
  await selectProject(page, panel, projectName);

  const create = async (): Promise<{ prompt: string; promptTyped?: boolean }> => {
  await openNewTask(page);
    const request = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/tasks"));
    await expect(backlogButton(panel)).toBeEnabled();
    await backlogButton(panel).click();
    return (await request).postDataJSON() as { prompt: string; promptTyped?: boolean };
  };

  await fillNewTask(page, { title: "with a snippet", prompt: "mine, then " });
  await panel.getByTestId("extension-picker-trigger").click();
  await page.getByTestId("extension-picker-popover").getByText(snippet).click();
  const first = await create();
  expect(first.prompt).toContain("text of a saved prompt");
  expect(first.promptTyped).toBe(false);

  await fillNewTask(page, { title: "typed", prompt: "all mine" });
  expect(await create()).toMatchObject({ prompt: "all mine", promptTyped: true });
});
