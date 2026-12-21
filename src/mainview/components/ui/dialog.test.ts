// The dialog's keyboard rules that need no DOM: where Tab goes when a toast offers an action, where the focus goes when a
// dialog closes, and which dialog the keyboard belongs to after one is asked for again. Escape and the popover marker are in
// e2e (prompt-composer and the dialogs' specs).
import { describe, expect, test } from "bun:test";
import { dialogLayers, focusAfterClose, handOpeners, nextTabStop, placeInStack, raiseInStack } from "./dialog.tsx";

describe("Tab with a toast that offers an action", () => {
  const panel = ["first", "middle", "last"];
  const toasts = ["Undo"];

  test("the toast's button is part of the ring, after the dialog's last element and before its first", () => {
    expect(nextTabStop(panel, toasts, "last", false)).toBe("Undo");
    expect(nextTabStop(panel, toasts, "Undo", false)).toBe("first");
    expect(nextTabStop(panel, toasts, "first", true)).toBe("Undo");
    expect(nextTabStop(panel, toasts, "Undo", true)).toBe("last");
  });

  test("inside the dialog the browser's own order is kept", () => {
    expect(nextTabStop(panel, toasts, "middle", false)).toBeNull();
    expect(nextTabStop(panel, toasts, "middle", true)).toBeNull();
    expect(nextTabStop(panel, toasts, "first", false)).toBeNull();
    expect(nextTabStop(panel, toasts, "last", true)).toBeNull();
  });

  test("with no toast the ring is the dialog alone, as before", () => {
    expect(nextTabStop(panel, [], "last", false)).toBe("first");
    expect(nextTabStop(panel, [], "first", true)).toBe("last");
    expect(nextTabStop(["only"], [], "only", false)).toBe("only");
  });

  // A row the manager put the focus on after Approve, a preview, a heading: in the panel, not in the Tab order. `before` is how
  // many of the panel's tabbable elements come before it.
  test("from inside the panel but not in the Tab order, the browser goes on while there is one in that direction", () => {
    for (const before of [1, 2]) {
      expect(nextTabStop(panel, toasts, "row", false, before)).toBeNull();
      expect(nextTabStop(panel, toasts, "row", true, before)).toBeNull();
    }
    expect(nextTabStop(panel, toasts, "panel", false, 0)).toBeNull();
    expect(nextTabStop(panel, toasts, "row", true, 3)).toBeNull();
  });

  test("from inside the panel at its ends, the ring goes on: the toast after the last, the toast before the first", () => {
    expect(nextTabStop(panel, toasts, "row", false, 3)).toBe("Undo");
    expect(nextTabStop(panel, toasts, "panel", true, 0)).toBe("Undo");
    expect(nextTabStop(panel, [], "row", false, 3)).toBe("first");
    expect(nextTabStop(panel, [], "panel", true, 0)).toBe("last");
    expect(nextTabStop([], toasts, "panel", false, 0)).toBe("Undo");
  });

  test("from outside both, the dialog's first element, or its last one backwards", () => {
    expect(nextTabStop(panel, toasts, null, false)).toBe("first");
    expect(nextTabStop(panel, toasts, "page", true)).toBe("last");
    expect(nextTabStop([], toasts, null, false)).toBe("Undo");
    expect(nextTabStop([], [], null, false)).toBeNull();
  });
});

