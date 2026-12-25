# Plan — Voice dictation in Agetor's text fields

| Field | Value |
| --- | --- |
| Date | 2026-12-06 |
| Source | Pipeline task text (quoted in §2), `docs/plans/agetor-whisper-investigation.md`, the owner's grill decisions (kept out of git) |
| Flags | none |
| Gates | Grilled by the owner. This plan is waiting for the owner's review |
| Status | waves 1 to 6 done (committed); owner gates G0, G1, G2 not run here |
| Branch | `feature/agetor-whisper` |
| Base SHA | `1714df1b77af1ef6104ad8d3d6ccb223d768ab51` (v1.2.4) |

## 1. Objective & success criteria

The user speaks into Agetor's text fields. The Mac turns the speech into text with an open-source model, and no audio leaves the machine.

| # | Criterion | Production path | Built by | Proven by |
|---|---|---|---|---|
| S1 | Tap the mic or Cmd+D, speak, tap again: the text is in the field, editable, not sent | `DictationMic` → `controller` → `capture` → `POST /dictation/transcribe` → `service` → helper → `insertTranscript` | T1, T4, T6, T7, T8 | TT4 (stub helper), G1 (real) |
| S2 | Holding the button or Cmd+D for 0.5 s or more records until release | same, with the hold rule in `controller` | T6, T7 | TT3, TT4 |
| S3 | The first click offers a model and downloads nothing. After the user presses Download, the model arrives, is checked and works | setup panel → `POST /dictation/models/:id/download` → `models` → Hugging Face → `.partial` → helper `verify` → rename | T5, T7, T8 | TT2, TT4 |
| S4 | About 99 languages, detected on each recording, or one fixed language | helper `detect` and `transcribe`, plus the language setting | T1, T4, T6, T9 | TT1, TT2, G1 |
| S5 | 15 s of audio becomes text within 3 s on an M1 with turbo loaded | early `detect` while the user speaks, then a full-window decode | T1, T6, T8 | G2 |
| S6 | Switching task while dictating puts the text in the original task's draft, with a notice | `controller` → `deliverToTask` → live composer, or `POST /tasks/:id/draft/append` | T3, T6, T11 | TT2, TT4 |
| S7 | Every field in §7.5 has a mic, and one setting hides them all | `dictate` prop on the shared primitives | T7, T9 to T13 | TT5, TT4 |
| S8 | The shipped app asks for the microphone with our text, and records | entitlement plus Info.plist hooks in the build | T2 | `verify-release`, G0, G1 |

## 2. Context & constraints

**The spec** (pipeline task text, verbatim): "I want to include the audio input transcription to the text fields in Agetor. An option that is open source, but it must be the best one out there that supports multiple languages from the users and also be leightwheight since it will come installed with Agetor. Use web to find the best open source option out there."

**What the grill changed:** the engine comes installed with Agetor, and the model downloads at first use (D1).

### 2.1 Owner decisions (all `owner (grill)`)

| ID | Decision |
|---|---|
| D1 | The helper ships in the app. The model downloads at first use, never before |
| D2 | Whisper large-v3-turbo q5_0 (574 MB) by default, small q5_1 (190 MB) as the light option. No Parakeet, no whisper.cpp patch |
| D3 | Agetor.app holds the microphone permission. Terminal tabs keep Agetor's identity. README states the exposure |
| D4 | Models come from Hugging Face only, with a pinned revision and SHA-256, and no fallback host. README's network list names it |
| D5 | Fields: the four `PromptComposer` surfaces, every other multi-line prose box, one-line titles and full search boxes. Not dropdown filters, terminal tabs, secrets, identifiers, paths, numbers or JSON |
| D6 | Tap to start and stop, or hold to talk (over about 0.5 s), on the mic button and on Cmd+D for the focused field. Escape cancels |
| D7, D8 | Insert and wait, never auto-send. Final text only, on stop. A timer and a sound level show while recording |
| D9 | The language is detected on each recording. One language can be fixed in Settings |
| D10 | Expected words: built-in developer terms, the user's list, and the project's names (repository, branch, @-mentioned files) |
| D11 | On a task switch: stop, transcribe, append to the original task's draft, show a notice |
| D12 | The mic is always visible, bottom-right inside the box. The first click starts setup. A Settings switch hides it everywhere |
| D13, D14, D15 | Audio stays in memory. 10-minute limit, then stop and transcribe. The model unloads after 5 idle minutes |
| D16, D17 | 15 s of audio → text within 3 s on an M1 with turbo loaded. No AI rewriting |
| D18 | With permission isolation off, dictation still works, and the existing warning also mentions the microphone |
| D19, D20 | macOS 14 is the minimum, stated in README. No more model benchmarks |
| D21 | Release gate: the owner tries a signed test build in Portuguese and English before the public release |

Out of scope by owner decision: speech translation, dictation into other apps, audio files, voice commands, the CLI and TUI, the phone Companion.

### 2.2 Grounded findings

- **The entitlement trap has a way out** (Electrobun 1.18.1 `src/cli/index.ts`, read, not yet run on a signed build). `getEntitlementValue` (~4823) signs a *string* entitlement as a string, and `generateUsageDescriptions` (1739) writes generic text for `true`. So set the entitlement to `true`, then replace the text in a `postBuild` hook (3435, before `codesignAppBundle` at 3716) and in a `postWrap` hook (4046, before the wrapper is signed). A failing hook fails the build.
- `Resources/app/bin` is never signed by Electrobun: our script signs the helper (`scripts/build-disclaim.ts` is the template). Every Mach-O in `Contents/MacOS` gets the app's entitlements, so `agetor-login-item` gets this one too. An entitlement alone grants nothing: macOS still asks the user.
- `bun run dev` aborts when a `build.copy` source folder is missing, and `vendor/` is gitignored. `scripts/build-daemon-bundle.ts` runs first in every dev and release build, so it creates an empty `vendor/dictation` when there is none.
- **cmake isn't installed on the release Mac.** The build needs it.
- Electrobun grants capture requests from `views://` (`nativeWrapper.mm:2370-2443`), so only the macOS prompt shows. Dev on `localhost:5173` adds Electrobun's own alert.
- `RunPanel` is one long-lived instance, and flushes the outgoing draft with a whole-draft `PUT` on a task switch (`RunPanel.tsx:2607-2640`). A late flush can overwrite an appended transcript, so the append must wait for it.
- `drafts.set` replaces the whole draft (`db-core/backlog.ts:82`). There is no append yet.
- `NewTaskForm` unmounts its fields when its panel is collapsed, but keeps their values.
- WebKit doesn't send `keyup` for a letter while Cmd is held, so a Cmd+D hold must also end on the `Meta` keyup. (Known behavior, to confirm in G0.)
- `PUT /preferences/:key` is `app+cli`, so an agent can write preferences.
- Request bodies: `maxRequestBodySize` is 64 MB and `idleTimeout` 255 s. Ten minutes of 16 kHz mono 16-bit audio is 19.2 MB.

### 2.3 Spike verdicts

Machine: M1 Pro (16 GPU cores), macOS 26.6, whisper.cpp v1.9.6 on Metal. **The machine was under heavy, changing load, so timings are pessimistic and noisy.** Accuracy is error % on FLEURS human speech, 20 clips per language (WER; CER for zh and ja).

