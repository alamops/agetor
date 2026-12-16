# Review round 5: voice dictation (`feature/agetor-whisper`)

Reviewed the whole feature: `cd29da0a` plus the uncommitted fix rounds (snapshot `4927d9bd`), against `main` at `1714df1b` (main has not moved). The round-4 fixes (`git diff 1a8f0a00 4927d9bd`, about 150 logic lines), `controller.ts`, `insert.ts` and the spacing code were read by hand. Four read-only passes covered the rest along new lines: dictation against the app's existing mechanisms, the core, the native helper and release, the webview line by line. The feature is about 8,900 logic lines, which calls for six passes; the two areas not given a pass of their own are the ones read by hand.

**Verdict: Request changes.** The plan is fully built and all 14 round-4 fixes are in place. Three defects remain in ordinary use: an Escape meant for something else throws the recording away, a Cmd+D hold can type a stray letter, and expected words with symbols can never come out as written.

| Severity | Count |
| --- | --- |
| BLOCKER | 0 |
| MUST-FIX | 3 |
| SHOULD-FIX | 6 |
| NIT | 8 |

## What was run

| Check | Result |
| --- | --- |
| `typecheck`, `lint:async` | pass |
| Dictation, route-policy, spawn-allowlist and import-guard unit tests | 1193 pass, 20 skip (no model set), 0 fail |
| `bun test src/mainview` | 3732 pass |
| `bun run test:scripts` | 130 pass, 9 skip (no model set) |
| `e2e/dictation.spec.ts`, Chromium and WebKit | 84 pass |
| Browser probes for M1 and M2, Chromium and WebKit | both reproduced in both engines |
| Real turbo model, helper with and without `suppress_nst` (M3) | reproduced, two `say` voices |

Not run: the whole unit suite, the rest of the e2e suite, a signed build, a real microphone, a physical keyboard, Hugging Face.

## Scorecard

- **Plan:** every task and every row of the section 9 ledger is done. No required follow-up is missing. Owner gates G0, G1 and G2 are open. (M3 is a defect in D10 as built, not a missing task.)
- **Round 4:** M1, S1, S2, S4 to S7 and N1 to N8 fixed. **S3 partial:** the new trailing space is wrong before some characters (S1 below).

## MUST-FIX

**R5-M1. Escape meant for a layer above the dictated field throws the recording away, with no notice.**
`src/mainview/lib/dictation/shortcut.ts:124-132` (Escape branch of `onKeyDown`), `controller.ts` `isDictationCancellable`

The listener runs on `window` in the capture phase and takes Escape whenever a session can be cancelled. It never asks whether something is open on top of the field. `RunPanel.tsx` says "Esc peels one layer at a time, top down", and `dialog.tsx` says a marker outside the topmost dialog must not hold back that dialog's Escape; this listener goes around both. An Escape cancel is silent by design and keeps no audio, so up to 10 minutes of speech is lost.

Scenario: tap the mic in New Task, talk, open Settings (or a task, or a picker) while still recording, press Escape to close it. It stays open and the recording is gone.

| What is on top of the recording field | Escape today | Should be |
| --- | --- | --- |
| Settings or another dialog that does not contain the field | ✘ recording lost, dialog stays (reproduced) | closes the dialog, recording goes on |
| The run panel, field in New Task | ✘ recording lost, panel stays (reproduced) | closes the panel, recording goes on |
| An open picker in the same form | ✘ recording lost, picker stays (reproduced) | closes the picker |
| A `/` or `@` popover in the same box | ✘ by reading | closes the popover |
| Focus in a terminal tab (vim) | ✘ by reading: vim never gets Escape | goes to the terminal |
| Nothing above the field, or a dialog that contains the field | ✔ cancels the recording | unchanged (e2e covers it) |

Siblings checked: R-S3, R2-M3 and R3-S2 fixed this only for a transcription out of view and a composer showing another task ✔; Cmd+D as the stop chord from anywhere ✔ meant that way.

