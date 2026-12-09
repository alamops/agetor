# Review round 7: voice dictation (`feature/agetor-whisper`)

Reviewed the whole feature: `cd29da0a` plus the uncommitted fix rounds (snapshot `5eb15997`), against `main` at `1714df1b` (main has not moved). The round-6 fixes (`git diff 2427fd37 5eb15997`) were read by hand. Four read-only passes covered the webview engine, the UI call sites, the Bun core, and the native helper with build, release and docs. The feature is about 11,000 changed lines outside tests (comments included), which calls for eight passes; it got four plus the hand-read fix round. M1, S1 and S5 were reproduced again by hand.

**Verdict: Request changes.** The plan is fully built and no follow-up is missing. One must-fix: the round-6 Escape fix broke Escape inside dialogs. The core, the UI call sites and the native helper have no product defect.

| Severity | Count |
| --- | --- |
| BLOCKER | 0 |
| MUST-FIX | 1 |
| SHOULD-FIX | 8 |
| NIT | 7 |

## What was run

| Check | Result |
| --- | --- |
| `typecheck`, `lint:async` | pass |
| Dictation, settings, ui, route-policy, spawn-allowlist and import-guard unit tests | 1348 pass, 33 skip, 1 fail (a flaky test, S5) |
| `native-symbols.test.ts` with the real Light model | 27 pass |
| Browser probes for M1, Chromium and WebKit | all three cases reproduced in both engines |
| The same probes with the trial rule for M1 | 12 pass, all correct |
| The R5-M1, R5-M2 and R6-M1 e2e tests with the trial rule, both engines | 30 pass |
| `main.cpp` under ASan+UBSan and TSan, fixed cases and fuzz, empty test model | no report, hang or abort |
| Input-method behavior driven in a real WKWebView (no real input method) | S3 reproduced |

Not run: the whole unit suite, the rest of the e2e suite, a signed build, a real microphone, keyboard or input method, Hugging Face.

## Scorecard

- **Plan:** every task and every row of the section 9 ledger is done. Owner gates G0, G1 and G2 are open.
- **Round 6 fixed:** S1, S4, S5, N1, N2.
- **Round 6 regressed:** **R6-M1** (the four cases it names are fixed, but Escape broke inside dialogs and the run panel, M1 below).
- **Round 6 partial:** **R6-S2** (new wrong spaces, S1; two rules partly met, S2), **R6-S3** (the time limit, S3).

## MUST-FIX

**R7-M1. Escape while dictating in a dialog closes the dialog instead of cancelling the recording, when the message search or the pipeline editor is open underneath.**
`src/mainview/lib/dictation/escape-layer.ts` (`dictationOwnsEscape`, `ESCAPE_REGIONS`, `ESCAPE_PAGES`)

Round 6 added markers for things that act on Escape. The check counts every marker in the document that does not contain the field, even when it sits under the dialog or panel the user is dictating in. Those things would not act (their own listeners stand down under a dialog), so the key goes to the dialog. The pipeline editor selects its first step when it opens, so its marker is normally there while the editor is open.

Scenario: search the messages of a task, leave the search open, click View diff, select lines, type a comment, dictate more, press Escape to drop the recording. The diff dialog closes: the recording, the typed comment and the selection are gone.

| Recording in | Open underneath | Escape today | Should be (and was before round 6) |
| --- | --- | --- | --- |
| Diff dialog's comment box | Message search | ✘ dialog closes, comment lost (reproduced; without the search it is right) | cancels the recording, dialog stays |
| Settings → Agents → Add agent, instructions | Pipeline editor | ✘ "Discard unsaved changes?" opens, recording runs on (reproduced) | same |
| A step's send box in the run panel, box not focused (mic clicked directly) | Pipeline run view | ✘ panel closes, and the speech the user wanted to drop is saved to the step's draft (reproduced) | cancels the recording, panel stays |
| Plan, Create PRs, GitHub and Settings dialogs | Message search | ✘ by reading | same |
| Any other field in a dialog over the editor (Saved prompts, GitHub) | Pipeline editor | ✘ by reading | same |
| A dialog field without focus | Pipelines page or run view | ✘ by reading | same |
| The run panel's send box | Pipeline editor | ✘ by reading | same |