| Question | Verdict | Evidence |
|---|---|---|
| Can a shorter encoder window speed up decoding? | **No. Rejected** | Whisper wrote the sentence twice: 6 of 120 clips with a 128-frame margin, 1 of 120 with 256. That one clip took Portuguese from 4.0 to 23.2 |
| Can a shorter window speed up language *detection*? | **Yes. Adopted** | 0 of 120 wrong in zh, de, en, es, ja and pt, 40 of them under 10 s. Median on 12 to 18 s clips: 0.90 s → 0.49 s |
| Is that possible without patching whisper.cpp? | Yes | `whisper_full` sets `audio_ctx` before it calls `encoder_begin_callback`. A first call whose callback returns `false` sets the window in 6 to 22 ms without encoding |
| Where does the time go for 12 to 18 s clips? | Detect 0.49 s + decode 1.10 s | Medians of 45 clips |
| Is the model check cheap at load? | Yes | Two passes over one `O_NOFOLLOW` descriptor: hash about 0.5 s, peak memory 738 MB. Reading the file into a buffer peaked at 1,307 MB |
| How long is a load? | 1 to 10 s | Warm about 1 s, cold 3.2 to 10 s. So loading starts when recording starts |
| Does the speech detector stop invented text? | Yes | Silero v6.2.0 found 0 speech segments in silence and in noise. Without it Whisper wrote "Thank you." It took 30 to 330 ms in most runs, up to about 3 s when the CPU was starved |

**The 3-second target is not proven on a base M1.** A base M1 has half the GPU cores, so as an estimate: detect then decode after stop ≈ 3.2 s, over the target. With detection done while the user is still speaking ≈ 2.2 s, under it. Both leave out the speech detector, which is short when the CPU isn't busy. Hence the early detection in §3.6, and the measurement in G2.

**Model choice** (same benchmark, all 12 languages):

| Model | MB | pt | en | es | fr | de | it | ru | zh | ja | ko | ar | hi | RAM MB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Whisper base q5_1 | 60 | 17.2 | 14.6 | 9.7 | 32.6 | 20.3 | 25.1 | 23.6 | 36.8 | 23.6 | 13.0 | 53.7 | 102.9 | 219 |
| Parakeet Redux q2 | 186 | 6.0 | 9.9 | 4.2 | 11.1 | 5.8 | 6.9 | 12.3 | – | – | – | – | – | 290 |
| **Whisper small q5_1** | 190 | 7.1 | 11.3 | 5.7 | 14.5 | 9.8 | 14.4 | 14.4 | 21.8 | 12.9 | 4.5 | 35.6 | 67.4 | 447 |
| Parakeet v3 q4_0 | 356 | 4.9 | 8.7 | 2.6 | 7.7 | 3.6 | 5.6 | 9.4 | – | – | – | – | – | 451 |
| **Whisper turbo q5_0** | 574 | 4.0 | 8.3 | 2.2 | 8.0 | 3.3 | 5.6 | 7.3 | 8.8 | 4.3 | 2.1 | 19.6 | 39.4 | 730 |

Arabic and Hindi are weak even on turbo. The scoring isn't tuned for them, so read those two as "expect more mistakes".

### 2.4 Live facts (checked 2026-12-06 with `curl -I` and `git ls-remote`)

| File | Source | Bytes | SHA-256 |
|---|---|---|---|
| `ggml-large-v3-turbo-q5_0.bin` (MIT) | Hugging Face `ggerganov/whisper.cpp` @ `5359861c739e955e79d9a303bcbc70fb988958b1` | 574041195 | `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2` |
| `ggml-small-q5_1.bin` (MIT, corrected during execution: OpenAI Whisper weights are MIT) | same | 190085487 | `ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb` |
| Silero VAD v6.2.0 (MIT) | `models/for-tests-silero-v6.2.0-ggml.bin` in the whisper.cpp source | 885098 | `2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987` |

- whisper.cpp v1.9.6 is commit `96ec4d9823e9d0211944172da35f9f29134af990` (MIT).
- Hugging Face answers a `Range` request with 206, so a download can resume. It redirects to `*.hf.co`, so the download must follow redirects.

### 2.5 Repo rules that apply

| Rule | Where | What it means here |
|---|---|---|
| Every route has a `ROUTE_POLICY` entry | `CLAUDE.md`, `route-policy.ts` | All new routes are `APP`. No `remote` entry, so a phone gets 403. No `headless501` except on the one that opens System Settings |
| Spawns go through `coreSpawn` with `childEnv` | `core-spawn-allowlist.test.ts` | The helper is disclaimed and needs no exemption. It never touches the microphone |
| No heavy work on the Bun main thread | `core-responsiveness.md` | Hashing and inference run in the helper |
| No new event stream | `CLAUDE.md` | Download progress is an `AppEvent` on the existing channel |
| Multi-statement writes are named ops | `CLAUDE.md` | `drafts.append` is an op |
| Agent-writable files are opened no-follow | `no-follow.ts` | Applies to the model and `.partial` files. The hash is checked on every load, because agents can write the data folder |
| Agetor adds no text of its own to a message | `pasted-content.md` | Only the transcript is inserted |
| Test seams are guarded inline and absent from releases | `CLAUDE.md`, `verify-release.ts` | Applies to the two new environment variables (§3.9) |
| `data-popover-open` with `data-popover-keys="escape-only"` | `prompt-composer.md` | The recording UI and the setup panel carry it |
| Launch-surface style rules | `launch-style-guard.test.ts`, `e2e/launch-layout.spec.ts` | `text-2xs`/`text-3xs`, no native select. The mic's label must not be exactly "Prompt" or "Title" |
| No new per-task state without a reset line | `run-panel.md` | Recording state lives in the module controller, not in `RunPanelBody` |

### 2.6 Runtime and trust shape

- The packaged webview talks to its own core over localhost. A headless core can serve the same routes (e2e uses that). One core owns a data folder at a time.
- Who can reach what: the app token reaches everything below. The CLI token, which agents can read, reaches none of it. Agents can write files under the data folder, and the preferences table with them.
- Contexts that run code: the webview (capture, insertion), the core (download, queue) and the helper (model, inference).

## 3. Approach & key decisions

| # | Decision | Why | Rejected |
|---|---|---|---|
| 3.1 | Record in the webview (`getUserMedia`, 16 kHz `AudioContext`, `AudioWorklet`) | The APIs exist on `views://` (feature-detected), and it puts the permission on Agetor.app (D3) | A native recorder: more native code, and a second permission identity |
| 3.2 | A long-lived C++ helper linked to whisper.cpp, speaking JSON lines plus raw audio on stdin | One 6.9 MB binary (1.6 MB gzipped). A crash doesn't take the core down, and quitting it frees all its memory | `whisper-server`: an open HTTP port. FFI in Bun: blocks the main thread, and a crash kills the app |
| 3.3 | Send audio once, when recording stops | D8 wants final text only. 15 s is 480 KB over localhost | Streaming: more states for no visible gain |
| 3.4 | Decode with the full 30 s window | The shorter window repeats sentences (§2.3) | Short window plus a repetition check: guesswork on the user's words |
| 3.5 | Detect the language with a short window (`min(1500, seconds × 50 + 256)`) | 0 of 120 wrong, about half the time | The built-in detection, 0.4 s slower |
| 3.6 | Detect early: after 10 s of recording, send those 10 s to `detect` and pass the answer to `transcribe` as a hint | Removes detection from the wait, which is what brings the base M1 estimate under 3 s. Unknown or failed → detect after stop | Telling users to fix a language: pushes the work to them |
| 3.7 | Run the speech detector first. No speech → "No speech heard", nothing inserted | Whisper invents text on silence | Whisper's own no-speech score |
| 3.8 | Opt-in `dictate` prop on `Textarea`, `Input` and `SearchInput` | One implementation. A new field has no mic until someone chooses it, so a secret never gets one by accident | A global overlay that finds every field |
| 3.9 | Test seams: `AGETOR_DICTATION_BIN` and `AGETOR_DICTATION_MODEL_BASE`, honored only outside release builds and only under `NODE_ENV=test` or `AGETOR_E2E_HARNESS_SEAMS=1` | Otherwise an environment variable could swap the binary or the download host | |
| 3.10 | `dictation.*` preferences are written only by the app-only `PUT /dictation/settings`. The generic preference route refuses them for the CLI token | Agents can't change the model, words or language through the API | |

Evidence-based: 3.1, 3.4, 3.5, 3.7. Evidence plus an estimate: 3.6. Reasoning: the rest.

