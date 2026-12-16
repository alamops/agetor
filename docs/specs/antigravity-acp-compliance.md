<!--
Repo copy of the claude.ai doc "Antigravity ACP Compliance Spec"
(https://claude.ai/artifact/CUVuvkg9zt6VoQgti8w1Sd), revision 10, exported
2026-11-28. Everything below the line "## Spec text (rev 10, verbatim)" is
byte-identical to that export: 25,315 bytes, starting at
"# Antigravity ACP Compliance Spec". Do not edit it. Record any later change
as a new amendment in the header, so the change shows up as a diff a reviewer
can approve.
-->

# Antigravity ACP compliance — spec (repo copy)

The spec text below was written against `main` at `1c7949d2`. Three things
changed after it was written. Read these amendments first: where one of them
disagrees with the spec text, the amendment wins.

## Amendments

### From #320 (`10ae0114`), which landed after the spec

1. **Migration number.** `094` is taken by
   `src/bun/migrations/094_normalize_antigravity_efforts.sql`. The spec's
   `094_antigravity_acp.sql` is `095_antigravity_acp.sql`.
2. **Models are a base id plus an effort.** `ANTIGRAVITY_MODEL_SPECS`
   (`src/shared/types.ts`) holds 7 base rows: 4 Gemini (`gemini-4-argon`,
   `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`) and 3 others
   (`claude-opus-5-5`, `claude-sonnet-5-5`, `gpt-oss-120b`).
   `antigravityModelArg` composes `<base>-<effort>`. So:
   - "drops the six `claude-*` rows and `gpt-oss-120b-medium`" means: drop the
     3 non-Gemini **base** rows;
   - "keeps the 11 Gemini rows" means: keep the Gemini **base** rows.
   - The model list is also built by `src/shared/antigravity-catalog.ts`,
     which the spec's file table does not list.
3. **Effort travels with the model.** After 094, a Claude row is
   `model = claude-opus-5-5, effort = high`. When 095 nulls a non-Gemini
   `model`, it also nulls `effort`.

### From the grill (`docs/plans/antigravity-acp-compliance-grill.md`, 2026-11-28)

The owner answered all 28 questions. The record has the full table; these
are the decisions that change or extend the spec text.

4. **CLI token (decision 1).** On a Google-account Antigravity harness, the
   CLI token is refused on create, start, send **and** permission-card
   answers, with `403 antigravity-person-only`. The TUI uses the CLI token,
   so it shows those tasks read-only ("Run it from the Agetor app"). This
   replaces "the TUI" in R2's list of person sources.
5. **Harness env (decision 2).** The CLI caller gets env **values** redacted
   on every harness; key names stay. `agetor harness shell` refuses the CLI
   token for an Antigravity harness whose env holds a key.
6. **Person sources (decision 3).** Besides the New Task panel, the send box
   and the queued follow-up, these count as a person: the issue and PR
   dialogs, a Retry or Restart click, the clone "Explain this repo"
   auto-start, an agent-written task that a person runs from the app, and
   the Companion app. There is no `prompt_origin` column. Pipelines,
   handoffs, continuations and automatic recovery stay refused.
7. **Modes (decisions 4–6).** On a Google account: Ask everything (agy
   `default`), Accept edits (preselected) and Plan. agy's native `auto` is
   not offered there. On an API key or Enterprise: "Auto (sandboxed)" (agy
   native `auto`, set with `session/set_mode`) and "Full access"
   (`--dangerously-skip-permissions` in argv). Pipelines use Full access.
   Migration 095 rewrites a stored `auto` to Accept edits.
8. **Models (decisions 7–9, 23).** R4 stays Gemini-only. The list comes from
   `agy models` on manual triggers, filtered per harness when it is read,
   plus a check of the chosen model against the session's `availableModels`
   on every turn. The default model becomes `gemini-4-neon` with effort
   `high`. `gemini-pro-orchestrator*` ids are accepted on a Google account.
9. **Where an API key or Enterprise sign-in can be chosen (decision 10).**
   Only on an additional-account harness with its own home. The built-in row
   is always `google-account`. The real `~/.gemini` is never written.
10. **New installs (decision 11).** 095 treats "no rows in `tasks` and none
    in `runs`" as a new install and sets the built-in row's `enabled = 0`;
    the row `getByIdOrKind` synthesizes says off too. Otherwise the setting
    is kept and the one-time notice is marked pending.
11. **Authentication (decision 16).** API-key and Enterprise harnesses call
    `authenticate` explicitly (`gemini-api-key` or `agent-platform`). Any
    error, or a missing key, ends the run before `session/new`, and the run
    never falls back to the saved Google login.
12. **Smaller decisions.** `clientInfo` is `{ name: "agetor", version: <app
    version> }` (17). `usage_update` is ignored (18). The pure gate re-runs
    before each pipeline step's spawn as well as at start (20). A
    task-id-keyed tmux kill stays for `agy -p` turns still running at
    upgrade (21). `AGETOR_ANTIGRAVITY_ARGS` is removed (22). `antigravity`
    stays in `HANDOFF_DELTA_STREAM_KINDS` (24). One `--add-dir` per extra
    repository (26). Sign-in status is `loggedIn: null`, and onboarding says
    `agy acp --login` (27). `<dataDir>/antigravity-logs/` is deleted once at
    boot (14). No forum post before release (13).
13. **Spikes (decision 12).** An agent runs only an unauthenticated,
    empty-HOME `initialize` probe. The owner runs S1–S3 and S5 by hand from a
    script an agent writes.
14. **Tests (decision 28).** The spec's unit and e2e lists, plus e2e for the
    CLI-token 403 and for the API-key switch in Settings. The live smoke
    stays a person's, by hand.

### From the terms rewrite (seen 2026-12-01) and the grill of 2026-12-02

Google rewrote the acceptable-use text this spec rests on. The owner's grill
of 2026-12-02 (33 decisions; the record stays local, and
`docs/plans/antigravity-tos-update.md` carries them into tasks) lifts or
changes the rules below. Where this subsection disagrees with the spec text or
with amendments 4–14, this subsection wins.

#### The new text, verbatim

**Antigravity Additional Terms, acceptable use**
(https://antigravity.google/terms/, retrieved 2026-12-01 and checked again
2026-12-02; the page carries no date):

> Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party UI (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

**Antigravity FAQ** (https://antigravity.google/docs/faq, retrieved
2026-12-01 and checked again 2026-12-02):

> Can I use Antigravity CLI headless mode from another harness or share accounts? — Yes, running the unmodified Antigravity CLI in headless mode (agy -p)—including calling it as a tool or subagent from another harness—is permitted under our Terms of Service. However, repurposing the Antigravity harness as a raw model proxy for an external agent loop or sharing, pooling, or reselling individual entitlements across multiple users is not permitted.

**Usage reads.** The owner's source for reading usage through agy itself is a
post by an Antigravity developer
(https://x.com/shengzheyao/status/2128026842334384137, supplied by the owner
2026-12-02):

> agy usage — Same quota check as agy -p "/usage", less typing. --json works too.

**agy 1.5.22 changelog.** Google's changelog page
(https://antigravity.google/docs/changelog, read 2026-12-02) stopped at CLI
v1.5.16, so the line below is quoted from `agy`'s own changelog as printed
after `agy update` on 2026-12-02
(`docs/plans/antigravity-acp-compliance-spike/results/agy-update.log`):

> Added the `agy usage` subcommand to check account quota from the command line without starting a conversation, matching `agy -p "/usage"` across terminal, piped, and structured output with `--output-format` (`text`, `json`, `stream-json`) and `--json`.

#### What happens to R1–R7

Grill decision numbers refer to the 2026-12-02 grill.

| Rule | Result | What holds now | Decisions |
| --- | --- | --- | --- |
| R1: drive Antigravity over ACP | Changed | Still one `agy acp` child per turn, the unmodified binary, sign-in inside `agy`, no Google-internal flag, no `agy -p` path. `--dangerously-skip-permissions` is now passed for Full access on every sign-in class. | 2, 16, 30 |
| R2: only prompts a person typed | Lifted | Every caller may drive a Google-account harness: the app, the CLI token, a phone, pipelines and handoff reminders, bundle import and the clone explainer. | 1 |
| R3: no auto-approved permissions | Lifted | All five modes on every class; the session's `availableModes` decides and a mode it doesn't list fails closed. With no stored mode: Auto (sandboxed) on a Google account (the consumer session was observed to offer `auto`; nothing falls back at run time), Full access on an API key or Enterprise. Moving a task from a key account onto a Google one on the same kind drops that default Full access to Auto. | 2, 3 |
| R4: Gemini models only | Lifted | No Gemini-only rule. The per-turn `availableModels` check stays. A task with no stored model may run on the session's own model when the default isn't offered; a picked model still fails closed. `clientInfo` stays `agetor` and is never spoofed. | 4, 5 |
| R5: an API key or Enterprise lifts R2–R4 | Changed | Nothing is left to lift. The sign-in class stays as authentication configuration: it picks the `authenticate` method, keeps keys fail-closed, sets the default mode, and writing a key stays desktop-only. | 6 |
| R6: say it in the product | Changed | The limits line becomes a link to the terms. The one-time notice is deleted. The built-in harness turns itself on once, like the other kinds; a manual Off sticks. | 8, 9, 10 |
| R7: keep the no-quota rule | Changed | Usage is read only through `agy usage --json` (agy 1.5.22 or newer), only on demand; `agy models` runs at boot and on the model sweep; `_meta.antigravity.tier` may be read. Kept: never Google's endpoints, OAuth tokens or internal flags; the outgoing ACP method allowlist; no harness stacks. | 11–16 |

The house rule that replaces them (decision 17): "Agetor reaches Antigravity
only through the unmodified `agy` binary: its ACP server and its own
subcommands (`agy usage`, `agy models`). Never Google's endpoints, OAuth tokens
or internal flags; no harness stacks; keys fail closed; tests never reach a
real agy."

**Earlier amendments.** 4, 6 (person-only), 7 (modes), 8 (Gemini-only,
manual-only `agy models`), 10 (new installs off), and in 12 the ignored
`usage_update`, the pipeline gate re-run and the `HANDOFF_DELTA_STREAM_KINDS`
entry are superseded. 5 (env redaction), 9 (where a key class can be chosen),
11 (explicit `authenticate`, fail closed) and `clientInfo` stay. Migration 098's
one-way rewrites are not undone (decision 31). New ACP integration (elicitation
as question cards, mid-turn steering, the context chip, agy's own subagents)
and pipeline delegation are in scope (decisions 18–27).

### Agent host (T50, 2026-12-08)

The driver runs over an `AcpTransport` (docs/plans/agent-host-claude-sdk.md
§3.1): today's direct `agy acp` child by default, or an agent host that owns
the child and keeps the log. Nothing here changes what the boundary allows. The
child is still the unmodified `agy`, started with the same argument list; no
Google endpoint, OAuth token or internal flag is added, and the argument
denylist (`AGY_INTERNAL_FLAGS`) is checked before a child or a host exists.
A launch with an API-key account and no key fails closed before a host is
started. The key (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, and any other variable
named like a key, token or secret) goes to the host in `acp.redact`, so the host
replaces it with `[redacted]` in every line the agent writes before the line is
logged; the frozen driver options in the host's state file hold no environment.
The host replies to no permission request itself (policy `none`): a request with
no core connected waits, and a core that joins gets it as a card again, with a
card id derived from the run and the request id. Steering stays a second
`session/prompt`; the host log records it with its `queued_inputs` id, and a
bare `end_turn` without `usage` is still "superseded", not the end of the turn.

## Spec text (rev 10, verbatim)

# Antigravity ACP Compliance Spec

Nov 27, 2026 · @Alamo Saravali

Agetor should drive Antigravity the one way Google's forum replies call acceptable on a personal Google login: an interactive ACP client, where a person types every prompt, with Gemini models only and no auto-approved permissions.

## Why

Today Agetor launches `agy -p` as a one-shot command inside tmux. Google calls that use not supported on a personal login. Agetor's shape also matches the Orca case, which Google-side forum replies ruled out.

| Source | What it says | Weight |
| --- | --- | --- |
| [Antigravity Additional Terms §6](https://antigravity.google/terms) | "Using third party software, tools, or services to access the Service … is a breach of this Agreement". It may be grounds for suspension or termination of Antigravity and Gemini CLI accounts. | Binding |
| [Antigravity FAQ](https://antigravity.google/docs/faq) | `agy -p` "is intended for direct scripting and CI workflows". "Wrapping `agy` inside third-party coding agents or applications, or automating account rotation, is not supported under consumer plans." | Official guidance |
| [ACP docs](https://antigravity.google/docs/cli/acp/) | "Any ACP client can launch Antigravity CLI." Only Zed, JetBrains, Android Studio, Android Performance Analyzer and Xcode get non-Gemini models. | Official docs |
| [/t/185992](https://discuss.ai.google.dev/t/185992), verified Google moderator, 2026-09-30 | A local, single-user child process running the unmodified `agy` is "a supported use". This holds only with no token extraction, no sharing and no unattended high-frequency loop. | Forum, verified staff |
| [/t/187241](https://discuss.ai.google.dev/t/187241), same moderator, 2026-10-08 | "we do not support using third-party coding agents … to orchestrate or wrap agy under a consumer login" | Forum, verified staff |
| [/t/200697](https://discuss.ai.google.dev/t/200697), 2026-11-16 | Supported: "interactive development inside ACP-compatible code editors and IDEs" such as "Zed or T3 Code". Another agent handing work to `agy` is not supported, "even with human-in-the-loop approval". | Forum, no staff badge |
| [/t/199753](https://discuss.ai.google.dev/t/policy-question-omp-hosting-unmodified-antigravity-acp-for-one-user/199753), 2026-11-12 | ACP clients may launch `agy` "when a human directly drives the session". `--dangerously-skip-permissions` is "non-compliant on consumer sign-in". | Forum, no staff badge |
| [/t/200921](https://discuss.ai.google.dev/t/tos-clarification-official-agy-cli-driven-by-a-local-multi-agent-workflow-on-a-personal-google-ai-pro-account/200921), 2026-11-16 | Orca, a desktop app that launches `agy` in git worktrees, falls "outside supported consumer usage" | Forum, no staff badge |
| [/t/201903](https://discuss.ai.google.dev/t/201903), 2026-11-18 | "there is no allowlist or qualification program for third-party coding harnesses under consumer plans" | Forum, no staff badge |
| [gemini-cli #20632](https://github.com/google-gemini/gemini-cli/discussions/20632), February 2026 | Accounts were banned for third-party tools that used Antigravity quotas. A second violation brings a permanent ban. | Precedent |

The one line Google draws: **a person types each prompt into an interactive ACP client that runs the unmodified `agy acp` and signs in through Google's own flow.** Everything below follows from that line.

What Agetor already does right: it never checks quotas, never touches OAuth tokens, never runs `agy models` in the background (harness-antigravity.md, #318), and keeps Antigravity out of harness stacks, so no account rotation.

## Requirements

R1 to R4 are the four changes. R5 to R7 keep them coherent. Every requirement depends on a harness's **sign-in class**: `google-account` (a personal login through `oauth-personal`), `api-key` (a Gemini API key) or `enterprise` (Gemini Enterprise or Vertex through `agent-platform`). R2 to R4 apply only to `google-account`.

1. **R1: Drive Antigravity over ACP.** Replace the `agy -p` tmux driver with an `agy acp` child process, one per turn, like the fx and Cursor drivers.
   - Launch the unmodified binary as `agy acp`, plus `--add-dir` for each extra repository of a multi-repository task. Nothing else.
   - Never pass `--dangerously-skip-permissions`, `--override_user_agent_name`, `--cloud_code_endpoint`, `--use_stubby_auth`, `--is_google3_workspace` or `--worker`. The user-agent override would disguise the client, and the others are internal flags.
   - Sign-in stays inside `agy`. Agetor never reads, copies or forwards a token. When `agy` reports the user isn't signed in, the run fails with "Sign in once with `agy acp --login` in a terminal". The person runs that command; Agetor never does.
   - The `agy -p` path is removed, not kept as a fallback, so there is one code path to audit.
2. **R2: Send only prompts a person typed.** On a Google-account harness, a turn starts only from text a person entered: the New Task panel, the send box, a follow-up queued while a turn runs, the TUI, or the Companion app.
   - Refused: a pipeline step whose agent resolves to an Antigravity harness, a handoff into such a step, a harness-stack continuation (already impossible), and any automatic retry, resume or recovery that re-sends a prompt without a person.
   - The pipeline editor and the bundle importer flag such a step. The pipeline runner refuses it with a named error at start, not mid-run.
3. **R3: No auto-approved permissions.** On a Google-account harness the `auto` mode (`--dangerously-skip-permissions`) is not offered and cannot be stored.
   - The default mode becomes Accept edits.
   - Each ACP `session/request_permission` becomes a permission card that a person answers, and nothing approves on a timer.
   - Plan mode stays.
4. **R4: Gemini models only.** On a Google-account harness the picker offers only Gemini models.
   - The built-in list drops the six `claude-opus-5-5-*` and `claude-sonnet-5-5-*` rows and `gpt-oss-120b-medium`.
   - Discovery reads the models `agy acp` reports for the session and keeps only ids that start with `gemini-`.
   - A stored non-Gemini model is refused by the start checks with a fix-it message, never silently swapped.
5. **R5: An API-key or Enterprise route lifts R2 to R4.** The FAQ recommends a Gemini Enterprise or Google AI Studio API key for third-party agents.
   - Settings → Harnesses gets a Sign-in choice for Antigravity: Google account, Gemini API key, or Gemini Enterprise.
   - The key lives in the harness's existing `env` (`GEMINI_API_KEY`), never in a prompt, log or URL.
   - On those routes, pipelines and the `auto` mode work again, and the model list is whatever `agy acp` reports.
6. **R6: Say it in the product.** The Antigravity harness row, onboarding and the README state the Google-account limits in one line each, and link the FAQ.
   - New installs no longer enable the built-in Antigravity harness by default. Existing installs keep their setting and see a one-time notice.
7. **R7: Keep the no-quota rule.** No quota, usage or limit check, no background `agy models`, no Cloud Code endpoint, and no account rotation, on any sign-in class. `antigravity-no-usage-checks.test.ts` keeps pinning it.

## Design

A new `src/bun/antigravity-acp.ts` follows `fx-acp.ts` and `cursor-acp.ts`: a plain child process with piped stdio, newline-delimited JSON-RPC, one process per turn, no tmux. Facts marked S1 to S5 need a spike (see Open questions) before they are coded.

**A turn**

1. Spawn `agy acp` through `coreSpawn` with `env: childEnv({...harness.env, HOME: harness.home})`, the task's working directory as cwd, and `--add-dir` for each extra repository.
2. Send `initialize`. Record the CLI version and the auth methods `agy` offers. Never call `authenticate` with `oauth-personal`; an unauthenticated reply ends the run with the sign-in hint (R1). On the API-key route, call `authenticate` with the API-key method (S4).
3. Open the session: `session/load` (or `session/resume`) with the stored id, or `session/new`. Store the new id in `runs.antigravity_session_id`, the column migration 061 added (S3).
4. Set the mode with `session/set_mode` (S2):
   - plan → Antigravity's plan mode
   - ask → accept-edits
   - auto → `--dangerously-skip-permissions` in argv, as Cursor puts `--force` in argv, on API-key and Enterprise routes only (R3)
5. Set the model by id (S1). Refuse before `session/prompt` if R4 rejects it.
6. Send `session/prompt` with the prompt as a text block. There is no argv size cap any more.
7. Map each `session/update` to run events, using fx's mapper as the template:
   - message chunks → `assistant`
   - thought chunks → thinking
   - `tool_call` / `tool_call_update` → `tool_use` / `tool_result`
   - plan updates → the TODO tracker
   - Line ids are `antigravity:acp:<n>`.
8. Turn each `session/request_permission` into a permission card through `interactions.ts`, as `registerFxPermission` does. The person's choice goes back as the matching option id; a cancelled card sends a denial. Nothing answers on a timer.
9. The `stopReason` settles the run: `end_turn` → done, anything else → failed with stderr. Then close stdin and reap the child.

**Gate.** One function, `antigravityGate(harness, { source, mode, model })` in `src/shared/antigravity-gate.ts`, decides R2 to R4 everywhere, so the UI, server, pipeline runner, CLI and TUI cannot disagree.

- `source` is `person`, `pipeline`, `continuation` or `recovery`.
- On a Google-account harness, only `person` passes, `auto` fails, and a model id that doesn't start with `gemini-` fails.
- Each failure carries a code (`antigravity-person-only`, `antigravity-no-auto`, `antigravity-gemini-only`) and a one-line fix.

**Sign-in class.** It comes from the harness, not from a probe, so no Google call is made to learn it:

- `api-key` when `harness.env.GEMINI_API_KEY` is set and the harness home's `.gemini/antigravity-cli/settings.json` has `"modelProvider": "gemini"`
- `enterprise` when `harness.env.AGY_ADC_AUTH` is `true`
- `google-account` otherwise

The Settings picker writes those values. Agetor writes `modelProvider` only when the harness has its own home, never in the user's real `~/.gemini`.

**Models.** Keep `discoverAntigravity` (`agy models`) on today's manual triggers only (R7). On a Google-account harness, filter its output to `gemini-` ids. The built-in fallback list keeps the 11 Gemini rows.

**What is lost.** A turn no longer survives an Agetor restart. As with fx and Cursor, boot reconciliation marks it `orphaned` and the next follow-up resumes the session. `reattachAntigravitySession` and the tmux death watch go away.

## Changes by file

About 30 files change, and the server ones carry most of the risk. Paths are from the `main` tree at 1c7949d2.

| File | Change | Req |
| --- | --- | --- |
| `src/bun/antigravity-acp.ts` (new) | The ACP driver from Design, a fake-driver branch for `AGETOR_ANTIGRAVITY_DRIVER=fake`, and reaping as in `fx-acp.ts` | R1, R3 |
| `src/bun/antigravity-tmux.ts` | Delete it. Move `mapAntigravityEvent`'s still-useful parts into the new mapper; drop `reattachAntigravitySession` and `readAntigravityExitCode` | R1 |
| `src/shared/antigravity-gate.ts` (new) | `antigravityGate` and `antigravitySignInClass`, which are pure functions with no runtime imports | R2–R5 |
| `src/bun/agents.ts` | `buildCommand` for antigravity returns `agy acp` argv (no `-p`, no `--model`, no `--conversation`). `spawnAgent` dispatches to `spawnAntigravityViaAcp`. `--dangerously-skip-permissions` only on the API-key and Enterprise routes | R1, R3 |
| `src/bun/orchestrator.ts` | Call the gate in `startTaskInner`, `sendInput` and every automatic resend path. Drop the tmux reattach branch from `reconcileOrphans`. Keep `antigravityTurnQueue`, since its lines are person-typed | R1, R2 |
| `src/bun/pipeline-runner.ts` | Validate the graph at start: a step whose profile resolves to a Google-account Antigravity harness fails with `antigravity-person-only` before any step runs | R2 |
| `src/shared/pipeline.ts` | Drop `antigravity` from `HANDOFF_DELTA_STREAM_KINDS` if ACP chunks arrive whole, else keep it (S5) | R1 |
| `src/bun/bundle.ts`, `components/bundle/` | The import planner warns on a profile or step bound to a Google-account Antigravity harness | R2 |
| `src/mainview/components/pipelines/StepPanel.tsx`, `PipelinePicker.tsx` | Mark such an agent "Can't run in a pipeline on a Google account" and keep it unselectable | R2 |
| `src/shared/types.ts` | Remove the seven non-Gemini rows from `AGENT_OPTIONS.antigravity` and `MODEL_EFFORT_SUPPORT.antigravity`. Reorder modes to Accept edits, Plan, Auto, with new hints. `PLAN_MODE_MAP.antigravity` stays `{ code: "auto", plan: "plan" }` but code resolves through the gate | R3, R4 |
| `src/bun/model-discovery.ts`, `agent-discovery.ts` | Filter discovered ids to `gemini-` on a Google-account harness. Keep the manual-only triggers | R4, R7 |
| `src/bun/server.ts` | `POST /tasks`, `PATCH /tasks/:id`, `PUT /agent-profiles` and the preferences writes reject a blocked mode or model with the gate's code. Answer the new permission card through the existing interaction routes. No new route, so `ROUTE_POLICY` gains no entry | R2–R4 |
| `src/bun/interactions.ts` | Add `registerAntigravityPermission` / `answerAntigravityPermission` beside the fx pair, or generalise the fx pair if the option shapes match | R3 |
| `src/bun/agent-status.ts` | Report the sign-in class and "not signed in" from `agy`'s own status. Never probe quota | R1, R7 |
| `src/cli/commands/attach.ts`, `src/cli/usage.ts` | `agetor attach` no longer applies to antigravity. Say so in the help text. The CLI prints the gate's errors through `escapeFreeText` | R1, R2 |
| `src/mainview/components/settings/HarnessAccountRow.tsx`, `SettingsDialog.tsx` | The Sign-in picker (Google account, Gemini API key, Gemini Enterprise) writes `env` and `settings.json`. The one-line limits notice links the FAQ | R5, R6 |
| `src/mainview/lib/launch-state.ts`, `use-task-launch.ts`, `launch-copy.ts` | Pickers read the gate: no Auto and no non-Gemini rows on a Google account. The Run gate shows the fix-it line | R3, R4 |
| `src/mainview/components/kanban/RunPanel.tsx` | Render the Antigravity permission card. Remove the antigravity tmux attach affordance | R1, R3 |
| `src/mainview/components/onboarding/OnboardingChecklist.tsx` | One line on the Google-account limits | R6 |
| `src/bun/migrations/094_antigravity_acp.sql` (new) and `index.ts` | See Data and migration | R3, R4, R6 |
| `README.md`, `docs/architecture/harness-antigravity.md`, `harnesses.md`, `CLAUDE.md` agent table | The driver row becomes "`agy acp` over ACP (no tmux)". Remove Antigravity from the restart-safe list. Add the limits | R1, R6 |

## Data and migration

One new migration, `094_antigravity_acp.sql`, appended to `src/bun/migrations/index.ts`. Every statement is joined on `harnesses.kind = 'antigravity'`, as migrations 064 to 066 are, because Cursor shares some `gemini-*` ids.

| Stored value | Rule | Why |
| --- | --- | --- |
| `tasks.model` not starting with `gemini-` | Set to NULL, so it resolves to `DEFAULT_MODEL.antigravity` | R4 |
| `agent_profiles.model` not starting with `gemini-` | Set to NULL | R4 |
| `preferences` key `lastModel:antigravity` with a non-Gemini value | Delete the row | R4 |
| `tasks.mode = 'auto'` and `agent_profiles.mode = 'auto'` | Set to `ask` (Accept edits) | R3 |
| `preferences` key `lastMode:antigravity` = `auto`, if that key exists | Delete the row | R3 |
| The built-in `antigravity` harness row | Leave `enabled` as it is. Record that the one-time notice is pending | R6 |

Rules that keep this safe:

- Leave frozen snapshots (`tasks.agent_profile`, `tasks.pipeline_run`) unrewritten, as 065 does. The start checks refuse them at run time with the fix-it line instead.
- Don't bump `updated_at`, so the board poll's row identity holds.
- Make it idempotent: a second pass matches no row.
- A user on an API-key or Enterprise harness loses an `auto` mode or a Claude model choice to this migration. The settings notice says so, and they can set it again because the gate allows it on their route.
- New installs: the seed path that migrations 061 and 077 use for built-in rows creates `antigravity` with `enabled = 0`. Where the self-heal re-seed in later migrations would flip it back, guard it.

## Tests and acceptance

Automated tests never run the real `agy` against a Google account. A test run is itself automation, which is the thing Google forbids. Unit and e2e tests use the fake driver or a stub ACP script. The live smoke is done by a person by hand, or on an API key.

**Unit (`bun test`)**

- [ ] `antigravity-acp.test.ts`: against a stub `agy acp` script, the turn runs in order `initialize` → session open → `set_mode` → model → `session/prompt`. Each `session/update` kind maps to the right event. `stopReason` settles the run, and the child is reaped.
- [ ] The argv never contains `--dangerously-skip-permissions` on a Google-account harness, and never contains `--override_user_agent_name`, `--cloud_code_endpoint`, `--use_stubby_auth`, `--is_google3_workspace` or `--worker` on any route.
- [ ] No `authenticate` call with `oauth-personal`. An unauthenticated stub ends the run with the sign-in hint.
- [ ] `antigravity-gate.test.ts` covers every source × sign-in class × mode × model cell, and each refusal carries its code.
- [ ] `pipeline-runner.test.ts`: a graph with a Google-account Antigravity step fails at start with `antigravity-person-only`. The same graph on an API-key harness runs.
- [ ] `migrate.test.ts`: migration 094 nulls non-Gemini models, moves `auto` to `ask`, leaves Cursor rows alone, and is a no-op on a second pass.
- [ ] `model-discovery.test.ts`: a Google-account harness keeps only `gemini-` ids. The background-sweep skip still holds.
- [ ] `antigravity-no-usage-checks.test.ts` still passes, extended to the new driver file.
- [ ] Server: `POST /tasks` and `PATCH /tasks/:id` with `mode: "auto"` or a Claude model on a Google-account Antigravity harness return 400 with the gate's code.
- [ ] `core-spawn-allowlist.test.ts` passes with no new exemption.

**E2E (Playwright, `AGETOR_ANTIGRAVITY_DRIVER=fake`)**

- [ ] New task on Antigravity with a Google account: no Auto choice, only Gemini rows, Accept edits preselected.
- [ ] A fake permission request shows a card. Allow continues the turn and Deny stops the tool.
- [ ] Pipeline editor: an Antigravity agent shows the warning and can't be placed in a step.
- [ ] Settings: switching Sign-in to Gemini API key brings Auto back.
- [ ] `task-card-bounds.spec.ts` still passes, since the card shows no new badge.

**Live smoke (a person, by hand)**

- [ ] On a Google account, type a prompt in the New Task panel, approve one permission card, and send one follow-up that resumes the session.
- [ ] On a Gemini API key, run a two-step pipeline with an Antigravity step in Auto.

**Gate:** `bun run check` is green (typecheck, `lint:async`, `bun test`), and the e2e specs above pass in Chromium and WebKit.

## Open questions and risks

This change makes Agetor match what Google's forum replies call acceptable, but it does not remove the ban risk. Most of those replies carry no staff badge, they contradict each other, and Google can change the terms.

**Spikes before coding.** A person runs these by hand on their own login, or on an API key, never an agent. `agy` 1.5.18 is installed here, and `agy acp --help` confirms the flags above.

1. **S1 Models:** which ACP call selects a model (`session/set_model` or a config option), and do its ids match `agy models`?
2. **S2 Modes:** the mode ids `session/new` returns. Is there an accept-edits mode, and does plan map one to one?
3. **S3 Resume:** does `session/load` accept a conversation id from an `agy -p` run? Forum [/t/198359](https://discuss.ai.google.dev/t/acp-sync-with-other-agents-zed-air-plugins-in-jetbrains-ides/198359) says `session/resume` "restores a session without replaying its history". Old tasks may need a fresh session.
4. **S4 API key over ACP:** the auth method id, and whether `modelProvider` in `settings.json` is still needed when `GEMINI_API_KEY` is set.
5. **S5 Stream shape:** do message chunks arrive as deltas? This decides `HANDOFF_DELTA_STREAM_KINDS`. Also, does `agy acp` send question (ask-user) requests that need a card?

**Decisions for the owner**

- [ ] **CLI callers.** Any agent can read the CLI token in `~/.agetor/agetor-core.json` and run `agetor add` or `agetor send`. That is another AI handing work to `agy`, which [/t/200697](https://discuss.ai.google.dev/t/200697) rules out. Recommended: on a Google-account harness, refuse CLI-token `start` and `send` with `403 antigravity-person-only`, and allow the desktop app and the Companion app. The cost is that the TUI loses Antigravity on a Google account.
- [ ] **Ask Google first?** Whether a multi-agent kanban counts as an interactive client (like T3 Code) or an orchestrator (like Orca) is unanswered ([/t/192027](https://discuss.ai.google.dev/t/tos-clarification-is-t3-code-official-antigravity-acp-agent-permitted-under-the-antigravity-terms-of-service/192027) follow-up). Posting the post-change design on the forum before release is optional and public.
- [ ] **Default model.** `DEFAULT_MODEL.antigravity` is `gemini-3.8-flash-high`. The [plans page](https://antigravity.google/docs/plans) lists "Gemini 3.8 Flash until November 30, 2026", 3 days from this spec's date. Confirm the successor before release.

**Risks accepted**

- **Follow-up queue.** It holds only lines a person typed for that task, so it is kept. Forum replies call "task queues" unsupported, so switch to send-on-idle only if Google says otherwise.
- **Companion app.** It relays the board UI for one user, not `agy` itself, so it doesn't meet the "shared server, multi-user relay" exclusion in [/t/185992](https://discuss.ai.google.dev/t/185992).
- **Privacy.** On a Google account, §5 of the terms lets Google use prompts and code to improve its models, with human review, unless the user opts out in Antigravity's settings. Agetor passes no `--disable-telemetry` and leaves that choice to the user.
- **Restart safety.** It is lost for Antigravity, as it already is for fx and Cursor.

## Sources

All pages were opened on 2026-11-27.

**Google, official**

- [Antigravity Additional Terms of Service](https://antigravity.google/terms): §1, §5, §6, §8
- [Antigravity FAQ](https://antigravity.google/docs/faq)
- [Antigravity CLI: Agent Client Protocol](https://antigravity.google/docs/cli/acp/)
- [Other editors (ACP)](https://antigravity.google/docs/ide/extensions/acp/)
- [IDE extensions](https://antigravity.google/docs/ide/extensions/)
- [Plans](https://antigravity.google/docs/plans)
- [Install and authenticate, including the Gemini API key](https://antigravity.google/docs/install)
- [Headless mode](https://antigravity.google/docs/cli/headless)
- [Google Terms of Service](https://policies.google.com/terms)
- [Generative AI Prohibited Use Policy](https://policies.google.com/terms/generative-ai/use-policy)
- [Google One Additional Terms](https://one.google.com/terms-of-service)
- [Use Google AI Ultra benefits](https://support.google.com/googleone/answer/16286513)
- [Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms)

**Google AI Developers Forum**

- [/t/185992](https://discuss.ai.google.dev/t/185992): verified moderator, a local single-user spawn is supported
- [/t/187241](https://discuss.ai.google.dev/t/187241): verified moderator, no third-party agents orchestrating `agy`
- [/t/200697](https://discuss.ai.google.dev/t/200697): Zed or T3 Code are fine, agent delegation is not
- [/t/199753](https://discuss.ai.google.dev/t/policy-question-omp-hosting-unmodified-antigravity-acp-for-one-user/199753): a person drives the session, no skip-permissions
- [/t/200200](https://discuss.ai.google.dev/t/200200): editors are supported, harness backends are not
- [/t/200702](https://discuss.ai.google.dev/t/200702): no embedding in a commercial plugin
- [/t/200921](https://discuss.ai.google.dev/t/tos-clarification-official-agy-cli-driven-by-a-local-multi-agent-workflow-on-a-personal-google-ai-pro-account/200921): Orca ruled out
- [/t/201903](https://discuss.ai.google.dev/t/201903): no allowlist
- [/t/192027](https://discuss.ai.google.dev/t/tos-clarification-is-t3-code-official-antigravity-acp-agent-permitted-under-the-antigravity-terms-of-service/192027): T3 Code
- [/t/198359](https://discuss.ai.google.dev/t/acp-sync-with-other-agents-zed-air-plugins-in-jetbrains-ides/198359): `agy acp` since 1.5.0, resume without history
- [/t/190756](https://discuss.ai.google.dev/t/policy-clarification-private-monitoring-app-using-official-antigravity-cli-and-subscription-quota/190756): manual is fine, unattended is not

**Other**

- [gemini-cli discussion #20632](https://github.com/google-gemini/gemini-cli/discussions/20632): the February 2026 bans and reinstatement
- [T3 Code README](https://raw.githubusercontent.com/pingdotgg/t3code/HEAD/README.md)
- Agetor: harness-antigravity.md, `src/bun/fx-acp.ts`, `src/bun/cursor-acp.ts`, `src/shared/types.ts`, `src/bun/agents.ts`
