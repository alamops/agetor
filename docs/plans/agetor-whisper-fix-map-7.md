# Fix map, round 7: voice dictation (`feature/agetor-whisper`)

Written before the first edit. Source: `docs/plans/agetor-whisper-review-7.md` (snapshot `5eb15997`, against `main` `1714df1b`). Each finding is a row group: the rule it settles, the fix, the regression test, and one row for every sibling site that a search for the same pattern finds. The Bun-side rows (S5, S6, S7, N2, N3) are fixed by a second agent that owns only `models.ts`, `models.test.ts` and `service.test.ts`.

## R7-M1. Escape inside a dialog or the run panel closes it instead of cancelling the recording

Rule: an Escape owner counts only if it is in the field's own layer. The layer is the topmost modal dialog, else the open run panel, else the document. `fieldInTopLayer` has already established that the field is in it.

Fix: `escape-layer.ts` gets `layerRootOf(d)` (the same choice `fieldInTopLayer` makes) and `anyOutsideField` runs its `querySelectorAll` on that root for `ESCAPE_REGIONS` and `ESCAPE_PAGES`. A root that cannot answer a lookup is "unknown": the whole answer is "not the owner" (Escape goes through, the recording is left alone), as before.

| Site | Marker | Verdict after the fix | Test |
| --- | --- | --- | --- |
| Diff dialog comment box, message search open under it | `[data-search-open]` (run panel) | outside the dialog: not counted, Escape cancels the recording, dialog stays | e2e row 1 (red first), unit |
| Settings → Agents → Add agent instructions, pipeline editor with a selected step under it | `[data-escape-region]` | not counted | e2e row 2, unit |
| A step's send box in the run panel (panel layer), pipeline run view under it | `[data-escape-page]` | not counted | e2e row 3 (also covers R7-N1: the run view carries the marker), unit |
| Plan, Create PRs, GitHub, Settings dialogs over the message search | `[data-search-open]` | same code path as row 1 | unit (dialog layer, region outside) |
| Dialog field over the Pipelines page or editor | `[data-escape-page]`, `[data-escape-region]` | same | unit |
| The run panel's send box over the pipeline editor | `[data-escape-region]` | outside the panel: not counted | unit (panel layer, region outside) |
| Owner INSIDE the field's layer but not holding the field (message search bar in the run panel, send box records) | `[data-search-open]` | still counted: search gets the Escape (R6-M1 row a keeps working) | existing R6-M1 row a + e2e |
| The four R6-M1 rows, and `data-escape-self` | keyed by the key's target | unchanged | existing tests, rerun |
| `OTHER_LAYERS` (popovers, quote pill, board drag) | document-wide | unchanged by this finding: a popover under a dialog is a separate question the review does not raise | existing |
| Readers of `dictationOwnsEscape` | `shortcut.ts` only | unchanged signature | grep |
| Readers of `fieldInTopLayer` | `insert.ts`, `dictationOwnsEscape` | unchanged | grep |
| Unit fakes in `shortcut.test.ts` (layers are `{contains}` literals) | n/a | every layer fake gets `querySelectorAll`; the document-layer fake keeps `regions` and `pages` | the R5-M1 and R6-M1 describes |

## R7-S1. Wrong space before Arabic and Hindi punctuation, and inside Chinese and Japanese text

Rule: a mark that ends a phrase in any script gets no space before it; the "whatever follows starts a word" branch runs only at the start of the field, after real whitespace, or after an opening mark. A Han, kana or Thai character, or CJK punctuation, before the caret is not enough.

| Row | Fix | Test |
| --- | --- | --- |
| `SENTENCE_MARKS` use in `needsTrailingSpace` | a mark counts as ending a phrase when it is in `SENTENCE_MARKS`, is `\p{Terminal_Punctuation}`, or is Greek `·` (U+00B7) | the five table rows plus Arabic comma and semicolon, Urdu and Armenian full stops, Greek `·` |
| `startsWordAfter` as read by `needsTrailingSpace` | new `atWordStart(before)` (field start, whitespace, opening mark) for the trailing side only | `前端\|/后端`, `他说\|“你好”`, emoji after Han, `東京\|-大阪`, `语文\|+数学`, `我觉得\|——但是` |
| `startsWordAfter` as read by `endsInOpenerOfPair` and `startsWord` | unchanged: a quote after a Han character opens (`他说"`), a `@` after one starts a mention | existing rows stay |
| Han then Latin letter (`东京\|Tokyo` + `你好`) | else-branch: a letter still starts a word | existing row stays |
| Sinks, `insert.ts`, server `draft/append` | sinks append (no `after`); `insert.ts` passes `after`; server does not format | grep, no change |

