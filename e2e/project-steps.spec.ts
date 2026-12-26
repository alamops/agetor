import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend } from "./fixtures";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { AgentProfile, Pipeline, Task } from "../src/shared/types.ts";

/**
 * Steps a project's orchestrator puts together for one task, and Save as
 * pipeline (docs/architecture/crew-lead.md, "Steps of its own"). On a real core
 * with the fake Claude driver.
 */

const HANDOFF = "__agetor_fake_claude_handoff__:done";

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

const agent = (backend: E2EBackend, name: string) =>
  call<AgentProfile>(backend, "POST", "/agent-profiles", { name, harness: "claude-code", model: "opus-5.5", effort: null, mode: "auto", instructions: "", skills: [] });

test("steps put together for a task stand under its card and can be kept as a pipeline", async ({ page, freshBackend }) => {
  test.setTimeout(90_000);
  const dir = path.join(freshBackend.dataDir, "e2e-folders", "storefront");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "prices.ts"), "export const cents = 100;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  await call(freshBackend, "POST", "/projects", { path: dir, name: "storefront" });
  const [looker, builder] = [await agent(freshBackend, "Investigator"), await agent(freshBackend, "Builder")];
  const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: dir }], agents: [{ profileId: looker.id }, { profileId: builder.id }] });
  await gotoApp(page, freshBackend.bootBase);
  const project = page.getByRole("tablist", { name: "Project" });

  await project.getByRole("tab", { name: "Settings" }).click();
  await page.getByTestId("project-custom-ask").click();
  await expect.poll(async () => (await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).customPipelines).toBe("ask");
  await project.getByRole("tab", { name: "Conversation" }).click();

  const steps = [
    { name: "Read the cart", agentId: looker.id, instructions: `Find where prices are rounded. ${HANDOFF}`, after: [] },
    { name: "Read the invoices", agentId: looker.id, instructions: HANDOFF, after: [] },
    { name: "Fix the rounding", agentId: builder.id, instructions: HANDOFF, after: ["Read the cart", "Read the invoices"] },
    { name: "Look at the fix", review: true, instructions: "Is every total right?" },
  ];
  const chat = page.getByTestId("project-chat");
  const ask = { key: "k1", title: "Fix the wrong totals", brief: "Totals are off by a cent.", reason: "Two places can be the cause.", repositories: [{ path: dir }], steps };
  await chat.getByTestId("send-textarea").fill(`__agetor_fake_claude_tool__[start_task:${JSON.stringify(ask)}]`);
  await chat.getByTestId("send-textarea").press("Enter");

  const own = chat.getByTestId("own-steps");
  await expect(own.locator("ol > li")).toHaveCount(3, { timeout: 20_000 });
  await expect(own.locator("ol > li").first()).toContainText("Read the invoices · Investigator");
  await expect(own.locator("ol > li").last()).toContainText("Look at the fix · you review");
  await own.getByText("Read the cart").click();
  await expect(own.getByText("Find where prices are rounded.")).toBeVisible();
  const made = (await call<Task[]>(freshBackend, "GET", "/tasks")).find((t) => t.title === ask.title)!;
  expect(made).toMatchObject({ column: "backlog", crewHeld: "custom" });

  await own.getByTestId("own-steps-save").click();
  const dialog = page.getByRole("dialog", { name: "Save as pipeline" });
  await expect(dialog.getByTestId("own-steps-name")).toHaveValue(ask.title);
  await expect(dialog.getByTestId("own-steps-purpose")).toHaveValue(ask.reason);
  await dialog.getByTestId("own-steps-name").fill("Wrong numbers");
  await dialog.getByTestId("own-steps-purpose").fill("For totals that are wrong.");
  await dialog.getByTestId("own-steps-confirm").click();
  await expect(dialog).toHaveCount(0);
  await expect(own.getByTestId("own-steps-saved")).toHaveText("Saved as Wrong numbers");
  const [pipeline] = await call<Pipeline[]>(freshBackend, "GET", "/pipelines");
  expect(pipeline).toMatchObject({ name: "Wrong numbers", purpose: "For totals that are wrong.", graph: { startStepId: "step-1", startWith: ["step-2"] } });
  expect((await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).pipelines.map((p) => p.pipelineId)).toEqual([pipeline!.id]);

  // Run is the OK that it waited for. The two readers work side by side, then the fix, then the user.
  await chat.getByTestId("chat-task").getByRole("button", { name: "Run", exact: true }).click();
  const review = page.getByTestId("lead-review");
  await expect(review).toContainText("“Fix the wrong totals” waits for you at Look at the fix", { timeout: 30_000 });
  await review.getByRole("button", { name: "Review" }).click();
  await expect(page.getByTestId("pipeline-run-actions").getByTestId("own-steps-saved")).toBeVisible();
});
