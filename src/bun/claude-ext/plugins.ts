/**
 * Plugins and marketplaces of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.9, §3.11, §3.13). All of
 * it is `claude plugin …`: nothing here reads or writes Claude's files.
 *
 * What `claude` prints holds names, descriptions and commands a marketplace chose, and is untrusted: an answer is built from
 * named fields. Claude's own words are passed on only where they are shown as Claude's: the details' text, a refusal's message,
 * and what `removeMarketplace` says Claude uninstalled with it (`note`). A list, the details and the options describe the account
 * that was asked about; a change runs on the account `AccountWrite` names, the first one of a stack. Sensitive options alone are
 * saved on every account of it that has the rest of the change, and over a value of its own only when that was agreed to.
 */

import os from "node:os";
import path from "node:path";
import {
  EXT_MASK,
  gitAddressCredentials,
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
  type PluginElsewhere,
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
  type StackReplacement,
} from "../../shared/claude-ext.ts";
import { cutTo, stripControls } from "../../shared/terminal-text.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { isRepository } from "../claude-trust.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { IS_WINDOWS } from "../platform.ts";
import { assertReplacements, isAccepted } from "./account-write.ts";
import { cliFolderFor } from "./claude-cli.ts";
import { folderKeyOf } from "./settings-files.ts";
import {
  ExtError,
  type AccountWrite,
  type AccountWriteOptions,
  type AfterChange,
  type Census,
  type ClaudeCli,
  type ConfigRead,
  type CopyOutcome,
  type ExtScope,
  type ExtSessions,
} from "./types.ts";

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

/**
 * A command that changes something and was stopped before it answered (the time limit, a task that closed), or whose answer was
 * too long to read: what it did is not known. `claude` may have made the change, so it is followed up as one that was made. A
 * command that only reads says `unanswered` instead.
 */
class OutcomeUnknown extends ExtError {
  constructor(message: string) {
    super("ext-claude-failed", /may have been made/.test(message) ? message : `${message} The change may have been made: check before you try again.`);
  }
}

/** `ClaudeCli.run`'s answers for a command whose end nobody saw. One that could not start did nothing. */
function outcomeUnknown(res: CliResult): boolean {
  if ((res as { unknown?: unknown }).unknown === true) return true;
  if (res.exitCode === -1) return !res.message.startsWith("Claude Code could not be started");
  return res.message.startsWith("Claude Code printed more than Agetor reads");
}

/**
 * A question whose answer nobody saw: it changed nothing, so it says so and never that a change may have been made, which the
 * message of a command stopped at its time limit says.
 */
function unanswered(res: CliResult): ExtError {
  const said = res.message.replace(/\s*The change may have been made: check before you try again\.?/, "").trim();
  return new ExtError("ext-claude-failed", `${said || "Claude Code did not answer."} Nothing was changed; try again.`);
}

/* ── What a change writes on the account (account-write.ts, the stack gate and the copy) ── */

const INSTALLED = "plugins/installed_plugins.json";
const KNOWN = "plugins/known_marketplaces.json";
/** What plugins keep in `plugins/data` is not among them: a change of one plugin leaves every account's data as it is. */
const PLUGIN_FILES = [INSTALLED, "plugins/cache"];
const MARKETPLACE_FILES = [KNOWN, "plugins/marketplaces"];
/** One key of a merged file, as `leftOutKey` (harness-mirror.ts) names it. */
const keyIn = (file: string, key: string): string => `${file}:${key}`;

/** `doc` with `key` of the object `container` set to `value`, or taken out when `value` is undefined. */
function withEntry(doc: Obj, container: string, key: string, value: unknown): Obj {
  const entries: Obj = { ...(isObj(doc[container]) ? doc[container] : {}) };
  if (value === undefined) delete entries[key];
  else Object.defineProperty(entries, key, { value, enumerable: true, writable: true, configurable: true });
  return { ...doc, [container]: entries };
}

/** A plugin's switch in the account's `settings.json`, which `claude plugin … --scope user` writes; a repository's scope writes none. */
function pluginSwitch(at: ExtConfigScope, id: string, value: boolean | undefined): AccountWriteOptions["predict"] {
  // A bare name is resolved by `claude`: its key is not known before (`pluginWrites` names the whole file then).
  if (at !== "user" || marketplaceOf(id) === null) return undefined;
  return { "settings.json": (doc) => withEntry(doc, "enabledPlugins", id, value) };
}

