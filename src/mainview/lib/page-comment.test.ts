import { expect, test } from "bun:test";
import { areaBetween, stepOf } from "./page-comment.ts";

test("a press that hardly moved is a click", () => {
  expect(areaBetween({ x: 10, y: 10 }, { x: 13, y: 12 })).toBeNull();
  expect(areaBetween({ x: 50, y: 40 }, { x: 10, y: 60 })).toEqual({ x: 10, y: 40, width: 40, height: 20 });
});

test("the arrows step through the page only by themselves", () => {
  const key = (k: string, more = {}) => stepOf({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...more });
  expect(["ArrowUp", "ArrowDown", "ArrowRight", "ArrowLeft"].map((k) => key(k))).toEqual(["out", "in", "next", "previous"]);
  expect(key("a")).toBeUndefined();
  expect(key("ArrowUp", { metaKey: true })).toBeUndefined();
});
