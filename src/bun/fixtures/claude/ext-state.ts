/**
 * What the Claude stub knows about MCP servers, connectors, plugins, skills, permission rules, hooks and sign-in: the
 * files a real `claude` reads, plus one seed file. `claude-stub.ts` runs `ExtSession` for a stream-json session and
 * `ext-cli.ts` runs `claude mcp|plugin|auth …`; both go through this module, so two processes agree through the disk.
 *
 * Facts F1 to F31 are the rows of docs/plans/claude-mcp-plugins-parity.md section 2.2, and LF1 to LF14 the cases of
 * scripts/claude-ext-facts.ts that measured them again; the facts have tests in claude-stub-ext.test.ts. Where the plan names no measurement, the choice made here says "NOT MEASURED".
 *
 * Read from the real places: `.claude.json` (`mcpServers`, `projects.<main checkout>.mcpServers` and
 * `.disabledMcpServers`), `.mcp.json` in the working folder and every parent (F7), `settings.json`,
 * `.claude/settings.json`, `.claude/settings.local.json` of the folder and of the main checkout (F20), `skills/`,
 * `plugins/installed_plugins.json` and `plugins/known_marketplaces.json`, and the folders given with `--plugin-dir`.
 *
 * SEED: `$CLAUDE_CONFIG_DIR/.stub-ext.json`, all fields optional. A test writes it (before or while the stub runs: it
 * is read again at every connect and every call) and the stub adds to it.
 *
 *   {
 *     "servers": {                       // how a server behaves, by the name a status row has: "acme", "plugin:tickets:api",
 *       "acme": {                        //   "claude.ai Acme"
 *         "status": "connected",         // connected | failed | needs-auth | pending (for ever)
 *         "error": "text",               // for "failed"
 *         "tools": ["search", {"name": "create", "description": "…"}],   // default: one tool, "echo"
 *         "version": "1.0.0", "connectMs": 250 } },
 *     "connectors": [                    // the account's claude.ai connectors: scope "claudeai", config type "claudeai-proxy"
 *       { "name": "claude.ai Acme", "url": "https://acme.example.invalid/mcp", "id": "conn-1", "status": "needs-auth" } ],
 *     "auth": { "acme": "in" },          // finished MCP sign-ins; a "needs-auth" server with "in" connects
 *     "account": { "email": "a@example.invalid", "organization": "…", "subscriptionType": "max", "loggedIn": true },
 *                                        // also what `initialize` reports; `auth status` answers only when it is there
 *     "status": [ { "title": "…", "rows": [ { "label": "…", "value": "…" } ] } ],      // extra sections of getStatus()
 *     "skills": [ { "name": "…", … } ],  // extra rows of getSkillsDialog(), bundled ones for example
 *     "rules": [ { "behavior": "deny", "source": "policySettings", "rule": "WebFetch", "editability": "readonly" } ],
 *     "marketplaces": { "acme/market": "/abs/folder" },      // what a non-local marketplace address resolves to
 *     "knobs": { "connectMs": 0, … },    // the CLAUDE_STUB_EXT_* knobs below, without a new environment
 *     "clientSecrets": { "acme": true }, "pluginSecrets": { "id@market": ["apiToken"] }      // written by the stub: which, never what
 *   }
 *
 * A server with no "status" in the seed behaves by its definition: a `command` that is an absolute path is really
 * started and spoken to over stdio, and an address on 127.0.0.1, localhost or ::1 is really contacted (401 means
 * needs-auth when `/.well-known/oauth-authorization-server` there answers too, as with the real one); anything else (`npx`, `node`, `https://…invalid`) is not touched and counts as connected, except an
 * address whose host starts with `needs-auth.`, `failed.` or `pending.`.
 *
 * KNOBS (environment variable, or the same name in `knobs`; the environment wins):
 *   CLAUDE_STUB_EXT_CONNECT_MS (connectMs)     every connect takes this long (default 20): the row is `pending`, and
 *                                              setMcpServers, reconnect and toggle answer only then
 *   CLAUDE_STUB_EXT_CONNECT_TIMEOUT_MS (connectTimeoutMs)  a connect that takes longer fails then, with CONNECT_TIMEOUT
 *                                              (default 30000, F29)
 *   CLAUDE_STUB_EXT_RULES_LAG_MS (rulesLagMs)  list_permission_rules shows an edit of a settings file only this long after
 *                                              it was made (default 50; the real one takes 1100 to 3000, F19). Hooks and
 *                                              skills show at once, as they do there within 60 ms
 *   CLAUDE_STUB_EXT_AUTH_DONE_MS (authDoneMs)  an open MCP or account sign-in completes by itself after this long
 *   CLAUDE_STUB_EXT_AUTH_CONNECTS (authConnects)  `old` (default) or `current`: which definition Claude's own callback
 *                                              connects when an MCP sign-in completes, the one the sign-in was started
 *                                              for or the one the files give by then. NOT MEASURED: the real one may do
 *                                              either, and Agetor stops a sign-in whose definition changed in both cases
 *   CLAUDE_STUB_EXT_CONFIGURE_BLANK (configureBlank)  `clears` (default) or `refuses-required`: what `plugin configure
 *                                              --values-stdin` does with an empty value. Both take the saved value of
 *                                              an optional option away, a secret one too. `clears` takes a required
 *                                              one's away as well; `refuses-required` refuses the whole save, exit 1,
 *                                              and writes nothing. NOT MEASURED: which of the two the real one does,
 *                                              and its words and failure code for a refusal
 *   CLAUDE_STUB_EXT_UNSUPPORTED (unsupported)  comma list of request subtypes, or `all`, answered with
 *                                              "Unsupported control request subtype: …" (F15)
 *   CLAUDE_STUB_EXT_PROBE_FAIL=1 (probeFail)   a session started with --no-session-persistence exits 1 at once
 *   CLAUDE_STUB_EXT_CLI_FAIL (cliFail)         JSON object {"<argv prefix>": "<message>"} or a comma list of prefixes:
 *                                              `claude <prefix> …` fails with that message. `{stdin}` in it becomes
 *                                              what the command read on stdin, `{env:NAME}` a variable's value
 *   CLAUDE_STUB_EXT_CLI_DELAY_MS (cliDelayMs)  how long a subcommand takes
 *   CLAUDE_STUB_EXT_ELICIT_FILE (environment only)  a path: when the file appears, the session takes it away and sends
 *                                              its JSON ({mcp_server_name, message, mode?, url?, …}) as an MCP
 *                                              `elicitation` request, with or without a turn
 *
 * RECORDS, one JSON object per line, only ever appended, in `$CLAUDE_CONFIG_DIR`:
 *   .stub-ext-starts.jsonl    {at, pid, sessionId, cwd, name, scope, source, definition, serverPid?}: every server that
 *                             was started or contacted, with the definition it got (expanded, secrets included)
 *   .stub-ext-commands.jsonl  {at, pid, cwd, argv, envNames, stdin}: every subcommand; argv verbatim, the names of the
 *                             environment, and whether stdin had bytes (never the bytes)
 *   .stub-ext-events.jsonl    {at, pid, sessionId, cwd, event, …}: "session" {argv, persist, hooksDisabled},
 *                             "session-file" {path}, "prompt" {text}, "hook" {hookEvent, command} (a hook the real one
 *                             would run; the stub never runs it), "elicitation-answer" {server, answer}
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export type Obj = Record<string, unknown>;

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const obj = (v: unknown): Obj => (isObj(v) ? v : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export const EXT_SEED_FILE = ".stub-ext.json";
export const EXT_STARTS_FILE = ".stub-ext-starts.jsonl";
export const EXT_COMMANDS_FILE = ".stub-ext-commands.jsonl";
export const EXT_EVENTS_FILE = ".stub-ext-events.jsonl";

export type SeedStatus = "connected" | "failed" | "needs-auth" | "pending";

export interface SeedServer {
  status?: SeedStatus;
  error?: string;
  tools?: Array<string | { name: string; description?: string }>;
  version?: string;
  connectMs?: number;
}

export interface SeedConnector extends SeedServer {
  name: string;
  url: string;
  id?: string;
}

export interface StubExtKnobs {
  connectMs?: number;
  connectTimeoutMs?: number;
  rulesLagMs?: number;
  authDoneMs?: number;
  authConnects?: "old" | "current";
  configureBlank?: "clears" | "refuses-required";
  unsupported?: string;
  probeFail?: boolean;
  cliFail?: Record<string, string>;
  cliDelayMs?: number;
}

export interface StubExtSeed {
  servers?: Record<string, SeedServer>;
  connectors?: SeedConnector[];
  auth?: Record<string, "in">;
  account?: { email?: string; organization?: string; subscriptionType?: string; loggedIn?: boolean };
  status?: Array<{ title: string; rows: Array<{ label: string; value: string }> }>;
  skills?: Obj[];
  rules?: Obj[];
  marketplaces?: Record<string, string>;
  knobs?: StubExtKnobs;
  clientSecrets?: Record<string, true>;
  pluginSecrets?: Record<string, string[]>;
}

export function configDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? "";
}

/**
 * A JSON object from a file; null when the file is missing or is not one. A byte order mark is passed over: measured for
 * `.mcp.json` (X5), NOT MEASURED for the other files.
 */
