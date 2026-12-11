# Review 5 fix map (voice dictation, `feature/agetor-whisper`)

Written before the first edit, per the test-loop rules for fixing a review finding. Source: `docs/plans/agetor-whisper-review-5.md`
(snapshot `4927d9bd`). Owners: **W** = webview (`src/mainview`, `src/shared/dictation.ts`), **B** = Bun core (`src/bun/dictation`,
`src/bun/server.ts`), **N** = native helper (`native/dictation`). Each owner appends its sibling tables (section 2) BEFORE its first
edit and its Result rows at the end. Statuses are filled in at the end of this file ("Result").

## 1. Finding map

| ID and title | Rule being restored | Fix | Regression test (red first) | Owner |
| --- | --- | --- | --- | --- |
| **R5-M1** Escape meant for a layer above the dictated field throws the recording away | Escape belongs to the topmost layer. Dictation takes it only when its field is in that layer and no other popover is open; if the layer can't be determined, Escape goes through. The pill's `data-popover-open` marker follows the same answer | A pure `dictationOwnsEscape(field, doc)` (new `lib/dictation/escape-layer.ts`): no when a modal dialog is open and does not contain the field (the last `[role="dialog"][aria-modal="true"]` in the document is the topmost), when the run panel is open and does not contain the field, when any `[data-popover-open]` other than dictation's own pill exists, when focus is in a terminal (`.xterm`), or on any lookup error. `shortcut.ts` Escape branch asks it. When it says no, the pill's marker is stripped for the rest of that event (restored on the next macrotask) so the run panel's bubble listener does not see a stale pill marker; the render-time marker keeps using `isDictationCancellable` | `shortcut.test.ts` unit rows (one per row of the review table), and a browser case per ✘ row in `e2e/dictation.spec.ts` (Settings over a recording, run panel over New Task, picker, `/` popover, terminal focus), plus the unchanged rows (nothing above; dialog containing the field) | W |
| **R5-M2** Lifting Cmd before D after a Cmd+D hold types a `d` | From a chord press the listener acted on until D is released, no repeat of D reaches the field, whatever the modifiers | `shortcut.ts`: a `dHeld` state set when the chord press was acted on; while set, every keydown of D with `repeat` is `preventDefault`ed regardless of modifiers; cleared on D keyup, any non-repeat keydown, and window blur | `shortcut.test.ts`: the four "key repeats of the chord" tests plus new rows with `metaKey: false` on the repeat; a browser case with a selection (`keep SELECTED` stays) | W |
| **R5-M3** Expected words with symbols (`C#`, `snake_case`, `feature/x`) can't be written | A word the user told Agetor to expect must be possible to write, and silence or noise must not start producing captions | `main.cpp`: stop using `suppress_nst = true` wholesale. Either lift the ban only for symbols that appear in the accepted prompt words, or turn it off and suppress only the caption marks (`[Music]` and the like). Keep the plan's silence and noise checks green | A real-model test for `C#`, `snake_case`, `feature/agetor-whisper`, and the silence and noise checks, in `helper.test.ts` (real-model tests skip loudly with no model, so the owner also adds a stub-level test of the decode-parameter selection if it can be isolated) | N |
| **R5-S1** The space after the transcript is decided by the next character alone | The text before the insertion point decides what the next mark is. After whitespace or at the field start a backtick, straight quote, `/`, emoji, or one of `“ ‘ « ‹` starts a word (space); right after a word it closes one (no space); `„…“` and `»…«` closers get none; sentence punctuation and closing marks never get one | `shared/dictation.ts` `needsTrailingSpace(before, after)` takes the text before the caret too | `dictation.test.ts` rows from the review table (German and Danish quotes, backtick, `/src/a.ts`, `"quoted"`, emoji); the `/path` row that pins glued changes to spaced after whitespace | W |
| **R5-S2** Three connections held during a model load | Background dictation work holds no connection while it waits for a load | `server.ts` + `service.ts`: `POST /dictation/warm` answers at once and loads in the background; `detect` aborts on stop and cancel (the client aborts its fetch, and the service drops a detect whose request is gone before it reaches the helper); `controller.ts` `earlyDetect` and `begin` abort on stop and cancel | `dictation-endpoint.test.ts` (warm answers before a held load ends; a detect whose request aborted never reaches the helper); `controller.test.ts` (stop and cancel abort the detect and warm fetches) | B + W |
| **R5-S3** A helper that can't start right now drops the recording as "not included in this build" | `helper-missing` means only that the binary or the detector file isn't there | `helper.ts`: when `resolve()` found the files, a failed spawn is `helper-crashed` and a `helper-missing` answer from a running helper maps to `helper-crashed`; `main.cpp` keeps its answer but the mapping is in `helper.ts` (the R2-N5 test stays) | `helper.test.ts`: a spawn that fails with files present gives `helper-crashed`; files absent still give `helper-missing`; the controller keeps the audio for `helper-crashed` (existing test) | B (N reads) |
| **R5-S4** An undeclared-length 200 on a fresh download is kept as the start of the model | Bytes from an answer that never identified itself as this file are not resumable | `models.ts`: restart from 0 when an undeclared-length 200 ends short; `refuse()` tests `job.reach`, not `job.received` | `models.test.ts`: 24 bytes of HTML then a correct server ends in a good model, not `model-mismatch`; a complete undeclared 200 is still accepted (`:1117`); `refuse()` with a 200 that reset `received` while 400 MB are on disk | B |
| **R5-S5** A cancelled transcription is still decoded when the helper dies before answering the cancel | Once `cancel(id)` returns, that id never starts again | `helper.ts`: mark the pending request on `cancel`; when the process goes, settle it as `cancelled` and never retry it | `helper.test.ts`: freeze the stub, cancel, kill, assert no second spawn writes that id and the promise settles `cancelled` | B |
| **R5-S6** A late transcript can pull the keyboard into a field under the run panel | A field takes focus back only when it is in the topmost layer | `insert.ts` `mayTakeFocus` uses the same layer check as M1 (focus on `body` is "nowhere" only when the field is in the topmost layer) | `insert.test.ts`: body focus with a run panel over the field does not focus it; with nothing over it still does | W |

