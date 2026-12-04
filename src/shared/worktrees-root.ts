/**
 * The workspace folder setting (docs/architecture/task-lifecycle.md
 * § Workspace folder): where new task worktrees are created. Shared by the
 * core, the webview and the CLI; no runtime imports.
 */

/** Preference key: the folder new task worktrees go in. Absent = the default. */
export const WORKTREES_ROOT_PREF = "worktreesRoot";

/** Server-managed preference key: JSON array of folders the setting held
 *  before, kept so tasks created there can still be torn down. */
export const WORKTREES_ROOT_HISTORY_PREF = "worktreesRootHistory";

/** `GET /worktrees-root` and `PUT /worktrees-root`'s answer. */
export interface WorktreesRootInfo {
  /** Where new worktrees are created now. */
  path: string;
  /** `<dataDir>/worktrees`. */
  defaultPath: string;
  /** True when no folder is configured. */
  isDefault: boolean;
  /** Earlier folders still trusted for teardown, newest first. */
  previous: string[];
}

/** `PUT /worktrees-root` body: a folder, or `null` for the default. */
export interface SetWorktreesRootRequest {
  path: string | null;
}
