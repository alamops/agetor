# QA: the agent host in a packaged app (K6, K7, K8, K9, K12, terminal tab)

One script drives these checks: `bun scripts/qa/packaged-host.ts <case>`. It starts real tasks on the
test stubs, does the step of the case (quit the app, Force Quit it, stop the job through launchd, open
the app over the background core, update from one canary build to the next, stop everything and quit),
compares what it sees with the expectations below, and saves logs, timings and a screenshot.

Context: [`docs/architecture/always-on-host.md`](../architecture/always-on-host.md) (the background
core, the handover, the login item), `docs/specs/session-survival.md` (the kill tests K1 to K13) and
`docs/plans/agent-host-claude-sdk.md` (task T32, and section 2.4 on what a run may touch).
Hand-run checks of the login item itself stay in [`always-on-host-qa.md`](always-on-host-qa.md).

## Safety rules (the script enforces these)

- Nothing here signs for release, notarises, publishes or touches `~/.agetor`. A QA canary build is
  signed with this machine's own identity and is **not notarised**; `build` drops every Apple,
  GitHub and key-helper-profile variable from the environment of the build.
- A packaged run uses a **canary** build only: data in `~/.agetor-dev`, port 4318, launchd label
  `sh.alamops.agetor.canary.daemon`. A stable build, or a build whose `version.json` says anything
  but `canary`, is skipped. A port 4318 that already answers is skipped, never taken over.
- A process is signalled only by a pid this run started, or a pid recorded from a host state file
  of one of this run's own tasks. A recorded pid needs a recorded, non-empty start time, and the
  process table must show that same pid with that same start time immediately before the signal; a
  state file without a start time, a vanished process, a failed lookup or a reused pid signals
  nothing. Force Quit ends only processes that are in the live table, and only when the launcher
  still has the start time read right after this run spawned it; a launcher that exited earlier
  (its pid maybe reused by another program) yields no target. A process this run spawned itself and
  still holds the handle of is ended through that handle. Nothing is killed by name or by pattern.
- The source target uses a temp folder and a free port. Nothing in it reaches the real user data.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | every case that ran passed every check |
| 1 | a check failed, or a case threw before it finished (a failure outranks a skip) |
| 2 | bad usage (unknown command, option or value) |
| 3 | at least one step could not run on this machine and none failed |

A step that cannot run prints one line `SKIPPED: <case>[ [variant]]: <exact reason>` and counts for exit
3. A skip is never a pass. Reasons include: wrong OS (K7 is macOS only), no `--app`, an app that is not
a canary, an app that is not signed or sits outside `/Applications` and `~/Applications` (both only where background mode is needed),
`launchctl` missing, no update artifacts, build A not pointed at the local update server, build B
equal to build A, a busy port, and Windows for the source target.

## Commands and options

```
bun scripts/qa/packaged-host.ts --help
bun scripts/qa/packaged-host.ts <k6|k7|k8|k9|k12|terminal|all> [options]
bun scripts/qa/packaged-host.ts build [options]
```

`--help` lists every option. The ones you use most:

| Option | Meaning |
|---|---|
| `--target packaged\|source` | `packaged` (default) drives a canary app; `source` drives a headless core of this checkout and emulates quit, handover and Stop all |
| `--app <path>` | macOS: the canary `.app`. Windows: `Agetor-Setup.zip` (installed by the case) or an installed `launcher.exe` |
| `--update-dir`, `--update-port` | K9: build B's update artifacts and the port of the local server (default 4399) |
| `--background on\|off\|both`, `--quit quit\|force\|both` | K6 variants (default: all four) |
| `--tasks`, `--turn-ms`, `--close-limit-ms` | K12 task count (10) and limit (20000 ms); how long the stub's turn takes |
| `--artifacts <dir>` | where evidence goes (default `<repo>/artifacts/qa/packaged-host`, under the folder `scripts/artifacts-dir.ts` names) |
| `--dry-run` | print what would run, or why it would be skipped; start nothing |
| `--keep` | keep the temp work folder |

## Evidence

Each case variant writes `<artifacts>/<UTC stamp>-<platform>-<case>[-<variant>]/`:

- `result.json` (verdict, reason, timings, every check), `summary.txt` (the checks as lines)
- `logs/steps.log` (every step with its time), `claude-stub.log` (argv, input and output lines of the
  stub), `notifier.log` (the recording notifier, when it saw the settling core), `daemon.log.tail`,
  `core.log(.tail)`, and the logs of this run's hosts
- `screenshots/*.png`: `screencapture` on macOS, PowerShell on Windows. Where none can be taken the
  run prints `screenshot not available: <reason>` (the source target has no window; a runner without
  a display; a missing tool) and writes no fake file.

## How the cases read the definitions

The K list is short and some entries can be read two ways. The reading taken, and why:

