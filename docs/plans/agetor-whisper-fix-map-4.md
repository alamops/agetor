# Review 4 fix map (voice dictation, `feature/agetor-whisper`)

Written before the first edit, per the test-loop rules for fixing a review finding. Source: `docs/plans/agetor-whisper-review-4.md`
(snapshot `1a8f0a00`). Statuses are filled in at the end of this file ("Result").

## 1. Finding map

| ID and title | Rule being restored | Fix | Regression test (red first) |
| --- | --- | --- | --- |
| **R4-M1** Diff dialog: words arriving after Send or Save go into a message box that is not on screen | A field sink takes words only while its text is on screen or will be shown again as the same message | `DiffDialog.tsx`: register the compose sink only while `composerVisible` (the box is mounted). With no sink, a transcript held for the submit goes behind Copy ("The field was closed before the text arrived."), and a recording or transcription still running when the box goes is cancelled by the controller's watch with the "closed" notice | `submit-scope.test.tsx` DiffShape rows (both orders, withheld-send, deselect), which replace the row at `:443-464`; real dialog in both engines: `e2e/dictation-diff-dialog.dictation.spec.ts` (from `r4b-dictation.spec.ts`) |
| **R4-S1** Words around a successful pipeline Save go into the editor while it animates out | A dictated field in a page that is leaving takes no dictation | `PipelineEditor.tsx` reads `useIsPresent()` once and passes it to the description `dictate` and to `StepPanel` (`present` prop, default true), which sets its own `dictate` | `submit-scope.test.tsx` FadingForm-through-editor shape is already covered for AdvanceForm; new source pins in `dictation-fields.test.ts` (editor and StepPanel read the flag) and the real-page e2e (same spec file as M1) |
| **R4-S2** Words glued after a German, Czech or Danish closing quote | `“ ‘ « ‹` glue only where they open | `shared/dictation.ts`: `AMBIGUOUS_OPENERS`; an ambiguous mark opens only at the start, after whitespace, after an opening mark, or after a no-space script or CJK punctuation | `dictation.test.ts`: `Er sagte „Hallo.“` + `Danach ging er.` and the table row for `x“` + `world` (changes to spaced); `他说“` + `你好` stays glued |
| **R4-S3** Words dictated in front of existing text glue to the next word | A space is added after the transcript when the next character needs one | `formatTranscript(raw, kind, before, after = "")`; new `needsTrailingSpace`; `insert.ts` passes `value.slice(end)` and counts the space against `maxLength` without calling a cut-off space "truncated" | `dictation.test.ts` rows; `insert.test.ts` (`:119` changes), including `maxLength` and the selection case |
| **R4-S4** `bun test` fails after `bun run build` (R-S11) | A native check that needs a dev seam skips, loudly, on a binary without it | `helper.test.ts`: detect the seam name in the binary, skip with a printed reason; `dictation.md` says to build the dev helper first | a test of the detector against a file with and without the name |
| **R4-S5** No test notices if the GitHub dialog loses its submit tracking | Every tracked row names where its keys come from, and the refs are counted | `dictation-fields.test.ts`: `root` and exact `rootCount` on every row | mutation tests: remove all nine `ref=` from GitHubDialog and fail |
| **R4-S6** "every file with a mic that submits after an await is covered" cannot fail on a new form | The list of files comes from the source, with named exemptions | `dictation-fields.test.ts`: the file set is derived from every file that uses `dictate=` and contains an `await`, minus named exemptions | add an untracked async clear to `StepPanel.tsx` in memory: the test fails |
| **R4-S7** `prompt-composer.md` describes the Escape bug as the rule | docs match `textarea.tsx` / `DictationMic.tsx` | edit lines 50, 52, 53 | doc only; `dictation.md` already states the rule |

Nits fixed in this round: N1 (`@` / `#` after a no-space script), N3, N4 (docs and comment), N5 (controller Escape grace test),
N7 (rename), N8 (assert after `fill`). N2 (DictationSection undo after a failed save) and N6 (verify-in-flight guard) are handled
below if cheap; otherwise reported "not fixed" with the reason.

## 2. Siblings found by searching for the same pattern

### R4-M1: every sink and what happens when its text leaves the screen

