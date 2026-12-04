/**
 * The product's display name, and the names Electrobun derives from it.
 *
 * `APP_NAME` is `app.name` in `electrobun.config.ts`. On macOS Electrobun keeps
 * it verbatim for the bundle folder and `CFBundleName` (so the Dock, the menu
 * bar and About read "Agent Arena"), and strips spaces for every artifact file
 * name (`<env>-macos-<arch>-AgentArena.dmg`, `…-AgentArena.app.tar.zst`).
 *
 * The bundle identifier (`sh.alamops.agetor`), the `agetor://` URL scheme, the
 * `agetor` CLI and the `~/.agetor` data directory are deliberately NOT derived
 * from this name: changing any of them would orphan existing data, macOS
 * permission grants and the login-item registration.
 *
 * Plain constants only: this file is imported by the build config, the
 * release scripts, the Bun process and the webview.
 */
export const APP_NAME = "Agent Arena";

/** The macOS bundle folder, e.g. `/Applications/Agent Arena.app`. */
export const APP_BUNDLE = `${APP_NAME}.app`;

/** Electrobun's space-free name for build artifacts (`sanitizeAppName`). */
export const APP_FILE_NAME = APP_NAME.replace(/ /g, "");
