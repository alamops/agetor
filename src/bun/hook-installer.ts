import path from "node:path";
import { readClaudeDirFile, taskDirExists, writeClaudeDirFile } from "./task-dir-fs.ts";
import { checkPermissionRule } from "../shared/claude-permissions.ts";
import { parseForRewrite, serializeLike } from "./claude-ext/settings-edit.ts";
import { withSettingsPathLock } from "./claude-ext/settings-files.ts";
import { dataDir } from "./db-path.ts";

/**
 * Keeps a per-task `<cwd>/.claude/settings.local.json` clean for claude's
 * interactive session. agetor is non-invasive: it installs NO PreToolUse
 * hook, NO MCP server, and NO CLAUDE.md addendum. AskUserQuestion /
 * ExitPlanMode / tool-permission prompts are left to claude itself.
 *
 * What this module still does on every Claude launch (`repairClaudeSettings`, called by `spawnClaudeSdk` before the host
 * starts; Claude reads this file through the SDK's `local` setting source):
 *  - STRIPS any stale agetor PreToolUse hook entry a previous build wrote
 *    (recognised by the `agetor-approval-hook.sh` command suffix), so an
 *    upgrading install stops POSTing to the long-removed /approvals
 *    endpoint and never deadlocks.
 *  - STRIPS any stale `mcpServers.agetor` registration a previous build
 *    wrote (recognised by the well-known key name), so claude doesn't error
 *    on launch trying to spawn a now-deleted MCP launcher.
 *  - Self-heals `permissions.allow` entries claude's parser would reject —
 *    owned worktrees only (the file is agetor scratch there).
 *
 * It writes only what it changed, in the file's own layout (`serializeLike`, as the extensions manager writes it), and leaves
 * alone a file it cannot read, cannot parse or could not write back as it is, and a `.claude` or file that is a link. An Undo
 * of the manager made before such a clean-up then refuses, because the file is no longer what that edit wrote.
 *
 * For isolation=worktree tasks the settings file lives at
 * `<worktree>/.claude/settings.local.json` — agetor's owned tree. For
 * isolation=none tasks we merge into `<workdir>/.claude/settings.local.json`
 * (see `ensureInstalledMerged`) so we never trash a user-authored file.
 *
 * Everything is idempotent: re-running on a file we already cleaned is a
 * no-op.
 */

/**
 * Per-task settings management is side-effect only now — there are no
 * materialised paths to hand back. The return type stays as a thin record so
 * call sites can distinguish "did something" (object) from "skipped — bad cwd
 * or malformed file" (null).
 */
export interface InstalledPaths {
  /** The settings.local.json file we wrote (or would have written). */
  settingsFile: string;
}

export async function ensureInstalled(cwd: string): Promise<InstalledPaths | null> {
  // We own the worktree dir, but the settings.local.json INSIDE it may still
  // hold `permissions.allow` entries we have to preserve across re-spawns:
  // legacy entries from older agetor builds, rules the user hand-added, and
  // entries left over from a direct `claude` invocation inside the worktree.
  // A fresh-object write would clobber those, so owned-worktree installs use
  // the same merge path as user-repo installs. A file that cannot be parsed
  // is left alone here too: it may be someone's edit in progress.
  return applyAgetorSettings(cwd, { sanitizeAllow: true });
}

/**
 * What a Claude launch calls for its cwd: `ensureInstalled` for a folder inside Agetor's own worktrees directory, the
 * refuse-on-malformed `ensureInstalledMerged` for anything else (the user's own repository), and in both cases only when
 * there is something to clean: a settings file that is absent or already clean is left alone, so a launch never creates a
 * file in the user's repository or reformats one. Never throws: a settings file that cannot be cleaned is no reason to
 * refuse the launch (Claude shows its own notice for a bad rule).
 */
export async function repairClaudeSettings(cwd: string): Promise<InstalledPaths | null> {
  try {
    const owned = path.resolve(dataDir, "worktrees") + path.sep;
    const isOwned = (path.resolve(cwd) + path.sep).startsWith(owned);
    return await applyAgetorSettings(cwd, { sanitizeAllow: isOwned, onlyIfChanged: true });
  } catch (e) {
    console.warn(`[agetor:hook-installer] cleaning ${cwd}/.claude/settings.local.json failed: ${(e as Error).message}`);
    return null;
  }
}

