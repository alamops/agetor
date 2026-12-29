/**
 * Persisted width for the RunPanel slide-over (user-resizable via the drag
 * handle on the panel's left edge).
 *
 * localStorage rather than the server-side preferences API on purpose — same
 * rationale as `panel-collapse.ts`: pure webview chrome that must resolve
 * *synchronously during the first render*, otherwise the panel paints at the
 * default width and snaps a frame later.
 *
 * Every access is wrapped: `globalThis.localStorage` throws (not returns
 * null) under some privacy/sandbox settings, and `setItem` throws on quota.
 * A storage failure must never take the panel down with it, so the reader
 * falls back to the default and the writer is best-effort.
 */

import { TASKS_PANEL_WIDTH_KEY, type PanelStorage } from "./panel-collapse.ts";

export { TASKS_PANEL_WIDTH_KEY };

/** Storage key for the RunPanel's persisted width (px, integer). */
export const RUN_PANEL_WIDTH_KEY = "agetor:runPanelWidth";

/** Default width when nothing (valid) is persisted. */
export const RUN_PANEL_DEFAULT_WIDTH = 720;

/** Narrowest the user can drag the panel — below this the header buttons
 *  and the composer toolbar start wrapping into unusable layouts. */
export const RUN_PANEL_MIN_WIDTH = 420;

/** Widest the panel may grow, as a fraction of the viewport — the board
 *  behind it must stay visible enough to keep context. Mirrors the CSS
 *  `max-w-[90vw]` backstop on the `<aside>` itself. */
export const RUN_PANEL_MAX_VIEWPORT_FRACTION = 0.9;

function defaultStorage(): PanelStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Clamp a candidate width into the allowed range for the given viewport.
 * The lower bound wins over the upper one when the viewport is so narrow
 * that 90vw < min width — the CSS `max-w-[90vw]` on the panel is what caps
 * the *rendered* width in that degenerate case, so state never goes below
 * the minimum and re-widening the window restores a usable panel.
 */
export function clampPanelWidth(width: number, viewportWidth: number): number {
  if (!Number.isFinite(width)) return RUN_PANEL_DEFAULT_WIDTH;
  const cap = Math.max(
    RUN_PANEL_MIN_WIDTH,
    Math.floor(viewportWidth * RUN_PANEL_MAX_VIEWPORT_FRACTION),
  );
  return Math.min(Math.max(Math.round(width), RUN_PANEL_MIN_WIDTH), cap);
}

/** Read the persisted panel width, clamped for the given viewport. Defaults
 *  to `RUN_PANEL_DEFAULT_WIDTH` (clamped) whenever storage is unavailable,
 *  empty, or holds a non-numeric value. */
export function readPanelWidth(
  viewportWidth: number,
  storage: PanelStorage | null = defaultStorage(),
): number {
  let raw: string | null = null;
  if (storage) {
    try {
      raw = storage.getItem(RUN_PANEL_WIDTH_KEY);
    } catch {
      raw = null;
    }
  }
  const parsed = raw === null ? NaN : Number.parseInt(raw, 10);
  return clampPanelWidth(
    Number.isNaN(parsed) ? RUN_PANEL_DEFAULT_WIDTH : parsed,
    viewportWidth,
  );
}

/** Persist the panel width. Best-effort — a throwing/full storage is
 *  swallowed, the panel just won't remember its width next launch. */
export function writePanelWidth(
  width: number,
  storage: PanelStorage | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(RUN_PANEL_WIDTH_KEY, String(Math.round(width)));
  } catch {
    /* quota / disabled storage — width simply doesn't persist */
  }
}

// ---------------------------------------------------------------------------
// Tasks panel width (resizable by drag and keyboard).
// ---------------------------------------------------------------------------

/** Default width when nothing (valid) is persisted. */
export const TASKS_PANEL_DEFAULT_WIDTH = 352;
/** Narrowest the user can make the panel. */
export const TASKS_PANEL_MIN_WIDTH = 320;
/** Widest the user can make the panel. */
export const TASKS_PANEL_MAX_WIDTH = 560;
/** The rest of the window keeps at least this much room next to the panel. */
export const TASKS_PANEL_MIN_REST = 480;

