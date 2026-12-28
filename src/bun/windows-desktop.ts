import { existsSync } from "node:fs";
import path from "node:path";
import { IS_WINDOWS } from "./platform.ts";
import type { DisplayInfo, Rect } from "./screen-frame.ts";
import type { ThemePreference } from "../shared/types.ts";

/**
 * Windows-specific native desktop fixes for Agetor's frameless Electrobun window:
 *
 *  1. Per-Monitor V2 DPI awareness so high-DPI Windows displays (125%–200%+)
 *     render WebView2 crisply instead of bitmap-stretching a 96-DPI surface.
 *     Window frames are physical pixels from then on, so the default frame is
 *     scaled to keep its size on screen (`scaleWindowsDefaultFrame`).
 *  2. Dark/light Win32 class background brush (`GCLP_HBRBACKGROUND`) on the
 *     top-level HWND and its in-process child containers (`Static`,
 *     `Chrome_WidgetWin_*`) plus `DWMWA_USE_IMMERSIVE_DARK_MODE` to prevent
 *     white flashes on startup and restore from minimize.
 *  3. Applying the bundled `Resources/app.ico` via `WM_SETICON` / `GCLP_HICON`
 *     so the taskbar button and Alt+Tab show Agetor's real icon.
 *  4. Reliable maximize/restore via Win32 `MonitorFromWindow` +
 *     `GetMonitorInfoW` + `SetWindowPos` for `titleBarStyle: "hidden"`
 *     (`WS_POPUP`) windows, where native `win.maximize()` / `win.setFrame()`
 *     is a no-op.
 *
 * Pure geometry helpers live in this file with zero runtime dependency on
 * `bun:ffi` or Win32 DLLs so they can be unit-tested on every OS.
 */

export interface WindowsZoomableWindow {
  frame?: Rect;
  isMaximized(): boolean;
  maximize(): void;
  unmaximize(): void;
}

export interface WindowsZoomResult {
  frame: Rect;
  maximized: boolean;
  savedNormalFrame: Rect | null;
}

const MAXIMIZE_TOLERANCE_PX = 24;
const MIN_SAVABLE_WIDTH = 400;
const MIN_SAVABLE_HEIGHT = 300;
const SWP_NOZORDER = 0x0004;
const SWP_FRAMECHANGED = 0x0020;
const MONITOR_DEFAULTTONEAREST = 2;
const GCLP_HBRBACKGROUND = -10;
const GCLP_HICON = -14;
const GCLP_HICONSM = -34;
const WM_CLOSE = 0x0010;
const WM_SETICON = 0x0080;
const IMAGE_ICON = 1;
const LR_LOADFROMFILE = 0x0010;
const LR_DEFAULTSIZE = 0x0040;
const DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
const DWMWA_BORDER_COLOR = 34;
/** `(HKEY)(LONG)0x80000001`, sign-extended to a pointer. */
const HKEY_CURRENT_USER = -2147483647n;
const RRF_RT_REG_DWORD = 0x00000010;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const WEBVIEW_BACKGROUND_ENV = "WEBVIEW2_DEFAULT_BACKGROUND_COLOR";

/**
 * Whether the window is dark. `auto` follows the Windows app theme, as the webview's `prefers-color-scheme` does; an
 * unreadable theme (`null`) counts as dark, like the boot script in index.html.
 */
export function windowsThemeIsDark(theme: ThemePreference, systemDark: boolean | null): boolean {
  return theme === "dark" || (theme === "auto" && systemDark !== false);
}

/**
 * The default window frame in physical pixels, for the primary display. A DPI-aware process gets no scaling from Windows, so
 * an unscaled 1200×800 window would show only 800×533 points of the UI at 150%.
 */
export function scaleWindowsDefaultFrame(
  frame: Rect,
  displays: ReadonlyArray<DisplayInfo & { scaleFactor?: number }>,
): Rect {
  const display = displays.find((d) => d.isPrimary) ?? displays[0];
  if (!display || display.workArea.width <= 0 || display.workArea.height <= 0) return frame;
  const { workArea } = display;
  const scale = Math.max(1, display.scaleFactor ?? 1);
  const width = Math.min(Math.round(frame.width * scale), workArea.width);
  const height = Math.min(Math.round(frame.height * scale), workArea.height);
  return {
    x: workArea.x + Math.min(Math.round(frame.x * scale), workArea.width - width),
    y: workArea.y + Math.min(Math.round(frame.y * scale), workArea.height - height),
    width,
    height,
  };
}

