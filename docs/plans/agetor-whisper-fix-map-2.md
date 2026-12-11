# Finding map, round 2: fixes for `docs/plans/agetor-whisper-review-2.md`

Written before any edit of the round (Bug Fix step, round 2). One row per finding, then one row per sibling site a search for the same pattern found. "WP" is the work package that edits it; every WP owns a disjoint set of files. Status is filled in under "Final status" at the end.

Every regression test is written first and run against the code the review read (`cd29da0a` plus the round-1 fixes in the working tree); the red output is recorded in "Red evidence" below. A test for something the fix adds is proved by breaking the line it is named after.

## Work packages and file ownership

| WP | Owns (edits only these) |
| --- | --- |
| A controller, submit scope, mic, forms | `src/mainview/lib/dictation/{controller,submit-scope}.ts` and their tests (+ new files in that folder), `components/dictation/DictationMic.tsx` (+test), `DictationProvider.tsx` (+test), `src/mainview/dictation-fields.test.ts`, `components/kanban/{DiffDialog,ResolveConflictsDialog,CreateTaskFromIssueDialog,PlanDialog}.tsx`, `components/pipelines/PipelineRunView.tsx` (AdvanceForm), and a `components/kanban/*.tsx` consumer only for a sibling this map lists |
| C capture | `src/mainview/lib/dictation/capture.ts`, `capture.test.ts` |
| B core | `src/bun/dictation/{models,service,helper}.ts` + tests, `src/bun/fixtures/dictation/stub-helper.ts`, `src/bun/dictation-endpoint.test.ts` if a route test needs it |
| N native | `native/dictation/main.cpp` (+ a native test file if it needs one, and the rebuild of `vendor/dictation`) |
| D build and text | `scripts/build-dictation.ts` + test, `scripts/verify-release.ts` + test, `src/shared/dictation.ts` + test |
| F setup and drafts | `components/dictation/DictationSetup.tsx` (+test), `components/settings/DictationSection.tsx` (+test), `components/kanban/RunPanel.tsx` (the seed effect only), `RunPanel.dictation.test.ts` |
| E e2e fakes | `e2e/fixtures.ts` (the fake Hugging Face server), `e2e/dictation-stub-helper.ts`, `e2e/dictation.spec.ts` |
| me | `docs/architecture/dictation.md`, `docs/plans/agetor-whisper.md`, this file, the full run |

Interface between WPs (fixed here so nobody waits):

- A reads `capture.muted()` when the capture opens (it exists already, `capture.ts:113`). C changes only how `onFirstAudio` fires (below); the controller's `starting` phase leaves on `onFirstAudio` exactly as now.
- A's new module `commit-probe` (see R2-M1) is mounted by `DictationProvider`; `submit-scope.ts` is its only caller.

## Findings