/**
 * Generic width clamp: inside `[min, max]`, and (when `viewportWidth` is given)
 * no wider than `viewportWidth - minRemaining` so the content next to the
 * panel keeps its room. The lower bound wins on a degenerate viewport, so state
 * never goes below the minimum and re-widening the window restores a usable
 * panel.
 */
export function clampWidth(
  width: number,
  opts: { min: number; max: number; fallback: number; viewportWidth?: number; minRemaining?: number },
): number {
  if (!Number.isFinite(width)) return opts.fallback;
  let cap = opts.max;
  if (opts.viewportWidth !== undefined) cap = Math.min(cap, opts.viewportWidth - (opts.minRemaining ?? 0));
  cap = Math.max(opts.min, cap);
  return Math.min(Math.max(Math.round(width), opts.min), cap);
}

/** Clamp a Tasks panel width for the given viewport. */
export function clampTasksPanelWidth(width: number, viewportWidth: number): number {
  return clampWidth(width, {
    min: TASKS_PANEL_MIN_WIDTH,
    max: TASKS_PANEL_MAX_WIDTH,
    fallback: TASKS_PANEL_DEFAULT_WIDTH,
    viewportWidth,
    minRemaining: TASKS_PANEL_MIN_REST,
  });
}

/** What a key holds as a number, NaN when it holds none. */
function readNumber(key: string, storage: PanelStorage | null): number {
  try {
    return Number.parseInt(storage?.getItem(key) ?? "", 10);
  } catch {
    return NaN;
  }
}

/** Best-effort: a full or closed storage only means that the width is not remembered. */
function writeNumber(key: string, value: number, storage: PanelStorage | null): void {
  try {
    storage?.setItem(key, String(Math.round(value)));
  } catch {
    /* quota / disabled storage */
  }
}

/** Read the persisted Tasks panel width, clamped for the viewport. */
export function readTasksPanelWidth(viewportWidth: number, storage: PanelStorage | null = defaultStorage()): number {
  return clampTasksPanelWidth(readNumber(TASKS_PANEL_WIDTH_KEY, storage), viewportWidth);
}

/** Persist the Tasks panel width. Best-effort. */
export function writeTasksPanelWidth(width: number, storage: PanelStorage | null = defaultStorage()): void {
  writeNumber(TASKS_PANEL_WIDTH_KEY, width, storage);
}

// ---------------------------------------------------------------------------
// A project's conversation beside its browser. The browser takes the rest.
// ---------------------------------------------------------------------------

export const CHAT_BESIDE_BROWSER = { min: 320, max: 1200, fallback: 440 } as const;
const CHAT_WIDTH_KEY = "agetor:projectChatWidth";

/** The terminal below a project. What stands above it keeps `rest`, which grows with the font size. */
export const PROJECT_TERMINAL = { min: 140, max: 1200, fallback: 280, rest: 340 } as const;
const PROJECT_TERMINAL_KEY = "agetor:projectTerminalHeight";

export const clampTerminalHeight = (height: number, windowHeight: number, scale: number): number =>
  clampWidth(height, { ...PROJECT_TERMINAL, viewportWidth: windowHeight, minRemaining: Math.round(PROJECT_TERMINAL.rest * scale) });
export const readTerminalHeight = (storage: PanelStorage | null = defaultStorage()): number => clampWidth(readNumber(PROJECT_TERMINAL_KEY, storage), PROJECT_TERMINAL);
export const writeTerminalHeight = (height: number, storage: PanelStorage | null = defaultStorage()): void => writeNumber(PROJECT_TERMINAL_KEY, height, storage);

export const readChatWidth = (storage: PanelStorage | null = defaultStorage()): number => clampWidth(readNumber(CHAT_WIDTH_KEY, storage), CHAT_BESIDE_BROWSER);
export const writeChatWidth = (width: number, storage: PanelStorage | null = defaultStorage()): void => writeNumber(CHAT_WIDTH_KEY, width, storage);
