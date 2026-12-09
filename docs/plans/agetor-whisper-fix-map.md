# Finding map: fixes for `docs/plans/agetor-whisper-review.md`

Round 1 of the Bug Fix step, written before any edit. One row per finding, then one row per sibling site a search for the same pattern found. "Owner" is the work package (WP) that edits it; every WP owns a disjoint set of files. Status is filled in at the end (see "Final status").

## Work packages and file ownership

| WP | Owns (edits only these) |
| --- | --- |
| A native + helper client | `native/dictation/main.cpp`, `src/bun/dictation/helper.ts`, `helper.test.ts`, `src/bun/fixtures/dictation/stub-helper.ts` |
| B core | `src/bun/dictation/models.ts`, `models.test.ts`, `service.ts`, `service.test.ts` (and `src/bun/dictation-endpoint.test.ts` if a route test needs it) |
| C capture | `src/mainview/lib/dictation/capture.ts`, `capture.test.ts` |
| D CI, build, text | `.github/workflows/ci.yml`, `scripts/build-dictation.ts`, `scripts/build-dictation.test.ts`, `src/shared/dictation.ts`, `src/shared/dictation.test.ts`, `README.md` (dictation lines), `docs/architecture/security.md` (dictation lines) |
| E controller | `src/mainview/lib/dictation/controller.ts`, `controller.test.ts`, `shortcut.ts`, `shortcut.test.ts`, `store.ts`, `store.test.ts`, `store-selector.test.ts`, `components/ui/{textarea,input,search-input}.tsx`, `components/ui/dictate-prop.test.tsx` |
| F mic and setup UI | `components/dictation/DictationMic.tsx` (+test), `DictationSetup.tsx` (+test), `DictationProvider.tsx` (+test), `components/settings/DictationSection.tsx` (+test), `e2e/dictation.spec.ts` |
| G consumers | `RunPanel.tsx`, `RunPanel.dictation.test.ts`, `DiffDialog.tsx`, `GitHubDialog.tsx`, `PlanDialog.tsx`, `SettingsDialog.tsx` (only if a hidden-field row needs it), `src/mainview/dictation-fields.test.ts` |
| me | `docs/architecture/dictation.md`, `docs/plans/agetor-whisper.md`, this file, the final full run |

