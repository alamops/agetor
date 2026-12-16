/**
 * The folder a build writes release artifacts to. Windows uses a distinct
 * folder so a Windows build and a macOS build of the same checkout never
 * overwrite each other's bundles (and so a Windows security filter that has
 * cached the old `artifacts/` path cannot wedge a rebuild).
 */
export const ARTIFACTS_DIR = process.platform === "win32" ? "artifacts-win" : "artifacts";