Siblings checked: `data-escape-self` ✔ (it goes by the key's target); `AgentProfileFormDialog` opened from the step panel and the human step panel ✔ (inside the marked element); `OTHER_LAYERS` ✔ unchanged; the four R6-M1 rows ✔ must keep working.

Rule: an Escape owner counts only if it is in the field's own layer. The layer is the topmost modal dialog if there is one, else the open run panel if there is one, else the document. `fieldInTopLayer` has already established that the field is in it. Trial, passed in both engines: look up `ESCAPE_REGIONS` and `ESCAPE_PAGES` inside that layer instead of the document. Four R5-M1 unit tests in `shortcut.test.ts` then need a `querySelectorAll` on their fake dialog and panel. Without one the lookup throws and answers "not the owner". Tests: one browser case for each of the three reproduced rows.

## SHOULD-FIX

**R7-S1. Dictated words get a wrong space before Arabic and Hindi punctuation, and inside Chinese and Japanese text.** New in round 6.
`src/shared/dictation.ts` (`needsTrailingSpace`, `SENTENCE_MARKS`, `startsWordAfter`)

| Field (`\|` is the caret) + words | Round 5 | Now |
| --- | --- | --- |
| `هل يمكنك إصلاح \|؟` + `الخطأ` | `… الخطأ؟` | `… الخطأ ؟` |
| `यह ठीक \|।` + `करो` | `करो।` | `करो ।` |
| `我觉得\|——但是` + `可以` | `可以——` | `可以 ——` |
| `東京\|-大阪` + `駅` | `駅-大阪` | `駅 -大阪` |
| `语文\|+数学` + `课` | `课+数学` | `课 +数学` |

Two causes: the list of sentence marks holds only Latin ones, and the "whatever follows starts a word" branch also runs after any Han, kana or Thai character.

Siblings checked: Arabic comma and semicolon, Urdu and Armenian full stops, Greek `·` ✘ same; `前端|/后端`, `他说|“你好”` and an emoji after Han ✘ same wrong space since round 5; Latin and full-width marks ✔; a replaced selection ✔; sinks ✔ (they append).

Rule: a mark that ends a phrase in any script gets no space before it (`\p{Terminal_Punctuation}` covers most; add `…`, `%` and Greek `·`). The "whatever follows" branch runs only at the start of the field, after real whitespace, or after an opening bracket or quote. A Han, kana or Thai character, or CJK punctuation, before the caret is not enough.

**R7-S2. Two of the round-6 spacing rules are only partly met.**
`src/shared/dictation.ts` (`endsInOpenerOfPair`, `formatTranscript`)

| Field + words | Now | Should be |
| --- | --- | --- |
| `title="\|"` + `hello` | `title=" hello"` | `title="hello"` |
| `["a","\|"]` + `b` | `["a"," b"]` | `["a","b"]` |
| `run[ foo ]/path` (selection replaced) + `bar` | `run bar/path` | `run bar /path` |

Siblings checked: `5" wide` + words ✔ must keep its space.

Rule: when the open quote or backtick is right before the caret and its matching closer is right after it, the words go in with no spaces. A replaced selection keeps the whitespace it had at each edge, judged after the leading space was added. This is the fourth round on spacing: fix S1 and S2 with these tables and stop there. `**|**`, `fix |</b>` and `5" pipe |"x"` are accepted costs.

**R7-S3. Words still land inside a half-typed word when the user types with an input method for more than 5 seconds.** R6-S3, partial.
`src/mainview/lib/dictation/controller.ts` (`COMPOSITION_WAIT_MS`, `deliver`), `composition.ts` (`waitForCompositionEnd`)

The limit is 5 s from the transcript's arrival, however actively the user is typing. At the limit the insertion replaces the field's selection, which during a composition belongs to the input method.

Scenario: a Japanese user types the next sentence in one long composition while "Transcribing" shows. In WKWebView the half-typed word was frozen, and with a clause selected (`日本語` in `日本語を`) the user's `日本語` was deleted.

Siblings checked: commit before 5 s ✔; blur, focus moved, value cleared ✔ (`compositionend` arrives).

Rule: the limit runs from the last `compositionupdate`, not from the transcript. Words that land because of the limit never replace a selection (`replaceSelection: false`). The current limit test fires no updates and has only a caret, so it catches neither.

**R7-S4. The Enter that confirms a word in an input method also sends the message, and now the dictated words with it.**
`src/mainview/components/kanban/RunPanel.tsx:5660`, `DiffDialog.tsx:883`

Neither handler checks for an input method. WebKit ends the composition first and then delivers that Enter with `isComposing` false and `keyCode` 229 (`shortcut.ts:136` says so). The missing check is on `main` too. Round 6 makes it worse: the held words go in at `compositionend`, so the same Enter sends them unread, against "editable, not sent" (S1 of the plan). By reading; no real input method was used.

Siblings checked: `SlashAutocomplete.tsx:220` and `AtFileAutocomplete.tsx:381` ✘ same missing check (that Enter picks a row); search and number boxes: no harm.

Rule: an Enter with `isComposing` or `keyCode === 229` never sends, saves or picks. Test: hold a transcript through the confirm, then send that keydown. The words are in the box and nothing was sent.

**R7-S5. The "R2-S9" service test fails at random under load.**
`src/bun/dictation/service.test.ts:567` (and the same wait at `:1079`)

It failed in this review's run and in the fix round's. In bursts of 14 parallel runs it failed 7 of 140 times. The test starts `detect` and then `transcribe`, and assumes `detect` reaches the helper first. When it doesn't, the recording is simply decoded and the reload the test waits for never comes. The product is right.

Rule: wait until the stub has logged the `detect` before calling `transcribe`. Check `:1079` for the same assumption.

**R7-S6. A download sends one progress event after shutdown began, which fails `models.test.ts:553` at random.**
`src/bun/dictation/models.ts:281` (`progress`)

`shutdown()` promises no events, but a disk write already in flight still reports progress. 8 failures in 31 runs under load; none in 24 with the guard. No effect for users.

Siblings checked: `cancel` and `remove` ✔ (the late event comes before theirs); `ready` and `failed` ✔ check `stopReason`.

Rule: a job with a `stopReason` sends no more progress.

**R7-S7. The only test of "HTTPS only, every redirect checked" can't fail.**
`src/bun/dictation/models.test.ts:282`

With the per-hop check removed (`models.ts:391`), the code contacts `example.com`, gets something that is not the model, reports `network`, and the test passes. Today's code does refuse the hop.

Siblings checked: the other redirect test ✔ asserts the list of requests.

Rule: use a recording `fetchImpl` whose second answer would be the real file, and assert that only the first URL was requested. The test must never reach the network.

**R7-S8. Two documented test commands run no tests.**
`docs/architecture/dictation.md:303-304`

`bun test scripts/build-dictation.test.ts` matches nothing, because `bunfig.toml` sets `root = "src"`. Someone running the real-model half before a release would run nothing.

Siblings checked: `package.json` and `ci.yml` ✔ use `./`.

Rule: `bun test ./scripts/build-dictation.test.ts` on both lines.

## NIT

- **R7-N1.** `src/mainview/App.tsx:3180`: no test fails if `data-escape-page` is removed from the pipeline run view (the e2e test opens only the Pipelines page). Add a row.
- **R7-N2.** `src/bun/dictation/models.ts:667`: no test covers the `stopReason` check after a failed `verify` (cancel while verifying, Remove, Download again: the old answer must not delete the new file).
- **R7-N3.** `src/bun/dictation/models.ts:659, 677, 679`: no test swaps the `models/` folder for a symlink during a download or a `verify`.
- **R7-N4.** `native/dictation/main.cpp:971`: "`tokens` are the tokens decoded so far in this segment" should say "in this 30 s window", which can hold several segments.
- **R7-N5.** `docs/architecture/task-launch-ui.md:106`: "one final full stop is dropped" should say the whole trailing run of `.`, `。` and `…` is dropped.
- **R7-N6.** `docs/architecture/dictation.md:290` and `testing-seams.md:96`: the suites that read `AGETOR_DICTATION_TEST_*` leave out `native-symbols.test.ts` (and `native-helper.test.ts` in the second).
- **R7-N7.** `scripts/build-dictation.ts:390`: "Dictation will say it is not in this build" is false when an older helper is still in `vendor/dictation`; that helper keeps working.

## KEEP

- The four R6-M1 cases and their tests.
- Inserting right at `compositionend`, in order, when the user commits in time.
- `nst_logits_filter` as it is: traced against whisper.cpp v1.9.6, correct for greedy, beam and temperature fallback.
- The KEEP lists of reviews 5 and 6.

## QUESTIONS for the owner

1. R4-S3: keep the space before existing text? The review recommends yes.
2. R-S19: should Thai, Lao, Khmer and Myanmar pieces join with no space?
3. Gates G0, G1 and G2.
