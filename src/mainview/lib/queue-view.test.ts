import { describe, expect, test } from "bun:test";
import {
  DISMISS_LABEL,
  QUEUE_TEXT_PREVIEW_MAX,
  REMOVE_LABEL,
  UNCERTAIN_LABEL,
  WAITING_RECONNECT_LABEL,
  moveWaiting,
  queueRows,
  visibleQueue,
  waitingIds,
} from "./queue-view.ts";
import { projectNews } from "../../shared/crew-lead.ts";
import type { QueuedInputView } from "../../shared/types.ts";

const msg = (id: string, pos: number, over: Partial<QueuedInputView> = {}): QueuedInputView => ({
  id, pos, state: "queued", source: "turn", text: `text ${id}`, hidden: false, echoedRunId: null, createdAt: 1, ...over,
});

describe("visibleQueue", () => {
  test("hidden messages are never shown and the rest are in send order", () => {
    const q = [msg("b", 2), msg("h", 0, { hidden: true }), msg("a", 1)];
    expect(visibleQueue(q).map((m) => m.id)).toEqual(["a", "b"]);
    expect(visibleQueue(null)).toEqual([]);
  });
});

describe("moveWaiting", () => {
  test("moves one place and stops at the ends", () => {
    expect(moveWaiting(["a", "b", "c"], "b", "up")).toEqual(["b", "a", "c"]);
    expect(moveWaiting(["a", "b", "c"], "b", "down")).toEqual(["a", "c", "b"]);
    expect(moveWaiting(["a", "b"], "a", "up")).toEqual(["a", "b"]);
    expect(moveWaiting(["a", "b"], "b", "down")).toEqual(["a", "b"]);
    expect(moveWaiting(["a", "b"], "zzz", "down")).toEqual(["a", "b"]);
  });
  test("the input array is not changed", () => {
    const order = ["a", "b"];
    moveWaiting(order, "a", "down");
    expect(order).toEqual(["a", "b"]);
  });
});

describe("queueRows: what each state offers", () => {
  test("what an orchestrator is told shows its headlines", () => {
    expect(queueRows([msg("n", 0, { text: projectNews("b", ["One.", "Two."], "details") })])[0]!.preview).toBe("One. Two.");
  });
  test("waiting rows move among the waiting rows only, and can be removed", () => {
    const rows = queueRows([msg("a", 0), msg("s", 1, { state: "sending" }), msg("b", 2), msg("c", 3)]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by.a).toMatchObject({ canMoveUp: false, canMoveDown: true, removeLabel: REMOVE_LABEL, canSendAgain: false });
    expect(by.b).toMatchObject({ canMoveUp: true, canMoveDown: true });
    expect(by.c).toMatchObject({ canMoveUp: true, canMoveDown: false });
    expect(waitingIds([msg("a", 0), msg("s", 1, { state: "sending" }), msg("b", 2)])).toEqual(["a", "b"]);
  });

  test("a sending row has no action", () => {
    const [row] = queueRows([msg("s", 0, { state: "sending" })]);
    expect(row).toMatchObject({ canMoveUp: false, canMoveDown: false, removeLabel: null, canSendAgain: false, statusText: "Sending" });
  });

  test("an uncertain row says it may not have been delivered, offers Send again and Dismiss, and never moves", () => {
    const [row] = queueRows([msg("a", 0), msg("u", 1, { state: "uncertain" })]).slice(1);
    expect(row).toMatchObject({
      state: "uncertain",
      statusText: UNCERTAIN_LABEL,
      canSendAgain: true,
      removeLabel: DISMISS_LABEL,
      canMoveUp: false,
      canMoveDown: false,
    });
    expect(UNCERTAIN_LABEL).toBe("May not have been delivered");
  });

  test("while reconnecting the held rows say so, and an uncertain row keeps its own words", () => {
    const rows = queueRows([msg("a", 0), msg("u", 1, { state: "uncertain" })], { reconnecting: true });
    expect(rows[0]!.statusText).toBe(WAITING_RECONNECT_LABEL);
    expect(rows[1]!.statusText).toBe(UNCERTAIN_LABEL);
  });

  test("a long message is shortened for the row and kept whole for the tooltip", () => {
    const [row] = queueRows([msg("a", 0, { text: `line one\n${"y".repeat(500)}` })]);
    expect(row!.preview.length).toBe(QUEUE_TEXT_PREVIEW_MAX);
    expect(row!.preview.includes("\n")).toBe(false);
    expect(row!.fullText.length).toBe(509);
  });
});
