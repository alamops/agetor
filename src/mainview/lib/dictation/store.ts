/**
 * Module store behind the dictation UI (docs/plans/agetor-whisper.md §3.11,
 * §4 T6). Plain module state, `useSyncExternalStore`-compatible, no React
 * context: the controller writes recording state and notices, `App.tsx`'s
 * single app-event handler feeds model progress through
 * `applyDictationModelEvent` (no new event stream), and T7's components read.
 *
 * Exports
 *   Snapshot:   subscribeDictation(fn), getDictationSnapshot()  (a new object per change, the same one between changes)
 *               useDictation()  the snapshot as a React hook (`useSyncExternalStore`)
 *   Level:      subscribeDictationLevel(fn), getDictationLevel(), useDictationLevel()
 *               the meter updates ~15 times a second, so it has its own channel and
 *               never re-renders a subscriber that only wants the phase
 *   Status:     ensureStatus() (load once, single-flight, null on failure), refreshStatus(),
 *               updateDictationSettings(patch), isDictationEnabled()
 *               every status that lands drops a `downloads` entry stuck on downloading/verifying that the server no longer reports
 *   Models:     applyDictationModelEvent(event), startModelDownload(id), cancelModelDownload(id), removeModel(id)
 *   Setup:      requestDictationSetup(), clearDictationSetupRequest()  (the `setupRequested` flag)
 *   Notices:    pushNotice(n), dismissNotice(id), onNoticeDismissed(fn)
 *   Controller-facing writers: setRecordingState(patch), setLevel(v), resetRecordingState()
 *   Test seams: __setDictationApiForTests(api|null), __resetDictationStoreForTests()
 *
 * `enabled` is true until the status says otherwise, so the mic is visible on
 * the very first paint (D12). T7's provider calls `ensureStatus()` on mount.
 */
import { useMemo, useRef, useSyncExternalStore } from "react";
import type {
  DictationFieldKind,
  DictationModelId,
  DictationSettings,
  DictationStatus,
} from "../../../shared/dictation.ts";
import type { AppEvent } from "../../../shared/types.ts";
import { api as realApi } from "../api.ts";

/** The routes the dictation engine calls: `api` itself in the app, a fake in tests. */
export type DictationApi = Pick<
  typeof realApi,
  | "getDictation"
  | "putDictationSettings"
  | "startDictationModelDownload"
  | "cancelDictationModelDownload"
  | "removeDictationModel"
  | "warmDictation"
  | "detectDictationLanguage"
  | "transcribeDictation"
  | "cancelDictationTranscribe"
  | "openMicrophoneSettings"
  | "appendTaskDraft"
>;

let apiImpl: DictationApi = realApi;
export function dictationApi(): DictationApi {
  return apiImpl;
}
/** Test seam: replace the API client every dictation module calls. `null` restores `api`. */
export function __setDictationApiForTests(api: DictationApi | null): void {
  apiImpl = api ?? realApi;
}

export type DictationPhase = "idle" | "starting" | "recording" | "transcribing";

export type DictationModelEvent = Extract<AppEvent, { type: "dictation_model" }>;

export interface ModelProgress {
  phase: DictationModelEvent["phase"];
  receivedBytes: number;
  totalBytes: number;
  error?: DictationModelEvent["error"];
}

export type NoticeActionType = "copy" | "open-mic-settings" | "retry";

export interface DictationNotice {
  id: number;
  text: string;
  tone: "info" | "error";
  /** One optional button. `copy` carries the text to copy in `text`. */
  action?: { label: string; type: NoticeActionType; text?: string };
  /** A notice with a `ttlMs` removes itself; one without waits for `dismissNotice`. */
  ttlMs?: number;
}