/**
 * Adjust the target maximize rect when the Windows taskbar is auto-hidden
 * (`workArea === monitor`): leaving 1px along the bottom edge keeps Windows
 * from treating a borderless `WS_POPUP` window as exclusive fullscreen so the
 * auto-hide taskbar can still pop up on hover.
 */
export function effectiveWindowsWorkArea(monitor: Rect, workArea: Rect): Rect {
  const adjusted = { ...workArea };
  if (
    adjusted.x === monitor.x &&
    adjusted.y === monitor.y &&
    adjusted.width === monitor.width &&
    adjusted.height === monitor.height &&
    adjusted.height > 100
  ) {
    adjusted.height -= 1;
  }
  return adjusted;
}

/**
 * Pure state machine for Windows frameless maximize/restore toggling.
 * Exported for unit testing off Windows.
 */
export function computeWindowsZoomFrame(input: {
  current: Rect | null;
  workArea: Rect;
  savedNormalFrame: Rect | null;
  isMaximized: boolean;
}): WindowsZoomResult {
  const { current, workArea, savedNormalFrame, isMaximized } = input;
  const fillsWorkArea =
    current !== null &&
    Math.abs(current.width - workArea.width) <= MAXIMIZE_TOLERANCE_PX &&
    Math.abs(current.height - workArea.height) <= MAXIMIZE_TOLERANCE_PX;
  const coversWorkArea =
    fillsWorkArea &&
    Math.abs(current.x - workArea.x) <= MAXIMIZE_TOLERANCE_PX &&
    Math.abs(current.y - workArea.y) <= MAXIMIZE_TOLERANCE_PX;
  // A maximized window that was dragged keeps its size and still restores. One whose size has changed since (resized, or moved
  // to a display with another work area) is no longer maximized.
  const stillMaximized = isMaximized && (current === null || fillsWorkArea);

  if (stillMaximized || coversWorkArea) {
    const defW = Math.min(workArea.width, 1440, Math.max(960, Math.round(workArea.width * 0.72)));
    const defH = Math.min(workArea.height, 920, Math.max(640, Math.round(workArea.height * 0.76)));
    const restore =
      savedNormalFrame &&
      savedNormalFrame.width >= MIN_SAVABLE_WIDTH &&
      savedNormalFrame.height >= MIN_SAVABLE_HEIGHT
        ? { ...savedNormalFrame }
        : {
            x: workArea.x + Math.round((workArea.width - defW) / 2),
            y: workArea.y + Math.round((workArea.height - defH) / 2),
            width: defW,
            height: defH,
          };
    return {
      frame: restore,
      maximized: false,
      savedNormalFrame,
    };
  }

  // A window that was maximized on another display keeps the frame it had before that, not its full-screen size.
  const nextSaved =
    !isMaximized && current && current.width >= MIN_SAVABLE_WIDTH && current.height >= MIN_SAVABLE_HEIGHT
      ? { ...current }
      : savedNormalFrame;
  return {
    frame: { ...workArea },
    maximized: true,
    savedNormalFrame: nextSaved,
  };
}

/** Locate the bundled Windows `.ico` next to `bin/bun.exe` (`../Resources/app.ico`). */
export function resolveWindowsAppIconPath(execPath: string = process.execPath): string | null {
  if (!execPath) return null;
  const candidate = path.resolve(path.dirname(execPath), "..", "Resources", "app.ico");
  return existsSync(candidate) ? candidate : null;
}

interface Win32Libs {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  user32: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gdi32: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  dwmapi: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  advapi32: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  kernel32: any;
  ptr: typeof import("bun:ffi").ptr;
}

let cachedLibs: Win32Libs | false | null = null;
let cachedDarkBrush = 0n;
let cachedLightBrush = 0n;
let cachedIconBig = 0n;
let cachedIconSmall = 0n;
let cachedIconPath: string | null = null;
let savedNormalFrame: Rect | null = null;
let isCustomMaximized = false;

