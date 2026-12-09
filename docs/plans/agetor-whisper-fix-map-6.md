# Fix map, round 6: voice dictation (`feature/agetor-whisper`)

Written before the first edit. Source: `docs/plans/agetor-whisper-review-6.md` (snapshot `2427fd37`, against `main` `1714df1b`). Each finding is a row group: the rule it settles, the fix, the regression test (written first, run red on the code the review read), and one row for every sibling site a search for the same pattern finds, including code this round adds.

## R6-M1. Escape still throws the recording away when it is meant for a search box or a full page

Rule: if something other than dictation would act on this Escape and the recording field is not inside it, that thing gets the key and the pill's marker is held back for the event. Unchanged: a recording inside that search box or page, and focus in a box with no Escape of its own (Title).

Mechanism: three data attributes that name "a thing that acts on Escape", read by `escape-layer.ts`; `dictationOwnsEscape(field, doc, target)` gains the event target because two of the owners act only for some targets.

| Owner (the Escape handler) | Marker (new unless said) | Acts when | Rule in `dictationOwnsEscape` | Test |
| --- | --- | --- | --- | --- |
| Message search in the run panel (`RunPanel.tsx:2578`, `5034`) | `[data-search-open]` (exists) | search bar rendered, any target | not the owner when the bar does not contain the field | unit + e2e row a |
| Board search box (`KanbanFilters.tsx:143`) | `data-escape-self` on the input | the Escape's target is that input | not the owner when the target is inside a `[data-escape-self]` that does not contain the field | unit + e2e row b |
| Pipelines page and a pipeline run (`App.tsx:1358`) | `data-escape-page` on the page's `motion.div` (list and run view; not the editor) | the target is not a text-entry element (`keepsNativeContextMenu`) | not the owner when the page does not contain the field and the target is not text entry | unit + e2e row c |
| Pipeline editor with a step selected (`PipelineEditor.tsx:403`) | `data-escape-region` on the editor root while `selectedStepId` is set | any target | not the owner when the region does not contain the field | unit + e2e row d |
| The search box itself, a field inside the page or editor | n/a | n/a | field inside the owner: dictation cancels (unchanged) | unit + e2e |
| New Task prompt, focus in a text field, Title box | n/a | n/a | no owner: dictation cancels (unchanged) | unit + e2e |

Siblings of the class "a document or element Escape handler dictation does not read":

| Site | Verdict |
| --- | --- |
| every other `"Escape"` under `src/mainview` (multi-search-select, search-select, info-tip, picker, context-menu, HarnessesPanel, ExtensionPicker, SkillsPicker, SlashAutocomplete, AtFileAutocomplete, QuoteSelectionButton, MessageHistoryPicker, dialog.tsx, RunPanel panel-close 655) | read in the sweep: each sits behind `data-popover-open`, `data-quote-open`, a modal dialog, the run panel's `data-run-panel-open` or the board-drag marker, which `dictationOwnsEscape` already reads. No change. |
| the page listener's exit animation (`AnimatePresence` keeps the old page's `motion.div` for ~180 ms with the marker) | fail-safe: the recording is left alone for that one Escape, nothing is lost. Documented in `escape-layer.ts`. |
| `yieldEscapeToLayerAbove` | unchanged: the new owners all read `[data-popover-open]` through their own guards (`KanbanFilters`, `App.tsx`, `keyboardLayerOpen`), so the held-back marker is what lets them act. |
| `fieldInTopLayer` (also read by `insert.ts`) | untouched: the new owners are not layers that stack over a field, so focus-taking is unaffected. |
| every reader of `dictationOwnsEscape` | `shortcut.ts` only (one call, now passes `e.target`). |

## R6-S1. Light model: a file name with brackets turns noise into a caption

Rule: silence or noise never becomes a caption, whatever words are expected.

| Row | Fix | Test |
| --- | --- | --- |
| `nst_logits_filter` | at the start of a segment (`n_tokens == 0` or the last token is a timestamp, `id >= whisper_token_beg(ctx)`) also forbid every non-speech token that begins with `(`, `[`, `*` or `♪` and its leading-space form, whatever the accepted words | model-free: `segment_start_tokens()` unit test compiled from the policy region; real model: noise with `report (1).pdf` and `[id].tsx` (runs only with `AGETOR_DICTATION_TEST_MODEL`) |
| `suppressed_nst_tokens` | unchanged (mid-sentence `[id].tsx` must stay writable) | existing rows still pass |
| `nst_vocab_ids` | its wanted set is `suppressed_nst_tokens({})`, which already holds every start token, so no id is missed | same driver test checks the start set is a subset |
| Sibling: Settings word list | same path (`build_prompt` -> `make_nst_filter`), covered by the same filter | the real-model test passes the words as the request's `words` |
| Sibling: `*`, `♪` (review: not probed) | in the start set | policy test |
| Doc | `docs/architecture/dictation.md` line 62 | text updated |

## R6-S2. Spaces around dictated words (selection replaced, quotes, backticks, word starts)

Rule 1: a replaced selection keeps its joins (a space on a side only if the selection had whitespace at that edge). Rule 2: inside an open pair on the same line (an odd count of `"` or backtick, or `„` / `‚` with no closer; not the apostrophe) there is no space between either mark and the words. Rule 3: otherwise at the start of the field or after whitespace anything that follows gets a trailing space unless it is whitespace, sentence punctuation or a closing mark.

