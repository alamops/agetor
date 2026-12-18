/**
 * The Permissions tab of the Claude extensions manager: allow, ask and deny rules and extra folders
 * (docs/plans/claude-mcp-plugins-parity.md §3.10), and what the Hooks tab (`hooks.ts`) shares with it: which settings files a
 * scope has, reading them, and an edit's answer.
 *
 * What is stored always comes from the files. A session names neither the file of an entry (it calls the worktree's and the main
 * checkout's local file the same, F20, and gives a folder the wrong source, F16) nor an edit younger than 1 to 3 seconds (F19).
 * It adds what no settings file here holds, such as managed rules, and its description of each rule. Every write goes through
 * `settings-edit.ts`.
 *
 * The files are the ones Claude reads for the session's working folder (`worktreePath ?? workdir`): the project's file in that
 * folder, and the local one where Claude keeps it (`settingsFoldersOf`). A backup account of a stack also shows what only its own
 * file holds, which the next copy from the first account would replace (or, in safe mode, every entry of its file).
 */

import { isDeepStrictEqual } from "node:util";
import type {
  ExtConfigScope,
  ExtContext,
  ExtFileProblem,
  ExtSettingsResult,
  FolderAddRequest,
  FolderRemoveRequest,
  FolderRow,
  RuleAddRequest,
  RuleBehavior,
  RuleRemoveRequest,
  RuleRow,
  RulesOpResult,
  RulesResponse,
  SettingsSource,
  SettingsTargetKind,
} from "../../shared/claude-ext.ts";
import type { Harness, Task } from "../../shared/types.ts";
import { claudeConfigDirFor } from "../harness-config-root.ts";
import { settingsLayers } from "./config-read.ts";
import {
  accountFolderError,
  claudeAccountFolders,
  isAccountSettingsFolder,
  projectSettingsFile,
  realSettingsFoldersDeps,
  settingsFoldersOf,
  userSettingsFile,
  type SettingsFolders,
} from "./settings-files.ts";
import {
  ExtError,
  type AfterChange,
  type ConfigRead,
  type ExtScope,
  type ExtSession,
  type ExtSessions,
  type SettingsEdit,
  type SettingsEditOp,
  type SettingsTarget,
} from "./types.ts";

export interface SettingsTabDeps {
  settings: SettingsEdit;
  sessions: Pick<ExtSessions, "get" | "live">;
  resolveRepoRoots: ConfigRead["resolveRepoRoots"];
  getTask(id: string): Promise<Pick<Task, "workdir" | "worktreePath"> | null | undefined>;
  /** `harnesses.getByIdOrKind`. */
  getHarness(id: string): Promise<Harness | null | undefined>;
  afterChange: AfterChange;
  /**
   * Who is asked and what is offered there; `project` and `scopes` decide here too. It starts no session, and throws `ExtError`
   * for a scope that is not a Claude one. `answeredBy` is set again by each list.
   */
  context(scope: ExtScope): Promise<ExtContext>;
  /** Tests only: where Claude reads the settings of a folder (`settingsFoldersOf`). `worktree`: the folder is a task's worktree. */
  settingsFolders?(folder: string, worktree: boolean, taskId?: string): Promise<SettingsFolders>;
  /** Tests only: where Claude accounts keep their settings (`claudeAccountFolders`). */
  accountFolders?(): Promise<string[]>;
}

type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
/** An own member only: an event called `constructor` never reaches the prototype. */
export const member = (o: unknown, key: string): unknown => (isObject(o) && Object.hasOwn(o, key) ? o[key] : undefined);
const texts = (v: unknown): string[] => [...new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])];

const invalid = (message: string): ExtError => new ExtError("invalid", message);

/* ── Where a scope's settings are ───────────────────────────────────────── */

const LABELS: Record<SettingsTargetKind, string> = {
  user: "All my projects",
  own: "Only this account",
  local: "Only me, this repository",
  "local-worktree": "Only me, this worktree",
  project: "Shared with the project",
};
/** The `local-worktree` file of a task that runs in a sub-folder of its checkout, not in a worktree. */
const OWN_FOLDER_LABEL = "Only me, this folder";

/** Claude's names for the three files it reads. It has one name for both local files. */
type FileSource = "userSettings" | "projectSettings" | "localSettings";
const FILE_SOURCE: Record<SettingsTargetKind, FileSource> = {
  user: "userSettings",
  own: "userSettings",
  local: "localSettings",
  "local-worktree": "localSettings",
  project: "projectSettings",
};

