# Review: voice dictation (`feature/agetor-whisper`)

Reviewed at head `cd29da0a` against `05176f5b`. 8,703 changed logic lines, which call for six correctness passes; nine read-only passes ran (six correctness, one interaction, one security and reliability, one test quality), plus packaging, docs and claims by hand. The blocker and every must-fix were re-checked by hand in the code. `typecheck` and `lint:async` pass. Not run: the full unit suite, the full e2e suite, a signed build, a real microphone.

**Does:**
- A mic (or Cmd+D) on every prose, title and search field records in the webview and sends the audio to a local whisper.cpp helper. The text lands at the caret or in the task's draft.
- Models come from Hugging Face only after a press on Download, pinned by revision, size and SHA-256.
- Every route is app-only. No way was found for the CLI token to read or change dictation settings, words or models.

**Is the plan done?** Yes for the code: every task T1 to T14 and every field in §7.5 is there and wired. One wave 5 barrier was not met: the full e2e suite was never run (only seven specs were). Gates G0, G1 and G2 stay with the owner.

**Verdict: Request changes.** CI is red for every PR as written, and several ordinary sequences lose the user's words or keep the microphone open with nothing on screen. The trust model, the model download, the helper protocol and the packaging are solid underneath.

| Severity | Count |
| --- | --- |
| BLOCKER | 1 |
| MUST-FIX | 9 |
| SHOULD-FIX | 21 |
| NIT | 8 |

## Claims vs the code

| Claim | Where | What the code does |
| --- | --- | --- |
| "a missing tool must not pass silently in CI" | plan §5, §10.4 | The test fails in CI, but CI never builds the helper, so the job is always red (R-B1) |
| "All new tests and the full e2e suite green" | plan §6, wave 5 | Seven specs were run. The dictation spec assumes an empty board (R-M9) |
| The Settings switch is "the kill switch" | `dictation.md` | It hides the mic but doesn't stop a running recording (R-M1) |
| "Message sent: text lands in the empty box" | plan §7.2 | The text is wiped when the send resolves (R-M2) |
| "After Download the model arrives, is checked and works" | plan §1, S3 | Not for the Light model (R-M7) |
| "The timer starts only when audio arrives" | plan §7.7 | It starts when the audio graph runs, even with a silent source (R-S6) |
| stdin closes → "frees the model, exits 0" | `dictation.md` | SIGABRT when it happens while weights load (R-S15) |

## BLOCKER

**R-B1. The `native` CI job fails on every pull request.**
`scripts/build-dictation.test.ts:56-62`, `.github/workflows/ci.yml:100-121`

The test throws when `CI=true` on an arm64 Mac and `vendor/dictation/agetor-dictation` is missing. `vendor/` is gitignored and the job runs `test:scripts` without building the helper. Reproduced with `CI=true` and no helper: 8 pass, 36 skip, 1 fail.

Scenario: the PR is opened, `native` goes red, and so does the required `check`.

Siblings checked: `build-keyhelper.test.ts` ✔ needs only swiftc, which is on the runner. `verify-release.test.ts` ✘ skips its "good bundle passes" case without the VAD file.

Fix: add a `bun run vendor:dictation` step before `test:scripts`, with `.cache/dictation-build` and `vendor/dictation` cached on a hash of `scripts/build-dictation.ts` and `native/dictation/**`. Check that cmake is on `macos-15` and raise `timeout-minutes: 10` if the first build needs it.

## MUST-FIX

**R-M1. The microphone can stay open with no sign of it and no Stop button.**
`src/mainview/lib/dictation/controller.ts:352, 437-457, 576-601`, `shortcut.ts:134`, `showMic` in `components/ui/{textarea,input,search-input}.tsx`

The pill is tied to the field's mic, not to the session. When the mic unmounts while the field stays on the page, recording goes on. Proved with the real controller and store.

Scenario: the user taps the mic, then switches dictation off in Settings. The pill goes and Cmd+D is ignored. The mic records until Escape or 10 minutes, then the text is inserted.

| How the mic UI goes away | Today | Should |
| --- | --- | --- |
| Dictation switched off in Settings | keeps recording, Cmd+D dead | cancel, with a notice |
| Press before the status loads, dictation saved as off (`begin()` never re-checks `enabled`) | records | don't start |
| `dictate` becomes `null` (`GitHubDialog.tsx:9897`, "Suggest change") | keeps recording, speech lands in the code suggestion | cancel, with a notice |
| Field disabled or read-only (submit, archive, `busy`) | pill gone; a mouse hold never sees its release | keep the pill while its own session runs |
| Field hidden by CSS (`SettingsDialog.tsx:950`, Saved Prompts) | keeps recording, pill hidden | treat as a closed field |