### 3.11 Pinned interfaces

**`src/shared/dictation.ts`** (no runtime imports)

```ts
export type DictationModelId = "turbo" | "small";
export interface DictationModel { id: DictationModelId; label: string; file: string; bytes: number; sha256: string; licence: string }
export const DICTATION_MODELS: readonly DictationModel[];          // §2.4
export const DICTATION_MODEL_BASE: string;                         // https://huggingface.co/ggerganov/whisper.cpp/resolve/<revision>
export const DICTATION_LANGUAGES: readonly { code: string; label: string }[]; // "auto" first, then Whisper's languages
export const DICTATION_BUILTIN_WORDS: readonly string[];
export const DICTATION_LIMITS: { sampleRate: 16000; maxSeconds: 600; earlyDetectSeconds: 10; holdMs: 500; idleUnloadMs: 300_000; warmEveryMs: 60_000; maxMetaBytes: 16_384 };
export interface DictationSettings { enabled: boolean; model: DictationModelId; language: string; words: string[] }
export function normalizeDictationSettings(raw: unknown): DictationSettings; // bad value → default; words: 100 × 60 chars
export interface DictationStatus {
  helper: "ok" | "missing"; settings: DictationSettings;
  models: { id: DictationModelId; state: "absent" | "partial" | "downloading" | "verifying" | "ready"; receivedBytes: number }[];
}
export interface DictationMeta { requestId: string; languageHint: string | null; projectWords: string[] }
export function encodeDictationBody(meta: DictationMeta, pcm: Int16Array): Uint8Array; // uint32le meta length, JSON, PCM s16le
export function decodeDictationBody(body: Uint8Array): { meta: DictationMeta; pcm: Uint8Array } | null;
export function expectedWords(user: string[], project: string[]): string[]; // user, project, built-in; deduplicated
export type DictationFieldKind = "prose" | "title" | "search";
export function formatTranscript(raw: string, kind: DictationFieldKind, before: string, after?: string): string;
export type DictationErrorCode = "busy" | "helper-missing" | "helper-crashed" | "model-missing" | "model-mismatch" | "timeout" | "cancelled" | "too-long" | "bad-request" | "no-space" | "network" | "internal";
```

`formatTranscript`: trim, and drop control characters except line breaks. Every kind adds one leading space when `before` ends in a character that isn't whitespace or an opening bracket (the rules, including the quote marks that other languages close with, are in `docs/architecture/dictation.md`), and, since review round 4 (R4-S3, changing this contract), one trailing space when `after` (the text after the insertion point) starts a word. `title` and `search` also turn line breaks into spaces and drop one final `.` or `。`. `search` adds no leading space when the field is empty.

**`AppEvent`** gains `{ type: "dictation_model"; modelId; phase: "downloading" | "verifying" | "ready" | "cancelled" | "removed" | "failed"; receivedBytes; totalBytes; error?: DictationErrorCode }`, at most 4 per second while downloading.

**Routes** (all `APP`)

| Route | Does |
|---|---|
| `GET /dictation` | `DictationStatus` |
| `PUT /dictation/settings` | Validates, stores, returns the status. Changing the model unloads the old one |
| `POST` / `DELETE /dictation/models/:id/download` | Start or resume / cancel and keep the `.partial` |
| `DELETE /dictation/models/:id` | Unload it, delete the file and its `.partial` |
| `POST /dictation/warm` | Start the helper, load the model, reset the idle timer |
| `POST /dictation/detect` | Framed body → `{ language: string \| null }`. Never an error the user sees |
| `POST /dictation/transcribe` | Framed body → `{ text, language, noSpeech }`. Over 20 MB → 413, a second one → 409 `busy` |
| `DELETE /dictation/transcribe/:requestId` | Cancel. Unknown id → 204 |
| `POST /dictation/open-mic-settings` (`headless501`) | Opens System Settings → Microphone |
| `POST /tasks/:id/draft/append` | `{ text }` → the updated task. Same 256 KB cap as `PUT` |

**Helper**: `agetor-dictation --vad <file>`. One JSON line per request. `detect` and `transcribe` lines carry `bytes`, followed by that many raw bytes. A reader thread takes input while a worker thread runs the model, so `cancel` works at any time.

| Command | Result |
|---|---|
| `{id, cmd:"verify", path, bytes, sha256}` | `{id, ok:true}` or `model-missing` / `model-mismatch` |
| `{id, cmd:"load", path, bytes, sha256}` | Opens no-follow, checks size and hash, then loads from the same descriptor while hashing again. A second digest that differs → free the model, `model-mismatch` |
| `{id, cmd:"detect", bytes}` | `{language}`, or `null` with under 3 s of speech |
| `{id, cmd:"transcribe", bytes, language, words}` | `{text, language, noSpeech}`. `language` is a code or `"auto"` |
| `{id, cmd:"cancel", target}` | The target answers `cancelled`. The model stays loaded |
| stdin closes | Free the model, exit 0 |

Order inside `transcribe`: speech detector → no segments: `noSpeech` → join the segments with at most 0.5 s of the original silence between them → `auto`: prime the short window, then `whisper_lang_auto_detect` → decode with `audio_ctx = 0`, `carry_initial_prompt = true`, and the words added in order until 200 tokens.

**Controller** (`src/mainview/lib/dictation/controller.ts`, one per window)

States: `idle → starting → recording → transcribing → idle`.

```ts
export interface DictationTarget { el: HTMLTextAreaElement | HTMLInputElement; kind: DictationFieldKind; taskId?: string; sinkId?: string; projectWords?: string[] }
export function startDictation(t: DictationTarget, via: "button" | "keys"): void;
export function releaseDictation(): void;                    // pointerup or keyup: applies the tap/hold rule
export function stopDictation(): void;                       // transcribe
export function cancelDictation(reason: "escape" | "closed"): void;
export function registerTaskSink(taskId: string, sink: { append(text: string): void; adopt(task: Task, text: string): void }): () => void;
export function registerSink(sinkId: string, append: (text: string) => void): () => void;
export function trackDraftWrite(taskId: string, p: Promise<unknown>): void;
```

## 4. Work breakdown — implementation tasks

