import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { startGitHubStub, type GitHubStub, type StubRoute } from "./github-stub";
import { initWorkspaceRepo, workspaceRoutes } from "./git-workspace-fixture";

/**
 * A refused GitHub token is a two-step detour, not a dead end: the Git
 * dialog's list shows the credential panel, its button opens the Connect
 * flow, and a pasted token is saved, checked against the repository and the
 * list reloads (docs/architecture/git-workspace.md#credential-errors).
 * `AGETOR_GIT_SHOTS_DIR` also writes screenshots of each step.
 */

const SHOTS_DIR = process.env.AGETOR_GIT_SHOTS_DIR ?? "";
const CONVERGE = 30_000;

let stub: GitHubStub | undefined;
let projectDir: string | undefined;

/** Every request answers 401, as GitHub does for a revoked token. */
const refusedRoutes = (): StubRoute[] => [
  { path: /.*/, status: 401, body: { message: "Bad credentials" } },
];

test.beforeAll(async ({ backend }) => {
  projectDir = await initWorkspaceRepo();
  const res = await fetch(`${backend.apiBase}/projects`, {
    method: "POST",
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectDir }),
  });
  if (!res.ok) throw new Error(`POST /projects -> ${res.status}`);
  stub = await startGitHubStub(backend.githubStubPort, refusedRoutes());
  if (SHOTS_DIR) await mkdir(SHOTS_DIR, { recursive: true });
});

test.afterAll(async () => {
  try {
    if (stub) await stub.close();
  } finally {
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  }
});

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS_DIR) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
}

for (const theme of ["light", "dark"] as const) {
  test(`a refused token opens the Connect flow and a new one reloads the list (${theme})`, async ({ page, backend }) => {
    test.skip(theme === "dark" && !SHOTS_DIR, "the dark pass only takes screenshots");
    test.setTimeout(120_000);
    stub!.setRoutes(refusedRoutes());
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await gotoApp(page, backend.bootBase);
    await page.getByRole("button", { name: "Git", exact: true }).click();
    const git = page.getByRole("dialog").first();
    const projectSelect = git.getByRole("combobox", { name: "Repository" });
    await expect(projectSelect).toBeVisible({ timeout: CONVERGE });
    if ((await projectSelect.inputValue()) !== projectDir) await projectSelect.selectOption({ value: projectDir! });

    const panel = git.getByTestId("credential-error-panel");
    await expect(panel).toBeVisible({ timeout: CONVERGE });
    await expect(panel).toContainText("GitHub refused the saved token");
    await shot(page, `${theme}-1-credential-panel`);

    await panel.getByRole("button", { name: "Replace token" }).click();
    const fix = page.getByTestId("credential-fix-dialog");
    await expect(fix).toBeVisible();
    await expect(fix).toContainText("Connect GitHub to Agetor");
    await expect(fix).toContainText("github.com");
    await shot(page, `${theme}-2-connect-dialog`);

    const save = fix.getByTestId("credential-fix-save");
    await expect(save).toBeDisabled();
    await fix.getByTestId("credential-fix-token").fill("ghp_e2e_new_token");
    await expect(save).toBeEnabled();
    await shot(page, `${theme}-3-token-pasted`);

    // A token GitHub still refuses stays filled in, with a way to check again.
    await save.click();
    await expect(fix.getByTestId("credential-fix-error")).toContainText("didn't accept it", { timeout: CONVERGE });
    await expect(fix.getByTestId("credential-fix-token")).toHaveValue("ghp_e2e_new_token");
    await shot(page, `${theme}-3b-check-failed`);

    // GitHub accepts it now.
    stub!.setRoutes(workspaceRoutes());
    await fix.getByTestId("credential-fix-recheck").click();
    await expect(fix.getByTestId("credential-fix-done")).toContainText("Connected as @e2e-user", { timeout: CONVERGE });
    await shot(page, `${theme}-4-connected`);

    await fix.getByTestId("credential-fix-continue").click();
    await expect(fix).toBeHidden();
    await expect(panel).toBeHidden({ timeout: CONVERGE });
    await expect(git.getByText("Add offline sync for the task queue").first()).toBeVisible({ timeout: CONVERGE });

    // Leave no token behind for the next test.
    await fetch(`${backend.apiBase}/github/tokens/github.com`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${backend.apiToken}` },
    });
  });
}
