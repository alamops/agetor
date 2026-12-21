/**
 * The Hooks tab of the Claude extensions manager (docs/plans/claude-mcp-plugins-parity.md §3.10). Hooks of the settings files are
 * listed from the files and changed there; a session adds the hooks of plugins and of managed settings, read-only, and the
 * events this `claude` knows.
 *
 * A row leaves here with its header values and the secrets of its address masked. An edit names its hook by that masked row, so
 * the stored one is looked up again here and goes to `settings-edit.ts` whole, which compares it once more as it writes.
 */

import { isDeepStrictEqual } from "node:util";
import {
  HOOK_EVENT_CATALOG,
  MaskedValueError,
  mergeMaskedHook,
  redactHookConfig,
  redactUrl,
  type ExtSettingsResult,
  type HookAddRequest,
  type HookEntry,
  type HookEventInfo,
  type HookRemoveRequest,
  type HookRow,
  type HooksOpResult,
  type HooksResponse,
  type HookUpdateRequest,
} from "../../shared/claude-ext.ts";
import { byPrecedence, isObject, makeSettingsTab, member, otherSource, unreadSource, type SettingsPlace, type SettingsTabDeps } from "./rules.ts";
import { ExtError, type ExtScope, type SettingsTarget } from "./types.ts";

type Json = Record<string, unknown>;

export interface Hooks {
  list(scope: ExtScope): Promise<HooksResponse>;
  add(scope: ExtScope, a: HookAddRequest): Promise<ExtSettingsResult>;
  update(scope: ExtScope, a: HookUpdateRequest): Promise<ExtSettingsResult>;
  remove(scope: ExtScope, a: HookRemoveRequest): Promise<ExtSettingsResult>;
}

const invalid = (message: string): ExtError => new ExtError("invalid", message);
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** What a (redacted) hook runs, on one line. Pass it redacted: the text is shown. */
export function hookText(config: Json): string {
  switch (config.type) {
    case "prompt":
    case "agent":
      return oneLine(str(config.prompt));
    case "http":
      return oneLine(str(config.url));
    case "mcp_tool":
      return oneLine(`${str(config.server)} ${str(config.tool)}`);
    default: {
      const args = Array.isArray(config.args) ? config.args.filter((a) => typeof a === "string") : [];
      return oneLine([str(config.command) || str(config.prompt) || str(config.url), ...args].join(" "));
    }
  }
}

/** Every hook of a settings file, as stored. `editable` false: its matcher is not text, so an edit could not name it. */
function hooksOf(json: Json | null): (HookEntry & { editable: boolean })[] {
  const hooks = member(json, "hooks");
  if (!isObject(hooks)) return [];
  return Object.entries(hooks).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups.filter(isObject) : []).flatMap((group) => {
      const matcher = group.matcher ?? "";
      return (Array.isArray(group.hooks) ? group.hooks.filter(isObject) : []).map((config) => ({
        event,
        matcher: str(matcher),
        config,
        editable: typeof matcher === "string",
      }));
    }));
}

/** The fields without which Claude cannot run a hook of a type. A type not named here is left to Claude. */
const NEEDED: Record<string, readonly string[]> = {
  command: ["command"],
  prompt: ["prompt"],
  agent: ["prompt"],
  http: ["url"],
  mcp_tool: ["server", "tool"],
};

/** A hook from a request, built from its three fields alone. */
function entryOf(value: unknown, what: string): HookEntry {
  if (!isObject(value) || !isObject(value.config)) throw invalid(`${what} is missing`);
  const { event, matcher = "", config } = value;
  if (typeof event !== "string" || event.trim() === "") throw invalid("The hook's event is missing");
  if (typeof matcher !== "string") throw invalid("The hook's matcher must be text");
  return { event, matcher, config };
}

/** The config to store: what was sent back masked gets its stored value, and a mask with nothing behind it is refused. */
function configToStore(stored: Json, sent: Json): Json {
  let config: Json;
  try {
    config = mergeMaskedHook(stored, sent);
  } catch (e) {
    if (e instanceof MaskedValueError) throw invalid(e.message);
    throw e;
  }
  const type = str(config.type);
  for (const field of Object.hasOwn(NEEDED, type) ? NEEDED[type]! : []) {
    if (str(config[field]).trim() === "") throw invalid(`A hook of type ${type} needs a ${field}`);
  }
  return config;
}

/** The events a session offers; null when it gives no usable list. */
function catalogOf(answer: HooksOpResult | undefined): HookEventInfo[] | null {
  const given = Array.isArray(answer?.eventCatalog) ? answer.eventCatalog.filter((e) => isObject(e) && str(e.name) !== "") : [];
  return given.length > 0 ? given.map((e) => ({ name: e.name, summary: str(e.summary), supportsMatcher: e.supportsMatcher !== false })) : null;
}

/**
 * How many of the organization's hooks still run while hooks are switched off, or null when that is not known or not asked
 * (hooks are on). Claude's `disableAllHooks` in the user's or a repository's file leaves the hooks of managed settings running;
 * only the one in managed settings stops them all.
 */
export function managedHooksRunning(policy: HooksOpResult["policy"], allDisabled: boolean): number | null {
  if (!allDisabled) return null;
  if (policy?.disabledByPolicy === true) return 0;
  // The count comes from the session's managed settings, which do not depend on whether that session runs its own hooks.
  const count = policy?.policyHookCount;
  return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : null;
}

