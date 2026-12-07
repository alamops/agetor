/**
 * The dictation state machine, one per window (docs/plans/agetor-whisper.md
 * §3.11, §7.1 to §7.4).
 *
 *   idle -> starting -> recording -> transcribing -> idle
 *
 * `starting` covers the status check, the macOS permission prompt, opening the
 * mic and waiting for the first audio (the timer starts only when audio
 * arrives, §7.7). Exactly one recording exists at a time, and `finish()` is the
 * single exit: it releases the mic and resets state on stop, cancel, error,
 * ended track and field loss alike (§7.1).
 *
 * Exports
 *   startDictation(target, via)   a press: starts, or taps the running recording (stop / cancel)
 *   tapDictation(via)             the press as "tap again" on the running recording, from any field
 *   releaseDictation()            the release: under holdMs keeps going (tap mode), after it ends the hold
 *   stopDictation()               stop and transcribe (cancels while still starting)
 *   cancelDictation(reason)       'escape' | 'closed': drop the recording, nothing inserted
 *   notifyWindowBlur()            window lost focus: applies the hold rule, tap mode continues
 *   retryDictation()              transcribe the audio kept after a failure
 *   runNoticeAction(notice)       the button of a notice: Try again / Copy / Open System Settings
 *   registerTaskSink(taskId, sink)   the run panel shows this task: it takes appends and adopts a server draft
 *   registerSink(sinkId, append)     a field whose element can vanish (backlog edit, New Task prompt)
 *   trackDraftWrite(taskId, p)       a draft PUT in flight: a server append waits for it
 *   isDictationActive(), getDictationPhase()
 *   DictationTarget, TaskSink
 *   Test seams: __setControllerDepsForTests({ now, setTimeout, clearTimeout, randomId }), __resetControllerForTests()
 *
 * Time and ids come from `deps` so a test drives the machine with a fake clock;
 * the capture is `capture.ts`'s `setCaptureFactory`; the routes are `store.ts`'s
 * `__setDictationApiForTests`.
 */
import {
  DICTATION_LANGUAGES,
  DICTATION_LIMITS,
  encodeDictationBody,
  type DictationFieldKind,
} from "../../../shared/dictation.ts";
import type { Task } from "../../../shared/types.ts";
import { mapCaptureError, startCapture, type Capture, type CaptureErrorCode } from "./capture.ts";
import { insertTranscript } from "./insert.ts";
import {
  dictationApi,
  dismissNotice,
  ensureStatus,
  getDictationSnapshot,
  isDictationEnabled,
  onNoticeDismissed,
  pushNotice,
  refreshStatus,
  requestDictationSetup,
  resetRecordingState,
  setLevel,
  setRecordingState,
  type DictationNotice,
  type DictationPhase,
} from "./store.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface DictationTarget {
  el: HTMLTextAreaElement | HTMLInputElement;
  kind: DictationFieldKind;
  /** The task whose draft this field edits (the run panel's composer). */
  taskId?: string;
  /** A `registerSink` id for a field whose element can vanish; delivery then falls back to its `append`. */
  sinkId?: string;
  /** The project's names (repository, branch, @-mentioned files) for the expected words. */
  projectWords?: string[];
  /** The task's title for the "added to <title>'s draft" notice. Read when recording starts. */
  taskTitle?: () => string | undefined;
}

export interface TaskSink {
  /** Add `text` to the composer showing this task. */
  append(text: string): void;
  /** The server appended `text` while this panel opened the task: an untouched composer takes `task.draft`, an edited one gets `text` added unless it already holds it. */
  adopt(task: Task, text: string): void;
}

export interface ControllerDeps {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  randomId(): string;
}

// ---------------------------------------------------------------------------
// Local timing (the contract's numbers live in DICTATION_LIMITS)
// ---------------------------------------------------------------------------

