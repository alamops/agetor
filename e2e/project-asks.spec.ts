import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { AgentProfile, Pipeline, Task } from "../src/shared/types.ts";

/**
 * What the agents of a project's tasks ask, answered above the chat with its
 * orchestrator (docs/architecture/crew-lead.md, "What tasks ask"). On a real
 * core with the fake Claude driver.
 */

const ASK = "__agetor_fake_claude_ask__";
const PERMISSION = "__agetor_fake_fx_permission__";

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

async function project(backend: E2EBackend, name: string): Promise<{ crew: Crew; dir: string }> {
  const dir = path.join(backend.dataDir, "e2e-folders", name.toLowerCase());
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "prices.ts"), "export const cents = 100;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  await call(backend, "POST", "/projects", { path: dir, name });
  return { crew: await call<Crew>(backend, "POST", "/crews", { leadOff: false, name, folders: [{ path: dir }] }), dir };
}

async function started(backend: E2EBackend, crew: Crew, dir: string, title: string, more: object): Promise<Task> {
  const made = await call<Task>(backend, "POST", "/tasks", { title, prompt: "x", workdir: dir, isolation: "none", crewId: crew.id, ...more });
  await call(backend, "POST", `/tasks/${made.id}/start`);
  return made;
}

const task = (backend: E2EBackend, id: string) => call<Task>(backend, "GET", `/tasks/${id}`);
const asks = (page: Page): Locator => page.getByTestId("lead-holds").getByTestId("task-ask");
const askOf = (page: Page, title: string): Locator => asks(page).filter({ hasText: `“${title}”` });
const panel = (page: Page): Locator => page.locator("aside[data-run-panel-open]");
const toasts = (page: Page): Locator => page.locator("[data-sonner-toast]").filter({ hasText: "Waiting on you" });
const row = (page: Page, name: string): Locator => page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
const tab = (page: Page, name: string): Locator => page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name });

test.describe("What tasks ask, in the project's chat", () => {
  test.describe.configure({ timeout: 90_000 });

  test("questions of two tasks are answered there, and no other project shows them", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront");
    await project(freshBackend, "Billing");
    const connected = page.waitForResponse((r) => new URL(r.url()).pathname === "/events");
    await gotoApp(page, freshBackend.bootBase);
    await connected;
    await row(page, "Storefront").click();
    await expect(page.getByTestId("project-chat")).toBeVisible();

    const cart = await started(freshBackend, crew, dir, "Fix the cart", { prompt: ASK });
    await expect(askOf(page, "Fix the cart")).toContainText("waits for your answer");
    const footer = await started(freshBackend, crew, dir, "Restyle the footer", { prompt: ASK });
    await expect(asks(page)).toHaveCount(2);
    // What can be answered here needs no toast that leads elsewhere.
    await expect(toasts(page)).toHaveCount(0);

    await row(page, "Billing").click();
    await expect(page.getByTestId("project-chat")).toBeVisible();
    await expect(asks(page)).toHaveCount(0);
    await row(page, "Storefront").click();
    await expect(asks(page)).toHaveCount(2);

    const card = askOf(page, "Fix the cart");
    await card.getByText("Green").click();
    await askOf(page, "Restyle the footer").getByText("Blue").click();
    // An answer to one leaves what was filled in for the other.
    await card.getByRole("button", { name: /Review answers/ }).click();
    await card.getByRole("button", { name: "Submit answers" }).click();
    await expect(card).toHaveCount(0);
    await expect.poll(async () => (await task(freshBackend, cart.id)).column).toBe("review");
    expect((await task(freshBackend, footer.id)).pendingInteractionCount).toBe(1);
    await expect(askOf(page, "Restyle the footer").getByRole("radio", { name: "Blue" })).toBeChecked();
  });

  test("a task that is opened has the card, with what was filled in, and gives it back", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront");
    const made = await started(freshBackend, crew, dir, "Fix the cart", { prompt: ASK });
    await gotoApp(page, freshBackend.bootBase);
    await askOf(page, "Fix the cart").getByText("Green").click();
    await askOf(page, "Fix the cart").getByRole("textbox").fill("A dark one");

    await tab(page, "Setup").click();
    await expect(tab(page, "Conversation").getByRole("img", { name: "Waits for you" })).toBeVisible();
    await tab(page, "Conversation").click();
    await expect(askOf(page, "Fix the cart").getByRole("textbox")).toHaveValue("A dark one");

    await askOf(page, "Fix the cart").getByTestId("task-ask-open").click();
    const card = panel(page).getByTestId("ask-questions-card");
    await expect(card.getByRole("radio", { name: "Green" })).toBeChecked();
    await expect(card.getByRole("textbox")).toHaveValue("A dark one");
    await expect(asks(page)).toHaveCount(0);
    await card.getByText("Red").click();
    await page.keyboard.press("Escape");
    await expect(panel(page)).toHaveCount(0);
    await expect(askOf(page, "Fix the cart").getByRole("radio", { name: "Red" })).toBeChecked();

    // Answered or withdrawn anywhere else, it goes away here.
    await call(freshBackend, "POST", `/runs/${(await task(freshBackend, made.id)).runId}/cancel`);
    await expect(asks(page)).toHaveCount(0);
  });

  test("what comes and goes around the one that is being answered leaves it as it is", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront");
    const cart = await started(freshBackend, crew, dir, "Fix the cart", { prompt: ASK });
    await started(freshBackend, crew, dir, "Restyle the footer", { prompt: ASK });
    await gotoApp(page, freshBackend.bootBase);
    const box = askOf(page, "Restyle the footer").getByRole("textbox");
    await box.click();
    await page.keyboard.type("As it");
    await box.evaluate((el) => { el.dataset.mounted = "once"; });

    await started(freshBackend, crew, dir, "Sort the prices", { prompt: ASK });
    await expect(asks(page)).toHaveCount(3);
    await call(freshBackend, "POST", `/runs/${(await task(freshBackend, cart.id)).runId}/cancel`);
    await expect(asks(page)).toHaveCount(2);
    await expect(box).toBeFocused();
    await expect(box).toBeInViewport();
    await expect(box).toHaveAttribute("data-mounted", "once");
    await page.keyboard.type(" was");
    await expect(box).toHaveValue("As it was");
  });

  test("a permission of a pipeline's step names the step, and is given there", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, "Storefront");
    const profile = await call<AgentProfile>(freshBackend, "POST", "/agent-profiles", {
      name: "Builder", harness: "claude-code", model: "opus-5.5", effort: null, mode: "auto", instructions: "", skills: [],
    });
    const pipeline = await call<Pipeline>(freshBackend, "POST", "/pipelines", {
      name: "Bug fix",
      graph: { steps: [{ id: "s1", name: "Build", instructions: PERMISSION, agentProfileId: profile.id, position: { x: 0, y: 0 } }], edges: [], startStepId: "s1" },
    });
    const made = await started(freshBackend, crew, dir, "Fix the cart", { pipelineId: pipeline.id });
    await gotoApp(page, freshBackend.bootBase);
    const ask = askOf(page, "Fix the cart");
    await expect(ask).toContainText("waits for your answer, at its step Build");
    await ask.getByTestId("permission-card").locator('[data-testid^="permission-option-"]').first().click();
    await expect(asks(page)).toHaveCount(0);
    await expect.poll(async () => (await task(freshBackend, made.id)).pendingInteractionCount).toBe(0);
  });
});
