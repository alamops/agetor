import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import {
  test,
  expect,
  type APIRequestContext,
  type E2EBackend,
  type Locator,
  type Page,
} from "./fixtures";
import { gotoApp } from "./helpers";

/**
 * E2E coverage for issue #332: editing an existing backlog task's details
 * (title / prompt / type) without deleting and recreating it. Both entry
 * points are covered — the card's right-click menu and the run panel's
 * Task details section — plus the two promises the issue makes explicitly:
 * saving leaves every other setting alone, and the agent receives the updated
 * prompt when the task starts.
 */

interface TaskRow {
  id: string;
  title: string;
  prompt: string;
  taskType: string;
  column: string;
  agent: string;
  workdir: string;
  isolation: string;
  model: string | null;
  effort: string | null;
  mode: string | null;
  speed: string;
  references: unknown[];
}

async function createTask(
  request: APIRequestContext,
  backend: E2EBackend,
  data: { title: string; prompt: string; taskType?: string },
): Promise<TaskRow> {
  const res = await request.post(`${backend.apiBase}/tasks`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
    data: {
      title: data.title,
      prompt: data.prompt,
      taskType: data.taskType ?? "task",
      isolation: "none",
      workdir: tmpdir(),
    },
  });
  expect(res.ok(), `POST /tasks -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as TaskRow;
}

async function getTask(
  request: APIRequestContext,
  backend: E2EBackend,
  id: string,
): Promise<TaskRow> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
  });
  expect(res.ok(), `GET /tasks/${id} -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as TaskRow;
}

async function patchTask(
  request: APIRequestContext,
  backend: E2EBackend,
  id: string,
  patch: Record<string, unknown>,
): Promise<TaskRow> {
  const res = await request.patch(`${backend.apiBase}/tasks/${id}`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
    data: patch,
  });
  expect(res.ok(), `PATCH /tasks/${id} -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return (await res.json()) as TaskRow;
}

async function archiveTask(
  request: APIRequestContext,
  backend: E2EBackend,
  id: string,
): Promise<void> {
  const res = await request.post(`${backend.apiBase}/tasks/${id}/archive`, {
    headers: { authorization: `Bearer ${backend.apiToken}` },
    data: { force: true },
  });
  expect(res.ok(), `POST /tasks/${id}/archive -> ${res.status()}: ${await res.text()}`).toBeTruthy();
}

async function deleteTask(
  request: APIRequestContext,
  backend: E2EBackend,
  id: string,
): Promise<void> {
  await request
    .delete(`${backend.apiBase}/tasks/${id}`, {
      headers: { authorization: `Bearer ${backend.apiToken}` },
    })
    .catch(() => { /* best-effort cleanup */ });
}

/** The board card for an exact title. `cursor-grab` is unique to board
 *  cards (the run panel's `<aside>` never carries it). */
function taskCard(page: Page, title: string): Locator {
  return page.locator(".cursor-grab").filter({ has: page.getByText(title, { exact: true }) });
}

async function scrollCardIntoView(page: Page, title: string): Promise<void> {
  const card = taskCard(page, title);
  await card.evaluate((el) => el.scrollIntoView({ block: "nearest", inline: "center" }));
  await page.evaluate(async () => {
    const el = document.querySelector(".kanban-scroll");
    if (!el) return;
    let last = el.scrollLeft;
    let stable = 0;
    while (stable < 5) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (el.scrollLeft === last) stable++;
      else {
        stable = 0;
        last = el.scrollLeft;
      }
    }
  });
}

async function openTaskMenu(page: Page, title: string): Promise<Locator> {
  await scrollCardIntoView(page, title);
  await page.getByText(title, { exact: true }).first().click({ button: "right" });
  const menu = page.locator('[data-testid="task-context-menu"]');
  await expect(menu).toBeVisible();
  return menu;
}

/** The latest persisted run events for a task, newest window first. */
async function latestEvents(
  request: APIRequestContext,
  backend: E2EBackend,
  taskId: string,
): Promise<Array<{ stream: string; data: string }>> {
  const res = await request.get(
    `${backend.apiBase}/tasks/${taskId}/events/page?beforeId=999999999&limit=200`,
    { headers: { authorization: `Bearer ${backend.apiToken}` } },
  );
  expect(res.ok(), `GET /tasks/${taskId}/events/page -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  return ((await res.json()) as { events: Array<{ stream: string; data: string }> }).events;
}

