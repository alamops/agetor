import { homedir } from "node:os";
import path from "node:path";
import { findAtTokens } from "../shared/at-refs.ts";
import type { AgentKind, AvailableCommand, AvailableExtension, EntrySource } from "../shared/types.ts";
import { lookupRepoRoots, resolveRepoKey } from "./claude-trust.ts";
import { currentGitHelperAuthority, withGitHelperAuthority } from "./core-spawn.ts";
import { makeConfigRead, settingsLayers } from "./claude-ext/config-read.ts";
import { realSettingsFoldersDeps, settingsFoldersOf, settingsFoldersOfNewWorktree, type SettingsFolders } from "./claude-ext/settings-files.ts";
import {
  discoveryFs,
  markdownTree,
  safeParseJson,
  singleFile,
  skillsDir,
  type DiscoveryReader,
  type DiscoverySelector,
} from "./discovery-fs.ts";
import { IS_MAC, IS_WINDOWS } from "./platform.ts";
import {
  emptyProjectTree,
  loadDiskProjectTree,
  loadRefProjectTree,
  PROJECT_CAPABILITY_PATHSPECS,
  type ProjectTree,
} from "./ref-tree.ts";
import { taskDirRealpath } from "./task-dir-fs.ts";
import { copilotHome } from "./copilot-home.ts";
import { claudeConfigDirFor, claudeJsonDirFor, codexHomeFor } from "./harness-config-root.ts";
import type { ApiCaller } from "./route-policy.ts";
import { repoRoot } from "./worktree.ts";

// `safeReadJsonCached` lives in discovery-fs.ts (the in-process half of the
// discovery filesystem seam); re-exported for `harness-discovery.ts`.
export { safeReadJsonCached } from "./discovery-fs.ts";

export type { AvailableCommand, AvailableExtension, EntrySource } from "../shared/types.ts";

/**
 * Pull a short description for an entry. Prefers a YAML `description:` field in
 * the frontmatter (the convention both Claude Code commands and skills use),
 * then falls back to the first non-blank, non-heading line.
 */
function readMdSummary(text: string): string {
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  if (fm) {
    const desc = /^description:\s*(.+)$/m.exec(fm[1]!);
    if (desc) return desc[1]!.trim().replace(/^["']|["']$/g, "");
  }
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#") || line.startsWith("---")) continue;
    return line.slice(0, 200);
  }
  return "";
}

/** The `name:` field of a markdown file's YAML frontmatter, or null. */
function readMdFrontmatterName(text: string): string | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!fm) return null;
  const m = /^name:\s*(.+)$/m.exec(fm[1]!);
  if (!m) return null;
  const name = m[1]!.trim().replace(/^["']|["']$/g, "").trim();
  return name || null;
}

/**
 * Walk a commands directory (`relDir`, root-relative to `tree`), treating
 * nested folders as `parent:child` namespaces (the convention both Claude
 * Code and `bunx claudeup`-style tooling adopt). Reads through a
 * `ProjectTree` rather than the filesystem directly so the exact same walk
 * serves live disk, a git ref, or a plugin's install dir.
 */
/**
 * Bounds on the commands walk. A disk tree follows directory symlinks, so links
 * back to a folder the walk is inside (`a -> .`) are skipped by identity; the
 * bounds are a backstop for anything else deep or wide. Real command
 * namespaces are one or two levels deep.
 */
export const COMMANDS_WALK_MAX_DEPTH = 8;
export const COMMANDS_WALK_MAX_ENTRIES = 5000;

function discoverCommands(tree: ProjectTree, relDir: string, source: EntrySource): AvailableCommand[] {
  const out: AvailableCommand[] = [];
  let budget = COMMANDS_WALK_MAX_ENTRIES;
  // The folders the walk is inside (by identity): a symlink back to one of them is a cycle and is skipped.
  const ancestors = new Set<string>();
  const walk = (curRel: string, prefix: string, depth: number) => {
    const key = tree.dirKey?.(curRel) ?? null;
    if (key !== null) {
      if (ancestors.has(key)) return;
      ancestors.add(key);
    }
    for (const entry of tree.list(curRel)) {
      if (--budget < 0) break;
      const p = curRel ? `${curRel}/${entry.name}` : entry.name;
      if (entry.isDir) {
        if (depth < COMMANDS_WALK_MAX_DEPTH) walk(p, prefix + entry.name + ":", depth + 1);
      } else if (entry.name.endsWith(".md")) {
        const cmdName = prefix + entry.name.slice(0, -3);
        out.push({
          name: "/" + cmdName,
          description: readMdSummary(tree.read(p) ?? ""),
          source,
          kind: "command",
        });
      }
    }
    if (key !== null) ancestors.delete(key);
  };
  walk(relDir, "", 0);
  return out;
}

/**
 * A "skill" is a folder under `skills/` containing a SKILL.md file. The folder
 * name is the slash-invokable name.
 *
 * Gates on `tree.read(...) != null`, not on the file merely existing: a
 * `SKILL.md` that exists but can't be produced as text (unreadable due to
 * permissions, or a directory named `SKILL.md`) is now omitted entirely
 * rather than listed with an empty description — an intentional behavior
 * change from the pre-`ProjectTree` walk. `ProjectTree` has no separate
 * "exists" notion distinct from "read successfully" (see `list`/`read` on
 * the interface), and a skill agetor can't describe isn't one worth
 * offering in the autocomplete.
 */
function discoverSkills(tree: ProjectTree, relDir: string, source: EntrySource): AvailableCommand[] {
  const out: AvailableCommand[] = [];
  for (const entry of tree.list(relDir)) {
    if (!entry.isDir) continue;
    const text = tree.read(`${relDir}/${entry.name}/SKILL.md`);
    if (text == null) continue;
    out.push({
      name: "/" + entry.name,
      description: readMdSummary(text),
      source,
      kind: "skill",
    });
  }
  return out;
}

/**
 * GitHub Copilot custom agents: flat `*.md` files under `relDir` (user
 * `$COPILOT_HOME/agents`, project `.github/agents`). The name is the
 * frontmatter `name:` when present, else the filename minus `.agent.md` /
 * `.md`. Returned as extension rows (`kind: "agent"`, insert `@<name>`) since
 * agents aren't slash-invokable. The inserted mention must survive the shared
 * `@` tokenizer as ONE bare token, so a frontmatter name with whitespace falls
 * back to the filename stem, and an agent whose stem has whitespace too is
 * skipped rather than offered as a mention that would split mid-name.
 */
/** True when `@<name>` reads back through the shared `@` tokenizer as exactly
 *  one bare token covering the whole name — no whitespace splitting it, no
 *  trailing sentence punctuation the tokenizer would strip, no leading `"`. */
function isBareMentionName(name: string): boolean {
  const mention = "@" + name;
  const tokens = findAtTokens(mention);
  return tokens.length === 1 && !tokens[0]!.quoted && tokens[0]!.raw === mention;
}

function discoverCopilotAgents(tree: ProjectTree, relDir: string, source: "user" | "project"): AvailableExtension[] {
  const out: AvailableExtension[] = [];
  for (const entry of tree.list(relDir)) {
    if (entry.isDir || !entry.name.endsWith(".md")) continue;
    const text = tree.read(`${relDir}/${entry.name}`);
    if (text == null) continue;
    const fileBase = entry.name.endsWith(".agent.md") ? entry.name.slice(0, -".agent.md".length) : entry.name.slice(0, -".md".length);
    const name = [readMdFrontmatterName(text), fileBase].find((n) => !!n && isBareMentionName(n));
    if (!name) continue;
    out.push({
      name,
      insert: "@" + name,
      description: readMdSummary(text) || "Custom agent",
      source,
      kind: "agent",
    });
  }
  return out;
}

/**
 * Curated snapshot of binary-baked built-in commands + skills.
 * These have NO on-disk discovery surface (no manifest, no `--list` flag), so
 * enumerating them means hand-maintaining the set worth dropping into a task
 * prompt. Kept deliberately tight: actionable coding-workflow entries only,
 * not interactive/TUI meta (`/clear`, `/compact`, `/config`, `/model`,
 * `/settings`, `/help`, …), which make no sense as a task.
 */
const CLAUDE_BUILTINS: ReadonlyArray<{ name: string; description: string; kind: "command" | "skill" }> = [
  { name: "/init", description: "Initialize a new CLAUDE.md file with codebase documentation", kind: "command" },
  { name: "/review", description: "Review a pull request", kind: "command" },
  { name: "/security-review", description: "Complete a security review of the pending changes on the current branch", kind: "command" },
  { name: "/code-review", description: "Review the current diff for correctness bugs and reuse/simplification/efficiency cleanups", kind: "skill" },
  { name: "/simplify", description: "Review the changed code for reuse, simplification, and efficiency, then apply the fixes", kind: "skill" },
  { name: "/verify", description: "Verify a change works by running the app and observing real behavior", kind: "skill" },
  { name: "/run", description: "Launch and drive this project's app to confirm a change works", kind: "skill" },
];

const CODEX_BUILTINS: ReadonlyArray<{ name: string; description: string; kind: "command" | "skill" }> = [
  { name: "/init", description: "Create an AGENTS.md file with project-specific guidance for Codex", kind: "command" },
  { name: "/review", description: "Review current changes and find issues", kind: "command" },
];

// cursor-agent's slash-command surface is unverified against a real binary
// (no `--list` flag, no docs page enumerating built-ins as of this writing).
// v1 ships zero curated built-ins rather than guess wrong; revisit once
// `mapCursorEvent` has been live-verified against a real cursor-agent run
// (see plan open question 8).
const CURSOR_BUILTINS: ReadonlyArray<{ name: string; description: string; kind: "command" | "skill" }> = [];

/** The harness's built-in commands/skills as AvailableCommand rows. */
function builtinCommands(agent: AgentKind): AvailableCommand[] {
  let builtins: ReadonlyArray<{ name: string; description: string; kind: "command" | "skill" }>;
  switch (agent) {
    case "claude-code":
      builtins = CLAUDE_BUILTINS;
      break;
    case "codex":
      builtins = CODEX_BUILTINS;
      break;
    case "cursor":
      builtins = CURSOR_BUILTINS;
      break;
    default:
      builtins = [];
  }
  return builtins.map((b) => ({ name: b.name, description: b.description, source: "builtin", kind: b.kind }));
}

/** The built-in account's Codex root (process `CODEX_HOME`, else `~/.codex`). */
function defaultCodexHome(): string {
  return codexHomeFor({ home: null, env: null });
}

/** CODEX_HOME as a spawned codex sees it — the shared resolver that mirrors
 *  `harnessEnv` (harness-config-root.ts): the env map's CODEX_HOME, then
 *  `<harnessHome>/.codex`, then the process CODEX_HOME, then an env-map
 *  HOME's `.codex`, else `~/.codex`. */
function codexHome(opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null }): string {
  return codexHomeFor({ home: opts.harnessHome ?? null, env: opts.harnessEnv ?? null });
}