describe("the focus when a dialog closes", () => {
  const all = (): boolean => true;
  const only = (...there: string[]) => (o: string): boolean => there.includes(o);

  test("goes back to what opened it, when that is still there", () => {
    expect(focusAfterClose({ wasTop: true, openers: ["row"], reachable: all, top: "manager" })).toEqual(["row", "manager"]);
    expect(focusAfterClose({ wasTop: true, openers: ["row"], reachable: all, top: null })).toEqual(["row"]);
  });

  test("goes to the first opener still there, then to the dialog beneath: a toast's button that opened it is gone", () => {
    expect(focusAfterClose({ wasTop: true, openers: ["toast button", "gear"], reachable: only("gear"), top: null })).toEqual(["gear"]);
    expect(focusAfterClose({ wasTop: true, openers: ["toast button"], reachable: only(), top: "manager" })).toEqual(["manager"]);
    expect(focusAfterClose({ wasTop: true, openers: [], reachable: all, top: null })).toEqual([]);
  });

  test("stays with the dialog on top when one beneath it closes", () => {
    expect(focusAfterClose({ wasTop: false, openers: ["row"], reachable: all, top: "quit" })).toEqual([]);
  });

  test("what opened a dialog that closes is kept by the ones still open, in the place of what it held, and once", () => {
    const hand = (theirs: string[], closed: string[], closing: string[], own: string[] = []) =>
      handOpeners(theirs, closed, (o) => closing.includes(o), (o) => own.includes(o));
    // Settings, opened with the gear, closes over or under the manager that was opened from one of its rows.
    expect(hand(["row"], ["gear"], ["row"])).toEqual(["gear"]);
    expect(hand(["row"], ["name", "gear"], ["row"], ["name"])).toEqual(["gear"]);
    // An opener that was not in the closing one comes first; what opened that one is the way back when it is gone.
    expect(hand(["toast button"], ["gear"], ["row"])).toEqual(["toast button", "gear"]);
    expect(hand(["gear"], ["gear"], [])).toEqual(["gear"]);
  });
});

describe("how high the open dialogs paint", () => {
  /** The stack from the bottom up; the page has them in the order of the alphabet. */
  const z = (stack: string): number[] => dialogLayers([...stack], (a, b) => a > b);

  test("in the page's order they share one height; each one brought over a later one puts that one a step down", () => {
    expect(z("abc")).toEqual([50, 50, 50]);
    expect(z("ba")).toEqual([49, 50]);
    expect(z("bca")).toEqual([49, 49, 50]);
    expect(z("cba")).toEqual([48, 49, 50]);
    expect(z("acb")).toEqual([49, 49, 50]);
  });

  test("never as low as the task panel", () => {
    expect(Math.min(...z("zyxwvutsrqponmlkjihgfedcba"))).toBeGreaterThan(40);
  });
});

describe("a dialog asked for again while another is over it", () => {
  test("takes the keyboard; on top already, or not open, nothing moves", () => {
    const stack = ["settings", "manager", "import"];
    expect(raiseInStack(stack, "manager")).toBe(true);
    expect(stack).toEqual(["settings", "import", "manager"]);
    expect(raiseInStack(stack, "manager")).toBe(false);
    expect(raiseInStack(stack, "quit")).toBe(false);
    expect(stack).toEqual(["settings", "import", "manager"]);
  });

  const level = (p: string): number => (p === "quit" ? 2 : p.includes("question") ? 1 : 0);

  test("stays beneath a question and the top layer; the top layer itself goes last", () => {
    const stack = ["manager", "settings", "question", "quit"];
    expect(raiseInStack(stack, "manager", level)).toBe(true);
    expect(stack).toEqual(["settings", "manager", "question", "quit"]);
    expect(raiseInStack(stack, "manager", level)).toBe(false);
    stack.push("confirm");
    expect(raiseInStack(stack, "quit", level)).toBe(true);
    expect(stack).toEqual(["settings", "manager", "question", "confirm", "quit"]);
  });

  test("a question asked again is above the other questions, and beneath the top layer", () => {
    const stack = ["manager", "question", "stack question", "quit"];
    expect(raiseInStack(stack, "question", level)).toBe(true);
    expect(stack).toEqual(["manager", "stack question", "question", "quit"]);
  });

  test("brings the dialogs open in it along, in their order", () => {
    const stack = ["settings", "guide", "manager", "question"];
    const inside = (p: string): boolean => p === "guide";
    expect(raiseInStack(stack, "settings", level, inside)).toBe(true);
    expect(stack).toEqual(["manager", "settings", "guide", "question"]);
    expect(raiseInStack(stack, "settings", level, inside)).toBe(false);
  });

  test("a dialog that opens goes last, or beneath an open question, and a question beneath an open top layer", () => {
    const stack = ["manager"];
    placeInStack(stack, "question", level);
    placeInStack(stack, "settings", level);
    expect(stack).toEqual(["manager", "settings", "question"]);
    placeInStack(stack, "quit", level);
    placeInStack(stack, "late question", level);
    expect(stack).toEqual(["manager", "settings", "question", "late question", "quit"]);
  });
});
