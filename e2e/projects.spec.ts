import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, putPreference } from "./helpers";
import { fillNewTask, newTaskPanel, runTaskButton } from "./launch-helpers";
import type { Crew } from "../src/shared/crew.ts";
import { newStep } from "../src/shared/pipeline.ts";
import type { PipelineStep, Task } from "../src/shared/types.ts";

/**
 * The project screen (docs/architecture/crews.md#the-screen): a project is
 * created, set up and given tasks with the mouse and the keyboard, on a real
 * core with the fake Claude driver.
 */

/** `FAKE_CLAUDE_ASK_PROMPT_MARKER`: the turn stays open until it is answered. */
const HOLD = "__agetor_fake_claude_ask__";

async function call<T>(backend: E2EBackend, method: string, route: string, body?: unknown): Promise<T> {
  const res = await fetch(`${backend.apiBase}${route}`, {
    method,
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** A saved folder, a Git repository unless `git` is false. */
async function folder(backend: E2EBackend, name: string, git = true): Promise<string> {
  const dir = path.join(backend.dataDir, "e2e-folders", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  if (git) {
    const run = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
    run("init", "-q", "-b", "main");
    run("add", ".");
    run("commit", "-q", "-m", "first");
    run("branch", "release");
  }
  await call(backend, "POST", "/projects", { path: dir, name });
  return dir;
}

async function agent(backend: E2EBackend, name: string, purpose: string): Promise<string> {
  const made = await call<{ id: string }>(backend, "POST", "/agent-profiles", {
    name, harness: "claude-code", model: "opus-5", instructions: "", skills: [], purpose,
  });
  return made.id;
}

async function pipeline(backend: E2EBackend, name: string, purpose: string, steps: PipelineStep[]): Promise<string> {
  const made = await call<{ id: string }>(backend, "POST", "/pipelines", {
    name,
    description: "",
    purpose,
    maxSteps: 25,
    graph: {
      steps: steps.map((s, i) => ({ ...s, position: { x: i * 300, y: 0 } })),
      edges: steps.slice(1).map((s, i) => ({ id: `e${i}`, from: steps[i]!.id, to: s.id, label: "" })),
      startStepId: steps[0]!.id,
    },
  });
  return made.id;
}

const tasksPanel = (page: Page): Locator => page.getByTestId("tasks-panel");
const projectRow = (page: Page, name: string): Locator => page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
/** The tasks without a project are on a board. */
const board = (page: Page): Locator => page.getByTestId("project-board");
const onBoard = (page: Page, title: string): Locator => board(page).locator("[data-task-id]").filter({ hasText: title });
const card = (page: Page, title: string): Locator => tasksPanel(page).locator("[data-task-id]").filter({ hasText: title });

test.describe("The project screen", () => {
  test.describe.configure({ timeout: 90_000 });

  test("create a project, attach a pipeline with a human step, and it is saved", async ({ page, request, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const notes = await folder(freshBackend, "brand-notes", false);
    await putPreference(request, freshBackend, "newProjectOrchestrator", "on");
    const builder = await agent(freshBackend, "Builder", "One small job.");
    await pipeline(freshBackend, "Feature", "New behaviour, or a design choice.", [
      newStep({ id: "plan", name: "Plan", agentProfileId: builder }),
      { ...newStep({ id: "review", name: "Plan review" }), type: "human" },
    ]);
    await gotoApp(page, freshBackend.bootBase);

    await page.getByTestId("new-project").click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    await expect(dialog.getByTestId("create-project")).toBeDisabled();
    await dialog.getByTestId("project-name").fill("Storefront");
    await dialog.getByTestId("project-folders").getByRole("button", { name: "Add" }).click();
    const picker = page.getByRole("dialog", { name: "Select repos and folders" });
    await picker.getByRole("checkbox", { name: `Select ${shop}` }).check();
    await picker.getByRole("checkbox", { name: `Select ${notes}` }).check();
    await picker.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByText("Reference only")).toBeVisible();
    await dialog.getByTestId("create-project").click();

    await expect(projectRow(page, "Storefront")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("project-selection")).toContainText("storefront");

    // A project opens on its chat.
    await expect(page.getByTestId("project-chat")).toBeVisible();
    await page.getByRole("tab", { name: "Setup" }).click();
    // The attach dialog names the step where a person decides, before it is attached.
    await page.getByTestId("project-pipelines").getByRole("button", { name: "Attach" }).click();
    const attach = page.getByRole("dialog", { name: "Attach a pipeline" });
    await attach.getByTestId("attach-picker-trigger").click();
    await page.getByRole("option", { name: /Feature/ }).click();
    await expect(attach.getByTestId("attach-purpose")).toHaveValue("New behaviour, or a design choice.");
    await expect(attach).toContainText("You review: Plan review");
    await attach.getByTestId("attach-purpose").fill("Anything a customer sees.");
    await attach.getByTestId("attach-save").click();
    await expect(page.getByTestId("project-pipelines")).toContainText("Anything a customer sees.");

    // Typed text is saved on its own, and is there after a reload.
    await page.getByTestId("project-instructions").fill("Prices are in cents.");
    await expect
      .poll(async () => (await call<Crew[]>(freshBackend, "GET", "/crews"))[0])
      .toMatchObject({
        name: "Storefront",
        instructions: "Prices are in cents.",
        folders: [{ path: shop }, { path: notes }],
        pipelines: [{ purpose: "Anything a customer sees." }],
      });
  });

  test("a project with a limit: the second task waits in line, and leaves it", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const other = await folder(freshBackend, "unrelated");
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: shop, base: "release" }], maxParallel: 1 });
    await gotoApp(page, freshBackend.bootBase);

    const run = async (title: string) => {
      await tasksPanel(page).getByTestId("tasks-new").click();
      await fillNewTask(page, { title, prompt: `${HOLD} ${title}` });
      await expect(runTaskButton(newTaskPanel(page))).toBeEnabled();
      await runTaskButton(newTaskPanel(page)).click();
      await expect(newTaskPanel(page)).toHaveCount(0);
    };

    // Only the project's folders are offered, with its branch.
    await tasksPanel(page).getByTestId("tasks-new").click();
    await newTaskPanel(page).getByTestId("select-projects-button").click();
    const picker = page.getByRole("dialog", { name: "Select repos and folders" });
    await expect(picker.getByRole("checkbox", { name: `Select ${shop}` })).toBeChecked();
    await expect(picker.getByRole("checkbox", { name: `Select ${other}` })).toHaveCount(0);
    await expect(picker).toContainText("release");
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    // A draft outlives closing the form.
    await fillNewTask(page, { title: "half a thought", prompt: "" });
    await newTaskPanel(page).getByRole("button", { name: "Close new task" }).click();
    await tasksPanel(page).getByTestId("tasks-new").click();
    await expect(newTaskPanel(page).getByPlaceholder("Short description")).toHaveValue("half a thought");
    await newTaskPanel(page).getByRole("button", { name: "Close new task" }).click();

    await run("Fix guest checkout");
    await expect(card(page, "Fix guest checkout").getByRole("button", { name: /Answer/ })).toBeVisible({ timeout: 20_000 });
    await run("Add gift cards");
    const waiting = card(page, "Add gift cards");
    await expect(waiting.getByTestId("task-card-waiting")).toHaveText("Waiting · #1 in line");
    await expect(tasksPanel(page).getByTestId("task-group-ready")).toContainText("Add gift cards");
    await run("Update packages");
    await expect(card(page, "Update packages").getByTestId("task-card-waiting")).toHaveText("Waiting · #2 in line");

    // It has no worktree yet: the branch the user's own folder is on is not the task's.
    const status = page.waitForResponse((r) => r.url().includes("/git-status"));
    await waiting.locator("[data-part=title]").click();
    await status;
    const header = page.getByTestId("task-panel-header");
    await expect(header).toContainText("feature/add-gift-cards");
    await expect(header).not.toContainText("drifted");
    await page.keyboard.press("Escape");
    await expect(header).not.toBeInViewport();

    await waiting.getByRole("button", { name: "Stop waiting" }).click();
    await expect(waiting.getByTestId("task-card-waiting")).toHaveCount(0);
    await expect(waiting.getByRole("button", { name: "Run" })).toBeVisible();
    await expect(card(page, "Update packages").getByTestId("task-card-waiting")).toHaveText("Waiting · #1 in line");

    // No limit any more: what waits starts at once. The field follows a limit that was set elsewhere.
    await page.getByRole("tab", { name: "Settings" }).click();
    await call(freshBackend, "PATCH", `/crews/${crew.id}`, { maxParallel: 1, instructions: "x" });
    await expect(page.getByTestId("project-limit")).toHaveValue("1");
    await page.getByTestId("project-limit").fill("");
    await page.getByTestId("project-limit").press("Enter");
    await expect(card(page, "Update packages").getByRole("button", { name: /Answer/ })).toBeVisible({ timeout: 20_000 });
  });

  test("the menu beside the settings leads to each group, and goes where there is no room", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: shop }] });
    await page.setViewportSize({ width: 1440, height: 700 });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByRole("tab", { name: "Settings" }).click();
    const menu = page.getByRole("navigation", { name: "Settings of this project" });
    const marked = menu.locator("[aria-current]");
    await expect(marked).toHaveText("Orchestrator");
    const group = (name: string) => page.getByTestId("project-settings").getByRole("region", { name, exact: true });
    // Browser can't reach the top, and is marked all the same.
    for (const name of ["Git", "Browser", "Project", "Limits"]) {
      await menu.getByRole("button", { name, exact: true }).click();
      await expect(group(name).getByRole("heading")).toBeInViewport();
      await expect(group(name)).toBeFocused();
      await expect(marked).toHaveText(name);
    }
    await page.getByTestId("project-settings").evaluate((el) => el.scrollTo(0, el.scrollHeight));
    await expect(marked).toHaveText("Project");
    await page.getByTestId("project-settings").evaluate((el) => el.scrollTo(0, 0));
    await expect(marked).toHaveText("Orchestrator");

    await call(freshBackend, "PATCH", `/crews/${crew.id}`, { leadOff: true });
    await expect(menu.getByRole("button")).toHaveText(["Limits", "Git", "Pull requests", "Browser", "Project"]);
    await expect(page.getByTestId("project-autonomy-run")).toHaveCount(0);

    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(menu).toBeHidden();
    await expect(page.getByTestId("project-limit")).toBeVisible();
  });

  test("a task that is refused is still in the form", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    await call(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: shop }] });
    await gotoApp(page, freshBackend.bootBase);
    await tasksPanel(page).getByTestId("tasks-new").click();
    await fillNewTask(page, { title: "Add gift cards", prompt: "With a message for whoever gets it" });
    await page.route((url) => url.pathname === "/tasks", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 400, headers: { "access-control-allow-origin": "*" }, json: { error: "The folder is gone." } })
        : route.fallback());
    await runTaskButton(newTaskPanel(page)).click();
    await expect(page.getByText("The folder is gone. What you wrote is still in New task.")).toBeVisible();
    await tasksPanel(page).getByTestId("tasks-new").click();
    await expect(newTaskPanel(page).getByPlaceholder("Short description")).toHaveValue("Add gift cards");
    await expect(newTaskPanel(page).getByTestId("prompt-textarea")).toHaveValue("With a message for whoever gets it");
  });

  test("the project on the screen stays when another becomes the first", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: shop }] });
    await gotoApp(page, freshBackend.bootBase);
    await expect(projectRow(page, "Storefront")).toHaveAttribute("aria-current", "page");
    await call(freshBackend, "POST", "/crews", { leadOff: false, name: "Accounts", folders: [{ path: shop }] });
    await expect(projectRow(page, "Accounts")).toBeVisible();
    await expect(projectRow(page, "Storefront")).toHaveAttribute("aria-current", "page");
    await call(freshBackend, "PATCH", `/crews/${crew.id}`, { archived: true });
    await expect(page.getByRole("heading", { name: "Storefront" })).toContainText("Archived");
  });

  test("a task moves to another project from its menu, with its folder, and Open project shows it there", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const api = await folder(freshBackend, "backend");
    const from = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: shop }] });
    const to = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Backend", folders: [{ path: api }] });
    for (const name of ["Mobile app", "Design system"]) await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name, folders: [{ path: api }] });
    const old = await call<Crew>(freshBackend, "POST", "/crews", { name: "Old shop", folders: [{ path: shop }] });
    await call(freshBackend, "PATCH", `/crews/${old.id}`, { archived: true });
    const task = await call<Task>(freshBackend, "POST", "/tasks", { title: "Fix guest checkout", prompt: "x", workdir: shop, crewId: from.id });
    await gotoApp(page, freshBackend.bootBase);
    await projectRow(page, "Storefront").click();

    await card(page, "Fix guest checkout").getByTestId("task-card-more").click();
    await page.getByTestId("task-context-menu-move-to-project").click();
    const targets = page.getByTestId("task-context-menu-move-to-project-submenu");
    await expect(targets.getByRole("menuitem")).toHaveText(["Backend", "Design system", "Mobile app"]);
    await targets.getByRole("menuitem", { name: "Backend" }).click();

    await expect(card(page, "Fix guest checkout")).toHaveCount(0);
    const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Moved to “Backend”" });
    await expect(toast).toContainText("Its folders now include storefront.");
    await toast.getByRole("button", { name: "Open project" }).click();
    await expect(projectRow(page, "Backend")).toHaveAttribute("aria-current", "page");
    await expect(card(page, "Fix guest checkout")).toBeVisible();
    expect((await call<Task>(freshBackend, "GET", `/tasks/${task.id}`)).crewId).toBe(to.id);
    expect((await call<Crew>(freshBackend, "GET", `/crews/${to.id}`)).folders.map((f) => f.path)).toEqual([api, shop]);
  });

  test("Duplicate opens the New project dialog filled in, and makes a project with the same settings", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const builder = await agent(freshBackend, "Builder", "One small job.");
    const feature = await pipeline(freshBackend, "Feature", "New behaviour.", [newStep({ id: "plan", name: "Plan", agentProfileId: builder })]);
    const crew = await call<Crew>(freshBackend, "POST", "/crews", {
      name: "Storefront", instructions: "Prices are in cents.", leadOff: true, skills: ["release"],
      folders: [{ path: shop, base: "release" }],
      pipelines: [{ pipelineId: feature, purpose: "What a buyer sees", leadReviews: true }],
      agents: [{ profileId: builder }],
      maxParallel: 2, maxStarts: 5, maxRetries: 3, maxAgents: 4, quotaReserve: 10, maxRounds: null,
      autonomy: "propose", customPipelines: "ask", follow: "tell", git: { read: "off", merge: "allowed" },
    });
    await call(freshBackend, "PUT", `/crews/${crew.id}/notes/n1`, { text: "Only here." });
    await gotoApp(page, freshBackend.bootBase);
    await page.getByRole("tab", { name: "Settings" }).click();
    await page.getByTestId("duplicate-project").click();
    const dialog = page.getByRole("dialog", { name: "New project" });
    await expect(dialog.getByTestId("project-name")).toHaveValue("Storefront (copy)");
    await expect(dialog.getByTestId("project-instructions")).toHaveValue("Prices are in cents.");
    await expect(dialog.getByTestId("project-orchestrator")).not.toBeChecked();
    await expect(dialog.getByTestId("project-folders")).toContainText("release");
    await expect(dialog.getByTestId("project-pipelines")).toContainText("What a buyer sees");
    await expect(dialog.getByTestId("project-agents")).toContainText("Builder");
    await expect(dialog.getByTestId("import-project")).toHaveCount(0);

    // Nothing is made before Create, and what is changed here is only the new one's.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(await call<Crew[]>(freshBackend, "GET", "/crews")).toHaveLength(1);
    await page.getByTestId("duplicate-project").click();
    await dialog.getByTestId("project-instructions").fill("Prices are in euros.");
    await dialog.getByTestId("create-project").click();
    await expect(projectRow(page, "Storefront (copy)")).toHaveAttribute("aria-current", "page");

    const all = await call<Crew[]>(freshBackend, "GET", "/crews");
    const first = all.find((c) => c.id === crew.id)!;
    const copy = all.find((c) => c.id !== crew.id)!;
    expect(first.instructions).toBe("Prices are in cents.");
    expect(first.notes).toHaveLength(1);
    const { id, createdAt, updatedAt } = copy;
    expect(copy).toEqual({ ...first, id, createdAt, updatedAt, name: "Storefront (copy)", instructions: "Prices are in euros.", notes: [] });
  });

  test("the Git dialog keeps its repository and what is written there when a task is made meanwhile", async ({ page, freshBackend }) => {
    const [shop, other] = [await folder(freshBackend, "storefront"), await folder(freshBackend, "unrelated")];
    for (const dir of [shop, other]) execFileSync("git", ["remote", "add", "origin", `https://github.com/e2e-org/${path.basename(dir)}.git`], { cwd: dir });
    await call(freshBackend, "POST", "/tasks", { title: "The newest", prompt: "p", workdir: shop });
    await gotoApp(page, freshBackend.bootBase);
    await expect(page.getByText("The newest").first()).toBeVisible();
    await page.getByRole("button", { name: "Git", exact: true }).click();
    const git = page.getByRole("dialog");
    const repository = git.getByRole("combobox", { name: "Repository" });
    await expect(repository).toHaveValue(shop);
    const listed = page.waitForResponse((r) => r.url().includes("/tasks?") && r.url().includes("delta"));
    await call(freshBackend, "POST", "/tasks", { title: "Newer still", prompt: "p", workdir: other });
    await listed;
    await expect(page.getByText("Newer still").first()).toBeAttached();
    await expect(repository).toHaveValue(shop);
    // Opened again, it starts where the work is.
    await page.keyboard.press("Escape");
    await expect(git).toHaveCount(0);
    await page.getByRole("button", { name: "Git", exact: true }).click();
    await expect(repository).toHaveValue(other);
  });

  test("tasks without a project are under Earlier tasks, and a pipeline's run view leads back", async ({ page, freshBackend }) => {
    const shop = await folder(freshBackend, "storefront");
    const builder = await agent(freshBackend, "Builder", "");
    const pipelineId = await pipeline(freshBackend, "Feature", "", [newStep({ id: "plan", name: "Plan", agentProfileId: builder })]);
    const crew = await call<Crew>(freshBackend, "POST", "/crews", { leadOff: false, name: "Storefront", folders: [{ path: shop }] });
    await call(freshBackend, "POST", "/tasks", { title: "From before", prompt: "p", workdir: shop });
    await call(freshBackend, "POST", "/tasks", { title: "Add gift cards", prompt: "p", workdir: shop, crewId: crew.id, pipelineId });
    await gotoApp(page, freshBackend.bootBase);

    await expect(card(page, "Add gift cards")).toBeVisible();
    await expect(page.getByText("From before")).toHaveCount(0);
    await projectRow(page, "Earlier tasks").click();
    await expect(onBoard(page, "From before")).toBeVisible();
    await expect(page.getByText("Add gift cards")).toHaveCount(0);
    await expect(tasksPanel(page)).toHaveCount(0);

    // Cmd/Ctrl+F opens the search of the list.
    await projectRow(page, "Storefront").click();
    await expect(tasksPanel(page)).toBeVisible();
    await page.keyboard.press("ControlOrMeta+f");
    const search = tasksPanel(page).getByRole("textbox", { name: "Search tasks" });
    await expect(search).toBeFocused();
    await search.fill("nothing like it");
    await expect(tasksPanel(page).getByTestId("tasks-count")).toHaveText("0 of 1");
    await search.fill("");

    await card(page, "Add gift cards").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("tasks-panel")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(projectRow(page, "Storefront")).toHaveAttribute("aria-current", "page");
    await expect(card(page, "Add gift cards")).toBeVisible();

    // The project that was open is the one the app comes back to.
    await projectRow(page, "Earlier tasks").click();
    await expect(onBoard(page, "From before")).toBeVisible();
    await page.reload();
    await expect(projectRow(page, "Earlier tasks")).toHaveAttribute("aria-current", "page");
    await expect(onBoard(page, "From before")).toBeVisible();

    // It keeps its name and can't be deleted, and it can have an orchestrator like any other.
    await page.getByRole("tab", { name: "Settings" }).click();
    await expect(page.getByRole("button", { name: "Archive", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: "Setup" }).click();
    await expect(page.getByTestId("project-name")).toHaveJSProperty("readOnly", true);
    await expect(page.getByTestId("project-folders")).toContainText("storefront");
    await page.getByTestId("project-orchestrator").click();
    await page.getByRole("tab", { name: "Conversation" }).click();
    await expect(page.getByTestId("project-chat")).toBeVisible();
    await expect(card(page, "From before")).toBeVisible();
  });
});
