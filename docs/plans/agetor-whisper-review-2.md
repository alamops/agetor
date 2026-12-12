# Review round 2: voice dictation (`feature/agetor-whisper`)

Reviewed the uncommitted fix round on top of `cd29da0a` (snapshot `b14b2033`, about 1,500 changed logic lines), with the whole feature since `05176f5b` as context. Four read-only passes (controller and mic, the forms that use dictation, helper and core, capture and settings). Every must-fix was re-checked by hand in the code. Round 1 is `docs/plans/agetor-whisper-review.md`; the fix map is `docs/plans/agetor-whisper-fix-map.md`.

**Verdict: Request changes.** Most of round 1 is fixed and proved by tests that go red without the fix. R-M2 is not: outside the run panel's send box, words dictated while a form is being submitted still vanish, or bring text that was already sent back into the box.

| Severity | Count |
| --- | --- |
| BLOCKER | 0 |
| MUST-FIX | 4 |
| SHOULD-FIX | 15 |
| NIT | 7 |

## What was run

| Check | Result |
| --- | --- |
| `typecheck`, `lint:async`, `test:remote-protocol` | pass |
| `test:scripts` with `CI=true` | 125 pass, 9 skip (real-model tests), 0 fail |
| Unit suite (`bun scripts/test-ci.ts`) | Two failures, both also fail on `main`: `subagent-watcher-tick` ("a burst of dir-watcher events…") and `tmux-control` ("real tmux -C integration"). Every other file that failed under load passes alone |
| `helper.test.ts` with a real Light model | 78 of 78 |
| Whole e2e suite | First full run: 666 pass, 51 fail, 1 skip, 10 not run. **The 42 dictation failures prove nothing either way:** the Mac was half asleep (DarkWake) and macOS does not run audio then. A bare `AudioContext` moved 5 ms in 3 s in Chromium and 0 in WebKit, and the fake microphone is a real one. Of the other 9, 8 pass when run alone; `onboarding.spec.ts:138` also fails on `main` |

Not run: a GitHub runner (cmake 4.5.1 is on the `macos-15` image, checked against its published list; the cold build time and the cache restore are still unmeasured), a signed build, a real microphone, a real Metal failure, Hugging Face itself.

An unattended run on this Mac needs `caffeinate -i -s`: the Mac goes to idle sleep and tests then "take" 900 s and fail. That is not enough for `e2e/dictation.spec.ts`, which needs the Mac fully awake. **Still to do:** that spec on Chromium and WebKit, at CI's worker count, with the Mac awake.

## Scorecard for round 1

| Area | Fixed | Partial | Not fixed |
| --- | --- | --- | --- |
| Blocker | R-B1 (as far as it can be checked without a runner) | | |
| Must-fix | R-M1, R-M3, R-M4, R-M5, R-M6, R-M8, R-M9 | R-M2, R-M7 | |
| Should-fix | R-S1 to R-S5, R-S7, R-S8, R-S9, R-S11 to R-S20 | R-S6, R-S10, R-S21 | |
| Nit | R-N1 to R-N6, R-N8 | R-N7 | |

- **R-M2, a transcript that lands during a send or save is deleted:** fixed for RunPanel `send` and `saveForLater` only. See R2-M1 and R2-S1.
- **R-M7, downloading Light doesn't make dictation work:** the original case is fixed. A two-download sequence now ends in the same dead end. See R2-S4.
- **R-S6, a microphone that delivers nothing looks like it is recording:** fixed for a dead source, with a regression for muted and silent ones. See R2-M4.
- **R-S10, a wrong-length 200 wipes a resumable download:** a 200 with no declared length still does. See R2-S6.
- **R-S21, test gaps:** the e2e stub helper and the fake Hugging Face server don't follow the new rules. See R2-S11.
- **R-N7, build script in a path with a space:** the flags are fixed, the script still can't start. See R2-S14.

## MUST-FIX

**R2-M1. Held words are placed before React commits the form's clear, so R-M2 still happens in almost every form.**
`src/mainview/lib/dictation/controller.ts:231-250, 997-1009`, `submit-scope.ts` (`trackSubmit`)

