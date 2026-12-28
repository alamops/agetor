import { test, expect } from "./fixtures";
import { gotoApp, openSettingsGeneral, openSettingsHarnesses } from "./helpers";

/**
 * Settings → General is grouped, and every harness-specific row lives on
 * Settings → Harnesses → Behaviour (docs/plans/claude-enter-to-confirm-prompts.md
 * T5, owner decisions D2/D3). No preference key changed: each control writes
 * the key it always wrote, which this spec reads back through the API.
 */

test("General shows its groups and none of the harness-specific rows", async ({ page, freshBackend }) => {
  await gotoApp(page, freshBackend.bootBase);
  const dialog = await openSettingsGeneral(page);
  for (const group of ["appearance", "tasks", "privacy-security", "background", "getting-started"]) {
    await expect(dialog.getByTestId(`settings-group-${group}`)).toBeVisible();
  }
  await expect(dialog.getByTestId("claude-sessions-launch-scan")).toHaveCount(0);
  await expect(dialog.getByTestId("settings-fx-auto-resume")).toHaveCount(0);
  await expect(dialog.getByTestId("claude-auto-trust")).toHaveCount(0);
  await expect(dialog.getByText("tmux for Claude Code")).toHaveCount(0);
});

test("Harnesses → Behaviour shows the Claude Code and fx blocks", async ({ page, freshBackend }) => {
  await gotoApp(page, freshBackend.bootBase);
  const dialog = await openSettingsHarnesses(page);
  const claude = dialog.getByTestId("harness-behaviour-claude");
  await expect(claude.getByText("tmux for Claude Code")).toHaveCount(0);
  await expect(claude.locator("#claude-tmux-source")).toHaveCount(0);
  await expect(claude.getByTestId("claude-auto-trust")).toHaveCount(0);
  await expect(claude.getByTestId("claude-sessions-launch-scan")).toBeVisible();
  await expect(claude.getByText("Look for Claude Code and OpenCode sessions on launch")).toBeVisible();
  const fx = dialog.getByTestId("harness-behaviour-fx");
  await expect(fx.getByTestId("settings-fx-auto-resume")).toBeVisible();
  await expect(fx.getByTestId("settings-fx-auto-resume-delay")).toBeVisible();
});

test("the default harness for new tasks is picked from a list with icons, and kept", async ({ page, freshBackend }) => {
  await gotoApp(page, freshBackend.bootBase);
  let dialog = await openSettingsGeneral(page);
  const trigger = dialog.getByTestId("default-harness-trigger");
  await expect(trigger).toHaveAccessibleName(/^Default harness for new tasks Claude Code\b/);
  await trigger.click();
  const copilot = page.getByTestId("default-harness-popover").locator('[data-value="copilot"]');
  await expect(copilot.locator("svg").first()).toBeVisible();
  // Escape closes the list, not Settings.
  await page.keyboard.press("Escape");
  await expect(copilot).toHaveCount(0);
  await expect(trigger).toBeVisible();
  await trigger.click();
  await copilot.click();
  await expect(trigger).toHaveAttribute("data-value", "copilot");
  await expect(trigger.locator("svg")).toHaveCount(2);

  await page.reload();
  dialog = await openSettingsGeneral(page);
  await expect(dialog.getByTestId("default-harness-trigger")).toHaveAttribute("data-value", "copilot");
});