| ID and title | Fix (the rule) | Regression test (red first) | WP |
| --- | --- | --- | --- |
| **R2-M1** held words are placed before React commits the form's clear | A tracked submit counts as settled only once React has committed the clear or unmount. `trackSubmit` registers a promise that resolves after `run()` settles AND a commit probe has seen a commit that came after the settle: a mounted `CommitProbe` (in `DictationProvider`) owns a counter state; `trackSubmit` calls its bump after the settle, and the probe's effect resolves the waiters, so the bump batches behind the form's own `setX("")`/`onClose()` (same lane) and its effect runs after that commit. The probe's unmount cleanup and a bounded fallback (a few `MessageChannel` hops plus a 100 ms cap, for a window with no provider, e.g. in a unit test) also resolve. Words then go into the emptied box, behind a Copy button, or into a closing form's sink, never into text already sent. | New test with REAL components and real React timing (a form whose clear is a React state update after an `await`; a form that closes through a parent `setState`; the DiffDialog `clearSelection` shape; SavedPrompts `setForm(null)` shape): deliver during the submit, assert the box holds only the new words (or Copy shows). Red against the current `trackSubmit` (words inserted before the clear). Break the probe line to prove it. | A |
| R2-M1 sibling: every `useSubmitScope().track` site (RunPanel 5964, 9836-9837, 10425, 10442; PlanDialog 284-286; PipelineEditor 661; HumanStepPanel 115; AgentProfileFormDialog 284; SavedPromptsSection 53; GitHubDialog 2225-3368, 4685-5305, 9315, 9827) | All go through `useSubmitScope().track`, so the central fix covers them. A's test table has one row per distinct end-of-submit shape (clear, close, `clearSelection`, `resetComposers`, `setForm(null)`, refetch) and asserts the call site list by grep so a new site cannot bypass `track` | `dictation-fields.test.ts` (source scan: every `dictate=` form submit goes through `track`/`trackSubmit`) plus the shape rows above | A |
| R2-M1 sibling: direct `trackSubmit` callers (RunPanel 814 `send`, DiffDialog 679-680, ResolveConflictsDialog 166, CreateTaskFromIssueDialog 280) | Same function, same fix; the direct callers need no edit unless their end-of-submit is outside React state (DiffDialog `clearSelection`): A checks each | One row per caller in A's table | A |
| R2-M1 sibling: AdvanceForm (`PipelineRunView.tsx` 1337): the reload removes the form after an exit fade, so it stays connected | The form marks itself closing when its submit settles (the fields stop being dictation fields, `dictate` null, or the form is `inert`), so `deliver` ends in Copy, not in a form about to vanish | A's row: submit, deliver during the fade, Copy shown | A |
| R2-M1 sibling: `trackDraftWrite` direct callers (RunPanel 2748, 2774: draft PUTs) | No clear follows; their promise semantics are unchanged | existing `RunPanel.dictation.test.ts` stays green | A (read only) |
| **R2-M2** a release build reuses a dev helper that holds the test seam | `buildStamp` keeps the release flag: filter drops only `-S`, `-B` and path-valued args, never an arg that carries `-DAGETOR_RELEASE_BUILD`; stamp input is the config minus build-dir paths | `build-dictation.test.ts`: stamp(dev) !== stamp(release) for the same sources; stamp is equal across two checkouts in different paths (the original reason for the filter) | D |
| R2-M2 siblings: every other `configArgs` consumer | `cmakeConfigureArgs` callers, `verify-release` seam check, `--release` env reading: D greps `buildStamp(`/`cmakeConfigureArgs(` and lists each | test row per caller | D |
| **R2-M3** after a task switch, B's composer shows A's pill and Escape is dead | `isDictationSessionTarget(el)` and `isDictationCancellable()` return false (no pill, no marker, no "Escape cancels" text) when the element shows another task (`data-dictation-task` differs from the session's task), via the existing `showsAnotherTask`; returning to A clears `detached` correctly or keeps it; the mic's `data-popover-open` only while Escape cancels | `controller.test.ts` and `DictationMic.test.tsx`: A transcribing, element switches to B: no session target, not cancellable, Escape reaches the panel; back to A: pill is back | A |
| R2-M3 siblings: every reader of `isDictationSessionTarget` / `isDictationCancellable` / `detached` | `shortcut.ts` Escape, `DictationMic` (232, 338), the three `ui/*` field primitives, `RunPanel.tsx:224` (read only). A lists each reader and why it still holds | one row each in `controller.test.ts`/`DictationMic.test.tsx` | A |
| **R2-M4** muted mic fails with no message, a live silent mic is refused | (C) `onFirstAudio` also fires when the track is live and unmuted and blocks have been delivered for ~1.5 s even if every sample is zero; the 10 s watchdog never fails a live unmuted track that delivers blocks. (A) read `capture.muted()` when the capture opens (say `muted` at once); a release, tap, blur or field loss that ends `starting` after the mic opened says why (`muted` or "No speech heard"); `dictation.md:25` corrected (me) | `capture.test.ts`: exact-zero blocks from a live unmuted track reach `recording` within 2 s, no failure at 10 s; `controller.test.ts`: muted at open, muted hold and release, tap/blur/field-loss each leave a notice | C + A |
| R2-M4 siblings: every exit of `starting` after the mic opened | release (<holdMs: tap, >=holdMs: cancel), tap, window blur, capture ended (unplugged, has a notice), field gone/retired (silent today), `disabled` (has notice), watchdog. A lists the table and gives each a notice or a stated reason for silence | one test row per exit | A |
| **R2-S1** words go into a field about to be cleared after the 10 s wait runs out | After `waitedOut`, rule 1 and the sink are skipped: Copy | `controller.test.ts`: submit pending past 10 s, deliver: Copy notice, box untouched | A |
| **R2-S2** Try again on a retired field | `retryDictation` also checks `fieldRetired` (sets `detached`, ends in Copy) | `controller.test.ts` | A |
| **R2-S3** Try again with dictation off destroys the audio | check `isDictationEnabled()` before taking the slot (keep the slot, say it is off); `current === s` check after the state write | `controller.test.ts` | A |
| R2-S1..S3 siblings: every writer of `retrySlot` / every entry to `current` | `keepForRetry`, `dropRetry`, `onNoticeDismissed`, `retryDictation`, `startDictation`: table in A's report, one row each | `controller.test.ts` rows | A |
| **R2-S4** two downloads with one cancelled leave a Ready model that is not used | When a download ends and the chosen model is neither ready nor on its way while another is ready, select the ready one | `DictationSetup.test.tsx`: Light, then Best accuracy, cancel Light | F |
| **R2-S5** "C#" + "and" gives "C#and" | `@` and `#` are prefix marks only as a single mark at the start or after whitespace; elsewhere (after a word) a space is added | `dictation.test.ts`: "C#"+"and", "##"+"x", "@"+"user" (kept glued), "x @"+"y" | D |
| R2-S5 siblings: every reader of `OPENING_MARKS`/the join rule | `joinDictation` callers (insert.ts, RunPanel append, draft append in the core): D greps and lists | `dictation.test.ts` per caller shape | D |
| **R2-S6** a 200 with no Content-Length overwrites a resumable download | With bytes on disk, accept a 200 only if its declared length is the model's; a 200 without a length, or a stray 416, keeps the partial and retries with the window | `models.test.ts` | B |
| **R2-S7** one transient error on any window ends the download | Retry a window a few times with a short delay; the count resets when bytes arrive | `models.test.ts`: one 503 in the middle of 35 windows, download completes | B |
| **R2-S8** a cancel hides an inference failure | `-7` (state freed) always exits, before the abort check, at the three sites | native check (fault injection `AGETOR_DICTATION_FAIL_INFERENCE` plus cancel) | N |
| **R2-S9** false "busy" during the retry's model reload | A cancel during the reload frees the slot | `service.test.ts`, `helper.test.ts` | B |
| **R2-S10** A to B to A during a draft save can delete A's draft | `draftGenRef.current++` in the seed effect, after the flush | `RunPanel.dictation.test.ts` | F |
| **R2-S11** e2e fakes do not follow the new rules | `fixtures.ts` honours `bytes=A-B`; `dictation-stub-helper.ts` gets the queue limit, `model-missing` and exit after `internal` | the e2e spec for S2 pins 206 windows | E |
| **R2-S12** CI never runs the native tests for R-M4, R-M5, R-S15 | Recorded as a manual release check in `dictation.md` and the plan; the R-S15 test closes stdin at several points of the load | the native test | me (docs) + N (test) |
| **R2-S13** undoing an expected-words edit during its save is lost | Compare with `pending.words ?? settings.words`; the unmount cleanup goes through the save queue | `DictationSection.test.ts` | F |
| **R2-S14** build script fails in a path with a space | `import.meta.path` instead of `new URL(import.meta.url).pathname` | `build-dictation.test.ts` (spawn from a space path) | D |
| **R2-S15** read error on the last tensor passes as a good load | `failed` flag forces `Check::Error` | native check | N |
| R2-N1 CJK space after `”` `’` `…` | no space after those | `dictation.test.ts` | D |
| R2-N2 Try again silent while a new press is "Starting…" | say why (or take the slot) | `controller.test.ts` | A |
| R2-N3 comment at `controller.ts:106` | correct the comment to the core's real worst case (and the base if it is under it) | comment only | A |
| R2-N4 `isDictationSessionTarget` has no production caller | wired by R2-M3 (the mic reads it); `dictation.md` names it | R2-M3 tests | A |
| R2-N5 helper edge cases | retry loads the request's own model; a `verify` behind `internal` is retried; speech-detector start failure is not "missing" forever | `helper.test.ts` rows; native row | B + N |
| R2-N6 comments at `DiffDialog.tsx:124-131`, `PlanDialog.tsx:140-143` | corrected to what happens | comment only | A |
| R2-N7 constant between `COMPANION_MARKER` and its comment; fix map final status | move the constant; fill "Final status" | `verify-release.test.ts` stays green | D + me |

## Readers of changed state

- "Settled" for a tracked submit (R2-M1) now means: the promise settled and a React commit followed. Readers: `settleDraftWrites` and `hasPendingWrite` in `controller.ts` (the only ones), `deliver`, `deliverToTask`. The 10 s bound stays; a probe that never commits (no provider) falls back to a 100 ms cap. The draft-PUT callers (`trackDraftWrite` in RunPanel 2748, 2774) pass plain promises and are unaffected.
- `onFirstAudio` (R2-M4) now also fires for an all-zero live track. Readers: `onFirstAudio` in the controller (leaves `starting`, drops the retry slot), the pill's seconds (the timer starts on first audio), the early detect snapshot. A: the early detect and the timer are checked with zeros; the limit stays 10 min.
- `isDictationSessionTarget` / `isDictationCancellable` (R2-M3) now depend on the element's task. Readers listed in the R2-M3 sibling row.
- `settings.model` written by the download-ended rule (R2-S4): same readers as round 1 (`begin()`, `DictationSetup`, `DictationSection`, helper warm path).
- The stamp (R2-M2) is read only by `build-dictation.ts`'s cache check and `verify-release` is independent of it.

## Tests deleted or rewritten

None planned. A test whose rule changes is rewritten and named in the report (the fake field in `dictation-fields.test.ts` that clears synchronously is kept for what it covers and joined by the real-component rows).

## Red evidence

Each regression test was written first and run against the code the review read; the assertion that failed is the bug's own symptom.

| Finding | Failing assertion before the fix |
| --- | --- |
| R2-M1 | `submit-scope.test.tsx` (real components, concurrent root, real scheduler): clearing form `Expected "and add a test"`, `Received "fix the login bug and add a test"` (sent text came back); closing form: words vanished, no Copy; DiffDialog `clearSelection` shape `Received "my message one more thing"`; SavedPrompts `setForm(null)` shape: form reopened with the dictated words; AdvanceForm fade `Received "purpose late words"`. Mutations: registered copy replaced by `p` goes red in 5 tests, unmount cleanup removed 1, cap removed 1 |
| R2-M2 | `build-dictation.test.ts:366` `expect(dev).not.toBe(release)`: both stamps were `inputs=97b081ce…` |
| R2-M3 | `controller.test.ts` / `DictationMic.test.tsx`: no pill or marker for a composer showing another task; Escape reaches the panel (mutations `shownAnother` off, `showsAnotherTask` removed: red) |
| R2-M4 | `capture.test.ts:986` `expect(first).toBe(1)` received 0 (all-zero live track never leaves starting), plus four more at 1004, 1021, 1052, 1119; `controller.test.ts`: muted at open, release/tap/blur/field loss each leave a notice (9 tests; muted-at-open check removed: 2 red, starting-exit notice off: 3 red) |
| R2-S1 | `controller.test.ts` `Expected "a"`, `Received "a b"` |
| R2-S2 | `controller.test.ts` phase `Expected "transcribing"`, `Received "idle"` |
| R2-S3 | `controller.test.ts` switched-off notice appeared and the audio was destroyed |
| R2-S4 | `DictationSection.test.ts:577` `puts` was `[{model:"small"}]`, expected `[{model:"small"},{model:"turbo"}]`; reopen and failed-download cases at 589, 595 |
| R2-S5 | `dictation.test.ts:401` expected `" and"`, got `"and"` |
| R2-S6 | `models.test.ts:1050` `sameBytes` false (a chunked error page overwrote the partial), `:1063` ended `failed`, `:1075` a 416 truncated the partial |
| R2-S7 | `models.test.ts`: one 503 in the middle ended the download (`expected "ready", got "failed"`), the cancel-during-backoff test too |
| R2-S8 | `native-helper.test.ts`: three cases (detect, language step, decode-freed) failed with "the helper did not exit within 60000 ms" with the old ordering |
| R2-S9 | `service.test.ts`: `DictationError code "busy"` thrown at the cancel during the reload; `helper.test.ts` reload-cancel timed out at 5 s |
| R2-S10 | `RunPanel.dictation.test.ts:408` `lastSaved` was `{text:"hello"}`, expected null |
| R2-S11 | scratch mirrors of the old fakes: `bytes=0-16777215` answered 200 not 206, `bytes=total-` answered 200 not 416; the old stub answered `transcribe` with no model, never `busy`, kept running after `internal` |
| R2-S13 | `DictationSection.test.ts:501` the undo during a save was not sent; `:515` a duplicate PUT; `:546` the unmount write skipped the queue |
| R2-S14 | `build-dictation.test.ts:502` `ENOENT … My%20Projects/…` |
| R2-S15 | `native-helper.test.ts`: with the check replaced by `if (false)` the load answered `{"ok":true}` |
| R2-N1 | `dictation.test.ts:424` expected `"你好"`, got `" 你好"` |
| R2-N5 | `helper.test.ts:728` retry loaded `b.bin`, not the request's own `a.bin`; `:738` a queued `verify` answered `helper-crashed`; native: the second request answered `helper-missing` with the sticky flag back |
| R2-N2, N3 | `controller.test.ts` notice missing; `Expected "transcribing"`, `Received "idle"` at 105 s |

R2-S12 (native tests CI cannot run): `native-helper.test.ts` with the bug back (`return 0` in place of the final `_exit(0)`) went red 7 of 7 runs with SIGABRT, and `helper.test.ts`'s own R-S15 test 4 of 4 (the review saw 2 of 4).

## Final status

Run after the last edit of the round. Every finding of `agetor-whisper-review-2.md` is **fixed**; the ones with a caveat say what was not proved.

| Finding | Status | Note |
| --- | --- | --- |
| R2-M1 | fixed | proved with real components, a concurrent root and the real scheduler (react-reconciler host), not in a WebKit page; the commit-probe's 3 s cap is tested with a fake probe only |
| R2-M2 | fixed | stamp tests; no real dev-then-release build was run |
| R2-M3 | fixed | the marker can stay hidden after returning to the task until the next store change (the safe direction); Escape works |
| R2-M4 | fixed | a real noise-gated or Voice-Isolation microphone was not tried (owner gate G0) |
| R2-S1, S2, S3 | fixed | |
| R2-S4 | fixed | the e2e spec for "Use this model" was rewritten: a downloaded model that is not chosen is now chosen on its own (pinned by `DictationSection.test.ts` R2-S4), and 'Use this model' is pinned with both models ready |
| R2-S5 | fixed | `@` and `#` also glue after an opening bracket or quote |
| R2-S6, S7 | fixed | Hugging Face itself was not reached |
| R2-S8, S15 | fixed | native tests, real model |
| R2-S9 | fixed | |
| R2-S10 | fixed | the composer can show an older text of A until the next edit after A to B to A (the deletion is gone) |
| R2-S11 | fixed | |
| R2-S12 | partial | CI still cannot run the native tests; they are recorded as a manual release check in `dictation.md` |
| R2-S13, S14 | fixed | |
| R2-N1, N2, N3, N5, N6, N7 | fixed | |
| R2-N4 | partial | the mic reads the shared `isDictationSessionTarget`; the field primitives still use the store's task-blind copy |

Verified on the final tree: `bun run typecheck` and `bun run lint:async` clean; `bun scripts/test-ci.ts` 17613 pass, 9 fail, 52 skip, and the 9 are `subagent-watcher-tick` (fails on `main`, load-flaky, untouched module) plus eight tests in `global-events`/`headless-idle`, `claude-tmux-scraper`, `claude-probe`, `push.it`, `server-db-routes` that all pass alone; `CI=true bun run test:scripts` 130 pass, 9 skip; `bun run test:remote-protocol` 134 pass; the native tests with a real `ggml-small-q5_1.bin` 92 of 93 (the one failure is the R-M5 "silence is still no speech" flake, one run in four, also on the original helper); `e2e/dictation.spec.ts` plus `launch-layout`, `backlog-collapse`, `at-file-autocomplete`, `identifier-inputs`, `task-card-bounds` on chromium and webkit, Mac awake: 114 passed. The whole e2e suite was not re-run. A first dictation run on a Mac in DarkWake failed 23 recording specs; they pass awake (a sleeping Mac does not run audio).