function codexSystemSkills(home: string, reader: DiscoveryReader): AvailableCommand[] {
  const primary = discoverSkills(reader.tree(home), "skills/.system", "builtin");
  if (primary.length > 0 || home === defaultCodexHome()) return primary;
  return discoverSkills(reader.tree(defaultCodexHome()), "skills/.system", "builtin");
}

/**
 * Root-relative paths capability discovery ever reads at a git ref, as
 * glob-equivalent regexes. Kept tight (rather than reading every `.claude`/
 * `.codex` file `loadRefProjectTree`'s default pathspecs would list) so a
 * ref checkout never pulls in unrelated project files — mirrors exactly
 * what `listAvailableCommands`/`readEnabledPlugins`/
 * `discoverMcpAndPluginExtensions` read from disk today. The list is the
 * union across kinds, so a claude or codex ref read may also fetch a
 * cursor/fx `SKILL.md` it will not surface.
 */
const CAPABILITY_READ_PATTERNS: RegExp[] = [
  /^\.claude\/commands\/.+\.md$/,
  /^\.claude\/skills\/[^/]+\/SKILL\.md$/,
  /^\.claude\/settings\.json$/,
  /^\.claude\/settings\.local\.json$/,
  /^\.mcp\.json$/,
  // GitHub Copilot: project skills / MCP / custom agents under `.github/`
  // (`.agents/skills` and `.claude/skills` are matched above).
  /^\.github\/skills\/[^/]+\/SKILL\.md$/,
  /^\.github\/mcp\.json$/,
  /^\.github\/agents\/[^/]+\.md$/,
  /^\.codex\/prompts\/.+\.md$/,
  /^\.codex\/skills\/[^/]+\/SKILL\.md$/,
  /^\.codex\/config\.toml$/,
  // cursor / fx project skills: one-level SKILL.md only. Cursor MCP is the
  // one extra file under `.cursor/` — same `mcpServers` object as `.mcp.json`.
  /^\.cursor\/mcp\.json$/,
  /^\.cursor\/skills\/[^/]+\/SKILL\.md$/,
  /^\.agents\/skills\/[^/]+\/SKILL\.md$/,
  /^\.grok\/skills\/[^/]+\/SKILL\.md$/,
  /^\.fx\/skills\/[^/]+\/SKILL\.md$/,
  /^\.opencode\/skills\/[^/]+\/SKILL\.md$/,
  /^\.claw\/skills\/[^/]+\/SKILL\.md$/,
  /^skills\/[^/]+\/SKILL\.md$/,
  // opencode: markdown commands under `.opencode/command(s)/` (nested folders
  // allowed, as for claude) and the project `opencode.json[c]` MCP config.
  // Its project skills live under `.opencode`/`.claude`/`.agents` `skills/`,
  // which are already matched above.
  /^\.opencode\/commands?\/.+\.md$/,
  /^opencode\.jsonc?$/,
];

const CURSOR_USER_SKILL_DIRS = [".cursor/skills", ".claude/skills", ".codex/skills", ".grok/skills", ".agents/skills"];
const FX_USER_SKILL_DIRS = [".fx/skills", ".config/opencode/skills", ".codex/skills", ".claude/skills", ".agents/skills", ".claw/skills"];
/**
 * OpenCode's user-level skill dirs, relative to the harness HOME (or the
 * process home). Earlier entries win a same-name clash, matching the other
 * multi-root kinds. Exported for `bundle.ts`' user-level skill gate.
 */
export const OPENCODE_USER_SKILL_DIRS: readonly string[] = [".config/opencode/skills", ".claude/skills", ".agents/skills"];
const OPENCODE_PROJECT_SKILL_DIRS = [".opencode/skills", ".claude/skills", ".agents/skills"];
/** Markdown command dirs; OpenCode reads both the singular and plural spelling. */
const OPENCODE_USER_COMMAND_DIRS = [".config/opencode/command", ".config/opencode/commands"];
const OPENCODE_PROJECT_COMMAND_DIRS = [".opencode/command", ".opencode/commands"];
const OPENCODE_CONFIG_FILES = ["opencode.json", "opencode.jsonc"];
const FX_PROJECT_SKILL_DIRS = [".fx/skills", "skills", ".opencode/skills", ".codex/skills", ".claude/skills", ".agents/skills", ".claw/skills"];

// GitHub Copilot: user skills live in `$COPILOT_HOME/skills` (walked on its own
// tree) plus HOME-relative `.agents/skills`; project skills in these dirs.
const COPILOT_USER_HOME_SKILL_DIRS = [".agents/skills"];
const COPILOT_PROJECT_SKILL_DIRS = [".github/skills", ".agents/skills", ".claude/skills"];

/** `$COPILOT_HOME` for a copilot harness (harness env map, then harness.home,
 *  then the process env, then `~/.copilot`). */
function copilotHomeFor(opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null }): string {
  return copilotHome({ harnessHome: opts.harnessHome, harnessEnv: opts.harnessEnv });
}

/** HOME for copilot's HOME-relative `~/.agents/skills`. `harness.home` is the
 *  COPILOT_HOME (not a HOME), so only an explicit env-map HOME overrides. */
function copilotUserHome(opts: { harnessEnv?: Record<string, string> | null }): string {
  return opts.harnessEnv?.HOME || homedir();
}

/** HOME for cursor/fx/opencode. An explicit harness-env HOME wins, matching spawn
 *  (`harnessEnv` writes HOME from `harness.home` and then lets the env map
 *  overwrite it). Else the harness home, else the process home. */
function homeForHomeKinds(opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null }): string {
  return opts.harnessEnv?.HOME || opts.harnessHome || homedir();
}

/** Where an OpenCode of this harness reads the user's settings: as its launch sets it (`buildCommand`), then as the user's shell does. */
function opencodeConfigDir(opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null }): string {
  const xdg = opts.harnessEnv?.XDG_CONFIG_HOME || (opts.harnessHome ? "" : process.env.XDG_CONFIG_HOME);
  return path.join(xdg || path.join(homeForHomeKinds(opts), ".config"), "opencode");
}

function isDiscoveredCapabilityPath(relPath: string): boolean {
  return CAPABILITY_READ_PATTERNS.some((re) => re.test(relPath));
}

/** The files Claude reads in one folder's `.claude`: its settings, skills and commands (`claudeSkillFolders`). */
const CLAUDE_FOLDER_PATTERNS: RegExp[] = [
  /^\.claude\/commands\/.+\.md$/,
  /^\.claude\/skills\/[^/]+\/SKILL\.md$/,
  /^\.claude\/settings\.json$/,
  /^\.claude\/settings\.local\.json$/,
];
const isClaudeFolderPath = (rel: string): boolean => CLAUDE_FOLDER_PATTERNS.some((re) => re.test(rel));

