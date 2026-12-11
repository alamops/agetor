# Investigation — Voice dictation in Agetor's text fields

| Field | Value |
| --- | --- |
| Date | 2026-12-06 |
| Change | Let the user speak into Agetor's text fields, transcribed on the Mac by an open-source, multilingual, lightweight engine that ships with Agetor. Informs the owner grill, then the plan. |
| Agents | 2 codebase, 2 web, plus inline spikes |
| Flags | none |

Contract: the pipeline task text is the only spec. "Include the audio input transcription to the text fields in Agetor. An option that is open source, but it must be the best one out there that supports multiple languages from the users and also be lightweight since it will come installed with Agetor."

## 0. What matters most

1. **No open model is small, accurate in pt-BR and strong in zh/ja/hi/ar all at once.** The owner has to choose the trade-off.
2. **whisper.cpp is the recommended runtime.** One 6.9 MB helper (1.6 MB gzipped) runs both Whisper and Parakeet.
3. **Code jargon favors Whisper.** It accepts a vocabulary hint; whisper.cpp's Parakeet API has none. With a hint, both Whisper sizes got nearly every term right in our three jargon clips.
4. **Bundling a model costs every user its full size on every update.** The update is 22 MB today.
5. **Webview recording would put the microphone grant on Agetor.app**, and in-app terminal tabs would be expected to inherit it.

**Recommendation:** bundle the helper and download the model on first use. Default to Whisper large-v3-turbo q5_0 with the language set, a vocabulary hint and voice-activity detection. If the model must be inside the app, choose between Whisper small (about 99 languages, takes hints) and Parakeet Redux (25 European languages, faster, no hints).

## 1. What we know

