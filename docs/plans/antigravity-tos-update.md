# Plan — Antigravity under Google's rewritten terms, plus pipeline delegation v2

| Field | Value |
| --- | --- |
| Date | 2026-12-02 |
| Source | Pipeline goal "Antigravity ToS update"; investigation `docs/plans/antigravity-tos-update-investigation.md`; grill record `docs/plans/antigravity-tos-update-grill.md` (local, git-excluded, cited below as "owner (grill #N)"); delegation design `docs/plans/pipeline-subagents-v2.md`; spec `docs/specs/antigravity-acp-compliance.md` plus the amendment task T00 adds |
| Flags | none |
| Gates | Grilled (2 rounds, 33 decisions). Handed to the pipeline's Implementing step with "apply all changes with no follow ups". Changes under "Plan changes made while implementing" are the implementer's and **unratified**. |
| Status | W0 done (T00 `51feaa6b`, T01, T02, T03). W1 done: T10-T19, T1D, TE1; reviewed (1 must-fix, 3 should-fix, all fixed); `bun test` 16 049 pass, its 8 failures re-run green or fixed; e2e `antigravity-acp` 12/12 Chromium+WebKit. W2 done: T20-T27, TE2; reviewed (2 should-fix, fixed); `bun test` 16 163 pass, its 14 failures all re-run green (218/218 in their 8 files) after a test-isolation fix; both Antigravity e2e specs 26/26. W3 done: T30-T32; reviewed (1 must-fix, 3 should-fix, fixed, plus the quoted-block rule made symmetric); `bun test` 16 274 pass, its 19 failures (a stalled run) all re-run green; 5 313 wave-related tests, typecheck and lint:async green W4 done: T40-T47, TI1, TE3; reviewed (2 must-fix, 4 should-fix, all fixed); `bun test` 16 419 pass, 32 skip, 9 fail (8 pass when their files run alone, 1 order-dependent test fixed); `pipelines-delegation` 14/14 Chromium+WebKit; `pipelines-run` and `pipelines-editor` green in Chromium; `pipelines-editor` has one WebKit failure that also happens with the wave 3 sources. W5 done: T50, T51, stale comments. W6 done except the owner's live smoke (T60 (5), **not run**): see §10. |
| Branch | `feature/agetor-antigravity-integration-update` (already cut) |
| Base SHA | `8195fbbd` (`main` at 2026-12-02, checked with `git ls-remote origin refs/heads/main`) |

## 1. Objective & success criteria

Google rewrote §6 of the Antigravity terms. Wrapping the unmodified `agy` through ACP, calling it from another harness and running it headless are now permitted. This change does four things:

- It lifts the guardrails #321 (`422975a3`) added under the old text.
- It keeps the rules that still apply. Agetor reaches Antigravity only through the unmodified `agy` binary: never Google's endpoints, OAuth tokens or internal flags. There are no harness stacks, and keys fail closed.
- It turns on the ACP features the driver ignored: question cards, steering, the context chip, tier, agy's own subagents, and usage and models through `agy` itself.
- It ships pipeline delegation v2: a step's agent asks the runner to launch persona helpers on any harness.

