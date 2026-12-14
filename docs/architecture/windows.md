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

### Releasing both platforms

`bun run release` is the one-command flow on macOS:

```bash
bun run release                              # default: macOS + Windows
bun run release --platforms macOS,windows    # same, explicit
bun run release --platforms macOS             # macOS only
bun run release --platforms windows           # trigger the Windows workflow only
AGETOR_RELEASE_WINDOWS=0 bun run release      # host platform only
```

With both selected on macOS, the script builds/uploads the macOS assets, pushes
`v<version>`, then pushes `windows-build-<version>`; the Release Windows
workflow builds/uploads the Windows assets to the same release. The Windows
half is asynchronous — the command returns once the workflow is queued.

On a Windows host, `bun run release` builds/uploads Windows only (the default
"both" warns that the macOS DMG still needs a Mac). `--platforms macOS` on
Windows is refused; signing/notarization cannot be cross-built.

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
  prompt through cmd.exe, which rejects cmd metacharacters and cannot quote a
  path with spaces under psmux.
- `src/bun/capture-command.ts` keeps the "capture stdout/stderr and the exit
  code into a directory" contract used by the tmux drivers. POSIX uses `/bin/sh`
  redirection; Windows runs `src/bun/run-capture.ts` in the psmux/ConPTY
  session, which writes the same files and exit status.
- Every spawn still goes through `coreSpawn`, and the `src/bun/platform.ts`
  helpers keep the POSIX paths unchanged.

## tmux

The tmux-based drivers (Claude Code, Codex, Gemini, Copilot, legacy OpenCode)
are unchanged: `scripts/fetch-tmux.ts` downloads psmux and the build stages it
as `tmux.exe`. `AGETOR_TMUX_BIN` points at that binary, and socket naming,
`tmux -L`, and the control client work through the same code path. A developer
with a real tmux on PATH can still run the POSIX flow.

## Terminals, window chrome and notifications

- The task terminal shells out to ConPTY through the existing terminal driver;
  `defaultTerminalShellArgv()` picks `cmd.exe` (or `%COMSPEC%`) with no login
  flag.
- The main window is frameless with native resize borders on Windows; the
  renderer draws the minimize/maximize/close controls and the window lifecycle
  keeps the process alive after close, as on macOS.
- Native notifications run the WinRT helper embedded as
  `src/bun/windows-notifier-script.ts` through `powershell.exe
  -EncodedCommand` (the script ships inside the Bun bundle, no `.ps1` is
  written to disk or read from the app folder). Activation uses the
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
  dark (`COMPANION_ENABLED` is false unless `AGETOR_COMPANION_BUILD=1`), so the
  macOS-only Secure Enclave key helper is not a dependency of the Windows
  release. A future Windows Companion build needs a DPAPI/CNG-backed key
  helper; the phone protocol, router and terminal code are platform-neutral.
  Owner decision 2026-12-08: keep the Companion dark in the Windows release;
  a lit Windows Companion is a separate, security-reviewed project.
- **Harness stacks.** Login evidence falls back to credential files instead of
  the macOS Keychain; the config mirror, backup and swap paths are
  cross-platform.
- **Cursor usage.** The quota meter reads the signed-in Cursor IDE's
  `state.vscdb` on every OS: `%APPDATA%\Cursor\User\globalStorage\state.vscdb`
  on Windows, `~/Library/Application Support/Cursor/...` on macOS and
  `~/.config/Cursor/...` on Linux. Browser-cookie import remains unimplemented
  on every platform; if the IDE is not signed in the meter reports
  `unavailable` with a reason. Runs are unaffected.
- **Antigravity, fx, Cursor, OpenCode** run as ACP/HTTP children over stdio and
  are not tmux-based; their Windows paths are covered by the core suites and
  the packaged-app smoke test.

## Tests

macOS keeps the full suite. Windows has two layers:

- `bun run test:win` is the Windows gate: platform/command resolution, capture,
  core spawn, keep-awake, worktrees, agents, notifier, background derivation,
  route policy and the app bar. It must stay green. CI runs it on
  `windows-latest` in the `windows (test:win)` job; `Release Windows` builds
  the installer there.
- Plain `bun test` runs every cross-platform suite. Suites that depend on
  POSIX-only fixtures (`/bin/sh` script stubs, tmux sockets, ssh stubs, POSIX
  permissions/symlink assumptions, `/tmp` paths) skip explicitly on win32 with
  `const AGETOR_WINDOWS_SKIP = process.platform === "win32"` and
  `test.skipIf(...)` / `describe.skipIf(...)`; they still run on macOS. A
  skipped suite's top-level fixtures are guarded too (`if
  (!AGETOR_WINDOWS_SKIP) beforeAll(...)`): Bun still executes a file's
  top-level hooks even when every test in it is skipped, and a fixture that
  leaves a directory variable empty can turn a later `rmSync("")` into a
  recursive delete of the current directory on Windows. `rmTestDataDir` also
  refuses an empty path or the cwd/volume root.
- Current result on Windows 11 x64: `bun test` → 10,667 pass, 5,890 skip,
  0 fail across 734 files; `bun run test:win` → 760 pass, 25 skip, 0 fail
  across 17 gate files.
  The skips are the POSIX-only suites listed by the markers above, not silent
  failures.

When adding a suite, prefer making it cross-platform (use `tmpdir()`,
`path.join`, the platform helpers and `.cmd` wrappers). Only reach for
`AGETOR_WINDOWS_SKIP` when the fixture itself is POSIX-only.
