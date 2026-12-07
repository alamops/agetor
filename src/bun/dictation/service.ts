/**
 * The server side of voice dictation (docs/plans/agetor-whisper.md §3.11 "Routes", §4.6): one helper client and one model manager per
 * core, and the rules the routes in `server.ts` apply on top of them. `server.ts` owns the HTTP shapes; this module owns the state.
 *
 * - One `DictationHelper` and one model manager, built without side effects: nothing is spawned, downloaded or read from disk until a
 *   route asks. `startDownload` is the ONLY caller of `models.start` (plan §7.1: nothing downloads without a press on Download).
 * - Audio is only ever the request's `Uint8Array`: it goes from memory to the helper's stdin and is never written, logged or kept.
 *   Nothing here logs. An error that leaves this module carries one `DictationErrorCode`; the text a caller sees is fixed per code
 *   (`dictationFailure`), never a message, a transcript, a word, an id or a path.
 * - `transcribe` claims its one slot before its first `await`, and the whole request (settings, warm, transcribe) runs under that claim.
 *   A frame that does not decode, has an odd byte count or holds more than 600 s of audio is refused before the slot is taken and
 *   before the helper is started; so is a request whose signal is already aborted. A transcribe that finds the slot held by a request
 *   that is already cancelled waits (up to 5 s) for it to unwind instead of answering busy; a live one still answers busy.
 *   `detect` never takes the slot; one detect runs at a time and a second answers `null` at once.
 * - The helper's `unload` and `close` fail whatever is pending with `cancelled`, so a model switch or a removal never unloads while a
 *   transcribe, detect, warm or verify is in flight. The unload is deferred to the moment the last of them ends (`dropStaleModel`):
 *   the helper then drops whatever model it holds that is no longer the chosen, ready one.
 * - `close()` is for quitting: download jobs stop first (their `.partial` stays), then the helper's stdin closes.
 */
import {
  DICTATION_LANGUAGES,
  DICTATION_LIMITS,
  DICTATION_PREF_ENABLED,
  DICTATION_PREF_LANGUAGE,
  DICTATION_PREF_MODEL,
  DICTATION_PREF_WORDS,
  DICTATION_SMALL_UNSUPPORTED_LANGUAGES,
  decodeDictationBody,
  dictationModel,
  dictationSettingsFromPreferences,
  dictationSettingsToPreferences,
  expectedWords,
  isDictationModelId,
  normalizeDictationSettings,
  type DictationErrorCode,
  type DictationModelId,
  type DictationSettings,
  type DictationStatus,
} from "../../shared/dictation.ts";
import { DictationError, DictationHelper, type DictationHelperModel } from "./helper.ts";
import { createDictationModels, DictationModelError, type DictationModelEvent, type DictationModels } from "./models.ts";

/** The most bytes a transcribe or detect request body may hold (plan §3.11: over 20 MB is a 413). */
export const DICTATION_MAX_BODY_BYTES = 20 * 1024 * 1024;

/** 16 kHz, 16-bit, mono: the most audio bytes a recording may hold (600 s). */
const MAX_PCM_BYTES = DICTATION_LIMITS.maxSeconds * DICTATION_LIMITS.sampleRate * 2;

const SMALL_MODEL: DictationModelId = "small";

export interface DictationPreferenceStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export interface DictationServiceDeps {
  dataDir: string;
  /** Model progress goes out as an `AppEvent` on the existing stream (no new channel). */
  emit: (event: DictationModelEvent) => void;
  prefs: DictationPreferenceStore;
  /** Tests inject a helper with its own binary; production passes nothing (the env seam is read inside `helper.ts`). */
  helper?: DictationHelper;
}