export function readJson(file: string): Obj | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as unknown;
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

const LOCK_WAIT_MS = 10_000;

/** One change at a time across every stub process of this account; a lock left by a killed one is taken over. */
export function withAccountLock<T>(fn: () => T): T {
  const lock = path.join(configDir(), ".stub-ext.lock");
  const end = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (Date.now() > end) rmSync(lock, { recursive: true, force: true });
      else Bun.sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Read, change and write one JSON file under the account's lock. */
export function editJson(file: string, change: (value: Obj) => void): void {
  withAccountLock(() => {
    const value = readJson(file) ?? {};
    change(value);
    writeJson(file, value);
  });
}

export const readSeed = (): StubExtSeed => (readJson(path.join(configDir(), EXT_SEED_FILE)) ?? {}) as StubExtSeed;

export function editSeed(change: (seed: StubExtSeed) => void): void {
  editJson(path.join(configDir(), EXT_SEED_FILE), (v) => change(v as StubExtSeed));
}

export function record(file: string, entry: Obj): void {
  try {
    appendFileSync(path.join(configDir(), file), `${JSON.stringify({ at: Date.now(), pid: process.pid, ...entry })}\n`);
  } catch {
    /* a config folder that went away with its test */
  }
}

const ENV_KNOBS: Record<keyof StubExtKnobs, string> = {
  connectMs: "CLAUDE_STUB_EXT_CONNECT_MS",
  connectTimeoutMs: "CLAUDE_STUB_EXT_CONNECT_TIMEOUT_MS",
  rulesLagMs: "CLAUDE_STUB_EXT_RULES_LAG_MS",
  authDoneMs: "CLAUDE_STUB_EXT_AUTH_DONE_MS",
  authConnects: "CLAUDE_STUB_EXT_AUTH_CONNECTS",
  configureBlank: "CLAUDE_STUB_EXT_CONFIGURE_BLANK",
  unsupported: "CLAUDE_STUB_EXT_UNSUPPORTED",
  probeFail: "CLAUDE_STUB_EXT_PROBE_FAIL",
  cliFail: "CLAUDE_STUB_EXT_CLI_FAIL",
  cliDelayMs: "CLAUDE_STUB_EXT_CLI_DELAY_MS",
};

export function knobs(): StubExtKnobs {
  const out: StubExtKnobs = { ...readSeed().knobs };
  const env = (k: keyof StubExtKnobs): string | undefined => process.env[ENV_KNOBS[k]] || undefined;
  for (const k of ["connectMs", "connectTimeoutMs", "rulesLagMs", "authDoneMs", "cliDelayMs"] as const) {
    const v = env(k);
    if (v !== undefined) out[k] = Number(v);
  }
  if (env("unsupported") !== undefined) out.unsupported = env("unsupported");
  const connects = env("authConnects");
  if (connects === "old" || connects === "current") out.authConnects = connects;
  const blank = env("configureBlank");
  if (blank === "clears" || blank === "refuses-required") out.configureBlank = blank;
  if (env("probeFail") !== undefined) out.probeFail = env("probeFail") === "1";
  const fail = env("cliFail");
  if (fail !== undefined) {
    out.cliFail = fail.trim().startsWith("{") ? (JSON.parse(fail) as Record<string, string>) : Object.fromEntries(fail.split(",").map((p) => [p.trim(), "stub: this command was told to fail"]));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Folders and settings
// ---------------------------------------------------------------------------

const realpath = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** When a file was last written, or taken away (its folder's time then), in whole milliseconds. */
function changedAt(file: string): number {
  for (const p of [file, path.dirname(file)]) {
    try {
      return Math.floor(statSync(p).mtimeMs);
    } catch {
      /* gone */
    }
  }
  return 0;
}

/** The folder and every parent, nearest first. */
function chain(dir: string): string[] {
  const out = [realpath(dir)];
  for (let up = path.dirname(out[0]!); up !== out[out.length - 1]; up = path.dirname(up)) out.push(up);
  return out;
}

/** The top folder of the checkout `cwd` is in and its main checkout (F13); `cwd` itself outside git. */
export function repoOf(cwd: string): { top: string; main: string; git: boolean } {
  for (const dir of chain(cwd)) {
    const dot = path.join(dir, ".git");
    let isDir: boolean;
    try {
      isDir = statSync(dot).isDirectory();
    } catch {
      continue;
    }
    if (isDir) return { top: dir, main: dir, git: true };
    try {
      const gitdir = path.resolve(dir, /^gitdir: (.+)$/m.exec(readFileSync(dot, "utf8"))![1]!.trim());
      const common = path.resolve(gitdir, readFileSync(path.join(gitdir, "commondir"), "utf8").trim());
      return { top: dir, main: path.basename(common) === ".git" ? realpath(path.dirname(common)) : dir, git: true };
    } catch {
      return { top: dir, main: dir, git: true }; // a submodule: its own repository
    }
  }
  const dir = realpath(cwd);
  return { top: dir, main: dir, git: false };
}

export type Scope = "user" | "project" | "local";
export const SCOPES: readonly Scope[] = ["user", "project", "local"];
export type SettingsSource = "userSettings" | "projectSettings" | "localSettings";

export interface SettingsFile {
  source: SettingsSource;
  path: string;
  json: Obj;
}

export function settingsPath(scope: Scope, cwd: string): string {
  if (scope === "user") return path.join(configDir(), "settings.json");
  return path.join(realpath(cwd), ".claude", scope === "project" ? "settings.json" : "settings.local.json");
}

/** Every settings file a session in `cwd` reads, weakest first. Read again on every call (F19), or with `read`. */
export function settingsFiles(cwd: string, sources: readonly Scope[] = SCOPES, read: (file: string) => Obj | null = readJson): SettingsFile[] {
  const files: Array<[Scope, SettingsSource, string]> = [
    ["user", "userSettings", settingsPath("user", cwd)],
    ["project", "projectSettings", settingsPath("project", cwd)],
    // F20: a session in a worktree, or in a sub-folder, reads the main checkout's local file too. Measured on claude 2.1.352
    // (R2-S12): the main checkout's wins a key both set, so it comes after the folder's own.
    ["local", "localSettings", settingsPath("local", cwd)],
    ["local", "localSettings", settingsPath("local", repoOf(cwd).main)],
  ];
  const seen = new Set<string>();
  return files.flatMap(([scope, source, file]) => {
    if (!sources.includes(scope) || seen.has(file)) return [];
    seen.add(file);
    const json = read(file);
    return json ? [{ source, path: file, json }] : [];
  });
}

const claudeJsonPath = (): string => path.join(configDir(), ".claude.json");

/** `.claude.json`'s entry for the repository of `cwd`: keyed by the main checkout, a worktree's too (F13). */
function projectEntry(cwd: string): Obj {
  return obj(obj(readJson(claudeJsonPath())?.projects)[repoOf(cwd).main]);
}

export function editProjectEntry(cwd: string, change: (entry: Obj) => void): void {
  const key = repoOf(cwd).main;
  editJson(claudeJsonPath(), (v) => {
    const projects = obj(v.projects);
    const entry = obj(projects[key]);
    change(entry);
    v.projects = { ...projects, [key]: entry };
  });
}

// ---------------------------------------------------------------------------
// Plugins and skills on disk
// ---------------------------------------------------------------------------

export interface InstalledPlugin {
  id: string;
  name: string;
  marketplace: string;
  scope: Scope;
  version: string;
  installPath: string;
  projectPath?: string;
  enabled: boolean;
  manifest: Obj;
  /** Its MCP servers are left out (`--plugin-dir-no-mcp`). */
  noMcp?: boolean;
}

const installedPath = (): string => path.join(configDir(), "plugins", "installed_plugins.json");
export const pluginRecords = (): Obj => obj(readJson(installedPath())?.plugins);

export function editPluginRecords(change: (plugins: Record<string, Obj[]>) => void): void {
  editJson(installedPath(), (v) => {
    const plugins = obj(v.plugins) as Record<string, Obj[]>;
    change(plugins);
    v.version = 2;
    v.plugins = plugins;
  });
}

/** Every install record, with the on/off state a session in `cwd` gives it. */
export function installedPlugins(cwd: string, sources: readonly Scope[] = SCOPES): InstalledPlugin[] {
  const enabled = Object.assign({}, ...settingsFiles(cwd, sources).map((f) => obj(f.json.enabledPlugins))) as Obj;
  return Object.entries(pluginRecords()).flatMap(([id, records]) =>
    (Array.isArray(records) ? records.filter(isObj) : []).map((r) => {
      const installPath = String(r.installPath ?? "");
      const at = id.lastIndexOf("@");
      return {
        id,
        name: at > 0 ? id.slice(0, at) : id,
        marketplace: at > 0 ? id.slice(at + 1) : "",
        scope: (SCOPES as readonly unknown[]).includes(r.scope) ? (r.scope as Scope) : "user",
        version: String(r.version ?? "unknown"),
        installPath,
        ...(typeof r.projectPath === "string" ? { projectPath: r.projectPath } : {}),
        enabled: enabled[id] !== false,
        manifest: pluginManifest(installPath),
      };
    }),
  );
}

const pluginManifest = (folder: string): Obj => readJson(path.join(folder, ".claude-plugin", "plugin.json")) ?? {};

/** The plugins given as folders on the command line. The `@inline` id is NOT MEASURED; `noMcp` follows sdk.d.ts. */
function commandLinePlugins(argv: readonly string[], cwd: string): InstalledPlugin[] {
  const from = (flag: string, noMcp: boolean): InstalledPlugin[] =>
    argValues(argv, flag).map((value) => {
      const installPath = path.resolve(cwd, value);
      const manifest = pluginManifest(installPath);
      const name = String(manifest.name ?? path.basename(installPath));
      return { id: `${name}@inline`, name, marketplace: "inline", scope: "user", version: String(manifest.version ?? "unknown"), installPath, enabled: true, manifest, noMcp };
    });
  return [...from("--plugin-dir", false), ...from("--plugin-dir-no-mcp", true)];
}

/**
 * The plugins a session in `cwd` loads: on, and installed for the user or for this repository, then those of its command
 * line, whatever its setting sources. One row per id.
 */
function activePlugins(cwd: string, sources: readonly Scope[], argv: readonly string[]): InstalledPlugin[] {
  const repo = repoOf(cwd);
  const out = new Map<string, InstalledPlugin>();
  for (const p of installedPlugins(cwd, sources)) {
    const here = p.scope === "user" || p.projectPath === repo.top || p.projectPath === repo.main;
    if (p.enabled && here && sources.includes(p.scope)) out.set(p.id, p);
  }
  for (const p of commandLinePlugins(argv, cwd)) out.set(p.id, p);
  return [...out.values()];
}

/**
 * X5: a plugin's servers come from its `.mcp.json` (wrapped in `mcpServers`, or the bare map) and from its manifest's
 * `mcpServers`: the map itself, the path of such a file, or a list of both. For a name in two of them the later one is
 * used; that order is NOT MEASURED.
 */
function pluginServers(p: InstalledPlugin): Array<[string, Obj]> {
  if (p.noMcp) return [];
  const fromFile = (name: string): Obj => {
    const file = readJson(path.join(p.installPath, name));
    return obj(file?.mcpServers ?? file);
  };
  const listed = p.manifest.mcpServers;
  const parts = [".mcp.json", ...(Array.isArray(listed) ? (listed as unknown[]) : [listed])].map((part) => (typeof part === "string" ? fromFile(part) : obj(part)));
  return parts.flatMap((servers) => Object.entries(servers)).filter((e): e is [string, Obj] => isObj(e[1]));
}

function readSkillFolder(dir: string, prefix: string, source: string): Obj[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names.flatMap((folder) => {
    let text: string;
    try {
      text = readFileSync(path.join(dir, folder, "SKILL.md"), "utf8");
    } catch {
      return [];
    }
    const head = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const field = (k: string): string | undefined => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(head)?.[1]?.trim();
    const name = `${prefix}${folder}`;
    return [{ name, display_name: field("name") ?? name, description: field("description") ?? "", source, tokens: Math.ceil(head.length / 4) }];
  });
}

/**
 * The folders whose `.claude/skills` a session in `cwd` loads, nearest first. Measured on claude 2.1.352 (R2-S11): up to the
 * checkout's top level in a repository; outside one up to the disk's root, but not the home folder or above it.
 */
function skillFolders(cwd: string): string[] {
  const repo = repoOf(cwd);
  if (repo.git) return chain(cwd).filter((d) => d === repo.top || d.startsWith(`${repo.top}${path.sep}`));
  const home = process.env.HOME ? realpath(process.env.HOME) : null;
  const out: string[] = [];
  for (const d of chain(cwd)) {
    if (d === home) break;
    out.push(d);
  }
  return out;
}

/** The skills of a session in `cwd`, with the state `skillOverrides` gives each (F17, F19). Sources as claude 2.1.352 names them. */
export function skillRows(cwd: string, sources: readonly Scope[], argv: readonly string[]): Obj[] {
  const overrides = Object.assign({}, ...settingsFiles(cwd, sources).map((f) => obj(f.json.skillOverrides))) as Obj;
  const found = [
    ...(sources.includes("user") ? readSkillFolder(path.join(configDir(), "skills"), "", "user") : []),
    ...(sources.includes("project") ? skillFolders(cwd).flatMap((d) => readSkillFolder(path.join(d, ".claude", "skills"), "", "project")) : []),
    ...activePlugins(cwd, sources, argv).flatMap((p) => readSkillFolder(path.join(p.installPath, "skills"), `${p.name}:`, "plugin")),
    ...(readSeed().skills ?? []).map((s) => ({ display_name: s.name, description: "", source: "bundled", tokens: 10, ...s })),
  ];
  return found.map((s: Obj) => {
    const state = String(overrides[String(s.name)] ?? s.state ?? "on");
    return { ...s, state, advertised: state === "on" || state === "name-only", handles: {} };
  });
}

// ---------------------------------------------------------------------------
// MCP server definitions
// ---------------------------------------------------------------------------

export type ServerScope = Scope | "dynamic" | "claudeai";

export interface ServerEntry {
  name: string;
  scope: ServerScope;
  /** The scope, or `plugin` (a plugin's server has scope `dynamic`). */
  source: string;
  /** As written in the file, or as `setMcpServers` gave it. */
  raw: Obj;
  /** What is started: `${VAR}` expanded for a file's entry, the text itself for a `setMcpServers` one (F29). */
  definition: Obj;
}

/** `${VAR}` and `${VAR:-default}`; a variable that is not set and has no default keeps its text. */
export function expandVars<T>(value: T, vars: Record<string, string | undefined>): T {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (whole, name: string, fallback?: string) => vars[name] ?? fallback ?? whole) as T;
  }
  if (Array.isArray(value)) return value.map((v) => expandVars(v as unknown, vars)) as T;
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandVars(v, vars)])) as T;
  return value;
}