/** Filename suffix every materialised agetor hook script used. Recognising
 *  by suffix (not full path) means stale entries from a previous
 *  `AGETOR_DATA_DIR` location still get cleaned up — without this, a user
 *  who reset `~/.agetor` would accumulate dead `PreToolUse` rows on every
 *  reinstall. */
const AGETOR_HOOK_SUFFIX = "agetor-approval-hook.sh";

/** Well-known key under `mcpServers` that older agetor builds registered the
 *  `ask_user` MCP server under. We never re-add it; we only strip it so an
 *  upgrading install doesn't keep a dead registration pointing at a deleted
 *  launcher (which makes claude error on launch). */
const AGETOR_MCP_KEY = "agetor";

function isAgetorHook(h: unknown): boolean {
  if (!h || typeof h !== "object") return false;
  const cmd = (h as { command?: unknown }).command;
  return typeof cmd === "string" && cmd.endsWith(AGETOR_HOOK_SUFFIX);
}

/**
 * Merge-friendly installer for the user's source repo (isolation=none).
 *
 * Safe-merge semantics so we don't trash a user-authored settings file:
 *  1. Read the existing JSON if any. **Refuse to write when the file
 *     exists but isn't valid JSON** — overwriting a mid-edit broken file
 *     could lose user config the merge claims to preserve.
 *  2. Strip out any pre-existing agetor PreToolUse hook (recognised by
 *     command suffix; a user's hook in the same group stays) and the
 *     well-known `mcpServers.agetor` key so reinstalls clean up dead
 *     registrations a previous build wrote.
 *  3. Leave everything else (permissions allow-lists, other hooks, other
 *     MCP servers, anything else future claude versions add) untouched.
 *  4. Never write a CLAUDE.md — that's the user's file, and agetor no
 *     longer ships a system-prompt addendum.
 *
 * Returns null when the cwd doesn't exist OR the existing settings file
 * is malformed; otherwise the settings file path.
 */
export async function ensureInstalledMerged(cwd: string): Promise<InstalledPaths | null> {
  return applyAgetorSettings(cwd, { sanitizeAllow: false });
}

/** A real settings.local.json is a few KB; past this it is not ours to rewrite. */
const SETTINGS_MAX_BYTES = 1024 * 1024;

