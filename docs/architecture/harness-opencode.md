# Harness: opencode

> Moved from `CLAUDE.md`, where this was the `opencode` bullet of “Agent command shape”. Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map).

> **Runs on an agent host (T60b-1, `docs/plans/agent-host-claude-sdk.md`; [agent-host.md](agent-host.md)).** Both drivers run on a host and nothing starts tmux: the 2.x server driver on a `server` host (one per harness), and an OpenCode 1.x (`opencode run`) turn on a `oneshot` host per turn, started by `spawnAgent` through `opencode-run.ts` (an earlier build ran it in a tmux session; the follower in `legacy-tmux/` still reads those logs and ends those sessions). Every first prompt and follow-up is saved in `queued_inputs` before the launch and delivered when the host logs `launched`; the run row names the host (`host_id`) and no terminal session. Shared start and supervision (a host lost before `starting` is started again once, one lost after `starting` and before `launched` leaves the message `uncertain` and orphans the run, a launch refused while the previous host leaves is tried again) live in `oneshot-turn.ts`. Boot (§3.3) reattaches by `host_id`, follows a run an earlier build left in a terminal session (`LEGACY_FOLLOWED_KINDS`, a message for that task waits in the queue until it is gone), and its second pass ends leftover one-shot hosts. Stop, archive, delete and a harness switch end the host (`dropOneshotHost`) and call no tmux.

**`opencode`** (OpenCode, `anomalyco/opencode`, binary `opencode`) has two drivers, chosen per turn by `opencodeTransportOfTurn(cliVersion)` (`agents.ts`, the one decision point: `spawnAgent`, the breadcrumb and the Ask status line all read it). It forces `run` under `AGETOR_OPENCODE_DRIVER=fake` and otherwise defers to `opencodeTransportFor({ version, transportEnv })` (`src/shared/opencode.ts`, pure: the caller passes `process.env.AGETOR_OPENCODE_TRANSPORT`).
OpenCode **2.x** takes the **server driver**: agetor owns an `opencode serve` per harness and talks to it over HTTP and SSE.
OpenCode **1.x** takes the **`opencode run` driver**: one `opencode run --format json` per turn on a `oneshot` host (`src/bun/opencode-run.ts`; [agent-host.md](agent-host.md)).
`AGETOR_OPENCODE_TRANSPORT=run` (trimmed, case-insensitive) is the kill switch: it forces the `run` driver on 2.x too, with no release needed.
An unparseable or missing version counts as 2 (`opencodeMajor`).
The design is `docs/plans/opencode-server-driver.md` (decisions D1–D13, the owner decisions R1–R4 of its §8, invariants I1–I9), and the live OpenCode 2.1.3 facts it rests on (steering, snapshots, reject/skip semantics, the password reaching tool envs, wakes, the inbox after an interrupt) are recorded in `docs/plans/opencode-server-driver-spikes.md`; the older `docs/plans/add-opencode-harness.md` and its spike notes `add-opencode-harness-spikes.md` (amendments A1–A15) still describe the `run` driver and the CLI facts.
Fixtures and test doubles live in `src/bun/fixtures/opencode/` (see its README).

## The server driver (OpenCode 2.x)

A turn is one `SpawnedAgent`-shaped handle from `opencode-driver.ts`.
The modules, bottom up:

| Module | Role |
|---|---|
| `opencode-http.ts` | typed HTTP client and SSE reader for `/api/*`; speaks the wire protocol and nothing else |
| `opencode-server.ts` | the per-harness `opencode serve` manager |
| `opencode-hub.ts` | one SSE connection per server, fanned out to per-session subscribers |
| `opencode-events.ts`, `opencode-map-helpers.ts` | pure mapper from live events and message snapshots to run-event chunks |
| `opencode-driver.ts` | one turn: session, prompt, steer, cards, Stop, reattach, wake |
| `orchestrator-opencode-server.ts` | the orchestrator's half: the live turns and lingering handles, steering a message into a turn, the wake, boot reattach and linger, the idle sweep, the quit stop and the busy gate; it gets what it needs from `orchestrator.ts` through one deps object (`initOpencodeServerOrchestrator`) and never imports it |
| `opencode-subagents.ts` | live subagent tabs from child-session events |

### Server manager (`opencode-server.ts`)

There is **one server per harness**, never one per task, and never the user's own OpenCode background service.
`ensureOpencodeServer(spec)` is single-flight per harness id: concurrent callers share one start.
It launches `opencode serve --hostname 127.0.0.1 --port 0` on an agent host in `server` mode (`launchInHost`, through `launchHost`; the host is stopped with `stopHost`), so the server outlives the core and a later core finds it again by the host id in its state file.
The host's frozen `driver` is `{kind: "opencode-server", harnessId, dir: <tag>}`, where `<tag>` (`dirTag`) is the first 8 hex digits of the sha256 of this instance's server directory: two cores that share a data folder see each other's hosts in `<dataDir>/hosts`, and each acts only on the servers it started, so a start never kills or adopts the other instance's live server as its leftover. (`sessionNameFor` still computes the old `agetor-ocsrv-<tag>-<harnessId>` name, only to recognise a state file an earlier build wrote.)
The working directory is the harness home or `$HOME`.
The server's address comes from its own `server listening on <url>` line, read from its host's log (the `out` records; the `direct` test host writes a private log file instead), and the start is only done once an authenticated `GET /api/info` answers (15 s budget).
Every way a start can fail after the launch (no listening line, no authenticated answer, the server directory no longer checking out at a log read or the final state write) goes through one failure path that stops the launched host; its state file is removed only once that stop is confirmed (see Signals below), so a server that may still run is never left untracked.
A leftover host of an earlier crashed start that cannot be confirmed stopped fails the new start instead.

**The password is generated by agetor** (32 random bytes) and handed to the server as `OPENCODE_PASSWORD`, so `serve` never prints one.
It must not appear in any argv (`serverArgv` holds nothing secret).
So the manager hands the server's whole environment (`serverEnv`: the harness env minus `SCRUBBED_ENV_KEYS`, `OPENCODE_DISABLE_AUTOUPDATE=1` unless the harness sets it, `PATH` if the harness env has none, the password), built on `childEnv()`, to the host in its 0600 `.launch` file, which the host reads and deletes at once; the host's `acp.redact` list holds the password and the base64 of `opencode:<password>`, so an echo of either in the server's output never reaches the host log. The master token is never in the environment.
The `.env` file an earlier build wrote beside the state file is only ever removed now.
The password then lives in four places only: the 0600 state file, the server's environment, the `Authorization` header and, for a moment, the host's `.launch` file.
It is in no log, argv, URL, event or error message: there is one redactor, `redactSecrets` in `opencode-http.ts` (the raw password, its base64 form and `password=`, `Authorization`, `Basic` and `Bearer` patterns, keys and values in double or single quotes included, and the password part of a URL userinfo `user:<password>@host`), and the manager imports it.

State is `dataDir/opencode-servers/<harnessId>.json` (0600; url, password, `viaHost`, the host id, start time, version, launch fingerprint, and a `tmuxSession` name only in a file an earlier build wrote). Only the `direct` test host leaves a `.log` beside it; a host server's output is in its host's log.
The directory is refused if it is a symlink, not a directory, or owned by someone else, and it is checked again right before every write, every log read and every unlink batch, the stop paths included (`verifyServerDir`): an `lstat` (a plain directory owned by us), a realpath equal to its parent's realpath plus its own name, and the device and inode of the directory and of its parent, which must be the ones this process saw the first time it checked (a directory this process re-creates after it was removed is pinned again, but only under the same parent).
A directory that no longer checks out is refused, never followed.
The check and the syscall after it are separate steps, so a swap that lands between them is not caught; the no-follow open of the final component and the owner and 0600 checks on what is read limit what such a swap can do.
The state file is read back no-follow (`openReadNoFollow`) and treated as absent when it is a symlink, owned by another user, broader than 0600 (this mode-bit check is skipped on Windows, which reports 0666 for every file; the owner check stays where the platform has owners), oversized, malformed, filed under the wrong name, carries a non-loopback url, names a `tmuxSession` other than the one an earlier build would have given this harness (`sessionNameFor`) or a `tmuxSession` together with a host, names a `hostId` that is not a host id, or has neither a host nor a `tmuxSession` outside the `direct` test seam (a planted file).
A state file whose `tmuxSession` is this harness's own name (a server an earlier build started in a terminal session) is still accepted: the server is probed, adopted and handed out like any other, this module never signals it or starts one, and ending it is the job of `legacy-tmux/` (`endLegacyOpencodeServer`).

