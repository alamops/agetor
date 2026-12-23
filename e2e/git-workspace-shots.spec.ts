import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { test, expect, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { startGitHubStub, type GitHubStub } from "./github-stub";
import { initWorkspaceRepo, MAIN_ISSUE, MAIN_PR } from "./git-workspace-fixture";

/**
 * Screenshot tour of the Git workspace on a realistic repository: the PR list,
 * a PR's page, the issue list, an issue's page and the New PR form. Opt-in:
 * runs only when `AGETOR_GIT_SHOTS_DIR` names the folder to write to.
 */

const SHOTS_DIR = process.env.AGETOR_GIT_SHOTS_DIR ?? "";
const CONVERGE = 30_000;

let stub: GitHubStub | undefined;
let projectDir: string | undefined;

test.skip(!SHOTS_DIR, "set AGETOR_GIT_SHOTS_DIR to take the Git workspace screenshots");

test.beforeAll(async ({ backend }) => {
  if (!SHOTS_DIR) return;
  const { workspaceRoutes } = await import("./git-workspace-fixture");
  projectDir = await initWorkspaceRepo();
  const res = await fetch(`${backend.apiBase}/projects`, {
    method: "POST",
    headers: { authorization: `Bearer ${backend.apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ path: projectDir }),
  });
  if (!res.ok) throw new Error(`POST /projects -> ${res.status}`);
  stub = await startGitHubStub(backend.githubStubPort, workspaceRoutes());
  await mkdir(SHOTS_DIR, { recursive: true });
});

test.afterAll(async () => {
  if (!SHOTS_DIR) return;
  try {
    if (stub) await stub.close();
  } finally {
    if (projectDir) await rm(projectDir, { recursive: true, force: true });
  }
});

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
}

for (const theme of ["light", "dark"] as const) {
  test(`Git workspace tour (${theme})`, async ({ page, backend }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await gotoApp(page, backend.bootBase);
    await page.getByRole("button", { name: "Git", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    const projectSelect = dialog.getByRole("combobox", { name: "Repository" });
    await expect(projectSelect).toBeVisible({ timeout: CONVERGE });
    if ((await projectSelect.inputValue()) !== projectDir) await projectSelect.selectOption({ value: projectDir! });
    await expect(dialog.getByText("Add offline sync for the task queue").first()).toBeVisible({ timeout: CONVERGE });
    await shot(page, `${theme}-1-pr-list`);

    await dialog.getByText("Add offline sync for the task queue").first().click();
    await expect(dialog.getByText("Queue messages in IndexedDB while offline").first()).toBeVisible({ timeout: CONVERGE });
    await page.waitForTimeout(1500);
    await shot(page, `${theme}-2-pr-detail`);
    const tabs = ["Commits", "Checks", "Files changed"];
    for (const [i, tab] of tabs.entries()) {
      const t = dialog.getByRole("tab", { name: new RegExp(`^${tab}`) });
      if (await t.count()) {
        await t.first().click();
        await shot(page, `${theme}-2${String.fromCharCode(98 + i)}-pr-${tab.toLowerCase().replace(" ", "-")}`);
      }
    }
    if (!(await dialog.getByRole("tab").count())) {
      // Before the redesign: one long page. Capture it scrolled down.
      const scroller = dialog.locator(".overflow-y-auto").last();
      await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight / 3; });
      await shot(page, `${theme}-2b-pr-detail-scrolled`);
      await scroller.evaluate((el) => { el.scrollTop = (el.scrollHeight * 2) / 3; });
      await shot(page, `${theme}-2c-pr-detail-scrolled`);
    }

    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: /^Issues/ }).first().click();
    await expect(dialog.getByText("Tasks lose their scroll position after a restart").first()).toBeVisible({ timeout: CONVERGE });
    await shot(page, `${theme}-3-issue-list`);
    await dialog.getByText("Tasks lose their scroll position after a restart").first().click();
    await expect(dialog.getByText("I can reproduce this on 2.3.1", { exact: false }).first()).toBeVisible({ timeout: CONVERGE });
    await shot(page, `${theme}-4-issue-detail`);

    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: /^Pull requests|^PRs/ }).first().click();
    await dialog.getByRole("button", { name: /^New (PR|pull request)/ }).first().click();
    await shot(page, `${theme}-5-new-pr`);
    void MAIN_PR;
    void MAIN_ISSUE;
  });
}
