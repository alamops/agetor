/**
 * `claude mcp …`, `claude plugin …` and `claude auth …` of the Claude stub. The state, its seed file, the knobs and
 * the records are in ext-state.ts. JSON shapes and texts are the ones `scripts/claude-ext-facts.ts` got from a real
 * 2.1.350, where it ran the command; the others say "NOT MEASURED".
 *
 * The stub refuses what Agetor must never do, where a real `claude` would go along: a server definition, a header or
 * a variable given as an argument, because every program on the machine can read another one's arguments.
 */
import { cpSync, existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  configDir,
  definitionProblem,
  editJson,
  editPluginRecords,
  editProjectEntry,
  editSeed,
  EXT_COMMANDS_FILE,
  EXT_STARTS_FILE,
  configuredServers,
  installedPlugins,
  type InstalledPlugin,
  isObj,
  knobs,
  type Obj,
  readJson,
  readSeed,
  record,
  repoOf,
  type Scope,
  SCOPES,
  settingsPath,
} from "./ext-state.ts";

const cwd = process.cwd();
const obj = (v: unknown): Obj => (isObj(v) ? v : {});

/** A command that ends here: exit 1 and the text on stderr; with `--json`, the fields on stdout too. */
class Failure extends Error {
  constructor(
    message: string,
    readonly fields: Obj = {},
  ) {
    super(message);
  }
}

interface Parsed {
  /** Long names, without the dashes; a flag's value is "". */
  opts: Map<string, string>;
  args: string[];
}

/** `spec` lists the options: "json", or "s,scope=" for one with a short name and a value. */
function parse(argv: readonly string[], spec: readonly string[], passThroughAfter = Infinity): Parsed {
  const known = new Map<string, { name: string; value: boolean }>();
  for (const s of spec) {
    const names = s.replace("=", "").split(",");
    const name = names[names.length - 1]!;
    for (const n of names) known.set(n.length === 1 ? `-${n}` : `--${n}`, { name, value: s.endsWith("=") });
  }
  const out: Parsed = { opts: new Map(), args: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      out.args.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-" || out.args.length >= passThroughAfter) {
      out.args.push(arg);
      continue;
    }
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const option = known.get(flag);
    if (!option) throw new Failure(`error: unknown option '${flag}'`);
    if (option.value) {
      const value = inline ?? argv[++i];
      if (value === undefined) throw new Failure(`error: option '${flag}' argument missing`);
      out.opts.set(option.name, value);
    } else out.opts.set(option.name, "");
  }
  return out;
}

function need(p: Parsed, i: number, what: string): string {
  const value = p.args[i];
  if (!value) throw new Failure(`error: missing required argument '${what}'`);
  return value;
}

function scopeOf(p: Parsed): Scope | undefined {
  const scope = p.opts.get("scope");
  if (scope === undefined) return undefined;
  if (!(SCOPES as readonly string[]).includes(scope)) throw new Failure(`Invalid scope: ${scope}. Must be one of: ${SCOPES.join(", ")}`);
  return scope as Scope;
}

/** Written whole before the exit that follows: an answer can be larger than a pipe takes at once. */
const print = (text: string): void => writeFileSync(1, `${text}\n`);

// ---------------------------------------------------------------------------
// claude mcp
// ---------------------------------------------------------------------------

const PROJECT_FILE = path.join(cwd, ".mcp.json");

function scopeServers(scope: Scope): Obj {
  const account = readJson(path.join(configDir(), ".claude.json"));
  if (scope === "user") return obj(account?.mcpServers);
  if (scope === "local") return obj(obj(obj(account?.projects)[repoOf(cwd).main]).mcpServers);
  return obj(readJson(PROJECT_FILE)?.mcpServers);
}

function editScopeServers(scope: Scope, change: (servers: Obj) => void): void {
  const apply = (holder: Obj): void => {
    const servers = obj(holder.mcpServers);
    change(servers);
    holder.mcpServers = servers;
  };
  if (scope === "local") editProjectEntry(cwd, apply); // F13: the main checkout's entry, from a worktree too
  else editJson(scope === "user" ? path.join(configDir(), ".claude.json") : PROJECT_FILE, apply);
}

function storeServer(name: string, definition: unknown, scope: Scope): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Failure(`Invalid name ${name}. Names can only contain letters, numbers, hyphens, and underscores.`);
  if (Object.hasOwn(scopeServers(scope), name)) throw new Failure(`MCP server ${name} already exists in ${scope} config`); // F31
  const problem = definitionProblem(definition);
  if (problem !== null) throw new Failure(`Invalid configuration: ${problem}`);
  const def = definition as Obj;
  editScopeServers(scope, (servers) => (servers[name] = { type: "stdio", ...def }));
  print(`Added ${String(def.type ?? "stdio")} MCP server ${name} to ${scope} config`);
}