Paths starting `c/` are under `src/mainview/components/`.

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
|---|---|---|---|---|---|---|
| T1 | Native helper and its build script | `native/dictation/main.cpp`, `native/dictation/LICENSES.txt`, `scripts/build-dictation.ts` | – | See 4.1 | platform, trust | T2 (build chain), T4 (spawn) |
| T2 | Package it: copy, entitlement, Info.plist text, release checks | `electrobun.config.ts`, `package.json`, `scripts/patch-dictation-plist.ts`, `scripts/build-daemon-bundle.ts`, `scripts/verify-vendor-signing.ts`, `scripts/verify-release.ts` | – | See 4.2 | infra, platform, trust | Electrobun `postBuild`/`postWrap`, the three build chains |
| T3 | Shared contract and the atomic draft append | `src/shared/dictation.ts`, `src/shared/types.ts`, `src/bun/db-core/ops/backlog-ops.ts` | – | `drafts.append(taskId, text)` in one transaction. No draft → text. A draft → blank line + text, references kept. Missing task → null. Over 256 KB → refused, draft unchanged. Archived task → allowed, like `PUT` | data | T8 |
| T4 | Helper client | `src/bun/dictation/helper.ts` | T3 | See 4.3 | concurrency, state | T8 |
| T5 | Model manager | `src/bun/dictation/models.ts` | T3 | See 4.4 | external, trust, state | T8 |
| T6 | Webview engine: capture, controller, insertion, shortcut, API client | `src/mainview/lib/dictation/{capture,controller,insert,shortcut,store}.ts`, `src/mainview/lib/api.ts` | T3 | Every row of §7.2 and §7.3. Cmd+D does nothing outside a `dictate` field, and ignores key repeats, Shift, Alt and Ctrl. The mic track stops on every exit. Text inserted in a focused field can be undone with Cmd+Z. Text is cut at `maxLength`, with a notice | platform, state, concurrency | T7 |
| T7 | Mic UI, setup panel, shared primitives | `c/ui/{textarea,input,search-input}.tsx`, `c/dictation/{DictationMic,DictationSetup,DictationProvider}.tsx`, `src/mainview/App.tsx` | T6 | See 4.5 | platform, state | `App.tsx` mounts the provider and forwards `dictation_model` events |
| T8 | Server wiring | `src/bun/dictation/service.ts`, `src/bun/server.ts`, `src/bun/route-policy.ts`, `src/bun/index.ts`, `src/bun/headless.ts` | T3, T4, T5 | See 4.6 | trust, concurrency, state | `startApiServer` routes and both quit paths |
| T9 | Settings → Dictation | `c/settings/DictationSection.tsx`, `c/settings/SettingsDialog.tsx`, `src/mainview/lib/settings-dialog-view.ts` and its test | T7, T8 | Show or hide the mic, model (download, progress, cancel, remove, use), language, expected words, a microphone settings link. Removing the model in use returns the mic to setup. The isolation text also names the microphone (D18). The section test expects seven sections | state | `SettingsDialog` |
| T10 | The four launch and send composers | `c/kanban/{PromptComposer,NewTaskForm,CreateTaskFromIssueDialog,ResolveConflictsDialog}.tsx` | T7 | Mic inside the prompt box and the New Task title. The @ highlight still lines up. `launch-layout` passes unchanged. Collapsing the New Task panel while dictating adds the text to its saved prompt. Project words are passed | state | existing screens |
| T11 | Run panel | `c/kanban/RunPanel.tsx` | T7, T8 | All of §7.4. The history button and the mic don't overlap. Message search, backlog edit, custom answer, skip and reject reasons have a mic. No new per-task state in `RunPanelBody` | state, concurrency | existing screen |
| T12 | GitHub dialog | `c/kanban/GitHubDialog.tsx` | T7 | Bodies, comments, titles, label and milestone descriptions, and the search box. The search mic sits left of the "GH" button. The line-comment box has no mic while "suggest" mode edits code | state | existing screen |
| T13 | Remaining fields | `c/kanban/{PlanDialog,DiffDialog,AgentProfileFormDialog,CreatePrsDialog,KanbanFilters,SelectProjectsDialog}.tsx`, `c/pipelines/{HumanStepPanel,StepPanel,PipelineRunView,PipelineEditor}.tsx`, `c/settings/{SavedPromptsSection,AgentProfilesSection}.tsx`, `c/worktrees/WorktreesDialog.tsx` | T7 | Each field in §7.5 has a working mic, and its layout is unchanged at 1280 and 900 px wide | state | existing screens |
| T14 | Docs | `docs/architecture/{dictation,security,prompt-composer,run-panel,task-launch-ui,testing-seams}.md`, `CLAUDE.md`, `README.md` | T8 to T13 | README: the feature, macOS 14, cmake for release builds, Hugging Face in the network list, what a microphone grant means for terminal tabs and for isolation off, and credits. `CLAUDE.md`: a topic-map row and the two seams | none | – |

### 4.1 T1 acceptance
- Built from whisper.cpp fetched by commit, with `git rev-parse HEAD` checked against the pin. Static, arm64, deployment target 14.0, Metal library embedded.
- cmake comes from `AGETOR_CMAKE_BIN` or `PATH`. Missing in a release build (`AGETOR_RELEASE_BUILD=1`) → the build fails and says `brew install cmake`. Missing in a local build → a warning, an empty `vendor/dictation`, exit 0.
- Signed like `build-disclaim.ts`, with the same idempotent stamp, which also covers the whisper.cpp commit.
- No string in the binary contains `/Users/` or `/private/`.
- 5 s of silence, and of noise → `noSpeech`. A wrong hash → `model-mismatch`, nothing loaded. A symlinked model → refused.
- `cancel` during a decode answers within 500 ms, and the next request works without a reload. Closing stdin mid-decode exits within 2 s, with no abort message.

### 4.2 T2 acceptance
- `vendor:dictation` runs in all three build chains before `verify:vendor`.
- The entitlement is the boolean `true`. Both the inner and the wrapper Info.plist carry `NSMicrophoneUsageDescription` = "Agetor uses the microphone when you dictate into a text field. Audio stays on this Mac." and `LSMinimumSystemVersion` = 14.0. A missing plist fails the build.
- `verify-release` fails when any of these is wrong: the entitlement, either plist, the helper's signature, architecture or minimum OS, a build path in the helper, the VAD file's hash, a missing licence file, or a seam name in the shipped JavaScript.
- `bun run dev` works in a checkout that has never built the helper. The mic then says dictation isn't in this build.

### 4.3 T4 acceptance
- The binary resolves from the app bundle, then `vendor/`, and is never auto-discovered under `NODE_ENV=test`.
- Two calls at once start one process. `load` is skipped when that model is already loaded.
- A crash fails the pending call with `helper-crashed`, and the next call starts a new process. Output that isn't JSON is ignored and never logged.
- Timeouts: load 60 s, detect 10 s, transcribe 30 s plus the audio's length. A timeout kills the process.
- Five idle minutes after the last call → stdin closes, then a kill after 5 s. `warm` resets the timer, so a 10-minute recording stays loaded.

### 4.4 T5 acceptance
- Only a catalog id picks a file. The folder is `<dataDir>/dictation/models`, mode 0700, and files are opened no-follow.
- Less free space than the model plus 200 MB → `no-space` before any download starts.
- A dropped connection keeps the `.partial`, and retry resumes it. A 200 answer to a `Range` request starts over. More bytes than expected → stop and delete.
- After the last byte, the helper's `verify` decides. Match → atomic rename and `ready`. Mismatch → delete the file and report `model-mismatch`.
- Two Download clicks → one download. Cancel during `verifying` → `cancelled`. A restart mid-download → `partial`, never resumed without a click.
- `ready` means the file exists with the exact size. The hash is checked again at every load, and a mismatch there deletes the file and returns the mic to setup.

### 4.5 T7 acceptance
- Without `dictate`, each primitive renders exactly what it renders today.
- With it, the field sits in a `relative` wrapper (`wrapperClassName` takes the outer layout classes), with room on the right so text never runs under the mic. A resizable box keeps its resize handle free.
- The mic is hidden when dictation is off in Settings, when the field is disabled or read-only, or when `getUserMedia` doesn't exist. Hiding it never remounts the field.
- Pressing the mic doesn't take focus from the field. Its label is "Dictate" or "Stop dictation", and it works with Space, Enter and VoiceOver.
- Recording shows a timer and a level. The last minute counts down. Reduced motion shows a static level.
- Setup shows both models with size and a plain description, and a Download button. Nothing downloads before that press. Closing the panel doesn't stop a download.
- Permission denied → a message with a button that opens System Settings.
- Light, dark, and the largest font size all work.

### 4.6 T8 acceptance
- Every new route has a policy entry. The CLI token gets 403 `desktop-only` on each, and a phone gets 403.
- `PUT /preferences/dictation.*` with the CLI token → 403.
- Audio is never written to disk or logged. Transcripts and expected words never reach `core.log` or an error message.
- The helper gets the expected words in this order: the user's, the project's, the built-in ones.
- A bad frame, an odd number of audio bytes, or over 600 s of audio → 400, and the helper isn't started.
- Quit closes the helper in both the app and the headless core. Quitting during a download keeps the `.partial`.
- The isolation-off box reads "…with Agetor's macOS permissions, including the microphone if you allowed it."

## 5. Work breakdown — test tasks

Every test must be seen failing against a broken copy of the behavior. A missing tool fails in CI and never passes silently. A "nothing happened" check first waits for a positive signal.

