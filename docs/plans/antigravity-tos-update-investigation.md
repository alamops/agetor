# Investigation: Antigravity under Google's rewritten terms

| Field | Value |
| --- | --- |
| Date | 2026-12-01 |
| Change | Google rewrote §6 of the Antigravity Additional Terms. Running the unmodified harness through ACP, calling it from another harness and headless `agy -p` are now permitted. This brief decides which guardrails from #321 (`422975a3`) to lift, which to keep, and how far to go with new integration: Pipelines, other agents through the CLI, and the ACP features the driver doesn't use yet. |
| Agents | 2 codebase guardrail inventories (server/shared; webview/CLI/TUI/docs), 1 pipelines and integration agent, 1 git-history agent, 1 web agent (two rounds), 1 spike run by the orchestrator (with a second, read-only probe) |
| Flags | none |
| Branch | `feature/agetor-antigravity-integration-update`, at `main` (`8195fbbd`), no commits ahead |

## 1. What we know

### 1.1 The contract: Google's text as of 2026-12-01

The contract lives outside the repo, on Google's site. The terms page has **no date**. The plan must copy the paragraphs below into the repo (an amendment to `docs/specs/antigravity-acp-compliance.md`, or a new spec), because a reviewer can't check code against a page that may change again.

**Antigravity Additional Terms, the acceptable-use paragraph** (https://antigravity.google/terms/, read with `curl` on 2026-12-01; verbatim):

> Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to: (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party UI (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement. This will have no impact on your broader Google account.

**FAQ** (https://antigravity.google/docs/faq, verbatim):

> Can I use Antigravity CLI headless mode from another harness or share accounts? — Yes, running the unmodified Antigravity CLI in headless mode (agy -p)—including calling it as a tool or subagent from another harness—is permitted under our Terms of Service. However, repurposing the Antigravity harness as a raw model proxy for an external agent loop or sharing, pooling, or reselling individual entitlements across multiple users is not permitted.

The third-party-software answer repeats §6 and ends with: "To connect a third-party coding agent directly to Gemini models outside Antigravity, use a Gemini API key from Google AI Studio or Gemini Enterprise Agent Platform."

**What the old text said, and what became of it.** These are the quotes #321's spec rested on (`docs/specs/antigravity-acp-compliance.md:108-119`).

| Old text | Now |
| --- | --- |
| §6: "Using third party software, tools, or services to access the Service (e.g. using OpenClaw with Antigravity OAuth) is a breach"; grounds for suspension of Antigravity **and Gemini CLI** accounts | **Gone.** Replaced by the paragraph above. Suspension now covers Antigravity access only, with an appeal path, and "no impact on your broader Google account". |
| §6: "using the Service in connection with products not provided by us" | **Gone.** |
| FAQ: `agy -p` "is intended for direct scripting and CI workflows" | **Gone.** Headless mode "from another harness" is now explicitly permitted. |
| FAQ: "Wrapping `agy` inside third-party coding agents or applications, or automating account rotation, is not supported under consumer plans" | **Gone.** There is no consumer-plan carve-out left, and "account rotation" isn't mentioned anywhere. |
| Forum /t/185992, /t/187241, /t/200697, /t/199753, /t/200921, /t/201903 (person-only, no skip flag, Orca ruled out, no allowlist) | Superseded by the official text. One later forum reply (thread 198824, 2026-11-09, poster with no staff badge) still says "third-party software, wrappers, or proxies (such as Claude Code, OpenCode, or OpenClaw) is not permitted". It contradicts the current §6. Either it predates the rewrite or it paraphrased loosely. |

Other Google text that bears on the plan:

- **§4 AI Agents:** the user is "solely responsible" for an agent's actions and must exercise "judgment and supervision when and if an AI Agent is used in production environments". This is a responsibility clause, not a restriction on who types.
- **§5 Interactions:** consumer interactions train Google's models, and "Google employees and contractors may access, view, review and use Interactions". Opting out is a setting inside Antigravity. Unchanged from before.
- **§8:** "If you select a third party or open source model as your main agent model, you will be subject to the terms of that model." There is no Gemini-only rule.
- **ACP guide** (https://antigravity.google/docs/ide/extensions/acp):
  - "Gemini models are available in every client. Third-party models are only offered to JetBrains IDEs (including JetBrains Air), Android Studio, Android Performance Analyzer, Zed, and Xcode."
  - "When the agent asks a question, clients that support ACP elicitation forms show a native form. Other clients show the question in chat."
  - "Sending a prompt while a turn runs steers that turn instead of starting a new one."
  - `--dangerously-skip-permissions`: "Only do this in a sandboxed or disposable environment" (advice, not a term).
- **Permissions doc** (`/docs/permissions?tab=cli`):
  - The CLI modes are `auto`, `accept-edits` and `default`.
  - `auto` has been the default Agent Mode since v1.5.7, runs shell commands in a sandbox, and still asks before "risky or irreversible commands".
  - `auto` "isn't available for business or enterprise accounts".
  - Fine-grained `allow`/`ask`/`deny` rules always take precedence over modes.
- **Changelog (CLI)**, the entries that matter here:
  - v1.5.4 added Auto mode to `agy acp` sessions.
  - v1.5.11: `/usage`, `/quota` and `/credits` exit with code 2 in `-p` runs.
  - v1.5.15 fixed `session/load` ordering, which is why `ANTIGRAVITY_ACP_MIN_VERSION` is 1.5.15.
  - v1.5.16 sends subagent permission requests and questions to the editor.
  - The changelog page lists v1.5.16 as the latest, but the installed binary is newer (§2).
- **Plans page:** Free and AI Plus get "Gemini 4 Hydrogen" only. Pro gets Gemini 4 Neon, Carbon and Hydrogen plus "paid-tier third-party models". `DEFAULT_MODEL.antigravity = gemini-4-neon` (`src/shared/types.ts:3660`), so a free-tier user would hit the per-turn "not offered" fix-it line. The curated fallback rows (`types.ts:4331-4377`) don't list Carbon or Hydrogen.

### 1.2 What #321 built and why (git history)

- **The kind arrived in #256** (2026-10-05) as `agy -p` in tmux. Auto mode was the skip flag, Claude and GPT-OSS models were curated, and the built-in row was enabled by default (migration 061).
- **#318** (`1c7949d2`, 2026-11-27) added R7:
  - no usage, quota or tier checks;
  - antigravity left out of `USAGE_SUPPORTED_KINDS` and `HARNESS_STACK_KINDS`;
  - no `agy models` at boot or on the 15-minute sweep.
  - The reason was **not** §6. It was Google's report that out-of-band usage-limit requests can get an account flagged (fleet knowledge `9d35501f`; gemini-cli discussion #20632).
- **#321** (`422975a3`, merged 2026-11-30) added R1–R6 on the old §6, the old FAQ and the forum posts:
  - R1: an `agy acp` child per turn.
  - R2: person-only on a Google account.
  - R3: no auto-approval on a Google account.
  - R4: Gemini models only.
  - R5: an API key or Enterprise lifts R2–R4.
  - R6: the limits line, the one-time notice, and the built-in row off on new installs.
  - R7 tightened: an outgoing-method allowlist, `usage_update` ignored, `_meta.tier` never read.
  - Also, not driven by the terms: CLI env-value redaction on every harness, and the desktop-only shell-env rule.
- **Nothing has been reverted.** The branch has no commits ahead of `main`.
- **Open from #321:**
  - T22 calibration was never done, and `docs/plans/antigravity-acp-compliance-spike/results/` doesn't exist.
  - S-U and S1–S5 are proven only against the stub: the not-signed-in error shape, the model-selection call, the mode ids, `agy -p` id resume, and the stream shape and permission option kinds.
  - The owner's live smoke was never run.
  - A WebKit-only flake on E1 has no root cause.
  - There is no test for the `agetor harness shell` 403.
- **Rollback is a revert.** Migration 098 is one-way:
  - stored `auto` modes became `ask`;
  - non-Gemini models were cleared (a profile got `gemini-4-neon`);
  - `last*` preferences lost the same values;
  - the built-in row is off on installs that had no tasks and no runs.
  - Nothing can restore those values; lifting the rules only lets users choose them again.

### 1.3 Standards that apply

- **CLAUDE.md:101**, "Rules that apply everywhere", states R2–R4 and R7 as a house rule: "Antigravity on a Google account runs only from a person, asking a person, on Gemini models … A new route that starts or continues a turn needs that refusal." Lifting R2–R4 means rewriting this bullet. The topic-map row (:64), the agent-kinds row (:141, "off on a new install; never auto-enables") and the defaults bullet (:145) change too.
- CLAUDE.md, "When a change alters a subsystem's behavior, update its doc in the same change". The docs involved: harness-antigravity.md, security.md:376-383, harnesses.md:12, pipelines.md:275 and :429, bundle.md:128, task-launch-ui.md:39-41, and README.md:83, :87 and :105-113.
- **Migrations are append-only**, kind-joined on `harnesses.kind = 'antigravity'`, never bump `updated_at`, and leave frozen snapshots alone (CLAUDE.md "Migrations"; the 094 and 098 headers). Never edit 098.
- **No spawn outside `coreSpawn`** (`core-spawn-allowlist.test.ts`). **No new route without a `ROUTE_POLICY` entry.** **A remote route needs its class rule** (`remote/route-classes.ts`). This change needs no new route unless delegation or elicitation adds one (§4 Q7).
- **Agetor adds no text of its own to a prompt** (CLAUDE.md:103). The `_meta.antigravity.systemPrompt.append` capability (§2) must not be used to slip in product text.
- **Tests never reach a real `agy`:** `src/test-preload.ts:18-29` pins `AGETOR_ANTIGRAVITY_BIN` to a nonexistent path, and `test-preload-pins.test.ts` checks it. The e2e stub is opt-in: `AGETOR_E2E_ANTIGRAVITY_STUB=1` (`e2e/fixtures.ts:339, 677`).
- **Owner memory:** `~/.local/bin/agy` is signed in to the owner's personal Google account. Agents must not run anything that reaches it without the owner's OK (see §4 Q9).
- **`antigravity-no-usage-checks.test.ts:74`** bans the string `_meta` anywhere in `antigravity-acp.ts`. Elicitation, `usage_update` and `systemPrompt.append` would all run into this test (§5).

### 1.4 Runtime and trust shape

- **One core per data dir.** The app or a headless/login-item core owns the API port (CLAUDE.md "Boot reconciliation"). Each Antigravity turn is a short-lived `agy acp` child of that core. There is no reattach: a core restart orphans the run, and the next follow-up resumes with `session/resume`.
- **Who can start a turn, by caller:**

  | Caller | Today, on a Google-account Antigravity harness | Reaches it through |
  | --- | --- | --- |
  | `app` (master token: the webview) | Starts and continues turns, except on pipeline steps, which are refused by row (below) | — |
  | `cli` (CLI token; any program running as the user can read it, an agent included) | **403 `antigravity-person-only`** on create, start, send, card answers, profile create/duplicate/move, bundle import and the clone explainer | `personOnlyRefusal`, `src/bun/antigravity-caller.ts:39-47`; helpers at `server.ts:1746-1785` |
  | `device` (the Companion phone, through `remote/router.ts`) | **Also refused**, because `personOnlyRefusal` lets only `"app"` through. Grill decision 6 said the Companion counts as a person, so this is an existing bug. No test pins it. | `route-policy.ts:488, 490, 516` |
  | Pipeline runner | Refused at start by `buildSnapshot`, which also refuses delegation-list profiles, and again at each step spawn | `pipeline-runner.ts:981-996`; `orchestrator.ts:10489` |
  | A person typing into a pipeline step's send box, or clicking Retry on a step | **Refused**, because the gate's `source` comes from the row (`task.pipelineParentId ? "pipeline" : "person"`), not from the caller | `orchestrator.ts:10484-10493` |

- **Who can configure what:** the CLI token can't add an Antigravity account in a key class or change an account's class (`server.ts:5033-5041`, `5397-5411`, `desktopOnlyResponse`). It also sees every harness env value redacted, and shell-env is desktop-only for an Antigravity harness holding a key. The redaction and shell-env rules protect secrets, not the terms.

## 2. What we proved

| Question | Verdict | Evidence | Versions | Artifact |
| --- | --- | --- | --- | --- |
| What does the installed `agy` advertise over ACP today (no account involved)? | `agentInfo.version` **1.5.21**; capabilities as in 1.5.18 plus **`auth.logout`** and **`_meta.antigravity { tier: true, systemPrompt: { append: true } }`**; the same 4 `authMethods` (no `terminal-login`); still no signed-in signal in `initialize` | `HOME=<empty> python3 -I probe.py` → `initialize` replied in 0.12 s, exit 0 after stdin closed. It wrote only a log under the empty HOME. | agy 1.5.21 (`~/.local/bin/agy`, modified 2026-12-01), macOS arm64 | `<scratchpad>/spikes/init-probe/probe.py` (the same probe grill decision 12 allowed) |
| `agy acp --help` flags | Unchanged set: `--add-dir`, `--agent`, `--dangerously-skip-permissions`, `--disable-telemetry`, `--login`, `--process-per-session`, `--sandbox`, plus the internal ones in `AGY_INTERNAL_FLAGS` (`--override_user_agent_name`, `--cloud_code_endpoint`, `--use_stubby_auth`, `--is_google3_workspace`, `--worker`) | `HOME=<empty> agy acp --help` | 1.5.21 | — |
| **Would the tests notice if only the gate's person-only branch were removed?** | **Partly.** 8 tests fail: the gate matrix ×2, the pipeline 403 on start and restart ×2, pipeline-runner refusal ×3, and the spawn-point C2/C5 ×1. **All 13 CLI-token tests in `server-antigravity.test.ts:137-405` still pass.** The CLI refusal is a second, independent mechanism. Lifting R2 means deleting both, plus the source-scan test that pins the refusal into every handler (`server-antigravity.test.ts:597-626`), plus the client guards (`src/cli/antigravity-cli.ts`, the TUI `Dashboard.tsx`). | Baseline, on a `git archive HEAD` copy with a fresh `bun install` and 18 focused test files: **962 pass, 0 fail** (153.9 s). Naive edit (`if (false && i.source !== "person")` at `antigravity-gate.ts:134`): **952 pass, 10 fail**. The other 2 failures are the known load-flaky copilot `refreshAllModels` 5 s timeouts (load average ~10; listed in memory as pre-existing). | bun 1.3.10 | `<scratchpad>/spikes/naive-lift{,2}/` (`run.sh`, `baseline.log`, `person-lift.log`) |
| Do the delta-stream handoff rules still apply to Antigravity? | **No (by reading).** `TurnText` folds deltas into one assistant row per message (`antigravity-acp.ts:197-241`), so the `HANDOFF_DELTA_STREAM_KINDS` entry (`src/shared/pipeline.ts:1027`) is stale. Its comment still cites the old `text_delta` stream. Removing it gives Antigravity steps the code-aware handoff scan and handoff cards. | code read | — | — |

`<scratchpad>` = `/private/tmp/claude-501/-Users-alamosaravali--agetor-worktrees-f0b8eeb6-d9a5-4f7b-a5bb-30bda7450fe9/e68fead1-1bc7-4e90-ab7c-e80271100539/scratchpad` (session-scoped; re-run the probe from the description above if it's gone).

**Not spiked, by design:** nothing ran against the owner's signed-in login. These stay unproven:
- elicitation request shape;
- steering semantics of a second `session/prompt`;
- whether agy emits recognisable subagent tool calls;
- whether `availableModes` lists `auto` on a consumer login;
- whether `availableModels` offers non-Gemini models to a client named `agetor`;
- the S-U and S1–S5 facts from #321.

See §4 Q9.

## 3. What we're assuming

- **A1. The undated §6 text is in force for personal Google accounts now.** The page has no effective date. The Nov 9 forum reply is stricter, and the in-app changelog (App v2.30.0, Nov 9) says the first-sign-in terms were reworded. *If this is wrong:* lifting R2–R4 exposes users to an Antigravity-only, appealable suspension. That is a much smaller penalty than the old "Antigravity and Gemini CLI accounts" wording. Mitigation options are in Q11.
- **A2. "Calling it as a tool or subagent from another harness" covers both Agetor's pipeline runner and an agent using the `agetor` CLI.** Agetor launches the unmodified `agy acp` through its supported interface. It neither reads nor forwards OAuth tokens, and it doesn't act as a raw model proxy: the agy harness runs its own agent loop with its own tools. *If this is wrong:* pipelines and CLI access would have to stay behind a setting.
- **A3. The ACP server decides third-party model availability by client.** Agetor isn't on Google's list, so a Google-account session will still offer only Gemini, and the per-turn `availableModels` check (`antigravity-acp.ts:796-894`) refuses anything else with a fix-it line. *If this is wrong:* Claude rows appear, which §8 allows (the user is then bound by Anthropic's terms). Agetor must **never** spoof `clientInfo` to get them; that would be "bypassing the runtime".
- **A4. agy's `auto` mode is offered to a consumer login over ACP** (changelog v1.5.4) **and not to Enterprise** (permissions doc). *If this is wrong:* the driver already refuses a mode `availableModes` doesn't list (`antigravity-acp.ts`, mode step), so a run fails closed with a fix-it line. Then the plan's choice of default mode for Google-account pipeline steps needs another candidate.
- **A5. No new migration is needed to lift R2–R4.** The lift only lets values be chosen again. Adding antigravity to `AUTO_ENABLE_KINDS` turns the built-in row on once, when the CLI is found, on installs where 098 shipped it off (no `harness_auto_enabled` record yet). A manual Off still sticks (`harness-auto-enable.ts:13-14`). *If the owner wants installs that 098 switched off left off:* that needs an explicit rule, possibly a migration that records them as handled.
- **A6. The pipeline machinery needs no Antigravity-specific change beyond the gate and the stale delta-kind entry.** Steps take agent, mode and model from the frozen profile (`pipeline-runner.ts:1364, 1472-1505`). Card waits surface on the parent card (`pipelines.md:137, 165-171`). Retry, Advance and Restart reach `startTask` (`pipeline-runner.ts:1626, 1772, 2054, 2271`).

## 4. What we must ask the owner

Each question gives the evidence and a recommendation. The grill turns these into the decision record.

1. **R2 person-only: lift it entirely on a Google account?** This covers pipelines, handoffs and handoff reminders, the CLI token (other agents), the TUI, bundle import, the clone explainer, profile writes, and the Companion.
   - *Evidence:* §6 now permits "calling it as a tool or subagent from another harness" and headless use.
   - *Mechanics:* removing the gate's `source` dimension alone leaves the CLI 403 in place (§2), so the lift is two mechanisms plus the client guards.
   - *Recommendation:* lift all of it. Delete `AntigravitySource`, `personOnlyRefusal`, the eight route helpers, the source-scan test, `antigravity-cli.ts`, the TUI read-only branches, the bundle `personOnly` op flag, `pipelineSelectableProfiles`/`PIPELINE_BLOCKED_TEXT`, and the `buildSnapshot` refusal.
   - *If kept in part:* the phone bug (§1.4) and the row-derived source (a person's Retry on a step is refused) must be fixed anyway.

2. **R3 modes on a Google account: offer agy `auto` ("Auto (sandboxed)") and Full access (`--dangerously-skip-permissions`)?**
   - *Evidence:* the terms say nothing about approval modes. Google's own CLI defaults to `auto`. For the skip flag, the ACP guide only advises "a sandboxed or disposable environment". The old forum ruling (/t/199753, no badge) is superseded.
   - *Recommendation:* offer all five modes on every class, and let agy's `availableModes` decide what a session accepts (Enterprise doesn't get `auto`).

3. **Default mode, and what a Google-account pipeline step runs in.** Today a null mode resolves to `ask` on a Google account and `yolo` on a key class (`antigravity-gate.ts:87-92`). Antigravity is the only kind whose `modes[0]` stops and asks a person (`types.ts:5494`). A Google-account step left at `ask` would wait for a person on every card.
   - *Options:*
     - (a) `auto` (agy's sandboxed default) for Google accounts, `yolo` for key classes;
     - (b) `yolo` everywhere, like fx;
     - (c) keep `ask` interactively and pick a hands-off mode only for steps.
   - *Recommendation:* (a), with `modes[0]` reordered so the kind-wide default is hands-off like its peers. It needs a live check of A4.
   - *Related bug, any option:* four places use `defaultModeFor` where the class default is meant: `orchestrator.ts:3276`, `:7356`, `src/cli/commands/show.ts:234` and `add.ts:577-580`.

4. **R4 Gemini-only: lift it?**
   - *Evidence:* §8 explicitly contemplates third-party models. ACP only offers them to listed IDEs (A3).
   - *Recommendation:* lift the gate and the per-harness filter (`model-discovery.ts:640-643`). Keep the per-turn `availableModels` check, which is the real authority. Don't re-curate Claude rows, because discovery is the source of truth. Also decide whether the curated fallback and default should track the plans page (Gemini 4 Carbon and Hydrogen; free tier is Hydrogen-only).

5. **R5 sign-in classes: keep them as plain auth configuration?**
   - *Evidence:* the class still picks the `authenticate` method, the fail-closed key handling, the sign-in hint and (Q3) the default mode. It would no longer unlock anything.
   - *Recommendation:* keep `antigravitySignInClass` and the Settings picker, and reword the copy. Keep the CLI-token "desktop-only" rule for writing a key or changing a class **as a secrets rule**, not a terms rule, along with the env redaction and the shell-env refusal.

6. **R6 product messaging and the new-install default.**
   - (a) Add antigravity to `AUTO_ENABLE_KINDS` and drop the synthesized `enabled:false` (`db-core/harnesses.ts:277-279`)? This flips 098's new-install default on once (A5).
   - (b) Retire `AntigravityNotice`/`antigravityAcpNotice`? Users who haven't dismissed it yet would still read "only from you". Or replace it with a one-time "Antigravity limits lifted" notice under a new preference key?
   - (c) What replaces `ANTIGRAVITY_LIMITS_LINE` (harness row, onboarding, README)? Nothing, or a one-line privacy note from §5 (consumer interactions train Google's models and may be human-reviewed; opt out in Antigravity's settings) with the terms link?
   - *Recommendation:* (a) yes; (b) delete the old notice and add a short replacement; (c) the privacy note plus a terms link, with no limits.

7. **How far should "more integration" go in this change?** Pipelines unlocked is the floor. Candidates, each with what it costs:
   1. **Remove antigravity from `HANDOFF_DELTA_STREAM_KINDS`** (code-aware handoff scan and handoff cards). Cheap and safe by reading (§2). *Recommend: in.*
   2. **Question cards through ACP elicitation.** Without them, a step whose agent asks a question in chat ends with `handoff-missing` and a reminder instead of `user-ask` (`pipelines.md:57-65`). Needs the client capability, a schema-to-card mapping, accept/decline/cancel replies, and an exception in the `_meta` source-scan test. The shape is unverified on a real login. *Recommend: in, behind discovery (advertise the capability, fall back to chat).*
   3. **Mid-turn steering.** agy steers a second `session/prompt` into the running turn. Today follow-ups queue and run as a fresh child (`orchestrator.ts:10336-10346`). The fx precedent is `steerFx`, which re-queues on failure. The semantics need a live check. *Recommend: in if Q9 allows a live check, else follow-up.*
   4. **Context-window chip from in-band `usage_update` (`used`/`size`).** No request is sent, because agy pushes it, and fx and cursor already map it (`fx-acp.ts:2099`). R7's wording ("ignored") and the test (`antigravity-acp.test.ts:351`) forbid it today. *Recommend: in; R7 is about requests, not reading a pushed gauge.*
   5. **Mapping agy's own subagents into the run view** (the `parentKind` union has no antigravity variant). The shape is unknown. *Recommend: follow-up after a live spike.*
   6. **Real cross-harness delegation**, where an Antigravity persona in a step's delegation list actually runs `agy`: the parked v2 design (`docs/plans/pipeline-subagents-v2.md:44-66`, an MCP `delegate` tool). New surface. *Recommend: out of scope; lifting R2 already removes the over-broad delegation-list refusal.*
   7. **`agetor` CLI as the "call it from another harness" path** (`agetor add --agent antigravity --start`): works once Q1 lifts the 403. There is no parent/child link or wait command today. *Recommend: in as-is; parent linking out of scope.*
   8. **`systemPrompt.append`** (new in 1.5.21) to carry agent-profile instructions instead of the in-prompt wrapper. *Recommend: out.* It changes how instructions are delivered for one kind only, and would need a `_meta` exception.
   9. **Speed tiers, `/` command discovery from `available_commands_update`, session import via `session/list`.** *Recommend: out (follow-ups).*

8. **R7: keep the no-quota rule as it is?** That covers `USAGE_SUPPORTED_KINDS`, the method allowlist, `_meta.tier` never read, the Cloud Code endpoint scan, no background `agy models`, and no harness stacks.
   - *Evidence:* R7 came from the ban report, not §6. §6(a) still forbids using Antigravity OAuth tokens in third-party software, which every quota poller would have to do. §6(c) forbids pooling entitlements; it says "across multiple users", but a stack is the closest thing Agetor has to it. agy itself refuses `/usage` and `/quota` in `-p` runs (v1.5.11).
   - *Recommendation:* keep it all, except the `usage_update` gauge (Q7.4), and reword the docs so R7 no longer leans on the old terms.

9. **Live verification on the owner's signed-in login.** The new terms permit automation, but agetor's own rule (memory, test preload) bars agents from touching the real `agy`. T22 and S-U/S1–S5 were never run. They are needed to settle A3, A4, elicitation (Q7.2), steering (Q7.3) and subagent shape (Q7.5).
   - *Options:*
     - (a) the owner runs `docs/plans/antigravity-acp-compliance-spike/agy_acp_spike.py` by hand, extended with cases for elicitation, steering and `auto`;
     - (b) an agent runs that kit on the owner's login with explicit consent, in a scratch directory, with one typed or fixed prompt;
     - (c) plan around the uncertainty with discovery and fail-closed fallbacks.
   - *Recommendation:* (b) if the owner agrees, else (a). (c) is the fallback for anything still unproven at plan time.

10. **Spec and CLAUDE.md.** Supersede `docs/specs/antigravity-acp-compliance.md` with a dated amendment that quotes the new §6 and FAQ (§1.1), or write a new spec? And rewrite the CLAUDE.md:101 house rule to state what remains: no internal flags, no OAuth or token handling, no quota or usage requests, no stacks, sign-in fail-closed on keys, tests never reach a real `agy`.
    - *Recommendation:* add an amendment to the existing spec (its header asks for exactly that) and rewrite the bullet.

11. **Residual risk posture.** The terms page is undated, and one unbadged forum reply contradicts it. #321 shipped with no kill switch ("one path to audit").
    - *Options:*
      - (a) lift with no switch;
      - (b) a Settings toggle "Allow pipelines and the CLI on a Google account", default on;
      - (c) the same toggle, default off.
    - *Recommendation:* (a). The terms are explicit, the penalty is now Antigravity-only and appealable, and a toggle reintroduces two code paths.

12. **Companion phone.** If anything person-only survives Q1, the `device` caller must count as a person (grill decision 6) and get a test. If Q1 lifts everything, this is moot. Either way, rewrite the `remote/autonomy.ts:19-23` comment ("yolo only on a key class") to match Q2 and Q3.

## 5. Completeness inventory

The two inventories in this brief's history list each site with its rule and pinning test. The groups below are what the plan must cover.

**Callers and decision points (R2, person-only)**
- Shared:
  - the gate `src/shared/antigravity-gate.ts:21, 129-166`;
  - `bundle-import.ts:36-38, 420-437` (warning `antigravity-pipeline`).
- Server:
  - `src/bun/antigravity-caller.ts:22-46`;
  - `server.ts`: helpers `1746-1785`; clone `2256-2263, 2315-2317`; profiles `5646-5652, 5733-5737, 5880-5886`; POST /tasks `6643-6666`; PATCH /tasks `6849-6854`; start `7156-7165`; pipeline restart `7606-7612`; ask-questions `8379-8383`; fx-permissions `8816-8819`; runs input `9418-9419`; bundle `6184`;
  - `bundle.ts:427, 459-461, 477-490`; `db-core/ops/bundle-ops.ts:63, 100-145`.
- Orchestrator:
  - `orchestrator.ts`: `startTaskInner` `2908-2915`; `AntigravityTurnRefusal` `8963-8970`; `sendInputInner` `9491-9494`; `sendAntigravityTurn` `10332-10335`; `spawnAntigravityTurnNow` `10362-10365`; `drainAntigravityQueue` `10460-10470`; `antigravityGateResult` `10484-10499`; `createTask` `13703-13713`.
- Pipelines:
  - `pipeline-runner.ts:966, 981-996, 1856, 1933`.
- Webview:
  - `lib/antigravity-ui.ts:70-108`;
  - `components/pipelines/StepPanel.tsx:56-70, 176-180, 197-200`;
  - `PipelinePicker.tsx` (no marking, which is moot if lifted).
- CLI and TUI:
  - `src/cli/antigravity-cli.ts` (whole file);
  - `src/cli/commands/add.ts:836-841, 873`;
  - `src/cli/tui/Dashboard.tsx:29, 123-126, 463-507, 582-583`;
  - `src/cli/api-client.ts:677`.

**R3 modes and default mode**
- Shared: `antigravity-gate.ts:52-55, 83-97, 143-150`.
- Agents and driver: `agents.ts:946-954, 972-974`; `antigravity-acp.ts:366-369, 375-377`.
- Types: `types.ts:4463-4467` (`CODE_PLAN_MODE`) and `5483-5500` (`AGENT_OPTIONS` order and hints).
- Server: `server.ts:5653-5665, 5887-5903, 6855-6869` (400 on write).
- Webview:
  - `lib/use-task-launch.ts:249-254, 566-582, 676-703, 807-811, 872-873`;
  - `lib/launch-state.ts:204-207, 249-251, 290-292`;
  - `ModeControl.tsx:27`; `NewTaskForm.tsx:277`; `CreateTaskFromIssueDialog.tsx:225`; `ResolveConflictsDialog.tsx:122`;
  - `RunPanel.tsx:8689-8695, 8714, 8867-8870`; `launch-copy.ts:22-23`.
- **Keep:** the driver's card handling (`antigravity-acp.ts:585-629`), which never auto-answers.

**R4 models**
- Shared: `antigravity-gate.ts:77-80, 116-120, 151-158`.
- Discovery and driver: `model-discovery.ts:640-643`; `antigravity-acp.ts:370-372`, plus the comment at `874-877`.
- Webview: `use-task-launch.ts:684-690`; `antigravity-ui.ts:40-42`.
- Curated fallback: `types.ts:4331-4377, 4809-4818`.

**R6 messaging and default-on**
- `antigravity-gate.ts:32-40` (`ANTIGRAVITY_LIMITS_LINE`, `ANTIGRAVITY_FAQ_URL`).
- `types.ts:315-331` (`AUTO_ENABLE_KINDS`); `harness-auto-enable.ts:85`; `db-core/harnesses.ts:277-279`.
- Webview: `AntigravityNotice.tsx`; `App.tsx:356-357, 757, 3030-3040`; `OnboardingChecklist.tsx:65-72, 180`; `HarnessAccountRow.tsx:26-44, 214-216`; `AntigravitySignInField.tsx:57-65, 81-88`.

**R7: keep, reword only**
- `types.ts:425-428, 2726-2738`; `usage/poller.ts:30-50`.
- `antigravity-acp.ts:61-74, 462-465, 576-579`.
- `agent-discovery.ts:537-552, 1540-1548`; `model-discovery.ts:517-551`; `agent-status.ts:982-989`.
- `antigravity-no-usage-checks.test.ts`, which needs an exception if Q7.2 or Q7.4 is taken.

**Pipelines integration**
- `src/shared/pipeline.ts:1019-1034` (`HANDOFF_DELTA_STREAM_KINDS`); `src/mainview/lib/handoff-view.ts:201-207`.
- Stale `agy -p` comments: `orchestrator.ts:10302-10317, 10350-10354`; `types.ts:3717`.

**Entry points new code must be wired into**
- Elicitation:
  - `initialize` client capabilities (`antigravity-acp.ts:898-905`);
  - the agent→client request switch (`:631-642`);
  - the ask-card registry in `interactions.ts` (`registerCursorAskQuestions` `:763` is the model);
  - the existing `POST /ask-questions/:id/answer` route, so no new `ROUTE_POLICY` entry.
- Steering:
  - a `steer()` on the antigravity `SpawnedAgent` handle (`antigravity-acp.ts:1007-1009`);
  - `sendAntigravityTurn`'s busy branch (`orchestrator.ts:10336-10346`).
- Usage chip: `FX_USAGE_STATUS_PREFIX` (`types.ts:52-100`), already rendered kind-agnostically (`RunPanel.tsx:2068-2069`).

**Tests that pin today's rules and must be rewritten, not just deleted**
- Unit:
  - `antigravity-gate.test.ts` (matrix :58, :75, :103, :115, :136, :143, :153-163);
  - `server-antigravity.test.ts:137-626`;
  - `orchestrator-antigravity-acp.test.ts:185, 226, 246, 270`;
  - `pipeline-runner.test.ts:7028, 7044, 7059, 7079`;
  - `agents.test.ts:1442, 1470, 1496`; `antigravity-acp.test.ts:124, 135, 351`;
  - `model-discovery.test.ts:543`; `types.test.ts:684-749`;
  - `harness-auto-enable.test.ts:110, 118`; `harnesses.test.ts:237`;
  - `bundle-import.test.ts:846-857`;
  - `src/cli/antigravity-cli.test.ts`; `src/cli/commands/add.test.ts:2139, 2151`; `src/cli/tui/Dashboard.test.tsx:2337-2445`;
  - `StepPanel.test.tsx:17-56`; `antigravity-ui.test.ts`; `launch-state.test.ts:328-342`;
  - `AntigravityNotice.test.tsx`; `AntigravitySignInField.test.tsx`.
- e2e `e2e/antigravity-acp.spec.ts`:
  - E1 (:87, only ask/askAll and Gemini);
  - E3 (:156-213, step picker exclusion);
  - E4 (:215-235, `/you type every prompt/`);
  - E5 (:253, CLI 403; keep the `••••` redaction check);
  - `enableAntigravity` (:37-39).
- **Positive tests the lift needs (none exist today):**
  - a Google-account pipeline runs end to end on the stub;
  - the CLI token creates, starts and sends on a Google-account task;
  - a phone answer is accepted;
  - a person's Retry on a step passes.

**Existing data**
- No backfill is needed (A5).
- Migration 098's one-way changes stay (stored `auto` became `ask`; non-Gemini models were cleared).
- The `antigravityAcpNotice = 'pending'` rows on existing installs decide whether the old notice still shows (Q6b).

**Docs, config and examples that describe current behavior**
- CLAUDE.md :64, :101, :141, :145.
- README.md :83, :87, :105-113.
- `docs/architecture/harness-antigravity.md`: :5, :34-60; :66-70 keep, reword.
- `security.md:376-383`; `harnesses.md:12` (and :50 keep); `pipelines.md:275, 429`; `bundle.md:128`; `task-launch-ui.md:39-41`; `persistence.md:224` (history, add a note).
- `docs/specs/antigravity-acp-compliance.md`: amendment.
- Code comments citing "Google's guidance" or "compliance rules": the list in the server inventory, §(d).

**What the change would orphan**
- `AntigravitySource` and `AntigravityGateCode` (`antigravity-person-only`, plus `antigravity-no-auto`/`antigravity-gemini-only` if Q2 and Q4 lift).
- `antigravityGateStatus`; `personOnlyRefusal` and `PERSON_ONLY_*`.
- `antigravityCliRefusal*`, `antigravityCodeStatus`.
- `src/cli/antigravity-cli.ts`; `PIPELINE_BLOCKED_TEXT`, `pipelineSelectableProfiles`, `profileBlocksPipeline`.
- `launchGate`'s `antigravityFix` field; `modeForPrimary`'s `codeMode` parameter (only Antigravity uses it).
- `ANTIGRAVITY_LIMITS_LINE`; `AntigravityNotice` and its preference key.
- The bundle `antigravity-pipeline` issue code and the `personOnly` op flag; the `eli5Code` branch.
- `filterAntigravityModels`, `isGeminiModelId` (if Q4 lifts), `antigravityAllowedModes` (if Q2 lifts).
- `antigravitySignIn` on the client stays only if the class keeps a visible label.

## 6. Runnability

- **Setup:** this worktree has **no `node_modules`**. Run `export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"; bun install` first (memory: Bun PATH in agetor worktrees).
- **Start locally:** `bun run dev:hmr` (Vite + Electrobun, `AGETOR_DATA_DIR=~/.agetor-dev`, port 4318). Never point a branch build at `~/.agetor` (memory: dogfood in the dev dir). A headless live smoke uses a core on :4319 with `~/.agetor-dev` (memory: headless live smoke).
- **Unit tests:** `bun test`, or a file with `bun test src/shared/antigravity-gate.test.ts`. The gate is `bun run check` (typecheck → `lint:async` → `bun test` → `test:scripts` → `test:remote-protocol`). Tests can't reach a real `agy` (`src/test-preload.ts:29`).
- **Known flakes:**
  - copilot `refreshAllModels` 5 s timeouts under load (seen in this spike);
  - `src/cli` suites stall at load 30+ (memory);
  - the E1 WebKit flake from #321.
- **E2E:** Playwright. Run `bun node_modules/@playwright/test/cli.js test e2e/antigravity-acp.spec.ts` (not `bunx`; one run at a time; put nvm Node 24.22.3 first on PATH, because Node 26 aborts under Vite).
  - The Antigravity stub turns on with `test.use({ backendEnv: { AGETOR_E2E_ANTIGRAVITY_STUB: "1" } })` (`e2e/fixtures.ts:677`). The stub ACP server is `src/bun/fixtures/antigravity/agy-acp-stub.ts`.
  - Pipeline specs: `e2e/pipelines-run.spec.ts`, `pipelines-editor.spec.ts`, `pipelines-human-step.spec.ts`.
  - `e2e/task-card-bounds.spec.ts` is required for any `TaskCard` change.

## 7. Risks and blast radius

- **Two independent person-only mechanisms.** The gate and the caller refusal must be removed together (§2). A half-lift leaves pipelines open but the CLI shut, or the other way round, and the existing tests would stay green either way.
- **The house rule in CLAUDE.md** tells every future agent to add a person-only refusal to new turn routes. If it isn't rewritten in the same change, agents will keep re-adding the guard.
- **Default mode drives pipeline UX.** Lifting R2 without changing the Google-account default leaves every Antigravity step waiting on a person per permission (Q3). That is technically correct but reads as "pipelines still don't work".
- **`modes[0]` reorder ripples:** `defaultModeFor` callers (`orchestrator.ts:3276, 7356`; `show.ts:234`; `add.ts:577`), the Code/Plan toggle (`CODE_PLAN_MODE`), the remote phone unlock table (`remote/autonomy.ts`), the CLI `add` wizard default, and stored `lastMode:antigravity` preferences.
- **Auto-enable flip** turns the built-in row on once for installs that 098 shipped off, as soon as the CLI is detected. A user who had it off on purpose (with no record) gets it back once. Manual Off after the flip sticks.
- **Companion schema:** the permission card's `mode` is a closed `FxPermissionMode` union (1952be74) so the phone schema stays an exact enum. New modes on Google-account cards must already be in that union. `auto` and `yolo` are, because key classes use them.
- **Terms drift (A1).** Google changed this paragraph at least once in November. The spec amendment should date the quote, and the docs should link the terms page rather than restate rules Agetor no longer enforces.
- **No live verification yet.** Anything built on the unproven S-facts (elicitation, steering, `auto` availability, the model list) must discover at run time and fail closed, as #321 did, unless Q9 brings live evidence.
- **Rollback.** Lifting is code-only and reverts cleanly. A new notice preference or auto-enable record written in the meantime stays behind harmlessly.
