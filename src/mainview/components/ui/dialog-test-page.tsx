// Test support: a page for real `Dialog`s under `bun test`, which has no DOM. The dialogs are mounted on the bare host of
// `servers-test-host.ts`, portaled into a stand-in `document.body`, and the few things `Dialog` asks of the page are answered
// here from that tree. What an element that is not rendered does here is what a browser does with it: one under `hidden`, an `inert`
// ancestor or a closed `<details>` takes no focus, and a Tab no listener prevented steps over it, in the order of the whole page.
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { focus, mount, textOf, until, type HostNode, type Screen } from "../claude-ext/servers-test-host.ts";

export type Key = { key: string; shiftKey: boolean; defaultPrevented: boolean; preventDefault(): void };
type Node = HostNode & Record<string, unknown>;

export interface DialogPage {
  /** Presses a key, as the document's listeners get it, then does what a browser does with a Tab none of them prevented. */
  key(name: string, shiftKey?: boolean): Key;
  byId(testId: string): HostNode;
  /** The button whose text is `text`. */
  button(text: string): HostNode;
  /** Puts the focus on an element, as a click or `focus()` would. */
  focusOn(node: HostNode): void;
  /** Takes the focus from what has it, as the browser does when that element goes. */
  blur(): void;
  /** What has the focus. */
  focused(): HostNode | null;
  /** Shows `content` in the page (in the body, as an app's dialogs portal there), and again with what changed. */
  show(content: ReactNode): Promise<void>;
  /** Lets what was scheduled run: renders and their effects. */
  settle(): Promise<void>;
  /** Waits for `holds`, the page answering for what rendered meanwhile. */
  until(what: string, holds: () => boolean): Promise<void>;
  /** How high the overlay holding `node` paints, as a number to compare: by its `z-index`, then by its place in the page. */
  layerOf(node: HostNode): number;
  /** The body's children, in the page's order. */
  /** Every call of an element's `focus`, with what it was asked, whether it took the focus or not. */
  focusCalls: { to: HostNode; options: unknown }[];
  overlays(): readonly unknown[];
  /** Ends the page and gives back the real globals. */
  close(): Promise<void>;
}

function walk(n: HostNode, see: (n: Node) => void): void {
  see(n as Node);
  for (const c of n.children) if ("type" in c) walk(c, see);
}
const CONTROLS = ["button", "input", "select", "textarea"];
/** What the dialog's selector for focusable elements matches, whatever their `tabIndex` and whether they are rendered. */
const focusable = (n: Node): boolean =>
  (CONTROLS.includes(n.type) && !n.props.disabled) || n.props.href !== undefined || n.type === "summary"
  || (typeof n.props.tabIndex === "number" && n.props.tabIndex !== -1);
/** An element's `tabIndex`, as a browser answers it. */
const tabIndexOf = (n: Node): number =>
  typeof n.props.tabIndex === "number" ? n.props.tabIndex : CONTROLS.includes(n.type) || n.props.href !== undefined || n.type === "summary" || n.type === "iframe" ? 0 : -1;

const isRadio = (n: Node): boolean => n.type === "input" && n.props.type === "radio" && typeof n.props.name === "string";
const sameRadios = (a: Node, b: Node): boolean => a !== b && isRadio(a) && isRadio(b) && a.props.name === b.props.name;
/** A radio Tab steps over: the checked one of its group has the stop, or the first when none is checked. */
const otherRadio = (n: Node, order: readonly Node[]): boolean => {
  const group = isRadio(n) ? order.filter((o) => o === n || sameRadios(n, o)) : [];
  return group.length > 0 && (group.find((o) => o.props.checked === true) ?? group[0]) !== n;
};

/**
 * `checkVisibility: false` is a WebKit that has no such method: the page then answers with boxes and computed styles.
 * `tabToButtons: false` is a WebKit on a Mac without "Keyboard navigation": its Tab steps over everything but text fields.
 */
