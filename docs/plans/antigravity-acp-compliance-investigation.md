# Investigation — Antigravity ACP compliance

| Field | Value |
| --- | --- |
| Date | 2026-11-27 |
| Change | Replace the `agy -p` tmux driver with a per-turn `agy acp` child, and on a personal Google login allow only person-typed prompts, no auto-approved permissions and Gemini models only (spec R1–R7). This brief informs the grill and the plan. |
| Agents | none (pipeline step: no sub-agents). Inline reading, read-only SQLite queries, static string analysis of the installed `agy` 1.5.18 binary, 2 web searches |
| Flags | none. No live spike was run: the spec says S1–S5 are run "by a person by hand … or on an API key, never an agent". This machine has no `GEMINI_API_KEY`. |

## 1. What we know

### Contract
- **Outside the repo**: the spec is the claude.ai doc `https://claude.ai/artifact/CUVuvkg9zt6VoQgti8w1Sd` ("Antigravity ACP Compliance Spec", rev 10, 2026-11-27). The plan must copy it into the repo (for example `docs/specs/antigravity-acp-compliance.md`), because a reviewer can't check code against a doc they can't open.
- The spec was written against `1c7949d2`. **#320 (`10ae0114`) landed after it** and changed several of its premises (§1.2).
- Fleet knowledge: `9d35501f` (owner rule: never check Antigravity quota) and `a62b5d7e` (Google terms research, links this spec).

### 1.2 What #320 changed under the spec
- **Migration 094 is taken**: `src/bun/migrations/094_normalize_antigravity_efforts.sql`. The spec's `094_antigravity_acp.sql` must become **095**.
- **Models are now base id + effort**, not flat suffixed ids. `ANTIGRAVITY_MODEL_SPECS` (`src/shared/types.ts:4320-4381`) has **7 base rows**: 4 Gemini (`gemini-4-argon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`) and 3 non-Gemini (`claude-opus-5-5`, `claude-sonnet-5-5`, `gpt-oss-120b`). The spec's counts ("drops the six claude-* rows and gpt-oss-120b-medium", "keeps the 11 Gemini rows") describe the pre-#320 flat list.
- `DEFAULT_MODEL.antigravity = "gemini-3.8-flash"` plus `DEFAULT_EFFORT.antigravity = "high"` (`types.ts:3653`, `:3708`), composed to `gemini-3.8-flash-high` by `antigravityModelArg` (`types.ts:4391`).
- A new shared module `src/shared/antigravity-catalog.ts` (`parseAntigravityModelList`, `normalizeAntigravityDiscovered`) is not in the spec's file list.
- `AntigravityTextCoalescer` (`src/bun/antigravity-tmux.ts:158`) already folds deltas into one `assistant` row per step. Antigravity is still listed in `HANDOFF_DELTA_STREAM_KINDS` (`src/shared/pipeline.ts:1026`).
- A migration that nulls a Claude `model` must also decide the row's `effort`: after 094, a Claude row is `model = claude-opus-5-5, effort = high`.

### 1.3 Today's driver and its seams
- `buildCommand` antigravity branch: `src/bun/agents.ts:914-952`. It emits `--output-format stream-json --model <id>`, then `--dangerously-skip-permissions` (auto), `--mode plan`, or `--mode accept-edits` (ask), then `--conversation <id>`, `AGETOR_ANTIGRAVITY_ARGS`, and `-p`.
- `spawnAgent` antigravity branch: `agents.ts:4569-4588`, with a fake path (`AGETOR_ANTIGRAVITY_DRIVER=fake` → generic `makeFakeAgent`).
- Home isolation: `harnessEnv` sets `HOME = harness.home` (`agents.ts:533`). User `harness.env` wins over home-derived vars (`agents.ts:569-573`). `childEnv` inherits all of `process.env` minus the scrubbed keys (`src/bun/core-spawn.ts:49-62`).
- `extraDirectories` are emitted only for claude-code, codex and copilot (`agents.ts:155-161`, `:765`, `:1121`, `:1211`). **Antigravity gets no `--add-dir` today.** `docs/architecture/multi-repo-tasks.md:250` says so.
- Exports of `antigravity-tmux.ts` and their callers: `reattachAntigravitySession` (`orchestrator.ts:1659`), `dropAntigravitySession` (`orchestrator.ts:7303`, `:13958`, `:14830`) and `spawnAntigravityViaTmux` (`agents.ts:43`, `:4577`).
- Follow-ups: `antigravityTurnQueue`, `sendAntigravityTurn`, `spawnAntigravityTurnNow` and `drainAntigravityQueue` (`orchestrator.ts:10264-10414`). Resume reads `antigravity_session_id` (`orchestrator.ts:10316`).
- Boot reattach list includes antigravity (`orchestrator.ts:1602`, `:1658-1665`).