Nits (fixed where cheap): N1 DictationSection errors belong to the newest save (W); N2 DiffDialog comment (W); N3 `oldestRan` (B);
N4 `assertOpen` after `await` (B); N5 reload left behind by a cancel counted in flight (B); N6 `remove` holds a claim (B);
N7 unset `ANEFORGE_DYLIB` and `ANEFORGE_ENCODER` at the start of `main()` (N); N8 leaked buffers on a failed load (N, with `helper.ts`
retiring the session on that `internal` if the fix is to exit).

## 2. Siblings found by searching for the same pattern

Each owner appends here before its first edit: every writer of the same value and every exit of the same action, one row per site.

### 2.N Owner N (native helper, `native/dictation/main.cpp`), written before the first edit

Whisper.cpp facts read first (pinned v1.9.6, `.cache/dictation-build/whisper.cpp/src/whisper.cpp`): `suppress_nst` is applied in the logit filter AFTER `logits_filter_callback` (`:6428` callback, `:6445` the flag), so a callback cannot re-allow a token the flag suppresses; the flag suppresses `non_speech_tokens` (`:6297`, 56 strings) and each with a leading space, plus ` -` and ` '`. A failed `whisper_model_load` (`:3852-3857`) does `delete ctx` without `whisper_free`, so the model's ggml contexts and buffers are never freed (N8). Chosen fix for R5-M3: `suppress_nst = false`, and a `logits_filter_callback` that sets -INF on exactly the flag's token set MINUS the tokens the accepted prompt words need (a copy of the list, pinned to the vendored source by a test). With no accepted words the suppressed set is identical to the flag's, so silence and noise behave as before.

**R5-M3, every decode-parameter site** (`whisper_full_default_params`):

| Site | What it does | Verdict |
| --- | --- | --- |
| `main.cpp` `do_transcribe` (~:911-926) `fp.suppress_nst = true` | the only real decode | FIX: flag off, callback with the prompt-aware set |
| `main.cpp` `detect_language` (~:816) | `fp.encoder_begin_callback = refuse_encoder`: nothing is decoded, `suppress_nst` stays default false | OK, no decode, no symbols |
| `main.cpp` `do_detect` | calls `detect_language` only | OK |
| `whisper_lang_auto_detect` | encoder + one language-token step, no text | OK |

**R5-M3, every place a prompt-word list is built or read** (D10 accepted words):

