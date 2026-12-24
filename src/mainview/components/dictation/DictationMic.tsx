/**
 * The dictation mic: the button inside a text field, its recording pill, and
 * the pieces the three shared field primitives build on (docs/plans/agetor-whisper.md
 * §3.8, §4.5, §7.5; the engine is `src/mainview/lib/dictation/`).
 *
 * How a screen opts a field in (T10 to T13): pass `dictate` to `Textarea`,
 * `Input` or `SearchInput` (`components/ui/`). Nothing else on a field changes,
 * and a field without `dictate` renders exactly what it did before.
 *
 * Never toggle `dictate` between `undefined` and a value on a mounted field:
 * `undefined` renders the bare element and anything else the wrapper, so the
 * switch REMOUNTS the field and loses caret, focus, IME composition and its
 * ref. A screen that dictates only under some condition passes `null` for the
 * other case (`dictate={cond ? "prose" : null}`): `null` keeps the wrapper and
 * the element, and drops the mic and `data-dictation-kind`.
 *
 *   <Textarea dictate="prose" wrapperClassName="flex-1" ... />
 *   <Input dictate={{ kind: "title", sinkId: "new-task-title" }} ... />
 *   <SearchInput dictate="search" ... />
 *   <Textarea dictate={{ kind: "prose", taskId, projectWords, taskTitle: () => task.title }} ... />
 *
 * `DictateProp` is a field kind (`"prose" | "title" | "search"`) or
 * `DictateOptions` (the kind plus `taskId`, `sinkId`, `projectWords`,
 * `taskTitle`: the same names `DictationTarget` carries). With `dictate`:
 *   - `Textarea` and `Input` sit in a `relative` wrapper `div`; the outer layout
 *     classes the field used to carry (`flex-1`, `h-full`, `col-span-2`, ...)
 *     go in `wrapperClassName`. The field keeps `className` for its own look.
 *   - `SearchInput` already has a bordered wrapper; the mic is its last flex
 *     item, so `wrapperClassName` works as before.
 *   - the field gets `data-dictation-kind`, and every field's current
 *     `DictateOptions` are registered per element (`getDictationFieldOptions`),
 *     which is how Cmd+D on a focused field finds its task id, sink id,
 *     project words and task title (`DictationProvider`).
 *   - the mic is bottom-right inside the box (D12), with right padding so text
 *     never runs under it. A resizable textarea keeps its resize grip free; a
 *     `resize-none` one sits lower in the corner.
 *
 * The mic is not rendered (and the field carries no `data-dictation-kind`)
 * when dictation is off in Settings or `navigator.mediaDevices.getUserMedia`
 * doesn't exist. It is also not rendered while the field is disabled or
 * read-only. Hiding it only removes a sibling: the field element keeps its
 * place in the tree and never remounts. While a session runs in another
 * field, this mic is shown unavailable (disabled, with a title).
 *
 * Exports: DictateProp, DictateOptions, resolveDictate, getDictationFieldOptions,
 * useDictationField, useDictationAvailable, dictationSupported, DictationMic,
 * formatClock, countdownSeconds.
 */
import * as React from "react";
import { Loader2, Mic, Square } from "lucide-react";
import { DICTATION_LIMITS, type DictationFieldKind } from "../../../shared/dictation.ts";
import {
  isDictationActive,
  isDictationCancellable,
  isDictationSessionTarget,
  releaseDictation,
  startDictation,
  tapDictation,
} from "../../lib/dictation/controller.ts";
import {
  getDictationSnapshot,
  shallowEqual,
  subscribeDictation,
  useDictationLevel,
  useDictationSelector,
} from "../../lib/dictation/store.ts";
import { PILL_ATTR } from "../../lib/dictation/escape-layer.ts";
import { isMacPlatform } from "../../lib/platform.ts";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// The prop
// ---------------------------------------------------------------------------

