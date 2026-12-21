// The shared dialog's keyboard, through a real `Dialog` on the stand-in page of `dialog-test-page.tsx`: which elements Tab stops at,
// Tab from an element the dialog focused that is not in the Tab order, the focus when a dialog and the one it opened close
// together, the dialogs that stay above the others, and a dialog raised with what is open in it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { focus, type HostNode } from "../claude-ext/servers-test-host.ts";
import { Dialog } from "./dialog.tsx";
import { openDialogPage, type DialogPage } from "./dialog-test-page.tsx";
import { Tabs } from "./tabs.tsx";

let page: DialogPage;
const key = (name: string, shiftKey = false) => page.key(name, shiftKey);
const byId = (testId: string): HostNode => page.byId(testId);
/** Puts the focus on an element, as a click or `focus()` would. */
const focusOn = (testId: string): void => page.focusOn(byId(testId));
/** Shows `content` in the page, and again with what changed. */
const show = (content: ReactNode): Promise<void> => page.show(content);
const idOf = (n: HostNode | null): unknown => n && (n.props["data-testid"] ?? `<${n.type}>`);
const noop = (): void => {};

beforeEach(() => {
  page = openDialogPage();
});
afterEach(async () => {
  await page.close();
});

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

describe("the elements Tab stops at", () => {
  const TABS = ["servers", "plugins", "skills"].map((value) => ({ value, label: value, testId: `tab-${value}` }));
  /** Where a Tab went, and who took the step. */
  const stepFrom = (testId: string, shiftKey = false): { to: unknown; by: "browser" | "dialog" } => {
    focusOn(testId);
    const e = key("Tab", shiftKey);
    return { to: idOf(page.focused()), by: e.defaultPrevented ? "dialog" : "browser" };
  };

  test("a tab that is not selected is none, from Close and back from the content", async () => {
    await show(
      <Dialog open onClose={noop}>
        <button type="button" data-testid="close">Close</button>
        <Tabs id="t" value="plugins" onChange={noop} items={TABS} aria-label="Parts" orientation="vertical" />
        <div tabIndex={-1} data-testid="home"><button type="button" data-testid="content">Content</button></div>
      </Dialog>,
    );
    expect(byId("tab-servers").props.tabIndex).toBe(-1);
    expect(stepFrom("close")).toEqual({ to: "tab-plugins", by: "browser" });
    expect(stepFrom("home", true)).toEqual({ to: "tab-plugins", by: "browser" });
    expect(stepFrom("content", true)).toEqual({ to: "tab-plugins", by: "browser" });
    expect(stepFrom("content")).toEqual({ to: "close", by: "dialog" });
  });

  test("a tab list at the end of the dialog has the selected tab as the last stop", async () => {
    await show(
      <Dialog open onClose={noop}>
        <button type="button" data-testid="close">Close</button>
        <Tabs id="t" value="servers" onChange={noop} items={TABS} aria-label="Parts" />
      </Dialog>,
    );
    expect(stepFrom("tab-servers")).toEqual({ to: "close", by: "dialog" });
    expect(stepFrom("close", true)).toEqual({ to: "tab-servers", by: "dialog" });
  });

  test("the buttons of a form kept mounted under `hidden` are none, from a row after them and at the ends", async () => {
    await show(
      <Dialog open onClose={noop}>
        <div hidden><input data-testid="first-hidden" /></div>
        <button type="button" data-testid="add">Add server</button>
        <div hidden><button type="button" data-testid="form-save">Save</button></div>
        <div tabIndex={-1} data-testid="row"><button type="button" data-testid="reject">Reject</button></div>
        <div hidden><button type="button" data-testid="last-hidden">Save</button></div>
      </Dialog>,
    );
    expect(stepFrom("row", true)).toEqual({ to: "add", by: "browser" });
    expect(stepFrom("row")).toEqual({ to: "reject", by: "browser" });
    expect(stepFrom("reject")).toEqual({ to: "add", by: "dialog" });
    expect(stepFrom("add", true)).toEqual({ to: "reject", by: "dialog" });
  });

  test("nor is what an `inert` block or a closed disclosure holds; its summary and an open one's content are", async () => {
    const content = (open: boolean) => (
      <Dialog open onClose={noop}>
        <button type="button" data-testid="close">Close</button>
        <div {...{ inert: true }}><button type="button" data-testid="inert">No</button></div>
        <details open={open}><summary data-testid="summary">More</summary><button type="button" data-testid="more">More</button></details>
        <div {...{ inert: true }}><button type="button" data-testid="inert-last">No</button></div>
      </Dialog>
    );
    await show(content(false));
    expect(stepFrom("summary")).toEqual({ to: "close", by: "dialog" });
    expect(stepFrom("close", true)).toEqual({ to: "summary", by: "dialog" });
    await show(content(true));
    expect(stepFrom("summary")).toEqual({ to: "more", by: "browser" });
    expect(stepFrom("close", true)).toEqual({ to: "more", by: "dialog" });
  });

  test("a radio group at the end is one stop: the checked one, else the first, and the one that has the focus", async () => {
    const content = (checked: string | null) => (
      <Dialog open onClose={noop}>
        <button type="button" data-testid="close">Close</button>
        {["a", "b", "c"].map((v) => <input key={v} type="radio" name="where" checked={checked === v} onChange={noop} data-testid={`radio-${v}`} />)}
      </Dialog>
    );
    await show(content("b"));
    expect(stepFrom("radio-b")).toEqual({ to: "close", by: "dialog" });
    expect(stepFrom("close", true)).toEqual({ to: "radio-b", by: "dialog" });
    await show(content(null));
    expect(stepFrom("radio-a")).toEqual({ to: "close", by: "dialog" });
    expect(stepFrom("radio-c")).toEqual({ to: "close", by: "dialog" });
    // First in the dialog: from its last one, which has the focus, there is nothing before the group.
    await show(
      <Dialog open onClose={noop}>
        {["a", "b", "c"].map((v) => <input key={v} type="radio" name="where" onChange={noop} data-testid={`radio-${v}`} />)}
        <button type="button" data-testid="ok">OK</button>
      </Dialog>,
    );
    expect(stepFrom("radio-c", true)).toEqual({ to: "ok", by: "dialog" });
  });

  test("the same where the browser has no `checkVisibility`, and for what `visibility` hides", async () => {
    for (const checkVisibility of [true, false]) {
      await page.close();
      page = openDialogPage({ checkVisibility });
      await show(
        <Dialog open onClose={noop}>
          <div style={{ visibility: "hidden" }}><button type="button" data-testid="unseen">No</button></div>
          <button type="button" data-testid="first">First</button>
          <button type="button" data-testid="last">Last</button>
          <div hidden><button type="button" data-testid="hidden">No</button></div>
        </Dialog>,
      );
      expect("checkVisibility" in byId("last")).toBe(checkVisibility);
      expect(stepFrom("last")).toEqual({ to: "first", by: "dialog" });
      expect(stepFrom("first", true)).toEqual({ to: "last", by: "dialog" });
      expect(stepFrom("first")).toEqual({ to: "last", by: "browser" });
    }
  });

  test("where the browser steps over buttons, the focus does not leave the dialog: it goes to the next one there", async () => {
    await page.close();
    page = openDialogPage({ tabToButtons: false });
    await show(
      <>
        <input data-testid="behind" />
        <Dialog open onClose={noop}>
          <button type="button" data-testid="cancel">Cancel</button>
          <div tabIndex={-1} data-testid="row">Row</div>
          <button type="button" data-testid="other">Other</button>
          <input data-testid="name" />
          <button type="button" data-testid="confirm">Confirm</button>
        </Dialog>
      </>,
    );
    const after = async (testId: string, shiftKey = false): Promise<unknown> => {
      const { by } = stepFrom(testId, shiftKey);
      expect(by).toBe("browser");
      await page.until("the focus is in the dialog", () => page.focused() !== null && idOf(page.focused()) !== "behind");
      return idOf(page.focused());
    };
    expect(await after("name")).toBe("confirm");
    expect(await after("name", true)).toBe("other");
    expect(await after("row", true)).toBe("cancel");
    // What the browser does stop at is left to it.
    expect(await after("cancel")).toBe("name");
  });

  test("where the browser left the dialog and the next control takes no focus any more, the dialog itself has it", async () => {
    await page.close();
    page = openDialogPage({ tabToButtons: false });
    const form = (saving: boolean) => (
      <>
        <input data-testid="behind" />
        <Dialog open onClose={noop}>
          <input data-testid="name" />
          <div hidden={saving}><button type="button" data-testid="save">Save</button></div>
        </Dialog>
      </>
    );
    await show(form(false));
    focusOn("behind");
    focusOn("name");
    // The browser's step leaves the dialog, and the button goes before the dialog looks where the focus went.
    key("Tab", false);
    expect(page.focused()).toBeNull();
    await show(form(true));
    await page.until("the focus is back", () => page.focused() !== null);
    expect(idOf(page.focused())).toBe("<div>");
  });

  test("a dialog with no control, or with hidden ones only, keeps the focus on itself", async () => {
    for (const held of [null, <div key="h" hidden><button type="button" data-testid="hidden">Save</button></div>]) {
      await show(
        <>
          <button type="button" data-testid="behind">Behind</button>
          <Dialog key={held ? "hidden" : "none"} open onClose={noop}><p data-testid="text">Working…</p>{held}</Dialog>
        </>,
      );
      const panel = page.focused();
      expect(panel?.props.tabIndex).toBe(-1);
      for (const shiftKey of [false, true]) {
        expect(key("Tab", shiftKey).defaultPrevented).toBe(true);
        expect(idOf(page.focused())).toBe("<div>");
        expect(page.focused() === panel).toBe(true);
      }
      focusOn("behind");
      key("Tab");
      expect(idOf(page.focused())).toBe("<div>");
      expect(page.focused() === panel).toBe(true);
    }
  });

  test("a frame between two controls is the browser's to enter, and the focus outside the panel comes back to its ends", async () => {
    await show(
      <>
        <Dialog open onClose={noop}>
          <button type="button" data-testid="first">First</button>
          <iframe title="Preview" sandbox="" data-testid="frame" />
          <button type="button" data-testid="last">Last</button>
        </Dialog>
        {/* A picker's panel, portaled beside the dialog, that left the key to the dialog. */}
        <input data-testid="picker-search" />
        <button type="button" data-button="" data-testid="undo">Undo</button>
      </>,
    );
    expect(stepFrom("first")).toEqual({ to: "frame", by: "browser" });
    expect(stepFrom("picker-search")).toEqual({ to: "first", by: "dialog" });
    expect(stepFrom("picker-search", true)).toEqual({ to: "last", by: "dialog" });
    // A toast on screen comes after the last one and before the first.
    expect(stepFrom("last")).toEqual({ to: "undo", by: "dialog" });
    expect(stepFrom("undo")).toEqual({ to: "first", by: "dialog" });
    expect(stepFrom("first", true)).toEqual({ to: "undo", by: "dialog" });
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

describe("a dialog opened with the mouse from another one", () => {
  // WebKit gives a pressed button no focus: the focus goes to the panel around it, and that is what opened the dialog.
  function Outer({ inner }: { inner: boolean }) {
    const first = useRef<HTMLInputElement>(null);
    return (
      <>
        <button type="button" data-testid="opener">Open</button>
        <Dialog open onClose={noop} initialFocusRef={first}>
          <input ref={first} data-testid="title" />
          <button type="button" data-testid="ask">Ask</button>
        </Dialog>
        <Dialog open={inner} onClose={noop}><button type="button" data-testid="ok">OK</button></Dialog>
      </>
    );
  }

  test("gives the focus back to the panel it was on, not to the outer dialog's first field", async () => {
    await show(<Outer inner={false} />);
    expect(idOf(focus.on)).toBe("title");
    const panel = (byId("ask") as unknown as { parentElement: HostNode }).parentElement;
    page.focusOn(panel);
    await show(<Outer inner />);
    await show(<Outer inner={false} />);
    expect(idOf(focus.on)).toBe("<div>");
    expect(focus.on === panel).toBe(true);
  });
});

describe("a dialog raised while another is open in it", () => {
  let closed: string[];
  const apps = (a: { front: number; nested: boolean; portaled: boolean; later: boolean }) => (
    <>
      {createPortal(
        <Dialog open onClose={() => closed.push("settings")} frontKey={a.front}>
          <button type="button" data-testid="settings">Settings</button>
          {a.nested && <Dialog open onClose={() => closed.push("nested")}><button type="button" data-testid="nested">Guide</button></Dialog>}
          {a.portaled && createPortal(<Dialog open onClose={() => closed.push("portaled")}><button type="button" data-testid="portaled">Install</button></Dialog>, document.body)}
        </Dialog>,
        document.body,
      )}
      {a.later && createPortal(<Dialog open onClose={() => closed.push("later")}><button type="button" data-testid="later">Later</button></Dialog>, document.body)}
    </>
  );
  beforeEach(() => {
    closed = [];
  });

  for (const how of ["nested", "portaled"] as const) {
    test(`the one open in it (${how}) comes along and stays on top, with the keyboard`, async () => {
      const at = { nested: how === "nested", portaled: how === "portaled" };
      await show(apps({ front: 1, nested: false, portaled: false, later: false }));
      await show(apps({ front: 1, ...at, later: false }));
      await show(apps({ front: 1, ...at, later: true }));
      key("Escape");
      expect(closed.splice(0)).toEqual(["later"]);
      await show(apps({ front: 2, ...at, later: true }));
      expect(page.layerOf(byId(how))).toBeGreaterThan(page.layerOf(byId("later")));
      expect(page.layerOf(byId(how))).toBeGreaterThanOrEqual(page.layerOf(byId("settings")));
      key("Escape");
      expect(closed.splice(0)).toEqual([how]);
      // Raised with nothing over them, the focus stays where the user has it.
      focusOn(how);
      await show(apps({ front: 3, ...at, later: true }));
      expect(idOf(focus.on)).toBe(how);
      key("Escape");
      expect(closed).toEqual([how]);
    });
  }
});

describe("a dialog brought to the front", () => {
  /** Settings, opened from the page; the manager, opened from Settings or from a toast; and a question of neither. */
  const app = (a: { settings?: number; manager?: number; question?: boolean; toast?: boolean; title?: boolean | "hidden"; name?: boolean }) => (
    <>
      <button type="button" data-testid="opener">Open</button>
      <button type="button" data-testid="other-opener">Open the manager</button>
      {a.toast && <button type="button" data-testid="toast">Review</button>}
      <Dialog open={a.settings !== undefined} onClose={noop} frontKey={a.settings}>
        <button type="button" data-testid="settings-first">Close</button>
        {a.title !== false && <div hidden={a.title === "hidden"}><input data-testid="settings-title" /></div>}
      </Dialog>
      <Dialog open={a.manager !== undefined} onClose={noop} frontKey={a.manager}>
        <button type="button" data-testid="manager-first">Close</button>
        {a.name !== false && <input data-testid="manager-name" />}
      </Dialog>
      <Dialog open={a.question === true} onClose={noop} question><button type="button" data-testid="ask">OK</button></Dialog>
    </>
  );
  const at = (): unknown => idOf(page.focused());
  /** Compared by identity: a tree of host nodes is not one to print. */
  const unmoved = (before: readonly unknown[]): boolean => before.every((o, i) => o === page.overlays()[i]);

  test("paints above the others without leaving the page, so it keeps its scroll, its text and its caret", async () => {
    await show(app({}));
    focusOn("opener");
    await show(app({ settings: 1 }));
    focusOn("settings-title");
    await show(app({ settings: 1, manager: 1 }));
    expect(page.layerOf(byId("manager-first"))).toBeGreaterThan(page.layerOf(byId("settings-first")));
    const before = page.overlays();
    await show(app({ settings: 2, manager: 1 }));
    expect(unmoved(before)).toBe(true);
    expect(page.layerOf(byId("settings-first"))).toBeGreaterThan(page.layerOf(byId("manager-first")));
    // The field the user was in, not the dialog's start.
    expect(at()).toBe("settings-title");
    // And back again, with a question over both.
    await show(app({ settings: 2, manager: 1, question: true }));
    focusOn("ask");
    await show(app({ settings: 2, manager: 2, question: true }));
    expect(unmoved(before)).toBe(true);
    const layers = ["settings-first", "manager-first", "ask"].map((id) => page.layerOf(byId(id)));
    expect(layers).toEqual([...layers].sort((a, b) => a - b));
    expect(at()).toBe("ask");
  });

  test("the last one to close gives the focus to the first opener still on the page, whichever closes first", async () => {
    for (const closing of [{ manager: 1 }, { settings: 2 }]) {
      await show(app({}));
      focusOn("opener");
      await show(app({ settings: 1 }));
      focusOn("settings-title");
      await show(app({ settings: 1, manager: 1 }));
      focusOn("manager-name");
      await show(app({ settings: 2, manager: 1 }));
      await show(app(closing));
      expect(at(), "the one that is left").toBe(closing.manager ? "manager-name" : "settings-title");
      await show(app({}));
      expect(at(), "none is left").toBe("opener");
    }
  });

  test("an opener that is gone, or takes no focus any more, is passed over", async () => {
    await show(app({ toast: true }));
    focusOn("opener");
    await show(app({ settings: 1, toast: true }));
    focusOn("toast");
    await show(app({ settings: 1, manager: 1, toast: true }));
    // Settings closes under the manager, whose own opener goes too.
    await show(app({ manager: 1 }));
    await show(app({}));
    expect(at()).toBe("opener");

    // What the user was in is gone, or not shown: the dialog's own start, when it is raised and when the one over it closes.
    for (const title of [false, "hidden"] as const) {
      for (const then of [{ settings: 2, manager: 1 }, { settings: 1 }]) {
        await show(app({}));
        focusOn("opener");
        await show(app({ settings: 1 }));
        focusOn("settings-title");
        await show(app({ settings: 1, manager: 1 }));
        focusOn("manager-name");
        await show(app({ ...then, title }));
        expect(at(), JSON.stringify({ title, then })).toBe("<div>");
      }
    }
  });

  test("the focus never goes behind the dialog that is left, nor to the page itself", async () => {
    await show(app({}));
    focusOn("opener");
    await show(app({ settings: 1 }));
    await show(app({ settings: 1, manager: 1 }));
    focusOn("manager-name");
    await show(app({ settings: 2, manager: 1 }));
    // What had the focus when Settings came back is gone, and what opened Settings is behind the manager.
    await show(app({ manager: 1, name: false }));
    expect(at()).toBe("<div>");
    // Nothing has the focus when Settings opens again: that is no place to go back to.
    page.blur();
    await show(app({ settings: 3, manager: 1, name: false }));
    await show(app({ settings: 3 }));
    await show(app({}));
    expect(at()).toBe("opener");
  });

  test("a question asked again starts anew, not where the user left it", async () => {
    const two = (first: number, second: boolean) => (
      <>
        <Dialog open onClose={noop} question frontKey={first}><input data-testid="first-field" /></Dialog>
        <Dialog open={second} onClose={noop} question><button type="button" data-testid="second">OK</button></Dialog>
      </>
    );
    await show(two(1, false));
    focusOn("first-field");
    await show(two(1, true));
    await show(two(2, true));
    expect(at()).toBe("<div>");
    expect(page.layerOf(byId("first-field"))).toBeGreaterThan(page.layerOf(byId("second")));
  });

  test("a dialog beneath that closes takes nothing from the one on top", async () => {
    await show(app({}));
    focusOn("opener");
    await show(app({ settings: 1 }));
    await show(app({ settings: 1, manager: 1 }));
    focusOn("manager-name");
    await show(app({ manager: 1 }));
    expect(at()).toBe("manager-name");
  });
});

describe("the page behind the dialogs", () => {
  const overflow = (): string => document.body.style.overflow;
  const two = (a: boolean, b: boolean) => (
    <>
      <Dialog open={a} onClose={noop} question><p>First</p></Dialog>
      <Dialog open={b} onClose={noop}><p>Second</p></Dialog>
    </>
  );

  test("scrolls again once the last dialog is closed, in whatever order they close, and not before", async () => {
    document.body.style.overflow = "clip";
    for (const [afterOne, name] of [[two(false, true), "the first one first"], [two(true, false), "the last one first"]] as const) {
      await show(two(true, false));
      await show(two(true, true));
      await show(afterOne);
      expect(overflow(), name).toBe("hidden");
      await show(two(false, false));
      expect(overflow(), name).toBe("clip");
    }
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

  test("a dialog that opens while it is shown goes beneath it: the keyboard and the focus stay with the top layer", async () => {
    await show(layers({ quit: true, other: false }));
    focusOn("keep");
    await show(layers({ quit: true, other: true, otherKey: 1 }));
    expect(focus.on).toBe(byId("keep"));
    key("Escape");
    expect(closed).toEqual(["quit"]);
    // Painted beneath it too, though it came later in the page.
    expect(page.layerOf(byId("other-cancel"))).toBeLessThan(page.layerOf(byId("keep")));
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