export interface DictationService {
  status(): Promise<DictationStatus>;
  /** Validates (a bad field is a `bad-request`), stores every field and answers the fresh status. */
  putSettings(raw: unknown): Promise<DictationStatus>;
  startDownload(id: unknown): Promise<void>;
  cancelDownload(id: unknown): Promise<void>;
  removeModel(id: unknown): Promise<void>;
  /** Start the helper, load the chosen model and reset the idle timer. */
  warm(): Promise<void>;
  /** The language of the first seconds of a recording. Never throws: any failure is `{ language: null }`. */
  detect(body: Uint8Array): Promise<{ language: string | null }>;
  /** `signal` aborting (the client went away) cancels the request like `cancel(requestId)`. */
  transcribe(body: Uint8Array, signal?: AbortSignal): Promise<{ text: string; language: string | null; noSpeech: boolean }>;
  /** Cancel a transcribe by the id its frame carried. An id nobody is running is a no-op. */
  cancel(requestId: string): void;
  /** For quitting: stop downloads (keeping every `.partial`), then close the helper. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------- error mapping

/** The text a caller sees, per code. Fixed: nothing from a request, the helper or the disk ever goes into it. */
const FAILURE_TEXT: Record<DictationErrorCode, string> = {
  busy: "dictation is busy with another recording",
  "helper-missing": "dictation is not included in this build",
  "helper-crashed": "the dictation helper stopped unexpectedly",
  "model-missing": "the speech model is not downloaded",
  "model-mismatch": "the speech model failed its integrity check",
  timeout: "dictation took too long",
  cancelled: "the dictation request was cancelled",
  "too-long": "the recording is too large",
  "bad-request": "the dictation request is not valid",
  "no-space": "there is not enough disk space for the speech model",
  network: "the speech model could not be downloaded",
  internal: "dictation failed",
};

const FAILURE_STATUS: Record<DictationErrorCode, number> = {
  busy: 409,
  "helper-missing": 503,
  "helper-crashed": 502,
  "model-missing": 409,
  "model-mismatch": 409,
  timeout: 504,
  cancelled: 409,
  "too-long": 413,
  "bad-request": 400,
  "no-space": 507,
  network: 502,
  internal: 500,
};

/** The code of a failure of this subsystem; anything else (a bug, an fs error) is `internal`. */
export function dictationErrorCode(e: unknown): DictationErrorCode {
  if (e instanceof DictationError || e instanceof DictationModelError) return e.code;
  return "internal";
}

/** An error to its HTTP status and `{ error, code }` body. */
export function dictationFailure(e: unknown): { status: number; body: { error: string; code: DictationErrorCode } } {
  const code = dictationErrorCode(e);
  return { status: FAILURE_STATUS[code], body: { error: FAILURE_TEXT[code], code } };
}

// ---------------------------------------------------------------------------------------------------------------- the service

/** How long a transcribe that arrives while the previous one is already cancelled waits for it to unwind before answering busy. */
const CANCEL_SETTLE_MS = 5000;

function isKnownLanguage(code: string): boolean {
  return code !== "auto" && DICTATION_LANGUAGES.some((l) => l.code === code);
}

/** The language the helper is asked for: a fixed setting wins, then the caller's hint, then `auto`. A language the light model doesn't have is `auto`. */
function effectiveLanguage(settings: DictationSettings, hint: string | null): string {
  const wanted = settings.language !== "auto" ? settings.language : hint && isKnownLanguage(hint) ? hint : "auto";
  if (settings.model === SMALL_MODEL && DICTATION_SMALL_UNSUPPORTED_LANGUAGES.includes(wanted)) return "auto";
  return wanted;
}

/** A settings body to the values it names. A field that is present and wrong is refused, never silently reset. */
function parseSettingsPatch(raw: unknown): Partial<DictationSettings> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new DictationError("bad-request");
  const obj = raw as Record<string, unknown>;
  const patch: Partial<DictationSettings> = {};
  if ("enabled" in obj) {
    if (typeof obj.enabled !== "boolean") throw new DictationError("bad-request");
    patch.enabled = obj.enabled;
  }
  if ("model" in obj) {
    if (!isDictationModelId(obj.model)) throw new DictationError("bad-request");
    patch.model = obj.model;
  }
  if ("language" in obj) {
    if (typeof obj.language !== "string" || !DICTATION_LANGUAGES.some((l) => l.code === obj.language)) throw new DictationError("bad-request");
    patch.language = obj.language;
  }
  if ("words" in obj) {
    if (!Array.isArray(obj.words) || !obj.words.every((w) => typeof w === "string")) throw new DictationError("bad-request");
    patch.words = obj.words as string[];
  }
  return patch;
}