### Packaging and updates
- v1.2.4: update archive 22.2 MB, DMG 23.3 MB. Installed app (v1.2.3): 91 MB.
- `generatePatch: false` in `electrobun.config.ts`, and updates download automatically (`src/bun/updater.ts:13,89-93`). Five releases shipped in 25 days.
- A helper goes in `native/<x>/` with `scripts/build-<x>.ts`, a `vendor:<x>` script in all three build chains, a `build.copy` entry to `bin`, an `OWNERS` line in `scripts/verify-vendor-signing.ts` and a layout check in `scripts/verify-release.ts`. Our script signs it; Electrobun does not sign `Resources/app/bin`. Closest precedent: `scripts/build-disclaim.ts`.
- Set a deployment target. The app's effective floor is macOS 14.0 (native wrapper); there is no `LSMinimumSystemVersion`.
- Lessons: an ad-hoc-signed helper failed notarization (#231); Homebrew-built libraries carry build-machine paths (#298).
- **Entitlement trap** (Electrobun 1.18.1 `src/cli/index.ts:1739-1758, 4823-4830`): a custom usage string for `com.apple.security.device.audio-input` is also signed as a string value, not `true`. Whether macOS accepts that is untested. Dev builds are not codesigned, so this needs a signed canary.
- The app ships no microphone entitlement or usage string today.

### Microphone and macOS permissions
- Electrobun 1.18.1 auto-grants `views://` capture requests (`nativeWrapper.mm:2370-2443`), so production should show only the macOS prompt. Dev on `localhost:5173` adds Electrobun's own alert.
- Terminal tabs deliberately keep Agetor's identity (`src/bun/terminals.ts:330`, owner decision D8). Agents are disclaimed by default, but not when the disclaim switch is off.
- Reports from other projects: a signed helper nested in the app is attributed to the parent app ([agent-orchestrator #7732](https://github.com/OrchestratorInc/agent-orchestrator/pull/7732)); one outside the bundle gets its own prompt ([AgentDeck #546](https://github.com/puritysb/AgentDeck/pull/546)).
- Native capture should use AUHAL, not AVAudioEngine, and prefer the built-in mic over Bluetooth, which can take seconds to start.

### Text fields
- **Prose, main:** the four `PromptComposer` surfaces: New Task, RunPanel send box, issue dialog, resolve-conflicts dialog.
- **Prose, other:** backlog edit, diff compose, ask answers, skip/reject reasons, agent and pipeline-step instructions, human-step comment, pipeline advance text, saved prompts, GitHub bodies and comments.
- **Exclude:** secrets, identifiers, numbers, JSON, search. `IDENTIFIER_INPUT_PROPS` marks most identifiers, not all.
- xterm has no value to splice and needs its own path. The TUI composer is out of scope by default.
- Reuse `src/mainview/lib/textarea-insert.ts`. Place the caret before focusing, or the slash menu opens.
- Suggested place: bottom-right inside the textarea wrapper. `e2e/launch-layout.spec.ts:100` rules out sharing the launch picker row.
- Guard late results: compare the captured task id with `currentTaskIdRef` (RunPanel is one long-lived instance). `maxLength` does not limit programmatic values.
- While recording, carry `data-popover-open=""` with `data-popover-keys="escape-only"` inside the dialog panel so Escape cancels.
- Cmd+D and Cmd+Shift+D are free.

### Rules that apply
- Every route needs a `ROUTE_POLICY` entry. Make all `/dictation/*` routes app-only, and avoid `headless501` so e2e can cover them.
- Spawn through `coreSpawn`. A helper that only receives audio bytes needs no exemption.
- No inference or whole-file hashing on the main thread. No new event stream: report progress as an `AppEvent`, like `clone_progress`.
- `PUT /preferences/:key` is `app+cli`, so agents can write it. Store a catalog id, never a model path or URL.
- Don't reuse `/attachments` for audio: it writes to disk.
- Agetor never adds its own text to a message, so insert only the transcript.

### Runtime and trust shape
- The packaged webview always talks to the app's own core. Template for the helper: `RealKeyHelper` (`src/bun/remote/key-helper.ts`), adding idle shutdown and exit on stdin EOF.
- The data directory is agent-writable: verify a pinned SHA-256 before loading a model, not only after download.

## 2. What we proved

Error % on FLEURS human speech, 20 clips per language (WER; CER for zh/ja/ko), language auto-detected. M1 Pro, macOS 26.6.2, whisper.cpp v1.9.6 on Metal.

| Model | Size | pt | en | es | fr | de | it | ru | zh | ja | ko | ar | hi | Median s | RAM MB |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Whisper base q5_1 | 60 MB | 17.2 | 14.6 | 9.7 | 32.6 | 20.3 | 25.1 | 23.6 | 36.8 | 23.6 | 13.0 | 53.7 | 102.9 | 0.25 | 219 |
| Parakeet Redux q2 | 186 MB | 6.0 | 9.9 | 4.2 | 11.1 | 5.8 | 6.9 | 12.3 | – | – | – | – | – | 0.18 | 290 |
| Whisper small q5_1 | 190 MB | 7.1 | 11.3 | 5.7 | 14.5 | 9.8 | 14.4 | 14.4 | 21.8 | 12.9 | 4.5 | 35.6 | 67.4 | 0.71 | 447 |
| Parakeet v3 q4_0 | 356 MB | 4.9 | 8.7 | 2.6 | 7.7 | 3.6 | 5.6 | 9.4 | – | – | – | – | – | 0.24 | 451 |
| Whisper turbo q5_0 | 574 MB | 4.0 | 8.3 | 2.2 | 8.0 | 3.3 | 5.6 | 7.3 | 8.8 | 4.3 | 2.1 | 19.6 | 39.4 | 2.38 | 730 |

Read this as a ranking, not absolute numbers: samples are small, the normalizer is not tuned for hi/ar, and the machine was heavily loaded at a level that varied between runs, so timings are not strictly comparable. Turbo took about 1 s per short clip when run later.

| Question | Verdict | Evidence |
|---|---|---|
| Can one small binary run both engines? | Yes | Static arm64 build, 6.9 MB, system libraries only |
| Does Parakeet Redux run in whisper.cpp? | Yes, with a 5-line loader patch | 264 ternary tensors map to ggml `Q2_0`; the rest are `Q4_0` |
| Does a vocabulary hint fix code terms? | Yes for Whisper, in an optimistic test | "useTaskLaunch", "pull request", "endpoint", "tmux" became correct. The hint listed the same terms as the clips, and the clips were synthetic speech |
| How does Redux handle pt-BR with English terms? | Poorly | "pull request no GitHub" became "pulo recueste no git rabi" (synthetic speech) |
| What happens on silence and noise? | Whisper invents text; Redux returned nothing | Whisper small: "[Música]"; turbo: "E aí". Whisper needs voice-activity detection |
| What does Redux do with an unsupported language? | Writes nonsense, no error | One Japanese clip became Portuguese-like text |
| Do mic APIs exist on `views://`? | Yes, by feature detection only | Secure context, `getUserMedia`, 16 kHz AudioContext, blob AudioWorklet. Nothing was recorded |
| Can inserted text be undone? | Yes in a plain textarea | `execCommand("insertText")` then undo. Not tested with React |

The Redux patch, in `parakeet.cpp`: when the file type is `Q2_0`, use `Q4_0` for the pre-encode output, prediction and joint weights. Helper gotcha: free the model context before exit, or ggml aborts.

**Not benchmarked:** Parakeet Ultra (486 MB) and Rumble-2-Flash (445 MB). The session's permission check denied a command that would download and run third-party prebuilt runtimes.

**Ruled out from published data:** TranscribePsy-250M (weaker pt, European only), Nemotron 3.5 Transcribe (20 GB+), Moonshine and SenseVoice (no Portuguese), Canary 180m (no Portuguese). Apple's SpeechTranscriber supports pt-BR at zero size but is closed source and needs macOS 26.

**Licences:** whisper.cpp and Whisper turbo are MIT, Whisper small is Apache-2.0, Parakeet v3 and Redux are CC-BY-4.0 (credit required). All allow bundling.

## 3. What we're assuming

- Real pt-BR speech with code terms behaves like our synthetic clips. If not, the default model may change.
- A microphone grant on Agetor.app is inherited by terminal tabs. Inferred from the macOS responsibility model, not tested.
- A helper outside the bundle keeps its grant across updates signed by the same team. Untested.
- A local program might relaunch Agetor's launcher with `BUN_OPTIONS` and use its grant. Untested; if true, disclaiming agents does not protect the microphone.

## 4. What we must ask the owner

1. Must the model be inside the app (about +190 MB on every update), or is a one-time download on first use fine? Recommended: download.
2. Which languages must work well on day one? zh/ja/ko/hi/ar point to Whisper turbo.
3. Who owns the microphone permission: Agetor.app (simpler) or a separate helper app outside the bundle (isolated, more work)? Or should terminal tabs stop using Agetor's identity, reversing D8?
4. Can you record a few real pt-BR samples with code terms before the model is fixed?
5. One model for everyone, or turbo plus a small fast option?
6. Where are models hosted: Hugging Face, or a fixed GitHub release tag?
7. Which fields in v1: the four composers, all prose fields, or titles and the terminal too?
8. Click to toggle, hold to talk, or both? Is Cmd+D fine?
9. Insert for review only (recommended), or also auto-send?
10. Final text on stop (recommended), or live partial text?
11. If the user switches tasks mid-transcription: discard, or add to the original task's draft?
12. Is the mic visible before a model is installed, or only after enabling dictation in Settings?
13. Can audio stay in memory only?
14. Is macOS 14 the official minimum?

## 5. Completeness inventory

- **Wire into:** `server.ts` routes, `ROUTE_POLICY`, quit hooks (`src/bun/index.ts:738`, `src/bun/headless.ts:163`), `AppEvent` in `src/shared/types.ts`, `subscribeAppEvents` in `App.tsx`, `SettingsDialog`, package.json build chains, `electrobun.config.ts`.
- **Tests that pin behavior:** `route-policy.test.ts`, `route-policy-remote.test.ts`, `core-spawn-allowlist.test.ts`, `launch-style-guard.test.ts`, `launch-layout`, `backlog-collapse`, `at-file-autocomplete` and `identifier-inputs` specs.
- **Existing data to migrate:** none.
- **Docs to update:** README (Features, the permissions and network-use claims, Acknowledgements), `security.md`, `prompt-composer.md`, `run-panel.md`, `task-launch-ui.md`, a new `docs/architecture/dictation.md` and its CLAUDE.md row. Ship engine and model licences.
- **Orphaned by the change:** nothing.

## 6. Runnability

- **Start:** `bun install`, then `bun run dev:hmr` (port 4318, `~/.agetor-dev`).
- **Gate:** `bun run check`.
- **E2E:** Playwright with a headless backend per worker, `bun node_modules/@playwright/test/cli.js test`, local only. Stub the helper through an env override; stub `getUserMedia` with `page.addInitScript` if capture is in the webview. WebKit runs only the specs listed in `playwright.config.ts`.
- CI never builds or signs the app, so microphone behavior needs manual QA on a signed canary.

## 7. Risks and blast radius

- A microphone grant reachable by agents or terminal tabs.
- A model download is a new network call, against README's "minimal network use" list.
- There is no existing runtime code for a checksummed, resumable download.
- A warm turbo model holds about 730 MB of RAM, so idle shutdown matters.
- Parakeet Redux would mean carrying a whisper.cpp patch and hosting our own converted file.
