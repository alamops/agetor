// The shared dialog's keyboard, through a real `Dialog`: Tab from an element the dialog focused that is not in the Tab order, the
// focus when a dialog and the one it opened close together, and the top layer. `bun test` has no DOM: the dialogs are mounted on
// the bare host of `servers-test-host.ts`, portaled into a stand-in `document.body`, and the few things `Dialog` asks of the page
// are answered here from that tree.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { focus, mount, type HostNode, type Screen } from "../claude-ext/servers-test-host.ts";
import { Dialog } from "./dialog.tsx";

type Key = { key: string; shiftKey: boolean; defaultPrevented: boolean; preventDefault(): void };
type Node = HostNode & Record<string, unknown>;

let body: Node;
let onKeys: Set<(e: Key) => void>;
let screen: Screen | null = null;
const realDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const realNode = Object.getOwnPropertyDescriptor(globalThis, "Node");

function walk(n: HostNode, see: (n: Node) => void): void {
  see(n as Node);
  for (const c of n.children) if ("type" in c) walk(c, see);
}
/** Every element of the page, in document order. */
function page(): Node[] {
  const all: Node[] = [];
  walk(body, (n) => void (n !== body && all.push(n)));
  return all;
}
const tabbable = (n: Node): boolean =>
  !n.props.disabled && (n.type === "button" || (typeof n.props.tabIndex === "number" && n.props.tabIndex >= 0));

/** Gives every element of the page what `Dialog` calls on one: where it is, what is in it, the focus. */
function dress(): void {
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
}

/** The element a host node is in, as `parentElement` answers: also for a node made after the last `dress`, in an effect. */
function parentOf(n: HostNode): HostNode | null {
  let found: HostNode | null = null;
  walk(body, (p) => void (p.children.includes(n) && (found = p)));
  return found;
}

const key = (name: string, shiftKey = false): Key => {
  dress();
  const e: Key = { key: name, shiftKey, defaultPrevented: false, preventDefault: () => void (e.defaultPrevented = true) };
  for (const fn of [...onKeys]) fn(e);
  return e;
};
const byId = (testId: string): Node => {
  const found = page().find((n) => n.props["data-testid"] === testId);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
/** Puts the focus on an element, as a click or `focus()` would. */
const focusOn = (testId: string): void => {
  dress();
  focus.on = byId(testId);
};

beforeEach(() => {
  onKeys = new Set();
  focus.on = null;
  body = { type: "body", props: {}, children: [], nodeType: 1, style: { overflow: "" } } as unknown as Node;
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
  // A host node is a plain object: `parentElement` is answered for every one of them, for as long as the test runs.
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
      get activeElement() { return focus.on; },
      contains: (n: unknown) => page().includes(n as Node),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (e: Key) => void) => void (type === "keydown" && onKeys.add(fn)),
      removeEventListener: (type: string, fn: (e: Key) => void) => void (type === "keydown" && onKeys.delete(fn)),
    },
  });
});
afterEach(async () => {
  await screen?.unmount();
  screen = null;
  if (realDocument) Object.defineProperty(globalThis, "document", realDocument);
  else delete (globalThis as { document?: unknown }).document;
  delete (Object.prototype as { parentElement?: unknown }).parentElement;
  if (realNode) Object.defineProperty(globalThis, "Node", realNode);
  else delete (globalThis as { Node?: unknown }).Node;
});

/** Shows `content` in the page, and again with what changed. */
async function show(content: ReactNode): Promise<void> {
  const element = <>{createPortal(content, document.body as never)}</>;
  if (screen) await screen.render(element);
  else screen = await mount(element);
  dress();
}

describe("Tab from an element the dialog focused that is not in the Tab order", () => {
  /** A manager-like panel: Close, a row that takes the focus after an action, and the row's buttons. */
  const manager = (
    <Dialog open onClose={() => {}}>
      <button type="button" data-testid="close">Close</button>
      <div tabIndex={-1} data-testid="row">
        <span>docs</span>
      </div>
      <button type="button" data-testid="approve">Approve</button>
      <button type="button" data-testid="remove">Remove</button>
    </Dialog>
  );

  test("goes to the next control after it, and Shift+Tab to the one before it, not back to Close", async () => {
    await show(manager);
    focusOn("row");
    key("Tab");
    expect(focus.on).toBe(byId("approve"));
    focusOn("row");
    key("Tab", true);
    expect(focus.on).toBe(byId("close"));
  });

  test("a control in the Tab order keeps the browser's order inside, and the ring at the ends", async () => {
    await show(manager);
    focusOn("approve");
    expect(key("Tab").defaultPrevented).toBe(false);
    focusOn("remove");
    key("Tab");
    expect(focus.on).toBe(byId("close"));
    focusOn("close");
    key("Tab", true);
    expect(focus.on).toBe(byId("remove"));
  });
});

