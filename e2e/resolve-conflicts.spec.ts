import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { startGitHubStub, type GitHubStub, type StubRoute } from "./github-stub";
import { openNewTask, harnessStatus, pickHarness } from "./launch-helpers";

/**
 * E2E coverage for the "Resolve with Agetor" dialog
 * (`src/mainview/components/kanban/ResolveConflictsDialog.tsx`), added by
 * docs/plans/issue-pr-modal-worktree-composer-parity.md to share the New
 * Task left panel's prompt composer (`PromptComposer.tsx`: `/` autocomplete,
 * the MCP·Skills·Plugins·Prompts extension picker, Files/Folders refs) and a
 * LOCKED worktree row (`WorktreeOptions.tsx`'s `locked` variant — a
 * read-only "Branch" input showing the PR head plus a checked/disabled
 * "Isolate (worktree)" checkbox) rather than the live picker: the task is
 * created ON the PR's head branch via `existingBranch`, which
 * `src/bun/orchestrator.ts`'s `createTask` requires worktree isolation for
 * and ignores `baseRef` on.
 *
 * The dialog is reachable only through the PR detail view's "Resolve with
 * Agetor" button, which `GitHubDialog.tsx`'s `canResolveConflicts` gates on
 * (all of): GitHub provider, `item.state === "open"`, a fetched
 * `mergeability` verdict, `mergeability.mergeableState === "dirty"`,
 * `!mergeability.crossRepo` (head repo === base repo, case-insensitively),
 * and `!mergeability.merged`. No push-permission gate. The stub PR below is
 * shaped to satisfy exactly that: open, `mergeable: false`,
 * `mergeable_state: "dirty"`, head/base repo both `e2e-org/e2e-repo`.
 *
 * Arrange: one throwaway git repo (recipe copied from
 * `e2e/pr-merged-state.spec.ts`'s `initRepo` — `main` with one commit,
 * `origin` -> `https://github.com/e2e-org/e2e-repo.git` so the backend's
 * remote-parsing resolves the GitHub provider) registered as a project via
 * the real `POST /projects`, PLUS a local `feature-branch` (the PR's head
 * per `prPayload`) one commit ahead of `main`, with the checkout left back
 * on `main` afterward.
 *
 * `prPayload`/`auxiliaryRoutes` below are copied (not imported) from
 * `pr-merged-state.spec.ts` — extracting a shared module would mean editing
 * a file this task doesn't own.
 *
 * Known hazard (see `createTask`'s existingBranch path,
 * `src/bun/worktree.ts:536`'s `fetchBranch`): before resolving/checking out
 * a pre-existing branch, agetor best-effort `git fetch origin
 * <branch>`s against the *real* `https://github.com/e2e-org/e2e-repo.git`
 * (the stub only intercepts this app's REST/GraphQL calls, not raw git
 * network traffic). Verified by hand in this environment: with `stdin:
 * "ignore"` (see `git()` in worktree.ts), that fetch fails in well under a
 * second (GitHub answers "Repository not found" — no interactive credential
 * prompt to hang on), then `createTask` falls back to the local
 * `refs/heads/feature-branch` ref, which exists. No bare-clone workaround
 * needed; the generous `CONVERGE_TIMEOUT` below is enough headroom if a
 * slower/offline machine makes that fetch hang up to its own internal
 * timeout instead.
 */

const REPO_PATH = "/repos/e2e-org/e2e-repo";
const PR_NUMBER = 42;
const PR_TITLE = "e2e conflicted pull request";
const HEAD_BRANCH = "feature-branch";
const BASE_BRANCH = "main";

// Generous but bounded convergence timeout — the submit step's create+start
// round trip materializes a real worktree/branch against a real temp git
// repo, on top of the usual fetch/render settling. Mirrors
// `issue-task.spec.ts`'s CONVERGE_TIMEOUT.
const CONVERGE_TIMEOUT = 30_000;

