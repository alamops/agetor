import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { type GitHubStub, startGitHubStub, type StubRoute } from "./github-stub";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { Task } from "../src/shared/types.ts";

/**
 * "Chat about it" on the cards that wait for the user
 * (docs/architecture/run-panel.md, "Chat about a card"). On a real core with
 * the fake Claude driver and a stub of GitHub.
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

const PULL = "https://github.com/acme/shop/pull/790";
const HOST: StubRoute[] = [
  { path: "/user", body: { login: "me" } },
  { path: "/repos/acme/shop", body: { private: true, default_branch: "main" } },
  { path: /\/collaborators\//, body: { permission: "write" } },
  {
    path: "/repos/acme/shop/pulls/790", method: "GET",
    body: {
      number: 790, title: "A note downloads as a PDF", state: "open", html_url: PULL, user: { login: "me" }, assignees: [], labels: [], comments: 0, draft: false,
      merged: false, merged_at: null, mergeable: true, mergeable_state: "clean", body: "", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-02T00:00:00Z", closed_at: null,
      head: { ref: "pdf", sha: "a".repeat(40), repo: { full_name: "acme/shop" } }, base: { ref: "main", sha: "b".repeat(40), repo: { full_name: "acme/shop" } },
    },
  },
];

async function project(backend: E2EBackend): Promise<{ crew: Crew; dir: string }> {
  const dir = path.join(backend.dataDir, "e2e-folders", "shop");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "prices.ts"), "export const cents = 100;\n");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  git("remote", "add", "origin", "https://github.com/acme/shop.git");
  await call(backend, "POST", "/projects", { path: dir, name: "shop" });
  return { crew: await call<Crew>(backend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: dir }] }), dir };
}

const chat = (page: Page): Locator => page.getByTestId("project-chat");
const panel = (page: Page): Locator => page.locator("aside[data-run-panel-open]");
const box = (inside: Locator): Locator => inside.getByTestId("send-textarea");
const quote = (inside: Locator): Locator => inside.getByTestId("reply-card-quote");

/** What the user said in a conversation, as the agent got it, the newest first. */
async function said(backend: E2EBackend, taskId: string): Promise<string[]> {
  const { messages } = await call<{ messages: { taskId: string; text: string }[] }>(backend, "GET", `/tasks/${taskId}/messages/history`);
  return messages.flatMap((m) => (m.taskId === taskId ? [m.text] : []));
}

test.describe("Chat about it", () => {
  test.describe.configure({ timeout: 90_000 });
  let stub: GitHubStub;
  test.beforeEach(async ({ freshBackend }) => {
    stub = await startGitHubStub(freshBackend.githubStubPort, HOST);
  });
  test.afterEach(() => stub.close());

  test("a merge the orchestrator asks for is quoted in the message to it, and still waits", async ({ page, freshBackend }) => {
    await project(freshBackend);
    await gotoApp(page, freshBackend.bootBase);
    await box(chat(page)).fill(`__agetor_fake_claude_tool__[git_act:${JSON.stringify({ action: "merge", number: 790, method: "merge" })}]`);
    await box(chat(page)).press("Enter");
    const card = page.getByTestId("git-action");
    await expect(card).toContainText("wants to merge pull request 790 of acme/shop");

    await card.getByTestId("chat-about").click();
    await expect(box(chat(page))).toBeFocused();
    await expect(quote(chat(page))).toContainText("The orchestrator wants to merge pull request 790 of acme/shop");
    // The quote alone is no message, and a second press quotes it no second time.
    await expect(chat(page).getByRole("button", { name: "Send", exact: true })).toBeDisabled();
    await card.getByTestId("chat-about").click();
    await expect(quote(chat(page))).toHaveCount(1);
    await expect(box(chat(page))).toBeFocused();

    await page.keyboard.type("Is it tested?");
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, "1-quoted.png") });
    await page.keyboard.press("Enter");
    await expect(quote(chat(page))).toHaveCount(0);
    await expect(box(chat(page))).toHaveValue("");
    const lead = (await call<Task[]>(freshBackend, "GET", "/tasks")).find((t) => t.crewLeadOf)!;
    await expect.poll(async () => (await said(freshBackend, lead.id)).some((m) => m.endsWith(
      "> The orchestrator wants to merge pull request 790 of acme/shop\n> https://github.com/acme/shop/pull/790\n> Into: main\n> Method: merge\n\nIs it tested?",
    ))).toBe(true);
    await expect(card).toBeVisible();
  });

  test("what a task asks is talked about with the orchestrator, or in the task, where sending says no to it", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend);
    const made = await call<Task>(freshBackend, "POST", "/tasks", { title: "Fix the cart", prompt: "__agetor_fake_claude_ask__", workdir: dir, isolation: "none", crewId: crew.id });
    await call(freshBackend, "POST", `/tasks/${made.id}/start`);
    await gotoApp(page, freshBackend.bootBase);
    const ask = page.getByTestId("lead-holds").getByTestId("task-ask");
    await ask.getByTestId("chat-about").click();
    await expect(box(chat(page))).toBeFocused();
    await expect(quote(chat(page))).toContainText("“Fix the cart” asks something");
    await expect(chat(page)).toContainText("does not answer the card");

    await ask.getByTestId("task-ask-open").click();
    const card = panel(page).getByTestId("ask-questions-card");
    await card.getByTestId("chat-about").click();
    await expect(box(panel(page))).toBeFocused();
    await expect(panel(page)).toContainText("Sending says no to this for now");
    await page.keyboard.type("What do you need it for?");
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, "2-task.png") });
    await page.keyboard.press("Enter");
    await expect(card).toHaveCount(0);
    await expect.poll(async () => (await said(freshBackend, made.id)).at(0) ?? "").toMatch(/^> [\s\S]+\n\nWhat do you need it for\?$/);
    expect((await call<Task>(freshBackend, "GET", `/tasks/${made.id}`)).pendingInteractionCount).toBe(0);
  });

  test("an agent that takes no message while it waits gets one that says no to its request", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend);
    // Cursor's stand-in starts on every system; that of fx is a shell script.
    await call(freshBackend, "PATCH", "/harnesses/cursor", { enabled: true });
    const made = await call<Task>(freshBackend, "POST", "/tasks", { title: "Tidy up", prompt: "__agetor_fake_fx_permission__", agent: "cursor", workdir: dir, isolation: "none", crewId: crew.id });
    await call(freshBackend, "POST", `/tasks/${made.id}/start`);
    await gotoApp(page, freshBackend.bootBase);
    await page.getByTestId("lead-holds").getByTestId("task-ask-open").click();
    const card = panel(page).getByTestId("permission-card");
    const send = panel(page).getByRole("button", { name: "Send", exact: true });
    await box(panel(page)).fill("Why?");
    await expect(send).toBeDisabled();
    await card.getByTestId("chat-about").click();
    await expect(send).toBeEnabled();
    await send.click();
    await expect(card).toHaveCount(0);
    await expect(quote(panel(page))).toHaveCount(0);
    await expect.poll(async () => (await said(freshBackend, made.id)).at(0) ?? "").toMatch(/^> [\s\S]+\n\nWhy\?$/);
  });
});
