// The shared confirm, through a real `Dialog` on the stand-in page of `dialog-test-page.tsx`: where the focus is when a question
// opens, also when it replaces another one of the same kind, and that it stays above a dialog that is opened or raised.
import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";
import { createPortal } from "react-dom";
import { api } from "../../lib/api.ts";
import { __forTest, closeClaudeExt, getClaudeExtState, openClaudeExt, runClaudeExtAction } from "../../lib/claude-ext-store.ts";
import type { QuitRequestEvent } from "../../lib/quit-dialog.ts";
import * as realFocusHome from "../claude-ext/focus-home.ts";
import { context, overview, response, row, stackReplaces, textOf } from "../claude-ext/servers-test-host.ts";
import { QuitConfirmDialog } from "../QuitConfirmDialog.tsx";
import { ConfirmProvider, useConfirm, type ConfirmOptions } from "./confirm.tsx";
import { Dialog } from "./dialog.tsx";
import { openDialogPage, type DialogPage } from "./dialog-test-page.tsx";

// It watches a real page (`focus-home.test.ts`, and e2e).
const focusHomeSnapshot = { ...realFocusHome };
void mock.module("../claude-ext/focus-home.ts", () => ({ ...focusHomeSnapshot, focusHomeRef: () => {} }));
afterAll(() => void mock.module("../claude-ext/focus-home.ts", () => focusHomeSnapshot));
const { ClaudeExtDialog } = await import("../claude-ext/ClaudeExtDialog.tsx");

let page: DialogPage;
let ask: (opts: ConfirmOptions) => Promise<boolean>;
const answers: boolean[] = [];

function Asker() {
  ask = useConfirm();
  return <button type="button" data-testid="opener">Open</button>;
}
const app = (
  <ConfirmProvider>
    <Asker />
  </ConfirmProvider>
);

beforeEach(async () => {
  answers.length = 0;
  page = openDialogPage();
  await page.show(app);
  page.focusOn(page.byId("opener"));
});
afterEach(async () => {
  await page.close();
});

/** Asks, and waits until the question is shown. */
async function asked(opts: ConfirmOptions): Promise<void> {
  void ask(opts).then((ok) => void answers.push(ok));
  await page.until(`“${opts.title}” is shown`, () => {
    try {
      page.button(opts.confirmLabel ?? "Confirm");
      return true;
    } catch {
      return false;
    }
  });
  await page.settle();
}

describe("a question that replaces another one", () => {
  test("of the same destructive kind starts on its own Cancel, not on the button the user moved to", async () => {
    await asked({ title: "Remove “docs”?", confirmLabel: "Remove", variant: "destructive" });
    await page.until("Cancel has the focus", () => page.focused() === page.button("Cancel"));
    // The user moves to the button that removes, then another question takes the place of this one.
    page.focusOn(page.button("Remove"));
    await asked({ title: "Delete the worktree?", confirmLabel: "Delete", variant: "destructive" });
    await page.until("the first was answered", () => answers.length === 1);
    expect(answers).toEqual([false]);
    expect(page.focused()).toBe(page.button("Cancel"));
    // Enter on what has the focus says no.
    expect(page.focused()).not.toBe(page.button("Delete"));
  });

  test("of the same default kind starts on its own confirm button, not on Cancel where the user was", async () => {
    await asked({ title: "Restart this session?", confirmLabel: "Restart session" });
    await page.until("its button has the focus", () => page.focused() === page.button("Restart session"));
    page.focusOn(page.button("Cancel"));
    await asked({ title: "Apply now?", confirmLabel: "Apply now" });
    await page.until("the first was answered", () => answers.length === 1);
    expect(page.focused()).toBe(page.button("Apply now"));
  });

  test("of another kind starts on its own initial button too", async () => {
    await asked({ title: "Restart this session?", confirmLabel: "Restart session" });
    await asked({ title: "Remove “docs”?", confirmLabel: "Remove", variant: "destructive" });
    await page.until("Cancel has the focus", () => page.focused() === page.button("Cancel"));
    expect(page.focused()).toBe(page.button("Cancel"));
  });
});