let stub: GitHubStub;
let projectDir: string;

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function gitOutput(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "agetor-e2e-resolve-conflicts-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "e2e@example.com"]);
  git(dir, ["config", "user.name", "e2e"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["remote", "add", "origin", "https://github.com/e2e-org/e2e-repo.git"]);
  await writeFile(path.join(dir, "README.md"), "e2e fixture repo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);

  // The PR's head branch — one commit ahead of `main` — so
  // `createTask`'s existingBranch path finds a real local ref to check
  // out once its best-effort `git fetch origin feature-branch` fails
  // against the fake origin (see file header). Checked out back to `main`
  // afterward so the fixture repo's own checkout is unaffected.
  git(dir, ["checkout", "-q", "-b", HEAD_BRANCH]);
  await writeFile(path.join(dir, "CONFLICT.md"), "feature-branch marker\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "feature commit"]);
  git(dir, ["checkout", "-q", "main"]);

  return dir;
}

/** Registers `dir` as a project via the plain global `fetch` (not
 *  Playwright's `request` fixture, which is test-scoped and unavailable in
 *  `beforeAll`) — mirrors `pr-merged-state.spec.ts`'s `registerProject`. */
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

/** A minimally-shaped GitHub pull request JSON object, copied from
 *  `pr-merged-state.spec.ts`'s `prPayload` (not imported — see file header)
 *  and adjusted so `canResolveConflicts` gates true by default: open,
 *  `mergeable: false`, `mergeable_state: "dirty"`, head/base repo matching
 *  (not cross-repo). Serves both the PR-list route and the detail/
 *  mergeability route (same underlying GitHub endpoint). */
function prPayload(overrides: { mergeable?: boolean | null; mergeableState?: string } = {}) {
  return {
    number: PR_NUMBER,
    title: PR_TITLE,
    state: "open",
    html_url: `https://github.com/e2e-org/e2e-repo/pull/${PR_NUMBER}`,
    user: { login: "e2e-author", avatar_url: null, html_url: null },
    assignees: [] as unknown[],
    milestone: null,
    body: "",
    labels: [] as unknown[],
    comments: 0,
    created_at: "2026-08-18T09:00:00Z",
    updated_at: "2026-08-19T09:00:00Z",
    closed_at: null,
    merged_at: null,
    locked: false,
    draft: false,
    head: {
      ref: HEAD_BRANCH,
      sha: "abc123deadbeef0000000000000000000000000",
      repo: { full_name: "e2e-org/e2e-repo" },
    },
    base: { ref: BASE_BRANCH, repo: { full_name: "e2e-org/e2e-repo" } },
    mergeable: overrides.mergeable ?? false,
    mergeable_state: overrides.mergeableState ?? "dirty",
    rebaseable: false,
    merged: false,
    auto_merge: null,
  };
}

/** Routes every scenario needs so the detail view's many per-item sections
 *  resolve cleanly instead of 404ing into the stub's unmatched-route log —
 *  copied from `pr-merged-state.spec.ts`'s `auxiliaryRoutes` (not imported;
 *  see file header). None of these are asserted on. */
function auxiliaryRoutes(): StubRoute[] {
  return [
    { method: "GET", path: "/user", body: { login: "e2e-user", id: 1 } },
    {
      method: "GET",
      path: new RegExp(`^${REPO_PATH}$`),
      body: { permissions: { push: true, admin: true, maintain: true }, default_branch: "main" },
    },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}/commits$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}/comments$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}/reviews$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${PR_NUMBER}/comments$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/commits/[^/]+/check-runs$`), body: { check_runs: [] } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/commits/[^/]+/status$`), body: { state: "success", statuses: [] } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/labels$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/milestones$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/assignees$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/releases$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${PR_NUMBER}/reactions$`), body: [] },
    {
      method: "POST",
      path: "/graphql",
      body: {
        data: {
          repository: {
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

function routes(): StubRoute[] {
  return [
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls$`), body: [prPayload()] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}$`), body: prPayload() },
    ...auxiliaryRoutes(),
  ];
}

/** Opens the Git dialog and pins its Project combobox to this spec's own
 *  repo — same rationale as `pr-merged-state.spec.ts`'s `openGitDialog`: the
 *  worker-scoped backend is shared with other spec files, so the dialog's
 *  no-prefill default project isn't reliable. */
async function openGitDialog(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Git", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();

  const projectSelect = dialog.getByRole("combobox", { name: "Repository" });
  await expect(projectSelect).toBeVisible();
  if ((await projectSelect.inputValue()) !== projectDir) {
    await projectSelect.selectOption({ value: projectDir });
  }

  return dialog;
}

/** Opens the PR detail page and its "Resolve with Agetor" dialog, waiting for
 *  the seeded prompt. Locators in the tests below are scoped to the returned
 *  `resolve-conflicts-dialog` — two `role=dialog`s are stacked underneath.
 *  The caller runs `gotoApp` first. Tolerates a GitHubDialog that reopens on
 *  its surviving PR detail (its view state outlives a generic close) — the
 *  manage-row test's Clean phase navigates away and back. */
async function openResolveConflictsDialog(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Git", exact: true }).click();
  const gitDialog = page.getByRole("dialog");
  await expect(gitDialog).toBeVisible();

  const projectSelect = gitDialog.getByRole("combobox", { name: "Repository" });
  const resolveButton = gitDialog.getByRole("button", { name: "Resolve with Agetor", exact: true });
  await expect(projectSelect.or(resolveButton).first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });

  if (await projectSelect.isVisible()) {
    if ((await projectSelect.inputValue()) !== projectDir) {
      await projectSelect.selectOption({ value: projectDir });
    }
    // The dialog defaults to "Pulls".
    const row = gitDialog.getByRole("button", { name: `#${PR_NUMBER} ${PR_TITLE}` });
    await expect(row).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await row.click();
    await expect(gitDialog.getByText(PR_TITLE, { exact: true })).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  }

  await expect(resolveButton).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  await resolveButton.click();
  const dlg = page.getByTestId("resolve-conflicts-dialog");
  await expect(dlg).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  await expect(dlg.getByTestId("prompt-textarea")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  return dlg;
}

