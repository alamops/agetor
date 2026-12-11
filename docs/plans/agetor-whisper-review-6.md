# Review round 6: voice dictation (`feature/agetor-whisper`)

Reviewed the whole feature: `cd29da0a` plus the uncommitted fix rounds (snapshot `2427fd37`), against `main` at `1714df1b` (main has not moved). The round-5 fixes (`git diff 4927d9bd 2427fd37`) were read by hand. Four read-only passes covered the webview engine, the UI call sites, the Bun core, and the native helper with build, release and docs. The feature is about 8,900 logic lines, which calls for six passes; it got four plus the hand-read fix round. M1, S1 and S2 were reproduced again by hand.

**Verdict: Request changes.** The plan is fully built. One must-fix remains: three more places where an Escape meant for something else throws the recording away. The round-5 symbol fix also brought noise captions back for some file names on the Light model. The engine and the core came out clean, including fuzz runs and a run in a real WKWebView.

| Severity | Count |
| --- | --- |
| BLOCKER | 0 |
| MUST-FIX | 1 |
| SHOULD-FIX | 5 |
| NIT | 2 |

## What was run

| Check | Result |
| --- | --- |
| `typecheck`, `lint:async` | pass |
| Dictation, route-policy, spawn-allowlist and import-guard unit tests | 487 pass, 30 skip (no model set), 0 fail |
| `bun test src/mainview` | 3771 pass |
| `e2e/dictation.spec.ts` and `e2e/task-card-bounds.spec.ts`, Chromium and WebKit | 104 pass |
| Browser probes for M1, Chromium and WebKit | three rows reproduced in both engines |
| Real `small-q5_1` helper: before round 5, now, and with the trial fix (S1) | reproduced, trial fix works |
| Engine in a real WKWebView with WebKit's mock microphone | capture, drain, retry and aborts all correct |
| Fuzz of the helper and service (60 runs) and of the model manager (5,000 runs) | no defect |

Not run: the whole unit suite, the rest of the e2e suite, `test:scripts`, a signed build, a real microphone or keyboard, Hugging Face.

## Scorecard

- **Plan:** every task and every row of the section 9 ledger is done. No required follow-up is missing. Owner gates G0, G1 and G2 are open.
- **Round 5 fixed:** M2, S2, S3, S4, S5, S6, N2, N4 to N8. N3 was skipped with a sound reason.
- **Round 5 partial:** **R5-M1** (Escape: rows missing, M1 below), **R5-M3** (symbols: noise captions are back, S1), **R5-S1** (trailing space: new wrong cases, S2), **R5-N1** (Settings errors: one slot never clears, S5).

## MUST-FIX

**R6-M1. Escape still throws the recording away when it is meant for a search box or a full page.**
`src/mainview/lib/dictation/escape-layer.ts` (`OTHER_LAYERS`, `dictationOwnsEscape`)

The new check knows dialogs, the run panel, popovers, the quote pill, a board drag and terminals. Four other things in the app act on Escape and are not in it. The recording is cancelled with no notice and no audio kept, and the thing the user wanted to close stays.

Scenario: dictate into a task's send box, press Cmd+F to look something up in the messages, press Escape to close the search. The search stays open and up to 10 minutes of speech are gone.

| Recording in | User is in | Escape today | Should be |
| --- | --- | --- | --- |
| A task's send box | The message search (`[data-search-open]`, `RunPanel.tsx:2578, 5034`) | ✘ recording lost, search stays (reproduced) | closes the search, recording goes on |
| New Task | The board search box, focused (`KanbanFilters.tsx:143`) | ✘ recording lost, box keeps focus (reproduced) | leaves the box, recording goes on |
| New Task | The Pipelines page or a pipeline run, focus not in a text field (`App.tsx:1358`) | ✘ recording lost, page stays (reproduced on the Pipelines page) | goes back to the board, recording goes on |
| New Task | The pipeline editor with a step selected (`PipelineEditor.tsx:403`) | ✘ by reading | deselects the step, recording goes on |
| The search box itself, or a field inside that page | the same box or page | ✔ cancels the recording | unchanged |
| New Task prompt | Another text box with no Escape of its own (the Title box) | ✔ cancels the recording | unchanged |

