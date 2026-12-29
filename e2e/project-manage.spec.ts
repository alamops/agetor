import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { AgentProfile, Pipeline, Task } from "../src/shared/types.ts";

/**
 * What a project's orchestrator does with its tasks, and what of it waits for
 * the user above the chat (docs/architecture/crew-lead.md, "Managing tasks").
 * On a real core with the fake Claude driver.
 */

const TOOL = "__agetor_fake_claude_tool__";
const HANDOFF = "__agetor_fake_claude_handoff__";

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

async function project(backend: E2EBackend, more: Record<string, unknown> = {}): Promise<{ crew: Crew; dir: string }> {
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

/** A pipeline of a step, a review of it, and a step after that. */
async function reviewedPipeline(backend: E2EBackend): Promise<Pipeline> {
  const profile = await call<AgentProfile>(backend, "POST", "/agent-profiles", {
    name: "Builder", harness: "claude-code", model: "opus-5.5", effort: null, mode: "auto", instructions: "", skills: [],
  });
  const step = (id: string, name: string, x: number, more: object) => ({ id, name, instructions: "", position: { x, y: 0 }, ...more });
  return call<Pipeline>(backend, "POST", "/pipelines", {
    name: "Bug fix",
    graph: {
      steps: [step("s1", "Fix", 0, { agentProfileId: profile.id }), step("gate", "Look at it", 300, { type: "human", agentProfileId: null }), step("s2", "Ship", 600, { agentProfileId: profile.id })],
      edges: [{ id: "e1", from: "s1", to: "gate" }, { id: "e2", from: "gate", to: "s2" }],
      startStepId: "s1",
    },
  });
}

const chat = (page: Page): Locator => page.getByTestId("project-chat");
const say = async (page: Page, text: string) => {
  await chat(page).getByTestId("send-textarea").fill(text);
  await chat(page).getByTestId("send-textarea").press("Enter");
};
const tool = (name: string, args: unknown) => `${TOOL}[${name}:${JSON.stringify(args)}]`;
const task = (backend: E2EBackend, id: string) => call<Task>(backend, "GET", `/tasks/${id}`);

test.describe("An orchestrator that manages its tasks", () => {
  test.describe.configure({ timeout: 90_000 });

  test("a message to a finished task waits above the chat, word for word, until the user sends it", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, { autonomy: "propose" });
    const made = await call<Task>(freshBackend, "POST", "/tasks", { title: "Fix the prices", prompt: "x", workdir: dir, isolation: "none", crewId: crew.id });
    await call(freshBackend, "POST", `/tasks/${made.id}/start`);
    await expect.poll(async () => (await task(freshBackend, made.id)).column).toBe("review");
    await gotoApp(page, freshBackend.bootBase);

    await say(page, tool("message_task", { taskId: made.id, message: "Use cents everywhere.\nAlso in the footer." }));
    const card = page.getByTestId("lead-action");
    await expect(card).toContainText("The orchestrator wants to write to “Fix the prices”");
    await expect(card.getByTestId("lead-action-text")).toHaveText("Use cents everywhere.\nAlso in the footer.");
    await expect(card).toContainText("It asks because in this project you decide when an agent goes to work.");
    await expect(page.getByTestId("project-row").getByRole("img", { name: "Waits for you" })).toBeVisible();

    await card.getByRole("button", { name: "Don't" }).click();
    await expect(card).toHaveCount(0);
    await expect(chat(page)).toContainText("the user said no to the message to it", { timeout: 20_000 });

    await say(page, tool("message_task", { taskId: made.id, message: "Use cents." }));
    await card.getByRole("button", { name: "Send" }).click();
    await expect(card).toHaveCount(0);
    await page.getByTestId("tasks-panel").locator(`[data-task-id="${made.id}"]`).click();
    await expect(page.getByTestId("task-panel-header")).toContainText("Fix the prices");
    await expect(page.getByText("The orchestrator of the project sent this message.")).toBeVisible();
  });

  test("a review waits above the chat, until its pipeline's reviews are handed to the orchestrator", async ({ page, freshBackend }) => {
    const pipeline = await reviewedPipeline(freshBackend);
    const { crew, dir } = await project(freshBackend, { pipelines: [{ pipelineId: pipeline.id }] });
    await gotoApp(page, freshBackend.bootBase);
    const start = (key: string, title: string) =>
      say(page, tool("start_task", { key, title, brief: HANDOFF, reason: "One clear bug.", repositories: [{ path: dir }], pipelineId: pipeline.id }));

    await start("k1", "Fix the prices");
    const review = page.getByTestId("lead-review");
    await expect(review).toContainText("“Fix the prices” waits for you at Look at it", { timeout: 20_000 });
    // It is on the screen, so no toast says it too, over its buttons.
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: "Pipeline needs your review" })).toHaveCount(0);
    await review.getByRole("button", { name: "Accept" }).click();
    await expect(review).toHaveCount(0);
    await expect(page.getByTestId("task-group-review")).toContainText("Fix the prices", { timeout: 20_000 });

    await page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name: "Setup" }).click();
    await page.getByTestId("project-pipelines").getByRole("button", { name: /Bug fix/ }).first().click();
    await expect(page.getByTestId("attach-stops")).toContainText("You review: Look at it");
    await page.getByTestId("attach-lead-reviews").click();
    await expect(page.getByTestId("attach-stops")).toHaveCount(0);
    await page.getByTestId("attach-save").click();
    await expect.poll(async () => (await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).pipelines[0]?.leadReviews).toBe(true);
    await page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name: "Conversation" }).click();

    await start("k2", "Add a coupon");
    await expect(chat(page)).toContainText("waits for a review by the orchestrator", { timeout: 20_000 });
    await expect(review).toHaveCount(0);
    const second = (await call<Task[]>(freshBackend, "GET", "/tasks")).find((t) => t.title === "Add a coupon")!;
    await say(page, tool("decide_review", { taskId: second.id, decision: "accept" }));
    await expect(chat(page)).toContainText("The review is accepted and the pipeline goes on.");
    await expect.poll(async () => (await task(freshBackend, second.id)).pipelineRun?.status, { timeout: 20_000 }).toBe("done");
  });
});