| Row | Fix | Test |
| --- | --- | --- |
| `formatTranscript(raw, kind, before, after, selected)` | new `selected` argument; leading space only if `selected` is empty or starts with whitespace, trailing only if empty or ends with whitespace | table of the review's rows in `dictation.test.ts` |
| `needsLeadingSpace` | no space right after the opening mark of an open pair | rows `say "\|"`, `„\|“` |
| `needsTrailingSpace` | no space before the closing mark of an open pair; rule 3 replaces the `starts` / `contextual` lists when a word can start there | rows `` `git \|` ``, `use \|$HOME`, `\|~/x`, `\|-v`, `\|*bold*` |
| `insert.ts:91` | passes `value.slice(start, end)` as `selected` | insert test with a replaced selection (`open [src]/app.ts`) |
| Sibling: sinks (`NewTaskForm` x2, `RunPanel` x4, `PlanDialog`, `DiffDialog`) | append at the end, selected is `""`, after is `""`: trailing rows n/a; leading rows (open quote) now follow rule 2 through the same function | one append-at-end row per rule 2 case |
| Sibling: server `draft/append` | does not call `formatTranscript` (appends text as is); unchanged | grep, none |
| Open question R4-S3 (keep the space before existing text) | kept, as the review recommends | `fix the \|login bug` row stays |
| Thai, Lao, Khmer, Myanmar join question (R-S19) | not changed: still an owner question | n/a |

## R6-S3. A transcript landing during an IME composition freezes the half-typed word

Rule: while the target field has focus and a composition is open, wait for `compositionend` (time limit), then re-check the session and the field.

| Row | Fix | Test |
| --- | --- | --- |
| `controller.ts deliver()` | `await waitOutComposition(target.el)` right after rule 0's draft-write wait and before rules 1 to 4, which are the re-check (field gone, retired, task shown); nothing awaits when no composition is open, so placement stays synchronous | controller test: composition open -> nothing inserted until `compositionend`, then inserted; time limit: inserted anyway; field removed during the wait -> goes to the sink / Copy |
| composition tracking | `lib/dictation/composition.ts` (document capture listeners), installed by `installDictationShortcut` and disposed with it | unit test of the tracker |
| Sibling: `deliverToTask`, `fieldSink` | the field is gone or off screen: no composition to wait for | n/a (covered by the rules order) |
| Sibling: `insertTranscript` callers | `deliver()` only | grep |

## R6-S4. Punctuation-only transcript typed into prose boxes

Rule: a transcript with no letter or digit in any script is no speech.

| Row | Fix | Test |
| --- | --- | --- |
| `controller.ts transcribe()` | `result.noSpeech \|\| !/[\p{L}\p{N}]/u.test(result.text)` | `.`, `...`, `♪`, `。` -> "No speech", nothing inserted; `A.`, `42`, `我`, `٣` still insert |
| Sibling: retry path | goes through `transcribe` | same test via retry if one exists |
| Sibling: title and search boxes | strip the dots, then `insertTranscript` returns `""` -> "No speech" (kept) | existing |

Gate (a new refusal on text the helper returned): steps the text passes through are the empty check, the letter/digit test, `formatTranscript` (trim, control chars, kind strip). Inputs that worked before: "OK", "42", "我", "٣", "Ç.", `"A > B"`, markers like `[BLANK_AUDIO]` (letters, so still typed: the native filter owns that). Refused now: only text with no `\p{L}\p{N}`.

## R6-S5. Settings: "Couldn't open System Settings." never clears and hides later save errors

| Row | Fix | Test |
| --- | --- | --- |
| `openMicSettings` | `setErrorFor(["mic"], null)` on press | component test: failed open -> message; press again with success -> gone |
| `error = Object.values(errors)[0]` | errors kept in set order, the newest shown | test: mic error, then a failed save -> the save error shows |
| Sibling: other slots | cleared by their own next save (unchanged) | existing tests |

## Nits

| Row | Fix | Test |
| --- | --- | --- |
| R6-N1 `README.md:357, 509` | name `bun run vendor:dictation` | grep |
| R6-N2 `.github/workflows/ci.yml` `native` job | run `src/bun/dictation/native-symbols.test.ts` there (the checkout exists) | `scripts/test-ci.test.ts` pin if present |

## Docs and plan records to refresh

`docs/architecture/dictation.md` (line 62, Escape rules, spacing rules, composition wait, no-speech rule), `docs/architecture/prompt-composer.md` / `run-panel.md` if they quote the Escape rules, `docs/plans/agetor-whisper.md` (round log), `README.md`.

## Final results (after the last edit)

| Check | Result |
| --- | --- |
| `bun run typecheck`, `bun run lint:async` | green |
| `bun test` (all 756 files, `AGETOR_DICTATION_TEST_MODEL` set so the real-model tests run) | 17791 pass, 32 skip, 4 fail. Each of the four passed on a rerun, and none is in a file this round edited: `helper.test.ts` R-M5 (real helper, 3 pass alone, also against the pre-round helper binary), `service.test.ts` R2-S9 (357 pass over `src/bun/dictation`), the login-daemon handoff test (pass in the rerun), and `subagent-watcher-tick.test.ts` "a burst of dir-watcher events" (fails again alone; a load-flaky timing test already listed as failing on the base) |
| `bun run test:scripts` | 130 pass, 9 skip (real-model tests, loud skip without the model), 0 fail |
| `native-symbols.test.ts` with the Light model | 27 pass |
| e2e `dictation` + `task-card-bounds`, chromium and webkit | 118 pass, 2 fail on the load-30 run (webkit "no speech: the field stays" and "R5-M2 … with a word selected"); both pass alone (2 passed) |
| Not run | the other 90 Chromium-only e2e specs (none touches a file this round changed except through `RunPanel`/`PipelineEditor` markers, which the dictation spec exercises); the owner gates G0, G1, G2 |
