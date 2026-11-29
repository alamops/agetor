# Grill — Antigravity over ACP, within Google's consumer-login line

| Field | Value |
| --- | --- |
| Date | 2026-11-28 |
| Source | Spec rev 10 (claude.ai doc `CUVuvkg9zt6VoQgti8w1Sd`); investigation brief `docs/plans/antigravity-acp-compliance-investigation.md` |
| Mode | Interactive via the decision form, answered by the owner in 1 round. The form server stopped before it recorded the submit, so the owner pasted the answers into the pipeline's reminder turn. |
| Answers | `docs/plans/antigravity-acp-compliance-grill/round-1/answers.json` (questions in `round-1/questions.json`) |
| Flags | none |
| Spec | Outside the repo. Per `c-spec-commit`, copy it to `docs/specs/antigravity-acp-compliance.md` with an amendments header before the plan |

## Decisions

| # | Topic | Question | Answer | Source |
| --- | --- | --- | --- | --- |
| 1 | Trust | What may the CLI token do on a Google-account Antigravity task? | **Refuse create, start, send and permission-card answers** (403 `antigravity-person-only`). The TUI shows those tasks read-only ("Run it from the Agetor app"). API-key and Enterprise harnesses are unaffected | owner, `#cli-token`, accepted recommendation |
| 2 | Trust | Can the CLI token read harness env values? | **Redact env values for the CLI caller on every harness** and keep the key names. `agetor harness shell` refuses the CLI token for an Antigravity harness whose env holds the key | owner, `#env-read`, accepted |
| 3 | Trust | Launch sources that count as person-typed, beyond the panel, the send box and the queued follow-up | **Issue and PR dialogs, Retry/Restart, clone ELI5 auto-start, an agent-written task a person later runs from the app, and the Companion app.** No `prompt_origin` column is needed. The person-only gate is the caller (app vs CLI token) plus the pipeline, continuation and recovery bans | owner, `#sources`, **overrode** the recommendation (which excluded ELI5 and agent-created) |
| 4 | Modes | Modes offered on a Google account | **Ask everything (agy `default`), Accept edits, Plan.** No native auto, no skip flag | owner, `#google-modes`, accepted |
| 5 | Modes | Preselected mode, and the target that migration 095 rewrites `auto` to | **Accept edits** | owner, `#google-default-mode`, accepted |
| 6 | Modes | Autonomous modes on API-key and Enterprise | **Both:** "Auto (sandboxed)" = agy native `auto` via `session/set_mode`; "Full access" = `--dangerously-skip-permissions` in argv (the fx `auto`/`yolo` precedent). Pipelines and stored `auto` stay on Full access | owner, `#apikey-auto`, accepted |
| 7 | Models | Keep R4 Gemini-only despite agy 1.5.1? | **Keep.** Drop the 3 non-Gemini base rows on a Google account. API-key and Enterprise get what agy reports | owner, `#gemini-only`, accepted |
| 8 | Models | Where the model list comes from | **`agy models` on manual triggers, filtered per harness at read time, plus a per-turn check against the session's `availableModels`.** A model the session doesn't list fails before `session/prompt` with a fix-it line | owner, `#model-source`, accepted |
| 9 | Models | Successor default model | **`gemini-4-neon`, effort high** (`DEFAULT_MODEL.antigravity`, plus a curated row) | owner, `#default-model` (no recommendation was offered) |
| 10 | Routes | Where the API-key and Enterprise sign-in can be chosen | **Only additional-account harnesses with their own home.** The built-in row is always google-account, and its picker says "Add an account to use an API key". The real `~/.gemini` is never written | owner, `#apikey-where`, accepted |
| 11 | Install | How migration 095 detects a new install | **No rows in `tasks` and none in `runs`** → built-in antigravity `enabled = 0` (the synthesized `getByIdOrKind` row also says off). Otherwise keep the setting and mark the one-time notice pending | owner, `#new-install`, accepted |
| 12 | Spikes | Who runs S1–S5 | **An agent runs only an unauthenticated, empty-HOME `initialize` probe** (S4 method list, clientInfo echo). The owner runs S1–S3 and S5 by hand from a script the agent writes, which saves the JSON-RPC transcript. Planning waits for those results or carries explicit branches | owner, `#spikes`, accepted |
| 13 | Release | Forum post before release | **No.** Ship with the ban-risk notice | owner, `#forum-post`, accepted |
| 14 | Cleanup | `<dataDir>/antigravity-logs/` | **Delete it once at boot after 095.** `run_events` keeps the transcript | owner, `#old-logs`, accepted |
| 15 | Spec | Spec in the repo | Copy rev 10 to `docs/specs/antigravity-acp-compliance.md` with an amendments header (095, base+effort rows, this grill's decisions) | owner, `#c-spec-commit`, confirmed |
| 16 | Auth | API-key and Enterprise authentication | **Fail closed:** call `authenticate` explicitly with `gemini-api-key` or `agent-platform`. Any error or a missing key ends the run before `session/new` with a named error, and the run never falls back to the saved Google login | owner, `#c-fail-closed`, confirmed |
| 17 | Wire | clientInfo | `{ name: "agetor", version: <app version> }` | owner, `#c-clientinfo` |
| 18 | R7 | `usage_update` | Ignored: not stored, not shown | owner, `#c-usage-update` |
| 19 | Clone | ELI5 block on a Google account | **Moot.** Decision 3 lets ELI5 in, so the block stays enabled (the confirm text said decision 3 would override it) | owner, `#c-eli5` + `#sources` |
| 20 | Pipelines | Gate timing | Validate the graph at start, **and** re-run the pure gate before each step's spawn | owner, `#c-pipeline-recheck` |
| 21 | Upgrade | `agy -p` tmux turn alive at upgrade | Keep a small `dropAntigravitySession`-style kill, keyed to this instance's task ids on its own tmux socket, at reconcile, agent switch, archive and delete. Reconcile marks the run orphaned | owner, `#c-upgrade-tmux` |
| 22 | Config | `AGETOR_ANTIGRAVITY_ARGS` | **Remove.** Keep `AGETOR_ANTIGRAVITY_BIN` | owner, `#c-args` |
| 23 | Models | `gemini-pro-orchestrator*` | Accepted on a Google account. Planner/Executor are the user's own agy config. Note it in harness-antigravity.md | owner, `#c-orchestrator` |
| 24 | Pipelines | `HANDOFF_DELTA_STREAM_KINDS` | Keep `antigravity` in it | owner, `#c-delta-kinds` |
| 25 | Data | Migration 095 effort | Nulling a non-Gemini `model` also nulls `effort`. Kind-joined, snapshots untouched, no `updated_at` bump, idempotent | owner, `#c-effort-migration` |
| 26 | Multi-repo | `--add-dir` | Pass one per extra repository; update multi-repo-tasks.md:250 | owner, `#c-add-dir` |
| 27 | Status | Sign-in status | `loggedIn: null` until a turn's `initialize` reports otherwise. The class comes from config only. Fix `OnboardingChecklist.tsx:44` → `agy acp --login` | owner, `#c-status` |
| 28 | Verify | Tests | The spec's unit and e2e lists (fake driver, stub ACP script, Chromium and WebKit, task-card-bounds), plus e2e for the CLI-token 403 and the API-key Settings switch. The live smoke is the owner's, by hand | owner, `#c-e2e` |

## Notes on the override (decision 3)

The owner let ELI5 and agent-written tasks count as person sources, against the recommendation and against /t/200697 ("even with human-in-the-loop approval"). That is the owner's risk call and is recorded as decided. Two things narrow its reach:

- Under decision 1, an agent holding the CLI token **cannot create** a Google-account Antigravity task. "Agent-created" therefore covers only a task written elsewhere (another harness, a bundle, the CLI on another harness) that a person switches to Antigravity and runs from the app.
- Pipelines, handoffs, continuations and automatic recovery stay refused, as R2 says.

## Completeness dispositions

| Item | Disposition | Owner or reason |
| --- | --- | --- |
| CLI-token refusal on start, send, create and card answers; TUI read-only state | In this change | Decision 1 |
| Env-value redaction for the CLI caller on all harnesses, and the `harness shell` refusal | In this change | Decision 2 |
| Agy `default` mode as a new mode row, with hints and tests | In this change | Decision 4 |
| Sandboxed auto + Full access on API-key and Enterprise | In this change | Decision 6 |
| Default model moves to `gemini-4-neon`; curated rows updated | In this change | Decision 9 |
| `antigravity-logs/` sweep | In this change | Decision 14 |
| Leftover tmux kill for upgrade-time `agy -p` turns | In this change | Decision 21 |
| `OnboardingChecklist.tsx:44` `agy login` fix | In this change | Decision 27 |
| Spec copied into `docs/specs/` | In this change (first) | Decision 15 |
| Docs list from brief §5 (harness-antigravity, harnesses, multi-repo, pipelines, task-lifecycle, security, CLAUDE.md, README, attach/usage) | In this change | Brief §5; CLAUDE.md requires docs updated in the same change |
| `prompt_origin` provenance column | Out of scope | Decision 3 makes it unnecessary |
| Companion caller identity | Out of scope | No Companion caller exists in this codebase. The Companion's own work must class it as a person source (decision 3) |
| Forum post | Out of scope | Decision 13 |

## Assumptions still open

- **S1–S3 and S5 are unproven** until the owner runs the hand script: the model selection call and ids, the mode ids from `session/new`, `session/load` of an `agy -p` id, and the stream shape. If S3 fails, old tasks start a fresh session with a status line (brief A1).
- **S4 (does the key alone suffice, or is `modelProvider` also needed?)** is answered only partly by the `initialize` probe. Decision 10 makes the answer matter less, because the harness has its own home either way.
- **Brief A4**: per-turn `agy acp` startup costs about what `agy -p` costs today. If it is much slower, a long-lived process per task is a bigger, separate design.
