import { expect, test } from "bun:test";
import { buttonOf, keyMessage, modifiersOf, problemText, shortcutOf, wheelBy } from "./browser-input.ts";

const none = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
const key = (k: string, more: Partial<KeyboardEvent> = {}) => ({ ...none, key: k, code: `Key${k.toUpperCase()}`, keyCode: k.toUpperCase().charCodeAt(0), location: 0, repeat: false, ...more });

test("a letter types, and with Ctrl or Cmd it is a command", () => {
  expect(keyMessage(key("a"), true, true)).toMatchObject({ t: "key", down: true, key: "a", text: "a", modifiers: 0 });
  expect(keyMessage(key("a"), false, true)).toMatchObject({ down: false, text: "" });
  expect(keyMessage(key("a", { metaKey: true }), true, true)).toMatchObject({ text: "", modifiers: 4 });
  expect(keyMessage(key("a", { ctrlKey: true }), true, false)).toMatchObject({ text: "", modifiers: 2 });
  // AltGr on Windows and Linux.
  expect(keyMessage(key("@", { ctrlKey: true, altKey: true }), true, false)).toMatchObject({ text: "@" });
  expect(keyMessage(key("Enter"), true, true)).toMatchObject({ text: "\r" });
  expect(keyMessage(key("ArrowLeft"), true, true)).toMatchObject({ text: "" });
});

test("the browser's own keys follow the system", () => {
  expect(shortcutOf(key("l", { metaKey: true }), true)).toBe("address");
  expect(shortcutOf(key("l", { metaKey: true }), false)).toBeNull();
  expect(shortcutOf(key("L", { ctrlKey: true }), false)).toBe("address");
  expect(shortcutOf(key("c", { metaKey: true }), true)).toBe("copy");
  expect(shortcutOf(key("c", { metaKey: true, shiftKey: true }), true)).toBeNull();
  expect(shortcutOf(key("[", { metaKey: true }), true)).toBe("back");
  expect(shortcutOf(key("ArrowRight", { altKey: true }), false)).toBe("forward");
  // A word further, on a Mac.
  expect(shortcutOf(key("ArrowRight", { altKey: true }), true)).toBeNull();
  for (const k of ["=", "-", "0", "d", "w"]) expect(shortcutOf(key(k, { metaKey: true }), true)).toBe("app");
  // Undo, find and select all belong to the page.
  for (const k of ["z", "f", "a"]) expect(shortcutOf(key(k, { metaKey: true }), true)).toBeNull();
});

test("buttons, modifiers and the wheel", () => {
  expect([0, 1, 2, 3, 4, 9].map(buttonOf)).toEqual(["left", "middle", "right", "back", "forward", "none"]);
  expect(modifiersOf({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true })).toBe(15);
  expect(wheelBy({ deltaX: 0, deltaY: 3, deltaMode: 1 }, 600)).toEqual({ dx: 0, dy: 48 });
  expect(wheelBy({ deltaX: 1, deltaY: 1, deltaMode: 2 }, 600)).toEqual({ dx: 600, dy: 600 });
  expect(wheelBy({ deltaX: 5, deltaY: -7, deltaMode: 0 }, 600)).toEqual({ dx: 5, dy: -7 });
});

test("why a page isn't there, in words", () => {
  expect(problemText({ kind: "load", code: "ERR_CONNECTION_REFUSED" }, "http://localhost:5173/a")).toEqual({
    title: "This page did not load", text: "Nothing answers at localhost:5173. Is its server running?", code: "ERR_CONNECTION_REFUSED",
  });
  expect(problemText({ kind: "load", code: "ERR_ODD" }, "https://shop.example/").text).toBe("shop.example can't be shown.");
  expect(problemText({ kind: "certificate", code: "ERR_CERT_AUTHORITY_INVALID" }, "https://shop.example/").title).toContain("shop.example");
});
