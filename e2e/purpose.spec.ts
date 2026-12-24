import { test, expect } from "./fixtures";
import { gotoApp, openSettingsGeneral } from "./helpers";
import { createPipelineRest, createProfileRest, makeStep } from "./scroll-memory-helpers";

/**
 * "What it's for" on an Agent and on a pipeline (docs/architecture/crews.md):
 * typed in the app, kept by a save, shown again, and part of the unsaved
 * changes check.
 */

test("an Agent keeps what it's for", async ({ page, freshBackend }) => {
  await createProfileRest(freshBackend, "Bug fixer");
  await gotoApp(page, freshBackend.bootBase);
  const dialog = await openSettingsGeneral(page);
  await dialog.getByRole("button", { name: "Agents", exact: true }).click();
  const section = dialog.getByTestId("agent-profiles-section");
  await section.getByRole("button", { name: /^Edit/ }).first().click();

  const box = dialog.getByLabel("What it's for");
  await expect(box).toHaveValue("");
  await box.fill("Small bugs. Not for new features.");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(section).toBeVisible();

  await section.getByRole("button", { name: /^Edit/ }).first().click();
  await expect(dialog.getByLabel("What it's for")).toHaveValue("Small bugs. Not for new features.");
});

test("a pipeline keeps what it's for, and an unsaved one asks before leaving", async ({ page, freshBackend }) => {
  const agent = await createProfileRest(freshBackend, "Builder");
  await createPipelineRest(freshBackend, "Ship a feature", [makeStep({ id: "s1", name: "Build", agentProfileId: agent })], []);
  await gotoApp(page, freshBackend.bootBase);
  await page.getByTestId("pipelines-button").click();
  await page.getByTestId("pipelines-edit").click();

  const toggle = page.getByTestId("pipeline-purpose-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  const box = page.getByTestId("pipeline-purpose");
  await box.fill("Features that touch the database. Not for small fixes.");

  await page.getByTestId("pipeline-back").click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("unsaved changes");
  await confirm.getByRole("button", { name: /keep|cancel|stay/i }).click();

  await page.getByTestId("pipeline-save").click();
  await expect(page.getByTestId("pipelines-purpose")).toHaveText(
    "What it's for: Features that touch the database. Not for small fixes.",
  );
  await page.getByTestId("pipelines-edit").click();
  await page.getByTestId("pipeline-purpose-toggle").click();
  await expect(page.getByTestId("pipeline-purpose")).toHaveValue("Features that touch the database. Not for small fixes.");
});
