import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  answerConfirm, captureClipboard, closeManager, confirmDialog, expectManagerTab, expectServerStatus, EXT_BACKEND_ENV, EXT_TIMEOUT,
  managerDialog, managerWindow, openManagerFromSettings, openManagerFromTask, openManagerTab, serverRow, toastWith,
} from "./claude-ext-helpers";
import { expect, test, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { bearerHeaders, createStackViaApi, gotoApp, openSettingsHarnesses } from "./helpers";
import { auth, claudeCommands, column, createAndStart, deleteTask, mcpJson, openTask, realTempDir, serversStarted } from "./host-e2e-util";

/**
 * E2E for the Claude extensions manager on an ACCOUNT (docs/plans/claude-mcp-plugins-parity.md §5, TE2, ledger rows E2.1 to
 * E2.8): opened from Settings → Harnesses, with no task running. The answers come from a real `ext-session` child and from the
 * subcommands of the `claude` stub, and what a change did is read from the account's own files.
 *
 * Two things only a browser can show are pinned here for the whole window: where the keyboard focus goes when a press takes its
 * own button away, and which of two stacked dialogs an Escape closes. Those tests press with the keyboard, because a click does
 * not focus a button in WebKit, the engine of the app.
 *
 * POSIX only, like the other host specs.
 */
test.skip(process.platform === "win32", "the claude stub and the folders here are POSIX");
test.beforeEach(() => {
  test.setTimeout(180_000);
});
test.use({ backendEnv: EXT_BACKEND_ENV });

/** The built-in account, and the marketplace the stub knows, whose plugin `built` is installed by running a command. */
const CLAUDE = "claude-code";
const MARKET = "fixture-market";
const MARKET_FOLDER = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "src", "bun", "fixtures", "claude", "marketplace");

type Json = Record<string, unknown>;

/** A file of the account as it is now; `{}` when there is none. */
function accountFile(backend: E2EBackend, name: string, configDir = backend.claude.configDir): Json {
  const file = path.join(configDir, name);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Json) : {};
}
const settingsOf = (backend: E2EBackend, configDir?: string): Json => accountFile(backend, "settings.json", configDir);
const storedServers = (backend: E2EBackend): unknown => accountFile(backend, ".claude.json").mcpServers ?? {};

/** The argv of the `claude plugin …` commands that change something. */
const pluginChanges = (backend: E2EBackend): string[][] =>
  claudeCommands(backend).map((c) => c.argv).filter(([group, verb, sub]) => group === "plugin" && !["list", "details"].includes(verb ?? "") && !(verb === "marketplace" && sub === "list"));

async function openAccount(page: Page, backend: E2EBackend, label?: string): Promise<Locator> {
  await gotoApp(page, backend.bootBase);
  return openManagerFromSettings(page, label);
}

/** Presses a control with the keyboard, which then has the focus in both engines. */
async function press(control: Locator): Promise<void> {
  await control.focus();
  await expect(control).toBeFocused();
  await control.press("Enter");
}

const hasFocusWithin = (box: Locator): Promise<boolean> => box.evaluate((el) => el.contains(document.activeElement));

/** The stub's marketplace in a folder of its own. The command of `built` leaves a file behind, so a test sees whether it ran. */
function marketplace(): { folder: string; command: string; ran: string } {
  const root = realTempDir("agetor-e2e-market-");
  const folder = path.join(root, "market");
  const ran = path.join(root, "command-ran");
  cpSync(MARKET_FOLDER, folder, { recursive: true });
  const command = `touch '${ran}' && echo "$PWD/plugins/built"`;
  const catalog = path.join(folder, ".claude-plugin", "marketplace.json");
  const json = JSON.parse(readFileSync(catalog, "utf8")) as { plugins: { name: string; source: unknown }[] };
  json.plugins.find((p) => p.name === "built")!.source = { source: "command", command };
  writeFileSync(catalog, JSON.stringify(json));
  return { folder, command, ran };
}