/** Whether `folder` is `root` or below it, as the two are spelled. */
function isWithin(root: string, folder: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(folder));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const sameFolder = (a: string, b: string): boolean => {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return IS_MAC || IS_WINDOWS ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/**
 * The folders whose `.claude/skills` and `.claude/commands` Claude loads for a session in `cwd`, nearest first. Measured on claude
 * 2.1.352 through `initialize` and `getSkillsDialog`, with no prompt sent (R2-S11):
 * - in a repository, every folder from the session's folder up to the top level of its checkout (a worktree's own top level,
 *   never the main checkout), and none above it;
 * - outside a repository, every folder up to the root of the disk, but neither the home folder nor any folder above it.
 *
 * Of two skills, or two commands, of one name the nearest is the one `/name` runs, and a skill is taken before a command of the
 * same name wherever each is. `top` is the checkout's top level as git names it (null outside a repository), and `cwd` must be
 * spelled the same way (`claudeSessionFolder`); one that is not below `top` gives `top` alone. `home` is the session's home, in
 * every spelling it may be met in (`claudeSessionHome`).
 */
export function claudeSkillFolders(cwd: string, top: string | null, home: string | readonly string[]): string[] {
  const start = path.resolve(cwd);
  const homes = typeof home === "string" ? [home] : home;
  const isHome = (dir: string): boolean => homes.some((h) => sameFolder(dir, h));
  if (top !== null && !isWithin(top, start)) return isHome(top) ? [] : [path.resolve(top)];
  const out: string[] = [];
  for (let dir = start; !isHome(dir); dir = path.dirname(dir)) {
    out.push(dir);
    if ((top !== null && sameFolder(dir, top)) || path.dirname(dir) === dir) break;
  }
  return out;
}

/** `workdir` spelled as git spells its checkout's top level: git names the real folder, and a task's folder may be reached through a link. */
async function claudeSessionFolder(workdir: string, top: string | null): Promise<string> {
  if (top === null || isWithin(top, workdir)) return workdir;
  return (await taskDirRealpath(workdir)) ?? workdir;
}

/**
 * The home folder a spawned `claude` has: the harness env map's, else Agetor's. As it is spelled, and its real path: git names
 * real folders, and a home folder can be reached through a link.
 */
async function claudeSessionHome(opts: { harnessEnv?: Record<string, string> | null }): Promise<string[]> {
  const home = opts.harnessEnv?.HOME || homedir();
  const real = await taskDirRealpath(home);
  return real === null ? [home] : [home, real];
}

/** A project skill or command a Claude session loads, and where it is. */
export interface ClaudeProjectEntry {
  /** Without the `/`. A command in a sub-folder of `.claude/commands` has a `:` in it. */
  name: string;
  description: string;
  kind: "skill" | "command";
  /** The folder whose `.claude` holds it. */
  folder: string;
  /** The skill's folder, or the command's file. */
  path: string;
}

/** What `trees[i]` (the tree of `folders[i]`) holds, in the order Claude takes it: skills nearest first, then commands nearest first. */
function claudeProjectEntriesOf(folders: readonly string[], trees: readonly ProjectTree[]): ClaudeProjectEntry[] {
  const out: ClaudeProjectEntry[] = [];
  folders.forEach((folder, i) => {
    for (const c of discoverSkills(trees[i]!, ".claude/skills", "project")) {
      const name = c.name.slice(1);
      out.push({ name, description: c.description, kind: "skill", folder, path: path.join(folder, ".claude", "skills", name) });
    }
  });
  folders.forEach((folder, i) => {
    for (const c of discoverCommands(trees[i]!, ".claude/commands", "project")) {
      const name = c.name.slice(1);
      out.push({ name, description: c.description, kind: "command", folder, path: `${path.join(folder, ".claude", "commands", ...name.split(":"))}.md` });
    }
  });
  return out;
}

/**
 * Every project skill and command a Claude session in `workdir` loads, in the order Claude takes them, one a nearer one of the
 * same name hides included, as Claude's skills dialog lists them. The folders are `claudeSkillFolders`', read through the
 * discovery filesystem (a disclaimed child while that switch is on). For the Skills tab's paths, which `listAgentCapabilities`
 * does not give.
 */
export async function listClaudeProjectEntries(opts: { workdir: string; harnessEnv?: Record<string, string> | null }): Promise<ClaudeProjectEntry[]> {
  const top = await repoRoot(opts.workdir);
  const folders = claudeSkillFolders(await claudeSessionFolder(opts.workdir, top), top, await claudeSessionHome(opts));
  const reader = await discoveryFs().load(folders.flatMap(claudeFolderSelectors));
  return claudeProjectEntriesOf(folders, folders.map((f) => reader.tree(f)));
}

/** One folder's skills and commands, for the discovery filesystem. */
const claudeFolderSelectors = (folder: string): DiscoverySelector[] => [
  markdownTree(path.join(folder, ".claude", "commands")),
  skillsDir(path.join(folder, ".claude", "skills")),
];

/**
 * Loads the live-disk project tree for `root` somewhere other than the core
 * process (`callerProjectTree` for a CLI-token caller). `shouldRead(rel)` says
 * which files' content discovery actually parses.
 */
export type ProjectTreeLoader = (root: string, shouldRead: (rel: string) => boolean) => Promise<ProjectTree>;

/**
 * Resolve the `ProjectTree` capability discovery should read project-level
 * entries from: `null` when there's no root at all (matches today's "no
 * workdir ⇒ no project entries"); the ref's committed tree — scoped to
 * `CAPABILITY_READ_PATTERNS` — when `branch` is a non-empty ref; otherwise
 * live disk, byte-identical to pre-ref-mode behavior. Takes `branch` directly
 * (not an `opts` bag) — `workdir` was accepted here once but never read;
 * `root` (already resolved from `workdir` by the caller) is what matters.
 *
 * An unresolvable ref (unknown ref, `root` not a git repo) deliberately
 * degrades to `emptyProjectTree()` rather than falling back to disk — the
 * owner's call: a ref-scoped request that can't be honored should show no
 * project rows, not a possibly-misleading disk snapshot.
 */
export async function resolveProjectTree(
  branch: string | null | undefined,
  root: string | null,
  projectTreeLoader?: ProjectTreeLoader,
  caller?: ApiCaller | null,
): Promise<ProjectTree | null> {
  if (root == null) return null;
  const trimmedBranch = branch?.trim();
  if (!trimmedBranch) {
    // Live-disk mode. A caller-supplied loader replaces the in-process read:
    // the HTTP route passes one for a CLI-token caller so a caller-named
    // workdir is read by a disclaimed child, not by the core (D24).
    // `isDiscoveredCapabilityPath` is the `shouldRead` filter — only the files
    // discovery parses are loaded as content. The in-process read is a bounded
    // walk that yields to the event loop, so a huge project folder can't stall
    // the core.
    return projectTreeLoader
      ? projectTreeLoader(root, isDiscoveredCapabilityPath)
      : loadDiskProjectTree(root, PROJECT_CAPABILITY_PATHSPECS, isDiscoveredCapabilityPath);
  }
  const tree = await loadRefProjectTree(root, trimmedBranch, { shouldRead: isDiscoveredCapabilityPath, caller });
  return tree ?? emptyProjectTree();
}

// ---------------------------------------------------------------------------
// Discovery data: every file one request reads, fetched up front.
//
// All filesystem access goes through `DiscoveryFs` (discovery-fs.ts). While the
// disclaim switch is on, each stage below is a handful of disclaimed children
// — one `find -L` per selector shape, then one `tar` (user-level files + the
// live project tree together; then, once `installed_plugins.json` is known,
// every active plugin's files together), so a symlink an agent plants
// in a skills dir, a plugin `installPath` or the project can never make the core
// open a protected folder under Agetor's TCC identity. With the switch off the
// same code reads the disk in-process, as it always did. The parsers below stay
// synchronous and only see a `DiscoveryReader` / `ProjectTree`.
// ---------------------------------------------------------------------------

/** What one discovery request reads, resolved before any parsing. */
interface DiscoveryData {
  /** Repo root of the workdir (or the workdir itself); null without a workdir. */
  root: string | null;
  /** Project-level tree (live disk, a git ref, or the loader's); null without a root. */
  projectTree: ProjectTree | null;
  /** User-level files: config dirs, `settings.json`, `installed_plugins.json`, … */
  reader: DiscoveryReader;
  /** Active plugins' install dirs (same as `reader` when there are none). */
  pluginReader: DiscoveryReader;
  /** The files plugin manifests name for their MCP servers (same as
   *  `pluginReader` when there are none). */
  pluginServerReader: DiscoveryReader;
  /** Plugins a spawned claude would load (claude-code only). */
  active: ActivePlugin[];
  /** Parsed `~/.claude.json` (claude-code only), else null. */
  claudeJson: any;
  /** Folders Claude may have stored this workdir's per-repository state under
   *  (claude-code only), most authoritative first. */
  claudeKeys: string[];
  /** claude-code: the folders whose skills and commands the session loads (`claudeSkillFolders`), and a tree of each. */
  claudeFolders: string[];
  claudeTrees: ProjectTree[];
  /** claude-code: the `mcpServers` of each `.mcp.json` the session reads, the nearest first. */
  mcpJsonServers: unknown[];
}

const REPO_KEY_TTL_MS = 60_000;
const REPO_KEY_MAX_ENTRIES = 256;

/**
 * `lookup` (a child process per call) behind a small TTL cache, so a burst of
 * discovery requests for one workdir asks git once. Concurrent requests share
 * the running lookup. A lookup that answers null or throws is not kept: the
 * caller gets null and the next request asks again.
 *
 * Entries are per caller authority, like `repoRoot`'s: an answer git gave with
 * AgetorGit.app's macOS grant (the app caller) never answers another caller,
 * and the lookup itself runs under that authority. `gitHelper` defaults to the
 * running request's.
 */
export function createRepoKeyCache<T = string>(
  lookup: (dir: string) => Promise<T | null>,
  now: () => number = Date.now,
): (dir: string, opts?: { gitHelper?: boolean }) => Promise<T | null> {
  const entries = new Map<string, { expiresAt: number; key: Promise<T | null> }>();
  return (dir, opts = {}) => {
    const gitHelper = opts.gitHelper ?? currentGitHelperAuthority();
    const id = `${gitHelper ? "app" : "direct"}\0${dir}`;
    const hit = entries.get(id);
    if (hit && now() < hit.expiresAt) return hit.key;
    const entry = { expiresAt: now() + REPO_KEY_TTL_MS, key: withGitHelperAuthority(gitHelper, () => lookup(dir)).catch(() => null) };
    // Re-inserted at the end, so the first entry is always the oldest lookup.
    entries.delete(id);
    entries.set(id, entry);
    if (entries.size > REPO_KEY_MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    void entry.key.then((key) => {
      if (key === null && entries.get(id) === entry) entries.delete(id);
    });
    return entry.key;
  };
}

/**
 * The folder Claude files a workdir's per-repository state under: the main
 * checkout's real path, for a linked worktree too, or the folder's own where it
 * has no repository. Null when git could not say.
 */
const claudeRepoKey = createRepoKeyCache(resolveRepoKey);

/**
 * Where Claude reads the settings of a session in a folder (`settingsFoldersOf`). Null when that could not be told: an
 * answer with no place for "Only me" is not kept, so the next request asks again.
 */
const claudeSettingsFolders = createRepoKeyCache<SettingsFolders>(async (dir) => {
  const folders = await settingsFoldersOf(dir, false, realSettingsFoldersDeps(lookupRepoRoots));
  return folders.local === null ? null : folders;
});

/** The same for the worktree a task that has not started will run in, cut from the repository of its folder. */
const claudeNewWorktreeSettings = createRepoKeyCache<SettingsFolders>(async (dir) => {
  const folders = await settingsFoldersOfNewWorktree(dir, realSettingsFoldersDeps(lookupRepoRoots));
  return folders.local === null ? null : folders;
});

/** The `.mcp.json` of `folder` and of every folder above it. */
function mcpJsonFiles(folder: string): string[] {
  const parent = path.dirname(folder);
  return [path.join(folder, ".mcp.json"), ...(parent === folder ? [] : mcpJsonFiles(parent))];
}

/**
 * The `mcpServers` of every `.mcp.json` a live Claude session in `workdir` reads, its own folder's first: the same files the
 * launch hold and the extensions manager read, through the same reader. With one that cannot be told the session starts with no
 * MCP server, so none. `batch`: what `load` already read of them in a disclaimed child, which spares a child for each folder; it
 * cannot tell a file that could not be read from one that is not there.
 */
async function liveMcpJsonServers(workdir: string, realFolder: string | null, batch: DiscoveryReader | null): Promise<unknown[]> {
  const chain = await makeConfigRead({
    taskDirRealpath: async () => realFolder,
    ...(batch === null ? {} : {
      readTaskDirFile: async (file: string, maxBytes: number) => {
        const text = batch.text(file);
        if (text === null) return { kind: "missing" as const };
        return Buffer.byteLength(text) > maxBytes ? { kind: "error" as const, message: "too big" } : { kind: "ok" as const, text };
      },
    }),
  }).readProjectMcpChain(workdir);
  return chain === "unknown" ? [] : chain.map((f) => f.servers);
}

const PROJECT_SETTINGS = ".claude/settings.json";
const LOCAL_SETTINGS = ".claude/settings.local.json";

/** A main checkout's own local settings, which Claude reads for its worktrees as well. */
function localSettingsPath(repo: string): string {
  return path.join(repo, LOCAL_SETTINGS);
}

/** CLAUDE_CONFIG_DIR as a spawned claude sees it — the shared resolver that
 *  mirrors `harnessEnv` (harness-config-root.ts): the env map's override, then
 *  the harness home, then the process env, else `<HOME>/.claude` (an env-map
 *  HOME counts). A blank value is unset. */
function claudeConfigDir(opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null }): string {
  return claudeConfigDirFor({ home: opts.harnessHome ?? null, env: opts.harnessEnv ?? null });
}

/** The big config blob lives alongside the config dir as `.claude.json` (in HOME by default). */
function claudeJsonPath(opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null }): string {
  return path.join(claudeJsonDirFor({ home: opts.harnessHome ?? null, env: opts.harnessEnv ?? null }), ".claude.json");
}

