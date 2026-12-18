// Test support: a page for real `Dialog`s under `bun test`, which has no DOM. The dialogs are mounted on the bare host of
// `servers-test-host.ts`, portaled into a stand-in `document.body`, and the few things `Dialog` asks of the page are answered
// here from that tree. The same page as `dialog.keys.test.tsx`, for the dialogs built on `Dialog` (the confirm, the quit question).
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { focus, mount, textOf, until, type HostNode, type Screen } from "../claude-ext/servers-test-host.ts";

export type Key = { key: string; shiftKey: boolean; defaultPrevented: boolean; preventDefault(): void };
type Node = HostNode & Record<string, unknown>;

export interface DialogPage {
  /** Presses a key, as the document's listeners get it. */
  key(name: string, shiftKey?: boolean): Key;
  byId(testId: string): HostNode;
  /** The button whose text is `text`. */
  button(text: string): HostNode;
  /** Puts the focus on an element, as a click or `focus()` would. */
  focusOn(node: HostNode): void;
  /** What has the focus. */
  focused(): HostNode | null;
  /** Shows `content` in the page (in the body, as an app's dialogs portal there), and again with what changed. */
  show(content: ReactNode): Promise<void>;
  /** Lets what was scheduled run: renders and their effects. */
  settle(): Promise<void>;
  /** Waits for `holds`, the page answering for what rendered meanwhile. */
  until(what: string, holds: () => boolean): Promise<void>;
  /** Where the overlay holding `node` is among the body's children: a later one paints above. */
  layerOf(node: HostNode): number;
  /** Ends the page and gives back the real globals. */
  close(): Promise<void>;
}

function walk(n: HostNode, see: (n: Node) => void): void {
  see(n as Node);
  for (const c of n.children) if ("type" in c) walk(c, see);
}
const tabbable = (n: Node): boolean =>
  !n.props.disabled && (n.type === "button" || (typeof n.props.tabIndex === "number" && n.props.tabIndex >= 0));

export function openDialogPage(): DialogPage {
  const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const realNode = Object.getOwnPropertyDescriptor(globalThis, "Node");
  const onKeys = new Set<(e: Key) => void>();
  let screen: Screen | null = null;
  focus.on = null;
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
  /** Gives every element of the page what `Dialog` calls on one: where it is, what is in it, the focus. */
  const dress = (): void => {
    for (const n of page()) {
      const methods: Record<string, unknown> = {
        focus: () => void (focus.on = n),
        matches: (selector: string) => selector === ":disabled" && !!n.props.disabled,
        contains: (other: unknown) => {
          let found = false;
          walk(n, (d) => void (d === other && (found = true)));
          return found;
        },
        // Only `DOCUMENT_POSITION_FOLLOWING`, the one bit `Dialog` reads: `other` comes after this element in the page.
        compareDocumentPosition: (other: Node) => (page().indexOf(other) > page().indexOf(n) ? 4 : 2),
        querySelectorAll: () => {
          const found: Node[] = [];
          walk(n, (d) => void (d !== n && tabbable(d) && found.push(d)));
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
  // A host node is a plain object: `parentElement` is answered for every one of them, until the page is closed.
  Object.defineProperty(Object.prototype, "parentElement", {
    configurable: true,
    get(this: object) {
      return "props" in this && "children" in this ? parentOf(this as HostNode) : undefined;
    },
  });
  Object.defineProperty(globalThis, "Node", { configurable: true, writable: true, value: { DOCUMENT_POSITION_FOLLOWING: 4 } });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    writable: true,
    value: {
      body,
      get activeElement() {
        return focus.on;
      },
      contains: (n: unknown) => page().includes(n as Node),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (e: Key) => void) => void (type === "keydown" && onKeys.add(fn)),
      removeEventListener: (type: string, fn: (e: Key) => void) => void (type === "keydown" && onKeys.delete(fn)),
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
      return e;
    },
    byId: (testId) => find(testId, (n) => n.props["data-testid"] === testId),
    button: (text) => find(`button ${text}`, (n) => n.type === "button" && textOf(n) === text),
    focusOn(node) {
      dress();
      focus.on = node;
    },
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
      return body.children.findIndex((o) => "type" in o && (o === node || (o as unknown as { contains(n: HostNode): boolean }).contains(node)));
    },
    async close() {
      await screen?.unmount();
      screen = null;
      if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
      else delete (globalThis as { document?: unknown }).document;
      delete (Object.prototype as { parentElement?: unknown }).parentElement;
      if (realNode) Object.defineProperty(globalThis, "Node", realNode);
      else delete (globalThis as { Node?: unknown }).Node;
    },
  };
}
