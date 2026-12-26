import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { test, expect, type Page } from "./fixtures";
import { gotoApp } from "./helpers";
import {
  auth,
  createPipelineRest,
  createPlainTasksRest,
  createProfileRest,
  makeStep,
  readScroll,
  scrollRange,
  scrollToOffsets,
  tasksList,
} from "./scroll-memory-helpers";

/** The Tasks panel comes back at the scroll position the user left, per project. */

async function openPipelinesPage(page: Page): Promise<void> {
  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId("pipelines-page")).toBeVisible();
}

async function expectListAt(page: Page, top: number): Promise<void> {
  await expect(tasksList(page)).toBeVisible();
  await expect.poll(async () => (await readScroll(tasksList(page))).top).toBe(top);
}

test("the Tasks panel keeps its place across the Pipelines page, the editor and another project", async ({ page, freshBackend: backend }) => {
  const profileId = await createProfileRest(backend, "Runner");
  await createPipelineRest(backend, "Editable pipeline", [makeStep({ id: randomUUID(), name: "Only", agentProfileId: profileId })], []);
  const post = async (route: string, body: object): Promise<{ id: string }> => {
    const res = await fetch(`${backend.apiBase}${route}`, { method: "POST", headers: auth(backend), body: JSON.stringify(body) });
    expect(res.ok, `POST ${route} -> ${res.status}`).toBe(true);
    return (await res.json()) as { id: string };
  };
  await post("/projects", { path: tmpdir(), name: "tmp" });
  await post("/crews", { leadOff: false, name: "Storefront" });
  const catalogue = await post("/crews", { leadOff: false, name: "Catalogue", folders: [{ path: tmpdir() }] });
  await createPlainTasksRest(backend, 12, "Plain", catalogue.id);

  await gotoApp(page, backend.bootBase);
  const project = (name: string) => page.getByTestId("projects-panel").getByTestId("project-row").filter({ hasText: name });
  await project("Catalogue").click();
  await expect.poll(async () => (await scrollRange(tasksList(page))).maxTop, { message: "the list must overflow" }).toBeGreaterThan(100);
  const { maxTop } = await scrollRange(tasksList(page));
  const { top } = await scrollToOffsets(tasksList(page), { top: Math.floor(maxTop / 2) });
  expect(top).toBeGreaterThan(0);

  // The Pipelines page, then its Back.
  await openPipelinesPage(page);
  await page.getByTestId("pipelines-back").click();
  await expectListAt(page, top);

  // Escape leads back too.
  await openPipelinesPage(page);
  await page.keyboard.press("Escape");
  await expectListAt(page, top);

  // Through the editor.
  await openPipelinesPage(page);
  await page.getByTestId("pipelines-edit").first().click();
  await page.getByTestId("pipeline-back").click();
  await page.getByTestId("pipelines-back").click();
  await expectListAt(page, top);

  // Another project has its own place.
  await project("Storefront").click();
  await expect(page.locator("[data-task-id]")).toHaveCount(0);
  await project("Catalogue").click();
  await expectListAt(page, top);
});