| ID | Layer | Covers | Owned files | Acceptance |
|---|---|---|---|---|
| TT1 | integration, native | T1 | `scripts/build-dictation.test.ts` (in `test:scripts`; TT6 adds the entry) | Protocol, cancel, EOF, wrong hash, symlink. The real-model half (pt, en and zh clips, silence, noise) runs when `AGETOR_DICTATION_TEST_MODEL` is set, and prints a skip otherwise |
| TT2 | unit + integration | T3, T4, T5, T8 | `src/shared/dictation.test.ts`, `src/bun/dictation/*.test.ts`, `src/bun/dictation-endpoint.test.ts`, `src/bun/dictation-append-worker.test.ts`, `src/bun/fixtures/dictation/stub-helper.ts` | Every bullet of 4.3, 4.4 and 4.6. A local HTTP server plays Hugging Face (drop, 200 instead of 206, extra bytes, wrong bytes). A real `kill -9` of the stub helper. Append racing a `PUT` on the real database worker. A planted phrase never appears in `core.log` or an error body |
| TT3 | unit, webview | T6 | `src/mainview/lib/dictation/*.test.ts` | Every row of §7.2 and §7.3 with a fake clock and fake capture, including refusals from `getUserMedia` (denied, no device, busy) |
| TT4 | e2e | S1, S2, S3, S6, S7 | `e2e/dictation.spec.ts`, `e2e/fixtures.ts`, `playwright.config.ts` | Setup and download, tap, hold, Cmd+D, Escape inside a dialog (the dialog stays open), task switch, return before the text arrives, no speech, denied, hide switch, undo. Chromium and WebKit |
| TT5 | unit guard | S7 | `src/mainview/dictation-fields.test.ts` | Each file in §7.5 has the expected count of `dictate` props per kind. Fails if `dictate` is used with `type="password"`, on the environment, JSON or OAuth fields, or in a picker |
| TT6 | unit, scripts | T2 | `scripts/patch-dictation-plist.test.ts`, `scripts/verify-release.test.ts`, `package.json` | Each release check fails on a broken copy |

**E2e applies:** the change has a user flow and crosses the webview, core, helper and network.