export function createDictationService(deps: DictationServiceDeps): DictationService {
  const helper = deps.helper ?? new DictationHelper();
  const models: DictationModels = createDictationModels({
    dataDir: deps.dataDir,
    emit: deps.emit,
    // The helper hashes the file off the main thread. In flight, so a model switch never unloads under it.
    verify: (p, m) => withInflight(() => helper.verify({ path: p, bytes: m.bytes, sha256: m.sha256 })),
  });

  let closed = false;
  /** Calls the helper must not be unloaded under: transcribe, detect, warm and verify. */
  let inflight = 0;
  /** A model switch or removal arrived while something was in flight: drop the stale model when the last call ends. */
  let pendingDrop = false;
  /** The one transcribe in flight. `settled` resolves when its `finally` has run (slot released). */
  let active: { requestId: string; cancelled: boolean; settled: Promise<void>; settle: () => void } | null = null;
  let detecting = false;
  let settingsChain: Promise<unknown> = Promise.resolve();

  function enter(): void {
    inflight++;
  }

  function leave(): void {
    inflight--;
    if (inflight === 0 && pendingDrop) void dropStaleModel().catch(() => undefined);
  }

  async function withInflight<T>(run: () => Promise<T>): Promise<T> {
    enter();
    try {
      return await run();
    } finally {
      leave();
    }
  }

  function assertOpen(): void {
    if (closed) throw new DictationError("cancelled");
  }

  // ------------------------------------------------------------------------------------------------------------- settings

  async function readSettings(): Promise<DictationSettings> {
    const keys = [DICTATION_PREF_ENABLED, DICTATION_PREF_MODEL, DICTATION_PREF_LANGUAGE, DICTATION_PREF_WORDS];
    const values = await Promise.all(keys.map((k) => deps.prefs.get(k)));
    const byKey = new Map(keys.map((k, i) => [k, values[i] ?? null] as const));
    return dictationSettingsFromPreferences((k) => byKey.get(k) ?? null);
  }

  /** One writer at a time, so two PUTs can't interleave their fields. */
  function serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = settingsChain.then(run, run);
    settingsChain = next.catch(() => undefined);
    return next;
  }

  async function status(): Promise<DictationStatus> {
    const [settings, modelStatus] = await Promise.all([readSettings(), models.status()]);
    return { helper: helper.available() ? "ok" : "missing", settings, models: modelStatus };
  }

  // ------------------------------------------------------------------------------------------------------------- the loaded model

  /**
   * Unload whatever the helper holds if it is not the chosen model, ready on disk. Never while a call is in flight: the helper's
   * `unload` fails pending calls with `cancelled`, so the unload waits for the last one (`leave`). A failed settings lookup is
   * "unknown", not "no": the model is kept.
   */
  async function dropStaleModel(): Promise<void> {
    if (closed) return;
    if (inflight > 0) {
      pendingDrop = true;
      return;
    }
    pendingDrop = false;
    if (!helper.loadedModel) return;
    let keep: string | null;
    try {
      const chosen = (await readSettings()).model;
      keep = (await models.isReady(chosen)) ? models.path(chosen) : null;
    } catch {
      return;
    }
    if (inflight > 0) {
      pendingDrop = true;
      return;
    }
    const loaded = helper.loadedModel;
    if (loaded && loaded.path !== keep) await helper.unload();
  }

  /** Check the chosen model is on disk, then have the helper load it (a no-op when it already holds exactly that model). */
  async function warmModel(id: DictationModelId): Promise<void> {
    assertOpen();
    if (!(await models.isReady(id))) throw new DictationError("model-missing");
    const catalog = dictationModel(id);
    const model: DictationHelperModel = { path: models.path(id), bytes: catalog.bytes, sha256: catalog.sha256 };
    try {
      await helper.warm(model);
    } catch (e) {
      // The file on disk is not the catalog's: remove it so the user is sent back to setup instead of failing on every recording.
      if (e instanceof DictationError && e.code === "model-mismatch") await models.discardCorrupt(id).catch(() => undefined);
      throw e;
    }
  }

  function cancelRequest(requestId: string): void {
    if (active && active.requestId === requestId) active.cancelled = true;
    // The helper remembers a cancel for an id it has not seen yet (30 s), so a transcribe still warming is refused when it arrives.
    helper.cancel(requestId);
  }

  // ------------------------------------------------------------------------------------------------------------- the surface

  return {
    status,

    putSettings(raw) {
      return serialized(async () => {
        assertOpen();
        const patch = parseSettingsPatch(raw);
        const before = await readSettings();
        const next = normalizeDictationSettings({ ...before, ...patch });
        const entries = dictationSettingsToPreferences(next);
        for (const [key, value] of Object.entries(entries)) await deps.prefs.set(key, value);
        if (before.model !== next.model) await dropStaleModel();
        return status();
      });
    },

    async startDownload(id) {
      assertOpen();
      // The download ends in the helper's `verify`: without a helper it would fetch half a gigabyte and then fail.
      if (!helper.available()) throw new DictationError("helper-missing");
      await models.start(id as DictationModelId);
    },

    async cancelDownload(id) {
      await models.cancel(id as DictationModelId);
    },

    async removeModel(id) {
      await models.remove(id as DictationModelId);
      // The file is gone: let go of it in the helper too, once nothing is using it.
      await dropStaleModel();
    },

    async warm() {
      assertOpen();
      await withInflight(async () => {
        await warmModel((await readSettings()).model);
      });
    },

    async detect(body) {
      const none = { language: null };
      const frame = decodeDictationBody(body);
      if (closed || !frame || frame.pcm.length === 0 || frame.pcm.length > MAX_PCM_BYTES) return none;
      // One detect at a time: a second one is an early guess nobody is waiting for.
      if (detecting) return none;
      detecting = true;
      enter();
      try {
        const settings = await readSettings();
        await warmModel(settings.model);
        const language = await helper.detect(frame.pcm);
        if (language === null || !isKnownLanguage(language)) return none;
        if (settings.model === SMALL_MODEL && DICTATION_SMALL_UNSUPPORTED_LANGUAGES.includes(language)) return none;
        return { language };
      } catch {
        return none;
      } finally {
        detecting = false;
        leave();
      }
    },

    async transcribe(body, signal) {
      const frame = decodeDictationBody(body);
      if (!frame || frame.pcm.length > MAX_PCM_BYTES) throw new DictationError("bad-request");
      assertOpen();
      // Nothing was said: nothing to send, nothing to start.
      if (frame.pcm.length === 0) return { text: "", language: null, noSpeech: true };
      // Already gone (the client left before the body was read): no helper, no model load, nothing to answer.
      if (signal?.aborted) throw new DictationError("cancelled");
      // A new recording started right after the user cancelled the last one: that one is already dead and only has to unwind
      // (its slot frees in its `finally`), so wait for it, bounded, instead of answering busy. A live one is still busy.
      if (active?.cancelled) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([active.settled, new Promise<void>((res) => { timer = setTimeout(res, CANCEL_SETTLE_MS); })]);
        clearTimeout(timer);
      }
      // The slot is claimed before the first await that follows; a second transcribe is refused while this one is anywhere between here and `finally`.
      if (active) throw new DictationError("busy");
      assertOpen();
      let settle: () => void = () => undefined;
      const settled = new Promise<void>((res) => {
        settle = res;
      });
      const request = { requestId: frame.meta.requestId, cancelled: false, settled, settle };
      active = request;
      enter();
      const abort = (): void => cancelRequest(request.requestId);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        if (signal?.aborted) abort();
        const settings = await readSettings();
        // A cancel that came during the settings read: don't start the helper or load the model for it.
        if (request.cancelled) throw new DictationError("cancelled");
        await warmModel(settings.model);
        if (request.cancelled) throw new DictationError("cancelled");
        try {
          return await helper.transcribe({
            id: request.requestId,
            pcm: frame.pcm,
            language: effectiveLanguage(settings, frame.meta.languageHint),
            words: expectedWords(settings.words, frame.meta.projectWords),
          });
        } catch (e) {
          // The model was on disk and loaded a moment ago, so the helper losing it now is the helper dying, not a missing download:
          // answering `model-missing` would send the user back to setup for a model that is ready.
          if (e instanceof DictationError && e.code === "model-missing") throw new DictationError("helper-crashed");
          throw e;
        }
      } finally {
        signal?.removeEventListener("abort", abort);
        active = null;
        request.settle();
        leave();
      }
    },

    cancel(requestId) {
      cancelRequest(requestId);
    },

    async close() {
      closed = true;
      // Downloads first: a `.partial` is kept, and a download waiting on the helper's `verify` is let go of before the helper closes.
      await models.shutdown();
      await helper.close();
    },
  };
}