| Site | Text leaves the screen when | Sink after the fix | Verdict |
| --- | --- | --- | --- |
| `DiffDialog.tsx:135` compose sink | Send, Save, withheld send, deselecting the last line | registered only while the box is mounted | **fix** |
| `DiffDialog.tsx` `clearSelection()` callers (`doSendNow` x2, `doSaveNow`) | all three clear `draft` too | covered by the same rule | fix |
| `PlanDialog.tsx:375` edit sink | closing asks first, the edit text is kept | unchanged | ok |
| `RunPanel.tsx:6004` composer sink | box hidden keeps its text and shows it again | unchanged | ok |
| `RunPanel.tsx:9835-9839` ask custom and skip reason sinks | the card resolves and the effect cleans up | unchanged | ok |
| `RunPanel.tsx:10457` reject reason sink | same | unchanged | ok |
| `NewTaskForm.tsx:256-259` prompt and title sinks | collapsed panel keeps the text | unchanged | ok |
| `registerTaskSink` | the run panel itself | unchanged | ok |

### R4-S1: every dictated field in a page that leaves through `AnimatePresence`

`AnimatePresence` is used in `App.tsx`, `PipelineEditor.tsx` (the step aside) and `PipelineRunView.tsx`. Dictated fields in a
view that `App.tsx` animates out: `PipelineEditor` description (fix), `StepPanel` instructions (fix), `PipelineRunView`
AdvanceForm (already uses `useIsPresent`), `HumanStepPanel` (inside the run view page, which does not exit while a panel is
submitting; checked, no exit animation of its own). Other views with dictated fields (Settings sections) leave only by
navigation and have no submit that clears after an await except `SavedPromptsSection`, which closes its own form
(Copy path, covered by R-M2).

### R4-S2 / R4-S3: every user of the spacing rules

| Site | Uses | Change needed |
| --- | --- | --- |
| `insert.ts:82` | `formatTranscript(text, kind, before)` | pass `after` (S3) |
| `PlanDialog.tsx:376`, `DiffDialog.tsx:136`, `NewTaskForm.tsx:257,260`, `RunPanel.tsx:6005,9822,9828,10458` | append at the end | none: `after` is empty by definition |
| `src/bun` server append (`appendTaskDraft`) | joins at the end | none (checked below by grep) |
| `startsWord()` in `dictation.ts` | `OPENING_MARKS.has(prev)` | uses the same `opensAt` rule so an ambiguous mark counts only where it opens (S2), and accepts a no-space script or CJK punctuation before `@` / `#` (N1) |

Gate table (the spacing rules turned into a two-sided gate):

| Step | Marker it reads | Run with that marker inside each kind of content | Longest input in the smallest limit |
| --- | --- | --- | --- |
| `lastBaseChar(before)` | last base character | text ending in a combining mark (Thai) and an emoji | long field: reads at most the last 4 code points |
| `opensAt(chars, i)` | the character before an ambiguous mark | `“` after a letter, after a space, after `(`, after Han, after CJK punctuation, at the start | tail is 16 units: the mark is always inside it |
| `needsTrailingSpace(text, after)` | first code point of `after` | `after` = `.`, `,`, `'s`, `)`, `”`, a newline, a space, a combining mark, a digit, a letter, `@x`, `“q”` | `after` is never read past its first code point |
| `insert.ts` cut | `maxLength` | room 0, 1, exactly the words, words plus the space | cut inside a surrogate pair: `cutToLength` unchanged |

### R4-S5 / R4-S6: every row of `TRACKED_SUBMITS` gets a root

DiffDialog (`composerRef`), RunPanel send and save (`sendRef`), RunPanel cards (`submitScope.ref` x3), PlanDialog
(`submitScope.ref` x1), GitHubDialog (`dialogScope.ref` x1, `scope.ref` x8), the rows that already had one.

## 3. Readers of changed state

- `formatTranscript`'s new optional `after` parameter: callers that omit it behave as before (all append sinks and the server).
- The DiffDialog sink's lifetime changes from "dialog open" to "box mounted". Readers of sink presence: `controller.ts`
  `watchTarget` (`fieldSinks.has`, decides cancel with "closed" versus detach and deliver) and `deliver` (`fieldSinks.get`).
  Both read it live per tick, so a sink that leaves mid-recording or mid-transcription gets the session cancelled with the
  "closed" notice (found by the real-browser run: the watch fires before a late answer can arrive), and words already held for a
  submit land on `problem(TEXT.discarded, Copy)`. No other reader.