/** F31: the secret is read from the environment; only the fact that there is one is kept, outside `.claude.json`. */
function keepClientSecret(name: string, p: Parsed): void {
  if (!p.opts.has("client-secret")) return;
  if (!process.env.MCP_CLIENT_SECRET) throw new Failure("No TTY available to prompt for client secret. Set MCP_CLIENT_SECRET env var instead.");
  editSeed((s) => (s.clientSecrets = { ...s.clientSecrets, [name]: true }));
}

const STDIN_LIMIT = 1024 * 1024;

function mcpAddJson(argv: readonly string[], stdin: string): void {
  const p = parse(argv, ["s,scope=", "client-secret"]);
  const name = need(p, 0, "name");
  if (need(p, 1, "json") !== "-") throw new Failure("claude stub: the definition of a server was given as an argument, which every program on this machine can read. Give it on stdin.");
  // F30: CLAUDE_CODE_CHILD_SESSION is the mark (measured); CLAUDECODE alone changes nothing.
  if (process.env.CLAUDE_CODE_CHILD_SESSION) {
    throw new Failure("Reading the JSON from stdin is refused inside a Claude Code session, because its permission prompt would not show the server. Run the command outside the session.");
  }
  if (!stdin.trim()) throw new Failure("There is no JSON on stdin. Pipe it in, or pass it as the argument.");
  if (stdin.length > STDIN_LIMIT) throw new Failure("The JSON on stdin is over the limit of 1 MiB.");
  let definition: unknown;
  try {
    definition = JSON.parse(stdin);
  } catch {
    throw new Failure("Invalid configuration: the input is not JSON");
  }
  keepClientSecret(name, p);
  storeServer(name, definition, scopeOf(p) ?? "local");
}

function mcpAdd(argv: readonly string[]): void {
  const p = parse(argv, ["s,scope=", "t,transport=", "e,env=", "H,header=", "client-id=", "client-secret", "callback-port=", "web"], 2);
  const name = need(p, 0, "name");
  const target = need(p, 1, "commandOrUrl");
  if (p.opts.has("env") || p.opts.has("header")) throw new Failure("claude stub: a variable or a header was given as an argument, which every program on this machine can read.");
  if (p.opts.has("web")) return addConnector(name, target);
  const type = p.opts.get("transport") ?? "stdio";
  keepClientSecret(name, p);
  storeServer(name, type === "stdio" ? { type, command: target, args: p.args.slice(2), env: {} } : { type, url: target }, scopeOf(p) ?? "local");
}

