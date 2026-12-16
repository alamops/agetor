// Display helper for `TmuxPromptCard`'s choice buttons (RunPanel.tsx).
//
// Every `tmux_prompt` card (the kept card name) carries a synthetic 1-based `key` per choice: the answer route
// validates it against the recorded choices and hands it to the agent host. The key is shown in front of the label
// (`2. Yes`), the numbering a tool-permission dialog has always had. Purely textual, no React/DOM dependency, so it is
// unit-testable on its own (see the paired test).

/** One choice as the webview receives it (`PendingTmuxPrompt["choices"][n]`). */
export interface TmuxChoiceLike {
  key: string;
  label: string;
}

/** The button text for a card choice: `"<key>. <label>"` (`"2. Yes"`). */
export function tmuxChoiceLabel(choice: TmuxChoiceLike): string {
  return `${choice.key}. ${choice.label}`;
}