## R7-S2. Two round-6 spacing rules partly met

Rule: when the open quote or backtick is right before the caret and its matching closer is right after it, the words go in with no spaces. A replaced selection keeps the whitespace it had at each edge, judged after the leading space was added. Stop here: `**|**`, `fix |</b>` and `5" pipe |"x"` are accepted costs.

| Row | Fix | Test |
| --- | --- | --- |
| `endsInOpenerOfPair(before, after)` | also true when the last character is an open straight quote or backtick and `after` starts with the same character (`closesOpenPair`) | `title="\|"`, `["a","\|"]`, `` `\|` `` |
| `needsLeadingSpace` | passes `after` through | same rows |
| `formatTranscript` trailing side | when the selection is not empty and the words start with the space just added, the trailing rule is judged against `before` plus that space | `run[ foo ]/path` + `bar` is `run bar /path` |
| Must still work | `5" wide` + words, `say "\|`, `„\|“`, `open [src]/app.ts`, `fix the \|login bug` | existing rows rerun |

## R7-S3. A transcript lands in a half-typed word when an input method composes for more than 5 seconds

Rule: the limit runs from the last `compositionupdate`, not from the transcript; words that land because the limit ran out never replace a selection.

| Row | Fix | Test |
| --- | --- | --- |
| `composition.ts` | tracks `compositionupdate`; each update restarts every waiter's timer for that field; `waitForCompositionEnd` stays `true` on end, `false` on the limit | unit: updates every 3 s for 12 s keep the wait open; then 5 s of silence ends it |
| `controller.ts deliver` | keeps the result: `ended === false` means `replaceSelection: false` | unit: a clause selected during the composition survives the limit |
| Hard stop | a composition that keeps sending updates for 60 s still lets the words land (every wait has an exit) | unit |
| Commit before the limit | unchanged: lands at `compositionend`, replaces the selection as before | existing test |
| Sibling: the other exits of `deliver` (sink, task draft) | append only, no selection | n/a |

## R7-S4. The Enter that confirms an input-method word also sends, saves or picks

Rule: an Enter with `isComposing` or `keyCode === 229` never sends, saves or picks. One helper, `isImeEnter(e)` in `src/mainview/lib/ime-key.ts`, reads `isComposing` (also on `nativeEvent`) and `keyCode`; every Enter handler that has a side effect calls it first.

| Site | Effect of the Enter | Fix | Test |
| --- | --- | --- | --- |
| `RunPanel.tsx:5660` send box | send or save draft | guard | e2e: keydown Enter with keyCode 229 on a box holding a held transcript: words stay, nothing sent |
| `DiffDialog.tsx:883` compose box | send or save | guard | e2e/unit via the same helper; e2e where cheap |
| `SlashAutocomplete.tsx:220` | picks a row | guard | unit of helper, e2e with the `/` menu |
| `AtFileAutocomplete.tsx:381` | picks a row | guard | same |
| `ExtensionPicker.tsx:242`, `SkillsPicker.tsx:147` | pick or commit | guard | helper test + source scan |
| `CloneProjectDialog.tsx:286` | submits the form | guard | source scan |
| `GitHubDialog.tsx:3754`, `:6107` | searches, adds an item | guard | source scan |
| `HarnessBehaviourSection.tsx:227` | commits a value | guard | source scan |
| `ui/picker.tsx:294` | picks a row | guard | source scan |
| `RunPanel.tsx:5031` message search | steps to the next match | guard (consistency) | source scan |
| Not changed | `board-keyboard.ts:169`, `PipelineEditor.tsx:418`, `PipelineRunView.tsx:96`, `MdImage.tsx:108`, `tooltip.tsx:232`: keys of a card, a node, a link or a button, never an input method target | n/a |

A unit test scans `src/mainview` for every `key === "Enter"` or `key !== "Enter"` handler and fails on one that neither calls `isImeEnter` nor is on the pinned list above, so the class cannot grow back.

## R7-S5, S6, S7, N2, N3 (Bun side, agent-owned)

