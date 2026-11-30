# Harness: antigravity

> Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map). The contract is `docs/specs/antigravity-acp-compliance.md`; the plan and its decisions are `docs/plans/antigravity-acp-compliance.md`.

**`antigravity`** → driven through `src/bun/antigravity-acp.ts` (Google's Antigravity CLI, binary `agy`): one `agy acp` child per turn, ACP JSON-RPC over piped stdio. No tmux, no `-p`, no `--output-format`, no `--model` / `--mode` / `--conversation` flags, and no banned flag (`AGY_INTERNAL_FLAGS`: `--override_user_agent_name`, `--cloud_code_endpoint`, `--use_stubby_auth`, `--is_google3_workspace`, `--worker`) — Google's guidance allows an **interactive ACP client where a person types every prompt and answers every permission**, and nothing else on a personal Google login. An API key or Gemini Enterprise lifts those limits. The old `agy -p` tmux driver is gone, with no fallback and no kill switch (one path to audit); rollback is a revert.

## The turn

`buildCommand` (`agents.ts`) returns the argv `[agy, "acp", ("--add-dir", <dir>)…, "--dangerously-skip-permissions"?]`: one `--add-dir` per extra repository of a multi-repository task (`extraDirectories`, first turn and follow-ups alike), and the skip flag only for Full access on an API-key or Enterprise harness. `AGETOR_ANTIGRAVITY_ARGS` is **gone** (it could smuggle a banned flag). The same call returns `antigravity: { modelId, baseModel, effort, acpMode, mode, signInClass }` for the driver, because ACP reads neither `--model` nor `--mode`.

The driver (`spawnAntigravityViaAcp`) runs this order, and ends the run before `session/prompt` on any failure:

1. `initialize` — `clientInfo { name: "agetor", version: <app version> }`, no `elicitation`, no fs, no terminal capability (agy asks its questions in chat; the person answers in the send box, so there is no question card). The reply's `agentInfo.version` must be at least `ANTIGRAVITY_ACP_MIN_VERSION` (1.5.15): the replay/result ordering of `session/load` depends on it.
2. **Authenticate** — a Google account makes **no** `authenticate` call (agy reads its own login). An API-key harness sends `authenticate gemini-api-key`, an Enterprise one `authenticate agent-platform`; `oauth-personal` is never sent. A missing or blank `GEMINI_API_KEY`, a method the agy build doesn't list, or an `authenticate` error ends the run before `session/new` (fail closed).
3. **Open the session** — with a stored id: `session/resume`, then `session/load`, then `session/new` plus the status line "previous Antigravity conversation not found — starting fresh". `session/load` replays the prior transcript as `session/update`s before its result, and `session/new` can emit updates during the handshake: every `session/update` is dropped until the open call's result line is seen (the gate opens on that line itself, so a later line in the same stdout chunk is this turn's own). An auth-shaped error (code `-32000`, or a message matching `/auth|sign.?in|log.?in|credential/i`) never falls through to a fresh session: the run fails with the hint `Sign in once with agy acp --login in a terminal.` The session id is stamped as `runs.antigravity_session_id` (`onSessionId`) and replayed on the next follow-up.
4. **Mode** — Agetor's mode maps to an agy mode id (`antigravityAcpModeId`: `askAll → default`, `ask → accept-edits`, `plan → plan`, `auto → auto`; `yolo → none`, the skip flag). If `availableModes` doesn't list it, or `session/set_mode` errors, the run is refused: never a fallback to a more permissive mode. Full access sends no `set_mode`.
5. **Model** — the composed `<base>-<effort>` id (`antigravityModelArg`) is checked against the session's `availableModels` (or the `model` config option): offered → `session/set_model`; only the base offered → `session/set_model` the base, then the thought-level config option; offered only as a config option → `session/set_config_option`; **not offered** → refused with a fix-it line. An empty or missing list fails open (nothing to check against).
6. `session/prompt` — `stopReason` settles the run: `end_turn` → exit 0; `cancelled`, `refusal`, `max_tokens` → failed with a status line.

**A turn is a fresh child.** There is no mid-turn reattach: if the core dies the child sees stdin EOF and exits, boot reconciliation orphans the run (`reconcileOrphans`), and the next follow-up resumes through `session/resume`. A follow-up sent mid-turn is queued (`antigravityTurnQueue`) and runs as its own run after the active one settles, resuming the stored id. Stop sends `session/cancel`, then closes stdin, then SIGTERM, then SIGKILL after a grace; open permission cards are answered `cancelled`.

## Events

