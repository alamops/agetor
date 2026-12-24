import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { startGitHubStub, type GitHubStub, type StubRoute } from "./github-stub";
import { newTaskPanel, openNewTask } from "./launch-helpers";

/**
 * E2E coverage for the `@` file-reference feature (docs/plans/at-file-
 * references.md §1, §3.3-§3.5, §5 TT1): the `AtFileAutocomplete` popover, the
 * `AtHighlightBackdrop` in-field highlight, and server-side expansion of
 * `@token`s into absolute paths at send/start time — across the New Task
 * form, the RunPanel send dock, and the "Work on this with Agetor" issue
 * dialog. Drives Chromium against the real webview + real Bun API/
 * orchestrator (a per-worker instance from `e2e/fixtures.ts`'s `backend`
 * fixture) with the fake claude-code driver (`AGETOR_CLAUDE_DRIVER=fake`,
 * wired by the fixture) standing in for the real CLI.
 *
 * One throwaway git repo (`initRepo`, mirrors `e2e/issue-task.spec.ts`'s
 * recipe) with `README.md`, `src/app.ts`, `docs/my notes.md` committed, plus
 * an untracked `scratch.txt` — registered as a project via the real
 * `POST /projects`. A tmp-dir repo is fine here: `isTransientPath` only
 * filters `/tmp`/`/var/folders` for drag/drop refs, not for `@` listings.
 * `test.describe.configure({ mode: "serial" })` because the last two
 * scenarios share one created task (set via module-level `startedTaskId`/
 * `startedTaskTitle`) and every scenario shares the one registered project.
 */

test.describe.configure({ mode: "serial" });

const CONVERGE_TIMEOUT = 15_000;

const REPO_ORG_SLUG = "atref-org/atref-repo";
const REPO_PATH = `/repos/${REPO_ORG_SLUG}`;
const ISSUE_NUMBER = 42;
const ISSUE_TITLE = "at-ref e2e fixture issue";
const ISSUE_HTML_URL = `https://github.com/${REPO_ORG_SLUG}/issues/${ISSUE_NUMBER}`;

let projectDir: string;
let stub: GitHubStub;
const createdTaskIds: string[] = [];
// Set by the "start" scenario, consumed by the RunPanel-composer scenario
// right after it (serial mode guarantees the ordering).
let startedTaskId = "";
let startedTaskTitle = "";

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

/** Temp git repo with committed README.md/src/app.ts/"docs/my notes.md" (the
 *  file with a space in its name exercises the quoted-token form) plus an
 *  untracked scratch.txt and a gitignored-but-present ignored.log
 *  (exercises the live-vs-ref listing-scope split and the unresolved-warning stat rescue —
 *  see §3.3: isolated tasks list tracked files at the pinned base ref via
 *  `git ls-tree`, live/uniisolated tasks list `git ls-files` including
 *  untracked-not-ignored files). A GitHub `origin` remote is wired so the
 *  issue-dialog scenario's "Work on this with Agetor" flow resolves a
 *  provider/repo for this project. */
async function initRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "agetor-e2e-at-refs-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "e2e@example.com"]);
  git(dir, ["config", "user.name", "e2e"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["remote", "add", "origin", `https://github.com/${REPO_ORG_SLUG}.git`]);

  await writeFile(path.join(dir, "README.md"), "e2e at-file-references fixture repo\n");
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src", "app.ts"), "export {};\n");
  await mkdir(path.join(dir, "docs"), { recursive: true });
  await writeFile(path.join(dir, "docs", "my notes.md"), "notes with a space in the filename\n");
  // Committed ignore rule for the unresolved-warning test: `ignored.log`
  // exists on disk but is absent from every listing mode.
  await writeFile(path.join(dir, ".gitignore"), "ignored.log\n");

  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);

  // Deliberately never `git add`-ed — only the live (non-ref) listing mode
  // should ever surface this.
  await writeFile(path.join(dir, "scratch.txt"), "untracked scratch file\n");
  await writeFile(path.join(dir, "ignored.log"), "gitignored but present on disk\n");

  return dir;
}

/** Registers `dir` as a project via the plain global `fetch` (not
 *  Playwright's `request` fixture, unavailable in `beforeAll`) — mirrors
 *  `e2e/issue-task.spec.ts`'s `registerProject`. */
