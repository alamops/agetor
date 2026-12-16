# Spec: session survival

| Field | Value |
| --- | --- |
| Date | 2026-12-07 |
| Source | The owner's "Session Survival Spec", draft 5, written against v1.2.4. This file holds its technical sections. |
| Status | Contract as given. Where `docs/plans/agent-host-claude-sdk.md` §3 records a later owner decision, that decision wins. |

Agetor should keep every coding agent working when it closes, without tmux. Each agent runs under its own small background process that outlives the app, and Claude Code uses the Agent SDK.

## What must be true when this is done

1. **A running turn keeps going** when Agetor quits, crashes, updates, or hands over between the app and the background core.
2. **A turn that finishes while Agetor is closed counts.** On the next start its output is loaded, the run gets its real result and the card moves where it would have gone.
3. **An open question or permission request waits.** It reappears on the next start, and answering it continues the same turn.
4. **Messages you queued are not lost,** even in a crash.
5. **Nothing is duplicated:** no repeated prompt, answer or transcript line.
6. **Nothing reads a terminal screen.** Agents push events to Agetor, and tmux is gone, bundled copy included.

Limits:

- A restart of the computer or a logout still ends every turn.
- With no core running, nothing new starts: queued messages, the next pipeline step and account switching wait. With "Keep Agetor running in the background" on, a core is back about a second after a normal quit.
- Out of scope: the in-app terminal tabs, and keeping turns alive across machines.

## Agent host

A separate process per agent, started detached in its own process group. It can't be an ordinary child of Agetor: that is how Cursor, fx and Antigravity run today, and why they are cut off.

| Mode | Used by | Lifetime |
| --- | --- | --- |
| `claude-sdk` | Claude Code | One per task, until idle |
| `acp` | Cursor, fx, Antigravity | One per turn |
| `oneshot` | Codex, Gemini, Copilot, OpenCode 1.x | One per turn |
| `server` | OpenCode 2.x | One per harness, until idle for 30 minutes as today |

Files, in `<dataDir>/hosts/` (folder 0700, files 0600):

| File | Purpose | Removed |
| --- | --- | --- |
| `<id>.launch` | Command, folder and environment. Keeps secrets out of `ps`. | By the host, as soon as it has read it |
| `<id>.json` | Protocol version, run id, task id, process id and start time | After the run is settled |
| `<id>.log` | Append-only, numbered records: output, accepted commands, questions, exit | After the run is settled and every event is saved |
| `<id>.sock` | Socket for the core. `<id>` is a short hash, because macOS limits socket paths to 103 characters. | When the host exits |

Protocol, one JSON object per line:

| From | Message | Meaning |
| --- | --- | --- |
| Core | `hello {v, runId, afterSeq}` | Connect and send every record after this number. The newest connection wins. |
| Core | `cmd {id, type, …}` | `prompt`, `answer`, `interrupt`, `stop-task`, `set-mode`, `set-model`, `set-effort`, `stdin-line`, `stop` |
| Host | `ack {id}` | Command accepted. A repeated id is acknowledged again but not run again. |
| Host | `record {seq, kind, …}` | One log record, written to the log before it is sent |

Rules:

- The host never calls Agetor's API and never receives its tokens, which change at every launch.
- With no core connected, it keeps working. A question waits with no time limit of Agetor's own.
- When the agent exits, the host writes an `exit` record and ends. The core can settle the run from the log alone.
- If a command was accepted but the host died before acting on it, the core reports the message as possibly not delivered. It doesn't resend it silently.
- The host starts the agent through the existing `disclaim` helper, so macOS attributes folder access to the agent and not to Agetor.
- It is one self-contained file that loads nothing later, so an app update can't break a live one. A newer core must support the previous protocol version.
- It runs on Agetor's bundled Bun, built into `vendor/daemon` like the background core. The core starts it through `coreSpawn`.

## Claude Code through the Agent SDK

- Use the user's installed and signed-in `claude` through `pathToClaudeCodeExecutable`. Ship only the SDK's JavaScript and leave out its bundled binaries.
- Never pass `--bare`.
- Keep one `query()` open per task with streaming input. Pass `settingSources: ["user", "project", "local"]` and the same model, effort, mode and extra folders as today.
- Pin the SDK version.