A submit ends with `setX("")` or `onClose()` after an `await`. React commits that in a later task. The tracked promise settles in the same microtask chain, so `deliver()` runs first: it sees the old text, or a sink that is still registered, and inserts there. The resulting `onChange` then overrides the queued clear. Two separate probes reproduced it in a real WKWebView with React 19.2.8 and the app's own components.

Scenario: dictate, stop, then press Comment, Approve or Save during "Transcribing…". No unusual timing is needed.

| Form | What ends the submit | What happens now |
| --- | --- | --- |
| RunPanel `send` 3699, `saveForLater` 3835 | clear, then an awaited draft DELETE | ✔ correct, but only because of the DELETE round trip |
| PlanDialog approve, save 284-286 | `onClose()` | ✘ words gone, no Copy notice (proved) |
| Ask card answers and skip reason 9836-9837 | `onResolved` | ✘ words gone (proved) |
| Permission card reason 10425, 10442 | `onResolved` | ✘ words gone |
| DiffDialog send, save 679-680 | `clearSelection()` | ✘ the message already sent comes back on the next selected line (proved) |
| SavedPrompts 53 | `setForm(null)` | ✘ the form reopens as a new prompt; a second Save makes a duplicate (proved) |
| GitHub comment 2690, review reply 2722, review 2886, merge 2946, close 3015 | clear | ✘ the posted comment is back in the box with the new words, so the next press posts it twice (same shape proved) |
| GitHub new issue 3228, new PR 3275, edit 3368 | `resetComposers()` or close | ✘ the old body prefills the next one |
| GitHub label, milestone, release add and save 4684-5304, comment edit 9315, line comment 9826 | clear or close | ✘ old text back, or words gone |
| Backlog editor 5964, agent form 284, ResolveConflicts 166, CreateTaskFromIssue 280, HumanStepPanel 115 | close | ✘ words gone |
| AdvanceForm 1337 | the reload removes the form, which stays connected during its exit fade | ✘ words gone |
| GitHub discussion comment 2225, new discussion 2303 | clear, then an awaited refetch | ✔ only thanks to the refetch |
| New Task, PipelineEditor, StepPanel, search fields | nothing to lose | ✔ |

Why the tests pass: `FORMS` in `dictation-fields.test.ts` runs one model six times under different labels and clears `field.value` synchronously. The rest are source regexes.

Rule: a tracked submit counts as settled only once React has committed its clear or unmount. After that, words go into the emptied box or behind Copy, never into text that was already sent, and never into a form that is closing.

What was tried: one or three `setTimeout(0)` waits are not enough. Four `MessageChannel` hops fixed every probed case but depend on React's scheduler. Resolving from an effect looks sounder: `useSubmitScope` bumps a state value when `run` ends and resolves in the effect, or on unmount (not tried). `DiffDialog`, `ResolveConflictsDialog` and `CreateTaskFromIssueDialog` call `trackSubmit` directly and need the same treatment. AdvanceForm also needs its exit animation handled.

Test: at least one that drives real components with real React timing, for a box that clears and for a form that closes. `docs/architecture/dictation.md:220` and the "behind a Copy button" comments are untrue until then.

**R2-M2. A release build reuses a dev helper that still contains the test seam.**
`scripts/build-dictation.ts:118, 207`

`buildStamp` drops every cmake argument that contains `/`. `-DAGETOR_RELEASE_BUILD=1` sits in the same argument as the prefix-map paths, so the dev and release stamps are equal. Proved: with a current dev helper, `AGETOR_RELEASE_BUILD=1` prints "cached … skipping" and the binary still holds `AGETOR_DICTATION_FAIL_INFERENCE`.

Scenario: the owner, with the signing identity in `.env.local`, builds the helper for dev work, then runs the release. It signs and notarizes, then `verify-release` fails, and fails again on every rerun until `vendor/dictation` is deleted. An ad-hoc `bun run build` ships the seam.

Siblings checked: a different signing identity ✔ rebuilds; the `verify-release` check ✔ is sound.

Rule: the stamp includes the release flag. The test compares the two stamps, not only the cmake arguments.

