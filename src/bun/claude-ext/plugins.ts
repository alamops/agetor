/**
 * Plugins and marketplaces of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.9, §3.11, §3.13). All of
 * it is `claude plugin …`: nothing here reads or writes Claude's files.
 *
 * What `claude` prints holds names, descriptions and commands a marketplace chose, and is untrusted: an answer is built from
 * named fields, never passed on. A list, the details and the options describe the account that was asked about; a change runs on
 * the account `AccountWrite` names, the first one of a stack. Sensitive options alone are saved on every account of it.
 */

import os from "node:os";
import path from "node:path";
import {
  EXT_MASK,
  redactUrl,
  scrubSecrets,
  type AvailablePluginRow,
  type ExtChangeResult,
  type ExtConfigScope,
  type ExtContext,
  type MarketplaceAddRequest,
  type MarketplaceAddResponse,
  type MarketplaceRow,
  type PluginAction,
  type PluginDetailsResponse,
  type PluginInstallRequest,
  type PluginInstallResponse,
  type PluginOption,
  type PluginOptionsRequest,
  type PluginOptionsResponse,
  type PluginOptionsSaveResponse,
  type PluginOptionValue,
  type PluginRow,
  type PluginScopeRequest,
  type PluginsResponse,
} from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { IS_WINDOWS } from "../platform.ts";
import { cliFolderFor } from "./claude-cli.ts";
import { ExtError, type AccountWrite, type AfterChange, type Census, type ClaudeCli, type ConfigRead, type ExtScope, type ExtSessions } from "./types.ts";

export interface PluginsDeps {
  cli: ClaudeCli;
  accountWrite: AccountWrite;
  /** `withAccountConfigLock`, for what is written to a backup account itself. */
  lockAccount<T>(harnessId: string, fn: () => Promise<T>): Promise<T>;
  afterChange: AfterChange;
  census: Pick<Census, "scheduleRefresh">;
  sessions: Pick<ExtSessions, "live">;
  configRead: Pick<ConfigRead, "resolveRepoRoots">;
  getTask(taskId: string): Promise<Task | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  /** `isClaudeTrusted`. */
  isTrusted(task: Task): Promise<boolean>;
  /** Who is asked and what is offered there; `project` decides here too. Throws `ExtError` for a scope that is not a Claude one. */
  context(scope: ExtScope): Promise<ExtContext>;
}

export interface Plugins {
  list(scope: ExtScope): Promise<PluginsResponse>;
  details(scope: ExtScope, id: string): Promise<PluginDetailsResponse>;
  install(scope: ExtScope, body: PluginInstallRequest): Promise<PluginInstallResponse>;
  update(scope: ExtScope, id: string, body: PluginScopeRequest): Promise<ExtChangeResult>;
  enable(scope: ExtScope, id: string, body: PluginScopeRequest): Promise<ExtChangeResult>;
  disable(scope: ExtScope, id: string, body: PluginScopeRequest): Promise<ExtChangeResult>;
  uninstall(scope: ExtScope, id: string, body: PluginScopeRequest): Promise<ExtChangeResult>;
  options(scope: ExtScope, id: string): Promise<PluginOptionsResponse>;
  setOptions(scope: ExtScope, id: string, body: PluginOptionsRequest): Promise<PluginOptionsSaveResponse>;
  addMarketplace(scope: ExtScope, body: MarketplaceAddRequest): Promise<MarketplaceAddResponse>;
  removeMarketplace(scope: ExtScope, name: string): Promise<ExtChangeResult>;
  updateMarketplace(scope: ExtScope, name: string): Promise<ExtChangeResult>;
}

type Obj = Record<string, unknown>;
type CliResult = Awaited<ReturnType<ClaudeCli["run"]>>;

/** Who a request is about, and the folder of its repository's scopes. */
interface Place {
  context: ExtContext;
  harness: Harness;
  task: Task | null;
  /** Null when only "All my projects" is offered; `context.project` says why. */
  cwd: string | null;
}

const CONFIG_SCOPES: readonly ExtConfigScope[] = ["user", "local", "project"];
const DESCRIPTION_MAX_CHARS = 1_000;
const ARGUMENT_MAX_CHARS = 2_000;