/** Why a definition cannot be used; null when it can. An address needs its `type`, as in the real schema. */
export function definitionProblem(def: unknown): string | null {
  if (!isObj(def)) return "expected an object";
  const type = def.type ?? "stdio";
  if (type === "stdio") return typeof def.command === "string" && def.command !== "" ? null : "command: expected a string";
  if (type === "http" || type === "sse" || type === "ws") return typeof def.url === "string" && URL.canParse(def.url) ? null : "url: expected an address";
  return `type: unknown value ${JSON.stringify(type)}`;
}

/** One address in the form two copies of it are compared in: no query, no user name, no trailing slash. */
export function comparableUrl(url: unknown): string | null {
  if (typeof url !== "string" || !URL.canParse(url)) return null;
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

function entriesOf(servers: unknown, scope: ServerScope, source: string, vars: Record<string, string | undefined> | null): ServerEntry[] {
  return Object.entries(obj(servers)).flatMap(([name, raw]) => {
    if (definitionProblem(raw) !== null) return [];
    return [{ name, scope, source, raw: raw as Obj, definition: vars ? expandVars(raw as Obj, vars) : (raw as Obj) }];
  });
}

/** Every `.mcp.json` entry on the path, the nearest folder's definition for a name that appears twice (F7). */
function projectEntries(cwd: string): ServerEntry[] {
  const out = new Map<string, ServerEntry>();
  for (const dir of chain(cwd)) {
    for (const e of entriesOf(readJson(path.join(dir, ".mcp.json"))?.mcpServers, "project", "project", process.env)) if (!out.has(e.name)) out.set(e.name, e);
  }
  return [...out.values()];
}

export interface LoadOptions {
  cwd: string;
  sources: readonly Scope[];
  /** `.mcp.json` names that must not start. */
  held: ReadonlySet<string>;
  /** `deniedMcpServers` entries in force. */
  denied: readonly Obj[];
  connectors: boolean;
  /** The session's command line, for its `--plugin-dir` folders. */
  argv: readonly string[];
}

function isDenied(e: ServerEntry, denied: readonly Obj[]): boolean {
  return denied.some((d) => {
    if (typeof d.serverName === "string") return d.serverName === e.name;
    if (Array.isArray(d.serverCommand)) return same(d.serverCommand, [e.definition.command, ...strings(e.definition.args)]);
    if (typeof d.serverUrl !== "string" || typeof e.definition.url !== "string") return false;
    const re = d.serverUrl.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${re}$`).test(e.definition.url);
  });
}

/** Every server the files ask for, by name. */
export function configuredServers(o: LoadOptions): Map<string, ServerEntry> {
  const vars = process.env;
  const keep = (list: ServerEntry[]): ServerEntry[] => list.filter((e) => !isDenied(e, o.denied));
  const connectors = keep(
    !o.connectors
      ? []
      : (readSeed().connectors ?? []).map((c) => {
          const config = { type: "claudeai-proxy", url: c.url, id: c.id ?? c.name };
          return { name: c.name, scope: "claudeai" as const, source: "claudeai", raw: config, definition: config };
        }),
  );
  const taken = new Set(connectors.map((c) => comparableUrl(c.definition.url)));
  const plugins = keep(
    activePlugins(o.cwd, o.sources, o.argv).flatMap((p) => {
      const options = obj(obj(obj(readJson(settingsPath("user", o.cwd))?.pluginConfigs)[p.id]).options);
      const own = { ...vars, CLAUDE_PLUGIN_ROOT: p.installPath, ...Object.fromEntries(Object.entries(options).map(([k, v]) => [`user_config.${k}`, String(v)])) };
      return entriesOf(Object.fromEntries(pluginServers(p).map(([n, d]) => [`plugin:${p.name}:${n}`, d])), "dynamic", "plugin", own);
    }),
    // F1: under the SDK the connector wins and the plugin's server is not listed at all, the connector's own state aside.
  ).filter((e) => !taken.has(comparableUrl(e.definition.url)));
  const claudeJson = readJson(claudeJsonPath());
  const out = new Map<string, ServerEntry>();
  const add = (list: ServerEntry[]): void => {
    for (const e of keep(list)) out.set(e.name, e);
  };
  add(connectors);
  add(plugins);
  if (o.sources.includes("user")) add(entriesOf(claudeJson?.mcpServers, "user", "user", vars));
  if (o.sources.includes("project")) add(projectEntries(o.cwd).filter((e) => !o.held.has(e.name)));
  if (o.sources.includes("local")) add(entriesOf(projectEntry(o.cwd).mcpServers, "local", "local", vars));
  return out;
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

/** How long a real `claude` waits for a server to answer (F29). */
const CONNECT_TIMEOUT_MS = 30_000;
const connectTimeoutMs = (): number => knobs().connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
/** The real one hides the name here too. */
const connectTimeoutText = (): string => `MCP server "[redacted]" connection timed out after ${connectTimeoutMs()}ms`;
const DEFAULT_RULES_LAG_MS = 50;
const DEFAULT_CONNECT_MS = 20;

interface Tool {
  name: string;
  description?: string;
}

interface Reached {
  status: SeedStatus;
  error?: string;
  version?: string;
  tools?: Tool[];
}

const DEFAULT_TOOLS: Tool[] = [{ name: "echo", description: "Echo" }];

function seedOf(entry: ServerEntry): SeedServer {
  const seed = readSeed();
  return { ...seed.connectors?.find((c) => c.name === entry.name), ...seed.servers?.[entry.name] };
}

const isLoopback = (url: string): boolean => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);

/** The status an address or a seed asks for; undefined when the server has to be tried. */
function plannedStatus(entry: ServerEntry, seed: SeedServer): SeedStatus | undefined {
  if (seed.status) return seed.status;
  const { url, command } = entry.definition;
  if (typeof url === "string" && URL.canParse(url)) {
    const hint = /^(needs-auth|failed|pending)\./.exec(new URL(url).hostname)?.[1] as SeedStatus | undefined;
    if (hint) return hint;
    return entry.scope !== "claudeai" && isLoopback(url) ? undefined : "connected";
  }
  return typeof command === "string" && path.isAbsolute(command) ? undefined : "connected";
}

/** A stdio server this process started. Closing its stdin asks it to end, as Claude does; one that stays is ended. */
interface Child {
  pid: number;
  close: () => Promise<unknown>;
}

const CHILD_EXIT_MS = 1_000;

interface RpcAnswer {
  id?: number;
  result?: { serverInfo?: { version?: string }; tools?: Tool[] };
  error?: { message?: string };
}

const rpc = (id: number, method: string, params: Obj = {}): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const INITIALIZE = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-stub", version: "1" } };

async function startStdio(def: Obj, cwd: string, started: (child: Child) => void): Promise<Reached> {
  // Loaded only here: the stub must start fast, and almost no session starts a real server.
  const { childEnv, coreSpawn } = await import("../../core-spawn.ts");
  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    proc = coreSpawn([String(def.command), ...strings(def.args)], { cwd, env: childEnv(obj(def.env) as Record<string, string>), stdin: "pipe", stdout: "pipe", stderr: "ignore" }) as typeof proc;
  } catch (e) {
    started({ pid: 0, close: () => Promise.resolve() });
    return { status: "failed", error: e instanceof Error ? e.message : String(e) };
  }
  started({
    pid: proc.pid,
    close: async () => {
      void proc.stdin.end();
      const timer = setTimeout(() => proc.kill(), CHILD_EXIT_MS);
      await proc.exited;
      clearTimeout(timer);
    },
  });
  const write = (line: string): void => {
    void proc.stdin.write(`${line}\n`);
    void proc.stdin.flush();
  };
  write(rpc(1, "initialize", INITIALIZE));
  let version: string | undefined;
  let buf = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let m: RpcAnswer;
      try {
        m = JSON.parse(line) as RpcAnswer;
      } catch {
        continue;
      }
      if (m.id === 1) {
        if (m.error) return { status: "failed", error: m.error.message ?? "initialize failed" };
        version = m.result?.serverInfo?.version;
        write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
        write(rpc(2, "tools/list"));
      } else if (m.id === 2) return { status: "connected", version, tools: m.result?.tools ?? [] };
    }
  }
  return { status: "failed", error: "MCP error -32000: Connection closed" };
}

async function contactUrl(def: Obj): Promise<Reached> {
  const url = String(def.url);
  const headers = { accept: "application/json, text/event-stream", "content-type": "application/json", ...(obj(def.headers) as Record<string, string>) };
  try {
    const post = (id: number, method: string, params?: Obj): Promise<Response> => fetch(url, { method: "POST", headers, body: rpc(id, method, params) });
    const res = def.type === "sse" ? await fetch(url, { headers: { ...headers, accept: "text/event-stream" } }) : await post(1, "initialize", INITIALIZE);
    if (res.status === 401) {
      // X4: a 401 alone is a failure; the server must also say where to sign in.
      const where = await fetch(new URL("/.well-known/oauth-authorization-server", url));
      return where.ok ? { status: "needs-auth" } : { status: "failed", error: `Dynamic Client Registration rejected (HTTP ${where.status}): ` };
    }
    if (!res.ok) return { status: "failed", error: `HTTP ${res.status}` };
    if (def.type === "sse") {
      await res.body?.cancel();
      return { status: "connected" };
    }
    const hello = await readRpc(res);
    const tools = await readRpc(await post(2, "tools/list"));
    return { status: "connected", version: hello.result?.serverInfo?.version, tools: tools.result?.tools };
  } catch (e) {
    return { status: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/** A JSON answer, or the first `data:` line of a streamed one. */
async function readRpc(res: Response): Promise<RpcAnswer> {
  const text = await res.text();
  try {
    return JSON.parse(text.startsWith("{") ? text : (/^data: ?(.+)$/m.exec(text)?.[1] ?? "{}")) as RpcAnswer;
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// A session
// ---------------------------------------------------------------------------

/** A refused control request. `code` becomes the answer's `error_code`. */
export class ExtRefusal extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** What a status row tells of a definition (X4): a stdio server's variables are left out, a remote one's headers are not. */
function shownConfig(definition: Obj): Obj {
  const { type = "stdio", env: _env, ...rest } = definition;
  return { type, ...rest };
}

interface Live {
  entry: ServerEntry;
  status: SeedStatus | "disabled";
  error?: string;
  version?: string;
  tools?: Tool[];
  child?: Child;
  /** Raised by every connect, switch-off and removal: an answer that arrives late for an older one is dropped. */
  turn: number;
}

interface Deferred {
  promise: Promise<Obj>;
  resolve: (v: Obj) => void;
  reject: (e: Error) => void;
}

function deferred(): Deferred {
  let resolve!: Deferred["resolve"];
  let reject!: Deferred["reject"];
  const promise = new Promise<Obj>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {}); // nobody has to be waiting when a sign-in ends
  return { promise, resolve, reject };
}

export interface ExtSessionOptions {
  cwd: string;
  argv: readonly string[];
  version: string;
  model: () => string;
  sessionId: () => string;
  /** A turn runs or is queued. */
  busy: () => boolean;
  /** The conversation has been sent to the model, so its prompt cache depends on the tool list. */
  cached: () => boolean;
  send: (msg: Obj) => void;
}

/** The request subtypes this module answers; `CLAUDE_STUB_EXT_UNSUPPORTED=all` refuses exactly these. */
const REQUESTS = {
  mcp_status: "status",
  mcp_set_servers: "setServers",
  mcp_toggle: "toggle",
  mcp_reconnect: "reconnect",
  mcp_authenticate: "authenticate",
  mcp_oauth_callback_url: "callbackUrl",
  mcp_clear_auth: "clearAuth",
  apply_flag_settings: "applyFlagSettings",
  update_settings: "updateSettings",
  reload_plugins: "reloadPlugins",
  reload_skills: "reloadSkills",
  list_permission_rules: "permissionRules",
  get_hooks_listing: "hooksListing",
  get_skills_dialog: "skillsDialog",
  get_status: "statusScreen",
  claude_authenticate: "signIn",
  claude_oauth_callback: "signInCode",
  claude_oauth_wait_for_completion: "signInWait",
} as const;

export const EXT_REQUEST_SUBTYPES: readonly string[] = Object.keys(REQUESTS);

const argValues = (argv: readonly string[], flag: string): string[] =>
  argv.flatMap((a, i) => (a === flag ? [argv[i + 1] ?? ""] : a.startsWith(`${flag}=`) ? [a.slice(flag.length + 1)] : []));

/** A flag's JSON, given as text or as the path of a file. */
function jsonArg(value: string): Obj {
  if (!value.trim().startsWith("{")) return readJson(value) ?? {};
  try {
    return obj(JSON.parse(value));
  } catch {
    return {};
  }
}

/** The parts Claude's own panel prints a rule in. The parts are measured, their words are NOT MEASURED. */
function describeRule(rule: string): Obj {
  const inner = /^\w+\((.+)\)$/.exec(rule)?.[1];
  return inner ? { prefix: "Any use that matches ", emphasis: inner } : { prefix: "Any use of the ", emphasis: rule, suffix: " tool" };
}

export class ExtSession {
  private readonly rows = new Map<string, Live>();
  private readonly sources: readonly Scope[];
  private readonly strict: boolean;
  /** The `--settings` layer; `apply_flag_settings` merges its top-level keys into it. */
  private flag: Obj;
  /** F5: a `.mcp.json` server held at launch never joins this session, whatever the flag layer says later. */
  private readonly heldAtLaunch: ReadonlySet<string>;
  /** F1: read once. A list applied to a running session changes nothing. */
  private readonly denied: readonly Obj[];
  private readonly fromMcpConfig = new Set<string>();
  private readonly fromSetServers = new Set<string>();
  private readonly signIns = new Map<string, { state: string; timer?: ReturnType<typeof setTimeout> }>();
  private accountSignIn: (Deferred & { state: string }) | null = null;

  constructor(private readonly o: ExtSessionOptions) {
    const named = argValues(o.argv, "--setting-sources")[0];
    this.sources = named === undefined ? SCOPES : SCOPES.filter((s) => named.split(",").includes(s));
    this.strict = o.argv.includes("--strict-mcp-config");
    this.flag = Object.assign({}, ...argValues(o.argv, "--settings").map(jsonArg)) as Obj;
    this.heldAtLaunch = new Set(strings(this.flag.disabledMcpjsonServers));
    // F2: the launch list adds to the user's own.
    this.denied = [...settingsFiles(o.cwd, this.sources).map((f) => f.json), this.flag].flatMap((s) => (Array.isArray(s.deniedMcpServers) ? s.deniedMcpServers.filter(isObj) : []));
  }

  // -- launch ---------------------------------------------------------------

  start(persist: boolean): void {
    this.ruleFiles(); // what a session starts with is known at once; only later edits lag
    record(EXT_EVENTS_FILE, { ...this.where(), event: "session", argv: [...this.o.argv], persist, hooksDisabled: this.hooksDisabled() });
    this.noteHooks("SessionStart");
    for (const value of argValues(this.o.argv, "--mcp-config")) {
      for (const e of entriesOf(jsonArg(value).mcpServers, "dynamic", "dynamic", process.env)) {
        this.fromMcpConfig.add(e.name);
        void this.add(e);
      }
    }
    // F27: strict starts the --mcp-config servers and nothing else.
    if (!this.strict) for (const e of this.wanted().values()) if (!this.rows.has(e.name)) void this.add(e);
    this.watchElicitFile();
  }

  private where(): Obj {
    return { sessionId: this.o.sessionId(), cwd: this.o.cwd };
  }

  private hooksDisabled(): boolean {
    return [...settingsFiles(this.o.cwd, this.sources).map((f) => f.json), this.flag].reduce((off, s) => (typeof s.disableAllHooks === "boolean" ? s.disableAllHooks : off), false);
  }

  /** Records the hooks the real one would run for an event; nothing is run. */
  noteHooks(hookEvent: string): void {
    if (this.hooksDisabled()) return;
    for (const h of this.hookRows()) if (h.event === hookEvent) record(EXT_EVENTS_FILE, { ...this.where(), event: "hook", hookEvent, command: h.commandText });
  }

  private wanted(extraHeld: readonly string[] = []): Map<string, ServerEntry> {
    const files = settingsFiles(this.o.cwd, this.sources).map((f) => f.json);
    const layers = [...files, this.flag];
    // F3, F28: `enabledMcpjsonServers` and `enableAllProjectMcpServers` are never looked at; only a deny list holds.
    const held = new Set([...this.heldAtLaunch, ...layers.flatMap((s) => strings(s.disabledMcpjsonServers)), ...extraHeld]);
    const connectors = process.env.ENABLE_CLAUDEAI_MCP_SERVERS !== "false" && !layers.some((s) => s.disableClaudeAiConnectors === true);
    return configuredServers({ cwd: this.o.cwd, sources: this.sources, held, denied: this.denied, connectors, argv: this.o.argv });
  }

  // -- connections ----------------------------------------------------------

  private isOff(name: string): boolean {
    return strings(projectEntry(this.o.cwd).disabledMcpServers).includes(name);
  }

  /** Lists a server and starts it, unless it is switched off for this repository (F13). */
  private add(entry: ServerEntry): Promise<void> {
    const live: Live = { entry, status: this.isOff(entry.name) ? "disabled" : "pending", turn: 0 };
    this.rows.set(entry.name, live);
    return live.status === "disabled" ? Promise.resolve() : this.connect(live);
  }

  /** The promise ends with the server's process, for a caller that waits for it. */
  private disconnect(live: Live): Promise<unknown> {
    live.turn += 1;
    const ended = live.child?.close();
    live.child = undefined;
    return ended ?? Promise.resolve();
  }

  private drop(name: string): void {
    const live = this.rows.get(name);
    if (live) void this.disconnect(live);
    this.rows.delete(name);
  }

  private async connect(live: Live): Promise<void> {
    void this.disconnect(live);
    const turn = live.turn;
    const { entry } = live;
    Object.assign(live, { status: "pending", error: undefined, version: undefined, tools: undefined });
    const seed = seedOf(entry);
    const planned = plannedStatus(entry, seed);
    const note = (extra: Obj = {}): void =>
      record(EXT_STARTS_FILE, { ...this.where(), name: entry.name, scope: entry.scope, source: entry.source, definition: entry.definition, ...extra });
    let reached: Promise<Reached>;
    if (planned !== undefined) {
      note();
      reached = planned === "pending" ? new Promise(() => {}) : Promise.resolve({ status: planned, error: planned === "failed" ? (seed.error ?? "Connection failed") : undefined });
    } else if (typeof entry.definition.url === "string") {
      note();
      reached = contactUrl(entry.definition);
    } else {
      reached = startStdio(entry.definition, this.o.cwd, (child) => {
        note({ serverPid: child.pid });
        if (live.turn === turn) live.child = child;
        else void child.close();
      });
    }
    const delayed = Promise.all([reached, Bun.sleep(seed.connectMs ?? knobs().connectMs ?? DEFAULT_CONNECT_MS)]).then(([r]) => r);
    const timeout = new Promise<Reached>((r) => setTimeout(() => r({ status: "failed", error: connectTimeoutText() }), connectTimeoutMs()).unref());
    const result = await Promise.race([delayed, timeout]);
    if (live.turn !== turn) return;
    let { status } = result;
    // The sign-in is the account's: any session that connects after it finds it (F12).
    if (status === "needs-auth" && readSeed().auth?.[entry.name] === "in") status = "connected";
    if (planned === "pending") return; // still connecting, as far as the row tells
    live.status = status;
    live.error = result.error;
    if (status === "connected") {
      live.version = result.version ?? seed.version ?? "1.0.0";
      live.tools = seed.tools?.map((t) => (typeof t === "string" ? { name: t } : t)) ?? result.tools ?? DEFAULT_TOOLS;
    }
  }

  private row(name: unknown): Live {
    const live = this.rows.get(String(name));
    if (!live) throw new ExtRefusal(`Server not found: ${String(name)}`);
    return live;
  }

  /**
   * What a reconnect or a switch-on starts: the files' definition as it is now (F9), a live server's own otherwise. A
   * name the files no longer give, or that is held now, is "not found" and its server is left as it is (LF10, LF14).
   */
  private current(live: Live): ServerEntry {
    const { name } = live.entry;
    if (this.fromMcpConfig.has(name) || this.fromSetServers.has(name)) return live.entry;
    const now = this.wanted().get(name);
    if (!now) throw new ExtRefusal(`Server not found: ${name}`);
    return now;
  }

  /** `current`, or null for a name the files no longer give. */
  private currentOrNull(live: Live): ServerEntry | null {
    try {
      return this.current(live);
    } catch {
      return null;
    }
  }

  private async bringUp(live: Live, entry: ServerEntry): Promise<Obj> {
    live.entry = entry;
    await this.connect(live);
    if (live.status !== "connected") throw new ExtRefusal(live.status === "failed" ? (live.error ?? "Connection failed") : `Server status: ${live.status}`);
    return {};
  }

  statusRows(): Obj[] {
    return [...this.rows.values()].map((l) => ({
      name: l.entry.name,
      status: l.status,
      ...(l.status === "connected" ? { serverInfo: { name: l.entry.name, version: l.version } } : {}),
      ...(l.status === "failed" ? { error: l.error } : {}),
      config: shownConfig(l.entry.definition),
      transport: String(l.entry.definition.type ?? "stdio"),
      ...(typeof l.entry.definition.url === "string" ? { urlHost: new URL(l.entry.definition.url).host } : {}),
      scope: l.entry.scope,
      source: l.entry.source,
      ...(l.status === "connected" ? { tools: l.tools?.map((t) => ({ name: t.name, annotations: {} })) } : {}),
    }));
  }

  // -- requests -------------------------------------------------------------

  /** The answer to a control request, or null when the subtype is not this module's. */
  handle(req: { subtype: string; [k: string]: unknown }): Promise<Obj> | null {
    const method = Object.hasOwn(REQUESTS, req.subtype) ? REQUESTS[req.subtype as keyof typeof REQUESTS] : undefined;
    const unsupported = knobs().unsupported?.split(",").map((s) => s.trim()) ?? [];
    if (unsupported.includes(req.subtype) || (method && unsupported.includes("all"))) {
      return Promise.reject(new ExtRefusal(`Unsupported control request subtype: ${req.subtype}`, "unsupported_request"));
    }
    if (!method) return null;
    return (async () => this[method](req))();
  }

  private status(): Obj {
    return { mcpServers: this.statusRows() };
  }

  /** F6: the call's set replaces the set of earlier calls, and nothing else. F29: it answers when the servers did. */
  private async setServers(req: Obj): Promise<Obj> {
    const next = new Map(entriesOf(req.servers, "dynamic", "dynamic", null).map((e) => [e.name, e]));
    const errors: Record<string, string> = {};
    for (const [name, def] of Object.entries(obj(req.servers))) {
      const problem = definitionProblem(def);
      if (problem !== null && obj(def).type !== "sdk") errors[name] = `Invalid configuration: ${problem}`;
    }
    const removed = [...this.fromSetServers].filter((n) => !next.has(n));
    for (const name of removed) {
      this.fromSetServers.delete(name);
      this.drop(name);
    }
    const added: string[] = [];
    const connecting: Promise<void>[] = [];
    for (const [name, entry] of next) {
      const now = this.rows.get(name);
      if (now && this.fromSetServers.has(name) && same(now.entry.raw, entry.raw)) continue;
      this.drop(name);
      this.fromSetServers.add(name);
      added.push(name);
      connecting.push(this.add(entry));
    }
    await Promise.all(connecting);
    for (const name of added) {
      const live = this.rows.get(name);
      if (live?.status === "failed") errors[name] = live.error ?? "Connection failed";
      else if (live?.status === "pending") errors[name] = connectTimeoutText();
    }
    const codes = Object.fromEntries(Object.entries(errors).flatMap(([name, text]) => (text === connectTimeoutText() ? [[name, "CONNECT_TIMEOUT"]] : [])));
    return { added, removed, errors, ...(Object.keys(codes).length > 0 ? { error_codes: codes } : {}) };
  }

  /** F13: stored under the main checkout, for a `dynamic` server too. F12: other sessions are not told. */
  private async toggle(req: Obj): Promise<Obj> {
    const live = this.row(req.serverName);
    const { name } = live.entry;
    const on = req.enabled === true;
    const entryNow = on ? this.current(live) : live.entry;
    editProjectEntry(this.o.cwd, (entry) => {
      const rest = strings(entry.disabledMcpServers).filter((n) => n !== name);
      entry.disabledMcpServers = on ? rest : [...rest, name];
    });
    if (on) return this.bringUp(live, entryNow);
    live.status = "disabled";
    await this.disconnect(live);
    return {};
  }

  private async reconnect(req: Obj): Promise<Obj> {
    const live = this.row(req.serverName);
    const entry = this.current(live);
    if (this.isOff(live.entry.name)) {
      void this.disconnect(live);
      live.status = "disabled";
      throw new ExtRefusal("Server status: disabled");
    }
    return this.bringUp(live, entry);
  }

  // -- MCP sign-in (F14) ----------------------------------------------------

  private authenticate(req: Obj): Obj {
    const live = this.row(req.serverName);
    const { name, definition, scope } = live.entry;
    if (live.status === "disabled") throw new ExtRefusal(`MCP server "${name}" is disabled. Ask the user to enable it in /mcp before authenticating.`);
    if (scope !== "claudeai" && definition.type !== "http" && definition.type !== "sse") {
      throw new ExtRefusal(`Server type "${String(definition.type ?? "stdio")}" does not support OAuth authentication`);
    }
    if (live.status === "connected") return { requiresUserAction: false, callbackExpected: false };
    clearTimeout(this.signIns.get(name)?.timer);
    const state = randomUUID();
    const done = knobs().authDoneMs;
    const finish = (): void => {
      this.signIns.delete(name);
      editSeed((s) => (s.auth = { ...s.auth, [name]: "in" }));
      // Claude's own callback connects an ordinary server. A connector is signed in on claude.ai, which tells nobody
      // here (the step after it is NOT MEASURED): its row changes when the session reconnects it.
      if (scope !== "claudeai" && this.rows.get(name) === live && live.status !== "disabled") {
        // Which definition it connects is NOT MEASURED either: `authConnects` picks one.
        const entry = knobs().authConnects === "current" ? this.currentOrNull(live) : live.entry;
        if (entry) {
          live.entry = entry;
          void this.connect(live);
        }
      }
    };
    this.signIns.set(name, { state, timer: done === undefined ? undefined : setTimeout(finish, done) });
    if (scope === "claudeai") return { authUrl: `https://connectors.stub.invalid/start-auth/${encodeURIComponent(String(definition.id))}?state=${state}`, callbackExpected: false, requiresUserAction: true };
    const redirect = typeof req.redirectUri === "string" ? req.redirectUri : "http://localhost:41999/callback";
    const authUrl = `https://auth.stub.invalid/authorize?response_type=code&client_id=claude-stub&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`;
    return { authUrl, callbackExpected: true, requiresUserAction: true };
  }

  /** Stores the sign-in; the row stays as it is until `mcp_reconnect`. */
  private callbackUrl(req: Obj): Obj {
    const { name } = this.row(req.serverName).entry;
    const open = this.signIns.get(name);
    if (!open) throw new ExtRefusal(`No active OAuth flow for server: ${name}`);
    const text = String(req.callbackUrl ?? "");
    const query = URL.canParse(text) ? new URL(text).searchParams : new URLSearchParams();
    if (!query.get("code")) throw new ExtRefusal("Invalid callback URL: missing authorization code. Please paste the full redirect URL including the code parameter.");
    if (query.get("state") !== open.state) {
      throw new ExtRefusal(
        "Callback URL not accepted: it belongs to a different sign-in attempt (OAuth state mismatch) or carries no authorization code. The sign-in in progress is still waiting; submit the redirect URL from its own browser page.",
      );
    }
    clearTimeout(open.timer);
    this.signIns.delete(name);
    editSeed((s) => (s.auth = { ...s.auth, [name]: "in" }));
    return {};
  }

  private async clearAuth(req: Obj): Promise<Obj> {
    const live = this.row(req.serverName);
    const { name, definition, scope } = live.entry;
    if (scope !== "claudeai" && definition.type !== "http" && definition.type !== "sse") {
      throw new ExtRefusal(`Cannot clear auth for server type "${String(definition.type ?? "stdio")}"`);
    }
    editSeed((s) => delete s.auth?.[name]);
    if (live.status === "connected") await this.connect(live);
    return {};
  }

  // -- settings and reloads -------------------------------------------------

  private applyFlagSettings(req: Obj): Obj {
    if (!isObj(req.settings)) throw new ExtRefusal(`apply_flag_settings requires \`settings\` to be an object, got ${req.settings === null ? "null" : typeof req.settings}`);
    for (const [key, value] of Object.entries(req.settings)) {
      if (value === null) delete this.flag[key];
      else this.flag[key] = value;
    }
    return {};
  }

  /** F18: the three keys no call writes. Every other one is accepted and, as before, not stored. */
  private updateSettings(req: Obj): Obj {
    const refused = Object.keys(obj(req.settings)).filter((k) => ["permissions", "hooks", "skillOverrides"].includes(k));
    if (refused.length > 0) throw new ExtRefusal(`update_settings: ${refused.join(", ")} cannot be changed with this request`);
    return {};
  }

  private reloadPlugins(req: Obj): Obj {
    if (req.refuse_if_busy === true && this.o.busy()) {
      throw new ExtRefusal("The session is busy, so plugins were not reloaded. Ask again once it is idle.", "reload_plugins_busy");
    }
    const answer = (extra: Obj = {}): Obj => ({
      commands: this.commandRows(),
      agents: [],
      plugins: activePlugins(this.o.cwd, this.sources, this.o.argv).map((p) => ({ name: p.name, path: p.installPath, source: p.id, version: p.version })),
      mcpServers: this.statusRows(),
      error_count: 0,
      ...extra,
    });
    const hold = req.hold_on_cache_impact === true;
    if (this.strict) return answer(hold ? { held: false } : {});
    const wanted = this.wanted();
    const own = (name: string): boolean => !this.fromMcpConfig.has(name) && !this.fromSetServers.has(name);
    // F11: an entry `claude mcp remove` or an uninstall took away goes. LF14, F8: one that left `.mcp.json`, or that is
    // held now, keeps running.
    const gone = [...this.rows.values()].filter((l) => own(l.entry.name) && l.entry.scope !== "project" && !wanted.has(l.entry.name));
    const fresh = [...wanted.values()].filter((e) => !this.rows.has(e.name));
    const pluginNames = (list: ServerEntry[]): string[] => list.filter((e) => e.source === "plugin").map((e) => e.name);
    const impact = { mcp_servers_added: pluginNames(fresh), mcp_servers_removed: pluginNames(gone.map((l) => l.entry)), lsp_tool_change: null };
    // F10. Only a plugin's servers count, by the answer's description in sdk.d.ts ("plugin MCP servers it would register or drop").
    if (hold && this.o.cached() && impact.mcp_servers_added.length + impact.mcp_servers_removed.length > 0) return answer({ held: true, cache_impact: impact });
    for (const l of gone) this.drop(l.entry.name);
    // F9: a server that runs keeps its old definition; `current` gives the new one at the next reconnect.
    for (const e of fresh) void this.add(e);
    return answer(hold ? { held: false } : {});
  }

  private commandRows(): Obj[] {
    return skillRows(this.o.cwd, this.sources, this.o.argv)
      .filter((s) => s.state !== "off")
      .map((s) => ({ name: s.name, description: s.description, argumentHint: "" }));
  }

  private reloadSkills(): Obj {
    return { skills: this.commandRows() };
  }

  private skillsDialog(): Obj {
    return { skills: skillRows(this.o.cwd, this.sources, this.o.argv) };
  }

  // -- listings, read from the files on every call (F19) ----------------------

  /** The settings as the rules listing knows them, by path. */
  private readonly rulesKnown = new Map<string, Obj | null>();

  /** F19: an edit counts once it is `rulesLagMs` old; until then the file reads as it was. */
  private lagging(file: string): Obj | null {
    const now = readJson(file);
    const known = this.rulesKnown.get(file);
    if (known !== undefined && !same(known, now) && Date.now() - changedAt(file) < (knobs().rulesLagMs ?? DEFAULT_RULES_LAG_MS)) return known;
    this.rulesKnown.set(file, now);
    return now;
  }

  private ruleFiles(): SettingsFile[] {
    return settingsFiles(this.o.cwd, this.sources, (file) => this.lagging(file));
  }

  private permissionRules(): Obj {
    const files = this.ruleFiles();
    const layers: Array<{ source: string; json: Obj }> = [...files, { source: "flagSettings", json: this.flag }];
    // The two local files are one source: their rules are listed per behavior, the folder's own first. Measured on claude 2.1.352
    // (R2-S12): `ask` of both, then `deny` of both, the worktree's before the main checkout's.
    const sources = [...new Set(layers.map((l) => l.source))];
    const rules = sources.flatMap((source) =>
      (["allow", "ask", "deny"] as const).flatMap((behavior) =>
        layers.filter((l) => l.source === source).flatMap(({ json }) =>
          strings(obj(json.permissions)[behavior]).map((rule) => ({ behavior, source, rule, description: describeRule(rule), editability: source === "flagSettings" ? "readonly" : "persistent" })),
        ),
      ),
    );
    // F16: a folder from the user's settings is reported as `localSettings` too, so its real file cannot be told here.
    const folders = layers.flatMap(({ json }) => strings(obj(json.permissions).additionalDirectories).map((p) => ({ path: p, source: "localSettings" })));
    const added = argValues(this.o.argv, "--add-dir").map((p) => ({ path: p, source: "cliArg" }));
    return {
      state: { rules: [...rules, ...(readSeed().rules ?? [])], workspaceDirectories: [...folders, ...added], originalCwd: this.o.cwd, managedOnly: false, fileReach: { userSettings: [], projectSettings: [] } },
    };
  }

  private hookRows(): Obj[] {
    const disabled = this.hooksDisabled();
    const labels: Record<string, string> = {
      userSettings: "User settings (~/.claude/settings.json)",
      projectSettings: "Project settings (.claude/settings.json)",
      localSettings: "Local settings (.claude/settings.local.json)",
      pluginHook: "Plugin hooks",
    };
    const files: Array<{ source: string; json: Obj; plugin?: string }> = [
      ...settingsFiles(this.o.cwd, this.sources),
      ...activePlugins(this.o.cwd, this.sources, this.o.argv).map((p) => ({ source: "pluginHook", json: readJson(path.join(p.installPath, "hooks", "hooks.json")) ?? {}, plugin: p.name })),
    ];
    const out = files.flatMap(({ source, json, plugin }) =>
      Object.entries(obj(json.hooks)).flatMap(([event, groups]) =>
        (Array.isArray(groups) ? groups.filter(isObj) : []).flatMap((group) => {
          const matcher = typeof group.matcher === "string" ? group.matcher : "";
          return (Array.isArray(group.hooks) ? group.hooks.filter(isObj) : []).map((hook): Obj => {
            const commandText = String(hook.command ?? hook.prompt ?? hook.url ?? "");
            const redacted = isObj(hook.headers);
            const config = redacted ? { ...hook, headers: Object.fromEntries(Object.keys(obj(hook.headers)).map((k) => [k, ""])) } : hook;
            return {
              event,
              matcher,
              source,
              sourceLabel: labels[source],
              ...(plugin ? { pluginName: plugin } : {}),
              type: String(hook.type ?? "command"),
              displayText: typeof hook.statusMessage === "string" ? hook.statusMessage : commandText,
              commandText,
              contentLabel: hook.url ? "URL" : hook.prompt ? "Prompt" : "Command",
              ...(typeof hook.timeout === "number" ? { timeout: hook.timeout } : {}),
              ...(disabled ? { disabled: true } : {}),
              ...(plugin ? {} : { editable: { matcher, config, ...(redacted ? { headersRedacted: true } : {}) } }),
            };
          });
        }),
      ),
    );
    const order = HOOK_CATALOG.map((e) => e.name);
    return out.sort((a, b) => order.indexOf(String(a.event)) - order.indexOf(String(b.event)));
  }

  private hooksListing(): Obj {
    const hooks = this.hookRows();
    const events = HOOK_CATALOG.flatMap((e) => {
      const hookCount = hooks.filter((h) => h.event === e.name).length;
      return hookCount > 0 ? [{ ...e, hookCount }] : [];
    });
    const policy = { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: this.hooksDisabled(), policyHookCount: 0 };
    return { events, hooks, eventCatalog: HOOK_CATALOG, policy, hasBuiltInGuard: false };
  }

  private statusScreen(): Obj {
    const seed = readSeed();
    const rows = [...this.rows.values()];
    const count = (s: Live["status"]): string[] => {
      const n = rows.filter((l) => l.status === s).length;
      return n > 0 ? [`${n} ${s}`] : [];
    };
    const row = (label: string, value: string | undefined): Array<{ label: string; value: string }> => (value ? [{ label, value }] : []);
    const signedIn = seed.account && seed.account.loggedIn !== false;
    return {
      sections: [
        {
          title: "Session",
          rows: [
            ...row("Version", this.o.version),
            ...row("Session ID", this.o.sessionId()),
            ...row("cwd", this.o.cwd),
            ...row("Login method", signedIn ? `Claude ${seed.account?.subscriptionType ?? "subscription"} account` : "Not signed in"),
            ...row("Organization", signedIn ? seed.account?.organization : undefined),
            ...row("Email", signedIn ? seed.account?.email : undefined),
          ],
        },
        {
          title: "Environment",
          rows: [
            ...row("Model", this.o.model()),
            ...row("MCP servers", (["connected", "needs-auth", "failed", "pending", "disabled"] as const).flatMap(count).join(", ")),
            ...row("Setting sources", this.sources.join(", ")),
          ],
        },
        ...(seed.status ?? []),
      ],
    };
  }

  // -- account sign-in ------------------------------------------------------

  private signIn(): Obj {
    this.accountSignIn?.reject(new ExtRefusal("This sign-in was replaced by a newer one"));
    const flow = { ...deferred(), state: randomUUID() };
    this.accountSignIn = flow;
    const done = knobs().authDoneMs;
    if (done !== undefined) setTimeout(() => this.finishSignIn(flow), done);
    const address = (redirect: string): string => `https://login.stub.invalid/authorize?code=true&client_id=claude-stub&redirect_uri=${encodeURIComponent(redirect)}&state=${flow.state}`;
    return { manualUrl: address("https://login.stub.invalid/code/callback"), automaticUrl: address("http://localhost:41998/callback") };
  }

  private finishSignIn(flow: Deferred & { state: string }): void {
    if (this.accountSignIn !== flow) return;
    editSeed((s) => (s.account = { ...s.account, loggedIn: true }));
    flow.resolve({});
  }

  private openSignIn(): Deferred & { state: string } {
    if (!this.accountSignIn) throw new ExtRefusal("No active claude_authenticate flow");
    return this.accountSignIn;
  }

  /** The code `bad-code` is the one the sign-in server refuses: the wait then fails. */
  private signInCode(req: Obj): Obj {
    const flow = this.openSignIn();
    if (!req.authorizationCode || req.state !== flow.state) throw new ExtRefusal("Invalid authorization code or state");
    if (req.authorizationCode === "bad-code") flow.reject(new ExtRefusal("Token exchange failed (400): Bad Request"));
    else this.finishSignIn(flow);
    return {};
  }

  private signInWait(): Promise<Obj> {
    return this.openSignIn().promise;
  }

  // -- requests from a server -----------------------------------------------

  private readonly elicitations = new Map<string, string>();

  private watchElicitFile(): void {
    const file = process.env.CLAUDE_STUB_EXT_ELICIT_FILE;
    if (!file) return;
    setInterval(() => {
      const ask = existsSync(file) ? readJson(file) : null;
      if (!ask) return;
      rmSync(file, { force: true });
      const id = randomUUID();
      this.elicitations.set(id, String(ask.mcp_server_name ?? ""));
      this.o.send({ type: "control_request", request_id: id, request: { subtype: "elicitation", ...ask } });
    }, 20).unref();
  }

  /** True when the response answered one of our `elicitation` requests. */
  answered(requestId: string, answer: unknown): boolean {
    const server = this.elicitations.get(requestId);
    if (server === undefined) return false;
    this.elicitations.delete(requestId);
    record(EXT_EVENTS_FILE, { ...this.where(), event: "elicitation-answer", server, answer });
    return true;
  }
}

/** Every hook event in the order the real listing gives them; `*` marks the ones whose hooks take a matcher. */
export const HOOK_CATALOG: ReadonlyArray<{ name: string; summary: string; supportsMatcher: boolean }> = (
  [
    ["PreToolUse*", "Before tool execution"],
    ["PostToolUse*", "After tool execution"],
    ["PostToolUseFailure*", "After tool execution fails"],
    ["PostToolBatch", "After a batch of tool calls resolves"],
    ["PermissionDenied*", "After auto mode denies a tool call"],
    ["Notification*", "When notifications are sent"],
    ["UserPromptSubmit", "When the user submits a prompt"],
    ["UserPromptExpansion*", "When a user-typed slash command expands into a prompt"],
    ["SessionStart*", "When a new session is started"],
    ["Stop", "Right before Claude concludes its response"],
    ["StopFailure*", "When the turn ends due to an API error"],
    ["Interrupt*", "When the main conversation's turn is interrupted"],
    ["SubagentStart*", "When a subagent (Agent tool call) is started"],
    ["SubagentStop*", "Right before a subagent (Agent tool call) concludes its response"],
    ["PreCompact*", "Before conversation compaction"],
    ["PostCompact*", "After conversation compaction"],
    ["PreModelSwitch*", "Before a requested model switch (/model, model picker, set_model)"],
    ["PostModelSwitch*", "After the session model changes (any cause)"],
    ["SessionEnd*", "When a session is ending"],
    ["PermissionRequest*", "When a permission dialog is displayed"],
    ["Setup*", "Repo setup hooks for init and maintenance"],
    ["TeammateIdle", "When a teammate is about to go idle"],
    ["TaskCreated", "When a task is being created"],
    ["TaskCompleted", "When a task is being marked as completed"],
    ["Elicitation*", "When an MCP server requests user input (elicitation)"],
    ["ElicitationResult*", "After a user responds to an MCP elicitation"],
    ["ConfigChange*", "When configuration files change during a session"],
    ["InstructionsLoaded*", "When an instruction file (CLAUDE.md or rule) is loaded"],
    ["WorktreeCreate", "Create an isolated worktree for VCS-agnostic isolation"],
    ["WorktreeRemove", "Remove a previously created worktree"],
    ["CwdChanged", "After the working directory changes"],
    ["FileChanged*", "When a watched file changes"],
    ["DirectoryAdded*", "After a working directory is added mid-session"],
    ["MessageDisplay", "While assistant message text is displayed"],
    ["PreSkillShellCommand*", "Before a skill's inline shell command runs"],
  ] as Array<[string, string]>
).map(([event, summary]) => ({ name: event.replace("*", ""), summary, supportsMatcher: event.endsWith("*") }));