const recordsIn = (doc: Obj, id: string): unknown[] => {
  const plugins = isObj(doc.plugins) ? doc.plugins : {};
  return Array.isArray(plugins[id]) ? (plugins[id] as unknown[]) : [];
};

/**
 * The install record in `records` of scope `at` that a command in a repository works on: `folders` are its worktree's top, the
 * working folder and the main checkout, and the first one that has a record is it. At user scope there is one.
 */
function recordOf(records: readonly unknown[], at: ExtConfigScope, folders: readonly string[]): unknown {
  const inScope = records.filter((r) => isObj(r) && r.scope === at) as Obj[];
  if (at === "user") return inScope[0];
  for (const folder of folders) {
    const here = inScope.find((r) => isInstalledIn(r, folder));
    if (here) return here;
  }
  return undefined;
}

/**
 * The install record of `id` in `scope` that an install or an update writes in the account's `installed_plugins.json`, whatever
 * `claude` puts in it: a backup's own record of the same install (the scope, and for a repository its folder) is then asked about
 * before the command runs, and named by its own value as the gate after the change names it. Undefined for a bare name, whose key
 * only `claude` knows.
 */
function installRecord(at: ExtConfigScope, id: string, folders: readonly string[]): AccountWriteOptions["predict"] {
  if (marketplaceOf(id) === null) return undefined;
  return {
    [INSTALLED]: (doc: Obj) => {
      const records = recordsIn(doc, id);
      const replaced = recordOf(records, at, folders.slice(0, 1));
      const others = records.filter((r) => r !== replaced);
      const where = at === "user" || folders[0] === undefined ? {} : { projectPath: folders[0] };
      return withEntry(doc, "plugins", id, [...others, { scope: at, ...where, predicted: true }]);
    },
  };
}

/** The install record an uninstall of `id` in `scope` takes away: a backup's own is then kept, and nothing about it is asked. */
function withoutRecord(at: ExtConfigScope, id: string, folders: readonly string[]): AccountWriteOptions["predict"] {
  if (marketplaceOf(id) === null) return undefined;
  return {
    [INSTALLED]: (doc: Obj) => {
      const records = recordsIn(doc, id);
      const taken = recordOf(records, at, folders);
      const left = records.filter((r) => r !== taken);
      return left.length === records.length ? null : withEntry(doc, "plugins", id, left.length > 0 ? left : undefined);
    },
  };
}

/** Two predictions about different files as one; undefined when there is neither. */
function together(a: AccountWriteOptions["predict"], b: AccountWriteOptions["predict"]): AccountWriteOptions["predict"] {
  return a === undefined && b === undefined ? undefined : { ...a, ...b };
}

/**
 * What a plugin change writes on the account, for the stack gate and the copy: `predict`, and `files` it touches besides. At
 * user scope `claude` writes the plugin's switch in the account's `settings.json`: when its key cannot be predicted (a bare
 * name), the whole file is named, so that the copy brings it and the gate asks about all of it (R2-M1).
 */
function pluginWrites(at: ExtConfigScope, id: string, predict: AccountWriteOptions["predict"], files: string[], switches: boolean): AccountWriteOptions {
  const unnamedSwitch = switches && at === "user" && predict?.["settings.json"] === undefined;
  return { ...(predict === undefined ? {} : { predict }), touched: [...files, ...(unnamedSwitch ? ["settings.json"] : [])] };
}

/** The answer's part about the copy to the stack's other accounts (`ExtChangeResult.mirrored`, `kept`, `note`). */
function copyPart(copy: CopyOutcome): Pick<ExtChangeResult, "mirrored" | "kept" | "note"> {
  if (!copy.stacked) return {};
  return { mirrored: copy.copied, ...(copy.kept.length > 0 ? { kept: copy.kept } : {}), ...(copy.note === undefined ? {} : { note: copy.note }) };
}

/**
 * `result` with `note`, what the change itself did, as a paragraph of its own before the one its copy to the stack's other
 * accounts added (`result.note`, which comes last).
 */
function withNote<R extends ExtChangeResult>(result: R, note: string | undefined): R {
  if (note === undefined) return result;
  return { ...result, note: result.note === undefined ? note : `${note}\n\n${result.note}` };
}

