// The quit dialog's markup: two choices and Cancel with the spec's words (docs/specs/session-survival.md, "Quit").
// Static markup, like the other component tests; the click-through (which `tasks` value reaches /app/force-quit) is e2e.
import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QuitConfirmDialog } from "./QuitConfirmDialog.tsx";
import { ConfirmProvider, useConfirm, type ConfirmOptions } from "./ui/confirm.tsx";
import { openDialogPage, type DialogPage } from "./ui/dialog-test-page.tsx";
import type { QuitRequestEvent } from "@/lib/quit-dialog";

const request = (over: Partial<QuitRequestEvent> = {}): QuitRequestEvent => ({
  type: "quit_request", runningRunCount: 3, runningTaskTitles: ["Alpha"], backgroundArmed: false, completely: false, ts: 1, ...over,
});
const html = (r: QuitRequestEvent | null) => renderToStaticMarkup(<QuitConfirmDialog request={r} onClose={() => {}} />);

describe("QuitConfirmDialog", () => {
  test("closed: nothing", () => {
    expect(html(null)).not.toContain("quit-dialog");
  });

  test("three real buttons: keep (first), stop, Cancel", () => {
    const markup = html(request());
    const order = [...markup.matchAll(/data-testid="quit-dialog-(keep|stop|cancel)"/g)].map((m) => m[1]);
    expect(order).toEqual(["keep", "stop", "cancel"]);
    expect(markup).toMatch(/<button[^>]*data-testid="quit-dialog-keep"[^>]*>Quit and keep tasks running<\/button>/);
    expect(markup).toMatch(/<button[^>]*data-testid="quit-dialog-stop"[^>]*>Stop all tasks and quit<\/button>/);
    expect(markup).toMatch(/<button[^>]*data-testid="quit-dialog-cancel"[^>]*>Cancel<\/button>/);
    expect(markup).toContain("3 tasks are still running.");
  });

  test("with no background core it adds the spec's sentence; with one it does not", () => {
    expect(html(request({ backgroundArmed: false }))).toContain("Queued messages and next pipeline steps will wait until you reopen Agetor.");
    expect(html(request({ backgroundArmed: true }))).not.toContain("Queued messages and next pipeline steps");
  });
});

describe("its layer", () => {
  test("with a page to show it on, it goes to the end of document.body, over whatever is open", () => {
    const g = globalThis as { document?: unknown };
    const before = g.document;
    // Just enough of a document for `createPortal`; the server renderer then refuses the portal, which is what shows it is one.
    g.document = { body: { nodeType: 1 } };
    try {
      expect(() => html(request())).toThrow(/Portals/);
    } finally {
      if (before === undefined) delete g.document;
      else g.document = before;
    }
    expect(html(request())).toContain("quit-dialog");
  });
});

describe("over every other dialog", () => {
  // Through a real `Dialog` on the stand-in page of `ui/dialog-test-page.tsx`.
  let page: DialogPage | null = null;
  afterEach(async () => {
    await page?.close();
    page = null;
  });

  test("a question asked after it goes beneath it, also when another replaces it: the quit question keeps the keyboard", async () => {
    const p = (page = openDialogPage());
    let ask!: (opts: ConfirmOptions) => Promise<boolean>;
    const Asker = () => {
      ask = useConfirm();
      return null;
    };
    let closed = 0;
    await p.show(
      <ConfirmProvider>
        <Asker />
        <QuitConfirmDialog request={request()} onClose={() => void closed++} />
      </ConfirmProvider>,
    );
    await p.settle();
    const keep = p.byId("quit-dialog-keep");
    expect(p.focused()).toBe(keep);
    // A stack's replace question, say, that comes while the quit question is shown, and one more after it.
    for (const confirmLabel of ["Replace and save", "Remove"]) {
      void ask({ title: "Replace what the backup account has?", confirmLabel, variant: confirmLabel === "Remove" ? "destructive" : "default" });
      await p.until(`“${confirmLabel}” is asked`, () => {
        try {
          return p.button(confirmLabel) !== null;
        } catch {
          return false;
        }
      });
      await p.settle();
      expect(p.focused()).toBe(keep);
      // Painted beneath it, too.
      expect(p.layerOf(p.button(confirmLabel))).toBeLessThan(p.layerOf(keep));
    }
    // Escape is the quit question's.
    p.key("Escape");
    expect(closed).toBe(1);
  });
});