async function registerProject(apiBase: string, apiToken: string, dir: string): Promise<void> {
  const res = await fetch(`${apiBase}/projects`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ path: dir }),
  });
  if (!res.ok) {
    throw new Error(`POST /projects -> ${res.status}: ${await res.text()}`);
  }
}

function issuePayload() {
  return {
    number: ISSUE_NUMBER,
    title: ISSUE_TITLE,
    state: "open",
    html_url: ISSUE_HTML_URL,
    user: { login: "e2e-reporter", avatar_url: null, html_url: null },
    assignees: [] as unknown[],
    milestone: null,
    body: "Fixture issue for the @ file-reference e2e spec.",
    labels: [] as unknown[],
    comments: 0,
    created_at: "2026-08-10T09:00:00Z",
    updated_at: "2026-08-20T09:00:00Z",
    closed_at: null,
    locked: false,
    draft: false,
  };
}

/** Routes needed just to render the issue detail page + open the dialog —
 *  a trimmed-down copy of `e2e/issue-task.spec.ts`'s `auxiliaryRoutes`,
 *  scoped to this file's own repo/issue. */
function auxiliaryRoutes(): StubRoute[] {
  return [
    { method: "GET", path: "/user", body: { login: "e2e-user", id: 1 } },
    {
      method: "GET",
      path: new RegExp(`^${REPO_PATH}$`),
      body: { permissions: { push: true, admin: true, maintain: true }, default_branch: "main" },
    },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/labels$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/milestones$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/assignees$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/releases$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${ISSUE_NUMBER}/reactions$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${ISSUE_NUMBER}/sub_issues$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/comments/[0-9]+/reactions$`), body: [] },
    {
      method: "POST",
      path: "/graphql",
      body: {
        data: {
          repository: {
            issue: { isPinned: false },
            pullRequest: {
              closingIssuesReferences: { nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        },
      },
    },
  ];
}

function issueRoutes(): StubRoute[] {
  return [
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues$`), body: [issuePayload()] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${ISSUE_NUMBER}$`), body: issuePayload() },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${ISSUE_NUMBER}/comments$`), body: [] },
    ...auxiliaryRoutes(),
  ];
}

// ---- Locator helpers ------------------------------------------------------

/** The New Task sidebar — always the first `<aside>` in DOM order (RunPanel,
 *  when mounted, comes after it). Mirrors `e2e/quote.spec.ts` /
 *  `e2e/task-context-menu.spec.ts`'s identical convention. */
function newTaskForm(page: Page): Locator {
  return page.getByTestId("new-task-panel");
}

/** The run panel's slide-over `<aside>` — the later one in DOM order once a
 *  task has been opened. */
function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

function promptTextarea(scope: Locator): Locator {
  return scope.getByTestId("prompt-textarea");
}

function atPopover(scope: Locator): Locator {
  return scope.getByTestId("at-file-autocomplete");
}

/** A specific popover row by its exact listed path (`data-path`) — never
 *  "the first match", per the design brief's own caution about fuzzy
 *  ranking assumptions. */
function atRow(scope: Locator, filePath: string): Locator {
  return scope.locator(`[data-testid="at-file-autocomplete-row"][data-path="${filePath}"]`);
}

function highlightMarks(scope: Locator): Locator {
  return scope.getByTestId("at-highlight-mark");
}

/** Asserts the `AtHighlightBackdrop` mirror (`textarea`'s previous sibling
 *  inside their shared `relative` wrapper — reached here via the parent, not
 *  a sibling-combinator selector, since Playwright locators have no `+`)
 *  reproduces the textarea's own computed font/box metrics. This is the
 *  assertion that would have failed on the pre-fix code: on every surface
 *  where the backdrop and its `<textarea>` co-mount in the same commit
 *  (RunPanel send dock, backlog tray editor, DiffDialog composer, the issue/
 *  resolve-conflicts dialogs), the backdrop's metrics-read effect ran before
 *  the textarea's ref was attached, bailed on the null ref, and never
 *  re-ran — `style` stayed `{}` forever, so the mirror inherited the
 *  ambient 16px/24px/no-padding/no-border box instead of the textarea's own
 *  12px/16px/8-32-8-12px/1px one (docs/plans/at-highlight-backdrop-co-mount-
 *  metrics.md §2). Both sides are read via `getComputedStyle`, so the
 *  strings compare format-for-format with no normalization needed. */
