import { randomUUID } from "node:crypto";
import { mkdirSync, chmodSync, openSync, ftruncateSync, closeSync, readFileSync, rmSync, existsSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, openSettingsGeneral } from "./helpers";
import { newTaskPanel } from "./launch-helpers";
import { DICTATION_MODELS, type DictationModelId } from "../src/shared/dictation.ts";

/**
 * E2E coverage for voice dictation (docs/plans/agetor-whisper.md TT4: S1, S2, S3, S6, S7), driven against the
 * real webview, the real headless core and the real dictation routes. Only the two edges are replaced, through
 * the seams `e2e/fixtures.ts` wires on every backend (docs/architecture/testing-seams.md):
 *
 *   - the helper is `e2e/dictation-stub-helper.ts` (`AGETOR_DICTATION_BIN`), which speaks the helper's real
 *     JSON-lines + raw PCM protocol and answers what `ctl.json` says (`setHelper`);
 *   - Hugging Face is the `fakeHuggingFace` fixture (`AGETOR_DICTATION_MODEL_BASE`).
 *
 * The browser has no microphone here, so `installFakeMic` (an init script) replaces `getUserMedia` with a
 * 440 Hz oscillator, or with a refusal, and counts the live tracks: a recording that ends any way must leave
 * `live` at 0 (the mic is released on every exit, plan §7.1). Everything else is the real capture worklet,
 * controller, field primitives and routes.
 *
 * Model files are planted as sparse files of the catalog's exact size (`plantModel`): "ready" means the file
 * exists with that size, and the stub helper's `verify` and `load` accept anything, so no run downloads half a
 * gigabyte. The one download test (S2) goes through the fake Hugging Face and the real model manager instead.
 *
 * Mechanics the specs rely on: a hold is `mouse.down()`, about 600 ms, `mouse.up()` (the tap/hold line is 500 ms
 * from the press); mic locators are scoped to the field with `micOf` (`getByRole("button", {name: "Dictate"})`
 * is ambiguous: every field has one); a "nothing happened" check first waits for a positive signal.
 */

test.describe.configure({ timeout: 90_000 });

const CONVERGE = 20_000;

// ---- Fake microphone --------------------------------------------------------------------------------

interface FakeMicState {
  mode: "ok" | "denied" | "no-device";
  /** getUserMedia calls so far. */
  gets: number;
  /** Every track handed out. The ones still `live` are the microphone left open. */
  tracks: MediaStreamTrack[];
}

declare global {
  interface Window {
    __e2eMic?: FakeMicState;
  }
}

/**
 * Replaces `navigator.mediaDevices.getUserMedia` before the page loads.
 *
 * The first `AudioContext` of a page starts the browser's audio service and can block the main thread for
 * hundreds of milliseconds on a loaded machine. The app reads a press shorter than 500 ms as a tap and a longer
 * one as a hold, by the time it HANDLES the release, so a stall between the press and its release turns a click
 * into a hold and cancels a recording that is still starting. The fake therefore creates one context as soon as
 * the page is ready, long before any press, so the contexts the capture makes afterwards are cheap.
 */
async function installFakeMic(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: FakeMicState = { mode: "ok", gets: 0, tracks: [] };
    window.__e2eMic = state;
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    let source: { ctx: AudioContext; gain: GainNode } | null = null;
    const tone = (): { ctx: AudioContext; gain: GainNode } => {
      if (source) return source;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      osc.frequency.value = 440;
      const gain = ctx.createGain();
      gain.gain.value = 0.25;
      osc.connect(gain);
      osc.start();
      source = { ctx, gain };
      return source;
    };
    window.addEventListener("DOMContentLoaded", () => {
      try {
        tone();
      } catch {
        // No audio here: getUserMedia below reports it.
      }
    });
    // On the prototype: WebKit ignores an own `getUserMedia` set on the `navigator.mediaDevices` object.
    Object.defineProperty(MediaDevices.prototype, "getUserMedia", {
      configurable: true,
      writable: true,
      value: async (): Promise<MediaStream> => {
        state.gets += 1;
        if (state.mode === "denied") throw new DOMException("Permission denied", "NotAllowedError");
        if (state.mode === "no-device") throw new DOMException("Requested device not found", "NotFoundError");
        const { ctx, gain } = tone();
        const dest = ctx.createMediaStreamDestination();
        gain.connect(dest);
        await ctx.resume().catch(() => undefined);
        // Held strongly and judged by `readyState` afterwards: WebKit hands out its own wrapper objects, so a
        // `stop` patched onto one of them is not necessarily the one the app calls.
        state.tracks.push(...dest.stream.getAudioTracks());
        return dest.stream;
      },
    });
  });
}

