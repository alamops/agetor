# Investigation — notes next to a selected option on Claude's question card

| Field | Value |
| --- | --- |
| Date | 2026-12-06 |
| Change | On the "Claude is asking" card, text typed while an option is selected becomes a **note sent with that option** (today it replaces the option), and clicking the selected option again **unselects** it. This brief informs how the note reaches Claude and which surfaces change. |
| Agents | Inline research, 1 web-fetch agent, 2 live spikes (Claude TUI, radio behaviour) |
| Flags | none |
| Base | `1714df1b` (v1.2.4), Claude Code 2.1.337, haiku |

Owner's words: "In Claude Code answers, rather than the textfield be custom answers only, it can be notes when one option is selected, to be sent in addition to the selected option. Though we must be able to unselect the selected option too when clicking on that again."

## 1. What we know

**Current behaviour**

- One component, `AskQuestionsCard` (`src/mainview/components/kanban/RunPanel.tsx:9430`), draws the question cards of four sources: Claude (`scraper`), `cursor`, `opencode`, `antigravity`.
- Single-select options are native `<input type="radio">`. `togglePick` sets `selected: [label]` and has no way back to empty. Multi-select already toggles.
- Claude, single-select, option **and** text: the text wins and the option is dropped. This is deliberate and repeated in four places:
  - the planner: `planAskAnswers` (`src/bun/claude-questions.ts:753`)
  - the fallback message: `formatAnswersMessage` (`:692`)
  - the review line: `answerSummary` in the card
  - the placeholder: "Custom answer — replaces the selection" (`RunPanel.tsx:9733`)
- It came from PR #246 (decision D6 in `docs/plans/askuserquestion-2-1-284-parsing.md`), because Claude's "Type something" row is itself one of the choices.
- Claude, multi-select, options and text: both are sent already; the text is one more checked row.

**How an answer reaches Claude**

- `POST /ask-questions/:id/answer` (`src/bun/server.ts:8349`) → `planAskAnswers` → `driveAskAnswers` (`src/bun/claude-tmux.ts:3107`), which sends keys into the live modal.
- What can't be typed (multi-line, over 400 characters, control characters, no Type row) goes through the fallback: Escape, then a pasted follow-up message. Claude first sees "declined to answer", and a paste of 20 or more characters can arrive wrapped as lower-trust `<pasted_content>`. It is the worse path.

**What Claude Code supports (read from the 2.1.337 binary, confirmed live)**

