import path from "node:path";
import { readTaskDirFile, taskDirExists, writeTaskDirFileAtomic } from "./task-dir-fs.ts";
import { isValidPermissionEntry } from "../shared/claude-permissions.ts";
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
  // the same merge path as user-repo installs — only relaxed on the
  // malformed-JSON branch (we wrote the file last; if it's malformed, that's
  // our bug to recover from, not the user's data).
  return applyAgetorSettings(cwd, {
    refuseOnMalformed: false,
    sanitizeAllow: true,
  });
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
    return await applyAgetorSettings(cwd, {
      refuseOnMalformed: !isOwned,
      sanitizeAllow: isOwned,
      onlyIfChanged: true,
    });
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

function isAgetorHookEntry(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const inner = (e as { hooks?: unknown }).hooks;
  if (!Array.isArray(inner)) return false;
  return inner.some((h) => {
    if (!h || typeof h !== "object") return false;
    const cmd = (h as { command?: unknown }).command;
    return typeof cmd === "string" && cmd.endsWith(AGETOR_HOOK_SUFFIX);
  });
}

/**
 * Merge-friendly installer for the user's source repo (isolation=none).
 *
 * Safe-merge semantics so we don't trash a user-authored settings file:
 *  1. Read the existing JSON if any. **Refuse to write when the file
 *     exists but isn't valid JSON** — overwriting a mid-edit broken file
 *     could lose user config the merge claims to preserve.
 *  2. Strip out any pre-existing agetor PreToolUse hook entry (recognised
 *     by command suffix) and the well-known `mcpServers.agetor` key so
 *     reinstalls clean up dead registrations a previous build wrote.
 *  3. Leave everything else (permissions allow-lists, other hooks, other
 *     MCP servers, anything else future claude versions add) untouched.
 *  4. Never write a CLAUDE.md — that's the user's file, and agetor no
 *     longer ships a system-prompt addendum.
 *
 * Returns null when the cwd doesn't exist OR the existing settings file
 * is malformed; otherwise the settings file path.
 */
export async function ensureInstalledMerged(cwd: string): Promise<InstalledPaths | null> {
  return applyAgetorSettings(cwd, {
    refuseOnMalformed: true,
    sanitizeAllow: false,
  });
}

/** A real settings.local.json is a few KB; past this it is not ours to rewrite. */
const SETTINGS_MAX_BYTES = 1024 * 1024;

interface ApplyOpts {
  /** When the existing settings.local.json is unparseable, refuse to write
   *  (preserves the user's broken edit so they can fix it). When false,
   *  log and proceed with an empty base — for owned worktrees, the file
   *  is ours and a malformed state is our bug to recover from. */
  refuseOnMalformed: boolean;
  /** Strip `permissions.allow` entries claude's parser would reject (empty/
   *  paren/newline patterns earlier "Allow always" saves wrote). Owned
   *  worktrees only — the file is agetor scratch there, so self-healing it
   *  is safe. For user repos we leave their version-controlled rules alone;
   *  claude's own startup dialog already surfaces a bad rule, and deleting
   *  the user's data on every session start would be a surprise mutation. */
  sanitizeAllow: boolean;
  /** Write only when the cleaned settings differ from what the file held (or the file was malformed and is being replaced):
   *  an absent or already clean file is not touched. */
  onlyIfChanged?: boolean;
}