async function setMicMode(page: Page, mode: FakeMicState["mode"]): Promise<void> {
  await page.evaluate((m) => {
    window.__e2eMic!.mode = m;
  }, mode);
}

const micGets = (page: Page): Promise<number> => page.evaluate(() => window.__e2eMic?.gets ?? -1);

const liveTracks = (page: Page): Promise<number> =>
  page.evaluate(() => window.__e2eMic?.tracks.filter((t) => t.readyState === "live").length ?? -1);

/** The mic is released on every exit: no track is left running. */
async function expectMicReleased(page: Page): Promise<void> {
  await expect.poll(() => liveTracks(page), { timeout: CONVERGE }).toBe(0);
}

// ---- Stub helper, models, settings -------------------------------------------------------------------

interface HelperCtl {
  text?: string;
  ms?: number;
  hold?: boolean;
  noSpeech?: boolean;
  error?: string;
  language?: string;
  loadMs?: number;
  loadError?: string;
  detectLanguage?: string | null;
  exitOnTranscribe?: boolean;
}

function setHelper(backend: E2EBackend, ctl: HelperCtl): void {
  writeFileSync(backend.dictation.ctlFile, JSON.stringify(ctl));
}

interface HelperRequest {
  cmd: string;
  bytes: number;
  language?: string;
  words?: string[];
  target?: number;
}

function helperLog(backend: E2EBackend): HelperRequest[] {
  if (!existsSync(backend.dictation.logFile)) return [];
  return readFileSync(backend.dictation.logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HelperRequest);
}

const transcribeRequests = (backend: E2EBackend): HelperRequest[] => helperLog(backend).filter((r) => r.cmd === "transcribe");

/** A model file the backend counts as downloaded: the catalog's exact size, written sparse. */
function plantModel(backend: E2EBackend, id: DictationModelId): void {
  const model = DICTATION_MODELS.find((m) => m.id === id)!;
  mkdirSync(path.dirname(backend.dictation.modelsDir), { recursive: true, mode: 0o700 });
  mkdirSync(backend.dictation.modelsDir, { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(backend.dictation.modelsDir), 0o700);
  chmodSync(backend.dictation.modelsDir, 0o700);
  const file = path.join(backend.dictation.modelsDir, model.file);
  const fd = openSync(file, "w", 0o600);
  try {
    ftruncateSync(fd, model.bytes);
  } finally {
    closeSync(fd);
  }
}

function auth(backend: E2EBackend): Record<string, string> {
  return { authorization: `Bearer ${backend.apiToken}` };
}

/** Back to a known state: no models, a fresh stub, default settings. The backend is shared by every test of the file. */
async function resetDictation(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  rmSync(backend.dictation.modelsDir, { recursive: true, force: true });
  rmSync(backend.dictation.ctlFile, { force: true });
  rmSync(backend.dictation.logFile, { force: true });
  const res = await request.put(`${backend.apiBase}/dictation/settings`, {
    headers: auth(backend),
    data: { enabled: true, model: "turbo", language: "auto", words: [] },
  });
  expect(res.ok(), `PUT /dictation/settings -> ${res.status()}: ${await res.text()}`).toBeTruthy();
}

// ---- Tasks -------------------------------------------------------------------------------------------

interface TaskRow {
  id: string;
  title: string;
  draft?: { text: string } | null;
}

const createdTasks: string[] = [];

/** An unstarted task (`isolation: "none"`, a plain temp workdir): the run panel opens for it with its send box. */
async function createTask(request: APIRequestContext, backend: E2EBackend, title: string): Promise<string> {
  const res = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt: title, isolation: "none", workdir: tmpdir() },
  });
  expect(res.ok(), `POST /tasks -> ${res.status()}: ${await res.text()}`).toBeTruthy();
  const task = (await res.json()) as TaskRow;
  createdTasks.push(task.id);
  return task.id;
}

async function getTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<TaskRow | null> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  return res.ok() ? ((await res.json()) as TaskRow) : null;
}

async function taskCount(request: APIRequestContext, backend: E2EBackend): Promise<number> {
  const res = await request.get(`${backend.apiBase}/tasks`, { headers: auth(backend) });
  return ((await res.json()) as TaskRow[]).length;
}

function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

function taskCard(page: Page, title: string): Locator {
  return page.locator(".cursor-grab").filter({ has: page.getByText(title, { exact: true }) });
}

/** Opens a task from the board and waits for the panel's open transition. */
async function openTask(page: Page, title: string): Promise<Locator> {
  await page.getByText(title, { exact: true }).first().click();
  const panel = runPanel(page);
  await expect(panel).toHaveClass(/translate-x-0/);
  await expect(panel.getByTestId("send-textarea")).toBeVisible({ timeout: CONVERGE });
  return panel;
}

