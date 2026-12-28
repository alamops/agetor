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
 *   startDictation(target, via, eventTime?)   a press: starts, or taps the running recording (stop / cancel)
 *   tapDictation(via)             the press as "tap again" on the running recording, from any field
 *   releaseDictation(eventTime?)  the release: under holdMs keeps going (tap mode), after it ends the hold
 *                                 (`eventTime` is a DOM `event.timeStamp`: press and release both carrying one are
 *                                 judged on their difference, not on when the main thread got to them)
 *   stopDictation()               stop and transcribe (cancels while still starting)
 *   cancelDictation(reason)       'escape' | 'closed': drop the recording, nothing inserted
 *   finishDictationForSubmit(el)  Enter in the session's field, or a click on its Send: stop, place the final text, then answer whether the
 *                                 Enter may do what it does (send); null when no session of this field is running
 *                                 (a session also cancels itself, with a notice, when dictation is switched off or its field stops taking dictation)
 *   notifyWindowBlur()            window lost focus: applies the hold rule, tap mode continues
 *   retryDictation()              transcribe the audio kept after a failure
 *   runNoticeAction(notice)       the button of a notice: Try again / Copy / Open System Settings
 *   registerTaskSink(taskId, sink)   the run panel shows this task: it takes appends and adopts a server draft
 *   registerSink(sinkId, append)     a field whose element can vanish (backlog edit, New Task prompt)
 *   trackDraftWrite(key, p)          a send, save or draft PUT in flight, keyed by a task id, a sink id or the field element: a
 *                                    transcript for that key waits (bounded) for it before it is placed
 *   isDictationActive(), getDictationPhase()
 *   isDictationSessionTarget(el, shownTaskId?)  a recording, transcription or retry targets this element AND the element shows the
 *                                    session's task (its mic stays mounted, shows the pill and the Escape marker). A composer that
 *                                    now shows another task is not the target. `shownTaskId` is the task the caller's own props say
 *                                    the element shows (the mic's render runs before the DOM attribute is committed); without it
 *                                    the element's `data-dictation-task` is read
 *   isDictationCancellable(shownTaskId?)  Escape would cancel something: false for a composer showing another task, and for a
 *                                    transcription whose field is out of view (it is on its way to a draft or Copy). Whether a layer
 *                                    above the field owns that Escape is `shortcut.ts`'s second question (`escape-layer.ts`, R5-M1)
 *   DictationTarget, TaskSink
 *   Test seams: __setControllerDepsForTests({ now, setTimeout, clearTimeout, randomId }), __resetControllerForTests()
 *
 * The warm-ups and the early detect are fire-and-forget requests that carry the session's `bgAbort` signal: stop, cancel and every
 * other exit abort it, so none holds one of the webview's six connections while the core loads the model (R5-S2).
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
import { drainCapture, mapCaptureError, startCapture, type Capture, type CaptureErrorCode } from "./capture.ts";
import { isComposingIn, waitForCompositionEnd } from "./composition.ts";
import { lostWords } from "./heard.ts";
import { insertTranscript } from "./insert.ts";
import {
  joinLiveText,
  openLiveRegion,
  quietestCut,
  reconcileLiveRegion,
  restoreLiveRegion,
  writeLivePreview,
  type LiveRegion,
} from "./live.ts";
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
  subscribeDictation,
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
  /** The server appended `text` while this panel opened the task: an untouched composer takes `task.draft`, an edited one gets `text` added unless `text` is already its last paragraph or its whole draft. */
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
/**
 * The core's worst case for one request, besides the audio's length: 5 s waiting for a cancelled request to unwind
 * (service.ts `CANCEL_SETTLE_MS`), 60 s loading the model, 10 s detecting the language and 30 s decoding (helper.ts's
 * timeouts) = 105 s. The webview must not give up on a request the core is still serving, so it waits for that and a margin.
 */
const TRANSCRIBE_BASE_MS = 110_000;
/** How long a server append waits for the task's pending draft writes. */
const DRAFT_WRITE_WAIT_MS = 10_000;
/** The longest a transcript waits for an IME composition in its field to end before it lands anyway (R6-S3). */
const COMPOSITION_WAIT_MS = 5_000;
/** A composition that sends updates for this long without ending still lets the words land (every wait has an exit). */
const COMPOSITION_MAX_WAIT_MS = 60_000;
const NOTICE_TTL_MS = 6_000;
/** The live preview asks again once this much new audio has arrived (docs/architecture/dictation.md, "Live transcript"). */
const LIVE_STEP_SECONDS = 1;
/** A preview piece longer than this is cut at its quietest point after `LIVE_CUT_FROM_SECONDS`, and the next piece starts there. */
const LIVE_PIECE_SECONDS = 24;
const LIVE_CUT_FROM_SECONDS = 14;
/** A preview request that fails for a passing reason (busy, cancelled, a timeout) is asked again after this long. */
const LIVE_RETRY_MS = 1_500;
/** A preview request slower than this is dropped, and so is the preview for the rest of the recording: the Mac is too slow for it. */
const LIVE_REQUEST_LIMIT_MS = 20_000;
/** How many words a second of audio usually holds, and how many it holds at the most. */
const WORDS_PER_SECOND = 3.5;
const FAST_WORDS_PER_SECOND = 6;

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
  muted: "The microphone is muted, so nothing is being heard.",
  unpluggedTranscribing: "The microphone was disconnected. Transcribing what was heard.",
  limit: "Reached the 10-minute limit. Transcribing the recording.",
  closed: "Dictation was cancelled because the field was closed.",
  retired: "Dictation was cancelled because the field no longer takes dictation.",
  switchedOff: "Dictation was switched off in Settings, so the recording was cancelled.",
  discarded: "The field was closed before the text arrived.",
  editedMeanwhile: "The text changed while the dictation was finishing. The dictated text is ready to copy.",
  tooLong: "That recording is too long to transcribe.",
  badRequest: "Couldn't transcribe that recording.",
  failed: "Couldn't transcribe that recording.",
  modelNeeded: "The speech model needs to be downloaded again.",
  helperBusy: "Dictation is busy with another recording.",
  truncated: "Dictation was cut at this field's length limit.",
  taskGone: "That task no longer exists. The dictated text is ready to copy.",
  appendFailed: "Couldn't add the dictation to the task's draft. The text is ready to copy.",
  copyFailed: "Couldn't copy the text.",
  heldTooLong: "The form is still saving, so the dictated text is ready to copy.",
  retryOff: "Dictation is switched off in Settings. Switch it on to try again.",
  retryBusy: "Finish the current recording first, then try again.",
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

/**
 * The muted-microphone notice, once: it is raised when the capture opens already muted, when the track goes muted, when a
 * press ends before any audio and when the no-audio watchdog fires, and two of those can meet. `sticky` makes it an error
 * (the watchdog ended the session, so it stays until dismissed).
 */
function sayMuted(sticky = false): void {
  const showing = getDictationSnapshot().notices.find((n) => n.text === TEXT.muted);
  // A lasting error replaces the 6 s info notice (the store swaps a notice with the same text and action): the session is over,
  // and the message must outlive the info notice's timer.
  if (showing && !(sticky && showing.tone !== "error")) return;
  if (sticky) problem(TEXT.muted);
  else info(TEXT.muted);
}

// ---------------------------------------------------------------------------
// Sinks and pending draft writes
// ---------------------------------------------------------------------------

const taskSinks = new Map<string, TaskSink>();
const fieldSinks = new Map<string, (text: string) => void>();
/** In-flight writes by what they touch: a task id, a `registerSink` id or the field element. */
const draftWrites = new Map<string | Element, Set<Promise<unknown>>>();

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

/**
 * Note a send, save or draft write that is in flight, keyed by what it touches (a task id, a `registerSink` id, or the
 * field element), so a transcript for that key waits for it: a late whole-draft PUT would overwrite a server append, and
 * the `setInput("")` at the end of a send would wipe words inserted while the send was pending. Track the WHOLE
 * send-plus-clear promise, from the moment the send starts.
 */
export function trackDraftWrite(key: string | Element, p: Promise<unknown>): void {
  const set = draftWrites.get(key) ?? new Set<Promise<unknown>>();
  draftWrites.set(key, set);
  set.add(p);
  const done = (): void => {
    set.delete(p);
    if (set.size === 0 && draftWrites.get(key) === set) draftWrites.delete(key);
  };
  p.then(done, done);
}

function hasPendingWrite(keys: ReadonlyArray<string | Element>): boolean {
  return keys.some((k) => (draftWrites.get(k)?.size ?? 0) > 0);
}

/** Wait (at most `DRAFT_WRITE_WAIT_MS` in all) until nothing is pending under any of `keys`. Answers true when the limit, not the writes, ended the wait. */
async function settleDraftWrites(keys: ReadonlyArray<string | Element>): Promise<boolean> {
  const wait = async (): Promise<boolean> => {
    // A write started while we waited joins the next pass.
    for (let pass = 0; pass < 8; pass++) {
      const pending = keys.flatMap((k) => [...(draftWrites.get(k) ?? [])]);
      if (pending.length === 0) return false;
      await Promise.allSettled(pending);
    }
    return false;
  };
  let timer: unknown;
  const limit = new Promise<boolean>((resolve) => {
    timer = deps.setTimeout(() => resolve(true), DRAFT_WRITE_WAIT_MS);
  });
  try {
    return await Promise.race([wait(), limit]);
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
  /** The press's DOM `event.timeStamp`, when the caller had one (hold or tap is judged on stamps, never on when the main thread got to the event). */
  pressEventTime: number | undefined;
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
  /**
   * One per session, shared by every warm-up and the early detect: they are fire-and-forget requests the core may hold while it
   * loads the model, and each held request is one of the webview's six connections. Stop, cancel and every other exit abort it
   * (`stopRecording`, `finish`), which is how the core learns nobody waits for the answer (R5-S2).
   */
  bgAbort: AbortController;
  deadline: unknown;
  timedOut: boolean;
  /** The run panel's task sink was seen for this task, so its removal means the task was switched away. */
  hadSink: boolean;
  /** The field or task went away, but the text still has somewhere to go (§7.2). */
  detached: boolean;
  /** The live transcript, or null when this session shows none (a capture that cannot give slices, a retry). */
  live: Live | null;
  /** What the preview made of the first `to` samples of `pcm`: kept when the final text comes back without some of it. */
  heard: { text: string; to: number; language: string | null };
  /** Callers waiting for this session to end (`finishDictationForSubmit`). They get `outcome` unless the text is still being placed. */
  waiters: Array<(ok: boolean) => void>;
  /** What the waiters hear when the session ends: true when the Enter that waits may go on (nothing to place, or it was placed). */
  outcome: boolean;
}

/**
 * The live transcript of one recording (docs/architecture/dictation.md, "Live transcript"). Sample offsets count from the start
 * of the recording. The preview is the text of the audio from `base`: `committed` (finished pieces) then `current` (the newest
 * answer for the piece that starts at `pieceStart`), and covers the audio up to `covered`.
 */
interface Live {
  region: LiveRegion | null;
  /** The first sample the final transcript covers: what came before it is already in the field as the user's own text. */
  base: number;
  pieceStart: number;
  committed: string;
  current: string;
  covered: number;
  /** The language of the newest answer with words, as the helper reports it (the one it was told, or the one it detected). */
  language: string | null;
  /** The audio the field's preview covers (it can lag `covered` while a send is pending or a composition is open). */
  shownCovered: number;
  /** Words of this recording were kept in the field as the user's own (the region was lost after they were shown). */
  adopted: boolean;
  /** Bumped when `base` moves: an answer for an older base is dropped. */
  gen: number;
  request: { id: string; abort: AbortController; timer: unknown } | null;
  /** The cancel of the last preview request, which the final transcript waits for before it asks for the core's one slot. */
  cancelled: Promise<unknown> | null;
  failed: boolean;
  retryAt: number;
}

interface RetrySlot {
  target: DictationTarget;
  via: "button" | "keys";
  titleAtStart: string | undefined;
  hadSink: boolean;
  pcm: Int16Array;
  languageHint: string | null;
  heard: Session["heard"];
  noticeId: number;
  /** The failure code the pill's `error` field shows while this audio is kept. */
  code: string;
}

let current: Session | null = null;
let retrySlot: RetrySlot | null = null;

export function isDictationActive(): boolean {
  return current !== null;
}

export function getDictationPhase(): DictationPhase {
  return current?.phase ?? "idle";
}

/**
 * True while a recording, a transcription or a retry targets `el` and the element still shows the session's task. The
 * field's mic stays mounted while it is true, even when the field is disabled or read-only (a send in flight), so the pill
 * and a mouse hold's release survive. The run panel's composer is ONE element for every task: after a switch to task B it is
 * still the session's element, but it shows B, so it is not the session's target (no pill, no Escape marker: R2-M3).
 * `shownTaskId` is what the caller's props say the element shows (null: no task); omitted, the element's own
 * `data-dictation-task` is read.
 */
export function isDictationSessionTarget(el: Element | null | undefined, shownTaskId?: string | null): boolean {
  const s = current;
  return el != null && s !== null && (s.target.el as Element) === el && !showsAnotherTask(s.target, shownTaskId);
}

/**
 * Would Escape cancel something? False for a composer that shows another task, and for a transcription whose field or task
 * is out of view: its text is on its way to a draft or a Copy notice, and an Escape meant for a dialog or the panel must not
 * throw it away unseen. A detached transcription whose field is back on the page (the user returned to the task) is
 * cancellable again: its pill is on screen.
 */
export function isDictationCancellable(shownTaskId?: string | null): boolean {
  const s = current;
  if (!s) return false;
  if (showsAnotherTask(s.target, shownTaskId)) return false;
  if (outOfView(s)) return false;
  return true;
}

/** A transcription that was detached and whose field or task is not back on the page: Escape leaves it alone. */
function outOfView(s: Session): boolean {
  return s.phase === "transcribing" && s.detached && !backInView(s);
}

/**
 * Tell the store whether Escape still cancels this session. `s.detached` and the field's presence change on the controller's
 * own clock, with no store write, and the mic carries the Escape marker only while Escape cancels: without this write a mic
 * that rendered before the field went away keeps a marker the run panel yields to (R3-S2). Called after every place that
 * can change either: the tick, and the start of a retry.
 */
function syncOutOfView(s: Session): void {
  if (current === s) setRecordingState({ outOfView: outOfView(s) });
}

/**
 * The session's field is on the page, rendered, still a dictation field and, for a task's composer, the run panel is
 * showing the task again (its sink is registered: the sink is what says the panel shows the task, and Escape must
 * cancel exactly when the pill says so).
 */
function backInView(s: Session): boolean {
  const t = s.target;
  const el = t.el;
  if (!el.isConnected || fieldHidden(el) || fieldRetired(el)) return false;
  return !t.taskId || taskSinks.has(t.taskId);
}

function newSession(target: DictationTarget, via: "button" | "keys", phase: Session["phase"], eventTime?: number): Session {
  const t = deps.now();
  let title: string | undefined;
  try { title = target.taskTitle?.(); } catch { title = undefined; }
  return {
    target,
    via,
    phase,
    titleAtStart: title,
    pressedAt: t,
    pressEventTime: typeof eventTime === "number" && Number.isFinite(eventTime) ? eventTime : undefined,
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
    bgAbort: new AbortController(),
    deadline: null,
    timedOut: false,
    hadSink: Boolean(target.taskId && taskSinks.has(target.taskId)),
    detached: false,
    live: null,
    heard: { text: "", to: 0, language: null },
    waiters: [],
    outcome: false,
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
  try { s.bgAbort.abort(); } catch { /* aborted */ }
  try { s.capture?.cancel(); } catch { /* released */ }
  s.capture = null;
  s.pcm = null;
  if (s.live) {
    stopLiveRequest(s.live);
    // Nothing was placed: the words of the preview come out again (a cancel, a failure kept for Try again, no speech).
    const region = s.live.region;
    s.live.region = null;
    if (region && regionUsable(s, region)) {
      try { restoreLiveRegion(region); } catch { /* the field went away */ }
    }
  }
  resetRecordingState();
  // Audio kept for Try again outlives a session that recorded nothing: the pill's `error` keeps saying so.
  if (retrySlot) setRecordingState({ error: retrySlot.code });
  for (const w of s.waiters.splice(0)) w(s.outcome);
}

/** The session's field can still show its preview: on the page, still a dictation field, still on its task, not detached. */
function regionUsable(s: Session, region: LiveRegion): boolean {
  const el = s.target.el;
  if (s.detached || fieldGone(el) || fieldRetired(el) || showsAnotherTask(s.target)) return false;
  return reconcileLiveRegion(region);
}

function stopLiveRequest(live: Live): void {
  const req = live.request;
  if (!req) return;
  live.request = null;
  if (req.timer !== null) deps.clearTimeout(req.timer);
  try { req.abort.abort(); } catch { /* aborted */ }
  // The core is told too, so its one transcribe slot is free by the time the final transcript asks for it.
  live.cancelled = Promise.resolve()
    .then(() => dictationApi().cancelDictationTranscribe(req.id))
    .catch(() => undefined);
}

/**
 * The preview's region was lost (an edit reached into it, the field was cleared or switched task). The words it showed stay
 * as the user's text, and from now on the preview and the final transcript cover only the audio after them.
 */
function adoptLive(s: Session): void {
  const live = s.live;
  if (!live) return;
  if (live.region && live.shownCovered > live.base) live.adopted = true;
  live.region = null;
  live.base = live.shownCovered;
  live.pieceStart = live.base;
  live.covered = live.base;
  live.committed = "";
  live.current = "";
  live.gen++;
  stopLiveRequest(live);
}

/** Put the preview's text in the field, when the field can take it now. */
function showLive(s: Session): void {
  const live = s.live;
  if (!live || current !== s) return;
  const t = s.target;
  if (s.detached || fieldGone(t.el) || fieldRetired(t.el) || showsAnotherTask(t)) return;
  // A send or save in flight would take the new words with it when it clears the box; a composition owns the caret.
  const keys: Array<string | Element> = [t.el];
  if (t.taskId) keys.push(t.taskId);
  if (t.sinkId) keys.push(t.sinkId);
  if (hasPendingWrite(keys) || isComposingIn(t.el)) return;
  // A lost region gives its words to the user first: what is left to show is only what was heard after them.
  if (live.region && !reconcileLiveRegion(live.region)) adoptLive(s);
  const raw = joinLiveText(live.committed, live.current, t.kind);
  if (!live.region) {
    if (!raw.trim()) return;
    live.region = openLiveRegion(t.el);
  }
  let ok = false;
  try {
    ok = writeLivePreview(live.region, raw, t.kind);
  } catch {
    ok = false;
  }
  if (ok) live.shownCovered = live.covered;
  else adoptLive(s);
}

/**
 * The words of an answer. Noise that comes back as only punctuation or symbols ("." from music that got past the speech detector)
 * is no speech (R6-S4); any letter or digit, in any script, is.
 */
function spokenText(r: { text: string; noSpeech: boolean } | null | undefined): string {
  return r && !r.noSpeech && typeof r.text === "string" && /[\p{L}\p{N}]/u.test(r.text) ? r.text : "";
}

/** Two texts in different languages cannot be compared word by word: the first was misheard, and the newer one stands. */
function anotherLanguage(heard: string | null, next: { text: string; language: string | null }): boolean {
  return next.text !== "" && heard !== null && next.language !== null && heard !== next.language;
}

/** How many words `samples` of audio hold (none when it is negative). */
function wordsIn(samples: number, perSecond = WORDS_PER_SECOND): number {
  return Math.ceil((Math.max(0, samples) / DICTATION_LIMITS.sampleRate) * perSecond);
}

/** Ask for the next preview piece when enough new audio has arrived and no request is out. */
function liveTick(s: Session, now: number): void {
  const live = s.live;
  const capture = s.capture;
  if (!live || !capture || typeof capture.range !== "function" || live.failed || live.request || now < live.retryAt) return;
  const rate = DICTATION_LIMITS.sampleRate;
  const total = Math.floor(capture.seconds() * rate);
  if (total - live.covered < LIVE_STEP_SECONDS * rate) return;
  let pcm = capture.range(live.pieceStart, total);
  let end = live.pieceStart + pcm.length;
  let piece = false;
  if (pcm.length > LIVE_PIECE_SECONDS * rate) {
    const cut = quietestCut(pcm, LIVE_CUT_FROM_SECONDS * rate, pcm.length - rate / 2);
    pcm = pcm.subarray(0, cut);
    end = live.pieceStart + cut;
    piece = true;
  }
  if (pcm.length === 0) return;
  const id = deps.randomId();
  const abort = new AbortController();
  const gen = live.gen;
  const req: NonNullable<Live["request"]> = { id, abort, timer: null };
  req.timer = deps.setTimeout(() => {
    if (live.request !== req) return;
    // Too slow to keep up: the final transcript still comes at the end.
    live.failed = true;
    stopLiveRequest(live);
  }, LIVE_REQUEST_LIMIT_MS);
  live.request = req;
  // A piece after kept words is short at first, too short to detect a language from: it is in theirs until the early detect answers.
  const languageHint = languageFor(s) ?? (live.committed ? live.language : null);
  const body = encodeDictationBody({ requestId: id, languageHint, projectWords: s.target.projectWords ?? [] }, pcm);
  Promise.resolve(dictationApi().transcribeDictation(body, abort.signal)).then(
    (r) => {
      if (current !== s || live.request !== req || live.gen !== gen) return;
      deps.clearTimeout(req.timer);
      live.request = null;
      const text = spokenText(r);
      const language = r?.language ?? null;
      if (
        !anotherLanguage(live.language, { text, language }) &&
        lostWords(live.current, text, { fresh: wordsIn(end - live.covered), beyond: wordsIn(live.covered - end, FAST_WORDS_PER_SECOND) }) > 0
      ) {
        // The words shown stay, as the text of the audio they came from, and the next piece starts where that audio ends.
        live.committed = joinLiveText(live.committed, live.current, s.target.kind);
        live.current = "";
        live.pieceStart = live.covered;
        return;
      }
      if (piece) {
        live.committed = joinLiveText(live.committed, text, s.target.kind);
        live.current = "";
        live.pieceStart = end;
      } else {
        live.current = text;
      }
      live.covered = end;
      if (text) live.language = language;
      showLive(s);
    },
    (e: unknown) => {
      if (current !== s || live.request !== req) return;
      deps.clearTimeout(req.timer);
      live.request = null;
      const code = failureCode(e);
      // A passing refusal is asked again; anything else ends the preview for this recording (the final transcript still comes).
      if (code === "busy" || code === "cancelled" || code === "timeout" || code === "helper-crashed") live.retryAt = deps.now() + LIVE_RETRY_MS;
      else live.failed = true;
    },
  );
}

/**
 * Enter in the session's field, or a click on its Send button, while a recording runs (or is being transcribed): stop, put the
 * final words in the field, and answer whether the Enter or the click may now do what it does (send the message). Answers null when no session of `el` is running,
 * and false when the words did not land in the field (a failure kept for Try again, an Escape, the field gone), so a send
 * never goes out without the words the user just spoke. While still starting there is nothing to wait for: it cancels and
 * answers true.
 */
export function finishDictationForSubmit(el: Element | null | undefined): Promise<boolean> | null {
  const s = current;
  if (!s || !el || (s.target.el as Element) !== el || s.detached || showsAnotherTask(s.target)) return null;
  const done = new Promise<boolean>((resolve) => s.waiters.push(resolve));
  s.pressHeld = false;
  if (s.phase === "starting") {
    s.outcome = true;
    cancelSession(s, "submit");
  } else if (s.phase === "recording") {
    stopRecording(s);
  }
  return done;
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
export function startDictation(target: DictationTarget, via: "button" | "keys", eventTime?: number): void {
  const running = current;
  if (running) {
    if (sameField(running.target, target)) tapDictation(via);
    return;
  }
  if (!isDictationEnabled()) return;
  // The audio kept for Try again stays until a new recording hears its first audio (`onFirstAudio`): a press that
  // starts nothing (model missing, status failure, denied microphone, cancelled while starting) must not destroy it.
  const s = newSession(target, via, "starting", eventTime);
  current = s;
  setRecordingState({
    phase: "starting",
    kind: target.kind,
    targetEl: target.el,
    taskId: target.taskId ?? null,
    via,
    seconds: 0,
    error: retrySlot?.code ?? null,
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
export function releaseDictation(eventTime?: number): void {
  const s = current;
  if (!s || !s.pressHeld) return;
  s.pressHeld = false;
  if (s.phase === "transcribing") return;
  // Press and release both carry the browser's own time stamp: a main thread that stalled between them must not turn a tap into a hold.
  const heldMs =
    s.pressEventTime !== undefined && typeof eventTime === "number" && Number.isFinite(eventTime)
      ? eventTime - s.pressEventTime
      : deps.now() - s.pressedAt;
  if (heldMs < DICTATION_LIMITS.holdMs) return;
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

function cancelSession(s: Session, reason: "escape" | "closed" | "tap" | "release" | "disabled" | "retired" | "submit"): void {
  if (current !== s) return;
  // Every exit of `starting` after the mic opened says why nothing was recorded (R2-M4). The user's own Escape is the one
  // silent exit: they asked for nothing to happen. Before the mic opened there was nothing to hear, so that stays silent too.
  const heardNothing = s.phase === "starting" && s.captureOpenedAt !== null && (reason === "tap" || reason === "release");
  const muted = heardNothing && s.capture?.muted?.() === true;
  if (s.phase === "transcribing") abortTranscription(s);
  finish(s);
  if (reason === "closed") info(TEXT.closed);
  else if (reason === "retired") info(TEXT.retired);
  else if (reason === "disabled") info(TEXT.switchedOff);
  else if (heardNothing) {
    if (muted) sayMuted();
    else info(TEXT.noSpeech);
  }
}

// Dictation switched off in Settings (or the status says so): the mic UI is gone, so a running session must end too,
// or the microphone stays open with no pill and no Stop button. The store tells us on every change; `current` is null
// when idle, and `finish()`'s own reset re-enters here harmlessly.
subscribeDictation(() => {
  const s = current;
  if (s && !isDictationEnabled()) cancelSession(s, "disabled");
});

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
  // The status that just loaded may say dictation is off (the press came before it loaded).
  if (!isDictationEnabled()) {
    cancelSession(s, "disabled");
    return;
  }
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
  // The live transcript needs slices of the audio while it is recorded; a capture that cannot give them gets only the final text.
  if (typeof capture.range === "function") {
    s.live = {
      region: null,
      base: 0,
      pieceStart: 0,
      committed: "",
      current: "",
      covered: 0,
      language: null,
      shownCovered: 0,
      adopted: false,
      gen: 0,
      request: null,
      cancelled: null,
      failed: false,
      retryAt: 0,
    };
  }
  // Loading the model takes 1 to 10 s, so it starts now, while the user speaks (§2.3).
  ignoreRejection(dictationApi().warmDictation(s.bgAbort.signal));
  s.unsub.push(capture.onEnded(() => onCaptureEnded(s)));
  s.unsub.push(capture.onLimit(() => onLimit(s)));
  // A muted track (a hardware switch, the OS) delivers silence: say so instead of recording nothing.
  if (capture.onMuteChange) s.unsub.push(capture.onMuteChange((m) => { if (m && current === s) sayMuted(); }));
  // Already muted when it opened: the track never fires `mute` for that, so say so now instead of looking like a recording.
  if (capture.muted?.() === true) sayMuted();
  s.unsub.push(capture.level.subscribe((v) => { if (current === s) setLevel(v); }));
  // Runs at once when audio already arrived.
  s.unsub.push(capture.onFirstAudio(() => onFirstAudio(s)));
}

function onFirstAudio(s: Session): void {
  if (current !== s || s.phase !== "starting") return;
  // A new recording has begun: only now does the audio kept for Try again go (plan: "until a new recording").
  dropRetry();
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
    stopRecording(s, false);
  }
}

function onLimit(s: Session): void {
  if (current !== s || s.phase !== "recording") return;
  info(TEXT.limit);
  stopRecording(s, false);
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
  syncOutOfView(s);
  const now = deps.now();
  // An edit before or after the preview moves it along; one that reached into it hands its words to the user.
  if (s.live?.region && s.phase === "recording" && !reconcileLiveRegion(s.live.region)) adoptLive(s);

  if (s.phase === "starting") {
    if (s.captureOpenedAt !== null && now - s.captureOpenedAt >= NO_AUDIO_TIMEOUT_MS) {
      // A muted track is the reason the watchdog fires: name it.
      if (s.capture?.muted?.() === true) sayMuted(true);
      else problem(TEXT.couldntStart);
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
      ignoreRejection(dictationApi().warmDictation(s.bgAbort.signal));
    }
    if (seconds >= DICTATION_LIMITS.maxSeconds) {
      onLimit(s);
      if (current !== s) return;
    }
    if (s.phase === "recording") {
      liveTick(s, now);
      // A preview held back by a pending send or a composition goes in once they are over.
      const live = s.live;
      if (live && live.shownCovered < live.covered) showLive(s);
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
  Promise.resolve(dictationApi().detectDictationLanguage(body, s.bgAbort.signal)).then(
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
 * The field stopped being a dictation field while it stays on the page: its primitive no longer renders
 * `data-dictation-kind` (`dictate` became null, the type changed, dictation was switched off). An element we cannot
 * read (no `dataset`) is unknown, not retired.
 */
function fieldRetired(el: Element): boolean {
  const ds = (el as HTMLElement).dataset;
  if (!ds || typeof ds !== "object") return false;
  return !ds["dictationKind"];
}

/**
 * The field is connected but not rendered: no layout box and a `hidden` or `display: none` ancestor (a hidden tab).
 * Only that positive evidence counts: no `getClientRects` or no computed style (a DOM without layout) is unknown.
 */
function fieldHidden(el: Element): boolean {
  try {
    if (typeof el.getClientRects !== "function" || el.getClientRects().length > 0) return false;
    const view = el.ownerDocument?.defaultView;
    if (!view || typeof view.getComputedStyle !== "function") return false;
    for (let n: Element | null = el; n; n = n.parentElement) {
      if ((n as HTMLElement).hidden === true) return true;
      if (view.getComputedStyle(n).display === "none") return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** The element is gone as far as the user is concerned: off the page, or on it but not rendered. */
function fieldGone(el: Element): boolean {
  return !el.isConnected || fieldHidden(el);
}

/**
 * Has the field (or the run panel's task) gone away? §7.2: a task switch or a
 * closed run panel stops and delivers through §7.4; a field that can't take the
 * text any other way cancels with a notice (A4); a field with a registered
 * sink delivers through it. A field that is on the page but no longer a
 * dictation field (`dictate` became null) is not "closed": the words belong to
 * a field that changed meaning, so the session is cancelled with a notice
 * wherever the text could have gone.
 */
function watchTarget(s: Session): void {
  // A detached session stays detached: a transcription that is out of view is delivered by `deliver()`'s rules, and
  // `isDictationCancellable` reads the field's presence live, so returning to the task needs no reset here.
  if (s.detached) return;
  const t = s.target;
  // After the mic opened, the user was waiting for this recording: a session that ends because its field went says so (R2-M4).
  const micOpened = s.captureOpenedAt !== null;
  if (t.el.isConnected && fieldRetired(t.el)) {
    cancelSession(s, s.phase === "starting" && !micOpened ? "tap" : "retired");
    return;
  }
  let gone: boolean;
  let deliverable: boolean;
  if (t.taskId) {
    const sink = taskSinks.has(t.taskId);
    if (sink) s.hadSink = true;
    gone = fieldGone(t.el) || (s.hadSink && !sink);
    deliverable = true;
  } else {
    gone = fieldGone(t.el);
    deliverable = Boolean(t.sinkId && fieldSinks.has(t.sinkId));
  }
  if (!gone) return;
  if (!deliverable) {
    cancelSession(s, s.phase === "starting" && !micOpened ? "tap" : "closed");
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

/**
 * End the recording. `drain` is the user's own stop (release, tap, a detached field): the capture keeps listening
 * for its grace window and flushes its partial block first, so the last word is not cut off (R-M8). The mic ending,
 * the 10-minute cap and a capture without `stopAndDrain` stop at once, as before.
 */
function stopRecording(s: Session, drain = true): void {
  if (current !== s || s.phase !== "recording") return;
  s.phase = "transcribing";
  setRecordingState({ phase: "transcribing" });
  // The transcription brings its own load and its own language detection: no warm-up or early detect still waiting is worth a connection.
  try { s.bgAbort.abort(); } catch { /* aborted */ }
  // Nor is a preview request: the final transcript covers the same audio and needs the core's one slot.
  if (s.live) stopLiveRequest(s.live);
  for (const off of s.unsub.splice(0)) {
    try { off(); } catch { /* gone */ }
  }
  setLevel(0);
  const capture = s.capture;
  if (capture && drain && typeof capture.stopAndDrain === "function") {
    // `s.capture` stays set while draining, so a cancel in the grace window still releases the mic.
    let draining: Promise<Int16Array>;
    try {
      draining = drainCapture(capture);
    } catch {
      draining = Promise.resolve(new Int16Array(0));
    }
    draining.then(
      (pcm) => finishStop(s, pcm),
      () => finishStop(s, new Int16Array(0)),
    );
    return;
  }
  let pcm: Int16Array;
  try {
    pcm = capture ? capture.stop() : new Int16Array(0);
  } catch {
    pcm = new Int16Array(0);
  }
  finishStop(s, pcm);
}

function finishStop(s: Session, pcm: Int16Array): void {
  // Cancelled (Escape, field closed) while the capture drained: `finish()` already released the mic.
  if (current !== s || s.phase !== "transcribing") return;
  // The capture released the mic; drop the reference so `finish()` has nothing left to cancel.
  s.capture = null;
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

/** One request of the final transcript. Answers its words ("" for no speech), or null when the session ended meanwhile, by this request's failure too. */
async function requestFinal(s: Session, pcm: Int16Array, languageHint = languageFor(s)): Promise<{ text: string; language: string | null } | null> {
  const requestId = deps.randomId();
  s.requestId = requestId;
  s.fetchAbort = new AbortController();
  if (s.deadline !== null) deps.clearTimeout(s.deadline);
  s.deadline = deps.setTimeout(() => {
    if (current !== s) return;
    s.timedOut = true;
    abortTranscription(s);
  }, TRANSCRIBE_BASE_MS + (pcm.length / DICTATION_LIMITS.sampleRate) * 1000);
  const body = encodeDictationBody(
    { requestId, languageHint, projectWords: s.target.projectWords ?? [] },
    pcm,
  );
  try {
    const result = await dictationApi().transcribeDictation(body, s.fetchAbort.signal);
    return current === s ? { text: spokenText(result), language: result?.language ?? null } : null;
  } catch (e) {
    if (current === s) transcriptionFailed(s, e);
    return null;
  }
}

async function transcribe(s: Session): Promise<void> {
  let pcm = s.pcm;
  const live = s.live;
  if (live && pcm) {
    // The preview's last request was cancelled at the stop: wait until the core has heard it, so the final transcript
    // finds the one transcribe slot free instead of answering busy.
    if (live.cancelled) {
      await live.cancelled;
      if (current !== s) return;
    }
    if (live.region && !regionUsable(s, live.region)) adoptLive(s);
    // Words kept in the field as the user's own are not transcribed again: the final text covers the audio after them.
    if (live.base > 0) {
      pcm = pcm.subarray(Math.min(live.base, pcm.length));
      s.pcm = pcm;
    }
    s.heard = { text: joinLiveText(live.committed, live.current, s.target.kind), to: Math.min(live.covered - live.base, pcm.length), language: live.language };
  }
  if (!pcm || pcm.length === 0) {
    // Everything heard is already in the field (adopted from the preview): nothing more to say.
    s.outcome = true;
    if (!live?.adopted) info(TEXT.noSpeech);
    finish(s);
    return;
  }
  const final = await requestFinal(s, pcm);
  if (final === null) return;
  let text = final.text;
  const after = pcm.length - s.heard.to;
  if (
    !anotherLanguage(s.heard.language, final) &&
    lostWords(s.heard.text, text, { fresh: wordsIn(after) }) >
    lostWords(text, s.heard.text, { beyond: wordsIn(after, FAST_WORDS_PER_SECOND) })
  ) {
    // The final text wins, except when it lost words the preview had (and more than the preview lost itself): then the
    // preview's words stay, and only the audio after them is transcribed, in their language: a second or two is too little to
    // detect it from.
    const rest = after > 0 ? await requestFinal(s, pcm.subarray(s.heard.to), languageFor(s) ?? s.heard.language) : null;
    if (after > 0 && rest === null) return;
    text = joinLiveText(s.heard.text, rest?.text ?? "", s.target.kind);
  }
  if (!text) {
    // Enter may still send what the box holds. Words adopted from the preview are speech: no "No speech heard" for them.
    s.outcome = true;
    if (!live?.adopted) info(TEXT.noSpeech);
    finish(s);
    return;
  }
  // The final text takes the preview's place. A preview that showed words and was lost while this request ran (the user
  // edited them, a send took them) cannot be replaced: the words go behind Copy rather than in twice.
  let region: LiveRegion | null = null;
  let lostPreview = false;
  if (live?.region) {
    if (regionUsable(s, live.region)) region = live.region;
    else lostPreview = live.shownCovered > live.base;
    live.region = null;
  }
  const delivery = { target: s.target, titleAtStart: s.titleAtStart, hadSink: s.hadSink };
  const waiters = s.waiters.splice(0);
  // The recording is over: free the machine for the next one while the text is placed.
  finish(s);
  const settle = (ok: boolean): void => {
    for (const w of waiters) w(ok);
  };
  if (lostPreview) {
    problem(TEXT.editedMeanwhile, { label: "Copy", type: "copy", text });
    settle(false);
    return;
  }
  deliver(delivery, text, region).then(settle, (err: unknown) => {
    // Whatever went wrong, the words are not lost: they go behind a Copy button.
    console.warn("[agetor] dictation delivery failed", err);
    problem(TEXT.discarded, { label: "Copy", type: "copy", text });
    settle(false);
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
        heard: s.heard,
        noticeId: 0,
        code,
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

/** Transcribe the audio kept after a failure. No-op when nothing is kept; says why when a recording runs or dictation is off. */
export function retryDictation(): void {
  if (current) {
    // A new press is starting or recording: the kept audio stays behind its notice and the button says why it did nothing (R2-N2).
    if (retrySlot) info(TEXT.retryBusy);
    return;
  }
  const slot = retrySlot;
  if (!slot) return;
  // Switched off in Settings: a session started now would be cancelled by the store's own subscriber and take the audio
  // with it. Keep the slot and say so (R2-S3).
  if (!isDictationEnabled()) {
    info(TEXT.retryOff);
    return;
  }
  retrySlot = null;
  dismissNotice(slot.noticeId);
  const s = newSession(slot.target, slot.via, "transcribing");
  s.titleAtStart = slot.titleAtStart;
  s.hadSink = slot.hadSink;
  s.pcm = slot.pcm;
  s.languageHint = slot.languageHint;
  s.heard = slot.heard;
  s.pressHeld = false;
  // Try again after the dialog closed or the field stopped taking dictation: the first tick must not cancel the audio.
  // It goes on to `deliver()`, which places the text or ends in the Copy notice.
  if (fieldGone(slot.target.el) || fieldRetired(slot.target.el)) s.detached = true;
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
  // A store subscriber may have ended the session on that write (dictation switched off in that instant).
  if (current !== s) return;
  syncOutOfView(s);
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
      // The notice carries the words: it goes only once the clipboard has them, and stays (with a visible failure) if it refuses.
      const text = action.text ?? "";
      const failed = (): void => void problem(TEXT.copyFailed);
      try {
        Promise.resolve(navigator.clipboard.writeText(text)).then(() => dismissNotice(notice.id), failed);
      } catch {
        failed();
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
 *  0. a send, save or draft write in flight for this field (its element, its sink id or its task) finishes first (and, for a
 *     tracked submit, so does the React commit of its clear or unmount), so the clear at the end of a send cannot wipe
 *     the words; then the rules below are evaluated. A write still in flight after 10 s ends in Copy, not in a placement
 *     (rules 1 and 2): its clear may yet come
 *  1. the original field is still on the page (and still shows its task): insert at its caret. An IME composition open in it ends first (the
 *     wait runs `COMPOSITION_WAIT_MS` from its last update, `COMPOSITION_MAX_WAIT_MS` at most), so the half-typed word is not frozen; if the
 *     limit ended the wait the words never replace the selection; rules 1 to 4 are evaluated after that wait (R6-S3, R7-S3)
 *  2. a registered sink for the field, or the run panel shows the task: `append`
 *  3. wait for the task's pending draft write, look at 2 again, then `POST /tasks/:id/draft/append`
 *  4. the run panel opened that task while the append ran: `adopt`
 * A transcript reaches a task only through `deliverToTask` (§7.1).
 *
 * `region` is where the live preview stands in the field: rule 1 puts the final text in its place. A preview that cannot be
 * replaced any more (lost while the text waited, or a field that is no longer the place for it) sends the words behind Copy,
 * never to a sink or a draft that already holds the preview's words. Answers true when the words went into the original field.
 */
async function deliver(d: Delivery, text: string, region: LiveRegion | null = null): Promise<boolean> {
  const { target } = d;
  const keys: Array<string | Element> = [target.el];
  if (target.taskId) keys.push(target.taskId);
  if (target.sinkId) keys.push(target.sinkId);
  // Only when something is pending: with nothing in flight the placement below stays synchronous.
  const waitedOut = hasPendingWrite(keys) ? await settleDraftWrites(keys) : false;
  // The 10 s ran out and the submit has not answered: its clear or close may still come and wipe whatever is placed in the
  // box or the run panel's composer now, with no notice (R2-S1). Offer the words behind Copy instead. A task whose panel is
  // not showing it (no sink) still goes to the server's draft below, as before.
  if (waitedOut && (!target.taskId || taskSinks.has(target.taskId))) {
    problem(TEXT.heldTooLong, { label: "Copy", type: "copy", text });
    return false;
  }
  // A field with an open IME composition keeps its half-typed word: wait for the composition to end (with a time limit, so the words
  // always land). Everything below is evaluated after the wait, so the field, its task and its sink are re-checked (R6-S3).
  // The wait runs from the user's last keystroke of the composition. If it ran out with the composition still open, the field's selection
  // belongs to the input method (the clause being converted): the words go in after it, never over it (R7-S3).
  const compositionEnded = !isComposingIn(target.el) || (await waitForCompositionEnd(target.el, COMPOSITION_WAIT_MS, deps, COMPOSITION_MAX_WAIT_MS));
  const stillItsTask = !target.taskId || (taskSinks.has(target.taskId) && !showsAnotherTask(target));
  if (!fieldGone(target.el) && !fieldRetired(target.el) && stillItsTask) {
    let range: { start: number; end: number } | null = null;
    if (region) {
      range = restoreLiveRegion(region);
      if (!range) {
        problem(TEXT.editedMeanwhile, { label: "Copy", type: "copy", text });
        return false;
      }
    }
    const r = insertTranscript(
      target.el,
      target.kind,
      text,
      range ? { range } : compositionEnded ? {} : { replaceSelection: false },
    );
    // Words the field's length limit cut are not lost: the notice's Copy carries the whole transcript.
    if (r.truncated) problem(TEXT.truncated, { label: "Copy", type: "copy", text });
    else if (r.inserted === "") info(TEXT.noSpeech);
    return true;
  }
  if (region) {
    // The preview's words went with the field's text (a draft, a sink's state): adding the final text there would say them twice.
    problem(TEXT.editedMeanwhile, { label: "Copy", type: "copy", text });
    return false;
  }
  const fieldSink = target.sinkId ? fieldSinks.get(target.sinkId) : undefined;
  if (fieldSink) {
    fieldSink(text);
    return false;
  }
  if (target.taskId) {
    await deliverToTask(target.taskId, text, d.titleAtStart, waitedOut);
    return false;
  }
  // The field closed in the moment between the answer and now.
  problem(TEXT.discarded, { label: "Copy", type: "copy", text });
  return false;
}

/** The composer element now renders another task than the session's (it is one long-lived textarea that follows the open task). */
function showsAnotherTask(target: DictationTarget, shownTaskId?: string | null): boolean {
  if (!target.taskId) return false;
  // The caller's own statement of what the element shows (null: nothing) wins over the attribute, which is only committed after a render.
  const shown = shownTaskId !== undefined ? shownTaskId : (target.el as HTMLElement).dataset?.["dictationTask"];
  return typeof shown === "string" && shown !== target.taskId;
}

async function deliverToTask(
  taskId: string,
  text: string,
  titleAtStart: string | undefined,
  alreadyWaitedOut = false,
): Promise<void> {
  const sink = taskSinks.get(taskId);
  if (sink) {
    sink.append(text);
    return;
  }
  // One bounded wait per delivery: a write that never settles has already cost its 10 s.
  if (!alreadyWaitedOut) await settleDraftWrites([taskId]);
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