/** How often the machine looks at the clock, the capture and the field. */
const TICK_MS = 250;
/** Mic open but no audio yet: give up after this long (a Bluetooth headset can take several seconds). */
const NO_AUDIO_TIMEOUT_MS = 10_000;
/** The helper's own limit is 30 s plus the audio's length; the webview waits a little longer before it gives up. */
const TRANSCRIBE_BASE_MS = 45_000;
/** How long a server append waits for the task's pending draft writes. */
const DRAFT_WRITE_WAIT_MS = 10_000;
const NOTICE_TTL_MS = 6_000;

const defaultDeps: ControllerDeps = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  randomId: () => globalThis.crypto.randomUUID(),
};
let deps: ControllerDeps = defaultDeps;

/** Test seam: replace any of the clock, timers and id source. */
export function __setControllerDepsForTests(next: Partial<ControllerDeps>): void {
  deps = { ...defaultDeps, ...next };
}

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------

const TEXT = {
  notIncluded: "Dictation isn't included in this build.",
  couldntStart: "Couldn't start dictation.",
  denied: "Agetor can't use the microphone. Allow it in System Settings, then try again.",
  noDevice: "No microphone found. Connect one and try again.",
  busy: "The microphone is in use by another app.",
  unsupported: "Dictation can't record audio in this window.",
  noSpeech: "No speech heard.",
  unplugged: "The microphone was disconnected.",
  unpluggedTranscribing: "The microphone was disconnected. Transcribing what was heard.",
  limit: "Reached the 10-minute limit. Transcribing the recording.",
  closed: "Dictation was cancelled because the field was closed.",
  discarded: "The field was closed before the text arrived.",
  tooLong: "That recording is too long to transcribe.",
  badRequest: "Couldn't transcribe that recording.",
  failed: "Couldn't transcribe that recording.",
  modelNeeded: "The speech model needs to be downloaded again.",
  helperBusy: "Dictation is busy with another recording.",
  truncated: "Dictation was cut at this field's length limit.",
  taskGone: "That task no longer exists. The dictated text is ready to copy.",
  appendFailed: "Couldn't add the dictation to the task's draft. The text is ready to copy.",
} as const;

function info(text: string): number {
  return pushNotice({ text, tone: "info", ttlMs: NOTICE_TTL_MS });
}

function problem(text: string, action?: DictationNotice["action"]): number {
  return pushNotice({ text, tone: "error", ...(action ? { action } : {}) });
}

function captureProblem(code: CaptureErrorCode): void {
  switch (code) {
    case "denied":
      problem(TEXT.denied, { label: "Open System Settings", type: "open-mic-settings" });
      return;
    case "no-device":
      problem(TEXT.noDevice);
      return;
    case "busy":
      problem(TEXT.busy);
      return;
    case "unsupported":
      problem(TEXT.unsupported);
      return;
    default:
      problem(TEXT.couldntStart);
  }
}

// ---------------------------------------------------------------------------
// Sinks and pending draft writes
// ---------------------------------------------------------------------------

const taskSinks = new Map<string, TaskSink>();
const fieldSinks = new Map<string, (text: string) => void>();
const draftWrites = new Map<string, Set<Promise<unknown>>>();

/** The run panel shows `taskId`. Registered again for the same task, the newer sink wins; the returned function removes only its own. */
export function registerTaskSink(taskId: string, sink: TaskSink): () => void {
  taskSinks.set(taskId, sink);
  return () => {
    if (taskSinks.get(taskId) === sink) taskSinks.delete(taskId);
  };
}

export function registerSink(sinkId: string, append: (text: string) => void): () => void {
  fieldSinks.set(sinkId, append);
  return () => {
    if (fieldSinks.get(sinkId) === append) fieldSinks.delete(sinkId);
  };
}

