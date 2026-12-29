# Linux support

Agetor runs on Linux (x64 and arm64) from the same source tree as macOS and
Windows. The desktop app is Electrobun's GTK build with the system WebKitGTK
4.1 as its webview (`bundleCEF: false`), so the download carries no browser
engine. The core, the agent hosts and every harness behave as on macOS: the
POSIX code paths (`/bin/sh`, unix-socket host transport, `ps`-based process
checks, login-shell `PATH`) are the same ones macOS uses.

## Runtime requirements

- **WebKitGTK 4.1** (`libwebkit2gtk-4.1-0` on Debian/Ubuntu, `webkit2gtk4.1`
  on Fedora, `webkit2gtk-4.1` on Arch) and its `libsoup-3.0`. Electrobun's
  `libNativeWrapper.so` links against them; without them the launcher starts
  the core but no window opens.
- **AppIndicator** (`libayatana-appindicator3-1`) for the tray icon that
  reopens the window. Without it the app runs and only the tray is missing.
- **`notify-send`** (`libnotify-bin` on Debian/Ubuntu, `libnotify` elsewhere):
  Electrobun's Linux `showNotification` runs it. Without it a notification is
  dropped with a warning in the log.
- A session D-Bus for the tray, notifications and "show in file manager".
- Optional: `systemd-inhibit` for **Keep awake** ([keep-awake.md](keep-awake.md)),
  `gdbus`/`xdg-open` for revealing files, a terminal emulator for the
  harness **Open terminal** button.

## Build and release

- `bun run build:linux` (`scripts/build-linux.ts`) vendors the
  platform-neutral helpers (the macOS Swift helpers no-op), runs Vite and
  `electrobun build`, and checks that Electrobun wrote, under
  `artifacts-linux/`:
  - `stable-linux-<arch>-Agetor-Setup.tar.gz`: the first-install archive, a
    self-extracting `installer` and a README. `installer` unpacks the app
    under `~/.local/share/` and writes a desktop entry.
  - `stable-linux-<arch>-Agetor.tar.zst`: the updater bundle.
  - `stable-linux-<arch>-update.json`: the updater manifest, fetched from
    `<baseUrl>/stable-linux-<arch>-update.json`.

  It adds `Agetor-linux-<arch>.tar.gz`, an unversioned copy of the installer
  archive for a stable download link, and fails when the updater bundle or
  manifest is missing. `--canary` builds the canary channel. The names live in
  `scripts/linux-artifacts.ts`, which the build, `upload-release.ts` and the
  tests share.
- Linux builds stage under `build-linux/` and `artifacts-linux/`
  (`electrobun.config.ts`, `scripts/artifacts-dir.ts`), so a Linux and a
  macOS or Windows build of one checkout never overwrite each other.
- **It must run on Linux**: Electrobun builds for its host. `build:linux`
  refuses another host. `bun run build:cli:linux` cross-builds only the x64
  CLI from any host.
- `bun run build:cli` on Linux builds `agetor-linux-<arch>` (+ `.sha256`),
  `core-worker.js` (+ `.sha256`) and `install.sh`. `install.sh` picks the
  asset by `uname` (Apple Silicon macOS, x64 or arm64 Linux) and checks it
  with `sha256sum` (or `shasum` where that is what exists).
- `bun scripts/verify-release.ts --linux-bundle <updater .tar.zst> [--channel stable|canary]`
  unpacks the updater bundle and checks the app inside (`verifyLinuxApp`):
  `bin/launcher`, `bin/bun` and `bin/libNativeWrapper.so`, the patched update
  script in the main bundle, the daemon bundles (`agent-host.js`,
  `headless.js`, `login-daemon.js`, `core-worker.js`), the main bundle's
  `core-worker.js`, the webview's `index.html`, the release update address on
  a stable build, and no tmux, psmux or terminfo anywhere
  ([windows.md](windows.md) has the multiplexer rule).
- `bun scripts/linux-smoke.ts <updater .tar.zst>` unpacks the bundle, starts
  its launcher under `xvfb-run` with a throwaway `HOME` and API port, and
  passes when `GET /health` answers and the main window is up. It needs
  WebKitGTK and xvfb, and ends the process group it started.
- `.github/workflows/release-linux.yml` runs on `workflow_dispatch` or a
  `linux-build-*` tag push. One job per CPU (`ubuntu-latest` for x64,
  `ubuntu-24.04-arm` for arm64) builds the app and the CLI, verifies the
  layout and the CLI checksums and runs the smoke test; a single `publish`
  job then uploads both sets with `upload-release.ts` to `v<package.json
  version>`. Two jobs never upload to the release at the same time, because
  both builds carry `core-worker.js` and `install.sh`.
- `upload-release.ts` uploads each Linux arch's four app files and its CLI
  when present, and requires every arch's set it finds to be whole. It
  replaces only the names it uploads, so the macOS and Windows assets of the
  same release stay.
- The build is unsigned; Linux has no notarization or SmartScreen step.

### Releasing every platform