async function expectBackdropMirrors(textarea: Locator): Promise<void> {
  // The backdrop is the textarea's sibling, but a dictated textarea sits inside
  // its own wrapper div, so the shared parent is the nearest ancestor that holds
  // a backdrop, not necessarily the direct parent.
  const backdrop = textarea
    .locator("xpath=ancestor::*[.//*[@data-testid='at-highlight-backdrop']][1]")
    .getByTestId("at-highlight-backdrop");
  const metrics = await textarea.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      "font-size": cs.fontSize,
      "line-height": cs.lineHeight,
      "font-family": cs.fontFamily,
      "padding-top": cs.paddingTop,
      "padding-right": cs.paddingRight,
      "padding-left": cs.paddingLeft,
      "border-left-width": cs.borderLeftWidth,
    };
  });
  for (const [prop, value] of Object.entries(metrics)) {
    await expect(backdrop).toHaveCSS(prop, value);
  }
}

/** Cross-checks one `<mark>`'s bounding box against an independently
 *  computed expectation for where `token` (preceded by literal text
 *  `prefix`) should paint, using canvas `measureText` seeded from the
 *  textarea's own computed font — the geometry half of the same co-mount
 *  regression `expectBackdropMirrors` guards the style half of (on the
 *  pre-fix code the mark would land ~70-95px right of this). Single-line
 *  text only: canvas measurement is a per-line model and can't account for
 *  wrapping. Tolerance is 3px (vs. the ~70px bug) to absorb Chromium font
 *  hinting between DOM layout and canvas measurement. */
async function expectMarkUnderToken(textarea: Locator, mark: Locator, prefix: string, token: string): Promise<void> {
  const expected = await textarea.evaluate(
    (el, args) => {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d")!;
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const expectedLeft =
        rect.left +
        parseFloat(cs.borderLeftWidth) +
        parseFloat(cs.paddingLeft) +
        ctx.measureText(args.prefix).width -
        el.scrollLeft;
      const expectedWidth = ctx.measureText(args.token).width;
      return { expectedLeft, expectedWidth };
    },
    { prefix, token },
  );
  const box = await mark.boundingBox();
  expect(box, `no bounding box for the <mark> wrapping "${token}"`).not.toBeNull();
  const dLeft = Math.abs(box!.x - expected.expectedLeft);
  const dWidth = Math.abs(box!.width - expected.expectedWidth);
  expect(
    dLeft,
    `mark x=${box!.x.toFixed(2)}px vs expected ${expected.expectedLeft.toFixed(2)}px (Δ${dLeft.toFixed(2)}px) for "${token}"`,
  ).toBeLessThanOrEqual(3);
  expect(
    dWidth,
    `mark width=${box!.width.toFixed(2)}px vs expected ${expected.expectedWidth.toFixed(2)}px (Δ${dWidth.toFixed(2)}px) for "${token}"`,
  ).toBeLessThanOrEqual(3);
}

function taskCard(page: Page, title: string): Locator {
  return page.locator("[data-task-id]").filter({ has: page.getByText(title, { exact: true }) });
}

// ---- Task API helpers -------------------------------------------------

interface TaskRow {
  id: string;
  title: string;
  prompt: string;
  worktreePath: string | null;
  column: string;
}

async function findTaskByTitle(
  request: APIRequestContext,
  backend: E2EBackend,
  title: string,
): Promise<TaskRow | null> {
  const res = await request.get(`${backend.apiBase}/tasks`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
  });
  expect(res.ok()).toBeTruthy();
  const rows = (await res.json()) as TaskRow[];
  return rows.find((r) => r.title === title) ?? null;
}

/** Polls `GET /tasks` until a task with `title` shows up, registers it for
 *  cleanup, and returns it. */
async function awaitCreatedTask(request: APIRequestContext, backend: E2EBackend, title: string): Promise<TaskRow> {
  let task: TaskRow | null = null;
  await expect(async () => {
    task = await findTaskByTitle(request, backend, title);
    expect(task).not.toBeNull();
  }).toPass({ timeout: CONVERGE_TIMEOUT });
  createdTaskIds.push(task!.id);
  return task!;
}

async function getTaskById(request: APIRequestContext, backend: E2EBackend, id: string): Promise<TaskRow | null> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
  });
  if (!res.ok()) return null;
  return (await res.json()) as TaskRow;
}

test.beforeAll(async ({ backend }) => {
  projectDir = await initRepo();
  await registerProject(backend.apiBase, backend.apiToken, projectDir);
  stub = await startGitHubStub(backend.githubStubPort, issueRoutes());
});

