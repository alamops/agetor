# Agent host

Every agent Agetor starts runs under an **agent host**: one small detached process per agent that owns the agent, writes an append-only log of everything it does, and serves a local socket. The core (the app or the background core) is a reader that can come and go. After a quit, a crash, an update or a handover, the next core finds the hosts again, replays each log through the same driver code a live run uses, and carries on. There is no terminal multiplexer and no screen reading anywhere: nothing starts `tmux` or `psmux`, and Claude Code runs through the Claude Agent SDK. The contract this implements is [`docs/specs/session-survival.md`](../specs/session-survival.md); the build plan and its decisions (P1 to P24, F1 to F46) are [`docs/plans/agent-host-claude-sdk.md`](../plans/agent-host-claude-sdk.md).

Code: `src/bun/host/` (the host, its socket, the core-side client, launcher and registry), the drivers that read a host (`claude-sdk-driver.ts`, `acp-host-transport.ts`, `oneshot-host.ts`), `queued-inputs.ts`, `claude-trust.ts`, and `src/bun/legacy-tmux/` (old terminal sessions an earlier build left).

## Modes

`HostMode` in `host/protocol.ts`; the table that starts each is `HOST_MODES` in `host/main.ts`.

| Mode | Agent | Drivers (core side) | Host code |
|---|---|---|---|
| `claude-sdk` | Claude Code, driven through the Agent SDK (`query()` with a streaming input). One host serves every run of a task's conversation. | `claude-sdk-driver.ts`, `claude-session-tailer.ts`, `claude-cards.ts`, `claude-sdk-options.ts` | `host/claude-sdk-mode.ts`, `host/claude-process.ts` |
| `acp` | An Agent Client Protocol child: Cursor (`cursor-agent acp`), fx (`fx acp`), Antigravity (`agy acp`). One host per turn. | `acp-host-transport.ts` with `cursor-acp.ts`, `fx-acp.ts`, `antigravity-acp.ts` | `host/acp-mode.ts`, `host/acp-auto-reply.ts` |
| `oneshot` | A one-shot CLI per turn: Codex (`codex exec --json`), Gemini, Copilot, OpenCode 1.x (`opencode run`). | `oneshot-host.ts` with `codex-exec.ts`, `gemini-exec.ts`, `copilot-exec.ts`, `opencode-run.ts` | `host/pipe-mode.ts` |
| `server` | OpenCode 2.x's agetor-owned `opencode serve`, one per harness. | `opencode-server.ts` | `host/pipe-mode.ts` |

`claude-sdk` also loads the SDK; the core never does (P12). The one place the core needs it, the Claude usage meter, runs a short `agent-host usage` child process (`host/claude-usage.ts`). The SDK is pinned to an exact version in `package.json`.

## Files

Under `<dataDir>/hosts/` (mode 0700, made by `ensureHostsDir` in `host/paths.ts`). `<id>` is 12 hex characters.

| File | Mode | What it is |
|---|---|---|
| `<id>.launch` | 0600 | `HostLaunch`: argv, cwd, environment, mode, the first prompt and its `queued_inputs` id, frozen driver options (no secrets). The host reads it with the no-follow helpers and deletes it at once. Written only by `launchHost` (`host/launcher.ts`). |
| `<id>.json` | 0600 | `HostState`: the random key, endpoint, host and agent `ProcId` (pid, start time, command line). Replaced by an atomic rename. If it disappears, the host ends its agent and exits (checked every 30 s). |
| `<id>.cancel` | 0600 | An empty marker `stopHost` writes for a host that has no `<id>.json` yet (a Stop, delete or archive while it starts). The host writes `.json` first and looks for the marker next, before it starts the agent; the core writes the marker first and looks at `.json` again; so one of the two sees the other, and a cancelled launch never starts its agent. A host that finds it records `fail` ("the launch was cancelled before the agent started") and exits; `cleanupHostFiles` removes it with the rest. |
| `<id>.log` | 0600 | Append-only newline-delimited JSON records, each with a `seq` and a timestamp. The truth: it is written before a record is sent. It carries agent output and control events, and no message body the agent was given except where a prompt rides in the agent's own command line: the `launched` record and `<id>.json` hold the agent's command line exactly as `ps` shows it, and Gemini's prompt is part of it (`-p <prompt>`, up to 4 KB). Both files are 0600; the same text is visible to every local user in `ps`. |
| `<id>.sock` | socket | The Unix socket (macOS, Linux), when the path fits in 100 bytes. Otherwise `/tmp/agetor-<uid>/<hash>.sock`, in a folder that must be a real directory owned by the user with mode 0700 (anything else is refused, not repaired). On Windows the host listens on loopback TCP and records the port in `<id>.json`. |

