/**
 * The folder a build writes release artifacts to. Windows and Linux each use a
 * distinct folder so builds of the same checkout on different platforms (a
 * shared folder in a VM, say) never overwrite each other's bundles, and so a
 * Windows security filter that has cached the old `artifacts/` path cannot
 * wedge a rebuild. `electrobun.config.ts` keeps its `artifactFolder` and
 * `buildFolder` in step with this.
 */
export const ARTIFACTS_DIR =
  process.platform === "win32" ? "artifacts-win" : process.platform === "linux" ? "artifacts-linux" : "artifacts";
