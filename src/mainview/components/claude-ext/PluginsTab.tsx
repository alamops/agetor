/**
 * The manager's Plugins tab (docs/plans/claude-mcp-plugins-parity.md §3.13, §3.15): what is installed, what can be, and the
 * marketplaces both come from.
 *
 * `createPluginsController` is the tab without React: it makes every change, holds what its dialogs show and says how each
 * change ended. It goes on when the tab is gone (another tab, a closed window), and a result then comes as a toast.
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { toast as realToast } from "sonner";
import { Button } from "@/components/ui/button";
import { useConfirm, type ConfirmOptions } from "@/components/ui/confirm";
import { Notice } from "@/components/ui/notice";
import { Switch } from "@/components/ui/switch";
import { ClaudeExtApiError, api as realApi } from "@/lib/api";
import {
  claudeExtHeldOf,
  claudeExtJobOf,
  claudeExtScopeKey,
  dismissClaudeExtJob,
  getClaudeExtState,
  isClaudeExtBusy,
  isClaudeExtDeclined,
  openClaudeExt,
  runClaudeExtAction,
  useClaudeExt,
  useClaudeExtRead,
  type ClaudeExtHeldChange,
  type ClaudeExtIntent,
  type ClaudeExtReadState,
  type ClaudeExtState,
  type ClaudeExtTabProps,
} from "@/lib/claude-ext-store";
import { CONVERSATION_COST_NOTE, PROJECT_ACCESS_NOTE, allowedScopes, intentConfirm, managerButtonTitle } from "@/lib/claude-ext-view";
import type {
  AvailablePluginRow,
  CacheImpact,
  ExtChangeResult,
  ExtConfigScope,
  ExtReply,
  ExtScope,
  Overview,
  PluginElsewhere,
  PluginInstallResponse,
  PluginOptionsSaveResponse,
  PluginOptionValue,
  PluginRow,
  PluginsResponse,
  SessionApplyRequest,
} from "../../../shared/claude-ext.ts";
import { escapeCapped, escapeControlChars } from "../../../shared/terminal-text.ts";
import { MarketplacesSection, type MarketplaceBusy } from "./MarketplacesSection.tsx";
import { PluginInstallConfirm, afterTurnText, type PluginCommand, type PluginContents } from "./PluginInstallConfirm.tsx";
import { PluginOptionsForm, type PluginOptionsState } from "./PluginOptionsForm.tsx";
import { APPLY_KEY, changeToast, ExactText, freeText, readErrorText, RELOAD_KEY, toastFailure, type ChangeSubject } from "./common.tsx";
import { FOCUS_HOME } from "./focus-home.ts";
import { ExtTextField } from "./fields.tsx";

export type PluginsTabProps = ClaudeExtTabProps;

/* ── Keys and words ─────────────────────────────────────────────────────── */

const ROW_VERBS = ["update", "enable", "disable", "uninstall"] as const;
type RowVerb = (typeof ROW_VERBS)[number];

/** Names an action for `isClaudeExtBusy`. A plugin can be installed for the account and for the repository, so a row has a scope. */
const rowKey = (verb: RowVerb, row: Pick<PluginRow, "id" | "scope">): string => `${verb}:${row.scope}:${row.id}`;
const installKey = (id: string): string => `install:${id}`;
const optionsKey = (id: string): string => `options:${id}`;
const marketplaceKey = (verb: "update" | "remove", name: string): string => `marketplace-${verb}:${name}`;
const MARKETPLACE_ADD_KEY = "marketplace-add";

const PROGRESS: Record<RowVerb, string> = { update: "Updating…", enable: "Switching on…", disable: "Switching off…", uninstall: "Uninstalling…" };

/** A name inside a sentence: whole in the row's tooltip, cut here. */
const named = (name: string): string => `“${escapeCapped(name, 80)}”`;
/** "The plugin “notes@acme”", for a change whose outcome nobody knows. */
const pluginSubject = (id: string, done: string): ChangeSubject => ({ what: `The plugin ${named(id)}`, done });
const marketplaceSubject = (name: string, done: string): ChangeSubject => ({ what: `The marketplace ${named(name)}`, done });
/** The plugin's name in its id, which is `<name>@<marketplace>`. */
const nameOf = (id: string): string => (id.lastIndexOf("@") > 0 ? id.slice(0, id.lastIndexOf("@")) : id);

/** Where a row is installed, when that is not simply the account. */
const PLACE: Record<PluginRow["scope"], string | null> = {
  user: null,
  local: "This repository, only you",
  project: "This repository, shared",
  managed: "Set by your organization",
};

/** Ends a row's accessible names: a plugin installed in two places is two rows with the same name. */
const PLACE_NAME: Record<PluginRow["scope"], string> = {
  user: "all my projects",
  local: "only me, this repository",
  project: "shared with the project",
  managed: "set by your organization",
};

/**
 * The title of an update. Claude says whether there was anything newer only sometimes, and "Updated" is said only when it did.
 * `what` starts as it would inside a sentence.
 */
export function updateTitle(what: string, changed: boolean | undefined): string {
  if (changed === true) return `Updated ${what}`;
  const subject = what.charAt(0).toUpperCase() + what.slice(1);
  if (changed === false) return `${subject} is up to date. Nothing was changed.`;
  return `Looked for an update of ${what}. Claude Code did not say whether there was one.`;
}

/** How a change that was made is told: what is left to do or to know comes with it, and stays until it is closed. */
export function changeTold(result: ExtChangeResult & Pick<PluginOptionsSaveResponse, "notSaved">): { kind: "success" | "warning"; description?: string } {
  const told = changeToast(result);
  const parts = [told.description].filter((p) => p !== undefined);
  if (result.notSaved?.length) {
    const left = result.notSaved.map((a) => `${named(a.label)} (${freeText(a.message)})`).join(", ");
    parts.push(`The secret values were not changed on every account: ${left}. To change them there too, save the options again.`);
  }
  return { kind: told.kind === "warning" || result.notSaved?.length ? "warning" : "success", ...(parts.length === 0 ? {} : { description: parts.join("\n") }) };
}