describe("a question and the dialogs under it", () => {
  // As `App.tsx` draws them: Settings, the extensions manager with its own question, and the quit question, in the page's body.
  const T1 = { task: "t1" };
  const QUIT: QuitRequestEvent = { type: "quit_request", runningRunCount: 1, runningTaskTitles: ["Alpha"], backgroundArmed: false, completely: false, ts: 1 };
  let spies: Mock<(...args: never[]) => unknown>[];
  const show = (a: { settings?: number; quit?: boolean } = {}): Promise<void> =>
    page.show(
      <ConfirmProvider>
        <Asker />
        {createPortal(
          <Dialog open={a.settings !== undefined} onClose={() => {}} frontKey={a.settings}><button type="button" data-testid="settings">Settings</button></Dialog>,
          document.body,
        )}
        <ClaudeExtDialog />
        <QuitConfirmDialog request={a.quit ? QUIT : null} onClose={() => {}} />
      </ConfirmProvider>,
    );
  const shown = (testId: string): boolean => {
    try {
      return page.byId(testId) !== null;
    } catch {
      return false;
    }
  };
  const layer = (testId: string): number => page.layerOf(page.byId(testId));
  const manager = async (): Promise<void> => {
    openClaudeExt({ scope: T1 });
    await page.until("the manager", () => shown("claude-ext-close") && textOf(page.byId("claude-ext-dialog")).includes("docs"));
    await page.settle();
  };
  /** What "Review" of a toast does: the manager is asked for again, at what the toast is about. */
  const review = async (): Promise<void> => {
    openClaudeExt({ scope: T1, tab: "servers", focus: "docs" });
    await page.settle();
  };
  /** A change the core refuses until the user agrees to what it replaces on another account. */
  const stackChange = async (key: string): Promise<void> => {
    const waiting = getClaudeExtState().replace.length;
    void runClaudeExtAction({ scope: T1, key, run: () => Promise.reject(stackReplaces()) }).catch(() => {});
    await page.until("the stack question waits", () => getClaudeExtState().replace.length === waiting + 1 && shown("claude-ext-replace-question"));
    await page.settle();
  };
  const press = async (n: { props: Record<string, unknown> }): Promise<void> => {
    (n.props.onClick as (e: object) => void)({ preventDefault() {}, stopPropagation() {} });
    await page.settle();
  };

  beforeEach(async () => {
    __forTest.reset();
    __forTest.setApi({ ...api, getClaudeExtOverview: async () => overview() });
    spies = [
      spyOn(api, "listClaudeExtServers").mockImplementation(async () => response([row("docs", { actions: ["remove"] })], { context: context() })),
      spyOn(api, "listHarnesses").mockImplementation(async () => ({ harnesses: [], statuses: [], stacks: [] }) as never),
      spyOn(api, "getTask").mockImplementation(async () => ({ id: "t1", title: "T", agent: "claude-work" }) as never),
      spyOn(api, "listRuns").mockImplementation(async () => []),
    ] as never;
    await show();
  });
  afterEach(() => {
    closeClaudeExt();
    for (const s of spies) s.mockRestore();
    __forTest.reset();
  });

  test("raising the manager leaves the open question on top with the focus, and the next question is on top too", async () => {
    await manager();
    await asked({ title: "Remove “docs”?", confirmLabel: "Take it out", variant: "destructive" });
    page.focusOn(page.button("Take it out"));
    await review();
    expect(page.layerOf(page.button("Take it out"))).toBeGreaterThan(layer("claude-ext-close"));
    expect(page.focused() === page.button("Take it out")).toBe(true);
    // Escape is the question's.
    page.key("Escape");
    await page.settle();
    expect(answers).toEqual([false]);
    expect(shown("claude-ext-close")).toBe(true);

    await asked({ title: "Remove “docs”?", confirmLabel: "Take it out", variant: "destructive" });
    await review();
    await asked({ title: "Uninstall “notes”?", confirmLabel: "Uninstall", variant: "destructive" });
    expect(page.layerOf(page.button("Uninstall"))).toBeGreaterThan(layer("claude-ext-close"));
    expect(textOf(page.focused()!)).toBe("Cancel");
    // Answered: the keyboard is the manager's, the dialog beneath.
    await press(page.button("Uninstall"));
    expect(answers).toEqual([false, false, true]);
    page.key("Escape");
    await page.until("the manager closed", () => !shown("claude-ext-close"));
  });

  test("the manager or Settings opened, or raised, while a question is shown goes beneath it", async () => {
    await asked({ title: "Stop this task?", confirmLabel: "Stop" });
    await manager();
    await show({ settings: 1 });
    expect(page.focused() === page.button("Stop")).toBe(true);
    for (const step of [review, () => show({ settings: 2 })]) {
      await step();
      for (const under of ["claude-ext-close", "settings"]) expect(page.layerOf(page.button("Stop"))).toBeGreaterThan(layer(under));
      expect(page.focused() === page.button("Stop")).toBe(true);
    }
    // Each still came to the front of the other one.
    expect(layer("settings")).toBeGreaterThan(layer("claude-ext-close"));
    await press(page.button("Stop"));
    expect(answers).toEqual([true]);
    // What opened the question is beneath Settings, which has the keyboard now.
    expect((page.byId("settings") as unknown as { parentElement: unknown }).parentElement === page.focused()).toBe(true);
  });

  test("the stack's question stays above a raised manager, and each question that is asked last is on top", async () => {
    await manager();
    await stackChange("a");
    await review();
    await show({ settings: 1 });
    for (const under of ["claude-ext-close", "settings"]) expect(layer("claude-ext-replace-cancel")).toBeGreaterThan(layer(under));
    expect(page.focused() === page.byId("claude-ext-replace-cancel")).toBe(true);
    await asked({ title: "Remove “docs”?", confirmLabel: "Take it out", variant: "destructive" });
    expect(page.layerOf(page.button("Take it out"))).toBeGreaterThan(layer("claude-ext-replace-cancel"));
    await press(page.button("Take it out"));
    expect(page.focused() === page.byId("claude-ext-replace-cancel")).toBe(true);

    // A confirmation that is open, then the stack's question, then a confirmation that replaces the first one.
    await press(page.byId("claude-ext-replace-cancel"));
    await page.until("the stack question is gone", () => !shown("claude-ext-replace-question"));
    await asked({ title: "Reload?", confirmLabel: "Reload" });
    await stackChange("b");
    expect(layer("claude-ext-replace-cancel")).toBeGreaterThan(page.layerOf(page.button("Reload")));
    expect(page.focused() === page.byId("claude-ext-replace-cancel")).toBe(true);
    await asked({ title: "Restart?", confirmLabel: "Restart" });
    expect(page.layerOf(page.button("Restart"))).toBeGreaterThan(layer("claude-ext-replace-cancel"));
    expect(page.focused() === page.button("Restart")).toBe(true);
  });

  test("the quit question is above every other one, asked before or after it", async () => {
    await manager();
    await asked({ title: "Remove “docs”?", confirmLabel: "Take it out", variant: "destructive" });
    await show({ quit: true });
    expect(page.focused() === page.byId("quit-dialog-keep")).toBe(true);
    await review();
    await asked({ title: "Uninstall “notes”?", confirmLabel: "Uninstall", variant: "destructive" });
    await stackChange("a");
    const layers = ["claude-ext-close", "Uninstall", "claude-ext-replace-cancel", "quit-dialog-keep"].map((at) => (shown(at) ? layer(at) : page.layerOf(page.button(at))));
    expect(layers).toEqual([...layers].sort((a, b) => a - b));
    expect(new Set(layers).size).toBe(4);
    expect(page.focused() === page.byId("quit-dialog-keep")).toBe(true);
    // It is closed: the question asked last has the keyboard, on its Cancel.
    await show();
    expect(page.focused() === page.byId("claude-ext-replace-cancel")).toBe(true);
  });
});
