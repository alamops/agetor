# Harness: antigravity

> Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map). The contract is `docs/specs/antigravity-acp-compliance.md`, read with its amendments (the later ones win over the spec text); the plans and their decisions are `docs/plans/antigravity-acp-compliance.md` and `docs/plans/antigravity-tos-update.md`.

**`antigravity`** → driven through `src/bun/antigravity-acp.ts` (Google's Antigravity CLI, binary `agy`): one `agy acp` child per turn, ACP JSON-RPC over piped stdio, owned by an `acp` agent host ([agent-host.md](agent-host.md); `spawnAntigravityOnHost`, `reattachAntigravityOnHost`: a restarted core replays the host's log through the same driver code). No tmux, no `-p`, no `--output-format`, no `--model` / `--mode` / `--conversation` flags, and no banned flag (`AGY_INTERNAL_FLAGS`: `--override_user_agent_name`, `--cloud_code_endpoint`, `--use_stubby_auth`, `--is_google3_workspace`, `--worker`). The old `agy -p` tmux driver is gone, with no fallback and no kill switch; rollback is a revert.
**A key is kept out of the host log.** The launch's `acp.redact` list holds the key values of the environment (`antigravityRedactStrings`, at any length), the host replaces each in every line the agent writes before it is logged (a key cut across records is hidden from the record that brings it to 8 characters, so up to 7 of its first characters can remain; a key whose pieces arrive as different kinds of text keeps its later pieces, and a value that is not key-like is replaced whole only: [security.md](security.md)), and the frozen driver options in the host's state file hold no environment (`freezeAntigravityDriver`).

## The house rule

Agetor reaches Antigravity only through the unmodified `agy` binary: its ACP server and its own subcommands (`agy usage`, `agy models`). Never Google's endpoints, OAuth tokens or internal flags; no harness stacks; keys fail closed; tests never reach a real agy.

Within that rule an Antigravity harness is driven like any other kind, on every sign-in class: the app, the CLI and TUI (the CLI token included), a paired phone, pipelines and their handoff reminders, bundle import and the clone explainer all create, start, send to and answer its tasks, with any mode and any model.

## The turn

`buildCommand` (`agents.ts`) returns the argv `[agy, "acp", ("--add-dir", <dir>)…, "--dangerously-skip-permissions"?]`: one `--add-dir` per extra repository of a multi-repository task (`extraDirectories`, first turn and follow-ups alike), and the skip flag only for Full access. `AGETOR_ANTIGRAVITY_ARGS` is **gone** (it could smuggle a banned flag). The same call returns `antigravity: { modelId, baseModel, effort, acpMode, mode, signInClass }` for the driver, because ACP reads neither `--model` nor `--mode`.

The driver (`spawnAntigravityViaAcp`) runs this order, and ends the run before `session/prompt` on any failure:

1. `initialize` — `clientInfo { name: "agetor", version: <app version> }`, fs and terminal capabilities false, and `elicitation: { form: {} }` only when the caller can raise a question card (`onQuestion`); without it `agy` asks in chat. The reply's `agentInfo.version` must be at least `ANTIGRAVITY_ACP_MIN_VERSION` (1.5.15): the replay/result ordering of `session/load` depends on it.
2. **Authenticate** — a Google account makes **no** `authenticate` call (agy reads its own login). An API-key harness sends `authenticate gemini-api-key`, an Enterprise one `authenticate agent-platform`; `oauth-personal` is never sent. A missing or blank `GEMINI_API_KEY`, a method the agy build doesn't list, or an `authenticate` error ends the run before `session/new` (fail closed).
3. **Open the session** — with a stored id: `session/resume`, then `session/load`, then `session/new` plus the status line "previous Antigravity conversation not found — starting fresh". `session/load` replays the prior transcript as `session/update`s before its result, and `session/new` can emit updates during the handshake: every `session/update` is dropped until the open call's result line is seen (the gate opens on that line itself, so a later line in the same stdout chunk is this turn's own). An auth-shaped error (code `-32000`, or a message matching `/auth|sign.?in|log.?in|credential/i`) never falls through to a fresh session: the run fails with the hint `Sign in once with agy acp --login in a terminal.` The session id is stamped as `runs.antigravity_session_id` (`onSessionId`) and replayed on the next follow-up.
4. **Mode** — Agetor's mode maps to an agy mode id (`antigravityAcpModeId`: `askAll → default`, `ask → accept-edits`, `plan → plan`, `auto → auto`; `yolo → none`, the skip flag). The session decides which modes an account has: if `availableModes` doesn't list the one asked for (an Enterprise account has no `auto`), the run is refused with a line saying to pick another mode, and so is a `session/set_mode` error. There is never a fallback to another mode. Full access sends no `set_mode`; a mode id with no agy equivalent is refused by `buildCommand`.
5. **Model** — the composed `<base>-<effort>` id (`antigravityModelArg`) is checked against the session's `availableModels` (or the `model` config option): offered → `session/set_model`; only the base offered → `session/set_model` the base, then the thought-level config option; offered only as a config option → `session/set_config_option`; **not offered** → refused with a fix-it line. With no list at all, `session/set_model` is still sent and a refusal ends the run. The one exception is a task with **no stored model** (`modelIsDefault`, so `DEFAULT_MODEL` was filled in): when that default isn't offered, or is refused with no list, and the session reports a current model, the run keeps that model and a status line names both. A picked model never falls back. This reach is narrow: `createTask` stores a model even when none was passed, so only a row without one gets it (for example one bound to a profile that names none), and a stored default the account doesn't offer is refused like any other. No code branches on the account's plan.
6. `session/prompt` — `stopReason` settles the run: `end_turn` → exit 0; `cancelled`, `refusal`, `max_tokens`, `max_turn_requests` → failed with a status line. `agy` ends a turn silently after a rejected permission (`end_turn`, no reply): the run still succeeds, with the status line "A permission was rejected, and Antigravity ended the turn without a reply."

