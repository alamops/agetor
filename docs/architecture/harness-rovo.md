# Rovo CLI

Agetor launches the [standalone Atlassian Rovo CLI](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta)
with `rovo acp`. Sign in first with `rovo login` in a terminal. The installed CLI owns its
credentials, model, tools and access rules.

## Detection and settings

Migration 105 adds a disabled built-in row and the nullable `runs.rovo_session_id`.
The usual auto-enable pass looks for the `Rovo CLI:` banner from `rovo --version`.
The launcher can take several seconds to print it, so only this probe has an eight-second
deadline. Parallel starts share a probe and can reuse its cached banner for the
same launcher path, modification time, size and probe environment. If a refresh
times out, the last matching banner still identifies the CLI. An explicit
`freshVersion` check always requires a new result. The probe leaves login status
unknown. No background refresh starts ACP or creates a session to discover models.

The one model choice, **CLI default** (`auto`), leaves selection to Rovo. There is no
model or mode RPC, effort setting, speed tier, Plan workflow, usage probe or separate
account home. Rovo CLI inherits the current user's home. Neither a harness `home` nor
a nonblank `env.HOME` override is accepted.

When editing or copying a profile from another kind to a Rovo harness,
omitted settings reset to `auto` and Ask with effort, speed and Max overrides
cleared. Create, edit and duplicate reject incompatible explicit settings before
saving. An explicit null mode keeps the harness default.

A harness binary override takes precedence over `AGETOR_ROVO_BIN` and then `rovo` on
PATH. `AGETOR_ROVO_ARGS` adds whitespace-separated arguments after `acp`. Keep
credentials out of command-line arguments. Status checks and hosted turns set
`ROVO_UPGRADE_MODE=off` so an update prompt cannot interrupt a probe or the ACP stream.
Run `rovo upgrade` separately to update the CLI.

For a first run, leave `AGETOR_ROVO_ARGS` unset and use the configuration from
`rovo login`. With CLI `202612.18.1`, a fresh `--config-file` containing only a
session storage override answered `initialize`, but `session/new` had not replied after three minutes.
The normal configuration completed both a new turn and a follow-up.

## Turns and permissions

[The driver](../../src/bun/rovo-acp.ts) uses an [agent host](agent-host.md) per turn.
The prompt travels as a text content block over stdio. Driver version 1 sends these
requests in order.

1. `initialize` requests ACP version 1 and advertises no client filesystem or terminal operations.
2. A first turn uses `session/new` with the task working directory and an empty MCP list. The orchestrator of a project gets Agetor's server there, when `initialize` says the CLI takes HTTP MCP, and Agetor answers its permission requests ([crew-lead.md](crew-lead.md#what-it-may-do)).
   A follow-up uses `session/load` with the previous id from the same harness, only
   when the agent advertises `loadSession`. The driver ignores history updates before
   the session reply. A failed load fails the turn so a follow-up cannot silently
   start another conversation.
3. `session/prompt` starts work. Setup, work and permission prompts have no
   deadline. While any of those setup requests is unanswered, the host stays
   busy even if the core disconnects. The normal idle close applies again once
   the agent replies and no work is pending. A follow-up during a live turn waits
   in the task queue. Stop sends `session/cancel` when a session id is known and
   ends the host.

The driver reports the session id as soon as Rovo returns it. The orchestrator
writes it again with the final run status before draining queued follow-ups.
This keeps the conversation resumable if the initial database update failed.

**Ask** means that Agetor shows each valid `session/request_permission` on the
shared permission card. The host's auto-reply policy is `none`. Only an explicit
choice can return a selected option. Missing or ambiguous choices, a mismatched session,
or a failed card registration result in cancellation. Rovo can run tools its own policy
already allows without issuing an ACP request. The client capability flags cover client
operations only. Remote content requires the unlock window because Rovo can act without
asking for each tool.

The host freezes the run, task, working directory, resume id and launch attempt.
On restart the driver replays the host log with stable transcript and card ids.
Only unanswered requests produce cards. If the saved prompt is gone, the driver
follows the log with the frozen session information. A recorded error from
`initialize`, `session/new` or `session/load` ends the turn immediately with the
same diagnostic as a live run. After successful setup the driver waits for the
recorded prompt reply without sending a second prompt.

## Downgrading

Before switching to a build without Rovo support, let Rovo turns and pipelines
with Rovo steps finish. Check queued follow-ups too. A pipeline keeps the
[profiles it started with](pipelines.md), even if you edit the live profiles.
If work must stay pending, stop the core after active turns finish and preserve
the data directory for a Rovo-capable build. Use a separate data directory for
the older build. Replacing the executable does not undo migration 105 or let an
older launcher run Rovo tasks. Resume the preserved work with a build that
supports Rovo.

## Checks

Run the host test file separately on macOS or Linux. The executable fixture in
`src/bun/fixtures/rovo/` supplies the ACP messages, including tool updates,
permissions, authentication and resume failures.

```sh
bun test ./src/bun/agents-rovo.test.ts ./src/bun/rovo-acp.test.ts
bun test ./src/bun/no-time-limits.test.ts
bun test ./src/bun/agent-profiles-endpoint.test.ts -t Rovo
bun test ./src/bun/duplicate-agent-profile.test.ts -t Rovo
bun test ./src/bun/host/acp-mode.test.ts
bun test ./src/bun/orchestrator-acp-host-rovo.test.ts
bun test ./src/bun/server-harness-stacks.test.ts -t 'Rovo CLI inherits HOME'
bun --bun node_modules/.bin/playwright test --project=chromium --workers=1 e2e/rovo-acp.spec.ts
```

`AGETOR_ROVO_DRIVER=fake` exercises the orchestration seam without a CLI.
The optional installed-binary test only runs the version probe. It does not perform
sign-in or send a prompt.

```sh
AGETOR_ROVO_REAL_BIN="$(command -v rovo)" bun test ./src/bun/agents-rovo.test.ts
```

For a live check, use an empty repository, a signed-in CLI and a text-only
prompt with a unique phrase. Ask for the phrase again in a follow-up without
including it in the second prompt. Check that the second run has the same
session id and shows only the new answer. This uses the account's model
and may create a conversation in its history.