/** Switches the open run panel to another task through the card's context menu ("Open details"): the panel
 *  stays mounted, so its single `RunPanelBody` just gets another task. (The panel's backdrop eats pointer
 *  events aimed at the board cards.) */
async function openTaskWhilePanelOpen(page: Page, title: string): Promise<void> {
  await taskCard(page, title).dispatchEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 0, clientY: 0 });
  const open = page.getByTestId("task-context-menu-open");
  await expect(open).toBeVisible();
  await open.click();
}

// ---- Fields and mics ---------------------------------------------------------------------------------

/** The mic inside a field's own wrapper (every dictated field has one: never look it up by its name). */
function micOf(field: Locator): Locator {
  return field.locator("xpath=..").getByTestId("dictation-mic");
}

/** The recording pill of that field; it carries the controller's phase. */
function pillOf(field: Locator): Locator {
  return field.locator("xpath=..").getByTestId("dictation-recording");
}

const promptField = (page: Page): Locator => newTaskPanel(page).getByTestId("prompt-textarea");
const titleField = (page: Page): Locator => newTaskPanel(page).getByPlaceholder("Short description");
const sendField = (page: Page): Locator => runPanel(page).getByTestId("send-textarea");

function notice(page: Page, text: string | RegExp): Locator {
  return page.getByTestId("dictation-notice").filter({ hasText: text });
}

/** A tap on the mic, and the wait for audio to arrive: pressing again while it is still "starting" would cancel. */
async function startTap(field: Locator): Promise<void> {
  await micOf(field).click();
  await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
}

/** The second tap: stop and transcribe. */
async function stopTap(field: Locator): Promise<void> {
  await micOf(field).click();
}

/** The key the app treats as "Cmd": it sniffs `navigator.platform`, not the host. */
async function chordModifier(page: Page): Promise<"Meta" | "Control"> {
  return (await page.evaluate(() => /mac/i.test(navigator.platform || navigator.userAgent))) ? "Meta" : "Control";
}

async function openApp(page: Page, backend: E2EBackend): Promise<void> {
  await installFakeMic(page);
  await gotoApp(page, backend.bootBase);
  await expect(micOf(promptField(page))).toBeVisible({ timeout: CONVERGE });
}

async function openDictationSettings(page: Page): Promise<Locator> {
  const dialog = await openSettingsGeneral(page);
  await dialog.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(dialog.getByTestId("settings-dictation")).toBeVisible();
  return dialog;
}

// ---- Setup ---------------------------------------------------------------------------------------------

test.beforeEach(async ({ request, backend }) => {
  await resetDictation(request, backend);
});

test.afterEach(async ({ request, backend }) => {
  for (const id of createdTasks.splice(0)) {
    await request.delete(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) }).catch(() => undefined);
  }
  rmSync(backend.dictation.modelsDir, { recursive: true, force: true });
});

// ---- S1, S2: setup and download -----------------------------------------------------------------------

