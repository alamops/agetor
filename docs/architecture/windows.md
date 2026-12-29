# Windows support

Agetor runs on Windows 10/11 x64 from the same source tree as macOS. Everything
below is implemented unless a section says otherwise; the release pipeline is
`bun run build:win` + `bun run build:cli`, which stage assets in `artifacts-win/`
so a Windows and a macOS build of one checkout never overwrite each other.

## Build and release

- `bun run build:win` vendors the platform-neutral helpers, runs Vite and
  Electrobun, and stages the single-file GUI `Agetor.exe`, the self-extracting
  installer zip (`stable-win-x64-Agetor-Setup*.zip`), the updater bundle
  (`stable-win-x64-Agetor.tar.zst`) and `stable-win-x64-update.json`. It fails
  loudly if the updater tarball is missing, because Windows auto-update would
  otherwise 404.
- **`Agetor.exe` is the primary download.** It is a GUI WinExe with the inner
  extractor, app archive and metadata embedded; double-clicking installs and
  launches the app with no console and no adjacent files.
- The zip's `Agetor-Setup.exe` is the same GUI wrapper with the payload beside
  it in `.installer/`; both wrappers are `scripts/windows-installer-gui.cs`,
  compiled by the in-box `csc.exe`. Electrobun's console extractor runs hidden.
- `bun run build:cli` cross-compiles the standalone **CLI** for the host target
  (`artifacts-win/agetor-cli-windows-x64.exe` on Windows,
  `artifacts/agetor-arm64` on macOS). Every target also stages the
  `core-worker.js` SQLite worker plus its checksum (a compiled Bun `Worker`
  needs a real file beside the exe), installed by `install.ps1`/`install.sh` as
  `agetor-core-worker.js`. The installers verify both hashes.
- `bun scripts/upload-release.ts` publishes the assets to the release for
  `package.json`'s version. It replaces only the asset names present in this
  build, so adding the Windows assets to a release that already carries the
  macOS DMG/tarball leaves those in place. It removes the retired
  `agetor-windows-x64.exe` CLI name when publishing the renamed CLI.
- `.github/workflows/release-windows.yml` runs that pipeline on
  `windows-latest` with the workflow's `GITHUB_TOKEN`. The build is unsigned
  (SmartScreen prompts once on first install). It runs from
  `workflow_dispatch` or from a throwaway `windows-build-*` tag push (for
  environments that have git push access but no API token); it always
  publishes to `v<package.json version>`.
- **Published:** `v1.2.4` now carries `Agetor.exe`, the GUI installer zip,
  `stable-win-x64-Agetor.tar.zst`, `stable-win-x64-update.json`,
  `agetor-cli-windows-x64.exe` (+ SHA-256), `core-worker.js` (+ SHA-256) and
  `install.ps1`, alongside the existing macOS DMG/updater assets.

### Releasing every platform

`bun run release` is the one-command flow on macOS:

```bash
bun run release                                    # default: macOS + Windows + Linux
bun run release --platforms macOS,windows          # macOS and Windows only
bun run release --platforms macOS                  # macOS only
bun run release --platforms windows                # trigger the Windows workflow only
AGETOR_RELEASE_WINDOWS=0 bun run release           # everything but Windows
```

With Windows selected on macOS, the script builds/uploads the macOS assets,
pushes `v<version>`, then pushes `windows-build-<version>`; the Release
Windows workflow builds/uploads the Windows assets to the same release (Linux
works the same way with `linux-build-<version>`, [linux.md](linux.md)). The
handed-off halves are asynchronous: the command returns once the workflows are
queued.

On a Windows host, `bun run release` builds/uploads Windows and hands Linux
off; the macOS half is skipped with a warning. `--platforms macOS` on Windows
is refused; signing/notarization cannot be cross-built.

### Building from macOS