/** Arrange only: a change of the account through its route, followed to its end when it became a job. */
async function arrange(request: APIRequestContext, backend: E2EBackend, route: string, data: Json): Promise<void> {
  const headers = auth(backend);
  const res = await request.post(`${backend.apiBase}/claude-ext/${route}?harness=${CLAUDE}`, { headers, data, timeout: EXT_TIMEOUT });
  expect(res.ok(), `POST /claude-ext/${route} -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  const { jobId } = (await res.json()) as { jobId?: string };
  if (jobId === undefined) return;
  const state = async () => ((await (await request.get(`${backend.apiBase}/claude-ext/jobs/${jobId}`, { headers })).json()) as { state: string }).state;
  await expect.poll(state, { timeout: EXT_TIMEOUT }).not.toBe("running");
  expect(await state()).toBe("done");
}

/** A Claude task that never ran: its panel and message box are there, and no host is started for it. */
async function openIdleTask(page: Page, request: APIRequestContext, backend: E2EBackend): Promise<void> {
  const { id } = await createAndStart(request, backend, "Idle task", "nothing yet", { start: false });
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
}

async function sendSlash(page: Page, line: string): Promise<void> {
  const box = page.getByTestId("send-textarea");
  await box.fill(line);
  // The slash list closes first when the line still matches one of its rows.
  await expect(async () => {
    if ((await managerWindow(page).count()) === 0) await box.press("Enter", { timeout: 2_000 });
    await expect(managerWindow(page)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

/* ── E2.1 ───────────────────────────────────────────────────────────────── */

test("E2.1 Settings → Harnesses → Extensions opens the manager above Settings; Escape closes the manager only", async ({ page, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => {
    json.oauthAccount = { emailAddress: "person@example.invalid" };
    json.mcpServers = { docs: { type: "http", url: "https://docs.example.invalid/mcp" } };
  });
  await gotoApp(page, backend.bootBase);
  await openSettingsHarnesses(page);
  const settings = page.getByRole("dialog").filter({ has: page.getByTestId("harness-behaviour-section") });
  const opener = settings.getByRole("button", { name: "Extensions of Claude Code", exact: true });
  await press(opener);

  const manager = managerWindow(page);
  await expect(managerDialog(page)).toBeVisible();
  await expect(settings).toBeVisible();
  // Above: what is at the window's corners and middle is the window, so a press there never reaches Settings.
  const onTop = () =>
    manager.evaluate((el) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      return [[0.02, 0.02], [0.98, 0.02], [0.5, 0.5], [0.02, 0.98], [0.98, 0.98]].every(([x, y]) => el.contains(document.elementFromPoint(left + width * x!, top + height * y!)));
    });
  expect(await onTop()).toBe(true);

  // It is about the account, and answers with no task anywhere.
  await expect(manager.getByTestId("claude-ext-scope")).toHaveAttribute("data-scope", `harness:${CLAUDE}`);
  await expect(manager.getByTestId("claude-ext-scope-account")).toHaveText("Claude Code");
  await expect(manager.getByTestId("claude-ext-scope-email")).toHaveText("(person@example.invalid)", { timeout: EXT_TIMEOUT });
  await expectServerStatus(page, "docs", "connected");

  await page.keyboard.press("Escape");
  await expect(manager).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(opener).toBeFocused();
  // The next one is for Settings.
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
});

/* ── E2.2 ───────────────────────────────────────────────────────────────── */

test("E2.2 a server is added by form and by paste, edited with its secret kept, and removed", async ({ page, freshBackend: backend }) => {
  const manager = await openAccount(page, backend);
  await openManagerTab(page, "servers");
  await expect(manager.getByTestId("claude-ext-servers-empty")).toBeVisible();

  await manager.getByTestId("claude-ext-servers-add-open").click();
  // Only the account's own place is offered: there is no repository here.
  await expect(manager.getByTestId("claude-ext-servers-add-scope-user")).toBeVisible();
  await expect(manager.getByTestId("claude-ext-servers-add-scope-project")).toHaveCount(0);
  await manager.getByTestId("claude-ext-servers-add-name").fill("files");
  await manager.getByTestId("claude-ext-servers-add-command").fill("npx");
  await manager.getByTestId("claude-ext-servers-add-args").fill("-y\nfiles-mcp");
  await manager.getByTestId("claude-ext-servers-add-env").fill("API_KEY=secret-value-1");
  await manager.getByTestId("claude-ext-servers-add-submit").click();
  const files = await expectServerStatus(page, "files", "connected");
  await expect(manager.getByTestId("claude-ext-servers-add-panel")).toHaveCount(0);
  expect(storedServers(backend)).toEqual({ files: { type: "stdio", command: "npx", args: ["-y", "files-mcp"], env: { API_KEY: "secret-value-1" } } });

  // Pasted: what was understood is shown, and nothing is added before it is confirmed.
  await manager.getByTestId("claude-ext-servers-add-open").click();
  await manager.getByTestId("claude-ext-servers-add-mode-paste").click();
  await manager.getByTestId("claude-ext-servers-paste-text").fill("claude mcp add docs --transport http https://docs.example.invalid/mcp");
  const preview = manager.getByTestId("claude-ext-servers-paste-preview");
  await expect(preview).toContainText("docs");
  await expect(preview).toContainText("https://docs.example.invalid/mcp");
  expect(Object.keys(storedServers(backend) as Json)).toEqual(["files"]);
  await manager.getByTestId("claude-ext-servers-paste-submit").click();
  const docs = await expectServerStatus(page, "docs", "connected");
  expect(storedServers(backend)).toMatchObject({ docs: { type: "http", url: "https://docs.example.invalid/mcp" } });

  // The stored secret comes back as a mask, and the mask keeps it.
  await files.getByTestId("claude-ext-servers-edit").click();
  await expect(manager.getByTestId("claude-ext-servers-edit-env")).toHaveValue("API_KEY=•••");
  await manager.getByTestId("claude-ext-servers-edit-args").fill("-y\nfiles-mcp@2");
  await manager.getByTestId("claude-ext-servers-edit-submit").click();
  await expect(manager.getByTestId("claude-ext-servers-edit-form")).toHaveCount(0, { timeout: EXT_TIMEOUT });
  expect(storedServers(backend)).toMatchObject({ files: { command: "npx", args: ["-y", "files-mcp@2"], env: { API_KEY: "secret-value-1" } } });
  // The new definition is the one that runs.
  await expect.poll(() => serversStarted(backend).filter((s) => s.name === "files").at(-1)?.definition, { timeout: EXT_TIMEOUT }).toMatchObject({ args: ["-y", "files-mcp@2"] });

  await docs.getByTestId("claude-ext-servers-remove").click();
  await expect(confirmDialog(page)).toContainText("Remove “docs”?");
  expect(Object.keys(storedServers(backend) as Json).sort()).toEqual(["docs", "files"]);
  await answerConfirm(page, "Remove");
  await expect(docs).toHaveCount(0, { timeout: EXT_TIMEOUT });
  expect(Object.keys(storedServers(backend) as Json)).toEqual(["files"]);
  await expectServerStatus(page, "files", "connected");
});

test("E2.2 a server removed with the keyboard leaves the focus inside the manager", async ({ page, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => {
    json.mcpServers = { docs: { type: "http", url: "https://docs.example.invalid/mcp" }, files: { type: "stdio", command: "npx", args: ["files-mcp"] } };
  });
  const manager = await openAccount(page, backend);
  const docs = await expectServerStatus(page, "docs", "connected");
  await press(docs.getByTestId("claude-ext-servers-remove"));
  // A press that cannot be taken back by itself starts on Cancel.
  const ask = confirmDialog(page);
  await expect(ask.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await press(ask.getByRole("button", { name: "Remove", exact: true }));
  await expect(ask).toHaveCount(0);

  await expect(docs).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expect(serverRow(page, "files")).toBeVisible();
  await expect.poll(() => hasFocusWithin(manager)).toBe(true);
  // So the keyboard goes on in the window: Escape is heard there.
  await page.keyboard.press("Escape");
  await expect(manager).toHaveCount(0);
});

test("E2.2 a repository's server approved with the keyboard leaves the focus on its row", async ({ page, request, freshBackend: backend }) => {
  const dir = realTempDir();
  writeFileSync(path.join(dir, ".mcp.json"), mcpJson({ tools: { type: "http", url: "https://tools.example.invalid/mcp" } }));
  const { id } = await createAndStart(request, backend, "Approve by keyboard", "say hi", { dir });
  await expect.poll(() => column(request, backend, id), { timeout: EXT_TIMEOUT }).toBe("review");
  await gotoApp(page, backend.bootBase);
  await openTask(page, id);
  await openManagerFromTask(page);
  const row = await expectServerStatus(page, "tools", "held-new");
  await press(row.getByTestId("claude-ext-servers-approve"));
  await press(confirmDialog(page).getByRole("button", { name: "Approve", exact: true }));

  await expectServerStatus(page, "tools", "connected");
  // The card with the button is gone, so the focus could not have stayed there.
  await expect(row.getByTestId("claude-ext-servers-approve")).toHaveCount(0);
  await expect(row).toBeFocused();
  await deleteTask(request, backend, id);
});

/* ── E2.3 ───────────────────────────────────────────────────────────────── */

test("E2.3 a marketplace is added after its address was shown; a plugin that runs a command shows it before the second confirm; options with a secret; uninstall", async ({ page, freshBackend: backend }) => {
  const { folder, command, ran } = marketplace();
  const manager = await openAccount(page, backend);
  const plugins = await openManagerTab(page, "plugins");

  await plugins.getByTestId("claude-ext-plugins-marketplace-source").fill(folder);
  await plugins.getByTestId("claude-ext-plugins-marketplace-add").click();
  await expect(confirmDialog(page).getByTestId("claude-ext-plugins-marketplace-address")).toHaveText(folder);
  expect(pluginChanges(backend)).toEqual([]);
  await answerConfirm(page, "Add marketplace");
  await expect(plugins.getByTestId(`claude-ext-plugins-marketplace-${MARKET}`)).toBeVisible({ timeout: EXT_TIMEOUT });

  // First what it is and where it goes; then, as Claude asks for it, the command. The focus is on the command, never on the
  // button that runs it, so a second Enter runs nothing.
  const confirm = page.getByTestId("claude-ext-plugins-confirm");
  const built = plugins.getByTestId(`claude-ext-plugins-row-built@${MARKET}`);
  await press(plugins.getByTestId(`claude-ext-plugins-install-built@${MARKET}`));
  await expect(confirm).toHaveAttribute("data-step", "contents");
  await expect(confirm.getByTestId("claude-ext-plugins-source")).toContainText("touch");
  await expect(confirm.getByTestId("claude-ext-plugins-description")).toContainText("Installed by running a command", { timeout: EXT_TIMEOUT });
  await press(confirm.getByTestId("claude-ext-plugins-confirm-install"));
  await expect(confirm).toHaveAttribute("data-step", "command", { timeout: EXT_TIMEOUT });
  const shown = confirm.getByTestId("claude-ext-plugins-command");
  await expect(shown).toHaveText(command);
  await expect(shown).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(confirm).toHaveAttribute("data-step", "command");
  await expect(confirm.getByTestId("claude-ext-plugins-confirm-progress")).toHaveText("");
  expect(existsSync(ran)).toBe(false);
  await expect(built).toHaveCount(0);

  await confirm.getByTestId("claude-ext-plugins-confirm-accept").click();
  await expect(confirm).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expect(built).toHaveAttribute("data-enabled", "true", { timeout: EXT_TIMEOUT });
  expect(existsSync(ran)).toBe(true);

  // One with options asks for them next. The secret is typed blind and is kept by Claude, not in its settings file.
  const reports = `reports@${MARKET}`;
  await plugins.getByTestId(`claude-ext-plugins-install-${reports}`).click();
  await confirm.getByTestId("claude-ext-plugins-confirm-install").click();
  const options = page.getByTestId("claude-ext-plugins-options");
  const secret = options.getByTestId("claude-ext-plugins-option-apiToken");
  await expect(secret).toHaveAttribute("type", "password", { timeout: EXT_TIMEOUT });
  await options.getByTestId("claude-ext-plugins-option-region").fill("north");
  await secret.fill("secret-value-2");
  await options.getByTestId("claude-ext-plugins-options-save").click();
  await expect(options).toHaveCount(0, { timeout: EXT_TIMEOUT });
  expect(settingsOf(backend).pluginConfigs).toEqual({ [reports]: { options: { region: "north" } } });
  expect(JSON.stringify(claudeCommands(backend))).not.toContain("secret-value-2");

  await plugins.getByTestId(`claude-ext-plugins-options-${reports}`).click();
  await expect(options.getByTestId("claude-ext-plugins-option-region")).toHaveValue("north", { timeout: EXT_TIMEOUT });
  await expect(secret).toHaveValue("");
  await expect(secret).toHaveAttribute("placeholder", "Saved. Leave empty to keep it.");
  await options.getByTestId("claude-ext-plugins-options-cancel").click();

  await plugins.getByTestId(`claude-ext-plugins-uninstall-${reports}`).click();
  await expect(confirmDialog(page)).toContainText("Uninstall “reports”?");
  expect(pluginChanges(backend).some(([, verb]) => verb === "uninstall")).toBe(false);
  await answerConfirm(page, "Uninstall");
  await expect(plugins.getByTestId(`claude-ext-plugins-row-${reports}`)).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expect(plugins.getByTestId(`claude-ext-plugins-available-${reports}`)).toBeVisible();
  await expect(built).toBeVisible();
  await expect(manager).toBeVisible();
});

test("E2.3 Escape in the install question closes only that dialog, and the focus returns to its button", async ({ page, request, freshBackend: backend }) => {
  await arrange(request, backend, "marketplaces", { source: marketplace().folder, scope: "user" });
  const manager = await openAccount(page, backend);
  const plugins = await openManagerTab(page, "plugins");
  const install = plugins.getByTestId(`claude-ext-plugins-install-notes@${MARKET}`);
  const confirm = page.getByTestId("claude-ext-plugins-confirm");
  await press(install);
  await expect(confirm.getByTestId("claude-ext-plugins-contents")).toBeVisible({ timeout: EXT_TIMEOUT });
  // It is a dialog of its own, outside the window.
  await expect(manager.getByTestId("claude-ext-plugins-confirm")).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(manager).toBeVisible();
  await expect(install).toBeFocused();
  expect(pluginChanges(backend).filter(([, verb]) => verb === "install")).toEqual([]);

  await page.keyboard.press("Escape");
  await expect(manager).toHaveCount(0);
  // Settings is still under it.
  await expect(page.getByTestId("harness-behaviour-section")).toBeVisible();
});

test("E2.3 /plugin install in a task opens the question and installs nothing; /plugin uninstall brings the plugin's row into view", async ({ page, request, freshBackend: backend }) => {
  await arrange(request, backend, "marketplaces", { source: marketplace().folder, scope: "user" });
  for (const name of ["tickets", "reports", "notes"]) await arrange(request, backend, "plugins/install", { plugin: `${name}@${MARKET}`, scope: "user" });
  const before = pluginChanges(backend);
  await openIdleTask(page, request, backend);
  const manager = managerWindow(page);

  await sendSlash(page, `/plugin install built@${MARKET}`);
  await expectManagerTab(page, "plugins");
  const confirm = page.getByTestId("claude-ext-plugins-confirm");
  await expect(confirm).toContainText(`Install “built@${MARKET}”?`, { timeout: EXT_TIMEOUT });
  await expect(confirm.getByTestId("claude-ext-plugins-contents")).toBeVisible({ timeout: EXT_TIMEOUT });
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(manager).toBeVisible();

  // In a low window the last installed row is out of sight until it is asked for.
  await page.setViewportSize({ width: 1280, height: 340 });
  const rows = manager.getByTestId("claude-ext-plugins-installed").getByRole("listitem").filter({ hasText: `@${MARKET}` });
  await expect(rows).toHaveCount(3);
  const last = rows.last();
  const id = (await last.getAttribute("data-testid"))!.replace("claude-ext-plugins-row-", "");
  await expect(last).not.toBeInViewport();
  await closeManager(page);
  await sendSlash(page, `/plugin uninstall ${id}`);
  await expect(last).toBeFocused({ timeout: EXT_TIMEOUT });
  await expect(last).toBeInViewport({ ratio: 1 });
  // Only shown: it is the user who uninstalls it.
  await expect(confirmDialog(page)).toHaveCount(0);
  expect(pluginChanges(backend)).toEqual(before);
});

/* ── E2.4 ───────────────────────────────────────────────────────────────── */

test("E2.4 a skill is created, switched to “Only me”, and another is imported after its files were shown", async ({ page, freshBackend: backend }) => {
  await openAccount(page, backend);
  const skills = await openManagerTab(page, "skills");
  const own = path.join(backend.claude.configDir, "skills");
  await expect(skills.getByTestId("claude-ext-skills-empty")).toBeVisible({ timeout: EXT_TIMEOUT });

  await skills.getByTestId("claude-ext-skills-create").click();
  await skills.getByTestId("claude-ext-skills-create-name").fill("release-notes");
  await skills.getByTestId("claude-ext-skills-create-description").fill("Writes release notes");
  await skills.getByTestId("claude-ext-skills-create-body").fill("Read the commits.");
  await skills.getByTestId("claude-ext-skills-create-submit").click();
  const state = (name: string, value: string) => skills.getByTestId(`claude-ext-skills-state-${name}-${value}`);
  await expect(state("release-notes", "on")).toHaveAttribute("aria-checked", "true", { timeout: EXT_TIMEOUT });
  await expect(skills.getByTestId("claude-ext-skills-create")).toBeFocused();
  expect(readFileSync(path.join(own, "release-notes", "SKILL.md"), "utf8")).toBe("---\nname: release-notes\ndescription: Writes release notes\n---\n\nRead the commits.\n");

  const onlyMe = state("release-notes", "user-invocable-only");
  await expect(onlyMe).toHaveText("Only me");
  await onlyMe.click();
  await expect.poll(() => settingsOf(backend).skillOverrides, { timeout: EXT_TIMEOUT }).toEqual({ "release-notes": "user-invocable-only" });
  // Also as Claude tells it, to a tab that starts from nothing.
  await openManagerTab(page, "account");
  await openManagerTab(page, "skills");
  await expect(onlyMe).toHaveAttribute("aria-checked", "true", { timeout: EXT_TIMEOUT });

  const source = path.join(realTempDir(), "tidy");
  mkdirSync(path.join(source, "bin"), { recursive: true });
  writeFileSync(path.join(source, "SKILL.md"), "---\nname: tidy\ndescription: Tidies a file\n---\nDo it.\n");
  writeFileSync(path.join(source, "bin", "run.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(path.join(source, "bin", "run.sh"), 0o755);
  await skills.getByTestId("claude-ext-skills-import").click();
  await skills.getByTestId("claude-ext-skills-import-folder").fill(source);
  await skills.getByTestId("claude-ext-skills-import-look").click();
  await expect(skills.getByTestId("claude-ext-skills-import-skill-tidy")).toContainText("Tidies a file", { timeout: EXT_TIMEOUT });
  const files = skills.getByTestId("claude-ext-skills-import-file");
  await expect(files).toHaveCount(2);
  await expect(files.filter({ hasText: "SKILL.md" })).not.toContainText("Executable");
  await expect(files.filter({ hasText: "bin/run.sh" })).toContainText("Executable");
  await expect(skills.getByTestId("claude-ext-skills-import-warning")).toContainText("One of these files is a program or script");
  // Shown, and not there yet.
  expect(existsSync(path.join(own, "tidy"))).toBe(false);
  await skills.getByTestId("claude-ext-skills-import-submit").click();
  await expect(state("tidy", "on")).toHaveAttribute("aria-checked", "true", { timeout: EXT_TIMEOUT });
  expect(readFileSync(path.join(own, "tidy", "bin", "run.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n");
});

/* ── E2.5 ───────────────────────────────────────────────────────────────── */

test("E2.5 a permission rule is added and undone; a managed row has no remove", async ({ page, freshBackend: backend }) => {
  backend.claude.seed({ rules: [{ behavior: "deny", source: "policySettings", rule: "WebFetch", editability: "readonly" }] });
  // Written the way a person would, so an undo has something to put back as it was.
  const file = path.join(backend.claude.configDir, "settings.json");
  const original = '{\n    "model": "opus",\n    "permissions": { "allow": ["Read"] }\n}\n';
  writeFileSync(file, original);
  await openAccount(page, backend);
  const tab = await openManagerTab(page, "permissions");
  const rule = (text: string) => tab.locator(`[data-testid="claude-ext-permissions-rule"][data-rule=${JSON.stringify(text)}]`);

  const managed = rule("WebFetch");
  await expect(managed).toHaveAttribute("data-source", "managed", { timeout: EXT_TIMEOUT });
  await expect(managed.getByTestId("claude-ext-permissions-rule-source")).toHaveText("Managed by your organization");
  await expect(managed.getByTestId("claude-ext-permissions-rule-read-only")).toBeVisible();
  await expect(managed.getByTestId("claude-ext-permissions-rule-remove")).toHaveCount(0);
  // The user's own has one, so the list does offer it.
  await expect(rule("Read").getByTestId("claude-ext-permissions-rule-remove")).toBeVisible();

  await tab.getByTestId("claude-ext-permissions-add-rule").click();
  await tab.getByTestId("claude-ext-permissions-rule-behavior-deny").click();
  await tab.getByTestId("claude-ext-permissions-rule-text").fill("Bash(rm *)");
  await tab.getByTestId("claude-ext-permissions-rule-form-submit").click();
  const added = tab.getByTestId("claude-ext-permissions-group-deny").locator('[data-rule="Bash(rm *)"]');
  await expect(added).toHaveAttribute("data-source", "user", { timeout: EXT_TIMEOUT });
  expect(settingsOf(backend)).toEqual({ model: "opus", permissions: { allow: ["Read"], deny: ["Bash(rm *)"] } });

  await toastWith(page, "Rule added").getByRole("button", { name: "Undo", exact: true }).click();
  await expect(toastWith(page, "Undone")).toBeVisible({ timeout: EXT_TIMEOUT });
  expect(readFileSync(file, "utf8")).toBe(original);
  await expect(added).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expect(rule("Read")).toBeVisible();
});

/* ── E2.6 ───────────────────────────────────────────────────────────────── */

test("E2.6 a hook is added, edited and deleted", async ({ page, freshBackend: backend }) => {
  await openAccount(page, backend);
  const tab = await openManagerTab(page, "hooks");
  const stored = () => settingsOf(backend).hooks;
  await tab.getByTestId("claude-ext-hooks-add").click();
  await tab.getByTestId("claude-ext-hooks-form-event-trigger").click();
  await page.getByTestId("claude-ext-hooks-form-event-search").fill("PreToolUse");
  await page.getByTestId("claude-ext-hooks-form-event-option").filter({ hasText: /^PreToolUse/ }).first().click();
  await tab.getByTestId("claude-ext-hooks-form-matcher").fill("Bash");
  await tab.getByTestId("claude-ext-hooks-form-command").fill("./check.sh --all");
  await tab.getByTestId("claude-ext-hooks-form-submit").click();
  // A hook runs by itself, so it is shown whole and asked about before it is stored.
  await expect(confirmDialog(page).getByTestId("claude-ext-hooks-confirm-code")).toContainText("./check.sh --all");
  expect(stored()).toBeUndefined();
  await answerConfirm(page, "Add hook");
  const row = tab.getByTestId("claude-ext-hooks-row");
  await expect(row).toHaveCount(1, { timeout: EXT_TIMEOUT });
  await expect(row).toHaveAttribute("data-event", "PreToolUse");
  await expect(row).toContainText("./check.sh --all");
  expect(stored()).toEqual({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh --all" }] }] });

  await row.getByTestId("claude-ext-hooks-row-edit").click();
  const command = tab.getByTestId("claude-ext-hooks-form-command");
  await expect(command).toHaveValue("./check.sh --all");
  await command.fill("./check.sh --changed");
  await tab.getByTestId("claude-ext-hooks-form-submit").click();
  await expect(confirmDialog(page).getByTestId("claude-ext-hooks-confirm-code")).toContainText("./check.sh --changed");
  await answerConfirm(page, "Save hook");
  await expect(row).toContainText("./check.sh --changed", { timeout: EXT_TIMEOUT });
  await expect(row).toHaveCount(1);
  expect(stored()).toEqual({ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh --changed" }] }] });

  await row.getByTestId("claude-ext-hooks-row-remove").click();
  await expect(row).toHaveCount(0, { timeout: EXT_TIMEOUT });
  await expect(tab.getByTestId("claude-ext-hooks-empty")).toBeVisible();
  expect(JSON.stringify(settingsOf(backend))).not.toContain("check.sh");
});

/* ── E2.7 ───────────────────────────────────────────────────────────────── */

test("E2.7 the account's status sections, and a sign-in that is finished with the code of its link", async ({ page, freshBackend: backend }) => {
  const email = "person@example.invalid";
  backend.claude.seed({ account: { email, loggedIn: false }, status: [{ title: "Extra section", rows: [{ label: "Proxy", value: "none in use" }] }] });
  const copied = await captureClipboard(page);
  await openAccount(page, backend);
  const tab = await openManagerTab(page, "account");
  const who = tab.getByTestId("claude-ext-account-who");
  await expect(who).toHaveAttribute("data-signed-in", "false");
  const sections = tab.getByTestId("claude-ext-account-status");
  await expect(sections.getByRole("heading")).toHaveText(["Session", "Environment", "Extra section"]);
  await expect(sections.first().getByText("Login method", { exact: true })).toBeVisible();
  await expect(sections.last().getByRole("definition")).toHaveText("none in use");

  // This core has no screen: the browser does not open, and the link stays to be copied.
  await tab.getByTestId("claude-ext-account-sign-in").click();
  await expect(tab.getByTestId("claude-ext-account-open-failed")).toBeVisible({ timeout: EXT_TIMEOUT });
  const shown = tab.getByTestId("claude-ext-account-link");
  await expect(shown).toHaveText(/^https:\/\/login\.stub\.invalid\/authorize\?/);
  const link = (await shown.textContent())!;
  await tab.getByTestId("claude-ext-account-copy-link").click();
  await expect.poll(copied).toEqual([link]);

  // As Claude leaves its own file when the sign-in is done.
  backend.claude.editClaudeJson((json) => (json.oauthAccount = { emailAddress: email }));
  await tab.getByTestId("claude-ext-account-code").fill(`good-code#${new URL(link).searchParams.get("state")}`);
  await tab.getByTestId("claude-ext-account-send-code").click();
  await expect(tab.getByTestId("claude-ext-account-sign-in-done")).toBeVisible({ timeout: EXT_TIMEOUT });
  await expect(who).toHaveText(`Signed in as ${email}`, { timeout: EXT_TIMEOUT });
  await expect(tab.getByTestId("claude-ext-account-open-sign-in")).toHaveCount(0);
});