interface TaskRow {
  id: string;
  title: string;
  isolation: "worktree" | "none";
  branch: string | null;
  branchSource: "created" | "existing";
  baseRef: string | null;
  worktreePath: string | null;
  pipelineId: string | null;
  agentProfileId: string | null;
  pipelineRun: { status: string } | null;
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

// ---------------------------------------------------------------------------
// Pipeline fixtures (REST) — copied in shape from `pipelines-run.spec.ts`
// rather than imported (this repo's specs deliberately don't cross-import).
// ---------------------------------------------------------------------------

interface PipelineFixture {
  pipelineId: string;
  profileIds: string[];
  harnessIds: string[];
}

const pipelineFixtures: PipelineFixture[] = [];
const createdTaskIds: string[] = [];

function trackPipelineFixture(pipelineId: string, profileIds: string[] = [], harnessIds: string[] = []): void {
  pipelineFixtures.push({ pipelineId, profileIds, harnessIds });
}

function authHeaders(backend: E2EBackend): { authorization: string; "content-type": string } {
  return { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" };
}

async function createProfileRest(backend: E2EBackend, name: string, harness: string = "claude-code"): Promise<string> {
  const res = await fetch(`${backend.apiBase}/agent-profiles`, {
    method: "POST",
    headers: authHeaders(backend),
    body: JSON.stringify({ name, harness, model: "opus-5", instructions: "", skills: [] }),
  });
  if (!res.ok) throw new Error(`POST /agent-profiles -> ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

/** Non-builtin harness whose `bin` cannot exist — always `available: false`
 *  (mirrored from `agent-profiles-dialogs.spec.ts`). `label` is caller-supplied
 *  so more than one test in this spec can register one without making a role
 *  locator ambiguous (the fixtures outlive their test; cleanup is in
 *  `afterAll`). */
async function createUnavailableHarnessRest(
  backend: E2EBackend,
  label = "Deliberately Unavailable Harness",
): Promise<string> {
  const id = `e2e-resolve-conflicts-unavailable-${Date.now()}`;
  const res = await fetch(`${backend.apiBase}/harnesses`, {
    method: "POST",
    headers: authHeaders(backend),
    body: JSON.stringify({
      id,
      kind: "claude-code",
      label,
      bin: "/nonexistent/agetor-e2e-resolve-conflicts/no-such-binary",
    }),
  });
  if (!res.ok) throw new Error(`POST /harnesses -> ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

function makeStep(input: { id: string; name: string; agentProfileId: string | null }) {
  return {
    id: input.id,
    name: input.name,
    instructions: "",
    agentProfileId: input.agentProfileId,
    position: { x: 0, y: 0 },
    subagents: { profileIds: [], cap: null },
    transition: "choose" as const,
    join: "any" as const,
  };
}

async function createPipelineRest(
  backend: E2EBackend,
  name: string,
  steps: ReturnType<typeof makeStep>[],
): Promise<string> {
  const res = await fetch(`${backend.apiBase}/pipelines`, {
    method: "POST",
    headers: authHeaders(backend),
    body: JSON.stringify({
      name,
      description: "",
      graph: { steps, edges: [], startStepId: steps[0]?.id ?? null },
    }),
  });
  if (!res.ok) throw new Error(`POST /pipelines -> ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

/** Selects `pipelineId` in the dialog's Pipeline picker. */
async function pickPipeline(dialog: Locator, pipelineId: string): Promise<void> {
  const picker = dialog.getByTestId("launch-pipeline-picker").getByTestId("pipeline-picker");
  await picker.getByTestId("pipeline-picker-trigger").click();
  const popover = picker.page().getByTestId("pipeline-picker-popover");
  await expect(popover).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  await popover.locator(`[data-testid="pipeline-picker-row"][data-pipeline-id="${pipelineId}"]`).click();
  await expect(popover).toBeHidden();
}

async function openPipelineManageRow(dialog: Locator): Promise<Locator> {
  const picker = dialog.getByTestId("launch-pipeline-picker").getByTestId("pipeline-picker");
  await picker.getByTestId("pipeline-picker-trigger").click();
  const popover = picker.page().getByTestId("pipeline-picker-popover");
  await expect(popover).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  const manage = picker.page().getByTestId("pipeline-picker-manage");
  await expect(manage).toBeVisible();
  return manage;
}


test.beforeAll(async ({ backend }) => {
  projectDir = await initRepo();
  await registerProject(backend.apiBase, backend.apiToken, projectDir);
  stub = await startGitHubStub(backend.githubStubPort, routes());
});

test.afterAll(async ({ backend }) => {
  // Best-effort sweep: a failed assertion mid-test skips that test's own
  // DELETE calls, and gate workers are not reliably reaped when a worker's
  // spec fails. Uses the global `fetch` — `afterAll` has no `request` fixture.
  for (const id of createdTaskIds.splice(0)) {
    await fetch(`${backend.apiBase}/tasks/${id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${backend.apiToken}` },
    }).catch(() => { /* best-effort cleanup */ });
  }
  for (const fixture of pipelineFixtures.splice(0)) {
    if (fixture.pipelineId) {
      await fetch(`${backend.apiBase}/pipelines/${fixture.pipelineId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${backend.apiToken}` },
      }).catch(() => { /* best-effort cleanup */ });
    }
    for (const profileId of fixture.profileIds) {
      await fetch(`${backend.apiBase}/agent-profiles/${profileId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${backend.apiToken}` },
      }).catch(() => { /* best-effort cleanup */ });
    }
    for (const harnessId of fixture.harnessIds) {
      await fetch(`${backend.apiBase}/harnesses/${harnessId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${backend.apiToken}` },
      }).catch(() => { /* best-effort cleanup */ });
    }
  }
  await stub.close();
  await rm(projectDir, { recursive: true, force: true });
});

test.describe("Resolve with Agetor dialog", () => {
  test("locked worktree row + shared composer + create-on-existing-branch, and the branch survives task deletion", async ({
    page,
    request,
    backend,
  }) => {
    test.setTimeout(90_000);

    await gotoApp(page, backend.bootBase);
    const gitDialog = await openGitDialog(page);

    const row = gitDialog.getByRole("button", { name: `#${PR_NUMBER} ${PR_TITLE}` });
    await expect(row).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await row.click();

    await expect(gitDialog.getByText(PR_TITLE, { exact: true })).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    const resolveButton = gitDialog.getByRole("button", { name: "Resolve with Agetor", exact: true });
    await expect(resolveButton).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await resolveButton.click();

    const dlg = page.getByTestId("resolve-conflicts-dialog");
    await expect(dlg).toBeVisible();

    // --- Locked worktree row ---
    await expect(dlg.getByTestId("worktree-options-locked")).toBeVisible();
    // The same combined Select Projects control, locked to the PR's repo:
    // visible, disabled, and showing the repository's own name.
    const lockedProjects = dlg.getByTestId("select-projects-button");
    await expect(lockedProjects).toBeVisible();
    await expect(lockedProjects).toBeDisabled();
    await expect(lockedProjects).toContainText(path.basename(projectDir));
    const isolateToggle = dlg.getByTestId("isolate-toggle");
    await expect(isolateToggle).toBeChecked();
    await expect(isolateToggle).toBeDisabled();
    const lockedBranch = dlg.getByTestId("locked-branch");
    await expect(lockedBranch).toHaveValue(HEAD_BRANCH);
    await expect(lockedBranch).toHaveAttribute("readonly");

    // --- Seeded prompt ---
    const promptTextarea = dlg.getByTestId("prompt-textarea");
    await expect(promptTextarea).toBeVisible();
    await expect(async () => {
      const value = await promptTextarea.inputValue();
      expect(value).toContain(`origin/${BASE_BRANCH}`);
      expect(value).toContain(HEAD_BRANCH);
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    // --- Composer: slash autocomplete inserts on click (not Enter) ---
    await promptTextarea.click();
    await promptTextarea.evaluate((el: HTMLTextAreaElement) => {
      el.setSelectionRange(el.value.length, el.value.length);
    });
    await page.keyboard.type("\n/code-");

    const slashMenu = dlg.getByTestId("slash-autocomplete");
    await expect(slashMenu).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    const codeReviewRow = slashMenu.getByTestId("slash-autocomplete-row").filter({ hasText: "/code-review" });
    await expect(codeReviewRow).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    // Click the exact row rather than pressing Enter — the developer's real
    // `~/.claude/skills` leak into discovery and can reorder rows (see
    // issue-task.spec.ts's identical rationale).
    await codeReviewRow.click();
    await expect(async () => {
      expect(await promptTextarea.inputValue()).toContain("/code-review ");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    // --- Escape yields to the popover, not the dialog underneath it ---
    await page.keyboard.type(" tail");
    await page.keyboard.type("\n/co");
    await expect(slashMenu).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await page.keyboard.press("Escape");
    await expect(slashMenu).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await expect(dlg).toBeVisible();

    const extTrigger = dlg.getByTestId("extension-picker-trigger");
    const extPopover = dlg.getByTestId("extension-picker-popover");
    await extTrigger.click();
    await expect(extPopover).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await page.keyboard.press("Escape");
    await expect(extPopover).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await expect(dlg).toBeVisible();

    // --- Submit: create & start on the PR's head branch ---
    const submit = dlg.getByTestId("resolve-conflicts-submit");
    await expect(submit).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
    await submit.click();
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });

    const cardTitle = `Resolve conflicts: PR #${PR_NUMBER} — ${PR_TITLE}`;
    let task: TaskRow | null = null;
    await expect(async () => {
      task = await findTaskByTitle(request, backend, cardTitle);
      expect(task).not.toBeNull();
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    task = task!;

    const expectedBaseRef = gitOutput(projectDir, ["rev-parse", HEAD_BRANCH]);

    await expect(async () => {
      task = await findTaskByTitle(request, backend, cardTitle);
      expect(task?.isolation).toBe("worktree");
      expect(task?.branch).toBe(HEAD_BRANCH);
      expect(task?.branchSource).toBe("existing");
      expect(task?.baseRef).toBe(expectedBaseRef);
      expect(task?.worktreePath).toBeTruthy();
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    task = task!;
    const worktreePath = task.worktreePath!;

    // --- Delete: the existing branch survives, the worktree dir doesn't ---
    const delRes = await request.delete(`${backend.apiBase}/tasks/${task.id}`, {
      headers: { authorization: `Bearer ${backend.apiToken}` },
    });
    expect(delRes.ok()).toBeTruthy();

    await expect(async () => {
      expect(existsSync(worktreePath)).toBe(false);
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    // Invariant: agetor never deletes a `branchSource: "existing"` branch —
    // it's the user's own (here, the PR's real head branch), not one agetor
    // minted.
    expect(() => gitOutput(projectDir, ["rev-parse", "--verify", HEAD_BRANCH])).not.toThrow();
  });

  // -------------------------------------------------------------------------
  // Pipeline picker (docs/plans/pipeline-picker-git-modals.md)
  // -------------------------------------------------------------------------

  test("pipeline picker: summary, one selection, and create & start on the PR head branch", async ({
    page,
    request,
    backend,
  }) => {
    test.setTimeout(120_000);
    const suffix = Date.now();
    const pipelineName = `E2E PR pipeline ${suffix}`;
    const profileId = await createProfileRest(backend, `E2E PR pipeline profile ${suffix}`);
    const pipelineId = await createPipelineRest(backend, pipelineName, [
      makeStep({ id: `step-${suffix}`, name: "Plan", agentProfileId: profileId }),
    ]);
    trackPipelineFixture(pipelineId, [profileId]);

    await gotoApp(page, backend.bootBase);
    const dlg = await openResolveConflictsDialog(page);

    await expect(dlg.getByTestId("agent-profile-picker")).toBeVisible();
    await expect(dlg.getByTestId("launch-pipeline-summary")).toHaveCount(0);

    // One-selection: a profile pick, then a pipeline pick, drops the card.
    const agentPicker = dlg.getByTestId("agent-profile-picker");
    await agentPicker.getByTestId("agent-profile-picker-trigger").click();
    await page.locator(`[data-testid="agent-profile-picker-row"][data-profile-id="${profileId}"]`).click();
    // The picker's own trigger renders a chip with the same test id, so the
    // selected card is the last one.
    await expect(dlg.getByTestId("agent-profile-card").last()).toBeVisible();

    await pickPipeline(dlg, pipelineId);
    const summary = dlg.getByTestId("launch-pipeline-summary");
    await expect(summary).toBeVisible();
    await expect(summary).toContainText(pipelineName);
    await expect(summary).toContainText("1 step");
    await expect(summary).toContainText("starts with");
    await expect(dlg.getByTestId("agent-profile-card")).toHaveCount(0);
    await expect(dlg.getByTestId("agent-profile-picker")).toHaveCount(0);
    await expect(dlg.getByTestId("launch-pipeline-problem")).toHaveCount(0);

    await summary.getByTestId("launch-pipeline-change").click();
    await expect(dlg.getByTestId("launch-pipeline-summary")).toHaveCount(0);
    await expect(dlg.getByTestId("agent-profile-picker")).toBeVisible();
    // The profile picked before the pipeline stays cleared — Change restores
    // the manual block, not the profile it replaced (New Task parity).
    await expect(dlg.getByTestId("agent-profile-card")).toHaveCount(0);

    await pickPipeline(dlg, pipelineId);
    const submit = dlg.getByTestId("resolve-conflicts-submit");
    await expect(submit).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
    await submit.click();
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });

    const cardTitle = `Resolve conflicts: PR #${PR_NUMBER} — ${PR_TITLE}`;
    let task: TaskRow | null = null;
    await expect(async () => {
      task = await findTaskByTitle(request, backend, cardTitle);
      expect(task).not.toBeNull();
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    task = task!;
    createdTaskIds.push(task.id);

    await expect(async () => {
      const row = await findTaskByTitle(request, backend, cardTitle);
      expect(row?.pipelineId).toBe(pipelineId);
      expect(row?.agentProfileId ?? null).toBeNull();
      expect(row?.pipelineRun ?? null).not.toBeNull();
      // The PR dialog keeps its existing-branch worktree payload.
      expect(row?.isolation).toBe("worktree");
      expect(row?.branch).toBe(HEAD_BRANCH);
      expect(row?.branchSource).toBe("existing");
      expect(row?.worktreePath).toBeTruthy();
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    await request.delete(`${backend.apiBase}/tasks/${task.id}`, {
      headers: { authorization: `Bearer ${backend.apiToken}` },
    });
    createdTaskIds.splice(createdTaskIds.indexOf(task.id), 1);
  });

  test("pipeline picker: an unrunnable pipeline is listed but blocks Run task", async ({ page, backend }) => {
    test.setTimeout(90_000);
    const suffix = Date.now();
    const pipelineName = `E2E PR unrunnable pipeline ${suffix}`;
    const pipelineId = await createPipelineRest(backend, pipelineName, [
      makeStep({ id: `step-${suffix}`, name: "Plan", agentProfileId: null }),
    ]);
    trackPipelineFixture(pipelineId);

    await gotoApp(page, backend.bootBase);
    const dlg = await openResolveConflictsDialog(page);
    await pickPipeline(dlg, pipelineId);

    const problem = dlg.getByTestId("launch-pipeline-problem");
    await expect(problem).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(problem).toContainText('step "Plan" has no agent');
    await expect(dlg.getByTestId("resolve-conflicts-submit")).toBeDisabled();

    await dlg.getByTestId("launch-pipeline-change").click();
    await expect(problem).toHaveCount(0);
    await expect(dlg.getByTestId("resolve-conflicts-submit")).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
  });

  test("pipeline picker: the start-step harness — not the manual picker — decides availability", async ({
    page,
    backend,
  }) => {
    test.setTimeout(90_000);
    const suffix = Date.now();
    const harnessId = await createUnavailableHarnessRest(backend);
    const profileId = await createProfileRest(backend, `E2E PR unavailable profile ${suffix}`, harnessId);
    const pipelineName = `E2E PR unavailable pipeline ${suffix}`;
    const pipelineId = await createPipelineRest(backend, pipelineName, [
      makeStep({ id: `step-${suffix}`, name: "Plan", agentProfileId: profileId }),
    ]);
    trackPipelineFixture(pipelineId, [profileId], [harnessId]);

    await gotoApp(page, backend.bootBase);
    const dlg = await openResolveConflictsDialog(page);

    await pickPipeline(dlg, pipelineId);
    const problem = dlg.getByTestId("launch-pipeline-problem");
    await expect(problem).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(problem).toContainText("Deliberately Unavailable Harness is not available");
    await expect(dlg.getByTestId("resolve-conflicts-submit")).toBeDisabled();

    await dlg.getByTestId("launch-pipeline-change").click();
    await expect(problem).toHaveCount(0);
    await expect(dlg.getByTestId("resolve-conflicts-submit")).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
  });

  test("pipeline picker: an available start-step harness overrides an unavailable manual pick", async ({
    page,
    backend,
  }) => {
    // Mirror of the test above, and the case that fails if the PR dialog's
    // launch identity regresses to the hidden manual picker: the pipeline is
    // runnable while the manually-picked harness is not, so only the
    // start-step profile can make submit enabled.
    test.setTimeout(90_000);
    const suffix = Date.now();
    const manualHarnessLabel = `Deliberately Unavailable Manual Harness ${suffix}`;
    const harnessId = await createUnavailableHarnessRest(backend, manualHarnessLabel);
    const profileId = await createProfileRest(backend, `E2E PR available start profile ${suffix}`);
    const pipelineName = `E2E PR available start pipeline ${suffix}`;
    const pipelineId = await createPipelineRest(backend, pipelineName, [
      makeStep({ id: `step-${suffix}`, name: "Plan", agentProfileId: profileId }),
    ]);
    trackPipelineFixture(pipelineId, [profileId], [harnessId]);

    await gotoApp(page, backend.bootBase);
    const dlg = await openResolveConflictsDialog(page);

    // A plain single-agent launch on the unavailable harness is blocked.
    await pickHarness(dlg, manualHarnessLabel);
    const hint = dlg.getByTestId("launch-agent-unavailable-hint");
    await expect(hint).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(hint).toContainText("not found on PATH");
    const submit = dlg.getByTestId("resolve-conflicts-submit");
    await expect(submit).toBeDisabled();

    // The pipeline's available start-step harness is the effective identity.
    await pickPipeline(dlg, pipelineId);
    await expect(dlg.getByTestId("launch-pipeline-problem")).toHaveCount(0);
    await expect(submit).toBeEnabled({ timeout: CONVERGE_TIMEOUT });

    // Change returns to the still-unavailable manual harness — blocked again.
    await dlg.getByTestId("launch-pipeline-change").click();
    await expect(submit).toBeDisabled();
  });

  test("launch parity: the PR dialog carries the same launch fields, status, gate and layout as the issue dialog", async ({ page, backend }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const manualHarnessLabel = `Parity Unavailable Harness ${Date.now()}`;
    const harnessId = await createUnavailableHarnessRest(backend, manualHarnessLabel);
    trackPipelineFixture("", [], [harnessId]);

    await gotoApp(page, backend.bootBase);
    await openNewTask(page);
    const dlg = await openResolveConflictsDialog(page);

    // Labelled fields, the model refresh button and the profile picker's "Manage agents…" row.
    await expect(dlg.getByTestId("launch-refresh-models")).toBeVisible();
    await expect(dlg.getByTestId("launch-harness-picker-trigger")).toHaveAccessibleName(/^Harness\b/);
    await expect(dlg.getByTestId("launch-model-picker-trigger")).toHaveAccessibleName(/^Model\b/);
    await expect(dlg.getByTestId("launch-effort-picker-trigger")).toHaveAccessibleName(/^Effort\b/);
    await dlg.getByTestId("agent-profile-picker-trigger").click();
    await expect(page.getByTestId("agent-profile-picker-manage")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dlg).toBeVisible();

    // Two columns from md: the prompt on the left, the Workspace / Agent sections on the right,
    // and the footer in view.
    const prompt = await dlg.getByTestId("prompt-textarea").boundingBox();
    const workspace = await dlg.getByTestId("launch-section-workspace").boundingBox();
    expect(workspace!.x).toBeGreaterThan(prompt!.x + prompt!.width - 8);
    await expect(dlg.getByTestId("resolve-conflicts-submit")).toBeInViewport();

    // Status dot: the available stub is "ok"; a harness whose binary is missing reads "error".
    await expect(dlg.getByTestId("launch-harness-picker-trigger").getByTestId("launch-harness-status")).toHaveAttribute("data-tone", "ok", {
      timeout: CONVERGE_TIMEOUT,
    });
    expect(await harnessStatus(dlg, manualHarnessLabel)).toBe("error");

    // Picking it blocks Run with the hint under the picker AND the reason beside the button.
    await pickHarness(dlg, manualHarnessLabel);
    await expect(dlg.getByTestId("launch-agent-unavailable-hint")).toContainText("not found on PATH", { timeout: CONVERGE_TIMEOUT });
    const submit = dlg.getByTestId("resolve-conflicts-submit");
    await expect(submit).toBeDisabled();
    const reason = dlg.getByTestId("launch-run-blocked-reason");
    await expect(reason).toContainText("can't start");
    // The dialog's Run points at ITS reason, not at the always-mounted panel's.
    const describedBy = await submit.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(await reason.getAttribute("id")).toBe(describedBy);
    // The always-mounted panel renders its own reason (its form is empty): ids stay unique.
    await expect(page.getByTestId("new-task-panel").getByTestId("launch-run-blocked-reason")).toBeVisible();
    await expect(page.locator(`[id="${describedBy}"]`)).toHaveCount(1);
  });

  test("a failed harness fetch shows the error, not a footer reason about a form that is not on screen", async ({ page, backend }) => {
    test.setTimeout(90_000);
    await gotoApp(page, backend.bootBase);

    // Open the Git dialog on the PR by hand: the shared helper waits for the prompt field, which
    // a failed fetch never renders.
    await page.getByRole("button", { name: "Git", exact: true }).click();
    const gitDialog = page.getByRole("dialog");
    await expect(gitDialog).toBeVisible();
    const projectSelect = gitDialog.getByRole("combobox", { name: "Repository" });
    await expect(projectSelect).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    if ((await projectSelect.inputValue()) !== projectDir) await projectSelect.selectOption({ value: projectDir });
    await gitDialog.getByRole("button", { name: `#${PR_NUMBER} ${PR_TITLE}` }).click();
    const resolveButton = gitDialog.getByRole("button", { name: "Resolve with Agetor", exact: true });
    await expect(resolveButton).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // The dialog fetches the harnesses itself when it opens; fail that one request.
    const harnessesUrl = (url: URL) => url.pathname === "/harnesses";
    await page.route(harnessesUrl, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "harnesses unavailable" }) }),
    );
    await resolveButton.click();
    const dlg = page.getByTestId("resolve-conflicts-dialog");
    await expect(dlg).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(dlg.getByText("harnesses unavailable")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    // No form is on screen, so the footer neither says "Add a project" nor "Checking … availability".
    await expect(dlg.getByTestId("launch-run-blocked-reason")).toHaveCount(0);
    await expect(dlg.getByTestId("resolve-conflicts-submit")).toBeDisabled();
    await page.unroute(harnessesUrl);
  });

  test("manage agents: from a clean draft the row closes both dialogs and opens Settings → Agents", async ({ page, backend }) => {
    test.setTimeout(90_000);
    await gotoApp(page, backend.bootBase);
    const dlg = await openResolveConflictsDialog(page);

    // The PR dialog's own wiring (PullActions → App's openSettingsAgentsFromGit), not the issue one.
    await dlg.getByTestId("agent-profile-picker-trigger").click();
    const manage = page.getByTestId("agent-profile-picker-manage");
    await expect(manage).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await manage.click();

    const settings = page.getByRole("dialog").filter({ has: page.locator("#settings-dialog-title") });
    await expect(settings).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(settings.getByRole("button", { name: "Agents", exact: true })).toHaveAttribute("aria-current", "page");
    // Nothing was typed, so no discard confirm was asked, and no launch or Git dialog is left
    // stacked under Settings.
    await expect(page.getByText("Discard this task draft and open Settings → Agents?")).toHaveCount(0);
    await expect(dlg).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(1);
  });

  test("while Run task is in flight, the header Close and Cancel are disabled and dimmed; the created task closes the dialog", async ({
    page,
    request,
    backend,
  }) => {
    test.setTimeout(90_000);
    const auth = { authorization: `Bearer ${backend.apiToken}` };
    const before = new Set(
      ((await (await request.get(`${backend.apiBase}/tasks`, { headers: auth })).json()) as TaskRow[]).map((t) => t.id),
    );
    await gotoApp(page, backend.bootBase);
    const dlg = await openResolveConflictsDialog(page);

    // Hold the create request so the dialog stays in its busy state until the gate opens.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = 0;
    const tasksUrl = (url: URL) => url.pathname === "/tasks";
    await page.route(tasksUrl, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      held++;
      await gate;
      await route.continue();
    });

    const submit = dlg.getByTestId("resolve-conflicts-submit");
    await expect(submit).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
    await submit.click();
    // Release the held create even when an assertion below fails, so the route never hangs.
    try {
      await expect.poll(() => held, { timeout: CONVERGE_TIMEOUT }).toBe(1);

      const close = dlg.getByRole("button", { name: "Close", exact: true });
      await expect(close).toBeDisabled();
      await expect(close).toHaveCSS("opacity", "0.5");
      await expect(dlg.getByTestId("launch-cancel")).toBeDisabled();
      await expect(submit).toBeDisabled();
      await expect(submit).toContainText("Running");
      await expect(dlg.getByTestId("launch-harness-picker-trigger")).toBeDisabled();
    } finally {
      release();
    }
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await page.unroute(tasksUrl);
    const cardTitle = `Resolve conflicts: PR #${PR_NUMBER} — ${PR_TITLE}`;
    let created: TaskRow | undefined;
    await expect(async () => {
      const rows = (await (await request.get(`${backend.apiBase}/tasks`, { headers: auth })).json()) as TaskRow[];
      created = rows.find((t) => t.title === cardTitle && !before.has(t.id));
      expect(created).toBeTruthy();
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    createdTaskIds.push(created!.id);
    expect(held).toBe(1);
  });

  test("pipeline picker: Manage pipelines closes both dialogs, confirming a dirty draft first", async ({ page, backend }) => {
    test.setTimeout(90_000);
    await gotoApp(page, backend.bootBase);

    // Dirty: a typed prompt asks before discarding.
    let dlg = await openResolveConflictsDialog(page);
    await dlg.getByTestId("prompt-textarea").fill("draft that must not be lost silently");
    let manage = await openPipelineManageRow(dlg);
    await manage.click();

    const confirmTitle = page.getByText("Discard this task draft and open Pipelines?");
    const confirmDialog = page
      .locator('[role="dialog"]')
      .filter({ has: page.getByText("Discard this task draft and open Pipelines?") });
    await expect(confirmTitle).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await confirmDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(confirmTitle).toBeHidden();
    await expect(dlg).toBeVisible();
    await expect(page.getByTestId("pipelines-page")).toHaveCount(0);

    // Confirming closes both stacked dialogs before navigating.
    manage = await openPipelineManageRow(dlg);
    await manage.click();
    await expect(confirmTitle).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await confirmDialog.getByRole("button", { name: "Discard draft", exact: true }).click();
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipelines-page")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Clean: a fresh dialog goes straight through, no confirm.
    await page.getByTestId("pipelines-back").click();
    await expect(page.getByTestId("pipelines-page")).toHaveCount(0, { timeout: CONVERGE_TIMEOUT });
    dlg = await openResolveConflictsDialog(page);
    manage = await openPipelineManageRow(dlg);
    await manage.click();
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await expect(page.getByTestId("pipelines-page")).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  });
});