The **desktop installer/updater cannot be built from macOS** with stock
Electrobun: `runBuild` targets the host (`currentTarget = { os: OS, arch: ARCH }`),
so it would emit a macOS app. Use a Windows machine/VM or the
`Release Windows` workflow (windows-latest). `bun run build:win` now refuses a
non-Windows host with that explanation.

The **standalone CLI can be cross-built** because Bun compiles every target
from every host:

```bash
bun run build:cli:win   # --target=bun-windows-x64
```

On macOS this writes `artifacts/agetor-cli-windows-x64.exe`,
`artifacts/core-worker.js`, their `.sha256` sidecars and `install.ps1`; copy
them beside the Windows installer assets before `upload-release.ts`. The CLI
still needs to be smoke-tested on Windows (it is a PE executable).


## Process and command layer

- `src/bun/platform.ts` centralizes the host differences: PATH separator, home
  directory, the default interactive shell (`cmd.exe` with no `-l`), the
  non-interactive shell envelope, Windows argv quoting, and executable-name
  lookup (`.exe`/`.cmd`/`.bat`).
- `src/bun/windows-command.ts` resolves npm/bun `.cmd` shims to the real
  target (an adjacent `.exe`, or `node <package>/cli.js`) instead of passing a
  prompt through cmd.exe, which rejects arguments that contain cmd
  metacharacters. `core-spawn.ts` applies it to every spawn.
- There is no capture helper any more: `capture-command.ts` and
  `run-capture.ts`, which wrote an agent's stdout, stderr and exit code into a
  directory for the terminal-multiplexer drivers, are gone. A one-shot host
  reads the agent's output and exit code itself and records them in its log
  ([agent-host.md](agent-host.md)).
- Every spawn still goes through `coreSpawn`, and the `src/bun/platform.ts`
  helpers keep the POSIX paths unchanged.

## The Windows agent host

Agents run under an agent host on Windows exactly as on macOS: the contract (modes, files, replay,
reconnect) is [agent-host.md](agent-host.md). There is no tmux, no psmux and no terminal
multiplexer on Windows any more. What differs on Windows:

- **The runtime copy.** Electrobun's updater waits while programs run from the app folder and then deletes
  it, and Windows cannot delete a folder that holds a running program. So a host never runs from the
  app folder and is never named `bun.exe`: `launchHost` runs it from a copy of the runtime,
  `<dataDir>/host-runtime/<build>-<runtime>/agetor-host.exe` (`src/bun/host/runtime-copy.ts`;
  `<build>` is the build id of the code that starts it, `<runtime>` 8 hex characters of a hash of the
  source runtime's size and modification time, so the app's `bun.exe` and the compiled `agetor.exe` of one
  build get different folders and a copy a running host holds open is never written over). The copy is
  asynchronous (about 100 MB, scanned by Defender as it is written), goes to a temporary name and is
  renamed, and a copy that already has the right size is reused; when the rename is refused because another core made the same copy first (a host holds it open) and a copy of the right size is there, that copy is used. The bundled host script (`agent-host.js`) is copied the same way (`prepareHostScript`) into the same folder and run from there, so nothing the host runs stays open in the app folder. A failure is a
  `HostRuntimeCopyError` and the agent is not started. The host's working directory is the data folder.
  On other platforms nothing is copied. Boot reconciliation (`reconcileOrphans`) calls `pruneStaleHostRuntimes` (`host/launcher.ts`,
  not awaited) after the hosts are reconciled: it removes the copies this core would not launch from, and a
  copy a running host holds open cannot be deleted, so it stays and is tried again at the next boot. The folder it keeps is left untouched, temporary files included: a `.agetor-host-*.tmp` there is a launch of this build mid-copy (the prune runs beside the launches the boot queue sweep starts), so a file left by a killed launch waits until a later build removes the folder.