| Finding | Fix | Test |
| --- | --- | --- |
| S5 `service.test.ts:567` and `:1079` | wait for the stub's log to hold `detect` before calling `transcribe` | 20+ loops under parallel load |
| S6 `models.ts:281 progress` | returns when `job.stopReason` is set | regression test red without the guard |
| S7 `models.test.ts:282` | recording `fetchImpl`, asserts the URL list | red when the per-hop check is removed |
| N2 `models.ts:667` | test for the `stopReason` check after a failed `verify` | red when the check is removed |
| N3 `models.ts:659, 677, 679` | tests that swap `models/` for a symlink during a download and a verify | pass, or a reported defect |

## R7-S8 and the nits

| Finding | Fix |
| --- | --- |
| S8 `docs/architecture/dictation.md:303-304` | `bun test ./scripts/build-dictation.test.ts` on both lines |
| N1 `App.tsx:3180` | covered by the e2e row 3 above (the run view carries the marker) |
| N4 `native/dictation/main.cpp:971` | comment says "in this 30 s window" |
| N5 `docs/architecture/task-launch-ui.md:106` | the whole trailing run of `.`, `。` and `…` |
| N6 `dictation.md:290`, `testing-seams.md:96` | list `native-symbols.test.ts` (and `native-helper.test.ts`) |
| N7 `scripts/build-dictation.ts:390` | the message no longer says Dictation is "not in this build" when an older helper is still in `vendor/dictation` |

## Readers of changed state

| Changed | Readers | Still holds because |
| --- | --- | --- |
| `waitForCompositionEnd` timer restarts on update | `controller.ts deliver` only | the hard stop bounds it; `compositionend` still resolves at once; disposing the tracker still releases every waiter |
| `endsInOpenerOfPair(before, after)` | `needsLeadingSpace` only | `after` defaults to `""`, so every caller without one keeps its old answer |
| `atWordStart` | `needsTrailingSpace` only | `startsWordAfter` stays for the two leading-side readers |
| Escape lookups scoped to the layer | `dictationOwnsEscape` only | a layer that cannot answer a lookup answers "not the owner", as before |

## Result (final run, after the last edit)

| Gate | Result |
| --- | --- |
| `bun run typecheck`, `bun run lint:async` | pass |
| `bun test` (whole suite, one process) | 17787 pass, 65 skip, 5 fail under machine load 20 to 120: `orchestrator-checkout-branch`, `pipeline-runner` and `headless-notifications` pass alone (55, 145 and 9 tests); `subagent-watcher-tick` (a burst of dir-watcher events) is a known load-flaky file; `headless-handoff-launch-settle` fails alone and also on `main` `1714df1b` (POST /tasks answers 500): none touch dictation |
| `bun run test:scripts`, `bun run test:remote-protocol` | 130 pass, 9 skip; 134 pass |
| e2e `dictation`, `at-file-autocomplete`, `launch-keyboard`, `new-task-submit`, `launch-layout`, Chromium and WebKit, 2 workers | 160 passed |

| Finding | Status | Regression test |
| --- | --- | --- |
| R7-M1 | fixed | `shortcut.test.ts` "R7-M1" (5 tests; 5 red on the old lookup), e2e rows 1 to 3 (all three red on the old lookup: dialog closed, Settings closed, panel closed), R5-M1 and R6-M1 e2e rerun green |
| R7-S1, R7-S2 | fixed | `dictation.test.ts` "R7-S1", "R7-S2" (4 red before). One earlier assertion changed on purpose: R5-S1's `他说|“好”` + `你好` was `你好 ` and is now `你好`, the shape the review names as wrong |
| R7-S3 | fixed | `controller.test.ts` "R7-S3" (3 red before: the 12 s typing case and the selection case) |
| R7-S4 | fixed, 11 handlers | `ime-key.test.ts` (scan, red when one guard is removed), e2e "R7-S4" (red with the RunPanel guard removed: the box was emptied by a send) |
| R7-S5, S6, S7, N2, N3 | fixed | `service.test.ts`, `models.test.ts` (each red with its guard removed). N3 found a real defect: `runDownload` read the partial file's size before checking the folder was not a symlink (answered `network`, now `internal`) |
| R7-S8, N4, N5, N6, N7 | fixed | text only |
| R7-N1 | fixed | e2e row 3 asserts the run view sits under `data-escape-page` |

Open and not changed: a `cancel` or `remove` already waiting when `shutdown()` begins still sends its own event afterwards (no effect on users); the two re-checks at `models.ts` ~659 and ~679 cannot be tested without controlling a real fs await; Thai, Lao, Khmer and Myanmar joining (owner question); gates G0 to G2.
