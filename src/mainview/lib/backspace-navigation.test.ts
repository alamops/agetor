import { describe, expect, test } from "bun:test";
import { installBackspaceNavigationGuard, shouldBlockBackspaceNavigation } from "./backspace-navigation.ts";

/** A stand-in element: `closest` matches when the element (or an ancestor)
 *  is one of `inside`. */
function el(tag: string, opts: { inside?: string[]; contentEditable?: boolean } = {}): EventTarget {
  const chain = [tag, ...(opts.inside ?? [])];
  return {
    isContentEditable: opts.contentEditable === true,
    closest: (selector: string) => {
      const parts = selector.split(",").map((s) => s.trim());
      return chain.some((t) => parts.includes(t)) ? {} : null;
    },
  } as unknown as EventTarget;
}

describe("shouldBlockBackspaceNavigation", () => {
  test("blocks Backspace on a button, the body and a canvas node", () => {
    for (const target of [el("button"), el("body"), el("div"), null]) {
      expect(shouldBlockBackspaceNavigation({ key: "Backspace", defaultPrevented: false, target })).toBe(true);
    }
  });

  test("leaves text entry alone: inputs, textareas, selects and contenteditable", () => {
    for (const target of [el("input"), el("textarea"), el("select"), el("span", { inside: ['[contenteditable="true"]'] }), el("div", { contentEditable: true })]) {
      expect(shouldBlockBackspaceNavigation({ key: "Backspace", defaultPrevented: false, target })).toBe(false);
    }
  });

  test("ignores other keys and a Backspace a handler already took", () => {
    expect(shouldBlockBackspaceNavigation({ key: "Delete", defaultPrevented: false, target: el("button") })).toBe(false);
    expect(shouldBlockBackspaceNavigation({ key: "Backspace", defaultPrevented: true, target: el("button") })).toBe(false);
  });
});

test("the installed guard cancels the default on window and uninstalls cleanly", () => {
  const listeners = new Set<(e: KeyboardEvent) => void>();
  const win = {
    addEventListener: (_: string, fn: (e: KeyboardEvent) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: KeyboardEvent) => void) => listeners.delete(fn),
  } as unknown as Window;
  const uninstall = installBackspaceNavigationGuard(win);
  let prevented = 0;
  const fire = (target: EventTarget) => {
    for (const fn of listeners) {
      fn({ key: "Backspace", defaultPrevented: false, target, preventDefault: () => { prevented += 1; } } as unknown as KeyboardEvent);
    }
  };
  fire(el("button"));
  fire(el("input"));
  expect(prevented).toBe(1);
  uninstall();
  expect(listeners.size).toBe(0);
});
