/**
 * Where Claude Code keeps a session: the project directory name it derives
 * from a working directory and the path of the session's JSONL file.
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { effectiveClaudeConfigDir } from "./harness-discovery.ts";
import { taskDirRealpath } from "./task-dir-fs.ts";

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
 * The real path of each task directory this process has asked about, by the path as the task row spells it. Claude runs
 * with the resolved directory as its cwd (macOS `/tmp` is `/private/tmp`, a project folder can be linked into another
 * place), so its transcript lands under the resolved path's name. The core never touches a task's directory itself while
 * the disclaim switch is on, so the answer comes from {@link rememberClaudeCwd} (a disclaimed `realpath` through
 * `task-dir-fs`), asked once per launch, attach, rebuild or import, and everything after reads it from here.
 */
const resolvedCwds = new Map<string, string>();
/** More task directories than this in one process is not a real workload: drop the oldest answer, ask again when needed. */
const RESOLVED_CWDS_MAX = 4096;

/**
 * Resolve a task's directory once and remember it, so that {@link claudeProjectDirName} and {@link jsonlPathFor} (which
 * touch no filesystem) name the folder Claude writes under. Call it, awaited, before the first transcript path of a launch,
 * an attach after a restart, a rebuild or a session import. A directory that cannot be resolved (gone, never existed)
 * keeps its own name. Returns the path the folder name is derived from.
 */
export async function rememberClaudeCwd(cwd: string): Promise<string> {
  const real = (await taskDirRealpath(cwd)) ?? cwd;
  resolvedCwds.delete(cwd); // re-insert last: the map's order is the age order
  resolvedCwds.set(cwd, real);
  if (resolvedCwds.size > RESOLVED_CWDS_MAX) {
    const oldest = resolvedCwds.keys().next();
    if (!oldest.done) resolvedCwds.delete(oldest.value);
  }
  return real;
}

/** Test seam: forget what {@link rememberClaudeCwd} stored. */
export function __forgetClaudeCwdsForTest(): void {
  resolvedCwds.clear();
}

/**
 * The project directory name Claude uses for a working directory: the name of the path {@link rememberClaudeCwd} resolved
 * it to, else of the path as given (a directory nobody resolved, a legacy or imported session whose cwd Claude itself
 * recorded). A pure string derivation: it never reads, stats or resolves anything.
 */
export function claudeProjectDirName(cwd: string): string {
  return encodeProjectPath(resolvedCwds.get(cwd) ?? cwd);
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
