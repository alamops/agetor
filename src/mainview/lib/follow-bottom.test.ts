import { describe, expect, test } from "bun:test";
import { followsBottom, nextFollowTop, sameItems } from "./follow-bottom.ts";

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

describe("nextFollowTop", () => {
  /** Runs scroll events through both functions, as the log does. */
  const scroll = (tops: number[], bottomTop: number) => {
    let following = true;
    let lastScrollTop = bottomTop;
    for (const scrollTop of tops) {
      const at = { fromBottom: bottomTop - scrollTop, scrollTop, lastScrollTop, nearBottomPx: 80 };
      following = followsBottom({ ...at, following, userResize: false });
      lastScrollTop = nextFollowTop({ ...at, following });
    }
    return following;
  };

  test("moving up a pixel or less at a time stops the follow just past the bottom zone", () => {
    expect(scroll(Array.from({ length: 82 }, (_, i) => 999 - i), 1000)).toBe(false);
    expect(scroll(Array.from({ length: 170 }, (_, i) => 999.5 - i / 2), 1000)).toBe(false);
  });

  test("inside the bottom zone it is the current position, also after the content shrank", () => {
    expect(nextFollowTop({ following: true, fromBottom: 0, scrollTop: 400, lastScrollTop: 1000, nearBottomPx: 80 })).toBe(400);
  });

  test("far from the bottom it only moves down with the view", () => {
    const far = { following: true, fromBottom: 5000, lastScrollTop: 1000, nearBottomPx: 80 };
    expect(nextFollowTop({ ...far, scrollTop: 999 })).toBe(1000);
    expect(nextFollowTop({ ...far, scrollTop: 1200 })).toBe(1200);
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