**A turn is a fresh child.** There is no mid-turn reattach: if the core dies the child sees stdin EOF and exits, boot reconciliation orphans the run (`reconcileOrphans`), and the next follow-up resumes through `session/resume`. A follow-up sent mid-turn steers the running turn when it can (below). Stop sends `session/cancel`, then closes stdin, then SIGTERM, then SIGKILL after a grace; open permission cards are answered `cancelled` and open question forms `cancel`.

## Mid-turn steering

A follow-up sent while a turn runs is a second `session/prompt` on the same session (`steer` on the driver's handle, `ActiveRun.steerAcked` in `sendAntigravityTurn`). The user bubble lands on the active run and no new run row is created. It steers only when nothing is already queued ahead of it; otherwise it joins `antigravityTurnQueue` and runs as its own run after the active one settles, resuming the stored id. A message over 64 KB (`STEER_MAX_BYTES`) is never steered.

`agy` does not interrupt the running generation: it takes the new text at its next model step. When a second prompt arrives it answers the earlier one at once, with `end_turn` and **no `usage`**, while output keeps streaming, and the turn ends with the later prompt's reply. So only an `end_turn` without `usage` means "superseded"; a reply carrying `usage` ends the turn even with a steer still unanswered (`agy` never took that one).

**A steer has no deadline.** It stays pending until `agy` takes it, refuses it, or the turn ends. What happens next:

| Outcome | Where the text goes |
| --- | --- |
| taken, and the turn completes | it was part of the turn |
| refused, or the turn ended without taking it | back on `antigravityTurnQueue` in send order, with a status line; it runs as the next turn |
| taken, then the turn failed or was stopped | the backlog tray, with a status line; never sent again, because part of it may already have run (skipped when the task is being torn down or is archived) |

Each text comes back through at most one of these paths, and the driver settles every steer before `done` resolves. A Stop that crosses `agy`'s acknowledgement counts as taken. When a turn ends by itself with a steer still unanswered, the driver sends `session/cancel` first, so `agy` can't run it as a turn of its own while agetor sends it again, and maps no `session/update` after settling.

## Events

| ACP update | Run event |
| --- | --- |
| `agent_message_chunk` | one `assistant` row per message (deltas and whole chunks both fold into one), line id `antigravity:acp:<n>` |
| `agent_thought_chunk` | `thinking`, same id scheme |
| `tool_call` / `tool_call_update` | `tool_use` (`tool_call:<id>:started`, **rewritten in place** when `rawInput` grows) and one `tool_result` (`tool_call:<id>:completed`, `isError` on `failed`) |
| `plan` | a synthetic `TodoWrite` `tool_use` (full list each time, so the last one wins in `todo-progress.ts`) |
| `usage_update` | the context chip: a `FX_USAGE_STATUS_PREFIX` status with `{used, size}`. `used: 0`, which `agy` sends right after `session/new`, draws nothing |
| `available_commands_update`, `current_mode_update`, `config_option_update`, `session_info_update`, unknown | nothing |

An `elicitation/create` request becomes a question card (below). Any other agent→client request (fs, terminal, and elicitation when it was not advertised) is answered `-32601`.

## Permissions are cards

Every `session/request_permission` becomes a card through `registerFxPermission({ harness: "antigravity", mode })` — the fx card and its answer route, with Antigravity's own option names. The card has no reason box and **no timer**; only `POST /fx-permissions/:id/answer` answers it, with the option id agy offered. The driver itself answers only `cancelled`: on a teardown (Stop, delete, archive, agent switch) or when a card can't be registered. The driver never allows anything on its own; what runs without a card is decided by the agy mode. All five modes are offered on every class:

| Mode id | Label | agy |
| --- | --- | --- |
| `auto` | Auto (sandboxed) | `auto`: approves edits and safe commands, asks before irreversible actions |
| `ask` | Accept edits | `accept-edits` |
| `askAll` | Ask everything | `default` |
| `plan` | Plan only | `plan` |
| `yolo` | Full access | `--dangerously-skip-permissions` |

A stored `yolo` that was only the old harness's default (an API-key or Enterprise account, fx) never follows a move onto an antigravity account whose default asks (`tightenedModeForHarnessMove`): `PATCH /tasks/:id` (`agent`), `PATCH /agent-profiles/:id` (`harness`) and profile duplicate write the new default in the same update, unless the body names a `mode`; the profile form applies the same rule, since it always sends one. A task moved **from another kind** keeps none of its picks: `PATCH /tasks/:id` writes the destination account's default mode (so Full access on an API-key or Enterprise account, by owner decision) and clears model, effort, speed and Max in that one update, and every field the body names is kept (`crossKindPickReset`). Within one kind a move never raises a mode. A null mode resolves through `antigravityDefaultMode(class)`: `auto` on a Google account (`ANTIGRAVITY_GOOGLE_DEFAULT_MODE`, also `AGENT_OPTIONS.antigravity.modes[0]`), `yolo` on an API-key or Enterprise class (so a pipeline doesn't stall on a card). Where the harness is known, ask `defaultModeForHarness`, not `defaultModeFor`. Code/Plan is `{ code: that default, plan: "plan" }` per class.

## Questions are cards

`agy` asks through an `elicitation/create` form. The driver turns its schema into fields (a `oneOf`/`anyOf`/`enum` string becomes options, an array is a multi-select, a boolean is Yes/No, and `agy`'s `<q>_other` string folds into that question's free-text answer) and `registerAntigravityAskQuestions` (`interactions.ts`) raises one card (`source: "antigravity"`, `delivery: "live"`, no reason box). It is the OpenCode form card, answered on `POST /ask-questions/:id/answer` with the same body (`{answers}`, or `{skip: true}`, which replies `cancel`); a `message` is a 400 "this question takes no reason", and an unknown card id stays `200 {ok: false}` like the other sources. The reply carries only what the user picked or typed, except that a single choice with an option AND a note is sent as the write-in answer `<q>_other: "Red. Notes: x"` with `<q>` left out (`joinAnswerNote`; a multiple choice keeps `<q>` plus `<q>_other`). **Unproven by decision** (no Antigravity account was used): how `agy` hands an `_other`-only reply to its model; the option's name is inside the same text, so it is not lost. No source says `agy` uses `<q>` and `<q>_other` together, which is why they are not sent together.

Each request is answered exactly once, with `cancel` when the turn ends first or the card can't be raised (a status line says so for the latter). A form that can't be shown (another mode, nested fields, or over the caps: 8 questions, 50 options each, 4000 characters of text, 500 of a name) is answered `decline` with a status line. Cards are in memory only: the awaiter is the turn's own child.

## Subagent tabs

`agy` reports its own subagents only as an `invoke_subagent` tool call: the launch, with no child text and no child-done signal. Each becomes a `subagents` row (`parentKind: "antigravity_subagent"`, id `ag-<runId>-<toolCallId>`) whose tab holds the prompt it was given and its lifecycle, nothing of its work. The title (the call's `Role`, else `TypeName`) is capped at 100 characters and the prompt at 100 KB. A row finishes when the turn ends (completed on a successful turn, else failed), or at once when the launch itself failed. Rows still open when the run settles are retired as `orphaned`, and boot reconciliation and an agent switch orphan an antigravity task's rows too, since only the turn's own sink can settle them.

## The sign-in class

`antigravitySignInClass(harness)` (`src/shared/antigravity-gate.ts`) derives how an account signs in **from config only**: `enterprise` for a harness with its own `home` and `env.AGY_ADC_AUTH === "true"`; `api-key` for an own `home` and a non-blank `env.GEMINI_API_KEY`; otherwise `google-account` — including the built-in row (`home: null`) whatever its env holds, and an `oauth-business` login. The class decides the `authenticate` call (step 2) and the default mode; it limits no mode, model or caller.

The class is exposed to clients as the response-only `Harness.antigravitySignIn`. A CLI-token caller reads every env value redacted, so it must use that field: classifying a redacted row from `env` gets it wrong (`defaultModeForHarness` is for rows with real values). Keys stay fail-closed: the CLI token can't add an Antigravity account with a key or Enterprise setting (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `AGY_ADC_AUTH`, `GOOGLE_APPLICATION_CREDENTIALS`, with or without a `home`), change an account's class, or read the shell env of one holding a key ([security.md](security.md)).

## Models

`ANTIGRAVITY_MODEL_SPECS` is the frozen fallback: `gemini-4-neon` (`xhigh`/`high`/`medium`/`low`) first and the default (`DEFAULT_MODEL.antigravity`, effort `high`), then `gemini-4-argon`, `gemini-4-carbon` (`high`/`medium`/`low`), `gemini-4-hydrogen` (`xhigh`/`high`/`medium`/`low`), `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`. No Claude or open-weights rows are curated; those `agy` reports show up through discovery, and every class keeps every row. The per-turn `availableModels` check (step 5) is the authority. Effort lives in the model id suffix, not a flag: `agy models` lists flat suffixed variants and `parseAntigravityModelList` (`src/shared/antigravity-catalog.ts`) groups `<base>-<effort>` families into one row per base with an effort ladder; `antigravityModelArg` composes them back and never invents a suffix when no effort map exists. Antigravity is not in `CATALOG_SCOPED_KINDS`, so discovered rows lead in CLI order and curated ones follow.

## Migration 098 (one-way) and the built-in row

098 is kind-joined on `harnesses.kind = 'antigravity'`, never bumps `tasks.updated_at` and leaves frozen `agent_profile` / `pipeline_run` snapshots alone: a non-Gemini model on a task was cleared (a profile, whose model is NOT NULL, took `gemini-4-neon`); a stored `auto` mode became `ask`; `lastModel` / `lastEffort` / `lastMode` preferences lost the same values; flat `gemini-4-neon-<effort>` ids folded into base + effort (the 094 contract); and a new install (no Antigravity task, run or additional account) got the built-in row switched off, while an existing install kept it and got an `antigravityAcpNotice` preference. Those rewrites are not undone, and nothing reads the preference.

The built-in row now follows the other kinds: `antigravity` is in `AUTO_ENABLE_KINDS`, so a row that is off with no `harness_auto_enabled` record turns on once, the first time `agy` is found (a row 098 switched off included), and a manual Off after that sticks. `getByIdOrKind('antigravity')` with no row synthesizes `enabled: true`. The harness row and onboarding link to Google's terms (`ANTIGRAVITY_TERMS_URL`).

## Leftovers of the old driver

Agent switch, archive and delete end the task's host through `dropOneshotHost` ([agent-host.md](agent-host.md#lifecycle-of-a-host-backed-run)). A `running` antigravity row an earlier build left in a tmux session is followed and ended by `legacy-tmux/`, which reads its logs and never starts tmux ([agent-host.md](agent-host.md#legacy-tmux-sessions)); the old `killSessionByName` kill is gone. `sweepAntigravityLogs()` removes `<dataDir>/antigravity-logs/` once at boot (a symlink is removed as a link, never followed). New Antigravity runs store no `tmux_session`.

## Usage, tier and models

Everything agetor asks about an account goes through the `agy` binary, never a Google endpoint: requests made outside Google's own services can get an account flagged. The driver sends only `ALLOWED_OUTGOING_METHODS` (`initialize`, `authenticate`, `session/new|resume|load|set_mode|set_model|set_config_option|prompt|cancel`), and the only `_meta` it reads is `_meta.antigravity.tier.name`. `src/bun/antigravity-no-usage-checks.test.ts` (static checks of that boundary) and the method-allowlist test in `antigravity-acp.test.ts` pin it. The compliance guard that spells no internal flag and no Google endpoint (`AGY_INTERNAL_FLAGS`, `fetchAvailableModels`, `retrieveUserQuota`, `loadCodeAssist` and the cloudcode hosts) scans the driver, its event mapper, the usage reader, **`acp-host-transport.ts` and every file under `src/bun/host/`** (the code that runs `agy` over a host), and the same test pins that the host launch carries the key values in `acp.redact` and that the argument denylist (`internalFlagRefusal`) refuses before a child or a host exists.

**Usage** is `agy usage --json` (`src/bun/usage/antigravity-usage.ts`), run with the harness's env and `HOME`, in the data dir, with a 20 s budget and a 256 KB cap (past either, its whole process group is killed). It needs `ANTIGRAVITY_USAGE_MIN_VERSION` (1.5.22); an older `agy` answers "unavailable" with an update hint. Every failure is a fixed sentence, never the CLI's own text. Each model group's buckets become meters (Weekly, Session (5h)) carrying the group name as `scope`; none is marked blocking, so the Harnesses panel shows them all while the app bar's headroom stays empty and never says "Out of quota". The plan name is not in that output: it comes from the tier a session of the harness reported (`noteAntigravityTier`), held in memory.

**It is read on demand only.** The kind is in `USAGE_SUPPORTED_KINDS` and `USAGE_ON_DEMAND_KINDS`, so `pollAllUsage`'s background sweep skips it. The three triggers are the Refresh button (forced), the Harnesses panel opening (`?force=0`, once per open and account, [app-bar.md](app-bar.md)), and the settle of each antigravity turn (not forced, not awaited). Unforced reads keep the poller's freshness floor.

The kind is not in `HARNESS_STACK_KINDS`: no limit classifier, cooldown or limit retry.

**`agy models`** runs on boot, on the 15-minute sweep, on a manual or per-harness refresh and on a status change, like the other kinds' listings, except that it is not run while every antigravity harness is Off (`agy` is signed in as the user). It runs with the env and binary of an account that is On, the built-in row first, and is skipped when those can't be resolved. A signed-out `agy` exits 1 with no list, which leaves the held catalog in place; with none stored the picker shows the curated rows. There is no sign-in probe, because `agy` has no offline status command: `loggedIn` stays `null`, and the status only carries the sign-in hint.

**The orchestrator of a project** gets Agetor's MCP server in its session (`mcpServers`, when `initialize` says agy takes HTTP MCP) and runs in the mode `askAll`, so every tool asks and Agetor answers ([crew-lead.md](crew-lead.md#what-it-may-do)).

## Verified facts and what is still proven only by the stub

Proven live (agy 1.5.22 on a signed-in Google AI Pro account, 2026-12-02; shapes in `docs/plans/antigravity-acp-compliance-spike/results/VERDICTS.md`): `availableModes` is `default`, `accept-edits`, `auto`, `plan`; model ids carry the effort as a suffix; not signed in is `-32000 Authentication required` from `session/new`; and the resume, load, stream, permission, question-form, steering, `invoke_subagent`, tier and `agy usage --json` shapes. `initialize` does **not** say whether the user is signed in. Not observed: a free account's tier, a steer during a tool call or two steers at once, a free-text or declined question form. Pipeline delegation over HTTP MCP is unproven for `agy`, so its steps delegate with a block ([pipelines.md](pipelines.md)); the driver sends `mcpServers: []`. Not run live, so still proven only by the stub (`src/bun/fixtures/antigravity/agy-acp-stub.ts`): resuming an `agy -p` conversation id, and the key-class `authenticate` calls.

## Env seams and misc

`AGETOR_ANTIGRAVITY_BIN` and `AGETOR_ANTIGRAVITY_DRIVER=fake` (with `FAKE_ANTIGRAVITY_PERMISSION_PROMPT_MARKER`, which raises one permission card through the same registration path as the real driver and blocks until the card is answered). An additional-account harness isolates via a full `HOME` override (cursor/fx-style). Install is `brew install --cask antigravity-cli`; upgrade is `agy update`; the version probe is `agy --version`. Antigravity is not a harness-stack kind. Migrations 064/065/066/094/098 are all kind-joined on `harnesses.kind`, because ids like `gemini-4-argon-*` are shared with Cursor.