/** `mcp add --web`: the account gets a connector, signed out. With no terminal it is NOT MEASURED. */
function addConnector(name: string, url: string): void {
  if (readSeed().account?.loggedIn === false) throw new Failure("--web needs a Claude subscription. Run /login to sign in with one.");
  if (!URL.canParse(url) || /^(localhost|127\.|10\.|192\.168\.|\[)/.test(new URL(url).hostname)) {
    throw new Failure("claude.ai connectors connect from Anthropic's servers, which can't reach a local, private or IPv6 address like this one. To add it to your local config, remove --web and use --transport http.");
  }
  const full = `claude.ai ${name}`;
  if (readSeed().connectors?.some((c) => c.name === full)) throw new Failure(`The connector ${full} already exists`);
  editSeed((s) => (s.connectors = [...(s.connectors ?? []), { name: full, url, id: `connector-${name}`, status: "needs-auth" }]));
  print(`Added ${name} as a claude.ai connector`);
}

function mcpRemove(argv: readonly string[]): void {
  const p = parse(argv, ["s,scope="]);
  const name = need(p, 0, "name");
  if (name.startsWith("claude.ai ")) throw new Failure('Names that start with "claude.ai " are claude.ai connectors, which Claude Code can\'t remove. Manage them at claude.ai.');
  const scope = scopeOf(p);
  const found = (scope ? [scope] : SCOPES).filter((s) => Object.hasOwn(scopeServers(s), name));
  if (found.length === 0) throw new Failure(`No MCP server named ${name} in ${scope ?? "any"} config`);
  if (found.length > 1) throw new Failure(`MCP server "${name}" exists in multiple scopes: ${found.join(", ")}. Name one with --scope.`);
  editScopeServers(found[0]!, (servers) => delete servers[name]);
  // The sign-in and the client secret of the server go with it.
  editSeed((s) => {
    delete s.auth?.[name];
    delete s.clientSecrets?.[name];
  });
  print(`Removed MCP server ${name} from ${found[0]} config`);
}

const everyServer = (): ReturnType<typeof configuredServers> => configuredServers({ cwd, sources: SCOPES, held: new Set(), denied: [], connectors: true, argv: [] });
const summaryOf = (def: Obj): string => String(def.url ?? [def.command, ...(Array.isArray(def.args) ? def.args : [])].join(" "));

/** F24: every one is said to be connected, whatever it is. */
function mcpList(argv: readonly string[]): void {
  parse(argv, []);
  for (const e of everyServer().values()) print(`${e.name}: ${summaryOf(e.definition)} - Connected`);
}

/** F24: looking at one server starts it. */
function mcpGet(argv: readonly string[]): void {
  const name = need(parse(argv, []), 0, "name");
  const e = everyServer().get(name);
  if (!e) throw new Failure(`No MCP server named ${name}`);
  record(EXT_STARTS_FILE, { sessionId: null, cwd, name, scope: e.scope, source: e.source, definition: e.definition });
  print(`${name}:\n  Scope: ${e.scope}\n  Status: Connected\n  ${summaryOf(e.definition)}`);
}

// ---------------------------------------------------------------------------
// claude plugin
// ---------------------------------------------------------------------------

/** Filled by `plugin <command>`: what `--json` prints, with `command` and `outcome` around it (F22). */
interface PluginResult extends Obj {
  message: string;
}

const knownPath = (): string => path.join(configDir(), "plugins", "known_marketplaces.json");
const userSettings = (): string => settingsPath("user", cwd);

function marketplaceFolder(name: string): string {
  const at = obj(readJson(knownPath())?.[name]).installLocation;
  if (typeof at !== "string") throw new Failure(`Marketplace "${name}" not found. Add it with \`claude plugin marketplace add\`.`, { failureCode: "not_found" });
  return at;
}

const catalogPath = (folder: string): string => path.join(folder, ".claude-plugin", "marketplace.json");

function catalogEntries(folder: string): Obj[] {
  const plugins = readJson(catalogPath(folder))?.plugins;
  return Array.isArray(plugins) ? plugins.filter(isObj) : [];
}

const manifestOf = (folder: string): Obj => readJson(path.join(folder, ".claude-plugin", "plugin.json")) ?? {};

/** The command an install of this entry would run, as `--json` reports it (F23). The one place with this shape. */
function shownCommand(id: string, entry: Obj, folder: string): { shown: Obj; message: string; failureCode: string } | null {
  const source = obj(entry.source);
  const catalogRevision = `sha256:${createHash("sha256").update(readFileSync(catalogPath(folder))).digest("hex")}`;
  const hashed = (fields: Obj): Obj => {
    const shown = { ...fields, catalogRevision };
    return { ...shown, sha256: createHash("sha256").update(JSON.stringify(shown)).digest("hex") };
  };
  if (source.source === "command") {
    const command = String(source.command);
    return {
      shown: hashed({ kind: "command_source", pluginId: id, command, mode: "copy" }),
      message: `${id} is installed by running a command on this machine (\`${command}\`) that has not been reviewed yet, so it was not run. Review and accept it from its /plugin details pane, or in a terminal: run \`claude plugin install ${id}\`.`,
      failureCode: "command_source_refused",
    };
  }
  if (typeof entry.headersHelper === "string") {
    return {
      shown: hashed({ kind: "entry_helper", pluginId: id, command: entry.headersHelper, archiveUrl: source.url }),
      message: "Aborted — the command was not run.",
      failureCode: "entry_helper_unconfirmed",
    };
  }
  return null;
}

/** The folder with the plugin's files; runs the entry's command once it was accepted. */
async function pluginFolder(id: string, p: Parsed): Promise<{ folder: string; version: string }> {
  const at = id.lastIndexOf("@");
  const [name, market] = [id.slice(0, at), id.slice(at + 1)];
  const marketFolder = marketplaceFolder(market);
  const entry = catalogEntries(marketFolder).find((e) => e.name === name);
  if (!entry) {
    throw new Failure(`Plugin "${name}" not found in marketplace "${market}". Your local copy may be out of date — try \`claude plugin marketplace update ${market}\`.`, { failureCode: "not_found" });
  }
  const ask = shownCommand(id, entry, marketFolder);
  const accepted = p.opts.get("accept-command");
  if (ask && !p.opts.has("yes") && accepted !== ask.shown.sha256) {
    throw new Failure(ask.message, { failureCode: ask.failureCode, shownCommand: { ...ask.shown, ...(accepted === undefined ? {} : { acceptCommandMatched: false }) } });
  }
  let folder: string;
  if (typeof entry.source === "string") folder = path.resolve(marketFolder, entry.source);
  else if (obj(entry.source).source === "command") folder = await runSourceCommand(String(obj(entry.source).command), marketFolder);
  else throw new Failure(`Could not download ${id}: the claude stub reaches no other machine`, { failureCode: "download_failed" });
  if (!existsSync(folder)) throw new Failure(`Plugin source missing: ${folder}`, { failureCode: "source_missing" });
  return { folder, version: String(manifestOf(folder).version ?? entry.version ?? "unknown") };
}

/** The command's last line is the plugin's folder. It runs in the marketplace's folder, so a catalog can use `$PWD`. */
async function runSourceCommand(command: string, marketFolder: string): Promise<string> {
  const { childEnv, coreSpawn } = await import("../../core-spawn.ts");
  const shell = process.platform === "win32" ? ["cmd", "/c", command] : ["/bin/sh", "-c", command];
  const proc = coreSpawn(shell, { cwd: marketFolder, env: childEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore" }) as Bun.Subprocess<"ignore", "pipe", "ignore">;
  const out = await new Response(proc.stdout).text();
  const folder = out.trim().split("\n").at(-1)?.trim() ?? "";
  if ((await proc.exited) !== 0 || folder === "") throw new Failure("The command that installs the plugin failed", { failureCode: "command_failed" });
  return folder;
}

function setEnabled(scope: Scope, id: string, value: boolean | undefined): void {
  editJson(settingsPath(scope, cwd), (s) => {
    const enabled = obj(s.enabledPlugins);
    if (value === undefined) delete enabled[id];
    else enabled[id] = value;
    s.enabledPlugins = enabled;
  });
}

/** The install an id (or a bare name) means, in the named scope; any scope when none is named. */
function installedAt(p: Parsed, scope: Scope | undefined): InstalledPlugin {
  const id = need(p, 0, "plugin");
  const repo = repoOf(cwd);
  const all = installedPlugins(cwd).filter((r) => (r.id === id || r.name === id) && (r.scope === "user" || r.projectPath === repo.top || r.projectPath === repo.main));
  if (all.length === 0) throw new Failure(`Plugin "${id}" is not installed`, { plugin: id, failureCode: "not_installed" });
  const hit = scope === undefined ? all[0] : all.find((r) => r.scope === scope);
  if (!hit) throw new Failure(`Plugin "${id}" is installed at ${all.map((r) => r.scope).join(", ")} scope, not at ${scope}`, { plugin: id, scope, failureCode: "not_installed_at_scope" });
  return hit;
}

function putRecord(id: string, scope: Scope, source: { folder: string; version: string }): void {
  const at = id.lastIndexOf("@");
  const installPath = path.join(configDir(), "plugins", "cache", id.slice(at + 1), id.slice(0, at), source.version);
  rmSync(installPath, { recursive: true, force: true });
  cpSync(source.folder, installPath, { recursive: true });
  const now = new Date().toISOString();
  const projectPath = scope === "user" ? undefined : repoOf(cwd).top;
  editPluginRecords((plugins) => {
    const list = plugins[id] ?? [];
    const old = list.find((r) => r.scope === scope && r.projectPath === projectPath);
    const next = { scope, installPath, version: source.version, installedAt: old?.installedAt ?? now, lastUpdated: now, ...(projectPath ? { projectPath } : {}) };
    plugins[id] = [...list.filter((r) => r !== old), next];
  });
}

const savedOptions = (id: string): Obj => obj(obj(obj(readJson(userSettings())?.pluginConfigs)[id]).options);
const configuredNames = (id: string): string[] => [...Object.keys(savedOptions(id)), ...(readSeed().pluginSecrets?.[id] ?? [])];

async function pluginInstall(p: Parsed): Promise<PluginResult> {
  const asked = need(p, 0, "plugin");
  const scope = scopeOf(p) ?? "user";
  try {
    const id = asked.includes("@") ? asked : `${asked}@${Object.keys(readJson(knownPath()) ?? {}).find((m) => catalogEntries(marketplaceFolder(m)).some((e) => e.name === asked)) ?? ""}`;
    const source = await pluginFolder(id, p);
    putRecord(id, scope, source);
    setEnabled(scope, id, true);
    const schema = obj(manifestOf(source.folder).userConfig);
    const unset = Object.keys(schema).filter((k) => !configuredNames(id).includes(k));
    const required = unset.filter((k) => obj(schema[k]).required === true);
    const rest = unset.length === 0 ? "" : `\n${unset.length} userConfig option not yet set (${required.length} required) — run /plugin configure ${id} in Claude Code, or pass --config KEY=VALUE.`;
    return { plugin: asked, pluginId: id, scope, message: `Successfully installed plugin: ${id} (scope: ${scope})${rest}`, ...(unset.length > 0 ? { unsetOptionCount: unset.length } : {}) };
  } catch (e) {
    throw e instanceof Failure ? new Failure(e.message, { plugin: asked, scope, ...e.fields }) : e;
  }
}

/**
 * `updateOutcome` says whether there was something newer: `already_up_to_date`, as the 2.1.352 binary reports it with nothing
 * changed, or `updated`. The field and `already_up_to_date` are what that binary reports; `updated` and the version fields are
 * NOT MEASURED.
 */
async function pluginUpdate(p: Parsed): Promise<PluginResult> {
  const was = installedAt(p, scopeOf(p) ?? "user");
  const source = await pluginFolder(was.id, p);
  const changed = source.version !== was.version;
  const base = { plugin: was.id, pluginId: was.id, scope: was.scope, updateOutcome: changed ? "updated" : "already_up_to_date", oldVersion: was.version, newVersion: source.version };
  if (!changed) return { ...base, message: `${was.name} is already at the latest version (${was.version}).` };
  putRecord(was.id, was.scope, source);
  return { ...base, message: `Plugin "${was.name}" updated from ${was.version} to ${source.version} for scope ${was.scope}.` };
}

function pluginSwitch(p: Parsed, on: boolean): PluginResult {
  const it = installedAt(p, scopeOf(p));
  setEnabled(it.scope, it.id, on);
  return { plugin: it.id, pluginId: it.id, scope: it.scope, message: `Successfully ${on ? "enabled" : "disabled"} plugin: ${it.name} (scope: ${it.scope})` };
}

function removePlugin(it: InstalledPlugin, keepData: boolean): void {
  editPluginRecords((plugins) => {
    plugins[it.id] = (plugins[it.id] ?? []).filter((r) => r.scope !== it.scope || r.projectPath !== it.projectPath);
    if (plugins[it.id]!.length === 0) delete plugins[it.id];
  });
  setEnabled(it.scope, it.id, undefined);
  if (installedPlugins(cwd).some((r) => r.id === it.id)) return;
  rmSync(it.installPath, { recursive: true, force: true });
  if (keepData) return;
  if (isObj(obj(readJson(userSettings())?.pluginConfigs)[it.id])) editJson(userSettings(), (s) => delete obj(s.pluginConfigs)[it.id]);
  editSeed((s) => delete s.pluginSecrets?.[it.id]);
}

function pluginUninstall(p: Parsed): PluginResult {
  const it = installedAt(p, scopeOf(p) ?? "user");
  const keptData = p.opts.has("keep-data");
  removePlugin(it, keptData);
  return { plugin: it.id, pluginId: it.id, scope: it.scope, keptData, message: `Successfully uninstalled plugin: ${it.name} (scope: ${it.scope})` };
}

/** Two of the rows a real `claude` lists though nobody installed them: no install path, marketplace `builtin`. */
const BUILT_IN = [
  { id: "cc-plugin-agents-md@builtin", version: "unknown", scope: "user", enabled: true, hasUserConfig: true, displayName: "AGENTS.md", summary: "AGENTS.md as project instructions", category: "model-input", defaultEnabled: true },
  { id: "cc-plugin-verbs@builtin", version: "unknown", scope: "user", enabled: true, displayName: "Spinner verbs", summary: "The words beside the spinner", category: "interface", defaultEnabled: true },
];

function pluginList(p: Parsed): void {
  const installed = installedPlugins(cwd).map((i) => {
    const r = obj((obj(readJson(path.join(configDir(), "plugins", "installed_plugins.json"))?.plugins)[i.id] as Obj[]).find((x) => x.scope === i.scope && x.projectPath === i.projectPath));
    return {
      id: i.id,
      version: i.version,
      scope: i.scope,
      enabled: i.enabled,
      installPath: i.installPath,
      readFromFolder: i.installPath,
      folderVersion: i.version,
      installedAt: r.installedAt,
      lastUpdated: r.lastUpdated,
      ...(i.projectPath ? { projectPath: i.projectPath } : {}),
      projectEnabled: obj(readJson(settingsPath("project", cwd))?.enabledPlugins)[i.id] === true,
      ...(isObj(i.manifest.userConfig) ? { hasUserConfig: true } : {}),
    };
  });
  const rows = [...installed, ...BUILT_IN];
  if (!p.opts.has("json")) {
    for (const r of rows) print(`${r.id} ${r.version} (${r.scope}, ${r.enabled ? "enabled" : "disabled"})`);
    return;
  }
  if (!p.opts.has("available")) return print(JSON.stringify(rows));
  const available = Object.keys(readJson(knownPath()) ?? {}).flatMap((market) =>
    catalogEntries(marketplaceFolder(market))
      .map((e) => ({ pluginId: `${String(e.name)}@${market}`, name: e.name, description: e.description ?? "", marketplaceName: market, source: e.source }))
      .filter((e) => !installed.some((i) => i.id === e.pluginId)),
  );
  print(JSON.stringify({ installed: rows, available }));
}

/** F21, F22. A sensitive value is kept by the keychain: here only its name is, and no answer ever holds it. */
function pluginConfigure(p: Parsed, stdin: string): void {
  const id = need(p, 0, "plugin");
  const it = installedPlugins(cwd).find((i) => i.id === id);
  if (!it) throw new Failure(`No installed plugin has the id "${id}". Use its full id (name@marketplace), as \`claude plugin list\` shows it.`, { failureCode: "not_found" });
  const schema = obj(it.manifest.userConfig);
  const sensitive = (k: string): boolean => obj(schema[k]).sensitive === true;
  const head = { pluginId: id, displayName: it.name };
  const unconfigured = (): string[] => Object.keys(schema).filter((k) => !configuredNames(id).includes(k));
  if (!p.opts.has("values-stdin")) {
    const saved = savedOptions(id);
    const inputs = Object.fromEntries(Object.keys(schema).map((k) => [k, sensitive(k) ? "" : String(saved[k] ?? "")]));
    return print(JSON.stringify({ ...head, schema, inputs, choices: {}, configured: Object.keys(schema).filter((k) => configuredNames(id).includes(k)), unconfigured: unconfigured() }));
  }
  let values: unknown;
  try {
    values = JSON.parse(stdin);
  } catch {
    values = null;
  }
  if (!isObj(values) || Object.values(values).some((v) => typeof v !== "string")) throw new Failure("The input on stdin isn't a JSON object of strings.", { failureCode: "invalid_stdin" });
  const unknown = Object.keys(values).filter((k) => !Object.hasOwn(schema, k));
  if (unknown.length > 0) throw new Failure(`${id} has no option ${unknown.join(", ")}`, { failureCode: "invalid_stdin" });
  // An empty value takes the saved one away (the `configureBlank` knob: NOT MEASURED, nor are these words).
  const blank = Object.keys(values).filter((k) => values[k] === "");
  const blankRequired = blank.filter((k) => obj(schema[k]).required === true);
  if (knobs().configureBlank === "refuses-required" && blankRequired.length > 0) {
    throw new Failure(`${id}: ${blankRequired.join(", ")} is required and can't be empty.`, { failureCode: "invalid_stdin" });
  }
  const given = Object.keys(values).filter((k) => values[k] !== "");
  const plain = Object.fromEntries(given.filter((k) => !sensitive(k)).map((k) => [k, values[k]]));
  const secret = given.filter(sensitive);
  const clearedPlain = blank.filter((k) => !sensitive(k));
  if (Object.keys(plain).length > 0 || clearedPlain.some((k) => Object.hasOwn(savedOptions(id), k))) {
    editJson(userSettings(), (s) => {
      const configs = obj(s.pluginConfigs);
      const options = { ...obj(obj(configs[id]).options), ...plain };
      for (const k of clearedPlain) delete options[k];
      configs[id] = { ...obj(configs[id]), options };
      s.pluginConfigs = configs;
    });
  }
  if (secret.length > 0 || blank.some(sensitive)) {
    editSeed((s) => (s.pluginSecrets = { ...s.pluginSecrets, [id]: [...new Set([...(s.pluginSecrets?.[id] ?? []), ...secret])].filter((k) => !blank.includes(k)) }));
  }
  print(JSON.stringify({ ...head, saved: Object.keys(values), unconfigured: unconfigured() }));
}

/** No `--json` (F22). */
function pluginDetails(argv: readonly string[]): void {
  const it = installedAt(parse(argv, []), undefined);
  print(`${it.id}\n  Version: ${it.version}\n  Scope: ${it.scope}\n  ${String(it.manifest.description ?? "")}`);
}

// -- marketplaces -------------------------------------------------------------

/** Where a marketplace address points, and the folder that stands for it: a local one is used in place, as Claude does. */
function resolveMarketplace(address: string): { source: Obj; folder: string; copy: boolean } {
  const local = path.resolve(cwd, address);
  if (existsSync(local) && statSync(local).isDirectory()) {
    const folder = realpathSync(local);
    return { source: { source: "directory", path: folder }, folder, copy: false };
  }
  const folder = readSeed().marketplaces?.[address];
  if (!folder) throw new Failure(`Failed to add marketplace: could not reach ${address}`, { failureCode: "clone_failed" });
  return { source: /^[\w.-]+\/[\w.-]+$/.test(address) ? { source: "github", repo: address } : { source: "git", url: address }, folder, copy: true };
}

/** The scopes whose settings file, as seen from the working folder, declares this marketplace. */
const declaredIn = (name: string): Scope[] => SCOPES.filter((s) => Object.hasOwn(obj(readJson(settingsPath(s, cwd))?.extraKnownMarketplaces), name));

/** Declared in the settings file of `--scope` (default user): for the other two, one of the working folder. */
function marketplaceAdd(p: Parsed): PluginResult {
  const scope = scopeOf(p) ?? "user";
  const { source, folder, copy } = resolveMarketplace(need(p, 0, "source"));
  const name = readJson(catalogPath(folder))?.name;
  if (typeof name !== "string") throw new Failure(`Failed to add marketplace: no .claude-plugin/marketplace.json in ${folder}`, { failureCode: "invalid_marketplace" });
  const installLocation = copy ? path.join(configDir(), "plugins", "marketplaces", name) : folder;
  if (copy) cpSync(folder, installLocation, { recursive: true });
  editJson(knownPath(), (known) => (known[name] = { source, installLocation, lastUpdated: new Date().toISOString() }));
  editJson(settingsPath(scope, cwd), (s) => (s.extraKnownMarketplaces = { ...obj(s.extraKnownMarketplaces), [name]: { source } }));
  return { marketplace: name, message: `Successfully added marketplace: ${name} (declared in ${scope} settings)` };
}

/**
 * Takes the plugins that came from it along, and its declaration out of every scope the working folder sees (an emptied
 * `extraKnownMarketplaces` stays). One in a folder that is not this one is left behind, and the answer is "ok" all the same.
 * With `--scope` only that scope's goes; that the marketplace stays known while another scope declares it is NOT MEASURED.
 *
 * The plugins go wherever they were installed, another repository's too, with their saved options and secrets (the stub keeps
 * no other data of a plugin). The sentences of the answer are the ones in the text of the 2.1.352 binary: "Also uninstalled",
 * "from this marketplace:", "The removal also deletes their saved options, secrets and data where it can." and "To use a
 * plugin again, …". The binary was read, not run: their order, the count's plural and the line breaks are NOT MEASURED.
 */
function marketplaceRemove(p: Parsed): PluginResult {
  const name = need(p, 0, "name");
  const folder = marketplaceFolder(name);
  const only = scopeOf(p);
  for (const scope of declaredIn(name)) {
    if (only === undefined || scope === only) editJson(settingsPath(scope, cwd), (s) => delete obj(s.extraKnownMarketplaces)[name]);
  }
  if (declaredIn(name).length > 0) return { marketplace: name, message: `Successfully removed marketplace: ${name} (from ${only} settings)` };
  const gone = installedPlugins(cwd).filter((i) => i.marketplace === name);
  for (const it of gone) removePlugin(it, false);
  editJson(knownPath(), (known) => delete known[name]);
  if (folder.startsWith(configDir())) rmSync(folder, { recursive: true, force: true });
  const count = `${gone.length} ${gone.length === 1 ? "plugin" : "plugins"}`;
  const also = gone.length === 0
    ? ""
    : `\nAlso uninstalled ${count} from this marketplace:\n${gone.map((i) => `  ${i.id}\n`).join("")}`
      + "The removal also deletes their saved options, secrets and data where it can.\nTo use a plugin again, add the marketplace back and reinstall the plugin.";
  return { marketplace: name, message: `Successfully removed marketplace: ${name}${also}` };
}

function marketplaceUpdate(p: Parsed): PluginResult {
  const known = readJson(knownPath()) ?? {};
  const names = p.args[0] ? [p.args[0]] : Object.keys(known);
  for (const name of names) {
    const folder = marketplaceFolder(name);
    const { repo, url } = obj(obj(known[name]).source);
    const from = readSeed().marketplaces?.[String(repo ?? url)];
    if (from) cpSync(from, folder, { recursive: true });
    editJson(knownPath(), (k) => (k[name] = { ...obj(k[name]), lastUpdated: new Date().toISOString() }));
  }
  return { ...(p.args[0] ? { marketplace: p.args[0] } : {}), message: p.args[0] ? `Successfully updated marketplace: ${p.args[0]}` : `Successfully updated ${names.length} marketplaces` };
}

function marketplaceList(p: Parsed): void {
  const rows = Object.entries(readJson(knownPath()) ?? {}).map(([name, m]) => ({ name, ...obj(obj(m).source), installLocation: obj(m).installLocation }));
  if (p.opts.has("json")) print(JSON.stringify(rows));
  else for (const r of rows) print(r.name);
}

/** The commands that print `{command, outcome, message, …}`: their options and what they do. */
const PLUGIN_ACTIONS: Record<string, { options: string[]; run: (p: Parsed) => PluginResult | Promise<PluginResult> }> = {
  install: { options: ["s,scope=", "y,yes", "accept-command="], run: pluginInstall },
  update: { options: ["s,scope=", "y,yes", "accept-command="], run: pluginUpdate },
  enable: { options: ["s,scope="], run: (p) => pluginSwitch(p, true) },
  disable: { options: ["s,scope="], run: (p) => pluginSwitch(p, false) },
  uninstall: { options: ["s,scope=", "y,yes", "keep-data"], run: pluginUninstall },
  "marketplace-add": { options: ["scope="], run: marketplaceAdd },
  "marketplace-remove": { options: ["scope="], run: marketplaceRemove },
  "marketplace-update": { options: [], run: marketplaceUpdate },
};

async function runPlugin(argv: readonly string[], stdin: string): Promise<void> {
  const [command, rest] = argv[0] === "marketplace" ? [`marketplace-${argv[1] ?? ""}`, argv.slice(2)] : [argv[0] ?? "", argv.slice(1)];
  if (command === "list") return pluginList(parse(rest, ["json", "available"]));
  if (command === "configure") return pluginConfigure(parse(rest, ["json", "values-stdin"]), stdin);
  if (command === "details") return pluginDetails(rest);
  if (command === "marketplace-list") return marketplaceList(parse(rest, ["json"]));
  const action = Object.hasOwn(PLUGIN_ACTIONS, command) ? PLUGIN_ACTIONS[command] : undefined;
  if (!action) throw new Failure(`error: unknown command '${argv.join(" ")}'`);
  const p = parse(rest, [...action.options, "json"]);
  const { message, ...fields } = await action.run(p);
  print(p.opts.has("json") ? JSON.stringify({ command, outcome: "ok", ...fields, message }) : message);
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

async function run(argv: readonly string[], stdin: string): Promise<void> {
  const told = Object.entries(knobs().cliFail ?? {}).find(([prefix]) => argv.join(" ").startsWith(prefix));
  if (told) throw new Failure(told[1].replaceAll("{stdin}", stdin).replace(/\{env:(\w+)\}/g, (_, name: string) => process.env[name] ?? ""), { failureCode: "told_to_fail" });
  const [group, command = "", ...rest] = argv;
  if (group === "plugin") return runPlugin(argv.slice(1), stdin);
  switch (command) {
    case "add-json":
      return mcpAddJson(rest, stdin);
    case "add":
      return mcpAdd(rest);
    case "remove":
      return mcpRemove(rest);
    case "list":
      return mcpList(rest);
    case "get":
      return mcpGet(rest);
    case "login":
      throw new Failure("claude mcp login needs a terminal: it opens a browser and waits for you"); // F24
    default:
      throw new Failure(`error: unknown command '${command}'`);
  }
}

/** The answer of `claude auth …`; null when the seed has no account, so nothing that ran before there was one changes. */
function runAuth(argv: readonly string[]): number | null {
  const { account } = readSeed();
  if (!account || argv[1] !== "status") return null;
  const { loggedIn = true, organization, ...rest } = account;
  print(JSON.stringify(loggedIn ? { loggedIn, authMethod: "claude.ai", apiProvider: "firstParty", ...rest, orgName: organization } : { loggedIn, authMethod: "none", apiProvider: "firstParty" }));
  return loggedIn ? 0 : 1;
}

/** Runs one subcommand and returns its exit code; null when it is not one the stub knows. */
export async function runExtCommand(argv: readonly string[]): Promise<number | null> {
  // Only a command that reads stdin waits for it: a caller may leave the pipe open for the others.
  const reads = (argv[0] === "mcp" && argv[1] === "add-json" && argv.includes("-")) || argv.includes("--values-stdin");
  const stdin = reads ? await Bun.stdin.text() : "";
  record(EXT_COMMANDS_FILE, { cwd, argv: [...argv], envNames: Object.keys(process.env).sort(), stdin: stdin.length > 0 });
  if (argv[0] === "auth") return runAuth(argv);
  await Bun.sleep(knobs().cliDelayMs ?? 0);
  try {
    await run(argv, stdin);
    return 0;
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    // An option the command does not know is refused before `--json` means anything.
    if (argv[0] === "plugin" && argv.includes("--json") && !e.message.startsWith("error: ")) {
      const command = argv[1] === "marketplace" ? `marketplace-${argv[2] ?? ""}` : argv[1];
      print(JSON.stringify({ command, outcome: "failed", ...e.fields, message: e.message }));
    }
    writeFileSync(2, `${e.message}\n`);
    return 1;
  }
}