/**
 * Shared merge logic for both ensureInstalled (owned worktrees) and
 * ensureInstalledMerged (user repos). Reads the existing settings.local.json,
 * strips only the stale keys agetor owns (`hooks.PreToolUse` agetor entries,
 * `mcpServers.agetor`), optionally self-heals `permissions.allow`, and writes
 * back atomically. All other keys are preserved verbatim.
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
  return withSettingsPathLock(settingsFile, () => cleanSettingsFile(settingsFile, opts));
}

async function cleanSettingsFile(settingsFile: string, opts: ApplyOpts): Promise<InstalledPaths | null> {
  // Read & parse existing settings. The `.claude` directory is created by the
  // final write (`mkdirParent`); the only early returns below are for a file
  // that already exists, so the directory exists after every non-null result.
  let settings: Record<string, unknown> = {};
  let replacingMalformed = false;
  const read = await readTaskDirFile(settingsFile, SETTINGS_MAX_BYTES);
  if (read.kind === "error") {
    console.error(
      `[agetor:hook-installer] cannot read ${settingsFile}: ${read.message}. ` +
      `Skipping settings install.`,
    );
    return null;
  }
  if (read.kind === "ok") {
    const raw = read.text;
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          settings = parsed as Record<string, unknown>;
        } else if (opts.refuseOnMalformed) {
          console.error(
            `[agetor:hook-installer] ${settingsFile} is not a JSON object (got ` +
            `${Array.isArray(parsed) ? "array" : typeof parsed}). Skipping merge.`,
          );
          return null;
        } else {
          console.warn(
            `[agetor:hook-installer] ${settingsFile} is not a JSON object — overwriting (owned worktree).`,
          );
          replacingMalformed = true;
        }
      } catch (e) {
        if (opts.refuseOnMalformed) {
          console.error(
            `[agetor:hook-installer] refusing to merge: ${settingsFile} is not valid JSON. ` +
            `Fix or delete the file to enable interactive approval cards. (${(e as Error).message})`,
          );
          return null;
        }
        console.warn(
          `[agetor:hook-installer] overwriting malformed ${settingsFile}: ${(e as Error).message}`,
        );
        replacingMalformed = true;
      }
    }
  }

  const before = JSON.stringify(settings);

  // Hooks: agetor never installs a PreToolUse hook. The two modal-deadlock
  // tools (AskUserQuestion / ExitPlanMode) run natively now, and tool-call
  // approvals fall to claude's own permission modals. We still STRIP any stale agetor hook entry a
  // previous build wrote, so upgrading installs clean up the old interception
  // on the next spawn (and never POST to the removed /approvals endpoint). If
  // that leaves PreToolUse empty, drop the key so we don't leave an empty
  // array behind in the user's settings file.
  const hooks = (settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks))
    ? settings.hooks as Record<string, unknown>
    : {};
  const preToolUseRaw = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse as unknown[] : [];
  const preToolUse = preToolUseRaw.filter((e) => !isAgetorHookEntry(e));
  if (preToolUse.length > 0) {
    hooks.PreToolUse = preToolUse;
  } else {
    delete hooks.PreToolUse;
  }
  if (Object.keys(hooks).length > 0) settings.hooks = hooks;
  else delete settings.hooks;

  // MCP server: agetor never registers one. We STRIP any stale
  // `mcpServers.agetor` a previous build wrote, so an upgrading install
  // doesn't keep a dead registration pointing at a now-deleted launcher —
  // claude would otherwise error trying to spawn it at launch. We only touch
  // the well-known `agetor` key; every other MCP server is left untouched. If
  // dropping it empties the object, drop `mcpServers` too (mirrors the empty-
  // PreToolUse handling above).
  if (settings.mcpServers && typeof settings.mcpServers === "object" && !Array.isArray(settings.mcpServers)) {
    const mcp = settings.mcpServers as Record<string, unknown>;
    if (AGETOR_MCP_KEY in mcp) {
      delete mcp[AGETOR_MCP_KEY];
      if (Object.keys(mcp).length === 0) delete settings.mcpServers;
      else settings.mcpServers = mcp;
    }
  }

  // Sanitize permissions.allow: strip any entry claude's settings parser
  // would reject (empty/paren/newline patterns earlier versions wrote).
  // Left in place they make claude halt on a startup recovery dialog the
  // moment the session launches. Runs on every session start, so this
  // self-heals a settings file poisoned by an old "Allow always" save.
  // Owned worktrees only (opts.sanitizeAllow) — we never silently delete a
  // user repo's own permission rules.
  if (opts.sanitizeAllow) {
    const perms = settings.permissions;
    if (perms && typeof perms === "object" && !Array.isArray(perms)) {
      const allow = (perms as Record<string, unknown>).allow;
      if (Array.isArray(allow)) {
        (perms as Record<string, unknown>).allow = allow.filter(
          (e): e is string => typeof e === "string" && isValidPermissionEntry(e),
        );
      }
    }
  }

  if (opts.onlyIfChanged && !replacingMalformed && JSON.stringify(settings) === before) return { settingsFile };

  // Atomic write (temp file + rename, done inside task-dir-fs): a partial write
  // can never leave settings.local.json corrupted, which matters because this
  // merges into the file on every task spawn while preserving any pre-existing
  // user / legacy entries underneath.
  await writeTaskDirFileAtomic(settingsFile, JSON.stringify(settings, null, 2), { mkdirParent: true });

  return { settingsFile };
}