interface ApplyOpts {
  /** Strip `permissions.allow` entries claude's parser would reject (an
   *  empty pattern and the like, from earlier "Allow always" saves). Owned
   *  worktrees only — the file is agetor scratch there, so self-healing it
   *  is safe. For user repos we leave their version-controlled rules alone;
   *  claude's own startup dialog already surfaces a bad rule, and deleting
   *  the user's data on every session start would be a surprise mutation. */
  sanitizeAllow: boolean;
  /** Write only when the cleaning changed something: an absent or already clean file is not touched. */
  onlyIfChanged?: boolean;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Shared merge logic for both ensureInstalled (owned worktrees) and
 * ensureInstalledMerged (user repos). Reads the existing settings.local.json,
 * strips only the stale entries agetor owns (agetor's `hooks.PreToolUse`
 * hooks, `mcpServers.agetor`), optionally self-heals `permissions.allow`, and
 * writes back atomically. All other keys are preserved verbatim.
 */
async function applyAgetorSettings(
  cwd: string,
  opts: ApplyOpts,
): Promise<InstalledPaths | null> {
  // Every touch of the task's directory goes through task-dir-fs (D25): a
  // disclaimed child of Apple tools when the disclaim switch is on, in-process
  // otherwise. The core never stats, reads or writes inside `cwd` itself.
  if (!(await taskDirExists(cwd))) return null;

  // The extensions manager edits the same file (claude-ext/settings-edit.ts): from the read to the write, one of them at a time.
  const settingsFile = path.join(cwd, ".claude", "settings.local.json");
  return withSettingsPathLock(settingsFile, () => cleanSettingsFile(cwd, settingsFile, opts));
}

async function cleanSettingsFile(cwd: string, settingsFile: string, opts: ApplyOpts): Promise<InstalledPaths | null> {
  const name = path.basename(settingsFile);
  const read = await readClaudeDirFile(cwd, name, SETTINGS_MAX_BYTES);
  if (read.kind === "link" || read.kind === "error") {
    console.error(`[agetor:hook-installer] cannot read ${settingsFile}: ${read.kind === "link" ? "it is reached through a symbolic link" : read.message}. Skipping settings install.`);
    return null;
  }
  const text = read.kind === "ok" ? read.text : null;
  let settings: Json;
  try {
    // A byte order mark is read past, and a file that could not be written back as it is (`parseForRewrite`) is left alone.
    settings = parseForRewrite(text, settingsFile);
  } catch (e) {
    console.error(`[agetor:hook-installer] refusing to merge: ${(e as Error).message}`);
    return null;
  }

  const changed = [stripAgetorHooks(settings), stripAgetorMcp(settings), opts.sanitizeAllow && dropRejectedAllow(settings)].includes(true);
  if (!changed && (opts.onlyIfChanged || text !== null)) return { settingsFile };

  // Atomic write (temp file + rename, done inside task-dir-fs), never through a link at `.claude` or the file.
  const wrote = await writeClaudeDirFile(cwd, name, serializeLike(settings, text));
  if (wrote.kind !== "ok") {
    console.error(`[agetor:hook-installer] could not write ${settingsFile}: ${wrote.kind === "error" ? wrote.message : "it is reached through a symbolic link"}`);
    return null;
  }
  return { settingsFile };
}

/**
 * Agetor never installs a PreToolUse hook: AskUserQuestion / ExitPlanMode run
 * natively and tool approvals fall to claude's own modals. A previous build's
 * hook is taken out of its group so upgrading installs stop POSTing to the
 * removed /approvals endpoint; the user's hooks in that group stay. A group,
 * the event and `hooks` go only when agetor's hooks were all they held.
 */
function stripAgetorHooks(settings: Json): boolean {
  const hooks = Object.hasOwn(settings, "hooks") ? settings.hooks : undefined;
  if (!isObject(hooks) || !Object.hasOwn(hooks, "PreToolUse") || !Array.isArray(hooks.PreToolUse)) return false;
  let changed = false;
  const groups = hooks.PreToolUse.flatMap((group: unknown) => {
    if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isAgetorHook)) return [group];
    changed = true;
    const left = group.hooks.filter((h) => !isAgetorHook(h));
    return left.length > 0 ? [{ ...group, hooks: left }] : [];
  });
  if (!changed) return false;
  if (groups.length > 0) hooks.PreToolUse = groups;
  else delete hooks.PreToolUse;
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return true;
}

/**
 * Agetor never registers an MCP server. A stale `mcpServers.agetor` from a
 * previous build points at a deleted launcher, and claude would error trying
 * to spawn it at launch. Only that key is touched; `mcpServers` goes when it
 * was the only one.
 */
function stripAgetorMcp(settings: Json): boolean {
  const mcp = Object.hasOwn(settings, "mcpServers") ? settings.mcpServers : undefined;
  if (!isObject(mcp) || !Object.hasOwn(mcp, AGETOR_MCP_KEY)) return false;
  delete mcp[AGETOR_MCP_KEY];
  if (Object.keys(mcp).length === 0) delete settings.mcpServers;
  return true;
}

/**
 * The `permissions.allow` entries claude's settings parser would reject, left
 * by an old "Allow always" save: claude halts on a startup recovery dialog
 * for them. The same check as the manager's (`checkPermissionRule`), so a
 * rule Claude takes, inner parentheses included, is never deleted.
 */
function dropRejectedAllow(settings: Json): boolean {
  const perms = Object.hasOwn(settings, "permissions") ? settings.permissions : undefined;
  if (!isObject(perms) || !Array.isArray(perms.allow)) return false;
  const kept = perms.allow.filter((e): e is string => typeof e === "string" && checkPermissionRule(e, "allow").ok);
  if (kept.length === perms.allow.length) return false;
  perms.allow = kept;
  return true;
}