/** User-level files each kind's parsers read (everything machine-local). */
function userSelectors(opts: DiscoveryOpts): DiscoverySelector[] {
  switch (opts.agent) {
    case "claude-code": {
      const cfg = claudeConfigDir(opts);
      return [
        markdownTree(path.join(cfg, "commands")),
        skillsDir(path.join(cfg, "skills")),
        singleFile(path.join(cfg, "settings.json")),
        singleFile(path.join(cfg, "plugins", "installed_plugins.json")),
      ];
    }
    case "codex": {
      const home = codexHome(opts);
      const out = [
        markdownTree(path.join(home, "prompts")),
        skillsDir(path.join(home, "skills")),
        skillsDir(path.join(home, "skills", ".system")),
        singleFile(path.join(home, "config.toml")),
      ];
      // `codexSystemSkills` falls back to the default home's bundled skills.
      if (home !== defaultCodexHome()) out.push(skillsDir(path.join(defaultCodexHome(), "skills", ".system")));
      return out;
    }
    case "cursor": {
      const home = homeForHomeKinds(opts);
      return [
        ...CURSOR_USER_SKILL_DIRS.map((d) => skillsDir(path.join(home, d))),
        skillsDir(path.join(home, ".cursor", "skills-cursor")),
        singleFile(path.join(home, ".cursor", "mcp.json")),
      ];
    }
    case "fx": {
      const home = homeForHomeKinds(opts);
      return FX_USER_SKILL_DIRS.map((d) => skillsDir(path.join(home, d)));
    }
    case "opencode": {
      // Markdown commands, one-level skills and `opencode.json[c]`, all
      // HOME-relative (`.config/opencode/...`).
      const home = homeForHomeKinds(opts);
      return [
        ...OPENCODE_USER_COMMAND_DIRS.map((d) => markdownTree(path.join(home, d))),
        ...OPENCODE_USER_SKILL_DIRS.map((d) => skillsDir(path.join(home, d))),
        ...OPENCODE_CONFIG_FILES.map((f) => singleFile(path.join(opencodeConfigDir(opts), f))),
      ];
    }
    case "copilot": {
      // `$COPILOT_HOME` (skills, custom agents, user MCP) plus HOME-relative
      // `.agents/skills`.
      const home = copilotHomeFor(opts);
      const userHome = copilotUserHome(opts);
      return [
        skillsDir(path.join(home, "skills")),
        ...COPILOT_USER_HOME_SKILL_DIRS.map((d) => skillsDir(path.join(userHome, d))),
        markdownTree(path.join(home, "agents")),
        singleFile(path.join(home, "mcp-config.json")),
      ];
    }
    default:
      return [];
  }
}

/** Project-level files each kind's parsers read from the live project tree —
 *  the same set `CAPABILITY_READ_PATTERNS` lists for a git ref. Claude's two
 *  settings files are the session folder's (`workdir`), which in a sub-folder
 *  of a repository is not its top level. */
function projectSelectors(agent: AgentKind, root: string, workdir: string): DiscoverySelector[] {
  const at = (rel: string) => path.join(root, rel);
  switch (agent) {
    case "claude-code":
      return [
        markdownTree(at(".claude/commands")),
        skillsDir(at(".claude/skills")),
        singleFile(path.join(workdir, PROJECT_SETTINGS)),
        singleFile(path.join(workdir, LOCAL_SETTINGS)),
      ];
    case "codex":
      return [
        markdownTree(at(".codex/prompts")),
        skillsDir(at(".codex/skills")),
        singleFile(at(".codex/config.toml")),
      ];
    case "cursor":
      return [...CURSOR_USER_SKILL_DIRS.map((d) => skillsDir(at(d))), singleFile(at(".cursor/mcp.json"))];
    case "fx":
      return FX_PROJECT_SKILL_DIRS.map((d) => skillsDir(at(d)));
    case "opencode":
      return [
        ...OPENCODE_PROJECT_COMMAND_DIRS.map((d) => markdownTree(at(d))),
        ...OPENCODE_PROJECT_SKILL_DIRS.map((d) => skillsDir(at(d))),
        ...OPENCODE_CONFIG_FILES.map((f) => singleFile(at(f))),
      ];
    case "copilot":
      return [
        ...COPILOT_PROJECT_SKILL_DIRS.map((d) => skillsDir(at(d))),
        singleFile(at(".mcp.json")),
        singleFile(at(".github/mcp.json")),
        markdownTree(at(".github/agents")),
      ];
    default:
      return [];
  }
}

const pluginManifestPath = (p: ActivePlugin): string => path.join(p.installPath, ".claude-plugin", "plugin.json");
const pluginMcpPath = (p: ActivePlugin): string => path.join(p.installPath, ".mcp.json");

/** What an active plugin contributes: manifest, bundled `.mcp.json`, commands, skills. */
function pluginSelectors(active: ActivePlugin[]): DiscoverySelector[] {
  return active.flatMap((p) => [
    singleFile(pluginManifestPath(p)),
    singleFile(pluginMcpPath(p)),
    markdownTree(path.join(p.installPath, "commands")),
    skillsDir(path.join(p.installPath, "skills")),
  ]);
}

/**
 * Resolve everything one discovery request reads. Stage 1 runs concurrently:
 * the user-level (and, for live disk, project-level) files, claude's
 * `~/.claude.json`, and the ref / loader project tree when one is in play. Stage 2
 * fetches the active plugins' files, which are only known after stage 1. Stage
 * 3 runs only when a plugin's manifest names further files for its MCP servers.
 *
 * `projectTreeLoader` (the route's CLI-token loader) only matters when reads
 * run in-process: with the disclaim switch on, the live project tree rides in
 * stage 1's disclaimed child for every caller, which is the same read the loader
 * would do in a second child.
 */
async function prepareDiscovery(opts: DiscoveryOpts): Promise<DiscoveryData> {
  const dfs = discoveryFs();
  const isClaude = opts.agent === "claude-code";
  const atRef = !!opts.branch?.trim();
  const workdir = opts.workdir || null;
  // Each git lookup of the caller-named folder runs under the caller's own authority, never the app's for someone else.
  const gitOpts = { gitHelper: opts.caller === "app" };
  const [topLevel, repoKey, folders, realFolder] = workdir
    ? await Promise.all([
      repoRoot(workdir, gitOpts),
      isClaude ? claudeRepoKey(workdir, gitOpts) : null,
      isClaude ? (atRef ? claudeNewWorktreeSettings : claudeSettingsFolders)(workdir, gitOpts) : null,
      isClaude && !atRef ? taskDirRealpath(workdir) : null,
    ])
    : [null, null, null, null];
  const root = topLevel ?? workdir;
  // Claude files a worktree's state under its source repository; the folder's
  // own paths stay as keys (a link's and the real one, as the extensions
  // manager has them), and are all there is when the lookup failed.
  // At a ref the session's worktree is not cut yet, so it has no key of its own.
  const claudeKeys = isClaude ? [...new Set((atRef ? [repoKey ?? root] : [repoKey, root, workdir, realFolder]).filter((k): k is string => !!k))] : [];
  const liveViaFs = dfs.disclaimed && root != null && !atRef;
  // Where a Claude session loads skills and commands from. At a ref, only the top level: `prepareWorkdir` starts the session
  // there, in the worktree cut from the ref, also for a project that is a sub-folder of its repository. Its settings are then
  // the top level's too (`projectTree`).
  const claudeFolders = !isClaude || !workdir ? []
    : atRef ? [root!]
    : claudeSkillFolders(await claudeSessionFolder(workdir, topLevel), topLevel, await claudeSessionHome(opts));
  // The main checkout's local file is read for the session only where Claude keeps "Only me" there.
  const mainLocal = folders && folders.ownLocal !== null && folders.local !== null ? localSettingsPath(folders.local) : null;
  const selectors = [
    ...userSelectors(opts),
    ...(mainLocal ? [singleFile(mainLocal)] : []),
    ...(liveViaFs ? projectSelectors(opts.agent, root!, workdir!) : []),
    ...(liveViaFs ? claudeFolders.flatMap(claudeFolderSelectors) : []),
    ...(liveViaFs && realFolder !== null ? mcpJsonFiles(realFolder).map(singleFile) : []),
  ];
  const inSubFolder = isClaude && !atRef && !liveViaFs && workdir !== null && root !== null && path.resolve(workdir) !== path.resolve(root);
  /** A folder's settings, skills and commands from live disk: through the caller's loader when there is one. */
  const folderTree = (folder: string): Promise<ProjectTree> =>
    opts.projectTreeLoader ? opts.projectTreeLoader(folder, isClaudeFolderPath) : loadDiskProjectTree(folder, [".claude"], isClaudeFolderPath);
  const [reader, claudeJson, otherProject, subFolderTree] = await Promise.all([
    dfs.load(selectors),
    isClaude ? dfs.readJsonCached(claudeJsonPath(opts)) : Promise.resolve(null),
    liveViaFs ? Promise.resolve(null) : resolveProjectTree(opts.branch, root, opts.projectTreeLoader, opts.caller),
    // A session in a sub-folder of a repository reads the settings of that folder, not of the top level.
    inSubFolder ? folderTree(workdir!) : null,
  ]);
  const projectTree = liveViaFs ? reader.tree(root!) : otherProject;
  const claudeTrees = await Promise.all(claudeFolders.map(async (folder): Promise<ProjectTree> => {
    if (liveViaFs) return reader.tree(folder);
    if (projectTree && sameFolder(folder, root!)) return projectTree;
    if (subFolderTree && sameFolder(folder, workdir!)) return subFolderTree;
    return folderTree(folder);
  }));
  const settings: ClaudeSettings = { tree: liveViaFs ? reader.tree(workdir!) : subFolderTree ?? projectTree, mainLocal };
  const active = isClaude ? resolveActivePlugins(opts, { projectTree, reader, claudeJson, claudeKeys, settings }) : [];
  const pluginReader = active.length > 0 ? await dfs.load(pluginSelectors(active)) : reader;
  const named = active.flatMap((p) => manifestServerFiles(p, pluginReader));
  const pluginServerReader = named.length > 0 ? await dfs.load(named.map(singleFile)) : pluginReader;
  // At a ref the worktree is not there yet, and neither are the folders above it: what is committed at its top level.
  const mcpJsonServers = !isClaude || !workdir ? []
    : atRef ? [safeParseJson(projectTree?.read(".mcp.json") ?? null)?.mcpServers]
    : await liveMcpJsonServers(workdir, realFolder, liveViaFs ? reader : null);
  return { root, projectTree, reader, pluginReader, pluginServerReader, active, claudeJson, claudeKeys, claudeFolders, claudeTrees, mcpJsonServers };
}