- `StepPanel`'s new `present` prop defaults to true, so any other caller keeps its mic.

## 4. Test deletions and rewrites

- `submit-scope.test.tsx:443-464` (DiffShape: words reach the draft through the sink after Send) pinned the wrong result. The
  rule it was meant to pin ("the message already sent does not come back") stays, in the same test; the words now end behind
  Copy. Replaced by the rows in the finding map.
- `insert.test.ts:119` and the `dictation.test.ts` row for `x“` + `world` pinned the contracts the owner questions in R4-S2 and R4-S3.
  New expectations are in the same files.

## Result

Final run, after the last edit (one extra edit after the first full run: the e2e/unit expectations for the cancelled-with-notice
path, see R4-M1 below; the unit suite was NOT re-run in full after that edit, only `submit-scope.test.tsx` (18 pass), the whole
dictation e2e spec (84 pass) and the static gates, which do not read test text).

| Finding | Status | Regression test (red before the fix) |
| --- | --- | --- |
| R4-M1 diff dialog sink outlives the box | **fixed** | `submit-scope.test.tsx` DiffShape describe (4 red against an always-registered sink); e2e `R4-M1` x3 (4 red against the old `DiffDialog`/`PipelineEditor`, run on Chromium) |
| R4-S1 editor mic on an exiting page | **fixed** | `dictation-fields.test.ts` R4-S1 source pins; e2e R4-S1 (red against the old editor) |
| R4-S2 trailing space before the text after the caret | **fixed** | `dictation.test.ts` R4-S2 rows, `insert.test.ts` |
| R4-S3 spacing looks at the character after the caret | **fixed, owner may veto the contract** | `dictation.test.ts`, `insert.test.ts` (`fix the |login bug`) |
| R4-S4 `bun test` fails after `bun run build` | **fixed** | `seam-probe.test.ts`; `helper.test.ts` / `native-helper.test.ts` skip loudly on a binary without the seam (checked with a patched copy) |
| R4-S5 GitHub dialog submit tracking unguarded | **fixed** | `dictation-fields.test.ts` root-scoped pins with exact counts, plus mutation tests |
| R4-S6 "covered" list cannot fail on a new form | **fixed** | `dictation-fields.test.ts` file set derived from the source, 8 named exemptions with pinned await counts |
| R4-S7 prompt-composer doc describes the bug as the rule | **fixed** | doc only (`prompt-composer.md`; `dictation.md` already stated the rule) |
| R4-N1..N8 | **fixed** | N1 `dictation.test.ts`; N2 `DictationSection.test.ts` (2 red before); N3/N4 docs; N5 `controller.test.ts` (red with the guard removed); N6 `service.test.ts` (red without `withInflight`); N7 renamed describe; N8 e2e assert |

R4-M1 detail: the real-browser run showed a stronger result than the unit model. Once the box is gone, the controller's own watch
fires before a late answer can arrive and cancels the session with the "closed" notice; only words already held for a submit land
behind Copy. Both leave no hidden draft and nothing prefilled on the next selection. The unit tests and the e2e were written to
that behavior, and the doc and this map say so.

Commands and counts:

- `bun run typecheck`, `bun run lint:async`: green.
- `bun test` (whole repo, `caffeinate`, load 20 to 90): 17646 pass, 52 skip, 9 fail across 755 files. None touches dictation.
  Re-run alone: 5 of the 9 files pass (session-reaper, claude-subagents-yield, claude-subagents-monitor, orchestrator-send-budget,
  claude-probe). `headless-handoff-launch-settle` fails the same way (a 500 creating a task) on a clean checkout of `HEAD`
  (not mine). `subagent-watcher-tick` (3 timing tests) still fails at load 42; it is on the known load-flaky list.
- `bun run test:scripts`: 130 pass, 9 skip. `bun run test:remote-protocol`: 134 pass.
- e2e `e2e/dictation.spec.ts`, Chromium and WebKit, 2 workers: 84 pass. Not run: the rest of the e2e suite.
- Not done: the manual check against the real native helper (needs the owner's Mac and a dev helper build).