A host's files hold transcript content, so they are deleted only once the host has exited **and** every run it served has settled, or with the task (`cleanupHostFiles` in `host/registry.ts`, P18). A one-shot or ACP run's files are removed when its `done` has settled and its row says so (`scheduleSettledHostCleanup`, `oneshot-turn.ts`): it waits up to 60 s for the row to leave `running` and the host up to 30 s to be gone, then lets go, and nothing is lost by that. The log of a settled run is kept, never deleted early, and the boot's second pass (below, `reconcileOneshotHostFile`) removes every host file of a settled run or a deleted task on the next start, so the only cost of giving up is a few small files until then (a restart, or the task's delete or archive, which clean its hosts themselves).

## Protocol

`HOST_PROTOCOL = 1` (`host/protocol.ts`); a host accepts the protocol numbers in `SUPPORTED_HOST_PROTOCOLS` (today only 1; the previous number is added when there is one) and checks the number, not the build, so an old host and a new core, or the reverse, meet safely. One JSON object per line.

- core to host: `hello {v, key, afterSeq}` (a wrong key closes the connection; the newest valid connection replaces the older one; `probe: true` is answered and closed without replacing anyone), then `cmd {id, type, ...}` with `type` one of `prompt`, `answer`, `interrupt`, `stop-task`, `set-mode`, `set-model`, `set-effort`, `stdin-line`, `stop`.
- host to core: `ready`, `ack {id}`, `record {rec}` (one log line, byte for byte), `error`.
- Records (`HostRecord`): `starting`, `spawned` (the agent's pid and command line, written the moment it is spawned, before its identity is read: a host killed in that window still names the agent, and `endHostLeftovers` ends it if a process with that pid started when the record says and carries that command line), `launched`, `out`/`err` (an `err` that carries `msg` names a message whose command failed after it was acked, such as an ACP line the host could not write to the agent: it was never sent and the core puts it back in the queue), `sent`, `cmd`, `ask`, `answered`, `ask-gone`, `sdk` (limits, retries, background tasks, state, mode, auth, stop), `turn`, `session`, `exit`, `fail`.

Rules the host keeps (`host/main.ts`, `host/socket-server.ts`, `host/log.ts`):

1. A record is written to the log, then sent. The log never waits for a reader; a slow reader is fed from the file. A torn last line is dropped on read. A single agent line of 32 MB is accepted (`MAX_RECORD_BYTES` and `MAX_FRAME_BYTES` in `host/log.ts` and `host/protocol.ts`).
2. A `cmd` is logged, then acknowledged, then run. A repeated command id is acknowledged and not run; the seen ids live as long as the host. The first prompt gets a `cmd` record too.
3. `sent` records hold the request id, method, session id and outcome (`selected:<optionId>`, `cancelled`, `form:<action>`), never bodies. The strings in `launch.acp.redact` (Antigravity's key values, a pipeline step token in an MCP server's headers) are replaced before an inbound line is written.
4. The host resolves everything at start: no late imports, workers or file reads, because an update can delete the app bundle under a running host. It starts exactly one agent, once.
5. Its environment is the core's minus `AGETOR_API_TOKEN`, `AGETOR_LAUNCHED_BY`, `AGETOR_LOGIN_ITEM_*`, `AGETOR_LOGIN_DAEMON_*`, `AGETOR_HEADLESS` and `AGETOR_DAEMON_IDLE_MS` (`host/host-env.ts`). The agent's environment is exactly `launch.env`. The host never calls Agetor's API and imports no database code.
6. Permission requests that a driver would answer by itself (fx in full access, Cursor) are answered by the host, from one pure function the driver selects at launch (`host/acp-auto-reply.ts`), so a turn does not stop when the core is away. Every other request is recorded as an `ask` and becomes a card when a core reads it.

When a host exits: the agent has exited and the `exit` record is written; a `stop` finished; it has been idle for `idleMs` (set only for `claude-sdk`: 30 s, `claudeLimits.idleMs` in `claude-sdk-options.ts`) with no open question, no listed background task, no scheduled wake-up, no running turn and no unread message; or its `<id>.json` is gone. An `acp` host with no core connected closes its agent 60 seconds after every prompt has a recorded reply, or after 60 seconds if no prompt was ever sent (the boot rule then starts the run again). A `server` host cannot see turns; the core's idle sweep decides. Every clock of the host is in `host/host-config.ts`.

## Starting a host

`launchHost` is the only function that starts one. It writes `.launch`, calls `coreSpawn` detached with the data folder as the working directory, and waits up to 15 s for `launched` or `fail` (`LAUNCH_WAIT_MS`). After that the host counts as unknown, never as failed. A second launch for a task with a launch in progress, or a live or unverified host, is refused. `resolveHostCommand` (`host/entry.ts`) picks what runs, first match wins: a test override; the bundled `daemon/agent-host.js` run by the running Bun; the compiled `agetor` re-running itself as `agetor __agent-host --data-dir <dir> --id <id>`; the source file `host/main.ts`.

On Windows the host runs from a copy of the runtime, `<dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe` (`host/runtime-copy.ts`): Electrobun's updater waits while any `bun.exe` exists and then deletes the app folder, so a host must not be named `bun.exe`, run from the app folder or have it as its working directory. The copy is atomic and made asynchronously; older copies are removed at boot (`pruneStaleHostRuntimes` in `host/launcher.ts`, called by `reconcileOrphans`; a copy a live host holds open cannot be deleted and stays until the next boot); a failed copy fails the run with a clear message.

## Is a host alive? (`host/registry.ts` `hostLiveness`)

| Connects, key accepted | Process id, start time and command line match | Answer |
|---|---|---|
| yes | not checked | **alive** |
| no | yes | **unknown**: keep the run, retry with backoff (100 ms to 5 s, `host/client.ts`), show the task as reconnecting. Never orphan on a timeout. |
| no | the process is gone, or start time or command differs | **dead** |
| no | the lookup itself failed | **unknown** |
| no `.json`, files younger than 30 s | not checked | **unknown** (starting) |
| no `.json`, a `fail` record in a small log | not checked | **dead** (the agent never started); a stray `.launch` is deleted |
| no `.json`, 30 s or more | a process has the host id in its command line | **unknown** |
| no `.json`, 30 s or more | none has it | **dead**; `.launch` is deleted |

A process id from a file is signalled only through `endVerified` (`host/process-tree.ts`), which needs pid, start time and command line to all match. Where any check fails or cannot be read it waits for the pid to go (up to 90 s) instead of signalling, because `claude` exits by itself some seconds after its parent dies.

## Boot reconciliation

`reconcileOrphans()` (`orchestrator.ts`) runs after the database has opened, before routes open (the boot gate), with the notification policy already installed in both entry points. For each `running` run, first match wins:

| # | Row | Action |
|---|---|---|
| 1 | automatic `pendingSwap` | resumed by the boot swap reconcile |
| 2 | `awaiting_trust = 1` | the trust card is shown again; the run waits |
| 3 | OpenCode 2.x server turn | reattached over HTTP through the adopted server |
| 4 | host alive | register the run, replay the log from record 1, go live |
| 5 | host unknown | register the run and keep retrying; it becomes 4, 6, 7 or 8 |
| 6 | host dead, the run's message still `sending`, and the log shows the agent never took it (no `starting`; for ACP no `sent` record with its id; for Claude not read) | end leftovers, start the same run again with the same message, once. A second failure is row 8. A one-shot with `starting` but no `launched` is not started again: the message becomes `uncertain` and row 8 applies. |
| 7 | host dead, the log has the end (`exit`, `fail` or the run's `turn`) | replay, then settle through `attachDoneHandler` with the real result |
| 8 | host dead, no end in the log | replay what there is, end leftovers, then orphan: the card goes to Ready |
| 9 | `tmux_session` set, no `host_id` | hand to `legacy-tmux/` |
| 10 | anything else | orphan |

A second pass takes every `hosts/*.json` that no running row claimed: a Claude host whose task exists is replayed (turns after the last settled run open continuation runs and settle them in order, and if the host is alive the hold for its background work is restored); an unknown host keeps being retried; an OpenCode server is already adopted by `opencode-server.ts`; a host of another kind whose run already settled, or whose task is gone, is stopped if alive and its files deleted; log or launch files with no `.json`, no process and no open run are deleted.

A message is `delivered` when the log shows the agent got it: `launched` for a one-shot, `sent` with its id for ACP, and for Claude the message was read (below). Runs are registered as active before replay starts, so limit and death flags are not lost. A usage limit found during boot is settled first; the account switch runs after `markBootReady()`.

Boot details that are easy to break. (1) A Stop pressed while boot still follows a host that cannot be attached yet is recorded in `pendingCancelRunIds` and applied by every iteration of the background follow loops (`attachOrKeepTrying`, `restartAtBoot`, `followHostlessRun`), after the run registers and in `relaunchRun`: the hosts of the task are ended by force (a host still starting gets its `.cancel` marker), the run is cancelled and nothing is started again. The latency is the loop's pause, at most about 2 s. (2) A run a boot loop gives up (`orphanSdkRun`, the `orchestrator.orphanRuns` op) is orphaned only if it is still `running`, and its task goes back to Ready only if the run is still the task's current run; the messages moved to the tray are that run's own. A run a boot loop is still following counts as busy (`bootFollowedRuns`) for new messages. (3) The replay of a one-shot or ACP run whose host is dead is waited for, with the settle chain it starts, before `markBootReady()` (`settleDeadHostReplays`), and a usage limit it finds waits for `releaseBootLimitSettlements` like a Claude run's. (4) An fx pause found by a replay is recorded as a live one is: `noteFxRunSettled` always runs, and `recordFxPause` records one pause per run once. (5) In the second pass a failed read of a run or a task never counts as "gone" (the host is left alone, `reconcileOneshotHostFile`, `scheduleSettledHostCleanup`), a host of a deleted task that cannot be verified is ended by force like a Claude host, and a stale host of a task never replaces the live session of a running run (`attachIdleSdkHost`).

### Replaying an ACP log (`acp-host-transport.ts`)

The driver is built from the frozen `driver` options, with sending and timers off, then the log is walked in order. A `sent` record with a `msg` after the first prompt is a steer and `session/cancel` is a Stop: the transport calls the driver's own `steer` or `cancel`. A `sent` record with an `outcome` is handed to the driver as the answer to that request and never waits; any other `sent` record waits until the driver has produced that request. At the end of the log sending and timers turn on, and a request the driver has produced that is not in the log is really sent. An inbound request with no outcome becomes a card again. If replay makes no progress for 10 seconds the run goes log-only: each line goes through the event mapper, open requests become cards answered by request id, and the turn ends when every `session/prompt` has a reply. Event ids are `<kind>:<run>:<record seq>:<index>`, so replaying any prefix and then the rest gives the same rows as a live run, and `INSERT OR IGNORE` drops repeats.

## How a Claude run ends

Claude's host serves the whole conversation; each user message is a run. The SDK's `result` ends a turn (a `turn` record); the session file provides the content and opens continuation runs.

1. A `turn` record arrives. Live: the core drains the transcript for at most 2 seconds. In replay: only lines stamped up to the record's `at` are read, so a later turn's lines stay with that turn.
2. It is matched to a run by `uuids` (the `queued_inputs` ids sent as SDK message ids). With no ids (an older `claude`), the oldest run still open at that point in the log is taken, if its `cmd` record has been seen by then (a replay tracks the `cmd` records) and this host has never sent ids; otherwise the turn belongs to a continuation only (rule 6).
3. If the run was stopped, it settles as cancelled and unread messages go to the tray.
4. If a message folded into that run has not been read, the run stays open. Read in this turn means its id is in that `turn` record's `uuids`, or (a `claude` that sends no ids) a `queued_command` attachment carries it as `source_uuid`. A `user` line with its id is not a read for the current run: it starts a turn of its own, and that turn's record covers it. A replay reads the transcript only up to the record's own position.
5. Otherwise it settles: `ok` to review; a limit error goes to the stack path; an API or sign-in error to blocked. The hold for background work applies after this.
6. A `turn` for a run that already settled is ignored. A `turn` with a `task-notification` origin, or with none of our ids from a `claude` that has sent them before (a scheduled wake-up), settles the continuation run the transcript opened.
7. The stream ending with no `turn` for an open run is a failure, whatever the exit code, except when Claude never read the run's message: it is then sent again through a new host with the same id.

One id per user message: the `queued_inputs` row id is also the SDK `uuid`, so Claude gets a message at most once (a repeated `uuid` is ignored) and it is never lost.

## Lifecycle of a host-backed run

| Mechanism | Turn running | Question open | Turn over, background work | Idle Claude host | Host starting | Host unknown |
|---|---|---|---|---|---|---|
| Stop | interrupted, background tasks stopped; run cancelled, card Ready | card cancelled, then as left | background tasks stopped; card to Review | nothing to do | launch cancelled, host stopped; Ready | forced end (below); run cancelled |
| Stop one tab | that item ends, the run continues | same | item ends; the card moves when none are left | | | refused: "reconnecting" |
| Delete, archive | host stopped and confirmed before worktree removal; run cancelled | same | same; rows settled | host stopped | wait for start, then stop | forced end; never waits more than 5 s |
| Switch harness | host stopped; run cancelled; queue kept | same | same | host stopped | same | forced end |
| Account switch | this turn settles, then a new host | not started while a card is open | after the hold ends | old host stopped, session copied | refused | refused |
| Quit, keep | connection closed | connection closed | connection closed | host exits after 30 s | quit waits for the start | nothing |
| Stop all and quit | cancelled; queue to tray | same, card gone | background work ended; Review | host stopped | stopped | forced end |
| Core crash, reopen | boot rows 4 to 8 | card returns | second pass | next message resumes | liveness table | row 5 |
| Host crash, core alive | leftovers ended; run failed; card Blocked; next message resumes | same, card gone | rows orphaned; hold released | next message resumes | run fails with the reason | becomes dead |
| Agent dies, host alive | `exit` record; run failed | same | rows settled | host exits | `fail` record | found on reconnect |

Forced end: wait 2 seconds for an answer to `stop`. If pid, start time and command line match, end the host and everything under the agent at once: its descendants by parent links, and, when the process leads its own process group, every member of that group (a background command whose parent exited is handed to pid 1 and is found by its group id, not by its parent). A command that started its own session or group is in neither and is not ended; that is the limit of this check. On Windows each pid of the snapshot is ended on its own, leaves first, with its start time checked again inside the kill command, and never with `taskkill /T` (a process started after the snapshot is not ended, and a reused pid is not either); the login-item supervisor is ended alone (`alone`), never with the core, hosts and agents under it. The snapshot of the process list that decides what is signalled is read with a synchronous `ps` (up to 10 s, `listSync` in `host/process-tree.ts`), an accepted exception to the rule that the core's main thread does no blocking work: an asynchronous snapshot would put event-loop turns between the check and the signals, so a pid could be reused in between, and a forced end is rare and bounded, and answers to the user's own Stop, delete or quit. Then delete `<id>.json` so a host that could not be checked ends itself within 30 seconds. A Stop on a one-shot or ACP host that cannot be verified (the "Host unknown" column) ends it the same way (`forceEndUnknownHost`, `oneshot-turn.ts`) and then settles the run as stopped; a host that cannot be ended leaves the run to its own end. Delete and archive of a task whose host is still starting (only a `.launch` file) place the marker, wait up to 10 s for the host to show its state or end, and only then go on to remove the worktree (`dropOneshotHost`); a Stop with no live handle places it too. A second "Stop all" pressed while a quit that keeps the tasks is already running is not ignored: the sequence keeps the strongest tasks choice and applies "stop" after the keep (`createQuitSequencer`, `applyQuitTasksStrongest`). Stop or delete while a host is still starting (no `.json` yet) leaves the `<id>.cancel` marker above instead, for the host named by the task's files or by an open run row, then delete `<id>.json` so a host that could not be checked ends itself within 30 seconds. The quit dialog offers "keep" and "Stop all tasks and quit" (`POST /app/force-quit {tasks: "keep" | "stop", completely?}`, `quit-tasks.ts`); "keep" closes the connections and nothing else, and a missing or unknown choice never stops anything. `agetor daemon stop --stop-tasks` does the same for the background core; the CLI says the tasks were requested to stop, and reports it as taken only when the core's answer carries `stopTasks: true` (an older core ignores the field). The desktop app never takes it: it quits through its own dialog, which asks about running tasks and whose answer decides, so it answers `tasksDecidedBy: "app"` and the CLI says so. The headless shutdown applies Stop all first and detaches the OpenCode driver after it (`endAgentsOnShutdown`, `headless.ts`), so an OpenCode server run it stops can settle. Stop all sends `stop` to every host of the data folder except an OpenCode server's: those are stopped by `opencode-server.ts` (`stopAllOpencodeServers`), the one module that stops an `opencode serve`. After the hosts are gone, the `sending` messages a fold left go to the tray with the waiting ones, and after a crash a Claude message whose run was orphaned goes to the tray too (a Claude message is never `uncertain`). Delete and archive end the task's hosts by the kind of its harness and always take down a waiting trust card (`endHostsOfTask`); when the harness row is gone they end every host of the task (its Claude host and its one-shot or ACP host, never an OpenCode server's). An update never asks and never stops tasks.

Stopping a Claude task (P19) stops each listed background task (ambient ones are not Agetor's to stop), ends the turn and closes the session: with claude 2.1.339 or newer `interrupt({cancelQueued: true})` then close; older or unknown, `interrupt()` then close, and an unread message closes without interrupting. Unread messages go to the tray and the next message resumes the conversation. `POST /tasks/:id/subagents/:subId/stop` ends one tab's item: for a Claude host it is the host's `stop-task`; for an OpenCode 2.x subagent it notes the child session as stopped by Agetor and interrupts it through the agetor-owned server (`stopOpencodeSubagent`, `orchestrator-opencode-server.ts`), and the turn goes on; Copilot and Antigravity subagents stop only with the task.

## Queued messages

Every user message has a `queued_inputs` row before anything is launched, the first prompt included (migration 101, `queued-inputs.ts`, `db-core/ops/queued-inputs.ts`). `state` is `queued`, `sending`, `delivered` or `uncertain`; starting a run and moving its message to `sending` is one op. After a crash `sending` becomes `uncertain` only where boot row 6 does not start the run again, and never for Claude. An uncertain message shows "May not have been delivered" with Send again and Dismiss. Archive and a failed start move queued messages to the Messages tray; delete removes them. A message typed while a question is open waits in the queue until it is answered.

## Folder trust

Claude Code asks once per repository before it works there. Through the SDK there is no dialog to accept, so Agetor asks, once per repository, and remembers the answer in `trusted_repositories` (migration 102). Nothing launches Claude without it: `ensureClaudeTrust` (`claude-trust.ts`) returns the grant `launchClaude` requires. The key is the real path of the repository's main checkout (a worktree resolves to its main checkout) or the folder itself outside git; the lookup runs in a disclaimed child. The table of cases (already trusted, new repository, "Trust", "Don't trust", several repositories, restart with the card open, two tasks waiting, Stop while waiting, lookup failure, pipeline step, other agents never asked, phone) is at the top of `claude-trust.ts` and pinned by `claude-trust.test.ts` and `claude-trust.it.test.ts`. The card is a `tmux_prompt` card with the labels "Trust" and "Don't trust" (the card kind keeps its old name, which is also the phone protocol's). Imported sessions ask once, because Claude ran there outside Agetor. There is no auto-trust setting any more.

## Driving Claude through the SDK

Options are built by `buildClaudeLaunch` (`claude-sdk-options.ts`): model and effort as options (`CLAUDE_CODE_EFFORT_LEVEL` is not set, so effort can change live), permission modes (`ask` is passed as `default`; bypass only when launched in bypass), `sessionId`/`resume`, `additionalDirectories` per repository, the pipeline MCP file as `--mcp-config` through `extraArgs` plus `allowedTools`, `settingSources: ["user","project","local"]`, `AGETOR_CLAUDE_ARGS` parsed into `extraArgs`, `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`. A live mode, model or effort change made while a host is starting or the connection is down is kept and sent as soon as the session is up (`applySdkSettings` answers `queued`, `pendingSettings`). The `launched` record carries `transcriptStart` for a parked launch. Pasted image paths (the image bullets of a message's `Referenced files/folders:` block, `imagePathsOf`) are passed with the launch and with every `prompt` command; the host reads each without following links (up to 3.75 MB of file, 5 MB as base64) and adds an image block, and the path stays in the text. There is no `claude` version check: one too old for the SDK shows its real error on the run.

**No clock ends work.** Claude's two command limits are set to their highest value in the SDK's `settings.env` (`BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS` = 2147483647, the longest a timer holds; not set for a `claude` older than 2.1.285 or with background tasks disabled). A foreground command with no timeout of its own is moved to the background after 2 minutes (or the user's own `BASH_DEFAULT_TIMEOUT_MS`, read from the agent's environment and the `env` block of the account's `settings.json`, `userCommandSettings`; the settings value above stays at the maximum) and keeps running. `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` set to a true value in either place drops both the raised limits and the move. Whether background work has ended comes from the SDK's task list, not from guessed minute counts. A `timeout` Claude sets on its own command, and Claude Code's own deadlines (a Monitor watch, a silent subagent or MCP call), still apply and are Claude Code's. "May be stuck" after 10 minutes of silence is only a label. The only clocks that end anything are the ones the user asked for: Stop, delete, quit and Stop all. `no-time-limits.test.ts` pins this. Two waits look like clocks and end nothing. A prompt the host has not answered after 15 s (`sendTimeoutMs`: a busy host, a big replay, a lost connection) only makes the caller stop waiting: the message stays `sending` for its run, the command stays with the client, which sends it again after every reconnect, and the host takes it once (it dedupes on the id); the host is ended only when it refuses the command or is verified dead, or by the user. And a one-shot agent that prints its terminal event and has not exited a second later (`LINGER_STOP_GRACE_MS`, a hung shutdown) is sent `stop` with `leaderOnly`: the host signals that process alone (SIGINT, then SIGTERM, then SIGKILL after `termWaitMs` each) and leaves whatever the agent started in the background running. The host leaves a moment after the agent (it watches the group for at most `STRAGGLER_SWEEP_WINDOW_MS`, 10 s, and never signals the group's number once it has seen it empty), and nothing of Agetor's ends that group afterwards: it keeps running until the user ends it by other means (the OS, or the program's own controls). Stop, delete, archive and quit end the host and the agent, not a group left behind by a lingering one-shot agent. This is recorded in the plan's list of changes the owner has not approved.

How an input is handled by state (starting, idle, running, question open, compacting, a repeated id, `/clear`, an unknown `/command`, host dead, can't tell):

- A prompt during a running turn folds into it (one `result` for both); with a question open it waits in the queue; an id sent again is ignored by Claude and the run is matched from the transcript.
- `/clear` moves the conversation to a new session id and file; the run's id is updated and the reader follows (`switchFile`).
- An unknown `/command` goes to Claude as plain text and costs a turn. Agetor no longer stops the run with an "unknown command" error.
- A question answered with a note delivers it to Claude (`annotations[question].notes`); a plan approval can switch mode; a refused tool use sends Claude Code's own rejection sentence (`CLAUDE_REJECT_MESSAGE` in `claude-sdk-options.ts`), a documented exception to "Agetor adds no text of its own", because the SDK requires a text.

## Legacy tmux sessions

Old terminal sessions after the update (`legacy-tmux/`).

A run an earlier build started in `tmux` (or `psmux` on Windows) can still be `running` after an update: its row has `tmux_session` set and no `host_id`. `src/bun/legacy-tmux/` follows it from its files and ends it; it reads logs, transcripts and the process table, and it never starts tmux. The module is removed a few releases after this one.

| Found | Action |
|---|---|
| One-shot run, process alive | follow its log; settle when it ends |
| One-shot run, process gone, log has the end | settle with the real result |
| One-shot run, process gone, no end | load the output, then orphan |
| Claude turn running | follow the transcript; settle at its end; then end `claude` |
| Claude waiting on a question | the open question is in the transcript: end it; the next message resumes the conversation |
| Claude waiting on a permission | only on the screen; never ended by a clock. The task shows "Started before the update. If it looks stuck, press Stop; a message you send waits until it ends." (the wording is in `legacy-tmux/claude.ts` and `run-notes.ts`: a message sent meanwhile is queued behind the old session and goes when it ends or the user presses Stop) |
| Claude turn over, background work still running | follow until the process table and the subagent files show nothing running, then end it |
| Claude idle, no background work | end it, if its session id is in this database |
| Claude with no run to follow, still working (a tool shell, a running subagent, a transcript not at rest) | the boot sweep keeps it and holds it for its tasks: they wait for it, it is followed as above and ended when nothing runs and its transcript is at rest; a session whose transcript cannot be found is ended only by Stop, delete or when it exits by itself |
| Claude run whose transcript is not where this core looks, process alive | the run is orphaned, the process is not signalled and stays held (a new message waits) |
| Stop, delete, archive, harness switch, Stop all and quit | end the verified process (kept sessions included); run cancelled as usual |
| A new message for such a task | queued until the old turn ends, then sent through the host |
| OpenCode server | used over HTTP until idle, then ended; the next one starts on a host |
| A process that fails a check | left alone; noted in `core.log` without its command line; the task keeps waiting for it until the process table no longer shows it |
| The tmux server | ended only when it owns our socket and only its control session is left |

Under `NODE_ENV=test` the socket name is `agetor-test-<name derived from the data folder>` (not one shared name), so two test cores never match each other's sessions and none can match a real one. Matching needs an agent process below the server that owns this data folder's socket, plus its session id or the run's log path; Codex has neither in its arguments, so it is matched by its open log file. On Windows the match is by Claude's `--session-id` or the old capture helper's command line, and a psmux server must be above the process. `src/bun/no-tmux.test.ts` allows the word only in `legacy-tmux/`, the kept card and database names (`tmux_prompt`, `tmux-prompts`, `runs.tmux_session`, `tmuxSession`) and lines that tell history.

## Usage meters

Usage comes only from each agent's own CLI or SDK (`usage-sources.test.ts` fails if a token reader returns). Claude Code: `agent-host usage`, then the `cachedUsageUtilization` block in Claude Code's own `.claude.json` (with its timestamp), then "unavailable". Codex: `account/rateLimits/read` on `codex app-server`, then the newest `rate_limits` in Codex's session files stamped with their own time, then "unavailable". Antigravity: `agy usage`, only on demand. **Cursor has no usage meter**: the code that read its login is gone and its saved rows were deleted by migration 100. A `rate_limit_event` during a Claude turn updates the meter.

## How to test it

- `bun test src/bun/host/` runs the host, socket, log, registry, launcher, process-tree, security and runtime-copy tests, the stub-driven mode tests, and the real-process kill tests (`kill*.it.test.ts`: a real second core process, a real host, SIGKILL, for every driver; `lifecycle*.it.test.ts`: the lifecycle matrix; `host/security.test.ts`: wrong key, replayed command id, a planted link in `hosts/`, a state file naming someone else's pid, a step token in an error line, a left-behind launch file). The files that start real hosts are in `EXCLUSIVE_FILES` in `scripts/test-ci.ts`, so no other worker runs beside them. `bun run test:win` includes `src/bun/host/`.
- The Claude stub (`src/bun/fixtures/claude/claude-stub.ts`) speaks the SDK's stream-json and is held to the facts the plan measured; point `AGETOR_CLAUDE_BIN` at it. Cursor, fx and one-shot stubs are in `src/bun/fixtures/`. The fake drivers (`AGETOR_<KIND>_DRIVER=fake`) answer in-process and never start a host.
- Tests lower the host's clocks through `AGETOR_HOST_*` variables (`host/host-config.ts`), honoured only under `NODE_ENV=test` or `AGETOR_E2E_HARNESS_SEAMS=1`. `AGETOR_HOST_TRANSPORT` (`unix` or `tcp`) forces a transport.
- e2e: `e2e/agent-host-restart.spec.ts`, `quit-choices.spec.ts`, `claude-trust.spec.ts`, `stop-subagent.spec.ts` and `claude-ask-notes.spec.ts`, with `e2e/host-e2e-util.ts`; the backend fixture can `stop("SIGKILL")` and start again on the same folder, port and token.
- Packaged builds: [`docs/qa/agent-host-qa.md`](../qa/agent-host-qa.md) (`scripts/qa/packaged-host.ts`).
- Never signal a process you did not start in a test: record the pid and start time, and end it through the same checks the product uses.

## Release notes (draft)

**Agents keep working when Agetor quits, crashes or updates.** Every agent now runs in its own small background process (an agent host), on macOS and Windows. Quit Agetor and your tasks keep going; open it again and they are right where they were, with questions and permission requests still waiting for you. A turn that finished while Agetor was closed is loaded, moved to the right column and announced once. Quit now offers two choices: keep tasks running, or stop all tasks and quit.

**tmux is gone.** Agetor no longer needs `tmux` and no longer installs or bundles it (or `psmux` on Windows). Claude Code now runs through the Claude Agent SDK instead of a terminal session: it uses your own `claude` and your own login, as before, and starts the same conversations. Tasks that an earlier version left running in a terminal session are followed and finished by this version and then ended; if one is waiting on a permission prompt it says "Started before the update". A message you send to such a task is queued behind the old session and goes when that session ends or when you press Stop.

Removed with it: the phone terminal, `agetor attach`, the "open in Terminal" (tmux) actions and banners and the tmux settings in Settings. The Settings option that auto-accepted Claude's folder dialog is gone too: Agetor now asks once per repository itself (a "Trust" card) and remembers the answer. In-app terminal tabs are unchanged and still end when you quit.

Changes you may notice:

- **Unknown `/commands`.** A message that starts with `/` but is not a command Claude Code knows is sent to Claude as ordinary text and costs a turn; Agetor no longer stops the task with an "unknown command" error.
- **Cursor has no usage meter.** Usage now comes only from each agent's own CLI or SDK: Claude Code, Codex and (on demand) Antigravity keep a meter; the Cursor meter and its Refresh button are gone.
- **Messages typed while a question is open** wait in the queue until you answer it. Messages queued when you archive a task, or when a start fails, go to the Messages tray instead of being dropped. A message that may not have been delivered after a crash says so, with Send again and Dismiss. Stop on a Claude task ends the session and moves unread messages to the tray; your next message resumes the conversation.
- **No time limits.** Background commands are no longer stopped after 30 minutes; a foreground command moves to the background after 2 minutes and keeps running, and Stop ends it.
- **Windows.** If you are on v1.2.4, run the new installer instead of updating in the app: that version's updater waits with no limit while any `bun.exe` runs, and the background supervisor is one, so the update can hang. From this version on the updater (patched in `patches/electrobun@1.18.1.patch`) waits only for programs that run from the app's own folder, and an update stops the background supervisor and core first and starts them again afterwards.
- **Downgrading.** The database only gained columns and tables, so an older Agetor still opens it, but it cannot see agent hosts: it would mark running tasks as interrupted while their agents keep working. Let running turns finish before you downgrade.
