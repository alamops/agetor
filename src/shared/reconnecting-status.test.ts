import { describe, expect, test } from "bun:test";
import { isReconnectingStatusText, RECONNECTING_STATUS_MARKER } from "./types.ts";

describe("isReconnectingStatusText", () => {
  test("the texts the orchestrator and the Claude driver write carry the marker as a word", () => {
    expect(isReconnectingStatusText(`the agent host is still starting — ${RECONNECTING_STATUS_MARKER}`)).toBe(true);
    expect(isReconnectingStatusText("reconnecting to the agent host — try again in a moment")).toBe(true);
    expect(isReconnectingStatusText("Reconnecting to the agent host")).toBe(true);
  });
  test("other lines, a part of a longer word and a long transcript line are not it", () => {
    expect(isReconnectingStatusText("the agent host is starting")).toBe(false);
    expect(isReconnectingStatusText("unreconnecting")).toBe(false);
    expect(isReconnectingStatusText(`reconnecting ${"x".repeat(300)}`)).toBe(false);
  });
});
