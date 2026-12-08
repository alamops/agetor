# Voice dictation: the helper, the models, the controller and the `dictate` prop

Spec and decisions: [`docs/plans/agetor-whisper.md`](../plans/agetor-whisper.md) (owner decisions D1 to D21 and the spike evidence); this doc is the contract of what shipped. Where the plan and the code differ, the code wins and the difference is listed under [Where the code differs from the plan](#where-the-code-differs-from-the-plan). Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map).

The user speaks into a text field. The Mac turns the speech into text with an open-source model, and no audio leaves the machine. A mic button sits inside the box, or Cmd+D acts on the focused field. Tap to start and tap again to stop, or hold (about 0.5 s or more) to talk and release to stop. The text is inserted at the caret, editable, and never sent.

## Architecture and data flow

Three contexts, each with one job:

| Context | Code | Does | Never does |
|---|---|---|---|
| Webview | `src/mainview/lib/dictation/` (`capture`, `controller`, `insert`, `shortcut`, `store`), `components/dictation/` | records the microphone, holds the audio in memory, decides where the text goes, inserts it | talks to Hugging Face or the helper |
| Core | `src/bun/dictation/` (`service`, `helper`, `models`), the `/dictation` routes in `server.ts` | one helper client and one model manager per core, model downloads, the transcribe slot, settings | touches the microphone, hashes a model, decodes audio |
| Helper | `native/dictation/main.cpp` (`agetor-dictation`, whisper.cpp inside) | hashes and loads the model, finds speech, detects the language, decodes | opens the microphone, a file for writing, or a socket |

```
mic -> getUserMedia (16 kHz AudioContext + AudioWorklet) -> Int16 PCM in memory
    -> POST /dictation/transcribe  (framed body: meta + PCM)        webview -> core
    -> service.transcribe -> helper.warm(model) -> helper.transcribe   core -> helper stdin
    -> { text, language, noSpeech }                                 helper -> core -> webview
    -> insertTranscript (field) | sink.append | POST /tasks/:id/draft/append
```

- **Recording is in the webview** (`capture.ts`): `getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })`, a 16 kHz `AudioContext`, an inline `AudioWorklet` that resamples to 16 kHz mono and hands back blocks, accumulated as `Int16Array`. The mic is released by one `finish()` on every exit (stop, cancel, an ended track, the 10-minute limit, a failed setup). A window with no `getUserMedia`, `AudioContext` or `AudioWorkletNode` is `unsupported`: no mic is rendered.
- **Audio is sent once, when recording stops**, except one early `detect` request (see [Languages](#languages-and-detection)). A transcript is final text only: no partial text appears while speaking.
- **The Agetor.app identity holds the microphone permission**, not the helper. The helper never records, so it needs no entitlement; the webview's capture request is what macOS asks the user about ([Build, signing and release checks](#build-signing-notarization-and-release-checks)).
- **No new event stream.** Model progress is an `AppEvent` `{ type: "dictation_model" }` on the existing app stream; `App.tsx`'s single handler forwards it to `applyDictationModelEvent` in `lib/dictation/store.ts`. At most 4 progress events a second.
- **The core is built without side effects.** `createDictationService` (called once per `startApiServer`) spawns nothing, downloads nothing and reads no disk until a route asks. Both quit paths (`index.ts`, `headless.ts`) call `closeDictation()` from `server.ts`: model downloads stop first (their `.partial` files stay), then the helper's stdin closes so it frees its model and exits.

### The shared contract: `src/shared/dictation.ts`

No runtime imports from either process. It holds `DICTATION_MODELS` (the catalog), `DICTATION_MODEL_BASE`, `DICTATION_LANGUAGES`, `DICTATION_BUILTIN_WORDS`, `DICTATION_LIMITS`, `DictationSettings` and its normalizers, `DictationStatus`, `DictationErrorCode`, `encodeDictationBody` / `decodeDictationBody`, `expectedWords`, `formatTranscript` and `cleanWord`. Extend it rather than fork a copy.

`DICTATION_LIMITS`: 16 kHz, `maxSeconds` 600, `earlyDetectSeconds` 10, `holdMs` 500, `idleUnloadMs` 300 000, `warmEveryMs` 60 000, `maxMetaBytes` 16 384.

**The framed body** (`POST /dictation/transcribe`, `POST /dictation/detect`): a `uint32` little-endian meta length, the meta as UTF-8 JSON (`{ requestId, languageHint, projectWords }`), then the audio as PCM signed 16-bit little-endian. `encodeDictationBody` drops trailing project words until the meta fits 16 KiB. `decodeDictationBody` returns `null` for any malformation and never throws; it also ignores a language hint it doesn't know (`"zz"`, `"auto"`), caps the request id at 128 characters and cleans each project word (`cleanWord`: control characters and runs of space collapsed, cut at 60 code points, lone surrogates replaced by U+FFFD).

**`formatTranscript(raw, kind, before)`**: trims, drops control characters except line breaks (`\r`, U+2028 and U+2029 become `\n`). `title` and `search` also turn line breaks into spaces and drop one final `.` or `。`. Every kind adds one leading space when `before` (the field's text before the caret) ends in something that is neither whitespace nor an opening bracket (`(`, `[`, `{`); an empty field gets none. An empty result stays empty.

## The helper (`agetor-dictation`)

`agetor-dictation --vad <silero-vad.bin>`: a long-lived process built from `native/dictation/main.cpp`, linked statically to whisper.cpp (arm64, deployment target 14.0, Metal library embedded). It never touches the microphone, writes a file, opens a socket or logs a transcript, a word or a path.

### Protocol

stdin: one JSON object per line. `detect` and `transcribe` carry `bytes` and are followed by exactly that many raw PCM bytes (s16le, 16 kHz, mono; at most 32 MiB, else `too-long`). stdout: one JSON line per request, `{"id":…,"ok":true,…}` or `{"id":…,"error":"<code>"}`, and nothing else. Error codes are the `DictationErrorCode` strings: the helper answers `model-missing`, `model-mismatch`, `too-long`, `cancelled`, `bad-request`, `busy` (more than 4 queued), `helper-missing` (the speech-detector file is unusable) and `internal`.

| Command | Result |
|---|---|
| `{id, cmd:"verify", path, bytes, sha256}` | `{id, ok:true}`, or `model-missing` / `model-mismatch` |
| `{id, cmd:"load", path, bytes, sha256}` | opens no-follow, checks size and hash, loads from the same descriptor while hashing again; a second digest that differs frees the model and answers `model-mismatch` |
| `{id, cmd:"detect", bytes}` | `{language}`, or `null` with under 3 s of speech |
| `{id, cmd:"transcribe", bytes, language, words}` | `{text, language, noSpeech}`; `language` is a code or `"auto"` |
| `{id, cmd:"cancel", target}` | `{ok:true, found}`; the target answers `cancelled`; the model stays loaded |
| stdin closes | aborts what runs, frees the model, exits 0 |

A reader thread takes input while one worker thread runs the model, so `cancel` and EOF work at any time. A line the helper can't parse is answered `{"id":null,"error":"bad-request"}` and the helper exits; the client treats that as a lost stream.

Order inside `transcribe`: the speech detector (Silero VAD v6.2.0) runs first; no segment means `noSpeech: true` and nothing else runs; the segments are joined with at most 0.5 s of the original silence between them; for `auto` the helper primes a short window and runs `whisper_lang_auto_detect`; then it decodes with the full 30 s window (`audio_ctx = 0`), `carry_initial_prompt = true` and the expected words as the initial prompt, added in order until 200 tokens or 1100 bytes. A language id past the loaded model's own table is refused (Whisper small has 99 languages, so `yue` is never passed to it).

The decode always uses the full window because a shorter one made Whisper write sentences twice (plan §2.3). Only language detection uses a short window, `min(1500, joinedSeconds × 50 + 256)`.

`AGETOR_DICTATION_TRACE=1` (read by the helper) writes one stderr line per phase (hash, load, vad, detect, decode) with its duration in ms: names and durations only, never audio, text, words or paths. The core starts the helper with `stderr: "ignore"`, so the trace shows only when the helper is run by hand, which is how gate G2 measures it:

```bash
AGETOR_DICTATION_TRACE=1 vendor/dictation/agetor-dictation --vad vendor/dictation/silero-vad.bin
```

### The client (`src/bun/dictation/helper.ts`)

- **Resolution.** `resolveDictationBinary` looks, in order, at the test seam `AGETOR_DICTATION_BIN` ([Test seams](#test-seams-and-how-to-run-the-suites)), then `Contents/Resources/app/bin` of the packaged app, then `vendor/dictation` of a dev checkout. The binary is `agetor-dictation` and `silero-vad.bin` must sit beside it and be readable. Under `NODE_ENV=test` nothing is auto-discovered, so a test run never spawns the real helper as a side effect. No pair found: `status().helper` is `"missing"` and every helper call throws `helper-missing`.
- **One process, started lazily** through `coreSpawn` (disclaimed, `childEnv`-scrubbed environment; no spawn exemption is needed). Two calls at once start one process. Each process has its own session (pending map, write queue, loaded model), so a crash or a model switch never leaks state into the next process.
- **Timeouts**: `load` and `verify` 60 s, `detect` 10 s, `transcribe` 30 s plus one second per second of audio. A request's clock runs only while it is the oldest unanswered one. A timeout kills the process (SIGKILL); the request that timed out fails with `timeout`, the others with `helper-crashed`, and the next call starts a new process.
- **A crash, a stdout EOF, a write error or a `bad-request` line retires the session**: every pending call fails `helper-crashed`. An intentional `unload` or `close` fails what is pending with `cancelled`.
- **Nothing the helper prints is trusted or kept.** A stdout line that is not a JSON object is ignored; stderr is discarded; an error's text is fixed per code.
- **Idle.** Five idle minutes after the last call the client closes the helper's stdin (the helper frees the model and exits) and SIGKILLs it 5 s later if it is still alive. `warm` resets the timer; the webview calls it every 60 s during a recording, so a 10-minute dictation stays loaded. The helper is `unref`ed, so a core that exits closes its stdin and the helper leaves with it.
- **Cancel.** `cancel(id)` for a request still in the write queue settles it without the helper hearing of it. A cancel for an id with no request yet is remembered for 30 s (at most 32 ids), so a transcribe that arrives right after its cancel is refused.

## Models

`DICTATION_MODELS` is the catalog; only a catalog id ever picks a file.

| Id | File | Bytes | Licence | Role |
|---|---|---|---|---|
| `turbo` | `ggml-large-v3-turbo-q5_0.bin` | 574 041 195 | MIT | default, best accuracy |
| `small` | `ggml-small-q5_1.bin` | 190 085 487 | MIT | light option |

Both have the SHA-256 recorded in `src/shared/dictation.ts`, and both come from Hugging Face `ggerganov/whisper.cpp` at the pinned revision in `DICTATION_MODEL_BASE` (a commit, never a branch) and nowhere else, with no fallback host. The Silero speech-detector model (885 098 bytes) is not downloaded: it ships in the app beside the helper, with its hash pinned in `scripts/build-dictation.ts` and checked by `verify-release`.

### Download, verify, pin (`src/bun/dictation/models.ts`)

- **Nothing downloads without a press on Download.** `models.start` is called only by `service.startDownload`, which only `POST /dictation/models/:id/download` calls. Nothing starts a download at import, at boot, at `status()` or after a restart; a restart mid-download leaves the model `partial` and it is never resumed without a click. Without a helper, `startDownload` refuses with `helper-missing` (the download ends in the helper's `verify`).
- **Where.** `<dataDir>/dictation/models/` (mode 0700; each file 0600), `<file>.partial` while downloading. The folders must be plain directories all the way down from the data dir (a symlinked folder is replaced or ignored, never read through); every file is opened with `O_NOFOLLOW` and confirmed regular through its descriptor. Agents can write the data folder, which is why the hash is checked on every load, not only after the download.
- **Space.** Less free space than the bytes still to fetch plus 200 MB is `no-space` before any byte is requested. An unknown free-space reading goes ahead.
- **Transport.** HTTPS only (a custom base may also be plain `http` to this machine). Redirects (Hugging Face redirects to `*.hf.co`) are followed by hand, at most 5, each hop checked. Only a `Range` header is sent: no cookies, no credentials, `Accept-Encoding: identity`. A stall of 30 s with no headers or no body bytes fails the download with `network` and keeps the `.partial`.
- **Resume.** A dropped connection keeps the `.partial`, and Download again resumes it with a `Range` request. A `200` answer to a `Range` request, or a `206` whose `Content-Range` doesn't start where the partial ends (or names another total), starts over once. More bytes than the catalog says stops the download, deletes the `.partial` and reports `model-mismatch`.
- **Verify, then commit.** After the last byte the helper's `verify` decides (a hash over a no-follow descriptor, off the main thread). Match: the folders are re-checked, the old final file is removed and the `.partial` is renamed atomically; `ready`. Mismatch: the `.partial` is deleted and `failed` with `model-mismatch`.
- **Single flight.** Two Download clicks make one download. `cancel` keeps the `.partial` and works during `verifying` too (the result is then discarded). `remove` stops the job and deletes the file and its `.partial`.
- **`ready` means the file exists with the exact size.** The full hash is checked again at every load. On a mismatch at load, `service.warmModel` calls `models.discardCorrupt` (the file is deleted, `removed` is emitted) and the request fails `model-mismatch`, which sends the user back to setup.
- **Events**: `phase` is `downloading`, `verifying`, `ready`, `cancelled`, `removed` or `failed` (with `error`), plus `receivedBytes` and `totalBytes`.

## Languages and detection

`DICTATION_LANGUAGES` is `"auto"` first ("Detect automatically"), then Whisper's language table by English name (about 99 languages). The default is `auto`: the language is detected on each recording. One language can be fixed in Settings. Arabic and Hindi are weak even on the best model (expect more mistakes); `DICTATION_LANGUAGE_NOTE` in `DictationSetup.tsx` says so.

- **Early detection.** With the language on `auto`, once a recording passes 10 s the controller sends those first 10 s to `POST /dictation/detect` once, and uses the answer as `languageHint` for the final request, so detection is already done when the user stops. A failure or a `null` is no hint and never an error the user sees. With under 3 s of speech the helper answers `null`.
- **`effectiveLanguage`** (`service.ts`): a fixed setting wins, then the caller's hint, then `auto`. `detect` never takes the transcribe slot.
- **`yue` and the light model.** `DICTATION_SMALL_UNSUPPORTED_LANGUAGES` is `["yue"]`: the service turns it into `auto` under `small`, and Settings hides it while `small` is chosen. A stale `yue` setting under `small` stays stored (a documented low-impact limit).

**Expected words** (plan D10): `expectedWords(user, project)` is the user's list, then the project's names, then the built-in developer terms, deduplicated case-insensitively keeping the first spelling. The helper adds them in that order until its token budget runs out, so order matters. The user's list holds at most 100 words of 60 characters. A composer passes the project's names (repository folder, branch, base branch, the `@` file names typed so far) through `dictationProjectWords` (`PromptComposer.tsx`: at most 40, opaque ids such as shas and `HEAD` dropped).

## Settings, preferences and routes

### Settings

`DictationSettings = { enabled, model, language, words }`, stored in the generic `preferences` table:

| Key | Value |
|---|---|
| `dictation.enabled` | `"true"` or `"false"` (default on) |
| `dictation.model` | a `DictationModelId` (default `turbo`) |
| `dictation.language` | `"auto"` or a code in `DICTATION_LANGUAGES` |
| `dictation.words` | a JSON array of strings |

A missing or unreadable key reads as its default (`dictationSettingsFromPreferences`). **The keys are app-only**: the only writer is `PUT /dictation/settings`. `PUT /preferences/dictation.*` is refused with `403 { code: "server-managed" }` for every caller, the app included, and `GET /preferences` omits every `dictation.*` key unless the caller is the app, because `dictation.words` can name clients and projects and the CLI token is readable by an agent. The webview reads its settings through `GET /dictation`.

`PUT /dictation/settings` takes a partial patch (`{enabled}`, `{model}`, `{language}`, `{words}`). A field that is present and wrong is a `400 bad-request`, never silently reset. Writes are serialized under one chain and are four sequential preference writes, not one named op (a crash between them could leave a mix; every field is valid on its own). A model switch, and a removal, unload the old model from the helper only once nothing is in flight (`dropStaleModel`): the helper's `unload` fails pending calls with `cancelled`, so it is never done under a transcribe, detect, warm or verify.

### Routes

Every route is `callers: "app"` in `ROUTE_POLICY` (`src/bun/route-policy.ts`) with no `remote` entry: the CLI token gets `403 { code: "desktop-only" }` and a phone gets 403. Only `POST /dictation/open-mic-settings` is flagged `headless501` (it opens System Settings, so a headless core answers 501 with no native bridge). The rest work on a headless core, which is what e2e uses.

| Route | Does |
|---|---|
| `GET /dictation` | `DictationStatus`: `helper` (`ok` or `missing`), the settings, and per model `state` (`absent`, `partial`, `downloading`, `verifying`, `ready`) and `receivedBytes` |
| `PUT /dictation/settings` | validates, stores, returns the status |
| `POST /dictation/models/:id/download` | start or resume |
| `DELETE /dictation/models/:id/download` | cancel, keeping the `.partial` (204) |
| `DELETE /dictation/models/:id` | unload, delete the file and its `.partial` (204) |
| `POST /dictation/warm` | start the helper, load the chosen model, reset the idle timer |
| `POST /dictation/detect` | framed body to `{ language: string \| null }`; any failure is `{ language: null }`; takes no transcribe slot; one at a time |
| `POST /dictation/transcribe` | framed body to `{ text, language, noSpeech }`. Over 20 MB is 413 `too-long`; a second concurrent one is 409 `busy` |
| `DELETE /dictation/transcribe/:requestId` | cancel; an unknown id is 204 |
| `POST /dictation/open-mic-settings` | opens System Settings, Privacy and Security, Microphone |
| `POST /tasks/:id/draft/append` | `{ text }` to the updated task; 404 for a missing task; 413 `too-large` over 256 KB |

- **Failure bodies** are `{ error, code }` with fixed text per `DictationErrorCode` (`dictationFailure` in `service.ts`): `busy` 409, `helper-missing` 503, `helper-crashed` 502, `model-missing` 409, `model-mismatch` 409, `timeout` 504, `cancelled` 409, `too-long` 413, `bad-request` 400, `no-space` 507, `network` 502, `internal` 500. Never a message, transcript, word, id or path. A database-worker failure keeps its own 503 mapping.
- **Transcribe validation.** A frame that doesn't decode, has an odd byte count or holds more than 600 s of audio is `400 bad-request` before the transcribe slot is taken and before the helper is started. A request whose signal is already aborted is refused. An empty recording answers `noSpeech` without a helper. The route opts out of Bun's 255 s idle timeout (`server.timeout(req, 0)`), because a long recording on a loaded machine can decode for longer; `req.signal` aborting (the webview cancelled or went away) cancels the helper request.
- **The slot.** `transcribe` claims its one slot before its first `await`. A transcribe that finds the slot held by a request that is already cancelled waits up to 5 s for it to unwind instead of answering busy; a live one still answers busy.
- **Always warm first.** The service calls `helper.warm(model)` before `transcribe` or `detect`, which don't load a model themselves. A `model-missing` from the helper right after a successful warm is reported as `helper-crashed`, never `model-missing`, so the webview doesn't reopen setup for a model that is ready.
- **Draft append** (`drafts.append`, `src/bun/db-core/ops/backlog-ops.ts`) is one named op in `BEGIN IMMEDIATE`: no draft (or one with no text) becomes the text; a draft with text gets a blank line and the text after it, and keeps its references. Blank text changes nothing. The cap is `DRAFT_TEXT_MAX_LENGTH` (256 KB), the same constant `PUT /tasks/:id/draft` uses. An archived task is allowed, like `PUT`. The result is a bare `Task`, so the badge counts are overlaid like any other Task result.

## Privacy

- **Audio stays in memory.** It lives in the webview's `Int16Array`, in the request body, and on the helper's stdin: never written to storage, never offered as a download, never logged. A recording is limited to 10 minutes; the helper's own cap is 32 MiB of PCM.
- **Nothing in `src/bun/dictation/` calls `console.*`.** An error that leaves those modules carries one `DictationErrorCode`; the text a caller sees is fixed per code. Transcripts and expected words never reach `core.log` or an error body. The helper's stderr is discarded by the spawn.
- **What is in `core.log`**: nothing from dictation. The generic server and worker output the log already holds is unchanged ([security.md](security.md#corelog-contents-and-redaction)).
- **The webview keeps the audio of a failed transcription** in memory behind a Try again notice until retry, dismiss or a new recording. A quit or a window reload loses it.
- **Network.** The helper has no network code. The core talks to Hugging Face only to download a model, only after a press on Download, and checks the SHA-256 before it is ever loaded. See [security.md](security.md#voice-dictation).

## The controller (`src/mainview/lib/dictation/controller.ts`)

One per window. States: `idle`, `starting`, `recording`, `transcribing`. `starting` covers the status check, the macOS permission prompt, opening the mic and waiting for the first audio; the timer starts only when audio arrives. Exactly one session exists at a time, and `finish()` is its single exit: it releases the mic, stops every timer and listener and resets the store, whether the session ended by stop, cancel, error, an ended track or a lost field.

**First click, by state.** `startDictation` consults the status before touching the mic:

| Helper | Chosen model | Result |
|---|---|---|
| status not loaded, load failed | unknown | "Couldn't start dictation", nothing recorded |
| missing | any | "Dictation isn't included in this build." |
| ok | absent, partial, downloading or verifying | the setup panel opens (`requestDictationSetup`); nothing downloads; the mic is not opened |
| ok | ready | the mic opens (macOS asks the first time), recording starts, and the model starts loading (`warm`) |
| ok | ready, permission denied | a notice with an **Open System Settings** button |

**How a recording ends:**

| What happens | Starting | Recording | Transcribing |
|---|---|---|---|
| Tap the mic or Cmd+D again | cancel | stop, transcribe | ignored |
| Release after under 0.5 s | keeps going (tap mode) | keeps going | n/a |
| Release after 0.5 s or more | cancel | stop, transcribe | n/a |
| Escape | cancel | cancel, nothing inserted | cancel, nothing inserted |
| Window loses focus during a hold | cancel | stop, transcribe | continues |
| Window loses focus in tap mode | continues | continues | continues |
| Task switched or run panel closed | cancel | stop, transcribe, deliver to the task | continues, deliver to the task |
| A field with a registered sink disappears | cancel | stop, transcribe, deliver through the sink | continues, deliver through the sink |
| Any other field disappears (a dialog closed) | cancel | cancel with a notice | cancel with a notice |
| 10 minutes reached | n/a | stop, transcribe, with a notice | n/a |
| Microphone unplugged | cancel with a notice | stop, transcribe what was heard | continues |
| No audio 10 s after the mic opened | "Couldn't start dictation" | n/a | n/a |
| Helper crash, timeout, load failure | n/a | keeps recording (the load retries on stop) | a notice with **Try again**; the audio stays in memory |
| A message is sent meanwhile | continues | continues; the text lands in the (empty) box | same |
| App quits, window reloads | lost | lost | lost |

The last minute of a recording shows a countdown. The webview gives a transcription `45 s + the audio's length` before it gives up (the helper's own limit is 30 s plus the length).

**Keyboard** (`shortcut.ts`, one document-level listener installed by `DictationProvider`):

- **Cmd+D** (Ctrl+D off macOS) starts dictation for the focused field only if the field carries `data-dictation-kind` and isn't disabled or read-only; anywhere else it does nothing and is not `preventDefault`ed. Shift, Alt, the other modifier, key repeat and IME composition are ignored. While a recording runs the chord is its stop button from wherever focus is. A held chord's auto-repeats are swallowed so the default action never leaks.
- **A hold ends on the keyup of D or of the modifier.** WebKit sends no `keyup` for a letter while Cmd is held, so the `Meta` keyup is the one that arrives (to be confirmed on a signed build, gate G0).
- **Escape** is taken in the capture phase, before a dialog sees it, only while a recording or transcription is active. The recording UI also carries `data-popover-open=""` with `data-popover-keys="escape-only"`, so `dialog.tsx` yields Escape to it too ([prompt-composer.md](prompt-composer.md)).
- A window `blur` is forwarded to the controller, which applies the hold rule.

**The mic button** (`DictationMic.tsx`): Bottom-right inside the box (inline, last item, for a search box). The label is "Dictate", "Stop dictation" or "Transcribing", and it works with Space, Enter and VoiceOver (a click that follows no pointer press is a tap). A pointer press doesn't take focus from the field. Recording shows a timer and a level meter; reduced motion shows a static level. While a session runs in another field this mic is shown unavailable.

**Notices** (`DictationProvider`): info notices expire after about 6 s, error notices stay until dismissed. Buttons: **Try again**, **Copy**, **Open System Settings**.

### Inserting and delivering

`insertTranscript` (`insert.ts`) formats with `formatTranscript`, inserts at the caret (at the end if the field isn't focused), replaces a selection like typing would, and cuts at `maxLength` (a notice says so). In the focused field it uses `execCommand("insertText")`, so Cmd+Z undoes it and React's `onChange` sees the native `input` event. If that is refused it falls back to `setRangeText` plus a dispatched `input` event. A field that isn't focused gets the fallback without being focused, so a transcript landing late never takes the keyboard from where the user went. The caret is placed before `focus()`, so a slash menu that reads the caret on `focus` sees the insertion point.

**Delivery to a task** (first match wins, in `deliver`):

1. The original field is still on the page and still shows its task: insert at its caret.
2. A registered field sink for the field (`registerSink`), or the run panel shows the task (`registerTaskSink`): `append`.
3. Otherwise wait (up to 10 s) for that task's pending draft writes (`trackDraftWrite`), look at rule 2 again, then `POST /tasks/:id/draft/append`.
4. If the run panel opened that task while the append was running: `sink.adopt(task, text)`. An untouched composer takes the server's draft; one the user has edited keeps its text and gets the transcript added, unless it already contains it.

A task deleted meanwhile (404) or a failed append gives a notice with a **Copy** button; a field closed in the moment between the answer and the delivery does the same. A transcript reaches a task only through `deliverToTask`. The notice "Dictation added to <task title>'s draft" shows when the text went through the server append.

**Sinks.** `registerTaskSink(taskId, { append, adopt })`: the run panel shows this task. `registerSink(sinkId, append)`: a field whose element can vanish (New Task's prompt and title, a backlog edit, a custom answer, a skip or reject reason, the plan editor, the diff composer). Registering again for the same id replaces the old sink; the returned function removes only its own.

## The `dictate` prop

`Textarea`, `Input` and `SearchInput` (`src/mainview/components/ui/`) take an opt-in `dictate?: DictateProp | null`. A field without it renders exactly what it did before and never subscribes to the dictation store; a new field has no mic until someone chooses it, so a secret never gets one by accident.

- `DictateProp` is a field kind (`"prose" | "title" | "search"`) or `DictateOptions`: `{ kind, taskId?, sinkId?, projectWords?, taskTitle? }`. These are the names `DictationTarget` carries.
- **`null` versus `undefined`.** `undefined` renders the bare element; anything else renders the dictated branch. So toggling between `undefined` and a value swaps the component type and **remounts the field**, losing caret, focus, IME composition and the ref. A screen that dictates only some of the time passes `null` for "no mic" (`dictate={cond ? "prose" : null}`): the wrapper and the element stay and only the mic and `data-dictation-kind` go.
- **Wrapper.** A dictated `Textarea` or `Input` sits in a `relative` wrapper `div`. Layout classes that sat on the field and size or place it from outside (`flex-1`, `grow`, `shrink-0`, `h-full`, `min-w-0`, `col-span-*`, `w-*`, margins) go on **`wrapperClassName`**; the field keeps `className` for its own look. `SearchInput` already has a bordered wrapper, and the mic is its last flex item, so its `wrapperClassName` works as before. Run `e2e/launch-layout.spec.ts` and `e2e/task-card-bounds.spec.ts` after moving a class.
- **The mic is not rendered**, and the field carries no `data-dictation-kind`, when dictation is off in Settings, when `navigator.mediaDevices.getUserMedia` doesn't exist, or (no mic) when the field is disabled or read-only. Hiding it removes a sibling and never remounts the field. The textarea gets `pr-10` only while the mic shows, so text never runs under it; a `resize-none` textarea sits the mic lower in the corner, a resizable one keeps its resize grip free.
- **Registry.** Each field's current `DictateOptions` are registered per element (`getDictationFieldOptions`), which is how Cmd+D on a focused field finds its task id, sink id, project words and task title (`dictationTargetFor` in `DictationProvider.tsx`).
- **`DictationMic` reads the store through `useDictationSelector`**, so an idle mic doesn't re-render on another mic's timer tick.
- **Composers.** `PromptComposer` takes `dictation?: { taskId?, sinkId?, taskTitle?, projectWords? } | null` and `textareaWrapperClassName`; it always passes `dictate` as an object or `null`, never `undefined`. See [prompt-composer.md](prompt-composer.md).

## Where the mic is, and where it isn't

The plan's inventory (D5) as shipped. A dictated field always carries `data-dictation-kind`; a few test hooks are `dictation-mic`, `dictation-recording`, `dictation-timer`, `dictation-level`, `dictation-notice`, `dictation-setup`.

| Kind | Where |
|---|---|
| prose | the four `PromptComposer` surfaces (New Task, the run panel's send box, "Work on this with Agetor", Resolve conflicts); run panel: backlog edit, custom answer, skip reason, OpenCode reject reason; `PlanDialog` edit, `DiffDialog` compose box, agent instructions (`AgentProfileFormDialog`), pipeline step instructions (`StepPanel`), human step comment (`HumanStepPanel`), two boxes in `PipelineRunView`, saved prompt text (`SavedPromptsSection`), and the multi-line boxes in `GitHubDialog` except code suggestions |
| title | New Task title, `CreatePrsDialog` titles, `GitHubDialog` titles and one-line descriptions, `PipelineEditor` one-line description |
| search | the board filter (`KanbanFilters`), run panel message search, Worktrees, GitHub, Agents (`AgentProfilesSection`), Select projects |
| no mic | harness environment, bundle JSON, OAuth codes, tokens, branches, paths, numbers, dates, names and labels, picker filters, terminal tabs, and the Settings expected-words box (speaking into the vocabulary list is not wanted) |

- **The inventory is pinned by `src/mainview/dictation-fields.test.ts`**: the exact count of `dictate` props per file and kind, no mic on a secret, number, date, environment, bundle JSON, OAuth code, picker filter or the Settings words box, every text `Textarea` / `Input` / `SearchInput` either dictated or on a named exclusion list, a dictated field's own `className` free of outer-layout utilities (they belong on `wrapperClassName`), and every non-literal `dictate` expression allowlisted. Adding or removing a mic means updating that table and this section together.
- The `GitHubDialog` line-comment box has no mic while "suggest" mode edits code (`dictate={suggestMode ? null : "prose"}`). A cursor ask card whose custom answer is ignored (`cursorIgnoresCustom`) passes `null`.
- `GitHubDialog` milestone titles carry a mic (they read as titles).

## The run panel's sink contract

The full rules are in [run-panel.md](run-panel.md#voice-dictation-sink-contract); in short, `RunPanelBody` registers its task sink for the whole life of the body (`[task.id]`), not only while the composer shows, `append` touches refs and state only, and every whole-draft write goes through `trackDraftWrite` so a server append can wait for it.

## Setup panel and Settings

- **The setup panel** (`DictationSetup.tsx`, mounted by `DictationProvider`) opens on a first click with no usable model. It shows both models with size, a plain description and licence, and a **Download** button; nothing downloads before that press. Closing the panel never cancels a download; progress keeps arriving and the next open shows it. A model row has Download or Resume, progress with Cancel, Verifying, Ready, **Use this model** and **Remove** (with a confirmation).
- **Settings, Dictation** (`DictationSection.tsx`, the seventh Settings section, `SETTINGS_SECTIONS` in `lib/settings-dialog-view.ts`): a switch that shows or hides the mic everywhere (the kill switch; it also turns the Cmd+D chord off), the models (`DictationModelRow`), the language, the expected words (one per line, committed on blur and on unmount while focused, because WebKit may not fire `blur` when a dialog closes), and a link to the macOS microphone settings. Every change is a partial patch, so a change made elsewhere is not overwritten by a stale copy. Removing the model in use needs no special code: the status reloads with it absent and the next press opens the setup panel.
- **Isolation text.** The permission-isolation warning in Settings → General and the native "Permission isolation is off" dialog (`confirmKeepOff` in `index.ts`) both say that with isolation off, agents run with Agetor's macOS permissions "including the microphone if you allowed it".

## Build, signing, notarization and release checks

- **Build.** `bun run vendor:dictation` (`scripts/build-dictation.ts`) fetches whisper.cpp v1.9.6 by commit (`96ec4d9823e9d0211944172da35f9f29134af990`, `git rev-parse HEAD` is checked against the pin), builds `native/dictation/` with cmake for arm64 (deployment target 14.0, Metal embedded, `-DGGML_NATIVE=OFF` so a binary built on an M4 runs on an M1, `-ffile-prefix-map` so no build path ships), copies the Silero VAD model out of the same checkout and checks its hash, strips and signs, then verifies the result (arm64, `minos` 14.0, only system libraries, the Metal library embedded, no `/Users/`, `/private/` or home path in the binary). It writes `vendor/dictation/{agetor-dictation, silero-vad.bin, LICENSES.txt, .build-stamp}`. The checkout and cmake build tree live in `.cache/dictation-build` (gitignored, never shipped), deliberately not under `vendor/`, because `verify-vendor-signing` treats every Mach-O under `vendor/` as a code object that must be signed.
- **The stamp** (`.build-stamp`) records the signing identity, the whisper.cpp commit, the VAD hash and a hash of every input that shapes the binary (`main.cpp`, its `CMakeLists.txt`, `LICENSES.txt`, the build arguments). A matching stamp and a helper that still verifies skip the build, so cmake isn't needed for a second run. The stamp file ships in the app next to the helper (the whole `vendor/dictation` folder is copied).
- **cmake.** From `AGETOR_CMAKE_BIN` or `PATH`. Missing in a release build (`AGETOR_RELEASE_BUILD=1`, set by the `build*` scripts) the build fails and says `brew install cmake`. Missing in a local build it warns, leaves `vendor/dictation` as it is (empty on a first run) and exits 0. `vendor:dictation` runs in all three build chains (`build:steps`, `build:canary:steps`, `build:stable:steps`) before `verify:vendor`.
- **`bun run dev` in a checkout that never built the helper.** `scripts/build-daemon-bundle.ts` (the `preBuild` hook) creates an empty `vendor/dictation`, because `electrobun dev` aborts when a `build.copy` source is missing. An empty folder ships no helper: the app then reports "Dictation isn't included in this build." Never run for `--out` builds.
- **Signing.** Electrobun never signs `Contents/Resources/app/bin`, so the signature applied by `build-dictation.ts` (Developer ID, hardened runtime, secure timestamp; ad-hoc locally) is the one that ships. The helper needs no entitlements. `verify-vendor-signing.ts` knows the `dictation` owner and, for a release (`requireDeveloperId`), fails when `vendor/dictation/agetor-dictation` is missing.
- **The microphone entitlement.** `electrobun.config.ts` sets `com.apple.security.device.audio-input` to the boolean `true` under `build.mac.entitlements`. It must stay a boolean: Electrobun signs a string entitlement as a string, which macOS may refuse. `true` makes Electrobun write a generic `NSMicrophoneUsageDescription`, so the `postBuild` hook (the inner app, before it is signed) and the `postWrap` hook (the wrapper app, before it is signed, because the wrapper's plist is written from a string built before any hook ran) both run `scripts/patch-dictation-plist.ts`, which sets, in each Info.plist, `NSMicrophoneUsageDescription` = "Agetor uses the microphone when you dictate into a text field. Audio stays on this Mac." and `LSMinimumSystemVersion` = 14.0, and reads both back. A hook that exits non-zero fails the build, and so does a missing plist. Every Mach-O in `Contents/MacOS` gets the app's entitlements, so `agetor-login-item` gets this one too. An entitlement alone grants nothing: macOS still asks the user.
- **`scripts/verify-release.ts`** fails when any of these is wrong: the helper is missing, its signature (valid, Developer ID, hardened runtime, timestamp, team), architecture (`arm64`) or minimum OS (14.0 or older), a build path in the helper, the VAD file's SHA-256, a missing or empty `LICENSES.txt`, the entitlement (boolean true) on the app, the login item and the wrapper, the permission text and `LSMinimumSystemVersion` in the inner and the wrapper Info.plist, or a seam name in the shipped JavaScript (`RELEASE_FORBIDDEN_STRINGS` now holds `AGETOR_DICTATION_BIN` and `AGETOR_DICTATION_MODEL_BASE`). It fails closed: an unreadable signature or entitlement is a failed check.
- **Requirements.** macOS 14 or later (the helper and the app's native wrapper are built for it); Apple silicon. Building a release needs cmake.
- **Licences.** `LICENSES.txt` ships with the helper: whisper.cpp and ggml (MIT), the YaRN rotary code in ggml (MIT), OpenAI Whisper (MIT, model architecture and weights) and Silero VAD v6.2.0 (MIT, ggml conversion from whisper.cpp).

## Test seams and how to run the suites

| Variable | Effect |
|---|---|
| `AGETOR_DICTATION_BIN` | the helper executable (a stub in tests). `silero-vad.bin` must be readable beside it. A seam that points nowhere reads as "missing", never a fall-through to the real helper |
| `AGETOR_DICTATION_MODEL_BASE` | replaces `DICTATION_MODEL_BASE`. Must be `https`, or plain `http` to `localhost`, `127.0.0.1` or `[::1]`; anything else fails the download with `internal` and is never replaced by the real host |
| `AGETOR_DICTATION_TEST_MODEL`, `AGETOR_DICTATION_TEST_CLIPS`, `AGETOR_DICTATION_TEST_HELPER` | test inputs read only by the native helper suite (`scripts/build-dictation.test.ts`), not seams in `src/`: the path of a real ggml model, a folder of raw clips (`pt.pcm`, `en.pcm`, `zh.pcm`, `short.pcm`: s16le, 16 kHz, mono), and another build of the helper to test (a `--out` build, or a deliberately broken copy). Unset, the real-model half prints a loud skip, and so does a checkout whose helper was never built |
| `AGETOR_DICTATION_TRACE` | read by the helper: phase timings on stderr ([The helper](#the-helper-agetor-dictation)) |
| `AGETOR_CMAKE_BIN` | the cmake `build-dictation.ts` uses |

The first two are guarded **inline** exactly like the Companion's seams (`!(typeof __AGETOR_RELEASE_BUILD__ !== "undefined" && __AGETOR_RELEASE_BUILD__) && remoteSeamsAllowed(env) && env.AGETOR_… ` in `helper.ts` and `models.ts`): honored only outside a release build and only under `NODE_ENV=test` or `AGETOR_E2E_HARNESS_SEAMS=1`. A release bundle holds neither the branch nor the variable name, and `verify-release` greps for them ([testing-seams.md](testing-seams.md)). Never read these variables outside that guard.

Other seams, all in the webview or the core modules: `__setControllerDepsForTests({ now, setTimeout, clearTimeout, randomId })` and `__resetControllerForTests()` (which also clears sinks, pending writes and kept audio), `setCaptureFactory(fn)` in `capture.ts`, `__setDictationApiForTests(api)` and `__resetDictationStoreForTests()` in `store.ts`, and the injectable `binPath`, `vadPath`, `env`, `now` and `idleUnloadMs` of `DictationHelper` and the `base`, `fetchImpl`, `freeBytes`, `now` and `catalog` of `createDictationModels`.

**Running the suites** (put `~/.bun/bin` and a Node 24.22.3 first on `PATH`; one Playwright run at a time):

```bash
bun test src/shared/dictation.test.ts src/bun/dictation        # unit and integration (stub helper)
bun test src/mainview/lib/dictation src/mainview/dictation-fields.test.ts   # controller, capture, insertion, store, the field guard
bun test scripts/build-dictation.test.ts                       # the build script's helpers, and the helper itself once `bun run vendor:dictation` built it (needs cmake)
AGETOR_DICTATION_TEST_MODEL=/path/to/ggml-small-q5_1.bin AGETOR_DICTATION_TEST_CLIPS=/path/to/clips bun test scripts/build-dictation.test.ts   # plus the real-model half
bun node_modules/@playwright/test/cli.js test e2e/dictation.spec.ts   # e2e: stub helper, local model server, fake getUserMedia
bun run check
```

The e2e backend (`e2e/fixtures.ts`, exposed as `backend.dictation`) sets `AGETOR_DICTATION_BIN` to a two-line wrapper beside a dummy `silero-vad.bin` that runs the stub helper `e2e/dictation-stub-helper.ts` (a deterministic stand-in speaking the real wire protocol, steered per request by a `ctl.json` and logging each request to `requests.jsonl`), and `AGETOR_DICTATION_MODEL_BASE` to a local server the `fakeHuggingFace` fixture runs with small files that the stub's `verify` accepts. `page.addInitScript` replaces `getUserMedia` with an oscillator: no microphone, no network, no credentials. The unit suites use `src/bun/fixtures/dictation/stub-helper.ts` the same way. Then run `launch-layout`, `backlog-collapse`, `at-file-autocomplete`, `identifier-inputs` and `task-card-bounds`, since a dictated field gets a wrapper `div`.

**Owner gates not run by the implementation.** They need the owner's Mac and Developer ID, and an unattended run records them as skipped, never as passed:

| Gate | What | Pass |
|---|---|---|
| G0 | a signed, notarized canary from a throwaway commit that records 3 s and logs the result. Never merged | our permission text shows, the audio isn't silent, the grant survives a restart, the Cmd+D release is seen (also confirms `navigator.mediaDevices` and `AudioWorklet` on `views://`, that `resume()` completes without a user gesture, and that a 16 kHz context accepts the mic) |
| G1 | the owner dictates in Portuguese and English, with code terms, in a signed test build, before the public release | the owner says yes |
| G2 | 10 recordings of 15 s on a base M1, turbo loaded, language on auto (use `AGETOR_DICTATION_TRACE=1` on the helper for the phase split) | median from stop to text is 3 s or less |

Don't cut a public release before G1.

## Known limits

- **The 3 s target is not proven on a base M1.** Measured on an M1 Pro under load: language detection about 0.5 s and decode about 1.1 s for a 12 to 18 s clip. The base-M1 figure is an estimate (about 3.2 s without early detection, about 2.2 s with it) until G2.
- **A model loads in 1 to 10 s** (warm about 1 s, cold 3 to 10 s), so loading starts when recording starts. The helper holds about 730 MB with turbo loaded and unloads after 5 idle minutes; the light model uses about 450 MB.
- **Arabic and Hindi** are weak even on turbo.
- **Whisper can mishear or invent words** in real use. The speech detector stops invented text on silence, expected words help with names, and the user reviews the text before sending; there is no AI rewriting.
- **A Bluetooth headset** can drop to call quality or start slowly; the timer starts only when audio arrives.
- **Dev builds on `localhost:5173`** add Electrobun's own permission alert on top of the macOS prompt. The packaged `views://` build shows only the macOS prompt.
- **Microphone exposure** ([security.md](security.md#voice-dictation)): once the user allows Agetor, a terminal tab, and with permission isolation off every agent and background program, can use the grant.
- **Settings write** is four sequential preference writes under a lock, not one named op, and two concurrent `PUT /dictation/settings` calls can resolve out of order in the webview.
- **Known low-impact UI limits**: the recording pill covers the border of `h-7` inputs, and each mic is a Tab stop.
- **Out of scope** by owner decision: speech translation, dictation into other apps, audio files, voice commands, the CLI and TUI, the phone Companion, live text while speaking, auto-send, AI clean-up, Linux and Windows.

## Where the code differs from the plan

The plan (`docs/plans/agetor-whisper.md`) is the design history; these are the places the shipped code is more specific or different:

- `PUT /preferences/dictation.*` is refused with `403 server-managed` for **every** caller, the app included (the plan said the CLI token). `GET /preferences` hides `dictation.*` from every caller but the app.
- The "Dictation added to <task title>'s draft" notice shows only when the text went through the server append. A field insert, and an append through a registered sink (the run panel showing the task), show no notice.
- The free-space check counts the bytes still to download (a resumed `.partial` counts as received), not the whole model size.
- The helper's `cancel` answers `{ok:true, found}`; the plan's table showed the target's answer only.
- `AGETOR_DICTATION_TRACE` output goes to the helper's stderr, which the core discards; it is visible only when the helper is run by hand.
- A transcribe that finds the previous one already cancelled waits up to 5 s for it to unwind instead of answering `busy`; a live one still answers `busy`.
- `AGETOR_DICTATION_TEST_MODEL` is test input for the native suite, not a runtime seam in `src/`.
