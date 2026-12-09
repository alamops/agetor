# Plan — Notes with a selected option on question cards

| Field | Value |
| --- | --- |
| Date | 2026-12-06 |
| Source | Pipeline task text (quoted in §1), `docs/plans/claude-answer-notes-investigation.md`, the owner's grill (decisions cited below as *owner (grill)*; the record itself stays out of git) |
| Flags | none |
| Gates | grilled by owner; plan not approved yet; built unattended, so the changes in §11 are unratified |
| Status | implemented on the branch (waves 1–4 committed); code review round 3 clean (round 1 and 2 fixes included); T9 e2e complete. Live check T10 on Claude 2.1.337 (Haiku): cases 1–8 and 10 passed, M2 and M3 passed on 2026-12-07, Sonnet and Opus passed in the review runs, case 9 was not run (superseded; see §10) |
| Review page | <https://claude.ai/artifact/GpuXnktFMcVBXRgYVVbWdo> (private to the owner). Every plan change updates this file and that page |
| Branch | `feature/agetor-claude-code-answers` (the task's branch; no `implement/<slug>` cut) |
| Base SHA | `7c2f89ea` for this build (waves 1a/1b were already committed on the branch); planned against `1714df1b`, v1.2.4 |

Evidence labels: **measured** = seen on a real Claude Code 2.1.337 terminal or in a test run; **read** = read in code or installed files; **judgment** = a choice with no proof behind it.

## 1. Objective & success criteria

> "In Claude Code answers, rather than the textfield be custom answers only, it can be notes when one option is selected, to be sent in addition to the selected option. Though we must be able to unselect the selected option too when clicking on that again."

| # | Done when | Production path that produces it | Tasks |
| --- | --- | --- | --- |
| S1 | On a Claude card, picking *Red* and typing *use a darker shade* makes Claude record `Red. Notes: use a darker shade` | `AskQuestionsCard` → `POST /ask-questions/:id/answer` → `planAskAnswers` → `driveAskAnswers` | T1, T3, T4, T5 |
| S2 | On a Claude question whose options have previews, the note reaches Claude's own notes field and the option is recorded separately | same, through the new `note` step | T3, T4 |
| S3 | Clicking the picked option again (or pressing Space on it) unselects it, the text stays, and Review is disabled when nothing is left | `toggleAskPick` + the radio handlers in `AskQuestionsCard` | T1, T5 |
| S4 | OpenCode, Antigravity and Cursor cards send option and note together, and Cursor accepts custom answers | `formPicksFromBody`; `cursorAskReply` | T4 |
| S5 | `agetor answer` and the dashboard can add a note | `answerAsk` / `answerFormAsk`; `AnswerOverlay` `n` key | T6 |
| S6 | Multi-question and multiple-choice Claude cards are really submitted on Claude 2.1.337, and success is never reported without seeing the review screen | `detectAskModal`, `driveAskAnswers` | T2 |

S6 was not in the request. Notes on multi-question cards can't work without it, and it is probably broken in the released app today (§2.2).

## 2. Context & constraints

### 2.1 How answers travel today (read)

- One card, `AskQuestionsCard` (`src/mainview/components/kanban/RunPanel.tsx:9430`), draws questions from four sources: `scraper` (Claude), `cursor`, `opencode`, `antigravity`. fx, Codex, Gemini and Copilot have no question cards.
- All answer `POST /ask-questions/:id/answer` (`src/bun/server.ts:8349`) with one `{selected, selectedOptionIds?, custom?}` per question. **The body can already carry an option and text together**, so there is no new field, route, migration or phone-protocol change.
- What each side does with both today: Claude single choice, text replaces the option (`claude-questions.ts` `planAskAnswers`); OpenCode/Antigravity, refused (`interactions.ts:1452`); Cursor, text dropped or refused (`src/shared/cursor-ask.ts:322`).
- Claude is answered by keystrokes into its tmux modal. The default detached pane is **80×24**.

### 2.2 Facts measured on Claude Code 2.1.337

Haiku, isolated tmux socket, 80×24, 33 captures. Key screens are in Appendix A.

| Fact | Why it matters |
| --- | --- |
| The review screen no longer says "Ready to submit your answers?" (also absent from the installed 2.1.333–2.1.337 binaries). `detectAskModal` returns null on it | `driveAskAnswers` reads null as "modal closed": it never presses the final Enter and returns success. **The end-to-end effect in Agetor is inferred from code, not yet seen**; T10 confirms it on the unmodified build |
| With the notes field focused, the footer usually wraps as `· Esc` / `to cancel`. `detectAskModal` returns null | Agetor would think the question closed while typing a note |
| Together, today's detector misses the open modal in **16 of 33** captures. The rules in §3.2 classify all 33, plus all 24 existing fixtures, correctly | Pinned in T2 |
| The notes row reads `press n to add notes` (closed), `Add notes on this design…` (open, empty), or the text. It exists only in the preview layout | Three states the driver can check before each key |
| On option 1, `n` needs `Down, Up` first, or Claude records "(no option selected)" | Planner emits it |
| Text left in the notes field is sent with a later plain pick, **even of another option** | Every preview answer must verify the field (I3) |
| `Escape` inside the field leaves it and keeps the text. `Escape` outside it declines the whole question | Escape only when the empty placeholder is visible (I4) |
| `Ctrl+U` clears one visual row per press; arrows are ignored while focused | Cleanup is a bounded loop |
| A bracketed paste (`paste-buffer -p -r`) of 400 characters on 25 lines was recorded verbatim in both fields, with no `<pasted_content>` wrapper and no `[Pasted text]` collapse | Chosen for multi-line text |
| A tall typed answer scrolls its own `❯` row off screen; a long note shows only its last 5 rows | The "did it land" check must match the visible tail |
| At machine load ~105, a repaint took over 0.6 s | Today's 400 ms guard is too short |

### 2.3 Other agents (no owner account used; owner (grill))

- **OpenCode 2.1.3 (read):** every question field takes typed text of any length; the model sees `"Q"="answer"`.
- **Cursor 2026.10.22 (read):** an `answered` reply keeps only option ids. `skipped` becomes a rejection carrying `reason`. **Unknown:** whether the model acts on the reason.
- **Antigravity (read + web):** `<q>_other` maps to a write-in answer. **Unknown:** how an `_other`-only reply reaches the model.

### 2.4 Repo rules that bind this change

- `CLAUDE.md`: "Agetor never adds its own text to a message". `Notes:` is an owner-approved exception and must be listed there (D1).
- `CLAUDE.md`: every spawn goes through `coreSpawn` (the driver's `tmux()` helper already does); `src/shared/` has no runtime imports; terminal output of stored text goes through `escapeControlChars` / `escapeFreeText`; use status tokens, not palette classes; update the subsystem doc in the same change.
- `docs/architecture/pasted-content.md`: nothing is wrapped or prefixed around a message.
- Never use the owner's Antigravity, OpenCode or Cursor accounts. Never run a branch build on `~/.agetor`.
- No `git stash` or checkout of files a task doesn't own.

## 3. Approach & key decisions

### 3.1 Owner decisions (grill)

| # | Decision |
| --- | --- |
| D1 | Joined text is `Red. Notes: use a darker shade` |
| D2 | All four agents with question cards |
| D3 | Claude previews: native notes field. If it can't be confirmed on screen, type nothing and report "not delivered"; no message fallback |
| D4 | Claude ordinary single choice: joined text in the `Type something` row |
| D5 | Line breaks go straight into the question, for notes and custom answers |
| D6 | The 400-character limit stays. In the ordinary layout it covers option + `. Notes: ` + note. Longer text uses the existing message fallback, with option and note both in it |
| D7 | OpenCode: joined text as the typed answer, where typed text is allowed |
| D8 | Antigravity: joined text in `<q>_other`, `<q>` left out (**judgment**, medium confidence) |
| D9 | Cursor, waiting question: any typed text → reply `skipped` with all the card's answers in `reason`. No typed text → `answered`, unchanged |
| D10 | Cursor card no longer waiting: the existing follow-up message also carries the text |
| D11 | Only the placeholder changes; no label above the box |
| D12 | Multiple choice: same box, sent as today (one more item, no `Notes:`) |
| D13 | Click again unselects, on every card; Review stays disabled while a question has no answer |
| D14 | Text is always kept when the selection changes |
| D15 | Review shows the option, then `Note: …` below it, with line breaks |
| D16 | A fast double-click is two clicks |
| D17 | The card rules apply to every agent; a question that takes no typed text shows no box |
| D18 | Dashboard: `n` on an option adds a note. `agetor answer`: optional note prompt after a single-choice pick |
| D19 | Live check on the owner's Claude account, dev data folder: Haiku for every case, one short run each on Sonnet and Opus |
| D20 | No use of the owner's Antigravity, OpenCode or Cursor accounts |

### 3.2 Pinned interfaces

Implement these as written; the regexes and rules were run against the captures.

```ts
// src/shared/answer-note.ts — the ONLY place "Notes:" is written (I1)
export function joinAnswerNote(label: string, note: string): string {
  const l = label.trim();
  return `${l}${/[.!?]$/.test(l) ? "" : "."} Notes: ${note.trim()}`;
}

// src/shared/ask-draft.ts — one draft rule for every card (I2)
export interface AskDraft { selected: string[]; custom: string }
/** Multi: toggle. Single: same value → unselect, other value → replace. Text is never touched. */
export function toggleAskPick(d: AskDraft, value: string, multi: boolean): AskDraft;
/** A pick, or non-blank text where the question takes text. */
export function askDraftAnswered(d: AskDraft, takesText: boolean): boolean;
/** selected.length > 0 ? "Add a note (optional)" : "Type your own answer" */
export function askTextPlaceholder(d: AskDraft): string;

// src/bun/claude-questions.ts
const FOOTER_SIGNATURE = /Esc[ \t]*\n?[ \t]*to[ \t]*\n?[ \t]*cancel/;
/** 2.1.333+: the review screen is recognised by its last two rows. The old signature still counts. */
const REVIEW_CHOICES = /(?:^|\n)[ \t]*[❯›]?[ \t]*1\.[ \t]*Submit answers[ \t]*\n[ \t]*[❯›]?[ \t]*2\.[ \t]*Cancel\s*$/;
export type DriveStep =
  | NavKey
  | { type: "text"; text: string }
  | { type: "notes-settle" }                                // review M1: runs BEFORE the moves
  | { type: "note"; text: string | null; index: number };   // index = the option the cursor must be on
export type NotesField = { state: "closed" | "empty" } | { state: "text"; text: string };
/** null = no notes row on the pane. */
export function readNotesField(pane: string): NotesField | null;
/** The only reader the driver uses (review S1): null unless `detectAskModal(pane) === "question"`. */
export function readQuestionNotesField(pane: string): NotesField | null;

// src/bun/claude-tmux.ts
driveAskAnswers(...): Promise<boolean | "typed-abort" | "notes-abort">;

// src/shared/cursor-ask.ts — replaces CURSOR_ASK_FREEFORM, cursorAskCanAdvance, cursorAskWireCustom
export interface CursorAskMappedAnswer { questionId: string; selectedOptionIds: string[]; text?: string }
export function cursorAskReply(questions, answers):
  | { outcome: "answered"; answers: Array<{ questionId: string; selectedOptionIds: string[] }> }
  | { outcome: "skipped"; reason: string };   // reason = formatCursorAskFollowup(questions, answers)
```

**`readNotesField`.** From the bottom row up, find `/^(.*?\s{2,})Notes: ?(.*)$/`. The text starts at column `m[1].length + 7`. Join `m[2]` with `row.slice(column)` for every row down to the next `─` rule, and trim. `press n to add notes` → closed; `Add notes on this design…` → empty; anything else → text. Options can sit to the left of these rows, so ignore what is left of the column.

**Did a typed answer land** (`paneShowsTypedAnswer`), comparing with all whitespace removed:

1. An empty focused `Type something` row → false.
2. Single-line text: today's 40-character prefix match still counts as landed.
3. Otherwise find the last `Chat about this` row and the `─` rule above it. Take every row above the rule (also try without a last row matching `/^ {5}(?:Next|Submit)\s*$/`). Landed when that text ends with the answer, or is non-empty and the answer ends with it (the top scrolled away).

**Did a note land:** the field reads `text`, and the typed note ends with the visible text, whitespace ignored.

**Planner, single choice** (`text` = trimmed, `\r\n` and `\r` → `\n`):

| Order | Option | Text | Layout | Result |
| --- | --- | --- | --- | --- |
| 1 | any | any | any | Unknown label, or more than one option → message `unknown-option` (now checked before any text is typed) |
| 2 | none | none | any | message `empty-answer` |
| 3 | any | control characters other than `\n` in what would be typed, option label included | any | message `unsafe-custom` |
| 4 | none | yes | previews (`hasTypeRow === false`) | message `no-type-row` |
| 5 | yes | yes | previews | over 400 (note alone) → message `custom-too-long`; else `notes-settle`, moves, `{note: text, index: idx}`, `Enter`. Moves = `Down × idx`, or `Down, Up` for option 1 |
| 6 | yes | none | previews | `notes-settle`, `Down × idx`, `{note: null, index: idx}`, `Enter` |
| 7 | yes | yes | ordinary | `joinAnswerNote` over 400 → message `custom-too-long`; else `Down × options`, `{text: joined}`, `Enter` |
| 8 | none | yes | ordinary | as today, line breaks allowed |
| 9 | yes | none | ordinary | as today |

Multiple choice is unchanged except that line breaks are allowed. The `multiline-custom` reason is deleted. `formatAnswersMessage` uses `joinAnswerNote` for a single choice with both.

**Driver, `notes-settle` step (review M1):** claude ignores Up and Down while its notes field has focus, so the field is closed and emptied BEFORE the plan's moves. One read (no wait: the card is on screen). No question or no notes row → continue; `closed` → continue; `empty` → `Escape`, wait for closed; `text` → `n`, clear, `Escape`, wait for closed. A wait that times out → cleanup, `notes-abort`. A settle that follows an `Enter` (a later question) first waits until the pane shows a question other than the one the Enter left (`isOtherAskQuestion`: text and option labels; a partial frame of the old question is not a new one); if none appears in 2 s it is a `notes-abort` with no cleanup keys, because the old frame says nothing about the new question (review S4).

**Driver, `note` step.** First the cursor: the cursor row's own option number (`parseModalPane(...).cursorOptionIndex`, not the position among visible rows) must equal the step's `index`, positively read (polled up to 2 s for a repaint); otherwise cleanup and `notes-abort` with nothing typed. Once the note landed it is read again (three reads) before the Enter, and only a DIFFERENT option, positively read, aborts: a long note can scroll the option rows off a short pane, and an unreadable cursor is not a wrong one (review M3). The notes field is read only while `detectAskModal` says `question` (review S1), so an indented `Notes:` row in ordinary output is never typed into, cleared or escaped.

| Field on screen | `text: null` | `text: "…"` |
| --- | --- | --- |
| no notes row | continue (older Claude) | `notes-abort`, no key sent |
| closed | continue | `n` → wait for empty → enter text → wait for landed → continue |
| empty | `Escape` → wait for closed → continue | enter text → wait for landed → continue |
| text (left over) | `n` → clear → `Escape` → wait for closed → continue | `n` → clear → enter text → wait for landed → continue |
| any wait times out | cleanup, `notes-abort` | cleanup, `notes-abort` |

- *Clear* = `send-keys -N 20 C-u`, re-read, until empty; at most 25 rounds. Pressing `n` while the field is already focused only types an `n` that gets cleared.
- *Cleanup* = clear; only once the field reads empty, one `Escape`; wait for closed. With no notes row on screen it sends nothing. If the note belonged to the **first** question, it then presses `Up`, re-reading each time, until option 1 is focused (the bounded loop at the end of `captureTabWithPreviews`, extracted and shared), because the collector only registers a card from there. It also runs when a drive that typed a note ends without success.
- On a **later** question it stops after `closed`. Earlier answers are already in the modal, so a replay could untick boxes or type twice. The collector never registers a wrong card from a later tab (read: its walk always runs into the review screen); after three tries the generic "waiting at a prompt" card takes over, with the earlier answers kept.
- *Enter text*, shared with the Type row: one line → `send-keys -l` as today, with the trailing-`;` escape; several lines → `load-buffer -` with the text on stdin, `paste-buffer -p -r -d`.
- Waits: 20 × 100 ms for guard, landed, review and verify; they return as soon as they succeed.

**Review rule (S6).** When `confirmsReview` is set, a missing modal counts as success only after the confirm Enter was sent. Otherwise keep polling, then return false.

**Route, `notes-abort`:** nothing is sent to Claude (no `dismissAskModalForMessage`, no `sendInput`). The answer text from `formatAnswersMessage` goes to the task's Messages tray with the existing op `orchestrator.restashText`. The response is `{ok: false, delivery: "drive", withheld: true, savedToBacklog: true, reason: "Claude's notes field or the picked option couldn't be confirmed, so nothing was sent — your answer is saved in the Messages tray"}`. If the op answers `skipped` (task archived or deleted) or throws: no `withheld`, `savedToBacklog: false`, the reason says the answer couldn't be saved to the Messages tray, and the reply carries the text as `unsavedAnswer` so the client can keep it. Then `resolveAskCard`, as for any failed drive. The card already shows this response shape as a toast and refreshes the tray.

**Form cards** (`formPicksFromBody`): single choice with option and text → no value, `typed = joinAnswerNote(option label, text)`. The existing mappers then produce `{key: joined}` for OpenCode and `{<q>_other: joined}` for Antigravity.

### 3.3 My additions (the owner can veto each one)

| # | Addition | Why |
| --- | --- | --- |
| P1 | S6, the review-screen fix, as the first commit | Notes on multi-question cards depend on it, and it can ship alone |
| P2 | A preview answer **without** a note also checks the notes field | Otherwise leftover text goes out under the user's name (measured) |
| P3 | When a note can't be confirmed, the answer text is saved to the task's Messages tray. Nothing is sent | D3 makes "not delivered" a planned outcome; without this, the typed note is lost. It reuses the tray that withheld messages already go to |
| P4 | Longer waits (up to 2 s) | 0.6 s was too short under load (measured). Cost: a real failure takes longer to report |

### 3.4 Rejected

| Alternative | Why not |
| --- | --- |
| A separate `note` field in the request | The body already carries both; a new field would touch the CLI, phone protocol and older clients for nothing |
| Pick the option, then send the note as a message | Claude starts acting before the note arrives |
| Line breaks with `C-j` between typed segments | Works (measured), but needs one `;` escape and one tmux call per line. Paste is a single operation |
| Refuse to show a card while the notes field holds leftover text | Leads to the generic card, whose buttons would send that text |
| After a failed note, reopen the card with the old picks and text | A later question can't be replayed safely over a half-answered modal, and the terminal and phone would still lose the text |
| Antigravity: option in `<q>` and note in `<q>_other` | No source says `agy` uses both; the option could be lost |

## 4. Work breakdown — implementation tasks

| ID | Goal | Owned files | Depends on | Risk | Wired by |
| --- | --- | --- | --- | --- | --- |
| T1 | Shared join and draft rules | `src/shared/answer-note.ts`, `src/shared/ask-draft.ts`, and their `.test.ts` files (all new) | — | none | T3, T4, T5, T6 |
| T2 | Recognise the 2.1.337 screens; never report an unconfirmed review as sent | `src/bun/claude-questions.ts`, `src/bun/claude-tmux.ts`, `src/bun/claude-questions.test.ts`, `src/bun/claude-tmux-askdrive.test.ts`, `src/bun/claude-tmux.test.ts`, `src/bun/claude-tmux-scraper.test.ts`, `src/bun/fixtures/askuserquestion/v337_*.txt` (new) | — | state, external | the scraper tick and the answer route, already live |
| T3 | Claude planner and driver: notes, joined text, line breaks | `src/bun/claude-questions.ts`, `src/bun/claude-tmux.ts`, `src/bun/claude-questions.test.ts`, `src/bun/claude-tmux-askdrive.test.ts`, `src/bun/orchestrator-paste-withheld.test.ts` | T1, T2 | trust, external, state | T4 (route) |
| T4 | Form cards, Cursor replies, answer route | `src/bun/interactions.ts`, `src/bun/cursor-acp.ts`, `src/bun/server.ts`, `src/shared/cursor-ask.ts`, `src/shared/cursor-ask-verdict.ts`, and tests `interactions.test.ts`, `cursor-acp.test.ts`, `server-cursor-ask.test.ts`, `db-cursor-ask.test.ts`, `server-opencode-interactions.test.ts`, `server-antigravity-ask.test.ts`, `antigravity-assembled.integration.test.ts` (in `src/bun/`), `src/shared/cursor-ask.test.ts`, `src/bun/server-claude-ask.test.ts` (new) | T1 | trust, external | `POST /ask-questions/:id/answer` |
| T5 | The card | `src/mainview/components/kanban/RunPanel.tsx`, `RunPanel.antigravity.test.tsx`, `src/mainview/lib/opencode-interactions.ts` + test, `src/mainview/lib/api.ts` (doc comment), `e2e/cursor-ask.spec.ts` | T1 | state, platform | `RunEventList` renders the card |
| T6 | Terminal | `src/cli/answer-logic.ts`, `src/cli/commands/answer.ts`, `src/cli/tui/AnswerOverlay.tsx`, `src/cli/usage.ts`, `src/cli/api-client.ts` (response type), and tests `src/cli/answer-logic.test.ts`, `src/cli/answer.test.ts`, `src/cli/tui/AnswerOverlay.test.tsx` | T1 | none | `agetor answer`, the dashboard's `g` |
| T7 | Fake Claude question card for e2e | `src/bun/claude-tmux.ts`, `src/bun/agents.ts`, `src/bun/agents-fake-claude-ask.test.ts` (new) | T3, T4 | tests | prompt marker, only under `AGETOR_CLAUDE_DRIVER=fake` |
| T8 | Docs | `CLAUDE.md`, `README.md`, `docs/architecture/harness-claude-code.md`, `harness-cursor.md`, `harness-opencode.md`, `harness-antigravity.md`, `testing-seams.md` | T2–T6 | none | — |

### Acceptance

**T1.** `Red` → `Red. Notes: x`; `Use Redis?` → `Use Redis? Notes: x`; `Red (Recommended)` → `Red (Recommended). Notes: x`; a multi-line note keeps its lines. Draft rows in §7.2 pass.

**T2**
- Every `v337_*` fixture (Appendix A) classifies as in §2.2; all existing fixtures are unchanged.
- `sliceModalRegion` finds a footer wrapped as `Esc` / `to cancel`.
- Given a `confirmsReview` plan, when the review screen appears, then exactly one Enter confirms it and the result is true.
- Given a `confirmsReview` plan, when the modal disappears before any review screen, then the result is false and no Enter was sent.
- A flat single-question plan still succeeds when the modal closes.
- `dismissAskModalForMessage` does not treat the review screen, or a focused notes field, as gone.
- Update the header comment's state machine to 2.1.337.

**T3**
- Every planner row (§3.2) and every driver cell has a test; the fake tmux gains `load-buffer` / `paste-buffer` and scripted pane changes.
- No `Escape` is recorded while the last captured pane isn't the empty placeholder.
- With no notes row and a note to send, no `n`, text or Enter is recorded.
- A note that doesn't land: cleaned up, `notes-abort`, no Enter. First question: the cursor ends on option 1. Second question: no `Left` or `Up` is sent.
- A swallowed final Enter after a note: false, then cleanup ran.
- Two questions (preview with note, ordinary with note): the exact key order ends on the review Enter.
- A `;` at the end of a single-line note survives.
- `orchestrator-paste-withheld.test.ts` is owned because it calls `formatAnswersMessage`.

**T4**
- OpenCode single + note → `{q: "Red. Notes: x"}`. Antigravity → `{q1_other: "Red. Notes: x"}` with no `q1`. Multiple choice unchanged for both. Text on a field that takes none → 400, as today.
- Cursor live: a pick alone → byte-identical `answered` reply. A note, a custom answer, or one custom answer on a two-question card → `{outcome: {outcome: "skipped", reason}}`, where the reason names every question and answer. Skip → `skipped` with no `reason` key.
- Cursor follow-up card: the message contains the note; a refused send still leaves the card open.
- `fakeAskResultContent` shows the reason, so e2e can see it.
- Claude route: `notes-abort` → the body in §3.2, one tray item with option and note, no message sent, card resolved; on an archived task, no claim of a save. `typed-abort` → message with option and note.
- `CURSOR_ASK_FREEFORM` and its three branches are gone; `CURSOR_ASK_RESUME` stays. Comments that say replies carry only typed or picked words name the `Notes:` exception.
- `cursor_asks.outcome` keeps storing the wire outcome; nothing reads its value except `IS NULL`.

**T5**
- All sources use `toggleAskPick`, `askDraftAnswered` and `askTextPlaceholder`; `opencodeTogglePick`, `opencodeSetCustom` and `cursorIgnoresCustom` are deleted.
- Radio: `onChange` picks; `onClick` on an already-picked radio unselects; `onKeyDown` Space on a picked radio calls `preventDefault` and unselects, because browsers send no click there (measured in Chromium and WebKit).
- The text box carries `data-testid="ask-questions-custom-<qi>"` on every card, and an `aria-label` equal to its placeholder.
- Review: `→ Red`, then `Note: …` with `whitespace-pre-wrap`; text alone shows as `→ text`. "Back" keeps everything.
- No new failure code: `withheld` + `savedToBacklog` already toasts and refreshes the tray. Update the comments that say a drive can't withhold (`api.ts`, `AskQuestionsCard`).
- The 400 toasts for Cursor, the tool-block footer (`:7861`) and the comment at `:2533` no longer say text is custom-only or refused.
- `e2e/cursor-ask.spec.ts`: typed text alone now enables Review; option + note finishes the run and the reason is visible.

**T6**
- Dashboard: `n` on an option opens the text box for that option (single choice: option + note; multiple choice: the ticked rows, plus the highlighted one, + text). Esc returns to the list. On Skip, Other, or a question that takes no text, `n` does nothing. The key hint lists `n note` where it works. Single choice commits on Enter, so there is no pick to undo.
- `agetor answer`: after a single-choice pick where text is allowed, `Note (optional)`; empty Enter sends no note; Ctrl+C cancels as elsewhere.
- Cursor refusals are removed. A failed answer prints the server's `reason` through `escapeFreeText`. Option labels on touched lines go through `escapeControlChars`.

**T7.** `FAKE_CLAUDE_ASK_PROMPT_MARKER = "__agetor_fake_claude_ask__"` (and `:preview`, `:two`) registers a real `scraper` card through `registerScrapedAskQuestions`. `driveAskAnswers` hands the plan to the fake when one is registered for the task; the fake emits `ask steps: <JSON>` and ends the turn. `:fail` returns `notes-abort` once, then re-registers the same questions. Inert unless `AGETOR_CLAUDE_DRIVER=fake`.

**T8.** `CLAUDE.md` lists `Notes:` among the documented exceptions. Each harness doc states what is sent and, for Cursor and Antigravity, what is unproven. README covers notes and unselecting in the card and terminal sections.

## 5. Work breakdown — test tasks

Unit and integration tests belong to the tasks above, so every barrier is green.

| ID | Layer | Covers | Owned files |
| --- | --- | --- | --- |
| T9 | e2e | S1–S4 through the real app and route (S5: T6's tests; S6: T2's tests and T10) | `e2e/claude-ask-notes.spec.ts` (new), `e2e/opencode-server.spec.ts`, `e2e/antigravity-integration.spec.ts` |
| T10 | live | S1, S2, S6 on real Claude | none; results go in §10 |

**T9 cases.** Claude, ordinary: pick + note → steps contain `Red. Notes: …`. Previews: steps contain the `note` step. Two questions. Click again and Space both unselect, text kept, Review disabled without text. Double-click on an unpicked option leaves it unpicked. Switch option, note stays. Review shows `Note:` with line breaks. `:fail`: the toast shows the reason, the tray holds the option and note, and a fresh card appears. OpenCode: Blue + note → the reply names `Blue. Notes: …`. Antigravity: the accepted content has `q1_other` and no `q1`.

**E2e decision: yes.** Claude's tmux modal itself can't run in e2e (the fake driver has no terminal), so the recorded-tmux tests in T3 and the live check in T10 cover that part.

**T10 cases** (Haiku; also case 1 on Sonnet and case 3 on Opus):

1. Ordinary, option + one-line note
2. Ordinary, option + multi-line note ending in `;`
3. Previews, option 1 + note
4. Previews, option 2 + multi-line note
5. Previews, text left in the notes field by hand, then a plain pick of option 1: no note recorded
6. Two questions (previews + ordinary), both with notes, through the review screen
7. Multiple choice, two ticks + note
8. Note over 400 characters: one message with option and note
9. **On the unmodified base build:** a plain two-question card, to confirm or refute the §2.2 inference
10. Extra `Ctrl+U` on an empty notes field does nothing

Optional, only if it runs isolated with no login: the real OpenCode server with a local fake model, option + note.

**Run recipe**

```bash
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
bun install                                   # the worktree has no node_modules
bun run check                                 # typecheck, lint:async, bun test
bun node_modules/@playwright/test/cli.js test e2e/claude-ask-notes.spec.ts   # nvm Node 24 first on PATH; one run at a time
```

Live check: a headless core from this branch on port 4319 with `AGETOR_DATA_DIR=$HOME/.agetor-dev`; delete the tasks it creates. Machine load was ~94 while planning, and the CLI tests are known to stall above 30, so check `uptime` before calling a timeout a failure. Compare failures with a run on the base commit.

## 6. Execution waves

| Wave | Tasks | Barrier |
| --- | --- | --- |
| 1 | T1, T2 | `bun run check` green. T2 is its own commit (slice 1, shippable alone) |
| 2 | T3, T4, T5, T6 | `bun run check` green; `e2e/cursor-ask.spec.ts` green. Review before wave 3 (trust, external) |
| 3 | T7, T8 | `bun run check` green |
| 4 | T9 | the three specs plus `cursor-ask.spec.ts` green |
| 5 | T10 | results recorded; a failed case goes back to its task |

T3–T6 change interfaces that the others in the wave use, so they code against §3.2 and the wave is checked together. No file has two owners in a wave; `claude-tmux.ts` passes from T2 to T3 to T7 across waves.

**Delivery.** Slice 1 = T2 (roughly 250 lines with fixtures). Slice 2 = the rest (roughly 1,200 lines, over half tests and docs). Default: one PR, slice 1 as its first commit.

## 7. Invariants, runtime shape & risks

### 7.1 Invariants

| # | Rule | Enforced in |
| --- | --- | --- |
| I1 | `Notes:` is written in one place | `joinAnswerNote` |
| I2 | Changing a pick never changes the text | `toggleAskPick` |
| I3 | Claude's notes field holds exactly what the card submitted before Enter, and the cursor is on the picked option | the driver's `notes-settle` and `note` steps |
| I4 | Outside the message fallback, `Escape` goes to a preview question only while the empty placeholder is visible | the driver's clear/cleanup helper |
| I5 | Nothing is typed before the target field is seen on screen; the notes field is never read off a pane that is not a question | the `text` and `note` guards, `readQuestionNotesField` |
| I6 | Success on a multi-question card requires a confirmed review | `driveAskAnswers` |
| I7 | Text containing control characters other than a line break is never typed or pasted | `planAskAnswers` |
| I8 | The notes field is closed before any Up/Down of a preview pick (claude ignores arrows while it has focus) | `notes-settle` step, emitted by `planAskAnswers` |

### 7.2 Draft transitions (every source)

| Before | Action | After |
| --- | --- | --- |
| nothing, text "x" | click Red | Red, "x" becomes a note |
| Red, "x" | click Red | nothing, "x" is a custom answer |
| Red, "x" | click Blue | Blue, "x" |
| Red, no text | click Red | nothing; Review disabled |
| nothing | double-click Red | nothing |
| Ham ticked, "x" | untick Ham | nothing, "x" |

### 7.3 What each agent receives

| Agent | Single: option + note | Single: text only | Multiple: ticks + text | Can't deliver |
| --- | --- | --- | --- | --- |
| Claude, ordinary | `Red. Notes: x` typed in the question | `x` | picks + `x` | message with option and note |
| Claude, previews | Red, and `x` in its notes field | message (as today) | no such layout | nothing sent; text saved in the Messages tray |
| OpenCode | `Red. Notes: x` | `x` | values + `x` | 400, card stays |
| Antigravity | `q_other: "Red. Notes: x"` | `q_other: "x"` | `q` + `q_other` | 400, card stays |
| Cursor, waiting | skipped, reason has every answer | same | same | card closed meanwhile → follow-up |
| Cursor, not waiting | message | message | message | 400, card stays |

### 7.4 Runtime and trust

- One core process. `askAnswersInFlight` keeps one answer per card; the driver runs inside `queueTmuxOp`, so a user message can't interleave. The scraper keeps reading the pane during a drive, which is why T2 must land before T3.
- Core quits mid-drive: the modal stays open in tmux, possibly with the notes field open and holding text. After reattach the scraper makes a new card; at the next answer the `notes-settle` step (I8) closes and empties the field BEFORE the moves, and the `note` step checks the cursor (I3). Without the settle, the moves are swallowed and the Enter submits the option that was already focused (review M1, reproduced live).
- Input comes from the app, the CLI token or a paired phone, all through one route with unchanged permissions. The new capability is a line break inside a field that was just confirmed on screen. Escape sequences can't ride in the paste (I7).

### 7.5 Risks

| Risk | Handling |
| --- | --- |
| Claude rewords these screens again | The note guard fails closed; I6 turns a silent loss into a visible error |
| Someone types in Claude's notes field in a terminal, then answers from the card | The field is settled first (I8), then the card's note is entered; the cursor is checked before Enter (I3) |
| A `Notes:` row in ordinary REPL output (not a question) | The driver reads the field only on a question screen (I5), so it never sends `Escape`, `Ctrl+U` or text into the REPL |
| Cursor's model ignores the rejection reason | Unproven by decision; the harness doc says so. A pick without text is unaffected |
| Antigravity's model doesn't see `_other` alone | Unproven by decision; the option name is inside the same text |
| The user finishes the question in the terminal during a multi-question drive | Agetor says "not delivered" although it was answered; rare, and better than the reverse |

## 8. Assumptions & open questions

- **For the owner:** should slice 1 ship as its own PR and release first? Default: no, same PR, first commit.
- **For the owner:** P1–P4 (§3.3) are my additions.
- Assumed: a label already ending in `.`, `!` or `?` gets no extra period.
- Assumed wording: placeholders `Type your own answer` / `Add a note (optional)`; review prefix `Note:`.
- Unproven: notes on Claude versions other than 2.1.337 (guarded by I5). An extra `Ctrl+U` on an empty field (case 10) and a plain pick of option 1 after a cleanup (case 5) were exercised live and are harmless (§10).
- No one-way door is open.

## 9. Completeness ledger

| Item | Disposition |
| --- | --- |
| Review screen and wrapped footer on 2.1.337 | In: T2 |
| Cursor custom answers; dead `CURSOR_ASK_FREEFORM` branches | In: T4, T5, T6 |
| Form cards' "option or text, not both" rule, in card, CLI and server | In: T4, T5, T6 |
| Message fallback carries option and note | In: T3 |
| A failed note loses the typed text (app, terminal, phone) | In: T3, T4 (P3) |
| Other failed drives lose the typed text, as today | Out: the answer may have landed, so saving a copy could lead to a double answer |
| Comments and docs that say Agetor adds no words | In: T4, T5, T8 |
| Existing rows | None: no schema or stored-data change |
| E2e for the Claude card, which has none today | In: T7, T9 |
| Generic "waiting at a prompt" card with leftover note text | Out: only appears when a question can't be parsed, and it sends whatever the terminal shows, as today |
| Raising the 400-character limit | Out: owner (grill) |
| Phone app screens | Out: owner (grill); the route accepts option + text from a phone with no protocol change |

## 10. Live results

Run on 2026-12-06 against the real `claude` 2.1.337, through a headless core built from this branch (`AGETOR_DATA_DIR=$HOME/.agetor-dev`, port 4319), model `claude-haiku-5-5`, the owner's Claude account as D19 allows. Every case went through the real card and the real `POST /ask-questions/:id/answer` route; what Claude received is quoted from its own `tool_result`. Every task was deleted afterwards (0 left in the dev database). Machine load was 100–230 during the runs.

| Case | Result | What Claude received |
| --- | --- | --- |
| 1 Ordinary, option + one-line note | **passed** | `"Which color?"="Green. Notes: use a darker shade"` |
| 2 Ordinary, multi-line note ending in `;` | **passed** | `Blue. Notes: line one` + line break + `line two;` as one answer |
| 3 Previews, option 1 + note | **passed** | the selected preview and `notes: keep it narrow` (the note went to Claude's own notes field) |
| 4 Previews, option 2 + multi-line note | **passed** | the Topbar preview and `notes: first line` + line break + `second line` |
| 6 Two questions (previews + ordinary), a note on each, through the review screen | **passed** | `Tabs` with `notes: layout note`, and `"Which color?"="Green. Notes: color note"`; the run ended in Review, so the 2.1.337 review screen was recognised and confirmed |
| 7 Multiple choice, two ticks + note | **passed** | `"Ham, Cheese, extra crispy"` (as before: no `Notes:` on a multiple choice) |
| 8 Note over 400 characters | **passed** | the route answered `delivery: "message"` and one follow-up message carried `Red. Notes: …` with the whole note |
| 5 Text left in the notes field by hand, then a plain pick of option 1 | **passed** (code review, Haiku, 2.1.337) | a plain pick of option 1 recorded `Sidebar` with no notes (the leftover was cleared and the field closed first) |
| 9 Plain two-question card on the unmodified base build | **not run** | the §2.2 inference is superseded: the review screen is recognised by its last two rows and case 6 confirms it on the branch build |
| 10 Extra `Ctrl+U` on an empty notes field | **passed** (exercised by case 5) | an extra `Ctrl+U` on an empty field is harmless |
| Sonnet and Opus runs (D19) | **passed** (code review) | Sonnet 5.5 (case 1) and Opus 5.5 (case 3) both quote the option and the note back correctly |
| M1 (code review round 1): a preview pick of option 2 while the notes field is open | **reproduced, then fixed and re-run** | Before the fix, with the field open: card pick `Topbar`, Claude recorded `Sidebar` (Up/Down are ignored while the field has focus), route answered `ok: true`; reproduced twice. After the fix (2026-12-06, Haiku, 2.1.337): the field opened by hand and holding `stale hand-typed`, card pick `Topbar` + note `keep it narrow` → Claude received `"Which layout?"="Topbar" selected preview:\nTOPBAR notes: keep it narrow`, the stale text was gone, and the task was deleted afterwards |
| M2 and M3 (code review round 2): a `☐` in the focused preview, and a five-line note on a 14-row pane | **passed** (code review round 3, 2026-12-07, Haiku, 2.1.337) | Fixed against the stateful simulator first (`previewGlyph`, `paneRows: 14`), red before the fix. Live: a plain pick, and a note that itself starts with the glyph, with a `☐` in the focused preview; the five-line note on a 14-row pane; a five-paragraph question on 80×24; and a multiple choice plus two preview questions with the same option labels (twice). Every answer reached Claude as picked; the tasks were deleted |

Nothing in cases 1–8 needed a code change; the code review's live run of cases 5 and 10 found M1, which did (§11).

## 11. Changes made during the build (the owner has not approved these)

- **Cursor text cap.** Any Cursor text (a note or a custom answer) is capped at 4096 characters per answer, as the other form cards are; the `skipped` reason is the sum of the answers and is not capped further. The joined form text (`Option. Notes: note`) is checked against the same 4096.
- **Planner row 6 is built as written:** a plain pick of option 1 in the preview layout sends no `Down, Up` first. Case 5 (a hand-typed leftover note, then a plain pick) passed live in code review round 1 (§10).
- **After a `notes-abort` on the first question the cursor goes back to option 1 even when no notes row is on screen** (review finding 3), and never on a later question or on a different question than the one that held the note (finding 5). Only navigation keys are sent.
- **No second `Escape` while the first is unconfirmed** (review finding 2, refined in round 2 S5): the pane can still read "empty" after the first `Escape` when it repaints slowly, and a second one outside the field would decline the question. The guard clears as soon as the field is SEEN closed, so a field the note step opens again after the settle step still gets its own `Escape` in the cleanup.
- **The review step shows option labels, not values, for OpenCode and Antigravity cards** (review finding 1; `askPickLabel`).
- **Known and left as is:** `noteLanded` accepts a note whose visible text is a suffix of the planned note (review finding 4; the plan specified it for notes that scroll). Finding 6 (`readNotesField` taking a continuation row that starts with `Notes: ` for the field) was fixed after the PR review for every case where the preview box is on screen, and, with the box off screen, for a continuation line that starts with `Notes: `. Still open: with the box off screen, a continuation line with extra indentation or other text before `Notes: ` is taken for the field, so `  Notes: press n to add notes` reads as a closed field; see `harness-claude-code.md`.
- **Fake Claude question card** (`FAKE_CLAUDE_ASK_PROMPT_MARKER`, T7) has a `:multi` suffix beyond the plan.
- **Code review round 1 fixes.** M1: a preview pick starts with a `{type:"notes-settle"}` step and its `{type:"note"}` step carries `index`, which the driver checks against the cursor before typing or Enter (I3, I8; the `DriveStep` type and the planner rows 5 and 6 changed, nothing else reads the steps: the route only passes the plan on, and the fake Claude agent echoes it). S1: every driver read of the notes field goes through `readQuestionNotesField` (I5). The note step now also needs a readable question on screen, so a no-note preview pick on a pane that shows no question is a `notes-abort` instead of an Enter into ordinary output. The test simulator now ignores Up/Down while its field has focus, as claude does. S2 (three e2e cases: two questions, double-click, line breaks on the review step) was added in the Test Writer step, with a fourth for the multiple choice.
- **Code review round 2 fixes.** M2: `sliceModalRegion` takes only a row that starts with `☐`/`☒` (or `←`) as the modal's top, so a `☐` in a preview box no longer cuts the options off and turns a correct pick into a `notes-abort`. M3: `ParsedQuestionPane.cursorOptionIndex` is the cursor row's own option number; the note step needs it positively read before typing, and after the note landed aborts only on a different option, so a note that scrolls the option rows off a short pane is kept; `focusFirstOption` uses it too. S4: a settle step after an `Enter` waits for a different question before it reads the field. S5: the one-Escape guard (`escapeSent`) clears once the field is seen closed. S6: the status line says `answer not sent` when no note was planned, and the route's `notes-abort` reason reads `Claude's notes field or the picked option couldn't be confirmed, so nothing was sent`. S7 and the `paneShowsTypedAnswer` comment: this file and the architecture doc brought up to date.

## Appendix A — Claude 2.1.337 screens for the `v337_*` fixtures

80×24, trailing blank rows removed. Expected classification in brackets.

`v337_review.txt` [review]

```
────────────────────────────────────────────────────────────────────────────────
←  ☒ Color  ☒ Size  ☒ Shape  ✔ Submit  →

Review your answers

 ● Which color?
   → Red
 ● Which size?
   → Small
 ● Which shape?
   → Round

❯ 1. Submit answers
  2. Cancel
```

`v337_review_scrolled.txt` [review]

```
   row 20 has text;
   row 21 has text;
   row 22 has text;
   row 2
   END
 ↑ 17 more lines
❯ 1. Submit answers
  2. Cancel
```

`v337_notes_empty.txt` [question, notes empty]. For `v337_notes_closed.txt`, the notes row is `Notes: press n to add notes` and the footer is `Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel`.

```
────────────────────────────────────────────────────────────────────────────────
 ☐ Layout

Which layout do you prefer?

❯ 1. Sidebar                      ┌──────────────────────────────────────────┐
  2. Topbar                       │ +---------+--------------------+         │
  3. Tabs                         │ | Home    |  Page title        |         │
                                  │ | Items   |  ----------------  |         │
                                  │ | Users   |  Content area      |         │
                                  │ | Orders  |                    |         │
                                  │ +---------+--------------------+         │
                                  └──────────────────────────────────────────┘

                                  Notes: Add notes on this design…

────────────────────────────────────────────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · ctrl+g to edit in Vim · Esc
to cancel
```

`v337_notes_text.txt` [question, notes text]

```
────────────────────────────────────────────────────────────────────────────────
 ☐ Layout

Which layout do you prefer?

❯ 1. Sidebar                      ┌──────────────────────────────────────────┐
  2. Topbar                       │ +---------+--------------------+         │
  3. Tabs                         │ | Home    |  Page title        |         │
                                  ├─── ✂ ─── 4 lines hidden ─────────────────┤
                                  └──────────────────────────────────────────┘

                                  Notes: line one
                                         line two

                                         after a blank line

────────────────────────────────────────────────────────────────────────────────
  Chat about this

Enter to select · ↑/↓ to navigate · n to add notes · ctrl+g to edit in Vim · Esc
to cancel
```

`v337_type_scrolled.txt` [question; the answer's own row is off screen]

```
     row 20 has text;
     row 21 has text;
     row 22 has text;
     row 2
     END
────────────────────────────────────────────────────────────────────────────────
  5. Chat about this
 ↑ 17 more lines
Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to
cancel
```

`v337_type_multi.txt` [question; multiple choice, typed text above the `Submit` row]

```
❯ 3. [✔] extra thin
         w00-abcdef w01-abcdef w02-abcdef w03-abcdef w04-abcdef w05-abcdef
         w06-abcdef w07-abcdef
     Submit
────────────────────────────────────────────────────────────────────────────────
  4. Chat about this

Enter to select · Tab/Arrow keys to navigate · ctrl+g to edit in Vim · Esc to
cancel
```