- **"Quit"** (K6) is the app's own quit with tasks kept: `POST /app/force-quit {tasks:"keep"}`, which is
  the same code path as the Quit menu item without a window to click (`tasks` is required: `"keep"` or
  `"stop"`, [always-on-host.md](../architecture/always-on-host.md)).
  **"Force Quit"** is SIGKILL of the launcher and of the processes below it that are not a host or a
  host's agent (the host is detached on purpose, so it is the thing that must survive). The pids come
  from the process table of the launcher this run started.
- **Folder trust.** Claude on an agent host asks once per folder before it starts there (a pending
  card with a "Trust" row). The script's workspace folders are made by the run itself, so it answers
  that card with "Trust" (never "Don't trust") and notes it in `steps.log`. The "Waiting on you"
  notification that card raises is not counted as the end-of-turn notification.
- **"Background mode on / off"** is `POST /background` and the login item's registration. On needs a
  signed canary build in `/Applications` or `~/Applications` (the only place `SMAppService` registers
  from); off is the default.
- **"The turn continues"** is: the same run (one run id, status `running` or `succeeded`, never
  failed or orphaned), the same host id and the same host process, the agent started once (the stub
  log has one launch for the task, not two), the message handed to the agent once, the run ended
  exactly once (one `exit:` event), and one notification. Where no recording notifier is on the core
  that settles the run (a background core posts through the real notifier), the notification check
  is **not measured** and is left out, never counted as a pass.
- **K7** is `launchctl bootout gui/<uid>/sh.alamops.agetor.canary.daemon` of the background core's
  job, not killing the core by pid: launchd stopping the job is what the user's Mac does at log-out
  or when the item is switched off, and the host lives in its own session so it must survive it. The
  script refuses to run `bootout` when the registered label is not the canary one.
- **K8 "handover"** is the app opening while the background core holds a running turn: the app takes
  the port over (`launchedBy` of the creds goes from `login-item` to none) and the background core
  parks. The source target emulates it as "core A is asked to hand off (`POST /daemon/shutdown
  {mode:"handoff"}`, the request the app sends), core B starts on the same data folder and port": it
  tests the re-attach of a new core to the old host, not the app.
- **K9 "update from build A to build B"** is the app's own updater against a local web server: build
  A looks for updates at `http://127.0.0.1:<update-port>` (baked in at build time, canary only), the
  script serves build B's `canary-<os>-<arch>-update.json` and `.tar.zst`, the case calls
  `/updates/check` then `/updates/apply` mid-turn, and the relaunched app is a new core on the old
  host. A case that finds build A not pointed at the local server, or B with the same hash as A, is
  skipped with that reason. On Windows an unrelated `bun.exe` runs during the update (T86) and the
  default is background mode on (T13); on macOS the default is off. With `--codex-task` a Codex stub
  task also runs on a `oneshot` host and must be running afterwards.
- **K12** is Stop all and quit with ten tasks that never finish (`__stub_hang__`): the app closes
  within `--close-limit-ms` (20 s), no recorded host or agent process is left once a stopped host
  has had its own stop sequence (`hostStopBudgetMs`: the interrupt's deadline, the interrupted
  turn's settle, the agent's `stdinCloseGraceMs` after the session closes, two SIGTERM waits, the
  pipe drain and exit flush, plus 3 s; about 12.5 s on the source target, whose hosts run on short
  clocks, and 24.5 s packaged), and after reopening no run is `running`. Stop all sends `stop` to
  every host and quits without waiting for them to exit, and a stopped agent, like a real `claude`,
  does not leave on stdin EOF by itself, so a host is still there for about 2.5 s after the core on
  the source target: the check polls until every recorded process is gone and notes how long it
  took. The source target's Stop all is the headless core's own, `POST /daemon/shutdown
  {mode:"stop", stopTasks:true}` (`agetor daemon stop --stop-tasks`), which runs the same
  `stopAllOnQuit` as the app's quit dialog; cancelling each run and quitting with "keep" would not
  be the same step, since that quit leaves an idle Claude host running by design.
