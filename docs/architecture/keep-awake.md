# Keep awake

Agetor holds the operating system's sleep assertion while it is working, so a laptop cannot idle-suspend in the middle of an agent turn (a Claude Code turn resumed from sleep reports `Your computer went to sleep mid-response`). The feature is best-effort: if no platform tool can be found, or a spawn fails, the core logs once and boots normally.

Code: [`src/bun/keep-awake.ts`](../../src/bun/keep-awake.ts) (the controller and per-OS commands), [`src/shared/keep-awake.ts`](../../src/shared/keep-awake.ts) (the preference, parser and picker options), the boot wiring in [`index.ts`](../../src/bun/index.ts) and [`headless.ts`](../../src/bun/headless.ts), and the [`SettingsDialog`](../../src/mainview/components/settings/SettingsDialog.tsx) General page.

## Preference

`keepAwake` in the generic preferences table, written through `PUT /preferences/keepAwake`:

| Value | Desktop app | Headless / background core |
|---|---|---|
| `app` (default) | holds from boot to quit | holds only while agent work is active |
| `tasks` | holds only while agent work is active | same |
| `off` | never | never |

The old boolean spellings are accepted by the parser (`"true"` reads as `app`, `"false"` as `off`), and a missing or unknown value resolves to the default. The route normalizes what it stores, so a hand-written or older row cannot pin the machine awake forever by accident. A write applies immediately: `applyKeepAwakePreferenceWrite` updates the live controller, no relaunch.

The Settings picker labels the three values "While Agetor is open", "While tasks are running" and "Off". The default is deliberately the literal reading of "never sleep if Agetor is running" for the desktop app, while a headless core — above all the login-item background host — is capped to active work so it cannot keep a laptop awake for days merely because it exists. The screen may still turn off on every platform; only system sleep is held.

## What counts as agent work

- The desktop app in `app` mode holds unconditionally for the life of the process.
- Every other case holds while `activeRunCount() > 0 || launchesInFlight() > 0` in the orchestrator: registered runs, reattached runs, and launches that hold a start claim or are still pasting/confirming a claude boot. A claude run kept open only by background subagents is in `active` until it settles, so it counts.
- Boot reattach calls `registerActiveRun` before `markBootReady()`, so a headless core that starts with a live run holds the assertion from its first reconcile.
- The headless controller re-reads that state on every reconcile (the global lifecycle stream plus a 30 s watchdog), so a missed event cannot leave a stale holder; the app controller's watchdog re-arms a helper that died.

## Per-OS helper

One child process per core; nothing else in the codebase may spawn a sleep inhibitor.

| OS | Command | Held for | Released by |
|---|---|---|---|
| macOS | `/usr/bin/caffeinate -i -s -w <core pid>` | idle sleep (`-i`, also on battery) and system sleep on AC (`-s`); display sleep stays allowed | `-w` on core exit; `kill` (with the stdin pipe ended) on preference/stop |
| Linux / other unix | `systemd-inhibit --what=idle:sleep --who=Agetor --why=… --mode=block sh -c 'read -r _'` | idle and sleep | `read` returns on stdin EOF when the core exits or the pipe is ended; `systemd-inhibit` then drops the inhibitor. Fallback: `caffeinate -i -w <pid>`; no tool → log once and skip |
| Windows | in-box `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -EncodedCommand …` (fixed path, no `.ps1` on disk) running `SetThreadExecutionState(ES_CONTINUOUS \| ES_SYSTEM_REQUIRED)` in a loop | system idle sleep | the loop checks the core pid every 30 s; killed on stop. ES_CONTINUOUS is per-thread and clears when the helper process ends |

Every helper also self-terminates if the core dies without running its shutdown path: caffeinate waits on the pid, the Linux command reads the stdin pipe the OS closes with the core, and the Windows loop checks the pid. `stopKeepAwake()` is called from the desktop app's `process.on("exit")` and the headless `shutdown()`, and the spawn goes through `coreSpawn` (scrubbed env, disclaim helper on macOS).

A helper that exits on its own is forgotten; the watchdog re-arms it if the state still wants it. The child and its stdin pipe are both `unref()`'d so neither can keep a process alive (the headless daemon's idle exit must stay reachable).

## Failure behavior

`buildKeepAwakeCommand` returns null when the platform has no tool (`which` misses); the controller logs one line naming the reason and keeps reconciling. A spawn that throws (a missing PowerShell, resource exhaustion) is caught and logged once per distinct reason. No keep-awake failure ever fails boot or blocks a route. Nothing in the feature reads or writes agent data; the preference is an ordinary opaque row except for its normalization.

## Tests

`src/bun/keep-awake.test.ts` covers the parser, every command branch, both roles, preference changes, activation, unavailable tools, throwing spawns and the singleton wiring, with a fake spawn — no test starts a real sleep inhibitor.
