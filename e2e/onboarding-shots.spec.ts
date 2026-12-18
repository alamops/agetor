import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import { auth, createPipelineRest, makeStep } from "./scroll-memory-helpers";

/**
 * Screenshot tour of first-run onboarding on a fresh backend: the four tour
 * slides, every step of the setup guide, a starter agent, the compact strip
 * and the completion state. Opt-in: runs only when
 * `AGETOR_ONBOARDING_SHOTS_DIR` names the folder to write to.
 */

const SHOTS_DIR = process.env.AGETOR_ONBOARDING_SHOTS_DIR ?? "";

test.skip(!SHOTS_DIR, "set AGETOR_ONBOARDING_SHOTS_DIR to take the onboarding screenshots");

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SHOTS_DIR, `${name}.png`) });
}

for (const theme of ["light", "dark"] as const) {
  test(`onboarding tour (${theme})`, async ({ page, freshBackend }) => {
    test.setTimeout(120_000);
    await mkdir(SHOTS_DIR, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: theme });
    await gotoApp(page, freshBackend.bootBase, { seedOnboardingDismissed: false });
    const welcome = page.getByTestId("onboarding-welcome");
    await expect(welcome).toBeVisible();
    for (let i = 1; i <= 4; i++) {
      await shot(page, `${theme}-tour-${i}`);
      if (i < 4) await welcome.getByRole("button", { name: "Next" }).click();
    }
    await welcome.getByRole("button", { name: "Get started" }).click();
    const guide = page.getByTestId("onboarding-checklist");
    await expect(guide).toBeVisible();
    await shot(page, `${theme}-guide-1-project`);
    await page.getByTestId("onboarding-step-harness").click();
    await shot(page, `${theme}-guide-2-harness`);

    const res = await fetch(`${freshBackend.apiBase}/projects`, {
      method: "POST",
      headers: auth(freshBackend),
      body: JSON.stringify({ path: tmpdir() }),
    });
    expect(res.ok).toBeTruthy();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByTestId("onboarding-step-project")).toHaveAttribute("data-done", "true", { timeout: 10_000 });
    await page.getByTestId("onboarding-step-agent").click();
    await shot(page, `${theme}-guide-3-agent`);
    await page.getByTestId("onboarding-agent-starter-reviewer").click();
    await expect(page.getByTestId("agent-profile-form-dialog")).toBeVisible();
    await shot(page, `${theme}-guide-4-agent-starter`);
    await page.getByTestId("agent-profile-save").click();
    await expect(page.getByTestId("onboarding-step-agent")).toHaveAttribute("data-done", "true", { timeout: 10_000 });
    await page.getByTestId("onboarding-step-task").click();
    await shot(page, `${theme}-guide-5-task`);
    await page.getByTestId("onboarding-step-run").click();
    await shot(page, `${theme}-guide-6-run`);
    await page.getByTestId("onboarding-step-pipeline").click();
    await shot(page, `${theme}-guide-7-pipeline`);

    const taskRes = await fetch(`${freshBackend.apiBase}/tasks`, {
      method: "POST",
      headers: auth(freshBackend),
      body: JSON.stringify({ title: "Explain how this codebase is organized", prompt: "Explain it", isolation: "none", workdir: tmpdir() }),
    });
    const task = (await taskRes.json()) as { id: string };
    await fetch(`${freshBackend.apiBase}/tasks/${task.id}/start`, { method: "POST", headers: auth(freshBackend) });
    await expect(guide).toHaveAttribute("data-compact", "true", { timeout: 10_000 });
    await page.waitForTimeout(1500);
    await shot(page, `${theme}-guide-8-compact`);

    const profiles = (await (await fetch(`${freshBackend.apiBase}/agent-profiles`, { headers: auth(freshBackend) })).json()) as {
      id: string;
    }[];
    await createPipelineRest(freshBackend, "Plan, build, review", [makeStep({ id: "s1", name: "Review", agentProfileId: profiles[0]!.id })], []);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await guide.getByRole("button", { name: "See what's next" }).click({ timeout: 10_000 });
    await expect(page.getByTestId("onboarding-complete")).toBeVisible();
    await shot(page, `${theme}-guide-9-complete`);
  });
}
