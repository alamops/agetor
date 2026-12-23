import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { startGitHubStub, type GitHubStub, type StubRoute } from "./github-stub";

/**
 * E2E coverage for "Review with Agetor" and "Reply with Agetor"
 * (`src/mainview/components/kanban/PullAgentTaskDialog.tsx`), opened from the
 * Git dialog's PR detail. The fixture repo, stub PR and auxiliary routes are
 * copied in shape from `resolve-conflicts.spec.ts` (specs here don't
 * cross-import), with a clean PR, one conversation comment and one inline
 * review comment.
 *
 * The dialog fetches, then creates the task at `origin/<head>`. The fixture's
 * origin is a fake GitHub URL, so that fetch fails and the dialog falls back to
 * the local head branch: the task's pinned base is the feature commit, on a
 * fresh branch of its own (never the PR's head branch itself).
 */

const REPO_PATH = "/repos/e2e-org/e2e-repo";
const PR_NUMBER = 42;
const PR_TITLE = "e2e pull request to review";
const HEAD_BRANCH = "review-feature-branch";
const BASE_BRANCH = "main";
const CONVERSATION_COMMENT_ID = 5101;
const REVIEW_COMMENT_ID = 5202;
const REVIEW_ROOT_ID = 5200;
const CONVERGE_TIMEOUT = 30_000;

let stub: GitHubStub;
let projectDir: string;
const createdTaskIds: string[] = [];

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

function gitOutput(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "agetor-e2e-pull-agent-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "e2e@example.com"]);
  git(dir, ["config", "user.name", "e2e"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  git(dir, ["remote", "add", "origin", "https://github.com/e2e-org/e2e-repo.git"]);
  await writeFile(path.join(dir, "README.md"), "e2e fixture repo\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);
  git(dir, ["checkout", "-q", "-b", HEAD_BRANCH]);
  await writeFile(path.join(dir, "FEATURE.md"), "feature marker\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "feature commit"]);
  git(dir, ["checkout", "-q", "main"]);
  return dir;
}

async function registerProject(apiBase: string, apiToken: string, dir: string): Promise<void> {
  const res = await fetch(`${apiBase}/projects`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ path: dir }),
  });
  if (!res.ok) throw new Error(`POST /projects -> ${res.status}: ${await res.text()}`);
}

function prPayload() {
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
    comments: 1,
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
    mergeable: true,
    mergeable_state: "clean",
    rebaseable: true,
    merged: false,
    auto_merge: null,
  };
}

const conversationComment = {
  id: CONVERSATION_COMMENT_ID,
  body: "Does this cover the mobile layout?",
  html_url: `https://github.com/e2e-org/e2e-repo/pull/${PR_NUMBER}#issuecomment-${CONVERSATION_COMMENT_ID}`,
  user: { login: "e2e-reviewer", avatar_url: null, html_url: null },
  created_at: "2026-08-19T10:00:00Z",
  updated_at: "2026-08-19T10:00:00Z",
};

const reviewComment = {
  id: REVIEW_COMMENT_ID,
  body: "Why is this clamped?",
  html_url: `https://github.com/e2e-org/e2e-repo/pull/${PR_NUMBER}#discussion_r${REVIEW_COMMENT_ID}`,
  user: { login: "e2e-inline-reviewer", avatar_url: null, html_url: null },
  created_at: "2026-08-19T11:00:00Z",
  updated_at: "2026-08-19T11:00:00Z",
  path: "FEATURE.md",
  line: 1,
  side: "RIGHT",
  subject_type: "line",
  in_reply_to_id: REVIEW_ROOT_ID,
};

function routes(): StubRoute[] {
  return [
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls$`), body: [prPayload()] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}$`), body: prPayload() },
    { method: "GET", path: "/user", body: { login: "e2e-user", id: 1 } },
    {
      method: "GET",
      path: new RegExp(`^${REPO_PATH}$`),
      body: { permissions: { push: true, admin: true, maintain: true }, default_branch: "main" },
    },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}/commits$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}/comments$`), body: [reviewComment] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/${PR_NUMBER}/reviews$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${PR_NUMBER}/comments$`), body: [conversationComment] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/commits/[^/]+/check-runs$`), body: { check_runs: [] } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/commits/[^/]+/status$`), body: { state: "success", statuses: [] } },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/labels$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/milestones$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/assignees$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/releases$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/${PR_NUMBER}/reactions$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/issues/comments/\\d+/reactions$`), body: [] },
    { method: "GET", path: new RegExp(`^${REPO_PATH}/pulls/comments/\\d+/reactions$`), body: [] },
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

/** Opens the Git dialog on this spec's repo and the PR's detail view. */
async function openPullDetail(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Git", exact: true }).click();
  const gitDialog = page.getByRole("dialog");
  await expect(gitDialog).toBeVisible();
  const projectSelect = gitDialog.getByRole("combobox", { name: "Repository" });
  const reviewButton = gitDialog.getByTestId("pull-review-with-agent");
  await expect(projectSelect.or(reviewButton).first()).toBeVisible({ timeout: CONVERGE_TIMEOUT });
  if (await projectSelect.isVisible()) {
    if ((await projectSelect.inputValue()) !== projectDir) {
      await projectSelect.selectOption({ value: projectDir });
    }
    const row = gitDialog.getByRole("button", { name: `#${PR_NUMBER} ${PR_TITLE}` });
    await expect(row).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await row.click();
  }
  // Enabled once the mergeability fetch has given the PR's branches.
  await expect(reviewButton).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
  return gitDialog;
}