/* ── The controller ─────────────────────────────────────────────────────── */

export type PluginsDialog =
  | {
      kind: "install" | "update";
      id: string;
      /** Where it was asked for; null until then. */
      scope: ExtConfigScope | null;
      contents: PluginContents | null;
      command: PluginCommand | null;
      /** What the last try failed with; null when it did not. */
      error: unknown;
    }
  | { kind: "options"; id: string; options: PluginOptionsState; error: unknown };

type OptionsDialog = Extract<PluginsDialog, { kind: "options" }>;
type CommandDialog = Exclude<PluginsDialog, OptionsDialog>;

export interface PluginsUiState {
  dialog: PluginsDialog | null;
  source: string;
  /** What the last marketplace was refused with; null when it was not. */
  addError: unknown;
}

type Api = Pick<
  typeof realApi,
  | "installClaudeExtPlugin" | "getClaudeExtPluginDetails" | "updateClaudeExtPlugin" | "enableClaudeExtPlugin" | "disableClaudeExtPlugin"
  | "uninstallClaudeExtPlugin" | "getClaudeExtPluginOptions" | "saveClaudeExtPluginOptions" | "addClaudeExtMarketplace"
  | "removeClaudeExtMarketplace" | "updateClaudeExtMarketplace" | "reloadClaudeExt" | "applyClaudeExtChanges" | "revealPath"
>;

export type PluginsToast = Pick<typeof realToast, "success" | "warning" | "error">;
type ToastOptions = NonNullable<Parameters<PluginsToast["error"]>[1]>;

export interface PluginsDeps {
  scope: ExtScope;
  /** The form that adds a marketplace is drawn now: without the list, or in a list that can only be read, there is none. */
  formShown: () => boolean;
  api?: Api;
  toast?: PluginsToast;
}

type Outcome<T> = { result: T } | { error: unknown };

export type PluginsController = ReturnType<typeof createPluginsController>;