test.describe("setup and download", () => {
  test("S1: the first mic click offers the models, downloads nothing and never opens the microphone", async ({ page, backend, fakeHuggingFace }) => {
    await openApp(page, backend);
    const field = promptField(page);
    await micOf(field).click();

    const setup = page.getByTestId("dictation-setup");
    await expect(setup).toBeVisible({ timeout: CONVERGE });
    await expect(setup.getByTestId("dictation-model-turbo")).toHaveAttribute("data-state", "absent");
    await expect(setup.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "absent");
    await expect(setup.getByTestId("dictation-download-turbo")).toBeVisible();
    await expect(setup.getByTestId("dictation-download-small")).toBeVisible();
    await expect(setup.getByTestId("dictation-privacy-note")).toContainText("only when you press Download");

    // The positive signal is on screen; now the negatives.
    expect(fakeHuggingFace.requests).toHaveLength(0);
    expect(await micGets(page)).toBe(0);
    expect(existsSync(backend.dictation.modelsDir) ? readdirSync(backend.dictation.modelsDir) : []).toEqual([]);
    await expect(pillOf(field)).toHaveCount(0);

    await setup.getByTestId("dictation-setup-close").click();
    await expect(setup).toBeHidden();
    // Closing the panel did not start anything either.
    expect(fakeHuggingFace.requests).toHaveLength(0);
    expect(await micGets(page)).toBe(0);
  });

  test("S2: Download shows progress that survives closing the panel, the model is checked, then dictation works", async ({ page, request, backend, fakeHuggingFace }) => {
    test.setTimeout(240_000);
    setHelper(backend, { text: "spoken after the download" });
    await openApp(page, backend);
    const field = promptField(page);
    await micOf(field).click();
    const setup = page.getByTestId("dictation-setup");
    await expect(setup).toBeVisible({ timeout: CONVERGE });

    // Light model: 190 MB. The fake stops after 12 MB so the progress can be looked at.
    fakeHuggingFace.holdAfter(12 * 1024 * 1024);
    await setup.getByTestId("dictation-download-small").click();
    const progress = setup.getByTestId("dictation-progress-small");
    await expect(progress).toBeVisible({ timeout: CONVERGE });
    await expect(setup.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "downloading");
    await expect
      .poll(async () => Number(await progress.getAttribute("aria-valuenow")), { timeout: CONVERGE })
      .toBeGreaterThan(1_000_000);
    await expect(setup.getByTestId("dictation-received-small")).toContainText(/MB of 190 MB/);
    await expect(setup.getByTestId("dictation-cancel-small")).toBeVisible();

    // Closing the panel does not stop the download, and reopening it shows the same progress.
    await setup.getByTestId("dictation-setup-close").click();
    await expect(setup).toBeHidden();
    await micOf(field).click();
    await expect(setup).toBeVisible({ timeout: CONVERGE });
    await expect(setup.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "downloading");
    expect(fakeHuggingFace.requests).toHaveLength(1);

    fakeHuggingFace.release();
    // The stub helper's `verify` accepts the file, and the manager commits it.
    await expect(setup.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "ready", { timeout: 150_000 });
    expect(fakeHuggingFace.requests).toHaveLength(1);
    expect(fakeHuggingFace.requests[0]).toMatchObject({ file: "ggml-small-q5_1.bin", status: 200 });
    const small = DICTATION_MODELS.find((m) => m.id === "small")!;
    expect(statSync(path.join(backend.dictation.modelsDir, small.file)).size).toBe(small.bytes);
    expect(existsSync(path.join(backend.dictation.modelsDir, `${small.file}.partial`))).toBe(false);
    // The helper was asked to verify it.
    expect(helperLog(backend).some((r) => r.cmd === "verify")).toBe(true);

    // The chosen model is still the default one, which is not downloaded: not ready yet.
    await expect(setup.getByTestId("dictation-ready-note")).toHaveCount(0);
    await setup.getByTestId("dictation-use-small").click();
    await expect(setup.getByTestId("dictation-ready-note")).toBeVisible({ timeout: CONVERGE });
    await expect(setup.getByTestId("dictation-inuse-small")).toBeVisible();
    await setup.getByTestId("dictation-setup-close").click();
    await expect(setup).toBeHidden();

    // And now the mic records and the text lands.
    await field.focus();
    await startTap(field);
    await stopTap(field);
    await expect(field).toHaveValue("spoken after the download", { timeout: CONVERGE });
    await expectMicReleased(page);
    expect(await taskCount(request, backend)).toBe(0);
  });
});

// ---- S3: tap, hold, keys -----------------------------------------------------------------------------