**R2-M3. After a task switch, Escape does nothing in the run panel until the other task's transcription ends.**
`controller.ts` (`isDictationCancellable`), `components/dictation/DictationMic.tsx:232, 338`, `RunPanel.tsx:224`

Introduced by R-S3. The composer is one element for every task, and the mic's `mine` compares only the element. After switching from A to B, B's composer shows A's "Transcribing…" pill with `data-popover-open`. The shortcut no longer takes Escape for a detached session, and the panel yields to the marker. CLAUDE.md names this trap: a carrier must close itself on Escape.

Scenario: stop dictating in A, click B's notification, press Escape. Nothing happens until the text arrives: a second or two, or up to a minute on a cold model. The tooltip still says "Escape cancels". Going back to A is the same, because `detached` is never reset.

Siblings checked: a closed panel ✔ unmounts the pill.

Rule: a composer showing another task shows no pill and no marker for this session, and the marker and the "Escape cancels" text exist only while Escape does cancel. Traced in the code and probed on the controller; not run end to end.

**R2-M4. A muted microphone now fails with no message, and a live but silent one is refused.**
`src/mainview/lib/dictation/capture.ts:403-408`, `controller.ts` (`begin`, `releaseDictation`, `tick`)

Introduced by R-S6. The first non-zero sample is now the only way out of "Starting…". Run with the real capture and controller at both commits:

| Case | Before | Now |
| --- | --- | --- |
| Muted track, hold 3 s, release | "No speech heard." | nothing at all |
| Track already muted when it opens | looks like recording | `capture.muted()` has no production reader, so no notice |
| Live mic sending exact zeros while the user is quiet | recording | "Starting…", then "Couldn't start dictation." at 10 s |

Scenario: someone with the input muted holds the button, speaks and releases. The pill disappears and nothing says why. Someone with a noise gate waits for "Starting…" to change before speaking, and it never does. Whether macOS voice processing sends exact zeros in a quiet room is unknown; add it to G0.

Side effect: those zeros stay in the audio, so the timer can jump to 0:08 and the one early language detect gets mostly silence.

Siblings checked: window blur during a hold ✘ same silent cancel; unplugged while starting ✔ has a notice.

Rule: a live, unmuted track that delivers blocks is never failed by the watchdog; it moves to `recording` after a second or two. `muted()` is read when the capture opens. A release or tap that ends `starting` after the mic opened says why. `dictation.md:25` is corrected to match.

## SHOULD-FIX

**Losing words**
- **R2-S1. A submit slower than 10 s still wipes the words.** `controller.ts:997-1009`: rule 1 and the sink ignore `waitedOut`. Proved: "typed late words" at 10 s, an empty box after the submit, no notice. Reachable with Create task from issue on a big repo. After a timed-out wait, use Copy. Nothing is shown during the wait either, and GitHub's dialog-wide scope makes a slow merge hold words meant for another box.
- **R2-S2. Try again on a field that no longer takes dictation throws the audio away.** `controller.ts:923` checks `fieldGone` but not `fieldRetired`. Example: turn on "Suggest change", then press Try again. Proved.
- **R2-S3. Try again after dictation was switched off destroys the audio and says "No speech heard."** `controller.ts:909-936`: the store subscriber cancels the session re-entrantly. Check `isDictationEnabled()` before taking the slot, and `current === s` after the state write. Proved.

**Setup and text**
- **R2-S4. Changing your mind between two downloads leaves a "Ready" model that dictation doesn't use.** `DictationSetup.tsx:165-187`. Download Light, then Best accuracy, then cancel Light: the setting stays on Light. Worked before the fix. When a download ends and the chosen model is neither ready nor on its way while another is ready, use the ready one. Proved.
- **R2-S5. Dictated words are glued after "C#" and "##".** `src/shared/dictation.ts:419` (`OPENING_MARKS`): "I use C#" + "and" gives "C#and". Round 1 asked for this rule. Treat `@` and `#` as prefixes only as a single mark at the start or after whitespace.