Siblings checked: an unmounted field ✔ is caught by `watchTarget`.

Fix: cancel when `enabled` turns false, and check it again after `ensureStatus()`. In `shortcut.ts`, check `isDictationActive()` before `isDictationEnabled()`. In `watchTarget`, treat a connected field with no `data-dictation-kind`, or one that isn't rendered, as gone. Keep the mic mounted while `recording.targetEl` is this field. One controller test per row.

**R-M2. A transcript that lands while a message is being sent or saved is deleted without a notice.**
`controller.ts:838-889`, `RunPanel.tsx:3581-3738`

`send()` captures the text, awaits `sendRunInput` (up to 1.5 s), then runs `setInput("")` and deletes the draft. `deliver()` doesn't know a send is running. The quote button is already gated for this reason (comment at `RunPanel.tsx:5512-5518`).

Scenario A: the box holds "fix the login bug". The user dictates more, stops, and presses Enter during "Transcribing…". The old text is sent and the new words vanish.
Scenario B: the user switches task while the send is pending. The append succeeds and says "Dictation added to A's draft", then A's draft DELETE removes it. `settleDraftWrites` can't help: only the DELETE is tracked, after the send resolves.

Siblings checked: `saveForLater` ✘; `sink.append` with the composer hidden ✘; `DiffDialog` send and save (`clearSelection`, lines 694-718) ✘; GitHub `submitComment` (`GitHubDialog.tsx:2692`) ✘, so check its other submit boxes; `PlanDialog` approve while transcribing ✘; New Task submit ✔ clears synchronously.

Fix: hold delivery (bounded) while the target is submitting, or clear only what was sent. Track the whole send-plus-clear promise with `trackDraftWrite` from its start. Unlike `controller.test.ts:1046`, the test must deliver between the send and its answer.

**R-M3. Moving the mouse off the mic button ends a Cmd+D hold.**
`components/dictation/DictationMic.tsx` (`onPointerEnd`, `onPointerLeave`), `controller.ts:389`

A plain hover-out has no pointer capture, so it calls `releaseDictation()`, which doesn't check who started the press. Proved in a WKWebView with synthetic events.

Scenario: the user holds Cmd+D and the pointer crosses the mic. After 0.5 s the recording stops mid-sentence. Before 0.5 s it silently becomes tap mode, so releasing Cmd+D leaves the mic open.

Siblings checked: a right-click's pointerup on the mic ✘; `shortcut.ts` `onKeyUp` ✔; window blur ✔.

Fix: react to pointer up, leave, cancel and lost capture only when this button saw the pointerdown.

**R-M4. After one GPU failure, every dictation fails and Try again can't work.**
`native/dictation/main.cpp:770, 795-796` and the `detect` path, `src/bun/dictation/helper.ts:638`

ggml's Metal backend has a sticky error flag (`ggml-metal-context.m:277, 301, 475`: "recreate the backend to recover"). The helper answers `internal` and keeps the model. The client still thinks it is loaded, so `warm` does nothing, and each retry restarts the idle timer. Traced in the code; a real GPU failure was not provoked.

Scenario: an 8 GB Mac running agents runs out of GPU memory once. Every recording then fails until dictation is left alone for 5 minutes, the model is switched or the app restarts.

Siblings checked: `detect` ✘; the language step of `transcribe` ✘; `whisper_full` returning -7 ✘ worse (whisper.cpp already freed the state, so the next call uses freed memory); a cancelled decode ✔.

Fix: on a non-abort inference failure, write the `internal` answer and `_exit`. The client sees EOF and the next call starts a fresh helper. Don't call `free_model()` there.

**R-M5. Short words between pauses are removed before Whisper hears them.**
`native/dictation/main.cpp:636, 657-661`

`whisper_vad_default_params()` drops segments of 250 ms or less, and the join keeps only 0.5 s after the previous segment. Reproduced with the shipped detector on generated speech: in "Set it to … A … or … B", "or" (230 ms) never reaches the model. One voice also lost an isolated "a", "the" and "to".

Scenario: someone dictating a prompt with pauses loses "or", "to" or "not", which changes the instruction, and nothing says so.

Siblings checked: `detect` ✔ only needs the speech total.

Fix: keep 250 ms as the "is there speech at all" gate. Once it passes, take the ranges to keep from a second `whisper_vad_segments_from_probs` call at about 60 to 100 ms. Re-check silence and noise.