export function makeHooks(deps: SettingsTabDeps): Hooks {
  const tab = makeSettingsTab(deps);
  const askHooks = (scope: ExtScope) => tab.ask<HooksOpResult>(scope, "hooks", (r) => Array.isArray(r?.hooks));

  /** A hook under an event Claude does not know would never run. Which ones it knows depends on the installed version, so it is asked. */
  async function checkEvent(scope: ExtScope, event: string): Promise<void> {
    const known = catalogOf((await askHooks(scope))?.answer) ?? HOOK_EVENT_CATALOG;
    if (!known.some((e) => e.name === event)) throw invalid(`Claude has no hook event called ${JSON.stringify(event.slice(0, 60))}`);
  }

  /** The stored hook a masked row stands for. */
  async function storedHook(at: SettingsPlace, target: SettingsTarget, shown: HookEntry): Promise<HookEntry> {
    // `own` is read as it is: a backup account's own entry is changed in its own file.
    const { json, path } = await deps.settings.read(target.kind === "user" ? { kind: "user", harnessId: at.writeAccount } : target);
    if (json === null) {
      throw new ExtError("ext-settings-unparsable", `Agetor did not change ${path}: it is not valid JSON. Fix it by hand, then try again.`, { path });
    }
    const here = hooksOf(json).filter((h) => h.editable && h.event === shown.event && h.matcher === shown.matcher);
    if (here.length === 0) throw new ExtError("not-found", `That hook is not in ${path}`);
    const [first, ...alike] = here.filter((h) => isDeepStrictEqual(redactHookConfig(h.config), shown.config));
    if (!first) throw new ExtError("ext-changed", `That hook is not what ${path} holds now. Look at it again before you change it.`);
    if (alike.some((h) => !isDeepStrictEqual(h.config, first.config))) {
      throw invalid(`${path} holds two hooks that differ only in a hidden value, so Agetor cannot tell which one is meant. Edit the file by hand.`);
    }
    return { event: first.event, matcher: first.matcher, config: first.config };
  }

  return {
    async list(scope) {
      const at = await tab.place(scope);
      const [{ files, problems }, asked] = await Promise.all([tab.read(at), askHooks(scope)]);
      const hooks: HookRow[] = files.flatMap((f) =>
        hooksOf(f.json).map(({ event, matcher, config: stored, editable }) => {
          const config = redactHookConfig(stored);
          return {
            event,
            matcher,
            config,
            source: f.source,
            sourceLabel: f.label,
            path: f.path,
            type: str(config.type) || "command",
            text: hookText(config),
            actions: f.editable && editable ? ["edit", "remove"] : [],
          };
        }));
      for (const h of asked?.answer.hooks ?? []) {
        if (!isObject(h)) continue;
        const from = otherSource(h.source) ?? unreadSource(files, h.source);
        if (!from) continue;
        const type = str(h.type) || "command";
        const text = str(h.commandText) || str(h.displayText);
        hooks.push({
          event: str(h.event),
          matcher: str(h.matcher),
          config: isObject(h.editable?.config) ? redactHookConfig(h.editable.config) : { type },
          source: from.source,
          sourceLabel: str(h.pluginName) ? `Plugin ${h.pluginName}` : from.label,
          path: from.path,
          type,
          text: oneLine(type === "http" ? redactUrl(text) : text),
          actions: [],
        });
      }

      // The file that wins says it, of those the asked account's session reads. A helper session is started with its hooks
      // switched off, so only the task's own session can say whether they are.
      const switches = byPrecedence(files.filter((f) => f.sessionSource !== null)).map((f) => member(f.json, "disableAllHooks"));
      const inFiles = switches.find((v) => typeof v === "boolean") === true;
      const policy = asked?.answer.policy;
      const allDisabled = policy?.disabledByPolicy === true || ((asked?.kind === "live" ? policy?.allDisabled : undefined) ?? inFiles);

      const answer: HooksResponse = {
        context: { ...at.context, answeredBy: asked?.kind ?? "files" },
        hooks,
        events: catalogOf(asked?.answer) ?? [...HOOK_EVENT_CATALOG],
        allDisabled,
        managedStillRun: managedHooksRunning(policy, allDisabled),
        policyOnly: policy?.managedOnly === true ? "managed" : policy?.pluginOnly === true ? "plugins" : null,
        problems,
      };
      return answer;
    },

    async add(scope, { scope: to, ...request }) {
      const given = entryOf(request, "The hook");
      const entry = { ...given, config: configToStore({}, given.config) };
      const at = await tab.place(scope);
      const target = tab.target(at, to, "add");
      await checkEvent(scope, entry.event);
      return tab.edit(at, target, { kind: "hook-add", entry });
    },

    async update(scope, a) {
      const shown = entryOf(a.expect, "The hook to change");
      const sent = entryOf(a.next, "The hook");
      const at = await tab.place(scope);
      const target = tab.target(at, a.source);
      // An event this `claude` does not know stays editable where it already is.
      if (sent.event !== shown.event) await checkEvent(scope, sent.event);
      const expect = await storedHook(at, target, shown);
      return tab.edit(at, target, { kind: "hook-update", expect, next: { ...sent, config: configToStore(expect.config, sent.config) } });
    },

    async remove(scope, a) {
      const shown = entryOf(a.expect, "The hook to remove");
      const at = await tab.place(scope);
      const target = tab.target(at, a.source);
      return tab.edit(at, target, { kind: "hook-remove", expect: await storedHook(at, target, shown) });
    },
  };
}