Rule: Escape belongs to the topmost layer; dictation takes it only when its field is in that layer and no other popover is open. The pill's `data-popover-open` marker has to follow the same answer: the run panel yields to any marker on the page, so a pill that keeps the marker while dictation lets Escape through leaves Escape dead (R2-M3 again). If the layer can't be determined, let Escape through: the recording can still be stopped with its button or Cmd+D. Tests: one browser case per ✘ row.

**R5-M2. Letting go of Cmd before D at the end of a Cmd+D hold types a "d" into the field, over any selected text.**
`src/mainview/lib/dictation/shortcut.ts:133-138` (repeat guard), `onKeyUp`

In a hold, D is already repeating. The guard swallows a repeat only while the modifier is still down. Once Cmd is up, the next repeat is a plain "d" and the browser types it.

Scenario: select a word, hold Cmd+D, speak, lift Cmd slightly before D. In both engines `keep SELECTED` became `keep d hello`. The key events were synthetic. That macOS keeps repeating D after Cmd is released is expected, not tested on a keyboard. With the default press-and-hold setting macOS probably eats the repeat, but `ApplePressAndHoldEnabled` is off on the owner's Mac, as it is for many developers.

Siblings checked: D released first ✔; repeats with Cmd still down ✔; a tap ✔ (no repeats); the four "key repeats of the chord" tests never clear `metaKey` ✘.

Rule: from a chord press this listener acted on until D is released, no repeat of D reaches the field, whatever the modifiers. Clear that state on D's keyup, on any non-repeat keydown and on window blur (WebKit sends no keyup for D while Cmd is down, so D's keyup alone is not enough). Add the case to `shortcut.test.ts` and to G0.

**R5-M3. Expected words that contain a symbol (`C#`, `snake_case`, `feature/x`) can never be written as spelled.**
`native/dictation/main.cpp:917` (`fp.suppress_nst = true`)