**R-M6. A mic press that starts no recording destroys the audio kept for Try again.**
`controller.ts:353` (`dropRetry()` runs before the status check)

Scenario: a 5-minute dictation fails with `model-missing` and the notice offers Try again. During the download the user clicks the mic to see progress, which only opens setup. The notice and the audio are gone. Proved.

Siblings checked: status failure ✘, denied microphone ✘, cancel while starting ✘.

Fix: drop the slot in `onFirstAudio`. The plan says "until a new recording".

**R-M7. Downloading the Light model from setup doesn't make dictation work.**
`components/dictation/DictationSetup.tsx:155-164`, `store.ts:393`

Download never changes `settings.model`, which stays `turbo`.

Scenario: a new user downloads Light (190 MB), sees "Ready", closes the panel and presses the mic. "Set up dictation" opens again, and the way out is an unexplained "Use this model" button.

Siblings checked: removing the model in use while the other is ready n/a, the plan specifies it.

Fix: when the chosen model is neither ready nor downloading, a Download press also selects that model. `e2e/dictation.spec.ts:384` pins the extra click, so it changes too.

**R-M8. The end of every recording is cut off.**
`src/mainview/lib/dictation/capture.ts:137-144, 463-469`

`stop()` closes the port at once. Up to 64 ms sits in the worklet's partial block, plus queued messages and input latency. Measured: 56 ms lost. The doc comment promises "every sample heard".

Scenario: a hold-to-talk user releases on the last word and its final consonant is lost.

Siblings checked: the 10-minute limit ✘ same `stop()`, harmless there; an unplugged mic n/a.

Fix: keep capturing for about 150 to 200 ms after stop, and flush the partial block before releasing the mic.

**R-M9. The dictation e2e spec assumes an empty board on a shared backend.**
`e2e/dictation.spec.ts:397`

`taskCount(...)` must be `0`, but `backend` is worker-scoped and earlier specs leave tasks on it.

Proved: run after `archive-uncommitted.spec.ts` on one Chromium worker, S2 fails ("Expected: 0, Received: 2"); the other 24 tests pass.

Siblings checked: the tap test (`:414`, `:441`) ✔ compares with a captured count. Line `:436` expects a `load` that happens only because S2 ran before it.

Fix: compare with a count taken at the start of the test, then run the whole suite, as the plan's wave 5 barrier asks.

## SHOULD-FIX

**Losing or misplacing words**
- **R-S1. Text dictated for plan A can land in plan B and be approved with it.** `PlanDialog.tsx:357, 427`: the sink id is the constant `"plan-dialog-edit"`, and a detached session stops watching. Flip to Preview while transcribing, close A, open B. Proved by probe. Use a per-plan id, and keep watching after detach.
- **R-S2. Try again after the dialog closed throws the audio away.** `controller.ts:762-786`. The first tick cancels the retry. Let a retry reach `deliver()`'s Copy notice.
- **R-S3. After the run panel is closed, Escape anywhere silently drops the transcript on its way to the draft.** `controller.ts:414`, `shortcut.ts`. Let Escape pass through for a detached transcription, or say what was dropped.
- **R-S4. Escape that dismisses an IME candidate cancels the dictation.** `shortcut.ts`: the Escape branch runs before the `isComposing` check.
- **R-S5. A server-appended transcript can be overwritten when the user returns at once.** `RunPanel.tsx:2765-2775, 778, 2667`: the autosave effect marks an untouched composer as edited during a switch, and `includes(text)` drops a short transcript the draft already contains. Skip the seeding pass, check the task id in `writeDraft().then`, and replace `includes` with "ends with the transcript". Related and rarer: rule 1 (`controller.ts:841`) can insert into a textarea already rendered for another task, so check the element's current `taskId` first.

**Recording**
- **R-S6. A microphone that delivers nothing looks like it is recording.** `capture.ts:335-340`: a source with no data still yields zero blocks, so the 10 s watchdog can't fire. Count the first non-zero block, check `track.readyState` after setup and handle `mute`.
- **R-S7. A tap can be judged a hold when the main thread stalls.** `controller.ts:281, 394` uses the time the release is handled. The e2e fixture pre-creates an `AudioContext` to avoid exactly this. Use `event.timeStamp` and drop the pre-warm.
- **R-S8. A stale 250 ms timer makes one click act twice.** `DictationMic.tsx`: `onPointerDown` doesn't clear `clearTimer`, so a quick return to the button starts and stops at once. Proved.