/** Note a draft write for `taskId` that is in flight, so a server append for that task waits for it (a late whole-draft PUT would overwrite the append). */
export function trackDraftWrite(taskId: string, p: Promise<unknown>): void {
  const set = draftWrites.get(taskId) ?? new Set<Promise<unknown>>();
  draftWrites.set(taskId, set);
  set.add(p);
  const done = (): void => {
    set.delete(p);
    if (set.size === 0 && draftWrites.get(taskId) === set) draftWrites.delete(taskId);
  };
  p.then(done, done);
}

async function settleDraftWrites(taskId: string): Promise<void> {
  const wait = async (): Promise<void> => {
    // A write started while we waited joins the next pass.
    for (let pass = 0; pass < 8; pass++) {
      const set = draftWrites.get(taskId);
      if (!set || set.size === 0) return;
      await Promise.allSettled([...set]);
    }
  };
  let timer: unknown;
  const limit = new Promise<void>((resolve) => {
    timer = deps.setTimeout(resolve, DRAFT_WRITE_WAIT_MS);
  });
  try {
    await Promise.race([wait(), limit]);
  } finally {
    deps.clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

interface Session {
  target: DictationTarget;
  via: "button" | "keys";
  phase: Exclude<DictationPhase, "idle">;
  /** The task's title as it was when recording began (the panel may show another task by the time the text lands). */
  titleAtStart: string | undefined;
  pressedAt: number;
  /** The press that started this session is still down (no release seen yet). */
  pressHeld: boolean;
  startedAt: number;
  captureOpenedAt: number | null;
  capture: Capture | null;
  openAbort: AbortController | null;
  unsub: (() => void)[];
  tick: unknown;
  nextWarmAt: number;
  detectSent: boolean;
  languageHint: string | null;
  pcm: Int16Array | null;
  requestId: string | null;
  fetchAbort: AbortController | null;
  deadline: unknown;
  timedOut: boolean;
  /** The run panel's task sink was seen for this task, so its removal means the task was switched away. */
  hadSink: boolean;
  /** The field or task went away, but the text still has somewhere to go (§7.2). */
  detached: boolean;
}

interface RetrySlot {
  target: DictationTarget;
  via: "button" | "keys";
  titleAtStart: string | undefined;
  hadSink: boolean;
  pcm: Int16Array;
  languageHint: string | null;
  noticeId: number;
}

let current: Session | null = null;
let retrySlot: RetrySlot | null = null;

export function isDictationActive(): boolean {
  return current !== null;
}

export function getDictationPhase(): DictationPhase {
  return current?.phase ?? "idle";
}

function newSession(target: DictationTarget, via: "button" | "keys", phase: Session["phase"]): Session {
  const t = deps.now();
  let title: string | undefined;
  try { title = target.taskTitle?.(); } catch { title = undefined; }
  return {
    target,
    via,
    phase,
    titleAtStart: title,
    pressedAt: t,
    pressHeld: true,
    startedAt: t,
    captureOpenedAt: null,
    capture: null,
    openAbort: null,
    unsub: [],
    tick: null,
    nextWarmAt: 0,
    detectSent: false,
    languageHint: null,
    pcm: null,
    requestId: null,
    fetchAbort: null,
    deadline: null,
    timedOut: false,
    hadSink: Boolean(target.taskId && taskSinks.has(target.taskId)),
    detached: false,
  };
}

/** The single exit. Releases the mic, stops every timer and listener, resets the store. Safe to call twice. */
function finish(s: Session): void {
  if (current !== s) return;
  current = null;
  if (s.tick !== null) deps.clearTimeout(s.tick);
  if (s.deadline !== null) deps.clearTimeout(s.deadline);
  s.tick = null;
  s.deadline = null;
  for (const off of s.unsub.splice(0)) {
    try { off(); } catch { /* a listener already gone */ }
  }
  try { s.openAbort?.abort(); } catch { /* aborted */ }
  try { s.capture?.cancel(); } catch { /* released */ }
  s.capture = null;
  s.pcm = null;
  resetRecordingState();
}

function ignoreRejection(p: unknown): void {
  if (p && typeof (p as Promise<unknown>).catch === "function") (p as Promise<unknown>).catch(() => undefined);
}

function sameField(a: DictationTarget, b: DictationTarget): boolean {
  return a.el === b.el;
}

// ---------------------------------------------------------------------------
// Press, release, stop, cancel
// ---------------------------------------------------------------------------

/**
 * A press on the mic or the chord. With nothing running it starts a recording
 * (§7.3 decides whether the mic opens). With a recording running on the same
 * field it is the "tap again" of §7.2; on another field it is ignored, because
 * one recording exists at a time.
 */
export function startDictation(target: DictationTarget, via: "button" | "keys"): void {
  const running = current;
  if (running) {
    if (sameField(running.target, target)) tapDictation(via);
    return;
  }
  if (!isDictationEnabled()) return;
  dropRetry();
  const s = newSession(target, via, "starting");
  current = s;
  setRecordingState({
    phase: "starting",
    kind: target.kind,
    targetEl: target.el,
    taskId: target.taskId ?? null,
    via,
    seconds: 0,
    error: null,
  });
  scheduleTick(s);
  void begin(s).catch((err: unknown) => {
    // An unexpected throw must not strand `current`: every other field's start would be ignored until Escape.
    console.warn("[agetor] dictation start failed", err);
    if (current !== s) return;
    problem(TEXT.couldntStart);
    finish(s);
  });
}

/** A press while a recording runs (§7.2, "tap again"): starting cancels, recording stops and transcribes, transcribing is ignored. */
export function tapDictation(_via: "button" | "keys"): void {
  const s = current;
  if (!s) return;
  s.pressHeld = false;
  if (s.phase === "starting") cancelSession(s, "tap");
  else if (s.phase === "recording") stopRecording(s);
}

/**
 * The release of the press that started the recording (pointerup, or the keyup
 * of the chord). Under `holdMs` it was a tap: recording goes on until the next
 * tap. At `holdMs` or more it was a hold: recording stops (starting cancels).
 */
export function releaseDictation(): void {
  const s = current;
  if (!s || !s.pressHeld) return;
  s.pressHeld = false;
  if (s.phase === "transcribing") return;
  if (deps.now() - s.pressedAt < DICTATION_LIMITS.holdMs) return;
  if (s.phase === "starting") cancelSession(s, "release");
  else stopRecording(s);
}

/** The window lost focus. A press still down is released on the spot (no keyup or pointerup will reach us); tap mode and transcribing carry on. */
export function notifyWindowBlur(): void {
  releaseDictation();
}

/** Stop and transcribe. While still starting there is nothing to transcribe, so it cancels. */
export function stopDictation(): void {
  const s = current;
  if (!s) return;
  s.pressHeld = false;
  if (s.phase === "starting") cancelSession(s, "tap");
  else if (s.phase === "recording") stopRecording(s);
}

/** Drop the recording or the transcription in progress and insert nothing. `'closed'` says why in a notice. */
export function cancelDictation(reason: "escape" | "closed"): void {
  const s = current;
  if (!s) return;
  cancelSession(s, reason);
}

function cancelSession(s: Session, reason: "escape" | "closed" | "tap" | "release"): void {
  if (current !== s) return;
  if (s.phase === "transcribing") abortTranscription(s);
  finish(s);
  if (reason === "closed") info(TEXT.closed);
}

function abortTranscription(s: Session): void {
  const id = s.requestId;
  try { s.fetchAbort?.abort(); } catch { /* aborted */ }
  if (id) ignoreRejection(dictationApi().cancelDictationTranscribe(id));
}

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

async function begin(s: Session): Promise<void> {
  // §7.3: the status decides before the mic is touched.
  const status = getDictationSnapshot().status ?? (await ensureStatus());
  if (current !== s) return;
  if (!status) {
    problem(TEXT.couldntStart);
    finish(s);
    return;
  }
  if (status.helper === "missing") {
    problem(TEXT.notIncluded);
    finish(s);
    return;
  }
  const model = status.models.find((m) => m.id === status.settings.model);
  if (!model || model.state !== "ready") {
    // Absent, partial, downloading or verifying: the setup panel opens, nothing downloads, the mic stays closed.
    requestDictationSetup();
    finish(s);
    return;
  }

  s.openAbort = new AbortController();
  let capture: Capture;
  try {
    capture = await startCapture({ signal: s.openAbort.signal });
  } catch (e) {
    if (current !== s) return;
    captureProblem(mapCaptureError(e));
    finish(s);
    return;
  }
  if (current !== s) {
    // Cancelled while the permission prompt was up: the mic arrives after the fact and goes straight back.
    capture.cancel();
    return;
  }
  s.capture = capture;
  s.captureOpenedAt = deps.now();
  // Loading the model takes 1 to 10 s, so it starts now, while the user speaks (§2.3).
  ignoreRejection(dictationApi().warmDictation());
  s.unsub.push(capture.onEnded(() => onCaptureEnded(s)));
  s.unsub.push(capture.onLimit(() => onLimit(s)));
  s.unsub.push(capture.level.subscribe((v) => { if (current === s) setLevel(v); }));
  // Runs at once when audio already arrived.
  s.unsub.push(capture.onFirstAudio(() => onFirstAudio(s)));
}

function onFirstAudio(s: Session): void {
  if (current !== s || s.phase !== "starting") return;
  s.phase = "recording";
  s.nextWarmAt = deps.now() + DICTATION_LIMITS.warmEveryMs;
  setRecordingState({ phase: "recording", seconds: 0 });
}

function onCaptureEnded(s: Session): void {
  if (current !== s) return;
  if (s.phase === "starting") {
    problem(TEXT.unplugged);
    finish(s);
  } else if (s.phase === "recording") {
    info(TEXT.unpluggedTranscribing);
    stopRecording(s);
  }
}

function onLimit(s: Session): void {
  if (current !== s || s.phase !== "recording") return;
  info(TEXT.limit);
  stopRecording(s);
}

// ---------------------------------------------------------------------------
// The clock: seconds, early detect, warm-up, 10-minute cap, field watch
// ---------------------------------------------------------------------------

function scheduleTick(s: Session): void {
  s.tick = deps.setTimeout(() => tick(s), TICK_MS);
}

function tick(s: Session): void {
  s.tick = null;
  if (current !== s) return;
  watchTarget(s);
  if (current !== s) return;
  const now = deps.now();

  if (s.phase === "starting") {
    if (s.captureOpenedAt !== null && now - s.captureOpenedAt >= NO_AUDIO_TIMEOUT_MS) {
      problem(TEXT.couldntStart);
      finish(s);
      return;
    }
  } else if (s.phase === "recording" && s.capture) {
    const seconds = s.capture.seconds();
    setRecordingState({ seconds: Math.floor(seconds) });
    if (!s.detectSent && seconds >= DICTATION_LIMITS.earlyDetectSeconds) earlyDetect(s);
    if (now >= s.nextWarmAt) {
      // A long recording must not let the helper unload the model (§4.3).
      s.nextWarmAt = now + DICTATION_LIMITS.warmEveryMs;
      ignoreRejection(dictationApi().warmDictation());
    }
    if (seconds >= DICTATION_LIMITS.maxSeconds) {
      onLimit(s);
      if (current !== s) return;
    }
  }
  scheduleTick(s);
}

/**
 * §3.6: once the recording passes `earlyDetectSeconds`, the first seconds go to
 * `detect` once and the answer becomes the final request's hint, so the
 * transcribe after stop has no detection to wait for. Only when the language
 * is on auto. A failure or a null is no hint, never an error the user sees.
 */
function earlyDetect(s: Session): void {
  s.detectSent = true;
  const language = getDictationSnapshot().status?.settings.language ?? "auto";
  if (language !== "auto" || !s.capture) return;
  const pcm = s.capture.snapshot(DICTATION_LIMITS.earlyDetectSeconds);
  const body = encodeDictationBody({ requestId: deps.randomId(), languageHint: null, projectWords: [] }, pcm);
  Promise.resolve(dictationApi().detectDictationLanguage(body)).then(
    (r) => {
      const code = r?.language;
      if (typeof code === "string" && code !== "auto" && DICTATION_LANGUAGES.some((l) => l.code === code)) {
        s.languageHint = code;
      }
    },
    () => undefined,
  );
}

/**
 * Has the field (or the run panel's task) gone away? §7.2: a task switch or a
 * closed run panel stops and delivers through §7.4; a field that can't take the
 * text any other way cancels with a notice (A4); a field with a registered
 * sink delivers through it.
 */
function watchTarget(s: Session): void {
  if (s.detached) return;
  const t = s.target;
  let gone: boolean;
  let deliverable: boolean;
  if (t.taskId) {
    const sink = taskSinks.has(t.taskId);
    if (sink) s.hadSink = true;
    gone = !t.el.isConnected || (s.hadSink && !sink);
    deliverable = true;
  } else {
    gone = !t.el.isConnected;
    deliverable = Boolean(t.sinkId && fieldSinks.has(t.sinkId));
  }
  if (!gone) return;
  if (!deliverable) {
    // Starting says nothing; a recording or transcription in progress says why it stopped.
    if (s.phase === "starting") cancelSession(s, "tap");
    else cancelSession(s, "closed");
    return;
  }
  s.detached = true;
  if (s.phase === "starting") cancelSession(s, "tap");
  else if (s.phase === "recording") stopRecording(s);
  // transcribing: continue, §7.4 delivers.
}

// ---------------------------------------------------------------------------
// Stopping and transcribing
// ---------------------------------------------------------------------------

function stopRecording(s: Session): void {
  if (current !== s || s.phase !== "recording") return;
  s.phase = "transcribing";
  setRecordingState({ phase: "transcribing" });
  let pcm: Int16Array;
  try {
    pcm = s.capture ? s.capture.stop() : new Int16Array(0);
  } catch {
    pcm = new Int16Array(0);
  }
  for (const off of s.unsub.splice(0)) {
    try { off(); } catch { /* gone */ }
  }
  // `stop()` released the mic; drop the reference so `finish()` has nothing left to cancel.
  s.capture = null;
  setLevel(0);
  s.pcm = pcm;
  runTranscribe(s);
}

function languageFor(s: Session): string | null {
  const language = getDictationSnapshot().status?.settings.language ?? "auto";
  return language !== "auto" ? language : s.languageHint;
}

/** Run `transcribe` so that an unexpected throw still ends the session, with the audio kept behind Try again. */
function runTranscribe(s: Session): void {
  void transcribe(s).catch((err: unknown) => {
    console.warn("[agetor] dictation transcription failed", err);
    if (current !== s) return;
    try {
      keepForRetry(s, TEXT.failed, "internal");
    } catch {
      finish(s);
    }
  });
}

async function transcribe(s: Session): Promise<void> {
  const pcm = s.pcm;
  if (!pcm || pcm.length === 0) {
    info(TEXT.noSpeech);
    finish(s);
    return;
  }
  const requestId = deps.randomId();
  s.requestId = requestId;
  s.fetchAbort = new AbortController();
  const seconds = pcm.length / DICTATION_LIMITS.sampleRate;
  s.deadline = deps.setTimeout(() => {
    if (current !== s) return;
    s.timedOut = true;
    abortTranscription(s);
  }, TRANSCRIBE_BASE_MS + seconds * 1000);

  const body = encodeDictationBody(
    { requestId, languageHint: languageFor(s), projectWords: s.target.projectWords ?? [] },
    pcm,
  );
  let result: { text: string; language: string | null; noSpeech: boolean };
  try {
    result = await dictationApi().transcribeDictation(body, s.fetchAbort.signal);
  } catch (e) {
    if (current !== s) return;
    transcriptionFailed(s, e);
    return;
  }
  if (current !== s) return;
  if (result.noSpeech || result.text.trim() === "") {
    info(TEXT.noSpeech);
    finish(s);
    return;
  }
  const delivery = { target: s.target, titleAtStart: s.titleAtStart, hadSink: s.hadSink };
  // The recording is over: free the machine for the next one while the text is placed.
  finish(s);
  deliver(delivery, result.text).catch((err: unknown) => {
    // Whatever went wrong, the words are not lost: they go behind a Copy button.
    console.warn("[agetor] dictation delivery failed", err);
    problem(TEXT.discarded, { label: "Copy", type: "copy", text: result.text });
  });
}

function failureCode(e: unknown): string | null {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : null;
}

function transcriptionFailed(s: Session, e: unknown): void {
  const aborted = (e as { name?: unknown } | null)?.name === "AbortError";
  // Only our own abort (the stale-session guard returned before this for a cancel) is silent. A
  // server-side `cancelled` (the core unloaded the helper mid-transcribe) keeps the audio for Try again.
  if (aborted && !s.timedOut) {
    finish(s);
    return;
  }
  const code = s.timedOut ? "timeout" : failureCode(e);
  switch (code) {
    case "helper-missing":
      problem(TEXT.notIncluded);
      finish(s);
      return;
    case "too-long":
      problem(TEXT.tooLong);
      finish(s);
      return;
    case "bad-request":
      problem(TEXT.badRequest);
      finish(s);
      return;
    case "model-missing":
    case "model-mismatch":
      // The file is gone or changed: show setup again, and keep the words for after the download.
      requestDictationSetup();
      void refreshStatus();
      keepForRetry(s, TEXT.modelNeeded, code);
      return;
    case "busy":
      keepForRetry(s, TEXT.helperBusy, code);
      return;
    default:
      keepForRetry(s, TEXT.failed, code ?? "internal");
  }
}

/** Release the machine but keep the audio in memory behind a Try again notice, until retry, dismiss or a new recording (§7.2). */
function keepForRetry(s: Session, text: string, code: string): void {
  const pcm = s.pcm;
  const slot: RetrySlot | null = pcm
    ? {
        target: s.target,
        via: s.via,
        titleAtStart: s.titleAtStart,
        hadSink: s.hadSink,
        pcm,
        languageHint: s.languageHint,
        noticeId: 0,
      }
    : null;
  finish(s);
  if (!slot) return;
  slot.noticeId = problem(text, { label: "Try again", type: "retry" });
  retrySlot = slot;
  setRecordingState({ error: code });
}

function dropRetry(): void {
  const slot = retrySlot;
  if (!slot) return;
  retrySlot = null;
  setRecordingState({ error: null });
  dismissNotice(slot.noticeId);
}

/** Transcribe the audio kept after a failure. No-op when nothing is kept or a recording runs. */
export function retryDictation(): void {
  if (current) return;
  const slot = retrySlot;
  if (!slot) return;
  retrySlot = null;
  dismissNotice(slot.noticeId);
  const s = newSession(slot.target, slot.via, "transcribing");
  s.titleAtStart = slot.titleAtStart;
  s.hadSink = slot.hadSink;
  s.pcm = slot.pcm;
  s.languageHint = slot.languageHint;
  s.pressHeld = false;
  current = s;
  setRecordingState({
    phase: "transcribing",
    kind: slot.target.kind,
    targetEl: slot.target.el,
    taskId: slot.target.taskId ?? null,
    via: slot.via,
    seconds: 0,
    error: null,
  });
  scheduleTick(s);
  runTranscribe(s);
}

onNoticeDismissed((n) => {
  if (retrySlot && retrySlot.noticeId === n.id) {
    retrySlot = null;
    setRecordingState({ error: null });
  }
});

/** The button of a notice. `copy` puts the carried text on the clipboard. */
export function runNoticeAction(notice: DictationNotice): void {
  const action = notice.action;
  if (!action) return;
  switch (action.type) {
    case "retry":
      retryDictation();
      return;
    case "open-mic-settings":
      ignoreRejection(dictationApi().openMicrophoneSettings());
      dismissNotice(notice.id);
      return;
    case "copy": {
      const text = action.text ?? "";
      dismissNotice(notice.id);
      try {
        ignoreRejection(navigator.clipboard.writeText(text));
      } catch {
        problem("Couldn't copy the text.");
      }
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Delivery (§7.4)
// ---------------------------------------------------------------------------

interface Delivery {
  target: DictationTarget;
  titleAtStart: string | undefined;
  hadSink: boolean;
}

/**
 * Where the text goes, first match wins:
 *  1. the original field is still on the page (and still shows its task): insert at its caret
 *  2. a registered sink for the field, or the run panel shows the task: `append`
 *  3. wait for the task's pending draft write, look at 2 again, then `POST /tasks/:id/draft/append`
 *  4. the run panel opened that task while the append ran: `adopt`
 * A transcript reaches a task only through `deliverToTask` (§7.1).
 */
async function deliver(d: Delivery, text: string): Promise<void> {
  const { target } = d;
  const stillItsTask = !target.taskId || taskSinks.has(target.taskId);
  if (target.el.isConnected && stillItsTask) {
    const r = insertTranscript(target.el, target.kind, text);
    if (r.truncated) info(TEXT.truncated);
    else if (r.inserted === "") info(TEXT.noSpeech);
    return;
  }
  const fieldSink = target.sinkId ? fieldSinks.get(target.sinkId) : undefined;
  if (fieldSink) {
    fieldSink(text);
    return;
  }
  if (target.taskId) {
    await deliverToTask(target.taskId, text, d.titleAtStart);
    return;
  }
  // The field closed in the moment between the answer and now.
  problem(TEXT.discarded, { label: "Copy", type: "copy", text });
}

async function deliverToTask(taskId: string, text: string, titleAtStart: string | undefined): Promise<void> {
  const sink = taskSinks.get(taskId);
  if (sink) {
    sink.append(text);
    return;
  }
  await settleDraftWrites(taskId);
  const later = taskSinks.get(taskId);
  if (later) {
    later.append(text);
    return;
  }
  let task: Task;
  try {
    task = await dictationApi().appendTaskDraft(taskId, text);
  } catch (e) {
    const status = (e as { status?: unknown } | null)?.status;
    problem(status === 404 ? TEXT.taskGone : TEXT.appendFailed, { label: "Copy", type: "copy", text });
    return;
  }
  // The run panel may have opened this task while the append was in flight.
  const opened = taskSinks.get(taskId);
  if (opened) {
    try { opened.adopt(task, text); } catch (err) { console.warn("[agetor] dictation adopt failed", err); }
  }
  const title = (typeof task?.title === "string" && task.title) || titleAtStart || "the task";
  info(`Dictation added to ${title}'s draft`);
}

// ---------------------------------------------------------------------------
// Test reset
// ---------------------------------------------------------------------------

/** Test seam: cancel whatever runs and forget sinks, pending writes, kept audio and injected deps. */
export function __resetControllerForTests(): void {
  const s = current;
  if (s) {
    if (s.phase === "transcribing") {
      try { s.fetchAbort?.abort(); } catch { /* aborted */ }
    }
    finish(s);
  }
  current = null;
  retrySlot = null;
  taskSinks.clear();
  fieldSinks.clear();
  draftWrites.clear();
  deps = defaultDeps;
}
