# Finding map, round 3: fixes for the partial third review

The third review (handed over as "Review round 3 is PARTIAL") read the production changes of fix round 2 and found two should-fix defects and one nit. Written before any edit. Each regression test was written first and run against the code the review read; the red output is below. A test for something the fix adds was proved by breaking the line it is named after.

## Findings

| ID and title | Fix (the rule) | Regression test (red first) | Files |
| --- | --- | --- | --- |
| **R3-S1** a download can loop forever (a 200 of the exact length rewrites from byte 0 and the retry count resets on `wrote`) | Only bytes past the furthest offset this job has reached reset the retry count: `job.wrote` (bytes written) becomes `job.reach` (furthest offset, set from the partial's size when it is opened, raised on every write) | `models.test.ts` "R3-S1: a server that ignores Range, declares the exact length and always drops at the same byte ends `network`", the same with a 400 kB partial, and "(still works)": a server whose 200s go further each time completes | `src/bun/dictation/models.ts` |
| R3-S1 sibling: every other writer of the count | 206 windows: the offset only grows, so `reach` grows with it (the existing 35-window test and the "drop mid-window" test stay green). A 200 with no length over a partial: bounded at 4 retries as before (the "chunked error page" test). A 416 and a 5xx: write nothing, unchanged. No other reader of `job.wrote` existed (grep) | existing R2-S6 and R2-S7 tests | same |
| **R3-S2** the Escape marker can outlive Escape when the composer is hidden, not switched | The controller writes `recording.outOfView` (a transcription that is detached and whose field or task is not back in view) after every place it can change: the 250 ms tick and the start of a retry. The mic selects it and drops `data-popover-open` and "Escape cancels" while it is true. `isDictationCancellable` and the store field read the same `outOfView(s)` | `controller.test.ts` "R3-S2": a sink removed, a field hidden with `display: none`, back again, and a finished session resets it; `DictationMic.test.tsx` "R3-S2": the store says out of view, no marker | `store.ts`, `controller.ts`, `DictationMic.tsx` |
| R3-S2 siblings: every writer of `detached` | `watchTarget` (tick: synced after it) and the retry start (synced after its store write). No other writer (grep `detached =`) | covered by the two controller rows | |
| R3-S2 siblings: every reader of the marker's condition | `shortcut.ts` Escape (reads `isDictationCancellable` live, unchanged), `RunPanel.tsx:224` (`ESCAPE_HIGHER_LAYERS`, reads the DOM marker), the three field primitives (do not carry the marker), `DictationMic` title text (same `escapeCancels`). The remaining gap is at most one 250 ms tick between the field going away and the marker leaving | | |
| **R3-N1** `sayMuted(sticky)` returns early while the 6 s info notice is showing | A sticky call replaces an info notice with the lasting error (the store swaps a notice with the same text and action) | `controller.test.ts` "R3-N1": muted 5 s after the mic opened, the watchdog's error replaces the info notice | `controller.ts` |

## Readers of changed state

- `recording.outOfView` is new: written only by `syncOutOfView` and reset to false with the rest of the recording state; read only by `DictationMic`'s slice. `isDictationCancellable` computes the same rule live.
- `job.reach` replaces `job.wrote`; read only by `download()`.
- `sayMuted`'s notice text and action are unchanged; only its tone can go from info to error. `onNoticeDismissed` reads the retry slot only.

## Tests deleted or rewritten

None.

## Red evidence

- R3-S1: `expect(calls).toBe(tries)` Expected 5, Received 34 on the code the review read.
- R3-S2: the new store field did not exist, so the first run failed on `undefined`. Proved by breaking `syncOutOfView(s)` in the tick: `Expected: true, Received: false` in both controller rows.
- R3-N1: with the old early return, `Expected "error", Received "info"`.

## One more test rewritten

`DictationMic.test.tsx` "the marker and the 'Escape cancels' text exist only while Escape does cancel" (R2-M3) asserted that the marker is back at once when the user returns to the task. It is back on the controller's next tick now (the safe direction R2-M3 already documented, now stored as `recording.outOfView`), so the test advances the clock 300 ms before it renders. The rule it pins (marker only while Escape cancels, both ways) is unchanged. `store.test.ts` "resetRecordingState goes back to idle" gained `outOfView: false` in its expected idle state.

## Final status

Run after the last edit of the round.

| Finding | Status | Note |
| --- | --- | --- |
| R3-S1 a download can loop forever | fixed | red: `calls` 34, expected 5. Three tests in `models.test.ts` (fresh, with a partial, and the still-works case that goes further each time). Not tried against Hugging Face itself |
| R3-S2 the Escape marker can outlive Escape when the composer is hidden | fixed | red proved by breaking `syncOutOfView` in the tick (`Expected true, Received false`). Unit level only: the archived composer unmounts rather than hides (`RunPanel.tsx:5362`), so the real `display:none` path was not reproduced in a browser; the marker now leaves within one 250 ms tick |
| R3-N1 `sayMuted(sticky)` returns early | fixed | red: `Expected "error", Received "info"` |

Verified on the final tree: `bun run typecheck`, `bun run lint:async`, `bun run test:scripts` and `bun run test:remote-protocol` clean; `bun scripts/test-ci.ts --workers 3` 17617 pass, 12 fail, 52 skip, none in a dictation or mainview file; `e2e/dictation.spec.ts` 70 pass in Chromium. The 12 are outside this feature: `headless-handoff-launch-settle` and `subagent-watcher-tick` (3) also fail on the committed HEAD in a clean worktree; the rest (`opencode-tmux`, `headless-idle` ×3, `claude-tmux-queue`, `push.it` ×2, `server-db-routes`, `claude-probe` in the earlier run) pass when run alone and failed inside a loaded batch.