| ACP update | Run event |
| --- | --- |
| `agent_message_chunk` | one `assistant` row per message (deltas and whole chunks both fold into one), line id `antigravity:acp:<n>` |
| `agent_thought_chunk` | `thinking`, same id scheme |
| `tool_call` / `tool_call_update` | `tool_use` (`tool_call:<id>:started`, **rewritten in place** when `rawInput` grows) and one `tool_result` (`tool_call:<id>:completed`, `isError` on `failed`) |
| `plan` | a synthetic `TodoWrite` `tool_use` (full list each time, so the last one wins in `todo-progress.ts`) |
| `usage_update`, `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, unknown | nothing |

Any other agent→client request (fs, terminal, elicitation) is answered `-32601`.

## Permissions are cards (R3)

Every `session/request_permission` becomes a card through `registerFxPermission({ harness: "antigravity", mode })` — the fx card and its answer route, with Antigravity's own option names. The card has no reason box and **no timer**; only `POST /fx-permissions/:id/answer` answers it, with the option id agy offered. The driver itself answers only `cancelled`: on a teardown (Stop, delete, archive, agent switch) or when a card can't be registered. There is no auto-allow in any mode. The mode ids are:

| Mode id | Label | agy | Offered on |
| --- | --- | --- | --- |
| `ask` | Accept edits | `accept-edits` | every class (the kind-wide default) |
| `askAll` | Ask everything | `default` | every class |
| `plan` | Plan only | `plan` | every class |
| `auto` | Auto (sandboxed) | `auto` | API key, Enterprise |
| `yolo` | Full access | `--dangerously-skip-permissions` | API key, Enterprise |

A null mode resolves through `antigravityDefaultMode(class)`: `ask` on a Google account, `yolo` on a key class (so a pipeline doesn't stall on a card). Code/Plan is `{ code: that default, plan: "plan" }` per class.

## The sign-in class and the gate (R2–R5)

`antigravitySignInClass(harness)` (`src/shared/antigravity-gate.ts`) derives the class **from config only**: `enterprise` for a harness with its own `home` and `env.AGY_ADC_AUTH === "true"`; `api-key` for an own `home` and a non-blank `env.GEMINI_API_KEY`; otherwise `google-account` — including the built-in row (`home: null`) whatever its env holds, and an `oauth-business` login. The class is exposed to clients as the response-only `Harness.antigravitySignIn`.

`antigravityGate(class, { source, mode, model })` is the one pure decision, checked in this order: **source** (`antigravity-person-only` unless a person), **mode** (`antigravity-no-auto`: only `ask`/`askAll`/`plan`), **model** (`antigravity-gemini-only`: `^gemini-`). Key classes always pass. It is asked at every boundary: `createTask`, `PATCH /tasks/:id` and profiles (400 + code), the CLI-token refusal on every route that starts or continues a turn (`antigravity-caller.ts`, 403 `antigravity-person-only`; see [security.md](security.md)), `startTaskInner`, `spawnAntigravityTurnNow` and `drainAntigravityQueue` (before a run row is minted; the queue is dropped with a status line on refusal), the pipeline runner's `buildSnapshot` (a step or a delegation-list agent on a Google account refuses the whole graph at start) and each step's spawn, the pickers and `launchGate` (UX), the bundle importer (a warning), and the driver (defense in depth). A pipeline step task is a `pipeline` source; everything else row-derived is `person`.

## Models (R4)

`ANTIGRAVITY_MODEL_SPECS` is the frozen fallback: `gemini-4-neon` (`xhigh`/`high`/`medium`/`low`) first and the default (`DEFAULT_MODEL.antigravity`, effort `high`), then `gemini-4-argon`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`. No Claude or open-weights rows are curated. Effort lives in the model id suffix, not a flag: `agy models` lists flat suffixed variants and `parseAntigravityModelList` (`src/shared/antigravity-catalog.ts`) groups `<base>-<effort>` families into one row per base with an effort ladder; `antigravityModelArg` composes them back and never invents a suffix when no effort map exists. `getHarnessModelMap` filters a Google-account harness's list to Gemini rows (`filterAntigravityModels`), keeping the CLI order; an API-key or Enterprise harness keeps every row. Antigravity is not in `CATALOG_SCOPED_KINDS`, so discovered rows lead in CLI order and curated ones follow.

## Migration 098 (one-way)