test("E2.7 a claude that cannot sign in from here offers a terminal on this account", async ({ page, freshBackend: backend }) => {
  backend.claude.seed({ account: { loggedIn: false }, knobs: { unsupported: "claude_authenticate" } });
  // Answered here: the real route would open a window of Terminal.app on this machine.
  const opened: string[] = [];
  await page.route(/\/harnesses\/[^/]+\/open-terminal$/, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    opened.push(new URL(request.url()).pathname);
    await route.fulfill({ json: { ok: true }, headers: { "access-control-allow-origin": request.headers().origin ?? "*" } });
  });
  await openAccount(page, backend);
  const tab = await openManagerTab(page, "account");
  const terminal = tab.getByTestId("claude-ext-account-terminal");
  // Offered only once it is known to be needed.
  await expect(tab.getByTestId("claude-ext-account-sign-in")).toBeVisible();
  await expect(terminal).toHaveCount(0);
  await tab.getByTestId("claude-ext-account-sign-in").click();
  await expect(tab.getByTestId("claude-ext-account-sign-in-error")).toContainText("can only be signed in from a terminal", { timeout: EXT_TIMEOUT });
  await expect(terminal).toHaveText("Open a terminal on this account");
  await expect(tab.getByTestId("claude-ext-account-open-sign-in")).toHaveCount(0);
  await terminal.click();
  await expect.poll(() => opened).toEqual([`/harnesses/${CLAUDE}/open-terminal`]);
});

