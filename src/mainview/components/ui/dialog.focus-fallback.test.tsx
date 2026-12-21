// A dialog brought to the front moves the focus without scrolling: to where the user left it, or, when that is gone or it is a
// question asked again, to the dialog's home (its `initialFocusRef`) or the dialog itself. Its scroll is the user's, so neither
// call may bring the element into view. The keyboard of the same moves is `dialog.keys.test.tsx`'s; this records the focus calls
// themselves, on the stand-in page of `dialog-test-page.tsx`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useRef } from "react";
import type { HostNode } from "../claude-ext/servers-test-host.ts";
import { Dialog } from "./dialog.tsx";
import { openDialogPage, type DialogPage } from "./dialog-test-page.tsx";

let page: DialogPage;
const noop = (): void => {};
const idOf = (n: HostNode | null): unknown => n && (n.props["data-testid"] ?? `<${n.type}>`);

beforeEach(() => {
  page = openDialogPage();
});
afterEach(async () => {
  await page.close();
});

type Call = { to: unknown; options: unknown };
/**
 * From now until the focus next moves, each element's `focus` is recorded with what it was asked: the page gives every element its
 * method again once the focus has moved, so what is recorded is the call that moved it, and any made before it.
 */
function recordFocusCalls(): Call[] {
  const calls: Call[] = [];
  const walk = (n: HostNode): void => {
    const own = (n as unknown as { focus?: (o?: unknown) => void }).focus;
    if (typeof own === "function") {
      Object.defineProperty(n, "focus", {
        configurable: true,
        writable: true,
        value: (options?: unknown) => {
          calls.push({ to: idOf(n), options: options ?? null });
          own(options);
        },
      });
    }
    for (const c of n.children) if ("type" in c) walk(c);
  };
  for (const o of page.overlays()) if (typeof o === "object" && o !== null && "type" in o) walk(o as HostNode);
  expect(calls).toEqual([]);
  return calls;
}

describe("a dialog brought to the front", () => {
  /** Settings, then the manager opened over it with the focus in its name field. */
  const app = (a: { settings: number; manager: boolean; title?: boolean }) => (
    <>
      <button type="button" data-testid="opener">Open</button>
      <Dialog open onClose={noop} frontKey={a.settings}>
        <button type="button" data-testid="settings-first">Close</button>
        {a.title !== false && <input data-testid="settings-title" />}
      </Dialog>
      <Dialog open={a.manager} onClose={noop}>
        <button type="button" data-testid="manager-first">Close</button>
        <input data-testid="manager-name" />
      </Dialog>
    </>
  );
  const twoOpen = async (): Promise<void> => {
    await page.show(app({ settings: 1, manager: false }));
    page.focusOn(page.byId("settings-title"));
    await page.show(app({ settings: 1, manager: true }));
    page.focusOn(page.byId("manager-name"));
  };

  test("goes back to the field the user was in, without scrolling to it", async () => {
    await twoOpen();
    const calls = recordFocusCalls();
    await page.show(app({ settings: 2, manager: true }));
    expect(calls).toEqual([{ to: "settings-title", options: { preventScroll: true } }]);
    expect(idOf(page.focused())).toBe("settings-title");
  });

  test("is not left beneath anything once the one over it closed: the dialogs that stay are layered again", async () => {
    await twoOpen();
    await page.show(app({ settings: 2, manager: true }));
    const layers = () => (page.overlays() as { type?: string; style: { zIndex: string } }[]).filter((o) => o.type === "div").map((o) => o.style.zIndex);
    // The manager is later in the page, so it went down for Settings to be over it.
    expect(layers()).toEqual(["", "49"]);
    await page.show(
      <>
        <button type="button" data-testid="opener">Open</button>
        <Dialog open={false} onClose={noop} frontKey={2}><span /></Dialog>
        <Dialog open onClose={noop}>
          <button type="button" data-testid="manager-first">Close</button>
          <input data-testid="manager-name" />
        </Dialog>
      </>,
    );
    // A menu portaled to the body at 50 is over it as before.
    expect(layers()).toEqual([""]);
  });

  test("with that field gone, the dialog itself takes the focus, without scrolling", async () => {
    await twoOpen();
    const calls = recordFocusCalls();
    await page.show(app({ settings: 2, manager: true, title: false }));
    expect(calls).toEqual([{ to: "<div>", options: { preventScroll: true } }]);
    // The panel of Settings, not the manager's.
    expect(page.focused()).not.toBeNull();
    expect((page.focused() as unknown as { contains(n: HostNode): boolean }).contains(page.byId("settings-first"))).toBe(true);
  });
});

describe("a question asked again", () => {
  function First({ front }: { front: number }) {
    const home = useRef<HTMLButtonElement>(null);
    return (
      <Dialog open onClose={noop} question frontKey={front} initialFocusRef={home}>
        <input data-testid="first-field" />
        <button ref={home} type="button" data-testid="first-home">OK</button>
      </Dialog>
    );
  }
  const two = (front: number, second: boolean) => (
    <>
      <First front={front} />
      <Dialog open={second} onClose={noop} question><button type="button" data-testid="second">OK</button></Dialog>
    </>
  );

  test("takes the focus back from the dialog beneath it without scrolling", async () => {
    await page.show(
      <>
        <Dialog open onClose={noop}><input data-testid="beneath" /></Dialog>
        <First front={1} />
      </>,
    );
    page.focusOn(page.byId("first-field"));
    page.focusCalls.length = 0;
    page.focusOn(page.byId("beneath"));
    expect(page.focusCalls.map((c) => ({ ...c, to: idOf(c.to) }))).toEqual([{ to: "first-field", options: { preventScroll: true } }]);
    expect(idOf(page.focused())).toBe("first-field");
  });

  test("starts anew at its home, without scrolling to it", async () => {
    await page.show(two(1, false));
    page.focusOn(page.byId("first-field"));
    await page.show(two(1, true));
    const calls = recordFocusCalls();
    await page.show(two(2, true));
    expect(calls).toEqual([{ to: "first-home", options: { preventScroll: true } }]);
    expect(idOf(page.focused())).toBe("first-home");
  });
});
