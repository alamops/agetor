import { describe, expect, test } from "bun:test";
import { computeWindowsZoomFrame, effectiveWindowsWorkArea } from "./windows-desktop.ts";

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
});