Kind-joined on `harnesses.kind = 'antigravity'`, never bumping `tasks.updated_at`, leaving frozen `agent_profile` / `pipeline_run` snapshots alone: a non-Gemini model on a task is cleared (a profile, whose model is NOT NULL, takes `gemini-4-neon`); a stored `auto` mode becomes `ask`; `lastModel` / `lastEffort` / `lastMode` preferences lose the same values; flat `gemini-4-neon-<effort>` ids fold into base + effort (the 094 contract); and a **new install** (no Antigravity task, run or additional account) gets the built-in row switched **off**, while an existing install keeps it and gets `antigravityAcpNotice = 'pending'`, shown once (`AntigravityNotice`). `getByIdOrKind('antigravity')` with no row synthesizes `enabled: false`, and `AUTO_ENABLE_KINDS` never contains `antigravity`: a built-in row that ships off is never auto-enabled. The stated limits live in one line, `ANTIGRAVITY_LIMITS_LINE`, with a link to Google's FAQ (`ANTIGRAVITY_FAQ_URL`), on the harness row, in onboarding and in the README.

## Leftovers of the old driver

`dropAntigravitySession(taskId)` stops a live ACP child and kills a leftover `agy -p` tmux session **by this task's own name** on this instance's socket (`killSessionByName(sessionNameFor(taskId))`, never an enumeration). It is called from boot reconciliation (a `running` antigravity row is orphaned; one that still names a tmux session gets the kill first), the agent-switch teardown, archive and delete. `sweepAntigravityLogs()` removes `<dataDir>/antigravity-logs/` once at boot (a symlink is removed as a link, never followed). New Antigravity runs store no `tmux_session`.

## No usage-limit or quota checks, ever (R7)

**Google has reported that requests for an Antigravity account's usage limits made outside its own services can get the account flagged or banned.** So agetor never polls, probes or parses quota, usage or tier for antigravity: the kind is not in `USAGE_SUPPORTED_KINDS` (no usage poller provider, no usage chip), not in `HARNESS_STACK_KINDS` (no limit classifier, cooldown or limit retry), and no source file calls a Cloud Code quota endpoint. The driver sends only `ALLOWED_OUTGOING_METHODS` (`initialize`, `authenticate`, `session/new|resume|load|set_mode|set_model|set_config_option|prompt|cancel`), ignores `usage_update`, and never reads `_meta.antigravity.tier`. agetor reaches Antigravity only through the `agy` binary (a turn, `agy models`, `agy --version`). `src/bun/antigravity-no-usage-checks.test.ts` and the method-allowlist test in `antigravity-acp.test.ts` pin all of it.

`agy models` is never run unattended: the boot sweep and the 15-minute periodic sweep skip it (`refreshAllModels` passes `background: true` to `refreshDiscoveredModels`, which hands `discoverAntigravity` a `skip`), because the model list may come from the same backend call quota tools read. It runs only on a manual refresh (`POST /agent-models`), a per-harness refresh (`POST /agent-models?harness=`), or a harness status change (install, CLI version, login), all through `refreshHarnessModels`. Between those the held catalog stays, and on a first launch with no stored catalog the picker shows the curated rows. There is no sign-in probe either: `loggedIn` stays `null`, and the status only carries the sign-in hint.

## Verified facts and what is still proven only by the stub

Proven live (agy 1.5.18, an unauthenticated `initialize` with an empty `HOME`, 2026-11-28): the server answers in about 0.45 s and exits 0 once stdin closes; it advertises `loadSession`, `sessionCapabilities { resume, close, load, list, additionalDirectories }`, `promptCapabilities { image, embeddedContext }`; the `authMethods` are `oauth-personal`, `oauth-business`, `gemini-api-key` and `agent-platform` (there is no `terminal-login`); `initialize` does **not** say whether the user is signed in. Not yet proven against a real login, and handled by discovery at run time with a fail-closed fallback (the stub in `src/bun/fixtures/antigravity/agy-acp-stub.ts` follows the ACP spec for these; the owner's spike kit in `docs/plans/antigravity-acp-compliance-spike/` records the real shapes for the calibration task T22): the not-signed-in error shape of `session/new`, the model-selection call and id form, the mode ids in `session/new`, whether an `agy -p` conversation id resumes, the stream shape and permission option kinds, and `session/new` latency on a real login.

## Env seams and misc

`AGETOR_ANTIGRAVITY_BIN` and `AGETOR_ANTIGRAVITY_DRIVER=fake` (with `FAKE_ANTIGRAVITY_PERMISSION_PROMPT_MARKER`, which raises one permission card through the same registration path as the real driver and blocks until a person answers it). An additional-account harness isolates via a full `HOME` override (cursor/fx-style). Install is `brew install --cask antigravity-cli`; upgrade is `agy update`; the version probe is `agy --version`. Antigravity is not a harness-stack kind and has no attach affordance (no tmux session). Migrations 064/065/066/094/098 are all kind-joined on `harnesses.kind`, because ids like `gemini-4-argon-*` are shared with Cursor.
