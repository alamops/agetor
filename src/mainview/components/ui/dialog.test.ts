// The dialog's keyboard rules that need no DOM: where Tab goes when a toast offers an action, where the focus goes when a
// dialog closes, and which dialog the keyboard belongs to after one is asked for again. Escape and the popover marker are in
// e2e (prompt-composer and the dialogs' specs).
import { describe, expect, test } from "bun:test";
import { focusAfterClose, nextTabStop, placeInStack, raiseInStack } from "./dialog.tsx";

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
  test("goes back to what opened it, when that is still there", () => {
    expect(focusAfterClose({ wasTop: true, trigger: "row", triggerConnected: true, top: "manager" })).toBe("row");
  });

  test("goes to the dialog beneath when what opened it is gone, a toast's button for one", () => {
    expect(focusAfterClose({ wasTop: true, trigger: "toast button", triggerConnected: false, top: "manager" })).toBe("manager");
    expect(focusAfterClose({ wasTop: true, trigger: null, triggerConnected: false, top: null })).toBeNull();
  });

  test("goes to the dialog now on top when what opened it is beneath that dialog", () => {
    // The quit question closes; the replace question that opened beneath it while it was shown is on top now.
    expect(focusAfterClose({ wasTop: true, trigger: "manager row", triggerConnected: true, top: "question", triggerInTop: false })).toBe("question");
    expect(focusAfterClose({ wasTop: true, trigger: "row", triggerConnected: true, top: "manager", triggerInTop: true })).toBe("row");
    expect(focusAfterClose({ wasTop: true, trigger: "row", triggerConnected: true, top: null, triggerInTop: false })).toBe("row");
  });

  test("stays with the dialog on top when one beneath it closes", () => {
    expect(focusAfterClose({ wasTop: false, trigger: "row", triggerConnected: true, top: "quit" })).toBeNull();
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