function loadWin32Libs(): Win32Libs | null {
  if (cachedLibs !== null) return cachedLibs || null;
  if (!IS_WINDOWS) {
    cachedLibs = false;
    return null;
  }
  try {
    // Dynamic require avoids pulling `bun:ffi` when bundled for non-Windows
    // or headless targets.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ffi = import.meta.require("bun:ffi") as typeof import("bun:ffi");
    const { dlopen, FFIType, ptr } = ffi;
    const user32 = dlopen("user32.dll", {
      SetProcessDpiAwarenessContext: { args: [FFIType.i64], returns: FFIType.bool },
      SetProcessDPIAware: { args: [], returns: FFIType.bool },
      FindWindowExW: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.ptr,
      },
      GetWindowThreadProcessId: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u32 },
      IsWindowVisible: { args: [FFIType.ptr], returns: FFIType.bool },
      GetWindowTextW: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      SetClassLongPtrW: { args: [FFIType.ptr, FFIType.i32, FFIType.u64], returns: FFIType.u64 },
      MonitorFromWindow: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
      GetMonitorInfoW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      GetWindowRect: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      SetWindowPos: {
        args: [
          FFIType.ptr,
          FFIType.ptr,
          FFIType.i32,
          FFIType.i32,
          FFIType.i32,
          FFIType.i32,
          FFIType.u32,
        ],
        returns: FFIType.bool,
      },
      LoadImageW: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.i32, FFIType.i32, FFIType.u32],
        returns: FFIType.u64,
      },
      SendMessageW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.u64],
        returns: FFIType.u64,
      },
      PostMessageW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u64, FFIType.u64],
        returns: FFIType.bool,
      },
    });
    const gdi32 = dlopen("gdi32.dll", {
      CreateSolidBrush: { args: [FFIType.u32], returns: FFIType.u64 },
    });
    const dwmapi = dlopen("dwmapi.dll", {
      DwmSetWindowAttribute: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
    });
    const advapi32 = dlopen("advapi32.dll", {
      RegGetValueW: {
        args: [FFIType.i64, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    });
    const kernel32 = dlopen("kernel32.dll", {
      SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    const loaded: Win32Libs = { user32, gdi32, dwmapi, advapi32, kernel32, ptr };
    cachedLibs = loaded;
    return loaded;
  } catch (err) {
    console.warn("[agetor] Windows native window helpers unavailable:", err);
    cachedLibs = false;
    return null;
  }
}

/**
 * Opt the current Windows process into Per-Monitor V2 DPI awareness before any
 * HWND / WebView2 controller is created. Safe no-op off Windows.
 */
export function enableWindowsDpiAwareness(): void {
  const libs = loadWin32Libs();
  if (!libs) return;
  try {
    // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (DPI_AWARENESS_CONTEXT)-4
    const ok = libs.user32.symbols.SetProcessDpiAwarenessContext(-4n);
    if (!ok) {
      libs.user32.symbols.SetProcessDPIAware();
    }
  } catch {
    /* best-effort — may already be set by manifest or appcompat layer */
  }
}

/** The user's Windows app theme, or null when it can't be read. Windows itself treats a missing value as light. */
export function windowsSystemPrefersDark(): boolean | null {
  const libs = loadWin32Libs();
  if (!libs) return null;
  try {
    const key = Buffer.from("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0", "utf16le");
    const name = Buffer.from("AppsUseLightTheme\0", "utf16le");
    const value = new Uint32Array(1);
    const size = new Uint32Array([4]);
    const status = libs.advapi32.symbols.RegGetValueW(
      HKEY_CURRENT_USER,
      libs.ptr(key),
      libs.ptr(name),
      RRF_RT_REG_DWORD,
      null,
      libs.ptr(value),
      libs.ptr(size),
    );
    if (status === ERROR_SUCCESS) return value[0] === 0;
    return status === ERROR_FILE_NOT_FOUND ? false : null;
  } catch {
    return null;
  }
}

/**
 * The color WebView2 paints before the page does. Call it before each window is created. It is set on this process only, not
 * on `process.env`, which every agent and terminal inherits: their own WebView2 programs must not turn dark with ours.
 */
export function setWebviewBackground(dark: boolean): void {
  if (process.env[WEBVIEW_BACKGROUND_ENV]) return; // the user's own choice
  const libs = loadWin32Libs();
  if (!libs) return;
  try {
    const name = Buffer.from(`${WEBVIEW_BACKGROUND_ENV}\0`, "utf16le");
    const value = Buffer.from(`${dark ? "FF09090B" : "FFFFFFFF"}\0`, "utf16le");
    libs.kernel32.symbols.SetEnvironmentVariableW(libs.ptr(name), libs.ptr(value));
  } catch {
    /* best-effort */
  }
}

function findMainWindowHwnd(libs: Win32Libs, title = "Agetor", pid = process.pid): number {
  const pidBuf = new Uint32Array(1);
  const titleBuf = new Uint16Array(64);
  let cur = 0;
  let fallback = 0;
  for (let i = 0; i < 4096; i++) {
    cur = Number(libs.user32.symbols.FindWindowExW(0, cur, 0, 0) ?? 0);
    if (!cur) break;
    libs.user32.symbols.GetWindowThreadProcessId(cur, libs.ptr(pidBuf));
    if (pidBuf[0] === pid && libs.user32.symbols.IsWindowVisible(cur)) {
      const len = Number(libs.user32.symbols.GetWindowTextW(cur, libs.ptr(titleBuf), 64) ?? 0);
      const text = len > 0 ? Buffer.from(titleBuf.buffer, 0, len * 2).toString("utf16le") : "";
      if (text === title) return cur;
      if (!fallback) fallback = cur;
    }
  }
  return fallback;
}

/**
 * Ask every window on the screen that belongs to a process to close, as its close button does, so that the program ends in good
 * order. A signal ends a program at once on Windows. Returns how many were asked; none off Windows.
 */
export function closeWindowsOfProcess(pid: number): number {
  const libs = loadWin32Libs();
  if (!libs) return 0;
  const { user32 } = libs;
  const pidBuf = new Uint32Array(1);
  const found: number[] = [];
  let cur = 0;
  for (let i = 0; i < 4096; i++) {
    cur = Number(user32.symbols.FindWindowExW(0, cur, 0, 0) ?? 0);
    if (!cur) break;
    user32.symbols.GetWindowThreadProcessId(cur, libs.ptr(pidBuf));
    if (pidBuf[0] === pid && user32.symbols.IsWindowVisible(cur)) found.push(cur);
  }
  for (const hwnd of found) user32.symbols.PostMessageW(hwnd, WM_CLOSE, 0n, 0n);
  return found.length;
}

function applyClassBrushRecursive(
  libs: Win32Libs,
  parent: number,
  brush: bigint,
  pid: number,
  depth = 0,
): void {
  if (!parent || depth > 4) return;
  const pidBuf = new Uint32Array(1);
  libs.user32.symbols.GetWindowThreadProcessId(parent, libs.ptr(pidBuf));
  if (pidBuf[0] === pid) {
    try {
      libs.user32.symbols.SetClassLongPtrW(parent, GCLP_HBRBACKGROUND, brush);
    } catch {
      /* best-effort */
    }
  }
  let child = 0;
  for (let i = 0; i < 64; i++) {
    child = Number(libs.user32.symbols.FindWindowExW(parent, child, 0, 0) ?? 0);
    if (!child) break;
    applyClassBrushRecursive(libs, child, brush, pid, depth + 1);
  }
}

function applyWindowIcon(libs: Win32Libs, hwnd: number, iconPath: string | null): void {
  if (!iconPath) return;
  try {
    if (cachedIconPath !== iconPath || !cachedIconBig) {
      const icoBuf = Buffer.from(`${iconPath}\0`, "utf16le");
      cachedIconBig = BigInt(
        libs.user32.symbols.LoadImageW(
          0,
          libs.ptr(icoBuf),
          IMAGE_ICON,
          0,
          0,
          LR_LOADFROMFILE | LR_DEFAULTSIZE,
        ) ?? 0,
      );
      cachedIconSmall =
        BigInt(
          libs.user32.symbols.LoadImageW(0, libs.ptr(icoBuf), IMAGE_ICON, 24, 24, LR_LOADFROMFILE) ??
            0,
        ) || cachedIconBig;
      cachedIconPath = iconPath;
    }
    if (cachedIconBig) {
      libs.user32.symbols.SendMessageW(hwnd, WM_SETICON, 1n, cachedIconBig);
      libs.user32.symbols.SetClassLongPtrW(hwnd, GCLP_HICON, cachedIconBig);
    }
    if (cachedIconSmall) {
      libs.user32.symbols.SendMessageW(hwnd, WM_SETICON, 0n, cachedIconSmall);
      libs.user32.symbols.SetClassLongPtrW(hwnd, GCLP_HICONSM, cachedIconSmall);
    }
  } catch {
    /* best-effort */
  }
}

/**
 * Apply dark/light Win32 surface brush, DWM immersive dark mode, and window
 * `.ico` icon on the active Agetor HWND and its in-process child containers.
 */
export function applyWindowsWindowChrome(opts: {
  dark: boolean;
  title?: string;
  iconPath?: string | null;
}): void {
  const libs = loadWin32Libs();
  if (!libs) return;
  const hwnd = findMainWindowHwnd(libs, opts.title ?? "Agetor");
  if (!hwnd) return;

  let brush: bigint;
  if (opts.dark) {
    if (!cachedDarkBrush) {
      // COLORREF 0x00BBGGRR for #09090B
      cachedDarkBrush = BigInt(libs.gdi32.symbols.CreateSolidBrush(0x000b0909) ?? 0);
    }
    brush = cachedDarkBrush;
  } else {
    if (!cachedLightBrush) {
      cachedLightBrush = BigInt(libs.gdi32.symbols.CreateSolidBrush(0x00ffffff) ?? 0);
    }
    brush = cachedLightBrush;
  }
  if (brush) {
    applyClassBrushRecursive(libs, hwnd, brush, process.pid);
  }

  applyWindowIcon(libs, hwnd, opts.iconPath ?? resolveWindowsAppIconPath());

  try {
    const darkVal = new Int32Array([opts.dark ? 1 : 0]);
    libs.dwmapi.symbols.DwmSetWindowAttribute(
      hwnd,
      DWMWA_USE_IMMERSIVE_DARK_MODE,
      libs.ptr(darkVal),
      4,
    );
    if (opts.dark) {
      const borderCol = new Uint32Array([0x0027272a]);
      libs.dwmapi.symbols.DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, libs.ptr(borderCol), 4);
    }
  } catch {
    /* DWM attributes are Windows 10 1809+ / Windows 11 best-effort */
  }
}

function getWorkAreaForHwnd(libs: Win32Libs, hwnd: number): Rect | null {
  const hMon = Number(libs.user32.symbols.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) ?? 0);
  if (!hMon) return null;
  const mi = new Int32Array(10);
  mi[0] = 40; // sizeof(MONITORINFO)
  if (!libs.user32.symbols.GetMonitorInfoW(hMon, libs.ptr(mi))) return null;
  const monitor: Rect = {
    x: mi[1]!,
    y: mi[2]!,
    width: mi[3]! - mi[1]!,
    height: mi[4]! - mi[2]!,
  };
  const workArea: Rect = {
    x: mi[5]!,
    y: mi[6]!,
    width: mi[7]! - mi[5]!,
    height: mi[8]! - mi[6]!,
  };
  return effectiveWindowsWorkArea(monitor, workArea);
}

