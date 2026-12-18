// The shared confirm, through a real `Dialog` on the stand-in page of `dialog-test-page.tsx`: where the focus is when a question
// opens, also when it replaces another one of the same kind.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ConfirmProvider, useConfirm, type ConfirmOptions } from "./confirm.tsx";
import { openDialogPage, type DialogPage } from "./dialog-test-page.tsx";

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