test.describe("recording", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("S3 tap: a click starts, a second click stops, and the text lands in the focused field, editable and not sent", async ({ page, request, backend }) => {
    setHelper(backend, { text: "and then the tests" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.fill("Fix the bug");
    await field.focus();
    const tasksBefore = await taskCount(request, backend);

    await startTap(field);
    // The mic did not take focus from the field, and a tap keeps recording after the click.
    await expect(field).toBeFocused();
    await expect(pillOf(field).getByTestId("dictation-timer")).toBeVisible();
    await expect(micOf(field)).toHaveAttribute("aria-label", "Stop dictation");
    await page.waitForTimeout(700);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");
    expect(await micGets(page)).toBe(1);
    // While it records, the microphone is open: the release check below is not vacuous.
    expect(await liveTracks(page)).toBe(1);

    await stopTap(field);
    await expect(field).toHaveValue("Fix the bug and then the tests", { timeout: CONVERGE });
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
    await expect(field).toBeFocused();

    // It audio arrived, and the helper was warmed before the text was asked for.
    const [asked] = transcribeRequests(backend);
    expect(asked?.bytes ?? 0).toBeGreaterThan(0);
    expect(helperLog(backend).some((r) => r.cmd === "load")).toBe(true);

    // The text is ordinary text in an ordinary field: editable, and nothing was sent or created.
    await page.keyboard.type(" please");
    await expect(field).toHaveValue("Fix the bug and then the tests please");
    expect(await taskCount(request, backend)).toBe(tasksBefore);
  });

  test("S3 hold: pressing and holding past half a second records until release, with no second click", async ({ page, backend }) => {
    setHelper(backend, { text: "held in one go" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.focus();
    const mic = micOf(field);

    await mic.hover();
    await page.mouse.down();
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.waitForTimeout(600);
    // Still down: still recording, nothing transcribed yet.
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");
    expect(transcribeRequests(backend)).toHaveLength(0);
    await page.mouse.up();

    await expect(field).toHaveValue("held in one go", { timeout: CONVERGE });
    expect(transcribeRequests(backend)).toHaveLength(1);
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });

  test("S3 keys, tap: Cmd+D starts and Cmd+D again stops (Ctrl where the app sniffs a non-Mac platform)", async ({ page, backend }) => {
    setHelper(backend, { text: "by the keyboard" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.focus();
    const mod = await chordModifier(page);

    await page.keyboard.press(`${mod}+d`);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.waitForTimeout(700);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");
    await page.keyboard.press(`${mod}+d`);

    await expect(field).toHaveValue("by the keyboard", { timeout: CONVERGE });
    await expectMicReleased(page);
  });

  test("S3 keys, hold: holding Cmd+D past half a second records until the keys are released", async ({ page, backend }) => {
    setHelper(backend, { text: "held on the keys" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.focus();
    const mod = await chordModifier(page);

    await page.keyboard.down(mod);
    await page.keyboard.down("d");
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.waitForTimeout(600);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");
    await page.keyboard.up("d");
    await page.keyboard.up(mod);

    await expect(field).toHaveValue("held on the keys", { timeout: CONVERGE });
    await expectMicReleased(page);
  });

  test("S3 keys: Cmd+D outside a dictated field does nothing, and Shift or Alt with it do nothing either", async ({ page, backend }) => {
    await openApp(page, backend);
    const field = promptField(page);
    const mod = await chordModifier(page);

    // Focus nowhere near a field: the chord is not taken.
    await page.locator("body").click({ position: { x: 2, y: 2 } });
    await page.keyboard.press(`${mod}+d`);
    // With Shift or Alt it is another chord, even in a dictated field.
    await field.focus();
    await page.keyboard.press(`${mod}+Shift+d`);
    await page.keyboard.press(`${mod}+Alt+d`);
    await page.waitForTimeout(500);
    await expect(pillOf(field)).toHaveCount(0);
    expect(await micGets(page)).toBe(0);

    // The same chord, plain, in the field, is the positive control.
    await page.keyboard.press(`${mod}+d`);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });

  test("a title field dictates in its own style: one line, and no final full stop", async ({ page, backend }) => {
    setHelper(backend, { text: "Refactor the parser." });
    await openApp(page, backend);
    const title = titleField(page);
    await title.focus();
    const mod = await chordModifier(page);

    await page.keyboard.press(`${mod}+d`);
    await expect(pillOf(title)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.keyboard.press(`${mod}+d`);
    await expect(title).toHaveValue("Refactor the parser", { timeout: CONVERGE });
    await expectMicReleased(page);
  });

  test("no speech: the field stays as it was and a notice says nothing was heard", async ({ page, backend }) => {
    setHelper(backend, { noSpeech: true });
    await openApp(page, backend);
    const field = promptField(page);
    await field.fill("keep this");
    await field.focus();

    await startTap(field);
    await stopTap(field);
    await expect(notice(page, "No speech heard.")).toBeVisible({ timeout: CONVERGE });
    expect(transcribeRequests(backend)).toHaveLength(1);
    await expect(field).toHaveValue("keep this");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });

  test("the helper failing keeps the audio behind Try again, and Try again delivers the text", async ({ page, backend }) => {
    setHelper(backend, { error: "internal" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.focus();

    await startTap(field);
    await stopTap(field);
    const failed = notice(page, "Couldn't transcribe that recording.");
    await expect(failed).toBeVisible({ timeout: CONVERGE });
    await expect(field).toHaveValue("");
    await expectMicReleased(page);

    setHelper(backend, { text: "second time lucky" });
    await failed.getByTestId("dictation-notice-action").click();
    await expect(field).toHaveValue("second time lucky", { timeout: CONVERGE });
    // The same audio went again: two transcribe requests, equal in size, and no second recording.
    const asked = transcribeRequests(backend);
    expect(asked).toHaveLength(2);
    expect(asked[1]!.bytes).toBe(asked[0]!.bytes);
    expect(await micGets(page)).toBe(1);
  });

  test("a recording is cut off by Escape: nothing is inserted, nothing is transcribed, the mic is released", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.fill("untouched");
    await field.focus();

    await startTap(field);
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
    await expect(field).toHaveValue("untouched");
    expect(transcribeRequests(backend)).toHaveLength(0);
    // The New Task panel was not closed by that Escape.
    await expect(newTaskPanel(page)).toBeVisible();
  });

  test("Escape while transcribing cancels the request: the helper is told, nothing is inserted", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear", hold: true });
    await openApp(page, backend);
    const field = promptField(page);
    await field.focus();

    await startTap(field);
    await stopTap(field);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "transcribing", { timeout: CONVERGE });
    await expect.poll(() => transcribeRequests(backend).length, { timeout: CONVERGE }).toBe(1);

    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    // The positive signal that the cancel travelled: the core forwarded it to the helper.
    await expect.poll(() => helperLog(backend).filter((r) => r.cmd === "cancel").length, { timeout: CONVERGE }).toBeGreaterThan(0);
    setHelper(backend, { text: "should never appear" });
    await page.waitForTimeout(500);
    await expect(field).toHaveValue("");
    await expectMicReleased(page);
  });

  test("a text field inside a dialog: Escape cancels the recording and leaves the dialog open; a second Escape closes it", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    const dialog = await openSettingsGeneral(page);
    await dialog.getByRole("button", { name: "Saved Prompts", exact: true }).click();
    await dialog.getByRole("button", { name: "Add prompt" }).click();
    const content = dialog.locator("textarea[data-dictation-kind]");
    await expect(content).toBeVisible();
    await content.focus();

    await startTap(content);
    await page.keyboard.press("Escape");
    await expect(pillOf(content)).toHaveCount(0);
    await expectMicReleased(page);
    // The dialog is still there, and so is the field.
    await expect(dialog).toBeVisible();
    await expect(content).toBeVisible();
    await expect(content).toHaveValue("");
    expect(transcribeRequests(backend)).toHaveLength(0);

    // With nothing recording, Escape is the dialog's again.
    await content.focus();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });

  test("a field that closes while recording ends the recording with a notice and inserts nothing", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    const dialog = await openSettingsGeneral(page);
    await dialog.getByRole("button", { name: "Saved Prompts", exact: true }).click();
    await dialog.getByRole("button", { name: "Add prompt" }).click();
    const content = dialog.locator("textarea[data-dictation-kind]");
    await content.focus();

    await startTap(content);
    // Cancelling the form removes the field: the controller notices on its next tick.
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(content).toHaveCount(0);
    await expect(notice(page, "Dictation was cancelled because the field was closed.")).toBeVisible({ timeout: CONVERGE });
    await expectMicReleased(page);
    expect(transcribeRequests(backend)).toHaveLength(0);
  });

  test("a denied microphone shows a notice with a button to System Settings, and nothing records", async ({ page, backend }) => {
    await openApp(page, backend);
    await setMicMode(page, "denied");
    const field = promptField(page);
    await field.focus();

    await micOf(field).click();
    const denied = notice(page, "can't use the microphone");
    await expect(denied).toBeVisible({ timeout: CONVERGE });
    const opening = page.waitForRequest((r) => r.url().endsWith("/dictation/open-mic-settings") && r.method() === "POST");
    await denied.getByTestId("dictation-notice-action").click();
    await opening;
    await expect(denied).toBeHidden();
    expect(await micGets(page)).toBe(1);
    await expect(pillOf(field)).toHaveCount(0);
    expect(transcribeRequests(backend)).toHaveLength(0);
    await expectMicReleased(page);
  });

  test("a missing microphone shows its own notice", async ({ page, backend }) => {
    await openApp(page, backend);
    await setMicMode(page, "no-device");
    const field = promptField(page);
    await micOf(field).click();
    await expect(notice(page, "No microphone found.")).toBeVisible({ timeout: CONVERGE });
    await expect(pillOf(field)).toHaveCount(0);
  });

  test("undo: Cmd+Z right after the text lands removes the whole dictation in one step", async ({ page, backend, browserName }) => {
    test.skip(browserName === "webkit", "The browser's own undo of a scripted insert is only asserted in Chromium.");
    setHelper(backend, { text: "one undoable insertion" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.focus();

    await startTap(field);
    await stopTap(field);
    await expect(field).toHaveValue("one undoable insertion", { timeout: CONVERGE });
    await expect(field).toBeFocused();

    await page.keyboard.press("ControlOrMeta+z");
    await expect(field).toHaveValue("");
  });
});

// ---- S6: the text finds its task ---------------------------------------------------------------------

test.describe("delivery to a task", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("switching task while recording: the text goes to the ORIGINAL task's draft, with a notice, and not into the other task's box", async ({ page, request, backend }) => {
    const suffix = randomUUID().slice(0, 8);
    const titleA = `dictation-switch-a-${suffix}`;
    const titleB = `dictation-switch-b-${suffix}`;
    const taskA = await createTask(request, backend, titleA);
    await createTask(request, backend, titleB);
    setHelper(backend, { text: "belongs to alpha" });

    await openApp(page, backend);
    await openTask(page, titleA);
    const field = sendField(page);
    await field.focus();
    await startTap(field);

    await openTaskWhilePanelOpen(page, titleB);
    // The text arrives in A's draft on the server, announced by name.
    await expect(notice(page, `Dictation added to ${titleA}'s draft`)).toBeVisible({ timeout: CONVERGE });
    await expect
      .poll(async () => (await getTask(request, backend, taskA))?.draft?.text ?? null, { timeout: CONVERGE })
      .toBe("belongs to alpha");
    // The box now shows B and is empty: the transcript did not land there.
    await expect(field).toHaveValue("");
    await expectMicReleased(page);

    // Back on A, the draft is there.
    await openTaskWhilePanelOpen(page, titleA);
    await expect(field).toHaveValue("belongs to alpha", { timeout: CONVERGE });
  });

  test("returning to the task before the text arrives puts the text in its box, with no server append", async ({ page, request, backend }) => {
    const suffix = randomUUID().slice(0, 8);
    const titleA = `dictation-return-a-${suffix}`;
    const titleB = `dictation-return-b-${suffix}`;
    const taskA = await createTask(request, backend, titleA);
    const taskB = await createTask(request, backend, titleB);
    setHelper(backend, { text: "held until alpha is back", hold: true });
    let appends = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/tasks\/[^/]+\/draft\/append$/.test(r.url())) appends += 1;
    });

    await openApp(page, backend);
    await openTask(page, titleA);
    const field = sendField(page);
    await field.focus();
    await startTap(field);
    await stopTap(field);
    await expect.poll(() => transcribeRequests(backend).length, { timeout: CONVERGE }).toBe(1);

    // Away and back while the helper is still "thinking".
    await openTaskWhilePanelOpen(page, titleB);
    await expect(field).toHaveValue("");
    await openTaskWhilePanelOpen(page, titleA);
    await expect(field).toHaveValue("");
    expect(appends).toBe(0);

    setHelper(backend, { text: "held until alpha is back" });
    await expect(field).toHaveValue("held until alpha is back", { timeout: CONVERGE });
    expect(appends).toBe(0);
    await expectMicReleased(page);
    // The box autosaves like typing would: the draft of A, and only of A.
    await expect
      .poll(async () => (await getTask(request, backend, taskA))?.draft?.text ?? null, { timeout: CONVERGE })
      .toBe("held until alpha is back");
    expect((await getTask(request, backend, taskB))?.draft ?? null).toBeNull();
  });

  test("the draft write still in flight when the text arrives is waited for: the append lands after it and nothing is lost", async ({ page, request, backend }) => {
    const suffix = randomUUID().slice(0, 8);
    const titleA = `dictation-race-a-${suffix}`;
    const titleB = `dictation-race-b-${suffix}`;
    const taskA = await createTask(request, backend, titleA);
    await createTask(request, backend, titleB);
    setHelper(backend, { text: "the dictated sentence", hold: true });

    // Every whole-draft PUT is held until the test lets it go; the append is only counted.
    let releasePuts!: () => void;
    const putsGate = new Promise<void>((resolve) => (releasePuts = resolve));
    let putsSeen = 0;
    const order: string[] = [];
    await page.route(/\/tasks\/[^/]+\/draft$/, async (route) => {
      if (route.request().method() === "PUT") {
        putsSeen += 1;
        await putsGate;
        order.push("PUT");
      }
      await route.continue();
    });
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/tasks\/[^/]+\/draft\/append$/.test(r.url())) order.push("APPEND");
    });

    await openApp(page, backend);
    await openTask(page, titleA);
    const field = sendField(page);
    await field.fill("typed before dictating");
    await field.focus();
    // The autosave PUT is on its way and held.
    await expect.poll(() => putsSeen, { timeout: CONVERGE }).toBeGreaterThan(0);

    await startTap(field);
    await stopTap(field);
    await expect.poll(() => transcribeRequests(backend).length, { timeout: CONVERGE }).toBe(1);
    await openTaskWhilePanelOpen(page, titleB);
    // The helper answers now. The panel has left A, so the text can only go through the server.
    setHelper(backend, { text: "the dictated sentence" });
    await expect(pillOf(field)).toHaveCount(0, { timeout: CONVERGE });
    // Positive signal: the answer came back (the stub saw no more requests, the pill is gone). The append
    // must still be waiting for the held PUT.
    await page.waitForTimeout(800);
    expect(order.filter((o) => o === "APPEND")).toHaveLength(0);

    releasePuts();
    await expect(notice(page, `Dictation added to ${titleA}'s draft`)).toBeVisible({ timeout: CONVERGE });
    // The late write went first, then the append; the server holds both texts.
    expect(order.indexOf("PUT")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("APPEND")).toBeGreaterThan(order.lastIndexOf("PUT"));
    await expect
      .poll(async () => (await getTask(request, backend, taskA))?.draft?.text ?? null, { timeout: CONVERGE })
      .toBe("typed before dictating\n\nthe dictated sentence");
  });

  test("a hidden composer still takes the text: the task is archived while it is recording", async ({ page, request, backend }) => {
    const title = `dictation-hidden-${randomUUID().slice(0, 8)}`;
    const taskId = await createTask(request, backend, title);
    setHelper(backend, { text: "into a composer nobody sees" });

    await openApp(page, backend);
    const panel = await openTask(page, title);
    const field = sendField(page);
    await field.focus();
    await startTap(field);

    // Done, then archived: the panel keeps showing the task, with a read-only footer instead of the send box.
    const done = await request.patch(`${backend.apiBase}/tasks/${taskId}`, { headers: auth(backend), data: { column: "done" } });
    expect(done.ok(), `PATCH done -> ${done.status()}`).toBeTruthy();
    const archived = await request.post(`${backend.apiBase}/tasks/${taskId}/archive`, { headers: auth(backend) });
    expect(archived.ok(), `POST archive -> ${archived.status()}`).toBeTruthy();
    await expect(panel.getByTestId("send-textarea")).toHaveCount(0, { timeout: CONVERGE });

    // The field is gone, the task is still showing: the recording ends and the text goes to the task's draft.
    await expect(page.getByTestId("dictation-recording")).toHaveCount(0, { timeout: CONVERGE });
    await expect
      .poll(async () => (await getTask(request, backend, taskId))?.draft?.text ?? null, { timeout: CONVERGE })
      .toBe("into a composer nobody sees");
    await expectMicReleased(page);
    // Nothing was lost to the "field closed" path.
    await expect(notice(page, "field was closed")).toHaveCount(0);
  });
});