export function createPluginsController({ scope, formShown, api = realApi, toast = realToast }: PluginsDeps) {
  let state: PluginsUiState = { dialog: null, source: "", addError: null };
  const listeners = new Set<() => void>();
  /** Somebody looks at `state`. */
  let attached = false;
  /** The read of the dialog that is open. */
  let reading: AbortController | null = null;

  function set(patch: Partial<PluginsUiState>): void {
    state = { ...state, ...patch };
    for (const fn of [...listeners]) fn();
  }

  const busy = (key: string): boolean => isClaudeExtBusy(getClaudeExtState(), scope, key);

  // -- changes and how they are told -------------------------------------------

  /** `subject` names what was changed, for when nobody knows whether it was. */
  const failed = (title: string, error: unknown, subject: ChangeSubject): void =>
    toastFailure(title, error, { toast, reveal: (path) => api.revealPath({ path }) }, subject);

  function made(title: string, result: ExtChangeResult, options: ToastOptions = {}): void {
    const { kind, description } = changeTold(result);
    toast[kind](title, {
      // Claude's own lines can be several paragraphs.
      ...(description === undefined ? {} : { description: <span className="whitespace-pre-line break-words">{description}</span> }),
      ...(kind === "warning" ? { duration: Infinity } : {}),
      ...options,
    });
  }

  /**
   * Null: the user answered "Cancel" when asked about what the stack's other accounts would lose. Nothing was changed, and that
   * is not told. A change the session holds is kept by the store, with what it would cost (`claudeExtHeldOf`).
   */
  async function change<T extends ExtChangeResult>(key: string, run: () => Promise<ExtReply<T>>): Promise<Outcome<T> | null> {
    let outcome: Outcome<T> | null;
    try {
      outcome = { result: await runClaudeExtAction<T>({ scope, key, run }) };
    } catch (error) {
      outcome = isClaudeExtDeclined(error) ? null : { error };
    }
    // It is told by the caller, now: nobody has to find it in the store.
    const job = claudeExtJobOf(getClaudeExtState(), scope, key);
    if (job) dismissClaudeExtJob(job.id);
    return outcome;
  }

  // -- the dialogs --------------------------------------------------------------

  /**
   * The dialog, while it is open for this install of the plugin, or this update of it in that place (null: any). A plugin can be
   * installed in two places, and each has its own Update, so what is asked or answered about one never lands in the question of
   * the other. An install has one dialog, whatever place it is tried in: the place it shows is the last one tried.
   */
  function commandDialog(kind: CommandDialog["kind"], id: string, at: ExtConfigScope | null): CommandDialog | null {
    const d = state.dialog;
    if (!attached || d === null || d.kind === "options" || d.kind !== kind || d.id !== id) return null;
    return kind === "install" || at === null || d.scope === null || d.scope === at ? d : null;
  }
  function optionsDialog(id: string): OptionsDialog | null {
    const d = state.dialog;
    return attached && d?.kind === "options" && d.id === id ? d : null;
  }

  /** A look that belongs to the dialog: a newer dialog or its closing ends it. Null: it was ended. */
  async function look<T>(key: string, read: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T> | null> {
    reading?.abort();
    const mine = new AbortController();
    reading = mine;
    let outcome: Outcome<T>;
    try {
      // A closed or newer dialog drops it while it still waits for its turn. Once it is sent, the lane's signal ends its request:
      // the lane aborts it when it gives the look up, and when `mine` (its owner) is aborted.
      const run = (lane?: AbortSignal): Promise<ExtReply<T>> => read(lane ?? mine.signal) as Promise<ExtReply<T>>;
      outcome = { result: await runClaudeExtAction<T>({ scope, key, readOnly: true, signal: mine.signal, run }) };
    } catch (error) {
      outcome = { error };
    }
    return reading === mine ? outcome : null;
  }

  async function readContents(id: string): Promise<void> {
    const open = commandDialog("install", id, null);
    if (!open) return;
    set({ dialog: { ...open, contents: { state: "loading" } } });
    const read = await look(`details:${id}`, (signal) => api.getClaudeExtPluginDetails(scope, id, { signal }));
    const now = commandDialog("install", id, null);
    if (!read || !now) return;
    if ("error" in read) return set({ dialog: { ...now, contents: { state: "failed", error: readErrorText(read.error) } } });
    const { text, source, description } = read.result;
    set({ dialog: { ...now, contents: { state: "ready", text, source, ...(description === undefined ? {} : { description }) } } });
  }

  async function readOptions(id: string): Promise<void> {
    if (!optionsDialog(id)) return;
    set({ dialog: { kind: "options", id, options: { state: "loading" }, error: null } });
    const read = await look(`read-options:${id}`, (signal) => api.getClaudeExtPluginOptions(scope, id, { signal }));
    const now = optionsDialog(id);
    if (!read || !now) return;
    set({ dialog: { ...now, options: "error" in read ? { state: "failed", error: readErrorText(read.error) } : { state: "ready", options: read.result.options } } });
  }

  function show(dialog: PluginsDialog | null): void {
    reading?.abort();
    reading = null;
    set({ dialog });
  }

  function openInstall(id: string): void {
    show({ kind: "install", id, scope: null, contents: { state: "loading" }, command: null, error: null });
    void readContents(id);
  }

  function openOptions(id: string): void {
    show({ kind: "options", id, options: { state: "loading" }, error: null });
    void readOptions(id);
  }

  /** The command is asked about in the dialog it belongs to. Nothing opens over what the user does now: then a toast offers it. */
  function askCommand(kind: CommandDialog["kind"], id: string, at: ExtConfigScope, command: PluginCommand, mayOpen: boolean): void {
    const open = commandDialog(kind, id, at);
    const asked: CommandDialog = { kind, id, scope: at, contents: null, command, error: null };
    if (open) return set({ dialog: { ...open, scope: at, command, error: null } });
    if (mayOpen && attached && state.dialog === null) return show(asked);
    toast.warning(`${named(id)} wants to run a command first`, {
      description: "Nothing has run. Read the command, then decide.",
      duration: Infinity,
      action: {
        label: "Review",
        onClick(e) {
          if (!attached) openClaudeExt({ scope, tab: "plugins", ...(kind === "install" ? { intent: "install", argument: id } : { focus: id }) });
          else if (state.dialog === null) show(asked);
          // Another dialog is open, maybe with something typed: it stays, and so does the toast.
          else e.preventDefault();
        },
      },
    });
  }

  async function installOrUpdate(kind: CommandDialog["kind"], id: string, at: ExtConfigScope, accept: string | undefined): Promise<void> {
    const key = kind === "install" ? installKey(id) : rowKey("update", { id, scope: at });
    if (busy(key)) return;
    // Its place is the one tried now, before the change: the answer is matched to the dialog by it.
    const asked = commandDialog(kind, id, at);
    if (asked) set({ dialog: { ...asked, scope: at, error: null } });
    const accepted = accept === undefined ? {} : { acceptCommand: accept };
    const done: Outcome<ExtChangeResult | PluginInstallResponse> | null = kind === "install"
      ? await change(key, () => api.installClaudeExtPlugin(scope, { plugin: id, scope: at, ...accepted }))
      : await change(key, () => api.updateClaudeExtPlugin(scope, id, { scope: at, ...accepted }));
    if (!done) return;
    const open = commandDialog(kind, id, at);

    if ("error" in done) {
      const command = done.error instanceof ClaudeExtApiError ? done.error.extra("ext-confirm-command") : null;
      if (command) askCommand(kind, id, at, { command: command.command, hash: command.hash, message: command.error }, asked === null);
      else if (open) set({ dialog: { ...open, error: done.error } });
      else failed(`Couldn't ${kind} ${named(id)}`, done.error, pluginSubject(id, kind === "install" ? "installed" : "updated"));
      return;
    }
    if (open) show(null);
    const { result } = done;
    if (!("needsOptions" in result) || !result.needsOptions) return made(kind === "install" ? `Installed ${named(id)}` : updateTitle(named(id), result.changed), result);
    const installed = result.id;
    // It was in front of the user until now, so its options come next. Else they are offered.
    if (open) openOptions(installed);
    made(`Installed ${named(installed)}. It has options that need a value.`, result, open ? {} : {
      duration: Infinity,
      action: {
        label: "Set options",
        onClick(e) {
          if (!attached) openClaudeExt({ scope, tab: "plugins", focus: installed });
          else if (state.dialog === null) openOptions(installed);
          else e.preventDefault();
        },
      },
    });
  }

  // -- what the tab calls ---------------------------------------------------------

  return {
    get: (): PluginsUiState => state,
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    /** The tab is there, until the returned function is called. */
    attach(): () => void {
      attached = true;
      return () => {
        attached = false;
        reading?.abort();
        reading = null;
      };
    },

    openInstall,
    openOptions,
    closeDialog: () => show(null),
    readAgain(): void {
      const d = state.dialog;
      if (d?.kind === "install") void readContents(d.id);
      if (d?.kind === "options") void readOptions(d.id);
    },

    /** The user read what the plugin is and where it goes. */
    async install(at: ExtConfigScope): Promise<void> {
      if (state.dialog?.kind === "install") await installOrUpdate("install", state.dialog.id, at, undefined);
    },
    /** The user read the command that has this hash. */
    async acceptCommand(hash: string): Promise<void> {
      const d = state.dialog;
      if (d === null || d.kind === "options" || d.scope === null || d.command?.hash !== hash) return;
      await installOrUpdate(d.kind, d.id, d.scope, hash);
    },
    async act(verb: RowVerb, row: Pick<PluginRow, "id" | "scope">): Promise<void> {
      const { id, scope: at } = row;
      if (at === "managed" || busy(rowKey(verb, row))) return;
      if (verb === "update") return installOrUpdate("update", id, at, undefined);
      const call = { enable: api.enableClaudeExtPlugin, disable: api.disableClaudeExtPlugin, uninstall: api.uninstallClaudeExtPlugin }[verb];
      const done = await change(rowKey(verb, row), () => call(scope, id, { scope: at }));
      if (!done) return;
      const words = {
        enable: { made: "Switched on", failed: "switch on", done: "switched on" },
        disable: { made: "Switched off", failed: "switch off", done: "switched off" },
        uninstall: { made: "Uninstalled", failed: "uninstall", done: "uninstalled" },
      }[verb];
      if ("error" in done) failed(`Couldn't ${words.failed} ${named(id)}`, done.error, pluginSubject(id, words.done));
      else made(`${words.made} ${named(id)}`, done.result);
    },
    /** `clear`: saved options to take away, secret ones included. */
    async saveOptions(values: Record<string, PluginOptionValue>, clear: readonly string[] = []): Promise<void> {
      if (state.dialog?.kind !== "options" || busy(optionsKey(state.dialog.id))) return;
      const { id } = state.dialog;
      set({ dialog: { ...state.dialog, error: null } });
      const body = { values, ...(clear.length === 0 ? {} : { clear: [...clear] }) };
      const done = await change<PluginOptionsSaveResponse>(optionsKey(id), () => api.saveClaudeExtPluginOptions(scope, id, body));
      if (!done) return;
      const open = optionsDialog(id);
      if ("error" in done) {
        if (open) set({ dialog: { ...open, error: done.error } });
        else failed(`Couldn't save the options of ${named(id)}`, done.error, { what: `The options of ${named(id)}`, done: "saved" });
        return;
      }
      if (open) show(null);
      made(`Saved the options of ${named(id)}`, done.result);
    },

    setSource: (source: string): void => set({ source, addError: null }),
    /** `from`: the form shows its own failure beside the field. A slash command has no form the user looks at. */
    async addMarketplace(source: string, at: ExtConfigScope, from: "form" | "command"): Promise<void> {
      if (busy(MARKETPLACE_ADD_KEY)) {
        // The form waits by itself.
        if (from === "command") toast.warning(`The marketplace ${named(source)} was not added`, { description: "Another one is being added. Try again when that is done." });
        return;
      }
      set({ addError: null });
      const done = await change(MARKETPLACE_ADD_KEY, () => api.addClaudeExtMarketplace(scope, { source, scope: at }));
      if (!done) return;
      if ("error" in done) {
        if (from === "form" && attached && formShown()) set({ addError: done.error });
        else failed(`Couldn't add the marketplace ${named(source)}`, done.error, marketplaceSubject(source, "added"));
        return;
      }
      if (state.source.trim() === source) set({ source: "" });
      made(`Added the marketplace ${named(done.result.name ?? source)}`, done.result);
    },
    async marketplace(verb: "update" | "remove", name: string): Promise<void> {
      const key = marketplaceKey(verb, name);
      if (busy(key)) return;
      const done = await change(key, () => (verb === "update" ? api.updateClaudeExtMarketplace(scope, name) : api.removeClaudeExtMarketplace(scope, name)));
      if (!done) return;
      if ("error" in done) failed(`Couldn't ${verb} the marketplace ${named(name)}`, done.error, marketplaceSubject(name, verb === "update" ? "updated" : "removed"));
      // A removal's note is what Claude says it also did: the plugins it uninstalled with it, wherever they were.
      else made(verb === "update" ? updateTitle(`the marketplace ${named(name)}`, done.result.changed) : `Removed the marketplace ${named(name)}`, done.result);
    },

    async reload(): Promise<void> {
      if (busy(RELOAD_KEY)) return;
      const done = await change(RELOAD_KEY, () => api.reloadClaudeExt(scope));
      if (!done) return;
      if ("result" in done) {
        const errors = done.result.errorCount;
        if (errors === 0) made("Reloaded plugins, skills and MCP servers", done.result);
        else toast.warning(`Reloaded, with ${errors} ${errors === 1 ? "error" : "errors"}`, { description: "A plugin that did not load says why in this list.", duration: Infinity });
        return;
      }
      const held = done.error instanceof ClaudeExtApiError && done.error.code === "ext-held";
      // The tab shows the choice itself.
      if (!(held && attached)) failed("Couldn't reload", done.error, { what: "Plugins, skills and MCP servers", done: "reloaded" });
    },
    async apply(mode: SessionApplyRequest["mode"]): Promise<void> {
      if (!("task" in scope) || busy(APPLY_KEY)) return;
      const done = await change(APPLY_KEY, () => api.applyClaudeExtChanges(scope.task, mode));
      if (!done) return;
      if ("error" in done) {
        return failed("Couldn't apply the waiting changes", done.error, { what: "The waiting changes", done: mode === "now" ? "applied in this session" : "left to the next session" });
      }
      if (done.result.held) return;
      made(mode === "now" ? "Applied in this session" : "The waiting changes are left to the next session", done.result);
    },
  };
}

/* ── What is shown ──────────────────────────────────────────────────────── */

const LOADED_AT_ONCE = 50;

/** Every word of the query, in any order, somewhere in what the row says about itself. */
export function matchesPlugin(row: Pick<AvailablePluginRow, "id" | "name" | "marketplace" | "description" | "category">, query: string): boolean {
  const text = [row.id, row.name, row.marketplace, row.description, row.category].filter(Boolean).join("\n").toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** The plugins a user may have meant, one row for each: the one with that id, else every one with that name. */
export function findPlugins<T extends { id: string; name: string }>(rows: readonly T[], asked: string): T[] {
  const exact = rows.find((r) => r.id === asked);
  if (exact) return [exact];
  const same = rows.filter((r) => [r.name, r.id.slice(0, Math.max(0, r.id.lastIndexOf("@")))].some((n) => n.toLowerCase() === asked.toLowerCase()));
  return same.filter((r, i) => same.findIndex((s) => s.id === r.id) === i);
}

/**
 * How many changes wait for the user's choice. The overview counts; the store keeps a held change from the answer of the change
 * itself until an overview read after it says that nothing waits.
 */
export function heldChanges(overview: Overview | null, held: ClaudeExtHeldChange | null): number {
  if (overview && overview.waitingChanges > 0) return overview.waitingChanges;
  return held === null ? 0 : 1;
}

/**
 * What the Available list offers: the marketplaces' plugins, and those installed for another repository only, which `claude`
 * lists as installed and so not as available. Each can be installed here.
 */
export function catalogOf(data: Pick<PluginsResponse, "available" | "installed" | "elsewhere">): AvailablePluginRow[] {
  const known = new Set([...data.available, ...data.installed].map((r) => r.id));
  const away = data.elsewhere.filter((e, i) => !known.has(e.id) && data.elsewhere.findIndex((o) => o.id === e.id) === i);
  return [...data.available, ...away.map((e) => ({ id: e.id, name: nameOf(e.id), marketplace: e.marketplace }))];
}

const few = (list: readonly string[]): string => `${list.slice(0, 3).join(", ")}${list.length > 3 ? ` and ${list.length - 3} more` : ""}`;
const folderText = (folder: string): string => (folder === "" ? "a repository whose folder Claude Code does not name" : escapeCapped(folder, 160));

/**
 * What removing a marketplace takes with it, and what it leaves: Claude uninstalls every plugin that came from it, also those
 * of other repositories. `inRepository`: it runs in the task's folder.
 */
export function removeMarketplaceText(name: string, installed: readonly PluginRow[], elsewhere: readonly PluginElsewhere[], inRepository: boolean): string {
  const here = [...new Set(installed.filter((p) => p.marketplace === name).map((p) => named(p.name)))];
  const away = [...new Set(elsewhere.filter((p) => p.marketplace === name).map((p) => `${named(nameOf(p.id))} in ${folderText(p.folder)}`))];
  const gone = here.length + away.length === 0
    ? "Nothing that is installed comes from it."
    : [
        "Every plugin installed from it is uninstalled too, with its saved options, secrets and data.",
        here.length > 0 ? `Here: ${few(here)}.` : null,
        away.length > 0 ? `For other repositories: ${few(away)}.` : null,
      ].filter((p) => p !== null).join(" ");
  return `${gone} ${inRepository
    ? "It is removed from every place this task sees, this repository’s shared settings file included."
    : "If a repository declares it too, remove it from a task in that repository."}`;
}

export interface PluginsViewProps {
  scope: ExtScope;
  overview: Overview | null;
  read: Pick<ClaudeExtReadState<PluginsResponse>, "data" | "error" | "loading">;
  ext: ClaudeExtState;
  ui: PluginsUiState;
  query: string;
  /** Why the search holds what a slash command named. */
  note: string | null;
  onQuery: (query: string) => void;
  onReload: () => void;
  onInstall: (id: string) => void;
  onAct: (verb: RowVerb, row: PluginRow) => void;
  onOptions: (id: string) => void;
  onSource: (source: string) => void;
  onAddMarketplace: (source: string, scope: ExtConfigScope) => void;
  onMarketplace: (verb: "update" | "remove", name: string) => void;
  onApply: (mode: SessionApplyRequest["mode"]) => void;
}

/** The tab without its dialogs. */
export function PluginsView(p: PluginsViewProps) {
  const { data } = p.read;
  const [limit, setLimit] = useState(LOADED_AT_ONCE);
  const isBusy = (key: string): boolean => isClaudeExtBusy(p.ext, p.scope, key);
  const readOnly = p.overview?.supported === false;
  const heldNow = claudeExtHeldOf(p.ext, p.scope);
  const held = "task" in p.scope && !readOnly ? heldChanges(p.overview, heldNow) : 0;

  const query = p.query.trim();
  const ids = new Set(data?.installed.map((r) => r.id));
  const offered = (data ? catalogOf(data) : []).filter((r) => !ids.has(r.id));
  const installed = (data?.installed ?? []).filter((r) => matchesPlugin(r, query));
  const available = offered.filter((r) => matchesPlugin(r, query));
  const access = data ? PROJECT_ACCESS_NOTE[data.context.project] : null;

  return (
    <div data-testid="claude-ext-plugins" className="min-w-0 space-y-4">
      {readOnly ? <Notice tone="warning" data-testid="claude-ext-plugins-unsupported">{managerButtonTitle(p.overview)}. Until then this list can only be read.</Notice> : null}
      {held > 0 ? (
        <HeldNotice count={held} impact={heldNow?.impact} turnOpen={data?.context.turnOpen ?? false} busy={isBusy(APPLY_KEY)} onApply={p.onApply} />
      ) : null}
      {isBusy(RELOAD_KEY) ? <p role="status" className="text-xs text-muted-foreground" data-testid="claude-ext-plugins-reloading">Reloading plugins, skills and MCP servers…</p> : null}
      <Installing ext={p.ext} scope={p.scope} />
      {p.read.error != null ? (
        <Notice
          tone={data ? "warning" : "danger"}
          data-testid="claude-ext-plugins-error"
          className="break-words"
          action={<Button type="button" size="sm" variant="ghost" onClick={p.onReload} data-testid="claude-ext-plugins-retry">Try again</Button>}
        >
          {data ? <p>The list below may be old: it could not be read again.</p> : <p>The plugins could not be read.</p>}
          <p className="whitespace-pre-line">{readErrorText(p.read.error)}</p>
        </Notice>
      ) : null}
      {p.read.loading ? (
        <div role="status" data-testid="claude-ext-plugins-loading" className="space-y-2">
          <span className="text-xs text-muted-foreground">Asking Claude Code for its plugins…</span>
          {[0, 1, 2].map((i) => <div key={i} aria-hidden className="h-12 animate-pulse rounded-md bg-muted/50" />)}
        </div>
      ) : null}
      {p.note ? <Notice role="status" data-testid="claude-ext-plugins-note" className="break-words">{p.note}</Notice> : null}
      {data ? (
        <>
          <ExtTextField type="search" hideLabel label="Search plugins" placeholder="Search installed and available plugins" value={p.query} onChange={p.onQuery} testId="claude-ext-plugins-search" />
          {data.context.turnOpen ? (
            <p className="text-xs text-muted-foreground" data-testid="claude-ext-plugins-busy">{afterTurnText("What you change now", data.context.hasConversation)}</p>
          ) : null}
          {access ? <p className="text-xs text-muted-foreground">{access}</p> : null}
          <List title="Installed" testId="claude-ext-plugins-installed" count={installed.length} empty={query && data.installed.length > 0 ? "No installed plugin matches your search." : "No plugin is installed."}>
            {installed.map((row) => (
              <InstalledRow key={`${row.scope} ${row.id}`} row={row} busy={ROW_VERBS.find((v) => isBusy(rowKey(v, row))) ?? null} saving={isBusy(optionsKey(row.id))} readOnly={readOnly} onAct={p.onAct} onOptions={p.onOptions} />
            ))}
          </List>
          <List
            title="Available"
            testId="claude-ext-plugins-available"
            count={available.length}
            empty={offered.length > 0 ? "No available plugin matches your search." : data.marketplaces.length === 0 ? "Add a marketplace below to find plugins." : "Your marketplaces offer nothing that is not installed."}
          >
            {available.slice(0, limit).map((row) => (
              <AvailableRow key={row.id} row={row} elsewhere={data.elsewhere.filter((e) => e.id === row.id)} busy={isBusy(installKey(row.id))} readOnly={readOnly} onInstall={p.onInstall} />
            ))}
          </List>
          {available.length > limit ? (
            <Button type="button" size="sm" variant="outline" onClick={() => setLimit((n) => n + LOADED_AT_ONCE)} data-testid="claude-ext-plugins-more">
              Show more ({available.length - limit} left)
            </Button>
          ) : null}
          <MarketplacesSection
            marketplaces={data.marketplaces}
            allowed={allowedScopes(data.context)}
            readOnly={readOnly}
            busyOf={(name): MarketplaceBusy => (["update", "remove"] as const).find((v) => isBusy(marketplaceKey(v, name))) ?? null}
            source={p.ui.source}
            onSourceChange={p.onSource}
            adding={isBusy(MARKETPLACE_ADD_KEY)}
            addError={p.ui.addError}
            onAdd={p.onAddMarketplace}
            onUpdate={(name) => p.onMarketplace("update", name)}
            onRemove={(name) => p.onMarketplace("remove", name)}
          />
        </>
      ) : null}
    </div>
  );
}

/**
 * `impact` is what Claude said taking the held reload would do: it is about Apply now, which takes every waiting change at once,
 * not about one of them.
 */
function HeldNotice({ count, impact, turnOpen, busy, onApply }: { count: number; impact?: CacheImpact; turnOpen: boolean; busy: boolean; onApply: PluginsViewProps["onApply"] }) {
  const names = (list: string[]): string => list.map(named).join(", ");
  return (
    <Notice tone="warning" role="status" data-testid="claude-ext-plugins-held" className="break-words">
      <p className="font-medium">{count === 1 ? "A change waits" : `${count} changes wait`} for you in this session</p>
      <p>{CONVERSATION_COST_NOTE}</p>
      {impact && impact.serversAdded.length > 0 ? <p>Apply now starts the servers {names(impact.serversAdded)}.</p> : null}
      {impact && impact.serversRemoved.length > 0 ? <p>Apply now stops the servers {names(impact.serversRemoved)}.</p> : null}
      {impact?.lspToolChange ? <p>Apply now changes the language server tools: {escapeCapped(impact.lspToolChange, 200)}</p> : null}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="button" size="sm" blocked={busy || turnOpen} onClick={() => onApply("now")} data-testid="claude-ext-plugins-apply-now">{busy ? "Applying…" : "Apply now"}</Button>
        <Button type="button" size="sm" variant="outline" blocked={busy} onClick={() => onApply("next-session")} data-testid="claude-ext-plugins-apply-next">From the next session</Button>
        {turnOpen ? <span className="text-2xs">Claude is working. You can apply this when its turn ends.</span> : null}
      </div>
    </Notice>
  );
}

/** Installs that run, also of a plugin no list shows and after the dialog was closed. */
function Installing({ ext, scope }: { ext: ClaudeExtState; scope: ExtScope }) {
  const prefix = installKey("");
  const mine = claudeExtScopeKey(scope);
  const running = [...ext.jobs.values()].filter((j) => j.state === "running" && j.key.startsWith(prefix) && claudeExtScopeKey(j.scope) === mine);
  if (running.length === 0) return null;
  return (
    <div role="status" data-testid="claude-ext-plugins-installing" className="space-y-1 text-xs text-muted-foreground">
      {running.map((j) => <p key={j.id} className="break-words">Installing {named(j.key.slice(prefix.length))}…</p>)}
    </div>
  );
}

function List({ title, testId, count, empty, children }: { title: string; testId: string; count: number; empty: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} data-testid={testId} className="space-y-2">
      <h3 className="text-sm font-medium">{title} <span className="font-normal text-muted-foreground">{count}</span></h3>
      {count === 0 ? <p className="text-xs text-muted-foreground">{empty}</p> : <ul className="divide-y divide-border/60 rounded-md border border-border">{children}</ul>}
    </section>
  );
}

function About({ row, place }: { row: Pick<AvailablePluginRow, "id" | "name" | "description" | "category"> & { version?: string | null }; place: string | null }) {
  const id = escapeControlChars(row.id);
  const description = row.description && escapeControlChars(row.description, true);
  const facts = [row.version && escapeControlChars(row.version), row.category && escapeControlChars(row.category), place].filter(Boolean).join(" · ");
  return (
    <>
      <p className="truncate text-xs font-medium" title={id}>{escapeControlChars(row.name)}</p>
      <p className="truncate font-mono text-2xs text-muted-foreground" title={id}>{id}</p>
      {description ? <p className="line-clamp-2 break-words text-2xs text-muted-foreground" title={description}>{description}</p> : null}
      {facts ? <p className="truncate text-2xs text-muted-foreground" title={facts}>{facts}</p> : null}
    </>
  );
}

/** " from acme", for a control's name; nothing when Claude did not say which marketplace. */
const fromMarketplace = (marketplace: string | null, word = ""): string => (marketplace ? ` from ${word}${escapeControlChars(marketplace)}` : "");

const rowDomId = (row: Pick<PluginRow, "id" | "scope">): string => `claude-ext-plugin-${row.scope}-${row.id}`;

/**
 * `busy` lasts until the list was read again after the change (the store keeps it so), so a switched row is never offered in its
 * old state as if nothing were under way.
 */
function InstalledRow({ row, busy, saving, readOnly, onAct, onOptions }: { row: PluginRow; busy: RowVerb | null; saving: boolean; readOnly: boolean } & Pick<PluginsViewProps, "onAct" | "onOptions">) {
  // Two marketplaces can offer a plugin of the same name, and one plugin can be installed in two places.
  const name = `${escapeControlChars(row.name)}${fromMarketplace(row.marketplace)} (${PLACE_NAME[row.scope]})`;
  const can = (action: PluginRow["actions"][number]): boolean => !readOnly && row.actions.includes(action);
  const off = busy !== null;
  return (
    <li id={rowDomId(row)} {...FOCUS_HOME} aria-busy={off || saving || undefined} data-testid={`claude-ext-plugins-row-${row.id}`} data-scope={row.scope} data-enabled={row.enabled} className="flex flex-wrap items-center gap-2 p-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <div className="min-w-0 flex-1 basis-56">
        <About row={row} place={PLACE[row.scope]} />
        {row.error ? <p className="line-clamp-4 break-words text-2xs text-danger" title={escapeControlChars(row.error, true)} data-testid="claude-ext-plugins-row-error">It did not load: {escapeControlChars(row.error, true)}</p> : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        {busy || saving ? <span role="status" className="px-1 text-2xs text-muted-foreground">{busy ? PROGRESS[busy] : "Saving options…"}</span> : null}
        {can("options") ? <Button type="button" size="sm" variant="ghost" blocked={off || saving} aria-label={`Options of ${name}`} onClick={() => onOptions(row.id)} data-testid={`claude-ext-plugins-options-${row.id}`}>Options</Button> : null}
        {can("update") ? <Button type="button" size="sm" variant="ghost" blocked={off} aria-label={`Update ${name}`} onClick={() => onAct("update", row)} data-testid={`claude-ext-plugins-update-${row.id}`}>Update</Button> : null}
        {can("uninstall") ? <Button type="button" size="sm" variant="ghost" blocked={off} aria-label={`Uninstall ${name}`} onClick={() => onAct("uninstall", row)} data-testid={`claude-ext-plugins-uninstall-${row.id}`}>Uninstall</Button> : null}
        {can(row.enabled ? "disable" : "enable") ? (
          <Switch checked={row.enabled} blocked={off} aria-label={`Use ${name}`} onCheckedChange={(on) => onAct(on ? "enable" : "disable", row)} data-testid={`claude-ext-plugins-switch-${row.id}`} />
        ) : (
          <span className="px-1 text-2xs text-muted-foreground">{row.enabled ? "On" : "Off"}{row.scope === "managed" ? ". It cannot be changed here." : ""}</span>
        )}
      </div>
    </li>
  );
}

function AvailableRow({ row, elsewhere, busy, readOnly, onInstall }: { row: AvailablePluginRow; elsewhere: readonly PluginElsewhere[]; busy: boolean; readOnly: boolean; onInstall: (id: string) => void }) {
  const away = elsewhere.length === 0 ? null : elsewhere.length === 1 ? `Installed for another repository: ${folderText(elsewhere[0]!.folder)}` : `Installed for ${elsewhere.length} other repositories`;
  return (
    <li {...FOCUS_HOME} data-testid={`claude-ext-plugins-available-${row.id}`} className="flex flex-wrap items-center gap-2 p-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      <div className="min-w-0 flex-1 basis-56">
        <About row={row} place={null} />
        {away ? <p className="break-words text-2xs text-muted-foreground" data-testid={`claude-ext-plugins-elsewhere-${row.id}`}>{away}</p> : null}
      </div>
      {readOnly ? null : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          blocked={busy}
          // Two marketplaces can offer a plugin of the same name.
          aria-label={`Install ${escapeControlChars(row.name)}${fromMarketplace(row.marketplace, "the marketplace ")}`}
          onClick={() => onInstall(row.id)}
          data-testid={`claude-ext-plugins-install-${row.id}`}
        >
          {busy ? "Installing…" : "Install…"}
        </Button>
      )}
    </li>
  );
}

/* ── What is asked first ────────────────────────────────────────────────── */

export interface PluginsAskDeps {
  confirm: (o: ConfirmOptions) => Promise<boolean>;
  controller: Pick<PluginsController, "act" | "addMarketplace" | "marketplace" | "openInstall" | "reload" | "setSource">;
  data: PluginsResponse | null;
  /** Fills in the search. `note` says why it is asked to choose. */
  search: (query: string, note?: string) => void;
  scrollTo: (row: PluginRow) => void;
}

/** The changes a question comes before, and what a slash command asked for. */
export function pluginsAsk({ confirm, controller, data, search, scrollTo }: PluginsAskDeps) {
  const context = data?.context ?? null;

  async function addMarketplace(source: string, at: ExtConfigScope, from: "form" | "command"): Promise<void> {
    const text = intentConfirm({ kind: "marketplace-add", argument: source }, context);
    if (!text) return;
    const ok = await confirm({
      title: text.title,
      confirmLabel: text.confirmLabel,
      description: (
        <div className="space-y-2">
          <ExactText text={source} label="The marketplace’s address" strict testId="claude-ext-plugins-marketplace-address" />
          <p className="break-words">{text.description}</p>
          {at === "project" ? <p>It is written to this repository’s shared settings file.</p> : null}
        </div>
      ),
    });
    if (ok) await controller.addMarketplace(source, at, from);
  }

  const several = (name: string): string => `More than one plugin is called ${named(name)}. Choose the one you mean: each shows its marketplace.`;

  return {
    addMarketplace: (source: string, at: ExtConfigScope): Promise<void> => addMarketplace(source, at, "form"),

    async act(verb: RowVerb, row: PluginRow): Promise<void> {
      if (verb === "uninstall") {
        const ok = await confirm({
          title: `Uninstall ${named(row.name)}?`,
          description: (
            <p className="break-words">
              Its MCP servers, hooks and skills are gone with it.{" "}
              {row.scope === "project" ? "It is taken out of this repository’s shared settings file." : row.scope === "local" ? "It is uninstalled for this repository only." : "It is uninstalled in every project of this account."}
            </p>
          ),
          confirmLabel: "Uninstall",
          variant: "destructive",
        });
        if (!ok) return;
      }
      await controller.act(verb, row);
    },

    async marketplace(verb: "update" | "remove", name: string): Promise<void> {
      if (verb === "remove") {
        const ok = await confirm({
          title: `Remove the marketplace ${named(name)}?`,
          description: <p className="break-words">{removeMarketplaceText(name, data?.installed ?? [], data?.elsewhere ?? [], context?.project === "listed")}</p>,
          confirmLabel: "Remove",
          variant: "destructive",
        });
        if (!ok) return;
      }
      await controller.marketplace(verb, name);
    },

    /** Shows what was asked for. Nothing is done before the user confirms it. */
    async take(asked: ClaudeExtIntent): Promise<void> {
      const argument = asked.argument?.trim();
      const focus = asked.focus?.trim();
      if (asked.kind === "install" && argument) {
        const meant = findPlugins([...(data ? catalogOf(data) : []), ...(data?.installed ?? [])], argument);
        // Claude would pick one of them by itself, so a name alone is installed only when it is known to mean one plugin.
        if (meant.length > 1) search(argument, several(argument));
        else if (data === null && argument.lastIndexOf("@") <= 0) {
          search(argument, `The list could not be read, so Agetor cannot tell which plugin ${named(argument)} is. Try again, or name its marketplace too, as in name@marketplace.`);
        } else controller.openInstall(meant[0]?.id ?? argument);
      } else if (asked.kind === "marketplace-add" && argument) {
        controller.setSource(argument);
        await addMarketplace(argument, "user", "command");
      } else if (asked.kind === "reload") {
        const text = intentConfirm(asked, context);
        if (text && (await confirm(text))) await controller.reload();
      } else if (focus) {
        const [row, other] = findPlugins(data?.installed ?? [], focus);
        if (row && !other) {
          search("");
          scrollTo(row);
        } else if (other) search(focus, several(focus));
        // One that is not installed is looked for: it may be among the available ones.
        else search(focus);
      }
    },
  };
}

/* ── The tab ────────────────────────────────────────────────────────────── */

export function PluginsTab({ scope, overview, intent, onIntentDone }: PluginsTabProps) {
  const confirm = useConfirm();
  const read = useClaudeExtRead(scope, "plugins", realApi.listClaudeExtPlugins);
  const ext = useClaudeExt();
  const scopeKey = claudeExtScopeKey(scope);
  // `scopeKey` stands for `scope`, which can be a new object on every render.
  const formShown = useRef(false);
  const controller = useMemo(() => createPluginsController({ scope, formShown: () => formShown.current }), [scopeKey]);
  useEffect(() => controller.attach(), [controller]);
  const ui = useSyncExternalStore(controller.subscribe, controller.get, controller.get);
  const { data } = read;
  formShown.current = data !== null && overview?.supported !== false;
  const context = data?.context ?? null;
  const [{ query, note }, setSearch] = useState<{ query: string; note: string | null }>({ query: "", note: null });
  const search = (query: string, note: string | null = null): void => setSearch({ query, note });
  const [scrollTo, setScrollTo] = useState<string | null>(null);

  const ask = pluginsAsk({ confirm, controller, data, search, scrollTo: (row) => setScrollTo(rowDomId(row)) });

  // Waits for the list: it has the plugin that was meant, and says whether a turn is open.
  const ready = !read.loading;
  useEffect(() => {
    if (!intent || (!ready && overview?.supported !== false)) return;
    onIntentDone();
    if (overview?.supported !== false) void ask.take(intent);
  }, [intent, ready]);

  useEffect(() => {
    if (scrollTo === null) return;
    const row = document.getElementById(scrollTo);
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
    setScrollTo(null);
  }, [scrollTo]);

  const d = ui.dialog;
  return (
    <>
      <PluginsView
        scope={scope}
        overview={overview}
        read={read}
        ext={ext}
        ui={ui}
        query={query}
        note={note}
        onQuery={(typed) => search(typed)}
        onReload={() => void read.reload()}
        onInstall={(id) => {
          // The one that was meant is chosen.
          search(query);
          controller.openInstall(id);
        }}
        onAct={(verb, row) => void ask.act(verb, row)}
        onOptions={controller.openOptions}
        onSource={controller.setSource}
        onAddMarketplace={(source, at) => void ask.addMarketplace(source, at)}
        onMarketplace={(verb, name) => void ask.marketplace(verb, name)}
        onApply={(mode) => void controller.apply(mode)}
      />
      {d !== null && d.kind !== "options" ? (
        <PluginInstallConfirm
          // An update is asked about per place; an install gets its place while its dialog is open.
          key={d.kind === "update" ? `update ${d.scope ?? ""} ${d.id}` : `install ${d.id}`}
          kind={d.kind}
          id={d.id}
          context={context}
          allowed={allowedScopes(context)}
          contents={d.contents}
          command={d.command}
          scope={d.scope}
          installed={data?.installed.some((r) => r.id === d.id) ?? false}
          busy={isClaudeExtBusy(ext, scope, d.kind === "install" ? installKey(d.id) : rowKey("update", { id: d.id, scope: d.scope ?? "user" }))}
          error={d.error}
          onInstall={(at) => void controller.install(at)}
          onAccept={(hash) => void controller.acceptCommand(hash)}
          onReadAgain={controller.readAgain}
          onClose={controller.closeDialog}
        />
      ) : null}
      {d?.kind === "options" ? (
        <PluginOptionsForm
          key={`options ${d.id}`}
          id={d.id}
          options={d.options}
          saving={isClaudeExtBusy(ext, scope, optionsKey(d.id))}
          error={d.error}
          onSave={(values, clear) => void controller.saveOptions(values, clear)}
          onReadAgain={controller.readAgain}
          onClose={controller.closeDialog}
        />
      ) : null}
    </>
  );
}