- **Terminal tab** is an in-app terminal beside a running turn: a command is typed over the tab's
  WebSocket and its output seen (the probe's output is not in its own text, so the tty echo cannot
  pass for it), the tab is resized (`stty size`, POSIX only), a second tab is opened and closed
  without touching the first or the turn, and the app quits with a tab open. After reopening no tab
  survives (a tab is the core's own child) and the turn continued as above.

## What each case asserts

| Case | Step | Asserts |
|---|---|---|
| K6 | quit or Force Quit with a turn running, background off and on (four variants) | the app is gone; background off: nothing answers on the port; background on: the login item's core serves and the run is still `running`; after reopening the turn continues |
| K7 | `launchctl bootout` of the canary job with the app closed | the job is gone and nothing answers; the host and agent are alive; after reopening the turn continues |
| K8 | open the app over a background core holding the turn | the app owns the port; the background core is `parked`; the turn continues |
| K9 | update A to B mid-turn through the local server | the bundle hash on disk is B's; a different core pid serves; the turn continues on the old host (and the Codex task, if asked) |
| K12 | Stop all and quit with ten hanging tasks | closes within the limit; no host or agent process left; no run `running` on reopening |
| terminal | tab used, resized, closed, left open at quit | see above; the turn continues |

Every case ends with a cleanup that stops this run's tasks through the API (with the CLI token),
then looks for any recorded process still alive and reports it as a failed `cleanup:` check. A leak
is a failure, not a silent kill by pattern.

## Running by hand

### Cases that need no packaged build (this checkout, any macOS or Linux machine with bun)

```bash
bun scripts/qa/packaged-host.ts k6 --target source        # background off, quit and force
bun scripts/qa/packaged-host.ts k8 --target source        # emulated handoff
bun scripts/qa/packaged-host.ts k12 --target source
bun scripts/qa/packaged-host.ts terminal --target source
bun scripts/qa/packaged-host.ts all --target source       # runs those and reports K7 and K9 as skipped (exit 3)
```

Use `--turn-ms 20000` for a quick run. This is not packaged evidence: there is no window, no login
item, no updater, and "quit" is the core's own shutdown.

### macOS: a canary build

1. Needs a `Developer ID Application` identity in the keychain (or `ELECTROBUN_DEVELOPER_ID`).
2. `bun scripts/qa/packaged-host.ts build` makes build A (update address
   `http://127.0.0.1:4399`, canary only) and build B, signs both with that identity, does not notarise,
   and prints the exact `k9` command. It is **skipped** here: `electrobun.config.ts` hard-codes
   `notarize: true`, so Electrobun exits 1 without Apple credentials, and this run must never
   notarise. Until a canary-only skip exists (see Known gaps) build by hand as in
   `always-on-host-qa.md` and set `AGETOR_UPDATE_BASE_URL=http://127.0.0.1:4399` for build A.
3. Copy the canary `.app` to `~/Applications`, close every Agetor canary, then:

```bash
bun scripts/qa/packaged-host.ts k6 --app ~/Applications/Agetor-canary.app
bun scripts/qa/packaged-host.ts k7 --app ~/Applications/Agetor-canary.app
bun scripts/qa/packaged-host.ts k8 --app ~/Applications/Agetor-canary.app
bun scripts/qa/packaged-host.ts k12 --app ~/Applications/Agetor-canary.app
bun scripts/qa/packaged-host.ts terminal --app ~/Applications/Agetor-canary.app
bun scripts/qa/packaged-host.ts k9 --app <build A .app> --update-dir <build B artifacts> --update-port 4399
```

K9 runs from a copy of build A (the update replaces the bundle), never from the build you pass.

### Windows

Build the canary installer (`bun run build:win:canary`), then, from PowerShell:

```powershell
bun scripts/qa/packaged-host.ts k6 --app .\artifacts-win\canary-win-x64-Agetor-Setup.zip
bun scripts/qa/packaged-host.ts k9 --app <build A zip> --update-dir <build B artifacts> --update-port 4399
```

The zip is extracted and its console installer run, and the launcher is
`%LOCALAPPDATA%\sh.alamops.agetor\canary\app\bin\launcher.exe`. K7 is skipped (launchd). The stub is
reached through a generated `.cmd` shim because Windows has no shebangs.

## In CI

`.github/workflows/packaged-host.yml` runs on `workflow_dispatch` and on pull requests that touch the
host, the updater, the background code, the packaging scripts or this script. It uses no secrets.

- **macos-15**: the script's tests, `--help`, then `k6`, `k8`, `k12` and `terminal` with
  `--target source` (these must pass), then `all` in packaged mode, which skips everything (no
  build on a runner) and exits 3. The job accepts 3 and fails on any other non-zero code.
- **windows-latest**: the tests, `--help` and every case, each ending in a skip.
- Both upload their evidence folder as an artifact.

A hosted runner has no signing identity and no notarisation, so the packaged cases only run on a
machine that has the build. The hosted run keeps the argument parsing, the skip logic and the
source-target flows from rotting.

## Known gaps

- No packaged case has run on a machine for this change; the macOS packaged flows and the
  whole Windows path are written against the code and the specs but unverified. What ran for real is
  listed in the task report.
- `--codex-task` in K9 starts a Codex stub task through `codex exec` on a `oneshot` host; like every
  packaged flow here it has not been run on a machine.
- `electrobun.config.ts` needs a canary-only way to skip `notarize` before `build` can run unattended.
- The notification count is measured only where the notifier stub is on the settling core, so it is
  absent for the background-core variants.
- The source target runs on macOS and Linux only; on Windows the stub's shebang does not run.
- The screenshot is the whole primary screen; a runner without a display gets the "not available" line.
