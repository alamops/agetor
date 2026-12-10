// The quit dialog's markup: two choices and Cancel with the spec's words (docs/specs/session-survival.md, "Quit").
// Static markup, like the other component tests; the click-through (which `tasks` value reaches /app/force-quit) is e2e.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QuitConfirmDialog } from "./QuitConfirmDialog.tsx";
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