function getWindowRectForHwnd(libs: Win32Libs, hwnd: number): Rect | null {
  const r = new Int32Array(4);
  if (!libs.user32.symbols.GetWindowRect(hwnd, libs.ptr(r))) return null;
  return {
    x: r[0]!,
    y: r[1]!,
    width: r[2]! - r[0]!,
    height: r[3]! - r[1]!,
  };
}

/**
 * Toggle maximize/restore for a frameless Windows `BrowserWindow` using Win32
 * `SetWindowPos`, returning the new maximized state.
 */
export function toggleWindowsMaximize(
  win: WindowsZoomableWindow,
  getDisplays?: () => DisplayInfo[],
): boolean {
  const libs = loadWin32Libs();
  const hwnd = libs ? findMainWindowHwnd(libs) : 0;
  if (!libs || !hwnd) {
    if (win.isMaximized()) {
      win.unmaximize();
      return false;
    }
    win.maximize();
    return win.isMaximized();
  }

  const workArea =
    getWorkAreaForHwnd(libs, hwnd) ??
    (() => {
      try {
        const displays = getDisplays?.() ?? [];
        const target = displays.find((d) => d.isPrimary) ?? displays[0];
        return target ? effectiveWindowsWorkArea(target.bounds, target.workArea) : null;
      } catch {
        return null;
      }
    })();

  if (!workArea || workArea.width <= 0 || workArea.height <= 0) {
    return isCustomMaximized;
  }

  const current = getWindowRectForHwnd(libs, hwnd);
  const next = computeWindowsZoomFrame({
    current,
    workArea,
    savedNormalFrame,
    isMaximized: isCustomMaximized,
  });

  libs.user32.symbols.SetWindowPos(
    hwnd,
    0,
    next.frame.x,
    next.frame.y,
    next.frame.width,
    next.frame.height,
    SWP_NOZORDER | SWP_FRAMECHANGED,
  );
  if (win.frame) {
    win.frame = { ...next.frame };
  }
  savedNormalFrame = next.savedNormalFrame;
  isCustomMaximized = next.maximized;
  return next.maximized;
}

/** Reset remembered maximize state when the main window closes. */
export function resetWindowsMaximizeState(): void {
  savedNormalFrame = null;
  isCustomMaximized = false;
}
