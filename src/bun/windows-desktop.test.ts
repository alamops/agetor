import { describe, expect, test } from "bun:test";
import {
  computeWindowsZoomFrame,
  effectiveWindowsWorkArea,
  scaleWindowsDefaultFrame,
  setWebviewBackground,
  windowsSystemPrefersDark,
  windowsThemeIsDark,
} from "./windows-desktop.ts";

describe("effectiveWindowsWorkArea", () => {
  test("preserves normal workArea when taskbar already trims height", () => {
    const monitor = { x: 0, y: 0, width: 2560, height: 1600 };
    const workArea = { x: 0, y: 0, width: 2560, height: 1528 };
    expect(effectiveWindowsWorkArea(monitor, workArea)).toEqual(workArea);
  });

  test("trims 1px from bottom when taskbar is auto-hidden (workArea === monitor)", () => {
    const monitor = { x: 0, y: 0, width: 2560, height: 1600 };
    expect(effectiveWindowsWorkArea(monitor, monitor)).toEqual({
      x: 0,
      y: 0,
      width: 2560,
      height: 1599,
    });
  });
});

describe("computeWindowsZoomFrame", () => {
  const workArea = { x: 0, y: 0, width: 2560, height: 1599 };

  test("maximizes normal window to workArea and saves previous frame", () => {
    const normal = { x: 120, y: 120, width: 1200, height: 800 };
    const res = computeWindowsZoomFrame({
      current: normal,
      workArea,
      savedNormalFrame: null,
      isMaximized: false,
    });
    expect(res.maximized).toBe(true);
    expect(res.frame).toEqual(workArea);
    expect(res.savedNormalFrame).toEqual(normal);
  });

  test("restores previously saved normal frame on second toggle", () => {
    const normal = { x: 120, y: 120, width: 1200, height: 800 };
    const res = computeWindowsZoomFrame({
      current: workArea,
      workArea,
      savedNormalFrame: normal,
      isMaximized: true,
    });
    expect(res.maximized).toBe(false);
    expect(res.frame).toEqual(normal);
  });

  test("restores to centered default frame when window already fills workArea with no saved frame", () => {
    const res = computeWindowsZoomFrame({
      current: workArea,
      workArea,
      savedNormalFrame: null,
      isMaximized: false,
    });
    expect(res.maximized).toBe(false);
    expect(res.frame.width).toBe(1440);
    expect(res.frame.height).toBe(920);
    expect(res.frame.x).toBe(Math.round((2560 - 1440) / 2));
    expect(res.frame.y).toBe(Math.round((1599 - 920) / 2));
  });

  test("a maximized window that was dragged still restores", () => {
    const normal = { x: 120, y: 120, width: 1200, height: 800 };
    const res = computeWindowsZoomFrame({
      current: { ...workArea, x: 300, y: 200 },
      workArea,
      savedNormalFrame: normal,
      isMaximized: true,
    });
    expect(res.maximized).toBe(false);
    expect(res.frame).toEqual(normal);
  });

  test("a window whose size no longer fills the display maximizes again and keeps its normal frame", () => {
    const normal = { x: 120, y: 120, width: 1200, height: 800 };
    const res = computeWindowsZoomFrame({
      current: { x: 2600, y: 0, width: 1920, height: 1040 },
      workArea,
      savedNormalFrame: normal,
      isMaximized: true,
    });
    expect(res.maximized).toBe(true);
    expect(res.frame).toEqual(workArea);
    expect(res.savedNormalFrame).toEqual(normal);
  });

  test("the default restore size never exceeds a small work area", () => {
    const small = { x: 0, y: 0, width: 800, height: 560 };
    const res = computeWindowsZoomFrame({ current: small, workArea: small, savedNormalFrame: null, isMaximized: false });
    expect(res.frame).toEqual(small);
  });
});

describe("windowsThemeIsDark", () => {
  test("auto follows Windows; an explicit choice does not", () => {
    expect(windowsThemeIsDark("auto", false)).toBe(false);
    expect(windowsThemeIsDark("auto", true)).toBe(true);
    expect(windowsThemeIsDark("auto", null)).toBe(true);
    expect(windowsThemeIsDark("dark", false)).toBe(true);
    expect(windowsThemeIsDark("light", true)).toBe(false);
  });
});

describe("scaleWindowsDefaultFrame", () => {
  const frame = { x: 120, y: 120, width: 1200, height: 800 };
  const display = (width: number, height: number, scaleFactor?: number, isPrimary = true) => ({
    bounds: { x: 0, y: 0, width, height },
    workArea: { x: 0, y: 0, width, height },
    isPrimary,
    scaleFactor,
  });

  test("keeps the window's size on screen at 150%", () => {
    expect(scaleWindowsDefaultFrame(frame, [display(2560, 1600, 1.5)])).toEqual({ x: 180, y: 180, width: 1800, height: 1200 });
  });

  test("changes nothing at 100% or without a known display", () => {
    expect(scaleWindowsDefaultFrame(frame, [display(1920, 1080, 1)])).toEqual(frame);
    expect(scaleWindowsDefaultFrame(frame, [])).toEqual(frame);
  });

  test("stays inside a display too small for the scaled size, and uses the primary one", () => {
    const res = scaleWindowsDefaultFrame(frame, [display(3840, 2160, 1, false), display(1920, 1080, 1.5)]);
    expect(res).toEqual({ x: 120, y: 0, width: 1800, height: 1080 });
  });
});

describe.skipIf(process.platform !== "win32")("on Windows", () => {
  test("reads the app theme Windows has stored", () => {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
    const out = Bun.spawnSync(["reg.exe", "query", key, "/v", "AppsUseLightTheme"]).stdout.toString();
    const stored = /AppsUseLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out)?.[1];
    expect(windowsSystemPrefersDark()).toBe(stored !== undefined && Number.parseInt(stored, 16) === 0);
  });

  test("the WebView2 background reaches this process's environment and not process.env", () => {
    const name = "WEBVIEW2_DEFAULT_BACKGROUND_COLOR";
    if (process.env[name]) return;
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const kernel32 = dlopen("kernel32.dll", {
      GetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
      SetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    });
    const wideName = Buffer.from(`${name}\0`, "utf16le");
    const read = () => {
      const buf = Buffer.alloc(64);
      const n = kernel32.symbols.GetEnvironmentVariableW(ptr(wideName), ptr(buf), 32);
      return buf.toString("utf16le", 0, n * 2);
    };
    try {
      setWebviewBackground(true);
      expect(read()).toBe("FF09090B");
      setWebviewBackground(false);
      expect(read()).toBe("FFFFFFFF");
    } finally {
      kernel32.symbols.SetEnvironmentVariableW(ptr(wideName), null);
    }
  });
});