/* ── E2.8 ───────────────────────────────────────────────────────────────── */

test("E2.8 a stacked account says on which account changes are made, and that is where one goes", async ({ page, request, freshBackend: backend }) => {
  backend.claude.editClaudeJson((json) => (json.oauthAccount = { emailAddress: "first@example.invalid" }));
  const home = backend.claude.addAccount("backup");
  const made = await request.post(`${backend.apiBase}/harnesses`, { headers: bearerHeaders(backend), data: { id: "backup", kind: CLAUDE, label: "Backup account", home } });
  expect(made.ok(), `POST /harnesses -> ${made.status()}: ${await made.text()}`).toBeTruthy();

  // Alone, it has nobody to say this about.
  const manager = await openAccount(page, backend, "Backup account");
  await expect(manager.getByTestId("claude-ext-scope-email")).toHaveText("(backup@example.invalid)", { timeout: EXT_TIMEOUT });
  await expect(manager.getByTestId("claude-ext-scope-stack")).toHaveCount(0);

  await closeManager(page);

  await createStackViaApi(backend, "Pair", CLAUDE, [CLAUDE, "backup"], "full");
  // Settings is still open under it; the window reads the account again each time it opens.
  await page.getByRole("button", { name: "Extensions of Backup account", exact: true }).click();
  await expect(manager.getByTestId("claude-ext-scope-account")).toHaveText("Backup account", { timeout: EXT_TIMEOUT });
  await expect(manager.getByTestId("claude-ext-scope-stack")).toHaveText("Changes are made on Claude Code and copied to the others.");

  const tab = await openManagerTab(page, "permissions");
  await tab.getByTestId("claude-ext-permissions-add-rule").click();
  await tab.getByTestId("claude-ext-permissions-rule-text").fill("Bash(ls *)");
  await tab.getByTestId("claude-ext-permissions-rule-form-submit").click();
  await expect(tab.locator('[data-rule="Bash(ls *)"]')).toBeVisible({ timeout: EXT_TIMEOUT });
  expect(settingsOf(backend).permissions).toEqual({ allow: ["Bash(ls *)"] });
  expect(settingsOf(backend, home).permissions).toEqual({ allow: ["Bash(ls *)"] });

  // The Account tab tells the two apart.
  const account = await openManagerTab(page, "account");
  await expect(account.getByTestId(`claude-ext-account-stack-${CLAUDE}`)).toContainText("Changes are made here");
  await expect(account.getByTestId("claude-ext-account-stack-backup")).toContainText("This account");
});