/**
 * Return the slash commands + skills that an agent will see when started with
 * the given workdir. User-level entries are always included; project-level
 * entries are read from the workdir's `.claude/` or `.codex/` tree, and for
 * cursor and fx from their skill directories, when the workdir exists.
 * Project entries override user entries by name.
 *
 * `harnessHome` is the harness-level config-dir override (from `Harness.home`):
 *  - claude-code: the env map's `CLAUDE_CONFIG_DIR` wins over
 *    CLAUDE_CONFIG_DIR=<harnessHome> (it wins at spawn too), so user commands/
 *    skills live under that dir (no `.claude/` segment, matching what spawned
 *    claude sees); `.claude.json` sits there as well. NULL falls back to the
 *    process `CLAUDE_CONFIG_DIR`, then `~/.claude`.
 *  - codex: CODEX_HOME=<harnessHome>/.codex (no HOME override), so user
 *    prompts live at <harnessHome>/.codex/prompts. An env-map CODEX_HOME wins
 *    when present, matching the spawned process.
 *  - cursor / fx: an explicit HOME in the harness env wins (it wins at spawn
 *    too — `harnessEnv` applies the env map after the home-derived HOME),
 *    else HOME=<harnessHome>, else the process home; user skills live under
 *    that HOME (`.cursor/skills`, `.fx/skills`, …),
 *    project skills under the same relative dirs (fx also a bare `skills/`),
 *    and cursor's `~/.cursor/skills-cursor` built-ins are read from disk last.
 *  - opencode: same HOME rule as cursor/fx; user skills/commands live under
 *    `<home>/.config/opencode` (plus `.claude/skills` and `.agents/skills`),
 *    project ones under `.opencode/`, `.claude/skills` and `.agents/skills`.
 *  - NULL: fall back to the agetor process homedir + the default `.claude/`
 *    or `.codex/` layout.
 *
 * `branch` is a git ref. When set, project-level entries (everything under
 * `.claude/` or `.codex/` in the repo root, plus `.mcp.json`, plus
 * `.cursor/mcp.json`, plus the cursor/fx skill dirs in `PROJECT_CAPABILITY_PATHSPECS`, ref-tree.ts)
 * are read from
 * that ref's COMMITTED tree via `ref-tree.ts`'s `loadRefProjectTree`, not
 * from whatever happens to be checked out on disk — so the autocomplete
 * shows exactly what a worktree cut from that ref will contain; an
 * uncommitted skill sitting on disk is deliberately not offered. Resolution
 * mirrors the `@` file listing: `--full-tree` root-relative paths, and a
 * ref with no local match is retried once as `refs/remotes/origin/<ref>`
 * (PR head branches and other remote-only refs). An unknown ref (or a
 * non-git workdir) yields NO project-level rows rather than falling back to
 * disk — user-level, plugin, and builtin rows still show. With no `branch`,
 * behavior is unchanged: project entries come from live disk.
 */