**Core, models and helper**
- **R-S9. A fast download has no backpressure.** `models.ts:440-450`. At 110 MB/s: up to 945 MB of extra memory and 871 ms of main-thread lag; unthrottled: 1.3 GB and 955 ms. Fine at 40 MB/s. CLAUDE.md names the shared main thread. Fetch in 16 to 32 MB `Range` windows (measured: about 180 MB and 153 ms).
- **R-S10. A 200 answer with the wrong length wipes a resumable download and poisons the next one.** `models.ts:424-438`. Proved. Refuse a declared length other than `model.bytes` before `restart()`.
- **R-S11. A disk read error deletes the 574 MB model.** `main.cpp:490, 495` answers `Mismatch` when `pread` fails, and `service.ts:271` then deletes the file. Answer `internal` instead.
- **R-S12. After cancelling during a slow model load, the next recording gets a false "busy".** `service.ts:357-379`. Free the slot on cancel, and loop the wait until one deadline or the waiter's own abort.
- **R-S13. A timed-out early `detect` kills the transcription queued behind it.** `helper.ts:528-532`. Retry once on `helper-crashed`. Needs a very slow machine.
- **R-S14. Copy drops the words before the copy succeeds**, and text cut by `maxLength` has no Copy at all. `controller.ts:807-815, 842-844`.
- **R-S15. Closing stdin while the weights load ends in SIGABRT and a macOS crash report.** `main.cpp:536, 1098-1101`. Reproduced 4 of 4: tap the mic, then quit a second or two later. Leave through `_exit(0)` after `free_model()`, and add a test for closing stdin mid-load.

**Settings and setup**
- **R-S16. The expected-words box loses typing.** `DictationSection.tsx:135-181`: a failed save discards the draft, and every blur (Cmd+Tab included) rewrites the box and disables the controls, which can swallow the next click.
- **R-S17. A model row can show "Ready" with no Download button after its file is gone.** `DictationSetup.tsx:93-96`, `store.ts:274`. Overlay only `downloading` and `verifying`.
- **R-S18. Error notices pile up without a limit**, over dialogs. `store.ts` `pushNotice`. Replace one with the same text and action, but never merge Copy notices.

**Text, docs and tests**
- **R-S19. A space is inserted between Chinese or Japanese sentences.** `src/shared/dictation.ts:429-432`. Skip it between scripts that don't use spaces, and after `“ ‘ 「 『 （ 【 @ #`.
- **R-S20. Security docs overstate or omit.** `README.md:358, 475`, `security.md:395, 396, 405`:
  - isolation stops silent inheritance, not a program that relaunches Agetor (the shipped Bun honors `BUN_OPTIONS=--preload`);
  - a program in a terminal tab can trigger the first microphone prompt, which shows our dictation text;
  - text in a task's draft is readable with the CLI token;
  - redirect hops are checked for scheme, not host (the hash is the guarantee).
- **R-S21. Test gaps proved by mutation or reading:**
  - the idle-unload guard (`helper.test.ts:484`), the second in-flight check (`service.ts:253`), the 30 s stall timeout and the wrong-offset 206 (`models.ts`) all survive removal;
  - both stub helpers accept deep queues and a transcribe with no model, which the real helper refuses;
  - undo is skipped on WebKit, the engine that ships;
  - no test holds the draft DELETE or opens the task during an append.

## NIT

- **R-N1.** The textarea re-wraps on every send: `pr-10` goes while the field is disabled.
- **R-N2.** With dictation off, mics flash at launch until `GET /dictation` answers.
- **R-N3.** "Discard" on a partial download has no confirmation.
- **R-N4.** The webview gives up at 45 s plus the audio length, less than the core's own 60 s load plus 30 s.
- **R-N5.** A title ending in "..." keeps "..".
- **R-N6.** `models.ts:533` announces `failed` before the job leaves the map.
- **R-N7.** `build-dictation.ts` fails in a path with a space, and reuses a cmake cache from a moved checkout.
- **R-N8.** The worklet node needs `channelCountMode: "explicit"` to downmix a stereo interface.

## KEEP

- `finish()` as the one exit that releases the mic (`controller.ts`).
- The double hash over one no-follow descriptor (`main.cpp`).
- The inline seam guards, and the bundle test that proves they fold out (`ship-dark.it.test.ts`).
- The deferred unload in `service.ts`.
- `registerTaskSink` for the whole life of `RunPanelBody`.

## QUESTIONS (owner)

1. Add to G0: close the window during a tap recording and watch the microphone indicator; a first-ever mic click after launch (R-S7); sleep while transcribing; undo in the real app.
2. The seven plan differences listed in `dictation.md` look fine to accept. Refusing `PUT /preferences/dictation.*` for every caller is stricter than planned.
