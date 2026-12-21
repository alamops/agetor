import { afterEach, beforeEach, expect, test } from "bun:test";
import { keepFocusAtHome } from "./focus-home.ts";

/** As much of a page as the watcher asks for. What a browser does with the focus is proved in e2e. */
class El {
  parentElement: El | null = null;
  children: El[] = [];
  listeners = new Map<string, (e: { target: El }) => void>();
  constructor(readonly name: string, readonly page: Page, readonly home = false) {}
  get ownerDocument() { return this.page; }
  get isConnected(): boolean { return this === this.page.root || (this.parentElement?.isConnected ?? false); }
  hasAttribute(name: string) { return name === "data-focus-home" && this.home; }
  contains(el: El | null): boolean { return el !== null && (el === this || this.children.some((c) => c.contains(el))); }
  add(el: El) { el.parentElement = this; this.children.push(el); return el; }
  addEventListener(type: string, fn: (e: { target: El }) => void) { this.listeners.set(type, fn); }
  removeEventListener(type: string) { this.listeners.delete(type); }
  focus() {
    const { root, activeElement: from } = this.page;
    this.page.activeElement = this;
    if (root.contains(from)) root.listeners.get("focusout")?.({ target: from });
    if (root.contains(this)) root.listeners.get("focusin")?.({ target: this });
  }
  remove() {
    if (this.contains(this.page.activeElement)) this.page.activeElement = this.page.body;
    this.parentElement!.children = this.parentElement!.children.filter((c) => c !== this);
    this.parentElement = null;
    observe();
  }
}
class Page {
  body = new El("body", this);
  activeElement: El = this.body;
  root: El = new El("tab", this);
}

let observe = () => {};
const real = globalThis.MutationObserver;
beforeEach(() => {
  globalThis.MutationObserver = class {
    constructor(fn: () => void) { observe = fn; }
    observe() {}
    disconnect() { observe = () => {}; }
  } as unknown as typeof MutationObserver;
});
afterEach(() => { globalThis.MutationObserver = real; });

function tab() {
  const page = new Page();
  const row = page.root.add(new El("row", page, true));
  const button = row.add(new El("button", page));
  const other = page.root.add(new El("other", page));
  const stop = keepFocusAtHome(page.root as unknown as HTMLElement);
  return { page, row, button, other, stop };
}
const settled = () => Promise.resolve();

test("a button that goes away gives the focus to its row, and the row to the tab", async () => {
  const { page, row, button } = tab();
  button.focus();
  button.remove();
  expect(page.activeElement.name).toBe("row");
  await settled();
  row.remove();
  expect(page.activeElement.name).toBe("tab");
});

test("a row that goes away with its button gives the focus to the tab", () => {
  const { page, row, button } = tab();
  button.focus();
  row.remove();
  expect(page.activeElement.name).toBe("tab");
});

test("the focus is not taken back from where the user put it", async () => {
  const { page, button, other } = tab();
  button.focus();
  other.focus();
  button.remove();
  expect(page.activeElement.name).toBe("other");

  // A press on the empty page: the button it left goes away later.
  const second = tab();
  second.button.focus();
  second.page.body.focus();
  await settled();
  second.button.remove();
  expect(second.page.activeElement.name).toBe("body");
});

test("another window that has the focus keeps it, and nothing is watched after the end", () => {
  const { page, button } = tab();
  const dialog = new El("dialog", page);
  button.focus();
  page.activeElement = dialog;
  button.remove();
  expect(page.activeElement.name).toBe("dialog");

  const ended = tab();
  ended.button.focus();
  ended.stop();
  ended.button.remove();
  expect(ended.page.activeElement.name).toBe("body");
});