/* ── E2.9 ───────────────────────────────────────────────────────────────── */

test("E2.9 a change made in a backup's window leaves the backup's own hand-edited rules as they are, and its notice says so", async ({ page, request, freshBackend: backend }) => {
  // Design B (docs/plans/claude-mcp-plugins-parity.md §11.9): a change made through the manager never replaces a backup's own entry
  // of a merged file. The window, the route, the copy and the files, together.
  backend.claude.editClaudeJson((json) => (json.oauthAccount = { emailAddress: "first@example.invalid" }));
  writeFileSync(path.join(backend.claude.configDir, "settings.json"), `${JSON.stringify({ permissions: { allow: ["Read"] } }, null, 2)}\n`);
  const home = backend.claude.addAccount("backup");
  const made = await request.post(`${backend.apiBase}/harnesses`, { headers: bearerHeaders(backend), data: { id: "backup", kind: CLAUDE, label: "Backup account", home } });
  expect(made.ok(), `POST /harnesses -> ${made.status()}: ${await made.text()}`).toBeTruthy();
  await createStackViaApi(backend, "Pair", CLAUDE, [CLAUDE, "backup"], "full");
  // The stack's own copy has run: the backup holds the stack's rules, and only those.
  expect(settingsOf(backend, home)).toEqual({ permissions: { allow: ["Read"] } });
  // Then the backup's user adds a rule of their own by hand.
  const own = { permissions: { allow: ["Read", "Bash(own *)"] } };
  writeFileSync(path.join(home, "settings.json"), `${JSON.stringify(own, null, 2)}\n`);

  const manager = await openAccount(page, backend, "Backup account");
  await expect(manager.getByTestId("claude-ext-scope-stack")).toHaveText("Changes are made on Claude Code and copied to the others.", { timeout: EXT_TIMEOUT });
  const tab = await openManagerTab(page, "permissions");
  const rule = (text: string) => tab.locator(`[data-testid="claude-ext-permissions-rule"][data-rule=${JSON.stringify(text)}]`);
  await expect(rule("Bash(own *)")).toHaveAttribute("data-source", "own", { timeout: EXT_TIMEOUT });

  await tab.getByTestId("claude-ext-permissions-add-rule").click();
  await tab.getByTestId("claude-ext-permissions-rule-text").fill("Bash(ls *)");
  const answered = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/claude-ext/rules", { timeout: EXT_TIMEOUT });
  await tab.getByTestId("claude-ext-permissions-rule-form-submit").click();
  // Nothing is asked: the copy replaces nothing of the backup's own. The notice says where the rule went, and what the backup kept.
  const notice = toastWith(page, "Rule added");
  await expect(notice.locator("[data-description]")).toHaveText("Saved on Claude Code. Backup account kept its own permissions: the copy left it as it was.", { timeout: EXT_TIMEOUT });
  // Before design B the window asked "This also replaces settings on Backup account" here, and its Replace wrote the stack's list.
  await expect(page.getByTestId("claude-ext-replace-question")).toHaveCount(0);
  const answer = await answered;
  expect(answer.ok(), `POST /claude-ext/rules -> ${answer.status()}`).toBeTruthy();
  expect(await answer.json()).toMatchObject({
    changed: true, writeAccount: CLAUDE, mirrored: false, kept: [{ harnessId: "backup", label: "Backup account", kind: "setting", text: "permissions" }],
  });

  // The list shows the rule on the first account, and the backup's own one still there.
  await expect(rule("Bash(ls *)")).toHaveAttribute("data-source", "user", { timeout: EXT_TIMEOUT });
  await expect(rule("Bash(own *)")).toHaveAttribute("data-source", "own");
  expect(settingsOf(backend)).toEqual({ permissions: { allow: ["Read", "Bash(ls *)"] } });
  expect(settingsOf(backend, home)).toEqual(own);
});
