/**
 * Reads what Claude keeps on disk about MCP servers, approvals and plugins, for the Claude extensions manager
 * (docs/plans/claude-mcp-plugins-parity.md §3.6, §3.7). Reading only: nothing here decides, writes or logs.
 *
 * Everything read here can be rewritten by an agent, which may also put a symbolic link there. So no file is opened under
 * Agetor's macOS identity through a link: a task's folder and its parents go through `task-dir-fs.ts`, an account's JSON files
 * through `discoveryFs()` (both a disclaimed child while the disclaim switch is on), and a plugin's files are opened in-process
 * only where no part of the path below the account's folder is a link (docs/architecture/security.md).
 */

import path from "node:path";
import type { Harness } from "../../shared/types.ts";
import { isRepository, lookupChild, lookupRepoRoots } from "../claude-trust.ts";
import { discoveryFs } from "../discovery-fs.ts";
import { claudeConfigDirFor, claudeJsonDirFor } from "../harness-config-root.ts";
import { isPlainDirBelow, readTextNoFollow } from "../no-follow.ts";
import { IS_MAC, IS_WINDOWS } from "../platform.ts";
import { readTaskDirFile, taskDirOwners, taskDirRealpath } from "../task-dir-fs.ts";
import { makeKnownRepos, type KnownReposDeps } from "./known-repos.ts";
import { realSettingsFoldersDeps, settingsFoldersOf, type SettingsFoldersDeps } from "./settings-files.ts";
import { ExtError, type ConfigRead } from "./types.ts";

/** The most of one `.mcp.json`, settings file or plugin file. */
const FILE_MAX_BYTES = 1024 * 1024;
/** `.claude.json` holds per-project history and reaches several MB. */
const CLAUDE_JSON_MAX_BYTES = 64 * 1024 * 1024;
/** A read that failed faster than this is tried once more; a slower one waited on something (a macOS prompt) and would again. */
const QUICK_ERROR_MS = 2_000;
/** Plugins outside the account's own folder cost up to four children each. */
const PLUGIN_READ_CONCURRENCY = 4;

const LOCAL_SETTINGS = path.join(".claude", "settings.local.json");
const PROJECT_SETTINGS = path.join(".claude", "settings.json");