describe("a dialog and the one it opened, closed together", () => {
  const both = (outer: boolean, inner: boolean) => (
    <>
      <button type="button" data-testid="opener">Open</button>
      <Dialog open={outer} onClose={() => {}}>
        <button type="button" data-testid="outer-button">Ask</button>
      </Dialog>
      {/* Opened from the first one but rendered beside it, as the manager's replace question is: React ends the first one's
          effects before this one's. */}
      <Dialog open={inner} onClose={() => {}}>
        <button type="button" data-testid="inner-button">OK</button>
      </Dialog>
    </>
  );

  test("give the focus back to what opened the first one", async () => {
    await show(both(false, false));
    focusOn("opener");
    await show(both(true, false));
    focusOn("outer-button");
    await show(both(true, true));
    focusOn("inner-button");
    await show(both(false, false));
    expect(focus.on).toBe(byId("opener"));
  });

  test("closed one after the other, the inner one gives it to what opened it, then the outer one to its opener", async () => {
    await show(both(false, false));
    focusOn("opener");
    await show(both(true, false));
    focusOn("outer-button");
    await show(both(true, true));
    await show(both(true, false));
    expect(focus.on).toBe(byId("outer-button"));
    await show(both(false, false));
    expect(focus.on).toBe(byId("opener"));
  });
});

describe("the top layer", () => {
  let closed: string[];
  /** A question that starts on its Cancel, as the manager's replace question does. */
  function Other({ open, frontKey }: { open: boolean; frontKey?: number }) {
    const cancel = useRef<HTMLButtonElement>(null);
    return (
      <Dialog open={open} onClose={() => closed.push("other")} frontKey={frontKey} initialFocusRef={cancel}>
        <button type="button" data-testid="other-replace">Replace</button>
        <button ref={cancel} type="button" data-testid="other-cancel">Cancel</button>
      </Dialog>
    );
  }
  const layers = (a: { quit: boolean; other: boolean; otherKey?: number }) => (
    <>
      <button type="button" data-testid="opener">Open</button>
      <Dialog open={a.quit} onClose={() => closed.push("quit")} topLayer>
        <button type="button" data-testid="keep">Keep tasks running</button>
      </Dialog>
      <Other open={a.other} frontKey={a.otherKey} />
    </>
  );
  beforeEach(() => {
    closed = [];
  });
  const overlayOf = (testId: string): HostNode => body.children.find((o) => "type" in o && JSON.stringify(walkIds(o)).includes(testId)) as HostNode;
  const walkIds = (n: HostNode): string[] => {
    const ids: string[] = [];
    walk(n, (d) => void (typeof d.props["data-testid"] === "string" && ids.push(d.props["data-testid"])));
    return ids;
  };

  test("a dialog that opens while it is shown goes beneath it: the keyboard and the focus stay with the top layer", async () => {
    await show(layers({ quit: true, other: false }));
    focusOn("keep");
    await show(layers({ quit: true, other: true, otherKey: 1 }));
    expect(focus.on).toBe(byId("keep"));
    key("Escape");
    expect(closed).toEqual(["quit"]);
    // Painted beneath it too: earlier in the page.
    expect(body.children.indexOf(overlayOf("other-cancel"))).toBeLessThan(body.children.indexOf(overlayOf("keep")));
  });

  test("asked for again, the other dialog still stays beneath it; once it is gone the other one has the keyboard", async () => {
    await show(layers({ quit: true, other: true, otherKey: 1 }));
    focusOn("keep");
    await show(layers({ quit: true, other: true, otherKey: 2 }));
    expect(focus.on).toBe(byId("keep"));
    key("Escape");
    expect(closed).toEqual(["quit"]);
    await show(layers({ quit: false, other: true, otherKey: 2 }));
    // The quit question's opener is beneath the question that came after it: the question gets the focus, on its Cancel.
    expect(focus.on).toBe(byId("other-cancel"));
    key("Escape");
    expect(closed).toEqual(["quit", "other"]);
  });

  test("opened over another dialog, it is on top as any dialog is", async () => {
    await show(layers({ quit: false, other: true, otherKey: 1 }));
    await show(layers({ quit: true, other: true, otherKey: 1 }));
    key("Escape");
    expect(closed).toEqual(["quit"]);
  });
});
