import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { type GitHubStub, startGitHubStub, type StubRoute } from "./github-stub";
import { gotoApp } from "./helpers";
import type { Crew } from "../src/shared/crew.ts";
import type { Task } from "../src/shared/types.ts";

/**
 * What the agents of a project do on GitHub: what waits for the user, and the
 * settings behind it (docs/architecture/crew-lead.md, "Acting in Git"). On a
 * real core with the fake Claude driver and a stub of GitHub.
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

async function project(backend: E2EBackend, more: Record<string, unknown> = {}): Promise<{ crew: Crew; dir: string }> {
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
  return { crew: await call<Crew>(backend, "POST", "/crews", { name: "Storefront", folders: [{ path: dir }], ...more }), dir };
}

const issue = {
  number: 7, title: "The total of the cart is wrong", state: "open", html_url: "https://github.com/acme/shop/issues/7", user: { login: "ana" }, assignees: [], labels: [],
  comments: 1, body: "Two items cost too little.", created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-02T00:00:00Z", closed_at: null,
};
/** A public repository that `me` and `ana` can write to. */
const HOST: StubRoute[] = [
  { path: "/user", body: { login: "me" } },
  { path: "/repos/acme/shop", body: { private: false, default_branch: "main" } },
  { path: "/repos/acme/shop/collaborators/ana/permission", body: { permission: "write" } },
  { path: /\/collaborators\//, body: { permission: "read" } },
  { path: "/repos/acme/shop/issues/7", method: "GET", body: issue },
  { path: "/repos/acme/shop/issues/7/comments", method: "GET", body: [{ id: 1, body: "Same here.", html_url: "", user: { login: "eve" }, created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z" }] },
  {
    path: "/repos/acme/shop/issues/7/comments", method: "POST", status: 201,
    body: ({ body }: { body: unknown }) => ({ status: 201, body: { id: 5, body, html_url: "https://github.com/acme/shop/issues/7#c5", user: { login: "me" }, created_at: "2026-12-03T00:00:00Z", updated_at: "2026-12-03T00:00:00Z" } }),
  },
];
const posted = (stub: GitHubStub) => stub.calls.flatMap((c) => (c.method === "POST" && c.path.endsWith("/issues/7/comments") ? [(c.body as { body: string }).body] : []));

const chat = (page: Page): Locator => page.getByTestId("project-chat");
const say = async (page: Page, text: string) => {
  await chat(page).getByTestId("send-textarea").fill(text);
  await chat(page).getByTestId("send-textarea").press("Enter");
};
const tool = (name: string, args: unknown) => `__agetor_fake_claude_tool__[${name}:${JSON.stringify(args)}]`;
const comment = (text: string) => tool("git_act", { action: "comment", on: "issue", number: 7, text });
const tab = (page: Page, name: string) => page.getByRole("tablist", { name: "Project" }).getByRole("tab", { name }).click();

test.describe("A project that works on GitHub", () => {
  test.describe.configure({ timeout: 90_000 });
  let stub: GitHubStub;
  test.beforeEach(async ({ freshBackend }) => {
    stub = await startGitHubStub(freshBackend.githubStubPort, HOST);
  });
  test.afterEach(() => stub.close());

  test("a comment in a public repository waits above the chat, can be edited, and need not be asked about again", async ({ page, freshBackend }) => {
    const { crew } = await project(freshBackend);
    await gotoApp(page, freshBackend.bootBase);
    await say(page, comment("Fixed.\nIt was a rounding error."));
    const card = page.getByTestId("git-action");
    await expect(card).toContainText("The orchestrator wants to comment on issue 7 of acme/shop");
    await expect(card).toContainText("The total of the cart is wrong");
    await expect(card.getByTestId("git-action-text")).toHaveText("Fixed.\nIt was a rounding error.");
    expect(posted(stub)).toEqual([]);

    await card.getByRole("button", { name: "Edit" }).click();
    const edit = card.getByTestId("git-action-edit");
    await expect(edit).toBeFocused();
    await edit.fill("");
    await expect(card.getByTestId("git-action-yes")).toBeDisabled();
    await edit.fill("Fixed, thank you!");
    await card.getByTestId("git-action-yes").click();
    await expect(card).toHaveCount(0);
    expect(posted(stub)).toEqual(["Fixed, thank you!"]);
    await expect(chat(page).getByTestId("git-notice").getByRole("link")).toHaveAttribute("href", "https://github.com/acme/shop/issues/7#c5");

    await say(page, comment("Second."));
    await card.getByTestId("git-action-no").click();
    await expect(card).toHaveCount(0);
    await say(page, comment("Third."));
    await card.getByTestId("git-action-always").click();
    await expect(card).toHaveCount(0);
    await say(page, comment("Fourth."));
    await expect.poll(() => posted(stub)).toEqual(["Fixed, thank you!", "Third.", "Fourth."]);
    await expect(card).toHaveCount(0);
    expect((await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).git.comment).toBe("allowed");
  });

  test("text by somebody who can't write to the repository is asked about, and its author can be trusted for good", async ({ page, freshBackend }) => {
    await project(freshBackend, { git: { comment: "allowed" } });
    await gotoApp(page, freshBackend.bootBase);
    await say(page, tool("git_read", { what: "issue", number: 7 }));
    const outside = page.getByTestId("lead-outside");
    await expect(outside).toContainText("Issue 7 of acme/shop, by eve");
    await say(page, comment("Done."));
    await expect(page.getByTestId("git-action")).toBeVisible();
    await expect(page.getByTestId("git-action-always")).toHaveCount(0);

    // What waited only for this goes out with it.
    await outside.getByRole("button", { name: "Always trust eve" }).click();
    await expect(outside).toHaveCount(0);
    await expect(page.getByTestId("git-action")).toHaveCount(0);
    await expect.poll(() => posted(stub)).toEqual(["Done."]);

    await tab(page, "Settings");
    const trusted = page.getByTestId("project-git-trusted");
    await expect(trusted).toContainText("eve");
    await trusted.getByRole("button").click();
    await expect(trusted).toHaveCount(0);
  });

  test("the settings show the account, and what is turned off stays off", async ({ page, freshBackend }) => {
    const { crew } = await project(freshBackend);
    await gotoApp(page, freshBackend.bootBase);
    await tab(page, "Settings");
    await expect(page.getByTestId("project-git-repository")).toHaveText("acme/shopConnected as me");
    await page.getByTestId("project-git-comment-off").click();
    await expect.poll(async () => (await call<Crew>(freshBackend, "GET", `/crews/${crew.id}`)).git.comment).toBe("off");
    await tab(page, "Conversation");
    await say(page, comment("Hello."));
    await expect(chat(page)).toContainText("off for this project", { timeout: 20_000 });
    await expect(page.getByTestId("git-action")).toHaveCount(0);
    expect(posted(stub)).toEqual([]);
  });

  test("without the orchestrator, what a task wants to do waits above the board", async ({ page, freshBackend }) => {
    const { crew, dir } = await project(freshBackend, { leadOff: true });
    const made = await call<Task>(freshBackend, "POST", "/tasks", { title: "Fix the prices", prompt: comment("Fixed."), workdir: dir, isolation: "none", crewId: crew.id });
    await call(freshBackend, "POST", `/tasks/${made.id}/start`);
    await gotoApp(page, freshBackend.bootBase);
    const card = page.getByTestId("task-holds").getByTestId("git-action");
    await expect(card).toContainText("“Fix the prices” wants to comment on issue 7 of acme/shop");
    await card.getByTestId("git-action-yes").click();
    await expect(page.getByTestId("task-holds")).toHaveCount(0);
    expect(posted(stub)).toEqual(["Fixed."]);
  });
});
