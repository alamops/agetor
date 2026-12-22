import { describe, expect, test } from "bun:test";
import { followsBottom, sameItems } from "./follow-bottom.ts";

const base = { following: true, fromBottom: 0, scrollTop: 1000, lastScrollTop: 1000, nearBottomPx: 80, userResize: false };

describe("followsBottom", () => {
  test("near the bottom: follows, whatever came before", () => {
    expect(followsBottom({ ...base, following: false, fromBottom: 79 })).toBe(true);
  });

  test("content grew before the pin's own scroll event arrived: keeps following", () => {
    expect(followsBottom({ ...base, fromBottom: 5000 })).toBe(true);
    expect(followsBottom({ ...base, fromBottom: 5000, scrollTop: 999.5 })).toBe(true);
  });

  test("the user moved the view up: stops", () => {
    expect(followsBottom({ ...base, fromBottom: 200, scrollTop: 800 })).toBe(false);
  });

  test("scrolling down through history does not start it before the bottom", () => {
    expect(followsBottom({ ...base, following: false, fromBottom: 200, scrollTop: 1200 })).toBe(false);
  });

  test("growth the user asked for (Show more) is not followed", () => {
    expect(followsBottom({ ...base, fromBottom: 200, userResize: true })).toBe(false);
  });
});

describe("sameItems", () => {
  const a = {}, b = {}, c = {};
  test("compares by identity, order and length", () => {
    expect(sameItems([a, b], [a, b])).toBe(true);
    expect(sameItems([], [])).toBe(true);
    expect(sameItems([a, b], [b, a])).toBe(false);
    expect(sameItems([a, b], [a, b, c])).toBe(false);
    expect(sameItems([a, b], [c, b])).toBe(false);
  });
});