export async function listAvailableCommands(
  opts: {
    agent: AgentKind;
    workdir: string | null;
    branch?: string | null;
    harnessHome?: string | null;
    harnessEnv?: Record<string, string> | null;
  },
  // Pre-fetched discovery inputs, threaded in by `listAgentCapabilities` so the
  // (settings + installed_plugins + ref/disk) resolution and every filesystem
  // read run once per capabilities request instead of once here and again in
  // the extension pass. Omitted by direct callers (e.g. tests), who get a
  // self-contained prepare.
  ctx?: { data?: DiscoveryData },
): Promise<AvailableCommand[]> {
  const data = ctx?.data ?? (await prepareDiscovery(opts));
  const { reader, projectTree } = data;
  const all: AvailableCommand[] = [];

  if (opts.agent === "claude-code") {
    const userTree = reader.tree(claudeConfigDir(opts));
    all.push(...discoverCommands(userTree, "commands", "user"));
    all.push(...discoverSkills(userTree, "skills", "user"));
    // Every folder from the session's up to the checkout's top level (`claudeSkillFolders`), in Claude's order, so that the
    // one `/name` runs is the one kept below.
    for (const e of claudeProjectEntriesOf(data.claudeFolders, data.claudeTrees)) {
      all.push({ name: `/${e.name}`, description: e.description, source: "project", kind: e.kind });
    }
    // Enabled plugins contribute namespaced `/<plugin>:<name>` commands + skills.
    all.push(...pluginCommands(data.active, data.pluginReader));
    // Binary built-ins go LAST so any same-named user/project/plugin entry above
    // wins the dedupe and built-ins only ever fill a gap (matches the CLI).
    all.push(...builtinCommands(opts.agent));
  } else if (opts.agent === "codex") {
    const userCmdRoot = codexHome(opts);
    const userTree = reader.tree(userCmdRoot);
    all.push(...discoverCommands(userTree, "prompts", "user"));
    all.push(...discoverSkills(userTree, "skills", "user"));
    if (projectTree) {
      all.push(...discoverCommands(projectTree, ".codex/prompts", "project"));
      all.push(...discoverSkills(projectTree, ".codex/skills", "project"));
    }
    all.push(...builtinCommands(opts.agent));
    all.push(...codexSystemSkills(userCmdRoot, reader));
  } else if (opts.agent === "cursor") {
    // Skills only in this walk (commands and rules stay unread). MCP config
    // is parsed in `discoverMcpAndPluginExtensions`. User skills come from
    // the HOME dirs below, project skills from the same relative dirs on the
    // project tree; `~/.cursor/skills-cursor` (disk only, never the git ref)
    // are built-ins and go last so same-named skills win.
    const userTree = reader.tree(homeForHomeKinds(opts));
    for (const dir of CURSOR_USER_SKILL_DIRS) all.push(...discoverSkills(userTree, dir, "user"));
    if (projectTree) {
      for (const dir of CURSOR_USER_SKILL_DIRS) all.push(...discoverSkills(projectTree, dir, "project"));
    }
    all.push(...builtinCommands(opts.agent));
    all.push(...discoverSkills(userTree, ".cursor/skills-cursor", "builtin"));
  } else if (opts.agent === "fx") {
    // fx skills: HOME-relative user dirs, repo-relative project dirs (incl. a
    // bare top-level `skills/`). No builtin list.
    const userTree = reader.tree(homeForHomeKinds(opts));
    for (const dir of FX_USER_SKILL_DIRS) all.push(...discoverSkills(userTree, dir, "user"));
    if (projectTree) {
      for (const dir of FX_PROJECT_SKILL_DIRS) all.push(...discoverSkills(projectTree, dir, "project"));
    }
  } else if (opts.agent === "opencode") {
    // Markdown commands plus one-level `SKILL.md` skills. User roots are
    // HOME-relative (read through the discovery reader); project roots read through the project
    // tree, so a ref shows only what that ref committed. MCP config is parsed
    // in `discoverMcpAndPluginExtensions`. No builtin list.
    const userTree = reader.tree(homeForHomeKinds(opts));
    for (const dir of OPENCODE_USER_COMMAND_DIRS) all.push(...discoverCommands(userTree, dir, "user"));
    for (const dir of OPENCODE_USER_SKILL_DIRS) all.push(...discoverSkills(userTree, dir, "user"));
    if (projectTree) {
      for (const dir of OPENCODE_PROJECT_COMMAND_DIRS) all.push(...discoverCommands(projectTree, dir, "project"));
      for (const dir of OPENCODE_PROJECT_SKILL_DIRS) all.push(...discoverSkills(projectTree, dir, "project"));
    }
  } else if (opts.agent === "copilot") {
    // Skills only in this walk (agents and MCP surface as extensions in
    // `discoverMcpAndPluginExtensions`). No builtins.
    all.push(...discoverSkills(reader.tree(copilotHomeFor(opts)), "skills", "user"));
    const userTree = reader.tree(copilotUserHome(opts));
    for (const dir of COPILOT_USER_HOME_SKILL_DIRS) all.push(...discoverSkills(userTree, dir, "user"));
    if (projectTree) {
      for (const dir of COPILOT_PROJECT_SKILL_DIRS) all.push(...discoverSkills(projectTree, dir, "project"));
    }
  }
  // Gemini intentionally falls through with no discovery yet: it stores
  // custom commands as `.toml` files under `<geminiDir>/commands/` (verified
  // in the bundled CLI source), a different format from claude/codex's
  // markdown-with-frontmatter that `discoverCommands`/`discoverSkills` parse
  // — reusing them here would silently mis-parse or drop every gemini
  // command. Left as a documented gap rather than a half-correct TOML
  // parser; `all` stays empty for gemini until that's built properly.

  // Project overrides user on collision so users can shadow a global command
  // with a repo-specific one (same precedence the CLIs use at runtime).
  const byName = new Map<string, AvailableCommand>();
  for (const c of all) {
    const existing = byName.get(c.name);
    if (!existing || (existing.source === "user" && c.source === "project")) {
      byName.set(c.name, c);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Extensions (MCP servers / skills / plugins) — for the prompt-top picker.
// ---------------------------------------------------------------------------

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Best-effort one-line summary of an MCP server entry, never leaking auth. */
function describeMcpServer(value: unknown): string {
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (typeof v.url === "string") {
      let host = v.url;
      try { host = new URL(v.url).host || v.url; } catch { /* keep raw */ }
      return `${typeof v.type === "string" ? v.type : "http"} · ${host}`;
    }
    if (typeof v.command === "string") return `stdio · ${v.command}`;
  }
  return "MCP server";
}

/** Map a `{ name: config }` mcpServers object into extension rows. */
function mcpServersToExtensions(
  servers: unknown,
  source: "user" | "project",
): AvailableExtension[] {
  if (!servers || typeof servers !== "object") return [];
  return Object.entries(servers as Record<string, unknown>).map(([name, cfg]) => ({
    name,
    insert: "@" + name,
    description: describeMcpServer(cfg),
    source,
    kind: "mcp" as const,
  }));
}

/**
 * Strip line and block comments and trailing commas from JSONC text, leaving
 * string contents untouched. Tolerant by design: it never throws and does not
 * validate — `parseJsonc` hands the result to `JSON.parse`. A leading BOM is
 * dropped. An unterminated block comment swallows the rest of the text.
 */
export function stripJsonc(text: string): string {
  let src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  // Pass 1: comments. Newlines inside a comment are kept so line numbers in
  // any later JSON.parse error still line up.
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === "\n") out += "\n";
      i = stop;
    } else {
      out += c;
      i++;
    }
  }
  // Pass 2: a comma whose next significant character closes the container.
  src = out;
  out = "";
  i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === ",") {
      let k = i + 1;
      while (k < src.length && /\s/.test(src[k]!)) k++;
      if (src[k] !== "}" && src[k] !== "]") out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** `JSON.parse` over `stripJsonc`; `null` for empty or unparsable text. */
export function parseJsonc(text: string | null): any {
  if (!text) return null;
  try { return JSON.parse(stripJsonc(text)); } catch { return null; }
}

/** One-line summary of an OpenCode MCP server entry, never leaking auth or env.
 *  v1 `local` servers carry `command` as an argv array; v2 may use a string. */
function describeOpencodeMcpServer(value: Record<string, unknown>): string {
  if (typeof value.url === "string") {
    let host = value.url;
    try { host = new URL(value.url).host || value.url; } catch { /* keep raw */ }
    const type = typeof value.type === "string" && value.type !== "remote" ? value.type : "http";
    return `${type} · ${host}`;
  }
  const cmd = Array.isArray(value.command) ? value.command[0] : value.command;
  if (typeof cmd === "string" && cmd) return `stdio · ${cmd}`;
  return "MCP server";
}

const OPENCODE_SERVER_KEYS = ["type", "command", "url"] as const;

/**
 * Server entries of one parsed `opencode.json[c]`. v2 nests them under
 * `mcp.servers`; v1 keeps them directly under `mcp`. A v1 server may itself be
 * named "servers", so `mcp.servers` only counts as the v2 container when it
 * doesn't look like a server config. Entries that aren't objects are skipped.
 */
function opencodeMcpEntries(config: unknown): Map<string, { description: string; disabled: boolean }> {
  const out = new Map<string, { description: string; disabled: boolean }>();
  const mcp = (config as { mcp?: unknown } | null)?.mcp;
  if (!mcp || typeof mcp !== "object" || Array.isArray(mcp)) return out;
  let servers = mcp as Record<string, unknown>;
  const nested = asRecord(servers.servers);
  if (nested && !OPENCODE_SERVER_KEYS.some((k) => k in nested)) servers = nested;
  for (const [name, raw] of Object.entries(servers)) {
    const cfg = asRecord(raw);
    if (!cfg) continue;
    out.set(name, { description: describeOpencodeMcpServer(cfg), disabled: cfg.enabled === false });
  }
  return out;
}

/** MCP rows from `opencode.json[c]` layers, lowest precedence first (user
 *  files, then project files; `.jsonc` after `.json` within a layer). A later
 *  entry replaces an earlier one of the same name wholesale, so a project
 *  `enabled: false` also hides the user's server; disabled servers are not
 *  loaded by OpenCode, so they are omitted. */
function opencodeMcpExtensions(layers: Array<{ text: string | null; source: "user" | "project" }>): AvailableExtension[] {
  const merged = new Map<string, { description: string; disabled: boolean; source: "user" | "project" }>();
  for (const { text, source } of layers) {
    for (const [name, entry] of opencodeMcpEntries(parseJsonc(text))) merged.set(name, { ...entry, source });
  }
  return [...merged]
    .filter(([, e]) => !e.disabled)
    .map(([name, e]) => ({ name, insert: "@" + name, description: e.description, source: e.source, kind: "mcp" as const }));
}

/**
 * Parse `[mcp_servers.<name>]` section headers out of codex `config.toml`
 * TEXT already in hand. A deliberately tiny scanner — we only need the
 * server names, not the full TOML, and pulling in a TOML parser for this
 * would be overkill. Shared by the user path (a `DiscoveryReader` read) and
 * the project path (a `ProjectTree.read()` result).
 */
function codexTomlMcpServersFromText(text: string | null, source: "user" | "project"): AvailableExtension[] {
  if (!text) return [];
  const out: AvailableExtension[] = [];
  const seen = new Set<string>();
  for (const raw of text.split("\n")) {
    // Bare names (`[mcp_servers.context7]`) or quoted names that may contain
    // dots (`[mcp_servers."my.server"]`). A trailing `.subkey` (e.g. `.env`)
    // is tolerated — we capture the server name and dedupe repeats.
    const m = /^\s*\[mcp_servers\.(?:"([^"]+)"|([^\].\s]+))\]/.exec(raw);
    if (!m) continue;
    const name = m[1] ?? m[2]!;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, insert: "@" + name, description: "MCP server", source, kind: "mcp" });
  }
  return out;
}

/**
 * A claude-code plugin that is installed, applicable to this context, and not
 * disabled — i.e. one the spawned `claude` would actually load. The resolution
 * (scope + enablement) is shared by everything the plugin contributes: its
 * `@plugin` picker row, its namespaced `/<plugin>:<name>` commands + skills, and
 * its bundled MCP servers.
 */
interface ActivePlugin {
  /** Bare plugin name (the `name` half of the `name@marketplace` key). */
  name: string;
  /** Marketplace half of the key; "" when the key carried no `@marketplace`. */
  marketplace: string;
  /** Absolute path to the chosen install record's unpacked plugin dir. */
  installPath: string;
  /** Install scope of the chosen record, for UI badging. */
  source: "user" | "project";
}

/**
 * The project settings files Claude reads for a session, as `settingsFoldersOf` finds them: the session folder's own two, and
 * the main checkout's local file when Claude keeps "Only me" there.
 */
interface ClaudeSettings {
  /** The session folder's tree: its `.claude/settings.json` and `.claude/settings.local.json`. A ref's top level for a worktree to be cut. */
  tree: ProjectTree | null;
  /** The main checkout's `settings.local.json`, on disk, when Claude reads it for this session; it wins over the folder's own. */
  mainLocal: string | null;
}

/** What `prepareDiscovery` has in hand when it resolves the active plugins. */
interface PluginSources extends Pick<DiscoveryData, "projectTree" | "reader" | "claudeJson" | "claudeKeys"> {
  settings: ClaudeSettings;
}

/**
 * Merge the `enabledPlugins` maps claude-code consults, lowest-precedence
 * first: `.claude.json`, then user settings, then the session folder's
 * `settings.json` and `settings.local.json`, then the main checkout's
 * `settings.local.json` when Claude keeps "Only me" there (`settingsFoldersOf`;
 * it is untracked, so it comes from disk in ref mode as well). Later writes win. Keys are
 * `name@marketplace`; values are booleans. A plugin absent from every map is treated as enabled (claude
 * adds an explicit `true` on install, so "absent" means "no opinion recorded"),
 * but an explicit `false` at any scope hides it.
 *
 * User settings are machine-local and always read from disk (through the
 * discovery filesystem, so in a disclaimed child while that switch is on). Project
 * settings go through the session folder's tree (live disk, or a git ref's committed
 * tree — see `resolveProjectTree`) so the enabled-plugin view matches
 * whichever tree the rest of project discovery is reading. The two project
 * `settings.json`/`settings.local.json` reads deliberately bypass
 * `jsonStatCache` (unlike `userSettingsPath` above): the tree may be a git
 * ref, where there's no meaningful on-disk path/mtime to key a stat cache
 * by. They're tiny files and the request rate is bounded by picker changes
 * (agent/workdir/branch), so re-parsing them every call is cheap enough.
 */