The flag forbids every stand-alone symbol token: `" # ( ) * + / : ; < = > @ [ \ ] ^ _ { | } ~` and the backtick. The prompt tells the model to expect `C#`, then the decoder is not allowed to write `#`. This defeats owner decision D10 (the user's words, branch and file names) for those words, on every recording. Nothing in the plan asks for the flag; whisper.cpp's default is off.

| Expected word, turbo, `en` | Now | Flag off |
| --- | --- | --- |
| `C#`, `F#` | "C-sharp", "F-sharp" | `C#`, `F#` |
| `snake_case` | "snake underscore case" | `snake_case` |
| `feature/agetor-whisper` | "feature slash agitor-whisper" | `feature/agetor-whisper` |
| `CI/CD` | "CI-CD" | `CI/CD` |

Siblings checked: `C++` ✔ ("++" is its own token); Agetor's own branches mostly ✔ (only the slug is passed); other branch names, `@some_file.ts` and the Settings list ✘.

Rule: a word the user told Agetor to expect must be possible to write, and silence or noise must not start producing captions such as "[Music]". Two ways: lift the ban only for symbols that appear in the accepted prompt words, or turn it off and suppress only the caption marks. The first changes less: with the flag fully off, one voice saying a URL with no expected words gave `http:\localhost4317`. Five noise and mixed clips were unchanged with it off; music, coughs and real speech were not tried. Re-run the plan's silence and noise checks and add a real-model test for `C#` and `snake_case`.

## SHOULD-FIX

**R5-S1. The new space after the transcript is decided by the next character alone, so it is wrong inside German and Danish quotes and still missing before inline code.**
`src/shared/dictation.ts` (`needsTrailingSpace`)

| Field (`\|` is the caret) + words | Result | Should be |
| --- | --- | --- |
| `„Hallo\|“ sagte er` + `Welt` | `„Hallo Welt “ sagte er` (new in round 4) | `„Hallo Welt“ sagte er` |
| `»hej\|« sagde han` + `du` | `»hej du « sagde han` (new in round 4) | `»hej du« sagde han` |
| ``fix the \|`login` bug`` + `Broken.` | ``fix the Broken.`login` bug`` | a space before the backtick |
| `fix \|/src/a.ts`, `see \|"quoted"`, `\|🎉 done` | glued | a space |

Siblings checked: the space before the words ✔ (`opensAt` looks at the character before the mark); sinks and the server append ✔ (they only add at the end).

Rule: the text before the insertion point decides what the next mark is. After whitespace or at the start of the field, a backtick, straight quote, `/`, emoji or one of `“ ‘ « ‹` starts a word and gets a space; right after a word it closes one and gets none. Sentence punctuation and closing marks never get one. `dictation.test.ts` pins `/path` as glued with `see ` before it; that row changes.

**R5-S2. While the model loads, dictation can hold three connections, and with the run panel open every other request then waits.**
`src/bun/server.ts` (`/dictation/warm`), `service.ts` `warm`/`detect`/`transcribe`, `controller.ts` `begin`, `earlyDetect`

`warm` answers only when the load ends (60 s cap) although nobody uses the answer; `detect` and `transcribe` wait on the same load; stop and cancel abort neither warm nor detect. Three event streams are open with the run panel. Measured in a real WKWebView: with two held POSTs `/health` answers in 9 ms, with three it waits until they end. CLAUDE.md states the six-connection limit.

Scenario: a cold load over 10 s (the first dictation after an update, on a busy Mac), run panel open, speak 12 s and stop. Or tap and Escape three times during a slow load. Sends, permission answers and board refreshes hang, and the "Agetor is busy" banner can show for a healthy core. How often a load passes 10 s was not measured; the doc says 3 to 10 s cold.

Siblings checked: a long transcribe alone ✔ (one connection, not cut at 60 s: a POST answered after 85 s succeeded); status and settings calls ✔ short.

Rule: background dictation work holds no connection while it waits for a load. Answer `warm` at once and load in the background. Abort a `detect` on stop and on cancel, and drop it before it reaches the helper when its request is gone.

**R5-S3. A helper that can't start right now drops the recording and says "Dictation isn't included in this build."**
`src/bun/dictation/helper.ts:533-535`, `native/dictation/main.cpp:839, 893`, `src/mainview/lib/dictation/controller.ts` `transcriptionFailed`

Any spawn failure (no free file descriptors or processes), and a speech-detector hiccup in a live helper, become `helper-missing`. The controller treats that as permanent and drops the audio, with no Try again.

Scenario: many agents running, the Mac at its process limit, the user speaks for minutes and presses stop. The helper half was reproduced with no descriptors left; the rest is by reading.

Siblings checked: `helper-crashed`, `timeout`, `internal`, `cancelled`, `busy`, `model-missing` ✔ keep the audio; `too-long`, `bad-request` n/a (no path found for a valid recording).

Rule: `helper-missing` means only that the binary or the detector file isn't there. When `resolve()` found them, a failed spawn is retryable (`helper-crashed`), and so is a `helper-missing` answer from a running helper. The R2-N5 test pins that native answer; mapping it in `helper.ts` keeps the test.

**R5-S4. An undeclared-length answer on a fresh download is kept as the start of the model, so the whole download is wasted.**
`src/bun/dictation/models.ts:483-493, 536`

With nothing on disk, a chunked 200 (a company proxy's page) is written to the partial, and later windows resume after it. 574 MB later the check fails and the file is deleted. Reproduced: 24 bytes of HTML, then a correct server, ended in `model-mismatch`.

Siblings checked: a 200 with a wrong declared length, 206, 416, and an undeclared 200 over an existing partial ✔; `refuse()` ✘ same area: it reads `job.received === 0` as "nothing to protect", but a 200 resets that while up to 400 MB are on disk (use `job.reach`).

Rule: bytes from an answer that never identified itself as this file are not resumable. Restart from 0 when an undeclared 200 ends short. A complete undeclared 200 stays accepted (`models.test.ts:1117`).

**R5-S5. A cancelled transcription is still decoded in full when the helper dies before it answers the cancel.**
`src/bun/dictation/helper.ts:385-392, 419-430, 586-588`

`cancel` on a started request leaves no mark. If the process then dies, the request counts as "never ran" and is retried: the model reloads and dead audio is decoded, and the next recording waits behind it. No wrong text lands. Reproduced by freezing and killing the stub.

Siblings checked: cancel before registration, in the write queue, during the reload and while running ✔.

Rule: once `cancel(id)` returns, that id never starts again. Mark the pending request and settle it as `cancelled` when the process goes.

**R5-S6. A late transcript can pull the keyboard into a field under the run panel.**
`src/mainview/lib/dictation/insert.ts` (`mayTakeFocus`)

It treats focus on `body` as "nowhere". Clicking or selecting text in the run panel also leaves focus on `body`. Scenario: stop dictating into New Task, open a task, select some output; the words land, the New Task box under the panel takes focus, and the next keys go there. By reading.

Siblings checked: focus on the field's own mic ✔; focus in another field ✔ left alone.

Rule: a field takes focus back only when it is in the topmost layer (the same check as M1).

## NIT

- **R5-N1.** `DictationSection.tsx:118-143, 173-188, 205-217`: after a failed PUT, three small errors. An older words save that fails leaves "Couldn't save the setting. Try again." after a newer one succeeded. Undoing the words clears another setting's error. Closing Settings while a words save is in flight that then fails loses the words, although the comment at `:207` says closing still sends them. An error should belong to the newest save of its setting.
- **R5-N2.** `DiffDialog.tsx:547-549`: the comment says the user clearing the last line ends in `clearSelection()`. It doesn't; only the box goes, and the typed draft stays.
- **R5-N3.** `helper.ts:584`: `oldestRan` picks the oldest unanswered request, so a request queued behind an already answered, cancelled one can get `helper-crashed` instead of its retry. The audio is kept.
- **R5-N4.** `service.ts:281-286`: `assertOpen()` runs before an `await`, so a request during `close()` can start a helper after it. Harmless on quit.
- **R5-N5.** `service.ts:263`: a reload left behind by a cancel is not counted as in flight, so a model switch during it is applied only at the next load or idle unload.
- **R5-N6.** `models.ts:784-793`: `remove` holds no claim while it deletes; a Download in the same millisecond can end in `network` (1 of 120 forced races).
- **R5-N7.** `native/dictation/main.cpp` `main()`: whisper.cpp v1.9.6 loads a library named by `ANEFORGE_DYLIB` when `ANEFORGE_ENCODER` is set. Unset both at the start of `main()`.
- **R5-N8.** `native/dictation/main.cpp` `do_load`: a load that fails partway inside whisper.cpp leaks the model's buffers (up to 574 MB per try) until the helper exits. Reached only by a disk read error. If it is fixed by exiting, `helper.ts` must also retire the session on that `internal`.

## KEEP

- The commit probe and the registered copy of the promise in `trackSubmit`.
- The diff sink's lifetime tied to `composerVisible`: its cleanup runs before the probe resolves.
- `present` read in `PipelineEditor` and passed down to `StepPanel`.

## QUESTIONS for the owner

1. R4-S3: keep the space before existing text? The review recommends yes, with S1 fixed. One cost: replacing part of a word now splits it (`server` in `servers` gives `client s`; a Korean noun before its particle gets a space).
2. R-S19: should Thai, Lao, Khmer and Myanmar pieces join with no space?
3. G1 should also try soft word starts after a pause ("set", "file", "show"). Robotic `say` voices lost some with the 30 ms pad; natural voices showed no clear difference.
4. G0 should also check lifting Cmd before D after a 3 s hold.