Everything ships in one PR (owner (grill #27)).

Each criterion names the production path that produces it and the test that drives that path.

| # | Criterion | Production path | Proven by |
| --- | --- | --- | --- |
| C1 | Every caller can drive a Google-account Antigravity harness. The CLI token (create, start, send, answer, profile writes, bundle import, the clone explainer), the phone (a card answer), the pipeline runner (start, step spawn, Retry, Advance, Restart, handoff reminder) and the TUI all succeed. No `antigravity-person-only` code is left anywhere. | `server.ts` routes → `orchestrator.startTask` / `sendInput` → `spawnAgentOrFail` → `agents.ts` `spawnAgent` → `antigravity-acp.ts` | `server-antigravity.test.ts` positive rows (T11); `pipeline-runner.test.ts` positive rows (T13); `remote/router.test.ts` row (T19); e2e E5 and E6 (TE1) |
| C2 | All five modes on every sign-in class. With no stored mode, a Google account runs `auto` and a key class runs `yolo`. `AGENT_OPTIONS.antigravity.modes[0]` is `auto` (`yolo` on branch V1-no; see §3 D2). Every null-mode site resolves the class default. A mode the session's `availableModes` doesn't list fails closed with a fix-it line. | `defaultModeForHarness` (new, `types.ts`) → `buildCommand` → `configureSession` mode step | `types.test.ts`, `agents.test.ts`, `antigravity-acp.test.ts` (T10, T14); the site tests in T12, T18, T19; e2e E1 and E4 |
| C3 | The Gemini-only rule is lifted. The per-turn `availableModels` check stays. Curated Carbon and Hydrogen rows are added. With no stored model, a session that doesn't offer Neon runs the session's own model (Hydrogen on a free tier) and posts a status line. A model the user picked still fails closed. | orchestrator `modelIsDefault` → `buildCommand` → `configureSession` model step | `antigravity-acp.test.ts` (T20), `orchestrator-antigravity-acp.test.ts` (T21) |
| C4 | The built-in row turns itself on once, when `agy` is found. The one-time notice is gone. The limits line becomes a link to the terms. | `applyHarnessAutoEnable`; `HarnessAccountRow`, `OnboardingChecklist` | `harness-auto-enable.test.ts` (T15); component tests (T17) |
| C5 | Usage is read only through `agy usage --json`, and only on demand: Refresh, opening the Harnesses panel, and once after each turn. It needs agy ≥ 1.5.22; older versions say "Update agy to 1.5.22 or newer to see usage". The 10-minute sweep skips Antigravity. | `refreshOne` → `USAGE_PROVIDERS.antigravity` (new reader) | `usage/antigravity-usage.test.ts`, `poller.test.ts` (T22); e2e (TE2) |
| C6 | `agy models` runs at boot and on the 15-minute sweep. The tier is read from `_meta.antigravity.tier`. | `refreshAllModels` → `discoverAntigravity`; the driver's tier read → `noteAntigravityTier` | `model-discovery.test.ts` (T23); `antigravity-acp.test.ts` (T20) |
| C7 | An Antigravity step gets the code-aware handoff scan and handoff cards. | `handoffScanIsCodeAware` | `pipeline.test.ts` (T10); e2e E6 |
| C8 | An ACP elicitation becomes a question card. A step can end `user-ask`. When V4 says agy never sends one, nothing is advertised and questions stay in chat. | driver `elicitation` handler → `registerAntigravityAskQuestions` → `POST /ask-questions/:id/answer` | `antigravity-acp.test.ts`, `interactions.test.ts`, `server` row (T20, T21, T25); e2e (TE2) |
| C9 | A follow-up sent mid-turn is steered into the live child, and goes back on the queue if the steer fails. | `sendAntigravityTurn` busy branch → `SpawnedAgent.steer` | T20, T21 tests; e2e (TE2) |
| C10 | The context chip shows on Antigravity runs. | driver `usage_update` → `FX_USAGE_STATUS_PREFIX` row → RunPanel chip | T20 test; e2e (TE2) |
| C11 | agy's own subagents appear as subagent tabs (`parentKind: "antigravity_subagent"`), if V6 shows a recognizable shape. Otherwise nothing is mapped, and §2.6 records the reason. | driver → subagent sink (copilot precedent) | T20, T21 tests; e2e (TE2, only if mapped) |
| C12 | Delegation v2 works. A step's agent delegates to personas on its list, through the MCP tool (`delegate`, `helper_status`) or a `<delegate>` block. Each helper runs its persona's frozen profile on its own harness, in the step's worktree, and ends with a `<handoff>`. One batched results turn per round resumes the step. The cap is enforced. Stop, Retry, Advance, Restart, delete, archive and reconcile cover helpers. The canvas shows real helper tasks. The CLI lists them. | `launchStep` → `spawnAgentOrFail` (MCP registration) → harness → `POST /mcp/pipeline/:stepTaskId` → `requestDelegation` → `launchHelper` → `startTask`; settle → `deliverHelperResults` → `sendInput` | `pipeline-runner.test.ts` (T40), `server-pipeline-mcp.test.ts` (T45), `pipeline-delegation.integration.test.ts` (TI1), e2e (TE3) |
| C13 | The docs describe the new behavior: a dated spec amendment, CLAUDE.md (house rule, topic map, agent-kinds row, defaults, delegation), the README, and every architecture doc in §9. | — | T00, T50, T51; `claudemd-citations.test.ts` stays green |
| C14 | The gate is green and the owner's live smoke passes before merge. | — | `bun run check`; e2e list in §5; W6 checkpoint |

## 2. Context & constraints

### 2.1 The contract

- **Spec.** `docs/specs/antigravity-acp-compliance.md` records #321's contract. Its header says a later change is recorded as a new amendment, and the verbatim spec text below the header is never edited. T00 adds a dated amendment that quotes:
  - the new §6 paragraph and the FAQ answer, verbatim (investigation §1.1);
  - the agy 1.5.22 `agy usage` changelog line;
  - the owner's source post for usage reads (https://x.com/shengzheyao/status/2128026842334384137);
  - the rules each quote supersedes.
- **Terms URL.** https://antigravity.google/terms/ has no date (assumption A1, §8).
- **Fleet decision.** `f444bcb6` (usage and models only through `agy`; stacks banned) supersedes `9d35501f`.

### 2.2 What is already proven, and what W0 must settle

Proven in the investigation (§2 there):

- agy 1.5.21 advertises `_meta.antigravity { tier: true, systemPrompt { append } }` and `auth.logout`.
- The internal flags are unchanged.
- Removing only the gate's person-only branch fails 8 tests and leaves all 13 CLI-token refusal tests green. The CLI refusal is a second, independent mechanism. T11 and T13 remove both in one wave.

Fleet knowledge `444c1520` (agy 1.5.18, static read) adds:

- agy handles `elicitation/create` only when the client advertises form elicitation;
- since 1.5.1, agy offers every account model to every ACP client;
- the model and its thinking level are set per session.

W0 settles these verdicts. Each later task implements the branch its verdict picks (§3, table D-V).

| ID | Open fact | Settled by |
| --- | --- | --- |
| V1 | `availableModes` on a consumer login lists `auto` | T01 case M |
| V2 | The exact Neon, Carbon and Hydrogen ids and their effort form. Whether non-Gemini rows reach a client named `agetor`. | T01 case M |
| V3 | Where the tier appears (`initialize` or `session/*` result `_meta`) and the value on a free plan | T01 case M (plus Q if `agy usage` reports it) |
| V4 | The elicitation method, its capability key, the param schema and the reply shape | T01 case E |
| V5 | Steering: whether a second `session/prompt` mid-turn is accepted, and what each prompt's reply and `stopReason` are | T01 case S |
| V6 | agy subagent shape: tool-call kind, title, `_meta`, and whether child updates are tagged | T01 case A |
| V7 | The `agy usage --json` schema, and its exit code when signed out or not supported | T01 case Q |
| V8 | The `agy models` output after 1.5.22 (the text parser exists, `antigravity-catalog.ts:224`) | T01 case D |
| V9 | Whether agy ACP accepts an HTTP `mcpServers` entry (`agentCapabilities.mcpCapabilities.http`), connects with the header, and calls a tool | T01 case C |
| V10 | #321's S-U and S1–S5, recalibrated: the not-signed-in error, `set_model`, mode ids, resume, stream shape | T01 cases U, M, L, P |
| V11 | Per-launch MCP registration for claude-code, codex, fx, cursor, gemini, copilot and opencode | T02 |
| V12 | The agy version after `agy update`, and that `agy usage` exists | T01 step 1 |

### 2.3 Code anchors (at `8195fbbd`)

**Lift sites.** The investigation's §5 inventory is the exhaustive list, with lines. The tasks in §4 own those files. Grep confirmed these extra sites while planning:

- Gate exports by file:
  - `antigravityGate`: `pipeline-runner.ts`, `agents.ts:950`, `orchestrator.ts`, `antigravity-acp.ts:368`, `server.ts` (5654, 5891, 6857), `lib/antigravity-ui.ts`.
  - `antigravityAllowedModes`: `types.ts:5491`, `agents.ts:952`, `use-task-launch.ts:873`, `antigravity-ui.ts`.
  - `isGeminiModelId`: `antigravity-acp.ts:370`, `use-task-launch.ts:688`.
  - `filterAntigravityModels`: `model-discovery.ts:640`, `antigravity-ui.ts`.
  - `ANTIGRAVITY_LIMITS_LINE`: `HarnessAccountRow.tsx`, `AntigravitySignInField.tsx`, `OnboardingChecklist.tsx`.
- Server person-only helpers:
  - `antigravityCliRefusal`, `…ForTask`, `…ForRun` and `antigravityCodeStatus` are at `server.ts:1745-1785`.
  - Call sites: 2262 (clone), 5650, 5735, 5884 (profiles), 6651 (POST /tasks), 6852 (PATCH), 7156 (start), 7611 (restart), 8381 (ask answer), 8818 (fx-permission answer), 9418 (run input).
- `antigravity-caller.ts`:
  - **keep** `harnessForCaller`, `REDACTED_ENV_VALUE`, `envHasRedactedValue`, `antigravityEnvHoldsKey` (secrets rules);
  - **delete** `personOnlyRefusal`, `PERSON_ONLY_*`, `isGoogleAccountAntigravity`.
- **Class-default sites** (they use `defaultModeFor` where the class default is meant):
  - `orchestrator.ts:3276` (status line) and `:7356` (agent change);
  - `agents.ts:4609` (the fake antigravity driver);
  - `cli/commands/show.ts:234`, `add.ts:577-580`;
  - `remote/autonomy.ts:37` `effectiveMode`. Its caller is `remote/content-hash.ts:109`, which has the kind only.
- `db-core/harnesses.ts:277-279` synthesizes `enabled: false` for a missing antigravity row. `types.ts:312-331` holds `AUTO_ENABLE_KINDS` and its comment.

**Antigravity driver, `src/bun/antigravity-acp.ts`:**

- Version floor: `ANTIGRAVITY_ACP_MIN_VERSION` `:59`, checked at `:912-916`.
- `ALLOWED_OUTGOING_METHODS` `:63-74`, enforced in `sendRpc` `:462-480`.
- `TurnText` `:200-241`.
- The `session/update` switch `:558-581`. Its default branch drops `usage_update` (`:575-579`).
- `handlePermission` `:585-629` registers through `registerFxPermission`. `handleRequest` `:631-642` answers every other method -32601.
- `openSession` `:739-768`, with `mcpServers: []` at `:742`.
- `configureSession` `:796-894`:
  - mode step `:799-816`;
  - model step `:818-892`: `refuseModel` `:828-834`, the no-list fix-it `:878-886`. `currentModelId` is never read.
- `initialize` `:898-908`. Capabilities have no elicitation (comment `:901-902`).
- Prompt and `stopReason` `:953-975`.
- `SpawnedAgent` `:983-1011` has no `steer`.
- `AntigravityAcpLaunch` `:106-126`.

**Precedents:**

- fx steering:
  - driver: `steerFx` `fx-acp.ts:2463-2491`, `STEER_*` `:752-760`, `settlePendingSteers` `:2495`, handle `steer:` `:3547`;
  - orchestrator: `ActiveRun.steer` `:405`, `sendFxTurn` busy branch `:11454-11480`, `fxSteerDroppedHandler` `:11273`;
  - `SpawnAgentArgs.onSteerDropped` `agents.ts:4239-4246`.
- fx `usage_update` mapping `fx-acp.ts:2099-2124`. `FX_USAGE_STATUS_PREFIX` `types.ts:69`. The RunPanel chip only reads fx, cursor, opencode and copilot (`RunPanel.tsx:2063`).
- Question cards:
  - OpenCode forms are the closest fit to a schema: `registerOpencodeAskQuestions` `interactions.ts:1247-1314`, `answerOpencodeAsk` `:1324`, `opencodeAskAnswerFromBody` `:1385`. The source union is at `interactions.ts:113` and `lib/api.ts:271`.
  - `cancelPendingForTask` `:1454-1491`.
  - The answer route is `server.ts:8367`: OpenCode branch `:8384-8427`, cursor branch `:8428-8527`.
  - UI and CLI branches: `RunPanel.tsx:9324/9355`, `cli/answer-logic.ts:56`, `cli/commands/answer.ts:231-309`, `cli/tui/AnswerOverlay.tsx:122-494`.
- Subagents:
  - `Subagent.parentKind` `types.ts:6570`; `PARENT_KINDS` `db-core/subagents.ts:25-33`.
  - Copilot sink `orchestrator.ts:4156-4270`, boot orphaning `:1836-1848`.
  - The Claude watcher skips foreign kinds at `claude-subagents.ts:1814, 2141, 2147`.
  - Turn end waits for subagents at `orchestrator.ts:6766-6779`.
- Antigravity orchestrator paths:
  - `sendAntigravityTurn` `:10319-10348` (busy branch `:10336-10346`);
  - `spawnAntigravityTurnNow` `:10355-10446` (model `:10424`);
  - `drainAntigravityQueue` `:10453-10474`;
  - `antigravityGateResult` `:10484-10499`;
  - start gate `:2908-2915`;
  - settle body `:6725-6813`, beside `noteFxRunSettled` `:6804`.

**Usage and models:**

- `usage/poller.ts`: `USAGE_PROVIDERS` `:45-50` (typed by `USAGE_SUPPORTED_KINDS`), `refreshOne` `:104-159` (60 s floor unless forced), `pollAllUsage` `:175-195`.
- `USAGE_SUPPORTED_KINDS` `types.ts:2738`. `HarnessQuota` `:1569-1607`; `QuotaStatus` is `ok | error | unavailable` (`:1562`).
- No existing reader spawns a CLI. `fetchCodexQuota` is `codex-usage.ts:415`.
- Refresh route `server.ts:6291-6299` (`force: true`), APP only (`route-policy.ts:418`). Webview: `api.refreshHarnessUsage` (`lib/api.ts:776`), `HarnessesPanel` `open` prop (`:110`).
- Version helpers: `cliVersionSatisfies` (`shared/cli-version.ts:87`), `peekCachedCliVersion` (`agent-status.ts:653`).
- `discoverAntigravity(skip)` `agent-discovery.ts:545-552`; background skip `:1540-1548`; `refreshAllModels` `model-discovery.ts:535-554`; the pin `model-discovery.test.ts:1219`.
- `antigravity-no-usage-checks.test.ts` pins:
  - 38–46: not in `USAGE_SUPPORTED_KINDS`, and no `antigravity|agy` text under `usage/`;
  - 49–50: stacks;
  - 53–56: limit signal null;
  - 59–64: Google endpoint names;
  - 67–76: no `tier|quota|usage` in the allowlist, no `_meta` and no `.tier` in the driver, no internal flags.
  - Related driver pins: `antigravity-acp.test.ts:107` (no elicitation), `:351-354` (`usage_update` dropped), `:489-497`.
- Stub `src/bun/fixtures/antigravity/agy-acp-stub.ts`: `AGY_STUB_SCENARIO` flags `:18-34`, markers `:35-41`, `initialize` `:216-235` (already advertises `tier: true`), `sessionBlock` `:84-118` (has `currentModelId`). Gaps:
  - one `promptId` (`:79`), so a second prompt overwrites the first;
  - `mcpServers` is ignored;
  - no `models` or `usage` subcommand: anything except `--version` blocks in ACP mode;
  - no elicitation, tier value, subagent or handoff markers.

**Delegation v2:**

- Migrations: the highest is `098`, so the next is **`099`**. Registration is at `migrations/index.ts:137` and `:254`. Applied-id lists to extend:
  - `migrate.test.ts` (12 sites from 2124 to 2720);
  - `db-repositories.test.ts:74,96`;
  - `task-revs-triggers.test.ts:161`;
  - `db-task-prs.test.ts:101`.
  - Revision triggers (093) fire on any column, so they need no change.
- Task columns:
  - row type `db-core/task-parsers.ts:8-70`;
  - `toTaskRow` `db-core/tasks.ts:36`;
  - `tasks.insert` `:269-316`;
  - the generic update SET clause `:353-405` (new columns stay out of it);
  - `ALLOWED_PATCH_FIELDS` `server.ts:792` (an allowlist, so it needs no change);
  - `Task` `types.ts:2225` (pipeline fields `:2370-2386`).
  - Pins: `pipelines-endpoint.test.ts:613-634`, `db-repositories.test.ts:160-190`.
- Runner:
  - `isPipelineStepTask` `:133` (true for helpers too);
  - `withPipelineLock` `:193`;
  - `buildSnapshot` `:954`, which already freezes the delegation-list profiles at `:966`;
  - `launchStep` `:1296`: prompt args `:1440-1454`, `notePipelineParent` `:1471`, insert `:1472-1522`, `startTask` `:1538`;
  - `handleRunStatus` `:4076` → `settleStepRun` `:3772` (a non-active task is dropped at `:3787`, so a helper's settle is ignored today);
  - the hold template `:3815-3819`; the "no handoff" step (8) `:3967-4011`;
  - `handleColumnChange` `:4105`, `handleHeldStepStopped` `:4408`;
  - reminder delivery `deliverHandoffReminder` `:3271`, which sends at `:3291` with `onlyIfIdle`; busy recheck `:3421/3441`;
  - `cancelPipelineRun` `:2304`, `retryActiveExecutions` `:1626`, `performPipelineRetry` `:1772`, `advancePipeline` `:2054`, `retryPipelineStep` `:2271`, `startPipelineRun` `:1853` (restart archives children `:1983-1992`);
  - `cascadePipelineDelete` `:2826`, `cascadePipelineArchive` `:2854`, `reconcilePipelineRuns` `:4319`;
  - `currentRunRow` `:4460`.
  - Stop, Retry, Advance and reconcile walk `run.active` only. They don't reach helpers today.
- Shared pieces:
  - `composeStepPrompt` `shared/pipeline.ts:1305`, with the Delegation block at `:1412-1437`;
  - `classifyStepResponse` `:987`; `StepResponseKind` `types.ts:1198`; `STEP_RESPONSE_KINDS` `task-parsers.ts:574`;
  - `PipelineStepRecord` `types.ts:1255`; `sanitizeStepRecord` `task-parsers.ts:625`;
  - `findHandoffBlocks` `shared/handoff-locator.ts:854`, with the tag hard-coded (`:59, 72, 124`).
- `sendInput(runId, line, opts)` is at `orchestrator.ts:9062`. It takes a **run id**. Only Claude's modal guard withholds (`:12411`).
- `effectiveAgentProfile` (`orchestrator.ts:2480`) reads the snapshot by step. A helper (no `pipelineStepId`) needs its own branch.
- Spawn choke point: `spawnAgentOrFail` `orchestrator.ts:2070`, which already injects per-task opts (`withTaskRepositoryRoots` `:1978-2000`). `AgentRunOptions` is `agents.ts:165-288`.
- Per-kind argv and params:
  - claude `agents.ts:723-844` (add after `--add-dir` `:789`, before `...extra` `:802`);
  - codex `:1175-1259` (`-c` before `resume`, near `:1246`; inner `sh -c` `codex-tmux.ts:655`);
  - fx `session/new` `:2989`, `/resume` `:3046`, `/load` `:3111`;
  - cursor `:776-780`; antigravity `:742`;
  - gemini `:868-935` (`GEMINI_CLI_HOME` is the account root, so it can't be swapped);
  - copilot `:1116-1172` (`COPILOT_HOME` is pinned);
  - opencode: one shared `opencode serve` per harness (`opencode-server.ts:37-45`). Server-level MCP would not be per step.
- Route policy:
  - `RoutePolicy.callers` is `public | app | app+cli` (`route-policy.ts:95`); `ApiCaller` `:49`;
  - `resolveCaller` `:582-594`; `wrapHandler` `:815-889` (device branch `:836-863`); startup check `:911-982`;
  - `tokenMatches` `:569-573` is module-private;
  - `authed()` `server.ts:709-719` needs a non-null caller.
  - "/health is the only public route" is pinned at `route-policy.test.ts:179-182`.
  - The terminal WebSocket is the one route outside the table, authed by a ticket (`server.ts:10383-10405`).
  - `registerLogSecret` is `core-log.ts:81`.
  - Every tmux driver passes env as `tmux -e K=V`, which shows in `ps` (`claude-tmux.ts:9580`, `codex-tmux.ts:660`, …). The safe precedent is a 0600 env file the inner `sh` sources and deletes (`opencode-server.ts:809-826`).
  - The idle timeout is 255 s (`server.ts:10375`).
- Canvas:
  - `lib/pipelines.ts`: `SubagentVisualState` `:590`, `matchSubagentToProfile` `:710`, `subagentSatellites` `:738`, `stepTaskFor` `:910`;
  - `PipelineRunView.tsx`: `listSubagents` polling `:355-405`, satellites `:694-709`, dialog wiring `:1132-1157`;
  - `SubagentDetailsDialog.tsx:172-174`;
  - RunPanel step strip `:4619-4661`, `isStepTask` `:848`, `focusSubagent` `:379, 2423-2452`.
  - Tests: `lib/pipelines.test.ts` 648, 714, 811; e2e `pipelines-run.spec.ts` 430 and 989 (v1 attribution).
- CLI: `pipeline status` `pipeline.ts:198-205` → `pipelineStatusLines` `:568`; `ls --steps` `ls.ts:48/90`; `show` `show.ts:188-191`, `pipelineStepOfText` `:268`.
- Fake drivers:
  - `FAKE_CLAUDE_HANDOFF_PROMPT_MARKER` `agents.ts:1621`;
  - `FAKE_CLAUDE_SUBAGENT_PROMPT_MARKER` `:1643`;
  - `resolveFakeHandoffPromptSource` `:1848`;
  - `makeFakeAgent` `:2674` (handoff branch `:2916-3060`). Fake codex shares it (`:4752-4772`).

### 2.4 Repo rules that bind this change

| Rule | Where |
| --- | --- |
| Every route has a `ROUTE_POLICY` entry. Pick the caller deliberately. A route with no remote policy is `403 not-remote` for a phone. | CLAUDE.md "Rules that apply everywhere"; `route-policy.ts` |
| Every spawn goes through `coreSpawn` with `env: childEnv({...})`. The new `agy usage` reader and the spike-only code are no exception. | CLAUDE.md; `core-spawn-allowlist.test.ts` |
| Credentials never ride a URL, argv or log. Register each secret with `registerLogSecret`. | `security.md` (lines 26, 82, 151-157); CLAUDE.md OpenCode bullet |
| Agetor adds no text of its own to a message, and no prompt names the product. The helper prompt, the results turn, the MCP server name and the tool descriptions must not match `/agetor/i`. | CLAUDE.md; `pipeline.test.ts:2470-2499` |
| Production imports `db-async.ts`. A multi-statement write is a named op. Read-modify-write runs under `withPipelineLock`. | CLAUDE.md "Data" |
| Server-managed columns stay out of the generic SET and `ALLOWED_PATCH_FIELDS`, and never bump `updated_at`. | CLAUDE.md; `persistence.md` |
| Migrations are append-only. 098 is never edited. Tests set `AGETOR_DATA_DIR` at the top level and clean up with `rmTestDataDir`. | CLAUDE.md "Persistence" |
| Tests never reach a real `agy`. `src/test-preload.ts:29` pins `AGETOR_ANTIGRAVITY_BIN`. Keep it, and reword its comment. | `test-preload-pins.test.ts` |
| Long work is cooperative. A per-turn usage read runs fire-and-forget and is bounded. | CLAUDE.md "Runtime" |
| Don't open a new SSE stream in the webview. Usage arrives over the existing `harness_usage` event. | CLAUDE.md "Runtime" |
| A comment cites a doc by path, never a CLAUDE.md section number. | `claudemd-citations.test.ts` |
| Stored and third-party text printed by the CLI or TUI goes through `terminal-text.ts`. This covers helper titles and persona names. | CLAUDE.md "Runtime" |
| A `TaskCard` change runs `task-card-bounds.spec.ts`. No card change is planned; run it if one happens. | CLAUDE.md "Webview" |
| New UI uses the semantic status tokens. The helper `failed` visual uses `text-danger`/`bg-danger/10`. | CLAUDE.md "UI conventions" |
| Memory: never commit real ticket ids or account names. Spike transcripts mask keys, tokens and email addresses. | `feedback_no_real_tickets_in_code` |
| Memory: run branch builds against `~/.agetor-dev`, never `~/.agetor`. A headless live smoke runs on `:4319` with `~/.agetor-dev`. | `feedback_dogfood_dev_dir`, `reference_headless_live_smoke` |
| Memory: macOS has no `timeout`; bound probes with `perl -e 'alarm N; exec @ARGV'`. | `project_macos_no_timeout` |
| Memory: fx live smokes use yolo mode with `deepseek/deepseek-v4-flash` or `gpt-5.2`, paced. OpenCode uses `opencode-go/*` models. There is no copilot on this machine. | `project_fx_*`, `reference_headless_live_smoke` |
| Memory: subagent briefs forbid `git stash`, `pop` and checkout of files they don't own. | `feedback_no_git_stash_in_subagent_briefs` |

### 2.5 Runtime and trust shape

- **One core per data dir.** The app, the background core or a CLI-spawned core owns the API port. There is a single instance, so there is no rolling deploy.
- **Antigravity turns.** Each turn is a short-lived `agy acp` child, which a core restart orphans (no reattach). The next follow-up resumes with `session/resume`.
- **Delegation helpers** are ordinary tasks on their own harnesses, so tmux kinds survive a restart and ACP kinds don't. `reconcilePipelineRuns` (extended by T40) decides each helper's round entry after boot.
- **Who can drive an Antigravity harness after the lift:** the app, the CLI token, a phone and the runner. Nothing distinguishes a person.
- **What stays restricted by caller:** the CLI token still can't write a key, change an account's class or read an env value (`harnessForCaller`; `server.ts:5033-5041, 5397-5411`). Shell-env stays desktop-only for an Antigravity harness that holds a key.
- **The new MCP route** is reachable by anything that holds a step token. Who can obtain one:
  - the step's own agent (registered per launch);
  - any program running as the user that reads `<dataDir>/pipeline-mcp.key`. That is the same exposure as the CLI token in `agetor-core.json`, which already grants more (it creates and starts any task).
  - The route never accepts the master or CLI token, and a phone gets `403 not-remote`.
- **A crash between steps:**
  - A crash after `delegate` accepted but before `startTask` leaves a helper row in `backlog` with a round entry `running`. Reconcile marks it `failed: interrupted` and delivers the round.
  - A crash after the results turn was saved but before `deliveredAt` was written causes a re-delivery. That duplicate is accepted: the round carries a nonce, and the results message states its round number.
- **No kill switch** (owner (grill #7)). Delegation v2 ships without a flag. A delegating step whose harness can't take MCP uses the text block.

### 2.6 W0 verdicts

Recorded by T03 on 2026-12-02 from `docs/plans/antigravity-acp-compliance-spike/results/VERDICTS.md` (agy 1.5.21 → **1.5.22**, Google AI Pro account, 11 of 15 prompts) and `docs/plans/pipeline-subagents-v2-spike/results/VERDICTS.md`. The "Shapes" section of the first file is the wire contract every Antigravity task builds against.

| V | Verdict | Branch built |
| --- | --- | --- |
| V1 auto | **yes**: `availableModes` = `default`, `accept-edits`, `auto`, `plan` | Google default is `auto`; `modes[0] = auto` |
| V2 ids | **yes**: Neon `xhigh/high/medium/low`, Carbon `high/medium/low` (no `xhigh`), Hydrogen `xhigh/high/medium/low`; effort is an id suffix; Claude rows reach `agetor` | Curated Carbon and Hydrogen rows with those effort sets; no curated non-Gemini rows |
| V3 tier | location **yes** (`result._meta.antigravity.tier = {name, id, upgradeUri}` on `session/new`, `resume`, `load`); free value **unknown** | Read `tier.name` for `planType`. D3 rule (1) (free → Hydrogen) is **not built**: the free id was never seen, so the fallback goes straight to `currentModelId` |
| V4 elicitation | **yes**: `clientCapabilities.elicitation = {form: {}}`, method `elicitation/create`, `oneOf`/`anyOf` of `{const,title}` plus a `<q>_other` string per question | D4, with the mapping change below |
| V5 steering | **yes**, but the first prompt is answered at once and the turn ends only on the second reply | D5, with the settle change below |
| V6 subagents | **yes, limited**: `tool_call` named `invoke_subagent`, `rawInput {Prompt, Role, TypeName}`; its `completed` update only acknowledges the launch; no child text | Map launch → `antigravity_subagent` running; finished when the turn ends (failed if the launch call failed) |
| V7 usage | **yes**: `command.data.groups[].buckets[] {id, name, window, remaining_fraction, reset_time, description?}`; no plan field; signed out exit 1 | Parse it; an epoch `reset_time` means no reset |
| V8 models | **yes**: the existing `parseAntigravityModelList` reads it unchanged | Reuse |
| V9 agy MCP | **unknown** (entry accepted and listed; `tools/call` never reached the wire). Also: agy omits `mcpCapabilities`, and `auto` mode asks a person before every MCP tool call | antigravity uses the **block** channel; no `mcpServers` is added to the antigravity driver |
| V10 S-facts | **yes** except `agy -p` id resume and key `authenticate` (not run). Not signed in is `-32000 "Authentication required"` from `session/new` | Calibrate to the shapes; the two unrun facts stay as #321 built them |
| V11 per kind | claude-code **proven**, codex **proven** (needs an approval override), fx **proven** (yolo), cursor **unknown** (the one prompt hit "Upgrade your plan"), gemini/copilot **not proven**, opencode **not per-session** | `PIPELINE_MCP_KINDS = {claude-code, codex, fx}`; every other kind uses the block |
| V12 version | **yes**: 1.5.22 | — |

### Plan changes made while implementing (**unratified**)

The owner has not approved these. Each is the narrowest reading that makes the proven wire shapes work.

- **PC1 (trust, extends D13).** The Claude launch also passes `--allowedTools mcp__pipeline__delegate mcp__pipeline__helper_status`, and the Codex launch also passes `-c mcp_servers.pipeline.default_tools_approval_mode="approve"`. Without them Claude asks a person before each call and `codex exec` denies the call outside a worktree (V11). The auto-approval covers only the two pipeline tools, which the runner already limits to the step's persona list and cap, and which the text block reaches with no approval at all.
- **PC2 (D11).** cursor and antigravity use the block, not MCP (V9, V11). T44 therefore changes only the fx driver; the cursor and antigravity drivers keep `mcpServers: []`.
- **PC3 (D13, fx).** fx gets the entry on `session/new`, `load` **and** `resume` (it sends none on resume today).
- **PC4 (D4).** The mapper reads `oneOf`/`anyOf` `{const,title}` (and `enum`), `type: "array"` as multi-select, and folds each `<q>_other` string into that question's free-text option. The 8-field limit counts **questions**, not raw properties.
- **PC5 (D5).** With a steer outstanding the driver ignores the superseded prompt's reply and settles on the last prompt's. `steer()` resolves `true` when the superseded prompt is answered (the acknowledgement V5 shows) and `false` on an error reply to the steer or a timeout.
- **PC6 (new, V10/surprise 3).** When a turn ends `end_turn` right after a permission was rejected, with no assistant text after it, the driver posts a status line saying so, instead of a silent success.
- **PC7 (D6).** A `usage_update` with `used: 0` (sent right after `session/new`) draws no chip row.
- **PC8 (D2).** Because V3's free value is unknown, no code branches on a free tier.
- **PC9 (T16).** `modeForPrimary` keeps its `codeMode` parameter (a key class's Code target is `yolo`, not `CODE_PLAN_MODE.antigravity.code`); the Antigravity-only `codeVariants(..., allowed)` argument is removed instead.
- **PC10 (new, T16).** An untouched Antigravity default is not written to `lastMode:antigravity`, so a launch on a key account doesn't make Full access the preselected mode on a Google account. A value the old build already stored there is now honored.
- **PC11 (T18).** A scripted `agetor add --agent antigravity` on a second account reads that harness row to get its class default.
- **PC12 (trust, W1 review).** The `lastMode:antigravity` preference is shared by every sign-in class, so only a remembered asking mode (`ask`, `askAll`, `plan`) is honored; a remembered `auto` or `yolo` is ignored and the harness's class default applies. Without this, a key account's Full access would be preselected on a Google account.
- **PC13 (trust, W1 review, I5).** `PATCH /harnesses/:id` refuses a non-app caller that adds or changes `GEMINI_API_KEY` / `GOOGLE_API_KEY` on an Antigravity harness (it accepted that before this change).
- **Note (D3 reach, found in W2).** `createTask` stores a model even when none is passed (`input.model ?? resolveDefaultModel(…)`), so `task.model == null` holds only for rows with no model of their own, such as a profile that names none. The D3 fallback therefore rarely fires; an ordinary task whose stored default isn't offered fails closed with the fix-it. Built as the plan says; covering a stored-but-never-picked default needs a way to tell it from a pick.
- **PC14 (W2).** Antigravity usage meters carry the model group as `scope`, so none is a blocking meter: the Harnesses panel shows them all, the app bar's headroom figure stays empty and never says "Out of quota" (one model group's exhaustion must not mark the whole account).
- **PC15 (W2).** `POST /ask-questions/:id/answer` keeps answering an unknown card id with 200 `{ok:false}` (the existing contract the webview reads as "already resolved"), not the 404 in T25(1).
- **PC16 (W2 review).** A steer agy had already accepted whose turn then fails or is stopped is saved to the task's message backlog with a status line, not sent again by itself (a re-send could repeat the instruction's side effects). A steer agy never accepted is still re-queued.
- **PC17 (W2 review).** A late steer acknowledgement doesn't end the turn, and elicitation forms and subagent titles and prompts are size-capped at the driver.
- **PC5/D5 amended (W2 review).** A steer has no deadline: `steer()` stays pending until agy takes it (`true`), refuses it (`false`) or the turn ends (`false`). Only an `end_turn` reply without `usage` counts as the superseded one; a reply with `usage` ends the turn. A deadline let a late acknowledgement kill agy mid-work and send the line twice. This overrides the timeout wording in PC5 and D5.
- **PC18 (W3 review, amends T31(4)).** The MCP-channel step prompt carries one short fallback line describing the `<delegate>` block, to be used only when the `delegate` tool isn't available. Without it D11's run-time fallback can't work: the agent is never told the format.
- **PC19 (W3 review).** A `<handoff>` quoted inside a `<delegate>` block stays quoted even when that block's JSON is invalid (D15), and the code-fence strip is linear.
- **W4 requirements from the W3 reviews.** T40: exclude `delegate` from the `user-ask` rewrite; a `<delegate>` from a step with no personas still gets the reminder path; no `@`-reference expansion on helper prompts; cap what a round stores; refuse delegation for finished or retried executions; gemini's 4 KB argv cap applies to results messages and helper tasks. T45: bound the MCP request body before reading it whole.
- **PC20 (W4).** A step execution takes at most 20 delegation rounds, so a repeated malformed or rejected request can't loop. A failed step keeps its helpers running (D17 doesn't list failure); Retry or Stop cancels them. Results delivery retries on the busy backoff, then blocks the step.
- **PC21 (W4).** Helper prompts and the results message are not `@`-expanded, by an explicit option, with no character added to either.
- **PC22 (W4 review).** At most 8 helpers run at once for one step execution (even with a null cap), and stored helper results have a total size budget. A block written in the same turn as an MCP delegation is ignored. The cap and the round limit stay per execution, so Retry doesn't reset them (D18 as written; owner to confirm).
- **PC23 (owner decision, 2026-12-02).** A step in `plan` or `ask` mode may delegate to a persona in a full-access mode: accepted, as long as the persona's agent offers that mode. A persona whose stored mode its agent and model don't offer is refused with a reason, never run on a default.
- **Note (T15).** A built-in row a person turned on and then off before this change has no `harness_auto_enabled` record, so it is turned on once more (grill #8 as written).

## 3. Approach & key decisions

### Decisions

| # | Decision | Basis |
| --- | --- | --- |
| D1 | **The gate's decision function is deleted, not loosened.** After grill decisions 1, 2 and 4, `antigravityGate` has no rule left to check. `src/shared/antigravity-gate.ts` keeps its path, with a new header ("Antigravity sign-in class and mode helpers"). It keeps the sign-in class, `ANTIGRAVITY_SIGN_IN_HINT`, `AGY_INTERNAL_FLAGS`, `antigravityDefaultMode`, `antigravityCodePlanModes` and `antigravityAcpModeId`, and adds `ANTIGRAVITY_TERMS_URL`. Deleted: `AntigravitySource`, `AntigravityGateCode`, `AntigravityGateResult`, `GOOGLE_MODES`, `KEY_MODES`, `antigravityAllowedModes`, `isGeminiModelId`, `filterAntigravityModels`, `antigravityGate`, `antigravityGateStatus`, `ANTIGRAVITY_LIMITS_LINE`, and `ANTIGRAVITY_FAQ_URL` (no use is left once the notice and limits line go). Keeping the path avoids import churn across the 10 parallel W1 tasks. | evidence (grep §2.3; grill #1, #2, #4) |
| D2 | **Class default.** Add `export const ANTIGRAVITY_GOOGLE_DEFAULT_MODE` in `antigravity-gate.ts`, `"auto"` on V1-yes and `"yolo"` on V1-no. `antigravityDefaultMode(cls)` returns it for `google-account` and `"yolo"` for key classes. `AGENT_OPTIONS.antigravity.modes` is ordered `[auto, ask, askAll, plan, yolo]` on V1-yes and `[yolo, auto, ask, askAll, plan]` on V1-no, so `modes[0]` equals the Google default. Add `defaultModeForHarness(h: Pick<Harness,"kind"\|"home"\|"env">): string` to `types.ts`, next to `defaultModeFor`. It returns `antigravityDefaultMode(antigravitySignInClass(h))` for antigravity and `defaultModeFor(h.kind)` otherwise. Every class-default site in §2.3 calls it. | owner (grill #3), with its fallback |
| D3 | **Fallback when no model is stored.** Add `AgentRunOptions.modelIsDefault?: boolean`, set by the orchestrator where it substitutes `DEFAULT_MODEL` (`:3180`, `:10424`). It is threaded through `buildCommand`'s antigravity block into `AntigravityAcpLaunch.modelIsDefault`. In `configureSession`, when the composed default isn't offered and `modelIsDefault` is true, the rule order is: (1) the tier read says free and a Hydrogen id is offered → Hydrogen; (2) the session's `currentModelId` → that model; (3) otherwise the existing fix-it. A status line names the model used. The same order applies in the no-list branch (`:878-886`) when `set_model` is refused. When `modelIsDefault` is false, behavior is unchanged: fail closed. | owner (grill #5) |
| D4 | **Elicitation.** On V4-yes: advertise the capability key V4 names, and handle the V4 method in `handleRequest`. Map a flat object schema to an OpenCode-style form:<br>• a string `enum` becomes options;<br>• a boolean becomes Yes/No;<br>• a string, number or integer becomes free text (`allowCustom`).<br>Register it through `registerAntigravityAskQuestions` (`source: "antigravity"`). An answer replies `accept` with the content. A dismissed card or ended turn replies `cancel`. A schema that can't be mapped (nested object, array, more than 8 fields) replies `decline` and posts a status line. On V4-no: advertise nothing; questions stay in chat; the current -32601 path stays. | owner (grill #19), fleet `444c1520` |
| D5 | **Steering.** On V5-accepted: add `steer(text)` to the antigravity `SpawnedAgent`. While `promptInFlight`, it sends `session/prompt` with the same session id (already allowlisted), capped at fx's `STEER_MAX_BYTES`. It resolves `true` when V5's acknowledgement arrives and `false` on error or timeout. The orchestrator's busy branch steers only when the queue is empty (fx rule) and re-queues on `false` with a status line. The stub gets a prompt queue. On V5-rejected: no `steer`; follow-ups keep queueing; record it in `harness-antigravity.md`. | owner (grill #20), fx precedent, fleet `15309608` (OpenCode ACP rejects it) |
| D6 | **The chip.** `usage_update {used,size}` becomes a status row `FX_USAGE_STATUS_PREFIX + JSON` with the same payload fx emits. `RunPanel.tsx:2063` adds `antigravity`. | owner (grill #21) |
| D7 | **Tier.** The driver reads `_meta.antigravity.tier` from wherever V3 says and calls `onTier(tier)`. The orchestrator forwards it to `noteAntigravityTier(harnessId, tier)` in the usage module, an in-memory map with no persistence. The usage reader uses that value as `planType` when `agy usage --json` doesn't report a plan. D3 uses it within the same turn. | owner (grill #15) |
| D8 | **Usage reader.** Add `src/bun/usage/antigravity-usage.ts`, the first reader that spawns a CLI:<br>• it runs `coreSpawn([bin, "usage", "--json"], { env: childEnv(harnessEnv(h)), cwd: dataDir })`, bounded at 20 s and 256 KB of stdout;<br>• below 1.5.22 (`cliVersionSatisfies` on the cached version), it returns `status: "unavailable"` with reason "Update agy to 1.5.22 or newer to see usage." and spawns nothing;<br>• a non-zero exit or bad JSON returns `status: "error"` with a fixed reason, never stderr text.<br>Add `USAGE_ON_DEMAND_KINDS = new Set<AgentKind>(["antigravity"])` to `types.ts`; `pollAllUsage` skips those kinds. Triggers:<br>• Refresh, forced (existing route);<br>• the Harnesses panel opening, not forced (the route gains `?force=0`), once per open;<br>• each Antigravity turn's settle, not forced, fire-and-forget from the orchestrator's settle hook (60 s floor). | owner (grill #11-#13), fleet `f444bcb6` |
| D9 | **Models sweep.** Remove the `background` skip for antigravity (`agent-discovery.ts:1540-1548`). Boot and the 15-minute timer now run `agy models`. The parser is reused, or extended per V8. | owner (grill #14) |
| D10 | **The boundary test is rewritten in place** (`antigravity-no-usage-checks.test.ts` keeps its name). It allows exactly these:<br>• antigravity in `USAGE_SUPPORTED_KINDS` and in `USAGE_ON_DEMAND_KINDS`;<br>• under `usage/`, the text `antigravity` or `agy` only in `antigravity-usage.ts` and in the poller's `USAGE_PROVIDERS` entry and on-demand skip, and the argv `usage --json` only in `antigravity-usage.ts`;<br>• `_meta` in the driver only on the tier read and the elicitation capability, if V4 needs `_meta`.<br>It still bans, and pins:<br>• Google endpoint names;<br>• internal flags;<br>• quota, usage and tier ACP methods in `ALLOWED_OUTGOING_METHODS`;<br>• antigravity in `HARNESS_STACK_KINDS`;<br>• a non-null limit signal;<br>• `systemPrompt` use (out of scope).<br>It also pins "`pollAllUsage` never calls the antigravity provider". | owner (grill #15, #16) |
| D11 | **Delegation channel per kind.** Add `PIPELINE_MCP_KINDS: ReadonlySet<AgentKind>` to `shared/pipeline.ts`, filled from the V11 and V9 verdicts. Expected: claude-code, codex, fx, cursor and antigravity get MCP; gemini, copilot and opencode get the block. For OpenCode, server-level MCP would expose one step's token to every session on that harness's shared server, so it gets the block unless V11 proves per-session registration. The step prompt describes **one** channel (v2 §3.1). The runner parses a `<delegate>` block on every step settle whatever the channel, so an agent whose MCP fails at run time can still fall back to text. | v2 design; reasoning for OpenCode |
| D12 | **MCP auth.**<br>• The route `POST /mcp/pipeline/:stepTaskId` takes a new `ROUTE_POLICY` caller kind, `"step"`, and a new `ApiCaller` value `"step"`.<br>• In `wrapHandler`, a `step` route reads `Authorization: Bearer <t>`. It answers 401 when `t` is the master or CLI token or doesn't verify; there is no fallthrough to `resolveCaller`.<br>• Token: `stepToken(id) = hex(HMAC-SHA256(key, "pipeline-step\0" + id))`. The key is 32 random bytes in `<dataDir>/pipeline-mcp.key`: created 0600 with `O_EXCL`, read no-follow, regenerated if missing. Verification is constant-time (export `tokenMatches`). The derivation survives core restarts, so a live Claude REPL keeps a valid token.<br>• `remote: "none"`.<br>• Every minted token goes through `registerLogSecret`.<br>Option (a), handling the route in `fetch()` like the WebSocket, was rejected: it leaves the table, the startup coverage check and the boot gate. | reasoning; **unratified U1–U3 (§8)** |
| D13 | **Token delivery per kind, never in argv or `tmux -e`.**<br>• Claude: a 0600 `<dataDir>/pipeline-mcp/<stepTaskId>.claude.json` holding `{mcpServers:{pipeline:{type:"http",url,headers:{Authorization}}}}`, passed with `--mcp-config <path>`. No `--strict-mcp-config`, so the user's own servers stay. (Location superseded in the third fix round, §10: the file is `<dataDir>/pipeline-mcp.<stepTaskId>.claude.json`, with no folder of its own.)<br>• Codex: `-c mcp_servers.pipeline.url="…" -c mcp_servers.pipeline.bearer_token_env_var="PIPELINE_MCP_TOKEN"`. The variable comes from a 0600 env file the inner `sh -c` sources and deletes.<br>• ACP kinds (fx, cursor, antigravity): `{type:"http", name:"pipeline", url, headers:[{name:"Authorization", value}]}` on `session/new`, `load` and `resume`, sent only when `agentCapabilities.mcpCapabilities.http === true`; otherwise a status line.<br>• Each file is rewritten at every launch and removed when the step's execution settles or is cascaded.<br>The exact flags follow V11. A kind V11 doesn't prove goes to the block channel (D11). | security.md:82 precedent; V11 |
| D14 | **Results delivery.** When every helper in a round has settled, the runner composes one message (`composeHelperResultsMessage`, nonce-fenced untrusted content per helper). It sends it with `sendInput(currentRunRow(step).id, text, { onlyIfIdle: true })`, reusing the reminder's busy-recheck scheduling. A withheld or busy send leaves `deliveredAt: null` and is retried on the next settle or recheck. There is no one-shot cap. | v2 design; current `deliverHandoffReminder` (`:3271`) |
| D15 | **Settle classification for a step.** In `settleStepRun`, after the hold and live checks (`:3815/3826`) and before step (8) (`:3967`):<br>(a) a valid `<handoff>` wins: running helpers are cancelled with a status line, then the normal advance;<br>(b) else a valid `<delegate>` block → `StepResponseKind "delegate"`, launch the round, stay active, no reminder;<br>(c) else an undelivered round in this execution → stay active, no reminder (the results turn resumes it);<br>(d) else the existing step (8).<br>A malformed `<delegate>` block is reported in the next turn as a rejected round. It never fails the step. | v2 §3.3, adapted to `:3772` |
| D16 | **Helper lifecycle.**<br>• A helper with a valid `<handoff>` maps `status: done` → `succeeded` and `blocked` → `failed`.<br>• No handoff → `failed` ("ended without a handoff"), with the last assistant message (2 KB) as the fenced summary.<br>• A non-zero exit → `failed`. Its own Stop → `cancelled`.<br>• Helpers get no handoff reminder.<br>• Helpers can't delegate. Their prompt has no Delegation section and no MCP registration. The endpoint refuses a task with `helperOfTaskId != null`, and a launch with one never registers MCP. | owner (grill #26) |
| D17 | **Cascades.**<br>• `cancelPipelineRun`, `retryPipelineStep`, `retryActiveExecutions`, `advancePipeline` (past a step), `startPipelineRun` restart, delete, archive and reconcile all call `cancelHelpersOf(parentId, stepTaskId?)`.<br>• `reconcilePipelineRuns` marks a round entry `running` whose helper run isn't live as `failed: interrupted`, then delivers the round.<br>• A Stop on one helper fails only that helper. | owner (grill #26), v2 §3.3 |
| D18 | **Request shape.**<br>• `delegate({requests:[{persona, task, context?}]})` returns `{round, accepted:[{helperId, persona}], rejected:[{persona, reason}]}` immediately. `helper_status({helperIds?})` returns this step's helpers.<br>• `persona` matches a snapshot profile id first, then a case-folded name; an ambiguous name is rejected.<br>• Limits: 8 requests per round, `task` ≤ 8 000 chars, `context` ≤ 16 000 chars.<br>• Cap: `helpers already launched in this execution + accepted ≤ step.subagents.cap` (null = no cap).<br>• No path parameters, so the D24 path gate doesn't apply.<br>• No cancel tool (not in v2's design). Depth 1. | v2 §3.1; owner (grill #25, #26) |
| D19 | **MCP server name `pipeline`.** Never `agetor`: `hook-installer.ts` strips that key, and prompts never name the product. Tool descriptions are neutral. | v2 open Q3; CLAUDE.md |
| D20 | **The canvas reads helper tasks.**<br>• `subagentSatellites` takes helper tasks from the run view's `steps` payload (`helperOfTaskId`).<br>• `matchSubagentToProfile` and the `listSubagents` polling are deleted.<br>• A new `failed` visual.<br>• A satellite with pending questions shows the attention state.<br>• "Open transcript" opens the helper task, and RunPanel shows a helper strip: "Helper for step `<step>` · persona `<name>`", with Open pipeline. | v2 §3.5; grounding notes 10, 11 |
| D21 | **The CLI and TUI paths need no new code beyond the lift.** `agetor add --agent antigravity --start`, `agetor send` and the TUI work once T11 and T18 land. Positive tests and README docs are the deliverable. No parent link. | owner (grill #22) |

### Verdict branches (D-V): what each W0 outcome makes the later task build

| Verdict | Yes / proven | No / unproven | Unknown (spike failed or skipped) |
| --- | --- | --- | --- |
| V1 auto | `auto` default; `modes[0]=auto` | `yolo` default; `modes[0]=yolo`; a session without `auto` fails closed when picked | Treat as **no** (fail closed: `yolo` is always available) |
| V2 ids | Carbon and Hydrogen rows use the observed ids and effort form | Rows use `gemini-4-carbon` / `gemini-4-hydrogen` with the Neon effort form, and discovery corrects them | Same as no |
| V3 tier | Read at the observed location; "free" detection uses the observed value | No tier read; D3 skips rule (1); `planType` comes from `agy usage` only | Same as no |
| V4 elicitation | D4 as written | Don't advertise; chat fallback; `C8` documented as "questions arrive in chat" | Same as no |
| V5 steering | D5 as written | Keep the queue; record why | Same as no |
| V6 subagents | Map them (`antigravity_subagent`) | Map nothing; record the shape | Same as no |
| V7 usage | Parse the observed schema | `status: "error"` with "agy usage returned an unexpected format"; owner notified in the PR | Build against the stub schema; the owner smoke must confirm it before merge |
| V8 models | Reuse or extend the parser | Keep the text parser | Keep the text parser |
| V9 agy MCP | antigravity ∈ `PIPELINE_MCP_KINDS` | antigravity uses the block | Block |
| V11 per kind | The kind ∈ `PIPELINE_MCP_KINDS` with the proven flags | The kind uses the block | Block |

### Alternatives rejected

- **Delegation v2 as a follow-up PR.** The owner overrode this (grill #27).
- **A Settings toggle for the lift.** The owner rejected it (grill #7).
- **Persisting a random per-step token in the step record instead of HMAC.** Same exposure, more state to write and clean up, and the claude respawn path would need to read it back.
- **Server-level MCP for OpenCode.** It isn't scoped to a step (D11).
- **`--strict-mcp-config` for Claude.** It would silently drop the user's own MCP servers during a step (U4).

### Pinned interfaces

Tasks in one wave code against these names. Change one only by editing this section first.

```ts
// src/shared/antigravity-gate.ts (T10)
export const ANTIGRAVITY_TERMS_URL = "https://antigravity.google/terms/";
export const ANTIGRAVITY_GOOGLE_DEFAULT_MODE: "auto" | "yolo"; // per V1
export function antigravityDefaultMode(cls: AntigravitySignInClass): "auto" | "yolo";
// src/shared/types.ts (T10)
export function defaultModeForHarness(h: Pick<Harness, "kind" | "home" | "env">): string;
// src/shared/types.ts (T24)
export const USAGE_ON_DEMAND_KINDS: ReadonlySet<AgentKind>; // {"antigravity"}
// Subagent.parentKind gains "antigravity_subagent"

// src/bun/antigravity-acp.ts (T20) — AntigravityAcpLaunch gains:
modelIsDefault?: boolean;
onQuestion?: (q: AntigravityElicitation) => Promise<{ action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" }>;
onTier?: (tier: string) => void;
onSubagent?: (e: AntigravitySubagentEvent) => void;
onSteerDropped?: (texts: string[]) => void;
mcpServers?: AcpMcpServerHttp[];             // T44
// SpawnedAgent for antigravity gains: steer(text: string): Promise<boolean>
// src/bun/interactions.ts (T21)
export function registerAntigravityAskQuestions(input: {...}): { id: string; answer: Promise<AntigravityAskAnswer> };
export function answerAntigravityAsk(id: string, body: unknown): AnswerResult;
// src/bun/usage/antigravity-usage.ts (T22)
export const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";
export function fetchAntigravityQuota(h: Harness, opts?: { force?: boolean }): Promise<HarnessQuota>;
export function noteAntigravityTier(harnessId: string, tier: string): void;

// W2 shapes, pinned before the wave (calibrated to the T01 transcripts):
// src/bun/antigravity-acp.ts (T20 exports; T21 consumes)
export interface AntigravityAskField {
  key: string;                       // schema property name, e.g. "q1"
  question: string;                  // property title (else the key)
  multiple: boolean;                 // type "array" with items.anyOf / enum
  custom: boolean;                   // takes typed text (plain field, or a declared `<key>_other`)
  options: Array<{ value: string; label: string; description?: string }>;  // from oneOf/anyOf {const,title} or enum
  otherKey?: string;                 // typed text is sent under this property (agy's `<q>_other`)
  type: "string" | "number" | "integer" | "boolean" | "array";
}
export interface AntigravityElicitation { requestId: string; message: string; fields: AntigravityAskField[] }
export type AntigravityElicitationReply =
  | { action: "accept"; content: Record<string, unknown> } | { action: "decline" } | { action: "cancel" };
export type AntigravitySubagentEvent =
  | { phase: "started"; toolCallId: string; title: string; prompt: string }
  | { phase: "finished"; toolCallId: string; status: "completed" | "failed" };
// onQuestion?: (q: AntigravityElicitation) => Promise<AntigravityElicitationReply>
// onTier receives the tier's `name` (e.g. "Google AI Pro")
// src/bun/interactions.ts (T21 exports; T25 consumes)
export function registerAntigravityAskQuestions(args: { taskId: string; runId: string; elicitation: AntigravityElicitation }):
  { id: string; req: AskQuestionsRequest; answer: Promise<AntigravityElicitationReply> };
export function answerAntigravityAsk(id: string, body: { answers?: unknown; skip?: unknown }):
  { ok: true } | { ok: false; status: 400 | 404; error: string };
// The card is the OpenCode form shape with `source: "antigravity"` (questions[].id = field key,
// allowCustom per question, allowReason false); the answer body is the OpenCode one
// ({answers:[{selected, selectedOptionIds?, custom?}]} or {skip:true}); skip replies `cancel`.

// src/shared/types.ts (T30)
export interface DelegationRequest { persona: string; task: string; context?: string }
export interface DelegationHelper {
  taskId: string; profileId: string; persona: string; task: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  summary?: string; artifacts?: string[]; openQuestions?: string[]; error?: string;
}
export interface DelegationRound {
  seq: number; requestedAt: number; source: "mcp" | "block"; nonce: string;
  helpers: DelegationHelper[]; rejected: { persona: string; reason: string }[];
  deliveredAt: number | null;
}
// PipelineStepRecord.delegations?: DelegationRound[]; StepResponseKind |= "delegate"
// Task.helperOfTaskId?: string | null; helperRound?: number | null; helperProfileId?: string | null

// src/shared/pipeline.ts (T31)
export const PIPELINE_MCP_SERVER_NAME = "pipeline";
export const PIPELINE_MCP_KINDS: ReadonlySet<AgentKind>;           // per V9 + V11
export function delegationChannelFor(kind: AgentKind): "mcp" | "block";
export const DELEGATION_LIMITS = { requestsPerRound: 8, taskChars: 8000, contextChars: 16000 } as const;
export function parseDelegateBlock(text: string, opts: { codeAware: boolean }):
  { ok: true; requests: DelegationRequest[] } | { ok: false; error: string } | null;
export function composeHelperPrompt(input: HelperPromptInput): string;
export function composeHelperResultsMessage(round: DelegationRound, stepName: string): string;
// src/shared/handoff-locator.ts (T31)
export function findTaggedBlocks(text: string, tag: "handoff" | "delegate", opts: { codeAware: boolean }): TaggedBlock[];

// src/bun/pipeline-mcp.ts (T32)
export function stepTokenFor(stepTaskId: string): string;
export function verifyStepToken(stepTaskId: string, presented: string): boolean;
export function handlePipelineMcp(body: unknown, ctx: { stepTaskId: string }, deps: PipelineMcpDeps): Promise<Response>;
export interface PipelineMcpDeps {
  requestDelegation(stepTaskId: string, requests: DelegationRequest[], source: "mcp" | "block"):
    Promise<{ ok: true; round: number; accepted: { helperId: string; persona: string }[]; rejected: { persona: string; reason: string }[] } | { ok: false; error: string }>;
  helperStatus(stepTaskId: string, helperIds?: string[]): Promise<DelegationHelper[] | { error: string }>;
}
// src/bun/pipeline-runner.ts (T40): exports requestDelegation, helperStatus (the PipelineMcpDeps shapes)
// src/bun/agents.ts (T42): AgentRunOptions.pipelineMcp?: { url: string; token: string; stepTaskId: string; claudeConfigPath?: string; envFile?: string }
// src/bun/pipeline-mcp-registration.ts (T41)
export function pipelineMcpRegistration(kind: AgentKind, mcp: { url: string; token: string; stepTaskId: string }): PipelineMcpLaunchPieces;
export function releasePipelineMcp(stepTaskId: string): Promise<void>;          // removes the 0600 files
```

## 4. Work breakdown — implementation tasks

Rules for every task:

- Tests must be able to fail. Show each new test red against a broken copy of the behavior before calling the task done.
- Acceptance always includes `bun run typecheck` and `bun run lint:async` on the task's files, and its own test files green.
- Subagent briefs forbid `git stash` / `pop` and checkout of files the task doesn't own (memory).
- Export `PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"` first. A fresh worktree needs `bun install`.

### W0 — Contract and live facts (no product code)

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T00** | Spec amendment | `docs/specs/antigravity-acp-compliance.md` (header and `## Amendments` only) | — | (1) A new `### From the terms rewrite (seen 2026-12-01) and the grill of 2026-12-02` subsection quotes the §6 paragraph and the FAQ answer verbatim from the investigation's §1.1, plus the owner's post line, with retrieval dates. It also quotes the agy 1.5.22 changelog line for `agy usage`, fetched from Google's changelog page; if the page doesn't list it, quote `agy usage --help` from T01's results and say so. (2) A table maps every R1–R7 rule to lifted, kept or changed, with the grill decision number. (3) `git diff` shows no byte changed below `## Spec text (rev 10, verbatim)`. (4) It is committed alone, as the first commit on the branch, before any code. | none | — (docs) |
| **T01** | Live Antigravity spike on the owner's login, with consent (grill #28, #29) | `docs/plans/antigravity-acp-compliance-spike/agy_acp_spike.py`, `…/README.md`, `…/mcp_stub.py` (new), `…/results/` (new) | — | (1) Record `agy --version`, run `agy update`, record the version again; V12 ≥ 1.5.22. Otherwise stop and report blocked. (2) The kit gains cases, each with a fixed prompt written into the script and run in a fresh scratch dir under the session scratchpad:<br>• **M+** is M plus the `agetor` clientInfo; it records `availableModes`, the full `availableModels`, every `_meta`, and `session/new` with an HTTP `mcpServers` entry pointing at `mcp_stub.py` (0 prompts);<br>• **P** ("Reply with the single word READY.", mode `auto`);<br>• **E** (a capability candidate from the 1.5.18 strings, a prompt asking it to ask a two-option question; it answers option 1);<br>• **S** (a long counting prompt; a second `session/prompt` after the first chunk);<br>• **A** (a read-only subagent task inside the scratch dir);<br>• **C** (call the stub's `ping` tool);<br>• **Q** (`agy usage --json` and `agy usage`);<br>• **D** (`agy models`);<br>• **U** and **L** as before.<br>(3) At most 15 `session/prompt` calls across all cases, Gemini models only. Permission requests are answered by a fixed rule: allow-once only for a read inside the scratch dir, reject everything else. No `oauth-personal` `authenticate`. No internal flag. No Google endpoint. Transcripts mask key, token, email and secret values, and replace the home directory path with `~`, so no account name or user name is committed. (4) A dry run against the stub runs first. (5) `results/VERDICTS.md` gives V1–V10 and V12 a verdict line each, citing the transcript line that proves it. | external (owner account), platform | — (spike) |
| **T02** | Per-launch MCP registration spike (delegation v2) | `docs/plans/pipeline-subagents-v2-spike/` (new): `mcp_stub.py`, `README.md`, `results/VERDICTS.md`, transcripts | — | (1) `mcp_stub.py` is a stdlib streamable-HTTP JSON-RPC server. It logs `initialize`, `tools/list` and `tools/call`, and rejects a request without the expected bearer token. (2) Each kind is probed in a scratch dir. First a registration-only probe (no prompt) where the CLI connects at startup. Then **at most one** fixed prompt per kind ("call the `ping` tool of the `pipeline` server") that must reach `tools/call` with the header:<br>• claude-code `--mcp-config <0600 file>` without `--strict-mcp-config` (also record whether the user's own servers stay);<br>• codex `-c mcp_servers.pipeline.url` plus `bearer_token_env_var`;<br>• fx and cursor ACP `mcpServers` (fx in yolo with `deepseek/deepseek-v4-flash`);<br>• gemini: any per-launch mechanism (help text, then `GEMINI_CLI_SYSTEM_SETTINGS_PATH` if it exists);<br>• copilot: help text only, skipped if not installed;<br>• opencode: per-session MCP on the HTTP API, by reading the server's OpenAPI with no prompt, `opencode-go/*` models.<br>(3) `VERDICTS.md` gives V11 per kind: proven, not proven or unknown, with the exact flag. (4) No user config file is written; the modification times of the user's own CLI config files (`~/.claude.json`, `~/.codex/config.toml`, and the others) are unchanged. Never `cat` `~/.codex/config.toml` whole (memory: it holds secrets). (5) Transcripts are masked as in T01. | external | — (spike) |
| **T03** | Record the verdicts in this plan | `docs/plans/antigravity-tos-update.md` (fills §2.6 "W0 verdicts", and Status) | T01, T02 | Each V row names its branch from the D-V table. The `PIPELINE_MCP_KINDS` members are listed. Any "unknown" is flagged in §8. | none | — |

### W1 — The lift (R2, R3, R4, R6 and the class-default sites)

Every caller of a deleted export is in this wave, so the barrier stays green.

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T10** | Shared core | `src/shared/antigravity-gate.ts` (+`.test.ts`), `src/shared/types.ts` (antigravity lines only, see Goal), `src/shared/types.test.ts`, `src/shared/pipeline.ts` (`HANDOFF_DELTA_STREAM_KINDS` and its comment), `src/shared/pipeline.test.ts` (delta-kind rows), `src/shared/bundle-import.ts` (+`.test.ts`) | T03 | (1) D1 exports exactly. A grep of `src` for the deleted names finds none outside this task's own tests. (2) `ANTIGRAVITY_GOOGLE_DEFAULT_MODE` and the `modes` order follow V1 (D2). Hints drop "needs an API key". (3) `defaultModeForHarness` rows: antigravity built-in → Google default; antigravity with home and `GEMINI_API_KEY` → `yolo`; with home and `AGY_ADC_AUTH=true` → `yolo`; codex → `auto`; fx → `yolo`. (4) `CODE_PLAN_MODE.antigravity.code` equals the Google default. (5) `AUTO_ENABLE_KINDS` has antigravity, with the comment rewritten. (6) Curated Carbon and Hydrogen rows per V2; no non-Gemini rows. (7) `handoffScanIsCodeAware("antigravity") === true`; `gemini` stays false. (8) Bundle import issues no `antigravity-pipeline` warning and has no `personOnly` op flag. | trust | Imported by every W1 task |
| **T11** | Server lift | `src/bun/server.ts`, `src/bun/antigravity-caller.ts`, `src/bun/bundle.ts`, `src/bun/db-core/ops/bundle-ops.ts`, `src/bun/server-antigravity.test.ts`, `src/bun/bundle-endpoint.test.ts` | T10 (same wave, pinned D1) | (1) The helpers at `:1745-1785` and the 11 call sites in §2.3 are gone. (2) A CLI-token row on a Google-account harness returns 200/201 for each of: POST /tasks, start, `POST /runs/:id/input`, an ask answer, an fx-permission answer, profile create and duplicate, PATCH mode `yolo` and model `claude-opus-5-5`, bundle import with an Antigravity step, and the clone explainer. (3) PATCH and profile writes with `auto` / `yolo` / a non-Gemini model return 200 on every class. (4) Still refused for the CLI token: writing a key, changing the class (`desktop-only`), reading an env value (redacted `••••`), and shell-env on a key harness. (5) The old source-scan test is rewritten to assert that no handler references `antigravityCliRefusal`, `personOnlyRefusal` or `antigravity-person-only`. | trust | Route table (existing) |
| **T12** | Orchestrator lift and class defaults | `src/bun/orchestrator.ts`, `src/bun/orchestrator-antigravity-acp.test.ts` | T10 | (1) No `antigravityGateResult`, `antigravityTurnRefusal` or `AntigravityTurnRefusal` remain; the start gate `:2908-2915` and the call sites `:9491-9494`, `:10332-10335`, `:10362-10365`, `:10460-10470`, `:13703-13713` are gone. (2) A pipeline step task, and a person's send into a step, both spawn on a Google-account harness. (3) The status line at `:3276` and the agent change at `:7356` use `defaultModeForHarness`: switching to a key-class antigravity harness stores `yolo`. (4) The stale `agy -p` comments at `:10302-10317` and `:10350-10354` are fixed. | trust, state | `startTask`, `sendInput` |
| **T13** | Runner lift | `src/bun/pipeline-runner.ts`, `src/bun/pipeline-runner.test.ts` (the rows at 7028–7079 rewritten) | T10 | (1) `buildSnapshot` no longer refuses a Google-account agent or a delegation-list profile (`:966-996`), and neither does the per-step path (`:1856`, `:1933`). (2) Positive rows: start a run whose step agent is a Google-account antigravity profile → the step task spawns; Retry of that step → spawns; Restart → spawns; the handoff reminder is delivered. | state | `startPipelineRun` |
| **T14** | Driver, agents and model filter (R3/R4) plus a stub handoff marker | `src/bun/antigravity-acp.ts`, `src/bun/agents.ts`, `src/bun/model-discovery.ts` (`:640-643` only), `src/bun/fixtures/antigravity/agy-acp-stub.ts`, `src/bun/antigravity-acp.test.ts`, `src/bun/agents.test.ts`, `src/bun/model-discovery.test.ts` (`:543` row), `src/test-preload.ts` (comment only) | T10 | (1) `buildCommand` accepts all five modes on every class. `--dangerously-skip-permissions` is passed for `yolo` on every class. `AGY_INTERNAL_FLAGS` are still stripped. (2) The driver has no gate call or Gemini check (`:366-377`). A mode missing from `availableModes` still fails closed with the fix-it; a stub with `modes=default,plan` and mode `auto` gives the fix-it line. (3) `getHarnessModelMap` returns non-Gemini rows for a Google class. (4) The fake antigravity driver uses `defaultModeForHarness` (`:4609`). (5) A stub marker `__stub_handoff__[<next>]` emits a valid `<handoff>` block, in message-level chunks, naming `<next>`. | trust | `spawnAgent` |
| **T15** | The harness row turns itself on | `src/bun/db-core/harnesses.ts` (`:277-279`), `src/bun/harness-auto-enable.ts` (comment `:85`), `src/bun/harness-auto-enable.test.ts`, `src/bun/harnesses.test.ts` (`:237`) | T10 | (1) A missing antigravity row synthesizes `enabled: true`. (2) Built-in antigravity row off, no `harness_auto_enabled` record, `agy` found → enabled once and recorded. (3) Recorded, then turned off manually → stays off. (4) `agy` missing → untouched. (5) An extra account row → untouched. | state | `applyHarnessAutoEnable` (boot) |
| **T16** | Webview launch and step picker | `src/mainview/lib/antigravity-ui.ts` (+test), `lib/use-task-launch.ts`, `lib/launch-state.ts` (+test), `lib/launch-copy.ts`, `components/kanban/ModeControl.tsx`, `NewTaskForm.tsx`, `CreateTaskFromIssueDialog.tsx`, `ResolveConflictsDialog.tsx`, `RunPanel.tsx` (`:8689-8695`, `:8714`, `:8867-8870` only), `components/pipelines/StepPanel.tsx` (+test) | T10 | (1) The mode picker shows all five modes for a Google-account harness, with the class default preselected. (2) The model picker no longer resets a non-Gemini pick. (3) `launchGate` has no `antigravityFix`. `modeForPrimary` loses the `codeMode` parameter that only antigravity used. (4) The step picker lists Google-account antigravity profiles with no warning text; `pipelineSelectableProfiles`, `profileBlocksPipeline` and `PIPELINE_BLOCKED_TEXT` are deleted. (5) The Code/Plan toggle on a key class picks `yolo`. | none | Existing components |
| **T17** | Webview R6 | delete `components/onboarding/AntigravityNotice.tsx` and its `.test.tsx`; `src/mainview/App.tsx` (`:356-357`, `:757`, `:3030-3040`); `components/onboarding/OnboardingChecklist.tsx`; `components/settings/HarnessAccountRow.tsx`; `components/settings/AntigravitySignInField.tsx` (+test); any OnboardingChecklist or HarnessAccountRow test that pins the limits line | T10 | (1) No notice renders. A leftover `antigravityAcpNotice=pending` row is ignored and never read. (2) The harness row and onboarding show an "Antigravity terms" link (`ANTIGRAVITY_TERMS_URL`) and no limits text. (3) The picker copy reads "How this account signs in", and its options still choose the authenticate method. A key class stays desktop-only (unchanged server rule). | none | App shell |
| **T18** | CLI and TUI lift | delete `src/cli/antigravity-cli.ts` and its `.test.ts`; `src/cli/commands/add.ts`, `src/cli/commands/show.ts` (`:234` only), `src/cli/tui/Dashboard.tsx`, `src/cli/api-client.ts` (`:677`), `src/cli/commands/add.test.ts`, `src/cli/tui/Dashboard.test.tsx` (`:2337-2445` rewritten) | T10 | (1) `agetor add --agent antigravity --start` sends create and start with no local refusal. (2) The `add` wizard default for antigravity is the class default (from `antigravitySignIn` on the harness). (3) `show` prints the class default for a null mode. (4) The TUI start and send actions are enabled on a Google-account task (no read-only branch). | trust | CLI entry |
| **T19** | Remote autonomy | `src/bun/remote/autonomy.ts`, `src/bun/remote/content-hash.ts` (`:109`), `src/bun/remote/autonomy.test.ts`, `src/bun/remote/router.test.ts` (one row) | T10 | (1) `effectiveMode` takes an optional harness and uses `defaultModeForHarness`. `content-hash.ts` resolves the harness (not just the kind). (2) The comment and table cover all five modes; `yolo` is no longer described as key-only. (3) A phone answer (`/ask-questions/:id/answer`) on a Google-account antigravity task passes the router: no 403, with the unlock rule per the class default. | trust | `remote/router.ts` |
| **T1D** | Rewrite the house rule now, so agents in W2–W4 don't re-add the guard (investigation §7) | `CLAUDE.md` (`:64`, `:101`, `:141`, `:145` only), `docs/architecture/harness-antigravity.md` (the lifted sections: `:5`, `:34-60`, and `:66-70` reworded) | T10 | (1) `:101` is the grill #17 text verbatim: "Agetor reaches Antigravity only through the unmodified `agy` binary: its ACP server and its own subcommands (`agy usage`, `agy models`). Never Google's endpoints, OAuth tokens or internal flags; no harness stacks; keys fail closed; tests never reach a real agy." (2) `:64`, `:141` and `:145` say no gate, auto-enables, and the class defaults. (3) `harness-antigravity.md` has no person-only, Gemini-only, or ask-only text. Its W2 features are marked "planned in `docs/plans/antigravity-tos-update.md`" until T51. (4) `claudemd-citations.test.ts` is green. | none | — |

### W2 — Antigravity integration

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T20** | Driver: elicitation, steering, chip, tier, subagents, default-model fallback | `src/bun/antigravity-acp.ts`, `src/bun/fixtures/antigravity/agy-acp-stub.ts`, `src/bun/antigravity-acp.test.ts`, `src/bun/antigravity-no-usage-checks.test.ts` | W1, T03 | Elicitation (V4-yes):<br>• a schema with an enum, a boolean and a string → `onQuestion` gets 3 fields; answer → reply `{action:"accept", content}`;<br>• card cancelled → `cancel`;<br>• a nested schema → `decline` plus a status line;<br>• turn killed while a card waits → `cancel` and the card is cleared.<br>Steering (V5-yes): `steer` mid-turn → the stub's queue sees prompt 2, and the turn ends once with both outputs; `steer` after settle → `false`.<br>Chip: `__stub_noise__` → one status row with `FX_USAGE_STATUS_PREFIX` and `{used:10,size:1000}`.<br>Tier: a stub tier value → `onTier("free")` called once per session.<br>Fallback (D3), as rows:<br>• no stored model, Neon not offered, tier free, Hydrogen offered → Hydrogen plus a status line;<br>• no stored model, Neon not offered, no tier → `currentModelId` plus a status line;<br>• stored Neon not offered → fix-it, no spawn of a prompt.<br>Subagents (V6-yes): the stub's subagent marker → `onSubagent` start and finish events. V6-no: none.<br>The stub gains a prompt queue, `models` and `usage --json` subcommands (`AGY_STUB_USAGE_JSON`, `AGY_STUB_VERSION`), and `elicit`, `subagent`, `tier=` and `mcp-http` scenario flags. It logs `mcpServers` it receives.<br>D10 rewrite. | trust, external | `spawnAgent` antigravity branch (T21) |
| **T21** | Orchestrator, agents and interactions wiring | `src/bun/orchestrator.ts`, `src/bun/agents.ts`, `src/bun/interactions.ts`, `src/bun/orchestrator-antigravity-acp.test.ts`, `src/bun/interactions.test.ts` | T20, T24 (same wave, pinned names) | (1) `SpawnAgentArgs` passes `onQuestion`, `onTier`, `onSubagent`, `onSteerDropped` and `modelIsDefault` to `spawnAntigravityViaAcp`. (2) Busy `sendAntigravityTurn` with an empty queue → `steer`; `false` → re-queued plus a status line; non-empty queue → queued (fx rule). (3) `registerAntigravityAskQuestions` persists like the OpenCode forms, is idempotent per request id, and is cleared by `cancelPendingForTask`. (4) An antigravity subagent sink (copilot precedent, id `ag-<run>-<toolCallId>`, `parentKind "antigravity_subagent"`), with boot orphaning. (5) Each antigravity settle calls `refreshOne(harnessId)` fire-and-forget, not forced, once. (6) `modelIsDefault` is true when `task.model` was null at `:3180` and `:10424`. (7) `onTier` → `noteAntigravityTier`. | concurrency, state | Settle hook, `sendInput` |
| **T22** | Usage reader | `src/bun/usage/antigravity-usage.ts` (new, +test), `src/bun/usage/poller.ts` (+`poller.test.ts`) | T24 | Version and output rows:<br>• version 1.5.21 → `unavailable` with the update reason and no spawn;<br>• 1.5.22 with the stub's JSON → meters per V7;<br>• exit 1 → `error` with a fixed reason;<br>• garbage stdout → `error`;<br>• 20 s hang → `error`, child killed;<br>• version unknown (not cached) → one `agy --version` probe through the existing status path, never a guess.<br>`pollAllUsage` never calls it (spy). `refreshOne(id, {force:false})` within 60 s → cached. `noteAntigravityTier("x","Free")` → next snapshot `planType: "Free"` when the JSON has no plan. Spawn goes through `coreSpawn`/`childEnv` with the harness's HOME. | external, concurrency | `USAGE_PROVIDERS`, used by `refreshOne` |
| **T23** | Models sweep | `src/bun/agent-discovery.ts`, `src/bun/model-discovery.ts` (sweep lines only; no conflict, since W1's T14 edit has landed), `src/bun/agent-status.ts` (`:982-989` comment), `src/shared/antigravity-catalog.ts` (only if V8 needs it), `src/bun/model-discovery.test.ts` (`:1219`), `src/bun/agent-discovery.test.ts` | W1 | (1) `refreshAllModels({manual:false})` runs `agy models` once at boot and on the timer (stub bin). (2) A failure keeps the last catalog. (3) Test-preload's nonexistent bin → fails open with an empty list. | external | Boot and the 15-minute timer (existing) |
| **T24** | Shared contracts for W2 | `src/shared/types.ts` (`USAGE_SUPPORTED_KINDS` + antigravity, `USAGE_ON_DEMAND_KINDS`, `parentKind` + `"antigravity_subagent"`, comments), `src/bun/db-core/subagents.ts` (`PARENT_KINDS`), `src/bun/claude-subagents.ts` (skips at `:1814, 2141, 2147`), `src/mainview/lib/harness-bar.ts` (`:203`, if it needs the on-demand distinction), and their tests | W1 | (1) `USAGE_PROVIDERS` still type-checks with antigravity. (2) A subagent row with the new kind round-trips through `db-core`. (3) The Claude watcher ignores it. (4) The harness bar shows the antigravity usage chip state. | data | Imported by T20–T22, T26 |
| **T25** | Server: elicitation answer and on-demand refresh | `src/bun/server.ts` (`/ask-questions/:id/answer` antigravity branch beside `:8384`; `/harnesses/:id/usage/refresh` `?force=0`), `src/bun/server-antigravity-ask.test.ts` (new, modelled on `server-cursor-ask.test.ts`), `src/bun/server-usage-refresh.test.ts` (new; no route test exists today) | T21 (pinned `answerAntigravityAsk`) | (1) An answer body with field values → `answerAntigravityAsk` resolves `accept`. Skip → `cancel`. An unknown card → 404. (2) `?force=0` → `refreshOne(id, {force:false})`; no query → forced (unchanged). (3) The CLI token can answer (no person-only rule left). | trust | Route table |
| **T26** | Webview: chip, question card, subagent tab, on-open refresh | `src/mainview/components/kanban/RunPanel.tsx` (`:2063`, `:9324/9355`, the subagent tab label), `src/mainview/lib/api.ts` (`source` union `:271`, `refreshHarnessUsage(id, {force})` `:776`), `src/mainview/components/app-bar/HarnessesPanel.tsx` (on open: non-forced refresh for `USAGE_ON_DEMAND_KINDS`, once per open), tests beside them | T24, T25 | (1) An antigravity run with a usage row shows the chip. (2) A `source:"antigravity"` card renders its fields; Submit posts values. (3) A subagent tab labelled with the subagent title. (4) Opening the panel sends one non-forced refresh per enabled antigravity harness; reopening within 60 s shows the cache (server floor); closing and reopening is not a loop. | none | App shell |
| **T27** | CLI answer paths | `src/cli/answer-logic.ts`, `src/cli/commands/answer.ts`, `src/cli/tui/AnswerOverlay.tsx`, and their tests | T25 | `agetor answer` and the TUI overlay render and submit an antigravity form card, using `escapeFreeText` for questions and labels. | none | CLI entry |

### W3 — Delegation foundations

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T30** | Helper columns and records | `src/bun/migrations/099_pipeline_helpers.sql` (new), `src/bun/migrations/index.ts`, `src/bun/db-core/task-parsers.ts` (row type, `STEP_RESPONSE_KINDS` + `"delegate"`, `sanitizeStepRecord` for `delegations`), `src/bun/db-core/tasks.ts` (`toTaskRow`, `insert`, update skip-list comment), `src/shared/types.ts` (`Task.helperOfTaskId/helperRound/helperProfileId`, `StepResponseKind` + `"delegate"`, `PipelineStepRecord.delegations?: DelegationRound[]`, the `DelegationRequest`/`DelegationHelper`/`DelegationRound` types per §3 "Pinned interfaces"), the 4 applied-id test lists (`migrate.test.ts`, `db-repositories.test.ts`, `task-revs-triggers.test.ts`, `db-task-prs.test.ts`), `src/bun/pipelines-endpoint.test.ts` (`:613-634` extension), `src/bun/db-pipeline-helpers.test.ts` (new) | W2 | (1) 099: `ALTER TABLE tasks ADD COLUMN helper_of_task_id TEXT; … helper_round INTEGER; … helper_profile_id TEXT;` plus an index on `helper_of_task_id`. No backfill. 098 untouched. (2) Insert round-trips the three fields; the generic update ignores them; PATCH ignores them (extend `pipelines-endpoint.test.ts:613-634`); `updated_at` is unchanged. (3) `sanitizeStepRecord` keeps a valid `delegations` array and drops malformed entries field by field. (4) The applied-id lists end in `"099_pipeline_helpers"`. | migration, data | `db-async` (existing) |
| **T31** | Shared delegation pieces | `src/shared/pipeline.ts`, `src/shared/handoff-locator.ts`, `src/shared/pipeline.test.ts`, `src/shared/handoff-locator.test.ts` | T30 (types) | (1) `findTaggedBlocks(text, tag, {codeAware})`; `findHandoffBlocks` delegates to it and its existing tests stay green. (2) `parseDelegateBlock`: last block wins; a ```` ```json ```` fence is optional; returns `{ok:false,error}` on bad JSON or over-limit fields; returns null with no block. (3) `classifyStepResponse` returns `"delegate"` for a valid block with no valid handoff, and `handoff` when both exist. (4) `composeStepPrompt` gains `delegationChannel: "mcp" \| "block"`. It renders the tool contract or the block contract, never both, plus the persona list and cap. (5) `composeHelperPrompt` has no Delegation section, includes the persona preamble, fences the task and context with a nonce, and includes a handoff contract with no `next`. (6) `composeHelperResultsMessage` fences each helper's summary, artifacts and openQuestions with the round nonce, and lists rejected requests. (7) The `/agetor/i` pins are extended to every new string, plus `PIPELINE_MCP_SERVER_NAME` and the tool descriptions. (8) `PIPELINE_MCP_KINDS` per T03. | trust | Runner (T40), launch (T41) |
| **T32** | The MCP module and the `step` caller kind | `src/bun/pipeline-mcp.ts` (new, +`.test.ts`), `src/bun/route-policy.ts` (the `"step"` callers kind, `ApiCaller` `"step"`, the `wrapHandler` branch, export `tokenMatches`), `src/bun/route-policy.test.ts` (kind-level rows with a synthetic route table) | T31 | (1) `stepTokenFor(id)` / `verifyStepToken(id, t)`: the right token → true; another step's token → false; master or CLI token → false; length mismatch → false. A missing key file → regenerated 0600, and earlier tokens fail. A symlinked key file → refused. (2) `handlePipelineMcp(body, ctx, deps)`:<br>• `initialize` echoes a supported protocol version and server info `pipeline`;<br>• `notifications/initialized` → 202;<br>• `tools/list` → the two tools with JSON schemas;<br>• `tools/call delegate` → `deps.requestDelegation`;<br>• `helper_status` → `deps.helperStatus`;<br>• an unknown method → -32601;<br>• a batch → handled per item;<br>• a body over 256 KB → 413.<br>(3) Walker rows: a `step` route with a valid token → handler sees caller `step`; master → 401; CLI → 401; none → 401; device → 403 `not-remote`. A `step` route with a `remote` policy → startup throws. | trust | Route (T45) |

### W4 — Delegation wiring

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T40** | Runner: rounds, helpers, delivery, cascades | `src/bun/pipeline-runner.ts`, `src/bun/pipeline-runner.test.ts`, `src/bun/pipeline-runner-concurrency.test.ts` | W3 | (1) `requestDelegation(stepTaskId, requests, source)` runs under `withPipelineLock`. It validates the step is active (not a helper) and the personas are on the list, applies the cap (D18), launches through `launchHelper` (insert with `pipelineParentId`, `helperOfTaskId`, round, profile, the step's worktree fields and the persona's snapshot fields; `notePipelineParent`; `startTask`), and returns accepted and rejected. (2) `handleRunStatus`, `handleColumnChange` and `handleHeldStepStopped` route helper events before the step lookup (`:4094`). (3) D15 order:<br>• handoff plus running helpers → helpers cancelled, then advance;<br>• a block → round launched, step stays active;<br>• an undelivered round → active, no reminder.<br>(4) D14 delivery: one message per round after all settle; busy → recheck; withheld → retried; delivered once (`deliveredAt`). (5) D17 cascades: Stop of the run cancels running helpers; step Retry cancels its helpers; Restart archives them; reconcile marks a non-live `running` helper `failed: interrupted` and delivers. (6) Cross-harness: a fake-claude step plus a fake-codex helper → the results turn reaches the step. (7) Cap 1 with 2 requests → 1 accepted, 1 rejected "cap reached". (8) An unknown persona → rejected. (9) `launchStep` passes `delegationChannel: delegationChannelFor(<snapshot agent's harness kind>)` into `composeStepPrompt`, so a block-channel kind's prompt describes the block. (10) When a step's execution settles or is cascaded, it calls `releasePipelineMcp(stepTaskId)`. | state, concurrency | `initPipelineRunner` (existing); `requestDelegation` called by T45 |
| **T41** | Launch wiring and per-kind registration | `src/bun/orchestrator.ts`, `src/bun/pipeline-mcp-registration.ts` (new, +`.test.ts`), `src/bun/orchestrator-pipeline-mcp.test.ts` (new) | W3 | (1) `spawnAgentOrFail` sets `opts.pipelineMcp = {url, token, stepTaskId}` only for a pipeline **step** task (`pipelineStepId != null`, `helperOfTaskId == null`) whose snapshot step has personas and whose `delegationChannelFor(kind) === "mcp"`, the same function the runner uses for the prompt. Otherwise none. (2) `pipelineMcpRegistration(kind, mcp)` returns the per-kind pieces (D13): the claude 0600 file path, codex `-c` args plus a 0600 env file, the ACP entry. The token never appears in returned argv (asserted for every kind). (3) The token is passed to `registerLogSecret`. (4) `releasePipelineMcp` removes the files. The orchestrator's delete and archive teardown paths call it for a step task; the runner calls it on execution settle (T40). (5) `effectiveAgentProfile` for a helper returns its `helperProfileId` snapshot profile. (6) The registration and the prompt agree, because both use `delegationChannelFor`: a test spawns one kind from each channel and asserts the registration is present only for the MCP one. | trust, state | `spawnAgentOrFail` (the single choke point) |
| **T42** | `agents.ts`: options, argv, fake markers | `src/bun/agents.ts`, `src/bun/agents.test.ts` | T41 (pinned `AgentRunOptions.pipelineMcp`) | (1) `AgentRunOptions.pipelineMcp?` is added. The claude `buildCommand` adds `--mcp-config <path>` (no strict). Codex adds the `-c` pair before `resume`. Other kinds: nothing in argv. (2) `FAKE_CLAUDE_DELEGATE_PROMPT_MARKER` `__agetor_fake_claude_delegate__[<persona>:<task>]`: turn 1 emits a `<delegate>` block; the results turn emits a handoff. (3) `FAKE_CLAUDE_MCP_DELEGATE_PROMPT_MARKER`: turn 1 POSTs `tools/call delegate` to `opts.pipelineMcp.url` with its token. (4) `FAKE_HELPER_HANG_MARKER` keeps a helper running for the cascade tests. (5) The new markers are documented in `testing-seams.md` (T51). | tests | `spawnAgent` |
| **T43** | tmux drivers | `src/bun/codex-tmux.ts` (source the 0600 env file in the inner `sh`), `src/bun/claude-tmux.ts` (nothing unless V11 needs it), the gemini, copilot and opencode drivers only if V11 proved a mechanism, and their tests | T41 | (1) The codex launch with `pipelineMcp`: `ps`-visible argv and `tmux -e` contain no token; the env file is 0600 and gone after launch. (2) The claude respawn (`--resume`) rewrites the config file. | trust | Driver launch |
| **T44** | ACP drivers | `src/bun/fx-acp.ts`, `src/bun/cursor-acp.ts`, `src/bun/antigravity-acp.ts`, and their tests | T41 | (1) With `pipelineMcp` and `mcpCapabilities.http` true → the `session/new`, `load` and `resume` params carry the one HTTP entry (stub logs it). (2) Capability false → `mcpServers: []` plus the status line "this harness can't take the pipeline tool; delegate with a block instead". (3) Without `pipelineMcp` → `[]` as today. | trust | Driver launch |
| **T45** | Route and payloads | `src/bun/server.ts` (`/mcp/pipeline/:stepTaskId` POST; GET and DELETE → 405; `GET /tasks/:id/pipeline` steps carry the helper fields), `src/bun/route-policy.ts` (the entry `{POST: step(), GET: step(), DELETE: step()}`, `remote: "none"`), `src/bun/route-policy.test.ts` (the entry row), `src/bun/server-pipeline-mcp.test.ts` (new) | T32, T40 | Over HTTP:<br>• a valid step token → `tools/list` 200;<br>• the master token → 401; the CLI token → 401;<br>• another step's token → 401;<br>• a helper task id → `isError` "only a pipeline step can delegate";<br>• a finished step → `isError` "step is not running";<br>• `delegate` → helper task created (`GET /tasks/:id/pipeline` shows it with `helperOfTaskId`);<br>• before boot is ready → waits (boot gate);<br>• a device → 403.<br>The idle timeout doesn't apply (JSON reply). | trust | Route table |
| **T46** | Canvas, helper strip, labels | `src/mainview/lib/pipelines.ts` (+test), `components/pipelines/PipelineRunView.tsx`, `SubagentNode.tsx`, `SubagentDetailsDialog.tsx`, `PipelineEditor.tsx` (`:527`, if the signature changes), `components/kanban/RunPanel.tsx` (strip `:4619-4661`, `isStepTask` `:848`, helper branch), `responseKindLabel` in `lib/pipelines.ts` ("Delegated"), `src/mainview/lib/api.ts` (pipeline payload types, if needed) | T45 | (1) The satellite visual: idle with no helpers; `working` while any helper runs; `done` when all succeeded; `failed` if any failed; `×N`. (2) A pending question on a helper → the satellite shows attention. (3) The details dialog lists helper tasks; Open transcript → the helper's RunPanel with the strip; Open pipeline → the run view. (4) The polling and name matching are deleted (grep). (5) A helper never renders the step strip text "step …". | none | App shell |
| **T47** | CLI helpers | `src/cli/commands/pipeline.ts`, `src/cli/commands/ls.ts`, `src/cli/commands/show.ts`, `src/cli/api-client.ts` (type fields), and their tests | T45 | (1) `pipeline status` lists the helpers per execution: persona, status, task id. (2) `ls --steps` shows helper rows marked `helper`. (3) `show <helper>` prints `helper of: <step task>` and the persona. All names go through `escapeControlChars`/`escapeFreeText`. | none | CLI entry |

### W5 — Docs

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T50** | CLAUDE.md additions and README | `CLAUDE.md`, `README.md` | W4, T1D | CLAUDE.md, on top of T1D:<br>• the route-policy bullet gains the `step` caller kind and the MCP route;<br>• the "Credentials never ride a URL" bullet names the step token;<br>• the topic-map row for `pipelines.md` mentions delegation v2, helpers and `pipeline-mcp.ts`;<br>• the `security.md` row mentions the pipeline MCP endpoint;<br>• the agent-kinds row mentions steering and question cards;<br>• the env list notes the stub's new flags only if any are env vars.<br>README:<br>• :83 and :87 (auto-enable);<br>• :105-113 rewritten: the terms link, all modes, usage on demand, the CLI path `agetor add --agent antigravity --start` / `agetor send`;<br>• a pipeline delegation note.<br>`claudemd-citations.test.ts` is green. | none | — |
| **T51** | Architecture docs | `docs/architecture/harness-antigravity.md`, `security.md` (`:376-383` rewritten; a new "Pipeline MCP endpoint" section: token, key file, exposure, route kind), `harnesses.md` (`:12`, `:50`), `pipelines.md` (`:211`, `:275`, `:429`; a new delegation v2 section), `bundle.md:128`, `task-launch-ui.md:39-41`, `persistence.md` (new section "migration 099" next to 222/233; a note at 224), `testing-seams.md` (the stub flags and the new fake markers), `remote-gateway.md` (autonomy table, if it mentions antigravity modes), `docs/plans/pipeline-subagents-v2.md` (Status: landed, with deviations) | W4 | Each doc states the behavior the code now has. No doc says "person-only", "Gemini only" or "never auto-enables". | none | — |

### W6 — Final

| ID | Goal | Owned files | Depends on | Acceptance (scenarios) | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| **T60** | Final gate, claims refresh, owner checkpoint | `docs/plans/antigravity-tos-update.md` (Status, implementation record), the PR body | W5, TE1–TE3, TI1 | (1) `bun run check` is green. (2) The e2e list in §5 is green in Chromium and WebKit, run serially. (3) Grep of `src` and `e2e` is empty for `antigravity-person-only`, `personOnlyRefusal`, `antigravityGate(`, `filterAntigravityModels`, `antigravityAllowedModes`, `ANTIGRAVITY_LIMITS_LINE`, `AntigravityNotice`, `matchSubagentToProfile`. (4) The PR body lists U1–U4 for ratification, the V verdicts, the known flakes, and the test counts. (5) **Owner checkpoint (never auto-passed):** the owner's live smoke on `~/.agetor-dev` (headless `:4319` or `dev:hmr`), on the real login. It covers: a Google-account task in Auto; a CLI `agetor add --agent antigravity --start`; a 2-step pipeline with an Antigravity step; one delegation round (a Claude step to an Antigravity or Codex helper); the usage card Refresh. | external | — |

## 5. Work breakdown — test tasks

Each implementation task above writes its own unit tests (the repo's convention, with tests beside the module). The tasks below are the assembled-flow and e2e layers. Every test must be shown red against a broken copy of the behavior. Every "nothing is shown" check waits first for a positive signal (a status row, a card, a request in the stub log). Every e2e helper that enables a harness or writes a preference cleans up after itself.

| ID | Layer | Covers | Owned files | Acceptance |
| --- | --- | --- | --- | --- |
| **TE1** | e2e | C1, C2, C4, C7 | `e2e/antigravity-acp.spec.ts`, `e2e/fixtures.ts` (only if the stub needs a new env pass-through) | Rewrites:<br>• E1: a Google harness offers all five modes, the class default and the full stub model list; Run creates the task;<br>• E3: the pipeline editor **can** pick a Google-account agent, with no warning;<br>• E4: a key class defaults to Full access and shows the new picker copy;<br>• E5: the CLI token creates, starts and sends on a Google task (200), and the redaction check is kept;<br>• `enableAntigravity` relies on auto-enable or an explicit toggle.<br>New E6: a two-step pipeline whose first step is a Google-account Antigravity agent on the stub (`__stub_handoff__`) runs to the second step; the handoff card renders (code-aware). Chromium and WebKit. Runs at the W1 barrier. |
| **TE2** | e2e | C5, C8–C11 | `e2e/antigravity-integration.spec.ts` (new) | (1) An elicitation card answered in RunPanel → the stub logs the `accept` content. (2) A send mid-turn → the steered message shows, one run. (3) Context chip visible. (4) Open the Harnesses panel → the antigravity usage meters from the stub's `usage --json`; with `AGY_STUB_VERSION=1.5.21` → the update reason. (5) A subagent tab, if V6-yes. Each case that depends on a V-no branch is replaced by the assertion for that branch (e.g. the question shows in chat). Runs at the W2 barrier, and again at W6. |
| **TE3** | e2e | C12 | `e2e/pipelines-run.spec.ts` (the v1 attribution cases at 430 and 989 rewritten to helper tasks), `e2e/pipelines-delegation.spec.ts` (new) | Fake drivers:<br>(1) Block channel: a step on fake claude delegates to a fake codex persona → satellite `working` → `done` → the results turn → the step hands off.<br>(2) MCP channel: the same via the real endpoint.<br>(3) Details dialog → Open transcript → helper panel with strip.<br>(4) Cap 1, two requests → the rejected line in the step transcript.<br>(5) Whole-run Stop while a hanging helper runs → the helper is cancelled.<br>(6) A failed helper → satellite `failed`.<br>Runs at the W4 barrier, and again at W6. |
| **TI1** | integration (bun) | C1, C12 assembled | `src/bun/pipeline-delegation.integration.test.ts` (new), `src/bun/antigravity-assembled.integration.test.ts` (new) | Each starts the real API server in-process (as `server-antigravity.test.ts` does).<br>(1) The CLI token drives a Google-account task through create → start → input → ask answer on the stub child.<br>(2) A pipeline with an MCP-channel step: real token, real route, real runner, fake drivers; a helper is created, settles, and the results are delivered.<br>(3) The same with the block channel.<br>(4) A core restart simulated by re-initializing the runner with a `running` round and no live run → `failed: interrupted` is delivered.<br>Runs at the W4 barrier. |

**E2e applies.** Every criterion has a user-visible flow or crosses the core ↔ child boundary, and the app runs locally. `task-card-bounds.spec.ts` doesn't apply, because no `TaskCard*` file changes and helpers are hidden from the board. It runs if T46 or another task touches a card file. `usage-tracker.spec.ts` and `pipelines-editor.spec.ts` are re-run at W6, because the harness bar and the step picker change.

**Run recipe:**

```sh
export PATH="$HOME/.nvm/versions/node/v24.22.3/bin:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"   # Node 24 first: Node 26 aborts under Vite
bun install                                   # fresh worktree
bun run check                                 # typecheck → lint:async → bun test → test:scripts → test:remote-protocol
bun node_modules/@playwright/test/cli.js test e2e/antigravity-acp.spec.ts e2e/antigravity-integration.spec.ts \
  e2e/pipelines-run.spec.ts e2e/pipelines-delegation.spec.ts e2e/pipelines-editor.spec.ts e2e/usage-tracker.spec.ts \
  --project=chromium --project=webkit         # one Playwright run at a time; the config's worker count
```

- The e2e backend starts itself through `e2e/fixtures.ts`.
- The Antigravity specs opt into the stub with `test.use({ backendEnv: { AGETOR_E2E_ANTIGRAVITY_STUB: "1" } })`.
- The pipeline specs use `AGETOR_<KIND>_DRIVER=fake`. No credentials are needed.
- No seed data: specs create their own harnesses, profiles and pipelines through the API.
- Known flakes, to separate from defects:
  - copilot `refreshAllModels` 5 s timeouts under load;
  - `src/cli` suites stall at load 30+;
  - the E1 WebKit flake from #321;
  - the subagent-watcher tick timing tests.
- Check `uptime` before suite runs, and serialize suites across agents.

## 6. Execution waves

| Wave | Tasks (parallel within the wave) | Barrier |
| --- | --- | --- |
| **W0** | T00 (committed first, alone), T01, T02 → then T03 | The verdicts are recorded. T01 and T02 touch the owner's real accounts, which grill #28 and #24 cover. A blocked T01 (no agy ≥ 1.5.22 after update, or not signed in) stops the run, and the owner is asked. Every "unknown" takes the D-V fail-closed column. |
| **W1** | T10, T11, T12, T13, T14, T15, T16, T17, T18, T19, T1D, TE1 | `bun run check` green; TE1 green (Chromium and WebKit); the grep in T60 (3) is empty for the lift names. **Review checkpoint** (trust-tagged wave): one review pass before W2 builds on it. |
| **W2** | T20, T21, T22, T23, T24, T25, T26, T27 | `bun run check` green; TE2 written and green. Review checkpoint (trust and external). |
| **W3** | T30, T31, T32 | `bun run check` green (migration 099 applied in tests). |
| **W4** | T40, T41, T42, T43, T44, T45, T46, T47, then TI1 and TE3 | `bun run check` green; TI1 and TE3 green. Review checkpoint (trust, state and concurrency). |
| **W5** | T50, T51 | Docs check: `claudemd-citations.test.ts` green; a grep of the docs for retired phrases is empty. |
| **W6** | T60 | The owner's live smoke (checkpoint, never auto-passed) before merge. |

**File-collision check:**

- Hot files and their single owner per wave:
  - `types.ts`: T10 (W1), T24 (W2), T30 (W3);
  - `server.ts`: T11 (W1), T25 (W2), T45 (W4);
  - `orchestrator.ts`: T12 (W1), T21 (W2), T41 (W4);
  - `agents.ts`: T14 (W1), T21 (W2), T42 (W4);
  - `antigravity-acp.ts`: T14 (W1), T20 (W2), T44 (W4);
  - `pipeline-runner.ts`: T13 (W1), T40 (W4);
  - `RunPanel.tsx`: T16 (W1), T26 (W2), T46 (W4);
  - `route-policy.ts`: T32 (W3), T45 (W4);
  - `pipeline.ts`: T10 (W1), T31 (W3);
  - the stub: T14 (W1), T20 (W2);
  - `model-discovery.ts`: T14 (W1), T23 (W2);
  - `CLAUDE.md`: T1D (W1), T50 (W5);
  - `harness-antigravity.md`: T1D (W1), T51 (W5);
  - `lib/api.ts`: T26 (W2), T46 (W4);
  - `antigravity-acp.test.ts`: T14 (W1), T20 (W2), T44 (W4).
- No path appears twice within a wave.
- T21 and T20 code against pinned names (`onQuestion`, `onTier`, `onSubagent`, `steer`, `modelIsDefault`, `registerAntigravityAskQuestions`, `noteAntigravityTier`), and T41/T42 against `AgentRunOptions.pipelineMcp`.

**Delivery:** one PR (owner (grill #27), which overrode a two-PR split). The diff will be large: an estimated 8–12k changed lines across about 90 files. To keep it reviewable:

- one checkpoint commit per wave, with the wave id in the subject, so a reviewer can review commit by commit;
- T00 is its own first commit;
- the PR body has a per-wave map.

Expect three or more review rounds, and re-run TE1–TE3 after every fix wave (memory: large review rounds).

## 7. Invariants, runtime shape & risks

**Invariants**, each with its single enforcement point:

- **I1. No caller-based refusal for Antigravity exists.** Enforced by deletion. The rewritten source scan in `server-antigravity.test.ts` asserts that none of `antigravityCliRefusal`, `personOnlyRefusal` or `antigravity-person-only` exists in `src`.
- **I2. Agetor reaches Antigravity only through the unmodified `agy`.** That means ACP methods in `ALLOWED_OUTGOING_METHODS`, plus `agy usage --json` (only `usage/antigravity-usage.ts`) and `agy models` (only `agent-discovery.ts`). Never Google endpoints, OAuth tokens or internal flags. Enforced at the `buildCommand` flag strip and `sendRpc`'s allowlist, pinned by `antigravity-no-usage-checks.test.ts`.
- **I3. Antigravity usage is read only on demand.** Enforced at `pollAllUsage` (`USAGE_ON_DEMAND_KINDS`). Every trigger goes through `refreshOne`.
- **I4. Antigravity is never in a harness stack.** Enforced by `HARNESS_STACK_KINDS`, with the test kept.
- **I5. The CLI token never writes a key, changes a class or reads an env value.** Enforced at `harnessForCaller` and the desktop-only checks in `server.ts`; tests kept.
- **I6. A mode or model the session doesn't offer fails closed,** except the D3 default-model fallback. Enforced at `configureSession` only.
- **I7. A null mode resolves to the class default.** Enforced at `defaultModeForHarness`; each §2.3 site has a test.
- **I8. The MCP route accepts only the token for its own step id.** Enforced at `route-policy.ts` `wrapHandler` (`step` branch) plus `verifyStepToken`.
- **I9. Helpers never delegate.** Enforced at the T41 registration rule (no `pipelineMcp` when `helperOfTaskId != null`) and `requestDelegation`'s helper refusal.
- **I10. The cap and persona checks happen in one place:** `requestDelegation`. Both channels call it.
- **I11. No prompt, server name or tool description names the product.** Enforced by the `pipeline.test.ts` pins.
- **I12. A step token never appears in argv, a URL or a log.** Enforced at `pipelineMcpRegistration` (asserted per kind) plus `registerLogSecret`.
- **I13. One writer per pipeline record.** Every round mutation runs under `withPipelineLock`.
- **I14. Persisted events stay raw.** Steering and elicitation answers are saved as ordinary rows; the results turn is an ordinary user row.

**Runtime shape:**

- **Restarts.** A core restart:
  - orphans an Antigravity turn (unchanged);
  - leaves a tmux-kind helper running. Boot reattaches it, its settle reaches the runner through `handleRunStatus`, and the round delivers.
  - kills an ACP-kind helper, which reconcile marks `failed: interrupted`.
  - Step tokens are derived, so a live Claude step's MCP keeps working.
- **A deleted key file** invalidates live tokens (401). The agent can still use the block. Documented in `security.md`.
- **Spawn and settle.** The Antigravity usage read is a bounded child spawn per settle, fire-and-forget, never on the main thread's critical path.
- **No kill switch** (grill #7). A revert removes everything. 099's columns stay behind, nullable and harmless.

**Blast radius:**

- The `modes[0]` reorder touches `defaultModeFor` callers (all moved to `defaultModeForHarness` where a harness is known), the Code/Plan toggle, the CLI wizard and stored `lastMode:antigravity` preferences (which stay valid ids).
- Auto-enable flips the built-in row on once for installs that 098 shipped off.
- The USAGE kinds change the harness bar, so `usage-tracker.spec.ts` is re-run.
- The canvas re-point deletes v1's name-matching attribution: Claude-internal subagents no longer light satellites, which only helper tasks now do. The `subagent-tab` and `focusSubagent` paths stay for harness-internal tabs.
- `isPipelineStepTask` is true for helpers, so every consumer in the §2.3 audit list keeps hide, 409 and cascade behavior. The ones that need a helper branch are owned by T40, T41, T46 and T47.

**Cross-repo dependencies:** none.

**Risks:**

- **Terms drift (A1).** There is no switch, so a revert would be needed.
- **One-PR review load.**
- **The live spike's quota use.** At most 15 prompts plus T02's one per kind.
- **The steering semantics differ from fx.** Handled by the V5 branch.
- **Copilot and gemini fall back to the block.** The agents must follow a text contract, which is less reliable than a tool.

## 8. Open questions / assumptions

**Unratified one-way decisions, for a reviewer to ratify in the PR body.** All are trust boundaries the plan chose (U5 added while implementing, see PC1):

- **U1.** The MCP route uses a new `ROUTE_POLICY` caller kind, `step`. The master and CLI tokens are refused there (401) (D12).
- **U2.** Step tokens are HMAC-SHA256 over the step task id, keyed by a per-install 32-byte key at `<dataDir>/pipeline-mcp.key` (0600). Any program running as the user can derive them. The same is already true of the broader CLI token (D12).
- **U3.** The MCP route has `remote: "none"`: phones can't reach it (D12).
- **U4.** Claude steps load the user's own MCP servers alongside `pipeline` (no `--strict-mcp-config`) (D13).
- **U5.** The `delegate` and `helper_status` tools are auto-approved on Claude and Codex steps, in every permission mode (PC1).

**Assumptions carried from the grill:**

- **A1.** The undated §6 text is in force. If Google tightens it again, a code change reverts the lift.
- **A3.** Third-party models reach `agetor` only if agy offers them. They show up through discovery, and no code depends on it. Fleet `444c1520` suggests agy ≥ 1.5.1 offers every model.
- **A4 / V1.** Consumer `auto`. The branch is pinned in D-V.
- **The spike-dependent shapes V2–V11** take their fail-closed column when unknown.
- **A5.** The lift needs no migration. 099 is for delegation only.

**Proceeding on, not asked:**

- The usage reader runs with the harness's HOME. The built-in row uses the user's own HOME.
- The Harnesses panel opening counts as "opening the usage view" (grill #12). No other surface reads usage.
- A helper that ends without a handoff fails (D16).
- OpenCode always uses the block unless V11 proves per-session MCP.

## 9. Completeness ledger

| Item | Disposition | Task ID / reason / who deferred |
| --- | --- | --- |
| Spec amendment (§6, FAQ, 1.5.22 line, post) | In this run | T00 |
| `agy update` and the extended live spike (V1–V10, V12) | In this run | T01 |
| Per-harness MCP registration spike (V11) | In this run | T02 |
| Gate decision deleted; sign-in module kept | In this run | T10 |
| Server person-only helpers, 11 call sites, `antigravity-caller.ts` trim, bundle and clone | In this run | T11 |
| Orchestrator gate sites and stale comments | In this run | T12 |
| Runner `buildSnapshot` and per-step refusals | In this run | T13 |
| Driver and agents R3/R4, model filter, fake-driver default | In this run | T14 |
| Synthesized `enabled:false`, auto-enable | In this run | T10, T15 |
| Webview launch pickers, step picker, Code/Plan | In this run | T16 |
| Notice deletion, terms link, picker copy | In this run | T17 |
| `antigravity-cli.ts`, `add`, `show`, TUI read-only, api-client | In this run | T18 |
| `remote/autonomy.ts` `effectiveMode` and comment; phone answer test | In this run | T19 |
| Class-default sites (`orchestrator.ts:3276, 7356`, `agents.ts:4609`, `show.ts:234`, `add.ts:577`, `autonomy.ts:37`) | In this run | T12, T14, T18, T19 |
| Carbon and Hydrogen rows; no-stored-model fallback | In this run | T10, T20, T21 |
| `HANDOFF_DELTA_STREAM_KINDS` | In this run | T10 |
| Elicitation cards across driver, interactions, route, RunPanel, CLI and TUI | In this run | T20, T21, T25, T26, T27 |
| Steering | In this run | T20, T21 |
| Context chip | In this run | T20, T26 |
| Tier read | In this run | T20, T21, T22 |
| agy subagents (`antigravity_subagent`) | In this run (V6-gated) | T20, T21, T24, T26 |
| `agy usage` reader, on demand, floor, sweep skip, triggers | In this run | T21, T22, T24, T25, T26 |
| `agy models` at boot and on the sweep | In this run | T23 |
| `antigravity-no-usage-checks.test.ts` rewrite | In this run | T20 |
| CLI path for other agents (docs and tests) | In this run | T18, T50, TI1 |
| Delegation v2: migration 099 and columns | In this run | T30 |
| Delegation v2: parser, composers, channel and kind table, tag-param scanner | In this run | T31 |
| Delegation v2: MCP module, step caller kind | In this run | T32 |
| Delegation v2: runner rounds, delivery, cap, cascades, reconcile | In this run | T40 |
| Delegation v2: per-launch registration, token handling, helper profile in `effectiveAgentProfile` | In this run | T41–T44 |
| Delegation v2: route, policy entry, payloads | In this run | T45 |
| Delegation v2: canvas re-point, helper strip, attention, `failed` visual, deletion of v1 attribution and polling | In this run | T46 |
| Delegation v2: CLI `pipeline status`, `ls --steps`, `show` | In this run | T47 |
| Delegation v2: fake markers | In this run | T42 |
| `isPipelineStepTask` audit list (§2.3): consumers needing a helper branch | In this run | T40, T41, T46, T47. The rest keep step behavior, which is correct for helpers (hidden, 409s, cascades). |
| CLAUDE.md :64, :101, :141, :145 (in W1, so later agents read the new rule) | In this run | T1D |
| CLAUDE.md route-kind note and delegation pointers; README | In this run | T50 |
| `harness-antigravity`, `security`, `harnesses`, `pipelines`, `bundle`, `task-launch-ui`, `persistence`, `testing-seams` and `remote-gateway` docs; the v2 plan's status | In this run | T51 |
| `test-preload.ts` comment reword (pin kept) | In this run | T14 |
| Code comments citing "Google's guidance" or "compliance rules" | In this run | Each owning task (grep in its files); T60 (3) greps for leftovers |
| E1/E3/E4/E5 rewrites and the pipeline e2e | In this run | TE1 |
| Integration e2e and delegation e2e; v1 attribution e2e rewritten | In this run | TE2, TE3 |
| Assembled-flow tests | In this run | TI1 |
| Owner's live smoke | In this run (checkpoint) | T60 |
| `systemPrompt.append` | Out of scope | owner (grill, out list) |
| Speed tiers, `/` command discovery, `session/list` import | Out of scope | owner (grill, out list) |
| Delegation from ordinary tasks; nested delegation; a cancel tool | Out of scope | owner (grill #25, #26); cancel isn't in the v2 design |
| Antigravity in harness stacks | Out of scope (kept banned) | owner (grill, harness stacks) |
| Kill switch or Settings toggle | Out of scope | owner (grill #7) |
| Replacement notice; §5 privacy note | Out of scope | owner (grill #9, #10) |
| Restoring 098's one-way rewrites | Out of scope | owner (grill #31) |
| `clientInfo.name` stays `agetor` (not a prompt, never spoofed) | Unchanged by decision | owner (grill #4) |
| The E1 WebKit flake from #321 (root cause unknown) | In this run, if it reproduces after TE1's rewrite; otherwise noted as a known flake in the PR | TE1 |
| `agetor harness shell` 403 has no test | In this run (a row in T11's test; the rule is kept) | T11 |

## 10. Implementation record (2026-12-02, review fix rounds 2026-12-03)

For the PR body.

**Gate (T60 (1)), after the second fix round.** `typecheck` and `lint:async` clean. `bun test`: 16 458 pass, 32 skip, 0 fail. `test:scripts` and `test:remote-protocol` were last run in the first fix round (both green); the second round touches neither.

**E2e (T60 (2)).** Second fix round: `pipelines-delegation`, `pipelines-run` and `antigravity-integration`, 58 passed in one clean run. The rest of the §5 list was last run before that round:

- Green in Chromium, after re-running load flakes serially.
- Green in WebKit **except two `pipelines-editor` cases that fail the same way on the base commit `8195fbbd`**: "build a 3-step graph" (line 226) and "Delete/Backspace inside a dialog" (line 605). Not fixed here; whether each is a product bug or a test weakness is not determined. `pipelines-run`, `pipelines-editor` and `usage-tracker` aren't in the config's WebKit project, so they were run in WebKit with a temporary config.

**Gate after the third fix round.** `typecheck` and `lint:async` clean. `bun test`: 16 472 pass, 32 skip, 0 fail. E2e (`pipelines-delegation`, `pipelines-run`, `pipelines-human-step`, `antigravity-integration`, `antigravity-acp`, `task-card-bounds`, `task-card-stop`, `launch-behaviors`): 91 passed and 3 failed under load, and those 3 passed twice each when re-run serially.

**Greps (T60 (3)).** Empty at W6. Wiring gate then: 122 new exports, none unreached.

**Changed by the review fix rounds** (on top of the plan):

- A stored `yolo` that was only a key or Enterprise account's default (or fx's) no longer follows a task or Agent onto an Antigravity account whose default asks: task PATCH, Agent PATCH, Agent duplicate and the Agent form. Within one kind no move raises a mode; a mode named in the request wins. A task moved from another kind gets the destination account's default (owner decision, third fix round: Full access on a key or Enterprise account).
- Advance and Retry answer 409 while a step's helper results are being sent to it.
- `GET /tasks/:id/pipeline` leaves out archived helpers no round of the current run names (a Restart's replaced run).
- A launch skips the `pipeline` tool, with a status line, below claude 2.0.0 or codex 0.166.0, or when a codex `config.toml` already defines a server named `pipeline`. claude needs no clash check: `--mcp-config` replaces a same-named server (checked on 2.1.335).
- `helper_status` output is fenced and size-capped; helper error lines carry no product name; a long final message keeps its end.
- Adding or changing an Antigravity ADC variable is app-only, like a key.
- A steer `agy` has not read is cancelled when the turn settles; a Stop that crosses a steer's acknowledgement puts the text in the backlog tray.
- `agy models` is not run while every Antigravity harness is Off; a usage probe that times out kills its process group; boot sweeps leftover `pipeline-mcp` token files.

**Third fix round (2026-12-03).**

- A helper settles when its card turns `blocked`; one waiting on an account retry is rechecked, and Stop on it records it `cancelled`.
- A failed step's working helpers keep Stop on the run view, the card and its menu.
- Retry of a block that is only a failed results send sends the results again; Retry cancels helpers only once the new attempt started; the results claim is held until a stale turn is cancelled.
- The launch panel's Antigravity mode follows the account even with a mode remembered.
- On an account holding a credential variable, changing `home` or a credential location variable is app-only.
- The `pipeline` launch files moved from `<dataDir>/pipeline-mcp/` into the data dir itself (`pipeline-mcp.<step>.…`), so no folder can be swapped for a link.
- A cross-kind task move writes the new account's defaults in the PATCH itself; `agy models` runs as an account that is On; usage asks go one at a time; `helper_status` lists the newest helpers only.
- No dedicated test: the `<delegate>` parse cache (behaviour unchanged) and a run-level Retry skipping only the execution whose results are being sent.

**Fourth fix round (2026-12-03).**

- The runner and the pipeline Stop ask one harness-stack question, `mayContinueOnHarnessStack` (settlement window or armed retry). No behavior change for the window: a settlement holds the start claim, which both already counted as a live run, so the window check is a second layer.
- Stop on an fx-paused helper records it `cancelled`.
- A blocked pipeline whose helpers still work shows Stop on the card face; a pending question keeps Answer.
- Retry of a results-send block sends a finished round even while another round works.

**Fifth fix round (2026-12-03).**

- Stop on a helper whose account retry is armed (or fx auto-resume scheduled) records it `cancelled` even while its background agents still run; it was recorded `failed`.
- Stop while a helper's account retry is firing, before its successor run exists, records it `cancelled` too; it was recorded `failed`.

**To ratify.** U1–U4 (§7) and PC1–PC21 (§2.6). Decided by the owner on 2026-12-03: U5 and PC1 (the two pipeline tools stay auto-approved, since a `<delegate>` block never asks either), PC20 (a failed step keeps its helpers: a message sent from the step's own panel resumes the same session and gets their results; Retry starts a fresh session and cancels them), PC22 (the cap stays the execution's across a Retry; the 20-round limit and the 8-running limit are removed, so an uncapped step launches whatever it asks for) and PC23. Codex no longer exposes the step token to its own commands: the launch passes `-c shell_environment_policy.set.PIPELINE_MCP_TOKEN=""`, verified offline on codex 0.166.0 (the MCP connection still sends the bearer token, a command under `codex sandbox` sees the variable empty).

**Not verified.** No real agent CLI ran any delegation or Antigravity path after the W0 spikes, apart from the offline claude and codex checks of how a same-named MCP server resolves. In particular, whether real `agy` honours the `session/cancel` for an unread steer is unknown. The owner's live smoke (T60 (5)) is still open.

**Known gaps, not fixed.**

- A bundle import keeps each Agent's mode from the file, so a `yolo` saved on a key account can land on a Google account; the file doesn't say what class it came from.
- Editing an account so its sign-in class changes (removing its key) leaves the `yolo` stored on its tasks and Agents.
- Steps and tasks don't check that a persona's stored mode is offered by its agent; only helpers do (PC23).
- A step's inlined handoff is still `@`-expanded when the next step launches (pre-existing; helpers and results messages are not expanded).
- A results message that ends up in the backlog tray after an account limit would be `@`-expanded if sent from there.
- A CLI-token caller can change the `bin` of a harness that holds a key (pre-existing, untested).
- Kept by decision: the log-redaction set grows (step tokens never expire), the shared locator ends a block at the first close tag, and gemini keeps its Markdown-blind delta scan.