| Feature | SDK equivalent | Note |
| --- | --- | --- |
| Message while idle | Next message on the input stream | Starts a new run, as today |
| Message during a turn | Input message with `priority` | Pick the one that folds into the turn |
| Question cards | `canUseTool` for `AskUserQuestion` | Option previews are set with `toolConfig.askUserQuestion` |
| Permission cards | `canUseTool` | Its `suggestions` support "always allow" |
| Plan approval | `canUseTool` for `ExitPlanMode` | Plan history keeps working from the session file |
| Change mode, model or effort | `setPermissionMode`, `setModel`, `applyFlagSettings` | Replaces menu keystrokes |
| Usage limits and API errors | `rate_limit_event`, `api_retry` | Feeds account stacks |
| Background work | `background_tasks_changed` | Lists what is still running |
| Claude continues by itself | A new turn with no prompt from Agetor | Creates a continuation run, as today |
| MCP prompts | `onElicitation` | Shown as a card |
| Terminal-only slash commands | None | Show a clear message instead of failing silently |
| Sign-in expired | Startup or API error | Show "Sign in" with the existing terminal action |
| Open tmux, `agetor attach`, phone terminal | None | Removed |

## Stop

- **Stop on the task** interrupts the turn, then stops every background task still listed. It also works when the turn is over and only background work remains.
- **Stop on a tab** ends only that item. The main turn continues and is told that it stopped.
- Show the tab button only where the harness can do it: Claude subagents, monitors, workflows (as a whole) and background commands through `stopTask(taskId)`, and OpenCode 2.x subagents by interrupting their session. Copilot and Antigravity subagents stop with the task only.
- Leave the SDK option `perTaskStopAffordance` off.

## Quit

With tasks running, Agetor offers two choices and Cancel. With none running, it quits without asking.

| Choice | What happens |
| --- | --- |
| Quit and keep tasks running | The default. Hosts keep working. On the next start, live turns reconnect and finished ones load their result. |
| Stop all tasks and quit | Every host started by this copy of Agetor stops, background work included. Runs are marked cancelled, queued messages move to the backlog tray, and pipelines wait for a retry. |
| Cancel | Nothing changes |

- **A crash, Force Quit or app update never stops tasks.**
- "Quit Agetor Completely" shows the same choices. Its only difference is that it also stops the background core until the next login.
- With no background core, the dialog adds: "Queued messages and next pipeline steps will wait until you reopen Agetor."
- A task waiting on a question counts as running, and its question waits too.
- Stopping doesn't hold up the quit. Each host finishes ending its own agent, by force if needed.
- `agetor daemon stop` keeps tasks running. `--stop-tasks` stops them.

## The other harnesses

Cursor, fx and Antigravity:

- Replace the piped `coreSpawn` in each driver with a host transport that offers the same write, read and exit calls.
- The host records each line from the agent in full. For lines sent to the agent it records only the request id, method and session id, because the rest can hold MCP tokens.
- **Reconnecting replays the log** through the same driver code with sending switched off. That rebuilds its state and skips events already saved.
- A request from the agent with no recorded reply becomes a card again.
- **Event ids must include the run id and come out the same on replay.**
- Antigravity keeps its rules: only the unmodified `agy` binary, no internal flags and no account stacks.

Codex, Gemini, Copilot and OpenCode 1.x:

- The host feeds the prompt in and records output and exit code. The current parsers stay.
- A finished turn settles through the normal path, so notifications and pipelines behave as usual.
- Reattach by run id, not by a session id that arrives only after the agent starts.

OpenCode 2.x server:

- Keep one server per harness, its generated password, its health checks and its idle rules.
- Replace tmux session checks with the host's socket. A timeout is still never proof that a server is dead.

## Core

Queued messages move to a `queued_inputs` table with a stable id, order and delivery state. It replaces seven in-memory queues that a crash empties.

Boot order:

1. Take the API port, as today. That is still the ownership claim.
2. For each running row, connect to its live host and catch up.
3. If the host is gone, settle the run from its log.
4. Runs started in tmux by an older version reconnect the old way, until none are left.
5. Orphan only what remains.
6. Restore open cards, then send queued messages for tasks that are idle.