/** How `claude` refuses a command nobody confirmed (F23): its `failureCode`, and the `kind` of `shownCommand` beside it. */
const CONFIRM_KINDS: Readonly<Record<string, string>> = { command_source_refused: "command_source", entry_helper_unconfirmed: "entry_helper" };

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const rows = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
/** A short text from a catalog, for showing. */
const shown = (v: unknown): string | undefined => str(cutTo(stripControls(str(v) ?? "", true).trim(), DESCRIPTION_MAX_CHARS));

const marketplaceOf = (id: string): string | null => (id.lastIndexOf("@") > 0 ? id.slice(id.lastIndexOf("@") + 1) : null);
const nameOf = (id: string): string => (id.lastIndexOf("@") > 0 ? id.slice(0, id.lastIndexOf("@")) : id);
/** Listed though nobody installed them: they can be switched and configured, and that is all. */
const isBuiltIn = (id: string): boolean => marketplaceOf(id) === "builtin";

const invalid = (message: string): ExtError => new ExtError("invalid", message);
const notUnderstood = (what: string): ExtError => new ExtError("ext-claude-failed", `Claude Code answered something Agetor does not understand when asked for ${what}.`);

/** A value for the command line. One that starts with `-` would be read as an option, `--yes` among them. */
function argument(value: unknown, what: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "") throw invalid(`${what} is missing.`);
  if (text.startsWith("-")) throw invalid(`${what} cannot start with "-".`);
  if (text.length > ARGUMENT_MAX_CHARS || stripControls(text, false) !== text) throw invalid(`${what} is too long or has characters that cannot be shown.`);
  return text;
}

function scopeArgument(scope: unknown): ExtConfigScope {
  if (!(CONFIG_SCOPES as readonly unknown[]).includes(scope)) throw invalid("Say where: user, local or project.");
  return scope as ExtConfigScope;
}

