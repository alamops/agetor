import { test, expect } from "bun:test";
import { tmuxChoiceLabel } from "./tmux-prompt.ts";

// Display helper for `TmuxPromptCard`'s choice buttons (RunPanel.tsx): every choice reads `"<key>. <label>"`.

test("tmuxChoiceLabel puts the recorded key in front of the label", () => {
  expect(tmuxChoiceLabel({ key: "2", label: "Yes" })).toBe("2. Yes");
  expect(tmuxChoiceLabel({ key: "y", label: "Yes" })).toBe("y. Yes");
  expect(tmuxChoiceLabel({ key: "1", label: "No, keep browser tools off" })).toBe("1. No, keep browser tools off");
});