### 1.4 The ACP template drivers
- **cursor** (`src/bun/cursor-acp.ts`, 852 lines) is the simple shape. It sends `initialize`, then `session/load` or `session/new`, `session/set_config_option {configId:"model"}`, `session/set_mode` (plan/ask only), and `session/prompt` (`cursor-acp.ts:767-815`). It drops replayed lines until the load result. It **auto-answers `session/request_permission` with `allow-once`, with no card** (`cursor-acp.ts:12-15`).
- **fx** (`src/bun/fx-acp.ts`, 3572 lines) uses **permission cards** (`fx-acp.ts:1277-1380`). It tries `session/resume` and falls back to `session/load` (`:3046`, `:3108`). Its card flow is `registerFxPermission` / `answerFxPermission` (`src/bun/interactions.ts:1030-1090`).
- Both drivers send `clientInfo: { name: "agetor", version: "0" }`.
- **The fx card is already generic**: `FxPermissionRequest.harness?: "fx" | "opencode"` (`interactions.ts:346-349`). OpenCode reuses it, and so do the route `POST /fx-permissions/:id/answer` (`server.ts:8574-8636`), the webview `FxPermissionCard` (`RunPanel.tsx:6680`, `:9890`) and the TUI (`src/cli/tui/AnswerOverlay.tsx`, `src/cli/answer-logic.ts`). Adding `"antigravity"` is the natural route, and **needs no new route**, as the spec says.

### 1.5 `agy` 1.5.18, read statically
`agy --version` → `1.5.18`, a 229 MB arm64 Mach-O at `~/.local/bin/agy`. Evidence comes from `strings` on the binary, its embedded changelog, and `agy --help` / `agy acp --help`, which parse flags only. **`agy acp` itself was never run.**
- **`agy acp --help`** lists `--add-dir`, `--agent`, `--dangerously-skip-permissions`, `--disable-telemetry`, `--login`, `--process-per-session`, `--sandbox` and `--stdio`, plus the internal flags the spec bans: `--cloud_code_endpoint`, `--override_user_agent_name`, `--use_stubby_auth`, `--is_google3_workspace` and `--worker`.
- **ACP handlers exist** (Go symbols under `jetski/cli/acp/server`): `handleSessionNew`, `handleSessionLoad`, `handleSessionList`, `handleSessionClose`, `handleSessionPrompt`, `handleSessionCancel`, `handleSessionSetMode`, `handleSessionSetModel`, `handleSessionSetConfigOption`, `requestPermissionFromClient`, `askQuestionWithForm` and `askQuestionInChat`. The JSON tags `modeId`, `modelId`, `configId`, `currentValue`, `currentModelId`, `availableModes`, `availableModels` and `configOptions` are present.
- **Session updates** agy can send: agent message chunks, thought chunks, tool calls and tool call updates, plan updates, current mode, config option, available commands, session info, user message chunks, and **`usage_update`**, which reports context-window usage (1.5.8).
- **Modes**, from the changelog:
  - 1.5.0 added `default`, `accept-edits` and `plan`.
  - **1.5.4 added a native ACP `auto` mode.** It "approves edits inside the workspace and runs commands in the terminal sandbox, and still asks before commands that would leave the sandbox unless Auto mode's review clears them". This is a different thing from `--dangerously-skip-permissions`.
  - 1.5.4 also keeps the mode across a reload or resume.