export interface DictationRecordingState {
  phase: DictationPhase;
  /** The field kind being dictated into, or null while idle. */
  kind: DictationFieldKind | null;
  /** The field's element, so a mic can tell whether it is the one recording. */
  targetEl: HTMLTextAreaElement | HTMLInputElement | null;
  /** The task id of the target, when it belongs to a task. */
  taskId: string | null;
  via: "button" | "keys" | null;
  /** Whole seconds recorded; 0 until audio arrives (the timer starts there, §7.7). */
  seconds: number;
  /** Set when the last transcription failed and the audio is kept for Try again. */
  error: string | null;
}

export interface DictationSnapshot {
  /** The last status the core gave; null until the first load succeeds. */
  status: DictationStatus | null;
  statusLoading: boolean;
  /** The last status load failed (the previous status, if any, is kept). */
  statusFailed: boolean;
  /** `settings.enabled` once loaded; true before (the mic is always visible, D12). */
  enabled: boolean;
  /** Model download progress by id, from `dictation_model` events. */
  downloads: Partial<Record<DictationModelId, ModelProgress>>;
  recording: DictationRecordingState;
  notices: readonly DictationNotice[];
  /** The controller asks the UI to open the setup panel (§7.3). The panel clears it when it opens. */
  setupRequested: boolean;
}

const IDLE_RECORDING: DictationRecordingState = {
  phase: "idle",
  kind: null,
  targetEl: null,
  taskId: null,
  via: null,
  seconds: 0,
  error: null,
};

function initial(): DictationSnapshot {
  return {
    status: null,
    statusLoading: false,
    statusFailed: false,
    enabled: true,
    downloads: {},
    recording: IDLE_RECORDING,
    notices: [],
    setupRequested: false,
  };
}

let snapshot: DictationSnapshot = initial();
const listeners = new Set<() => void>();
const levelListeners = new Set<() => void>();
let level = 0;
let nextNoticeId = 1;
const noticeTimers = new Map<number, ReturnType<typeof setTimeout>>();
const dismissHandlers = new Set<(n: DictationNotice) => void>();

function set(next: Partial<DictationSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  for (const fn of [...listeners]) fn();
}

export function subscribeDictation(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getDictationSnapshot(): DictationSnapshot {
  return snapshot;
}

/** The dictation snapshot for a component. Re-renders on every change except the meter's level (`useDictationLevel`). */
export function useDictation(): DictationSnapshot {
  return useSyncExternalStore(subscribeDictation, getDictationSnapshot, getDictationSnapshot);
}

/** Shallow equality of two plain objects (or identical values), for `useDictationSelector`. */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const ka = Object.keys(a) as (keyof T)[];
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.is(a[k], b[k]));
}

/**
 * A `getSnapshot` for `useSyncExternalStore` that returns the previous
 * selection while `isEqual` says the new one is the same, so a component that
 * selects a slice re-renders only when that slice changes.
 */
export function createSelectorReader<T>(
  read: () => DictationSnapshot,
  select: () => ((s: DictationSnapshot) => T),
  isEqual: (a: T, b: T) => boolean,
): () => T {
  let last: { snap: DictationSnapshot; value: T } | null = null;
  return () => {
    const snap = read();
    if (last && last.snap === snap) return last.value;
    const value = select()(snap);
    const stable = last && isEqual(last.value, value) ? last.value : value;
    last = { snap, value: stable };
    return stable;
  };
}

/**
 * Like `useDictation`, for one slice of the snapshot: the component re-renders
 * only when `isEqual` (default `Object.is`) says the selected value changed. The
 * recording timer, for one, ticks the whole snapshot every second.
 */
export function useDictationSelector<T>(
  select: (s: DictationSnapshot) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const selectRef = useRef(select);
  selectRef.current = select;
  const equalRef = useRef(isEqual);
  equalRef.current = isEqual;
  const getSnapshot = useMemo(
    () => createSelectorReader(getDictationSnapshot, () => selectRef.current, (a, b) => equalRef.current(a, b)),
    [],
  );
  return useSyncExternalStore(subscribeDictation, getSnapshot, getSnapshot);
}

export function subscribeDictationLevel(fn: () => void): () => void {
  levelListeners.add(fn);
  return () => levelListeners.delete(fn);
}