Ending a host:

- A crash, a handover or "Quit and keep tasks running" closes the socket and nothing else.
- Stop, delete, archive and switching harness ask that task's host to stop. The host ends the agent and its process group.
- If a host doesn't answer, check the process id, start time and command line together before sending a signal. Today's rule of never signalling a process id from a file needs this one exception.
- An idle Claude host ends 30 seconds after the last activity, under today's rules.

Security:

- Read host files with the no-follow helpers, and check the owner and mode.
- Any program running as the user can reach the socket and answer a permission request, just as it can send keys to tmux today. Permission prompts are consent, not a sandbox.
- Host logs hold transcript content. Delete them with the task.
- Headless Claude skips the folder trust dialog, so a project's hooks and MCP servers run without it. Agetor has to ask before the first SDK run in a new folder.

## Usage meters

Ask the official CLI or SDK, or show no meter. Claude Code uses the SDK's usage call, with no prompt sent and no saved session. Codex uses `account/rateLimits/read` on `codex app-server`, then its own session files. The Cursor meter is removed. Antigravity doesn't change.

## Build order

| Step | Work | Done when |
| --- | --- | --- |
| 1. Quick fixes | New usage sources. Load Codex, Gemini, Copilot and OpenCode 1.x turns that finished while Agetor was closed. | Usage comes only from each CLI or SDK, and those turns end in Review with their full output |
| 2. Host and SDK prototype | Agent host, protocol and one Claude SDK session, against `~/.agetor-dev`, including a packaged build and the background core | The kill tests pass for one Claude task, and the prototype questions have answers |
| 3. Cursor, Antigravity, fx | Move them to the host. Add the new quit choices. | All three pass the kill tests, and both quit choices do what they say |
| 4 and 5. Claude SDK | Driver interface, SDK driver, Stop and tab stop buttons | Questions, plans, subagents, stacks, pipelines, import and phone cards work |
| 6. Codex, Gemini, Copilot, OpenCode | Move them and the OpenCode server to the host. Save queued messages in the database. | Every default harness works on a computer with no tmux |
| 7. Remove tmux | Everything below | A clean install has no tmux, and no Agetor code starts it |

Step 7 removes the drivers `claude-tmux.ts`, the screen parsers, `tmux-control.ts`, `tmux-resolution.ts` and `tmux-attach.ts`; Open tmux, the tmux install dialog, the missing-tmux banner and the tmux source setting; `agetor attach`, `/tmux-source`, `/tasks/:id/open-tmux` and the tmux check that blocks Claude tasks; the phone terminal in the core and the phone protocol; `scripts/fetch-tmux.ts`, its terminfo files, the `vendor/tmux` copy step and its checks. Behaviour that tmux tests protect moves to host tests before those tests are deleted. **Keep for now:** the `tmux-prompts` route and card names, which the phone protocol uses for permission cards.

## Kill tests, run for every harness

| # | Case | Expected result |
| --- | --- | --- |
| K1 | Kill the core with SIGKILL mid-turn, then restart | Same run continues. No missing or repeated events. |
| K2 | Kill it, let the turn finish, then restart | Full output, real result, correct column, one notification |
| K3 | Kill it while a question or permission is open | Card returns, and the answer continues the same turn |
| K4 | Kill it right after launch, before a session id exists | The run reconnects and records the id |
| K5 | Kill it between sending a message and its acknowledgement | Delivered once, or reported as uncertain |
| K6 | Quit and Force Quit the packaged app, with background mode on and off | Turn continues |
| K7 | Stop the background core through launchd | Turn continues |
| K8 | Open the app while the background core has a running turn | Turn continues through the handover |
| K9 | Update the app mid-turn | The new core reads the old host |
| K10 | Kill the host itself | The agent ends, saved output is loaded, the run fails clearly, and the next message resumes the conversation |
| K11 | Quit and keep tasks running, then reopen | Every task is restored, including open questions |
| K12 | Stop all tasks and quit, with ten tasks running | Agetor closes promptly, and no agent process is left behind |
| K13 | Stop, delete and archive during a turn | No agent process is left behind |

Automated tests use fake agents and a temporary data folder.
