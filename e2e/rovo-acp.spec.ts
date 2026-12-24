import { fileURLToPath } from "node:url";
import { test, expect } from "./fixtures";
import { gotoApp, registerGitProject, selectProject } from "./helpers";
import {
  openNewTask,
  expectEffortDisabled,
  expectModel,
  fillNewTask,
  modeField,
  pickHarness,
  runTaskButton,
} from "./launch-helpers";

// Only the Rovo stub should be discovered and turned on automatically.
const missing = fileURLToPath(new URL("./not-installed", import.meta.url));
test.use({
  backendEnv: {
    AGETOR_E2E_ROVO_STUB: "1",
    AGETOR_HARNESS_AUTO_ENABLE: "1",
    AGETOR_CODEX_BIN: missing,
    AGETOR_CURSOR_BIN: missing,
    AGETOR_GEMINI_BIN: missing,
    AGETOR_FX_BIN: missing,
    AGETOR_OPENCODE_BIN: missing,
  },
});

test("Rovo CLI is discovered, starts in Ask mode and waits for a permission decision", async ({ page, freshBackend }) => {
  test.setTimeout(90_000);

  const project = "Rovo fixture";
  await registerGitProject(freshBackend, project);
  await gotoApp(page, freshBackend.bootBase);
  const form = await openNewTask(page);
  await pickHarness(form, "Rovo CLI");
  await selectProject(page, form, project);
  await expectModel(form, "auto");
  await expectEffortDisabled(form);
  await modeField(form).expectValue("ask");
  await expect(form.getByTestId("launch-mode-plan")).toHaveCount(0);

  const title = "Rovo permission test";
  await fillNewTask(page, { title, prompt: "[permission] Ask before using the tool." });
  await expect(runTaskButton(form)).toBeEnabled({ timeout: 15_000 });
  await runTaskButton(form).click();
  await page.getByText(title, { exact: true }).first().click();

  const panel = page.locator("aside").last();
  const card = panel.getByTestId("permission-card");
  await expect(card).toHaveAttribute("data-harness", "rovo", { timeout: 30_000 });
  await expect(card.getByText("Rovo is requesting permission")).toBeVisible();
  await expect(card.getByText("Edit example.txt")).toBeVisible();
  await expect(card.getByRole("button", { name: "Allow once" })).toBeVisible();
  await expect(panel.getByText(/Rovo stub replied/)).toHaveCount(0);
  await card.getByRole("button", { name: "Reject once" }).click();
  await expect(panel.getByText("Rovo stub replied: reject", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(card).toHaveCount(0);
});