function readEnabledPlugins(
  opts: { harnessHome?: string | null; harnessEnv?: Record<string, string> | null },
  { reader, claudeJson, settings }: PluginSources,
): Map<string, boolean> {
  const merged = new Map<string, boolean>();
  const apply = (ep: unknown) => {
    if (ep && typeof ep === "object") {
      for (const [k, v] of Object.entries(ep as Record<string, unknown>)) {
        if (typeof v === "boolean") merged.set(k, v);
      }
    }
  };
  apply(claudeJson?.enabledPlugins);
  // Resolve the config dir EXACTLY as the spawned claude does: the harness env
  // map (a pinned CLAUDE_CONFIG_DIR) wins over the home field. Reading
  // `settings.json` from `harnessHome` alone made an env-pinned account take
  // its enabled/disabled plugin map from the wrong file.
  const userSettingsPath = path.join(claudeConfigDir(opts), "settings.json");
  apply(reader.json(userSettingsPath, { cached: true })?.enabledPlugins);
  const folderJson = (rel: string): unknown => safeParseJson(settings.tree?.read(rel) ?? null);
  // The folder's own local file is the one Claude keeps "Only me" in, unless it keeps it in the main checkout.
  for (const layer of settingsLayers<() => unknown>({
    project: () => folderJson(PROJECT_SETTINGS),
    ownLocal: settings.mainLocal ? () => folderJson(LOCAL_SETTINGS) : null,
    local: settings.mainLocal ? () => reader.json(settings.mainLocal!) : () => folderJson(LOCAL_SETTINGS),
  })) apply((layer() as { enabledPlugins?: unknown } | null)?.enabledPlugins);
  return merged;
}

/**
 * The plugins a spawned `claude` would load for this (workdir, harness): an
 * applicable install record (user-scoped always; project- and local-scoped only
 * when its `projectPath` is one of `claudeKeys`, so a worktree gets what was
 * installed for its source repository) AND not explicitly disabled via
 * `enabledPlugins`. claude-code only — codex has no plugin system.
 *
 * Plugin install RECORDS and their `installPath` contents stay disk-only —
 * they're machine-local, not tracked files — but which plugins are enabled
 * can be overridden by a project `settings.json` at a ref, hence `projectTree`.
 */
function resolveActivePlugins(opts: DiscoveryOpts, sources: PluginSources): ActivePlugin[] {
  const configDir = claudeConfigDir(opts);
  const installed = sources.reader.json(path.join(configDir, "plugins", "installed_plugins.json"), { cached: true });
  const plugins = installed?.plugins;
  if (!plugins || typeof plugins !== "object") return [];
  const enabled = readEnabledPlugins(opts, sources);
  const out: ActivePlugin[] = [];
  for (const [key, recordsRaw] of Object.entries(plugins as Record<string, unknown>)) {
    // Explicit disable at any settings scope ⇒ claude won't load it. Absent ⇒
    // load (default-enabled-on-install), so only `=== false` excludes.
    if (enabled.get(key) === false) continue;
    const records = Array.isArray(recordsRaw) ? recordsRaw : [];
    // A plugin can be installed at several scopes. Take the narrowest record
    // that applies here: local, then project, then user.
    const here = (scope: string) =>
      records.find((rec) => rec?.scope === scope && sources.claudeKeys.includes(rec.projectPath));
    const repoRecord = here("local") ?? here("project");
    const chosen = repoRecord ?? records.find((rec) => rec?.scope === "user");
    const source = repoRecord ? "project" : "user";
    if (!chosen || typeof chosen.installPath !== "string") continue;
    // Plugin keys are `name@marketplace`; split into the bare name + marketplace.
    const at = key.indexOf("@");
    out.push({
      name: at > 0 ? key.slice(0, at) : key,
      marketplace: at > 0 ? key.slice(at + 1) : "",
      installPath: chosen.installPath,
      source,
    });
  }
  return out;
}

/**
 * One `@plugin` picker row per active plugin. Descriptions come from each
 * plugin's `.claude-plugin/plugin.json` when readable. Two marketplaces can
 * ship a plugin with the same bare name — those are distinct plugins, not a
 * user/project shadow of each other, so they must not collapse in the final
 * (kind, name) dedupe; suffix the display name with the marketplace for any
 * name that appears more than once so both survive and stay distinguishable.
 */
function pluginSelfExtensions(active: ActivePlugin[], reader: DiscoveryReader): AvailableExtension[] {
  const rows = active.map((p) => {
    let description = p.marketplace ? `plugin · ${p.marketplace}` : "plugin";
    const manifest = pluginJson(reader, pluginManifestPath(p));
    if (manifest && typeof manifest.description === "string" && manifest.description.trim()) {
      description = manifest.description.trim().slice(0, 200);
    }
    return { name: p.name, insert: "@" + p.name, description, source: p.source, kind: "plugin" as const, marketplace: p.marketplace };
  });
  const nameCounts = new Map<string, number>();
  for (const r of rows) nameCounts.set(r.name, (nameCounts.get(r.name) ?? 0) + 1);
  return rows.map(({ marketplace, ...r }) =>
    nameCounts.get(r.name)! > 1 && marketplace ? { ...r, name: `${r.name} (${marketplace})` } : r,
  );
}

/**
 * Commands + skills an active plugin contributes to the `/` surface. claude
 * namespaces them `<plugin>:<name>` (e.g. `/vercel:deploy`, `/sentry:seer`), so
 * we walk the plugin's own `commands/` + `skills/` trees and re-prefix each
 * discovered `/name` as `/<plugin>:<name>`. `source: "plugin"` keeps them from
 * shadowing — or being shadowed by — user/project entries.
 *
 * Two plugins that share a bare name across marketplaces (e.g. `foo@mp-a` +
 * `foo@mp-b`) both emit `/foo:deploy`; the outer name-dedupe in
 * `listAvailableCommands` keeps the first deterministically. That collapse is
 * CORRECT, not a bug: claude has no invocation-level marketplace disambiguation
 * (there is no `/foo@mp-a:deploy` token), so both versions genuinely compete for
 * the one `/foo:deploy` namespace at runtime too. The `@plugin` picker rows
 * still list both (suffixed with their marketplace) so the user can see the
 * conflict; the slash surface just mirrors claude's actual single-namespace
 * resolution. Do NOT "fix" this by minting a marketplace-qualified token — that
 * token would not be invokable.
 */
function pluginCommands(active: ActivePlugin[], reader: DiscoveryReader): AvailableCommand[] {
  const out: AvailableCommand[] = [];
  for (const p of active) {
    // Plugin install dirs are machine-local (not tracked in the project
    // repo), so they always read from disk regardless of any ref in play.
    const tree = reader.tree(p.installPath);
    const contributed = [
      ...discoverCommands(tree, "commands", "plugin"),
      ...discoverSkills(tree, "skills", "plugin"),
    ];
    for (const c of contributed) {
      out.push({ ...c, name: `/${p.name}:${c.name.slice(1)}` });
    }
  }
  return out;
}

/** A JSON object out of a plugin's folder, or null. Claude accepts a byte order mark, which `JSON.parse` does not. */
function pluginJson(reader: DiscoveryReader, file: string): Record<string, unknown> | null {
  return asRecord(safeParseJson(reader.text(file)?.replace(/^\uFEFF/, "") ?? null));
}

/** The manifest's `mcpServers` as a list: each an object of servers, or a path to a file of them. */
function manifestServerParts(p: ActivePlugin, reader: DiscoveryReader): unknown[] {
  const declared = pluginJson(reader, pluginManifestPath(p))?.mcpServers;
  return Array.isArray(declared) ? declared : [declared];
}

/** `rel`, a path a manifest names, as an absolute one; null when it leads out of the plugin's folder. */
function pathInPlugin(p: ActivePlugin, rel: string): string | null {
  const root = path.resolve(p.installPath);
  const file = path.resolve(root, rel);
  return file.startsWith(root.endsWith(path.sep) ? root : root + path.sep) ? file : null;
}

/** The files a manifest names for its servers. */
function manifestServerFiles(p: ActivePlugin, reader: DiscoveryReader): string[] {
  return manifestServerParts(p, reader)
    .map((part) => (typeof part === "string" ? pathInPlugin(p, part) : null))
    .filter((f) => f !== null);
}

/**
 * MCP servers an active plugin ships, in its bundled `.mcp.json` or through its
 * manifest's `mcpServers`, which wins on a clash (`claude-ext/config-read.ts`
 * resolves them the same way). These start automatically when the plugin is
 * enabled, so they belong in the picker. Namespaced `<plugin>:<server>` to
 * avoid colliding across plugins; collapsed to just `<plugin>` when the server
 * name already equals the plugin name (the common single-server case, e.g. the
 * `vercel` plugin's `vercel` server).
 */
function pluginMcpExtensions(
  active: ActivePlugin[],
  { pluginReader, pluginServerReader }: Pick<DiscoveryData, "pluginReader" | "pluginServerReader">,
): AvailableExtension[] {
  // Servers sit under `mcpServers`, or the file is the bare map.
  const serversOf = (reader: DiscoveryReader, file: string | null) => {
    const json = file === null ? null : pluginJson(reader, file);
    return asRecord(json?.mcpServers) ?? json ?? {};
  };
  const out: AvailableExtension[] = [];
  for (const p of active) {
    const servers: Record<string, unknown> = Object.assign(
      {},
      serversOf(pluginReader, pluginMcpPath(p)),
      ...manifestServerParts(p, pluginReader).map((part) =>
        typeof part === "string" ? serversOf(pluginServerReader, pathInPlugin(p, part)) : asRecord(part),
      ),
    );
    for (const [server, cfg] of Object.entries(servers)) {
      if (!asRecord(cfg)) continue;
      const name = server === p.name ? p.name : `${p.name}:${server}`;
      out.push({ name, insert: "@" + name, description: describeMcpServer(cfg), source: "plugin", kind: "mcp" });
    }
  }
  return out;
}

interface DiscoveryOpts {
  agent: AgentKind;
  workdir: string | null;
  branch?: string | null;
  harnessHome?: string | null;
  harnessEnv?: Record<string, string> | null;
  /**
   * Replaces the in-process live-disk read (`loadDiskProjectTree`) when no
   * `branch` is set — the route passes `callerProjectTree(…, "cli", …)` for a
   * CLI-token caller (D24). Ignored in ref mode, which reads git objects, not
   * the working tree.
   */
  projectTreeLoader?: ProjectTreeLoader;
  /**
   * claude-code only: the folder the session runs in when it is not `workdir`. A task with several repositories starts Claude
   * at its workspace root, where no repository's own servers, plugins, settings or commands are loaded; each repository's
   * skills are, when Claude works in it. Null or absent: the session runs in `workdir`.
   */
  sessionRoot?: string | null;
  /**
   * Request caller authority. Only the `app` caller may let Git ref reads and
   * the repository lookups (the repo-root probe, Claude's repository key and
   * settings folders) use AgetorGit.app's macOS TCC grant; CLI/device callers
   * stay on the direct disclaim path.
   */
  caller?: ApiCaller | null;
}