**Run recipe**
1. `bun install`. Put Node 24.22.3 first on `PATH`.
2. `bun node_modules/@playwright/test/cli.js test e2e/dictation.spec.ts`, one Playwright run at a time. Each worker starts its own headless core and temp data folder.
3. The fixture sets `AGETOR_DICTATION_BIN` (stub helper) and `AGETOR_DICTATION_MODEL_BASE` (a local server with small files; the stub's `verify` accepts them). `page.addInitScript` replaces `getUserMedia` with an oscillator. No microphone, no network, no credentials.
4. Then `launch-layout`, `backlog-collapse`, `at-file-autocomplete`, `identifier-inputs` and `task-card-bounds`, then the whole suite with the default worker count.
5. `bun run check`.

**Owner gates** (the owner's Mac and certificate are needed)

| Gate | When | Steps | Pass |
|---|---|---|---|
| G0 | After wave 1 | Signed, notarized canary from a throwaway commit that records 3 s and logs the result. Never merged | Our permission text shows, audio isn't silent, the grant survives a restart, Cmd+D release is seen |
| G1 | Before the public release (D21) | The owner dictates in Portuguese and English, with code terms, in a signed test build | The owner says yes |
| G2 | With G1 | 10 recordings of 15 s on a base M1, turbo loaded, language on auto | Median from stop to text is 3 s or less |

If G0 fails, stop: the capture design (3.1) goes back to the owner. If G2 fails, the owner decides between accepting the measured time and making small the default on those Macs.

## 6. Execution waves

| Wave | Tasks in parallel | Barrier |
|---|---|---|
| 1 | T1, T2, T3 | `bun run check`, helper builds and passes 4.1. Review (trust, data, infra). **G0** |
| 2 | T4, T5, T6 | `bun run check`. Review (external, concurrency) |
| 3 | T7, T8 | `bun run check`, then a manual dictation in `~/.agetor-dev`. Review (trust, state) |
| 4 | T9, T10, T11, T12, T13 | `bun run check`, the existing e2e list in the recipe |
| 5 | TT1, TT2, TT3, TT4, TT5, TT6 | All new tests and the full e2e suite green |
| 6 | T14 | Docs match the final code. **G1, G2** |

No two tasks in a wave own the same file. No barrier is expected to be red. Under an unattended run, G0 to G2 are recorded as skipped, never as passed, and nothing is released.

**Delivery:** three stacked PRs, each with its own tests.
1. **Engine:** T1 to T5, T8, TT1, TT2, TT6, and the matching docs. Reachable through the routes, with no visible change.
2. **Composers:** T6, T7, T9, T10, T11, TT3, TT4, and their docs.
3. **All other fields:** T12, T13, TT5, README.

Don't cut a public release between the first merge and G1.

## 7. Invariants, runtime shape & risks

### 7.1 Invariants

| Rule | Enforced at |
|---|---|
| One recording at a time, and the mic is released on every exit | `controller` (its single `finish()`) |
| A model loads only if its hash matches the catalog | the helper's `load` |
| Audio never touches the disk | `service` (memory → stdin) |
| Only the app token reaches dictation | `ROUTE_POLICY` |
| A transcript reaches a task only through `deliverToTask` | `controller` |
| Nothing is downloaded without a press on Download | `models.start`, called only by its route |

### 7.2 How a recording ends

| What happens | While starting | While recording | While transcribing |
|---|---|---|---|
| Tap the mic or Cmd+D again | cancel | stop → transcribe | ignored |
| Release after under 0.5 s | keep going (tap mode) | keep going (tap mode) | – |
| Release after 0.5 s or more | cancel | stop → transcribe | – |
| Escape | cancel | cancel, nothing inserted | cancel, nothing inserted |
| Window loses focus during a hold | cancel | stop → transcribe | continue |
| Window loses focus in tap mode | continue | continue | continue |
| Task switch, or run panel closed | cancel | stop → transcribe → §7.4 | continue → §7.4 |
| New Task panel collapsed | cancel | stop → transcribe → its saved prompt | continue → its saved prompt |
| Any other field disappears (dialog closed) | cancel | cancel, with a notice | cancel, with a notice |
| 10 minutes reached | – | stop → transcribe, with a notice | – |
| Microphone unplugged, Mac sleeps | cancel, with a notice | stop → transcribe what was heard | continue |
| Permission denied, or no microphone | notice + Settings button | – | – |
| Helper crash, timeout or load failure | – | keep recording, retry the load on stop | notice with **Try again**. The audio stays in memory until retry, dismiss or a new recording |
| Message sent | continue | continue, text lands in the empty box | same |
| App quits, or the window reloads | lost | lost | lost |

### 7.3 First click, by state

| Helper | Chosen model | Permission | Result |
|---|---|---|---|
| missing | any | any | "Dictation isn't included in this build" |
| ok | absent or partial | any | setup panel. Nothing downloads, the mic isn't opened |
| ok | downloading or verifying | any | setup panel with progress |
| ok | ready | not asked yet | macOS prompt, then recording |
| ok | ready | allowed | recording, and the model starts loading |
| ok | ready | denied | message with a button to System Settings |
| status not loaded yet, or failed | unknown | any | load the status first. If that fails: "Couldn't start dictation", nothing recorded |

### 7.4 Delivering to a task (D11)

First match wins:
1. The original field is still on the page → insert at its caret, or at the end if it isn't focused.
2. The run panel shows that task, for example after switching back → `sink.append`.
3. Otherwise wait for that task's pending draft write (`trackDraftWrite`), check rule 2 again, then `POST /tasks/:id/draft/append`.
4. If the run panel opened that task while the append was running → `sink.adopt(task, text)`: an untouched composer takes the server's draft. One the user has edited gets the text added, unless it already contains it.

Task deleted meanwhile → a notice with a Copy button. Every append shows "Dictation added to *task title*'s draft".

### 7.5 Fields

| Kind | Where |
|---|---|
| Prose | `PromptComposer` (New Task, run panel, issue dialog, resolve conflicts). Run panel: backlog edit, custom answer, skip reason, reject reason. `PlanDialog`, `DiffDialog`, the task details editor's prompt (`EditTaskDialog`), agent instructions, pipeline step instructions, human step comment, `PipelineRunView` ×2, saved prompt text, a project's instructions (`ProjectFields`) and "What it's for" (`AttachDialog`, `OwnSteps`), a text an agent wants to post (`LeadHolds`), and every multi-line box in `GitHubDialog` except code suggestions |
| Title | New Task title, `CreatePrsDialog` titles, the task details editor's title (`EditTaskDialog`), `GitHubDialog` titles. One-line descriptions in `GitHubDialog` and `PipelineEditor` (assumption A5) |
| Search | Board, run panel messages, Worktrees, GitHub, Agents, Select projects |
| No mic | Harness environment, bundle JSON, OAuth codes, tokens, branches, paths, numbers, dates, names and labels, picker filters, terminal tabs |

### 7.6 Runtime shape
- **Core restart or crash mid-transcription:** the helper sees its stdin close and exits. The webview keeps the audio and offers Try again.
- **App update:** models live in the data folder, so they survive. A future catalog change shows setup again, and the old file can be removed in Settings.
- **Two cores:** only the one that owns the port serves routes. A file left half-written by the other fails the size or hash check.
- **Kill switch:** the Settings switch hides every mic. There is no data migration, so rolling back leaves only the model files behind.

### 7.7 Risks

| Risk | Likelihood | What we do |
|---|---|---|
| A signed build doesn't record, or shows the wrong text | Medium, never tried | G0, right after wave 1 |
| Over 3 s on a base M1 | Medium, estimated only | Early detection, then G2 |
| Terminal tabs and, with isolation off, agents can use the microphone once it's granted | Accepted (D3, D18) | README and the warning say so |
| A program running as the user relaunches Agetor and uses its grant | Unknown, untested | Stated in `security.md`. Same exposure as Agetor's other permissions |
| Whisper mishears or invents words in real use | Medium: benchmark clips are read speech | Speech detector, expected words, the user reviews before sending, G1 |
| Expected words leak into the text | Low | TT1 checks it with a short clip and a full word list |
| Turbo needs about 730 MB of memory | Certain | Unloads after 5 idle minutes, small option |
| Hugging Face is down or blocked | Low | Resume and retry. Dictation waits, nothing else is affected |
| A Bluetooth headset drops to call quality or starts slowly | Medium | The timer starts only when audio arrives. Noted in the docs |

No other repository is involved.

## 8. Open questions / assumptions

No one-way decision is unratified. Please check these first:

| ID | Assumption | If wrong |
|---|---|---|
| A1 | Someone can run G2 on a base M1. This Mac is an M1 Pro | The 3 s target stays unproven |
| A2 | cmake may be installed on the release Mac (`brew install cmake`) | We'd pin and download a cmake binary in T1 |
| A3 | The first click shows the setup panel, and only its button downloads | Small change in T7 |
| A4 | Closing a dialog while dictating discards the recording, with a notice | T6 would need a place to keep the text |
| A5 | One-line descriptions get a mic. Names and labels don't | One prop per field |
| A6 | Titles and searches lose the final full stop and line breaks | `formatTranscript` |
| A7 | Dictating over selected text replaces it, like typing | `insertTranscript` |
| A8 | The speech detector (0.9 MB) ships in the app, unlike the models | Would join the download |
| A9 | A second dictation can't start while one is being transcribed | Would need a queue |
| A10 | Early language detection sends the first 10 s to the local helper while the user is still speaking | Without it, the M1 target is likely missed |

## 9. Completeness ledger

| Item | Disposition | Task / reason |
|---|---|---|
| Helper, signing, notarization checks | In this run | T1, T2 |
| Microphone text and entitlement on both bundles | In this run | T2 |
| `bun run dev` in a checkout without the helper | In this run | T2 |
| Download, resume, cancel, remove, switch model | In this run | T5, T9 |
| Draft append that can't lose text to a late save | In this run | T3, T6, T11 |
| Keeping the model loaded during a 10-minute recording | In this run | T4, T6 |
| CLI token kept out of dictation settings | In this run | T8 |
| Every field in §7.5 | In this run | T10 to T13 |
| Guard against a mic on a secret field | In this run | TT5 |
| Isolation warning and Settings text | In this run | T8, T9 |
| Licences for whisper.cpp, ggml, Whisper and Silero | In this run | T1, T14 |
| README, `CLAUDE.md`, architecture docs | In this run | T14 |
| Existing data to migrate | None | Preferences only |
| Code orphaned by the change | None | – |
| Translation, other apps, audio files, voice commands, CLI/TUI, Companion | Out of scope | owner (grill) |
| More model benchmarks | Out of scope | owner (grill), D20 |
| Live text while speaking, auto-send, AI clean-up | Out of scope | owner (grill), D7, D8, D17 |
| Linux and Windows | Out of scope | Agetor ships for Apple Silicon Macs only |

## 10. Execution notes (added during execution, not owner-reviewed)

Wave 1 (T1, T2, T3) passed task verification first time. A read-only wave review then found two must-fix defects, both fixed and re-proved before the commit.

| Change | Reason |
|---|---|
| Whisper small's licence is MIT, not Apache-2.0 (§2.4, `DICTATION_MODELS`) | OpenAI releases every Whisper weight set under MIT. The plan said Apache-2.0 |
| The helper's build cache is `.cache/dictation-build`, not inside `vendor/` | `verify-vendor-signing` walks `vendor/` and flagged 79 unsigned objects, which would have failed every signed release |
| The helper turns a lone UTF-16 surrogate in a JSON string into U+FFFD, and `cleanWord` cuts words by code point | One cut emoji in the words list made the helper reject the line and exit on every request |
| The helper refuses a language id past the loaded model's table (small has 99, so `yue` is refused) | Otherwise Whisper small read Cantonese as its translate token |
| `decodeDictationBody` ignores an unknown language hint, caps the request id at 128 characters and cleans project words | Wave 2's service must not hand the helper an odd value |

Rules wave 2 and later must follow (from the review):
- T8's service passes `languageHint` only from `DICTATION_LANGUAGES`, and imports `DRAFT_TEXT_MAX_LENGTH` from `backlog-ops.ts` for the append route (server.ts has its own copy for `PUT`; don't add a third).
- T4's helper client ignores the helper's stderr and never logs it. A helper answer `{id:null, error:"bad-request"}` means the helper is exiting.
- T9 hides `yue` (`DICTATION_SMALL_UNSUPPORTED_LANGUAGES`) while the light model is chosen.
- T14 documents `AGETOR_DICTATION_TRACE` (phase timings only), the `.cache/dictation-build` location and that `.build-stamp` ships in the app.

### 10.1 Wave 2 review: rules for waves 3 and 4

| Task | Rule |
|---|---|
| T8 | Always `await helper.warm(model)` before `transcribe` or `detect`: they don't load a model. A `model-missing` right after a successful warm is `helper-crashed`, never `model-missing` (the webview would reopen setup for a ready model) |
| T8 | `detect` must not hold the transcribe busy slot. Only a second `transcribe` gets 409 |
| T8 | `helper.unload()` and `close()` fail pending calls with `cancelled`: don't unload on a model switch while a transcribe or verify is in flight. On quit call `models.shutdown()` before `helper.close()` |
| T8 | Map both `DictationError` and `DictationModelError` (both have `.code`) to `{code, error}` bodies: 409 busy, 413 over 20 MB, 400 for a bad frame, odd byte count or over 600 s. A null `languageHint` becomes `"auto"`. Words come from `expectedWords(user, project)`. The `models.verify` adapter is `(p, m) => helper.verify({path: p, bytes: m.bytes, sha256: m.sha256})`. The webview cancels by its `requestId`; also hook the request's abort signal if Bun exposes it |
| T8 | The service validates `languageHint` against `DICTATION_LANGUAGES`, caps request ids, and passes no `base` or `catalog` to the model manager |
| T7 | A field needs `data-dictation-kind` and must not be disabled or read-only. The notice host renders every notice (errors have no timeout) and calls `runNoticeAction` / `dismissNotice`. While a session is active other mics are unavailable: show that. `setupRequested` opens the setup panel, and `clearDictationSetupRequest()` clears it. The setup UI reads `body.code` from a failed start (`no-space`, `bad-request`, `internal`) |
| T10, T11 | New Task registers a `sinkId` sink. RunPanel calls `registerTaskSink(taskId, …)`, routes its draft PUTs through `trackDraftWrite`, and passes `taskTitle`. Without a registered task sink the controller appends through the server even when the user never left the task |
| G0 | Confirm `navigator.mediaDevices` and `AudioWorklet` exist on `views://`, that `resume()` completes without a user gesture, and that a 16 kHz context accepts the mic |

### 10.2 Wave 3 review: changes and rules for wave 4

| Change or rule | Reason |
|---|---|
| `GET /preferences` omits `dictation.*` for every caller but the app | The user's expected words may hold client or project names. The app reads them through `GET /dictation` |
| `PUT /dictation/settings` takes a partial patch. A model switch or removal while a transcribe or verify is running unloads the old model afterwards, not at once | A late unload must not cancel an in-flight request |
| `/dictation/transcribe` opts out of Bun's 255 s idle timeout | A 10-minute recording can take longer |
| The `dictate` prop is `DictateProp | null`: use `null` to switch the mic off. Never switch between `undefined` and a value | `undefined` renders the bare field, so the toggle remounts it |
| T10 to T13: layout classes that sat on the field (`flex-1`, `h-full`, `col-span-*`, `w-*`, `min-w-0`, `shrink-0`, margins) go on `wrapperClassName`. Run `launch-layout` and `task-card-bounds` | A dictated field gets a `relative` wrapper `div` |
| T9: reuse `DictationModelRow`, send partial settings, hide `yue` while the light model is chosen, call `refreshStatus()` when the section mounts, add the microphone to the isolation text at `SettingsDialog.tsx` ~1441 | Review and T8 notes |
| T11: a mic on the message-search `SearchInput` uses `placement="inline"`: check overlap with the history button | Review |
| Known limit: the settings write is four sequential preference writes under a lock, not one named op | Every field is valid on its own. Only a crash between them leaves a mix |

### 10.3 Wave 4 review: changes and rules for wave 5 and the docs

| Change or rule | Reason |
|---|---|
| RunPanel registers its task sink for the whole life of `RunPanelBody` (`[task.id]`), not only while the composer shows. `append` touches refs and state only | With the composer hidden a server append would be overwritten by the body's own autosave |
| The Settings words box also commits on unmount while focused | WebKit may not fire `blur` when a dialog closes |
| `DiffDialog` sink id is `diff-dialog-compose:<useId>`, registered only while open | Two DiffDialog instances exist (App and HumanStepPanel) |
| `DictationMic` reads the store through `useDictationSelector` | An idle mic must not re-render on another mic's timer tick |
| `e2e/at-file-autocomplete.spec.ts` finds the backdrop through the nearest ancestor that holds one | A dictated textarea has its own wrapper div, so the textarea's parent is no longer the shared parent |
| TT5 guard: allowlist the non-literal `dictate` sites (PromptComposer `dictate={dictate}`, NewTaskForm `titleDictate`, the conditionals `suggestMode ? null : "prose"` and `cursorIgnoresCustom ? null : {...}`); also assert every text `Textarea`/`Input` has `dictate` or is on the exclusion list (bundle JSON, env vars, the words box, identifier inputs that are not search) | Review |
| TT5: a dictated field's `className` holds no `flex-1`, `grow`, `shrink-0`, `min-w-0`, `col-span-*`, `h-full`, `absolute`, margins or fixed widths (they belong on `wrapperClassName`; `SearchInput` allowed) | Layout rule |
| TT4: install a fake `getUserMedia` with `addInitScript`; a hold is `mouse.down()`, about 600 ms, `mouse.up()`; scope mic locators with `getByTestId("dictation-mic")` inside the field; use `expect.poll` for the field-vanished tick; delay `PUT /tasks/:id/draft` with `page.route` for the §7.4 race; add a hidden-composer case | Review |
| TT3: RunPanel exports `joinDictatedText`, `adoptDictatedDraft`, `runPanelProjectWords`, `worktreeBranchSlug`; reset sinks with `__resetControllerForTests` | Review |
| T14 docs: `run-panel.md` records the sink contract (registered for the body's life, `append`/`adopt` semantics, every whole-draft PUT goes through `trackDraftWrite`) | Review |
| Not fixed (accepted): recording pill covers the border of `h-7` inputs; a stale hidden `yue` setting under the small model; two concurrent settings PUTs can resolve out of order; milestone titles carry a mic (T12 reads them as titles); each mic is a Tab stop | Low impact |

### 10.4 Waves 5 and 6: tests and docs

| Change or note | Reason |
|---|---|
| `src/bun/remote/it/ship-dark.it.test.ts`: the "development bundle holds every forbidden string" line now covers only the Companion seams, and a new test checks that a release bundle of `dictation/helper.ts` and `dictation/models.ts` holds neither dictation seam while a development bundle holds its own | Wave 1 put `AGETOR_DICTATION_BIN` and `AGETOR_DICTATION_MODEL_BASE` in `RELEASE_FORBIDDEN_STRINGS`; the gateway bundle never held them |
| `scripts/build-dictation.test.ts` fails under `CI=true` on arm64 macOS when the built helper is missing; elsewhere it skips with a printed reason | Plan section 5: a missing tool must not pass silently in CI |
| TT4 uses its own stub `e2e/dictation-stub-helper.ts`; TT2 uses `src/bun/fixtures/dictation/stub-helper.ts` | The two test layers needed different control surfaces and file-disjoint owners |
| The e2e "turning dictation off" test cannot fail when the shortcut's enabled check is removed (no mic is mounted, so Cmd+D has no field to act on). `shortcut.test.ts` covers that rule | Found by mutation: kept as a known limit |
| `DICTATION_PREF_KEYS` is used only by tests (it pins the four stored keys) | Intended |
| `docs/architecture/dictation.md` lists seven places where the code differs from this plan, including: `PUT /preferences/dictation.*` is refused for every caller; the "added to the draft" notice shows only for a server append; the free-space check counts only the bytes still to download | Docs agent check against the code |
| Known low-impact items not fixed: a stalled download gets no trailing progress event; the recording pill covers the border of `h-7` inputs; a stale hidden `yue` setting under the small model; two concurrent settings PUTs can resolve out of order; milestone titles carry a mic | Review notes |
| Flaky in a loaded run, not ours: `src/bun/subagent-watcher-tick.test.ts` (3 timing tests; the module is untouched by this work) | Pre-existing |

## Review round 1 (code review of head cd29da0a): fixes

The review is `docs/plans/agetor-whisper-review.md`; its finding-by-finding map (fix, regression test, siblings, owner) is `docs/plans/agetor-whisper-fix-map.md`. The behaviour that changed against the sections above: Download selects the model (R-M7); the kept audio of a failed transcription lives until the next recording's first audio, not the press (R-M6); the user's stop drains the capture for 150 ms and flushes its partial block (R-M8); "first audio" is the first non-silent block (R-S6); text dictated during a send or save waits for it (R-M2); an inference failure ends the helper process (R-M4); speech of 60 ms or more is kept after the 250 ms gate (R-M5); the download is fetched in 16 MiB `Range` windows and a refused answer keeps the partial (R-S9, R-S10); the CI native job builds the helper before `test:scripts` (R-B1). `docs/architecture/dictation.md` is the contract for all of them.

## Review round 2 (code review of the round-1 fix round on cd29da0a): fixes

The review is `docs/plans/agetor-whisper-review-2.md`; its map (fix, regression test with the red output, siblings, readers, owner) is `docs/plans/agetor-whisper-fix-map-2.md`. The behaviour that changed against round 1: a tracked submit counts as settled only once React has committed its clear or unmount (`CommitProbe`), and words never join text already sent or a closing form, with Copy after a 10 s wait that ran out (R2-M1, R2-S1); the release define is part of the helper's build stamp (R2-M2); a composer showing another task shows no pill or Escape marker for the session (R2-M3); "first audio" is also 1.5 s of delivered blocks from a live unmuted track, and a start that ends after the mic opened says why (R2-M4); Try again keeps the audio when the field no longer takes dictation, dictation is off or a recording runs (R2-S2, R2-S3); a finished or cancelled download moves dictation to a ready model (R2-S4); a window of the download is retried up to 4 times and a 200 without a length or a 416 never truncates a partial (R2-S6, R2-S7); `-7` always ends the helper, a read error on the last tensor answers `internal`, and the detector start is not sticky (R2-S8, R2-S15, R2-N5). The native tests that CI cannot run are a manual release check in `docs/architecture/dictation.md`. Known and not changed: the R-M5 "silence is still no speech" real-model test fails about one run in four on the original helper too.

Round 3 (`docs/plans/agetor-whisper-fix-map-3.md`, Bug Fix step after the partial third review): a download retry resets only for bytes past the furthest offset reached, so a Range-stripping proxy that cuts each 200 at one byte ends in `network` (R3-S1); the mic carries its Escape marker only while Escape cancels, including after a field is hidden while it transcribes (`recording.outOfView`, R3-S2); a muted mic's lasting error replaces the 6 s info notice (R3-N1).

Round 4 (`docs/plans/agetor-whisper-fix-map-4.md`, Bug Fix step after the fourth review): the diff dialog's compose sink exists only while its box is on screen, so words after Send, Save or deselecting the last line go behind Copy (R4-M1); the pipeline editor's description and the step panel's instructions stop taking dictation while the editor's page leaves (R4-S1); `“ ‘ « ‹` glue only where they open (R4-S2); words dictated in front of a word get a trailing space, counted against `maxLength` (R4-S3, **changes the §3.11 contract**; the owner can veto it); the real-binary failure-seam tests skip on a release helper (R4-S4); `dictation-fields.test.ts` counts the submit roots and builds its file list from the source (R4-S5, R4-S6); `prompt-composer.md` states the marker and padding rules as built (R4-S7).

Round 5 (`docs/plans/agetor-whisper-fix-map-5.md`, Bug Fix step after the fifth review): Escape goes to the topmost layer and dictation takes it only when its field is in that layer (`escape-layer.ts`), a Cmd+D hold swallows every repeat of D until D is released, the trailing space looks at the text before the caret, a late transcript takes focus only in the topmost layer, `/dictation/warm` answers at once and a stopped or cancelled warm-up or detect holds no connection, a failed spawn is `helper-crashed` and keeps the audio, an undeclared-length 200 that ends short restarts a download from 0, a cancelled request is never started again, and the helper decodes with a logits filter that frees only the symbols of the accepted prompt words (`C#`, `snake_case`, `feature/x`). Owner gates G0, G1 and G2 are still open.

Round 6 (`docs/plans/agetor-whisper-fix-map-6.md`, Bug Fix step after the sixth review): an Escape meant for the run panel's message search, the focused board search box, the Pipelines page or a run view (focus not in a text field) or the pipeline editor with a step selected goes to that owner and the recording goes on (`data-search-open`, `data-escape-region`, `data-escape-page`, `data-escape-self` in `escape-layer.ts`); a segment can't start with `( [ *` or `♪` whatever the expected words are, so a file name such as `[id].tsx` no longer lets noise type a caption on the Light model; `formatTranscript` takes the replaced selection and keeps its joins, glues no space inside an open pair of quotes or backticks and spaces whatever starts a word (`$HOME`, `-v`, `*bold*`); a transcript waits (at most 5 s) for an open IME composition in its field; a transcript with no letter or digit is no speech; Settings clears the System Settings error when the button is pressed and shows the newest error; the `native` CI job runs `native-symbols.test.ts` and the README names `bun run vendor:dictation`. Owner gates G0, G1 and G2 are still open.

Round 7 (`docs/plans/agetor-whisper-fix-map-7.md`, Bug Fix step after the seventh review): Escape owners (`data-search-open`, `data-escape-region`, `data-escape-page`) count only inside the field's own layer, so a message search or pipeline editor left open under a dialog or the run panel no longer takes the recording's Escape (R7-M1); no space goes before Arabic, Hindi and other scripts' phrase-ending marks or inside a run of Chinese or Japanese, an open quote's closer right after the caret holds the words with no spaces, and a replaced selection's trailing whitespace is kept (R7-S1, S2); the composition wait runs from the last `compositionupdate` and never replaces a selection when the limit ends it (R7-S3); an Enter with `isComposing` or keyCode 229 never sends, saves, picks or submits, through `lib/ime-key.ts` and a scan test (R7-S4); the three flaky or empty Bun tests are fixed (R7-S5, S6, S7) and `models.ts` checks the folder before it reads the partial file's size (found by the symlink test, R7-N3); the documented test commands run (R7-S8). Owner gates G0, G1 and G2 are still open.

Test Writer after review 8 (test files only, no product change): R8-S1 is closed (the hard-stop test asserts while updates keep arriving, and is red without the timer) and so is R8-N1 (the diff dialog, the `/` menu and the `@` menu, an input method's Enter in both browser shapes). New e2e: the mic from Space, Enter and a bare click, the board search, the language and words from Settings reaching the helper, Cancel then Resume of a download, Remove of a ready model. A mutation sweep over `src/mainview/lib/dictation`, `src/shared/dictation.ts`, `models.ts` and `service.ts` found six tests that could not fail (three in `store.test.ts` called `refreshStatus()` themselves; the task-sink disposer, "field closing mid-retry" and the stall timeout's positive control): all fixed. New unit cases: a sink that throws, a draft write that starts during the composition wait, dismissing another notice with audio kept, retryable and permanent HTTP statuses, a full disk during a write, a backwards `Content-Range`, a cancel during the final rename, the meta size cap, quote spacing. Surviving mutants that were read are redundant guards or cleanup. No product defect was found. Not run: the real-model tests (`AGETOR_DICTATION_TEST_MODEL`), the rest of the e2e suite, the whole unit suite.

Test Loop after review 8 (test files only, no product change). The real-model tests ran with the published `small` file and five `say` clips: 384 pass, 0 skip. They found one outdated test: `build-dictation.test.ts` still expected the helper to live on after a file whisper.cpp refuses, while R5-N8 made it answer `internal` and exit 1. Speed on an M1 Pro with the language on auto, 11 s of speech: about 0.5 s with small, 1.5 s with turbo (G2, on a base M1, is still open); model load 0.4 s and 1.4 s; memory 330 MB and 660 MB; English, Portuguese, Chinese, Spanish and Japanese were each detected correctly. The whole e2e suite (818 tests, 4 workers) had two failures under load, `harness-stack-settings` and `monitor-hold`; both specs pass three times over here and on `main`. Repaired outside dictation: `headless-handoff-launch-settle` (fixed port held by a core left from a killed run), `e2e/fixtures.ts` (waits for the boot gate, not only `/health`), `onboarding.spec.ts` (expected the retired 2 s projects poll), `opencode-subagents` (left running tasks for the next file), `server-auth` (probed the real `codex`), the TUI `Dashboard` stream tests (fixed sleeps). Still red on this Mac and on `main`: `subagent-watcher-tick`, which needs macOS file events that arrive late or not at all here.