export interface SettingsPlace {
  scope: ExtScope;
  context: ExtContext;
  /** The account whose `settings.json` an edit changes: the first of a stack. */
  writeAccount: string;
  /**
   * Null when there is no project to offer. `top`: the session's working folder, whose `.claude/settings.json` is the project's
   * file. `local`: where Claude keeps "Only me", null when it could not be told. `ownLocal`: the working folder's own local file,
   * which Claude also reads when it keeps "Only me" in the main checkout; else null. `workdir`: the task's folder. `accounts`: those
   * of the three whose `.claude` is where a Claude account keeps its own settings (a task in the home folder): not this project's
   * to show or change. `inWorktree`: the session runs in the task's worktree (always its top level), so the working folder's own
   * file is the worktree's; otherwise it is the file of a sub-folder of the checkout.
   */
  folders: { top: string; local: string | null; ownLocal: string | null; workdir: string; accounts: string[]; inWorktree: boolean } | null;
}

export interface SettingsFileRead {
  source: SettingsTargetKind | "session";
  label: string;
  path: string;
  /** What the asked account's session calls this file; null for one it does not read. */
  sessionSource: FileSource | null;
  editable: boolean;
  /** Null when it could not be read: it is in `problems`, unless where it is could not be told (`located`). */
  json: Json | null;
  /** False: where Claude keeps this file could not be told, and `path` only names the likeliest place. */
  located?: false;
}

export interface SettingsTab {
  place(scope: ExtScope): Promise<SettingsPlace>;
  read(place: SettingsPlace): Promise<{ files: SettingsFileRead[]; problems: ExtFileProblem[] }>;
  /** The session's answer, or null when there is none: the files are then the whole list. */
  ask<T>(scope: ExtScope, op: "rules" | "hooks", valid: (answer: T) => boolean): Promise<{ answer: T; kind: ExtSession["kind"] } | null>;
  /** The file an edit of `kind` changes. `add`: only a scope something can be added to. */
  target(place: SettingsPlace, kind: SettingsTargetKind, add?: "add"): SettingsTarget;
  edit(place: SettingsPlace, target: SettingsTarget, op: SettingsEditOp): Promise<ExtSettingsResult>;
}

/** The working folder's own local file, when Claude reads it besides the one it keeps "Only me" in; else null. */
function ownLocalOf(folders: NonNullable<SettingsPlace["folders"]>): string | null {
  if (folders.local !== null) return folders.ownLocal;
  // Where Claude keeps it is not known, and the working folder's own file is read either way. The task's folder has the row of the unknown one.
  return folders.top !== folders.workdir ? folders.top : null;
}