- **The transport is loopback TCP, not a named pipe.** `defaultTransport()` (`host/paths.ts`) answers `tcp`
  on `win32` and `unix` elsewhere. A Windows host listens on `127.0.0.1` with an ephemeral port
  (`socket-server.ts`) and records the endpoint in its state file `<id>.json`; there is no `<id>.sock`.
  Windows reports no owner or mode bits for files, so the 0700/0600 checks are skipped there. What keeps
  another program on the machine out is the per-host key: the connection must open with a `hello` carrying
  the key from `<id>.json`, and a connection that has not said hello is limited to a small line, a short time and a
  capped number of slots (the oldest unauthenticated connection is dropped for a new one).
- **The Electrobun updater patch.** `patches/electrobun@1.18.1.patch` replaces the update script's wait for
  any `bun.exe` on the machine (with no limit) with a wait for programs whose executable path is inside the app's
  own folder (a PowerShell check, falling back to a wait for `launcher.exe` by name only (not this app's `bun.exe` or helpers) when the check cannot run, and
  giving up after 180 checks). A developer's own `bun.exe`, a host in the data folder and the data folder's
  runtime copy never block an update. The patch carries the marker `agetor-update-wait-by-app-folder`.
- **The supervisor and its core are stopped before an update.** The background supervisor is a `bun.exe` in the app folder,
  so before `applyUpdate()` hands over to the installer the app asks it to stop (its core goes with it), waits a bounded
  time and leaves a marker; the new app starts the supervisor again when the background option is still on
  ([always-on-host.md](always-on-host.md), the Windows paragraph). The agents are not stopped: an update never asks about tasks.
- **The pinned Bun.** The Windows app bundles Bun `WINDOWS_BUN_VERSION` (`scripts/build-channel.ts`, 1.4.5 today, never
  older than `MIN_WINDOWS_BUN_VERSION`, 1.3.14), set as `bunVersion` in `electrobun.config.ts` through `bunVersionFor`.
  `ci.yml` and `release-windows.yml` set up the same Bun, and the Windows job of `ci.yml` fails when its Bun differs from the pinned one.
  macOS keeps Electrobun's own Bun.
- **Bundle contents.** The Windows app folder holds `Resources/app/daemon/agent-host.js` beside the other daemon bundles
  (built by `scripts/build-daemon-bundle.ts`). It holds no `tmux.exe`, `psmux`, `terminfo` database or
  `run-capture` helper; nothing downloads or stages them (`scripts/fetch-tmux.ts` is gone).
  `bun scripts/verify-release.ts --windows-layout <app folder> [--channel stable|canary]` checks a built app
  folder: the bundled Bun version (`Resources/build.json`) equals the pin and is not below the minimum, `bin/bun.exe`
  exists, the main bundle carries the patched update script (marker present, fallback line present, the stock
  `IMAGENAME eq bun.exe` wait absent), `daemon/agent-host.js` exists, the update address
  (`Resources/version.json`) is the release address on a stable build, and **no file or folder named
  `tmux`, `psmux`, `pmux` (with or without `.exe`), `tmux-*`, `*.terminfo`, `terminfo` or `license-ncurses*` is
  anywhere in the tree** (`verifyNoMultiplexer`, which fails closed when the folder is missing). The macOS release
  verification runs the same multiplexer and update-script checks on the inner bundle. Electrobun deletes the app
  folder once it has packed it, so `release-windows.yml` unpacks the updater bundle
  (`artifacts-win/stable-win-x64-Agetor.tar.zst`) after the build and runs `--windows-layout` on the one folder inside it;
  run it by hand on any built or unpacked app folder.
- **A task an earlier build left in psmux** is followed by `src/bun/legacy-tmux/`, which reads its files and
  the process table and never starts a multiplexer ([agent-host.md](agent-host.md#legacy-tmux-sessions)). Its
  Windows paths follow the plan and a fake process table; no psmux session has been run against them.

## Terminals, window chrome and notifications

- The in-app task terminal is unchanged: it is a Bun `terminal` PTY (ConPTY on
  Windows) driven by `terminals.ts`, and `defaultTerminalShellArgv()` picks
  `cmd.exe` (or `%COMSPEC%`) with no login flag. It has nothing to do with the agent host.
- The main window is frameless on Windows (`titleBarStyle: "hidden"`, which Electrobun 1.18.1 creates as a
  bare `WS_POPUP`: no caption and no resize borders); the
  renderer draws the minimize/maximize/close controls and the window lifecycle
  keeps the process alive after close, as on macOS.
- **Native window fixes** (`src/bun/windows-desktop.ts`, Win32 through `bun:ffi`, every call best-effort):
  - *DPI.* Bun's manifest declares no DPI awareness, so `enableWindowsDpiAwareness()` opts the process into Per-Monitor V2
    before the first window. Frames are physical pixels from then on: `scaleWindowsDefaultFrame` scales `DEFAULT_FRAME` by the
    primary display's scale factor, or the window would open a third smaller at 150%.
  - *Maximize.* `ShowWindow(SW_MAXIMIZE)` does nothing useful for a `WS_POPUP`, so `/window/toggle-zoom` calls
    `ApiNative.toggleWindowZoom`, which moves the window to the monitor's work area (1 px short when the taskbar hides itself, so
    it can still slide in) and back.
  - *Theme.* The class brush, the dark-mode attribute and WebView2's first color follow `windowsThemeIsDark`: an `auto` theme reads
    `AppsUseLightTheme`, as the webview's `prefers-color-scheme` does. `WEBVIEW2_DEFAULT_BACKGROUND_COLOR` is set on this process with
    `SetEnvironmentVariableW` and never on `process.env`, which agents and terminals inherit.
  - *Icons.* The window and the tray use `Resources/app.ico`. Electrobun's extractor points the Desktop and Start menu shortcuts at the
    icon of `launcher.exe`, which has none: the installer wrapper corrects both, and `src/bun/windows-shortcuts.ts` corrects those of an
    older install at launch, because an in-app update does not run the installer. A shortcut with an icon the user chose is left alone,
    also when that icon belongs to another program's `launcher.exe`.
- **FFI callbacks.** Bun 1.4.5 hands a `cstring` callback argument over as a string, not a pointer. `patches/electrobun@1.18.1.patch`
  reads both (`readCString`); without it no webview event and no window drag works.
- **One app per data folder** (`src/bun/windows-instance.ts`). Opening the app again starts a second process on Windows. It finds a named
  mutex held by the first one, asks it through a named event to show its window (reopened if it was closed to the tray), waits for the
  answer, which comes only once the window is up, and exits, before it touches the port, the database or the pid file. When the first one is quitting, the second waits for it to
  end and becomes the app. After 60 s without an answer it exits 1.
- **The port check** (`startOnFreePort` in `app-takeover.ts`). A second listener can bind a held port on Windows, and requests then reach
  either process, with the wrong token (401). So the app and the headless core connect to the port first and treat an open one as a failed
  bind; the takeover table ([always-on-host.md](always-on-host.md)) then applies as on macOS. The kernel answers the connect, so a busy
  owner counts too. The app also looks at the core recorded in `agetor-core.json` before it binds (`checkOwnerFirst`): that core can serve
  the same data folder on another port, so a daemon is asked to hand off first and a live app is never started over.
- **Codex from the desktop app** (`src/bun/windows-codex.ts`). When `codex` is not on `PATH`, `resolveBin` uses the `codex.exe` inside the
  `OpenAI.Codex` app package, found with an asynchronous `reg.exe` query that boot waits for (3 s at most) and later lookups refresh in the
  background. `harnessBinDir` puts its folder in front of the harness's own `PATH` in `agetor harness shell` and in the harness terminal
  (`prependToPath`).
- Native notifications run the WinRT helper embedded as `src/bun/windows-notifier-script.ts` through
  `powershell.exe -EncodedCommand` (the script ships inside the Bun bundle,
  no `.ps1` is written to disk or read from the app folder). Every argument (the title and body are written by an
  agent) travels as base64 and is decoded inside the script, never as a string literal:
  PowerShell reads U+2018 to U+201B as quote characters, so escaping `'` alone let a
  typographic quote close the literal (`windowsInlineNotifierArgv`). Activation uses the
  `agetor://` scheme registered under HKCU.
- "Keep Agetor running in the background" installs an `Agetor.cmd` in the
  user's Startup folder that launches the cross-platform `login-daemon.js`;
  the daemon file is written with CRLF, and the headless core host/port and
  takeover logic are shared with macOS.

## Feature scope

- **Keeping the computer awake.** **Settings → General → Power** (`keepAwake`)
  holds sleep prevention through in-box `powershell.exe -EncodedCommand` (the
  notifier's fixed `%SystemRoot%` path, no `.ps1` on disk) calling
  `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` while the app
  is open or while tasks run; see [keep-awake.md](keep-awake.md).
- **Companion / remote access.** Official release builds compile the Companion
  dark (`COMPANION_ENABLED` is false unless `AGETOR_COMPANION_BUILD=1`).
  Pairing works in a build that has it on: the key helper is
  `Resources\app\bin\agetor-keyhelper.exe`, its registry key is in Windows
  Hello, and "Remote Access…" and "Pair a Phone…" are in the tray menu
  ([keyhelper-pc.md](keyhelper-pc.md)).
  Owner decision 2026-12-08: the Windows release stays dark until its own
  security review; the findings are in
  [keyhelper-pc.md](keyhelper-pc.md#what-it-does-not-protect), and turning it on
  is still the owner's decision.
- **Harness stacks.** Login evidence falls back to credential files instead of
  the macOS Keychain; the config mirror, backup and swap paths are
  cross-platform.
- **Usage meters.** Each meter comes only from the agent's own CLI or SDK (Claude
  through the host's SDK call, Codex through `codex app-server`, Antigravity
  through `agy usage`), the same on every OS. There is no Cursor meter, and
  Agetor reads no login token, browser cookie or IDE database for usage
  (`src/bun/usage-sources.test.ts`). Runs are unaffected.
- **Every agent kind** (Claude Code through the Agent SDK, ACP agents, one-shot
  agents, the OpenCode server) runs under an agent host, as on macOS. Their
  Windows paths are covered by the `src/bun/host/` suites in `test:win`;
  [agent-host-qa.md](../qa/agent-host-qa.md) says which packaged-app cases
  run on Windows and which skip.

## Tests

macOS keeps the full suite. Windows has two layers:

- `bun run test:win` is the Windows gate: platform/command resolution, core
  spawn, keep-awake, worktrees, agents, notifier, the in-app terminal (`terminal-launch`,
  `terminals`), the whole agent host folder (`src/bun/host/`), background
  derivation, route policy and the app bar. It must stay green. CI runs it on `windows-latest` in the
  `windows (test:win)` job; `Release Windows` builds the installer there.
- Plain `bun test` runs every cross-platform suite. Suites that depend on
  POSIX-only fixtures (`/bin/sh` script stubs, unix sockets, ssh stubs, POSIX
  permissions/symlink assumptions, `/tmp` paths) skip explicitly on win32 with
  `const AGETOR_WINDOWS_SKIP = process.platform === "win32"` and
  `test.skipIf(...)` / `describe.skipIf(...)`; they still run on macOS. A
  skipped suite's top-level fixtures are guarded too (`if
  (!AGETOR_WINDOWS_SKIP) beforeAll(...)`): Bun still executes a file's
  top-level hooks even when every test in it is skipped, and a fixture that
  leaves a directory variable empty can turn a later `rmSync("")` into a
  recursive delete of the current directory on Windows. `rmTestDataDir` also
  refuses an empty path or the cwd/volume root.
- The skips are the POSIX-only suites listed by the markers above, not silent
  failures.

When adding a suite, prefer making it cross-platform (use `tmpdir()`,
`path.join`, the platform helpers and `.cmd` wrappers). Only reach for
`AGETOR_WINDOWS_SKIP` when the fixture itself is POSIX-only.