- Claude has native notes: `annotations[question].notes`, shown to the model as `"Q"="Option" … notes: <text>`.
- It records them **only** for a single-select question where at least one option has a preview (`!multiSelect && options.some(o => o.preview !== undefined)`). In every other layout they are dropped.
- The official user-input docs describe `answers` (label, or the user's text) and a card-wide `response`. They document no per-option notes field: <https://code.claude.com/docs/en/agent-sdk/user-input.md>.
- A PreToolUse hook could answer with `updatedInput`, but Agetor removed its hook on purpose (PR #54, then `6586fb10`, "fully non-invasive"). Not a candidate.

**Wire format**

- The answer entry is `{ selected, selectedOptionIds?, custom? }` (`src/bun/interactions.ts:160`). The CLI and the TUI never send an option together with `custom` for a single-select question, so giving that pair the new meaning breaks no existing client.
- **No new field, no migration and no `packages/remote-protocol` schema change are needed**: only `AskQuestionsRequest` is generated there, not the answer.
- Phone step-up class for this route is `content` + `unlock` for any answer body (`src/bun/remote/route-classes.ts:123`); unchanged.

**Other harnesses cannot take option + text on a single-select**

- Cursor: typed text is unsupported (`CURSOR_ASK_FREEFORM`).
- OpenCode and Antigravity: a field holds an option or text, and the server refuses both with a 400. Their cards already clear one when the other is used (`src/mainview/lib/opencode-interactions.ts`).

**Contract:** the owner's request above; there is no separate spec or ticket.

**Standards that apply**

- `CLAUDE.md`, "Agetor never adds its own text to a message, and nothing it puts in a prompt names the product". This bears on how an option and a note are joined (question 1).
- `CLAUDE.md`, webview rules: semantic colour tokens; `text-2xs` / `text-3xs` for new small text.
- `CLAUDE.md`, text the CLI/TUI prints from stored or third-party data goes through `src/shared/terminal-text.ts`. The Claude branch of `answerAsk` / `AnswerOverlay` prints labels raw today.
- Behaviour changes update `docs/architecture/harness-claude-code.md` (lines 17–24) in the same change.
- No real tickets, client names or account names in fixtures.

**Runtime and trust:** one core process per machine. Senders are the app, the CLI token and a paired phone; all already reach this route with free text. Nothing new is exposed.

## 2. What we proved

All Claude runs: 2.1.337, haiku, isolated tmux socket, hooks off, only `AskUserQuestion` enabled. Results read from the session JSONL.

| Question | Verdict | Evidence |
| --- | --- | --- |
| Preview layout: can an option carry a native note? | **Yes** | `Down, n, <text>, Enter` → `answers: "Topbar"`, `annotations.notes: "keep it under 48px; no logo"` |
| Same for the **first** option, without moving the cursor? | **No, the option is lost** | `n, <text>, Enter` → `=(no option selected) notes: …`. Claude picks the focused option only if the cursor moved on that question |
| First option, with the fix? | **Yes** | `Down, Up, n, <text>, Enter` → `"Sidebar"` + notes |
| Plain layout: type in the Type row, then pick an option? | **The text is lost** | → `"Green"`, `annotations: {}` |
| Plain layout: one combined string in the Type row? | **Yes** | `Red — use a darker shade, not crimson` → recorded verbatim; haiku replied "You chose Red, and your extra instruction was to use a darker shade" |
| Three questions (preview, plain, multi), each option + note, 80x24? | **Yes** | One submit, one tool result; the model matched every note to its option |
| Multi-select: option + text? | **Yes, as today** | `Ham, "cut them thin, please"`. Claude quotes an item that contains `, ` |
| Multi-line text in the modal? | **Yes** | `C-j` in the Type row, and `paste-buffer -p -r` in the Type row and the notes field, all recorded with newlines and no `<pasted_content>` wrapper. Needs no Escape fallback |
| 400-character note in the preview layout at 80x24? | **Delivered, but the echo check must change** | Recorded in full; the pane shows only the **last** 5 rows, so today's "first 40 characters" check would fail |
| React radio: does clicking the checked option unselect it? | **Yes, Chromium and WebKit** | `onClick={() => picked && clear()}` next to `onChange`: label click, input click, switch and arrow keys are all correct |
| Same with Space on the checked radio? | **Not by itself** | Browsers send no click; a small `onKeyDown` fixes it in both engines |
| Would today's tests notice? | **Only the planner's** (read, not run) | `claude-questions.test.ts:454`, `:920`, `:991` pin "custom wins" and must change. No test clicks an option on a Claude card: the component tests are static markup, and no e2e spec opens one |

Spike scripts were throwaway (session scratchpad) and the Claude sessions were deleted; the key sequences above are enough to repeat them.

## 3. What we're assuming

- **The notes feature is about Claude cards.** If it should cover Cursor, OpenCode or Antigravity, it can't: their protocols refuse it.
- **Text keeps its content when the selection changes.** Selecting makes it a note; unselecting makes it a custom answer again. If selecting should clear it, the card needs a different draft rule.
- **The preview layout keeps its `n` key and "Add notes on this design…" placeholder.** If a future Claude changes them, the guard must refuse to type and use the existing fallback.
- **Larger models read `Option — note` as well as haiku did.** Only haiku was tested.

## 4. What we must ask the owner

1. **How should the option and the note be joined in the plain layout?** Claude has no notes slot there, so both go into one string. Recommended: `Red — use a darker shade` (the option's exact label, a dash, the user's words; no word added by Agetor). Alternative: `Red. Notes: …`, which is more explicit but adds a word.
2. **Should multi-line notes go straight into Claude's question?** Today a line break triggers "decline, then send a message". Recommended: yes, since notes invite longer text and both input methods worked. It also improves plain custom answers. Text over 400 characters needs a size check before its limit is raised.
3. **Multi-select questions: is the text a note there too?** Claude receives the same thing either way (one extra item). Recommended: label it a note once something is ticked, and leave the delivery alone.
4. **Does click-to-unselect apply to every card, or Claude's only?** Recommended: every card. The options are shared code, and an empty answer already disables "Review answers".
5. **Should the terminal answer surfaces get notes too?** That means `agetor answer` and the dashboard. Recommended: yes (an optional note after picking an option), to keep parity.

## 5. Completeness inventory

**Callers and surfaces that change**

- Card: `RunPanel.tsx` — `AskQuestionsCard` (`:9430`), its doc comment (`:9418`), `togglePick`, `answerSummary`, placeholders (`:9723–9733`), radio inputs; `askCardAnswerBody` (`:9398`) already sends both fields.
- Copy that says "custom answer": `RunPanel.tsx:2533` (comment) and `:7861` (tool-block footer).
- Form-card toggles, if question 4 is "every card": `opencodeTogglePick` (`src/mainview/lib/opencode-interactions.ts`).
- Planner: `claude-questions.ts` — `planAskAnswers`, `formatAnswersMessage`, `DriveStep`, `AskAnswer`, `MessageFallbackReason`, the header comment.
- Driver: `claude-tmux.ts` — `driveAskAnswers` (`:3107`), `paneShowsTypedAnswer`, `paneFocusedRowIsEmptyType`, `escapeTypedTrailingSemicolon`.
- Route: `server.ts:8349`. Logic should not change; its comments describe the fallback.
- CLI/TUI, if question 5 is yes: `src/cli/answer-logic.ts` (`buildAskAnswer`), `src/cli/commands/answer.ts` (`answerAsk`), `src/cli/tui/AnswerOverlay.tsx`.

**Entry points to wire:** none new. Same route, same component.

**Existing data to backfill:** none. Claude cards live in memory and answers are stored by Claude.

**Docs:** `docs/architecture/harness-claude-code.md:17–24`; comments in `interactions.ts` (`:50–72`, `AskQuestionsAnswer`) and `src/mainview/lib/api.ts`.

**Orphaned by the change:** the single-select "custom wins" branches. `no-type-row` stays, for text with no option in the preview layout. `multiline-custom` goes if question 2 is yes.

**Tests**

- Update: `src/bun/claude-questions.test.ts`, `src/bun/claude-tmux-askdrive.test.ts`, `src/cli/answer-logic.test.ts`, `src/cli/tui/AnswerOverlay.test.tsx`.
- Add: fixtures for the notes field (placeholder, typed, long) in `src/bun/fixtures/askuserquestion/`; an e2e spec for the Claude card (select, note, review, unselect).

## 6. Runnability

- First: `export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"` and `bun install` (this worktree has no `node_modules`).
- App: `bun run dev:hmr`, data in `~/.agetor-dev`. Never use `~/.agetor`.
- Gate: `bun run check`. Single files: `bun test src/bun/claude-questions.test.ts src/bun/claude-tmux-askdrive.test.ts`.
- E2E: `bun node_modules/@playwright/test/cli.js test <spec>`, with nvm's Node 24 first on `PATH`, one run at a time.
- **No e2e seam opens a Claude question card today.** The closest pattern is `e2e/claude-tmux-prompt-actions.spec.ts`: a fake-driver marker (`src/bun/agents.ts:1497`) registers a fake pane. The other route is `page.route` on the pending-interactions response.
- A live check against real Claude is still needed: no automated test covers the real modal.

## 7. Risks and blast radius

- **Wrong answer sent silently.** Skipping `Down, Up` for option 1 in the preview layout drops the option. The reverse trap: text with **no** option must not use `n` + Enter, because Agetor's own preview scan moves the cursor, so Claude would pick option 1. Keep the message fallback there.
- **Typed text read as hotkeys.** If `n` is swallowed, letters and digits act as keys. Type only after the pane shows the empty notes placeholder; otherwise abort as the Type row does.
- **Echo check.** With a combined string, a label over 40 characters means the note is never verified. With a long note, the start is off screen. Check the end of the text too.
- **Length.** The 400-character cap covers label + separator + note in the plain layout.
- **Unknown label.** The single-select text branch skips label validation today. With option + note the label must be checked before anything is typed.
- **Fallback must agree.** `formatAnswersMessage` has to send option + note as well, or a fallback would lose the option.
- **Shared component.** Changes must not let Cursor, OpenCode or Antigravity single-select cards send option + text. `e2e/cursor-ask.spec.ts`, `opencode-server.spec.ts` and `antigravity-integration.spec.ts` cover them.
- **Rollback:** revert the commit; no data changes.