export interface ConfigReadDeps {
  readTaskDirFile: typeof readTaskDirFile;
  taskDirRealpath: typeof taskDirRealpath;
  lookupRepoRoots: typeof lookupRepoRoots;
  lookupChild: typeof lookupChild;
  now: () => number;
  /** Who owns a checkout's folders, for where Claude keeps "Only me" (`settingsFoldersOf`). */
  taskDirOwners: typeof taskDirOwners;
  platform: SettingsFoldersDeps["platform"];
  /** The database `known` reads and writes. */
  known?: Pick<KnownReposDeps, "preferences" | "getTask">;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** An own member that is an object, else `{}`: a key such as `constructor` never reaches the prototype. */
const member = (o: unknown, key: string): Obj => {
  const v = isObj(o) && Object.hasOwn(o, key) ? o[key] : undefined;
  return isObj(v) ? v : {};
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** A JSON object; null for anything else. A byte order mark is taken off: a file Claude can read must never look empty here. */
function parseObject(text: string): Obj | null {
  try {
    const v: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Claude's project settings files for a session, weakest first, in the terms of `settingsFoldersOf`: the session folder's
 * `settings.json` (`project`), the session folder's own `settings.local.json` (`ownLocal`), then the `settings.local.json` Claude
 * keeps "Only me" in (`local`, the main checkout's for a worktree or a sub-folder of it), which wins a key both local files set.
 * Measured on claude 2.1.352 through `getSkillsDialog`, one `skillOverrides` key set differently in the two local files: for a
 * worktree and for a sub-folder of the main checkout, the main checkout's value was in force whichever value each file held, and
 * a key only one file set was in force too. A single value, `disableAllHooks`, was measured through `get_hooks_listing` in both
 * places with the same result. Every reader that layers these files takes the order from here (`commands.ts`, this module, and
 * `PRECEDENCE` in `rules.ts` for the Skills and Hooks tabs). A null entry is a file the session does not read.
 */
export function settingsLayers<T>(files: { project: T | null; ownLocal: T | null; local: T | null }): T[] {
  return [...new Set([files.project, files.ownLocal, files.local].filter((f): f is T => f !== null))];
}

/** `folder` and every parent up to the root. */
function withParents(folder: string): string[] {
  const out = [folder];
  for (let parent = path.dirname(folder); parent !== out[out.length - 1]; parent = path.dirname(parent)) out.push(parent);
  return out;
}

const isBelow = (dir: string, file: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/**
 * git prints `C:/repo` where Windows says `C:\repo`, and case says nothing there nor on macOS: a disk gives the spelling a folder
 * was made with, whichever Claude asks for.
 */
const samePath = (a: string, b: string): boolean => {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return IS_MAC || IS_WINDOWS ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** The servers of a plugin's JSON file: under `mcpServers`, or the whole file. */
const serversOfFile = (json: Obj | null): Obj => (json === null ? {} : isObj(json.mcpServers) ? json.mcpServers : json);

export function makeConfigRead(overrides: Partial<ConfigReadDeps> = {}): ConfigRead {
  const deps: ConfigReadDeps = {
    readTaskDirFile,
    taskDirRealpath,
    lookupRepoRoots,
    lookupChild,
    now: Date.now,
    taskDirOwners,
    platform: realSettingsFoldersDeps(lookupRepoRoots).platform,
    ...overrides,
  };
  const knownRepo = makeKnownRepos({ lookupRepoRoots: deps.lookupRepoRoots, taskDirRealpath: deps.taskDirRealpath, ...deps.known });
  const resolveRepoRoots: ConfigRead["resolveRepoRoots"] = (cwd, o) => (o?.known === true ? knownRepo(cwd, o.taskId, o.evenBroken) : deps.lookupRepoRoots(cwd));
  /** The files Claude reads settings from for a session in `cwd` (`settings-files.ts`). */
  const settingsFolders = (cwd: string, taskId?: string) => settingsFoldersOf(cwd, false, {
    resolveRepoRoots: (folder) => resolveRepoRoots(folder, { known: true, taskId }),
    realpath: deps.taskDirRealpath,
    owners: deps.taskDirOwners,
    platform: deps.platform,
  });

  type McpFile = { folder: string; servers: Obj };

  /** One folder's `.mcp.json`: its servers, null when there is nothing Claude would load, `unknown` when it could not be read. */
  async function readMcpFile(folder: string): Promise<McpFile | null | "unknown"> {
    const file = path.join(folder, ".mcp.json");
    const startedAt = deps.now();
    let res = await deps.readTaskDirFile(file, FILE_MAX_BYTES);
    if (res.kind === "error" && !res.folder && deps.now() - startedAt < QUICK_ERROR_MS) res = await deps.readTaskDirFile(file, FILE_MAX_BYTES);
    // Claude cannot read a folder as a file and loads nothing from it. A pipe or a device stays unknown: what it gives is decided
    // when Claude opens it, and it is never opened here.
    if (res.kind === "missing" || (res.kind === "error" && res.folder)) return null;
    if (res.kind === "error") return "unknown";
    const servers = member(parseObject(res.text), "mcpServers");
    return Object.keys(servers).length > 0 ? { folder, servers } : null;
  }

  async function readProjectMcpChain(cwd: string): Promise<McpFile[] | "unknown"> {
    const given = path.resolve(cwd);
    const readAll = (folder: string) => Promise.all(withParents(folder).map(readMcpFile));
    // Claude walks up from the real folder, which has other parents than a linked one. The two are the same almost always, so
    // the files are read at once and again only when they are not.
    const [real, read] = await Promise.all([deps.taskDirRealpath(given), readAll(given)]);
    if (real === null) return "unknown";
    const files = real === given ? read : await readAll(real);
    const out: McpFile[] = [];
    for (const f of files) {
      if (f === "unknown") return "unknown";
      if (f) out.push(f);
    }
    return out;
  }

  /** A small JSON object from a task's folder or the main checkout; null when it is missing, unreadable or not one. */
  async function readFolderJson(file: string): Promise<Obj | null> {
    const res = await deps.readTaskDirFile(file, FILE_MAX_BYTES);
    return res.kind === "ok" ? parseObject(res.text) : null;
  }

  /** A JSON object of the account, cached by its size and time. Shared with other readers: never change it. */
  async function readAccountJson(file: string): Promise<Obj | null> {
    const v: unknown = await discoveryFs().readJsonCached(file);
    return isObj(v) ? v : null;
  }

  /**
   * The `.claude/settings.local.json` of a checkout, or null when a clone could have brought it, or git could not say:
   * - git tracks it, under any spelling of its name (a disk that ignores case opens `Settings.Local.json` too);
   * - `.claude` is itself an entry of the index: a submodule (git lists nothing inside it) or a link;
   * - `.claude` belongs to another repository than the checkout, so this index says nothing about what is in it;
   * - a link leads to it.
   */
  async function readOwnLocalSettings(checkout: string): Promise<Obj | null> {
    const file = path.join(checkout, LOCAL_SETTINGS);
    const [listed, nearest, realCheckout, realFile] = await Promise.all([
      deps.lookupChild(["git", "-c", "core.fsmonitor=false", "ls-files", "-z", "--", ":(icase).claude"], checkout),
      // `explicit`: files a repository ships in `.claude` can look like a bare repository, whose config git would then read.
      deps.lookupChild(["git", "-c", "safe.bareRepository=explicit", "rev-parse", "--show-toplevel"], path.dirname(file)),
      deps.taskDirRealpath(checkout),
      deps.taskDirRealpath(file),
    ]);
    if (listed === null || nearest === null || realCheckout === null) return null;
    const shipped = listed.split("\0").map((p) => p.toLowerCase());
    if (shipped.includes(".claude") || shipped.includes(".claude/settings.local.json")) return null;
    if (!samePath(nearest.replace(/\r?\n$/, ""), realCheckout) || realFile === null || !samePath(realFile, path.join(realCheckout, LOCAL_SETTINGS))) return null;
    return readFolderJson(file);
  }

  /**
   * The user's own local settings for a session in `cwd`, where Claude keeps them: the main checkout's when Claude reads it there,
   * else the working folder's. Claude also reads the working folder's own file under the main checkout's; an approval there is
   * not counted, so the hold keeps that server off. Null when where Claude keeps them could not be told: a guess would count an
   * approval Claude may not read.
   */
  async function readUserLocalSettings(cwd: string): Promise<Obj | null> {
    const { local } = await settingsFolders(cwd);
    return local === null ? null : readOwnLocalSettings(local);
  }

  async function readClaudeOwnApprovals(harness: Harness, roots: { main: string | null; cwd: string }) {
    const [claudeJson, settings, local, realCwd] = await Promise.all([
      readAccountJson(path.join(claudeJsonDirFor(harness), ".claude.json")),
      readAccountJson(path.join(claudeConfigDirFor(harness), "settings.json")),
      roots.main === null ? null : readUserLocalSettings(roots.cwd),
      deps.taskDirRealpath(roots.cwd),
    ]);
    const projects = member(claudeJson, "projects");
    const keys = new Set([roots.main, realCwd, roots.cwd].filter((k): k is string => k !== null));
    const approved = new Set<string>();
    const rejected = new Set<string>();
    for (const place of [...[...keys].map((k) => member(projects, k)), settings, local]) {
      for (const name of strings(place?.enabledMcpjsonServers)) approved.add(name);
      for (const name of strings(place?.disabledMcpjsonServers)) rejected.add(name);
    }
    return { approved, rejected };
  }

  /**
   * The plugins Claude loads for the account, or for a session in `cwd`: bare name and install folder. The settings files are
   * the ones Claude reads for that folder (`settingsFoldersOf`), as `readEnabledPlugins` in `commands.ts` reads them for the
   * command picker: the session folder's settings, then its own local file, then the main checkout's local file where Claude
   * keeps "Only me" there.
   */
  async function activePlugins(harness: Harness, cwd?: string, taskId?: string): Promise<{ name: string; installPath: string }[]> {
    const configDir = claudeConfigDirFor(harness);
    const given = cwd === undefined ? undefined : path.resolve(cwd);
    const [installed, claudeJson, userSettings, here, settings] = await Promise.all([
      readAccountJson(path.join(configDir, "plugins", "installed_plugins.json")),
      readAccountJson(path.join(claudeJsonDirFor(harness), ".claude.json")),
      readAccountJson(path.join(configDir, "settings.json")),
      given === undefined ? null : foldersOf(given, taskId),
      given === undefined ? null : settingsFolders(given, taskId),
    ]);
    // Lowest first; a later layer wins.
    const layers = [claudeJson, userSettings];
    if (here && settings) {
      // The project's file is the working folder's. The working folder's own local file is read under the one Claude keeps
      // "Only me" in; when that place could not be told, the main checkout's is taken, as git names it.
      const files = settingsLayers({
        project: path.join(settings.project, PROJECT_SETTINGS),
        ownLocal: settings.ownLocal === null ? null : path.join(settings.ownLocal, LOCAL_SETTINGS),
        local: path.join(settings.local ?? here.local, LOCAL_SETTINGS),
      });
      layers.push(...(await Promise.all(files.map(readFolderJson))));
    }
    const enabled = new Map<string, boolean>();
    for (const layer of layers) {
      for (const [id, on] of Object.entries(member(layer, "enabledPlugins"))) if (typeof on === "boolean") enabled.set(id, on);
    }
    const out: { name: string; installPath: string }[] = [];
    for (const [id, value] of Object.entries(member(installed, "plugins"))) {
      // Installing writes an explicit `true`, so a plugin no settings file names has not been switched off.
      if (enabled.get(id) === false) continue;
      const records = (Array.isArray(value) ? value : []).filter(isObj);
      const inRepo = (scope: string) => records.find((r) => r.scope === scope && here !== null && here.all.includes(String(r.projectPath)));
      // The narrowest record that applies here.
      const record = inRepo("local") ?? inRepo("project") ?? records.find((r) => r.scope === "user");
      if (typeof record?.installPath !== "string" || !path.isAbsolute(record.installPath)) continue;
      const at = id.indexOf("@");
      out.push({ name: at > 0 ? id.slice(0, at) : id, installPath: path.resolve(record.installPath) });
    }
    return out;
  }

  /**
   * The folders that stand for a working folder. `main` is the key Claude files a repository's state under, `all` every
   * folder a record may name, and `local` the checkout whose `settings.local.json` applies in every worktree (a bare
   * repository has none: the worktree's own). Outside a repository they are all the folder itself, and also where git could not
   * say: a plugin of that repository is then taken for one that is not on, which costs a connector shown twice and nothing else.
   */
  async function foldersOf(cwd: string, taskId?: string): Promise<{ top: string; main: string; local: string; all: string[] }> {
    const [repo, real] = await Promise.all([resolveRepoRoots(cwd, { known: true, taskId }), deps.taskDirRealpath(cwd)]);
    const { top, main, bare } = isRepository(repo) ? repo : { top: cwd, main: cwd, bare: false };
    return { top, main, local: bare ? top : main, all: [cwd, real ?? cwd, top, main] };
  }

  /** A JSON file inside a plugin's folder; null when it is missing, not JSON, or leads out of the folder (`rel` is the plugin's own word). */
  async function readPluginJson(configDir: string, installPath: string, rel: string): Promise<Obj | null> {
    const file = path.resolve(installPath, rel);
    // Checked from the account's folder down, not from `plugins/`: an agent can make `plugins/` itself a link.
    if (isBelow(path.join(configDir, "plugins"), installPath) && isPlainDirBelow(configDir, installPath)) {
      if (!isPlainDirBelow(installPath, path.dirname(file))) return null;
      try {
        return parseObject(readTextNoFollow(file, { maxBytes: FILE_MAX_BYTES }));
      } catch {
        return null;
      }
    }
    // A plugin kept elsewhere, or linked there by the user: read like a task's folder.
    const [realFolder, realFile] = await Promise.all([deps.taskDirRealpath(installPath), deps.taskDirRealpath(file)]);
    if (realFolder === null || realFile === null || !isBelow(realFolder, realFile)) return null;
    return readFolderJson(realFile);
  }

  /** `.mcp.json` first, then the manifest's `mcpServers`: an object, a path in the plugin, or a list of either. */
  async function pluginServers(configDir: string, installPath: string): Promise<Obj> {
    const read = (rel: string) => readPluginJson(configDir, installPath, rel);
    const [file, manifest] = await Promise.all([read(".mcp.json"), read(path.join(".claude-plugin", "plugin.json"))]);
    const declared = manifest?.mcpServers;
    const parts = await Promise.all(
      (Array.isArray(declared) ? declared : [declared]).map(async (d) => (typeof d === "string" ? serversOfFile(await read(d)) : isObj(d) ? d : {})),
    );
    return Object.assign({}, serversOfFile(file), ...parts);
  }

  async function readPluginServersOnDisk(harness: Harness, cwd?: string, taskId?: string) {
    const configDir = claudeConfigDirFor(harness);
    const plugins = await activePlugins(harness, cwd, taskId);
    const out: { plugin: string; server: string; url?: string }[] = [];
    for (let i = 0; i < plugins.length; i += PLUGIN_READ_CONCURRENCY) {
      const chunk = plugins.slice(i, i + PLUGIN_READ_CONCURRENCY);
      const found = await Promise.all(chunk.map((p) => pluginServers(configDir, p.installPath)));
      chunk.forEach((p, k) => {
        for (const [server, entry] of Object.entries(found[k]!)) {
          if (!isObj(entry)) continue;
          // The name a status row has, and the one a stored census holds.
          out.push({ plugin: p.name, server: `plugin:${p.name}:${server}`, ...(typeof entry.url === "string" ? { url: entry.url } : {}) });
        }
      });
    }
    return out;
  }

  /** A configuration file for an edit: null when there is none, and an error when it is there and cannot be read. */
  async function readForEdit(file: string, maxBytes: number): Promise<Obj | null> {
    const res = await deps.readTaskDirFile(file, maxBytes);
    if (res.kind === "missing") return null;
    const json = res.kind === "ok" ? parseObject(res.text) : null;
    // Never "there is no such server": the caller would remove the old entry with nothing to merge from or to restore.
    if (json === null) throw new ExtError("ext-settings-unparsable", `${path.basename(file)} could not be read, so nothing was changed.`, { path: file });
    return json;
  }

  /** The folders Claude may have filed a working folder's own servers under. */
  async function localKeys(cwd: string, repo: string | undefined): Promise<string[]> {
    const real = await deps.taskDirRealpath(cwd);
    // Claude stores a worktree's under the main checkout (F13).
    if (repo !== undefined) return [repo, cwd, real ?? cwd];
    const said = await resolveRepoRoots(cwd, { known: true });
    // Never "there is no such server", from which the caller would go on with a change or call one done.
    if (said === "unknown") throw new ExtError("ext-changed", "git could not say which repository this folder belongs to, so which server is stored for it is not known. Nothing was changed; try again.");
    return isRepository(said) ? [said.main, cwd, real ?? cwd, said.top] : [cwd, real ?? cwd];
  }

  async function readStoredServer(harness: Harness, scope: string, name: string, cwd?: string, repo?: string): Promise<unknown | null> {
    const pick = (servers: Obj): unknown => (Object.hasOwn(servers, name) ? servers[name] : undefined);
    const readClaudeJson = () => readForEdit(path.join(claudeJsonDirFor(harness), ".claude.json"), CLAUDE_JSON_MAX_BYTES);
    if (scope === "user") return pick(member(await readClaudeJson(), "mcpServers")) ?? null;
    if (cwd === undefined) return null;
    if (scope === "project") return pick(member(await readForEdit(path.join(cwd, ".mcp.json"), FILE_MAX_BYTES), "mcpServers")) ?? null;
    if (scope !== "local") return null;
    const [json, keys] = await Promise.all([readClaudeJson(), localKeys(path.resolve(cwd), repo)]);
    const projects = member(json, "projects");
    for (const key of keys) {
      const found = pick(member(member(projects, key), "mcpServers"));
      if (found !== undefined) return found;
    }
    return null;
  }

  return { readProjectMcpChain, resolveRepoRoots, readClaudeOwnApprovals, readPluginServersOnDisk, readStoredServer };
}