`bun run release` on a Mac builds macOS and pushes a trigger tag for each
platform it hands off: `windows-build-<version>` (Release Windows) and
`linux-build-<version>` (Release Linux). `--platforms` picks any of `macos`,
`windows`, `linux`; `AGETOR_RELEASE_MACOS=0`, `AGETOR_RELEASE_WINDOWS=0` and
`AGETOR_RELEASE_LINUX=0` drop one from the default, never the host's own
(`scripts/release-platforms.ts`). On a Linux host `bun run release` builds,
verifies and uploads Linux itself and hands Windows off; macOS is skipped with
a warning, and an explicit `--platforms macos` is refused there.

## What differs at runtime

- **Window chrome.** The window keeps the desktop's own title bar
  (`titleBarStyle: "default"` in `src/bun/index.ts`); the app bar renders
  below it. There is no native menu bar (Electrobun has none on Linux), so the
  app bar and the webview's own shortcuts are the surface, as on Windows. The
  tray icon (Open, Quit) reopens a closed window.
- **Keep Agetor running in the background** is an XDG autostart entry,
  `~/.config/autostart/sh.alamops.agetor.desktop`, that runs
  `login-daemon.js` at login ([always-on-host.md](always-on-host.md)). An
  entry that the desktop's own startup settings switched off reads as
  "needs approval".
- **Show in file manager** (`revealPath`, `src/bun/reveal-path.ts`) asks the
  file manager over D-Bus (`org.freedesktop.FileManager1.ShowItems`, through
  `gdbus`) to select the item. When that call fails or `gdbus` is missing it
  opens the parent folder with `xdg-open`.
- **Open terminal** for a harness (`POST /harnesses/:id/open-terminal`) runs
  the same POSIX command line Terminal.app gets on macOS
  (`buildHarnessTerminalCommand`), followed by the user's interactive shell,
  in the first terminal emulator found: `$TERMINAL`, then
  `x-terminal-emulator`, Ptyxis, GNOME Terminal, Konsole, Xfce Terminal, MATE
  Terminal, Tilix, kitty, Alacritty, WezTerm, foot and xterm
  (`linuxTerminalArgv` in `src/bun/terminal-launch.ts`). With none installed
  the route answers 502 with a message that says so.
- **Notifications** take the plain path (`Utils.showNotification`, which
  Electrobun implements with `notify-send`): there is no Linux notifier helper, so a
  task's notifications are not de-duplicated per task and a click does not
  open the task.
- **`agetor://` links** are not registered on Linux: nothing on Linux opens
  one today (notifications have no click URL).
- **CLI path gate.** The CLI token's path check (D24, `caller-fs.ts`)
  exists for macOS TCC and its probe child runs BSD `stat`; on Linux, as on
  Windows, it answers in process (`NO_TCC`), since no other process identity
  could be borrowed. (Running the BSD probe under GNU `stat` refused every
  path, so the CLI could not add a project.)
- **Headless notifications** follow the macOS rules
  (`isHeadlessNotificationsEnabled`), but Linux ships no helper, so a headless
  core posts nothing unless `AGETOR_NOTIFIER_BIN` names one.
- **Install hints.** OpenCode and GitHub Copilot show their own installers
  (`curl -fsSL https://opencode.ai/install | bash`,
  `npm i -g @github/copilot`) instead of Homebrew (`installHintsFor` in
  `src/bun/agent-status.ts`). Antigravity has no other published installer
  and keeps its Homebrew command.
- **Updates.** Electrobun's updater downloads
  `stable-linux-<arch>-Agetor.tar.zst`, replaces the app folder and starts
  `bin/launcher` again. The agent hosts keep running from the old files (a
  running program's files stay readable after a replace on Linux) and the new
  core reconnects to them as after any restart ([agent-host.md](agent-host.md)).

## Not available on Linux yet

- **Dictation**: the `agetor-dictation` helper is built for macOS only.
- **Companion** (remote access): dark in every release build, as on Windows.
  Pairing works in a build that has it on; it needs a password manager
  (GNOME Keyring or KWallet through libsecret), GTK 3 and a tray
  ([keyhelper-pc.md](keyhelper-pc.md)).
- **Permission isolation** (the macOS TCC disclaim helper and Git helper) has
  no Linux counterpart and needs none.

## Tests

The full `bun test` suite runs on macOS shards in CI. On Linux, CI runs
`bun run test:linux` on `ubuntu-latest`: the cross-platform gate Windows runs
(agent host, terminals, worktrees, platform) plus the CLI path gate, headless
notifications, install hints and reveal tests. Several other suites assume
macOS (the disclaim helper fixtures) or a non-root user (permission checks), so
they are not part of that gate. The Linux-specific
pieces have their own tests: `scripts/linux-artifacts.test.ts`,
`scripts/release-platforms.test.ts`, the `verifyLinuxApp` cases in
`scripts/verify-release.test.ts`, `src/bun/terminal-launch.test.ts`
(`linuxTerminalArgv`) and `src/bun/reveal-path.test.ts`.