| Site | Verdict |
| --- | --- |
| `main.cpp` request parse (`words` array, `kMaxWords` 1000, trimmed, empty dropped, ~:1142-1148) | OK: the full list; not the accepted list |
| `main.cpp` `build_prompt` (~:854) keeps words in order until 200 tokens / 1100 bytes | FIX: also reports which words were ACCEPTED; the exemption uses only those (a word that did not reach the prompt cannot lift a ban) |
| `src/bun/dictation/service.ts` / `src/shared/dictation.ts` word merge (Settings list, Agetor's own branch slug) | not native; the helper receives the final list. Reads only |
| `docs/architecture/dictation.md` D10 / helper section | UPDATE |

**R5-N7, every place the helper (or its libraries) reads the environment** (searched the source and `strings` of the built binary):

| Variable | Site | Verdict |
| --- | --- | --- |
| `ANEFORGE_ENCODER` | whisper.cpp `:3559` (`whisper_init_state`): names a bundle dir and switches the ANE encoder on | FIX: `unsetenv` at the start of `main()` |
| `ANEFORGE_DYLIB` | `aneforge/whisper-aneforge.cpp:54`: `dlopen()`s the library it names | FIX: `unsetenv` at the start of `main()` |
| `GGML_BACKTRACE_LLDB` | `ggml.c:168` in `ggml_print_backtrace` (an abort): forks and `execlp`s `gdb`/`lldb` from PATH | SAME CLASS (the helper runs a program because of its environment): FIX, unset too |
| `GGML_METAL_CAPTURE_COMPUTE` | `ggml-metal-context.m:170`: writes a GPU trace of the audio compute to `/tmp/perf-metal-<pid>.gputrace` | SAME CLASS (the helper "never writes a file"): FIX, unset too |
| `GGML_BACKEND_PATH` | `ggml-backend-reg.cpp:595` inside `ggml_backend_load_all`, which the helper never calls; string absent from the binary | OK (checked with `strings`) |
| `OVERRIDE_VITISAI_MODEL_PATH` | VitisAI not compiled | OK |
| other `GGML_METAL_*`, `GGML_SCHED_DEBUG*`, `GGML_CPU_DISABLE_FUSION`, `GGML_NO_BACKTRACE`, `GGML_OP_OFFLOAD_MIN_BATCH` | tuning and debug print flags; no load, no exec, no file | OK, left alone |
| `AGETOR_DICTATION_TRACE`, `AGETOR_DICTATION_FAIL_INFERENCE`, `NODE_ENV`, `AGETOR_E2E_HARNESS_SEAMS` | `main.cpp` (:116, :431-433); the seam is compiled out of a release build | OK (the unset list does not include them) |

**R5-N8, every error path in `do_load`** (and who frees what; "leak" = whisper returned null after allocating the model's buffers):

| Path | ctx | Frees today | Verdict |
| --- | --- | --- | --- |
| `open_model` Missing / Error, first hash Mismatch / Cancelled / Error (before `load_hashing`) | none yet | nothing allocated | OK |
| `ls.failed` (a disk read error) and whisper returns null: "not all tensors loaded" `:1998`, `return false` | null | whisper `delete ctx` leaks the buffers | FIX: answer `internal`, then exit (`_exit(1)`), nothing can free them |
| `ls.failed` on the LAST tensor (`load-read-last` seam): whisper returns a context | non-null | `whisper_free(ctx)` | OK, unchanged: the helper lives on (pinned by `native-helper.test.ts:246`) |
| `ls.stopped` (stdin closed / helper exiting) | null or non-null | `whisper_free` if non-null; a null one dies with the process | OK: the process is exiting (`kExitGraceMs`); a cancel of a load makes `helper.ts` retire the process anyway (`:470`, `:515`) |
| whisper rejects the file with a matching hash (`model rejected by whisper.cpp`) | null | leaks | FIX: answer `internal`, then exit |
| second-hash Mismatch with ctx non-null | non-null | `whisper_free(ctx)` | OK |
| the "file changed during the load" re-hash (`again`), ctx null | null | leaks | FIX: answer, then exit |
| `aborted(r)` after `g_ctx = ctx` | owned | `free_model()` | OK |

**R5-S3 native side** (owner B maps it in `helper.ts`): `main.cpp:839` (`do_transcribe`) and `:893` (`do_detect`) answer `helper-missing` for `Prep::Failed`, which is `prepare()` failing to start the speech detector (`vad_context()` null: a start that failed for a moment, e.g. no memory or a busy file; the failure is never remembered, the next request retries, pinned by the R2-N5 test and the `vad-init-once` seam). Verdict: native answer UNCHANGED on purpose; a live helper that answers it is retryable and `helper.ts` must map it to `helper-crashed` when `resolve()` found the files.

### 2.W Owner W (webview, `src/mainview`, `src/shared/dictation.ts`), written before the first edit

Searches run: every Escape handler under `src/mainview` (`grep -rn Escape`), every `data-popover-open` / `aria-modal` / `data-quote-open` / `data-board-drag` carrier, every `cancelDictation(` caller, every `keysHeld` / chord state, every `formatTranscript` / `needsTrailingSpace` caller (webview and `src/bun`, `src/cli`), every `.focus(` in the dictation modules and every caller of `insertTranscript`, every `warmDictation` / `detectDictationLanguage` / `transcribeDictation` call.

**R5-M1, every Escape listener that could drop a recording or be starved by the pill marker**

| Site | Phase and target | Today | Verdict |
| --- | --- | --- | --- |
| `lib/dictation/shortcut.ts` `onKeyDown` Escape branch | window, capture | takes Escape whenever `isDictationCancellable()` | FIX: also asks `dictationOwnsEscape(field, doc)` |
| `controller.ts` `cancelDictation("escape")` | callers: only `shortcut.ts` (grep) | n/a | OK: one call site, behind the new check |
| `DictationMic.tsx` pill marker `data-popover-open` + `data-popover-keys="escape-only"` | render-time, follows `isDictationCancellable` | stays while Escape is yielded to a layer above | FIX: pill gets `data-dictation-pill`; `dictationOwnsEscape` strips the marker for the rest of the event when it yields (restored on a macrotask) |
| `ui/dialog.tsx` `onKey` | document, bubble | yields to a marker inside its own panel, closes otherwise | OK once dictation yields: it then sees no stale pill marker and closes the topmost dialog |
| `kanban/RunPanel.tsx` panel `onKey` (`:650`) | document, bubble | bails on any `ESCAPE_HIGHER_LAYERS`, `[data-search-open]`, drag | OK with the strip; FIX: its `<aside>` gets `data-run-panel` and `data-run-panel-open` (set only while `open`) so dictation can tell the panel is open |
| `RunPanel.tsx` search-bar `onKey` (`:2579`) | document, bubble | same bail list | OK with the strip |
| `App.tsx:1365` page-level Escape ("back to board") | document, bubble | bails on dialog / popover / quote / search markers | OK: a recording in a field of that page keeps the pill marker (field is on top, dictation takes the key first) |
| `pipelines/PipelineEditor.tsx` `keyboardLayerOpen`, `PipelineRunView.tsx:98` | document | read `[data-popover-open]` | OK, same as `App.tsx` |
| `kanban/KanbanFilters.tsx` board search Escape | field `keydown` (React) | blurs, `preventDefault` only | OK: if the board search is the dictated field dictation takes Escape first (field is on top, nothing above), unchanged |
| `kanban/QuoteSelectionButton.tsx` Escape (document) | hides the floating pill; carries `data-quote-open` | starved when dictation swallows Escape | FIX: `data-quote-open` counts as a layer above the field (RunPanel treats it so) |
| `ui/search-select.tsx`, `multi-search-select.tsx`, `picker.tsx`, `info-tip.tsx`, `context-menu.tsx`, `MessageHistoryPicker`, `SlashAutocomplete`, `AtFileAutocomplete`, `ExtensionPicker`, `SkillsPicker`, `HarnessesPanel`, `CreatePrsDialog` | each carries `data-popover-open` while open and closes itself on Escape | starved: dictation's capture-phase `stopPropagation` ran first | FIX: any `[data-popover-open]` that is not the pill is a layer above |
| `ui/tooltip.tsx` | deliberately no marker, no Escape handling | n/a | OK (nothing to yield to) |
| terminal (`TerminalView`, xterm) | focus inside `.xterm`; vim needs Escape | starved | FIX: focus in `.xterm` means the terminal owns Escape |
| board drag (`setBoardDragging`, `[data-board-drag]` on body) | dnd-kit puts the card back on Escape | starved | FIX: counts as a layer above (RunPanel does the same) |
| IME candidate (`isComposing`, keyCode 229) | handled before the Escape branch | OK | OK, unchanged |
| `lib/find-shortcut.ts`, `lib/use-submit-shortcut.ts` | read the marker; `escape-only` is excluded | OK | OK, unchanged |

**R5-M1, every layer kind and what Escape does after the fix** (field = the field of the running session)

| Layer on top of the recording field | Escape after the fix |
| --- | --- |
| Nothing, or only the field's own form | cancels the recording (unchanged) |
| A modal dialog that contains the field (last `[role="dialog"][aria-modal="true"]` holds it) | cancels the recording, dialog stays (unchanged) |
| A modal dialog that does not contain the field (Settings, task dialog, setup panel) | dictation yields, the dialog closes, the recording goes on |
| A nested dialog over the dialog that holds the field | the LAST modal in the document is the topmost; it does not contain the field, so it closes first |
| The run panel open and not containing the field (field in New Task) | dictation yields, the panel closes, the recording goes on; a dialog over the panel is checked first |
| The run panel open and containing the field (the send box) | cancels the recording (unchanged) |
| A picker / search-select / `/` or `@` popover / InfoTip / harness panel / any other `[data-popover-open]` | dictation yields, the popover closes, the recording goes on |
| A context menu (`role="menu"`) | same as a popover |
| The quote pill (`data-quote-open`) | dictation yields, the pill hides |
| A tooltip | no layer (it has no marker and does not handle Escape): cancels the recording |
| Focus in a terminal (`.xterm`) | dictation yields, the terminal gets Escape |
| A board drag in progress | dictation yields, dnd-kit puts the card back |
| An IME candidate | untouched (`isComposing` / 229 before the branch) |
| The layer cannot be determined (no `ownerDocument`, a lookup throws, the field is not connected) | Escape goes through: the recording can still be stopped with its button or Cmd+D |

**R5-M2, every place that keeps chord or D-key state**

| Site | State | Verdict |
| --- | --- | --- |
| `shortcut.ts` `keysHeld` | "a chord press was acted on until its release"; cleared on Meta/D keyup, blur, disposer | OK for the hold; it cannot carry the new rule: it ends on the Meta keyup while D is still repeating |
| `shortcut.ts` repeat guard `e.repeat && isDictationChord(e)` | needs `metaKey` still down | FIX: new `dHeld` state (set where `keysHeld` is set, cleared on D keyup, any non-repeat keydown, blur, disposer); while set, every D keydown with `repeat` is `preventDefault`ed whatever the modifiers |
| `controller.ts` `releaseDictation` / `notifyWindowBlur` | hold timing | OK, unchanged |
| `DictationMic.tsx` `pressedHere` / `pointerPressed` | pointer presses only | OK (not a key) |
| `submit-shortcut.ts`, `find-shortcut.ts` | other chords | OK (not D) |
| `shortcut.test.ts` "key repeats of the chord" (4 tests) | all keep `metaKey: true` on the repeat | FIX: add the Cmd-lifted variants (the old tests stay) |

**R5-S1, every caller of `formatTranscript` / `needsTrailingSpace`**

| Caller | Passes `before` / `after` | Verdict |
| --- | --- | --- |
| `lib/dictation/insert.ts:84` (field at the caret) | `value.slice(0, start)`, `value.slice(end)` | the only caller with a non-empty `after`: gets the new rule, tests updated |
| `RunPanel.tsx:6005, 9822, 9828, 10458`, `PlanDialog.tsx:376`, `DiffDialog.tsx:558`, `NewTaskForm.tsx:257, 260` (sinks append at the end) | `cur` only, `after = ""` | OK: an empty `after` never gets a trailing space (unchanged by the fix) |
| `src/bun`, `src/cli` | none import `formatTranscript` (grep); the server's `/tasks/:id/draft/append` adds nothing | OK |
| `src/shared/dictation.ts` `needsLeadingSpace` / `needsSpaceBetween` | the space BEFORE the words | OK, shared helper unchanged; `src/shared` imports nothing from either side |
| `dictation.test.ts` rows: `/path` in the no-space list, `'s` in the same list | `before = "see "` | FIX: both are a straight mark after whitespace and now start a word; the rows are moved to named tests (`/path` after whitespace spaced, glued after a word; `'s` glued after a word) |

**R5-S6, every place that focuses a dictated field**

| Site | Verdict |
| --- | --- |
| `insert.ts` `mayTakeFocus` then `el.focus()` (the only `.focus(` in `lib/dictation` and `components/dictation`; grep) | FIX: focus nowhere is "nowhere" only when `fieldInTopLayer(field, doc)` |
| `insert.ts` fallback for an unfocused field | OK: never focuses |
| `controller.ts:1094` `insertTranscript` caller, sinks (`registerSink`, task sinks) | OK: sinks set React state, they do not focus |
| `DictationMic.tsx` `onPointerDown` `preventDefault` | OK: keeps focus where it was |

**R5-S2 (client half), every fetch the controller makes while a session runs**

| Call | Site | Aborted today | Verdict |
| --- | --- | --- | --- |
| `warmDictation()` after the mic opens | `controller.ts` `begin` | no | FIX: session `bgAbort` signal |
| `warmDictation()` every `warmEveryMs` | `controller.ts` `tick` | no | FIX: same signal |
| `detectDictationLanguage(body)` | `controller.ts` `earlyDetect` | no | FIX: same signal |
| `transcribeDictation(body, signal)` | `controller.ts` `transcribe` | yes (`fetchAbort`, `abortTranscription`) | OK |
| `cancelDictationTranscribe(id)` | `abortTranscription` | short DELETE | OK |
| `getDictation` / `refreshStatus` / `ensureStatus` | `store.ts` | short GETs | OK |
| `appendTaskDraft` | delivery | not tied to a load | OK |
| exits that must abort `bgAbort` | stop (`stopRecording`), cancel (`cancelSession`), `finish` (every other exit: error, field gone, limit, capture ended) | n/a | `finish` plus `stopRecording` |
| `api.ts` `warmDictation` / `detectDictationLanguage` take no `signal` | not in my file list | FIX (recorded exception): `src/mainview/lib/api.ts` gets an optional `signal` on both; `dictation-harness.ts` and the test fakes already ignore extra args |

**R5-N1, every writer of the section's error and words-failure state (`DictationSection.tsx`)**

| Site | Today | Verdict |
| --- | --- | --- |
| `save()` start `setError(null)` | clears every setting's error | FIX: clears only the saved keys' errors |
| `save()` catch `setError("Couldn't save…")` | any failed save, even when a newer save of that setting exists | FIX: set only for keys this save is the newest of |
| `commitWords` `setWordsFailed(!ok)` | an older save's answer overwrites the newer one's | FIX: only the newest words save writes it |
| `commitWords` undo branch `if (wordsFailed) setError(null)` | clears another setting's error | FIX: clears only the words error |
| `openMicSettings` `setError("Couldn't open System Settings.")` | shares the one slot | FIX: own key, never cleared by a save |
| unmount cleanup `wordsInFlightRef` equals the typed words, returns | words lost if that save then fails (the `:207` comment promises the opposite) | FIX: watch the in-flight save; when it fails, send once |
| `setPending` | already keyed to the newest save per key | OK |

**R5-N2**: `DiffDialog.tsx:547-549` comment: `clearSelection()` is also what Send and Save call; clearing the last line only removes the box (`composerVisible` false) and the typed draft stays (the e2e "R4-M1 … clears the last selected line" asserts it). FIX: the comment.

### 2.B Owner B (Bun core, `src/bun/dictation`, `server.ts`), written before the first edit

Design decisions, read from the code first. `service.warm()` today resolves when the load ends. Twenty service tests (`await c.svc.warm()`) and the `/dictation/warm` route use that. New contract: `warm()` does the fast checks (open, helper available, model on disk: all short stats and a settings read) and THROWS the same codes as before (`helper-missing`, `model-missing`), then starts the load in the background (single-flight per model, counted in flight until it ends) and resolves with `{ loaded }`, the load's own promise. The route ignores `loaded`; tests await it. The HTTP answer stays `200 { ok: true }`: **no response shape change for W**. A background load's rejection is consumed by a `.catch` that frees the single-flight entry (the warm's own side effects, e.g. `discardCorrupt` on `model-mismatch`, already ran inside `warmModel`; the next transcribe repeats the load and reports the real error).

**R5-S2, every route or consumer that waits on a model load**

| Site | Waits on a load? | Verdict |
| --- | --- | --- |
| `server.ts` `POST /dictation/warm` -> `service.warm` | yes, up to the 60 s load cap, answer unused | FIX: answers once the fast checks pass; load in the background |
| `server.ts` `POST /dictation/detect` -> `service.detect` | yes (`warmModel` then `helper.detect`), nobody waits for the answer after a stop or cancel | FIX: `req.signal` goes in; a gone request stops waiting for the load (the load stays counted in flight until it ends) and is dropped before `helper.detect` |
| `server.ts` `POST /dictation/transcribe` -> `service.transcribe` | yes, one connection for the recording the user is waiting on; already cancels on abort | OK, unchanged by instruction (a POST answered after 85 s works) |
| `server.ts` `PUT /dictation/settings` -> `dropStaleModel` -> `helper.unload` | waits for the process to exit (stdin closes, so a load in progress is cancelled, not waited for), bounded by the 5 s exit grace | OK: not a load wait |
| `server.ts` `DELETE /dictation/models/:id` -> `removeModel` | same unload wait + `stopJob` (aborts a download, detaches a verify at once) | OK, bounded |
| `server.ts` `POST /dictation/models/:id/download` -> `models.start` | returns after the preflight; the download and its `verify` run in the background job | OK |
| `models.ts` `deps.verify` (helper `verify`, up to 60 s) | a background job, no connection held | OK |
| `service.ts` `dropStaleModel` | does not wait on a load, but cannot SEE one: `helper.loadedModel` is null while a load is in flight (R5-N5) | FIX with N5 |
| `helper.ts` `reloadModel` (the retry's reload) | a cancelled request stops waiting at once; the reload goes on, not counted in flight | FIX with N5 (the stale-model check sees it) |
| webview `warmDictation` / `detectDictationLanguage` callers | owner W (abort on stop and cancel) | not mine |

**R5-S3, every place a helper or spawn failure becomes `helper-missing`**

| Site | Verdict |
| --- | --- |
| `helper.ts` `start()` `!found` (`resolve()` found no binary or no VAD file) | OK: the one legitimate `helper-missing` |
| `helper.ts` `start()` `catch` around `coreSpawn` (EMFILE, EAGAIN, a file that vanished after `resolve()`) | FIX: `helper-crashed` when `resolve()` still finds both files; `helper-missing` only when it no longer does |
| `helper.ts` `HELPER_ERROR_CODES` / `helperError` (a `helper-missing` ANSWER from a running helper: `main.cpp` `do_detect` and `do_transcribe` `Prep::Failed`, the speech detector would not start) | FIX: mapped to `helper-crashed` in `helperError`; the native answer and its R2-N5 test stay |
| `service.ts` `startDownload` (`!helper.available()`) | OK: `available()` is `resolve() !== null`, i.e. the files are not there |
| `service.ts` `status` (`helper: available() ? "ok" : "missing"`) | OK, same meaning |
| `service.ts` `warm` (new fast check `!helper.available()`) | OK, same meaning (keeps `service.test.ts:233`) |
| `models.ts` `codeOfVerifyError` passes any known code through to the `failed` event | OK: a `helper-missing` there now only means the files are missing; a failed spawn during verify is `helper-crashed` (the setup panel shows its generic "Try again" text) |
| `native/dictation/main.cpp` `:839, :893` | unchanged (owner N); mapping is in `helper.ts` |

**R5-S4, every download path that keeps partial bytes, and every reader of `job.received` / `job.reach`**

| Site | Verdict |
| --- | --- |
| `preflight` (`have` = partial size, resumes) | OK: a partial from an earlier press is an identified-or-unknown prefix, unchanged |
| `openPartial` (`received` = file size, `reach` = received) | OK; also sets the new `disk` counter (bytes in the file) |
| `fetchWindow` 200 with a declared exact length | OK: identified as this file, written from 0, resumable after a drop |
| `fetchWindow` 200 with no declared length, `received > 0` (`:486`) | uses `received` as "bytes on disk to protect", but a declared 200 resets `received` to 0 while up to 400 MB stay on disk: FIX, read `disk` |
| `fetchWindow` 200 with no declared length, nothing on disk | FIX: never identified itself; when it ends short (end of body, drop, stall, cancel) the file is truncated and `received` is 0, so the next window asks from 0. A complete one is still accepted |
| `fetchWindow` 206 / 416 / other status | OK, unchanged |
| `refuse()` (`:455`, `received === 0` = "nothing to protect") | FIX: read `disk` (the lead named `reach`; `reach` never goes down, so after a restart that emptied the file it would call an empty file "protected"; `disk` is the same idea and drops with the truncate. Reported) |
| `runDownload` catch `model-mismatch` (`rm` partial, `received = 0`) | OK: already a full reset; also zeroes `disk` |
| `download` retry accounting (`reach > reachBefore`) | OK and must NOT be reset by the restart: the restart rewrites the same prefix, so a proxy that always answers its page ends `network` after 5 tries |
| `status()` reads `job.received` | OK: shows 0 after a restart |
| `cancel` / `shutdown` / `remove` while an unidentified 200 streams | `cancel`/`shutdown`: the `finally` truncates, so the next press starts from 0; a hard kill mid-stream still leaves the prefix (cannot be helped) |

**R5-S5, every exit of a cancel (helper.ts)**

| Exit | Verdict |
| --- | --- |
| before the transcribe is registered (no `byCaller` entry) | OK: tombstone, 30 s |
| in the write queue (`!started`) | OK: settled `cancelled` at once |
| during the retry's reload (`reloading`) | OK: `ended` rejects `cancelled` |
| between a `NeverRan` settle and the retry's `run()` | OK: the `byCaller` entry is gone, so `cancel` leaves a tombstone, `run()` consumes it |
| while running, helper answers `cancelled` | OK |
| while running, process dies before answering the cancel (`retire`, `helper-crashed`) | FIX: `Pending.cancelled` mark; `retire` settles a marked pending as `cancelled`, never `NeverRanError` |
| while running, head timer fires (`armHead`) | FIX: a marked head settles `cancelled` (the user already left), not `timeout`; the retire that follows does the rest |
| `internal` answer retire (`onLine`) | covered by the same `retire` loop |
| write error retire (`writeFrame`) | covered by the same `retire` loop |
| `unload` / `close` retire (`cancelled`) | OK already |
| the retry's own second send (new process) | OK: a new `Pending`, `cancel` marks it the same way |

**Nits.** N3 (`oldestRan`): not changed. The helper works one request at a time, so after an answered, cancelled request the oldest unanswered one is the one the helper started next; the client cannot tell "started and killed the process" from "not started yet", and a request that may have killed the process must not be re-run (the guard against a poison recording). The cost named in the review is a Try again, with the audio kept. (After S5 a marked request is no longer retried whichever position it had.) N4: re-check `assertOpen()` after the `await` in `warmModel`. N5: `dropStaleModel` looks at the model the helper holds OR is loading (new `helper.heldModel`). N6: `remove` holds a claim (`removals`) that `start` waits out.

**Readers of the changed state and codes.** `helper-missing` -> `helper-crashed`: `service.ts` `FAILURE_STATUS`/`FAILURE_TEXT` (both codes have rows: 503 vs 502), `server.ts` `dictationGuard`, `models.ts` `codeOfVerifyError` -> `failed` event, `src/shared/dictation.ts` `DictationErrorCode` (no change), webview `controller.ts` `transcriptionFailed` (`helper-crashed` falls to `keepForRetry`: audio kept, Try again: confirmed by `controller.test.ts` codeTable row), `DictationSetup.tsx` `dictationErrorText` (default text), settings status (`status.helper` from `available()`, unchanged). `warm` response: `api.ts` `warmDictation` ignores the body (`.then(() => undefined, () => undefined)`); `dictation-harness.ts` stub; no reader of `{ok:true}` besides tests. `Pending.cancelled`: `cancel`, `retire`, `armHead` only.

## 3. Readers of changed state

- `needsTrailingSpace` readers: `formatTranscript` (every caller: `insert.ts`, the sinks' append, `/dictation` server append).
- Pill marker readers (`data-popover-open`): `dialog.tsx` (inside its own panel only), `RunPanel` Escape (`ESCAPE_HIGHER_LAYERS`), `find-shortcut.ts` and `submit-shortcut.ts` (escape-only carriers are excluded), the board search Escape handler.
- Helper error codes (`helper-missing` to `helper-crashed`): `controller.ts` `transcriptionFailed`, the Settings status check, `service.ts` error mapping, the `/dictation/status` route.
- `warm` response shape: `store.ts` `warm` caller, `controller.ts` `begin`.

## Result

### Final run (lead), after the last edit

Static: `bun run typecheck` clean, `bun run lint:async` clean. `bun run test:scripts`: 130 pass, 9 skip (no turbo model), 0 fail.
Unit: `bun scripts/test-ci.ts --shard 1/1 --workers 3` (the CI command, one shard): 17726 pass, 13 fail, 62 skip across 756 files. Rerun
file by file at lower load, 11 of the 13 failing files pass. Two failures remain and both fail the same way on a clean checkout of `main`
(`1714df1b`), so they predate this change: `headless-handoff-launch-settle.test.ts` (POST /tasks answers 500) and
`subagent-watcher-tick.test.ts` ("a burst of dir-watcher events coalesces", 2 of 2 runs on main). The first batch failures (pipeline-runner,
claude-tmux, remote/it/push, server-db-routes and others) were load timeouts at load 25 to 35 and pass alone.
The last edit after that run was test-only (`native-symbols.test.ts` compiles its driver in a `beforeAll`: its first test had timed out
at bun's 5 s while the Mac was loaded); the dictation unit set (`src/bun/dictation`, `dictation-endpoint`, `src/mainview/lib/dictation`,
`components/dictation`, `components/settings`, `src/shared`) was rerun after it: 3346 pass, 30 skip, 0 fail. The 30 skips are real-model and
dev-seam tests that print `SKIPPED LOUDLY`; owner N ran them with `ggml-small-q5_1.bin` and a development helper (34 pass, 0 skip).
E2E: `e2e/dictation.spec.ts`, Chromium and WebKit, 2 workers: 98 pass. The rest of the e2e suite was not rerun (the run panel only gained
a data attribute).

Open owner items, unchanged: the three questions at the end of review 5 and gates G0, G1, G2. R5-N3 is skipped on purpose (reason below).


### Result rows, owner W

Red = the new test run against the code before the fix (tests written first, same files). Green test names are the `describe`/test titles that carry the finding id.

| ID | Status | Red output (before) | Green tests (after) |
| --- | --- | --- | --- |
| R5-M1 | fixed | `shortcut.test.ts` (new fake window/document with layers): `expectYielded` at :915 `Expected: false, Received: true` (`prevented` was true: dictation took an Escape meant for Settings, a nested dialog, the run panel, a picker, the quote pill, a drag, an xterm, a transcribing session); marker-held-back tests failed (`seen` got `[true]`, the marker stayed on during the event). Chromium e2e (6 red before): Settings over a recording, run panel over New Task, an open picker, the `/` popover, an xterm stand-in. | `shortcut.test.ts` `R5-M1 Escape belongs to the topmost layer` (modal not holding the field, nested dialogs: last wins, run panel over a foreign field, dialog over panel, any other popover, quote pill and board drag, terminal, transcribing, unknown layer, marker held back and restored, not restored on a pill that went away); `DictationMic.test.tsx` `R5-M1: data-dictation-pill ...`; e2e `R5-M1 an Escape meant for a layer above the dictated field does not throw the recording away` x6. New: `lib/dictation/escape-layer.ts`, `data-run-panel-open` on RunPanel's `<aside>`. |
| R5-M2 | fixed | `shortcut.test.ts`: repeat of D with Cmd up `Expected: true, Received: false` (not prevented, so a plain `d` would replace the selection); same for the keyup-of-D boundary and for the stop chord. Chromium e2e: `R5-M2 lifting Cmd before D ...` red. | `shortcut.test.ts` `R5-M2 a Cmd+D hold` (repeat swallowed with Cmd up, ends on D keyup, stop chord arms it, blur/non-repeat press/dispose disarm, each with a prior armed assertion); e2e `R5-M2` x1. `dHeld` outlives the Meta keyup. |
| R5-S1 | fixed | `dictation.test.ts`: `Expected: " Welt"`, `Received: " Welt "` (a closing `“`/`«` after a word got a trailing space); the starts-a-word list missed backtick, straight quotes, slash, emoji. | `formatTranscript > R5-S1` x4 (marks that start a word after whitespace, German/Danish closers glued, the glued list `dog\|'s`, `a\|/b`, text-before-caret decides). `needsTrailingSpace(text, before, after)`. |
| R5-S6 | fixed | `insert.test.ts`: `Expected to not contain: "focus"; Received: ["select","focus","exec:insertText: xyz"]` x4 (focus on body with a dialog or the run panel over a field that is not in it). | `insert.test.ts` `focus > R5-S6` x5 (dialog over, run panel over, own layer takes it back as before, field's dialog under another, unreadable layers: text lands, no focus). `mayTakeFocus` asks `fieldInTopLayer`. |
| R5-S2 (client half) | fixed | `controller.test.ts`: `Expected constructor: [class Function ...] Received value: undefined` (no signal passed to warm or detect); 1 pass, 5 fail in the describe. | `controller.test.ts` `R5-S2 stop and cancel abort the warm-up and the early detect` x6 (live while recording, user stop aborts and the transcription's own request is not one, Escape, other exits, aborted detect is no hint and no notice, next session live again). `api.ts` `warmDictation(signal)`, `detectDictationLanguage(body, signal)`; `bgAbort` per session. src/bun untouched. |
| R5-N1 | fixed | `DictationSection.test.ts`: `the newer save worked: nothing is wrong Expected: false Received: true` (an older failing save showed an error); `the switch's save still failed Expected: true Received: false` (undoing the words cleared another setting's error); close with a failing in-flight words save: `toEqual` expected 6 lines, received 0 (the words were lost). | `the words box ... > R5-N1` x4. One error slot per setting (`errors`), a save clears only its own keys, an older save never writes a slot, `save` returns `{ok, newest}`, closing Settings re-sends the words when the in-flight save fails (`wordsRunRef`). |
| R5-N2 | fixed | comment only | `DiffDialog.tsx` comment now says clearing the last selected line only hides the box and keeps the draft; Send/Save clear it. |

Mutation checks (each reverted afterwards): dropping `yieldEscapeToLayerAbove` fails 2 `R5-M1` tests; dropping `[PILL_ATTR]` fails the DictationMic test; removing `bgAbort.abort()` at stop fails 1 `R5-S2` test and removing it in `finish` fails 2; removing the other-popover, terminal or dialog branch of `escape-layer.ts` fails 3, 1 and 5 tests.

Commands: `bun run typecheck` clean; `bun run lint:async` clean; `bun test src/mainview src/shared`: 6119 pass, 0 fail (re-run after the doc and comment edits: same); `bun test src/mainview/lib/dictation`: 494 pass, 0 fail; Playwright `e2e/dictation.spec.ts` whole file, chromium: 49 passed (5.4 m); `-g R5-` on webkit: 7 passed (the whole file was not run on webkit).

Siblings beyond the review: `InfoTip` and the harness panel count as popovers through `data-popover-open` (covered by the generic selector); `Textarea`/`Input` dictate sinks pass `after=""` so S1 has no effect there; the `/` popover only appears in a task's send box.

### Result rows, owner N

| ID | Status | Evidence |
| --- | --- | --- |
| R5-M3 | fixed | `main.cpp`: `suppress_nst = false` plus a `logits_filter_callback` forbidding whisper.cpp's own token set minus the symbols of the ACCEPTED prompt words (`suppressed_nst_tokens`, between the `symbol-policy` markers). Red (old helper, small-q5_1): `C-Sharp`, `snake underscore case`, `feature slash, adj.-whisper`, `CI-CD`; green with the new helper. `native-symbols.test.ts` |
| R5-N7 | fixed | `main()` unsets `ANEFORGE_ENCODER`, `ANEFORGE_DYLIB`, and (same class) `GGML_BACKTRACE_LLDB`, `GGML_METAL_CAPTURE_COMPUTE`. Red: old helper answered `internal` to `load` with the two ANEFORGE variables set |
| R5-N8 | fixed by exiting | a null context after a load = leaked buffers: answer, then `_exit(1)` (`answer_and_exit`). `helper.ts` should treat a load `internal` / `model-mismatch` as ending the session (see the report); the exit alone already retires it |
| R5-S3 (native) | unchanged on purpose | `main.cpp` `do_transcribe` / `do_detect` keep `helper-missing`; B maps it |

### Result rows, owner B

Red = the new test run against the code before the fix (tests written first, same files).

| ID | Status | Red output (before) | Green test names (after) |
| --- | --- | --- | --- |
| R5-S2 | fixed | `dictation-endpoint.test.ts`: warm `expect(raced).not.toBe("held")` got `"held"` (2 s, load 4 s); detect `expect(reqs("detect").length).toBe(0)` got 1. `service.test.ts`: warm test timed out at 5000 ms (a hung load held `warm()`); detect with an aborted signal returned `{language:"pt"}` not null (both the mid-load abort and the already-aborted case) | endpoint `R5-S2: ... POST /dictation/warm answers 200 {ok:true} while the load is still running`, `... a detect whose client went away is dropped before it reaches the helper`; service `R5-S2` x6 (single flight, `loaded`, unhandled-rejection, fast refusals, gone detect, pre-aborted detect). Response shape unchanged: `200 { ok: true }` |
| R5-S3 | fixed | `helper.test.ts`: spawn that fails with both files present: `Expected "helper-crashed", Received "helper-missing"`; a `helper-missing` answer from a running helper: same | `R5-S3` x2 (bad-shebang binary: crashed for warm/verify/detect/transcribe, recovers, then missing once the files are gone; answers for transcribe/verify/load, one process throughout) |
| R5-S4 | fixed | `models.test.ts`: proxy page then good server: `phases.at(-1)` `"failed"` (model-mismatch; second Range `bytes=24-`); always-page: second Range not `bytes=0-`; cancel mid-stream: partial `Expected 0, Received 100000`; undeclared 200 after a reset: failed; `refuse()`: `error: "model-mismatch"` and the 400 kB partial deleted | `R5-S4` x8 incl. complete undeclared 200 (1 byte and the catalog size), one byte over, empty body, drop mid-stream, cancel, undeclared over partial after a reset, refuse. Previously working inputs (declared wrong length, 206, 416, undeclared over a partial, complete undeclared, R3-S1 cuts) are the unchanged R-S10, R2-S6, R3-S1 tests: green on old and new |
| R5-S5 | fixed | `helper.test.ts`: `Expected "cancelled", Received "ok"` (the cancelled id was re-run on a second process, frozen then killed stub); the head-timeout case `Received "timeout"` | `R5-S5` x3 (killed before the cancel answered: cancelled, one transcribe entry on the first pid only, no new process; request behind it still retried once; marked head times out as cancelled, unmarked still `timeout`) |
| R5-N3 | skipped | n/a | the oldest unanswered request is the one the helper started next; the client cannot tell "started and died" from "not started", and a request that may have killed the process must not be re-run. Cost is a Try again with audio kept. After S5 a marked request is never retried whatever its position |
| R5-N4 | fixed | `service.test.ts`: `Expected "cancelled", Received "ok"` (close() ran during the file check, the request still decoded) | `R5-N4` x1 (microtask-timed close inside the file check; no helper start) |
| R5-N5 | fixed | `service.test.ts`: `timed out waiting for the stale reload to be unloaded` | `R5-N5` x1 (`helper.heldModel` = loaded or loading) |
| R5-N6 | fixed | `models.test.ts`: `Expected "ready", Received "removed"` (a Download slipped into the removal, `removed` announced last over a ready file) | `R5-N6` x2 |
| owner N request (load `internal`/`model-mismatch` retires the session) | fixed | new test, old code: the process was not retired by the client (`pidAlive` stays true) | `R5-N8` x3 in `helper.test.ts` |

Commands (all from the worktree, `PATH` with bun): `bun run typecheck`: no `src/bun` error (the `src/mainview` errors are W's in-progress edits); `bun run lint:async`: clean; `bun test src/bun/dictation src/bun/dictation-endpoint.test.ts src/bun/dictation-append-worker.test.ts src/bun/route-policy.test.ts src/bun/core-spawn-allowlist.test.ts src/bun/db-import-guard.test.ts`: 419 pass, 30 skip (no `AGETOR_DICTATION_TEST_MODEL`: the real-helper tests of helper, native-helper and native-symbols print "SKIPPED LOUDLY"), 1 fail: N's `native-symbols.test.ts` "with no accepted word the suppressed set is exactly ..." (a 5 s timeout compiling with clang at load 20+; passes with a quiet machine is unverified here).