export function getDictationLevel(): number {
  return level;
}

export function useDictationLevel(): number {
  return useSyncExternalStore(subscribeDictationLevel, getDictationLevel, getDictationLevel);
}

export function setLevel(v: number): void {
  const next = Math.min(1, Math.max(0, v));
  if (next === level) return;
  level = next;
  for (const fn of [...levelListeners]) fn();
}

export function isDictationEnabled(): boolean {
  return snapshot.enabled;
}

// ---------------------------------------------------------------------------
// Recording state (written by the controller only)
// ---------------------------------------------------------------------------

/** Merge into the recording state. Skips the notification when nothing changed. */
export function setRecordingState(patch: Partial<DictationRecordingState>): void {
  const next = { ...snapshot.recording, ...patch };
  const same = (Object.keys(next) as (keyof DictationRecordingState)[]).every((k) => next[k] === snapshot.recording[k]);
  if (same) return;
  set({ recording: next });
}

export function resetRecordingState(): void {
  setLevel(0);
  setRecordingState({ ...IDLE_RECORDING });
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

let statusInflight: Promise<DictationStatus | null> | null = null;
let statusDirty = false;

/**
 * A download overlay whose last event said `downloading` or `verifying` while
 * the server's own state for that model is neither: the terminal event
 * (`ready`, `failed`, `cancelled`, `removed`) was missed, so the row would sit
 * on its progress bar forever. The server's status wins; the entry is dropped.
 */
function pruneStaleDownloads(
  downloads: DictationSnapshot["downloads"],
  status: DictationStatus,
): DictationSnapshot["downloads"] {
  let next: DictationSnapshot["downloads"] | null = null;
  for (const id of Object.keys(downloads) as DictationModelId[]) {
    const phase = downloads[id]?.phase;
    if (phase !== "downloading" && phase !== "verifying") continue;
    const state = status.models.find((m) => m.id === id)?.state;
    if (state === "downloading" || state === "verifying") continue;
    next ??= { ...downloads };
    delete next[id];
  }
  return next ?? downloads;
}

function applyStatus(status: DictationStatus): void {
  set({
    status,
    statusFailed: false,
    statusLoading: false,
    enabled: status.settings.enabled,
    downloads: pruneStaleDownloads(snapshot.downloads, status),
  });
}

/**
 * Fetch the status, one request at a time. A refresh asked for while one is in
 * flight runs again once it lands, so a change made meanwhile is never missed.
 * A failure keeps the last status (a failed lookup is "unknown", not "no") and
 * answers null.
 */
export function refreshStatus(): Promise<DictationStatus | null> {
  if (statusInflight) {
    statusDirty = true;
    return statusInflight;
  }
  set({ statusLoading: true });
  const run = (): Promise<DictationStatus | null> =>
    dictationApi().getDictation().then(
      (status) => {
        applyStatus(status);
        return status;
      },
      () => {
        set({ statusFailed: true, statusLoading: false });
        return null;
      },
    ).then((result) => {
      if (statusDirty) {
        statusDirty = false;
        return run();
      }
      return result;
    });
  const p = run().finally(() => {
    if (statusInflight === p) statusInflight = null;
  });
  statusInflight = p;
  return p;
}

/** The status, loading it first if it never loaded. Null when it can't be loaded (the caller says so; nothing is guessed). */
export function ensureStatus(): Promise<DictationStatus | null> {
  if (snapshot.status) return Promise.resolve(snapshot.status);
  // A load already running answers this too; only an explicit refresh re-runs it.
  return statusInflight ?? refreshStatus();
}

/** Store new settings through the one writer route and adopt the status it answers. Rejects with the route's error. */
export async function updateDictationSettings(settings: Partial<DictationSettings>): Promise<DictationStatus> {
  const status = await dictationApi().putDictationSettings(settings);
  applyStatus(status);
  return status;
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

const PHASE_TO_STATE = {
  downloading: "downloading",
  verifying: "verifying",
  ready: "ready",
} as const;

/**
 * Fold one `dictation_model` event into the progress map and the status the UI
 * reads. T7's `App.tsx` calls this from the single app event handler. A
 * terminal phase also reloads the status, which is the source of truth for
 * what is on disk (a cancelled download keeps its `.partial`).
 */
export function applyDictationModelEvent(e: DictationModelEvent): void {
  const progress: ModelProgress = {
    phase: e.phase,
    receivedBytes: e.receivedBytes,
    totalBytes: e.totalBytes,
    ...(e.error ? { error: e.error } : {}),
  };
  const downloads = { ...snapshot.downloads, [e.modelId]: progress };
  const status = snapshot.status;
  let nextStatus = status;
  if (status) {
    const state =
      e.phase === "downloading" || e.phase === "verifying" || e.phase === "ready"
        ? PHASE_TO_STATE[e.phase]
        : e.phase === "removed"
          ? "absent"
          : e.receivedBytes > 0 && e.error !== "model-mismatch"
            ? "partial"
            : "absent";
    const receivedBytes = e.phase === "removed" || state === "absent" ? 0 : e.receivedBytes;
    nextStatus = {
      ...status,
      models: status.models.map((m) => (m.id === e.modelId ? { ...m, state, receivedBytes } : m)),
    };
  }
  set({ downloads, status: nextStatus });
  if (e.phase === "ready" || e.phase === "cancelled" || e.phase === "removed" || e.phase === "failed") {
    void refreshStatus();
  }
}

/** Start or resume a download (the Download press, the only thing that downloads, §7.1), then reload the status. */
export async function startModelDownload(id: DictationModelId): Promise<void> {
  await dictationApi().startDictationModelDownload(id);
  void refreshStatus();
}

export async function cancelModelDownload(id: DictationModelId): Promise<void> {
  await dictationApi().cancelDictationModelDownload(id);
  void refreshStatus();
}

export async function removeModel(id: DictationModelId): Promise<void> {
  await dictationApi().removeDictationModel(id);
  void refreshStatus();
}

// ---------------------------------------------------------------------------
// Setup request
// ---------------------------------------------------------------------------

export function requestDictationSetup(): void {
  if (!snapshot.setupRequested) set({ setupRequested: true });
}

export function clearDictationSetupRequest(): void {
  if (snapshot.setupRequested) set({ setupRequested: false });
}

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------

/** Show a notice and answer its id. A notice with `ttlMs` removes itself. */
export function pushNotice(n: Omit<DictationNotice, "id">): number {
  const id = nextNoticeId++;
  const notice: DictationNotice = { ...n, id };
  set({ notices: [...snapshot.notices, notice] });
  if (n.ttlMs !== undefined) {
    noticeTimers.set(id, setTimeout(() => dismissNotice(id), n.ttlMs));
  }
  return id;
}

/** Remove a notice (a button press, its timer, or the UI closing it) and tell the controller, which drops audio kept for a Try again. */
export function dismissNotice(id: number): void {
  const found = snapshot.notices.find((n) => n.id === id);
  if (!found) return;
  const timer = noticeTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    noticeTimers.delete(id);
  }
  set({ notices: snapshot.notices.filter((n) => n.id !== id) });
  for (const fn of [...dismissHandlers]) fn(found);
}

/** The controller listens here to forget retry audio when its notice goes away. */
export function onNoticeDismissed(fn: (n: DictationNotice) => void): () => void {
  dismissHandlers.add(fn);
  return () => dismissHandlers.delete(fn);
}

/** Test seam: back to a fresh store. Listeners and dismiss handlers stay (the controller registers once at import). */
export function __resetDictationStoreForTests(): void {
  for (const t of noticeTimers.values()) clearTimeout(t);
  noticeTimers.clear();
  statusInflight = null;
  statusDirty = false;
  level = 0;
  nextNoticeId = 1;
  snapshot = initial();
  for (const fn of [...listeners]) fn();
}