interface TaskRow {
  id: string;
  title: string;
  isolation: "worktree" | "none";
  branch: string | null;
  branchSource: "created" | "existing";
  baseRef: string | null;
}

async function findTaskByTitle(request: APIRequestContext, backend: E2EBackend, title: string): Promise<TaskRow | null> {
  const res = await request.get(`${backend.apiBase}/tasks`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
  });
  expect(res.ok()).toBeTruthy();
  const rows = (await res.json()) as TaskRow[];
  return rows.find((r) => r.title === title) ?? null;
}

test.beforeAll(async ({ backend }) => {
  projectDir = await initRepo();
  await registerProject(backend.apiBase, backend.apiToken, projectDir);
  stub = await startGitHubStub(backend.githubStubPort, routes());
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

test.describe("Review and Reply with Agetor", () => {
  test("Review with Agetor seeds a review prompt and starts a task at the PR head on a branch of its own", async ({
    page,
    request,
    backend,
  }) => {
    test.setTimeout(90_000);
    await gotoApp(page, backend.bootBase);
    const gitDialog = await openPullDetail(page);
    await gitDialog.getByTestId("pull-review-with-agent").click();

    const dlg = page.getByTestId("pull-agent-dialog");
    await expect(dlg).toBeVisible();
    await expect(dlg).toHaveAttribute("data-purpose", "review");
    await expect(dlg.getByText("Review with Agetor", { exact: true })).toBeVisible();
    await expect(dlg.getByTestId("locked-branch")).toHaveValue(`origin/${HEAD_BRANCH}`);

    // The same launch fields as the other Git dialogs.
    await expect(dlg.getByTestId("launch-section-agent")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    const promptTextarea = dlg.getByTestId("prompt-textarea");
    await expect(async () => {
      const value = await promptTextarea.inputValue();
      expect(value).toContain(`e2e-org/e2e-repo PR #${PR_NUMBER}`);
      expect(value).toContain(`git diff origin/${BASE_BRANCH}...HEAD`);
      expect(value).toContain("Don't post anything");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    // A review doesn't post by default; turning it on rewrites the seeded prompt.
    const postSwitch = dlg.getByTestId("pull-agent-post-toggle").getByRole("switch");
    await expect(postSwitch).toHaveAttribute("aria-checked", "false");
    await postSwitch.click();
    await expect(async () => {
      expect(await promptTextarea.inputValue()).toContain(`gh pr review ${PR_NUMBER}`);
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    await postSwitch.click();
    await expect(async () => {
      expect(await promptTextarea.inputValue()).not.toContain("gh pr review");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    const submit = dlg.getByTestId("pull-agent-submit");
    await expect(submit).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
    await submit.click();
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await expect(gitDialog.getByTestId("pull-agent-started")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    const title = `Review PR #${PR_NUMBER}: ${PR_TITLE}`;
    const expectedBase = gitOutput(projectDir, ["rev-parse", HEAD_BRANCH]);
    let task: TaskRow | null = null;
    await expect(async () => {
      task = await findTaskByTitle(request, backend, title);
      expect(task).not.toBeNull();
      expect(task?.isolation).toBe("worktree");
      expect(task?.branchSource).toBe("created");
      expect(task?.baseRef).toBe(expectedBase);
      expect(task?.branch).not.toBe(HEAD_BRANCH);
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    createdTaskIds.push(task!.id);
  });

  test("Reply with Agetor on a conversation comment and on an inline review comment", async ({ page, backend }) => {
    test.setTimeout(90_000);
    await gotoApp(page, backend.bootBase);
    const gitDialog = await openPullDetail(page);

    // --- Conversation comment: posts with `gh pr comment` by default ---
    const conversationButton = gitDialog.getByTestId("comment-reply-with-agent");
    await expect(conversationButton).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await conversationButton.click();
    const dlg = page.getByTestId("pull-agent-dialog");
    await expect(dlg).toBeVisible();
    await expect(dlg).toHaveAttribute("data-purpose", "reply");
    await expect(dlg.getByTestId("pull-agent-comment")).toContainText(conversationComment.body);
    const promptTextarea = dlg.getByTestId("prompt-textarea");
    const postSwitch = dlg.getByTestId("pull-agent-post-toggle").getByRole("switch");
    await expect(postSwitch).toHaveAttribute("aria-checked", "true");
    await expect(async () => {
      const value = await promptTextarea.inputValue();
      expect(value).toContain("e2e-reviewer wrote");
      expect(value).toContain(`> ${conversationComment.body}`);
      expect(value).toContain(`gh pr comment ${PR_NUMBER}`);
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    await postSwitch.click();
    await expect(async () => {
      expect(await promptTextarea.inputValue()).toContain("Don't post anything");
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    await dlg.getByTestId("launch-cancel").click();
    await expect(dlg).toBeHidden();

    // --- Inline review comment: replies in the thread's root comment ---
    const inlineButton = gitDialog.getByTestId("review-comment-reply-with-agent");
    await expect(inlineButton).toBeVisible({ timeout: CONVERGE_TIMEOUT });
    await inlineButton.click();
    await expect(dlg).toBeVisible();
    await expect(dlg.getByTestId("pull-agent-comment")).toContainText("FEATURE.md");
    await expect(async () => {
      const value = await promptTextarea.inputValue();
      expect(value).toContain("e2e-inline-reviewer wrote on `FEATURE.md:");
      expect(value).toContain(`/pulls/${PR_NUMBER}/comments/${REVIEW_ROOT_ID}/replies`);
      // A new comment re-seeds the prompt: nothing of the previous draft remains.
      expect(value).not.toContain(conversationComment.body);
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    await expect(postSwitch).toHaveAttribute("aria-checked", "true");
    await dlg.getByTestId("launch-cancel").click();
    await expect(dlg).toBeHidden();
  });

  test("Send to an existing task: the review prompt goes to a task that already ran, as a message", async ({ page, backend }) => {
    test.setTimeout(90_000);
    const headers = { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" };
    const title = "e2e existing task for a review";
    const created = await fetch(`${backend.apiBase}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({ title, prompt: "warm up", agent: "claude-code", workdir: projectDir, isolation: "none" }),
    });
    expect(created.ok).toBeTruthy();
    const taskId = ((await created.json()) as { id: string }).id;
    createdTaskIds.push(taskId);
    const started = await fetch(`${backend.apiBase}/tasks/${taskId}/start`, { method: "POST", headers });
    expect(started.ok).toBeTruthy();
    await expect(async () => {
      const res = await fetch(`${backend.apiBase}/tasks/${taskId}`, { headers });
      const row = (await res.json()) as { hasOpenableRun: boolean; column: string };
      expect(row.hasOpenableRun).toBe(true);
      expect(row.column).not.toBe("running");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    // A multi-project task that includes this project is listed as one of its tasks.
    const otherRepo = await initRepo();
    const multiTitle = "e2e multi-project task";
    const multiCreated = await fetch(`${backend.apiBase}/tasks`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: multiTitle,
        prompt: "p",
        agent: "claude-code",
        isolation: "worktree",
        repositories: [{ path: projectDir }, { path: otherRepo }],
      }),
    });
    expect(multiCreated.ok).toBeTruthy();
    const multiId = ((await multiCreated.json()) as { id: string }).id;
    createdTaskIds.push(multiId);

    await gotoApp(page, backend.bootBase);
    const gitDialog = await openPullDetail(page);
    await gitDialog.getByTestId("pull-review-with-agent").click();
    const dlg = page.getByTestId("pull-agent-dialog");
    await expect(dlg).toBeVisible();

    await dlg.getByTestId("launch-target-existing").click();
    await expect(dlg.getByTestId("launch-section-agent")).toBeHidden();
    const submit = dlg.getByTestId("pull-agent-submit");
    await expect(submit).toHaveText(/Send to task/);
    await expect(submit).toBeDisabled();

    await dlg.getByTestId("existing-task-picker").click();
    const multiOption = page.locator(`[data-testid="existing-task-picker-option"][data-value="${multiId}"]`);
    await expect(multiOption).toBeVisible();
    await expect(multiOption).toContainText("2 projects");
    await page.locator(`[data-testid="existing-task-picker-option"][data-value="${taskId}"]`).click();
    await expect(dlg.getByTestId("existing-task-route")).toBeVisible({ timeout: CONVERGE_TIMEOUT });

    // The seed no longer claims a fresh checkout: the task's directory holds its own work.
    const promptTextarea = dlg.getByTestId("prompt-textarea");
    await expect(async () => {
      const value = await promptTextarea.inputValue();
      expect(value).toContain("new to this conversation");
      expect(value).toContain(`git diff 'origin/${BASE_BRANCH}...origin/${HEAD_BRANCH}'`);
      expect(value).not.toContain("fresh checkout");
    }).toPass({ timeout: CONVERGE_TIMEOUT });

    await expect(submit).toBeEnabled({ timeout: CONVERGE_TIMEOUT });
    await submit.click();
    await expect(dlg).toBeHidden({ timeout: CONVERGE_TIMEOUT });
    await expect(gitDialog.getByTestId("pull-agent-started")).toContainText("Sent to the task");

    // The message landed on that task; no new task was created.
    await expect(async () => {
      const res = await fetch(`${backend.apiBase}/tasks/${taskId}/messages/history?limit=200`, { headers });
      const { messages } = (await res.json()) as { messages: { taskId: string; text: string }[] };
      expect(messages.some((m) => m.taskId === taskId && m.text.includes("Do a thorough code review"))).toBe(true);
    }).toPass({ timeout: CONVERGE_TIMEOUT });
    await rm(otherRepo, { recursive: true, force: true });
  });
});