export function makeSettingsTab(deps: SettingsTabDeps): SettingsTab {
  const foldersOf = deps.settingsFolders
    ?? ((folder: string, worktree: boolean, taskId?: string) => settingsFoldersOf(folder, worktree, realSettingsFoldersDeps((cwd) => deps.resolveRepoRoots(cwd, { known: true, taskId }))));

  async function place(scope: ExtScope): Promise<SettingsPlace> {
    const found = await deps.context(scope);
    const writeAccount = found.stack?.writeAccount ?? found.harnessId;
    if (found.project !== "listed" || !("task" in scope)) return { scope, context: found, writeAccount, folders: null };
    const task = await deps.getTask(scope.task);
    if (!task) throw new ExtError("not-found", "That task no longer exists");
    // The session runs there, and Claude finds the project's file and the local one from there.
    const folder = task.worktreePath ?? task.workdir;
    const where = await foldersOf(folder, task.worktreePath !== null, scope.task);
    const context: ExtContext = where.localInWorktree ? { ...found, localInWorktree: true } : found;
    const accounts = await (deps.accountFolders ?? claudeAccountFolders)();
    const candidates = [...new Set([where.project, where.local, where.ownLocal].filter((f): f is string => f !== null))];
    // One that could not be looked at is listed: the edit itself checks again, and refuses what it cannot tell.
    const owned = await Promise.all(candidates.map(async (f) => ((await isAccountSettingsFolder(f, accounts)) === true ? [f] : [])));
    return {
      scope,
      context,
      writeAccount,
      folders: {
        top: where.project,
        local: where.local,
        ownLocal: where.ownLocal,
        workdir: task.workdir,
        accounts: owned.flat(),
        inWorktree: task.worktreePath !== null,
      },
    };
  }

  async function pathOf(target: SettingsTarget): Promise<string> {
    if ("folder" in target) return projectSettingsFile(target).path;
    const harness = await deps.getHarness(target.harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return userSettingsFile(claudeConfigDirFor(harness), target.kind).path;
  }

  /** A backup account of a stack: the one that is asked, when it is not the one an edit is made on. */
  const backupOf = (at: SettingsPlace): boolean => at.context.stack !== null && at.context.harnessId !== at.writeAccount;

  async function read(at: SettingsPlace) {
    const { context, writeAccount, folders } = at;
    const problems: ExtFileProblem[] = [];
    // In a stack that does not copy settings, the asked account's session runs with its own file, and no edit of the stack's reaches it.
    const safe = backupOf(at) && context.stack?.mirrorsSettings === false;

    const readOne = async (target: SettingsTarget, as: Omit<SettingsFileRead, "path" | "json">): Promise<SettingsFileRead> => {
      const path = await pathOf(target);
      try {
        const { json, linked } = await deps.settings.read(target);
        if (json === null) problems.push({ path, code: "ext-settings-unparsable" });
        else if (linked !== true) return { ...as, path, json };
        else {
          // Claude reads it, so its entries are shown; no edit goes through a link.
          problems.push({ path, code: "ext-settings-symlink" });
          return { ...as, path, json, editable: false };
        }
      } catch (e) {
        // One file that cannot be read never takes the rest of the list with it.
        problems.push({ path, code: e instanceof ExtError && e.code === "ext-settings-symlink" ? e.code : "ext-settings-unparsable" });
      }
      return { ...as, path, json: null };
    };
    const stored = (target: SettingsTarget, reads = true) =>
      readOne(target, { source: target.kind, label: LABELS[target.kind], sessionSource: reads ? FILE_SOURCE[target.kind] : null, editable: true });

    const jobs = [stored({ kind: "user", harnessId: writeAccount }, !safe)];
    const own = backupOf(at)
      ? readOne({ kind: "own", harnessId: context.harnessId }, { source: "own", label: `Only ${context.harnessLabel}`, sessionSource: "userSettings", editable: true })
      : null;
    if (folders) {
      // An account's own file is that account's: it is listed as its user file, never as this project's.
      const ours = (folder: string | null): folder is string => folder !== null && !folders.accounts.includes(folder);
      if (ours(folders.top)) jobs.push(stored({ kind: "project", folder: folders.top }));
      if (folders.local !== null) {
        if (ours(folders.local)) jobs.push(stored({ kind: "local", folder: folders.local }));
      } else {
        // Where Claude keeps it could not be told. The row stands for the file Claude reads, so that its rules still show with
        // their source; the problem says the place is unknown, not that a file is wrong.
        const path = projectSettingsFile({ kind: "local", folder: folders.workdir }).path;
        problems.push({ path, code: "ext-settings-unknown-location" });
        jobs.push(Promise.resolve({ source: "local", label: LABELS.local, path, sessionSource: "localSettings", editable: true, json: null, located: false }));
      }
      const ownLocal = ownLocalOf(folders);
      if (ours(ownLocal)) {
        // A task in a sub-folder of the main checkout reads that folder's own file: it is not a worktree's.
        const label = folders.inWorktree ? LABELS["local-worktree"] : OWN_FOLDER_LABEL;
        jobs.push(readOne({ kind: "local-worktree", folder: ownLocal }, { source: "local-worktree", label, sessionSource: "localSettings", editable: true }));
      }
    }
    const [files, ownFile] = await Promise.all([Promise.all(jobs), own]);
    if (ownFile) {
      // In full mode the first account's entries are in it too: only what the next copy would take away is its own.
      const first = files[0]!;
      files.splice(1, 0, safe || ownFile.json === null || first.json === null ? ownFile : { ...ownFile, json: onlyIn(ownFile.json, first.json) });
    }
    // The reads end in any order, and the list is polled.
    return { files, problems: problems.sort((a, b) => (a.path < b.path ? -1 : 1)) };
  }

  async function ask<T>(scope: ExtScope, op: "rules" | "hooks", valid: (answer: T) => boolean) {
    try {
      const session = await deps.sessions.get(scope);
      const answer = await session.call<T>(op);
      return valid(answer) ? { answer, kind: session.kind } : null;
    } catch {
      // An older host or `claude`, a session that ended, a lost request: the list says `answeredBy: "files"`.
      return null;
    }
  }

  function noProject(at: SettingsPlace): ExtError {
    switch (at.context.project) {
      case "untrusted":
        return new ExtError("ext-not-trusted", "Trust this folder first, by starting the task, then change its settings");
      case "not-started":
        return invalid("Start the task once before you change this repository's settings");
      case "multi-repository":
        return invalid('A task with several repositories only offers "All my projects"');
      default:
        return invalid("Repository settings can only be changed from a task");
    }
  }

  /** A project's file in a folder whose `.claude` is an account's own is refused: an edit of it there goes around that account. */
  function ownedTarget(at: SettingsPlace, to: Extract<SettingsTarget, { folder: string }>): SettingsTarget {
    if (at.folders?.accounts.includes(to.folder)) throw accountFolderError(projectSettingsFile(to).path);
    return to;
  }

  function target(at: SettingsPlace, kind: SettingsTargetKind, add?: "add"): SettingsTarget {
    if (!Object.hasOwn(LABELS, kind)) throw invalid("This entry is not in a settings file Agetor can change");
    if (add && kind === "local-worktree") throw invalid("Unknown scope: use user, local or project");
    if (kind === "user") return { kind, harnessId: at.context.harnessId };
    if (kind === "own") {
      if (add) throw invalid("Add it for the whole stack: it is made on the first account and copied to the others.");
      if (!backupOf(at)) throw invalid("Only a backup account of a stack has entries of its own");
      return { kind, harnessId: at.context.harnessId };
    }
    if (!at.folders || (add && !at.context.scopes.includes(kind as ExtConfigScope))) throw noProject(at);
    if (kind === "local-worktree") {
      const folder = ownLocalOf(at.folders);
      if (folder === null) throw new ExtError("not-found", "Claude does not read a local settings file of its own in this folder");
      return ownedTarget(at, { kind, folder });
    }
    const folder = kind === "local" ? at.folders.local : at.folders.top;
    if (folder === null) throw new ExtError("not-found", "Agetor could not find the main checkout of this repository. Nothing was changed; try again.");
    return ownedTarget(at, { kind, folder });
  }

  async function edit(at: SettingsPlace, to: SettingsTarget, op: SettingsEditOp): Promise<ExtSettingsResult> {
    const user = to.kind === "user";
    // Before the edit: nothing may fail between a stored change and the answer that carries its undo.
    let path = await pathOf(user ? { kind: "user", harnessId: at.writeAccount } : to);
    const { backupId, changed, copied, kept, note } = await deps.settings.edit(to, op);
    // The edit is made on the stack's first account as it is under the account lock, which a reorder since `place` can have
    // changed: the answer names the account read again after it. The editor does not say which one it wrote (types.ts).
    let writeAccount = at.writeAccount;
    if (user && changed) {
      try {
        const now = (await deps.context(at.scope)).stack?.writeAccount ?? at.context.harnessId;
        if (now !== writeAccount) {
          path = await pathOf({ kind: "user", harnessId: now });
          writeAccount = now;
        }
      } catch {
        // The change is stored: its answer, with the undo, is never lost to a second look.
      }
    }
    let left = { waiting: 0, held: false };
    if (changed) {
      const taskId = "task" in at.scope ? at.scope.task : null;
      try {
        const acting = taskId === null ? undefined : deps.sessions.live().find((s) => s.taskId === taskId);
        left = await deps.afterChange(at.context.harnessId, { kind: "settings" }, acting);
      } catch (e) {
        console.warn("[agetor:claude-ext] a settings change is stored, but running sessions were not told:", e instanceof Error ? e.name : "error");
      }
    }
    // Not copied, on a stack that copies this setting: the copy itself did not work. Safe mode keeps rules, folders and hooks on
    // the first account, and says nothing more. A skill switch is the Skills tab's to answer: it reads what the backup holds.
    const failed = user && !copied && op.kind !== "skill-state" && at.context.stack?.mirrorsSettings !== false;
    return {
      ok: true,
      ...left,
      changed,
      backupId,
      path,
      // True only when every account of the stack has the change now: a backup's own file is never copied.
      mirrored: to.kind !== "own" && copied,
      writeAccount: user ? writeAccount : to.kind === "own" ? to.harnessId : null,
      ...(kept && kept.length > 0 ? { kept } : {}),
      // The copy's own note says which accounts and entries; the general one stands for a copy that said nothing.
      ...(note !== undefined ? { note } : failed ? { note: "Copying it to the stack's other accounts did not work this time, so they do not have it yet." } : {}),
    };
  }

  return { place, read, ask, target, edit };
}

/**
 * The settings files by which of them wins a value several set, the winner first: the project's in Claude's order
 * (`settingsLayers`, where the main checkout's local file wins over the working folder's own), then the user's. A stack's backup
 * reads its own `settings.json` as the user's file: what it holds of its own (`own`, the entries the copy of the first account's
 * has not replaced) is what its session goes by, before the first account's.
 */
export const PRECEDENCE = [
  ...settingsLayers<"project" | "local-worktree" | "local">({ project: "project", ownLocal: "local-worktree", local: "local" }).reverse(),
  "own",
  "user",
] as const;
export const byPrecedence = (files: readonly SettingsFileRead[]): SettingsFileRead[] =>
  PRECEDENCE.flatMap((source) => files.filter((f) => f.source === source));

/**
 * What `own` holds and `first` does not: rules and folders, hooks, and skill switches or a switch of all hooks with another value.
 * The rest of the file is not shown on these tabs.
 */
export function onlyIn(own: Json, first: Json): Json {
  const out: Json = {};
  const permissions = member(own, "permissions");
  if (isObject(permissions)) {
    const theirs = member(first, "permissions");
    const kept: Json = {};
    for (const list of [...BEHAVIORS, "additionalDirectories"]) {
      const have = new Set(texts(member(theirs, list)));
      const left = texts(member(permissions, list)).filter((t) => !have.has(t));
      if (left.length > 0) kept[list] = left;
    }
    out.permissions = kept;
  }
  const allHooks = member(own, "disableAllHooks");
  if (allHooks !== undefined && allHooks !== member(first, "disableAllHooks")) out.disableAllHooks = allHooks;
  const hooks = member(own, "hooks");
  if (isObject(hooks)) {
    // `fromEntries` makes each event an own key, also one named `__proto__`.
    out.hooks = Object.fromEntries(Object.keys(hooks).flatMap((event) => {
      const groups = member(hooks, event);
      if (!Array.isArray(groups)) return [];
      const theirs = member(member(first, "hooks"), event);
      const left = groups.flatMap((g) => {
        if (!isObject(g) || !Array.isArray(g.hooks)) return [];
        const matcher = g.matcher ?? "";
        const configs = g.hooks.filter((c) => !hookIn(theirs, matcher, c));
        return configs.length > 0 ? [{ ...g, hooks: configs }] : [];
      });
      return left.length > 0 ? [[event, left]] : [];
    }));
  }
  const skills = member(own, "skillOverrides");
  if (isObject(skills)) {
    const theirs = member(first, "skillOverrides");
    out.skillOverrides = Object.fromEntries(Object.entries(skills).filter(([name, v]) => !isDeepStrictEqual(member(theirs, name), v)));
  }
  return out;
}

function hookIn(groups: unknown, matcher: unknown, config: unknown): boolean {
  return Array.isArray(groups) && groups.some((g) => isObject(g) && (g.matcher ?? "") === matcher && Array.isArray(g.hooks)
    && g.hooks.some((c) => isDeepStrictEqual(c, config)));
}

/** A session row that no settings file here holds, by Claude's name for its source; null for one of the files. */
export function otherSource(source: unknown): { source: SettingsSource; label: string; path: null } | null {
  if (source === "userSettings" || source === "projectSettings" || source === "localSettings") return null;
  if (source === "policySettings") return { source: "managed", label: "Managed by your organization", path: null };
  if (typeof source === "string" && /^plugin/i.test(source)) return { source: "plugin", label: "A plugin", path: null };
  return { source: "session", label: "This session", path: null };
}

/**
 * For a session row of one of Claude's files: where it is when that file could not be read here, so that what is in force is
 * still shown; null when the files were read and already say it. Two unread local files cannot be told apart: no path then.
 */
export function unreadSource(files: readonly SettingsFileRead[], source: unknown): { source: SettingsSource; label: string; path: string | null } | null {
  const unread = files.filter((f) => f.json === null && f.sessionSource !== null && f.sessionSource === source);
  const first = unread[0];
  return first ? { source: first.source, label: first.label, path: unread.length === 1 && first.located !== false ? first.path : null } : null;
}

/* ── Rules and folders ──────────────────────────────────────────────────── */

const BEHAVIORS: readonly RuleBehavior[] = ["allow", "ask", "deny"];

export interface Rules {
  list(scope: ExtScope): Promise<RulesResponse>;
  add(scope: ExtScope, a: RuleAddRequest): Promise<ExtSettingsResult>;
  remove(scope: ExtScope, a: RuleRemoveRequest): Promise<ExtSettingsResult>;
  addFolder(scope: ExtScope, a: FolderAddRequest): Promise<ExtSettingsResult>;
  removeFolder(scope: ExtScope, a: FolderRemoveRequest): Promise<ExtSettingsResult>;
}

type SessionRule = RulesOpResult["state"]["rules"][number];

/** One sentence from its parts. */
function describe(d: SessionRule["description"]): string | undefined {
  const text = isObject(d) ? [d.prefix, d.emphasis, d.suffix].filter((p) => typeof p === "string").join("").trim() : "";
  return text || undefined;
}

/** `mcp__*` or `mcp__git*__search`: the part that names the server holds a `*`. */
function anyMcpServer(rule: string): boolean {
  return /^mcp__(.+?)(?:__|$)/.exec(rule.trim())?.[1]?.includes("*") === true;
}

export function makeRules(deps: SettingsTabDeps): Rules {
  const tab = makeSettingsTab(deps);

  return {
    async list(scope) {
      const at = await tab.place(scope);
      const [{ files, problems }, asked] = await Promise.all([
        tab.read(at),
        tab.ask<RulesOpResult>(scope, "rules", (r) => Array.isArray(r?.state?.rules)),
      ]);
      const key = (behavior: string, rule: string) => `${behavior} ${rule}`;
      const sessionRules = (asked?.answer.state.rules ?? []).filter((r) => isObject(r) && typeof r.rule === "string" && BEHAVIORS.includes(r.behavior));
      const descriptions = new Map(sessionRules.map((r) => [key(r.behavior, r.rule), describe(r.description)]));

      const rules: RuleRow[] = [];
      const folders: FolderRow[] = [];
      const listed = new Set<string>();
      for (const f of files) {
        const permissions = member(f.json, "permissions");
        const from = { source: f.source, sourceLabel: f.label, path: f.path, actions: f.editable ? ["remove" as const] : [] };
        for (const behavior of BEHAVIORS) {
          for (const rule of texts(member(permissions, behavior))) {
            const description = descriptions.get(key(behavior, rule));
            rules.push({ behavior, rule, ...(description ? { description } : {}), ...from });
            listed.add(`${f.sessionSource} ${key(behavior, rule)}`);
          }
        }
        for (const folder of texts(member(permissions, "additionalDirectories"))) folders.push({ folder, ...from });
      }

      for (const r of sessionRules) {
        // A rule of a file that was read and does not hold it was removed a moment ago (F19).
        const from = otherSource(r.source) ?? unreadSource(files, r.source);
        if (!from || listed.has(`${r.source} ${key(r.behavior, r.rule)}`)) continue;
        const description = describe(r.description);
        rules.push({
          behavior: r.behavior,
          rule: r.rule,
          ...(description ? { description } : {}),
          source: from.source,
          sourceLabel: from.label,
          path: from.path,
          actions: [],
        });
      }
      return {
        context: { ...at.context, answeredBy: asked?.kind ?? "files" },
        rules,
        folders,
        managedOnly: asked?.answer.state.managedOnly === true,
        problems,
      };
    },

    async add(scope, { behavior, rule, scope: to }) {
      if (behavior === "allow" && typeof rule === "string" && anyMcpServer(rule)) {
        throw invalid(
          "Claude ignores an allow rule with a * in the server's name, so nothing would be allowed. Name the server: "
          + "mcp__my-server__* allows all its tools. An ask or deny rule may use a * there.",
        );
      }
      const at = await tab.place(scope);
      return tab.edit(at, tab.target(at, to, "add"), { kind: "rule-add", behavior, rule });
    },

    async remove(scope, { behavior, rule, source }) {
      const at = await tab.place(scope);
      return tab.edit(at, tab.target(at, source), { kind: "rule-remove", behavior, rule });
    },

    async addFolder(scope, { folder, scope: to }) {
      const at = await tab.place(scope);
      return tab.edit(at, tab.target(at, to, "add"), { kind: "folder-add", folder });
    },

    async removeFolder(scope, { folder, scope: from }) {
      const at = await tab.place(scope);
      return tab.edit(at, tab.target(at, from), { kind: "folder-remove", folder });
    },
  };
}
