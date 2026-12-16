# Plan — Agent host, Claude through the Agent SDK, no tmux

| Field | Value |
| --- | --- |
| Date | 2026-12-08, second version after the owner's review |
| Source | `docs/specs/session-survival.md`, owner decisions (grill), seven code studies and twelve live checks made while planning (§2) |
| Flags | no pauses: the whole plan is built in one go (owner, plan review) |
| Gates | grilled and reviewed by owner; approved for execution by the owner's instruction "apply all changes" (pipeline step 4). 15 later changes unratified (Preflight, "Changes made while executing") |
| Status | reviewed again at `727a627c`, and the fixes of that review are applied, awaiting the next review; verified unpackaged on macOS earlier (tsc, lint, full test suite, e2e on Chromium and WebKit, live Claude, Codex and fx), and the suite is to be run again on the merged head; the Windows gates T02 and T86 are still not run (they need a public draft pull request, owner item 1 below), and packaged macOS and the OpenCode, Cursor, Gemini and Copilot binaries are not verified; website text prepared locally in the sibling repo, no pull request |
| Branch | `feature/agetor-claude-code-sdk-no-tmux` in both repositories |
| Base SHA | `986adb85` = `1714df1b` (v1.2.4) + `origin/windows-support` (#330, `12d34e09`) + `feature/agetor-claude-code-answers` (#329, `08b81171`), merged by T00; `bun install` and `bun run typecheck` pass. Now: `origin/main` at `946b2e59` (#330, #329 and #331 voice dictation, as squash commits) is merged into the branch (`a78397d7`), through a synthetic merge base (changes made while executing, item 6) |

Line numbers refer to `main` at `1714df1b` merged with `windows-support` (`429fe7e9`, now #330 at `9cd67113` with ten small commits more) and #329 (`08b81171`). Paths without a folder are in `src/bun/`.

## Preflight (written by the executing agent before any code)

| Check | What was walked | Found |
| --- | --- | --- |
| Tasks own files | §4 lists owned files per task; wave 1a (T10, T11, T23) and later waves cross-checked | Disjoint inside each wave. `orchestrator.ts`, `agents.ts`, `server.ts` have one owner per wave, as §4 says |
| Open questions | §8 | None open |
| Wiring | each C1–C12 row of §1 against §4 "Wired by" | Every criterion has a task; T60 is the switch-over that wires T40–T54 |
| Contract in repo | `docs/specs/session-survival.md` | Present, untracked; committed unamended in T01 |
| Acceptance checkable | §4 acceptance, §5 ledger | Concrete; K-cases are the ledger rows |
| Risk tags | §4 | All tasks tagged |
| Case ledger | §5 | Present, all *not done* |
| Owner checkpoints | §2.4, §8 | None: no pauses |
| Branch / base | `feature/agetor-claude-code-sdk-no-tmux`, base `986adb85` | Dirty tree at start: only the three untracked plan files |

### Changes made while executing (the owner has not approved these)

1. **T02 CI rows not run.** Running them needs a public draft pull request and GitHub's Windows machines. Pushing a branch publicly was not asked for in this run, so nothing is pushed. The Windows fallbacks of T02 are taken as the default: loopback TCP with the key (P4), the runtime copy (P5), no pid signalling when a check can't be read (row e). The spike script `scripts/spikes/host-gate.ts` was committed with T13 (`849574d8`) and deleted with T73 (`0855cb7d`); its temporary `host-gate` CI job was never added to `ci.yml`, so it never ran. What runs on Windows is the `windows-test` job of `.github/workflows/ci.yml` (`bun run test:win`, which includes `src/bun/host/`) on `windows-latest`, and only once a branch is pushed. T86 (packaged, Windows and macOS) needs the same pull request and is not run either.
2. **Packaged and live checks (T32, T33, T85, T86)** run only where this machine and its logins allow; each gap is listed in the report. Nothing signs, notarises, publishes or touches `~/.agetor`.
3. **Pull request, website pull request and release notes** are prepared as files and commits, not opened or pushed.
4. **Windows builds pin Bun 1.4.5 (T13), not the Preflight spike result.** T02 was not run, so no Windows machine proved an older or newer Bun; the choice is `WINDOWS_BUN_VERSION` in `scripts/build-channel.ts`, with 1.3.14 as the floor, and T02 on a Windows runner is what would confirm it.
5. **A lingering one-shot agent's background commands are never ended by Agetor (owner to decide).** After a `leaderOnly` stop (Codex, Gemini, Copilot, OpenCode 1.x) or a normal exit, the host watches the agent's process group for at most 10 s and then leaves; nothing records the group, so Stop, delete, archive and quit cannot end a dev server the agent started in the background. Under v1.2.4 closing the tmux session hung such processes up. No keep-alive mechanism was added: `docs/architecture/agent-host.md`, the comment in `host/main.ts` and the test titles now say the group keeps running until the user ends it by other means. The alternative (keep the host while the group has members, so Stop ends the group) is a design change for the owner to approve or reject (review question Q5, finding S7).
6. **Merge of `main` made through a synthetic merge base (T00).** `main` holds #330 and #329 as squash commits, not as the branch's own commits, so a plain merge would have replayed them as conflicts. The base `986adb85` was merged with the final head of `windows-support` into `08c8370c` ("base: 986adb85 plus windows-support final head"); a commit on `main`'s side records that it already contains that base (`0e3a7dc1`, parents `946b2e59` and `08c8370c`, "synthetic"); the branch then took the base record (`3c131c47`) and `origin/main` (`a78397d7`, which also brought #331 voice dictation). The history is correct for git but those two merge parents are not real history: flagged because the merge commit `a78397d7` has a synthetic parent (`0e3a7dc1`). 
7. **Plan §3.4 rule 4 corrected (review finding M1).** The rule said a message counts as read when its id is in a `turn` record, or in the transcript as a `user` line `uuid` or a `source_uuid`. A follow-up that Claude starts as its own turn has a `user` line with its id, so its run settled early and the second turn was dropped. Rule 4 now says read in this turn means the id is in that `turn` record's `uuids`, or a `queued_command` `source_uuid` for a `claude` that sends no ids; a `user` line with the id is never a read for the current run. Rules 2 and 7 were adjusted to match.
8. **Ambient SDK tasks and the 30 s idle exit (Q4): settled by the owner (2026-12-15).** There is no idle clock any more: a Claude host stays after its turn, so an ambient watcher the user asked for keeps running, and `holdsWork` still does not hold the card for it. Idle sessions follow the keep-awake setting: "While Agetor is open" (the default) keeps up to 8 and ends the one idle the longest past that; "While tasks are running" and "Off" end a session once idle. A task in Done keeps none, a quit that keeps the tasks ends the idle ones, and Stop, delete, archive and Stop all end a session as before. The core sends `stop` with `ifIdle`, and the host decides from its own state, which counts an ambient task as keeping the session (`idleForRelease`). Contract: docs/architecture/agent-host.md, "Idle Claude sessions".
9. **`CLAUDE_CODE_ENTRYPOINT` is in `unsetEnv` (owner to decide, review question Q6).** `claude-sdk-options.ts` puts it in `unsetEnv`, which is applied to the environment the SDK builds, so it also removes the `sdk-ts` value the SDK sets itself when the key is absent; its comments say only an inherited value is dropped. Decide: keep it (`claude` runs with no entry point, nothing of Agetor's named) or let `sdk-ts` through (what a plain SDK user sends); F12's SDK-versus-terminal rules may key off the value.
10. **`launchHost`'s per-task lock is in this process only (owner to decide, review question Q7).** During a handover two cores overlap, and whether both can start a host for one task depends on the checks on disk (a task whose host is alive or unverified is refused), not on the lock. `HostClient` also resets its reconnect backoff when a host reports `ended`, so two clients that evict each other would reconnect in a loop. Neither is changed.
11. **CI time (review question Q10).** `claude-sdk-driver.test.ts` and `orchestrator-acp-host.test.ts` took about 218 s and 238 s alone, close to the 240 s per-unit watchdog (`--unit-timeout-ms` in `ci.yml`). Both are now split: the driver suite into `claude-sdk-driver{,-hosts,-holds,-boot}.test.ts` (about 45 to 51 s each) and the ACP host suite into `orchestrator-acp-host{,-fx,-antigravity}.test.ts` (about 17 to 26 s each), with weights in `scripts/test-ci.ts`. No full shard has been timed on a CI runner.

12. **Merge the pull request with squash (review N24).** A merge commit would put the synthetic commits `0e3a7dc1` and `08c8370c` (item 6) into `main`'s history.
13. **Correction to the T70b1 ledger of `24e30289` (review N3).** That commit message names a test "permissionMode still updates when the event's uuid is already in seenLineUuids", which does not exist. The rule (the permission mode is updated before the duplicate guard) is protected by `claude-tailer-dispatch.test.ts`, "dispatchLine: replayed mode-bearing line rehydrates state without emitting, so the next genuinely-new same-mode line stays suppressed". The message is not rewritten.
14. **A run waits, with no limit, for an agent that cannot be verified gone (review S53, owner to decide).** A host can die and leave its agent running. A Stop, the clean-up of the host's files and an archive's worktree removal then wait until that process is gone, however long that takes; the run says the agent may still be working, and pressing Stop again does not give up on it. This holds for a Claude, one-shot and ACP run alike. Delete and archive never wait on that process. **One rule disagrees and the owner has to choose (review Question 2):** the next launch for the task still follows §3.5 rule 4, which starts a resume 90 seconds after it finds an agent it cannot verify beside a dead host (`host/launcher.ts`).
15. **The agent can read what its own host is given (review S31, owner to decide).** An agent runs with the user's shell privileges, so it can reach its host's launch data, the pipeline step token included. This round documents the limit (`docs/architecture/security.md`) and does not change the design.
16. **Behavior changed by the second review's fixes.** A "Stop all" that could not be recorded is applied at the next boot only to runs started, and messages queued, before it was chosen. A harness whose CLI resolves and cannot be started reads as unavailable ("can't be started") instead of ready, judged per harness and probe env (another harness on the same binary is not affected). A boot loop that cannot read its run or task asks again instead of ending, so a database restart never leaves a run `running` with no follower. `POST /tasks/:id/start` answers 409 `legacy-session` for a task an earlier build's session still works on, and a pipeline Retry then keeps the step's earlier state. Under the test guard a stand-in agent CLI runs only from the test process's own temp folder or the sources, no longer from anywhere under `/tmp`.

## 1. Objective & success criteria

Every agent keeps working when Agetor quits, crashes, updates or hands over, on macOS and Windows, with no tmux or psmux anywhere. Claude Code runs through the Agent SDK for everyone from this release. It is one branch and one pull request, built without pauses and shipped together.

| # | Criterion | Production path that delivers it | Proven by |
| --- | --- | --- | --- |
| C1 | A running turn survives quit, crash, update and handover | `spawnAgent` → `host/launcher.ts` → detached host; boot → `host/registry.ts` → driver replay | K1, K6–K9, K11 |
| C2 | A turn that finished while Agetor was closed gets its output, result, column and one notification | `reconcileOrphans` → replay → `attachDoneHandler` | K2 per harness |
| C3 | Open questions and permission requests come back and continue the same turn | host `ask` record → replay → `interactions.ts` card → `answer` command | K3 |
| C4 | Queued messages survive a crash | `sendInput` → `queued_inputs` → drain | T80 queue test with a real SIGKILL |
| C5 | Nothing is duplicated | deterministic event ids; one message id end to end | K1, K5 |
| C6 | No code reads a terminal screen or starts tmux | deletion (wave 5) | `no-tmux.test.ts` guard, install with no tmux on PATH |
| C7 | Usage meters come only from each agent's own CLI or SDK | `usage/claude-usage.ts` → host `usage` command; `usage/codex-usage.ts` → `codex app-server` | `usage-sources.test.ts` |
| C8 | Stop ends everything; a tab can be stopped alone; quitting offers two choices | `cancelRun`, new subagent stop route, `quit-dialog.ts` → `/app/force-quit` | K12, K13, e2e |
| C9 | Claude asks once per new repository | `claude-trust.ts` gate before any Claude launch | trust e2e and table in §7 |
| C10 | Tasks still in tmux when a user updates finish and are then ended | boot → `legacy-tmux/` follower | T54 tests, T81 |
| C11 | The standalone `agetor` program runs agents with no app and no tmux | `agetor __agent-host` | T13 test with the compiled binary |
| C12 | Nothing Agetor adds ends an agent, a command or a subagent because of time | `claude-sdk-options.ts` limits, `host/claude-sdk-mode.ts`, §7.8 | `no-time-limits.test.ts`; live command over 30 minutes |

## 2. Context & constraints

### 2.1 Live checks made while planning

macOS, claude 2.1.339, SDK 0.3.337, Bun 1.3.10 unless stated. Throwaway scripts, not in the repo.

| # | Fact | Evidence |
| --- | --- | --- |
| F1 | A compiled Bun binary can re-run itself as a detached host. The host survives SIGKILL of its parent and replacement of its own file on disk, and takes a new connection that continues the same child. | `bun build --compile`; parent became pid 1; input sent afterwards reached the child |
| F2 | A tmux session can be found and ended without tmux: the owner of the socket file is the server, its children are the panes, and ending the last pane ends the server. | private socket, `lsof`, `ps`, SIGTERM |
| F3 | A conversation started in Claude's terminal UI and ended by pid resumes in the SDK, with the same session id and file. | it recalled a code word |
| F4 | A message re-sent with the same `uuid` is ignored, in the same process and after a new process resumes the session. It produces **no `result`**; the session only reports `idle`. | duplicate test, twice |
| F5 | A default-priority message sent during a turn folds into it, with one `result` for both. The transcript records it as an `attachment` of type `queued_command` carrying our id in `source_uuid`. | mid-turn test |
| F6 | `ExitPlanMode` reaches `canUseTool` with the plan text. `updatedPermissions: setMode` changes the mode, and the tool result still starts with "User has approved your plan". | plan test |
| F7 | A question answered with `annotations[question].notes` delivers the note to Claude. | question test |
| F8 | `/clear` moves the conversation to a **new session id and a new file**, announced by `conversation_reset` and the next `init`. | `/clear` test |
| F9 | An unknown `/command` goes to Claude as plain text and costs a turn. `/config` returns local text. | slash tests |
| F10 | From the investigation: `interrupt()` does not end background commands. After a host SIGKILL, `claude` and its commands live for 20 to 60 seconds, then exit. Each background command has its own process group. | investigation spikes |
| F11 | From the investigation: the SDK bundles into one file of about 1.5 MB without its binaries. A host uses 28 to 37 MB, plus about 123 MB for `claude`. | investigation spikes |
| F12 | **A background command in an SDK session is stopped after 30 minutes.** Claude is told, and starts a follow-up turn. Claude can ask for up to 2 hours per command. The docs apply this to SDK sessions from claude 2.1.285, and not to local terminal sessions from 2.1.288. `BASH_DEFAULT_TIMEOUT_MS` above 30 minutes raises the background default but also the foreground one, so a stuck command would block the turn that long. `BASH_MAX_TIMEOUT_MS` above 2 hours raises the most Claude can ask for. | 42-minute command, stopped at 30; Claude Code docs: tools, environment variables |
| F14 | With both limits at `2147483647` in the SDK's `settings.env`, Claude Code reports a background limit of "24d 20h 31m". `backgroundTasks(tool_use_id)` moves a running foreground command to the background and the turn goes on. It needs the id from `task_started`; the one in `tool_progress` finds nothing. A `timeout` Claude sets on a background command still applies. The 40-minute run was still going when this was written. | two 40-minute sessions |
| F15 | Claude's scheduled wake-ups (`CronCreate`, `ScheduleWakeup`, `/loop`) work in an SDK session and end with it. The Stop hook's input lists them in `session_crons`. The turn they start has **no `origin` and none of our ids**. | same test, `sdk.d.ts` 7508, 10864 |
| F13 | After `interrupt()`, a message sent to Claude but not yet read **still runs**, even if the session is closed at once. `interrupt({cancelQueued: true})` cancels it and returns its id in `cancelled` (claude 2.1.339; the option isn't in the SDK's types). Closing with no interrupt also drops it. Both end the running command within 2 seconds, and both sessions resume without it. | four Stop tests, two resumes |

### 2.2 Facts from code, types and docs

| # | Fact | Source |
| --- | --- | --- |
| F20 | **On Windows, Electrobun's updater waits with no timeout while any `bun.exe` exists**, then deletes the app folder. A host must not be named `bun.exe`, must not run from the app folder and must not have its working directory there. | Electrobun 1.18.1 `Updater.ts:976-1010` |
| F21 | Because of F20, an in-app update on Windows already hangs today when background mode is on: the supervisor is a `bun.exe`. | `login-item-helper.ts:368-392`, `login-daemon.ts:373,415` |
| F22 | The Windows app contains no psmux: not v1.2.4, and not #330 as it stands, because `electrobun.config.ts:73` copies only `vendor/tmux/arm64`. If psmux is added there, it runs from the app folder, and Electrobun's `update.bat` then deletes what isn't locked, fails on the rest after 10 tries and never installs the new version. | config, `Updater.ts:976-1030` |
| F23 | The app ships Bun 1.3.13. CI uses 1.3.10 on macOS and 1.4.5 on Windows. | `build.json`, `ci.yml` |
| F24 | Windows reports file mode 0666, so a check for "mode & 0o077 is 0" always fails there. `opencode-server.ts` `readStateFile` has that check. | `no-follow.ts:58-68`, `opencode-server.ts:443` |
| F25 | `windows-support` conflicts with #329 in six test files and no product code. | `git merge-tree` |
| F26 | Electrobun deletes the old macOS app bundle while processes from it still run. The host must load everything at start. | `Updater.ts:896-904` |
| F27 | The launchd job has no `AbandonProcessGroup`, so the host needs its own session (`detached: true`). | login item plists |
| F28 | macOS socket paths allow 103 characters. The e2e data folder already uses 91. | `e2e/fixtures.ts`, `test-run-tmpdir.ts` |
| F29 | The compiled CLI core never uses the disclaim helper: it finds none. | `disclaim.ts:64-87` |
| F30 | SDK `env` replaces the whole environment. An omitted `systemPrompt` is not Claude Code's prompt. The `mcpServers` option needs claude 2.1.326 or newer. `spawnClaudeCodeProcess` lets the host start the process itself, and then stderr is the host's job. | `sdk.d.ts` 1841, 2143-2163, 2692 |
| F31 | When a process that uses the SDK exits normally, the SDK ends its `claude`. An exit code of 0 in the middle of a turn ends the stream without an error. | `sdk.mjs` |
| F32 | `result` can be `subtype: "success"` with `is_error: true`. Background follow-up turns carry `origin.kind: "task-notification"`. | `sdk.d.ts` 6524-6627 |
| F33 | `session_state_changed` needs `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`. Background commands don't hold `running`. | `sdk.d.ts` 6813 |
| F34 | ACP handshakes are `await` chains. A reply fed before the driver has "sent" the matching request is ignored, and replay hangs. | `cursor-acp.ts:689`, `antigravity-acp.ts:998`, `fx-acp.ts:1253` |
| F35 | fx in full-access mode and Cursor answer permission requests from the core. With no core, such a turn would stop at its first request. | `fx-acp.ts:1372-1386`, `cursor-acp.ts:605` |
| F36 | Event ids that repeat across turns or lack the run id: Codex, Gemini, OpenCode 1.x (some), Antigravity, and the tool rows of all three ACP drivers. Boot skips every id the **task** has ever seen, so a later turn's output can be dropped. | `orchestrator.ts:1757-1789`, `db-core/runs.ts:1041,1156` |
| F37 | `settle` flushes half a message under its final id, and `INSERT OR IGNORE` then keeps the cut-off row. | `cursor-acp.ts:413`, `antigravity-acp.ts:673`, `fx-acp.ts:2391` |
| F38 | The tmux server's own command line is the first `new-session` it ever ran. It can contain an old run id and environment values. | `ps` |
| F39 | Idle Claude sessions have no `running` row, and `_agetor-ctl` keeps the tmux server alive with no agents left. | `tmux-control.ts:28-43,447-457` |
| F40 | The background core installs its notification policy after boot (`headless.ts:562`); the app does it before (`index.ts:284`). | code |
| F41 | Agetor accepts Claude's folder trust dialog by itself today. | `claude-tmux.ts:7255-7740` |
| F42 | In-app terminal tabs don't use tmux. | `terminals.ts` |
| F43 | `tmux_prompt` cards carry choices and resolve a promise. The app, CLI, TUI and phone already answer them. The phone accepts only exact known labels. | `interactions.ts:917-1000`, `shared/tmux-choice-class.ts` |
| F44 | Nothing ships `node_modules`. The SDK's platform packages (412 MB on one platform) only cost install time. Leaving out all optional packages breaks Vite. | build scripts, npm |
| F45 | A phone terminal client has never shipped: the Companion is off in release builds and the native apps are in no repository here. | `build-flags.ts`, `docs/specs/remote-readiness-spec.md:313` |
| F46 | Next free migration: 100. | `migrations/index.ts` |

### 2.3 Repository rules that bear on this

- Spawns only through `coreSpawn`, with `env: childEnv(...)` (`core-spawn-allowlist.test.ts`). The host code is under `src/bun/`, so this covers it: no `child_process` import, not even for the SDK's spawn hook.
- Every route needs a `ROUTE_POLICY` entry. Production code uses `db-async.ts`; multi-statement writes are named ops. Saved rows are sent through `appendAndEmit`.
- Files an agent can write are read with the no-follow helpers. While disclaim is on, the core never reads inside a task's directory itself.
- Agetor adds no text of its own to a message, and nothing it puts in a prompt names the product. The documented exceptions are in `CLAUDE.md`.
- Only `opencode-server.ts` starts or stops an OpenCode server. Antigravity is reached only through the unmodified `agy`; tests never reach a real one.
- Long work on the main thread runs in ~20 ms slices (`core-responsiveness.md`).
- `docs/architecture/*` changes in the same change as the code. Old plans are not edited.

### 2.4 Rules for this run (owner, grill)

- The repository is public. Stage files by explicit path: **never `git add -A`**. The investigation brief and the grill files are never committed.
- Use `~/.agetor-dev` only. Never signal a process or tmux session the run didn't start: this pipeline runs inside the installed Agetor.
- Real CLIs: short, cheap turns on the default logins with Claude (Haiku), Codex, Cursor, fx and OpenCode. Never the real `agy`. Gemini, Copilot and Antigravity use fakes.
- The owner merges pull requests. Agents don't.
- **No pauses (owner, plan review).** Nothing waits for the owner between the first task and the finished pull request. When a check fails, the agent uses the fallback this plan names, or the safest one that keeps the success criteria, and lists it in the pull request under "Decided during the build". A failed check is fixed, never skipped.
- **Agents run every test, the packaged apps included (owner, plan review).** The owner sees the full results at the end, then merges.
- Packaged macOS tests use a canary build only: `~/.agetor-dev`, port 4318, label `sh.alamops.agetor.canary.daemon`. A process is killed only by a pid the test started. The release and the canary share one Login Items row, so System Settings is never touched.

## 3. Approach & key decisions

**One small process per agent owns the agent. Its log is the truth, and the core is a reader that can come and go.** Drivers stay in the core. After a restart the core replays the log through the same driver code, so there is one parser and one settle path, live or recovered.

| # | Decision | Why | Rejected | Basis |
| --- | --- | --- | --- | --- |
| P1 | All seven steps, one agetor pull request, SDK for everyone, tmux removed, no fallback setting | Owner (grill) | Opt-in stage, terminal fallback | owner |
| P2 | No stop during the build. Kill tests run inside it, on macOS and on GitHub's Windows machines. | Owner (plan review). Replaces the stop after a prototype. | The earlier hard stop | owner |
| P3 | The connection carries nothing the log doesn't have. Every (re)start replays from record 1. No `runs.host_seq` column. | ACP drivers must rebuild state from the start anyway, and fixed event ids make a full replay safe. One path to test. Differs from the spec. | Saving a sequence number per run | F34, F36 |
| P4 | Transport: Unix socket on macOS; on Windows a named pipe, else loopback TCP. Every `hello` carries a random key from the 0600 state file. | The key makes the Windows choices equally safe | Loopback TCP everywhere | T02 decides |
| P5 | On Windows the host runs from `<dataDir>/host-runtime/<build>/agetor-host.exe`, a copy of the runtime, with its working directory in the data folder | Otherwise every in-app update hangs or breaks the install | Running the bundled `bun.exe`; a hard link, which can't be deleted while in use | F20 |
| P6 | Windows updates stop the background supervisor and core first, and the new app starts them again | K9 fails on Windows without it. This hang exists today. | Leaving it as a known issue | F21 |
| P7 | The host answers the permission requests that a driver would answer by itself. The rule is one pure function that the driver selects at launch and only the host calls. | Otherwise a full-access fx turn stops as soon as Agetor closes | Answering from the core only | F35 |
| P8 | Claude permission, plan and MCP cards stay `tmux_prompt` cards with today's exact labels | App, CLI, TUI and phone work unchanged, and the spec keeps that route | A new card kind, which needs a phone protocol change | F43 |
| P9 | The SDK's `result` ends a Claude turn. Transcript lines provide content and open continuation runs, as today. | Replaces the 800 ms `end_turn` guess, which existed only because a screen had no better signal | Keeping the guess; building the transcript from the SDK stream (owner chose the session file) | F5, F32 |
| P10 | One id per user message: the `queued_inputs` row id is also the SDK `uuid` | After a host crash the core looks for that id in the transcript. Found: it was delivered. Not found: the same id is safe to send again, by itself if it was starting a turn, or from the tray if it had joined a turn that died. Claude gets it at most once, and it is never lost. | Reporting every uncertain message, still used for the other harnesses | F4, F5 |
| P11 | The pipeline MCP file is passed as `--mcp-config` through `extraArgs`, not the `mcpServers` option | Works with older Claude Code, as the owner wants no minimum version | `mcpServers` | F30 |
| P12 | The core never loads the SDK. Usage comes from a short `agent-host usage` process. | One bundle holds the SDK | Importing it into the app, the background core and the CLI | F11 |
| P13 | "Load turns that finished while closed" and "follow old tmux tasks after the update" are one module, `legacy-tmux/` | Same logs, same rules. It replaces spec step 1's separate fix. | Building it twice | F2, F36 |
| P14 | New one-shot drivers are added beside the old files. One later task switches over, and the old files go last. | Every wave barrier stays green | Editing in place | reasoning |
| P15 | The phone's `configure` level stays in the protocol but is no longer offered when pairing | Its only use was the phone terminal, and the signed device records keep verifying | Removing it, which touches signed records and pairing | F45 |
| P16 | Phone terminal messages are removed inside protocol version 1 | No client has shipped | A version bump | F45 |
| P17 | The SDK's platform packages are left out through `overrides` to an empty stub package, if Bun's frozen lockfile accepts it. If not, accept the install cost. | 412 MB per install and CI cache | `--omit=optional` breaks Vite | T13 checks |
| P18 | Host files are deleted once the host has exited **and** every run it served has settled, and with the task | They hold transcript content. A Claude host serves many runs, so one run settling must not remove them. | Deleting per run, as the spec says | host rule 5 |
| P19 | Stop on a Claude task stops each background task, ends the turn and closes the session. claude 2.1.339 or newer: `interrupt({cancelQueued: true})`, then close. Older or unknown: `interrupt()`, then close; with an unread message, close without interrupting. Unread messages go to the tray, and the next message resumes the conversation. | F13: otherwise Stop starts the next message. Works with any `claude`. | Interrupt only; interrupt, then close | F10, F13 |
| P20 | Every user message has a `queued_inputs` row before anything is launched, the first prompt included | A crash at any point leaves either a delivered message or one that is started again | Rows only for queued follow-ups | C4, K4, K5 |
| P21 | No time limits. Claude's two command limits are set to their highest value. The host moves a foreground command with no timeout of its own to the background after 2 minutes, as the terminal does, and the command keeps running. | Owner (plan review): Claude decides how long things run | Claude's SDK defaults; rewriting the tool call in a hook, which auto mode can refuse; presenting Agetor as another app | F12, F14 |
| P22 | `windows-support` and #329 are part of the base. If either isn't in `main` yet when the build starts, its branch is merged into this one. | Owner: they are released together, and nothing waits | Waiting for both merges | owner |
| P23 | The Windows app bundles a newer Bun, so in-app terminal tabs work there | Owner (comment on the review page). 1.4.5 already builds and tests the Windows app. | The same change on macOS, which doesn't need it | F23 |
| P24 | Electrobun's Windows update script waits only for programs inside this app's folder | Any other `bun.exe`, such as a developer's own, blocks the update today | Leaving it as a known issue | F20 |

### 3.1 Pinned host interfaces (`src/bun/host/protocol.ts`)

```ts
export const HOST_PROTOCOL = 1;
export type HostMode = "claude-sdk" | "acp" | "oneshot" | "server";

/** <id>.launch, 0600. The host deletes it as soon as it has read it. */
export interface HostLaunch {
  v: 1; id: string; key: string; mode: HostMode;
  taskId: string | null; runId: string | null;
  argv: string[]; cwd: string; env: Record<string, string>;
  disclaim: { on: boolean; bin: string | null };  // absolute, resolved by the core
  first?: { msg: string; text: string };           // first prompt and its queued_inputs id
  driver: unknown;                                 // frozen launch options, with a version; no secrets
  acp?: { autoReply: AcpAutoReply; redact: string[] };
  claude?: ClaudeLaunch;                           // SDK options; no environment
  idleMs: number | null;
}

/** <id>.json, 0600. Written with an atomic rename. */
export interface HostState {
  v: 1; id: string; key: string; mode: HostMode; endpoint: string;
  taskId: string | null; runId: string | null;
  host: ProcId; agent: ProcId | null; driver: unknown;
}
export interface ProcId { pid: number; start: string; cmd: string }

export type HostRecord = { seq: number; at: number } & (
  | { k: "starting" }                        // written just before the agent is spawned
  | { k: "launched"; agent: ProcId }
  | { k: "out" | "err"; line: string }
  | { k: "sent"; rpc?: number | string; method?: string; session?: string; outcome?: string; msg?: string }
  | { k: "cmd"; id: string; type: string; msg?: string }
  | { k: "ask"; req: string; kind: "permission" | "question" | "plan" | "elicitation"; payload: unknown }
  | { k: "answered"; req: string; outcome: string }
  | { k: "ask-gone"; req: string }
  | { k: "sdk"; ev: ClaudeControlEvent }     // limits, retries, background tasks, state, mode, auth
  | { k: "turn"; uuids: string[]; ok: boolean; error?: string; origin?: string }
  | { k: "session"; id: string }
  | { k: "exit"; code: number | null; signal: string | null }
  | { k: "fail"; message: string }           // the agent never started
);
```

Host rules, in order of importance:

1. A record is written to the log, then sent. The log never waits for a reader; a slow reader is fed from the file.
2. `hello {v, key, afterSeq}`: a wrong key closes the connection. The newest valid connection replaces the older one.
3. `cmd {id}` is logged, then acknowledged, then run. A repeated id is acknowledged and not run. The seen ids live as long as the host. The first prompt gets a `cmd` record too.
4. `sent` records hold the request id, method, session id and outcome (`selected:<optionId>`, `cancelled`, `form:<action>`), never bodies. `session/cancel` is recorded too. Every `redact` string is replaced before an inbound line is written.
5. The host exits when: the agent has exited and the exit record is written; `stop` has finished; it has been idle for `idleMs` with no open question, no listed background task, no scheduled wake-up (F15), no running turn and no unread message; it got a `stop` with `ifIdle` while idle; or its `<id>.json` is gone, checked every 30 seconds, in which case it ends the agent first. `idleMs` is null for every mode (settled, item 8: a Claude session has no idle clock; idle sessions follow the keep-awake setting). A `server` host can't see turns, so the core's existing idle sweep decides.
6. `acp`, with no core connected: 60 seconds after every `session/prompt` has a recorded reply (and there was at least one), it closes the agent. If no prompt was ever sent, it closes the agent after 60 seconds without recording a failure: §3.3 row 6 starts the run again.
7. The host resolves everything at start: no late imports, workers or files. It starts exactly one agent, once.
8. Its environment is the core's, minus `AGETOR_API_TOKEN`, `AGETOR_LAUNCHED_BY`, `AGETOR_LOGIN_ITEM_*`, `AGETOR_LOGIN_DAEMON_*`, `AGETOR_HEADLESS` and `AGETOR_DAEMON_IDLE_MS`. The agent's environment is exactly `launch.env`.

Socket path: `<dataDir>/hosts/<id>.sock` when it is at most 100 bytes, else `/tmp/agetor-<uid>/<hash>.sock`, in a folder that must be a real directory, owned by the user, mode 0700. `<id>` is 12 hex characters.

#### Replaying an ACP log

1. Register the run, build the driver from the frozen `driver` options and `first`, with sending off and timers off.
2. Walk the log in order. A `sent` record with a `msg` after the first prompt is a steer, and `session/cancel` is a Stop: the transport calls the driver's own `steer` (text from `queued_inputs`) or `cancel`. A `sent` record with an `outcome` is handed to the driver as the answer to that request, whoever gave it, and never waits. Any other `sent` record waits until the driver has produced that request. Then the next inbound line is fed.
3. At the end of the log, turn sending and timers on. A request the driver has produced that is not in the log is really sent, in order. A handshake cut off by a crash simply continues.
4. An inbound request with no `outcome` record goes to its handler and becomes a card again.
5. A release that changes a driver's request order keeps the old order for runs with an older `driver` version. If replay makes no progress for 10 seconds, the run goes **log-only**: each line goes through the event mapper, open requests become cards answered by request id, and the turn ends when every `session/prompt` has a reply. A working agent is never ended for this. If no prompt had been sent, the host is stopped and §3.3 row 6 applies.

### 3.2 Is a host alive? (`host/registry.ts`)

| Connects, key accepted | Process id, start time and command line match | Answer |
| --- | --- | --- |
| yes | — | **alive** |
| no | yes | **unknown**: keep the run, retry with backoff, show the task as reconnecting. Never orphan on a timeout. |
| no | process is gone, or start time or command differs | **dead** |
| no | the lookup itself failed | **unknown** |
| no `.json`, run started under 30 s ago | — | **unknown** (starting) |
| no `.json`, 30 s or more | a process has the host id in its command line | **unknown** |
| no `.json`, 30 s or more | none has it | **dead**; delete `.launch` if present |

### 3.3 What boot does with each `running` row (first match wins)

| # | Row | Action |
| --- | --- | --- |
| 1 | automatic `pendingSwap` | as today (`orchestrator.ts:1648`) |
| 2 | `awaiting_trust = 1` | show the trust card again; the run waits |
| 3 | OpenCode server turn | reattach over HTTP, as today |
| 4 | host alive | register the run, replay from record 1, go live |
| 5 | host unknown | register the run and keep retrying; becomes 4, 6, 7 or 8 |
| 6 | host dead, the run's message is still `sending`, and no `turn` or prompt reply is logged for the run: no `starting` record, or for ACP no `sent` record with its id, or for Claude not read (§3.4, rule 4) | end leftovers, start the same run again with the same message, once. The count is stored on the message before the launch; a second failure is row 8. With `starting` but no `launched`, a one-shot agent doesn't restart: the message becomes `uncertain` and row 8 applies. |
| 7 | host dead, log has the end (`exit`, `fail` or the run's `turn`) | replay, then settle through `attachDoneHandler` with the real result |
| 8 | host dead, no end in the log | replay what there is, end leftovers (§3.5), then orphan: card to Ready (owner, grill) |
| 9 | `tmux_session` set, no `host_id` | hand to `legacy-tmux/` |
| 10 | anything else | orphan, as today |

**Second pass: every `hosts/*.json` that no running row claimed.**

| Host | Action |
| --- | --- |
| Claude, task exists | replay. Turns after the last settled run open continuation runs and settle them in order. If the host is alive, stay connected and restore the hold for its background work. |
| host unknown | keep retrying, as row 5 |
| OpenCode server | already adopted by `opencode-server.ts` |
| log or launch file with no `.json`, no process and no open run | delete it |
| any kind except Claude, run already settled | stop it if alive, then delete its files |
| task no longer exists | stop it, then delete its files |

A message is `delivered` when the log shows the agent got it: `launched` for a one-shot, `sent` with its id for ACP. For Claude it must have been read (§3.4, rule 4); a `cmd` record alone isn't enough.

Runs are registered in `active` **before** replay starts, so limit and death flags aren't lost. A usage limit found during boot is settled first; the account switch runs after `markBootReady()` (owner, grill). The notification policy is installed before this step in both entry points.

### 3.4 When a Claude run ends

1. A `turn` record arrives. Live: drain the transcript, for at most 2 seconds. In replay: read only lines stamped up to the record's `at`, so a later turn's lines stay with that turn.
2. Match it to a run by `uuids`. With no ids (an older `claude`), match the oldest run still open **at that point in the log**, counting runs that have settled since, and only a run whose `cmd` record has been seen by then (a replay tracks the `cmd` records so far). A host that has ever sent ids sends no-id turns to a continuation only (rule 6).
3. If the run was stopped, settle it as cancelled now. Unread messages go to the tray.
4. If a message folded into that run has not been read **in this turn**, keep the run open. Read in turn T means its id is in that `turn` record's `uuids`, or (for a `claude` that sends no ids) a `queued_command` attachment carries it as `source_uuid`. A `user` line with its id is never a read for the current run: that line starts a turn of its own, and the next `turn` record covers it. (Corrected: an earlier text counted a user line as a read, which ended the run at the turn before the follow-up's own.)
5. Otherwise settle: `ok` to review; a limit error to the stack path; an API or sign-in error to blocked. The existing hold for background work applies after this, unchanged.
6. A `turn` for a run that has already settled is ignored. A `turn` with a `task-notification` origin, or with none of our ids from a `claude` that has sent them before (F15), settles the continuation run the transcript opened. With no such run and no new assistant line, it is ignored.
7. The stream ending with no `turn` for an open run is a failure, whatever the exit code (F31). The one exception: Claude never read the run's message (the transcript has neither a `user` line nor a `queued_command` for it). It is sent again through a new host, with the same id.

### 3.5 Ending leftovers after a host crash (`host/process-tree.ts`)

1. Read the agent's `ProcId` from the state file or the `launched` record.
2. Gone: nothing to do.
3. All three checks match: list its descendants while it is alive, with their start times. Send SIGTERM, wait 5 seconds, then SIGKILL whatever still matches its own pid and start time. On Windows: `taskkill /T /F` on the verified pid.
4. Any check fails or can't be read: wait until the pid is gone, for up to 90 seconds. Then allow the resume, because F10 says `claude` exits by itself.
5. A resume of that conversation waits for this to finish.

### 3.6 Claude launch options

| Today | SDK |
| --- | --- |
| `--model`, effort | `model`, `effort`. `CLAUDE_CODE_EFFORT_LEVEL` is no longer set, so `applyFlagSettings` can change effort live. |
| `auto`, `acceptEdits`, `plan` | same `permissionMode` |
| `ask` | `default`, always passed |
| `bypass` | `bypassPermissions` plus `allowDangerouslySkipPermissions`, only when launched in bypass. Switching into it later applies from the next session, as today. |
| `--session-id` / `--resume` | `sessionId` / `resume`, same rule (`resolveClaudeResume`) |
| `--add-dir` per repository | `additionalDirectories` |
| pipeline MCP file and allowed tools | `extraArgs: {"mcp-config": file}` and `allowedTools` |
| Fast mode | `settings: {fastMode: true}`, same condition |
| interactive defaults | `systemPrompt` and `tools` presets `claude_code`; `settingSources: ["user","project","local"]`; `toolConfig.askUserQuestion.previewFormat: "markdown"` |
| `AGETOR_CLAUDE_ARGS` | parsed into `extraArgs` |
| `CLAUDE_CONFIG_DIR` pin | same rules; the key is deleted from `env` when it must be unset |
| pasted image paths | the host reads the file without following links and adds an image block (up to 5 MB each). The path stays in the text, so a failed read changes nothing. |
| no limit on background commands | `settings.env`: `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` = `2147483647`, the longest a timer can hold (24.8 days). This layer wins over the user's settings files. Not set when `claude` is known to be older than 2.1.285, which has no such limit, or when `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS` is on. |
| a foreground command leaves the turn after 2 minutes | on `task_started` with `task_type: "local_bash"` and `is_backgrounded: false`, the host waits 2 minutes, or the user's own `BASH_DEFAULT_TIMEOUT_MS`, then calls `backgroundTasks(tool_use_id)`. Commands that start with `sleep` move too. Skipped only when Claude set a `timeout`. Never applied to subagents themselves. The id in `tool_progress` is not the real one (F14). |
| — | `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`. `perTaskStopAffordance` off. `CLAUDE_CODE_ENTRYPOINT` is never set by Agetor. |

There is no version check. A `claude` too old for the SDK shows its real error on the run (owner, grill).

### 3.7 Database

- **100_agent_host.sql:** `ALTER TABLE runs ADD COLUMN host_id TEXT`, `ADD COLUMN awaiting_trust INTEGER NOT NULL DEFAULT 0`; `DELETE FROM harness_usage` rows of Cursor harnesses.
- **101_queued_inputs.sql:** `id TEXT PRIMARY KEY, task_id` (cascade)`, harness_id, pos INTEGER, state, source, raw, expanded, hidden, attempts, echoed_run_id, delivered_run_id, created_at`. `state` is `queued`, `sending`, `delivered` or `uncertain`; `source` is `launch`, `turn`, `swap-hold`, `behind-queue` or `steer`. Starting a run and moving its message to `sending` is one op.
- **102_trusted_repositories.sql:** `path TEXT PRIMARY KEY, source TEXT, created_at`, filled with the `workdir` and every `repositories[].path` of each task that has a run on a Claude harness.

Columns are only added, so an older Agetor still opens the database. It would orphan host-backed runs while their agents keep working: the release notes say to let turns finish before downgrading.

## 4. Work breakdown — implementation tasks

One agent owns each file within a wave. `orchestrator.ts`, `agents.ts` and `server.ts` have exactly one owner per wave.

### Stage A: base and Windows check

| ID | Goal | Owned files | Depends on | Acceptance | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| T00 | Start from the right base | none | — | Fetch. Start from `origin/main`. If #330 or #329 isn't in it, merge that branch into this one, resolving the six known test files with both sides' cases kept. Nothing is pushed to those branches. When one later lands in `main` as a squash commit: first merge that branch's final head here, then merge `main`. In a conflict, keep this branch's version only where `main` has exactly what that head had. Base SHA recorded; `bun install` and `bun run check` pass. Also: what did #330 fix by then: psmux in the Windows build (F22), a runtime copy, stopping the supervisor before an update, the updater's wait, `bunVersion`? Record the answers for T13, T54, T62 and T73. | none | — |
| T01 | Commit the contract | `docs/specs/session-survival.md`, this plan | T00 | Two explicit-path commits. `git show --stat` lists only these files. | none | — |
| T02 | Prove the host on Windows before anything depends on it | `scripts/spikes/host-gate.ts`, a temporary `host-gate` job in `.github/workflows/ci.yml` | T01 | Draft pull request open, and the job run on `windows-latest` with Bun 1.3.14 and 1.4.5. Rows: (a) a detached host survives `TerminateProcess` of its parent with no console window; (b) named pipe, then loopback TCP: connect, kill the client, reconnect, continue; (c) the renamed runtime copy runs while an app-like folder is deleted; (d) the compiled `agetor.exe`, copied and renamed, runs `__agent-host`; (e) start time and command line are readable, and a tree with a detached grandchild can be ended; (f) the SDK drives a stub `claude` behind a `.cmd` shim. (g) a psmux session is found, followed and ended through processes alone; (h) `Bun.Terminal` opens `cmd.exe`, echoes input and resizes, on 1.3.14 and 1.4.5. **No row stops the build.** Fallbacks: (a) start the host through a one-time scheduled task, as Electrobun's updater does; (b) loopback TCP, else command files in the data folder that the host polls; (c) run the host from the compiled `agetor.exe`; (d) ship the runtime copy beside the CLI; (e) never signal by pid: ask the host to end its own agent, and wait when it can't answer; (f) start the script behind the shim directly; (g) follow the log and transcript files, leave the process alone and say so on the task; (h) the version that passes. | platform | T11, T13, T21 use the result |

### Stage B: host and first Claude task

| ID | Goal | Owned files | Depends on | Acceptance | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| T10 | Move shared Claude code out of `claude-tmux.ts`, with no behaviour change | `claude-tmux.ts`; new `agent-types.ts`, `claude-session-path.ts`, `claude-transcript.ts`, `claude-modes.ts`; import lines of every importer, including `orchestrator.ts`, `agents.ts` and the drivers | T02 | Moves only: the diff of moved bodies is empty, and the suite is unchanged. Removes the `claude-subagents` import cycle. | none | existing callers |
| T11 | Host process: log, protocol, `acp`, `oneshot` and `server` modes, process checks | new `host/{protocol,log,paths,main,pipe-mode,acp-auto-reply,process-tree}.ts` and tests | T02 | Every rule in §3.1 and row in §3.2 and §3.5 has a test. A torn last log line is dropped on read. 20 MB of output with no reader keeps host memory under 100 MB. A 32 MB line is accepted. | concurrency, trust, platform | T13, T21 |
| T12 | Usage meters from each CLI or SDK only | `usage/*`, `host/claude-usage.ts`, `AccountUsageRow.tsx` and test, `server-usage-refresh.test.ts`, `shared/types.ts` (usage kinds and sources); delete `usage/cursor-usage.ts` and test; new `usage-sources.test.ts` | T13 | Claude: `agent-host usage`, then the `.claude.json` cache, then "unavailable". Codex: `account/rateLimits/read`, then session files **with their own timestamp**, then "unavailable". No Cursor row or Refresh button. A missing SDK method reads as "unavailable", not an error. The guard fails if the old readers return; `harness-stacks.ts` may still check that a login exists. | trust, external | `usage/poller.ts` |
| T13 | Build, ship and find the host | `package.json`, `bun.lock`, new `patches/` (Electrobun's update script), `scripts/build-daemon-bundle.ts`, `scripts/build-cli.ts`, `scripts/verify-release.ts` and test, `electrobun.config.ts` (`bunVersion`, update address), `src/cli/index.ts` (`__agent-host`), new `host/{entry,runtime-copy}.ts` | T11 | SDK pinned to exactly 0.3.337. `agent-host.js` runs from an empty folder. Entry order: test seam, bundled `daemon/agent-host.js`, compiled CLI re-running itself, source file. The compiled CLI passes the F1 scenario as a test. Windows: the runtime copy is atomic and versioned; unused copies are removed at boot; a failed copy fails the run with a clear message. The **Windows** app bundles the newest Bun that passed T02: 1.4.5, else 1.3.14, never older (P23). macOS keeps Electrobun's own. If #330 already set a version, the newer one wins. Electrobun's update script is patched with `bun patch` (P24). `verify-release` checks the bundled version and that the packaged app has the patched script. A canary build can take its update address from `AGETOR_UPDATE_BASE_URL` at build time; a stable build refuses it. | infra, platform | T21 |
| T20 | Separate the transcript reader from tmux | `claude-tmux.ts`, new `claude-session-tailer.ts`, `claude-subagents.ts` | T10 | Turn slots, continuations, drain, stall and replay live in the reader behind a `SessionBackend` interface (`liveness`, `agentPid`, `interrupt`, `close`). tmux is its first implementation. New: `switchFile(sessionId)` for `/clear`. Existing continuation, routing and compaction tests pass unchanged. | state | `claude-tmux.ts` |
| T21 | Core side of the host | new `host/{client,launcher,registry}.ts` and tests | T11, T13 | `launchHost()` is the only host spawn. It writes `.launch`, calls `coreSpawn` detached with the working directory in the data folder, and waits up to 15 s for `launched` or `fail`. After that the host counts as unknown (§3.2), never as failed. A missing binary throws before the spawn, as today. Reconnect backoff 100 ms to 5 s. A lost connection never settles a run. A second launch for a task with a live or unverified host is refused. | concurrency, trust | T30 |
| T22 | `claude-sdk` host mode | new `host/{claude-sdk-mode,claude-process}.ts`, `host/main.ts` (dispatch), `claude-sdk-options.ts` and tests | T11, T13 | Options exactly as §3.6, including no time limits and the 2-minute move. Questions wait with no timeout. A Stop hook that only reads reports scheduled wake-ups (F15). `stop` follows P19, with a test for each of its three cases, and skips ambient tasks. stderr's last 40 lines go into `fail` or `exit`. `session` is recorded on every id change. | external, state | `host/main.ts` |
| T23 | Database | `migrations/{100,101,102}_*.sql`, `migrations/index.ts`, `migrate.test.ts`, `db-core/runs.ts`, new `db-core/ops/{queued-inputs,trust}.ts`, `db-async.ts`, `db.ts` | T02 | §3.7. The trusted list is filled for single and multi-repository tasks, and not for tasks that only ran other agents. Inserting a run and moving its message to `sending` is one op. | migration, data | T30, T61, T62 |
| T24 | Fakes held to the facts | new `fixtures/claude/claude-stub.ts`, `fixtures/cursor/acp-stub.ts`, `fixtures/fx/acp-stub.ts`, `fixtures/oneshot/*`, `cursor-acp.test.ts`, `fx-acp.test.ts` | T10 | The Claude stub speaks stream-json and obeys F3 to F9, F31 and F32, each with a test of the stub itself. The Cursor and fx stubs are extracted from their test files. | tests | test tasks |
| T30 | First real Claude task on the host | new `claude-sdk-driver.ts`, `agents.ts`, `orchestrator.ts`, `interactions.ts`, `server.ts` (answer routes), `index.ts`, `headless.ts` | T20–T24 | Reached with `AGETOR_CLAUDE_DRIVER=sdk`, for tests only; refuses when the data folder is `~/.agetor`; deleted in T60. Every Claude message, the first included, is saved in `queued_inputs` (P20). Start, follow-up, fold, question card, permission card, Stop, delete, archive, quit, reopen, restore, with both boot passes of §3.3. The answer routes resolve a host card when the run has a `host_id`. | state, concurrency | `spawnAgent` |
| T31 | Make cores killable in tests | `e2e/fixtures.ts`, new `host/kill.it.test.ts`, `e2e/agent-host-restart.spec.ts`, `test-run-tmpdir.ts`, `scripts/test-ci.ts` | T30 | `backend.stop("SIGKILL")` and `start()` on the same folder, port and token. Teardown stops hosts. A leaked host fails the run. | tests | Playwright, CI |
| T32 | Packaged test scripts | new `scripts/qa/packaged-host.ts`, `.github/workflows/packaged-host.yml`, `docs/qa/agent-host-qa.md` | T13 | One script per case, for macOS and Windows: start real tasks on stubs, do the step, reopen, compare, save logs, timings and a screenshot. Covers K6, K7 (macOS), K8, K9, K12 and an in-app terminal tab. K9 updates from one canary build to the next through a local web server. Builds are signed with this machine's identity and not notarised; a step that can't run says why. | tests, platform | T86 |
| T33 | Try the first task for real | none | T30, T31 | K1–K5, K10, K11 and K13 (Stop, delete, archive) unpackaged with Haiku; one subagent stopped; a background command and a moved foreground command over 30 minutes; a subagent's command over 10 minutes (if it isn't announced, the host takes its id from the subagent's transcript); whether a `claude -p` that Claude runs inherits the raised default; a scheduled wake-up. Also measured: oldest `claude` that works, `!command` lines, whether SDK sessions show in `claude --resume`, memory with ten hosts. Whatever fails goes straight into T42. An agent that isn't signed in falls back to its stub and is listed in the pull request; the same goes for T85. | external | — |

### Stage C: move every harness

| ID | Goal | Owned files | Depends on | Acceptance | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| T40 | ACP over the host, with Cursor first | new `acp-host-transport.ts`, `cursor-acp.ts`, `cursor-acp.test.ts`, new `cursor-events.ts` (mapper from `cursor-tmux.ts`) | T21, T24 | The ACP replay rules of §3.1, each with a test: a steer, a Stop and a crash at every point of the handshake, and log-only mode. Its cards are wired in T60. Event ids are `<kind>:<run>:<record seq>:<index>`; tool rows include the run id; every status row has an id. Replaying any prefix of a recorded turn, then the rest, gives the same rows as a live run. A mid-message disconnect leaves no cut-off row (F37). The in-place tool update goes through the emit queue. | state, concurrency | T60 |
| T41 | One-shot runner, Codex first | new `oneshot-host.ts`, `codex-exec.ts` and tests | T21, T24 | Same parser, stdin and environment rules as `codex-tmux.ts`. Non-JSON lines have ids. The thread id is saved whenever it appears, including during replay. Stop: SIGINT to the group, SIGTERM after 5 s, SIGKILL after 10 s. | state | T60 |
| T42 | Full Claude driver | `claude-sdk-driver.ts`, `host/claude-sdk-mode.ts`, `claude-sdk-options.ts`, `claude-subagents.ts`, `interactions.ts`, new `claude-cards.ts`, `no-time-limits.test.ts`, `shared/harness-limits.ts`, `shared/types.ts` (limit source), `harness-stacks.ts`, `harness-swap-history.ts` | T30, T33 | §3.4, §3.6, §7.4 and §7.8, plus whatever T33 found. It is alone in its wave, so it may also edit `orchestrator.ts`, `agents.ts`, `claude-session-tailer.ts` and `host/*`. The SDK's task list decides when background work has ended, not the 10, 30 and 60-minute clocks in `claude-subagents.ts`. Refusing a tool sends Claude Code's own rejection sentence and ends the turn, as today. "Tell Claude what to change" on a plan does the same: the conversation stays in plan mode and the user's next message is the feedback. The transcript file can appear late, after the user's own hooks finish, so nothing times out on it. Cards use today's exact labels: permission (Yes / always, when suggestions exist / No), plan (three rows), MCP form and link. Question notes arrive (F7). Limit source `claude-sdk` switches accounts. Live mode, model and effort changes. `/clear` follows the new file (F8). Sign-in errors show "Sign in" with the existing terminal action. `rate_limit_event` updates the meter. | state, external | T60 |
| T43 | Queue and trust modules | new `queued-inputs.ts`, `claude-trust.ts`, `shared/tmux-choice-class.ts` and tests | T23 | Queue: order kept, one owner per state change, after a crash, `sending` becomes `uncertain` only where §3.3 row 6 doesn't start the run again, and never for Claude (P10). Trust: §7.3, every row. "Trust" and "Don't trust" are added to the phone's exact label table, only for a trust card. | state, trust | T61, T62 |
| T50 | Antigravity over the host | `antigravity-acp.ts` and tests, `antigravity-no-usage-checks.test.ts`, a dated note in `docs/specs/antigravity-acp-compliance.md` | T40 | As T40. Steers are recorded, so a bare `end_turn` isn't taken as the end of the turn. The guard also scans `acp-host-transport.ts` and `host/`. The denylist still checks `agy`'s own arguments. The key never reaches a host log. (Limit found in review, S31: a key the agent cuts across records is hidden from the eighth character on; a shorter beginning can remain.) | state, trust | T60 |
| T51 | fx over the host | `fx-acp.ts` and tests | T40 | As T40. Ids come from the record number, not the shared counter. Exit hooks that kill fx are gone. The step token is redacted before logging and recomputed on replay. A settled run never triggers a second auto-resume. | state, trust | T60 |
| T52 | Gemini and Copilot | new `gemini-exec.ts`, `copilot-exec.ts` and tests, `copilot-fake.ts` | T41 | As T41, with Copilot's token and environment guards done in the launch environment. Gemini gets an empty stdin. The 4 KB Gemini prompt limit stays, because it can't be tried on the real CLI. | state | T60 |
| T53 | OpenCode | new `opencode-run.ts`, `opencode-server.ts`, `opencode-server-test-util.ts`, `opencode-subagents.ts`, `opencode-export.ts`, `opencode-driver.ts` | T41 | The 24-hour limit on following subagents (`DEFAULT_LINGER_MAX_MS`) is gone. 1.x as T41, with one relaunch on "Session not found". 2.x: server on a `server` host; a timeout is never proof of death; an old state file with `tmuxSession` is still accepted; on Windows the mode-bit check is skipped (F24). | state, external, trust | T60 |
| T54 | Old tmux and psmux tasks | new `legacy-tmux/{index,processes,logs,claude}.ts` and tests | T20, T41, T52, T53 | §7.5. Reads the old logs and transcripts, settles through `attachDoneHandler`, then ends the processes. macOS tmux and Windows psmux both work, because v1.2.4 already has a public Windows build. Never starts tmux. Never signals a tmux or psmux program unless it owns our socket and has no child except `_agetor-ctl`. Never logs its command line (F38). Tests use a private socket only. | state, platform, trust | T60 |
| T60 | **Switch over**: boot, launch and stop use the host for every kind | `orchestrator.ts`, `agents.ts`, `server.ts` (answer routes), `interactions.ts`, `index.ts`, `headless.ts`, `orchestrator-opencode-server.ts`, `claude-session-scan.ts`, `claude-tool-shells.ts`, `reconcile*.test.ts`, `session-reaper.test.ts` and every test that starts a run through a tmux stub, such as `claude-followup-restart.test.ts` and `orchestrator-copilot.test.ts` | T40–T54 | §3.3 in order, both passes, and §7.2. `spawnAgent` uses only the new drivers, and the answer routes no longer call a pane driver. Launch prompts and steers are saved in `queued_inputs` from here (P20). **The test switch from T30 is gone.** Idle rules move to the host; a pending card, subagent or background command holds it. A cross-kind agent switch ends a live Cursor turn. Replay and settle run before routes open. Notification policy is installed first in `headless.ts`. | state, concurrency | both entry points |
| T61 | Queues in the database | `orchestrator.ts`, `server.ts`, `route-policy.ts` and tests, `orchestrator-*-queue*.test.ts`, `pipeline-stop-queued-followups.test.ts` | T43, T60 | All seven maps and the swap holds go through `queued-inputs.ts`. Archive and a failed start move messages to the tray instead of dropping them. Delete removes them. An `uncertain` message shows "May not have been delivered" with Send again and Dismiss. | state, data | `sendInput`, drains |
| T62 | Trust, Stop, quit in the core | `orchestrator.ts`, `server.ts`, `route-policy.ts` and tests, `index.ts`, `headless.ts`, `quit-*.ts`, `updater.ts`, `login-item-helper.ts`, `src/cli/commands/daemon.ts`, `src/cli/usage.ts`, `src/cli/api-client.ts` | T61 | Every Claude launch passes `ensureClaudeTrust`. `POST /tasks/:id/subagents/:subId/stop` (`app+cli`). `/app/force-quit {tasks: "keep" \| "stop"}`. "Stop all" sends `stop` to this data folder's hosts, waits at most 2 s, and marks runs cancelled. `agetor daemon stop --stop-tasks`. An update never asks and never stops tasks. Windows: the supervisor and core stop before the update is applied, and start again after (P6). | state, trust, platform | routes, quit sequence |
| T63 | App UI | `RunPanel.tsx`, `App.tsx`, `lib/quit-dialog.ts`, `QuitConfirmDialog.tsx`, `lib/subagent-tabs.ts`, `lib/api.ts`, `TmuxPromptAnswerControls.tsx`, `settings/HarnessBehaviourSection.tsx` and tests, `shared/claude-auto-trust.ts` (delete) | T62 | Two quit choices and Cancel, with the spec's wording. Stop button on running tabs where the harness allows it, as a sibling of the tab button. A list of running background commands, each with Stop. Trust card lists every repository. "Uncertain" and "reconnecting" states, and the "Started before the update" note (§7.5). The auto-trust setting is gone. | state | — |

### Stage D: remove tmux

| ID | Goal | Owned files | Depends on | Acceptance | Risk | Wired by |
| --- | --- | --- | --- | --- | --- | --- |
| T70 | Delete the drivers and their tests | delete `claude-tmux.ts`, `claude-questions.ts` (keep the shared parser), `claude-prompt-screens.ts` (move `redactPaneSecrets`), `tmux-{control,resolution,attach}.ts`, `session-liveness.ts`, `*-tmux.ts`, `capture-command.ts`, `run-capture.ts`, `test-scripted-claude-tmux.ts` and their tests; the import lines of every remaining importer (`interactions.ts`, `agents.ts`, `orchestrator.ts`, `server.ts`, `index.ts`, `headless.ts`, `scripts/measure-restore.ts`); `login-path.ts`, `claude-local-setting.ts`; rewire the rest of the ~120 tests that stub tmux; `src/test-preload.ts`; new `no-tmux.test.ts` | T71, T72 | Before a test file is deleted, the commit message lists each rule it protected and the test that protects it now. `no-tmux.test.ts` allows only `legacy-tmux/`, the kept card names, `runs.tmux_session` and comments. | tests | — |
| T71 | Phone terminal | `remote/{gateway,remote-status,content-hash,decisions,types,harness-kind,session-dispatch}.ts` and tests, delete `remote/terminal.ts`; `packages/remote-protocol/**`; `shared/remote-types.ts`; `native/keyhelper/PairingWindow.swift` | T62 | Schemas regenerated, with no drift. Old `terminal-attach` audit rows still display. An old message gets `unknown-op`. Pairing no longer offers `configure`. | trust | — |
| T72 | Routes, CLI and app leftovers | `server.ts`, `route-policy.ts` and tests, `src/cli/{index,usage}.ts`, delete `src/cli/commands/attach.ts`; `components/tmux/*`, `PhoneAttachedBanner.tsx`, `lib/phone-terminal.ts`, `App.tsx`, `RunPanel.tsx`, `SettingsDialog.tsx`, `HarnessBehaviourSection.tsx`, `lib/api.ts`, `orchestrator.ts` (phone hooks), `agent-status.ts` (the tmux check), `shared/types.ts`, `e2e/*` that use them | T62, T63 | `/tmux-source`, `/tasks/:id/open-tmux` and `/tasks/:id/phone-terminal` are gone. A stored `tmux_source` preference is ignored. The card that only offered "Open in Terminal" is gone with its producer. | state | — |
| T73 | Build and CI | delete `scripts/fetch-tmux.ts`, `scripts/terminfo/`; `package.json`, `electrobun.config.ts`, `scripts/{build-windows,build-daemon-bundle,verify-vendor-signing,verify-release,test-ci,measure-core-responsiveness,measure-restore}.ts`, `.github/workflows/ci.yml` (no tmux install; remove the `host-gate` job and `scripts/spikes/`), `.env.example`, `.gitignore` | T70 | A build with no tmux on the machine passes. The Windows jobs run the host and terminal tests on the bundled Bun version. | infra | CI |
| T74 | Docs | `CLAUDE.md`, `README.md`, `SECURITY.md`, new `docs/architecture/agent-host.md`, the 24 architecture files that mention tmux, `docs/specs/remote-readiness-spec.md`, `docs/qa/*` | T72, T73 | Every statement checked against the final diff. The old reason for tmux in `harness-claude-code.md:7` is removed. The exact text of a refused permission is listed with the other message-text exceptions. Release notes tell Windows users on v1.2.4 to run the new installer, and cover the Cursor meter, unknown `/commands`, downgrading and the removed tmux features. | none | — |
| T75 | Website text (separate repository, separate pull request) | every place a search for tmux, the Agent SDK, `claude -p`, sessions surviving a quit, or the usage meter finds | T74 | Nothing says tmux, or that the SDK isn't used. The usage meter names the agents that still have one. Its lint, build and tests are green. The owner merges it on release day. | none | site |

## 5. Work breakdown — test tasks

| ID | Layer | Covers | Owned files | Acceptance |
| --- | --- | --- | --- | --- |
| T80 | integration | Kill tests for all nine drivers, with a real second core process, a real host and SIGKILL | `host/kill.it.test.ts`, `host/kill-<kind>.it.test.ts` | Every cell in the ledger below. Expected rows are compared with an uninterrupted run of the same stub. |
| T81 | integration | Lifecycle matrix §7.2, trust table §7.3, legacy table §7.5 | `host/lifecycle.it.test.ts`, `claude-trust.it.test.ts`, `legacy-tmux/*.test.ts` | One test per cell, or a note naming the test that covers it |
| T82 | unit | Ported transcript, turn, continuation, limit, stall and compaction behaviour | `claude-session-tailer*.test.ts`, `claude-sdk-driver*.test.ts` | Covers each rule listed in T70's commits |
| T83 | e2e | Restart with an open question; both quit choices; Stop; tab stop; trust card; uncertain message; unknown host | `e2e/agent-host-restart.spec.ts`, `e2e/quit-choices.spec.ts`, `e2e/claude-trust.spec.ts`, `e2e/stop-subagent.spec.ts`, `e2e/claude-ask-notes.spec.ts` | Chromium and WebKit, light and dark where layout changed |
| T84 | security | Wrong key, replayed command id, planted symlink in `hosts/`, a state file naming someone else's pid, a step token in an error line, a launch file left behind | `host/security.test.ts` | Each refusal names the positive signal it waited for |
| T85 | live | Short real turns: Claude, Codex, Cursor, fx, OpenCode | none | K1, K2, K5 and K13 each; results in the pull request without account details |
| T86 | packaged | K6–K9 and K12 on a canary app: macOS on this machine, Windows on GitHub's `windows-latest` | results only | Every case has a result and its evidence. On Windows, K9 runs with background mode on, with a Codex and a Claude task running, and with an unrelated `bun.exe` running. A failure is fixed and the case run again. The full table, failures and reruns included, goes into a private results page and a short version into the pull request, without account details. |

Every test must be shown red against a broken copy of the behaviour. Tests pin `HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and the data folder to temporary directories. A missing dependency fails in CI; it never skips silently. Host tests must finish inside the unit limit (180 s when this plan was written, 240 s now: `--unit-timeout-ms` in `ci.yml`; the two suites that needed most of it are now split, see changes made while executing, item 11), and the files are listed in `EXCLUSIVE_FILES`.

**Case ledger** (results of the build; *not done* means it needs a packaged build, Windows or credentials this run did not have)

| Case | Task | Result |
| --- | --- | --- |
| K1 mid-turn kill × Claude, Codex, Gemini, Copilot, OpenCode 1.x, OpenCode 2.x, Cursor, fx, Antigravity | T80 | automated for all nine (host/kill-*.it.test.ts, fakes and stubs); live and passing: Claude, Codex, fx |
| K2 finish while closed × the same nine, with one notification from the app and from the background core | T80 | automated for all nine, one run-status and one notification row; live and passing: Claude, Codex, fx; the native notification sink of the packaged app is not verified |
| K3 open question or permission × Claude, Cursor, fx, Antigravity, OpenCode 2.x | T80 | automated (`host/kill.it.test.ts` for Claude's question card, kill-acp*, kill-opencode-server-cards); the folder-trust card across a real core SIGKILL, with Trust and with Don't trust: e2e/claude-trust.spec.ts "the folder-trust card across a real core kill" (Chromium and WebKit); not run live |
| K4 kill before a session id × nine | T80 | automated for all nine; OpenCode 2.x launch prompt now has a queue row (the window between creating the server session and storing its id cannot be closed with the API, documented in harness-opencode.md). For Claude the window is now held, not raced (`kill.it.test.ts` K4 and `kill1-claude-cases-test-util.ts`): the stub reads its stdin and answers nothing until a gate file exists, and the test checks the host's log has `launched` and no `session`, the run row has no session id and one agent was started before the core is killed; K4b holds the host before it reads its `.launch` file (a preload), checks a `.launch` file and no `.json`, and asserts the run stays `running`, never `failed` |
| K5 kill between send and acknowledgement × nine | T80 | automated for all nine; live and passing: Claude, Codex, fx. For Claude the window is held by a file (`CLAUDE_STUB_READ_HOLD_FILE`) instead of a 2.5 s delay, and the test asserts the message is `sending` at the kill and still `sending` with one attempt under the new core before the agent reads it |
| K6–K9 packaged, macOS | T86 | not done: needs a packaged canary build and credentials; not run |
| K6, K8, K9, K12 and a terminal tab, packaged, Windows | T86 | not done: needs GitHub's windows-latest; not run (all POSIX-only tests skip on Windows) |
| K10 host killed × nine, core alive and core closed | T80 | automated for all nine (kill-claude-host-death.it, kill-oneshot.it, kill-acp*, kill-opencode-server-host-gone). Claude: the stub's agent outlives its host for 60 s (F10), so the test can fail if the core does not end it; it asserts exactly one outcome per variant (core alive: run `failed`, card Blocked; core closed: run `orphaned`, card Ready), that the agent's exit was by SIGTERM, and that the resumed agent (`--resume=<session>`) started only after the old one had exited. ACP kinds: the next message resumes the same session id (the run rows hold one id, one `session/new` in all, and every `session/load` or `session/resume` names that id). OpenCode 2.x: the next message starts a new server that holds the same session id. The one-shot kinds' K10 cases were not changed in the fix round |
| Core crash × cells C, D, F of §7.2 (a turn over with a background command; an idle host; a host that is frozen, so nobody answers) | T80 | automated for Claude only, as real SIGKILL tests in `host/kill.it.test.ts` (cell E is K4b); the same cells restarted inside one process (`restartCore()`) remain in the `claude-sdk-driver*.test.ts` files and are not the kill tests. Cell F for the other kinds, as real SIGKILL tests with the host frozen (SIGSTOP) while the core is killed: the four one-shot kinds in host/kill-oneshot-more.it.test.ts and Cursor, fx and Antigravity in host/kill-acp*.it.test.ts (kill2-acp-cases-test-util.ts); the run stays `running` through more than 15 s of retries, nothing starts or settles, and the turn finishes once the host answers. C and D are Claude cells (background work, an idle host); OpenCode 2.x's F is not run |
| K11 quit, keep, reopen × nine | T80, T83 | automated for all nine; e2e quit-choices on Chromium and WebKit; live and passing: Claude, Codex, fx (daemon stop, keep running) |
| K12 ten tasks, stop all and quit | T80, T86 | automated and e2e; packaged run not done |
| K13 Stop, delete, archive, switch harness mid-turn × nine | T81 | automated (orchestrator-k13-mid-turn, lifecycle*.it); live and passing: Claude, Codex, fx (switch and delete) |
| Usage limit while closed: one account switch after boot, not during it | T81 | limit signal rules automated (claude-sdk-driver-rules); a lone account: claude-sdk-driver-boot.test.ts (the run fails after release); a stack of two Claude accounts on real hosts: claude-sdk-driver-boot-stack.test.ts (nothing switches before `releaseBootLimitSettlements()`, then exactly one history row and the successor resumes the conversation on account 2) |
| Second Codex turn with repeated ids is not dropped at boot | T80 | dedicated case for the four one-shot kinds: host/kill-oneshot-more.it.test.ts "a follow-up turn killed mid-turn and finished while no core runs" (Codex's second turn logs `item_0` again; the replayed rows equal an uninterrupted follow-up, none dropped or doubled, run 1 untouched) |
| fx full-access turn passes a permission request with no core | T80 | automated (acp-auto-reply, fx-acp-host); not run live |
| Live Claude: terminal conversation resumed in the SDK; mid-turn fold; plan; notes; `/clear` | T33, T85 | partly: live K1, K2, K5, K13 pass and a background-task wake-up after a core restart passes; resume of a terminal conversation, plan, notes and `/clear` are automated only |
| Compiled CLI on a machine with no app and no tmux, macOS and Windows | T13, T73 | not done: build and verify-release reject tmux, but no compiled CLI was run on a clean machine |

**E2e applies:** quit, restart, cards and Stop are user-visible and cross process boundaries. Run recipe: `bun install`, then `bun --bun x playwright test --workers=2` (the e2e helpers import `bun:sqlite`, so the runner must run on Bun: plain `bunx playwright test` starts it on Node and finds no tests). Each worker starts its own headless core with a temporary data folder; seeds come from the fixtures. Host specs set `AGETOR_CLAUDE_BIN` to the stub instead of `AGETOR_CLAUDE_DRIVER=fake`. No credentials are needed. T85 uses the machine's existing CLI logins.

## 6. Execution waves

| Wave | Tasks | Barrier |
| --- | --- | --- |
| 0 | T00 → T01 → T02 | Windows results in, fallbacks chosen |
| 1a | T10, T11, T23 | `bun run check` |
| 1b | T13, T24 | check |
| 1c | T12 | check, review |
| 2 | T20, T21, T22 | check, review |
| 3a | T30, T40, T41, T43 | check, review |
| 3b | T31, T50, T51, T52, T53 | check, e2e, review |
| 3c | T32, T33, T54 | T33's results in |
| 3d | T42 | check, review |
| 4a | T60 | check, e2e, K1–K5 for all nine, review |
| 4b | T61 | check, review |
| 4c | T62 | check, review |
| 4d | T63 | check, e2e |
| 5a | T71, T72 (the code that uses tmux helpers) | check, e2e |
| 5b | T70 (the helpers themselves) | check, review |
| 5c | T73 | check, e2e, build with no tmux |
| 6 | T80–T84 to completion, then T85 and T86 | full gate after the last edit, macOS and Windows |
| 7 | T74, T75 | docs match the diff |
| 8 | final review and fixes; every test and packaged case that a fix touches runs again | results published, pull request marked ready |

- **Waves are the order agents work in, not stops.** Each starts as soon as the one before is green. Nothing waits for the owner until the pull request is ready.
- **One branch and one pull request** (owner). It is too large to read in one sitting, so commits are grouped by step, pure moves and deletions are separate commits, and agents review each wave.
- The website is another repository, so its text needs its own small pull request, on the same branch name, merged on release day.
- The draft pull request opens in wave 0, because GitHub runs the Windows jobs only for a pull request. It is public from then on.
- Test tasks T80 to T84 start with the code they cover and are finished in wave 6.
- Before it is marked ready: the test switch, the spike script and its CI job are gone, and `git log --stat` shows none of the private files.

## 7. Invariants, runtime shape & risks

### 7.1 Invariants

| Rule | Enforced at |
| --- | --- |
| Only one function starts a host | `host/launcher.ts` `launchHost` |
| A record is saved before it is sent | `host/log.ts` `append` |
| Losing a connection never settles a run | `host/client.ts`: no settle call exists there |
| A process id from a file is signalled only after pid, start time and command line all match | `host/process-tree.ts` `endVerified` |
| At most one agent per conversation | `launchHost` per-task lock, after §3.5 has finished |
| Automatic permission replies come from one function | `host/acp-auto-reply.ts`, called only by the host |
| No Claude launch without trust | `claude-trust.ts` `ensureClaudeTrust` returns the grant that `launchClaude` requires |
| A queued message changes state in one place | `db-core/ops/queued-inputs.ts` |
| The host has no Agetor token and never calls its API | launch environment builder, `host/security.test.ts` |
| Usage comes only from each CLI or SDK | `usage-sources.test.ts` |

### 7.2 Lifecycle matrix for a host-backed run

| Mechanism | Turn running | Question open | Turn over, background work | Idle Claude host | Host starting | Host unknown |
| --- | --- | --- | --- | --- | --- | --- |
| Stop | interrupted, background tasks stopped; run cancelled, card Ready | card cancelled, then as left | background tasks stopped; card to Review | nothing to do | launch cancelled, host stopped; Ready | forced end ¹; run cancelled |
| Stop one tab | that item ends, run continues | same | item ends; card moves when none are left | — | — | refused: "reconnecting" |
| Delete, archive | host stopped and confirmed before worktree removal; run cancelled | same | same; rows settled | host stopped | wait for start, then stop | forced end ¹; never waits more than 5 s |
| Switch harness | host stopped; run cancelled; queue kept | same | same | host stopped | same | forced end ¹ |
| Account switch | this turn settles, then a new host | not started while a card is open | after the hold ends | old host stopped, session copied | refused | refused |
| Quit, keep | connection closed | connection closed | connection closed | asked to end (`stop` with `ifIdle`) | quit waits up to 8 s | nothing |
| Stop all and quit | cancelled; queue to tray; pipeline waits for a retry | same, card gone | background work ended; Review | host stopped | stopped | forced end ¹ |
| Core crash, reopen | §3.3 rows 4 to 8 | card returns | §3.3, second pass | next message resumes | §3.2 | §3.3 row 5 |
| Host crash, core alive | leftovers ended; run failed; card Blocked; next message resumes | same, card gone | rows orphaned; hold released | next message resumes | run fails with the reason | becomes dead |
| Agent dies, host alive | `exit` record; run failed | same | rows settled | host exits | `fail` record | found on reconnect |

¹ Forced end: wait 2 seconds for an answer. If pid, start time and command line match, end the host and the agent's process tree with SIGKILL at once. Then delete `<id>.json`, so a host that couldn't be checked ends itself within 30 seconds.

### 7.3 Trust

The key is the real path of the repository's main checkout, or of the folder for a task outside git. A worktree resolves to its main checkout. The lookup runs in a disclaimed child process.

| Situation | Result |
| --- | --- |
| Claude already ran an Agetor task there (migration 102) | no card; the real path is added |
| New repository | card before Claude starts; run waits |
| "Trust" | remembered; run continues |
| "Don't trust" | run stops, card Ready; the next run asks again |
| Several repositories, some new | one card listing the new ones |
| A repository added to the task later | asked at the next launch |
| Core restarts while the card is open | same card returns; same run |
| Two tasks wait for the same repository | one answer of "Trust" releases both, after checking that each run is still waiting; "Don't trust" stops only its own |
| Stop, delete, archive or harness switch while the card is open | `awaiting_trust` is cleared and the card withdrawn; a later "Trust" elsewhere doesn't start that run |
| Pipeline step | the step's card waits, and the pipeline with it |
| Lookup fails | ask; never treat unknown as trusted |
| Other agents | never asked |
| Phone | signed answer, like a permission card |

### 7.4 Driving Claude through the SDK

| State when the input arrives | prompt | answer | interrupt | stop-task | set-mode or set-model |
| --- | --- | --- | --- | --- | --- |
| starting | queued by the SDK until ready | — | ends the launch | — | sent after `init` |
| idle | new run | late answer: acknowledged, ignored | background tasks stopped, session ended (P19) | item ends | applies now |
| running | folds in (F5) | — | turn cancelled, session ended, unread messages to the tray (P19) | item ends, turn continues | model now, others next turn |
| question open | held in the queue until answered; shown as queued | continues the turn | card withdrawn | item ends | applies now |
| compacting | waits, then runs | — | stops it | item ends | next turn |
| same id sent again (F4) | no turn and no `turn` record: the run is matched from the transcript, never left waiting | acknowledged, ignored | — | — | — |
| `/clear` (F8) | new session id saved on the run; the reader moves to the new file | — | — | — | — |
| unknown `/command` (F9) | goes to Claude as text | — | — | — | — |
| host dead | resume after §3.5; the same id is sent only if it isn't in the transcript | card is gone | — | — | used at the next launch |
| can't tell | stays in the queue | card stays, marked "reconnecting" | retried on reconnect | same | same |

### 7.5 Old tmux and psmux tasks after the update

| Found | Action |
| --- | --- |
| One-shot run, process alive | follow its log; settle when it ends |
| One-shot run, process gone, log has the end | settle with the real result |
| One-shot run, process gone, no end | load the output, then orphan |
| Claude turn running | follow the transcript; settle at its end; then end `claude` |
| Claude waiting on a question | the open question is in the transcript: end it; the next message resumes the conversation |
| Claude waiting on a permission | it was only on the screen, and looks the same as a long tool call. Never ended by a clock. The task shows "Started before the update. If it looks stuck, press Stop; a message you send waits until it ends." |
| Claude turn over, background work still running | follow until the process table and the subagent files both show nothing running, then end it. No clock decides. |
| Claude idle, no background work | end it, if its session id is in this database |
| Stop, delete, archive, harness switch, or Stop all and quit | end the verified process; run cancelled as usual |
| New message for such a task | queued until the old turn ends, then sent through the host |
| OpenCode server | used over HTTP until idle, then ended; the next one starts on a host |
| A process that fails a check | left alone; noted in `core.log` without its command line |
| The tmux server | ended only when it owns our socket and only `_agetor-ctl` is left |

Matching needs an agent process below the server that owns this data folder's socket, plus its session id, or the run's log path. Codex has neither in its arguments, so it is matched by its open log file. On Windows the match is the `run-capture` command line, or Claude's `--session-id` (T02 row g).

### 7.6 Runtime shape

- One core per data folder owns the API port. During a handover the old core can overlap the new one for up to about 18 seconds; the newest connection wins.
- An old host can meet a new core after an update, and a new host an old core after a CLI upgrade. Both check the protocol number, not the build. A core supports this version and the one before.
- No kill switch: there is no second driver to fall back to (owner, grill). Rollback means releasing the previous version, after running turns have finished.

### 7.7 Risks

| Risk | How it is handled |
| --- | --- |
| Nobody has used it daily before everyone gets it, and no stop in between | kill tests with real processes on both platforms, agents' review of each wave, packaged tests by agents on both platforms. Accepted by the owner. |
| The host doesn't work on Windows | T02 finds out first, with a fallback for every row |
| Gemini, Copilot and Antigravity are never tried on the host | stubs; same parsers and stdin rules. Accepted by the owner. |
| An older `claude` doesn't work with the SDK | its real error is shown. Accepted by the owner. |
| Deleting about 120 tmux-based tests loses a rule | T70's list of rules, checked in review |
| A copied, renamed runtime upsets Windows antivirus | the copy is a byte-identical Bun. GitHub's machines can't show how every antivirus behaves, and the results will say so. |
| A command Claude forgot runs for days | it is listed on the task with a Stop button; Stop and "Stop all and quit" end it |
| A Windows user updates from v1.2.4, whose own updater can hang (F20, F21) | one or two downloads by 2026-12-08. The release notes tell Windows users to run the new installer. |
| Two agents on one conversation | §3.5 and the per-task lock |

### 7.8 Every clock, and what it may do

No clock may end an agent, a command or a subagent that is working.

| Clock | What it does | Can it interrupt work? |
| --- | --- | --- |
| Claude's background command limit | raised to 24.8 days, the longest a timer can hold | no |
| 2 minutes on a foreground command | moves it to the background, still running | no |
| A `timeout` Claude sets on its own command | Claude Code applies it | yes, by Claude's choice |
| A Monitor watch's deadline; a subagent or MCP call that goes silent (5 to 30 minutes) | Claude Code's own, the same in the terminal. Agetor doesn't change them. | yes, by Claude Code |
| Waiting for a new host to start, 15 seconds | then shown as reconnecting, never as failed | no |
| OpenCode subagents still running after 24 hours | Agetor stopped following them; T53 removes this | no |
| "May be stuck" after 10 minutes of silence | an amber label | no |
| 10, 30 and 60-minute guesses that background work has ended | not used for Claude on the host; the SDK's list decides | no |
| Idle Claude host | no clock (item 8): ends only by the idle-session rules, and only with no turn, question, background task (ambient included), wake-up or unread message | no |
| ACP agent with no core, 60 seconds | closes only after the turn has ended, or before any prompt was sent | no |
| Waiting for a host that doesn't answer | keeps retrying, with no end | no |
| Start-up handshakes of Cursor, fx and Antigravity (15 to 60 s) | fail a run that never started, as today | no |
| OpenCode server, 30 minutes | only with no turn and no card, as today | no |
| Stop, delete, quit and stop all | seconds to force an end the user asked for | yes, by the user |

**Merge order:** #330 (Windows) first, #329 when the owner likes, then this pull request, then the website on release day.

## 8. Open questions / assumptions

No open questions. The owner's review settled these:

| Asked | Decision |
| --- | --- |
| Stop after the prototype, or at any other point? | No. Everything is built at once, in one branch and one pull request, and ships together. |
| May background commands stop after 30 minutes? | No. No time limits: P21 and §7.8. |
| Fix the in-app terminal tabs on Windows? | Yes: P23. |
| Add psmux to the Windows app? | No. #330 is released together with this change, which removes the need for it. |
| Who runs the tests? | Agents, all of them. The owner gets the full results at the end: T86. |
| When is `windows-support` released? | Together with this change: P22. |
| The nine planning choices below | Accepted, with no pauses |

This replaces the grill's decisions on the pause after the prototype, the prototype report, the prototype switch in packaged builds, and the owner running the packaged tests.

1. The draft pull request is public from wave 0. GitHub's Windows machines need it.
2. P6 fixes an existing Windows update hang that was not part of the request. Without it, K9 can't pass there.
3. An unknown `/command` goes to Claude as a message, because that is what the SDK does. Today Agetor stops with an error.
4. Archive and failed starts keep queued messages in the tray. Today they are dropped.
5. The Stop button ends the Claude session and puts unread messages in the tray (P19). The next message resumes the conversation, a moment slower than today.
6. A refused permission sends Claude Code's own rejection sentence. It is an exception to "Agetor adds no text of its own", because the SDK requires a text.
7. Antigravity runs under the host too. T50 updates its spec.
8. Imported sessions ask for trust once, because Claude ran there outside Agetor.
9. A message typed while a question is open waits in the queue until the question is answered. Today it goes to the Messages tray.

Assumptions the build tests: `!command` lines, the oldest working `claude` and a subagent's long command (T33); Bun accepts the stub `overrides` (T13).

#330 needs no extra fixes of its own, as long as no Windows build is published between its merge and this one. If it did fix the updater, the supervisor stop or `bunVersion`, T13 and T62 keep and reuse that.

## 9. Completeness ledger

| Item | Disposition | Task or reason |
| --- | --- | --- |
| Spec steps 1 to 7 | in this run | T11–T75 |
| Codex, Gemini, OpenCode and Antigravity ids that repeat across turns | in this run | T40, T41, T50, T52, T53 |
| Copilot and OpenCode events emitted before the run is registered | in this run | T60 |
| Background core notifications during boot | in this run | T60 |
| Three memory-only text stores beyond the seven queues | in this run | T61 |
| Cursor child left running on a cross-kind switch | in this run | T60 |
| In-place tool row update racing its insert | in this run | T40, T50 |
| `/clear` moving the transcript | in this run | T20, T42 |
| Import list hiding Agetor's own sessions by tmux name | in this run | T60 |
| Cursor usage code for Linux and Windows, and saved rows | in this run | T12, T23 |
| OpenCode state file rejected on Windows | in this run | T53 |
| Windows update hang with background mode on | in this run | T62 |
| Auto-trust setting, its tests and docs | in this run | T62, T63, T74 |
| Fake Claude driver's pane markers | in this run | T60, T70 |
| `runs.tmux_session` column | kept, always empty for new runs | old rows and the legacy follower need it |
| `tmux-prompts` route and card names | kept | phone protocol (spec) |
| `legacy-tmux/` | in this run; removed after a few releases | owner (grill) |
| Agetor's 10, 30 and 60-minute guesses about background work | in this run, for Claude on the host | T42 |
| Idle sessions ended while Claude has a scheduled wake-up | in this run | T22, T42 |
| Adding psmux to the Windows app | out of scope | owner (plan review): not needed once this ships |
| Terminal view in the native phone apps | out of scope | owner (grill) |
| In-app terminal tabs surviving a quit | out of scope | spec, "Limits" |
| In-app terminal tabs working on Windows | in this run | T02, T13, T86; owner (plan review) |
| Gemini's 4 KB prompt limit | out of scope | can't be tried on the real CLI |
| Renaming `tmux-prompts` | out of scope | needs a new phone protocol version |

## 10. Self-check

A fresh agent walked the facts, criteria, kill tests, decisions and waves through the pinned rules and the code, in three rounds. The third covered this version after the owner's review. Its last remarks were applied after that and not read again by a second agent.

| Walked through | Found | Changed |
| --- | --- | --- |
| F34 × ACP replay, with a steer, a Stop, an answered request and a crash in the handshake | replay waited forever, or ended a healthy agent | replay rules in §3.1 |
| C2 × Claude continuing by itself while the core is away | nobody reconnected; the work was lost | second boot pass, §3.3 |
| P18 × a Claude host that serves many runs | settling one run ended the next | P18 |
| C4, K4, K5 × a crash at each step of a launch | first prompt lost, or two agents started | P20, `starting`, §3.3 row 6 |
| K1 × two runs in one Claude log, with and without ids | turns matched to the wrong run | §3.4 rules 1 and 2 |
| F13 × Stop with a message waiting | the message ran after Stop, also with the first fix | measured again; P19 |
| K12 × a host that doesn't answer | the agent kept working after Stop all | "Host unknown" column, §7.2 |
| OpenCode server × core away over 30 minutes | a long turn was cut off | no host `idleMs` (item 8) |
| Old tmux tasks × permission prompt, subagents, Stop | followed forever, or ended too early | §7.5 |
| Trust card × Stop, delete, phone | a stopped task could start; the phone refused the labels | §7.3, T43 |
| Waves × files and imports | several barriers could not pass | wave order; ownership of 12 tasks |
| First live run × what exists by then | asked for tests of unbuilt features | T32, T33 |
| No pauses, no time limits × every task and clock | a blocked turn for `sleep` commands; a squash merge that could drop Windows fixes; a finished prompt run twice; five more clocks | §3.3 row 6, §3.6, §7.8, T00 |
| D1–D30 | all have a task; D4, D19, D22 and D29 needed fixes | T01, T33, T43, T54 |
| F1–F11, F20–F33, F35–F46, "Wired by" | no other broken sequence | — |