// ---- S7: the switch, the New Task panel ----------------------------------------------------------------

test.describe("fields and settings", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("S7: collapsing the New Task panel while it records keeps the text in the saved prompt", async ({ page, backend }) => {
    setHelper(backend, { text: "kept across the collapse" });
    await openApp(page, backend);
    const field = promptField(page);
    await field.fill("Start of the prompt");
    await field.focus();
    await startTap(field);

    await page.getByRole("button", { name: "Collapse new task panel" }).click();
    await expect(field).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Expand new task panel" }).first()).toBeVisible();
    await expect.poll(() => transcribeRequests(backend).length, { timeout: CONVERGE }).toBe(1);
    await expectMicReleased(page);

    await page.getByRole("button", { name: "Expand new task panel" }).first().click();
    await expect(promptField(page)).toHaveValue("Start of the prompt kept across the collapse", { timeout: CONVERGE });
    // No "closed" notice: the text had somewhere to go.
    await expect(notice(page, "field was closed")).toHaveCount(0);
  });

  test("S7: turning dictation off in Settings removes every mic and makes Cmd+D inert; turning it on brings both back", async ({ page, backend }) => {
    setHelper(backend, { text: "back again" });
    await openApp(page, backend);
    const field = promptField(page);
    const title = titleField(page);
    const mod = await chordModifier(page);
    await expect(micOf(title)).toBeVisible();

    let dialog = await openDictationSettings(page);
    const toggle = dialog.getByTestId("dictation-enabled");
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // The positive signal first: every mic is gone and the fields carry no dictation mark.
    await expect(micOf(field)).toHaveCount(0, { timeout: CONVERGE });
    await expect(micOf(title)).toHaveCount(0);
    await expect(page.getByTestId("dictation-mic")).toHaveCount(0);
    await expect(field).not.toHaveAttribute("data-dictation-kind", /.+/);
    // Then the chord, in the very field that had a mic: nothing starts.
    await field.focus();
    await page.keyboard.press(`${mod}+d`);
    await page.waitForTimeout(600);
    await expect(page.getByTestId("dictation-recording")).toHaveCount(0);
    expect(await micGets(page)).toBe(0);
    // The setting is the server's, so it is still off after a reload.
    await page.reload();
    await expect(page.getByTestId("new-task-panel")).toBeVisible();
    await expect(promptField(page)).toBeVisible();
    await expect(page.getByTestId("dictation-mic")).toHaveCount(0);

    // On again: the mic returns and the chord works.
    dialog = await openDictationSettings(page);
    await dialog.getByTestId("dictation-enabled").click();
    await expect(dialog.getByTestId("dictation-enabled")).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(micOf(promptField(page))).toBeVisible({ timeout: CONVERGE });
    await promptField(page).focus();
    await page.keyboard.press(`${mod}+d`);
    await expect(pillOf(promptField(page))).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.keyboard.press("Escape");
    await expect(pillOf(promptField(page))).toHaveCount(0);
    await expectMicReleased(page);
  });
});
