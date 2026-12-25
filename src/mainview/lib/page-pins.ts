// Where the pins of the comments on a page stand (docs/architecture/browser.md#pinned-comments).

import type { BrowserPin, BrowserRect } from "../../shared/browser.ts";

const PIN = 24;

export interface PinSpot {
  pin: { left: number; top: number };
  box: BrowserBox;
}
interface BrowserBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** At the top right corner of each element, all of it on the page. Several at one corner stand side by side. */
export function pinSpots(pins: readonly BrowserPin[], page: { width: number; height: number }, fit: { left: number; top: number; scale: number } | null): Map<string, PinSpot> {
  const { left: x0, top: y0, scale } = fit ?? { left: 0, top: 0, scale: 1 };
  const [right, bottom] = [x0 + page.width * scale - PIN, y0 + page.height * scale - PIN];
  const out = new Map<string, PinSpot>();
  const taken: { left: number; top: number }[] = [];
  const toPanel = (r: BrowserRect): BrowserBox => ({ left: x0 + r.x * scale, top: y0 + r.y * scale, width: r.width * scale, height: r.height * scale });
  for (const { id, rect } of pins) {
    const box = toPanel(rect);
    const pin = { left: Math.round(Math.max(x0, Math.min(right, box.left + box.width - PIN / 2))), top: Math.round(Math.max(y0, Math.min(bottom, box.top - PIN / 2))) };
    while (pin.left - PIN >= x0 && taken.some((t) => Math.abs(t.left - pin.left) < PIN && Math.abs(t.top - pin.top) < PIN)) pin.left -= PIN;
    taken.push(pin);
    out.set(id, { pin, box });
  }
  return out;
}
