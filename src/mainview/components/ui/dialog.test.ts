// The dialog's keyboard rules that need no DOM: where Tab goes when a toast offers an action, where the focus goes when a
// dialog closes, and which dialog the keyboard belongs to after one is asked for again. Escape and the popover marker are in
// e2e (prompt-composer and the dialogs' specs).
import { describe, expect, test } from "bun:test";
import { focusAfterClose, nextTabStop, raiseInStack } from "./dialog.tsx";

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
    expect(nextTabStop(panel, toasts, "first", false)).toBe("middle");
    expect(nextTabStop(panel, toasts, "last", true)).toBe("middle");
  });

  test("with no toast the ring is the dialog alone, as before", () => {
    expect(nextTabStop(panel, [], "last", false)).toBe("first");
    expect(nextTabStop(panel, [], "first", true)).toBe("last");
    expect(nextTabStop(["only"], [], "only", false)).toBe("only");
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
});
