import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { Task } from "../src/shared/types.ts";

/**
 * How far a project's orchestrator goes by itself (docs/architecture/crew-lead.md):
 * tasks that start alone, what holds them, and Stop all. On a real core with
 * the fake Claude driver.
 */

const TOOL = "__agetor_fake_claude_tool__";
/** A turn that ends when it is stopped. */
const HANG = "__agetor_fake_helper_hang__";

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

async function project(backend: E2EBackend, more: Partial<Crew> = {}): Promise<{ crew: Crew; dir: string }> {
  const dir = path.join(backend.dataDir, "e2e-folders", "storefront");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "prices.ts"), "export const cents = 100;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  await call(backend, "POST", "/projects", { path: dir, name: "storefront" });
  return { crew: await call<Crew>(backend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: dir }], ...more }), dir };
}

const start = (dir: string, key: string, title: string, brief = "Do it.") =>
  `${TOOL}[start_task:${JSON.stringify({ key, title, brief, reason: "One clear job.", repositories: [{ path: dir }] })}]`;

const chat = (page: Page): Locator => page.getByTestId("project-chat");
const say = async (page: Page, text: string) => {
  await chat(page).getByTestId("send-textarea").fill(text);
  await chat(page).getByTestId("send-textarea").press("Enter");
};
const inPanel = (page: Page, title: string): Locator => page.getByTestId("tasks-panel").locator("[data-task-id]").filter({ hasText: title });
const tab = (page: Page, name: string) => page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name }).click();

test.describe("An orchestrator that works by itself", () => {
  test.describe.configure({ timeout: 90_000 });

  test("tasks start alone up to the limit, and Stop all ends them until the user writes", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend);
    await gotoApp(page, freshBackend.bootBase);
    await expect(chat(page).getByTestId("project-chat-empty")).toContainText("starts a task for each piece of work");

    await tab(page, "Settings");
    await expect(page.getByTestId("project-autonomy-run")).toHaveAttribute("aria-checked", "true");
    await page.getByTestId("project-max-starts").fill("1");
    await page.getByTestId("project-max-starts").press("Enter");
    await expect.poll(async () => (await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).maxStarts).toBe(1);
    await tab(page, "Conversation");

    await expect(page.getByTestId("project-stop-all")).toHaveCount(0);
    await say(page, `${start(dir, "k1", "Fix the prices", HANG)} ${start(dir, "k2", "Add a coupon")}`);
    await expect(page.getByTestId("task-group-running").locator("[data-task-id]")).toContainText("Fix the prices");
    await expect(chat(page).getByTestId("lead-starts")).toHaveText("1 of 1 started");
    await expect(inPanel(page, "Add a coupon").getByTestId("task-card-held")).toHaveText("Waits for your OK");

    await page.getByTestId("project-stop-all").click();
    await page.getByRole("dialog").getByRole("button", { name: "Stop all" }).click();
    await expect(page.getByTestId("lead-paused")).toBeVisible();
    await expect(page.getByTestId("task-group-ready").locator("[data-task-id]")).toContainText("Fix the prices");
    await expect(page.getByTestId("project-stop-all")).toHaveCount(0);

    await say(page, "Go on.");
    await expect(page.getByTestId("lead-paused")).toHaveCount(0);
    await expect(chat(page).getByTestId("lead-starts")).toHaveCount(0);
    // Pressing Run is the OK.
    await inPanel(page, "Add a coupon").getByRole("button", { name: "Run" }).click();
    await expect(inPanel(page, "Add a coupon").getByTestId("task-card-held")).toHaveCount(0);
    await expect(page.getByTestId("task-group-review")).toContainText("Add a coupon", { timeout: 20_000 });
  });

  test("text from outside holds what comes after it until the user trusts it", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend);
    execFileSync("git", ["remote", "add", "hub", "https://github.com/acme/storefront.git"], { cwd: dir });
    // A task about an issue: what it writes counts as text from outside.
    const issue = "https://github.com/acme/storefront/issues/7";
    const task = await call<Task>(freshBackend, "POST", "/tasks", { title: "Answer the issue", prompt: "x", workdir: dir, isolation: "none", crewId: crew.id, issueUrl: issue });
    await gotoApp(page, freshBackend.bootBase);

    await say(page, `${TOOL}[read_task:${JSON.stringify({ taskId: task.id })}] ${start(dir, "k1", "Fix the prices")}`);
    const notice = page.getByTestId("lead-outside");
    await expect(notice).toContainText('What the task "Answer the issue" writes', { timeout: 20_000 });
    await expect(inPanel(page, "Fix the prices").getByTestId("task-card-held")).toBeVisible();

    await notice.getByRole("button", { name: "Trust it" }).click();
    await expect(notice).toHaveCount(0);
    await expect(page.getByTestId("task-group-review")).toContainText("Fix the prices", { timeout: 20_000 });
  });
});