export interface DictateOptions {
  kind: DictationFieldKind;
  /** The task whose draft this field edits (the run panel's composer). */
  taskId?: string;
  /** A `registerSink` id, for a field whose element can vanish (New Task's prompt, a backlog edit). */
  sinkId?: string;
  /** The project's names (repository, branch, @-mentioned files) the model is primed with. */
  projectWords?: string[];
  /** The task's title, read when recording starts, for the "added to <title>'s draft" notice. */
  taskTitle?: () => string | undefined;
}

/** The opt-in prop of `Textarea`, `Input` and `SearchInput`. */
export type DictateProp = DictationFieldKind | DictateOptions;

export function resolveDictate(d: DictateProp | null | undefined): DictateOptions | null {
  if (d === null || d === undefined) return null;
  return typeof d === "string" ? { kind: d } : d;
}

type Field = HTMLTextAreaElement | HTMLInputElement;

// ---------------------------------------------------------------------------
// Field registry (Cmd+D resolves a focused field's options here)
// ---------------------------------------------------------------------------

const registry = new WeakMap<Element, () => DictateOptions | null>();

/** The options of a field a primitive registered, as of its latest render. Null for an unregistered element. */
export function getDictationFieldOptions(el: Element | null | undefined): DictateOptions | null {
  if (!el) return null;
  return registry.get(el)?.() ?? null;
}

/**
 * The field's ref plumbing: one callback ref that keeps the element in the
 * registry (with an accessor, so the options are always the latest render's)
 * and still fills the caller's forwarded ref.
 */