export function openDialogPage({ checkVisibility = true, tabToButtons = true }: { checkVisibility?: boolean; tabToButtons?: boolean } = {}): DialogPage {
  const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const realNode = Object.getOwnPropertyDescriptor(globalThis, "Node");
  const realStyle = Object.getOwnPropertyDescriptor(globalThis, "getComputedStyle");
  const focusCalls: { to: HostNode; options: unknown }[] = [];
  const onKeys = new Set<(e: Key) => void>();
  const onFocusIn = new Set<(e: { target: HostNode; relatedTarget: HostNode | null }) => void>();
  let screen: Screen | null = null;
  // Whatever moves the focus, the document hears of it, as a browser's `focusin` says.
  let focused: HostNode | null = null;
  Object.defineProperty(focus, "on", {
    configurable: true,
    enumerable: true,
    get: () => focused,
    set(to: HostNode | null) {
      const from = focused;
      focused = to;
      if (to !== null && to !== from) {
        dress();
        for (const fn of [...onFocusIn]) fn({ target: to, relatedTarget: from });
      }
    },
  });
  const body = { type: "body", props: {}, children: [], nodeType: 1, style: { overflow: "" } } as unknown as Node;

  /** Every element of the page, in document order. */
  const page = (): Node[] => {
    const all: Node[] = [];
    walk(body, (n) => void (n !== body && all.push(n)));
    return all;
  };
  /** The element a host node is in, as `parentElement` answers: also for a node made after the last `dress`, in an effect. */
  const parentOf = (n: HostNode): HostNode | null => {
    let found: HostNode | null = null;
    walk(body, (p) => void (p.children.includes(n) && (found = p)));
    return found;
  };
  const ancestors = (n: HostNode): HostNode[] => {
    const all: HostNode[] = [];
    for (let at: HostNode | null = n; at; at = parentOf(at)) all.push(at);
    return all;
  };
  const inInert = (n: HostNode): boolean => ancestors(n).some((a) => a.props.inert === true);
  const invisible = (n: HostNode): boolean => ancestors(n).some((a) => (a.props.style as { visibility?: string } | undefined)?.visibility === "hidden");
  /** Not under `hidden`, nor in a closed `<details>` (whose summary is drawn). */
  const hasBox = (n: HostNode): boolean =>
    ancestors(n).every((a, i, all) => a.props.hidden !== true && !(a.type === "details" && a.props.open !== true && i > 0 && all[i - 1]!.type !== "summary"));
  const isRendered = (n: HostNode): boolean => hasBox(n) && !invisible(n);
  const takesFocus = (n: HostNode): boolean => isRendered(n) && !inInert(n);
  /** One Tab of the browser: to the next element of the page in its order, whatever dialog it is in; off the page at its end. */
  const step = (back: boolean): void => {
    const order = page();
    const stops = order.filter((n) => tabIndexOf(n) >= 0 && (tabToButtons || n.type === "input") && !n.props.disabled && takesFocus(n) && (n === focus.on || !otherRadio(n, order)));
    const at = focus.on === null ? (back ? order.length : -1) : order.indexOf(focus.on as Node);
    const from = focus.on as Node | null;
    const next = (back ? [...stops].reverse() : stops).filter((n) => !(from && sameRadios(n, from)))
      .find((n) => (back ? order.indexOf(n) < at : order.indexOf(n) > at));
    focus.on = next ?? null;
  };
  /** Gives every element of the page what `Dialog` calls on one: where it is, what is in it, the focus. */
  const dress = (): void => {
    for (const n of page()) {
      const methods: Record<string, unknown> = {
        focus: (options?: unknown) => {
          focusCalls.push({ to: n, options: options ?? null });
          if (takesFocus(n)) focus.on = n;
        },
        ...(checkVisibility
          ? { checkVisibility: (o?: { visibilityProperty?: boolean }) => hasBox(n) && !(o?.visibilityProperty && invisible(n)) }
          : { getClientRects: () => (hasBox(n) ? [{}] : []) }),
        tabIndex: tabIndexOf(n),
        name: n.props.name ?? "",
        checked: n.props.checked === true,
        closest: (selector: string) => ancestors(n).find((a) => a.props[selector.slice(1, -1)] !== undefined) ?? null,
        matches: (selector: string) => (selector === ":disabled" ? !!n.props.disabled : selector === 'input[type="radio"][name]' && isRadio(n)),
        contains: (other: unknown) => {
          let found = false;
          walk(n, (d) => void (d === other && (found = true)));
          return found;
        },
        querySelectorAll: () => {
          const found: Node[] = [];
          walk(n, (d) => void (d !== n && focusable(d) && found.push(d)));
          return found;
        },
        querySelector: () => null,
      };
      // `servers-test-host` defines some of these on the elements it hands to a ref, not writable: defined again, not assigned.
      for (const [name, value] of Object.entries(methods)) Object.defineProperty(n, name, { configurable: true, writable: true, value });
    }
  };

  Object.assign(body, {
    appendChild: (c: HostNode) => {
      body.children.splice(body.children.indexOf(c), 1);
      body.children.push(c);
    },
    insertBefore: (c: HostNode, at: HostNode) => {
      body.children.splice(body.children.indexOf(c), 1);
      body.children.splice(body.children.indexOf(at), 0, c);
    },
  });
  // A host node is a plain object: what an effect asks of one made after the last `dress` is answered for every one of them, until
  // the page is closed.
  const styles = new WeakMap<object, { zIndex: string }>();
  const styleOf = (n: object): { zIndex: string } => styles.get(n) ?? styles.set(n, { zIndex: "" }).get(n)!;
  const ELEMENT: Record<string, (n: HostNode) => unknown> = {
    parentElement: parentOf,
    style: styleOf,
    // Only `DOCUMENT_POSITION_FOLLOWING`, the one bit `Dialog` reads: `other` comes after this element in the page.
    compareDocumentPosition: (n) => (other: Node) => (page().indexOf(other) > page().indexOf(n as Node) ? 4 : 2),
  };
  for (const [name, answer] of Object.entries(ELEMENT)) {
    Object.defineProperty(Object.prototype, name, {
      configurable: true,
      get(this: object) {
        return Object.hasOwn(this, "props") && Object.hasOwn(this, "children") ? answer(this as HostNode) : undefined;
      },
      // An object of any other kind keeps a property of that name of its own, as without this.
      set(this: object, value: unknown) {
        Object.defineProperty(this, name, { configurable: true, enumerable: true, writable: true, value });
      },
    });
  }
  Object.defineProperty(globalThis, "Node", { configurable: true, writable: true, value: { DOCUMENT_POSITION_FOLLOWING: 4 } });
  Object.defineProperty(globalThis, "getComputedStyle", { configurable: true, writable: true, value: (n: HostNode) => ({ visibility: invisible(n) ? "hidden" : "visible" }) });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      body,
      get activeElement() {
        // The body is what has the focus when nothing does.
        return focus.on ?? body;
      },
      contains: (n: unknown) => n === body || page().includes(n as Node),
      querySelector: () => null,
      // The one thing `Dialog` asks the document for: the buttons of the toasts on screen.
      querySelectorAll: () => page().filter((n) => n.props["data-button"] !== undefined || n.props["data-close-button"] !== undefined),
      addEventListener: (type: string, fn: never) => void (type === "keydown" ? onKeys.add(fn) : type === "focusin" && onFocusIn.add(fn)),
      removeEventListener: (type: string, fn: never) => void (type === "keydown" ? onKeys.delete(fn) : type === "focusin" && onFocusIn.delete(fn)),
    },
  });

  const find = (what: string, matches: (n: Node) => boolean): HostNode => {
    const found = page().find(matches);
    if (!found) throw new Error(`no ${what} in: ${textOf(body)}`);
    return found;
  };

  return {
    key(name, shiftKey = false) {
      dress();
      const e: Key = { key: name, shiftKey, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true) };
      for (const fn of [...onKeys]) fn(e);
      if (name === "Tab" && !e.defaultPrevented) step(shiftKey);
      return e;
    },
    byId: (testId) => find(testId, (n) => n.props["data-testid"] === testId),
    button: (text) => find(`button ${text}`, (n) => n.type === "button" && textOf(n) === text),
    focusOn(node) {
      dress();
      focus.on = node;
    },
    blur: () => void (focus.on = null),
    focusCalls,
    focused: () => focus.on,
    async show(content) {
      const element = <>{createPortal(content, document.body as never)}</>;
      if (screen) await screen.render(element);
      else screen = await mount(element);
      dress();
    },
    async settle() {
      for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      dress();
    },
    async until(what, holds) {
      await until(what, () => {
        dress();
        return holds();
      });
    },
    layerOf(node) {
      dress();
      const at = body.children.findIndex((o) => "type" in o && (o === node || (o as unknown as { contains(n: HostNode): boolean }).contains(node)));
      // The overlays' own class is `z-50`.
      return Number(styleOf(body.children[at]!).zIndex || 50) * 1000 + at;
    },
    overlays: () => [...body.children],
    async close() {
      await screen?.unmount();
      screen = null;
      Object.defineProperty(focus, "on", { configurable: true, enumerable: true, writable: true, value: null });
      if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
      else delete (globalThis as { document?: unknown }).document;
      for (const name of Object.keys(ELEMENT)) delete (Object.prototype as Record<string, unknown>)[name];
      if (realNode) Object.defineProperty(globalThis, "Node", realNode);
      else delete (globalThis as { Node?: unknown }).Node;
      if (realStyle) Object.defineProperty(globalThis, "getComputedStyle", realStyle);
      else delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
    },
  };
}