/** Where a marketplace comes from, as an argument: every program on this computer can read it, so it may carry no credential. */
function sourceArgument(value: unknown): string {
  const text = argument(value, "The marketplace's address or folder");
  if (text === "~" || text.startsWith("~/")) return path.join(os.homedir(), text.slice(1));
  if (/^\.\.?(?:[\\/]|$)/.test(text)) throw invalid("Give the folder's full path.");
  const withoutUser = redactUrl(text).replace(/[?#][\s\S]*$/, "");
  // `ssh://git@host` names a login and holds no secret.
  const carriesUser = !text.startsWith(withoutUser) && !/^(?:git\+)?ssh:\/\/[^/:@]+@[^@]*$/i.test(text);
  const secretName = /key|token|secret|passw|signature|credential|(?:^|[^a-z])(?:auth|sig)(?:[^a-z]|$)/i;
  if (carriesUser || [...text.matchAll(/[?&#]([^=&#]+)=/g)].some(([, name]) => secretName.test(name!))) {
    throw invalid("This address carries a user name, password or token, which every program on this computer could read while Claude adds it. Use the address without it and let git sign in.");
  }
  return text;
}

/** Where something comes from, with no credential: a marketplace's row, or the `source` of a plugin in a catalog. */
function sourceText(source: Obj): string | null {
  const address = str(source.url) ?? str(source.repo) ?? str(source.package);
  const at = address === undefined ? undefined : shown(redactUrl(address));
  const folder = shown(source.path);
  if (at !== undefined) return folder === undefined ? at : `${at} (${folder})`;
  return folder ?? shown(source.command) ?? shown(source.source) ?? null;
}

const samePath = (a: string, b: string): boolean => {
  const [x, y] = [path.resolve(a), path.resolve(b)];
  return IS_WINDOWS ? x.toLowerCase() === y.toLowerCase() : x === y;
};

function pluginRow(r: Obj, id: string): PluginRow {
  const builtIn = isBuiltIn(id);
  const scope = (CONFIG_SCOPES as readonly unknown[]).includes(r.scope) ? (r.scope as ExtConfigScope) : "managed";
  const enabled = r.enabled === true;
  const description = shown(r.description) ?? shown(r.summary);
  const error = shown(Array.isArray(r.errors) ? r.errors.filter((e) => typeof e === "string").join("\n") : r.error);
  const actions: PluginAction[] = [];
  if (scope !== "managed") {
    actions.push(enabled ? "disable" : "enable");
    if (r.hasUserConfig === true) actions.push("options");
    if (!builtIn) actions.push("update", "uninstall");
  }
  return {
    id,
    name: shown(r.displayName) ?? nameOf(id),
    marketplace: marketplaceOf(id),
    version: r.version === "unknown" ? null : (shown(r.version) ?? null),
    scope,
    enabled,
    ...(description === undefined ? {} : { description }),
    ...(error === undefined ? {} : { error: scrubSecrets(error, []) }),
    actions,
  };
}

function availableRow(r: Obj): AvailablePluginRow | null {
  const id = str(r.pluginId);
  if (id === undefined) return null;
  const [description, version, category] = [shown(r.description), shown(r.version), shown(r.category)];
  return {
    id,
    name: shown(r.displayName) ?? shown(r.name) ?? nameOf(id),
    marketplace: str(r.marketplaceName) ?? marketplaceOf(id),
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    ...(category === undefined ? {} : { category }),
  };
}

function marketplaceRow(r: Obj): MarketplaceRow | null {
  const name = str(r.name);
  if (name === undefined) return null;
  const updatedAt = Date.parse(str(r.lastUpdated) ?? "");
  return { name, source: sourceText(r) ?? "", ...(Number.isNaN(updatedAt) ? {} : { updatedAt }), actions: ["update", "remove"] };
}

/** What a catalog or the list says about a plugin whose contents `claude` does not show. */
function describe(row: Obj, id: string): string {
  const version = row.version === "unknown" ? undefined : shown(row.version);
  return [id, version && `Version: ${version}`, shown(row.category) && `Category: ${shown(row.category)}`, shown(row.description) ?? shown(row.summary)].filter(Boolean).join("\n");
}

const OPTION_TYPES: ReadonlySet<unknown> = new Set<PluginOption["type"]>(["string", "number", "boolean", "file", "directory"]);

const isOptionValue = (v: unknown): v is PluginOptionValue =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean" || (Array.isArray(v) && v.every((x) => typeof x === "string"));

/** `claude` shows every stored value as one line of text. */
function storedValue(type: PluginOption["type"], text: unknown): PluginOptionValue | undefined {
  if (typeof text !== "string") return undefined;
  if (type === "boolean") return /^(?:true|1|yes|on)$/i.test(text);
  if (type === "number" && text.trim() !== "" && Number.isFinite(Number(text))) return Number(text);
  return text;
}

/**
 * One option as the form shows it. One that takes several values is text too: it is shown and sent back as the line `claude`
 * writes it as, because how `claude` splits that line is not measured.
 */
function optionRow(key: string, field: Obj, inputs: Obj, configured: boolean): PluginOption {
  const type = OPTION_TYPES.has(field.type) ? (field.type as PluginOption["type"]) : "string";
  const sensitive = field.sensitive === true;
  const choices = Array.isArray(field.options) ? field.options.filter((o): o is string => typeof o === "string") : [];
  const description = shown(field.description);
  const value = sensitive || !configured ? undefined : storedValue(type, Object.hasOwn(inputs, key) ? inputs[key] : undefined);
  return {
    key,
    label: shown(field.title) ?? key,
    ...(description === undefined ? {} : { description }),
    type,
    required: field.required === true,
    sensitive,
    configured,
    ...(choices.length === 0 ? {} : { choices }),
    ...(value === undefined ? {} : { value }),
    ...(!sensitive && isOptionValue(field.default) ? { default: field.default } : {}),
  };
}

/** The line of text `claude` takes for a value. No message here repeats the value: it can be a secret. */
function optionText(key: string, value: unknown): string {
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value);
  if (typeof value !== "string") throw invalid(`The option "${key}" takes one line of text, a number, or true or false.`);
  if (/[\r\n]/.test(value)) throw invalid(`The option "${key}" must be a single line.`);
  if (value.includes(EXT_MASK)) throw invalid(`Type the value of "${key}" again: what was sent is the mask shown in its place.`);
  return value;
}

/**
 * A refused command as the error a route answers. A command that wants a confirmation is taken only in the shape F23 measured;
 * anything else is an ordinary failure with Claude's own message.
 */
function failure(res: CliResult, confirm?: { accepted?: string }): ExtError {
  const { json } = res;
  const ask = confirm && isObj(json) && isObj(json.shownCommand) ? json.shownCommand : null;
  const kind = ask && typeof json.failureCode === "string" && Object.hasOwn(CONFIRM_KINDS, json.failureCode) ? CONFIRM_KINDS[json.failureCode] : undefined;
  const [command, hash] = [str(ask?.command), str(ask?.sha256)];
  // The same hash again: that command was accepted and Claude refuses it all the same, so asking once more would never end.
  if (ask && kind !== undefined && ask.kind === kind && command !== undefined && hash !== undefined && /^[0-9a-f]{64}$/i.test(hash) && hash !== confirm?.accepted) {
    const plugin = shown(ask.pluginId) ?? "This plugin";
    const what = kind === "command_source" ? "is installed by running a command on this computer" : "is downloaded with the help of a command that runs on this computer";
    const changed = confirm?.accepted === undefined ? "" : " The command is not the one you confirmed.";
    return new ExtError("ext-confirm-command", `${plugin} ${what}.${changed} It has not run: read it and confirm it first.`, { command, hash });
  }
  return new ExtError("ext-claude-failed", res.message || "Claude Code refused this and gave no reason.");
}

export function makePlugins(deps: PluginsDeps): Plugins {
  async function account(id: string): Promise<Harness> {
    const harness = await deps.getHarness(id);
    if (!harness) throw new ExtError("not-found", "That account no longer exists.");
    return harness;
  }

  async function placeOf(scope: ExtScope): Promise<Place> {
    const context = await deps.context(scope);
    const harness = await account(context.harnessId);
    if (!("task" in scope)) return { context, harness, task: null, cwd: null };
    const task = await deps.getTask(scope.task);
    if (!task) throw new ExtError("not-found", "That task no longer exists.");
    return { context, harness, task, cwd: context.project === "listed" ? (task.worktreePath ?? task.workdir) : null };
  }

  function noProject(place: Place): ExtError {
    switch (place.context.project) {
      case "not-started":
        return invalid("Start the task once before you change what this repository has.");
      case "multi-repository":
        return invalid('A task with several repositories only offers "All my projects".');
      case "account":
        return invalid("This belongs to a repository: change it from a task there.");
      default:
        return new ExtError("ext-not-trusted", "Trust this folder first, by starting the task.");
    }
  }

  const folderFor = (place: Place, scope: ExtConfigScope): Promise<string> =>
    cliFolderFor({ scope, task: place.task, cwd: place.cwd, isTrusted: deps.isTrusted });

  /** Where a question is asked: in the task's folder when it is trusted, for only there `claude` sees what the repository has. */
  const readFolder = (place: Place): Promise<string> => folderFor(place, "project");

  /** The folder of a change. Trust is asked again here: the context may be older than a withdrawn one. */
  async function changeFolder(place: Place, scope: ExtConfigScope): Promise<string> {
    const folder = await folderFor(place, scope);
    if (scope !== "user" && folder !== place.cwd) throw noProject(place);
    return folder;
  }

  async function must(harness: Harness, a: Parameters<ClaudeCli["run"]>[1], confirm?: { accepted?: string }): Promise<CliResult> {
    const res = await deps.cli.run(harness, a);
    if (!res.ok) throw failure(res, confirm);
    return res;
  }

  /**
   * One change on the write account, then every session that has to catch up, then the duplicate check of every account the
   * change reaches: the mirror has copied it to the whole stack. `onOthers` gets the stack's other accounts in between, when
   * they have the copy and no session has been told yet. It must not throw.
   */
  async function change<T>(
    scope: ExtScope,
    fn: (harness: Harness, place: Place) => Promise<T>,
    onOthers?: (others: string[], place: Place) => Promise<void>,
  ): Promise<{ value: T; result: ExtChangeResult }> {
    const place = await placeOf(scope);
    const accounts = new Set([place.harness.id]);
    let others: string[] = [];
    const value = await deps.accountWrite(place.harness.id, async (ctx) => {
      for (const id of [ctx.writeAccount, ...ctx.members]) accounts.add(id);
      others = [...new Set(ctx.members)].filter((id) => id !== ctx.writeAccount);
      return fn(ctx.writeAccount === place.harness.id ? place.harness : await account(ctx.writeAccount), place);
    });
    if (others.length > 0) await onOthers?.(others, place);
    const acting = place.task === null ? undefined : deps.sessions.live().find((s) => s.taskId === place.task!.id);
    let after = { waiting: 0, held: false };
    try {
      after = await deps.afterChange(place.harness.id, { kind: "config" }, acting);
    } catch (err) {
      // The change is stored: saying it failed would be wrong. The session stays behind, which is what "waiting" means.
      console.warn("[agetor:claude-ext] a plugin change is stored, but running sessions were not told:", err instanceof Error ? err.name : "error");
      after = { waiting: 1, held: false };
    }
    for (const id of accounts) deps.census.scheduleRefresh(id);
    return { value, result: { ok: true, waiting: after.waiting, held: after.held } };
  }

  async function catalog(harness: Harness, cwd: string): Promise<{ installed: Obj[]; available: Obj[] }> {
    const { json } = await must(harness, { args: ["plugin", "list", "--json", "--available"], cwd });
    if (!isObj(json) || !Array.isArray(json.installed) || !Array.isArray(json.available)) throw notUnderstood("the plugins");
    return { installed: rows(json.installed), available: rows(json.available) };
  }

  async function marketplaces(harness: Harness, cwd: string): Promise<Obj[]> {
    const { json } = await must(harness, { args: ["plugin", "marketplace", "list", "--json"], cwd });
    if (!Array.isArray(json)) throw notUnderstood("the marketplaces");
    return rows(json);
  }

  /**
   * Without what is installed for another repository than the one in `cwd` (null: for any): `claude` lists those too, and no
   * action on them would work from here.
   */
  async function installedHere(list: Obj[], cwd: string | null): Promise<Obj[]> {
    const ofRepository = (r: Obj): boolean => r.scope === "local" || r.scope === "project";
    if (cwd === null || !list.some(ofRepository)) return list.filter((r) => !ofRepository(r));
    const roots = await deps.configRead.resolveRepoRoots(cwd);
    const here = [cwd, ...(roots === null ? [] : [roots.top, roots.main])];
    return list.filter((r) => !ofRepository(r) || typeof r.projectPath !== "string" || here.some((p) => samePath(p, r.projectPath as string)));
  }

  async function readOptions(harness: Harness, id: string, cwd: string): Promise<PluginOption[]> {
    const { json } = await must(harness, { args: ["plugin", "configure", id, "--json"], cwd });
    if (!isObj(json) || !isObj(json.schema) || !Array.isArray(json.configured)) throw notUnderstood("the plugin's options");
    const configured: unknown[] = json.configured;
    const inputs = isObj(json.inputs) ? json.inputs : {};
    return Object.entries(json.schema).flatMap(([key, field]) => (isObj(field) ? [optionRow(key, field, inputs, configured.includes(key))] : []));
  }

  /** Saves option values on one account. No message it throws holds one of `secrets`. */
  async function saveOptions(harness: Harness, id: string, cwd: string, values: [string, string][], secrets: string[]): Promise<void> {
    const res = await deps.cli.run(harness, {
      args: ["plugin", "configure", id, "--values-stdin", "--json"],
      stdin: JSON.stringify(Object.fromEntries(values)),
      secrets,
      cwd,
    });
    if (res.ok) return;
    // `run` leaves a short plain word in its message even when it is a secret.
    if (secrets.some((s) => res.message.includes(s.trim()))) throw new ExtError("ext-claude-failed", "Claude Code did not take these values. Its message is not shown because it repeats a secret one.");
    throw failure(res);
  }

  /** Update, enable, disable or uninstall, in the scope the plugin is installed in. */
  async function act(command: "update" | "enable" | "disable" | "uninstall", scope: ExtScope, plugin: string, body: PluginScopeRequest): Promise<ExtChangeResult> {
    const id = argument(plugin, "The plugin");
    const at = scopeArgument(body.scope);
    if (isBuiltIn(id) && (command === "update" || command === "uninstall"))
      throw invalid("A built-in plugin comes with Claude Code: it can be switched off, not updated or uninstalled.");
    if (body.acceptCommand !== undefined && command !== "update") throw invalid("Only an install or an update takes a confirmed command.");
    const accepted = body.acceptCommand === undefined ? undefined : argument(body.acceptCommand, "The confirmed command");
    const args = ["plugin", command, id, "--scope", at, "--json", ...(accepted === undefined ? [] : ["--accept-command", accepted])];
    const confirm = command === "update" ? { accepted } : undefined;
    const { result } = await change(scope, async (harness, place) => must(harness, { args, cwd: await changeFolder(place, at) }, confirm));
    return result;
  }

  return {
    async list(scope) {
      const place = await placeOf(scope);
      const cwd = await readFolder(place);
      const [plugins, markets] = await Promise.all([catalog(place.harness, cwd), marketplaces(place.harness, cwd)]);
      const installed = await installedHere(plugins.installed, cwd === place.cwd ? cwd : null);
      return {
        context: { ...place.context, answeredBy: "files" },
        installed: installed.flatMap((r) => (str(r.id) === undefined ? [] : [pluginRow(r, r.id as string)])),
        available: plugins.available.flatMap((r) => availableRow(r) ?? []),
        marketplaces: markets.flatMap((r) => marketplaceRow(r) ?? []),
      };
    },

    async details(scope, plugin) {
      const id = argument(plugin, "The plugin");
      const place = await placeOf(scope);
      const cwd = await readFolder(place);
      const [told, plugins, markets] = await Promise.all([
        deps.cli.run(place.harness, { args: ["plugin", "details", id], cwd }),
        // Beside the text: where the plugin comes from. Not knowing that is no reason to hide the text.
        catalog(place.harness, cwd).catch(() => ({ installed: [], available: [] })),
        marketplaces(place.harness, cwd).catch((): Obj[] => []),
      ]);
      const offered = plugins.available.find((r) => r.pluginId === id);
      const row = offered ?? plugins.installed.find((r) => r.id === id);
      // Claude may show the contents of an installed plugin only, and of no built-in one: then what the catalog says.
      if (!told.ok && row === undefined) throw failure(told);
      const market = markets.find((r) => r.name === marketplaceOf(id));
      const from = market === undefined ? null : sourceText(market);
      const own = isObj(offered?.source) ? sourceText(offered.source) : shown(offered?.source);
      const source = isBuiltIn(id) ? "Built in" : isObj(offered?.source) ? own : own && from ? `${from} (${own})` : from;
      return { id, text: (told.ok && (told.text || told.message)) || (row ? describe(row, id) : id), source: source ?? null };
    },

    async install(scope, body) {
      const plugin = argument(body.plugin, "The plugin");
      const at = scopeArgument(body.scope);
      if (isBuiltIn(plugin)) throw invalid("A built-in plugin comes with Claude Code and is not installed.");
      const accepted = body.acceptCommand === undefined ? undefined : argument(body.acceptCommand, "The confirmed command");
      const args = ["plugin", "install", plugin, "--scope", at, "--json", ...(accepted === undefined ? [] : ["--accept-command", accepted])];
      const { value, result } = await change(scope, async (harness, place) => {
        const cwd = await changeFolder(place, at);
        const { json } = await must(harness, { args, cwd }, { accepted });
        const id = (isObj(json) ? str(json.pluginId) : undefined) ?? plugin;
        if (!isObj(json) || !(Number(json.unsetOptionCount) > 0)) return { id, needsOptions: false };
        // The count has the optional ones in it. When they cannot be told apart, the form is offered.
        const needsOptions = await readOptions(harness, id, cwd).then(
          (options) => options.some((o) => o.required && !o.configured && o.default === undefined),
          () => true,
        );
        return { id, needsOptions };
      });
      return { ...result, ...value };
    },

    update: (scope, id, body) => act("update", scope, id, body),
    enable: (scope, id, body) => act("enable", scope, id, body),
    disable: (scope, id, body) => act("disable", scope, id, body),
    uninstall: (scope, id, body) => act("uninstall", scope, id, body),

    async options(scope, plugin) {
      const id = argument(plugin, "The plugin");
      const place = await placeOf(scope);
      return { id, options: await readOptions(place.harness, id, await readFolder(place)) };
    },

    async setOptions(scope, plugin, body) {
      const id = argument(plugin, "The plugin");
      if (!isObj(body.values) || Object.keys(body.values).length === 0) throw invalid("There is no option to change.");
      const values = Object.entries(body.values).map(([key, value]): [string, string] => [key, optionText(key, value)]);
      let sensitive: [string, string][] = [];
      let secrets: string[] = [];
      let notSaved: NonNullable<PluginOptionsSaveResponse["notSaved"]> = [];
      const onFirst = async (harness: Harness, place: Place): Promise<void> => {
        const cwd = await readFolder(place);
        const options = await readOptions(harness, id, cwd);
        const unknown = values.map(([key]) => key).filter((key) => !options.some((o) => o.key === key));
        if (unknown.length > 0) throw invalid(`${id} has no option ${unknown.map((k) => `"${cutTo(stripControls(k, false), 64)}"`).join(", ")}.`);
        sensitive = values.filter(([key]) => options.some((o) => o.key === key && o.sensitive));
        secrets = sensitive.map(([, value]) => value).filter((value) => value !== "");
        await saveOptions(harness, id, cwd, values, secrets);
      };
      // Claude keeps a sensitive value in the account's own secure storage, which the mirror never copies: a cleared one too.
      const onOthers = async (others: string[], place: Place): Promise<void> => {
        if (sensitive.length === 0) return;
        const answers = await Promise.all(
          others.map(async (harnessId) => {
            let label = harnessId;
            try {
              const harness = await account(harnessId);
              label = harness.label;
              const cwd = await readFolder(place);
              await deps.lockAccount(harnessId, () => saveOptions(harness, id, cwd, sensitive, secrets));
              return [];
            } catch (err) {
              return [{ harnessId, label, message: err instanceof ExtError ? err.message : "Agetor could not save the values on this account." }];
            }
          }),
        );
        notSaved = answers.flat();
      };
      const { result } = await change(scope, onFirst, onOthers);
      return { ...result, ...(notSaved.length === 0 ? {} : { notSaved }) };
    },

    async addMarketplace(scope, body) {
      const source = sourceArgument(body.source);
      const at = scopeArgument(body.scope);
      const { value, result } = await change(scope, async (harness, place) => {
        const { json } = await must(harness, { args: ["plugin", "marketplace", "add", source, "--scope", at, "--json"], cwd: await changeFolder(place, at) });
        return (isObj(json) ? str(json.marketplace) : undefined) ?? null;
      });
      return { ...result, name: value };
    },

    async removeMarketplace(scope, marketplace) {
      const name = argument(marketplace, "The marketplace");
      // Claude takes it out of the settings it sees from the working folder. From another one than the repository that declares
      // it, the answer is "ok" and the declaration stays.
      const { value: everywhere, result } = await change(scope, async (harness, place) => {
        const cwd = await readFolder(place);
        await must(harness, { args: ["plugin", "marketplace", "remove", name, "--json"], cwd });
        return cwd === place.cwd;
      });
      return everywhere ? result : { ...result, note: "A repository that declares this marketplace in its own settings still does. Remove it there from a task in that repository." };
    },

    async updateMarketplace(scope, marketplace) {
      const name = argument(marketplace, "The marketplace");
      const { result } = await change(scope, async (harness, place) =>
        must(harness, { args: ["plugin", "marketplace", "update", name, "--json"], cwd: await changeFolder(place, "user") }));
      return result;
    },
  };
}