- **Models**:
  - 1.5.0: "each session keeping its own model and thinking level". `setActiveThoughtLevel` exists, so effort may be a separate ACP option rather than a suffixed id.
  - **1.5.1: "Changed `agy acp` to offer every model available to your account to every ACP client, where previously only a fixed list of editors were offered models other than Gemini."**
- **Resume**:
  - 1.5.0: `session/resume` restores without replaying history.
  - 1.5.15: `session/load` now finishes its history replay before it replies, and an unknown session id returns `-32002`.
  - Conversations live in `~/.gemini/antigravity-cli/conversations/<uuid>.db`. The id there equals the `antigravity_session_id` Agetor stored from `agy -p` (`5100f9fe-…`, read-only SQLite check), so ACP and `-p` probably share one store. **Not proved.**
- **Questions**: agy sends `elicitation/create` only when the client advertises form elicitation (`InitializeParams.SupportsElicitationForm`). Otherwise it presents the question in chat. 1.5.16 also forwards subagent permission requests and questions to the client.
- **Auth methods**, from strings: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`, `terminal-login` and an "AI API Gateway" (`AGY_LLM_GATEWAY_*`).
  - `ExtractInBandGeminiAPIKey` / `setInBandGeminiKey` mean a key can also arrive in-band.
  - `AGY_ADC_AUTH`, `modelProvider`, `GEMINI_API_KEY` and `GOOGLE_API_KEY` all appear in the binary.
  - agy's own auth manager fetches the tier (`newCodeAssistTierFetcher`, `fetchTier`). That is agy's own traffic, as it would be under Zed.
- **1.5.9 fallback**: when `settings.json` names `gemini-api-key` but there is no `GEMINI_API_KEY`, agy "falls back to your saved login".
- **agy has no `status` and no `login` subcommand** (`agy --help`). Sign-in is `agy acp --login` or an interactive `agy`.

### 1.6 Google policy, live
- The ACP docs page **still** says third-party models are offered only to JetBrains (incl. Air), Android Studio, Android Performance Analyzer, Zed and Xcode ([ACP docs](https://antigravity.google/docs/cli/acp/), [Other editors](https://antigravity.google/docs/ide/extensions/acp/)). That **contradicts the 1.5.1 changelog** (also on the [changelog page](https://antigravity.google/docs/changelog/)).
- The FAQ is unchanged: `agy -p` "is intended for direct scripting and CI workflows". Wrapping agy "inside third-party coding agents or applications … is not supported under consumer plans". For third-party agents it recommends "a Gemini Enterprise or Google AI Studio API key" ([FAQ](https://antigravity.google/docs/faq)).

### Standards that apply
- Every spawn goes through `coreSpawn` / `childEnv` (CLAUDE.md, Rules: Security; pinned by `core-spawn-allowlist.test.ts`).
- Production code imports `db-async.ts`. A multi-statement write is a named op (CLAUDE.md, Rules: Data).
- Never edit an applied migration, append to `src/bun/migrations/index.ts`, and kind-join on `harnesses.kind` (migrations 064, 065, 066, 094 and `harness-antigravity.md`).
- Leave frozen snapshots unrewritten (094 header).
- Server-managed columns never bump `updated_at` (CLAUDE.md, Rules: Data).
- Agetor adds no product text to prompts (CLAUDE.md, Rules: Security, last bullet). The sign-in hint is UI or stderr text, not prompt text, so it is fine.
- No quota checks: `src/bun/antigravity-no-usage-checks.test.ts`. Its endpoint test reads **raw source, comments included**, for `daily-cloudcode` and `cloudcode-pa.googleapis` (lines 64-70). The new driver must never spell agy's default `--cloud_code_endpoint` URL, even in a comment.
- CLI and TUI text from stored data goes through `escapeFreeText` (CLAUDE.md, Rules: Runtime).
- A new `RunPanelBody` per-task state needs a reset line (`docs/architecture/run-panel.md`).
- The checklist for a driver change is `docs/architecture/harnesses.md` § Adding a new agent kind (line 81).
- A route change needs `ROUTE_POLICY` (`src/bun/route-policy.ts`). The spec adds no route.

### Runtime & trust shape
- One Bun core per data dir: the desktop app or a headless/background core. The DB lives on a worker thread. Each turn's agy child is short-lived. Losing tmux means a turn no longer survives a core restart (fx and Cursor have the same limit).
- **Callers**: `ApiCaller = "app" | "cli"` (`route-policy.ts:34`).
  - The **TUI uses the CLI token**, and so can any agent that reads `~/.agetor/agetor-core.json`.
  - There is **no Companion caller identity in this codebase** yet. The Companion app exists only on `spike/spike-agetor-companion-app`, and the only remote-access routes are GET and DELETE `/remote-access`.
- **Privileged actions the CLI token reaches** that matter here:
  - `POST /tasks`, `POST /tasks/:id/start` and `POST /runs/:id/input` (`route-policy.ts:393-402`, `:473`).
  - **`POST /fx-permissions/:id/answer`** (`:450`): the CLI token can approve a permission card.
  - `PUT /preferences/:key` (`:292`).
  - **`GET /harnesses`**, which returns every harness's full `env` (`server.ts:4729-4752`). A `GEMINI_API_KEY` stored there would be readable by any agent with the CLI token.

## 2. What we proved

| Question | Verdict | Evidence (command → output) | Versions | Artifact |
| --- | --- | --- | --- | --- |
| Does `agy acp` support set_mode / set_model / set_config_option? | **Yes (static)** | `strings agy` → `handleSessionSetMode`, `handleSessionSetModel`, `handleSessionSetConfigOption`; tags `modeId`, `modelId`, `configId` | agy 1.5.18 | `<scratchpad>/agy/strings.txt` |
| Which mode ids exist (S2)? | **Yes (changelog)**: `default`, `accept-edits`, `plan`, `auto` (native, 1.5.4) | embedded changelog lines for 1.5.0, 1.5.4, 1.5.16 | 1.5.18 | `<scratchpad>/agy/changelog-region.txt` |
| Exact model ids and the effort shape over ACP (S1) | **Inconclusive** | per-session model and thinking level are separate (`setActiveThoughtLevel`); ids need a live `session/new` | 1.5.18 | — |
| Does `session/load` accept an `agy -p` conversation id (S3)? | **Inconclusive, likely yes** | the conversation file name equals the stored `antigravity_session_id`; ACP lists saved conversations (1.5.10 note) | 1.5.18 | read-only `sqlite3 ~/.agetor/agetor.sqlite` |
| API-key auth method id (S4) | **Partly**: `gemini-api-key` exists. Whether agy falls back to the Google login with an explicit authenticate is unknown | strings and the 1.5.9 changelog | 1.5.18 | — |
| Do questions need a card (S5b)? | **Yes (static)**: only if Agetor advertises form elicitation; otherwise the question arrives in chat | `SupportsElicitationForm`, `askQuestionInChat` | 1.5.18 | — |
| Deltas vs whole chunks (S5a) | **Inconclusive** | needs a live turn. The fx and Cursor coalescers already handle deltas | — | — |
| Does `agy acp` reject the banned flags? | **No**: it accepts `--dangerously-skip-permissions` and the internal flags | `agy acp --help` | 1.5.18 | — |
| Is there an offline sign-in status? | **No** `status` or `login` subcommand | `agy --help` | 1.5.18 | — |
| Would the tests notice a mode or model change? | **Yes for argv** (`agents.test.ts:1394-1410` pins `auto` → `--dangerously-skip-permissions`). **No e2e covers Antigravity** (only `e2e/app-bar.spec.ts:94` disables it; `e2e/fixtures.ts:534` points it at a missing binary) | grep | — | — |

## 3. What we're assuming
- **A1**: ACP session ids equal `agy -p` conversation ids, so old tasks resume. If wrong, the first follow-up on an old task starts a fresh session, and the plan needs a "starting fresh" status line (as `spawnAntigravityTurnNow` already prints).
- **A2**: an `agy acp` session on a Google login reports Claude and GPT-OSS models (from 1.5.1). If wrong, R4's filter is belt-and-braces only.
- **A3**: setting the mode over ACP works per session and survives `session/resume` (1.5.4). If wrong, the mode must be set on every turn. The design already does that.
- **A4**: one `agy acp` process per turn costs about what `agy -p` costs today, including agy's own tier fetch. If boot is much slower, consider a long-lived per-task process (an OpenCode-server-like design). That is a bigger change.
- **A5**: a person-clicked Retry or Restart of a person-typed prompt counts as `person`. If not, those buttons must be gated too.
- **A6**: the follow-up queue stays, because it holds lines a person typed (spec "Risks accepted").

## 4. What we must ask the owner
1. **The CLI token, in three places** (the spec covers only start and send):
   - (a) start and send on a Google-account Antigravity task;
   - (b) answering its permission cards through `POST /fx-permissions/:id/answer`, which is `app+cli`;
   - (c) reading a stored API key through `GET /harnesses`.

   R2 lists "the TUI" as a person source, but the TUI uses the CLI token, and the spec's recommended decision refuses that token. The two can't both hold. Refusing all three is the only way to keep an agent from starting, steering or approving.
2. **Which launch surfaces count as "a person typed it"?**
   - Clone "Explain this repo" auto-starts a machine prompt (`server.ts:2141-2161`, `buildEli5Prompt`).
   - The issue and PR dialogs compose prompts on the client.
   - A task created by `agetor add` (from an agent) can later be Run by a person.
   - The pipeline handoff reminder is an automatic send (`pipeline-runner.ts:3225-3260`). R2 covers it only through the pipeline ban.
3. **Is R4's premise still current?** The docs still restrict third-party models to five editors, but agy 1.5.1 offers every model to every ACP client. Recommended: keep Gemini-only, because the docs are Google's policy text and the changelog is not.
4. **Native `auto` vs `--dangerously-skip-permissions`.** agy has its own ACP `auto` mode (sandboxed, reviewed, still asks before leaving the sandbox).
   - Is it allowed on a Google account? The forum bans only the skip flag.
   - On the API-key route, should Agetor's Auto map to the native mode or to the argv flag?
5. **Add agy's `default` mode** (asks before every edit and command) as Agetor's "Ask"? Today "ask" is `accept-edits`, where agy approves edits by itself.
6. **The `clientInfo` name sent to agy.** fx and Cursor send `{name:"agetor"}`. agy reads the client info and once used it to gate models, so Google sees it. Recommended: honest `agetor`, consistent with banning `--override_user_agent_name`.
7. **API-key route safety (R5).**
   - agy silently falls back to the saved Google login when the key is missing (1.5.9). Require an explicit `authenticate` with `gemini-api-key` and fail closed on any error?
   - The built-in harness has no home, and the spec forbids writing the real `~/.gemini`. So is the API-key route only for an additional-account harness?
   - The key in `harness.env` is visible to the CLI token through `GET /harnesses` (see question 1).
8. **How a migration tells a new install from an existing one** (R6). SQL can't tell whether 061 ran a second ago or a year ago. The later `INSERT OR IGNORE` re-seeds can't flip a row, so the spec's "guard the self-heal" worry doesn't arise. `getByIdOrKind` synthesizes `enabled: true` for a missing row (`db-core/harnesses.ts:252-279`). Options:
   - compare `_migrations.applied_at` of `001` and `095`;
   - "no tasks yet";
   - a code-side first-boot flag.
9. **Model discovery, R4 vs Design.** R4 says models come from the ACP session; Design says keep `agy models` with a filter. `agy models` runs with no harness `HOME` (`agent-discovery.ts:544-551`), and the catalog is kind-wide (`modelCatalog:kind:antigravity`), so a per-harness gate must filter at read time.
10. **The default model's successor.** "Gemini 3.8 Flash until November 30, 2026". The owner's catalog lists `gemini-4-neon`, `-carbon`, `-hydrogen` and `-argon`.
11. **`usage_update`** (context-window usage): drop it, or show it? R7 bans quota checks. This is a push from agy, not a request from Agetor. Recommended: ignore it.
12. **Spikes.** May an agent run an *unauthenticated* `initialize`-only probe with an empty `HOME`? No account is involved, and it would answer S4's method list. Otherwise the person runs S1–S5 by hand.
13. **A pipeline whose sign-in class changes mid-run.** Should each step's spawn re-check the gate, or should the start-time check be final?
14. **An `agy -p` turn still running at upgrade.** Boot will orphan its run but leave the tmux session running. Keep a small `dropAntigravitySession`-style tmux kill (Cursor kept `dropCursorSession` for the same reason)?
15. **`AGETOR_ANTIGRAVITY_ARGS`**: drop it, or keep it with the banned-flag denylist applied? Also, `gemini-pro-orchestrator*` ids pass the `gemini-` test, but their Planner and Executor can be set to non-Gemini models in `settings.json` (1.5.15, 1.5.17). Accept that?
16. **`HANDOFF_DELTA_STREAM_KINDS`**: dropping antigravity changes how historical pre-#320 delta rows are scanned. Keep it for history, or drop it?

## 5. Completeness inventory
- **Callers, direct and indirect**:
  - `spawnAntigravityViaTmux`: `agents.ts:43`, `:4577`.
  - `reattachAntigravitySession`: `orchestrator.ts:226`, `:1659`.
  - `dropAntigravitySession`: `orchestrator.ts:225`, `:7303`, `:13958`, `:14830`.
  - `mapAntigravityEvent` and `AntigravityTextCoalescer`: `antigravity-tmux.test.ts` (416 lines).
  - `buildCommand` antigravity: `agents.ts:914`.
  - Agent-switch, delete and archive teardown: `orchestrator.ts:7295-7303`, `:14177`, `:14801-14830`.
  - Every `startTask` / `sendInput` caller: `server.ts:2161`, `:6841`, `:8218`, `:8351`, `:9002`, `:9173`; `pipeline-runner.ts:1521`, `:1651`, `:3238`.
- **Entry points the gate must be wired into**:
  - `startTaskInner` pre-flights (`orchestrator.ts:2684`, after the harness checks near `:2831`);
  - `sendInput` antigravity branch (`orchestrator.ts:9453`);
  - `buildSnapshot`, which also covers `subagents.profileIds` (`pipeline-runner.ts:953-985`);
  - server `POST /tasks`, `PATCH /tasks/:id`, `POST /agent-profiles`, `PATCH /agent-profiles/:id` (the spec says "PUT /agent-profiles"; there is no PUT) and `PUT /preferences/:key`;
  - `POST /projects/clone` (ELI5);
  - the CLI `add` remembered prefs (`src/cli/commands/add.ts:852-881`, `:1065-1067`);
  - the bundle importer (`src/bun/bundle.ts`).
- **Propagation surface**:
  - `AGENT_OPTIONS.antigravity` (`types.ts:5483-5496`), `ANTIGRAVITY_MODEL_SPECS`, `MODEL_EFFORT_SUPPORT.antigravity` (`types.ts:4814`), `PLAN_MODE_MAP` (`types.ts:4467`), `DEFAULT_MODEL` and `DEFAULT_EFFORT`;
  - `src/shared/antigravity-catalog.ts`, `model-catalog.ts`, `model-options.ts` and `model-display.ts`;
  - `FxPermissionRequest.harness` (`interactions.ts:349`) and webview `PendingFxPermission` (`src/mainview/lib/api.ts:344`);
  - TUI `AnswerOverlay.tsx` and `answer-logic.ts`;
  - launch state: `launch-state.ts:39`, `use-task-launch.ts:290` and `launch-copy.ts:22`;
  - `HarnessAccountRow.tsx:19` and `SettingsDialog.tsx:214-217`, `:1728`;
  - `OnboardingChecklist.tsx:44`, which says `agy login`, a subcommand that doesn't exist;
  - `HANDOFF_DELTA_STREAM_KINDS` (`pipeline.ts:1026`);
  - the fixture `src/bun/fixtures/model-discovery/antigravity-models-1.5.18.txt`.
- **Existing data a migration would rewrite** (this machine, read-only):
  - prod has 1 antigravity task (`model gemini-4-neon-high`, `mode auto`), 0 profiles and 6 runs;
  - prefs `lastMode:antigravity=auto` and `lastModel:antigravity=gemini-4-neon-high` (plus `lastSpeed:` and `lastMaxMode:`);
  - the built-in harness row is enabled, with no home and an empty env;
  - the held catalog has 27 flat ids: 20 `gemini-*`, 6 `claude-*` and 1 `gpt-oss-120b-medium`;
  - dev has 0.

  The preference keys are **per kind, not per harness**, so a stored `auto` is shared by a Google-account harness and an API-key harness.
- **Docs, config and examples to update**:
  - `docs/architecture/harness-antigravity.md` (whole file);
  - `harnesses.md:8`, `:12`, `:50`, `:81`;
  - `multi-repo-tasks.md:250`, `:761`;
  - `pipelines.md:211`, `:275`;
  - `task-lifecycle.md:38`, `:43`;
  - `security.md:61`;
  - `CLAUDE.md:63`, `:137` (agent table), `:146` (env list);
  - `README.md:34` (restart-safe list), `:83` (driver table), `:87`, `:334` (diagram), `:366` (`antigravity-logs/`), `:386`;
  - `src/cli/commands/attach.ts:64`, `:90`; `src/cli/usage.ts:138`.
- **What the change would orphan**:
  - `antigravity-tmux.ts` (683 lines) and its test;
  - `<dataDir>/antigravity-logs/*.jsonl|.prompt.txt|.exit`, which nothing cleans;
  - `runs.tmux_session` on antigravity rows;
  - the `AGETOR_ANTIGRAVITY_ARGS` docs.

## 6. Runnability
- **Start locally**: `bun install`, then `bun run dev:hmr` (UI) or `bun run dev`. Data lives in `~/.agetor-dev`; never use prod `~/.agetor`. Put `$HOME/.bun/bin` on `PATH` first in a worktree.
- **Tests**:
  - `bun run check` runs typecheck, then `lint:async`, then `bun test`.
  - Single files: `bun test src/bun/<file>.test.ts`.
  - Tests that touch `db.ts` set `AGETOR_DATA_DIR` at the top level.
  - Known flakes: see the memory `project_preexisting_failing_unit_tests`.
- **E2E harness**:
  - Playwright, run with `bun node_modules/@playwright/test/cli.js test e2e/<spec>`, one run at a time.
  - Fixtures are in `e2e/fixtures.ts`, which points Antigravity at a missing binary (`:534`, `:656`).
  - The template for the permission-card spec is `e2e/fx-interactions.spec.ts`.
  - The Antigravity fake driver is the generic `makeFakeAgent` today, so it needs new prompt markers for a permission card.

## 7. Risks & blast radius
- **Ban risk stays**: the spec says so, and the forum replies contradict each other.
- **The silent API-key fallback** (question 7) is the scariest failure: Auto and pipelines would run on the consumer login while Agetor believes the harness is on a key.
- **Lost restart safety**: an in-flight turn is orphaned on restart, and the next follow-up resumes the session. The upgrade-time tmux leftover is question 14.
- **Multi-repo tasks gain `--add-dir`**, which is new behavior for antigravity. `NewSessionParams.AdditionalDirs` is an ACP alternative.
- **The migration touches the owner's live rows** (an `auto` task and the prefs). API-key users lose a stored `auto` or Claude choice (the spec accepts this).
- **The CLI-token refusal changes the TUI and every agent-driven flow** for Antigravity on a Google account.
- **The kind-wide catalog and per-kind prefs vs per-harness sign-in class**: every read path must re-gate per harness.
