# Review round 4: voice dictation (`feature/agetor-whisper`)

Reviewed the whole feature: `cd29da0a` plus the uncommitted fix rounds (snapshot `1a8f0a00`), against `main` at `1714df1b`. About 8,900 changed logic lines, six read-only passes (controller and mic; capture, setup and settings; core and routes; native helper and release; fields and drafts; plan, docs and tests) plus browser probes. Findings M1, S1 and S2 were reproduced by hand; S4 was confirmed in the code.

**Verdict: Request changes.** The plan is fully built and every earlier fix holds. One dialog still loses dictated words in ordinary use.

| Severity | Count |
| --- | --- |
| BLOCKER | 0 |
| MUST-FIX | 1 |
| SHOULD-FIX | 7 |
| NIT | 8 |

## What was run

| Check | Result |
| --- | --- |
| `typecheck`, `lint:async` | pass |
| Dictation, route-policy and spawn-allowlist unit tests | 1156 pass, 21 skip, 1 fail. The failure (`service.test.ts` R2-S9, "timed out waiting for the retry's reload to start") came at load 54 and passed 3 of 3 alone |
| **R2-M1 in real browsers** (saved prompt that closes, the same with a failed save, GitHub comment that clears) | pass in Chromium and WebKit. With the commit probe switched off, the closing and clearing cases fail in both engines, so the probe test does catch the bug |
| `e2e/dictation.spec.ts` on WebKit, alone | 34 pass, 1 fail (`failNext`, a test of the fake server itself; 15 of 15 when repeated) |
| `dictation.spec.ts` plus ten neighbouring specs, 3 workers, load 100 to 190 | 136 pass, 5 fail, 21 not run. All dictation specs passed in Chromium. The four Chromium failures were in other specs and did not come back in a one-worker rerun (36 pass, 1 fail, 15 not run; that failure is the drag-drop test in `issue-task.spec.ts`, which can't work from a checkout under `/private/tmp`). The fifth is N8 |
| Native tests with a real Light model | 9 of 9, plus a real dev-then-release helper build: the release build is rebuilt and the test seam is gone |

Not run: the whole unit and e2e suites, a signed build, a GitHub runner, a real microphone, Hugging Face itself.

## Scorecard

- **Plan:** S1 to S8, T1 to T14, TT1 to TT6, the 7.1 invariants, the 7.5 fields and the section 9 ledger are all done. Owner gates G0, G1 and G2 are open.
- **Round 3** (R3-S1, R3-S2, R3-N1): fixed.
- **Round 2:** R2-M1 is fixed for every form except two exits it did not cover (M1 and S1 below). The rest hold.

## MUST-FIX

**R4-M1. In the diff dialog, words that arrive after Send or Save go into a message box that isn't on screen.**
`src/mainview/components/kanban/DiffDialog.tsx:124-138` (sink), `:554` (`composerVisible`), `:670-681` (`clearSelection`, `doSend`, `doSave`)

Send and Save end in `clearSelection()`, which removes the box, but the sink stays registered while the dialog is open. `deliver()` finds the field gone, uses the sink and appends to the hidden `draft`. The comment above `doSend` promises Copy here.

Scenario: select lines, dictate, stop, and press "Save for later" or "Send to agent" during "Transcribing…". The words never appear and there is no notice. Close the dialog and they are lost. Select another line instead and they prefill a message about different code. Reproduced with Save in the real dialog, in Chromium and WebKit. No special timing is needed.

| How the box goes away | Today | Should be |
| --- | --- | --- |
| Send or Save finishes before the transcript arrives | ✘ hidden draft | as any form that closed: the "closed" notice |
| The transcript is held until Send or Save finishes | ✘ hidden draft | Copy |
| A withheld send that the server saved to the backlog (also calls `clearSelection`) | ✘ hidden draft | as the two rows above |
| The user deselects the last line | hidden draft, shown again with the next selection, lost on close with no notice | the fixer's choice, but never lost silently |
| Dialog closed or repository tab changed | ✔ sink gone | |
| The send fails, the box stays | ✔ joins the text | |

Siblings checked: backlog editor, ask and permission cards, saved prompts, agent form, human step, issue and conflict dialogs, GitHub forms ✔ (no sink outlives the form); New Task collapsed, run panel with a hidden composer ✔ (the text is kept and shown again); PlanDialog ✔ (closing asks first).

Rule: a field sink takes words only while its text is on screen or will be shown again as the same message. Test: the real dialog, both orders. `submit-scope.test.tsx:443-464` asserts today's wrong result and has to change.

## SHOULD-FIX

**R4-S1. Words that arrive around a successful pipeline Save go into the editor while it animates out.**
`src/mainview/components/pipelines/PipelineEditor.tsx:660-661, 707`, the description field (`~762`), `StepPanel.tsx:137`, `src/mainview/App.tsx:3142-3171`

The exit-fade case of R2-M1 was fixed in AdvanceForm only. After `onSaved` the editor stays mounted for its 0.18 s exit with its fields still taking dictation, so held words are placed there and lost, with no notice. Reproduced on the description field in both engines. The window is small: the save request plus 0.18 s.

Siblings checked: AdvanceForm ✔; HumanStepPanel and the shared dialogs ✔ (no exit animation); StepPanel ✘ same page.

Rule: a dictated field in a page that is leaving takes no dictation. `useIsPresent()` has to be read in the editor and passed to StepPanel: inside StepPanel it reads the inner `AnimatePresence`.

**R4-S2. Dictated words are glued after a German, Czech or Danish closing quote.**
`src/shared/dictation.ts:419` (`OPENING_MARKS`), `:453`

`“ ‘ « ‹` always count as opening marks, but those languages close a quote with them. `Er sagte „Hallo.“` + `Danach ging er.` gives `„Hallo.“Danach ging er.`. Introduced by R-S19. Reproduced.

Siblings checked: `„ ‚ ( [ {` ✔ only open; English `“hi”` ✔; French `« ` ✔.

Rule: these four glue only where they open: at the start, after whitespace or another opening mark, or after a script written without spaces or CJK punctuation (`他说“` + `你好` stays glued). `dictation.test.ts` pins `x“` + `world` as glued; that row changes.

**R4-S3. Words dictated in front of existing text are glued to the next word.**
`src/mainview/lib/dictation/insert.ts:88`, `src/shared/dictation.ts:489`

Spacing looks only at the text before the caret. In "fix the login bug", with the caret before "login", saying "broken" gives `fix the Broken.login bug`. Plan 3.11 and `insert.test.ts:119` specify this, and no round questioned it, so this changes the contract. The owner can veto it.

Siblings checked: caret before whitespace ✔; title and search fields ✘ same path; a selection that ends against a word ✘; sinks and the server append ✔ (they only add at the end).

Rule: if the character after the insertion point would need a space after the transcript, add one, by the same script and punctuation rules, counted against `maxLength`.

**R4-S4. `bun test` fails after `bun run build`.**
`src/bun/dictation/helper.test.ts:1167-1184` (R-S11)

The test runs whenever `vendor/dictation` holds a helper, and needs `AGETOR_DICTATION_FAIL_INFERENCE`, which a release helper doesn't have. Since R2-M2, `bun run build` really does rebuild the helper for release.

Siblings checked: the injected cases in `helper.test.ts` and `native-helper.test.ts` ✘ same cause, but they need a model; the manual release check in `dictation.md` ✘ doesn't say to use a dev helper.

Rule: skip with a printed reason when the binary lacks the seam's name, and say in `dictation.md` to run `bun run vendor:dictation` without the release flag first.

**R4-S5. No test notices if the GitHub dialog loses its submit tracking.**
`src/mainview/dictation-fields.test.ts` (`TRACKED_SUBMITS`, the optional `root`)

With all nine `ref={dialogScope.ref}` / `ref={scope.ref}` removed from `GitHubDialog.tsx`, the webview tests gave the same result. Without the refs, all 18 handlers lose R-M2's protection. Siblings checked: the rows that already set `root` ✔. Rule: each row says where its keys come from, with a count of the refs.

**R4-S6. "every file with a mic that submits after an await is covered" can't fail on a new form.**
`src/mainview/dictation-fields.test.ts:1072`

It compares the table's own file list with a copy of it. An untracked async clear added to `StepPanel.tsx` stayed green. Siblings checked: the call-site count test below it ✘ counts only submits already tracked. Rule: build the list from the files that use `dictate=`, with named exemptions, or rename the test.

**R4-S7. `prompt-composer.md` describes the Escape bug as the rule.**
`docs/architecture/prompt-composer.md:50, 52, 53`

- Line 52 says the mic carries the marker whenever its session is "starting, recording or transcribing". It does so only while Escape cancels (R2-M3, R3-S2). Following the doc brings the bug back.
- Line 50 says `pr-10` is there "only while it shows". It stays while the field is disabled (`textarea.tsx`, `dictatable && "pr-10"`).
- Line 53 says there is no mic while the composer is disabled. The field's own session keeps it.

Siblings checked: `dictation.md` ✔ states the marker rule correctly.

## NIT

- **R4-N1.** `src/shared/dictation.ts:472` (`startsWord`): `今天@` + `你好` gives `今天@ 你好`. A single `@` or `#` right after a no-space script or CJK punctuation also starts a word.
- **R4-N2.** `DictationSection.tsx:118-143, 205-209`, by reading: after a failed words save, undoing to the stored words leaves "Couldn't save the setting. Try again." on screen, and a second unchanged blur during that save stops closing Settings from resending the words. A failed save marks the box dirty; reaching the stored state clears the error.
- **R4-N3.** `run-panel.md:107` and the comment at `controller.ts:91` say `adopt` adds the text "unless it already contains it". It is skipped only when the text is the last paragraph or the whole draft (`RunPanel.tsx:794`).
- **R4-N4.** `dictation.md`: line 39 lists `@ #` as always opening; line 260 (and the `DictationSection.tsx` header) says removing the model in use makes the next press open setup, which is true only if no other model is ready; line 281 says the `AGETOR_DICTATION_TEST_*` inputs are read only by `build-dictation.test.ts`, but `helper.test.ts` and `native-helper.test.ts` read the model and helper ones too.
- **R4-N5.** `controller.test.ts:2573` (Escape in the grace window): the fake drain never settles, so removing `finishStop`'s `current !== s` check stays green. Settle it empty on `cancel()` and assert there is no notice.
- **R4-N6.** `service.ts`: nothing tests that the `withInflight` around `verify` stops a model switch from killing a download that is verifying. Removing it stays green. The code is correct.
- **R4-N7.** `dictation-fields.test.ts:1205`: the six "forms" run one shared model, not the components they name.
- **R4-N8.** `dictation.spec.ts:1016` (S7): under heavy load in WebKit, Playwright's `fill` right after page load can drop the text (1 of 80 at load 228; the box was already empty before the mic was pressed). Assert the value after `fill`.

## KEEP

- The commit probe (`commit-probe.ts`) and `trackSubmit`'s registered copy of the promise.
- `job.reach` as the only thing that resets the download's retry count.
- `-7` always ending the helper, before the abort check.

## QUESTIONS for the owner

1. R4-S3: should dictation add a space before existing text? The review recommends yes.
2. R-S19: two dictated Thai, Lao, Khmer or Myanmar pieces join with no space. Is that wanted?
3. G0 should also check: a Bluetooth headset that sends more than 1.5 s of zeros while connecting; a quiet room or Voice Isolation sending exact zeros; a fresh track that briefly reports `muted` (a false notice on every start); the Meta `keyup` after a Cmd+D hold.
