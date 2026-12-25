import { expect, test } from "bun:test";
import type { BrowserPin } from "../../shared/browser.ts";
import { pinSpots } from "./page-pins.ts";

const pin = (id: string, x: number, y: number, width: number, height: number): BrowserPin => ({ id, n: 1, by: "Review", what: "it", text: "x", with: null, rect: { x, y, width, height } });
const page = { width: 400, height: 300 };

test("a pin stands on the corner of its element, and never outside the page", () => {
  const at = pinSpots([pin("a", 100, 100, 50, 20), pin("page", 0, 0, 400, 300), pin("low", 10, 295, 50, 40)], page, null);
  expect(at.get("a")!.pin).toEqual({ left: 138, top: 88 });
  expect(at.get("page")!.pin).toEqual({ left: 376, top: 0 });
  expect(at.get("low")!.pin).toEqual({ left: 48, top: 276 });
});

test("two on one element stand side by side", () => {
  const at = pinSpots([pin("a", 100, 100, 50, 20), pin("b", 100, 100, 50, 20), pin("c", 100, 100, 50, 20)], page, null);
  expect(["a", "b", "c"].map((id) => at.get(id)!.pin.left)).toEqual([138, 114, 90]);
});

test("on a page that is drawn smaller, they go with it", () => {
  const { pin: at, box } = pinSpots([pin("a", 100, 100, 50, 20)], page, { left: 30, top: 10, scale: 0.5 }).get("a")!;
  expect(box).toEqual({ left: 80, top: 60, width: 25, height: 10 });
  expect(at).toEqual({ left: 93, top: 48 });
});
