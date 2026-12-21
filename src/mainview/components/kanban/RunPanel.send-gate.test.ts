// The composer's send gate while a card is open (plan docs/plans/agent-host-claude-sdk.md §7.4, owner decision 9):
// Claude's host queues the message until the card is answered, so Send stays open for it; every other kind is blocked.
import { describe, expect, test } from "bun:test";
import type { AgentKind } from "../../../shared/types.ts";
import { cardBlocksSend } from "./RunPanel.tsx";

describe("cardBlocksSend", () => {
  test("a Claude task can send while a card is open: the host holds the message until it is answered", () => {
    expect(cardBlocksSend("claude-code", 1)).toBe(false);
    expect(cardBlocksSend("claude-code", 3)).toBe(false);
  });

  test("every other kind is blocked while a card is open, and none is blocked without one", () => {
    const others: AgentKind[] = ["codex", "cursor", "gemini", "fx", "antigravity", "copilot", "opencode", "rovo"];
    for (const kind of others) {
      expect(cardBlocksSend(kind, 1)).toBe(true);
      expect(cardBlocksSend(kind, 0)).toBe(false);
    }
    expect(cardBlocksSend("claude-code", 0)).toBe(false);
  });
});
