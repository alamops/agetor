import type { ElectrobunConfig } from "electrobun";
import { APP_NAME } from "./src/shared/app-name.ts";
import { buildFlagDefines } from "./src/shared/build-flags.ts";

export default {
  app: {
    // macOS bundle "Agent Arena.app"; artifacts use "AgentArena". src/shared/app-name.ts.
    name: APP_NAME,
    identifier: "sh.alamops.agetor",
    version: "1.2.3",
    // Registers agetor:// so a clicked AgetorNotifier notification (our
    // bundled helper, native/notifier/ + src/bun/notifier.ts), which opens
    // `agetor://task/<id>`, routes back into this app as an "open-url"
    // event, which src/bun/deep-link.ts parses
    // back into a task id. Hardcoded rather than imported from
    // src/bun/deep-link.ts (APP_URL_SCHEME) to keep this build-config file
    // free of app-source imports — keep the two in sync by hand.
    urlSchemes: ["agetor"],
  },
  release: {
    // GitHub Releases' "latest" download URL — always redirects to the most
    // recent non-prerelease tag. `electrobun build` bakes this into
    // Resources/version.json, and Updater.checkForUpdate() fetches
    // <baseUrl>/<channel>-macos-arm64-update.json from there. Filenames stay
    // identical across releases so the redirect resolves cleanly each time.
    baseUrl: "https://github.com/alamops/agetor/releases/latest/download",
    // Delta patches carry forward old-hash → new-hash diffs; turning them on
    // means scripts/upload-release.ts must also reupload previous releases'
    // .patch files into the new release (GitHub's "latest" URL only serves
    // assets from the current tag). Disabled until we want to pay that
    // complexity for ~4 KB updates instead of ~5–30 MB full bundles.
    generatePatch: false,
  },
  scripts: {
    // Runs at the start of EVERY build, including each `electrobun dev --watch`
    // rebuild (a change under src/bun/, the watched entrypoint directory). It
    // rebuilds vendor/daemon (the worker bundle the copy step below puts next to
    // the main bundle) and rewrites vendor/build-id, so the main bundle and the
    // worker copy are always the same build. Without it a dev edit to
    // src/bun/db-core would rebuild index.js but leave a stale core-worker.js
    // (vendor/** is in watchIgnore on purpose: the script's own output must not
    // trigger another rebuild). docs/architecture/core-responsiveness.md, "Worker build id".
    preBuild: "scripts/build-daemon-bundle.ts",
  },
  runtime: {
    // Don't quit the bun process when the user closes the window. Agetor
    // hosts long-running claude/codex sessions in tmux that should survive
    // a dismissed window — the user can bring the window back via the Dock
    // icon (handled by the `reopen` event in src/bun/index.ts). Cmd+Q is
    // the explicit quit path and goes through the `before-quit` confirm
    // dialog in quit-guard.ts.
    exitOnLastWindowClosed: false,
  },
  build: {
    // Companion build flags (grill D1, D4): `AGETOR_RELEASE_BUILD=1` (set by the build* scripts) ships the Companion
    // dark and removes every test seam from the main bundle. docs/specs/remote-readiness-spec.md, src/shared/build-flags.ts.
    bun: { define: buildFlagDefines(process.env) },
    copy: {
      "dist/index.html": "views/mainview/index.html",
      "dist/assets": "views/mainview/assets",
      // Boot splash logo. Source straight from src/mainview/public/ rather
      // than dist/ — Vite only writes the file to dist/ during `vite build`,
      // so when `bun run dev:hmr` runs the electrobun copy step before any
      // production build has happened, dist/splash-logo.png doesn't exist
      // and electrobun aborts. The source path always exists.
      "src/mainview/public/splash-logo.png": "views/mainview/splash-logo.png",
      // Bundled tmux for users without one on PATH — see scripts/fetch-tmux.ts.
      // Lands at Contents/Resources/app/bin/ inside the .app, which is what
      // src/bun/tmux-resolution.ts:bundledTmuxPath() points to at runtime.
      "vendor/tmux/arm64": "bin",
      // Our own native arm64 notifier helper (AgetorNotifier.app) — posts
      // deep-linkable notifications via UNUserNotificationCenter and opens
      // agetor://task/<id> on click (built by scripts/build-notifier.ts from
      // native/notifier/). Lands at Contents/Resources/app/bin/
      // AgetorNotifier.app; src/bun/notifier.ts:resolveNotifier() points at its
      // inner executable. No third-party binary, no Rosetta. The agetor://
      // scheme registered above is what the click routes back through.
      "vendor/notifier": "bin",
      // The Companion's key helper (AgetorKeyHelper.app, native/keyhelper/ via scripts/build-keyhelper.ts): holds the core session key and
      // the Secure Enclave registry key and draws the native pairing window. Lands at Contents/Resources/app/bin/AgetorKeyHelper.app, NOT
      // in Contents/MacOS: electrobun's codesign pass would re-sign a Mach-O there and strip the provisioning profile it needs for the
      // data-protection keychain. scripts/verify-vendor-signing.ts and scripts/verify-release.ts assert the signature, the profile and the
      // entitlements. docs/specs/remote-readiness-spec.md "Keys and cryptography".
      "vendor/keyhelper": "bin",
      // Our own native arm64 "disclaim" helper — execs a spawned command as
      // TCC-responsible for itself instead of inheriting Agetor's responsible
      // process identity (built by scripts/build-disclaim.ts from
      // native/disclaim/). Lands at Contents/Resources/app/bin/disclaim;
      // src/bun/disclaim.ts:bundledDisclaimPath() points at it. See
      // docs/plans/stop-agetor-tcc-appdata-spam.md.
      "vendor/disclaim": "bin",
      // Always-on background host (docs/plans/always-on-host.md §3.9).
      // `copy` destinations are joined to Contents/Resources/app, so `../../`
      // climbs to Contents/. SMAppService.agent(plistName:) requires the
      // plist's BundleProgram to be a path under the app bundle, and the
      // plist itself under Contents/Library/LaunchAgents — so the generic
      // login-item helper lands in Contents/MacOS (NOT Resources/app/bin like
      // the other helpers). That placement is also what gets it signed:
      // Electrobun's codesign pass signs every Mach-O under Contents/MacOS
      // (Developer ID, hardened runtime, app entitlements) and never touches
      // Resources/app/bin; scripts/verify-release.ts asserts the result (A14).
      // Built by scripts/build-login-item.ts from native/login-item/.
      "vendor/login-item/agetor-login-item": "../../MacOS/agetor-login-item",
      "vendor/login-item/LaunchAgents": "../../Library/LaunchAgents",
      // Plain-JS bundles (supervisor + headless core) the helper's `run`
      // command execs with the bundle's own bun — the .app has no src/ tree.
      // Lands at Contents/Resources/app/daemon/; built by
      // scripts/build-daemon-bundle.ts.
      "vendor/daemon": "daemon",
      // The core's worker thread (src/bun/core-worker.ts) owns the SQLite
      // connection. `new Worker(path)` needs a real file, and Electrobun
      // compiles only src/bun/index.ts, so the desktop bundle at
      // Resources/app/bun/index.js finds the worker next to itself
      // (src/bun/worker-entry.ts). Same file the daemon copy above carries for
      // headless.js; built by scripts/build-daemon-bundle.ts, which `bun run
      // dev` also runs first: a missing source aborts the electrobun copy.
      "vendor/daemon/core-worker.js": "bun/core-worker.js",
    },
    watchIgnore: ["dist/**", ".agetor/**", "vendor/**"],
    mac: {
      bundleCEF: false,
      icons: "src/assets/agetor.iconset",
      // Dictation in the chat composers (src/mainview/lib/dictation.ts) uses the
      // webview's speech recognition, which reads the microphone. macOS kills an
      // app that does that without these Info.plist strings; Electrobun writes
      // NSMicrophoneUsageDescription / NSSpeechRecognitionUsageDescription from
      // the string values and merges this map with its own JIT entitlements.
      // Caveat for a SIGNED release: Electrobun also writes the same strings
      // into the code-signing entitlements, where the hardened runtime expects
      // `true` for audio-input; check the mic still works in a signed build.
      entitlements: {
        "com.apple.security.device.audio-input":
          "Agent Arena uses the microphone only while you dictate a chat message.",
        "com.apple.security.personal-information.speech-recognition":
          "Agent Arena turns your dictated speech into text in the chat box.",
      },
      codesign: true,
      notarize: true,
    },
    linux: { bundleCEF: false, icon: "src/assets/agetor-icon.png" },
    win: { bundleCEF: false, icon: "src/assets/agetor-icon.ico" },
  },
} satisfies ElectrobunConfig;
