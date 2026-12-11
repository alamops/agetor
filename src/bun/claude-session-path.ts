/**
 * Where Claude Code keeps a session: the project directory name it derives
 * from a working directory and the path of the session's JSONL file.
 */

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { effectiveClaudeConfigDir } from "./harness-discovery.ts";

/**
 * Encode an absolute filesystem path the way Claude Code does for its project
 * directory name under `~/.claude/projects/`. Every character that is not an
 * ASCII letter or digit (`/`, `.`, `_`, spaces…) becomes `-` —
 * so `/Users/me/.agetor/x` collapses to `-Users-me--agetor-x` (note the
 * double dash where `/.` appeared). Missed the dot rule originally and JSONL
 * discovery silently looked at the wrong directory for any path containing
 * a dot segment.
 *
 *   /Users/foo/bar             → -Users-foo-bar
 *   /Users/foo/.agetor/x       → -Users-foo--agetor-x
 *   /Users/foo/my_repo         → -Users-foo-my-repo
 *   /                          → -
 */
export function encodeProjectPath(cwd: string): string {
  // Names of 200 characters or fewer stay this substitution. Claude cuts a
  // longer encoded name at 200 and appends `-` plus a 6-character hash. The
  // hash input was never captured (a 207-character directory ending in
  // `-epaaob` was observed without its cwd), so this function does not guess
  // one. `claudeProjectDirUnresolved` keeps those sessions from being imported
  // until a real vector makes this return the on-disk directory name.
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/**
 * The project directory name Claude uses for a working directory that may be a symlink (macOS `/tmp` is
 * `/private/tmp`, a project folder linked into another place). Claude runs with the resolved directory as its cwd, so
 * its transcript lands under the resolved path's name; a name taken from the link would look where nothing is written
 * and every reply of the run would go unsaved. A path that cannot be resolved (it is gone, or never existed) keeps its
 * own name.
 */
export function claudeProjectDirName(cwd: string): string {
  let resolved = cwd;
  try {
    resolved = realpathSync.native(cwd);
  } catch {
    // keep the name of the path as given
  }
  return encodeProjectPath(resolved);
}

/** Absolute filesystem path to the JSONL claude writes for this session.
 *  `configDir` is the per-harness CLAUDE_CONFIG_DIR — claude treats that
 *  path itself as the `.claude/` equivalent, so new writes land at
 *  `<configDir>/projects/<encoded>/<sid>.jsonl` (no `.claude/` segment).
 *  When NULL, the default `~/.claude/projects/…` layout applies.
 *
 *  Migration fallback: agetor used to set HOME=<harness home> instead of
 *  CLAUDE_CONFIG_DIR, which made claude write under
 *  `<harness home>/.claude/projects/…`. When we have a configDir but the
 *  new-layout file is missing, fall back to the legacy path so rebuild +
 *  reattach can still read pre-upgrade JSONLs. New writes always use the
 *  new layout. */
export function jsonlPathFor(cwd: string, sessionId: string, configDir: string | null): string {
  const encoded = claudeProjectDirName(cwd);
  const fileName = `${sessionId}.jsonl`;
  // A null config dir is the built-in harness: same rule as
  // `effectiveClaudeConfigDir(null)` — `CLAUDE_CONFIG_DIR`, else `~/.claude`.
  const root = configDir ?? effectiveClaudeConfigDir(null);
  const fresh = path.join(root, "projects", encoded, fileName);
  if (configDir) {
    if (existsSync(fresh)) return fresh;
    const legacy = path.join(root, ".claude", "projects", encoded, fileName);
    if (existsSync(legacy)) return legacy;
  }
  return fresh;
}