**Fingerprint restart.** The state records a sha256 of the launch (binary, cwd, harness env; only the digest is stored).
When the settings change, `ensure` restarts the server only for a **fresh spawn**, and only if it is idle.
It first probes the server for real (the 5 s health cache below can still vouch for a server that has just died), so a server that died meanwhile takes the dead-server path of Adoption below instead of being handed back as `stale`.
A reattach, a wake and a boot linger never restart a server for changed settings: they join an execution the server is running right now, so their `isBusy` is always true and they get the running server back as it is.
A busy server is kept and `ensure` returns a `stale` handle, and the driver posts the status line “OpenCode will pick up the changed harness settings after this turn”.
“Busy” is the `isBusy` predicate the orchestrator passes in (`opencodeHarnessBusy`): a server turn or lingering handle on that harness, an open card on one of its tasks (a card whose task's harness is not read yet counts on every harness, and a task that is gone or runs on another kind of harness holds none once that read settles; a failed read stays conservative after its one retry), or a wake that is waiting for its task's run to settle, having its input read from the server, or having its run minted (the server runs that execution with nobody attached yet); a spawn leaves out its own run, whose prompt has not reached the server yet.
The predicate is synchronous (quit and the idle sweep can't await), so the task-to-harness map it reads (`opencodeHarnessOfTask`) is fed by every tracked server turn, every boot linger and every card registration (`setCardRegisteredListener` in `interactions.ts`, so cards re-raised after a restart count too). A card whose task's harness has not been read yet counts as busy on every harness, and an entry is never pruned while its task has an open card or a tracked or lingering turn: the check errs towards busy, never towards stopping a server a card is waiting on.
Agetor's own view can still miss work the server does for nobody it tracks, so before a restart `ensure` also asks the server itself (`GET /api/session/active`, 2 s bound): an executing session, or no answer, keeps the server and returns it `stale`, and the busy predicate is asked again after that await.

**Adoption.** `adoptOpencodeServers()` runs at boot, before `reconcileOrphans` (see [task-lifecycle.md](task-lifecycle.md)).
It reuses a server whose host is not provably gone and which answers an authenticated info request.
Servers are judged in parallel under one 5 s budget; a server still undecided when it runs out is kept and marked unhealthy, so the next `ensure` re-probes it instead of replacing it.
A server is declared **dead only on positive proof**: the host is provably gone (the registry's `hostLiveness` says dead: no connection, and the host's process is gone or is another one, [agent-host.md](agent-host.md#is-a-host-alive-hostregistryts-hostliveness); or the direct child exited), the connection was refused, or the server answered 401 and still did on a second look.
A host the registry cannot tell from alive (it does not answer but its process matches, or the lookup failed) is `unknown`, and is never proof the server is gone.
A dead server is cleaned up: its host is stopped (as below, nothing is signalled from here) and its state and log files removed once that stop is confirmed.
A probe that merely times out, resets or answers something odd, or a host check that could not be made, leaves the server and its state alone, because it may be busy.
`classifyOpencodeServer(harnessId, timeoutMs?)` applies the same rule to a server the manager holds, read-only, and answers `dead`, `alive`, `unresponsive` (no proof either way) or `unknown` (not held, or being started or stopped, or replaced while it probed).
`ensure` never replaces a server that is unresponsive, or that refuses connections while its host is still there and a turn is using it: it answers “The OpenCode server is not responding.” instead of killing a running turn.
It answers the same when it tried to replace a dead server it holds in memory (a record it adopted or started) but could not confirm the old one stopped; that record stays registered with its state and is probed again on the next `ensure`. A leftover that is not in memory follows the start rule above instead.

**Bounded calls.** Every call the manager makes to the host registry is bounded: the start waits 15 s for the listening line and an authenticated answer (`DEFAULT_START_BUDGET_MS`), a health probe 2 s, `stopHost` 10 s for the host's answer to `stop` and 15 s for it to leave (`DEFAULT_STOP_ANSWER_MS`, `DEFAULT_STOP_EXIT_MS`), and boot adoption 5 s in all.
A timeout counts as a failed call, never as proof that a server died, so a wedged host cannot hang the single-flight `ensure` or the sweep.
The driver's own connect to the server has a deadline too (45 s): past it the turn posts a status line and fails.

**Health cache.** `ensure` trusts a successful health check for 5 s.
When the hub gives up on a server, the driver's `onServerLost` calls `noteOpencodeServerLost`, which drops that cache, so the next `ensure` probes again instead of handing out a dead URL.

**Signals.** No pid read from the state file, or reported by the server about itself, is ever signalled.
Stopping a server on a host is `stopHost`: `stop` over the host's own socket (its key is in the host's 0600 state, not ours), after which the host ends the server (SIGINT to its process group, SIGTERM after 5 s, SIGKILL after 10 s, `host/pipe-mode.ts`) and nothing is signalled from this process; a host that is already gone has what it left behind ended only through the registry's verified path (`endHostLeftovers`: pid, start time and command line must match).
Under the test host (below) the only signalled pid is a child this core spawned.
A stop is **confirmed** only when the host answered and left (or is not running and nothing it left is still there); a host that does not answer or has not left in time is `unknown`, never a confirmation.
A server an earlier build started in a terminal session is ended by `endLegacyOpencodeServer` in `legacy-tmux/` (the process is found by the log it holds open and ended verified); a process it could not verify is left alone and does not count as stopped.
An unconfirmed stop (`stopOpencodeServer` resolves false) keeps the server registered, marked for a re-probe, with its state, env and log files, the password included, so the next sweep, `ensure` or boot judges it again; boot adoption likewise removes a dead server's files only once its stop is confirmed.

**Stop rules (D6).** `opencodeIdleSweep(now, isBusy)` stops a server idle for 30 minutes (`OPENCODE_SERVER_IDLE_MS`) when `isBusy(harnessId)` is false and no start is in flight, and reports only the stops it could confirm.
The orchestrator runs the sweep every 60 s (`runOpencodeIdleSweep`, single-flight, `unref`'d), and its `isBusy` is a turn or lingering handle on the harness, an open card, a wake deferred, being read or being minted, or an executing session found by an `activeSessions` probe (a background subagent may be running with no agetor run).
A server that cannot be asked is stopped only when `classifyOpencodeServer` has positive proof it is dead (refused, a persistent 401 or its host gone; a timeout never is), and then only through the same idle window and start guard as any other stop, with the busy check made again after the await.
Each stopped server's hub stream closes right after its own confirmed stop; an unconfirmed one keeps its hub.
A sweep still running when the driver is stopped (a hand-over) stops at its next step.
The sweep never stops a server while a turn runs, a card is open, a wake is deferred or its probe saw a session executing, and a gate that throws counts as busy.

**Quit.** The process dies right after the before-quit hook (Electrobun's `quit()` runs a synchronous forced exit), so a quit cannot await anything.
On a **real stop** (a real app quit, `agetor daemon stop`, a CLI daemon's idle exit) the orchestrator calls `stopIdleOpencodeServersOnRealStop`, which uses `stopIdleOpencodeServersSync`, fully synchronous: it needs no connection, no await and no signal, and its one external call, a `ps` to tell a zombie from a running child, goes through `coreSpawnSync` bounded to 2 s (`syncPsTimeoutMs`).
For every idle server on a host it checks that the host's state names this harness's server and then **releases** it by deleting the host's `<id>.json`, which makes the host end its agent and itself within its state check (every 30 s; [agent-host.md](agent-host.md#files)); under the direct test host it sends SIGTERM to the child this core spawned; a server an earlier build started in a terminal session is left as it is (the idle sweep ends it).
Then one shared wait of at most 1 s (`syncStopWaitMs`, polled every 20 ms) lets the host's process exit; nothing is escalated.
Only a server whose host process is dead (a zombie child counts as dead) is stopped: its record is dropped and its state, env and log files removed from a server directory that still checks out.
A server whose release could not be made, or whose process outlived the wait, is not stopped: it stays registered and keeps its state file, its password included, so the next boot finds and judges it (a host that is gone reads as dead there).
“Idle” uses the last probe plus the busy predicate (a wake deferred, being read or being minted counts as busy); the driver takes one probe at start-up, and **until a probe has run a quit stops nothing**.
Each probe is stamped with the time it started, and when a server turn or lingering handle on a harness ends, a fresh probe is scheduled (and taken again, up to three looks, when another settle lands while it is out); an “executing” result older than the harness's last settle is ignored, since it may only have seen the turn that has ended since, and an older look finishing late never overwrites a newer one.
The quit cannot await a probe, so it can still stop a server running an execution that started after the last look and that agetor does not track (no turn, linger, card or deferred wake); under R3 an execution on a watched session becomes a run or a deferred wake, so that window is small.
The app's quit hook is `stopOpencodeServersOnQuit`: a quit that hands the port to the background host (armed, not “Quit Agetor Completely”) stops nothing, since a handoff is not a quit ([always-on-host.md](always-on-host.md)).
`stopOpencodeServerDriver` (process exit, handoff) detaches the live turns without interrupting them and closes the hub, and leaves every server running for the next core.

### HTTP client (`opencode-http.ts`)

HTTP Basic `opencode:<password>`.
It talks to a plain `http:` loopback origin only (`127.0.0.1`, `::1`, `localhost`, no userinfo); both constructors refuse anything else, so a bad state file can never send the password off the machine.
Client requests use `redirect: "error"` and a 10 s timeout per call (the manager's own health probe uses `redirect: "manual"`, so it never follows one either); the SSE fetch has no overall timeout and a 45 s stall watchdog (three missed heartbeats) instead.
A response body is read through a cap of 32 MiB (`OPENCODE_MAX_RESPONSE_BYTES`, `readCappedText`); a larger one is a `BadResponse` error. The manager's health probe reads its body through the same capped reader, so every request's response body is capped.
The SSE stream is the exception: it has no total cap, only a per-frame one, so a single frame (or an unterminated line) over 16 Mi characters (`MAX_SSE_PENDING_CHARS`) ends the stream with an error and the hub reconnects.
`listInbox` reads a session's undelivered inbox items and `cancelInboxItem` deletes one (`DELETE …/inbox/{id}`); its `true` only says the server took the request, because OpenCode 2.1.3 answers 204 for any well-formed `msg_…` id, delivered, already cancelled and unknown ones included, and only a real removal publishes `session.inbox.cancelled` (r3 spike).
`prompt` takes `resume: false`, which admits the input without starting an execution; a re-post of the same id without it answers the same record and starts the execution that delivers it, once (r3 Q8).
Errors are typed (`OpencodeHttpError`: `status` 0 for transport, otherwise the HTTP status and the server's `_tag`).
There is no reconnect here; the hub owns it.

### Hub (`opencode-hub.ts`)

One SSE subscription per server key (the harness id), opened on the first subscriber or watched session and closed when neither remains.
Each subscriber names a root session; the hub learns its children (depth up to 4, up to 500 sessions per root) from `session.created{parentID}` and from `GET /api/session?parentID=` on subscribe and after every reconnect.
Events for sessions nobody owns are dropped, except for wake detection.
A lost stream reconnects with jittered backoff (1 s to 30 s).
OpenCode replays nothing, so after each reconnect every live subscriber gets exactly one `onResync(owned)`, with the owned list covering the root and every descendant.
The hub gives up after 10 attempts that never connected, or 30 short-lived drops within 5 minutes; every subscriber then gets `onServerLost`.

**Wake detection (D7).** A `session.execution.started` on a watched root session that has no subscriber means OpenCode started a turn on its own, typically because a background subagent finished and its result was queued.
The wake handler fires once per execution.
The same check runs on every connect against the server's list of active sessions, since the start may have fallen into a gap or predate this core.
A driver that unsubscribes inside the dispatch that delivers its own terminal event also produces a wake, before the orchestrator's done handler has finished the run; the orchestrator therefore **defers** such a wake and decides again once the run has settled (`retryDeferredOpencodeWake`; it runs the gates afresh, so a turn the queue drain just started still defers it).
The wake handler also receives the execution's **input** (`OpencodeWakeInput`).
For every watched session the hub keeps the inbox items enqueued and not yet delivered (`session.inbox.enqueued`, any item type, keyed by `inboxID`; a synthetic item's `source`, `childID` and `state` are copied from its metadata).
An item leaves only on its `session.inbox.delivered` or `session.inbox.cancelled`, never at an execution end: an interrupt leaves undelivered items parked for the next execution (r3 spike).
A wake gets the items pending when its execution started, oldest first, and `known`.
`known` is false when the hub may have missed an enqueue: a wake found by an active-session snapshot (connect, reconnect, an adopted or newly watched session), and any execution of a session that is still “blind” (newly watched, or the stream was connected again or replaced since) or whose pending set a cap trimmed (64 items per session, 1,024 per server).
**Idle is not empty**: an interrupted execution leaves its undelivered items parked with no event (r3 Q2, Q2b, Q5).
So when an active-session snapshot shows a blind or trimmed session idle, the hub reads its inbox (`GET /api/session/{id}/inbox`, one request under the client's timeout, at most four at a time) and takes the answer as the session's pending set, parked items it never saw included.
Only a read that succeeded, on the same connected stream, with no inbox or execution event for the session since the snapshot was requested, clears the marks; a failed or overtaken read keeps the session `known: false`, and the next execution end of a blind or trimmed session asks again (snapshot, then read).
A trim is cleared only by such a read (a delivery that empties a trimmed set does not clear it), and a read longer than the per-session cap keeps the newest items and stays trimmed.
A wake found by a snapshot carries a synthetic `session.execution.started` envelope whose `created` is the time the snapshot answered (the execution started no later than that), so the orchestrator's started-before-the-Stop check below works for it too.
A session that leaves the watch set drops its items.
**Inbox fates.** For each watched session the hub also remembers, for 5 minutes and at most 256 per session and 4,096 per server, which inbox ids it saw enqueued, delivered or cancelled. `opencodeInboxItemCancelled(serverKey, sessionId, inboxId)` answers `true` when it saw `session.inbox.cancelled` (proven removed), `false` when the stream is connected and it saw the item delivered, or saw it enqueued on this same connection and no cancel since, and `null` when it cannot tell (not watched, not connected, the enqueue predates a reconnect, never seen, or forgotten by age or cap); `waitOpencodeInboxItemCancelled(…, ms)` resolves `true` as soon as the cancel arrives, else at `ms` with the same meaning. The driver's Stop uses them as proof (below).
A newer server epoch handed to the hub (the server process restarted) means every execution is gone: existing subscribers are dropped and get `onServerLost("OpenCode server restarted")` on a microtask, after the caller has registered its own entry on the new record, so the new subscriber is not disposed with the old ones; the failure count restarts, and the driver ends the turn failed with a status line.

**What the orchestrator does with a wake** (`decideOpencodeWake` in `orchestrator-opencode-server.ts`; owner decisions R3 and R4). The hub calls the wake handler synchronously, but the database is asynchronous, so a decision reads what it needs first (`readWakeSnapshot`: the task, its newest session on the harness, the latest run), then runs every gate and takes the claim with nothing awaited in between; the claim re-reads the database state (`decideOpencodeWakeClaimed`). Whether a Stop is interrupting this execution is read from the live handles at the instant the wake arrives, before any read (`rememberStoppedOpencodeExecution`), because the stopping handle can leave `active` while the reads are out. The busy gate stays synchronous (a quit cannot await): the harness of a task with a card open comes from `opencodeHarnessOfTask`, which each server turn and boot linger notes, not from a task read. The test seam `__opencodeServerForTest.settleWakes()` waits for the handlers in flight.
A wake is never refused because the user stopped the task, or because its card is parked in Done, Backlog or Blocked: it goes through and pulls the card back to Running.
It is **refused**, with nothing done, only when launches are frozen (the process is exiting) or the session is not one it watches.
It is **interrupted** when the task has no card to pull back: the task is gone, archived or tearing down, its harness was switched, disabled or is not OpenCode, the transport is no longer `server`, or the session id is no longer the task's own.
The orchestrator then interrupts that execution on the harness's server (`interruptOpencodeWakeExecution`, 5 s bound, best effort).
**Sessions a task let go of stay watched for 24 h** (`OPENCODE_GONE_WATCH_MS`), so such a wake is seen at all.
The watch refresh keeps the last session of every task archived within that window (`runs.lastOpencodeSessionRunPerTask({ archivedSinceMs })`), and every delete, archive and harness switch (`dropOpencodeTask`) first writes a **persisted tombstone** for each distinct session of the task, newest first and up to 16 (`tombstoneOpencodeSessionsOfTask` → `opencodeWatchTombstones.put`, table `opencode_watch_tombstones`, migration 083; at most 500 rows in all, expired rows pruned on every write), which every watch refresh reads (`opencodeWatchTombstones.live`).
That covers what the run rows cannot name: a deleted task's sessions (its runs are gone), an archived task's older sessions, and the old harness's session after a switch; and it outlives a core restart.
A tombstone only maps the session to its task: whether a wake there is interrupted is decided from the task's state at the time, so a task switched back keeps its own session.
Within that window nothing OpenCode starts on such a session runs unattended; after it the session is no longer watched.
Delete, archive and a harness switch also interrupt over HTTP whether or not a local handle exists (`interruptOpencodeSessionsOfDroppedTask`, from `dropOpencodeTask`): each of the task's newest four sessions on the agetor-owned server first, waited for, then that session's executing children (listed from the server, plus the task's open child rows; at most 50, each noted as stopped by agetor before its interrupt), 3 s per call and 8 s in all.
The **tail of a Stop** is interrupted too (R4).
Interrupting a background subagent makes OpenCode enqueue a synthetic `state="cancelled"` item on its parent, which can start a parent execution.
Agetor notes every child it interrupts before the call goes out, durably (`noteOpencodeChildStoppedByAgetor` in `opencode-subagents.ts`, a row in `opencode_stopped_children` that counts for 24 h), so a Stop followed by a restart still knows. A single-subagent Stop that the server refuses (a 4xx, or "nothing running there") withdraws its own note, in one statement that leaves a note made since; one that got no usable answer (a 5xx, a timeout, a dropped connection, a reply that cannot be read) keeps it.
A wake whose input is not empty and made only of such notices for children agetor stopped (`isTailOfAgetorStop`) is the Stop's tail and is interrupted, unless a live turn of the task that is not being stopped listens to the session (its driver owns it).
It is deferred while a start or send holds the task, since an interrupt that lands after that follow-up's message was steered in would read as a user stop, and the guard is checked again right before the interrupt goes out.
Any other item in the input (a user message, a child that completed or failed) makes the wake new work (R3).
A wake whose input is not known (`known: false`) has it **read from the server at once**, before any gate can defer it (`readOpencodeExecutionInput`): later, the session has moved on (the execution's own end writes an `idle` record too) and a Stop's tail would read as new work.
The read takes the inbox first, then the delivered input from the messages (`deliveredOpencodeInput`: newest pages first, up to three of 50, the `user` and `synthetic` records after the `idle` record of the execution before (the newest one created no later than the wake's `created`; one with no time counts too) and before the next `idle` record), so an item delivered between the two reads is in one of them (r3 Q9); an empty answer is read once more 250 ms later before it stands.
A Stop of the task that is settling right now is looked at before the read, while its handle is still there (below).
The rebuilt input then goes through the same rules as a known one; a lookup that failed counts as empty, so the wake is new work and the ordinary gates still apply. A read that finishes after the driver was stopped or restarted is dropped.
It **defers** while a start or send holds the task, or while the task's latest run is running or any of its handles is live, settling or being stopped, and decides again once the run has settled or the claim is released (`retryDeferredOpencodeWake`; the gates run afresh, so a turn the queue drain just started still defers it).
A deferred wake counts as busy for the restart gate, the idle sweep and the quit (above), and so does a wake whose input is being read or whose run is being minted (it holds the task's start claim, its turn not registered yet).
A Stop that finds a wake waiting (`dropDeferredOpencodeWake`) **interrupts** its execution instead of only forgetting it: a wake waits only while no driver listens to its session, so nothing else would stop that execution.
A wake that comes in while a Stop of the task settles may be for the execution that Stop was interrupting, which OpenCode may not have confirmed (`rememberStoppedOpencodeExecution`).
It is taken as that execution when it started before the Stop (`noteOpencodeStopRequested` stamps when a Stop, delete, archive or harness switch began), or, for a wake the hub could not see start, when the stopped run had joined an execution already running (a reattach or a wake attach: its driver never saw that execution start either).
It is remembered (`stoppedOpencodeExecutions`, 10 minutes, with the stopped run's id), and the retry interrupts it and never mints a run for it, unless a run other than the stopped one began after that execution and took the session over.
One that started after the Stop (a background child that finished meanwhile) is new work and becomes a run after the settle.
A message steered into a turn that is then stopped does not wake the task: OpenCode 2.1.3 starts no execution for input an interrupt left pending and parks it until the next prompt (r3 spike); see Stop below for what agetor does with it.
When a run began after the deferred execution did, the retry leaves a known tail to that run's driver, and wakes anything else only if the server still has the session executing.
Otherwise it claims the task and mints the run (`origin: "agent"`), moves the card to Running from whatever column it is in and attaches the driver with `reason: "wake"`.
The run's status line (agetor's own, never sent to the model) says why: “OpenCode picked up a message it had queued” (`OPENCODE_WAKE_QUEUED_MESSAGE_STATUS`) when the input holds a user item (for example a steer a Stop left parked, which the execution started by a stopped child's “cancelled” notice delivers; the live smoke saw this), else “OpenCode continued this session on its own” (`OPENCODE_WAKE_ON_ITS_OWN_STATUS`).
A wake is not a start: it does not run `startTask`'s pre-flights.

### Event mapper (`opencode-events.ts`)

Pure: no I/O, no clock.
The driver feeds live envelopes and message snapshots through one `createOpencodeEventMapper({ sessionId })` per session, and both produce the **same line uuid for the same content**, so a resync never duplicates a line.
The uuids are `opencode:<sid>:text:<messageId>:<ordinal>`, `…:reasoning:…`, `…:tool:<callId>:use|result` and `…:usage:<messageId>`, with `…:error:…` and `…:retry:…` for failures and retries.
Chunk shapes are the `run` driver's, so the TODO card, usage chip and tool cards need no OpenCode filter: assistant and thinking text, `tool_use` (once, on `session.tool.called`; `todowrite` surfaces as `TodoWrite`), `tool_result`, a `FX_USAGE_STATUS_PREFIX` usage line per completed assistant message, and `opencode: <message>` status lines with `opencodeQuotaHint` for a 402.

Catch-up order is binding: subscribe, buffer live events, fetch messages and seed, drain the buffer.
**An empty text or reasoning item in a snapshot means “not arrived yet”** (live-verified on 2.1.3: the item is `text: ""` until its `.ended` event, then holds the full text at once), so it produces no chunk and its live `.ended` is a plain insert.
Seeding is paged and sliced cooperatively (`beginSeed`, about 15 ms slices with a `setImmediate` yield) so a long history never freezes the shared main thread.
The one chunk that changes already-emitted content is a tool call whose name was learned late: it is first emitted as a provisional generic `tool` and later re-emitted with `replace: true`, which the driver applies with `runs.replaceMainEventDataByLineUuid`.

### Turn driver (`opencode-driver.ts`)

`spawnOpencodeServerTurn` starts a turn and `attachOpencodeServerTurn` joins one already running (an agetor restart, or a wake).
Both share one core: ensure the server, ensure the session, subscribe through the hub and wait for it to be ready, send the prompt, map events until a terminal `session.execution.*`.
The prompt carries a client-chosen `msg_` id.
OpenCode delivers the same id on the same session only once, but a replay after the session went idle runs an empty execution unless it carries `resume: false`, and agetor would mint a spurious wake run for that execution; the same id on another session is a 409, which is an error.
So a prompt that timed out is first looked up (`lookupMessage`: the session's messages newest first, 50 a page, back to an `idle` marker older than the send or the start of the history, at most 20 pages, a failed read retried up to three times).
Present: nothing is sent again.
Absent: it is sent again once, with the same id.
Unknown: while an execution runs the plain resend is safe; on an idle session it is resent with `resume: false` (admitted, nothing started), and one more plain post of the same id starts the execution only once a second lookup shows the id absent; if that lookup cannot tell either, the send fails rather than risk a second run.
`done` resolves 0 (succeeded), 1 (failed or unclear) or 130 (stopped); it never rejects and never hangs.
A terminal only counts once the turn's own prompt was delivered (`session.inbox.delivered`), so the tail of an earlier execution cannot end it, and a slow liveness check (30 s) re-reads the session if a terminal is lost.

**Session.** A resume id comes from `findLastSessionIdForHarness(taskId, "opencode_session_id", harnessId)`.
`getSession` finds it, and the driver reconciles agent, model and the Ask rule with the task's current settings; not found starts a fresh session with the existing “couldn't resume OpenCode session …” status line.
A fresh session is created with the title (at most 100 code points), the agent, the model and the task directory as `location.directory`.
The model `provider/model#variant` becomes `{ providerID, id, variant }` (`opencodeModelRefFor`); the `opencode-default` sentinel or a model without a provider sends none, and an effort of `auto` sends no variant.

**Modes** (`AGENT_OPTIONS.opencode.modes`): **Auto** (the default) uses OpenCode's Build agent and the driver replies `once` to every permission request of the session and its children.
**Ask** also uses Build, but the session is created with the all-ask rule `{ action: "*", resource: "*", effect: "ask" }`, so every tool call raises a request and shows as a card.
A resumed session has the rule added or removed to match the task's current mode.
**Plan** uses OpenCode's `plan` agent (no file edits); anything it still asks to do shows as a card.
On OpenCode 1.x Ask runs without `--auto`, which makes OpenCode reject every ask, and a status line says so.

**Steering.** `steer(text)` posts `prompt` with `delivery: "steer"` into the running execution and returns `"accepted"` or `"unavailable"`.
The orchestrator's `sendInput` writes the user bubble on the active run and mints no new run.
`"unavailable"` (the server is unreachable or refused the message) queues the message for the next turn and posts the fixed status line “couldn't deliver to the running OpenCode turn — sending it next” (`OPENCODE_STEER_QUEUED_STATUS`).
Steers are sent one at a time, in call order.
A message sent while the turn is being stopped, or while earlier messages are already queued, joins the queue without trying to steer and without that line.
One that was waiting for the first prompt when a Stop landed is routed like a message to a cancelled run (queued, or kept off a stopped pipeline step).
If the turn settled while the steer was in flight, the message starts as its own turn.
A message sent before the turn's first prompt has returned **waits** (bounded, 20 s) for it and is then sent in order, rather than falling back to the queue.
A steer that arrives while a card is open is still sent; OpenCode delivers it after the card is answered.
A steer that races the very end of the turn can land after the execution closed; OpenCode then starts a new execution for it, which the hub reports as a wake, so the message is not lost.

**Stop.** `kill()` runs three steps in order: it interrupts the root and waits for that call (3 s HTTP budget); when the root interrupt went through, it takes the turn's parked steers back (below); then it interrupts the children.
So when the root interrupt went through, a child's “cancelled” item lands on a parent whose execution has already ended, and the execution that item starts finds none of this turn's steers left to deliver.
The children are interrupted even when the root interrupt failed or timed out; the root may then still be running, and a child's item can land inside its execution.
It waits up to **10 s** for OpenCode's `execution.interrupted`; if none arrives the run settles anyway as stopped with a status line, so Stop can never leave a run hanging.
A Stop that lands while a follow-up is still spawning, even with a lingering handle listening, is not lost, and it also ends the earlier turn's lingering handle (`disposeLingeringOpencodeTurns`), so that turn's background subagents are interrupted too.
Stop, delete, archive and an agent switch go through the same interrupt, cancel the task's open cards, and also interrupt every unsettled background subagent the driver knows (and the hub's owned sessions), so a stopped task is not woken later by a child that finishes.
Only a child the server reports as interrupted is settled `interrupted`; one that had already finished is synced to its real outcome.
OpenCode wakes the parent of an interrupted child, and interrupting the parent never reaches its children, so the children are interrupted explicitly, each noted first through `deps.noteChildStoppedByAgetor`, and the cancelled-child wake that follows is recognised as the Stop's tail (see the wake rules above).
**Child rows nobody will settle** (`deps.orphanChildrenOfTask`, by default `orphanRunningOpencodeChildrenOfTask`) are parked `orphaned`, so they stop holding the task and a later sync against a server that answers settles or revives each one: when a Stop could not confirm its children stopped (an interrupt failed or timed out, or more than 50 children were left uninterrupted past the cap), when a lingering handle loses its server, when a linger reaches its maximum duration with background children unsettled, and when a boot linger cannot reach its server or watch its session.
A new turn parks only single rows (`deps.orphanChild`, `orphanOpencodeChild`): an adopted child whose row is `running` and which the server's active list positively leaves out is parked first, alone, so the background sync that follows settles it while a live sibling keeps its row and its hold.
**Parked steers.** An interrupt leaves the turn's undelivered steers parked in the session's inbox, and the next execution would deliver them first (r3 spike).
So after a Stop whose root interrupt went through, and before the children are interrupted (that interrupt wakes the parent at once), the driver takes them back (`reclaimParkedSteers`).
Once the session is idle it deletes each of the turn's own steers still in the inbox, and judges each delete from what it can read, never from the 204 (OpenCode answers it even for an item it already delivered, r3 Q6):
- **proven removed**: a `session.inbox.cancelled` for the id, seen on the turn's own stream or by the hub (`deps.inboxItemCancelled`, the inbox fates above), or a re-read inbox and message list that both lack the id (a delivered item is in the message list by the time it is reported delivered, r3 Q9);
- **not removed**: the re-read inbox still lists it (it stays parked and rides with the next prompt) or the message list shows it delivered; neither is handed back, since a double delivery is worse;
- **uncertain**: the re-reads failed (or the message scan could not reach back to the steers) and the hub's word did not come within 2 s (`deps.waitInboxItemCancelled`, `inboxCancelWaitMs`).
The texts go back in the order sent, the proven ones as `texts` and the uncertain ones as `uncertain` (never dropped); proven texts go back as `uncertain` too when a newer turn of the task has started since the Stop (spawns and attaches are counted per task in this process), because they would be drained after it, out of order.
Nothing is deleted when no requeue handler is installed (a core handing over, a quit): the steers stay parked and go in with the session's next prompt.
`done` waits for the hand-back, never past the 10 s confirm budget.
The orchestrator routes what comes back (`requeueUndeliveredOpencodeSteers`): a task that is deleted or being deleted keeps nothing; one that cannot take a turn for them (archived, being torn down, the process exiting, or the stopped run was on another harness than the task's now) gets all of them in its **backlog tray** with a status line saying why; otherwise the proven texts go to the **front of the task's follow-up queue** and become the next turn the way a message typed during a Stop does (a stopped pipeline step stashes them to its backlog instead), and the uncertain ones go to the tray with a status line asking the user to resend if it didn't run.
The tray keeps them on an archived task too (an unarchive shows them), and an identical draft already there is not added twice.
As defence in depth, `spawnOpencodeTurnNow` and `drainOpencodeQueue` (`orchestrator.ts`) start no turn on a task that is archived, being torn down or being deleted: the queue drain drops a deleted task's queue, moves an archived or torn-down task's queue to its tray (`keepQueuedOpencodeFollowUps`), and stashes it when the process is exiting; a message whose follow-up turn is refused that way goes to the tray as well.
`detach()` stops listening without interrupting, for a teardown that must not end the run.

**Reattach and wake attach.** After an agetor restart the orchestrator adopts the server, probes each run's session once at boot, and `reattachOpencodeServerRun` (`orchestrator-opencode-server.ts`) calls `attachOpencodeServerAgent` (`agents.ts`), which calls the driver's `attachOpencodeServerTurn` with the run's start time; no adopted server, or a session the server no longer has, orphans the run, while an unreachable server lets the driver try and settle the run failed with a status line.
**The launch prompt is a message (P20).** A first prompt on the server is saved in `queued_inputs` (source `launch`) with the run row in one write, and `delivered` when the server has accepted it (`onPromptAccepted` of the driver, set by `startTask` and by the boot relaunch). A core that dies between the run row and the session leaves it `sending` with a run that has no session id: boot (§3.3 row 6, `bootOneshotRun` with no host) starts the same run again once with the same message (`relaunchRun`), where it used to orphan the run and lose the prompt. A reattach marks the run's `sending` messages `delivered`: the turn runs on the server, which took the prompt. The launch prompt is sent with a client id every core can derive (`launchMessageIdFor(run.started_at, queued message id)`, `promptId` of the turn). At boot a server run whose launch message is still `sending` is checked against its session (`opencodePromptLanded`): the prompt is on the server, so the reattach marks it delivered; the session is there and the prompt is not (`absent`: the whole history was read), so the same message is sent again once into that session with the same id (`relaunchRun`); the server can't be read, so the reattach goes on as before. The server keeps client ids unique over all its sessions and answers a repeated one with 409, so a send that wrongly thought the prompt absent fails the run instead of starting a second turn. Residual window: a core that dies after the server created the session but before the run row got its id starts again in a NEW session, because the server accepts no client-chosen session id and the client has no verified way to list a task's root sessions (only `GET /api/session?parentID=`), and a title or an empty-session-in-this-directory match could adopt another task's session. A steer into a running server turn still has no row (the server's inbox holds it).
A task whose last turn is over but whose **background subagents still run** on the server (a held task after a restart or a hand-over) gets a lingering handle instead (`attachOpencodeServerLinger`): its child rows are synced from the server, child events, permissions and cards are served again, and they are not orphaned.
Rows that are `running`, or `orphaned` however long ago, make a task a boot linger candidate (`opencodeLingerCandidates`; no clock ends the following, P21): an orphan stops being a reason to listen only when its export reports an outcome or the server no longer lists the child.
If the session is active, the driver snapshots from the run's user message, re-lists pending permissions and forms (re-registering cards by id), and streams the rest into the same run.
If the session is idle, the run settles from the session's `outcome`.
The anchor is the run's own user message when its id is known; otherwise the first user or synthetic message after the last `idle` marker that is not newer than the turn's start, never a time window alone, which could settle this turn from the previous turn's outcome.
A server wake attaches the same way with `reason: "wake"` and mints a run with `origin: "agent"`, moving the card to Running; see [task-lifecycle.md](task-lifecycle.md).
A server-transport run has no host of its own: the turn lives on the harness's server, so the run row carries no `host_id` and `runs.tmux_session` is null.

**Breadcrumb.** Every turn's first status line is `opencode <M>.x · server=<agetor|shared|standalone|n/a> · model=<label> · effort=<id> · mode=<id>` (`formatOpencodeTurnBreadcrumb`).
A server-driver turn writes `server=agetor`; `parseOpencodeTurnBreadcrumb` reads it and the older values.
Reattach routes by it: `agetor` goes to the server reattach, `shared` and `standalone` to the one-shot host reattach of the `run` driver (`reattachOpencodeOnHost`), or, for a run an earlier build left in a terminal session, to the follower in `legacy-tmux/`.
That keeps a `run` turn that was in flight at an upgrade, or started under the kill switch, working.

### Cards

OpenCode's pending permission requests and question forms live on the server; agetor mirrors them as cards and re-registers each still-pending one after a restart (registration is idempotent per task and request or form id, so nothing is persisted).
Agetor never writes words of its own into an answer, with one exception: a single-choice question answered with an option and a note is sent as `Red. Notes: x` (`joinAnswerNote`).

A **permission card** is the fx permission card with `harness: "opencode"`.
It offers exactly OpenCode's three decisions: Allow once, Always allow (OpenCode's own `always`, stored by OpenCode in its own project state) and Reject.
Reject has an optional reason box.
**An empty Reject skips the action and the turn continues; a Reject with a reason also continues, and the model sees the reason** (owner decision R1).
OpenCode continues a rejected tool only when the reply carries a truthy `message`: an empty, null or omitted one is a decline that interrupts the whole turn (live-verified on 2.1.3, `docs/plans/opencode-server-driver-spikes.md`).
So the driver sends `message: " "` (`OPENCODE_EMPTY_REJECT_MESSAGE`, one space) for a Reject the user gave no reason for.
Apart from the `Notes:` join in a single-choice question answer, that single byte is the only machine-added text in any reply agetor sends; it carries no words, and the model sees nothing but the space ([pasted-content.md](pasted-content.md)); a typed reason is sent exactly as typed.
One reject also declines every other pending request of that session, and their cards close when OpenCode reports the replies.
The card, the CLI and the docs say that a Reject without a reason skips the action and the agent continues.
The driver's `onUserStop` hook fires only for a stop agetor did not issue: another OpenCode client interrupting the turn marks the run **cancelled**, so the task goes to Ready with no failure.
The reason is user text only, at most 4096 characters, and the route refuses one with any other option or on an fx card (400).
`cancel` is reserved for the internal Stop and delete sweep: the route answers an OpenCode card's `cancel` with a 400, because a card dropped by the user would leave the server blocked with nothing to answer.
Both routes are `app+cli`, so a CLI-token holder can answer these cards ([security.md](security.md)).

A **question card** is the shared ask card with `source: "opencode"`, shown in every mode.
Each question takes an option, typed free text, or both: a single choice with an option and text is sent as one typed answer, `Red. Notes: x` (`joinAnswerNote`; a multiple choice sends its values plus the text, with no `Notes:`), so the model sees `"Q"="Red. Notes: x"`. A question that takes no typed text shows no text box and refuses text with a 400. **Skip** carries an optional reason; a `message` without `skip` is a 400, like on the permission route.
An empty Skip is a reply with an empty answer, and the model continues without an answer.
A Skip with a reason dismisses the form with the user's words and the model continues.
A form that is not a question (an MCP elicitation) is left alone.

Routes: `POST /fx-permissions/:id/answer` (optional `message`) and `POST /ask-questions/:id/answer` (branches on `source`; labels map back to option values, `custom` is free text, `{ skip: true, message? }`).
No new route was added, so `ROUTE_POLICY` is unchanged.
A stale answer (the server answers 404 or 409: another reply got there first, or one Reject already declined the session's other requests and the user clicked a sibling's card before its `permission.replied` closed it, r3 Q1) closes the card without an error, and an answer the user gave gets a status line saying OpenCode had already settled the request or question, so it was not applied (`STALE_PERMISSION_ANSWER_STATUS`, `STALE_FORM_ANSWER_STATUS`; UI-only, never sent to the model).
A reply that fails for another reason re-raises the card from the server's list, until the third failed reply for that id (`REPLY_FAILURES_MAX`).
`cancelPendingForTask` sweeps both kinds on delete, archive and agent switch.
The webview helpers are `src/mainview/lib/opencode-interactions.ts`; the CLI side is below.

### Subagents (`opencode-subagents.ts`)

On the server driver a child session's events stream into its subagent tab **live**.
The hub reports `session.created{parentID}`; the driver calls `registerOpencodeChildSession` (a `subagents` row with `parentKind: "opencode_subagent"` and `sourcePath: "opencode-session:<child>"`, status `running`), maps the child's events through its own mapper into `ingestOpencodeChildChunks`, and settles the row on the child's own terminal (`settleOpencodeChild`).
There is no turn-end `session export` refresh for these turns.
The driver's hooks (`registerChild`, `ingestChildChunks`, `settleChild`) are synchronous and the database is not, so every subagent-row write and read of a task goes through one per-task queue in `opencode-subagents.ts` (`serial`): register, chunks and settle land in the order the driver reported them, and a read (`listOpenOpencodeChildSessions`) queued behind them sees them. A child's events are stored through `runs.appendEvents` (one transaction per batch of consecutive plain chunks; a `replace` chunk is flushed behind the batch before it) and sent live through the run's emit queue (`appendAndEmit`), in id order with every other event of the run. A queued step calls the `…Raw` functions, never an exported (queued) one.
The server outlives the turn, so a child still running when its turn ends is not dead: a background child keeps its row `running` until its own terminal, and a row left unfinished by a teardown goes `orphaned`, never `failed`.
After a resync, reattach or wake, `syncOpencodeChildFromServer` catches the row up from the server: it revives an `orphaned` row only when the server lists the child as active (a history alone proves nothing about now).
It settles a child for good, `cancelled` when agetor itself stopped it (`wasOpencodeChildStoppedByAgetor`) and `failed` otherwise, when the server answers 404 for it, or, for an `orphaned` row only, when the child has no `idle` tail and the server's active list positively leaves it out (its execution was cut off and nothing will finish it); a `running` row with no tail is left to the live stream, and an `orphaned` row stays orphaned only while that list cannot be read.
For an `orphaned` row the active list is read **before** the messages: OpenCode writes a child's `idle` record and drops it from the active list at the same instant (r3 Q11), so a child the list leaves out has its tail in the messages read after it, and a missing tail then proves it dead (read the other way round, a child that finished between the two reads would be settled `failed`); a row that turns `orphaned` while a pass runs gets one more pass with the list read first.
A turn that ended because the hub gave up on its server (its status line starts with `OPENCODE_SERVER_LOST_STATUS_PREFIX`) parks the task's `running` child rows `orphaned` (`orphanRunningOpencodeChildrenOfTask`), so they stop holding the task and the next turn does not adopt them as live.
Children whose row is already settled, or that the driver itself settled (their terminal reached it, or an earlier sync settled them), are not listed, synced or interrupted again, and they do not count toward the 50-session cap of a sync (`CHILD_SYNC_MAX`): only the children it actually follows do, so a task with many finished subagents still reaches its live one.
The settled rows come from one indexed query per pass (`listSettledOpencodeChildSessions`).
A child adopted from a subagent row or a listing (not launched by this turn, no live event yet) holds a turn lingering only once the server lists it as executing, or, when that list cannot be read, while it has an open card; until then it is followed for cards and Stop but holds nothing, and a spawn syncs such children in the background so a dead orphan's row gets settled; one whose row is still `running` and which the list positively leaves out is first parked `orphaned` on its own (`orphanOpencodeChild`, see Stop above), since the sync leaves a `running` row with no outcome as it is.
A session waiting on a permission or a question is listed as active like a working one (r3 Q10), so a carded child is never taken for dead.
OpenCode lists a session's children newest `time.updated` first and pages on that key, so a child updated while the pages are read can slip across a page boundary (r3 spike); when a listing runs past one page (200), the driver reads it once more and adds what is new.
`opencodeTurnOfRun(runId)` reads the run's breadcrumb to decide which rule applies.
When the root settles with a background child still running, the driver stays subscribed in a child-only mode (a lingering handle): it ingests and settles child events and serves child permissions and cards until every background child settles, `dispose()`, or the root's next `session.execution.started` (no clock ends it, P21), which the wake path then takes over.
Leaving for the next execution does not close the children's open cards: the next driver (a follow-up's, or a wake's, which starts from the hub's owned sessions) re-lists the server's requests, re-syncs the children, re-lists the sessions that sync newly found, and takes the same cards over, deduplicated by request and form id.
A driver whose card another driver of this module closed while it can still act (a re-list that no longer saw it, a settle, a linger leaving; such closes are noted) raises it again from the server's list; such a re-raise does not count toward the cap on failed replies (each close is a separate event, so it cannot loop on its own).
A close nobody noted is a Stop, delete, archive or pipeline-restart sweep (`cancelPendingForTask`), and that card stays closed.
A catch-up stops at the next execution of the root, so the next turn's events never land in the finished one.

## The `opencode run` driver (OpenCode 1.x, and the kill switch)

Each turn is `opencode run --format json --thinking [-m …] [--auto | --agent plan] [-s <session> | --title=<≤100 code points>] [--standalone]` owned by a `oneshot` host (`opencode-run.ts` with `oneshot-host.ts`; [agent-host.md](agent-host.md)), so a mid-turn run survives an agetor restart and the next core replays the host's log.
The prompt is delivered on **stdin**, never argv (a positional prompt is wrapped in literal quotes by the CLI).
The host's log is the output: `createOpencodeRunParser` runs `createOpencodeLineProcessor` → `mapOpencodeEvent` over every stdout and stderr line, and it is the one mapper for the real run and the fake driver.
Row ids are `opencode:<run id>:<record seq>:<index>` (a relaunched second attempt names its rows `opencode:<run id>:a2:<line>:<index>`).
There is no terminal event: the process's exit ends the turn (exit 0 is success unless an `error` event was seen; a Stop settles 130; a process killed by something else posts the “session ended unexpectedly” blocked status; a failure with no error line says `opencode: exited with code N`), and the session id `ses_…` is discovered from the stream and persisted as `runs.opencode_session_id`.

**Two CLI majors**, gated on the probed `--version` (`opencodeMajor`): v2 carries effort in the model id (`-m provider/model#variant`) and takes `--standalone`; v1 takes `-m id --variant v` and rejects `--standalone` (v2 rejects `--variant`), so `buildCommand` never mixes them.
The version arrives as `AgentRunOptions.cliVersion`, from `checkHarness` in `startTask` or `cachedCliVersion(harness)` (`agent-status.ts`, a 60 s memo; a failed re-probe returns the last version that binary reported, because `null` would read as v2 and hand a v1 install v2-only flags).

**Server option (retired).** `tasks.opencode_server` and `agent_profiles.opencode_server` (`shared|standalone`, migration 079) are kept for bundle and back-compat but the picker is gone from every surface and the server driver ignores them.
Routes (task create and PATCH, agent-profile routes, bundle import) still accept `opencodeServer`, validated as before, and store it; the server driver ignores it, and it is no longer part of a bound agent profile's locked fields (six remain), so old clients, bundles and scripts keep working.
Only the `run` driver on v2 (the kill switch, or a turn in flight at upgrade) still reads the stored value through `effectiveOpencodeServer({ mode, harnessHome, major })`: `null` on v1, always `standalone` when the harness has a `home` (the shared service binds a fixed port that HOME/XDG isolation cannot separate, so an additional account must never reach the first account's daemon), else the stored value.
The breadcrumb prints that truth.

**Modes on `run`**: `auto` → `--auto`, `plan` → `--agent plan` (read-only edits; shell still runs, permission asks rejected), `ask` → neither flag, so OpenCode rejects every ask.
**Resume** is `-s <ses_…>`; a v1 resume of an id OpenCode does not know prints “Session not found” and exits 1, so the driver posts the “couldn't resume” status line and starts one new host with the same argv minus `-s` plus `--title` and the same message id (never a loop: the second attempt is not relaunched).
**Stop** is the host's: SIGINT to the process group, SIGTERM after 5 s, SIGKILL after 10 s (`host/pipe-mode.ts`).
**Graceful drop** (delete, archive, agent switch) is `dropOneshotHost`, which stops the task's host; the orchestrator clears the turn queues before that awaited drop.
**Usage** rides `FX_USAGE_STATUS_PREFIX` (`opencodeUsagePayload`, cumulative per turn; v2 reconciles a short count against `session export` at exit 0, bounded at 10 s).
**Subagents** (`opencode_subagent` rows) are registered when the `subagent` (v2) or `task` (v1) tool result names a child, and the child's transcript is filled from `opencode session export <child>` at turn end (`opencodeDriverHooks().beforeSettle` → `refreshOpencodeSubagents({ final: true })`, awaited before `done` resolves).
No row is left `running` past that refresh: a complete child goes `completed` (or `failed`); an unfinished child goes `failed` on a v1 or Standalone turn and `orphaned` on a Shared v2 turn (the service may still run it).
An `orphaned` row is re-checked at later turn ends with no age limit (P21): it leaves that list only when its export reports an outcome or the server no longer lists the child.
Teardowns and the boot held-task sweep settle running rows themselves (`orphanRunningOpencodeSubagents`), and every settle fires `setOpencodeSubagentSettleHook` so a held task is released.
The `--title` value rides as one `--title=<t>` argv item, because v2's parser reads a dash-leading separate value as a flag.

## Shared by both drivers

**The orchestrator of a project** runs as the agent `project_lead`, defined in an `opencode.json` in its own folder, which holds what it may do and Agetor's MCP server. On 2.x the driver waits until the server has read the file and has that agent, and fails the turn otherwise (`awaitLeadSetup`) ([crew-lead.md](crew-lead.md#what-it-may-do)). The user's own MCP servers are named there too ([crew-lead.md](crew-lead.md#the-harnesss-own-mcp-servers)).

**The tools of a task** (its [browser](browser.md#agents), its project's [Git](crew-lead.md#acting-in-git)):

- **On 2.x** the driver adds an MCP server to the task's folder over the API (`PUT /api/mcp/{name}`, `setUpTools`), before the turn's prompt. OpenCode keeps it in memory only, until its server ends, so no file is written. The next turn finds it there; it is added again when Agetor's address, the token or the list of tools changed, or when it is not connected.
- OpenCode shows the servers of a folder to every session in it, and two tasks can share one. So the server is named after the task (`project_tools_<id>`), and the session's last rules deny `project_tools_*` and then allow its own. They come after the rule of Ask mode, so these tools raise no card. A session with no tools of ours gets the rule that denies while another task's are in its folder. Not kept apart: whatever another client starts in that folder.
- A server that does not connect within 10 seconds is said in the conversation, and the turn goes on without it.
- **On 1.x** a launch gets a settings file of its own, named in `OPENCODE_CONFIG` ([security.md](security.md#pipeline-mcp-endpoint)). OpenCode reads it besides the user's. A user who set that variable keeps it, and the task goes without the tools. So does one on OpenCode 2.x with `AGETOR_OPENCODE_TRANSPORT=run`.

**Models and effort.** The one curated row is the pinned **“OpenCode default”** sentinel `opencode-default` (`OPENCODE_DEFAULT_MODEL`, `DEFAULT_MODEL.opencode`): it carries no `/`, and means send no model and so no effort. A real model with a `null` or `"auto"` effort keeps the model and omits only the variant; `mergeModelOptions` rule 9 (`AgentOption.pinned`) always lists a pinned curated row first.
Discovery (`discoverOpencode`, `agent-discovery.ts`; per harness, 8 s budget) runs `models --standalone` and `api --standalone model.list` on v2 and `models --verbose` on v1.
Discovery and `session list` keep using `--standalone` on v2 (one-shot, no server). **A discovered entry with `efforts: []` means “no variants” (the effort picker collapses), whereas an absent `efforts` key means unknown (`[auto]`).**
**Provider-qualified labels**: OpenCode's two hosted providers serve the same models under the same names. `opencode/…` is **Zen** (pay-as-you-go balance; an empty one fails with `provider.quota` HTTP 402 “Insufficient account funds”) and `opencode-go/…` is the **Go subscription**. `disambiguateOpencodeLabels` appends ` (OpenCode Zen)` or ` (OpenCode Go)`, then ` (<id>)` if a label still collides. A 402 error line carries `opencodeQuotaHint` (status line only; `lastError` stays raw) only when the turn's model is a Zen one (`opencode/…`), or its provider is unknown and the error text names Zen: telling a Go or bring-your-own-key user to switch to Go would be wrong.
`supportedEfforts` keeps `auto` (“Model default”) ahead of the discovered variants.

**TODO tracker.** `todowrite` maps to a synthetic legacy-`TodoWrite` `tool_use` (`normalizeOpencodeTodos`). On v2 the tool only exists with `experimental.todo: true` in the user's own OpenCode config; owner decision G10: agetor injects no config and documents the requirement.

**Env and isolation.** `OPENCODE_DISABLE_AUTOUPDATE ??= "1"` on every spawn and probe. A harness with a `home` gets `HOME` and `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_CACHE_HOME` under it, so each harness has its own data dir and its own server. v1 and v2 cannot share one data dir: once v2 has created `opencode.db` in a home, every v1 command there fails with `Database is not empty and has no session table`, and the status probe then tells the user to give the v1 harness its own Home.
Install `brew install opencode` (v1: `npm i -g opencode-ai`). The status probe fills `HarnessStatus.notices` from a 60 s-cached `auth list` that never runs v2's service-starting non-standalone form.
An old `ses_…` id resumes on the agetor-owned server when its data dir is the same one the retired shared service used (same HOME/XDG); otherwise the not-found path above applies.

**CLI parity** (`src/cli`). `--opencode-server` is still accepted on `agetor add`, `agetor edit` and `agetor profile add|edit` and ignored, with a one-line stderr notice (`warnOpencodeServerFlagIgnored`); `agetor edit` and `agetor profile edit` with only that flag resolve the task or profile reference first, so a bad reference errors before the warning; it is gone from help and the add wizard, and `agetor show` and `agetor profile show` no longer print the server line.
`agetor answer <task-id>` handles the OpenCode cards: `--reason <text>` rides a Reject (and a `--skip`), `--skip` skips a question, the question picker has an “Other” row for free text, and a Reject with no reason prints that the action is skipped and the agent continues.
The picker's option values are indexes into the question's options, so no model-chosen option id can collide with the Other or Skip rows.
`agetor harness ls` prints `HarnessStatus.notices`; `agetor sessions` lists both Claude and OpenCode sessions and routes `ses_…` ids to the OpenCode import; `agetor start` refuses an imported session of either kind with the core's 409 copy.
Capability discovery (`commands.ts`, `ref-tree.ts`) reads user commands under `<home>/.config/opencode/command(s)`, user skills from `OPENCODE_USER_SKILL_DIRS`, project `.opencode/command(s)` and skills, and MCP servers from `opencode.json[c]` (v1 `mcp.<name>`, v2 `mcp.servers.<name>`; `enabled:false` omitted, no env or headers leaked).

**Ships disabled, then auto-enables once its CLI is found** (the rule in [harnesses.md](harnesses.md)).

## Test seams

**Unit tests never run the real binary** (it writes into `$HOME` on every call): `src/test-preload.ts`, registered in `bunfig.toml`, defaults `AGETOR_OPENCODE_BIN` to a nonexistent path, so a test that needs OpenCode plants a stub and sets it explicitly.

- **Fake server.** `src/bun/fixtures/opencode/fake-serve.ts` is a Bun implementation of the `/api` subset the driver uses (Basic auth, global SSE, sessions in memory). `stub-opencode.sh` is an `opencode` stand-in for `AGETOR_OPENCODE_BIN`: `--version` prints `opencode v2.1.3`, `serve …` execs the fake server, `models`, `api --standalone model.list` and `auth list` answer canned data. The scenario is chosen by a marker in the prompt text: `__agetor_fake_oc_steer__`, `_permission__`, `_question__`, `_subagent__`, `_wake__`, `_error__` (402), `_slow__` (runs until interrupted), `_stuck__` (like slow, but the interrupt answers `{interrupted:true}` and ends nothing: the “didn't confirm the stop” path), `_bgslow__` (a background child and the parent both run until interrupted, so a child interrupted mid-execution enqueues its “cancelled” item on a busy parent), `_todo__`, `_retry__`, `_files__`, `_tool__`; no marker is one `ACK: <prompt>` step. Env knobs: `FAKE_OC_SPEED` (delay multiplier), `FAKE_OC_HEARTBEAT_MS`, `FAKE_OC_STATE_FILE` (persist sessions across a server restart), `FAKE_OC_QUOTA_MODELS`, `FAKE_OC_VERSION`, `FAKE_OC_INTERRUPT_DELAY_MS` (the interrupt route waits this long before it acts and answers); `FAKE_OC_BUN` (documented in `stub-opencode.sh`) names the `bun` the stub execs when `bun` is not on `PATH`. The fake follows the r3 inbox facts (an interrupted execution parks undelivered items; `GET`/`DELETE …/inbox`; a prompt with `resume: false` only waits in the inbox until a re-post of its id starts it), lists a session waiting on a card as running in `/api/session/active`, and follows a one-session-only Reject, `GET …/permission/{id}` (404 once settled) and the `time.updated` keyset cursor of the children listing.
- **`AGETOR_OPENCODE_SERVER_HOST=direct`.** Hosts the server as a `coreSpawn` child of the core (stdout and stderr to a private log file) instead of an agent host. It is for unit and e2e tests that must not start host processes, is not a user setting, and nothing in a release flow sets it. It is honored only under `NODE_ENV=test` (every `bun test` run) or when the e2e backend sets `AGETOR_E2E_OPENCODE_DIRECT_HOST=1` (that backend does not run under `NODE_ENV=test`); in any other process it is ignored, so a stray value in a packaged build cannot move the server out of its host. A state file with neither a host nor a `tmuxSession` is read only under it, and adopted only when its host pid is a live child this process spawned; any other such file is not trusted: it is never adopted and its pid is never signalled, and it is kept while that pid is alive (it may be an earlier core's server, and the file holds the only copy of its password) and removed through the guarded remove once the pid is dead (or it names none).
- **`AGETOR_OPENCODE_DRIVER=fake`** answers in-process, bypassing the agent host and the real CLI, for the `run` driver and v1 paths: `makeFakeOpencodeAgent` feeds canned v2 NDJSON through the real `createOpencodeLineProcessor`; markers `__agetor_fake_opencode_subagent__` (the child id `ses_fakechild<id8>` is served by `runOpencodeExport`'s fake branch), `__agetor_fake_opencode_error__`, `__agetor_fake_opencode_resume_fail__`; `kill()` resolves 130.
- **`AGETOR_OPENCODE_TRANSPORT=run`** is also the way a test forces the `run` driver on a v2 stub.
- Other env: `AGETOR_OPENCODE_BIN`, `AGETOR_OPENCODE_ARGS` (spliced after the built-in flags), `AGETOR_HARNESS_AUTO_ENABLE`.

The driver, hub and manager run for real in unit and e2e tests against the fake server; only the OpenCode binary is stood in for (and, under the `direct` seam, the agent host).