Shared interface (E defines, F and G consume; names are fixed here so the WPs don't wait for each other):

- `startDictation(target, via, eventTime?: number)` and `releaseDictation(eventTime?: number)`. `eventTime` is a DOM `event.timeStamp`; when both the press and the release carry one, hold-versus-tap is judged on their difference, otherwise on `deps.now()` (R-S7).
- `trackDraftWrite(key: string | Element, p: Promise<unknown>)`: the key widens from a task id to a task id, a `registerSink` id or the field element. `deliver()` waits (bounded) for every pending promise under the target's `taskId`, `sinkId` and element before it inserts (R-M2).
- `isDictationSessionTarget(el: Element): boolean` (exported from `controller.ts`; true while a recording, a transcription or a retry targets that element): the fields' mic stays mounted while it is true (R-M1).
- `startDictation`/`releaseDictation` callers pass `{ ownsPress }` nothing: `DictationMic` itself remembers that its own `pointerdown` happened (R-M3).

## Findings

| ID and title | Fix | Regression test (red before the fix) | Owner |
| --- | --- | --- | --- |
| **R-B1** native CI job fails on every PR | `ci.yml` native job: cache `.cache/dictation-build` + `vendor/dictation` on a hash of `scripts/build-dictation.ts` and `native/dictation/**`, run `bun run vendor:dictation` before `test:scripts`, raise `timeout-minutes`; cmake is on the macos-15 image (preinstalled) but the step also fails loudly when it is not | `scripts/test-ci.test.ts` pins the workflow (a vendor step before `test:scripts`); new case in it, plus the existing `build-dictation.test.ts` CI=true case now reaches a built helper. Red check: with the workflow as it was, the pin fails | D |
| **R-M1** mic stays open with no pill | `controller.ts`: cancel with a notice when `enabled` turns false (subscribe to the store) and re-check `isDictationEnabled()` after `ensureStatus()` in `begin()`; `shortcut.ts`: test `isDictationActive()` before `isDictationEnabled()`; `watchTarget`: a connected field with no `data-dictation-kind`, or not rendered (no layout boxes / `display:none` ancestor), counts as gone; `ui/{textarea,input,search-input}.tsx`: keep the mic mounted while `isDictationSessionTarget(el)` | `controller.test.ts` one test per row of the review table (switched off, status loads as off, `dictate` null, disabled field keeps pill, hidden field) | E |
| R-M1 sibling: `dictate` goes `null` while a session targets the field | `GitHubDialog.tsx:9897` (`suggestMode`) | `dictation-fields.test.ts`: toggling suggest mode during a recording cancels with a notice | G (uses E's watchTarget rule) |
| R-M1 sibling: `dictate` goes `null` in other conditionals | `RunPanel.tsx` `cursorIgnoresCustom`, `NewTaskForm.tsx` `titleDictate`: same rule covers them, grep result: no other writer; covered by E's watch rule | E's test | E |
| R-M1 sibling: field hidden by CSS | `SettingsDialog.tsx:950` Saved Prompts (tab hidden): covered by E's "not rendered" rule; no edit in G | E's test | E |
| R-M1 sibling: every exit of `finish()` | exits: stop, cancel, error, ended track, field loss, setting off. A new exit "setting off" calls `cancelSession(s, "disabled")` → `finish()` | E's test | E |
| **R-M2** transcript landing while a send or save is in flight is deleted | `controller.ts` `deliver()` waits for pending submits under the target's keys before step 1; consumers wrap the whole send-plus-clear in `trackDraftWrite(key, p)` from its start | `controller.test.ts`: deliver between the send call and its answer, text must be in the box after the send resolves; `RunPanel.dictation.test.ts` and `dictation-fields.test.ts` per site | E (core), G (sites) |
| R-M2 siblings (each a row) | RunPanel `send` (3581-3738); RunPanel `saveForLater` (backlog save); `sink.append` with composer hidden; DiffDialog send and save (`clearSelection`, 694-718); GitHubDialog `submitComment` (2692) and every other submit box that clears after an `await` (grep `setBody("")`, found at `GitHubDialog.tsx:5170`; G greps `await` + clear for all `dictate=` fields); PlanDialog approve; New Task submit already clears synchronously | per-site test | G |
| **R-M3** hover-out ends a Cmd+D hold | `DictationMic.tsx`: pointerup/leave/cancel/lostcapture act only when this button saw the pointerdown (a ref set on pointerdown, cleared on release) | `DictationMic.test.tsx`: Cmd+D hold, pointer crosses the mic, no release | F |
| R-M3 siblings | right-click `pointerup` on the mic (button !== 0); `shortcut.ts` `onKeyUp` ok; window blur ok | F's test: right-click pointerup does nothing | F |
| **R-M4** GPU failure leaves helper failing | `main.cpp`: on a non-abort inference failure (transcribe, detect, language step, `whisper_full` error) write the `internal` answer and `_exit(1)`; never `free_model()`. `helper.ts`: EOF after an `internal` answer marks the helper dead so the next call spawns a fresh one | `helper.test.ts` (stub exits after `internal`; next call starts a new helper); native: a fault-injection env (`AGETOR_DICTATION_FAIL_INFERENCE`, guarded like the other test seams) in `build-dictation.test.ts`-style integration | A |
| R-M4 siblings | `detect` path, language step of `transcribe`, `whisper_full` -7 (state freed): all go through one `fail_and_exit()` | A's test per path | A |
| **R-M5** short words dropped | `main.cpp`: 250 ms stays the "is there speech" gate; once it passes, the ranges to keep come from a second `whisper_vad_segments_from_probs` call with `min_speech_duration_ms` about 60-100; re-run silence and noise checks | native check on generated speech: "or" kept (rebuild with `bun run vendor:dictation`), silence still empty, noise still no text | A |
| R-M5 sibling | `detect` only needs the speech total: unchanged | n/a | A |
| **R-M6** a press that starts no recording destroys the retry audio | `controller.ts`: `dropRetry()` moves from `startDictation` to `onFirstAudio` | `controller.test.ts`: press with model missing / status failure / denied mic / cancel while starting, retry slot and notice survive | E |
| R-M6 siblings | status failure, denied mic, cancel while starting (each a test row) | same | E |
| **R-M7** Download of Light does not select it | `DictationSetup.tsx` `onDownload`: when `settings.model` is neither ready nor downloading, also `updateDictationSettings({ model })`; `e2e/dictation.spec.ts:384` drops the extra click | `DictationSetup.test.tsx` red: download Light with turbo absent, `model` stays turbo; e2e updated | F |
| **R-M8** end of every recording cut off | `capture.ts` `stop()`: keep capturing 150-200 ms, flush the partial worklet block, then release the mic | `capture.test.ts`: samples fed after `stop()` within the grace window are in the result; the partial block is flushed | C |
| R-M8 sibling | 10-minute limit uses the same `stop()` (harmless; asserted) | test row | C |
| **R-M9** e2e S2 assumes an empty board | compare with a count captured at the start; `:436` load no longer depends on S2 | run `archive-uncommitted.spec.ts` then `dictation.spec.ts` on one worker | F |
| **R-S1** plan A text lands in plan B | `PlanDialog.tsx`: per-plan sink id; `controller.ts` keeps watching after detach | `dictation-fields.test.ts` / `controller.test.ts` | G + E |
| **R-S2** retry after dialog closed throws audio away | `controller.ts` `retryDictation`: first tick must not cancel the retry; deliver ends in the Copy notice | `controller.test.ts` | E |
| **R-S3** Escape after run panel closed drops transcript | `shortcut.ts`: Escape passes through for a detached transcription (or the drop says what was dropped) | `shortcut.test.ts` | E |
| **R-S4** Escape dismissing an IME candidate cancels | `shortcut.ts`: `isComposing` check before the Escape branch | `shortcut.test.ts` | E |
| **R-S5** server-appended transcript overwritten | `RunPanel.tsx`: skip autosave seeding during a switch, check task id in `writeDraft().then`, `includes` becomes "ends with the transcript"; `controller.ts` rule 1 checks the element's current `taskId` | `RunPanel.dictation.test.ts`, `controller.test.ts` | G + E |
| **R-S6** mic delivering nothing looks like recording | `capture.ts`: count the first non-zero block, check `track.readyState` after setup, handle `mute` | `capture.test.ts` | C |
| **R-S7** tap judged hold when main thread stalls | `event.timeStamp` into start/release (interface above), drop the AudioContext pre-warm in e2e | `controller.test.ts`, `shortcut.test.ts`, `DictationMic.test.tsx` | E + F |
| **R-S8** stale 250 ms timer makes one click act twice | `DictationMic.tsx` `onPointerDown` clears the timer | `DictationMic.test.tsx` | F |
| **R-S9** download has no backpressure | `models.ts`: fetch in 16-32 MB `Range` windows | `models.test.ts`: memory bound by window; wrong-offset 206 | B |
| **R-S10** wrong-length 200 wipes resumable download | `models.ts`: refuse a declared length other than `model.bytes` before `restart()` | `models.test.ts` | B |
| **R-S11** disk read error deletes the model | `main.cpp` answers `internal` on pread failure; `service.ts` deletes only on a real `mismatch` | `service.test.ts`, native | A (answer) + B (delete rule) |
| **R-S12** cancel during slow load → false busy | `service.ts`: free the slot on cancel; the wait loops until one deadline or the waiter's own abort | `service.test.ts` | B |
| **R-S13** timed-out early detect kills queued transcription | `helper.ts`: retry once on `helper-crashed` | `helper.test.ts` | A |
| **R-S14** Copy drops words before the copy succeeds | `controller.ts` `runNoticeAction`: dismiss after the write resolves, keep text on failure; text cut by `maxLength` gets a Copy | `controller.test.ts` | E |
| **R-S15** closing stdin during weight load → SIGABRT | `main.cpp`: leave through `_exit(0)` after `free_model()`; test closing stdin mid-load | native test (`build-dictation.test.ts` cannot own it: `helper.test.ts` with the real binary when present, skipped loudly otherwise) | A |
| **R-S16** expected-words box loses typing | `DictationSection.tsx`: failed save keeps the draft; blur does not rewrite or disable | `DictationSection.test.ts` | F |
| **R-S17** model row "Ready" with no Download after file gone | `DictationSetup.tsx` `modelView`: overlay only `downloading` and `verifying` | `DictationSetup.test.tsx` | F |
| **R-S18** notices pile up | `store.ts` `pushNotice`: replace one with the same text and action, never merge Copy notices | `store.test.ts` | E |
| **R-S19** space between CJK sentences | `src/shared/dictation.ts`: no space between non-spaced scripts, nor after `“ ‘ 「 『 （ 【 @ #` | `dictation.test.ts` | D |
| **R-S20** security docs | README, `security.md`, `dictation.md`: four statements | doc check by grep | D (README, security.md), me (dictation.md) |
| **R-S21** test gaps | idle-unload guard, second in-flight check, 30 s stall, wrong-offset 206; stubs refuse deep queues and transcribe-without-model; undo on WebKit; draft DELETE held / task opened during append | mutation proof per test | A (stubs, helper), B (service, models), G (draft DELETE tests), F (undo e2e) |
| R-N1 pr-10 re-wrap | `ui/*` keep `pr-10` regardless of disabled | `dictate-prop.test.tsx` | E |
| R-N2 mics flash at launch | `store.ts`: the last known `enabled` read from localStorage as the initial value | `store.test.ts` | E |
| R-N3 Discard without confirmation | `DictationSetup.tsx` | `DictationSetup.test.tsx` | F |
| R-N4 webview timeout < core's | `controller.ts`: base 45 s → 100 s | `controller.test.ts` | E |
| R-N5 title keeps `..` | `src/shared/dictation.ts` | `dictation.test.ts` | D |
| R-N6 `failed` announced before the job leaves the map | `models.ts` | `models.test.ts` | B |
| R-N7 build script path with space, stale cmake cache | `scripts/build-dictation.ts` | `build-dictation.test.ts` | D |
| R-N8 worklet `channelCountMode: "explicit"` | `capture.ts` | `capture.test.ts` | C |

## Readers of changed state

- `settings.model` (R-M7 writes it on Download): readers are `begin()` (`status.settings.model`), `DictationSetup`, `DictationSection`, the helper warm path (`service.ts`). Each reads it from the status after `refreshStatus()`; the PUT returns the new settings.
- The retry slot and its notice (R-M6 moves the drop to `onFirstAudio`): readers `retryDictation`, `onNoticeDismissed`, `runNoticeAction`, the pill's `error` field. A new recording that never reaches first audio now leaves the old Try again in place, which is the plan text ("until a new recording").
- Pending-submit map (R-M2 widens its key): readers `settleDraftWrites` only.
- `internal` answer + helper exit (R-M4): readers are `helper.ts` EOF handling, `service.ts` warm/unload bookkeeping (a dead helper must clear "loaded").
- Tests deleted: none planned. A test that pins the old behavior (`e2e/dictation.spec.ts:384` extra click, the `controller.test.ts` case that expects `dropRetry` at press) is rewritten, naming the rule: Download selects the model (R-M7); the retry slot lives until first audio (R-M6).

## Final status

Filled in at the end of the round (see the report).