Siblings checked: these are all the remaining `"Escape"` handlers under `src/mainview`; every other one sits behind a marker the check already reads ✔. `mayTakeFocus` ✔ not affected.

Rule: if something other than dictation would act on this Escape, and the recording field is not inside it, that thing gets the key. The pill's marker must be held back for these too, because all four listeners (or their guards) read it. Tests: one browser case per ✘ row and for the last two rows.

## SHOULD-FIX

**R6-S1. With the Light model, an expected file name that has brackets turns noise into typed text.**
`native/dictation/main.cpp` (`suppressed_nst_tokens`, `nst_logits_filter`)

The round-5 fix frees a symbol for the whole recording when any accepted word contains it. File names get into that list without the user choosing them: attached files (`runPanelProjectWords`) and `@` tokens (`atTokenWords`). `[id].tsx` frees `[` and `]`; `report (1).pdf` frees `(` and `)`. Those are the marks captions are made of.

Scenario: attach `report (1).pdf`, press the mic, a macOS alert sounds, stop. Before round 5 this gave "No speech". Now a list of words is typed into the prompt.

| Clip, Light model | Extra word | Before round 5 | Now | Trial fix |
| --- | --- | --- | --- | --- |
| Submarine alert sound | `report (1).pdf` | no speech | `(1)pdf, git, GitLab, Bitbucket, tmux, Java, …` | no speech |
| Circuit ringtone | `report (1).pdf` | no speech | `(1)pdf, git, GitHub, GitLab, Bitbucket,` | no speech |
| Speech, 6 s of music, speech | `[id].tsx` | not run (clean now without the word) | `Please fix the login bug. [MUSIC PLAYING] Then run the tests.` | clean |
| "Hmm. Uh. Um. Mmm." | `[id].tsx` | not run | `[imitates sound]` | `My, um, mm.` |

Ordinary speech was never changed. It needs the Light model, such a file name and a noise, so it is not a must-fix. The turbo model wrote no captions on the clips tried.

Siblings checked: `/`, `#`, `_`, `--` and quotes ✔ no harm found; `*` and `♪` ✘ same class, not probed; the Settings word list ✘ same path.

