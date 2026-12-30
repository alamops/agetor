import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { fillNewTask, newTaskPanel } from "./launch-helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { Task } from "../src/shared/types.ts";

/**
 * A project without its orchestrator, which works on a board
 * (docs/architecture/crews.md#the-board). Moving a card with the keyboard is in
 * board-keyboard.spec.ts.
 */

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

/** A project with one folder, which is no Git repository. */
async function project(backend: E2EBackend, name: string, more: object = {}): Promise<{ crew: Crew; dir: string }> {
  const dir = path.join(backend.dataDir, "e2e-folders", name.toLowerCase());
  mkdirSync(dir, { recursive: true });
  await call(backend, "POST", "/projects", { path: dir, name });
  return { crew: await call<Crew>(backend, "POST", "/crews", { leadOff: false, name, folders: [{ path: dir }], ...more }), dir };
}

const task = (backend: E2EBackend, title: string, workdir: string, crewId?: string) =>
  call<Task>(backend, "POST", "/tasks", { title, prompt: "p", workdir, isolation: "none", ...(crewId ? { crewId } : {}) });

const board = (page: Page): Locator => page.getByTestId("project-board");
const column = (page: Page, id: string): Locator => page.getByTestId(`board-column-${id}`);
const row = (page: Page, name: string): Locator => page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
const tab = (page: Page, name: string): Locator => page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name });

/** Drags with the mouse, in steps: a card is held only after it moved a little. */
async function dragTo(page: Page, card: Locator, to: Locator): Promise<void> {
  const from = (await card.locator("[data-part=title]").boundingBox())!;
  const target = (await to.boundingBox())!;
  await page.mouse.move(from.x + 8, from.y + 6);
  await page.mouse.down();
  await page.mouse.move(from.x + 30, from.y + 20, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + 40, { steps: 12 });
  await page.mouse.up();
  // dnd-kit swallows every click for 50 ms after a drop.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 60)));
}

test.describe("A project's board", () => {
  test.describe.configure({ timeout: 90_000 });

  test("turning the orchestrator off brings the board, and turning it on brings the chat back", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront");
    const made = await task(freshBackend, "Add gift cards", dir, crew.id);
    await gotoApp(page, freshBackend.bootBase);
    const chat = page.getByTestId("project-chat");
    await chat.getByTestId("send-textarea").fill("Hello there");
    await chat.getByTestId("send-textarea").press("Enter");
    await expect(chat.getByTestId("transcript-log")).toContainText("Hello there");
    await expect(page.getByTestId("tasks-panel")).toBeVisible();

    await tab(page, "Setup").click();
    const orchestrator = page.getByTestId("project-orchestrator");
    await expect(orchestrator).toBeChecked();
    await orchestrator.click();
    await expect(orchestrator).not.toBeChecked();
    await tab(page, "Board").click();
    await expect(chat).toHaveCount(0);
    // The board has the tasks, so the panel on the right is gone.
    await expect(page.getByTestId("tasks-panel")).toHaveCount(0);
    await expect(board(page).getByRole("heading", { level: 2 })).toHaveText(["Backlog", "Ready", "Running", "Blocked", "Review", "Done"]);
    const card = board(page).locator(`[data-task-id="${made.id}"]`);
    await expect(column(page, "backlog").locator("[data-task-id]")).toHaveCount(1);

    await dragTo(page, card, column(page, "running"));
    await expect(column(page, "running").locator("[data-task-id]")).toHaveCount(1);
    await expect.poll(async () => (await call<Task>(freshBackend, "GET", `/tasks/${made.id}`)).column).toBe("running");
    // Letting go of it was no press: its panel stayed closed.
    await expect(page.getByTestId("task-panel-header")).toHaveCount(0);

    await tab(page, "Setup").click();
    await orchestrator.click();
    await tab(page, "Conversation").click();
    await expect(chat.getByTestId("transcript-log")).toContainText("Hello there");
    await expect(page.getByTestId("tasks-panel").locator(`[data-task-id="${made.id}"]`)).toBeVisible();
  });

  test("New task and the filters work on the board", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront", { leadOff: true });
    await task(freshBackend, "Add gift cards", dir, crew.id);
    await task(freshBackend, "Update packages", dir, crew.id);
    await gotoApp(page, freshBackend.bootBase);
    await expect(page.getByTestId("tasks-count")).toHaveText("2 tasks");

    // The form takes the panel's place, and leaves with it.
    await page.getByTestId("tasks-new").click();
    await expect(newTaskPanel(page)).toBeVisible();
    await fillNewTask(page, { title: "Fix guest checkout", prompt: "p" });
    await newTaskPanel(page).getByRole("button", { name: /^Add to backlog/ }).click();
    await expect(page.getByTestId("tasks-panel")).toHaveCount(0);
    await expect(column(page, "backlog").locator("[data-task-id]")).toHaveCount(3);

    await page.keyboard.press("ControlOrMeta+f");
    const search = page.getByRole("textbox", { name: "Search tasks" });
    await expect(search).toBeFocused();
    await search.fill("gift");
    await expect(page.getByTestId("tasks-count")).toHaveText("1 of 3");
    await expect(board(page).locator("[data-task-id]")).toHaveCount(1);
    await search.fill("");

    await page.getByRole("button", { name: "All statuses" }).click();
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(board(page).getByRole("heading", { level: 2 })).toHaveText(["Review"]);
  });

  test("Settings say what a new project starts with, and Earlier tasks goes by it too", async ({ page, freshBackend }) => {
    await call(freshBackend, "PUT", "/preferences/newProjectOrchestrator", { value: "on" });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const standard = page.getByTestId("new-project-orchestrator");
    await expect(standard).toBeChecked();
    await standard.click();
    await page.keyboard.press("Escape");
    await expect(standard).toHaveCount(0);

    await page.getByTestId("new-project").click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    await expect(dialog.getByTestId("project-orchestrator")).not.toBeChecked();
    await dialog.getByTestId("project-name").fill("Storefront");
    await dialog.getByTestId("create-project").click();
    await expect(tab(page, "Board")).toBeVisible();
    await expect(board(page)).toBeVisible();
    expect((await call<Crew[]>(freshBackend, "GET", "/crews"))[0]).toMatchObject({ name: "Storefront", leadOff: true });

    const dir = path.join(freshBackend.dataDir, "e2e-folders", "loose");
    mkdirSync(dir, { recursive: true });
    await task(freshBackend, "From before", dir);
    await row(page, "Earlier tasks").click();
    await expect(board(page).locator("[data-task-id]")).toHaveText(/From before/);
  });
});