test.afterAll(async ({ backend }) => {
  for (const id of createdTaskIds.splice(0)) {
    await fetch(`${backend.apiBase}/tasks/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${backend.apiToken}` },
    }).catch(() => { /* best-effort cleanup */ });
  }
  await stub.close();
  await rm(projectDir, { recursive: true, force: true });
});

test.describe("@ file references", () => {
  test("New Task form: @REA popover lists README.md; Enter commits it and highlights it", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    await textarea.click();
    await page.keyboard.type("see @REA");

    const row = atRow(form, "README.md");
    await expect(row).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // ARIA combobox wiring: the textarea announces the open listbox and its
    // active option; rows are real options.
    await expect(textarea).toHaveAttribute("aria-expanded", "true");
    const listbox = atPopover(form).getByRole("listbox");
    await expect(listbox).toBeVisible();
    const activeOption = atPopover(form).getByRole("option", { selected: true });
    await expect(activeOption).toHaveCount(1);
    const controls = await textarea.getAttribute("aria-controls");
    expect(controls).toBe(await listbox.getAttribute("id"));
    expect(await textarea.getAttribute("aria-activedescendant")).toBe(await activeOption.getAttribute("id"));

    await page.keyboard.press("Enter");

    await expect(textarea).toHaveValue("see @README.md ");
    await expect(atPopover(form)).toBeHidden();
    await expect(textarea).toHaveAttribute("aria-expanded", "false");
    await expect(highlightMarks(form)).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
  });

  test("Tab descends into a directory row; Enter commits the narrowed child file", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    await textarea.click();
    await page.keyboard.type("@sr");

    const srcRow = atRow(form, "src/");
    await expect(srcRow).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    // Make the src/ row the active one before Tab (Tab acts on whichever row
    // is currently highlighted) — hover sets `active` via onMouseEnter,
    // deterministic regardless of fuzzy-ranking assumptions.
    await srcRow.hover();
    await page.keyboard.press("Tab");

    await expect(textarea).toHaveValue("@src/");
    await expect(atPopover(form)).toBeVisible();

    const appRow = atRow(form, "src/app.ts");
    await expect(appRow).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    await page.keyboard.press("Enter");
    await expect(textarea).toHaveValue("@src/app.ts ");
  });

  test("Quoted form: picking a file whose name has a space auto-quotes the token", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    await textarea.click();
    // Bare-form active queries can never contain whitespace (findActiveAtQuery
    // rejects it — a real "@token" can't span a space) so we narrow with the
    // whitespace-free prefix "my", which uniquely matches "docs/my notes.md"
    // among this repo's fixture files, then commit it — the row's commit
    // handler is `onMouseDown` (so the textarea never loses focus), which
    // `.click()`'s own mousedown-then-mouseup sequence already satisfies
    // (same pattern proven by e2e/issue-task.spec.ts's SlashAutocomplete row
    // click, an identical onMouseDown row).
    await page.keyboard.type("@my");

    const row = atRow(form, "docs/my notes.md");
    await expect(row).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await row.click();

    await expect(textarea).toHaveValue('@"docs/my notes.md" ');
    await expect(highlightMarks(form)).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
  });

  test("an @ token typed before the project's files are known opens the popover once they are, with no further key", async ({ page, backend }) => {
    // The picker mounts only once the prompt has a file scope (the selected project). Hold the
    // project list so the form has none while "@my" is typed, then let it through: the popover
    // must open on the text already in the field. A slow boot used to leave it closed until the
    // next keystroke, because the picker only read the caret on keyup / click / focus.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const projectsUrl = (url: URL) => url.pathname === "/projects";
    await page.route(projectsUrl, async (route) => {
      if (route.request().method() === "GET") await gate;
      await route.continue();
    });
    const form = newTaskPanel(page);
    const textarea = promptTextarea(form);
    try {
      await gotoApp(page, backend.bootBase);
      await openNewTask(page);
      await textarea.click();
      await page.keyboard.type("@my");
      await expect(textarea).toHaveValue("@my");
      await expect(atPopover(form)).toHaveCount(0);
    } finally {
      release();
    }
    // Waits for the released handlers to finish before removing the route.
    await page.unrouteAll({ behavior: "wait" });

    await expect(atRow(form, "docs/my notes.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(textarea).toBeFocused();
  });

  test("Highlighting: only @ tokens that resolve to a real file get a mark", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    await textarea.click();

    await textarea.fill("@README.md @nope.md @github");
    // `.fill()` sets the value programmatically without firing the native
    // keyup AtFileAutocomplete's caret-sync listener relies on — a keyup
    // (unrelated to the caret itself here) is harmless, but dispatching one
    // matches the intended "sync after a programmatic fill" idiom.
    await textarea.dispatchEvent("keyup");

    await expect(highlightMarks(form)).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
    await expect(highlightMarks(form)).toHaveText("@README.md");
    // Pins the New Task form's late-mount path too: here the backdrop always
    // mounted after its textarea already had a ref (fileScope only exists
    // once a workdir is chosen), so this surface never showed the bug — but
    // asserting it here guards against a future refactor collapsing the two
    // mount orders together.
    await expectBackdropMirrors(textarea);

    await textarea.fill("@nope.md");
    await textarea.dispatchEvent("keyup");
    await expect(highlightMarks(form)).toHaveCount(0);
  });

  test("Escape closes only the @ popover, leaving the New Task form open", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    await textarea.click();
    await page.keyboard.type("@RE");

    await expect(atPopover(form)).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await page.keyboard.press("Escape");

    await expect(atPopover(form)).toBeHidden();
    await expect(textarea).toHaveValue("@RE");
    await expect(form).toBeVisible();
  });

  test("Isolate scope: untracked scratch.txt is listed only in the live (non-isolated) scope", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    await textarea.click();

    // Warm-up: prove the listing has loaded via a query that matches
    // regardless of isolation mode, so the negative assertion below can't be
    // a false pass from "listing not loaded yet".
    await page.keyboard.type("@REA");
    await expect(atRow(form, "README.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    await textarea.fill("");
    await page.keyboard.type("@scr");
    // Isolate is ON by default — the scope lists tracked files at the pinned
    // base ref (`git ls-tree`), which never includes an untracked file.
    await expect(atRow(form, "scratch.txt")).toHaveCount(0);

    const worktreeOptions = form.getByTestId("worktree-options");
    const isolateToggle = worktreeOptions.getByTestId("isolate-toggle");
    await expect(isolateToggle).toBeChecked();
    await isolateToggle.uncheck();

    // Scope flips to the live tree (`git ls-files`, untracked-not-ignored
    // included) — same typed query, no need to retype it.
    await expect(atRow(form, "scratch.txt")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });

  test("Unresolved @ references warn under the composer; gitignored-but-present files don't (live scope)", async ({ page, backend }) => {
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);
    const textarea = promptTextarea(form);
    const warning = form.getByTestId("at-unresolved-warning");
    await textarea.click();

    // Warm-up: the warning is suppressed until the listing has loaded, so
    // first prove it's live (same trick as the isolate-scope test).
    await page.keyboard.type("@REA");
    await expect(atRow(form, "README.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // Ref scope (Isolate ON default): a typo'd token warns straight off the
    // listing verdict; the resolvable token isn't named in the warning.
    await textarea.fill("see @nope.md and @README.md");
    await expect(warning).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(warning).toContainText("@nope.md");
    await expect(warning).not.toContainText("@README.md");

    // Fixing the token clears the warning.
    await textarea.fill("see @README.md");
    await expect(warning).toBeHidden();

    // Live scope (Isolate OFF): a gitignored file is absent from the listing
    // but exists on disk — the debounced /refs/resolve stat check rescues it
    // (send-time expansion WILL resolve it). The warning may flash while the
    // stat is in flight; toBeHidden polls until it settles.
    const worktreeOptions = form.getByTestId("worktree-options");
    await worktreeOptions.getByTestId("isolate-toggle").uncheck();
    await textarea.fill("read @ignored.log");
    await expect(warning).toBeHidden({ timeout: CONVERGE_TIMEOUT });

    // A live-scope typo still warns — the stat check finds nothing to rescue.
    await textarea.fill("read @nope.md");
    await expect(warning).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });

  test("Start: @README.md expands to the worktree's absolute path; task.prompt keeps the token", async ({
    page,
    request,
    backend,
  }) => {
    test.setTimeout(60_000);
    await gotoApp(page, backend.bootBase);
    const form = await openNewTask(page);

    const title = "at-ref start task";
    await form.getByPlaceholder("Short description").fill(title);

    const textarea = promptTextarea(form);
    await textarea.click();
    await page.keyboard.type("look at @README.md");

    // Isolate stays ON (default) — "Run task" creates + starts in one step.
    const runButton = form.getByRole("button", { name: "Run task", exact: true });
    await expect(runButton).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
    await runButton.click();

    const task = await awaitCreatedTask(request, backend, title);
    startedTaskId = task.id;
    startedTaskTitle = title;

    expect(task.prompt).toBe("look at @README.md");

    await expect(async () => {
      const t = await getTaskById(request, backend, task.id);
      expect(t?.worktreePath).toBeTruthy();
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    await expect(taskCard(page, title)).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await taskCard(page, title).click();

    const panel = runPanel(page);
    await expect(panel.locator("textarea").first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    const expectedPath = `${backend.dataDir}/worktrees/${task.id}/README.md`;
    // Both the echoed launch prompt ("user" event) and the fake driver's own
    // "fake response to: <prompt>" stdout echo carry the expanded path —
    // `.first()` avoids a strict-mode violation from the double match.
    await expect(page.getByText(expectedPath).first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });

  test("RunPanel composer: a follow-up @ reference expands to the worktree's absolute path", async ({ page, backend }) => {
    test.setTimeout(60_000);
    expect(startedTaskId, "the prior 'Start' scenario must have run first").toBeTruthy();

    await gotoApp(page, backend.bootBase);
    await taskCard(page, startedTaskTitle).click();

    const panel = runPanel(page);
    const textarea = panel.getByTestId("send-textarea");
    await expect(textarea).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    await textarea.click();
    await page.keyboard.type("and @src/a");

    const popover = atPopover(panel);
    await expect(popover).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // First Enter commits the (sole) match, src/app.ts.
    await page.keyboard.press("Enter");
    await expect(textarea).toHaveValue("and @src/app.ts ");
    await expect(popover).toBeHidden();

    // Co-mount regression coverage (docs/plans/at-highlight-backdrop-co-mount-
    // metrics.md): the RunPanel send dock's `fileScope` is known at first
    // render, so its backdrop and textarea mount in the same commit — exactly
    // the case the pre-fix code got wrong. `highlightMarks(panel)` is scoped
    // to the whole run panel, but the send box is the only composer holding a
    // value at this point in the flow, so the single mark is unambiguously
    // this one.
    await expect(highlightMarks(panel)).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
    await expectBackdropMirrors(textarea);
    await expectMarkUnderToken(textarea, highlightMarks(panel).first(), "and ", "@src/app.ts");

    // Second Enter now reaches RunPanel's own Enter-to-send handler.
    await page.keyboard.press("Enter");

    const expectedPath = `${backend.dataDir}/worktrees/${startedTaskId}/src/app.ts`;
    await expect(page.getByText(expectedPath).first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // Display-only shortening: the user bubble folds the expanded absolute
    // path back to the typed mention, while the stdout echo above keeps the
    // absolute path (what the agent actually received).
    await expect(panel.getByText("and @src/app.ts").first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });

  test("Run-settle refresh: a file created after the listing loaded appears without blur/refocus", async ({ page, request, backend }) => {
    test.setTimeout(60_000);
    expect(startedTaskId, "the prior 'Start' scenario must have run first").toBeTruthy();

    // The previous scenario sent a follow-up; wait until that run has settled
    // BEFORE loading the app. A column transition refreshes the listing, so a
    // settle landing between the write and "@fres" would surface the new file
    // and make the "popover must not know it yet" assertion racy. Waiting on
    // the API alone after the page loaded was not enough: the webview learns
    // the new column on its next 2 s /tasks poll, which under a loaded suite
    // landed after the write. Loading the page after the settle means its
    // first /tasks already carries the settled column.
    await expect(async () => {
      const t = await getTaskById(request, backend, startedTaskId!);
      expect(t?.column, "the prior follow-up run has settled").not.toBe("running");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    // Count the send box's listing requests for the task's worktree, so the
    // file is written only once none is in flight: the focus refetch below
    // answers after the README row is already showing (that row comes from
    // the mount listing), and a refetch still running when the file lands
    // lists it too.
    let listingStarted = 0;
    let listingDone = 0;
    const isWorktreeListing = (url: string) =>
      url.includes("/files/index") && decodeURIComponent(url).includes(`/worktrees/${startedTaskId}`);
    page.on("request", (r) => { if (isWorktreeListing(r.url())) listingStarted++; });
    const onDone = (r: { url(): string }) => { if (isWorktreeListing(r.url())) listingDone++; };
    page.on("requestfinished", onDone);
    page.on("requestfailed", onDone);

    await gotoApp(page, backend.bootBase);
    await taskCard(page, startedTaskTitle).click();
    const panel = runPanel(page);
    const textarea = panel.getByTestId("send-textarea");
    await expect(textarea).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // Load the listing (focus-refetch) and prove it's live BEFORE the new
    // file exists.
    await textarea.click();
    await page.keyboard.type("@REA");
    await expect(atRow(panel, "README.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect
      .poll(() => listingStarted > 0 && listingDone === listingStarted, { timeout: CONVERGE_TIMEOUT })
      .toBe(true);
    await textarea.fill("");

    // "The agent creates a file mid-session" — the fake driver writes no
    // files, so the test does: on disk, but absent from the listing above.
    await writeFile(
      path.join(backend.dataDir, "worktrees", startedTaskId!, "fresh-file.ts"),
      "export const fresh = true;\n",
    );

    // Focus never left the textarea → no focus-refetch → the popover must
    // not know the file yet.
    await page.keyboard.type("@fres");
    await expect(atPopover(panel)).toBeHidden();

    // A column transition (here via the API; in real life the run settling)
    // is the refresh trigger: the still-open query re-ranks against the
    // fresh listing with no blur/refocus anywhere.
    const patch = await fetch(`${backend.apiBase}/tasks/${startedTaskId}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ column: "ready" }),
    });
    expect(patch.ok).toBe(true);
    await expect(atRow(panel, "fresh-file.ts")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });

  test("Backlog tray inline editor: @ popover + highlight parity", async ({ page, backend }) => {
    test.setTimeout(60_000);
    expect(startedTaskId, "the prior 'Start' scenario must have run first").toBeTruthy();

    // Seed a draft via the API, then edit it in the tray.
    const seeded = await fetch(`${backend.apiBase}/tasks/${startedTaskId}/backlog`, {
      method: "POST",
      headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "note to self" }),
    });
    expect(seeded.ok).toBe(true);

    await gotoApp(page, backend.bootBase);
    await taskCard(page, startedTaskTitle).click();
    const panel = runPanel(page);
    await panel.getByRole("button", { name: "Edit", exact: true }).first().click();

    // Put the caret at the end of the seeded text deterministically (autoFocus
    // caret position is engine-dependent), then type an @ query.
    const editor = panel.locator('textarea:not([data-testid="send-textarea"])');
    await expect(editor).toBeVisible();
    await editor.evaluate((el) => {
      const t = el as HTMLTextAreaElement;
      t.focus();
      t.setSelectionRange(t.value.length, t.value.length);
    });
    await page.keyboard.type(" @REA");
    await expect(atRow(panel, "README.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await page.keyboard.press("Enter");

    // Committed into the editor draft (not saved, not sent) and highlighted —
    // the send box is empty, so the panel's one mark belongs to the editor.
    await expect(editor).toHaveValue("note to self @README.md ");
    await expect(highlightMarks(panel)).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
    // Co-mount regression coverage: the tray editor's backdrop mounts
    // alongside its textarea exactly like the send dock (see the comment on
    // the RunPanel scenario above). "note to self @README.md" is short
    // enough not to wrap at the panel's `RUN_PANEL_MIN_WIDTH` (420px) or
    // above, so the geometry check applies here too, not just parity.
    await expectBackdropMirrors(editor);
    await expectMarkUnderToken(editor, highlightMarks(panel).first(), "note to self ", "@README.md");
    await panel.getByRole("button", { name: "Cancel" }).click();
  });

  test("DiffDialog composer: @ popover + highlight parity; a popover Enter never sends", async ({ page, backend }) => {
    test.setTimeout(60_000);
    expect(startedTaskId, "the prior 'Start' scenario must have run first").toBeTruthy();

    await gotoApp(page, backend.bootBase);
    const card = taskCard(page, startedTaskTitle);
    await expect(card).toBeVisible();
    await card.getByTestId("task-card-more").click();
    await page.getByTestId("task-context-menu").getByRole("menuitem", { name: "View changes" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // `fresh-file.ts` was written into the worktree by the run-settle
    // scenario — it shows as an added (untracked) line; selecting it reveals
    // the compose-from-diff box.
    await dialog.getByText("export const fresh = true;").first().click();
    const composer = dialog.getByPlaceholder("Add a message about the selected lines… (optional)");
    await expect(composer).toBeVisible();

    await composer.click();
    await page.keyboard.type("@REA");
    await expect(atRow(dialog, "README.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await page.keyboard.press("Enter");

    // The popover's Enter commits the suggestion; the composer's own
    // Enter-to-send must NOT also fire (`e.defaultPrevented` guard) — the
    // draft is intact, highlighted, and the dialog is still open.
    await expect(composer).toHaveValue("@README.md ");
    await expect(dialog.getByTestId("at-highlight-mark")).toHaveCount(1, { timeout: CONVERGE_TIMEOUT });
    // Co-mount regression coverage: the compose-from-diff box's backdrop
    // mounts alongside its textarea like the other dialog surfaces. No
    // prefix here — the committed token is the entire value.
    await expectBackdropMirrors(composer);
    await expectMarkUnderToken(composer, dialog.getByTestId("at-highlight-mark").first(), "", "@README.md");
    await expect(dialog).toBeVisible();
  });

  test("Failed listing surfaces in the popover: a non-git workdir shows the error notice, not silence", async ({ page, backend }) => {
    test.setTimeout(60_000);
    // A task whose isolated scope can never list: the workdir isn't a git
    // repo, so GET /files/index 400s ("not a git repository") — previously
    // indistinguishable in the UI from an empty repo.
    const nonGit = await mkdtemp(path.join(tmpdir(), "agetor-nongit-"));
    const title = `at-error ${Date.now()}`;
    const created = await fetch(`${backend.apiBase}/tasks`, {
      method: "POST",
      headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title, prompt: "x", agent: "claude-code", workdir: nonGit, isolation: "worktree", column: "ready" }),
    });
    expect(created.ok).toBe(true);
    const task = (await created.json()) as TaskRow;
    createdTaskIds.push(task.id);

    await gotoApp(page, backend.bootBase);
    await taskCard(page, title).click();
    const panel = runPanel(page);
    const textarea = panel.getByTestId("send-textarea");
    await expect(textarea).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    await textarea.click();
    await page.keyboard.type("@x");
    const notice = panel.getByTestId("at-file-error");
    await expect(notice).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(notice).toContainText("Couldn't list this folder's files");
    // The unresolved warning stays suppressed on a failed listing — the
    // notice is the one signal, never a bogus "won't resolve".
    await expect(panel.getByTestId("at-unresolved-warning")).toBeHidden();

    // Escape dismisses only the notice; the panel survives.
    await page.keyboard.press("Escape");
    await expect(notice).toBeHidden();
    await expect(textarea).toBeVisible();

    await rm(nonGit, { recursive: true, force: true });
  });

  test("Issue dialog: @REA popover works inside it; Escape leaves the dialog open", async ({ page, backend }) => {
    test.setTimeout(60_000);
    await gotoApp(page, backend.bootBase);

    await page.getByRole("button", { name: "Git", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const projectSelect = dialog.getByRole("combobox", { name: "Repository" });
    await expect(projectSelect).toBeVisible();
    if ((await projectSelect.inputValue()) !== projectDir) {
      await projectSelect.selectOption({ value: projectDir });
    }
    await dialog.getByRole("button", { name: "Issues", exact: true }).click();

    const row = dialog.getByRole("button", { name: `#${ISSUE_NUMBER} ${ISSUE_TITLE}` });
    await expect(row).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await row.click();

    await expect(dialog.getByText(ISSUE_TITLE, { exact: true })).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    const workButton = dialog.getByTestId("issue-work-with-agetor");
    await expect(workButton).toBeVisible();
    await workButton.click();

    const issueTaskDialog = page.getByTestId("issue-task-dialog");
    await expect(issueTaskDialog).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    const textarea = issueTaskDialog.getByTestId("prompt-textarea");
    await expect(textarea).toBeVisible();
    await textarea.click();
    // Caret to the very end (the field is pre-seeded with the issue's
    // rendered thread text), then a leading "\n" so "@" satisfies the
    // BOF-or-whitespace trigger guard.
    await textarea.evaluate((el: HTMLTextAreaElement) => {
      el.setSelectionRange(el.value.length, el.value.length);
    });
    await page.keyboard.type("\n@REA");

    await expect(atRow(issueTaskDialog, "README.md")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    await page.keyboard.press("Escape");
    await expect(atPopover(issueTaskDialog)).toBeHidden();
    await expect(issueTaskDialog).toBeVisible();

    await issueTaskDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(issueTaskDialog).toBeHidden({ timeout: CONVERGE_TIMEOUT });
  });
});