**Core and helper**
- **R2-S6. A 200 with no `Content-Length` overwrites the start of a resumable download.** `src/bun/dictation/models.ts:467-472`. One chunked error page at 500 of 574 MB costs the whole download. With bytes on disk, accept a 200 only if its declared length is the model's. A stray 416 also truncates the partial, then downloads without windows. Proved.
- **R2-S7. One transient error on any window ends the download.** `models.ts:452, 483-486`: 35 windows, about 70 requests, no retry. Proved with one 503. Retry a window a few times with a short delay, and reset the count when bytes arrive.
- **R2-S8. A cancel hides an inference failure, so the broken context is kept.** `native/dictation/main.cpp:814, 871, 899`: `aborted(r)` is checked before the result. A real -7 at that moment means freed memory is used next. -7 must always exit, before the abort check.
- **R2-S9. The false "busy" of R-S12 comes back during the R-S13 retry.** `service.ts:293-304`, `helper.ts:401`. A cancel during the retry's model reload keeps the slot. Needs a very slow Mac.

**Drafts (existed before this branch)**
- **R2-S10. Switching A → B → A while A's draft save is in flight can delete A's draft.** `RunPanel.tsx`, `writeDraft().then`: reseeding doesn't bump `draftGenRef`, so the old PUT moves the new baseline. It also affects people who never dictate. Fix: `draftGenRef.current++` in the seed effect, after the flush.

**Tests**
- **R2-S11. The e2e fakes don't follow the new rules.** `e2e/fixtures.ts:952` understands only `bytes=N-`, while the downloader sends `bytes=A-B`, so S2 passes only through the "server ignores Range" fallback and pins one `200`. `e2e/dictation-stub-helper.ts` has no queue limit, no `model-missing` and no exit after `internal`.
- **R2-S12. CI never runs the native tests for R-M4, R-M5 and R-S15.** They need `AGETOR_DICTATION_TEST_MODEL`. The R-S15 test also went red in only 2 of 4 runs with the bug back. Record them as a manual release check, and close stdin at several points in the load.

**Small, each a real defect**
- **R2-S13. Undoing an expected-words edit while its save is running is lost.** `DictationSection.tsx:192`: compare with `pending.words ?? settings.words`. The unmount cleanup (`:167-177`) also skips the save queue.
- **R2-S14. The build script still fails in a path with a space.** `scripts/build-dictation.ts:345`: `new URL(import.meta.url).pathname` is percent-encoded. Use `import.meta.path`.
- **R2-S15. A read error on the last tensor is accepted as a good load.** `main.cpp:605, 661-667`: `hash_rest` re-reads the bytes from disk, so the hash matches. Add a `failed` flag that forces `Check::Error`.

## NIT

- **R2-N1.** A space is still added between CJK sentences after `”`, `’` or `…` (`src/shared/dictation.ts`).
- **R2-N2.** Try again does nothing, silently, while a new press is still "Starting…" (`controller.ts`, `retryDictation`).
- **R2-N3.** The webview's 100 s is still under the core's worst case (5 s wait, 60 s load, 10 s detect, 30 s decode); the comment at `controller.ts:106` says otherwise.
- **R2-N4.** `isDictationSessionTarget` in `controller.ts` has no production caller; the fields use the store's copy, though `dictation.md` names this one.
- **R2-N5.** Helper edge cases: the retry loads the newest wanted model, not the request's own (`helper.ts:526`); a `verify` queued behind `internal` fails with `helper-crashed` (`helper.ts:634`); one failed speech-detector start says "missing" for the life of the process (`main.cpp:585`).
- **R2-N6.** The comments at `DiffDialog.tsx:124-131` and `PlanDialog.tsx:140-143` promise Copy where a still-mounted box cancels instead.
- **R2-N7.** `verify-release.ts:259`: the new constant sits between `COMPANION_MARKER` and its doc comment. The fix map's "Final status" was never filled in.

## KEEP

- `trackComposerSubmit` awaiting the draft DELETE (`RunPanel.tsx`).
- `pressedHere` in `DictationMic.tsx`, and judging hold or tap on event time stamps.
- `fail_and_exit` in `main.cpp`, and the client retiring the session on `internal`.
- The two-pass speech detector: 250 ms as the gate, 60 ms for what is kept.
- The drain in `capture.ts`: every path releases the microphone within 250 ms.