/** The lines of a message after its first, which says what was asked: what else `claude` did, in its own words. */
const linesAfterFirst = (message: string): string | undefined => str(message.split("\n").slice(1).join("\n").trim());

/**
 * What `claude plugin marketplace remove` says it did besides: its lines after the first, or, in an answer of one line, what
 * follows "Also uninstalled" (the binary's own words; where it breaks its lines is not measured).
 */
function saidBesides(message: string): string | undefined {
  const rest = linesAfterFirst(message);
  if (rest !== undefined) return rest;
  const at = message.search(/\bAlso uninstalled\b/);
  return at > 0 ? str(message.slice(at).trim()) : undefined;
}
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
  const held = gitAddressCredentials(text);
  if (held !== null) {
    throw invalid(`This address carries ${held}, which every program on this computer could read while Claude adds it. Use the address without it and let git sign in.`);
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

/** Whether an install names `folder` as its repository's. An empty `projectPath` names none: resolved, it would be Agetor's own working folder. */
const isInstalledIn = (r: Obj, folder: string): boolean => str(r.projectPath) !== undefined && samePath(folder, r.projectPath as string);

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

/**
 * What a catalog or the list says about a plugin whose contents `claude` does not show. Its description is the marketplace's
 * own words and goes in a field of its own: put among these lines it would read as Agetor's account of what is inside.
 */
function describe(row: Obj, id: string): string {
  const version = row.version === "unknown" ? undefined : shown(row.version);
  return [id, version && `Version: ${version}`, shown(row.category) && `Category: ${shown(row.category)}`].filter(Boolean).join("\n");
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
  if (ask && kind !== undefined && ask.kind === kind && command !== undefined && hash !== undefined && /^[0-9a-f]{64}$/i.test(hash) && hash.toLowerCase() !== confirm?.accepted?.toLowerCase()) {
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

  /** The repository a change in `scope` is recorded for, as `claude` may name its folder, the likeliest first; empty for the account. */
  async function foldersOf(place: Place, scope: ExtConfigScope): Promise<string[]> {
    if (scope === "user" || place.cwd === null) return [];
    const repo = await deps.configRead.resolveRepoRoots(place.cwd, { known: true, taskId: place.task?.id });
    // Where git cannot say, the folder alone: a change `claude` then records elsewhere is one the copy to the stack asks about.
    return isRepository(repo) ? [...new Set([repo.top, place.cwd, repo.main])] : [place.cwd];
  }

  /** A command that changes something: one whose end nobody saw may have made its change (`OutcomeUnknown`). */
  async function must(harness: Harness, a: Parameters<ClaudeCli["run"]>[1], confirm?: { accepted?: string }): Promise<CliResult> {
    const res = await deps.cli.run(harness, a);
    if (!res.ok) throw outcomeUnknown(res) ? new OutcomeUnknown(res.message) : failure(res, confirm);
    return res;
  }

  /** A command that only reads. */
  async function ask(harness: Harness, a: Parameters<ClaudeCli["run"]>[1]): Promise<CliResult> {
    const res = await deps.cli.run(harness, a);
    if (!res.ok) throw outcomeUnknown(res) ? unanswered(res) : failure(res);
    return res;
  }

  /**
   * One change on the write account, then every session that has to catch up, then the duplicate check of every account the
   * change reaches: the mirror has copied it to the whole stack. `onOthers` gets the stack's other accounts in between, before any
   * session is told, and which of them have the change. It must not throw.
   *
   * A command whose end nobody saw may have made the change: the mirror, the sessions and the duplicate check follow all the
   * same, and then the answer is the error that says so. `onOthers` is left out then: what the first account took is not known.
   * `leftOut` then gives what that error adds about the stack's other accounts, when there are any.
   * `unchanged`: the command said it changed nothing. Another account of the stack may lack it all the same, for an earlier copy
   * can have failed, so the copy follows; when it changed none either, nobody has anything to catch up on.
   */
  async function change<T>(
    scope: ExtScope,
    fn: (harness: Harness, place: Place) => Promise<T>,
    onOthers?: (others: string[], place: Place, reached: readonly string[]) => Promise<void>,
    unchanged?: (value: T) => boolean,
    leftOut?: (others: string[]) => Promise<string | undefined>,
    /** What the change writes on the account, for the stack gate and the copy. */
    writes?: AccountWriteOptions | ((place: Place) => Promise<AccountWriteOptions>),
  ): Promise<{ value: T; result: ExtChangeResult }> {
    const place = await placeOf(scope);
    const written = typeof writes === "function" ? await writes(place) : writes;
    const accounts = new Set([place.harness.id]);
    let others: string[] = [];
    const seen: { unknown: OutcomeUnknown | null; same: boolean } = { unknown: null, same: false };
    const { result: value, ...copy } = await deps.accountWrite.withCopy(place.harness.id, async (ctx) => {
      for (const id of [ctx.writeAccount, ...ctx.members]) accounts.add(id);
      others = [...new Set(ctx.members)].filter((id) => id !== ctx.writeAccount);
      try {
        const made = await fn(ctx.writeAccount === place.harness.id ? place.harness : await account(ctx.writeAccount), place);
        seen.same = unchanged?.(made) === true;
        return made;
      } catch (e) {
        if (!(e instanceof OutcomeUnknown)) throw e;
        seen.unknown = e;
        return undefined as T;
      }
    }, unchanged === undefined ? written : { ...written, unchanged: () => (seen.same ? "nothing-newer" : false) });
    const { unknown } = seen;
    if (unknown === null && seen.same && !copy.wrote && !copy.overwrote) return { value, result: { ok: true, waiting: 0, held: false, changed: false, ...copyPart(copy) } };
    // Also an account that joined the stack while the change ran. One that left it is not in `reached`.
    const asked = [...new Set([...others, ...(copy.reached ?? [])])];
    if (unknown === null && asked.length > 0) await onOthers?.(asked, place, copy.reached ?? []);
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
    if (unknown !== null) {
      const notes = [
        others.length > 0 ? await leftOut?.(others) : undefined,
        copy.stacked && !copy.copied && copy.note !== undefined ? `If it was made: ${copy.note}` : undefined,
      ].filter((n): n is string => n !== undefined);
      throw notes.length === 0 ? unknown : new OutcomeUnknown(`${unknown.message} ${notes.join(" ")}`);
    }
    return { value, result: { ok: true, waiting: after.waiting, held: after.held, ...(seen.same ? { changed: true } : {}), ...copyPart(copy) } };
  }

  async function catalog(harness: Harness, cwd: string): Promise<{ installed: Obj[]; available: Obj[] }> {
    const { json } = await ask(harness, { args: ["plugin", "list", "--json", "--available"], cwd });
    if (!isObj(json) || !Array.isArray(json.installed) || !Array.isArray(json.available)) throw notUnderstood("the plugins");
    return { installed: rows(json.installed), available: rows(json.available) };
  }

  async function marketplaces(harness: Harness, cwd: string): Promise<Obj[]> {
    const { json } = await ask(harness, { args: ["plugin", "marketplace", "list", "--json"], cwd });
    if (!Array.isArray(json)) throw notUnderstood("the marketplaces");
    return rows(json);
  }

  /**
   * What is installed for the repository in `cwd` (null: for none) or for every one, and apart, what is installed for another
   * repository only: `claude` lists those too, and no action on them would work from here, but removing their marketplace takes
   * them along.
   */
  async function installedHere(list: Obj[], cwd: string | null, task: Place["task"]): Promise<{ here: Obj[]; elsewhere: Obj[] }> {
    const ofRepository = (r: Obj): boolean => r.scope === "local" || r.scope === "project";
    let isHere = (r: Obj): boolean => !ofRepository(r);
    if (cwd !== null && list.some(ofRepository)) {
      const repo = await deps.configRead.resolveRepoRoots(cwd, { known: true, taskId: task?.id });
      // Where git cannot say, what is not under the folder the task was made with stays apart, with its own folder named.
      const folders = isRepository(repo) ? [cwd, repo.top, repo.main] : [cwd, ...(repo === "unknown" && task ? [task.workdir] : [])];
      isHere = (r) => !ofRepository(r) || str(r.projectPath) === undefined || folders.some((p) => isInstalledIn(r, p));
    }
    return { here: list.filter(isHere), elsewhere: list.filter((r) => !isHere(r)) };
  }

  async function readOptions(harness: Harness, id: string, cwd: string): Promise<PluginOption[]> {
    const { json } = await ask(harness, { args: ["plugin", "configure", id, "--json"], cwd });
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
    // One of blanks alone is in every message: it says nothing about this one, and shows nothing.
    const repeats = secrets.some((s) => s.trim() !== "" && res.message.includes(s.trim()));
    // Stopped before it answered, the values may be saved: the change is then followed up as one that was made.
    if (outcomeUnknown(res)) throw new OutcomeUnknown(repeats ? "Claude Code did not say whether it took these values." : res.message);
    if (repeats) throw new ExtError("ext-claude-failed", "Claude Code did not take these values. Its message is not shown because it repeats a secret one.");
    throw failure(res);
  }

  /**
   * The accounts of `ids` that keep their secrets apart from `first` and from each other: accounts with one configuration folder
   * share its secure storage, so one is asked and written for all of them. `harness` is null for one that no longer exists.
   */
  async function apart(ids: readonly string[], first: Harness): Promise<{ harnessId: string; harness: Harness | null }[]> {
    const folderOf = (harness: Harness): string => folderKeyOf(claudeConfigDirFor(harness));
    const folders = new Set([folderOf(first)]);
    const out: { harnessId: string; harness: Harness | null }[] = [];
    for (const harnessId of new Set(ids)) {
      const harness = harnessId === first.id ? first : ((await deps.getHarness(harnessId).catch(() => null)) ?? null);
      const folder = harness && folderOf(harness);
      if (folder !== null && folders.has(folder)) continue;
      if (folder !== null) folders.add(folder);
      out.push({ harnessId, harness });
    }
    return out;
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
    // An update says whether there was something newer. Any other answer leaves that unknown, and the change counts as made.
    const outcome = (res: CliResult): unknown => (isObj(res.json) ? res.json.updateOutcome : undefined);
    // Switching writes the plugin's switch in the scope's settings; an update and an uninstall the install records and files too.
    const predict = (folders: string[]): AccountWriteOptions["predict"] =>
      command === "enable" ? pluginSwitch(at, id, true)
      : command === "disable" ? pluginSwitch(at, id, false)
      : command === "uninstall" ? together(pluginSwitch(at, id, undefined), withoutRecord(at, id, folders))
      : installRecord(at, id, folders);
    const record = marketplaceOf(id) === null ? [] : [keyIn(INSTALLED, `plugins.${id}`)];
    const files = command === "enable" || command === "disable" ? [] : [...PLUGIN_FILES, ...record];
    const { value, result } = await change(
      scope,
      async (harness, place) => must(harness, { args, cwd: await changeFolder(place, at) }, confirm),
      undefined,
      // `claude` 2.1.352 says `already_up_to_date`; a stub of an older one says `up_to_date`.
      (res) => command === "update" && (outcome(res) === "already_up_to_date" || outcome(res) === "up_to_date"),
      undefined,
      async (place) => {
        // Here too: a change that is refused is refused before anybody is asked about the stack's other accounts.
        await changeFolder(place, at);
        return pluginWrites(at, id, predict(await foldersOf(place, at)), files, command !== "update");
      },
    );
    return command === "update" && outcome(value) === "updated" ? { ...result, changed: true } : result;
  }

  return {
    async list(scope) {
      const place = await placeOf(scope);
      const cwd = await readFolder(place);
      const [plugins, markets] = await Promise.all([catalog(place.harness, cwd), marketplaces(place.harness, cwd)]);
      const { here, elsewhere } = await installedHere(plugins.installed, cwd === place.cwd ? cwd : null, place.task);
      return {
        context: { ...place.context, answeredBy: "files" },
        installed: here.flatMap((r) => (str(r.id) === undefined ? [] : [pluginRow(r, r.id as string)])),
        available: plugins.available.flatMap((r) => availableRow(r) ?? []),
        marketplaces: markets.flatMap((r) => marketplaceRow(r) ?? []),
        elsewhere: elsewhere.flatMap((r): PluginElsewhere[] => {
          const id = str(r.id);
          if (id === undefined) return [];
          // A repository's install with no folder still belongs to one; which one is not known.
          return [{ id, marketplace: marketplaceOf(id), scope: r.scope as ExtConfigScope, folder: shown(r.projectPath) ?? "" }];
        }),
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
      if (!told.ok && row === undefined) throw outcomeUnknown(told) ? unanswered(told) : failure(told);
      const market = markets.find((r) => r.name === marketplaceOf(id));
      const from = market === undefined ? null : sourceText(market);
      const own = isObj(offered?.source) ? sourceText(offered.source) : shown(offered?.source);
      const source = isBuiltIn(id) ? "Built in" : isObj(offered?.source) ? own : own && from ? `${from} (${own})` : from;
      const description = row === undefined ? undefined : (shown(row.description) ?? shown(row.summary));
      const answer: PluginDetailsResponse = {
        id,
        text: (told.ok && (told.text || told.message)) || (row ? describe(row, id) : id),
        source: source ?? null,
        ...(description === undefined ? {} : { description }),
      };
      return answer;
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
      }, undefined, undefined, undefined, async (place) => {
        await changeFolder(place, at);
        return pluginWrites(
          // An install switches the plugin on in its scope, and writes its install record and files on the account.
          at, plugin, together(pluginSwitch(at, plugin, true), installRecord(at, plugin, await foldersOf(place, at))),
          [...PLUGIN_FILES, ...(marketplaceOf(plugin) === null ? [] : [keyIn(INSTALLED, `plugins.${plugin}`)])], true,
        );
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
      const given = isObj(body) && body.values !== undefined ? body.values : {};
      const clear: unknown = isObj(body) ? (body.clear ?? []) : [];
      if (!isObj(given)) throw invalid("The values must be an object of options.");
      if (!Array.isArray(clear) || !clear.every((k): k is string => typeof k === "string")) throw invalid("clear must be a list of option names.");
      const keyText = (k: string): string => `"${cutTo(stripControls(k, false), 64)}"`;
      const both = clear.filter((key) => Object.hasOwn(given, key));
      if (both.length > 0) throw invalid(`An option cannot be set and cleared at once: ${both.map(keyText).join(", ")}.`);
      // Claude keeps an option left out as it is: a cleared one is sent as an empty value, which it stores in its place.
      const values = [
        ...Object.entries(given).map(([key, value]): [string, string] => [key, optionText(key, value)]),
        ...[...new Set(clear)].map((key): [string, string] => [key, ""]),
      ];
      if (values.length === 0) throw invalid("There is no option to change.");
      let sensitive: [string, string][] = [];
      let secrets: string[] = [];
      let notSaved: NonNullable<PluginOptionsSaveResponse["notSaved"]> = [];
      let stillNeeded: string[] = [];
      let first: Harness | undefined;
      const onFirst = async (harness: Harness, place: Place): Promise<void> => {
        first = harness;
        await saveOptions(harness, id, await readFolder(place), values, secrets);
      };
      /** The secret values an account has (`options`) that this save replaces or deletes there, as the question names them. Never with a value. */
      const ownSecrets = (harness: Harness, options: PluginOption[]): { label: string; row: StackReplacement }[] =>
        options.flatMap((o) => {
          const sent = o.sensitive && o.configured ? sensitive.find(([key]) => key === o.key) : undefined;
          if (!sent) return [];
          const text = `${o.label} of ${id}: a secret value is set there, and this ${sent[1] === "" ? "deletes" : "replaces"} it. Agetor cannot bring it back.`;
          return [{ label: o.label, row: { harnessId: harness.id, label: harness.label, kind: "setting", text } }];
        });
      /** Looks at the options and asks, before anything changes: an option there is not, and a secret another account has of its own. */
      const writes = async (place: Place): Promise<AccountWriteOptions> => {
        const { stack } = place.context;
        const source = stack && stack.writeAccount !== place.harness.id ? await account(stack.writeAccount) : place.harness;
        const cwd = await readFolder(place);
        const options = await readOptions(source, id, cwd);
        const unknown = values.map(([key]) => key).filter((key) => !options.some((o) => o.key === key));
        if (unknown.length > 0) throw invalid(`${id} has no option ${unknown.map(keyText).join(", ")}.`);
        sensitive = values.filter(([key]) => options.some((o) => o.key === key && o.sensitive));
        secrets = sensitive.map(([, value]) => value).filter((value) => value !== "");
        // The secrets of the other accounts were looked at, and asked about, for this first account. Another one has its own.
        const copy: AccountWriteOptions = {
          touched: ["settings.json"],
          refuses: async ({ writeAccount }) => {
            if (writeAccount !== source.id) throw new ExtError("ext-changed", "The stack’s first account is another one now. Nothing was saved; look at the options again.");
          },
        };
        stillNeeded = options.filter((o) => o.required && clear.includes(o.key)).map((o) => o.label);
        if (!stack || sensitive.length === 0) return copy;
        // One that cannot be looked at now is looked at again before anything is saved on it, and the answer then says so.
        const theirs = (await Promise.all((await apart(stack.members, source)).map(async ({ harness }) => (harness ? readOptions(harness, id, cwd).then((o) => ownSecrets(harness, o), () => []) : []))))
          .flat().map(({ row }) => row);
        if (theirs.length === 0) return copy;
        // One question with what the copy replaces there (`account-write.ts`): the first call only names these rows to it.
        try {
          assertReplacements(theirs, copy);
        } catch (e) {
          if (!(e instanceof ExtError) || e.code !== "ext-stack-replaces") throw e;
        }
        await deps.accountWrite.check(place.harness.id, copy);
        assertReplacements(theirs, copy);
        return copy;
      };
      // Claude keeps a sensitive value in the account's own secure storage, which the mirror never copies: a cleared one too.
      const onOthers = async (others: string[], place: Place, reached: readonly string[]): Promise<void> => {
        if (sensitive.length === 0) return;
        const cwd = await readFolder(place).catch(() => null);
        const LEFT_THE_STACK = "This account was not seen in the stack any more, so its secret values were left as they are.";
        const stillInStack = (id: string): Promise<boolean> =>
          deps.context({ harness: first!.id }).then(({ stack }) => stack?.writeAccount === first!.id && stack.members.includes(id), () => false);
        const save = async (harness: Harness): Promise<string | null> => {
          if (cwd === null) return "Agetor could not save the values on this account.";
          let options: PluginOption[];
          try {
            options = await readOptions(harness, id, cwd);
          } catch (err) {
            const said = err instanceof ExtError ? err.message : "";
            return ["Agetor could not tell whether this account has secret values of its own for this plugin, so it saved nothing on it.", said && (said.startsWith("Claude Code ") ? said : `Claude Code said: ${said}`)]
              .filter(Boolean).join(" ");
          }
          // Set there since the question, or never asked about.
          const kept = ownSecrets(harness, options).filter(({ row }) => !isAccepted(row)).map(({ label }) => label);
          if (kept.length > 0) return `This account has a secret value of its own for ${kept.join(", ")}, and nobody agreed to replace it. Nothing was saved on it.`;
          // Another version of the plugin can have the option as a plain one, which Claude writes into `settings.json`.
          const plain = options.filter((o) => !o.sensitive && sensitive.some(([key]) => key === o.key));
          const here = sensitive.filter(([key]) => !plain.some((o) => o.key === key));
          // It can have left the stack while it waited for its turn and its options were read.
          if (!(await stillInStack(harness.id))) return LEFT_THE_STACK;
          if (here.length > 0) await saveOptions(harness, id, cwd, here, secrets);
          return plain.length === 0 ? null
            : `This account’s version of the plugin keeps ${plain.map((o) => o.label).join(", ")} in plain text in its settings file, so Agetor did not change ${plain.length === 1 ? "it" : "them"} there.`;
        };
        const answers = await Promise.all((await apart(others, first!)).map(async ({ harnessId, harness }) => {
          const label = harness?.label ?? harnessId;
          let message: string | null;
          try {
            message = !harness ? "That account no longer exists."
              // One that left the stack got no copy for that reason.
              : !reached.includes(harnessId) ? ((await stillInStack(harnessId)) ? "The change was not copied to this account, so its secret values were left as they are." : LEFT_THE_STACK)
              : await deps.lockAccount(harnessId, () => save(harness));
          } catch (err) {
            message = err instanceof ExtError ? err.message : "Agetor could not save the values on this account.";
          }
          return message === null ? [] : [{ harnessId, label, message }];
        }));
        notSaved = answers.flat();
      };
      // Not seen to end, the save is not made on the other accounts: they would then hold values the first may not have.
      const leftOut = async (others: string[]): Promise<string | undefined> => {
        if (sensitive.length === 0) return undefined;
        // An account that keeps its secrets where the first one does has whatever that one has.
        const labels = (await apart(others, first!)).map(({ harnessId, harness }) => harness?.label ?? harnessId);
        if (labels.length === 0) return undefined;
        const named = `The stack's other accounts (${labels.join(", ")})`;
        return secrets.length > 0
          ? `${named} were not given the secret values. Save them again to give them these values.`
          : `${named} still have the secret values you cleared. Clear them again to clear them there too.`;
      };
      // The values that are not secret go in the account's `settings.json` (`pluginConfigs`).
      const { result } = await change(scope, onFirst, onOthers, undefined, leftOut, writes);
      const note = stillNeeded.length === 0
        ? undefined
        : `${id} needs ${stillNeeded.map((l) => `"${l}"`).join(", ")} to work. Set ${stillNeeded.length === 1 ? "it" : "them"} again before you use it.`;
      return withNote({ ...result, ...(notSaved.length === 0 ? {} : { notSaved }) }, note);
    },

    async addMarketplace(scope, body) {
      const source = sourceArgument(body.source);
      const at = scopeArgument(body.scope);
      // Its name is in the marketplace's own catalog, which only `claude` reads: no key can be predicted, and the gate after the
      // change names a backup's own marketplace of that name.
      const { value, result } = await change(scope, async (harness, place) => {
        const { json } = await must(harness, { args: ["plugin", "marketplace", "add", source, "--scope", at, "--json"], cwd: await changeFolder(place, at) });
        return (isObj(json) ? str(json.marketplace) : undefined) ?? null;
      }, undefined, undefined, undefined, async (place) => {
        await changeFolder(place, at);
        return { touched: [...MARKETPLACE_FILES, ...(at === "user" ? ["settings.json"] : [])] };
      });
      return { ...result, name: value };
    },

    async removeMarketplace(scope, marketplace) {
      const name = argument(marketplace, "The marketplace");
      // Claude takes it out of the settings it sees from the working folder. From another one than the repository that declares
      // it, the answer is "ok" and the declaration stays.
      // It goes from the account's settings and records with the switches and records of its plugins, which `claude` uninstalls
      // along with it.
      const forget = (doc: Obj): Obj => {
        let out = withEntry(doc, "extraKnownMarketplaces", name, undefined);
        for (const plugin of Object.keys(isObj(doc.enabledPlugins) ? doc.enabledPlugins : {})) {
          if (marketplaceOf(plugin) === name) out = withEntry(out, "enabledPlugins", plugin, undefined);
        }
        return out;
      };
      const uninstall = (doc: Obj): Obj => {
        const gone = Object.keys(isObj(doc.plugins) ? doc.plugins : {}).filter((plugin) => marketplaceOf(plugin) === name);
        return gone.reduce((out, plugin) => withEntry(out, "plugins", plugin, undefined), doc);
      };
      const unlist = (doc: Obj): Obj => Object.fromEntries(Object.entries(doc).filter(([known]) => known !== name));
      const { value, result } = await change(scope, async (harness, place) => {
        const cwd = await readFolder(place);
        const { message } = await must(harness, { args: ["plugin", "marketplace", "remove", name, "--json"], cwd });
        return { everywhere: cwd === place.cwd, said: saidBesides(message) };
      }, undefined, undefined, undefined, {
        predict: { "settings.json": forget, [INSTALLED]: uninstall, [KNOWN]: unlist },
        touched: [...MARKETPLACE_FILES, ...PLUGIN_FILES, keyIn(KNOWN, name)],
      });
      // What Claude says it also did (the plugins it uninstalled with it, wherever they were installed) is passed on as it said
      // it, a paragraph of its own whatever line breaks Claude put in it.
      const notes = [
        value.said,
        value.everywhere ? undefined : "A repository that declares this marketplace in its own settings still does. Remove it there from a task in that repository.",
      ].filter((n): n is string => n !== undefined);
      return withNote(result, notes.length === 0 ? undefined : notes.join("\n\n"));
    },

    async updateMarketplace(scope, marketplace) {
      const name = argument(marketplace, "The marketplace");
      const { result } = await change(scope, async (harness, place) =>
        must(harness, { args: ["plugin", "marketplace", "update", name, "--json"], cwd: await changeFolder(place, "user") }),
      undefined, undefined, undefined, { touched: [...MARKETPLACE_FILES, keyIn(KNOWN, name)] });
      return result;
    },
  };
}
