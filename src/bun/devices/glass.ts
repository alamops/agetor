// Between the screen of an iPhone as it is held and its glass, which counts as
// if it stood (docs/architecture/devices.md#ios).

import type { BrowserRect } from "../../shared/browser.ts";
import type { Orientation } from "./serve-sim.ts";

/** Where a point of the turned picture is on the glass, both from 0 to 1. */
export function onUprightGlass(x: number, y: number, orientation: Orientation): { x: number; y: number } {
  switch (orientation) {
    case "portrait":
      return { x, y };
    case "landscape_left":
      return { x: y, y: 1 - x };
    case "portrait_upside_down":
      return { x: 1 - x, y: 1 - y };
    case "landscape_right":
      return { x: 1 - y, y: x };
  }
}

/** The way back, for a box in points, on a device that lies on its side. */
export function fromUprightGlass(r: BrowserRect, { width, height }: { width: number; height: number }, orientation: Orientation): BrowserRect {
  if (orientation === "landscape_left") return { x: width - r.y - r.height, y: r.x, width: r.height, height: r.width };
  if (orientation === "landscape_right") return { x: r.y, y: height - r.x - r.width, width: r.height, height: r.width };
  return r;
}