/** The folder a Claude session of these options runs in, when it is another one than `workdir`; null otherwise. */
function separateSessionRoot(opts: DiscoveryOpts): string | null {
  if (opts.agent !== "claude-code" || !opts.sessionRoot || !opts.workdir) return null;
  return path.resolve(opts.sessionRoot) === path.resolve(opts.workdir) ? null : opts.sessionRoot;
}

/**
 * MCP servers + plugins for the given context — everything in the Extensions
 * picker *except* skills. Split out from skill discovery so the combined
 * `listAgentCapabilities` can reuse the skills `listAvailableCommands` already
 * walked instead of walking the `skills/` tree a second time.
 *
 * `projectTree` is `resolveProjectTree`'s result — live disk or a git ref's
 * committed tree — and backs only the tracked project files (`.mcp.json`,
 * `.cursor/mcp.json`, `.codex/config.toml`); `~/.claude.json`'s per-project
 * MCP block stays disk-only regardless (it's machine-local, keyed by the
 * source repository, not a file the ref would carry).
 */
function discoverMcpAndPluginExtensions(opts: DiscoveryOpts, data: DiscoveryData): AvailableExtension[] {
  const { root, projectTree, reader, pluginReader, active, claudeJson, claudeKeys, mcpJsonServers } = data;
  const all: AvailableExtension[] = [];
  if (opts.agent === "claude-code") {
    // MCP servers: user-scoped from the top-level mcpServers, project-scoped
    // from both the per-project block in .claude.json (already read and
    // stat-cached by `prepareDiscovery`) and the .mcp.json files. A server
    // switched off for the repository (`disabledMcpServers`) is still listed.
    all.push(...mcpServersToExtensions(claudeJson?.mcpServers, "user"));
    if (root) {
      for (const key of claudeKeys) {
        all.push(...mcpServersToExtensions(claudeJson?.projects?.[key]?.mcpServers, "project"));
      }
      for (const servers of mcpJsonServers) all.push(...mcpServersToExtensions(servers, "project"));
    }

    // Plugins (claude-code only): the `@plugin` rows plus the MCP servers each
    // enabled plugin ships. `active` is resolved once
    // by the caller and shared with the command pass.
    all.push(...pluginSelfExtensions(active, pluginReader));
    all.push(...pluginMcpExtensions(active, data));
  } else if (opts.agent === "codex") {
    const userCodexHome = codexHome(opts);
    all.push(...codexTomlMcpServersFromText(reader.text(path.join(userCodexHome, "config.toml")), "user"));
    if (root) {
      all.push(...codexTomlMcpServersFromText(projectTree?.read(".codex/config.toml") ?? null, "project"));
    }
  } else if (opts.agent === "cursor") {
    // Same `{ mcpServers }` object Claude's `.mcp.json` uses. User file is
    // `<home>/.cursor/mcp.json` (env HOME, else harness.home, else the
    // process home). Project file is `.cursor/mcp.json` on the project tree,
    // so a ref reads the committed copy. Plugin-contributed and dashboard
    // servers are not in these files.
    const home = homeForHomeKinds(opts);
    all.push(
      ...mcpServersToExtensions(reader.json(path.join(home, ".cursor", "mcp.json"))?.mcpServers, "user"),
    );
    if (root) {
      all.push(
        ...mcpServersToExtensions(
          safeParseJson(projectTree?.read(".cursor/mcp.json") ?? null)?.mcpServers,
          "project",
        ),
      );
    }
  } else if (opts.agent === "opencode") {
    // `opencode.json[c]` at `<home>/.config/opencode/` (user, always disk) and
    // at the project root (project tree, so a ref reads the committed copy).
    // v1 `mcp` and v2 `mcp.servers` both parse; a project server replaces a
    // user server of the same name, disabled ones included.
    const userDir = opencodeConfigDir(opts);
    all.push(
      ...opencodeMcpExtensions([
        ...OPENCODE_CONFIG_FILES.map((f) => ({ text: reader.text(path.join(userDir, f)) || null, source: "user" as const })),
        ...(root ? OPENCODE_CONFIG_FILES.map((f) => ({ text: projectTree?.read(f) ?? null, source: "project" as const })) : []),
      ]),
    );
  } else if (opts.agent === "copilot") {
    // User MCP: `$COPILOT_HOME/mcp-config.json`. Project MCP: `.mcp.json`
    // (`mcpServers`) and `.github/mcp.json` (`mcpServers`, or the VS Code
    // shape's `servers`). Custom agents: `$COPILOT_HOME/agents/*.md` and
    // `.github/agents/*.md`. The project files read through the project tree
    // so a ref sees the committed copy.
    const home = copilotHomeFor(opts);
    const userMcp = reader.json(path.join(home, "mcp-config.json"));
    all.push(...mcpServersToExtensions(userMcp?.mcpServers ?? userMcp?.servers, "user"));
    all.push(...discoverCopilotAgents(reader.tree(home), "agents", "user"));
    if (root) {
      all.push(...mcpServersToExtensions(safeParseJson(projectTree?.read(".mcp.json") ?? null)?.mcpServers, "project"));
      const ghMcp = safeParseJson(projectTree?.read(".github/mcp.json") ?? null);
      all.push(...mcpServersToExtensions(ghMcp?.mcpServers ?? ghMcp?.servers, "project"));
      if (projectTree) all.push(...discoverCopilotAgents(projectTree, ".github/agents", "project"));
    }
  }
  // Gemini has its own `gemini mcp add/list/remove` surface, so it almost
  // certainly stores MCP config somewhere under GEMINI_CLI_HOME/`.gemini/` —
  // not yet reverse-engineered. Same documented-gap treatment as commands
  // above: falls through with `all` empty rather than guessing at a config
  // shape and mis-parsing it.
  return all;
}

/**
 * Collapse a raw extension list: project overrides user on a (kind, name)
 * collision (same precedence rule as listAvailableCommands), then a stable
 * grouping — mcp, then skill, then plugin, then agent; alphabetical within a
 * group.
 */
function dedupeAndSortExtensions(all: AvailableExtension[]): AvailableExtension[] {
  const byKey = new Map<string, AvailableExtension>();
  for (const e of all) {
    const k = e.kind + " " + e.name;
    const existing = byKey.get(k);
    if (!existing || (existing.source === "user" && e.source === "project")) {
      byKey.set(k, e);
    }
  }
  const order = { mcp: 0, skill: 1, plugin: 2, agent: 3 } as const;
  return [...byKey.values()].sort(
    (a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name),
  );
}

/** The names of the MCP servers in the user's own settings of a harness; a repository's are not among them. */
export async function listUserMcpServers(opts: Pick<DiscoveryOpts, "agent" | "harnessHome" | "harnessEnv">): Promise<string[]> {
  const own = { ...opts, workdir: null };
  return discoverMcpAndPluginExtensions(own, await prepareDiscovery(own)).filter((e) => e.kind === "mcp").map((e) => e.name);
}

/** A skill's row of the Extensions picker, from its row of the `/` list. */
function skillExtension(c: AvailableCommand): AvailableExtension {
  return { name: c.name.replace(/^\//, ""), insert: c.name, description: c.description, source: c.source, kind: "skill" as const };
}

/**
 * Combined discovery for the prompt UI: slash commands/skills (for the `/`
 * autocomplete) and MCP/skill/plugin extensions (for the picker) in a single
 * pass. The webview fetches this once per (agent, workdir, branch) change
 * instead of hitting two endpoints that each re-resolve the repo root and
 * re-walk the `skills/` tree.
 *
 * Skills are walked exactly once: `listAvailableCommands` already discovers
 * them (they share the `/name` slash surface), so the skill rows of the
 * extension list are derived from that result rather than re-scanned. A
 * command and a skill that share a name are the same `/name` invocation (the
 * CLI merged custom commands into skills), so reusing the command-list view is
 * the correct precedence, not a divergence.
 */
export async function listAgentCapabilities(opts: DiscoveryOpts): Promise<{
  commands: AvailableCommand[];
  extensions: AvailableExtension[];
}> {
  const sessionRoot = separateSessionRoot(opts);
  if (sessionRoot !== null) {
    // What the session at the workspace root loads: the account's, and the root folder's own (it is no repository, so it has
    // no branch to read). Of the repository only its skills, which Claude finds as it works in that folder.
    // The caller's loader reads it too: for a command-line caller the core never reads a folder in its own process (D24).
    const atRoot = await listAgentCapabilities({ ...opts, workdir: sessionRoot, sessionRoot: null, branch: null });
    const taken = new Set(atRoot.commands.map((c) => c.name));
    // Read as any other project tree, through the caller's loader.
    const inRepository = { ...opts, sessionRoot: null };
    const skills = (await listAvailableCommands(inRepository, { data: await prepareDiscovery(inRepository) }))
      .filter((c) => c.kind === "skill" && c.source === "project" && !taken.has(c.name));
    return {
      commands: [...atRoot.commands, ...skills],
      extensions: dedupeAndSortExtensions([...atRoot.extensions, ...skills.map(skillExtension)]),
    };
  }
  // Resolve repo root + project tree + active plugins and read every file once
  // (`prepareDiscovery`), then thread that into the command and extension
  // passes so neither re-reads settings/installed_plugins or re-resolves the
  // ref/disk tree. repoRoot is memoized.
  const data = await prepareDiscovery(opts);
  const commands = await listAvailableCommands(opts, { data });
  const skillExts: AvailableExtension[] = commands.filter((c) => c.kind === "skill").map(skillExtension);
  const extensions = dedupeAndSortExtensions([
    ...skillExts,
    ...discoverMcpAndPluginExtensions(opts, data),
  ]);
  return { commands, extensions };
}
