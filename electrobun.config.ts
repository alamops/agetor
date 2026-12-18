import type { ElectrobunConfig } from "electrobun";
import { buildChannelFromArgv, bunVersionFor, resolveUpdateBaseUrl, UpdateBaseUrlError } from "./scripts/build-channel.ts";
import { buildFlagDefines } from "./src/shared/build-flags.ts";

// Where the app looks for updates. A canary build may take it from AGETOR_UPDATE_BASE_URL at build
// time; a stable (release) build that sees the variable must fail. Electrobun swallows an error
// thrown while it loads this file and builds with its defaults, so the failure is a hard exit.
const channel = buildChannelFromArgv(process.argv);
let updateBaseUrl: string;
try {
  const resolved = resolveUpdateBaseUrl({ env: process.env, channel });
  if (resolved.warning) console.warn(`[electrobun.config] ${resolved.warning}`);
  updateBaseUrl = resolved.url;
} catch (e) {
  if (!(e instanceof UpdateBaseUrlError)) throw e;
  console.error(`\n[electrobun.config] ${e.message}\n`);
  process.exit(1);
}

export default {
  app: {
    name: "Agetor",
    identifier: "sh.alamops.agetor",
    version: "1.3.0",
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
    // Only a canary build may replace it (AGETOR_UPDATE_BASE_URL, scripts/build-channel.ts).
    baseUrl: updateBaseUrl,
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
    // Replace the generic NSMicrophoneUsageDescription Electrobun writes for the audio-input entitlement below with our own text, and
    // set LSMinimumSystemVersion (14.0), in BOTH Info.plists. postBuild patches the inner app before Electrobun signs it; postWrap
    // patches the wrapper before it is signed, because the wrapper's plist is written from a string built before any hook ran. The
    // same script serves both (it tells them apart by ELECTROBUN_WRAPPER_BUNDLE_PATH); a missing plist fails the build. A hook takes
    // a single script path with no arguments. docs/plans/agetor-whisper.md §2.2.
    postBuild: "scripts/patch-dictation-plist.ts",
    postWrap: "scripts/patch-dictation-plist.ts",
  },
  runtime: {
    // Don't quit the bun process when the user closes the window. Agetor
    // hosts long-running agent sessions (the agent host, src/bun/host/) that should survive
    // a dismissed window — the user can bring the window back via the Dock
    // icon (handled by the `reopen` event in src/bun/index.ts). Cmd+Q is
    // the explicit quit path and goes through the `before-quit` confirm
    // dialog in quit-guard.ts.
    exitOnLastWindowClosed: false,
  },
  build: {
    // Windows stages under build-win/ and Linux under build-linux/ so builds of
    // the same checkout on different platforms never collide (and so a host
    // security filter that has cached the old `build/` path cannot wedge a
    // rebuild). Keep the artifact folders in step with scripts/artifacts-dir.ts.
    buildFolder: process.platform === "win32" ? "build-win" : process.platform === "linux" ? "build-linux" : "build",
    artifactFolder:
      process.platform === "win32" ? "artifacts-win" : process.platform === "linux" ? "artifacts-linux" : "artifacts",
    // Companion build flags (grill D1, D4): `AGETOR_RELEASE_BUILD=1` (set by the build* scripts) ships the Companion
    // dark and removes every test seam from the main bundle. docs/specs/remote-readiness-spec.md, src/shared/build-flags.ts.
    bun: { define: buildFlagDefines(process.env) },
    // The Windows app bundles the newest Bun CI builds and tests it with, so in-app terminal tabs work there
    // (P23, scripts/build-channel.ts); macOS keeps Electrobun's own. `electrobun build` bundles the Bun of its
    // own host, so this is read on the machine that builds each platform.
    ...(bunVersionFor(process.platform) ? { bunVersion: bunVersionFor(process.platform) } : {}),
    copy: {
      "dist/index.html": "views/mainview/index.html",
      "dist/assets": "views/mainview/assets",
      // Boot splash logo. Source straight from src/mainview/public/ rather
      // than dist/ — Vite only writes the file to dist/ during `vite build`,
      // so when `bun run dev:hmr` runs the electrobun copy step before any
      // production build has happened, dist/splash-logo.png doesn't exist
      // and electrobun aborts. The source path always exists.
      "src/mainview/public/splash-logo.png": "views/mainview/splash-logo.png",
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
      // The dictation helper (agetor-dictation, whisper.cpp) with its voice-activity model (silero-vad.bin) and LICENSES.txt, built by
      // scripts/build-dictation.ts from native/dictation/. Lands at Contents/Resources/app/bin/, which Electrobun never signs: the build
      // script signs the helper, scripts/verify-vendor-signing.ts and scripts/verify-release.ts check it. It records nothing itself: the
      // app's webview captures the audio and sends it to the helper. The folder is created EMPTY by scripts/build-daemon-bundle.ts (the
      // preBuild hook) when the helper was never built, so `bun run dev` doesn't abort on a missing copy source. docs/plans/agetor-whisper.md.
      "vendor/dictation": "bin",
      // Signed third-party app bundle that stays the TCC-responsible parent of
      // `git` (native/git-helper/): macOS never prompts for a disclaimed
      // platform `/usr/bin/git` on removable volumes, so coreSpawn wraps git
      // through this bundle while permission isolation is on.
      // src/bun/git-helper.ts points at Contents/Resources/app/bin/AgetorGit.app.
      "vendor/git-helper": "bin",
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
      codesign: true,
      notarize: true,
      // Merged over Electrobun's defaults (allow-jit etc.). MUST stay the boolean `true`: Electrobun signs a string value as a string,
      // which macOS may refuse, and `true` is what makes it write NSMicrophoneUsageDescription, whose text the postBuild and postWrap
      // hooks above replace. The entitlement alone grants nothing: macOS still asks the user. Every Mach-O in Contents/MacOS gets it
      // too, agetor-login-item included. scripts/verify-release.ts checks it in both bundles.
      entitlements: { "com.apple.security.device.audio-input": true },
    },
    linux: { bundleCEF: false, icon: "src/assets/agetor-icon.png" },
    win: { bundleCEF: false, icon: "src/assets/agetor-icon.ico" },
  },
} satisfies ElectrobunConfig;
