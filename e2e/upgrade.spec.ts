import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";
import { gotoApp } from "./helpers";

/** The first start of 2.0 on the data of a 1.x (docs/architecture/crews.md#earlier-tasks). */

test("every task of 1.x is in Earlier tasks, with what was said in it, and the old database is kept", async ({ page, freshBackend }) => {
  const repo = path.join(freshBackend.dataDir, "e2e-folders", "storefront");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  await freshBackend.stop();
  for (const end of ["", "-wal", "-shm"]) rmSync(path.join(freshBackend.dataDir, `agetor.sqlite${end}`), { force: true });
  execFileSync("bun", [fileURLToPath(new URL("./make-1x-data.ts", import.meta.url)), freshBackend.dataDir, repo]);
  await freshBackend.start();
  expect(existsSync(path.join(freshBackend.dataDir, "agetor-1.x.sqlite"))).toBe(true);

  await gotoApp(page, freshBackend.bootBase);
  await expect(page.getByTestId("projects-panel").getByTestId("project-row")).toHaveText([/Earlier tasks/]);
  const tasks = page.getByTestId("tasks-panel");
  await expect(tasks.locator("[data-task-id]").filter({ hasText: "Fix the total" })).toBeVisible();
  await expect(page.getByText("Old idea")).toHaveCount(0);

  // The orchestrator is there and has said and done nothing.
  await expect(page.getByTestId("project-chat")).toBeVisible();
  await page.getByRole("tab", { name: "Setup" }).click();
  await expect(page.getByTestId("project-folders")).toContainText("storefront");

  await tasks.locator("[data-task-id]").filter({ hasText: "Fix the total" }).click();
  await expect(page.getByText("The total counts the discount once now.")).toBeVisible();
});