test.describe("edit task details in the backlog", () => {
  // A real, executable `--version` answer for every harness probe. The e2e
  // fixture's shell-script stubs are executable on macOS/Linux but not on
  // Windows (Bun.spawn can't run an extension-less shell script there), so a
  // throwaway backend on this host would die during boot's harness check.
  // Pointing every optional harness at the runtime itself keeps the probes
  // harmless on every platform; the claude fake driver (already on) is the
  // only one these tests actually run.
  test.use({
    backendEnv: {
      AGETOR_CLAUDE_BIN: process.execPath,
      AGETOR_TMUX_BIN: process.execPath,
      AGETOR_CURSOR_BIN: process.execPath,
      AGETOR_CODEX_BIN: process.execPath,
      AGETOR_GEMINI_BIN: process.execPath,
      AGETOR_FX_BIN: process.execPath,
      AGETOR_OPENCODE_BIN: process.execPath,
      AGETOR_ANTIGRAVITY_BIN: process.execPath,
      AGETOR_COPILOT_BIN: process.execPath,
    },
  });

  test("card menu edits title, prompt and type; other settings survive and the agent receives the new prompt", async ({
    page,
    request,
    freshBackend: backend,
  }) => {
    const oldTitle = `edit-details ${randomUUID()}`;
    const oldPrompt = `Old prompt ${randomUUID()}`;
    const task = await createTask(request, backend, { title: oldTitle, prompt: oldPrompt });
    try {
      await gotoApp(page, backend.bootBase);

      const menu = await openTaskMenu(page, oldTitle);
      // The new entry is offered for a never-started backlog task.
      await expect(menu.locator('[data-testid="task-context-menu-edit"]')).toBeVisible();
      await menu.locator('[data-testid="task-context-menu-edit"]').click();

      const dialog = page.locator('[data-testid="edit-task-dialog"]');
      await expect(dialog).toBeVisible();
      const titleInput = dialog.locator('[data-testid="edit-task-title"]');
      const promptInput = dialog.locator('[data-testid="edit-task-prompt"]');
      await expect(titleInput).toHaveValue(oldTitle);
      await expect(promptInput).toHaveValue(oldPrompt);

      const newTitle = `Edited details ${randomUUID()}`;
      const newPrompt = `Edited prompt ${randomUUID()}`;
      await titleInput.fill(newTitle);
      await promptInput.fill(newPrompt);
      await dialog.getByTestId("task-type-bug").click();
      await dialog.locator('[data-testid="edit-task-save"]').click();

      await expect(dialog).toBeHidden();
      // The board reflects the edit without waiting for a manual refresh.
      await expect(taskCard(page, newTitle)).toBeVisible();

      // Only the three edited fields changed; the launch settings the user
      // did not touch are byte-for-byte what they were.
      const updated = await getTask(request, backend, task.id);
      expect(updated.title).toBe(newTitle);
      expect(updated.prompt).toBe(newPrompt);
      expect(updated.taskType).toBe("bug");
      expect(updated.column).toBe("backlog");
      expect(updated.agent).toBe(task.agent);
      expect(updated.workdir).toBe(task.workdir);
      expect(updated.isolation).toBe(task.isolation);
      expect(updated.model).toBe(task.model);
      expect(updated.effort).toBe(task.effort);
      expect(updated.mode).toBe(task.mode);
      expect(updated.speed).toBe(task.speed);
      expect(updated.references).toEqual(task.references);

      // Start it from the card: the initial "user" run event is the composed
      // launch prompt, so this proves the persisted edit is what the agent
      // receives (startTask reads task.prompt at launch).
      await taskCard(page, newTitle).getByRole("button", { name: "Run", exact: true }).click();
      await expect.poll(async () => {
        const events = await latestEvents(request, backend, task.id);
        return events.some((ev) => ev.stream === "user" && ev.data.includes(newPrompt));
      }, { timeout: 20_000 }).toBe(true);
      const events = await latestEvents(request, backend, task.id);
      expect(events.some((ev) => ev.stream === "user" && ev.data.includes(oldPrompt))).toBe(false);
    } finally {
      await deleteTask(request, backend, task.id);
    }
  });

  test("run panel Task details has an Edit button that opens the same dialog", async ({
    page,
    request,
    freshBackend: backend,
  }) => {
    const title = `edit-details-panel ${randomUUID()}`;
    const prompt = `Panel prompt ${randomUUID()}`;
    const task = await createTask(request, backend, { title, prompt });
    try {
      await gotoApp(page, backend.bootBase);
      await scrollCardIntoView(page, title);
      await page.getByText(title, { exact: true }).first().click();

      const panel = page.locator("aside").last();
      await expect(panel.locator("textarea").first()).toBeVisible();
      // The Task details disclosure is collapsed by default; open it.
      await panel.getByText("Task details", { exact: true }).click();
      const editButton = panel.locator('[data-testid="task-details-edit"]');
      await expect(editButton).toBeVisible();
      await editButton.click();

      const dialog = page.locator('[data-testid="edit-task-dialog"]');
      await expect(dialog).toBeVisible();
      const newPrompt = `Panel edited prompt ${randomUUID()}`;
      await dialog.locator('[data-testid="edit-task-prompt"]').fill(newPrompt);
      await dialog.locator('[data-testid="edit-task-save"]').click();
      await expect(dialog).toBeHidden();

      // The open panel's own read-only prompt view updates immediately (the
      // dialog merges the returned row through `onTaskFieldsChanged`).
      await expect(panel.getByText(newPrompt, { exact: true })).toBeVisible();
      const updated = await getTask(request, backend, task.id);
      expect(updated.prompt).toBe(newPrompt);
      expect(updated.title).toBe(title);
    } finally {
      await deleteTask(request, backend, task.id);
    }
  });

  test("compares the draft with the values the dialog opened with, not a later poll", async ({
    page,
    request,
    freshBackend: backend,
  }) => {
    const title = `edit-details-snapshot ${randomUUID()}`;
    const prompt = `Snapshot prompt ${randomUUID()}`;
    const task = await createTask(request, backend, { title, prompt });
    try {
      await gotoApp(page, backend.bootBase);
      const menu = await openTaskMenu(page, title);
      await menu.locator('[data-testid="task-context-menu-edit"]').click();
      const dialog = page.locator('[data-testid="edit-task-dialog"]');
      await expect(dialog).toBeVisible();

      // Another client changes the title while this dialog is open. The board
      // poll delivers it (the card text changes) but the dialog's opening
      // snapshot must keep the old title out of the PATCH.
      const externalTitle = `Changed elsewhere ${randomUUID()}`;
      await patchTask(request, backend, task.id, { title: externalTitle });
      await expect(page.getByText(externalTitle, { exact: true }).first()).toBeVisible({ timeout: 15_000 });

      const newPrompt = `Snapshot edited prompt ${randomUUID()}`;
      await dialog.locator('[data-testid="edit-task-prompt"]').fill(newPrompt);
      await dialog.locator('[data-testid="edit-task-save"]').click();
      await expect(dialog).toBeHidden();

      const updated = await getTask(request, backend, task.id);
      expect(updated.title).toBe(externalTitle);
      expect(updated.prompt).toBe(newPrompt);
    } finally {
      await deleteTask(request, backend, task.id);
    }
  });

  test("Save is disabled when the task can no longer be edited", async ({
    page,
    request,
    freshBackend: backend,
  }) => {
    const title = `edit-details-lock ${randomUUID()}`;
    const prompt = `Locked prompt ${randomUUID()}`;
    const task = await createTask(request, backend, { title, prompt });
    try {
      await gotoApp(page, backend.bootBase);
      const menu = await openTaskMenu(page, title);
      await menu.locator('[data-testid="task-context-menu-edit"]').click();
      const dialog = page.locator('[data-testid="edit-task-dialog"]');
      const save = dialog.locator('[data-testid="edit-task-save"]');
      await expect(dialog).toBeVisible();

      // A dirty draft is savable while the task is still an idle backlog row.
      await dialog.locator('[data-testid="edit-task-prompt"]').fill(`Draft ${randomUUID()}`);
      await expect(save).toBeEnabled();

      // Archiving it (outside this dialog) must disable the submit, not leave
      // a stale draft able to PATCH a frozen row.
      await archiveTask(request, backend, task.id);
      await expect(save).toBeDisabled({ timeout: 15_000 });
      await expect(dialog).toBeVisible();
    } finally {
      await deleteTask(request, backend, task.id);
    }
  });
});
