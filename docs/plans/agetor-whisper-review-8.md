# Review round 8: voice dictation (`feature/agetor-whisper`)

Reviewed `cd29da0a` plus the uncommitted fix rounds (snapshot `29e1462d`), against `main` at `1714df1b` (main has not moved). Read by hand: every round-7 change (`git diff 5eb15997 29e1462d`), and in full at this snapshot `controller.ts`, `insert.ts`, `composition.ts`, `escape-layer.ts`, the shortcut listener, the server, route-policy and draft-append changes, and most of the `RunPanel.tsx` changes. Not read again, because nothing in them changed beyond the round-7 edits: the helper client, the service, `capture.ts`, `store.ts`, the native helper, the build and release scripts, and the other forms. Round 7 found no product defect in the core, the native helper or the forms. No parallel passes ran this round.

**Verdict: Approve.** The plan is fully built, no follow-up is missing, and all 16 round-7 findings are fixed. No product defect was found. One test gap goes to Test Writer.

| Severity | Count |
| --- | --- |
| BLOCKER | 0 |
| MUST-FIX | 0 |
| SHOULD-FIX | 1 (test only) |
| NIT | 1 (test only) |

## What was run

| Check | Result |
| --- | --- |
| `typecheck`, `lint:async` | pass |
| Dictation, route-policy, spawn-allowlist and import-guard unit tests, and all of `src/mainview` | 4361 pass, 33 skip, 0 fail |
| e2e `dictation` and `at-file-autocomplete`, Chromium and WebKit, 2 workers | 137 pass |
| `formatTranscript` before and after round 7, over a grid of texts, carets and selections | differs only in the cases R7-S1 and R7-S2 name |
| Every Escape handler in `src/mainview`, against the dictation markers | none missing |

Not run: the whole unit suite, the rest of the e2e suite, `test:scripts`, the real-model tests, a signed build, a real microphone or input method, Hugging Face.

## Scorecard

- **Plan:** every task and every row of the section 9 ledger is done. Owner gates G0, G1 and G2 are open.
- **Round 7 fixed:** M1, S1 to S8, N1 to N7.

## SHOULD-FIX

**R8-S1. The test of the 60-second hard stop passes without the hard stop.**
`src/mainview/lib/dictation/controller.test.ts`, "a composition that goes on for ever still lets the words land (a hard stop)…"

The loop sends updates for 75 s, then the test advances 10 s with no update and only then looks for the words. The 5 s idle limit lands them in that gap. With the `hard` timer line removed from `composition.ts`, all four R7-S3 tests still pass. The product is right.

Siblings checked: the 12 s typing test ✔; the two selection tests ✔ (they do not claim the hard stop).

Rule: assert that the words are absent just before 60 s and present just after it, while updates keep arriving every 3 s.

## NIT

- **R8-N1.** `DiffDialog.tsx:885`, `SlashAutocomplete.tsx:221`, `AtFileAutocomplete.tsx:382`: the input-method Enter guard is checked there only by the source scan in `ime-key.test.ts`, which looks for the call nearby, not for its effect. One browser case each (an Enter keydown with `keyCode` 229 sends nothing and picks no row) would pin it. Only the run panel's send box has one today.

## QUESTIONS for the owner

1. R4-S3: keep the space before existing text? The reviews recommend yes.
2. R-S19: should Thai, Lao, Khmer and Myanmar pieces join with no space?
3. Gates G0, G1 and G2.