Rule (R5-M3's own): silence or noise never becomes a caption, whatever words are expected. Trial fix: in `nst_logits_filter`, when `n_tokens == 0` or the last token is a timestamp (`id >= whisper_token_beg(ctx)`), also forbid `(`, `[`, `*`, `♪` and their leading-space forms. Cost: a segment can't start with one of those marks; `[id].tsx` in the middle of a sentence still can. The real-model noise test in `native-symbols.test.ts` runs only with `words: []`: add `report (1).pdf` and `[id].tsx` with a system sound and with music between two sentences. Update `dictation.md:62`.

**R6-S2. Spaces around dictated words are still wrong when a selection is replaced and inside quotes or backticks.**
`src/shared/dictation.ts` (`needsLeadingSpace`, `needsTrailingSpace`, `startsWordAfter`), `src/mainview/lib/dictation/insert.ts:91`

Third round on these rules, because each fix extends a list of characters. `|` is the caret, `[x]` a selection being replaced.

| Field + words | Now | Should be |
| --- | --- | --- |
| `open [src]/app.ts` + `lib` | `open lib /app.ts` (new in round 5) | `open lib/app.ts` |
| `ask [Bob]'s team` + `Anna` | `ask Anna 's team` (new in round 5) | `ask Anna's team` |
| `app/[old]/x.ts` + `lib` | `app/ lib/x.ts` | `app/lib/x.ts` |
| ``run `git \|` now`` + `status` | `` `git status ` `` (new in round 5) | `` `git status` `` |
| `say "\|"` + `hello` | `say " hello"` | `say "hello"` |
| `„\|“ sagte` + `Welt` | `„Welt “ sagte` | `„Welt“ sagte` |
| `use \|$HOME`, `\|~/x`, `\|-v`, `\|*bold*` | glued | a space |

Siblings checked: sinks and the server append ✔ for the trailing space (they add at the end); ✘ for the space after an open quote or backtick.

Three rules replace the lists:
1. Replacing a selection keeps its joins: add a space on a side only if the selection itself had whitespace at that edge. This also removes the cost in the R4-S3 question (`server` in `servers` gives `clients`).
2. Inside an open pair on the same line (an odd number of `"` or backticks before the caret, or `„` / `‚` with no closer), the mark right before the caret opens and the mark right after it closes: no space between either mark and the words. Leave the apostrophe out of the counting.
3. Otherwise, at the start of the field or after whitespace, whatever follows starts a word and gets a space, unless it is whitespace, sentence punctuation or a closing mark.

**R6-S3. Words that arrive while the user is typing with an input method freeze the half-typed word.**
`src/mainview/lib/dictation/insert.ts` (`insertTranscript`), called from `controller.ts` `deliver()`

Scenario: a Japanese user stops dictating and starts typing the next word while "Transcribing" shows. The box held `abc にほ` (not yet converted) and became `abc にほ Hello world.`; the user has to delete `にほ` and type it again. Reproduced in WKWebView. Chinese input works the same way by reading.

Siblings checked: Escape and Cmd+D during a composition ✔; a field without focus ✔ has none; sinks n/a (their field is normally off screen).

Rule: while the target field has focus and a composition is open, wait for `compositionend` before inserting, with a time limit so the words always land. After the wait, check again that the session and the field are still the ones to write to.

**R6-S4. Noise that comes back as only punctuation is typed into prose boxes.**
`src/mainview/lib/dictation/controller.ts` (`transcribe`, the empty-text check)

Music that gets past the speech detector can return just `.` (both models, seen at the helper). Only empty text counts as no speech, so a prose box gets a stray `.`. The insertion itself is by reading. Not from round 5.

Siblings checked: title and search boxes ✔ strip it and say "No speech".

Rule: a transcript with no letter or digit in any script is no speech.

**R6-S5. In Settings → Dictation, "Couldn't open System Settings." never goes away and hides a later save error.**
`src/mainview/components/settings/DictationSection.tsx` (`openMicSettings`, `error = Object.values(errors)[0]`)

The new `mic` error slot is set and never cleared, and the notice shows the first slot only. Before round 5 any save cleared it. By reading.

Siblings checked: the other slots ✔ cleared by their own next save.

Rule: clear `mic` when the button is pressed, and show the newest error.

## NIT

- **R6-N1.** `README.md:357, 509`: they read as if cmake is all a development build needs. `bun run dev` never builds the helper; name `bun run vendor:dictation`.
- **R6-N2.** `.github/workflows/ci.yml` (`native` job): the test that compares `kNonSpeechTokens` with the whisper.cpp checkout never runs in CI, because the jobs that run `native-symbols.test.ts` have no checkout. `main.cpp` and `dictation.md` rely on it. Run that file in the `native` job.

## KEEP

- `yieldEscapeToLayerAbove`: hold the marker back for one event, restore it on the next macrotask.
- The load counted in flight on its own after a `warm` or an aborted `detect` (`service.ts`).
- `job.disk` as "bytes to protect", separate from `received` and `reach` (`models.ts`).
- The KEEP list of review 5.

## QUESTIONS for the owner

1. R4-S3: keep the space before existing text? The review recommends yes, with S2 fixed. If the answer is no, only the space-before-the-words rows of S2 remain.
2. R-S19: should Thai, Lao, Khmer and Myanmar pieces join with no space?
3. Gates G0, G1 and G2. G0: lift Cmd before D after a 3 s hold on a real keyboard, and a sleep during a transcription. G1: soft word starts after a pause.
