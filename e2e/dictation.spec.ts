import { execFileSync, spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, chmodSync, openSync, ftruncateSync, closeSync, readFileSync, rmSync, existsSync, statSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { test, expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";
import { gotoApp, injectSseFrame, installSseInjector, openSettingsGeneral, registerGitProject, selectProject } from "./helpers";
import { closeNewTask, openNewTask, expandLaunch, harnessPicker, newTaskPanel, showTaskFilters } from "./launch-helpers";
import { startGitHubStub, type GitHubStub } from "./github-stub";
import { DICTATION_MODELS, type DictationModelId } from "../src/shared/dictation.ts";
import {
  FAKE_CLAUDE_HANDOFF_PROMPT_MARKER,
  createPipelineRest,
  createPipelineTaskRest,
  createProfileRest,
  makeStep,
  startTaskRest,
} from "./scroll-memory-helpers";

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
  /** How long the microphone takes to open (a Bluetooth headset, a permission prompt). */
  delayMs: number;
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
 * hundreds of milliseconds on a loaded machine. That must not matter: the app judges a press as a tap or a hold
 * by the `timeStamp` of the press and of the release (R-S7), not by when it handles them, so a stall between the
 * two does not turn a click into a hold. The fake therefore does NOT warm an `AudioContext` up front: the first
 * click of a page pays for the audio service, which is what a user's first click does.
 */
async function installFakeMic(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state: FakeMicState = { mode: "ok", delayMs: 0, gets: 0, tracks: [] };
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
    // On the prototype: WebKit ignores an own `getUserMedia` set on the `navigator.mediaDevices` object.
    Object.defineProperty(MediaDevices.prototype, "getUserMedia", {
      configurable: true,
      writable: true,
      value: async (): Promise<MediaStream> => {
        state.gets += 1;
        if (state.mode === "denied") throw new DOMException("Permission denied", "NotAllowedError");
        if (state.mode === "no-device") throw new DOMException("Requested device not found", "NotFoundError");
        if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs));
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
  detectError?: string;
  internalExitMs?: number;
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

/** A paused download: `<file>.partial` of the given size, written sparse. */
function plantPartial(backend: E2EBackend, id: DictationModelId, bytes: number): void {
  const model = DICTATION_MODELS.find((m) => m.id === id)!;
  mkdirSync(path.dirname(backend.dictation.modelsDir), { recursive: true, mode: 0o700 });
  mkdirSync(backend.dictation.modelsDir, { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(backend.dictation.modelsDir), 0o700);
  chmodSync(backend.dictation.modelsDir, 0o700);
  const fd = openSync(path.join(backend.dictation.modelsDir, `${model.file}.partial`), "w", 0o600);
  try {
    ftruncateSync(fd, bytes);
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

/**
 * The helper is shared by every test of the file (the backend is worker-scoped) and keeps the model it loaded, so a
 * recording only sends a `load` when the helper holds something else. Choosing the other model and back unloads it
 * (the core drops a loaded model that is not the chosen one), and the request log is cleared after, so a test that
 * asserts "the helper was warmed" does not depend on which tests ran before it (R-M9).
 */
async function makeHelperCold(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  for (const model of ["small", "turbo"] as const) {
    const res = await request.put(`${backend.apiBase}/dictation/settings`, { headers: auth(backend), data: { model } });
    expect(res.ok(), `PUT /dictation/settings ${model} -> ${res.status()}`).toBeTruthy();
  }
  rmSync(backend.dictation.logFile, { force: true });
}

async function dictationSettings(request: APIRequestContext, backend: E2EBackend): Promise<{ model: string }> {
  const res = await request.get(`${backend.apiBase}/dictation`, { headers: auth(backend) });
  expect(res.ok(), `GET /dictation -> ${res.status()}`).toBeTruthy();
  return ((await res.json()) as { settings: { model: string } }).settings;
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
  return page.locator("[data-task-id]").filter({ has: page.getByText(title, { exact: true }) });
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
    await openNewTask(page);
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
    // The backend is worker-scoped: earlier specs leave their tasks on it (R-M9). Only a task THIS test makes counts.
    const tasksBefore = await taskCount(request, backend);
    await openApp(page, backend);
    await openNewTask(page);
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
    // The first window is still in flight (the downloader fetches the file in `Range` windows, R-S9): one request, a 206.
    expect(fakeHuggingFace.requests).toHaveLength(1);
    expect(fakeHuggingFace.requests[0]).toMatchObject({ file: "ggml-small-q5_1.bin", status: 206 });

    fakeHuggingFace.release();
    // The stub helper's `verify` accepts the file, and the manager commits it.
    await expect(setup.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "ready", { timeout: 150_000 });
    const small = DICTATION_MODELS.find((m) => m.id === "small")!;
    // The whole file came as `bytes=A-B` windows, one 206 each, back to back from byte 0 to the last byte. A downloader
    // that stopped sending windows would get one 200 here (and the old fake, which knew only `bytes=N-`, answered every
    // window with a 200 of the whole file, which is how this test passed through the "server ignores Range" fallback).
    const asked = fakeHuggingFace.requests;
    const firstWindow = /^bytes=0-(\d+)$/.exec(asked[0]?.range ?? "");
    expect(firstWindow, `the first request's Range: ${asked[0]?.range}`).not.toBeNull();
    const windowBytes = Number(firstWindow![1]) + 1;
    expect(windowBytes).toBeLessThan(small.bytes);
    expect(asked).toHaveLength(Math.ceil(small.bytes / windowBytes));
    asked.forEach((r, i) => {
      expect(r).toEqual({ file: small.file, range: `bytes=${i * windowBytes}-${Math.min((i + 1) * windowBytes, small.bytes) - 1}`, status: 206 });
    });
    expect(statSync(path.join(backend.dictation.modelsDir, small.file)).size).toBe(small.bytes);
    expect(existsSync(path.join(backend.dictation.modelsDir, `${small.file}.partial`))).toBe(false);
    // The helper was asked to verify it.
    expect(helperLog(backend).some((r) => r.cmd === "verify")).toBe(true);

    // Pressing Download on the Light model also chose it (R-M7): the default one, Best accuracy, was not downloaded,
    // so with no further click the panel says dictation is ready and Light is the model in use.
    await expect(setup.getByTestId("dictation-ready-note")).toBeVisible({ timeout: CONVERGE });
    await expect(setup.getByTestId("dictation-inuse-small")).toBeVisible();
    expect((await dictationSettings(request, backend)).model).toBe("small");
    await setup.getByTestId("dictation-setup-close").click();
    await expect(setup).toBeHidden();

    // And now the mic records and the text lands.
    await field.focus();
    await startTap(field);
    await stopTap(field);
    await expect(field).toHaveValue("spoken after the download", { timeout: CONVERGE });
    await expectMicReleased(page);
    expect(await taskCount(request, backend)).toBe(tasksBefore);
  });

  test("R2-S7: a 503 in the middle of the download is asked again, and the download completes with the same window fetched twice", async ({ page, backend, fakeHuggingFace }) => {
    test.setTimeout(240_000);
    await openApp(page, backend);
    await openNewTask(page);
    await micOf(promptField(page)).click();
    const setup = page.getByTestId("dictation-setup");
    await expect(setup).toBeVisible({ timeout: CONVERGE });

    // Hold the first window part-way, then make the NEXT request (the second window) fail once with a 503.
    fakeHuggingFace.holdAfter(12 * 1024 * 1024);
    await setup.getByTestId("dictation-download-small").click();
    await expect
      .poll(async () => Number(await setup.getByTestId("dictation-progress-small").getAttribute("aria-valuenow")), { timeout: CONVERGE })
      .toBeGreaterThan(1_000_000);
    fakeHuggingFace.failNext(503);
    fakeHuggingFace.release();

    await expect(setup.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "ready", { timeout: 150_000 });
    const small = DICTATION_MODELS.find((m) => m.id === "small")!;
    expect(statSync(path.join(backend.dictation.modelsDir, small.file)).size).toBe(small.bytes);
    // Exactly one 503, and the request after it asks for the very window it refused.
    const asked = fakeHuggingFace.requests;
    const failed = asked.findIndex((r) => r.status === 503);
    expect(failed).toBeGreaterThan(0);
    expect(asked.filter((r) => r.status === 503)).toHaveLength(1);
    expect(asked[failed + 1]).toMatchObject({ range: asked[failed]!.range, status: 206 });
    expect(asked.filter((r) => r.status !== 503 && r.status !== 206)).toHaveLength(0);
  });

  test("a paused download: Discard asks first, Keep backs out, and only the confirmation removes it (R-N3)", async ({ page, backend }) => {
    plantPartial(backend, "small", 12 * 1024 * 1024);
    await openApp(page, backend);
    await openNewTask(page);
    await micOf(promptField(page)).click();
    const setup = page.getByTestId("dictation-setup");
    await expect(setup).toBeVisible({ timeout: CONVERGE });
    const small = setup.getByTestId("dictation-model-small");
    await expect(small).toHaveAttribute("data-state", "partial");

    await setup.getByTestId("dictation-remove-small").click();
    await expect(setup.getByTestId("dictation-remove-confirm-small")).toBeVisible();
    // Nothing is removed by the first press.
    expect(existsSync(path.join(backend.dictation.modelsDir, "ggml-small-q5_1.bin.partial"))).toBe(true);
    await setup.getByTestId("dictation-remove-keep-small").click();
    await expect(small).toHaveAttribute("data-state", "partial");
    await expect(setup.getByTestId("dictation-download-small")).toBeVisible();

    await setup.getByTestId("dictation-remove-small").click();
    await setup.getByTestId("dictation-remove-confirm-small").click();
    await expect(small).toHaveAttribute("data-state", "absent", { timeout: CONVERGE });
    expect(existsSync(path.join(backend.dictation.modelsDir, "ggml-small-q5_1.bin.partial"))).toBe(false);
  });

  test("Cancel during a download keeps what arrived, and Resume download asks only for the rest", async ({ page, backend, fakeHuggingFace }) => {
    const small = DICTATION_MODELS.find((m) => m.id === "small")!;
    const partial = path.join(backend.dictation.modelsDir, `${small.file}.partial`);
    // Most of the file is already here, so the test moves megabytes, not the whole model.
    const before = small.bytes - 24 * 1024 * 1024;
    plantPartial(backend, "small", before);
    await openApp(page, backend);
    await openNewTask(page);
    await micOf(promptField(page)).click();
    const setup = page.getByTestId("dictation-setup");
    const row = setup.getByTestId("dictation-model-small");
    await expect(row).toHaveAttribute("data-state", "partial", { timeout: CONVERGE });

    fakeHuggingFace.holdAfter(3 * 1024 * 1024);
    await expect(setup.getByTestId("dictation-download-small")).toHaveText("Resume download");
    await setup.getByTestId("dictation-download-small").click();
    // New bytes are on disk before the cancel: it has something to keep.
    await expect.poll(() => statSync(partial).size, { timeout: CONVERGE }).toBeGreaterThan(before);
    await setup.getByTestId("dictation-cancel-small").click();
    await expect(row).toHaveAttribute("data-state", "partial", { timeout: CONVERGE });
    const kept = statSync(partial).size;
    expect(kept).toBeGreaterThan(before);
    expect(kept).toBeLessThan(small.bytes);
    expect(fakeHuggingFace.requests.map((r) => r.range?.split("-")[0])).toEqual([`bytes=${before}`]);
    fakeHuggingFace.release();

    await setup.getByTestId("dictation-download-small").click();
    await expect(row).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
    // The second download starts at the byte the first one stopped at, not at 0 and not at the planted size.
    expect(fakeHuggingFace.requests[1]?.range?.split("-")[0]).toBe(`bytes=${kept}`);
    expect(statSync(path.join(backend.dictation.modelsDir, small.file)).size).toBe(small.bytes);
    expect(existsSync(partial)).toBe(false);
  });

  test("Settings: Remove on a downloaded model asks first; once confirmed the file is gone and the mic offers setup again", async ({ page, backend }) => {
    const turbo = DICTATION_MODELS.find((m) => m.id === "turbo")!;
    plantModel(backend, "turbo");
    const file = path.join(backend.dictation.modelsDir, turbo.file);
    await openApp(page, backend);
    await openNewTask(page);
    const dialog = await openDictationSettings(page);
    const row = dialog.getByTestId("dictation-model-turbo");
    await expect(row).toHaveAttribute("data-state", "ready", { timeout: CONVERGE });

    await dialog.getByTestId("dictation-remove-turbo").click();
    await expect(dialog.getByTestId("dictation-remove-confirm-turbo")).toBeVisible();
    await dialog.getByTestId("dictation-remove-keep-turbo").click();
    await expect(dialog.getByTestId("dictation-remove-turbo")).toBeVisible();
    expect(existsSync(file)).toBe(true);

    await dialog.getByTestId("dictation-remove-turbo").click();
    await dialog.getByTestId("dictation-remove-confirm-turbo").click();
    await expect(row).toHaveAttribute("data-state", "absent", { timeout: CONVERGE });
    expect(existsSync(file)).toBe(false);
    await expect(dialog.getByTestId("dictation-chosen-note")).toContainText("Download it to start dictating.");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await micOf(promptField(page)).click();
    await expect(page.getByTestId("dictation-setup")).toBeVisible({ timeout: CONVERGE });
    expect(await micGets(page)).toBe(0);
  });

  test("Settings: a downloaded model that is not the chosen one is chosen on its own, so dictation is ready (R2-S4)", async ({ page, backend }) => {
    plantModel(backend, "small");
    await openApp(page, backend);
    const dialog = await openDictationSettings(page);
    // The default (Best accuracy) is not downloaded and Light is: the setting moves to the model that works.
    await expect(dialog.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "ready", { timeout: CONVERGE });
    await expect(dialog.getByTestId("dictation-chosen-note")).toContainText("Dictation uses Light.", { timeout: CONVERGE });
    await expect(dialog.getByTestId("dictation-inuse-small")).toBeVisible();
  });

  test("Settings: with both models ready, the one that is not in use gets 'Use this model', and choosing it switches dictation to it", async ({ page, backend }) => {
    plantModel(backend, "turbo");
    plantModel(backend, "small");
    await openApp(page, backend);
    const dialog = await openDictationSettings(page);
    await expect(dialog.getByTestId("dictation-model-small")).toHaveAttribute("data-state", "ready", { timeout: CONVERGE });
    await expect(dialog.getByTestId("dictation-chosen-note")).toContainText("Dictation uses Best accuracy.", { timeout: CONVERGE });
    await dialog.getByTestId("dictation-use-small").click();
    await expect(dialog.getByTestId("dictation-chosen-note")).toContainText("Dictation uses Light.", { timeout: CONVERGE });
    await expect(dialog.getByTestId("dictation-inuse-small")).toBeVisible();
  });
});

// ---- S3: tap, hold, keys -----------------------------------------------------------------------------

test.describe("recording", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("S3 tap: a click starts, a second click stops, and the text lands in the focused field, editable and not sent", async ({ page, request, backend }) => {
    setHelper(backend, { text: "and then the tests" });
    await makeHelperCold(request, backend);
    await openApp(page, backend);
    await openNewTask(page);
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

  test("the pill looks like a recording from the press; a microphone that is slow to open says so until it is heard", async ({ page, backend }) => {
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await page.evaluate(() => {
      window.__e2eMic!.delayMs = 3_000;
    });
    await micOf(field).click();
    await expect(pillOf(field)).toHaveAttribute("data-phase", "starting");
    await expect(pillOf(field).getByTestId("dictation-status")).toHaveText("Starting…");
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await expect(pillOf(field).getByTestId("dictation-timer")).toBeVisible();
    await page.keyboard.press("Escape");
    await expectMicReleased(page);
  });

  test("S3 hold: pressing and holding past half a second records until release, with no second click", async ({ page, backend }) => {
    setHelper(backend, { text: "held in one go" });
    await openApp(page, backend);
    await openNewTask(page);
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

  test("R-M3: the pointer crossing the mic while Cmd+D is held does not end the recording", async ({ page, backend }) => {
    setHelper(backend, { text: "the chord was held the whole time" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    const mod = await chordModifier(page);

    await page.keyboard.down(mod);
    await page.keyboard.down("d");
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    // Onto the mic and, past the half-second hold line, off it again: a hover-out has no pointer capture.
    await micOf(field).hover();
    await page.waitForTimeout(700);
    await page.mouse.move(2, 2);
    // The release of a press this button never saw would have stopped the recording by now (before the fix: at once).
    // (No count of transcribe requests: past a second of audio the live transcript has sent one.)
    await page.waitForTimeout(400);
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");

    await page.keyboard.up("d");
    await page.keyboard.up(mod);
    await expect(field).toHaveValue("the chord was held the whole time", { timeout: CONVERGE });
    await expectMicReleased(page);
  });

  test("S3 keys, tap: Cmd+D starts and Cmd+D again stops (Ctrl where the app sniffs a non-Mac platform)", async ({ page, backend }) => {
    setHelper(backend, { text: "by the keyboard" });
    await openApp(page, backend);
    await openNewTask(page);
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
    await openNewTask(page);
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
    await openNewTask(page);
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

  // A button press with no pointer events: the keyboard's, and VoiceOver's, which arrives as a bare click.
  for (const how of ["Space", "Enter", "a bare click (VoiceOver)"] as const) {
    test(`the mic works without a pointer: ${how} starts, the same again stops, and the words land`, async ({ page, backend }) => {
      setHelper(backend, { text: "no pointer needed" });
      await openApp(page, backend);
      await openNewTask(page);
      const field = promptField(page);
      await field.fill("Typed.");
      await expect(field).toHaveValue("Typed.");
      const mic = micOf(field);
      const activate = async (): Promise<void> => {
        if (how === "Space" || how === "Enter") {
          await mic.focus();
          await mic.press(how);
        } else await mic.evaluate((el) => (el as HTMLButtonElement).click());
      };
      await expect(mic).toHaveAccessibleName("Dictate");

      await activate();
      await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
      await expect(mic).toHaveAccessibleName("Stop dictation");
      // A tap, not a hold: it is still recording past the half second.
      await page.waitForTimeout(700);
      await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");

      await activate();
      await expect(field).toHaveValue("Typed. no pointer needed", { timeout: CONVERGE });
      expect(transcribeRequests(backend)).toHaveLength(1);
      await expectMicReleased(page);
    });
  }

  test("the task search dictates in its own style and filters the tasks, as typing does", async ({ page, request, backend }) => {
    const tag = randomUUID().slice(0, 8);
    await createTask(request, backend, `zebra ${tag}`);
    await createTask(request, backend, `walrus ${tag}`);
    setHelper(backend, { text: `Zebra ${tag}.` });
    await openApp(page, backend);
    await expect(taskCard(page, `zebra ${tag}`)).toBeVisible({ timeout: CONVERGE });
    await expect(taskCard(page, `walrus ${tag}`)).toBeVisible();
    await showTaskFilters(page);
    const search = page.getByLabel("Search tasks");
    await search.focus();
    await startTap(search);
    await stopTap(search);
    await expect(search).toHaveValue(`Zebra ${tag}`, { timeout: CONVERGE }); // no final full stop: it would match nothing
    await expect(taskCard(page, `walrus ${tag}`)).toHaveCount(0);
    await expect(taskCard(page, `zebra ${tag}`)).toBeVisible();
    await expectMicReleased(page);
  });

  test("a title field dictates in its own style: one line, and no final full stop", async ({ page, backend }) => {
    setHelper(backend, { text: "Refactor the parser." });
    await openApp(page, backend);
    await openNewTask(page);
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
    await openNewTask(page);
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
    await openNewTask(page);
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
    await openNewTask(page);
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
    await openNewTask(page);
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
    await openNewTask(page);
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
    await openNewTask(page);
    await setMicMode(page, "no-device");
    const field = promptField(page);
    await micOf(field).click();
    await expect(notice(page, "No microphone found.")).toBeVisible({ timeout: CONVERGE });
    await expect(pillOf(field)).toHaveCount(0);
  });

  test("undo: Cmd+Z right after the text lands removes the whole dictation in one step", async ({ page, backend }) => {
    setHelper(backend, { text: "one undoable insertion" });
    await openApp(page, backend);
    await openNewTask(page);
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

  test("the reply box: its mic records into it, Escape cancels only the recording, and the send button takes the words into the reply", async ({ page, request, backend }) => {
    const title = `dictation-quote-${randomUUID().slice(0, 8)}`;
    const taskId = await createTask(request, backend, title);
    await startTaskRest(backend, taskId);
    setHelper(backend, { text: "why does this fail" });
    // The fake Claude driver answers with this line (e2e/quote.spec.ts).
    const reply = `fake response to: ${title}`;

    await openApp(page, backend);
    const panel = await openTask(page, title);
    await expect(page.getByText(reply)).toBeVisible({ timeout: CONVERGE });

    // Select the reply's text node, as a drag would.
    const found = await page.evaluate((needle) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent?.includes(needle)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
        return true;
      }
      return false;
    }, reply);
    expect(found).toBe(true);

    const box = page.getByTestId("reply-box");
    const field = page.getByTestId("reply-input");
    await startTap(field);
    await expect(field).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
    await expect(box).toBeVisible();

    await startTap(field);
    await page.waitForTimeout(700);
    await page.getByTestId("reply-send").click();
    await expect(box).toHaveCount(0, { timeout: CONVERGE });
    await expect(page.getByTestId("reply-card")).toContainText(/why does this fail/i);

    // The same with the live words already in the box: the final text takes their place, and one click is still enough.
    await page.getByTestId("reply-card").getByRole("button", { name: "Remove reply" }).click();
    await page.evaluate((needle) => {
      const nodes = [...document.querySelectorAll("[data-evid]")].filter((el) => el.textContent?.includes(needle));
      window.getSelection()?.selectAllChildren(nodes.at(-1)!);
    }, reply);
    await startTap(field);
    await expect(field).toHaveValue(/why does this fail/i, { timeout: CONVERGE });
    await page.getByTestId("reply-send").click();
    await expect(box).toHaveCount(0, { timeout: CONVERGE });
    await expect(page.getByTestId("reply-card")).toHaveCount(1);
    await expect(page.getByTestId("reply-card")).toContainText(/why does this fail/i);
    await expectMicReleased(page);

    // An action of the menu waits for the last words too.
    await page.getByTestId("reply-card").getByRole("button", { name: "Remove reply" }).click();
    await page.evaluate((needle) => {
      const nodes = [...document.querySelectorAll("[data-evid]")].filter((el) => el.textContent?.includes(needle));
      window.getSelection()?.selectAllChildren(nodes.at(-1)!);
    }, reply);
    // With text in the field the mic is gone: the shortcut records.
    await field.fill("Tell me");
    await page.keyboard.press("ControlOrMeta+d");
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.waitForTimeout(700);
    await page.getByTestId("reply-menu-button").click();
    await page.getByTestId("reply-menu-add").click();
    await expect(box).toHaveCount(0, { timeout: CONVERGE });
    await expect(page.getByTestId("reply-card")).toContainText(/Tell me why does this fail/i);
    await expect(sendField(page)).toHaveValue("");
    await expect(panel).toHaveClass(/translate-x-0/);
    await expectMicReleased(page);
  });

  test("Send while recording: the recording stops and the message goes out once, with the dictated words, and the box is left empty", async ({ page, request, backend }) => {
    const title = `dictation-send-${randomUUID().slice(0, 8)}`;
    const taskId = await createTask(request, backend, title);
    await startTaskRest(backend, taskId);
    setHelper(backend, { text: "please add a test", ms: 600 });
    await openApp(page, backend);
    await openTask(page, title);
    await expect(page.getByText(`fake response to: ${title}`)).toBeVisible({ timeout: CONVERGE });
    const field = sendField(page);
    const send = runPanel(page).getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeDisabled(); // nothing typed
    const sent: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && /\/runs\/[^/]+\/input$/.test(new URL(r.url()).pathname)) sent.push(r.postData() ?? "");
    });

    await startTap(field);
    await expect(send).toBeEnabled();
    await page.waitForTimeout(700);
    await send.click();
    await expectMicReleased(page);
    await expect.poll(() => sent.length, { timeout: CONVERGE }).toBe(1);
    expect(sent[0]?.toLowerCase()).toContain("please add a test");
    await expect(field).toHaveValue("", { timeout: CONVERGE });
    await expect(pillOf(field)).toHaveCount(0);
    await page.waitForTimeout(600); // nothing arrives late: no second send, no words left in the box
    expect(sent.length).toBe(1);
    await expect(field).toHaveValue("");
    await expect(send).toBeDisabled();

    // "Save for later" shows once the live words are in the box: one click saves them too.
    await startTap(field);
    await expect(field).toHaveValue(/please add a test/i, { timeout: CONVERGE });
    await runPanel(page).getByRole("button", { name: "Save for later" }).click();
    await expect(field).toHaveValue("", { timeout: CONVERGE });
    await expectMicReleased(page);
    const saved = async (): Promise<string> => {
      const all = (await (await request.get(`${backend.apiBase}/tasks`, { headers: auth(backend) })).json()) as Array<{ id: string; backlog?: unknown }>;
      return JSON.stringify(all.find((t) => t.id === taskId)?.backlog ?? null);
    };
    await expect.poll(saved, { timeout: CONVERGE }).toMatch(/please add a test/i);
    expect(sent.length).toBe(1);
  });

  test("Add to backlog while recording: the new task's prompt holds the dictated words", async ({ page, request, backend }) => {
    const words = `spoken ${randomUUID().slice(0, 8)}`;
    setHelper(backend, { text: words, ms: 600 });
    const project = `dictation-launch-${randomUUID().slice(0, 8)}`;
    await registerGitProject(backend, project);
    await openApp(page, backend);
    await openNewTask(page);
    await selectProject(page, newTaskPanel(page), project);
    const field = promptField(page);
    await newTaskPanel(page).getByPlaceholder(/Short description/).fill("dictated launch");
    await field.fill("Typed first.");
    const before = await taskCount(request, backend);
    await startTap(field);
    await page.waitForTimeout(700);
    await newTaskPanel(page).getByTestId("launch-backlog").click();
    await expectMicReleased(page);
    await expect.poll(() => taskCount(request, backend), { timeout: CONVERGE }).toBe(before + 1);
    // Sent, so the form closed; it opens empty.
    await expect(newTaskPanel(page)).toHaveCount(0);
    await openNewTask(page);
    await expect(field).toHaveValue("", { timeout: CONVERGE });
    const res = await request.get(`${backend.apiBase}/tasks`, { headers: auth(backend) });
    expect(JSON.stringify(await res.json())).toContain(words);
  });

  test("the reply box has no mic while dictation is off", async ({ page, request, backend }) => {
    const title = `dictation-quote-off-${randomUUID().slice(0, 8)}`;
    const taskId = await createTask(request, backend, title);
    await startTaskRest(backend, taskId);
    const reply = `fake response to: ${title}`;

    const off = await request.put(`${backend.apiBase}/dictation/settings`, { headers: auth(backend), data: { enabled: false } });
    expect(off.ok(), `PUT /dictation/settings -> ${off.status()}`).toBeTruthy();
    await installFakeMic(page);
    await gotoApp(page, backend.bootBase);
    await openTask(page, title);
    await expect(micOf(sendField(page))).toHaveCount(0, { timeout: CONVERGE });
    await expect(page.getByText(reply)).toBeVisible({ timeout: CONVERGE });
    await page.evaluate((needle) => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent?.includes(needle)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        return;
      }
    }, reply);
    await expect(page.locator("[data-quote-open]")).toBeVisible();
    await expect(page.getByTestId("reply-input")).toHaveAttribute("placeholder", "Write a reply");
    await expect(micOf(page.getByTestId("reply-input"))).toHaveCount(0);
  });
});

// ---- S7: the switch, the New Task panel ----------------------------------------------------------------

test.describe("fields and settings", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("S7: closing New task while it records keeps the text in the saved prompt", async ({ page, backend }) => {
    setHelper(backend, { text: "kept across the close" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.fill("Start of the prompt");
    // Under heavy load WebKit's fill right after page load can drop the text before the mic is pressed (R4-N8): the test would then
    // fail on a box that was empty from the start, not on the close.
    await expect(field).toHaveValue("Start of the prompt");
    await field.focus();
    await startTap(field);

    await closeNewTask(page);
    await expect.poll(() => transcribeRequests(backend).length, { timeout: CONVERGE }).toBe(1);
    await expectMicReleased(page);

    await openNewTask(page);
    await expect(promptField(page)).toHaveValue("Start of the prompt kept across the close", { timeout: CONVERGE });
    // No "closed" notice: the text had somewhere to go.
    await expect(notice(page, "field was closed")).toHaveCount(0);
  });

  test("S4: a language and the words set in Settings reach the helper with the recording, the user's words first", async ({ page, backend }) => {
    setHelper(backend, { text: "ola" });
    await openApp(page, backend);
    await openNewTask(page);
    const dialog = await openDictationSettings(page);
    await dialog.getByTestId("dictation-language-trigger").click();
    await page.getByTestId("dictation-language-search").fill("portug");
    await page.getByTestId("dictation-language-option").filter({ hasText: "Portuguese" }).click();
    await expect(dialog.getByTestId("dictation-language")).toContainText("Portuguese");
    const words = dialog.getByTestId("dictation-words");
    // "Saved when you leave the box": closing Settings right after typing must not lose them.
    await words.fill("Zorblatt\n\nPaulo Henrique\nzorblatt");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    const field = promptField(page);
    const dictate = async (): Promise<HelperRequest> => {
      const seen = transcribeRequests(backend).length;
      await field.focus();
      await startTap(field);
      await stopTap(field);
      await expect.poll(() => transcribeRequests(backend).length, { timeout: CONVERGE }).toBe(seen + 1);
      await expect(pillOf(field)).toHaveCount(0);
      return transcribeRequests(backend)[seen]!;
    };
    const first = await dictate();
    expect(first.language).toBe("pt");
    expect(first.words?.slice(0, 2)).toEqual(["Zorblatt", "Paulo Henrique"]); // the blank line and the repeat are dropped
    expect(first.words!.length).toBeGreaterThan(2); // the built-in words follow

    // Both are the server's: a reload still sends them.
    await page.reload();
    await openNewTask(page);
    await expect(micOf(field)).toBeVisible({ timeout: CONVERGE });
    const second = await dictate();
    expect(second.language).toBe("pt");
    expect(second.words).toEqual(first.words);
    await expectMicReleased(page);
  });

  test("S7: turning dictation off in Settings removes every mic and makes Cmd+D inert; turning it on brings both back", async ({ page, backend }) => {
    setHelper(backend, { text: "back again" });
    await openApp(page, backend);
    await openNewTask(page);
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
    await openNewTask(page);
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

// ---- A model that is gone --------------------------------------------------------------------------------

test.describe("a model that is gone", () => {
  test("the file vanishes after the status said ready: the recording ends in `model-missing`, setup opens again and the words wait behind Try again", async ({ page, backend }) => {
    const turbo = DICTATION_MODELS.find((m) => m.id === "turbo")!;
    plantModel(backend, "turbo");
    setHelper(backend, { text: "never delivered" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);
    // The model is removed under the running app, after the page was told it is ready.
    rmSync(path.join(backend.dictation.modelsDir, turbo.file), { force: true });
    await stopTap(field);

    await expect(page.getByTestId("dictation-setup")).toBeVisible({ timeout: CONVERGE });
    await expect(page.getByTestId("dictation-setup").getByTestId("dictation-model-turbo")).toHaveAttribute("data-state", "absent", { timeout: CONVERGE });
    await expect(notice(page, "The speech model needs to be downloaded again.")).toBeVisible();
    await expect(field).toHaveValue("");
    await expectMicReleased(page);
    // The core refused it before the helper heard of it: no transcribe request.
    expect(transcribeRequests(backend)).toHaveLength(0);
  });
});

// ---- The fakes -------------------------------------------------------------------------------------------
//
// The two edges of every spec above are fakes, and a fake that is more forgiving than the real thing keeps the
// suite green while the product is wrong (the old fake Hugging Face knew only `bytes=N-`, so S2 passed through
// the "server ignores Range" fallback). Each rule below is a measured fact about the real program or server; the
// tests drive the fake directly, so a fake that drifts from its rule fails here, not in a flow that depends on it.

test.describe("the fake Hugging Face follows the real server's Range rules", () => {
  const small = DICTATION_MODELS.find((m) => m.id === "small")!;
  const total = small.bytes;

  test("a window gets a 206 with its own Content-Range and Content-Length, a start past the end a 416, and no Range the whole file in a 200", async ({ fakeHuggingFace }) => {
    const url = `${fakeHuggingFace.base}/${small.file}`;
    const get = (range: string | null): Promise<Response> => fetch(url, { headers: range === null ? {} : { Range: range } });

    // [Range sent, status, first byte, last byte (inclusive)] for every answer that has a body. `total + 5000` is
    // the end of a last window that is shorter than the window size, which a server clamps to the file.
    const windows: Array<[string, number, number]> = [
      ["bytes=0-16777215", 0, 16777215],
      [`bytes=${total - 100}-${total + 4999}`, total - 100, total - 1],
      [`bytes=${total - 10}-`, total - 10, total - 1],
      ["bytes=-5", total - 5, total - 1],
      [`bytes=-${total + 1}`, 0, total - 1],
      ["bytes=7-7", 7, 7],
    ];
    expect(windows.length).toBeGreaterThan(0);
    for (const [range, first, last] of windows) {
      const res = await get(range);
      expect(res.status, range).toBe(206);
      expect(res.headers.get("content-range"), range).toBe(`bytes ${first}-${last}/${total}`);
      expect(res.headers.get("content-length"), range).toBe(String(last - first + 1));
      // A body is read whole only when it is small; the one that asks for the entire file by suffix is cut off.
      if (last - first + 1 > 32 * 1024 * 1024) await res.body?.cancel();
      else expect((await res.arrayBuffer()).byteLength, range).toBe(last - first + 1);
    }

    for (const range of [`bytes=${total}-`, `bytes=${total}-${total + 9}`, `bytes=${total + 1000}-`, "bytes=-0"]) {
      const res = await get(range);
      expect(res.status, range).toBe(416);
      expect(res.headers.get("content-range"), range).toBe(`bytes */${total}`);
      await res.arrayBuffer();
    }

    // No Range, or one a server does not understand (several ranges, a start after the end, another unit): the whole file.
    for (const range of [null, "bytes=5-1", "items=0-9", "bytes=0-9,20-29", "bytes=-", "bytes=a-b"]) {
      const res = await get(range);
      expect(res.status, String(range)).toBe(200);
      expect(res.headers.get("content-length"), String(range)).toBe(String(total));
      expect(res.headers.get("content-range"), String(range)).toBeNull();
      await res.body?.cancel();
    }

    // A name that is not in the catalog is a 404.
    const missing = await fetch(`${fakeHuggingFace.base}/ggml-nothing.bin`);
    expect(missing.status).toBe(404);
    await missing.arrayBuffer();

    // The log records what the fake really answered, 416 included.
    const statuses = fakeHuggingFace.requests.map((r) => r.status);
    expect(statuses).toEqual([...windows.map(() => 206), 416, 416, 416, 416, ...Array<number>(6).fill(200), 404]);
    expect(fakeHuggingFace.requests[0]).toEqual({ file: small.file, range: "bytes=0-16777215", status: 206 });
  });

  test("`failNext` answers the next requests with that status and an empty body, then the file is served again", async ({ fakeHuggingFace }) => {
    const url = `${fakeHuggingFace.base}/${small.file}`;
    fakeHuggingFace.failNext(503, 2);
    for (let i = 0; i < 2; i++) {
      const res = await fetch(url, { headers: { Range: "bytes=0-9" } });
      expect(res.status).toBe(503);
      expect((await res.arrayBuffer()).byteLength).toBe(0);
    }
    const ok = await fetch(url, { headers: { Range: "bytes=0-9" } });
    expect(ok.status).toBe(206);
    expect((await ok.arrayBuffer()).byteLength).toBe(10);
    expect(fakeHuggingFace.requests.map((r) => r.status)).toEqual([503, 503, 206]);
  });
});

/** The stub helper as a child process, spoken to the way the core speaks to the real one. */
class StubHelper {
  readonly answers: Array<Record<string, unknown> & { id?: number | null }> = [];
  readonly exited: Promise<number | null>;
  private readonly child: ChildProcessByStdio<Writable, Readable, null>;
  private pending = "";

  constructor(readonly dir: string) {
    const stub = fileURLToPath(new URL("./dictation-stub-helper.ts", import.meta.url));
    this.child = spawn("bun", [stub], { env: { ...process.env, AGETOR_E2E_DICTATION_DIR: dir }, stdio: ["pipe", "pipe", "ignore"] });
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.pending += chunk.toString("utf8");
      for (let nl = this.pending.indexOf("\n"); nl >= 0; nl = this.pending.indexOf("\n")) {
        this.answers.push(JSON.parse(this.pending.slice(0, nl)) as Record<string, unknown>);
        this.pending = this.pending.slice(nl + 1);
      }
    });
    this.exited = new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
  }

  ctl(value: HelperCtl): void {
    writeFileSync(path.join(this.dir, "ctl.json"), JSON.stringify(value));
  }

  /** One request line, and for `detect` and `transcribe` the raw audio that follows it. */
  send(header: Record<string, unknown>): void {
    const audio = header.cmd === "detect" || header.cmd === "transcribe";
    this.child.stdin.write(`${JSON.stringify(audio ? { ...header, bytes: 4 } : header)}\n`);
    if (audio) this.child.stdin.write(Buffer.alloc(4));
  }

  /** The answer to request `id`; waits for it. */
  async answer(id: number): Promise<Record<string, unknown>> {
    await expect.poll(() => this.answers.some((a) => a.id === id), { message: `an answer to request ${id}`, timeout: 10_000 }).toBe(true);
    return this.answers.find((a) => a.id === id)!;
  }

  stop(): void {
    this.child.kill("SIGKILL");
  }
}

test.describe("the fake helper follows the real helper's rules", () => {
  let helper: StubHelper | null = null;
  let dir = "";

  test.beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "agt-stub-helper-"));
    helper = new StubHelper(dir);
  });

  test.afterEach(() => {
    helper?.stop();
    helper = null;
    rmSync(dir, { recursive: true, force: true });
  });

  test("detect and transcribe answer model-missing until a load succeeded; a verify loads nothing and a load that fails leaves nothing loaded", async () => {
    const h = helper!;
    h.ctl({ text: "heard" });
    h.send({ id: 1, cmd: "transcribe" });
    expect(await h.answer(1)).toMatchObject({ error: "model-missing" });
    h.send({ id: 2, cmd: "detect" });
    expect(await h.answer(2)).toMatchObject({ error: "model-missing" });

    h.send({ id: 3, cmd: "verify" });
    expect(await h.answer(3)).toMatchObject({ ok: true });
    h.send({ id: 4, cmd: "transcribe" });
    expect(await h.answer(4)).toMatchObject({ error: "model-missing" });

    h.send({ id: 5, cmd: "load" });
    expect(await h.answer(5)).toMatchObject({ ok: true });
    h.send({ id: 6, cmd: "transcribe" });
    expect(await h.answer(6)).toMatchObject({ ok: true, text: "heard" });
    h.send({ id: 7, cmd: "detect" });
    expect(await h.answer(7)).toMatchObject({ ok: true });

    // A load frees the model that was loaded before it starts, and loads again only when it answers ok.
    h.ctl({ loadError: "model-mismatch" });
    h.send({ id: 8, cmd: "load" });
    expect(await h.answer(8)).toMatchObject({ error: "model-mismatch" });
    h.ctl({ text: "heard" });
    h.send({ id: 9, cmd: "transcribe" });
    expect(await h.answer(9)).toMatchObject({ error: "model-missing" });
  });

  test("one request runs at a time, four wait behind it, the next is refused with busy, and cancel never waits", async () => {
    const h = helper!;
    h.send({ id: 1, cmd: "load" });
    await h.answer(1);
    h.ctl({ hold: true, text: "later" });
    // 10 runs (held), 11..14 wait, 15 is the fifth waiter.
    for (const id of [10, 11, 12, 13, 14, 15]) h.send({ id, cmd: "transcribe" });
    expect(await h.answer(15)).toMatchObject({ error: "busy" });
    expect(h.answers.filter((a) => a.error === "busy")).toHaveLength(1);
    // Nothing else was answered: the first is held and the others wait behind it, not beside it.
    expect(h.answers.map((a) => a.id)).toEqual([1, 15]);

    // A cancel gets its answer at once, and the waiting request it names answers `cancelled` without ever running.
    h.send({ id: 20, cmd: "cancel", target: 12 });
    expect(await h.answer(20)).toMatchObject({ ok: true, found: true });
    expect(await h.answer(12)).toMatchObject({ error: "cancelled" });
    h.send({ id: 21, cmd: "cancel", target: 99 });
    expect(await h.answer(21)).toMatchObject({ ok: true, found: false });
    // The room it freed is a place in the queue again.
    h.send({ id: 16, cmd: "transcribe" });

    h.ctl({ text: "later" });
    for (const id of [10, 11, 13, 14, 16]) expect(await h.answer(id), `request ${id}`).toMatchObject({ ok: true, text: "later" });
    expect(h.answers.filter((a) => a.ok === true && a.text !== undefined).map((a) => a.id)).toEqual([10, 11, 13, 14, 16]);
  });

  test("an `internal` answer to a transcribe or a detect is followed by the process exiting; any other error code leaves it running", async () => {
    const h = helper!;
    h.send({ id: 1, cmd: "load" });
    await h.answer(1);

    h.ctl({ error: "model-mismatch" });
    h.send({ id: 2, cmd: "transcribe" });
    expect(await h.answer(2)).toMatchObject({ error: "model-mismatch" });
    h.ctl({ text: "still here" });
    h.send({ id: 3, cmd: "transcribe" });
    expect(await h.answer(3)).toMatchObject({ ok: true, text: "still here" });

    h.ctl({ error: "internal" });
    h.send({ id: 4, cmd: "transcribe" });
    expect(await h.answer(4)).toMatchObject({ error: "internal" });
    expect(await h.exited).toBe(1);
  });

  test("an `internal` answer to a detect ends the process too, and a request queued behind it is never answered", async () => {
    const h = helper!;
    h.send({ id: 1, cmd: "load" });
    await h.answer(1);
    h.ctl({ detectError: "internal", internalExitMs: 200 });
    h.send({ id: 2, cmd: "detect" });
    h.send({ id: 3, cmd: "transcribe" });
    expect(await h.answer(2)).toMatchObject({ error: "internal" });
    expect(await h.exited).toBe(1);
    expect(h.answers.some((a) => a.id === 3)).toBe(false);
  });
});

// ---- Words that land while a form submits (R-M2, R2-M1, R4-M1, R4-S1) -------------------------------------
//
// Real dialogs in the real webview: a transcript that arrives during or after a request must never be typed into text that was
// already sent, into a message box nobody can see, or into a page that is leaving. It ends in the box when the send failed (the
// text is still there) and behind Copy when the box is gone. The unit models are in `src/mainview/lib/dictation/submit-scope.test.tsx`;
// only a real browser shows the commit order and the exit animations.

test.describe("words that land while a form submits", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  /** Hold matching writes until `release()`; `seen` counts them. `fail` answers 500. */
  async function gate(page: Page, re: RegExp, fail = false) {
    let release!: () => void;
    const open = new Promise<void>((r) => {
      release = r;
    });
    const g = { seen: 0, release };
    await page.route(re, async (route) => {
      if (!["POST", "PUT", "PATCH"].includes(route.request().method())) return route.continue();
      g.seen += 1;
      await open;
      if (fail) {
        return route.fulfill({ status: 500, headers: { "access-control-allow-origin": "*" }, contentType: "application/json", body: JSON.stringify({ error: "planted" }) });
      }
      return route.continue();
    });
    return g;
  }

  const transcribeAnswered = (page: Page) => page.waitForResponse((r) => r.url().endsWith("/dictation/transcribe") && r.request().method() === "POST");

  /** Record, stop, then press the submit while the transcription is in flight. */
  async function dictateThenPress(page: Page, field: Locator, press: () => Promise<void>): Promise<void> {
    await startTap(field);
    await page.waitForTimeout(700);
    await stopTap(field);
    await press();
  }

  async function openPrompts(page: Page): Promise<Locator> {
    const dialog = await openSettingsGeneral(page);
    await dialog.getByRole("button", { name: /Saved prompts/i }).first().click();
    await dialog.getByRole("button", { name: "Add prompt" }).click();
    return dialog;
  }

  for (const fail of [false, true]) {
    test(`R2-M1: a form that closes after its save (saved prompts), the save ${fail ? "fails" : "succeeds"}`, async ({ page, request, backend }) => {
      setHelper(backend, { text: "late words", ms: 500 });
      await openApp(page, backend);
      const dialog = await openPrompts(page);
      const name = `p-${randomUUID()}`;
      await dialog.getByPlaceholder("Bug repro checklist").fill(name);
      const field = dialog.locator("textarea").last();
      await field.fill("typed content");
      const g = await gate(page, /\/saved-prompts$/, fail);
      const answered = transcribeAnswered(page);
      await dictateThenPress(page, field, () => dialog.getByRole("button", { name: "Save", exact: true }).click());
      await expect.poll(() => g.seen).toBe(1);
      await answered;
      await page.waitForTimeout(600);
      expect(await field.inputValue()).toBe("typed content"); // held while the request runs
      g.release();
      if (fail) {
        await expect(field).toHaveValue("typed content late words", { timeout: 5000 });
      } else {
        await expect(page.getByTestId("dictation-notice")).toContainText(/Copy/, { timeout: 5000 });
        await expect(dialog.getByPlaceholder("Bug repro checklist")).toHaveCount(0);
        const rows = (await (await request.get(`${backend.apiBase}/saved-prompts`, { headers: auth(backend) })).json()) as { name: string; content: string }[];
        expect(rows.filter((r) => r.name === name).map((r) => r.content)).toEqual(["typed content"]);
      }
      await expectMicReleased(page);
    });
  }

  /** A task with one changed line, opened in the diff dialog with that line selected and "typed message" in the compose box. */
  async function openDiffCompose(page: Page, request: APIRequestContext, backend: E2EBackend) {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-diff-dictation-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "e@example.com");
    git("config", "user.name", "e");
    git("config", "commit.gpgsign", "false");
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    git("add", ".");
    git("commit", "-qm", "base");
    writeFileSync(path.join(dir, "a.txt"), "one\nTWO\n");
    const title = `diff ${randomUUID()}`;
    const id = await createTaskIn(request, backend, title, dir);
    await openApp(page, backend);
    await taskCard(page, title).getByTestId("task-card-more").click();
    await page.getByTestId("task-context-menu").getByRole("menuitem", { name: "View changes" }).click();
    const dialog = page.getByRole("dialog");
    const row = dialog.locator("[data-diff-index]").filter({ hasText: "+TWO" });
    // The file opens by itself once the diff has loaded; open it only if it did not (a click on an open file would close it).
    await dialog.getByText("a.txt", { exact: true }).waitFor();
    if (!(await row.waitFor({ timeout: 3000 }).then(() => true, () => false))) await dialog.getByText("a.txt", { exact: true }).click();
    await row.click();
    const field = dialog.getByPlaceholder(/Add a message about the selected lines/);
    await field.fill("typed message");
    await expect(field).toHaveValue("typed message");
    return { dialog, row, field, id, dir };
  }

  async function createTaskIn(request: APIRequestContext, backend: E2EBackend, title: string, workdir: string): Promise<string> {
    const res = await request.post(`${backend.apiBase}/tasks`, { headers: auth(backend), data: { title, prompt: title, isolation: "none", workdir } });
    expect(res.ok(), await res.text()).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  }

  // R4-M1: Save and Send end by removing the compose box; a sink that outlived it took the words into a draft nobody could see.
  // Words held while the save runs end behind Copy; a transcription that is still running once the box is gone is cancelled with
  // the "closed" notice. Either way nothing is placed, and the next selection opens an empty box.
  for (const when of ["after the save finished", "while the save runs"] as const) {
    test(`R4-M1: the diff dialog's compose box, the words arrive ${when}: a notice, no hidden draft, nothing prefilled on the next selection`, async ({ page, request, backend }) => {
      setHelper(backend, { text: "late words", ms: when === "after the save finished" ? 2500 : 300 });
      const { dialog, row, field, id } = await openDiffCompose(page, request, backend);
      try {
        const g = await gate(page, /\/backlog$/);
        if (when === "after the save finished") g.release();
        await dictateThenPress(page, field, () => dialog.getByRole("button", { name: "Save for later" }).click());
        await expect.poll(() => g.seen).toBe(1);
        if (when === "after the save finished") {
          await expect(field).toHaveCount(0);
          await expect(notice(page, "closed")).toBeVisible({ timeout: 5000 });
        } else {
          await transcribeAnswered(page).catch(() => undefined);
          await page.waitForTimeout(500);
          g.release();
          await expect(field).toHaveCount(0); // the save removed the box
          await expect(notice(page, "closed before the text arrived").getByRole("button", { name: "Copy" })).toBeVisible({ timeout: 5000 });
        }
        // Selecting a line again opens an EMPTY box: the words are not waiting in a draft for it.
        await row.click();
        await expect(field).toHaveValue("");
        await expectMicReleased(page);
      } finally {
        await request.delete(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
      }
    });
  }

  test("R4-M1: the user clears the last selected line while the words are on their way: a notice, not a draft nobody sees", async ({ page, request, backend }) => {
    setHelper(backend, { text: "late words", ms: 1500 });
    const { row, field, id } = await openDiffCompose(page, request, backend);
    try {
      await startTap(field);
      await page.waitForTimeout(700);
      await stopTap(field);
      await row.click(); // deselect: the compose box goes
      await expect(field).toHaveCount(0);
      await expect(notice(page, "closed")).toBeVisible({ timeout: 5000 });
      await row.click();
      // The user's own draft outlives a deselect (it is cleared only by Send, Save and closing); the dictated words are not in it.
      await expect(field).toHaveValue("typed message");
      await expectMicReleased(page);
    } finally {
      await request.delete(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
    }
  });

  // R4-S1: a successful Save navigates away; the editor's page plays a 0.18 s exit fade with every field still mounted.
  test("R4-S1: the pipeline editor, the words arrive during a successful Save: the description is saved as typed and the words are offered behind Copy", async ({ page, request, backend }) => {
    setHelper(backend, { text: "late words", ms: 300 });
    const name = `pipe ${randomUUID()}`;
    const sid = randomUUID();
    const res = await request.post(`${backend.apiBase}/pipelines`, {
      headers: auth(backend),
      data: {
        name,
        description: "",
        graph: { steps: [{ id: sid, name: "A", instructions: "do it", agentProfileId: null, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any", position: { x: 0, y: 0 } }], edges: [], startStepId: sid },
        maxSteps: 5,
      },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    const pid = ((await res.json()) as { id: string }).id;
    try {
      await openApp(page, backend);
      await page.getByTestId("pipelines-button").click();
      await page.getByTestId("pipelines-row").filter({ hasText: name }).getByTestId("pipelines-edit").click();
      const field = page.getByTestId("pipeline-description");
      await field.fill("typed");
      await expect(field).toHaveValue("typed");
      const g = await gate(page, /\/pipelines\/[0-9a-f-]+$/);
      const answered = transcribeAnswered(page);
      await dictateThenPress(page, field, () => page.getByTestId("pipeline-save").click());
      await expect.poll(() => g.seen).toBe(1);
      await answered;
      await page.waitForTimeout(500);
      g.release();
      await expect(page.getByTestId("pipelines-back")).toBeVisible();
      await expect(page.getByTestId("dictation-notice")).toContainText(/Copy/, { timeout: 5000 });
      const saved = (await (await request.get(`${backend.apiBase}/pipelines`, { headers: auth(backend) })).json()) as { id: string; description: string }[];
      expect(saved.find((p) => p.id === pid)?.description).toBe("typed");
      await expectMicReleased(page);
    } finally {
      await request.delete(`${backend.apiBase}/pipelines/${pid}`, { headers: auth(backend) });
    }
  });

  test("R2-M1: a form that clears after its request (a GitHub comment, the box disabled while it posts): the words end in the emptied box", async ({ page, backend }) => {
    setHelper(backend, { text: "late words", ms: 500 });
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-gh-dictation-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "e@example.com");
    git("config", "user.name", "e");
    git("config", "commit.gpgsign", "false");
    git("remote", "add", "origin", "https://github.com/e2e-org/e2e-repo.git");
    writeFileSync(path.join(dir, "README.md"), "x\n");
    git("add", ".");
    git("commit", "-qm", "x");
    const R = "/repos/e2e-org/e2e-repo";
    const user = { login: "e2e-user", avatar_url: null, html_url: null };
    const issue = { number: 7, title: "An issue", state: "open", html_url: "https://github.com/e2e-org/e2e-repo/issues/7", user, assignees: [], milestone: null, body: "b", labels: [], comments: 0, created_at: "2026-08-10T09:00:00Z", updated_at: "2026-08-10T09:00:00Z", closed_at: null, locked: false, draft: false };
    const posted: unknown[] = [];
    const stub: GitHubStub = await startGitHubStub(backend.githubStubPort, [
      { method: "GET", path: `${R}/issues`, body: [issue] },
      { method: "GET", path: `${R}/issues/7`, body: issue },
      { method: "GET", path: `${R}/issues/7/comments`, body: [] },
      {
        method: "POST",
        path: `${R}/issues/7/comments`,
        body: (r: { body: unknown }) => {
          posted.push((r.body as { body: string }).body);
          return { status: 201, body: { id: 900 + posted.length, body: (r.body as { body: string }).body, html_url: "x", user, created_at: "2026-08-10T09:00:00Z", updated_at: "2026-08-10T09:00:00Z" } };
        },
      },
      { method: "GET", path: "/user", body: { login: "e2e-user", id: 1 } },
      { method: "GET", path: R, body: { permissions: { push: true, admin: true, maintain: true }, default_branch: "main" } },
      { method: "POST", path: "/graphql", body: { data: { repository: { issue: { isPinned: false } } } } },
      { method: "GET", path: /.*/, body: [] },
    ]);
    try {
      const reg = await fetch(`${backend.apiBase}/projects`, { method: "POST", headers: { ...auth(backend), "content-type": "application/json" }, body: JSON.stringify({ path: dir }) });
      expect(reg.ok).toBeTruthy();
      const project = (await reg.json()) as { path?: string };
      await openApp(page, backend);
      await page.getByRole("button", { name: "Git", exact: true }).click();
      const dialog = page.getByRole("dialog");
      const sel = dialog.getByRole("combobox", { name: "Repository" });
      await expect(sel).toBeVisible();
      await sel.selectOption({ value: project.path ?? dir });
      await dialog.getByRole("button", { name: "Issues", exact: true }).click();
      await dialog.getByRole("button", { name: "#7 An issue" }).click();
      const field = dialog.getByPlaceholder("Add a comment...");
      await expect(field).toBeVisible({ timeout: CONVERGE });
      await field.fill("first comment");
      await expect(field).toHaveValue("first comment");
      const g = await gate(page, /\/github\/.*comments?/);
      const answered = transcribeAnswered(page);
      await dictateThenPress(page, field, () => dialog.getByRole("button", { name: "Comment", exact: true }).click());
      await expect.poll(() => g.seen).toBe(1);
      await answered;
      await page.waitForTimeout(600);
      g.release();
      await expect.poll(() => posted.length, { timeout: 8000 }).toBe(1);
      await expect(field).toHaveValue("late words", { timeout: 5000 });
      expect(posted).toEqual(["first comment"]);
      await expectMicReleased(page);
    } finally {
      await stub.close();
    }
  });
});

// ---- Review 5: Escape belongs to the topmost layer (R5-M1), and a Cmd+D hold ends cleanly (R5-M2) -----------------

/** The layers Escape can be meant for: anything that carries the popover marker except the recording pill itself. */
const OTHER_POPOVERS = "[data-popover-open]:not([data-dictation-pill])";

/** Escape was yielded: the recording is still running, nothing went to the helper, and the pill is still the pill (marker back on). */
async function expectStillRecording(page: Page, field: Locator, backend: E2EBackend): Promise<void> {
  await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");
  await expect(pillOf(field)).toHaveAttribute("data-popover-open", "");
  expect(await liveTracks(page)).toBe(1);
  expect(transcribeRequests(backend)).toHaveLength(0);
}

test.describe("R5-M1 an Escape meant for a layer above the dictated field does not throw the recording away", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("Settings opened over a recording: Escape closes Settings and the recording goes on; the next Escape cancels it", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.fill("untouched");
    await field.focus();
    await startTap(field);

    const dialog = await openSettingsGeneral(page);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expectStillRecording(page, field, backend);
    expect(transcribeRequests(backend)).toHaveLength(0);

    // The pill kept its marker, so the next Escape is dictation's again: it cancels (positive control).
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
    await expect(field).toHaveValue("untouched");
    expect(transcribeRequests(backend)).toHaveLength(0);
  });

  test("the run panel opened over New Task: Escape closes the panel and the recording goes on", async ({ page, request, backend }) => {
    const title = `dictation-escape-panel-${randomUUID().slice(0, 8)}`;
    const taskId = await createTask(request, backend, title);
    setHelper(backend, { text: "spoken under the panel" });
    await installSseInjector(page, "/app/events");
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);

    // The form covers the cards, so a clicked notification is what opens a task over it.
    await injectSseFrame(page, "/app/events", { type: "open_task", taskId, ts: Date.now() });
    await expect(runPanel(page)).toHaveClass(/translate-x-0/);
    await expect(runPanel(page).getByTestId("send-textarea")).toBeVisible({ timeout: CONVERGE });
    await page.keyboard.press("Escape");
    await expect(runPanel(page)).toHaveClass(/translate-x-full/);
    await expectStillRecording(page, field, backend);

    // The panel is gone; the pill's marker is back, so the next Escape cancels the recording.
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });

  test("an open picker in the same form: Escape closes the picker and the recording goes on", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    const panel = await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);

    await expandLaunch(panel);
    const trigger = harnessPicker(panel);
    await expect(trigger).toBeVisible({ timeout: CONVERGE });
    await trigger.click();
    const popover = page.getByTestId("launch-harness-picker-popover");
    await expect(popover).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(popover).toHaveCount(0);
    await expectStillRecording(page, field, backend);

    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });

  test("the `/` popover in the same box (a task's send box): Escape closes the popover and the recording goes on", async ({ page, request, backend }) => {
    const title = `dictation-escape-slash-${randomUUID().slice(0, 8)}`;
    await createTask(request, backend, title);
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openTask(page, title);
    const field = sendField(page);
    await field.focus();
    await startTap(field);

    // `/init` is a built-in command of the default harness, so the menu opens whatever the machine has installed.
    await page.keyboard.type("/ini");
    const slash = runPanel(page).getByTestId("slash-autocomplete");
    await expect(slash).toBeVisible({ timeout: CONVERGE });
    // The popover (and whatever else of the composer carries the marker) is a layer above the field.
    expect(await page.locator(OTHER_POPOVERS).count()).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(slash).toHaveCount(0);
    await expect(page.locator(OTHER_POPOVERS)).toHaveCount(0);
    // The panel is still open (Escape closed only the popover) and the recording goes on.
    await expect(runPanel(page)).toHaveClass(/translate-x-0/);
    await expectStillRecording(page, field, backend);

    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expect(runPanel(page)).toHaveClass(/translate-x-0/);
    await expectMicReleased(page);
  });

  test("focus in a terminal (an xterm stand-in): the terminal gets Escape, the recording goes on", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);

    // A terminal tab is an xterm; this is the DOM it gives the page: a `.xterm` root around a hidden helper textarea that holds focus.
    await page.evaluate(() => {
      const root = document.createElement("div");
      root.className = "xterm";
      root.setAttribute("data-testid", "xterm-stand-in");
      const input = document.createElement("textarea");
      input.className = "xterm-helper-textarea";
      input.setAttribute("data-testid", "xterm-stand-in-input");
      (window as unknown as { __xtermEscapes: boolean[] }).__xtermEscapes = [];
      input.addEventListener("keydown", (e) => {
        if (e.key === "Escape") (window as unknown as { __xtermEscapes: boolean[] }).__xtermEscapes.push(e.defaultPrevented);
      });
      root.appendChild(input);
      document.body.appendChild(root);
      input.focus();
    });
    await expect(page.getByTestId("xterm-stand-in-input")).toBeFocused();
    await page.keyboard.press("Escape");
    // The terminal's own input saw it, untouched by dictation (not default-prevented).
    await expect.poll(() => page.evaluate(() => (window as unknown as { __xtermEscapes: boolean[] }).__xtermEscapes)).toEqual([false]);
    await expectStillRecording(page, field, backend);

    // Focus back in the field: the same key cancels again.
    await page.evaluate(() => document.querySelector('[data-testid="xterm-stand-in"]')?.remove());
    await field.focus();
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });

  test("nothing above, and a dialog that holds the field, still cancel (the unchanged rows)", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);

    const dialog = await openSettingsGeneral(page);
    await dialog.getByRole("button", { name: "Saved Prompts", exact: true }).click();
    await dialog.getByRole("button", { name: "Add prompt" }).click();
    const content = dialog.locator("textarea[data-dictation-kind]");
    await content.focus();
    await startTap(content);
    await page.keyboard.press("Escape");
    await expect(pillOf(content)).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expectMicReleased(page);
  });
});

test.describe("R6-M1 an Escape meant for a search box or a full page does not throw the recording away", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  /** Makes a pipeline with one step through the API, BEFORE the app opens (the app reads the list at boot). Returns its name and id; the caller deletes it. */
  async function makePipeline(request: APIRequestContext, backend: E2EBackend): Promise<{ name: string; pid: string }> {
    const name = `pipe ${randomUUID()}`;
    const sid = randomUUID();
    const res = await request.post(`${backend.apiBase}/pipelines`, {
      headers: auth(backend),
      data: {
        name,
        description: "",
        graph: { steps: [{ id: sid, name: "A", instructions: "do it", agentProfileId: null, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any", position: { x: 0, y: 0 } }], edges: [], startStepId: sid },
        maxSteps: 5,
      },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    return { name, pid: ((await res.json()) as { id: string }).id };
  }

  async function openEditor(page: Page, name: string): Promise<void> {
    await page.getByTestId("pipelines-button").click();
    await page.getByTestId("pipelines-row").filter({ hasText: name }).getByTestId("pipelines-edit").click();
    await expect(page.getByTestId("pipeline-editor")).toBeVisible();
  }

  test("row a: the message search is open and the send box records: Escape closes the search, the recording goes on", async ({ page, request, backend }) => {
    const title = `dictation-escape-search-${randomUUID().slice(0, 8)}`;
    await createTask(request, backend, title);
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openTask(page, title);
    const field = sendField(page);
    await field.focus();
    await startTap(field);

    await runPanel(page).getByRole("button", { name: "Search messages" }).click();
    const bar = runPanel(page).locator("[data-search-open]");
    await expect(bar).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(bar).toHaveCount(0);
    await expectStillRecording(page, field, backend);

    // Nothing above the field now: the next Escape cancels the recording (positive control), and the panel stays open.
    await field.focus();
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expect(runPanel(page)).toHaveClass(/translate-x-0/);
    await expectMicReleased(page);
  });

  test("a recording in the message search box itself still cancels, and leaves the search open", async ({ page, request, backend }) => {
    const title = `dictation-escape-searchbox-${randomUUID().slice(0, 8)}`;
    await createTask(request, backend, title);
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openTask(page, title);
    await runPanel(page).getByRole("button", { name: "Search messages" }).click();
    const input = runPanel(page).getByRole("textbox", { name: "Search messages" });
    await expect(input).toBeVisible();
    await input.focus();
    await startTap(input);
    await page.keyboard.press("Escape");
    await expect(pillOf(input)).toHaveCount(0);
    await expect(runPanel(page).locator("[data-search-open]")).toBeVisible();
    await expectMicReleased(page);
  });

  test("row b: Cmd+F while New task records: the search takes the form's place, and the words are in the form when it opens again", async ({ page, request, backend }) => {
    // Only a project has the Tasks panel, where the search takes the form's place: on a board both are there.
    const res = await request.post(`${backend.apiBase}/crews`, { headers: auth(backend), data: { leadOff: false, name: `crew ${randomUUID()}` } });
    expect(res.ok(), await res.text()).toBeTruthy();
    const crewId = ((await res.json()) as { id: string }).id;
    try {
      setHelper(backend, { text: "said before the search" });
      await openApp(page, backend);
      await openNewTask(page);
      const field = promptField(page);
      await field.focus();
      await startTap(field);

      await page.keyboard.press(`${await chordModifier(page)}+f`);
      const search = page.getByLabel("Search tasks");
      await expect(search).toBeFocused();
      await expect(newTaskPanel(page)).toHaveCount(0);
      await expectMicReleased(page);
      await page.keyboard.press("Escape");
      await expect(search).not.toBeFocused();

      await openNewTask(page);
      await expect(field).toHaveValue("said before the search", { timeout: CONVERGE });
    } finally {
      await request.delete(`${backend.apiBase}/crews/${crewId}`, { headers: auth(backend) });
    }
  });

  test("row c: the task search box has focus while the project's Instructions record: Escape leaves the box, the recording goes on", async ({ page, request, backend }) => {
    setHelper(backend, { text: "should never appear" });
    const res = await request.post(`${backend.apiBase}/crews`, { headers: auth(backend), data: { leadOff: false, name: `crew ${randomUUID()}` } });
    expect(res.ok(), await res.text()).toBeTruthy();
    const crewId = ((await res.json()) as { id: string }).id;
    try {
      await openApp(page, backend);
      await page.getByRole("tab", { name: "Setup" }).click();
      const field = page.getByTestId("project-instructions");
      await field.focus();
      await startTap(field);

      await showTaskFilters(page);
      const search = page.getByLabel("Search tasks");
      await search.focus();
      await expect(search).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(search).not.toBeFocused();
      await expectStillRecording(page, field, backend);

      // Focus is on the page now and nothing else owns the key: the next Escape cancels the recording (positive control).
      await page.keyboard.press("Escape");
      await expect(pillOf(field)).toHaveCount(0);
      await expectMicReleased(page);
    } finally {
      await request.delete(`${backend.apiBase}/crews/${crewId}`, { headers: auth(backend) });
    }
  });

  test("row d: the Pipelines page opens while New task records: the words are in the form after Escape goes back", async ({ page, backend }) => {
    setHelper(backend, { text: "said before the page" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);

    await page.getByTestId("pipelines-button").click();
    await expect(page.getByTestId("pipelines-back")).toBeVisible();
    await expect(newTaskPanel(page)).toHaveCount(0);
    await expectMicReleased(page);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("pipelines-back")).toHaveCount(0);
    await expect(field).toHaveValue("said before the page", { timeout: CONVERGE });
  });

  test("a recording inside the editor keeps its Escape while a step is selected, and the step stays selected", async ({ page, request, backend }) => {
    setHelper(backend, { text: "should never appear" });
    const { name, pid } = await makePipeline(request, backend);
    await openApp(page, backend);
    await openEditor(page, name);
    try {
      const editor = page.getByTestId("pipeline-editor");
      await editor.locator('[data-testid="pipeline-step-node"]').first().click();
      const panel = editor.getByTestId("pipeline-step-panel");
      await expect(panel).toHaveCount(1);
      const field = page.getByTestId("pipeline-description");
      await field.focus();
      await startTap(field);
      await page.keyboard.press("Escape");
      await expect(pillOf(field)).toHaveCount(0);
      await expect(panel).toHaveCount(1);
      await expectMicReleased(page);
    } finally {
      await request.delete(`${backend.apiBase}/pipelines/${pid}`, { headers: auth(backend) });
    }
  });

  test("a box with no Escape of its own (the Title box) beside the prompt: Escape cancels the recording", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.focus();
    await startTap(field);
    await titleField(page).focus();
    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expectMicReleased(page);
  });
});

// ---- Review 7: an Escape owner counts only in the field's own layer (R7-M1) --------------------------------------

test.describe("R7-M1 an Escape owner underneath the field's dialog or panel does not take the recording's Escape", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  async function makePipelineWithStep(request: APIRequestContext, backend: E2EBackend): Promise<{ name: string; pid: string }> {
    const name = `pipe ${randomUUID()}`;
    const sid = randomUUID();
    const res = await request.post(`${backend.apiBase}/pipelines`, {
      headers: auth(backend),
      data: {
        name,
        description: "",
        graph: { steps: [{ id: sid, name: "A", instructions: "do it", agentProfileId: null, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any", position: { x: 0, y: 0 } }], edges: [], startStepId: sid },
        maxSteps: 5,
      },
    });
    expect(res.ok(), await res.text()).toBeTruthy();
    return { name, pid: ((await res.json()) as { id: string }).id };
  }

  test("row 1: the diff dialog's comment box records while the message search is open under it: Escape cancels the recording, the dialog and the typed comment stay", async ({ page, request, backend }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-diff-escape-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "e@example.com");
    git("config", "user.name", "e");
    git("config", "commit.gpgsign", "false");
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    git("add", ".");
    git("commit", "-qm", "base");
    writeFileSync(path.join(dir, "a.txt"), "one\nTWO\n");
    const title = `escape-diff-${randomUUID().slice(0, 8)}`;
    const res = await request.post(`${backend.apiBase}/tasks`, { headers: auth(backend), data: { title, prompt: title, isolation: "none", workdir: dir } });
    expect(res.ok(), await res.text()).toBeTruthy();
    const id = ((await res.json()) as { id: string }).id;
    createdTasks.push(id);
    setHelper(backend, { text: "should never appear" });
    try {
      await openApp(page, backend);
      await openTask(page, title);
      await runPanel(page).getByRole("button", { name: "Search messages" }).click();
      await expect(runPanel(page).locator("[data-search-open]")).toBeVisible();
      await runPanel(page).getByRole("button", { name: "View diff" }).click();
      const dialog = page.getByRole("dialog");
      const row = dialog.locator("[data-diff-index]").filter({ hasText: "+TWO" });
      await dialog.getByText("a.txt", { exact: true }).waitFor();
      if (!(await row.waitFor({ timeout: 3000 }).then(() => true, () => false))) await dialog.getByText("a.txt", { exact: true }).click();
      await row.click();
      const field = dialog.getByPlaceholder(/Add a message about the selected lines/);
      await field.fill("typed message");
      await field.focus();
      await startTap(field);
      await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");

      await page.keyboard.press("Escape");
      await expect(pillOf(field)).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(field).toHaveValue("typed message");
      await expectMicReleased(page);
      expect(transcribeRequests(backend)).toHaveLength(0);

      // Nothing recording: the next Escape is the dialog's again (positive control).
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    } finally {
      await request.delete(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
    }
  });

  test("row 2: a Settings field records while the pipeline editor has a step selected under it: Escape cancels the recording and Settings stays open", async ({ page, request, backend }) => {
    setHelper(backend, { text: "should never appear" });
    const { name, pid } = await makePipelineWithStep(request, backend);
    await openApp(page, backend);
    try {
      await page.getByTestId("pipelines-button").click();
      await page.getByTestId("pipelines-row").filter({ hasText: name }).getByTestId("pipelines-edit").click();
      const editor = page.getByTestId("pipeline-editor");
      await expect(editor).toBeVisible();
      await editor.locator('[data-testid="pipeline-step-node"]').first().click();
      await expect(editor.getByTestId("pipeline-step-panel")).toHaveCount(1);
      await expect(page.locator("[data-escape-region]")).toHaveCount(1);

      const dialog = await openSettingsGeneral(page);
      await dialog.getByRole("button", { name: "Saved Prompts", exact: true }).click();
      await dialog.getByRole("button", { name: "Add prompt" }).click();
      const content = dialog.locator("textarea[data-dictation-kind]");
      await content.fill("typed prompt");
      await content.focus();
      await startTap(content);
      await expect(pillOf(content)).toHaveAttribute("data-phase", "recording");

      await page.keyboard.press("Escape");
      await expect(pillOf(content)).toHaveCount(0);
      await expect(dialog).toBeVisible();
      await expect(page.getByText("Discard unsaved changes?")).toHaveCount(0);
      await expect(content).toHaveValue("typed prompt");
      await expectMicReleased(page);
    } finally {
      await request.delete(`${backend.apiBase}/pipelines/${pid}`, { headers: auth(backend) });
    }
  });

  test("row 3: a step's send box in the run panel (mic clicked directly) over the pipeline run view: Escape cancels the recording, the panel stays and keeps its draft", async ({ page, backend }) => {
    setHelper(backend, { text: "should never appear" });
    const profileId = await createProfileRest(backend, `escape-${randomUUID().slice(0, 6)}`);
    const A = makeStep({ id: randomUUID(), name: "A", agentProfileId: profileId, instructions: `Do A. ${FAKE_CLAUDE_HANDOFF_PROMPT_MARKER}:done` });
    const pipelineId = await createPipelineRest(backend, `escape-pipeline-${randomUUID().slice(0, 6)}`, [A], []);
    const task = await createPipelineTaskRest(backend, `Escape run ${randomUUID().slice(0, 6)}`, pipelineId, "the goal");
    createdTasks.push(task.id);
    await openApp(page, backend);
    await startTaskRest(backend, task.id);
    await page.locator(`[data-task-id="${task.id}"]`).first().click();
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    // The run view is up and carries its Escape marker (R7-N1): the page's own Escape goes back to the board.
    await expect(page.locator('[data-testid="pipeline-run-view"]').locator("xpath=ancestor::*[@data-escape-page]")).toHaveCount(1);

    const node = page.locator(`[data-testid="pipeline-step-node"][data-step-id="${A.id}"]`);
    await expect(async () => {
      await node.click();
      await expect(runPanel(page).getByTestId("send-textarea")).toBeVisible({ timeout: 1500 });
    }).toPass({ timeout: CONVERGE });
    await expect(runPanel(page)).toHaveClass(/translate-x-0/);
    const field = sendField(page);
    await field.fill("a draft");
    // The mic is clicked directly and the box then gives up the focus (the user clicked into the panel's transcript).
    await micOf(field).click();
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording");
    await field.evaluate((el) => (el as HTMLElement).blur());
    await expect(field).not.toBeFocused();

    await page.keyboard.press("Escape");
    await expect(pillOf(field)).toHaveCount(0);
    await expect(runPanel(page)).toHaveClass(/translate-x-0/);
    await expect(page.getByTestId("pipeline-run-view")).toBeVisible();
    await expect(field).toHaveValue("a draft");
    await expectMicReleased(page);
    expect(transcribeRequests(backend)).toHaveLength(0);
  });
});

// ---- Review 7: the Enter that confirms an input-method word is not a send (R7-S4) --------------------------------

test.describe("R7-S4 the Enter that confirms an input-method word does not send the words it releases", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  /** Requests that send, save or start something from the send box. */
  const sendingPosts = (reqs: string[]): string[] => reqs.filter((u) => /\/(backlog|start|input)$/.test(new URL(u).pathname));

  test("the send box: a transcript held at a composition lands at its end; the Enter of WebKit's confirm (keyCode 229) sends nothing, a real Enter does", async ({ page, request, backend }) => {
    const title = `ime-enter-${randomUUID().slice(0, 8)}`;
    await createTask(request, backend, title);
    setHelper(backend, { text: "spoken words", ms: 900 });
    await openApp(page, backend);
    await openTask(page, title);
    const field = sendField(page);
    await field.fill("typed");
    await field.focus();
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST") posts.push(r.url());
    });

    await startTap(field);
    await stopTap(field);
    // The user is in the middle of a word with an input method while "Transcribing" shows.
    await field.evaluate((el) => el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "に" })));
    await page.waitForResponse((r) => r.url().endsWith("/dictation/transcribe") && r.request().method() === "POST");
    await page.waitForTimeout(500);
    await expect(field).toHaveValue("typed"); // held: the half-typed word is not frozen

    // The input method confirms its word: the composition ends, the held words go in, and WebKit then delivers that Enter with
    // isComposing false and keyCode 229.
    await field.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "に" }));
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true, isComposing: false }));
    });
    await expect(field).toHaveValue(/typed.*spoken words/, { timeout: CONVERGE });
    await page.waitForTimeout(600); // a positive control's worth: a send would have gone out by now
    expect(sendingPosts(posts)).toEqual([]);
    await expect(field).toHaveValue(/spoken words/);

    // The same field's own Enter still acts (positive control for the check above).
    await field.focus();
    await page.keyboard.press("Enter");
    await expect.poll(() => sendingPosts(posts).length, { timeout: CONVERGE }).toBeGreaterThan(0);
    await expectMicReleased(page);
  });

  // R8-N1: the three other boxes whose Enter acts. Each case sends the method's Enter in both shapes, then a real Enter in the same
  // state: the real one acts, so the method's had something to set off.

  /** The two shapes of an input method's Enter: WebKit's (the composition is over, keyCode 229) and Chromium's (isComposing). */
  const IME_ENTERS = [
    { name: "WebKit", init: { key: "Enter", keyCode: 229, isComposing: false } },
    { name: "Chromium", init: { key: "Enter", keyCode: 13, isComposing: true } },
  ] as const;

  /** Delivers the key to the field and says whether a handler took it (`preventDefault`, which every acting handler calls first). */
  const imeEnterTaken = (field: Locator, init: (typeof IME_ENTERS)[number]["init"]): Promise<boolean> =>
    field.evaluate((el, i) => !el.dispatchEvent(new KeyboardEvent("keydown", { ...i, bubbles: true, cancelable: true })), init);

  /** A task on its own git folder: one committed file with an uncommitted change (a diff to comment on, a file to mention) and one
   *  project slash command whose name nothing installed on the machine matches. */
  async function createRepoTask(request: APIRequestContext, backend: E2EBackend, title: string): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-ime-enter-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "e@example.com");
    git("config", "user.name", "e");
    git("config", "commit.gpgsign", "false");
    mkdirSync(path.join(dir, ".claude", "commands"), { recursive: true });
    writeFileSync(path.join(dir, ".claude", "commands", "zzqime.md"), "A command of this test.\n");
    writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
    git("add", ".");
    git("commit", "-qm", "base");
    writeFileSync(path.join(dir, "a.txt"), "one\nTWO\n");
    const res = await request.post(`${backend.apiBase}/tasks`, { headers: auth(backend), data: { title, prompt: title, isolation: "none", workdir: dir } });
    expect(res.ok(), await res.text()).toBeTruthy();
    createdTasks.push(((await res.json()) as { id: string }).id);
  }

  test("R8-N1: the diff dialog's compose box: the method's Enter neither sends nor saves the message, a real Enter does", async ({ page, request, backend }) => {
    const title = `ime-diff-${randomUUID().slice(0, 8)}`;
    await createRepoTask(request, backend, title);
    await openApp(page, backend);
    await taskCard(page, title).getByTestId("task-card-more").click();
    await page.getByTestId("task-context-menu").getByRole("menuitem", { name: "View changes" }).click();
    const dialog = page.getByRole("dialog");
    const row = dialog.locator("[data-diff-index]").filter({ hasText: "+TWO" });
    // The file opens by itself once the diff has loaded; open it only if it did not (a click on an open file would close it).
    await dialog.getByText("a.txt", { exact: true }).waitFor();
    if (!(await row.waitFor({ timeout: 3000 }).then(() => true, () => false))) await dialog.getByText("a.txt", { exact: true }).click();
    await row.click();
    const field = dialog.getByPlaceholder(/Add a message about the selected lines/);
    await field.fill("typed message");
    const posts: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST") posts.push(r.url());
    });

    for (const { name, init } of IME_ENTERS) {
      expect(await imeEnterTaken(field, init), name).toBe(false);
      await expect(field, name).toHaveValue("typed message");
      await expect(field, name).toBeEnabled(); // a send or a save disables the box at once
    }
    expect(sendingPosts(posts)).toEqual([]);

    await field.press("Enter");
    await expect.poll(() => sendingPosts(posts).length, { timeout: CONVERGE }).toBe(1);
    await expect(field).toHaveCount(0); // and only now is the message gone from the box
  });

  for (const menu of [
    { what: "the `/` menu", typed: "/zzqi", testId: "slash-autocomplete", row: "/zzqime", picked: /^\/zzqime\s*$/ },
    { what: "the `@` menu", typed: "@a.t", testId: "at-file-autocomplete", row: "a.txt", picked: /^@a\.txt\s*$/ },
  ]) {
    test(`R8-N1: ${menu.what} over the send box: the method's Enter picks no row and sends nothing, a real Enter picks the row`, async ({ page, request, backend }) => {
      const title = `ime-menu-${randomUUID().slice(0, 8)}`;
      await createRepoTask(request, backend, title);
      await openApp(page, backend);
      await openTask(page, title);
      const field = sendField(page);
      await field.focus();
      await page.keyboard.type(menu.typed);
      const popover = runPanel(page).getByTestId(menu.testId);
      await expect(popover.getByTestId(`${menu.testId}-row`).filter({ hasText: menu.row }).first()).toBeVisible({ timeout: CONVERGE });
      const posts: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST") posts.push(r.url());
      });

      for (const { name, init } of IME_ENTERS) {
        expect(await imeEnterTaken(field, init), name).toBe(false);
        await expect(field, name).toHaveValue(menu.typed);
        await expect(popover, name).toBeVisible();
      }

      // The same menu, the same row: a real Enter picks it, and it is the menu's, so it does not send either.
      await field.press("Enter");
      await expect(field).toHaveValue(menu.picked);
      await expect(popover).toHaveCount(0);
      expect(sendingPosts(posts)).toEqual([]);
    });
  }
});

test.describe("R5-M2 lifting Cmd before D at the end of a Cmd+D hold types nothing into the field", () => {
  test.beforeEach(({ backend }) => {
    plantModel(backend, "turbo");
  });

  test("with a word selected: the repeat of D after Cmd is up is swallowed, and the words replace the selection", async ({ page, backend }) => {
    setHelper(backend, { text: "hello" });
    await openApp(page, backend);
    await openNewTask(page);
    const field = promptField(page);
    await field.fill("keep SELECTED");
    await field.focus();
    await field.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(5, 13));
    const mod = await chordModifier(page);

    await page.keyboard.down(mod);
    await page.keyboard.down("d");
    await expect(pillOf(field)).toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.waitForTimeout(600); // a hold, not a tap
    await page.keyboard.up(mod); // Cmd first: the hold ends, D is still down
    await expect(pillOf(field)).not.toHaveAttribute("data-phase", "recording", { timeout: CONVERGE });
    await page.keyboard.down("d"); // D auto-repeats with no modifier: a plain "d" the browser would type over the selection
    await page.keyboard.up("d");

    await expect(field).toHaveValue("keep hello", { timeout: CONVERGE });
    await expectMicReleased(page);
  });
});