export function useDictationField<T extends Field>(
  forwarded: React.ForwardedRef<T>,
  options: DictateOptions | null,
): { elRef: React.RefObject<T | null>; setRef: (el: T | null) => void } {
  const elRef = React.useRef<T | null>(null);
  const optionsRef = React.useRef(options);
  optionsRef.current = options;
  const setRef = React.useCallback(
    (el: T | null) => {
      const prev = elRef.current;
      if (prev && prev !== el) registry.delete(prev);
      elRef.current = el;
      if (el) registry.set(el, () => optionsRef.current);
      if (typeof forwarded === "function") forwarded(el);
      else if (forwarded) forwarded.current = el;
    },
    [forwarded],
  );
  return { elRef, setRef };
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

/** Whether this window can ask for a microphone at all. */
export function dictationSupported(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

const selectEnabled = (): boolean => getDictationSnapshot().enabled;

/**
 * Dictation is on in Settings and this window can record. Reads only the one
 * flag from the store, so a field never re-renders for the timer or a notice.
 */
/** The words a dictation field's placeholder gains while Space would start voice mode in it (`lib/dictation/shortcut.ts`). */
export const SPACE_TO_TALK = "Space to talk";

/**
 * The placeholder of a field that has the mic: the caller's text plus the Space hint, so an empty field (the only time a
 * placeholder shows, and the only time Space starts dictation) says that Space talks. A field that takes no input
 * (`editable` false) keeps the caller's text. A multi-line placeholder gets the hint on a line of its own; a field with no
 * placeholder gets "Press Space to talk".
 */
export function dictationPlaceholder(placeholder: string | undefined, editable: boolean): string | undefined {
  if (!editable) return placeholder;
  const p = placeholder?.trimEnd() ?? "";
  if (p === "") return `Press ${SPACE_TO_TALK}`;
  if (p.includes("\n")) return `${p}\n${SPACE_TO_TALK}`;
  return `${p} · ${SPACE_TO_TALK}`;
}

export function useDictationAvailable(): boolean {
  const enabled = React.useSyncExternalStore(subscribeDictation, selectEnabled, selectEnabled);
  return enabled && dictationSupported();
}

function subscribeReducedMotion(fn: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
  mq.addEventListener("change", fn);
  return () => mq.removeEventListener("change", fn);
}
function getReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
function usePrefersReducedMotion(): boolean {
  return React.useSyncExternalStore(subscribeReducedMotion, getReducedMotion, () => false);
}

// ---------------------------------------------------------------------------
// Timer
// ---------------------------------------------------------------------------

/** `m:ss`. */
export function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Seconds left when the last minute of the 10-minute limit has begun, else null. */
export function countdownSeconds(seconds: number): number | null {
  const left = DICTATION_LIMITS.maxSeconds - seconds;
  return left <= 60 ? Math.max(0, left) : null;
}

const METER_WEIGHTS = [0.55, 1, 0.8, 0.5] as const;
const STATIC_METER = [35, 65, 50, 35] as const;

function LevelMeter({ reduced }: { reduced: boolean }): React.ReactElement {
  // Subscribed here, not in the mic, so only these four bars repaint ~15 times a second.
  const level = useDictationLevel();
  const eased = Math.sqrt(Math.min(1, Math.max(0, level)));
  return (
    <span aria-hidden className="flex h-3.5 items-center gap-[2px]" data-testid="dictation-level" data-reduced={reduced ? "" : undefined}>
      {METER_WEIGHTS.map((w, i) => (
        <span
          key={i}
          className="w-[3px] rounded-full bg-danger transition-[height] duration-100 motion-reduce:transition-none"
          style={{ height: `${reduced ? STATIC_METER[i] : Math.round(20 + 80 * Math.min(1, eased * w))}%` }}
        />
      ))}
    </span>
  );
}

// ---------------------------------------------------------------------------
// The mic
// ---------------------------------------------------------------------------

/** How long the pill may look like a recording before the mic has delivered anything. */
export const SLOW_START_MS = 400;

/**
 * The pill's body until the first audio: it answers the press at once with the recording look (a still meter, 0:00), since
 * the mic normally opens within a blink. A mic that takes longer (a Bluetooth headset, the macOS permission prompt) must
 * not look like it is listening, so after `SLOW_START_MS` it says "Starting…" until audio arrives.
 */
function StartingStatus({ reduced }: { reduced: boolean }): React.ReactElement {
  const [slow, setSlow] = React.useState(false);
  React.useEffect(() => {
    const t = setTimeout(() => setSlow(true), SLOW_START_MS);
    return () => clearTimeout(t);
  }, []);
  if (slow) return <span className="text-muted-foreground" data-testid="dictation-status">Starting…</span>;
  return (
    <>
      <LevelMeter reduced={reduced} />
      <span aria-hidden data-testid="dictation-opening" className={TIMER_CLASS}>{formatClock(0)}</span>
    </>
  );
}

const TIMER_CLASS = "min-w-[2.25rem] text-center font-medium tabular-nums text-foreground";

export type DictationMicPlacement = "textarea" | "textarea-resizable" | "input" | "inline";

const PLACEMENT: Record<DictationMicPlacement, string> = {
  textarea: "absolute bottom-1.5 right-1.5",
  // The browser's resize grip occupies the corner: sit above it.
  "textarea-resizable": "absolute bottom-4 right-1.5",
  input: "absolute right-1.5 top-1/2 -translate-y-1/2",
  inline: "-mr-1.5 shrink-0",
};

export interface DictationMicProps {
  fieldRef: React.RefObject<Field | null>;
  options: DictateOptions;
  placement: DictationMicPlacement;
  className?: string;
}

/**
 * The button and, while a session runs on this field, its pill (level, timer
 * or countdown, and the button turned Stop). The button element is the same
 * one before, during and after a press: a hold must keep receiving its
 * pointer events while the pill appears around it.
 */
export function DictationMic({ fieldRef, options, placement, className }: DictationMicProps): React.ReactElement {
  // Only the slice this mic shows: the timer ticks every second, and a mic on
  // another field must not re-render for it.
  const rec = useDictationSelector(
    (s) => {
      const r = s.recording;
      const el = fieldRef.current;
      const onElement = r.phase !== "idle" && el !== null && r.targetEl === el;
      // `outOfView` is in the slice because the controller changes it with no other store write: without it this mic would not
      // render again when its field goes away, and its Escape marker would outlive Escape (R3-S2).
      return { phase: r.phase, onElement, seconds: onElement ? r.seconds : 0, sessionTaskId: onElement ? r.taskId : null, outOfView: onElement && r.outOfView };
    },
    shallowEqual,
  );
  const reduced = usePrefersReducedMotion();
  const sessionActive = rec.phase !== "idle";
  // The run panel's composer is one element for every task. After a switch to another task it is still the session's
  // element but shows that other task, so it shows no pill and no Escape marker for this session (R2-M3). The task this
  // render shows is `options.taskId`: the DOM attribute of the same name is only committed after this render.
  const shownTaskId = options.taskId ?? null;
  const shownAnother = rec.sessionTaskId !== null && options.taskId !== undefined && options.taskId !== rec.sessionTaskId;
  const mine = rec.onElement && !shownAnother && (!isDictationActive() || isDictationSessionTarget(fieldRef.current, shownTaskId));
  // The pill is a popover only while Escape cancels this session: the controller's Escape does not take a transcription
  // that is on its way to a draft, and a marker with no cancel behind it makes a dialog unable to close from the keyboard.
  const escapeCancels = mine && !rec.outOfView && (!isDictationActive() || isDictationCancellable(shownTaskId));
  const otherBusy = sessionActive && !mine;
  const transcribing = mine && rec.phase === "transcribing";
  const starting = mine && rec.phase === "starting";
  const recording = mine && rec.phase === "recording";
  const stopMode = starting || recording;

  // A click with no pointer press before it came from the keyboard or an assistive technology (Space, Enter, VoiceOver).
  const pointerPressed = React.useRef(false);
  // This button saw a pointerdown that has not been released yet. The release events (up, cancel, lost capture, a
  // hover-out) belong to the press that started the session, and a session the chord (or another field's pointer)
  // started is not this button's to release: `releaseDictation` does not check who pressed (docs/architecture/dictation.md).
  const pressedHere = React.useRef(false);
  const clearTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => { if (clearTimer.current) clearTimeout(clearTimer.current); }, []);

  /** `eventTime` is the DOM event's `timeStamp`: the controller judges tap against hold on the events' own clock, not on when the handler ran. */
  const press = (eventTime: number): void => {
    const field = fieldRef.current;
    if (!field || transcribing || otherBusy) return;
    startDictation(
      {
        el: field,
        kind: options.kind,
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        ...(options.sinkId !== undefined ? { sinkId: options.sinkId } : {}),
        ...(options.projectWords !== undefined ? { projectWords: options.projectWords } : {}),
        ...(options.taskTitle !== undefined ? { taskTitle: options.taskTitle } : {}),
      },
      "button",
      eventTime,
    );
  };

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // The field keeps focus and its selection: dictation inserts at its caret.
    e.preventDefault();
    // The previous press's "the click that follows is ours" timer must not fire into this one: a quick return to the
    // button would otherwise have its own click read as a keyboard activation, and act twice.
    if (clearTimer.current) {
      clearTimeout(clearTimer.current);
      clearTimer.current = null;
    }
    pointerPressed.current = true;
    pressedHere.current = true;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    press(e.timeStamp);
  };
  const onPointerEnd = (e: React.PointerEvent<HTMLButtonElement>): void => {
    // A pointerup, a hover-out or a lost capture with no pointerdown of this button's own (a right click, a pointer
    // crossing the mic while Cmd+D is held) is none of its business.
    if (!pressedHere.current) return;
    pressedHere.current = false;
    releaseDictation(e.timeStamp);
    if (clearTimer.current) clearTimeout(clearTimer.current);
    // The click that follows a pointerup arrives in the same input task; later than this it was not ours.
    clearTimer.current = setTimeout(() => { pointerPressed.current = false; }, 250);
  };
  const onPointerLeave = (e: React.PointerEvent<HTMLButtonElement>): void => {
    if (!e.currentTarget.hasPointerCapture?.(e.pointerId)) onPointerEnd(e);
  };
  const onClick = (e: React.MouseEvent<HTMLButtonElement>): void => {
    if (pointerPressed.current) {
      pointerPressed.current = false;
      return;
    }
    if (!fieldRef.current || transcribing || otherBusy) return;
    if (mine) {
      tapDictation("button");
      return;
    }
    // A keyboard or VoiceOver activation is a tap: start, and treat the press as already released.
    // One timestamp for both ends: the press is a tap by construction.
    press(e.timeStamp);
    releaseDictation(e.timeStamp);
  };

  const cmd = isMacPlatform() ? "Cmd+D" : "Ctrl+D";
  const label = stopMode ? "Stop dictation" : transcribing ? "Transcribing" : "Dictate";
  const title = otherBusy
    ? "Dictation is already running in another field"
    : stopMode
      ? "Stop dictation (Escape cancels)"
      : transcribing
        ? escapeCancels
          ? "Transcribing (Escape cancels)"
          : "Transcribing"
        : `Dictate (${cmd}, or Space in an empty field)`;
  const left = recording ? countdownSeconds(rec.seconds) : null;
  const warn = left !== null;
  const Icon = transcribing ? Loader2 : stopMode ? Square : Mic;

  return (
    <div
      className={cn(
        PLACEMENT[placement],
        "flex items-center",
        sessionActive && mine && "gap-1.5 rounded-full border border-border bg-background/95 py-0.5 pl-2.5 pr-0.5 text-2xs shadow-sm",
        className,
      )}
      // The recording UI is a popover: the dialog around the field yields Escape to it, and the controller's own Escape cancels the session.
      // `data-dictation-pill` says whose marker this is: the Escape listener looks for any OTHER popover (a layer above the field) and
      // holds this one back for the event when it lets Escape through (`lib/dictation/escape-layer.ts`).
      {...(escapeCancels ? { "data-popover-open": "", "data-popover-keys": "escape-only", [PILL_ATTR]: "" } : {})}
      data-testid={mine ? "dictation-recording" : undefined}
      data-phase={mine ? rec.phase : undefined}
    >
      {mine ? (
        transcribing ? (
          <span className="text-muted-foreground" data-testid="dictation-status">Transcribing…</span>
        ) : starting ? (
          <StartingStatus reduced={reduced} />
        ) : (
          <>
            <LevelMeter reduced={reduced} />
            <span
              data-testid="dictation-timer"
              data-countdown={warn ? "" : undefined}
              role="timer"
              aria-live="off"
              className={cn(TIMER_CLASS, warn && "text-warning")}
            >
              {formatClock(warn ? left : rec.seconds)}
            </span>
            {/* Announced once, when the last minute begins, not every second. */}
            <span className="sr-only" aria-live="polite">{warn ? "One minute left" : "Recording"}</span>
          </>
        )
      ) : null}
      <button
        type="button"
        data-testid="dictation-mic"
        aria-label={label}
        aria-disabled={otherBusy || transcribing || undefined}
        disabled={otherBusy}
        title={title}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onPointerLeave={onPointerLeave}
        onLostPointerCapture={onPointerEnd}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onClick}
        onContextMenu={(e) => e.preventDefault()}
        className={cn(
          "flex size-6 shrink-0 touch-none select-none items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
          stopMode && "bg-danger/10 text-danger hover:bg-danger/20 hover:text-danger",
          transcribing && "cursor-default",
        )}
      >
        <Icon
          aria-hidden
          className={cn("size-3.5", stopMode && "fill-current", transcribing && "animate-spin motion-reduce:animate-none")}
        />
      </button>
    </div>
  );
}
