/**
 * The Permissions tab of the Claude extensions manager: allow, ask and deny rules and extra folders
 * (docs/plans/claude-mcp-plugins-parity.md §3.10), and what the Hooks tab (`hooks.ts`) shares with it: which settings files a
 * scope has, reading them, and an edit's answer.
 *
 * What is stored always comes from the files. A session names neither the file of an entry (it calls the worktree's and the main
 * checkout's local file the same, F20, and gives a folder the wrong source, F16) nor an edit younger than 1 to 3 seconds (F19).
 * It adds what no settings file here holds, such as managed rules, and its description of each rule. Every write goes through
 * `settings-edit.ts`.
 */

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
import { projectSettingsFile, userSettingsFile } from "./settings-files.ts";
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
  local: "Only me, this repository",
  "local-worktree": "Only me, this worktree",
  project: "Shared with the project",
};

/** Claude's names for the three files it reads. It has one name for both local files. */
type FileSource = "userSettings" | "projectSettings" | "localSettings";
const FILE_SOURCE: Record<SettingsTargetKind, FileSource> = {
  user: "userSettings",
  local: "localSettings",
  "local-worktree": "localSettings",
  project: "projectSettings",
};

export interface SettingsPlace {
  scope: ExtScope;
  context: ExtContext;
  /** The account whose `settings.json` an edit changes: the first of a stack. */
  writeAccount: string;
  /** Null when there is no project to offer. `local` null: the main checkout could not be told. */
  folders: { top: string; local: string | null; workdir: string } | null;
}

export interface SettingsFileRead {
  source: SettingsTargetKind | "session";
  label: string;
  path: string;
  /** What the asked account's session calls this file; null for one it does not read. */
  sessionSource: FileSource | null;
  editable: boolean;
  /** Null when it could not be read: it is in `problems`. */
  json: Json | null;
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

export function makeSettingsTab(deps: SettingsTabDeps): SettingsTab {
  async function place(scope: ExtScope): Promise<SettingsPlace> {
    const context = await deps.context(scope);
    const writeAccount = context.stack?.writeAccount ?? context.harnessId;
    if (context.project !== "listed" || !("task" in scope)) return { scope, context, writeAccount, folders: null };
    const task = await deps.getTask(scope.task);
    if (!task) throw new ExtError("not-found", "That task no longer exists");
    const folder = task.worktreePath ?? task.workdir;
    const roots = await deps.resolveRepoRoots(folder);
    // Null is "no repository" or "git failed". A task with a worktree has one, and its main checkout is then unknown: a local
    // setting written to the worktree instead would be lost with it.
    const local = roots ? (roots.bare ? roots.top : roots.main) : task.worktreePath === null ? folder : null;
    return { scope, context, writeAccount, folders: { top: roots?.top ?? folder, local, workdir: task.workdir } };
  }

  async function pathOf(target: SettingsTarget): Promise<string> {
    if (target.kind !== "user") return projectSettingsFile(target).path;
    const harness = await deps.getHarness(target.harnessId);
    if (!harness) throw new ExtError("not-found", "That account no longer exists");
    return userSettingsFile(claudeConfigDirFor(harness)).path;
  }

  async function read(at: SettingsPlace) {
    const { context, writeAccount, folders } = at;
    const problems: ExtFileProblem[] = [];
    // In a stack that does not copy settings, the asked account's session runs with its own file, which no edit here reaches.
    const ownFile = context.harnessId !== writeAccount && context.stack?.mirrorsSettings === false;

    const readOne = async (target: SettingsTarget, as: Omit<SettingsFileRead, "path" | "json">): Promise<SettingsFileRead> => {
      const path = await pathOf(target);
      try {
        const { json } = await deps.settings.read(target);
        if (json !== null) return { ...as, path, json };
        problems.push({ path, code: "ext-settings-unparsable" });
      } catch (e) {
        // One file that cannot be read never takes the rest of the list with it.
        problems.push({ path, code: e instanceof ExtError && e.code === "ext-settings-symlink" ? e.code : "ext-settings-unparsable" });
      }
      return { ...as, path, json: null };
    };
    const stored = (target: SettingsTarget, reads = true) =>
      readOne(target, { source: target.kind, label: LABELS[target.kind], sessionSource: reads ? FILE_SOURCE[target.kind] : null, editable: true });

    const jobs = [stored({ kind: "user", harnessId: writeAccount }, !ownFile)];
    if (ownFile) {
      jobs.push(readOne(
        { kind: "user", harnessId: context.harnessId },
        { source: "session", label: `Only ${context.harnessLabel}`, sessionSource: "userSettings", editable: false },
      ));
    }
    if (folders) {
      jobs.push(stored({ kind: "project", folder: folders.top }));
      if (folders.local !== null) jobs.push(stored({ kind: "local", folder: folders.local }));
      else {
        const path = projectSettingsFile({ kind: "local", folder: folders.workdir }).path;
        problems.push({ path, code: "ext-settings-unparsable" });
        jobs.push(Promise.resolve({ source: "local", label: LABELS.local, path, sessionSource: "localSettings", editable: true, json: null }));
      }
      if (folders.local !== folders.top) jobs.push(stored({ kind: "local-worktree", folder: folders.top }));
    }
    const files = await Promise.all(jobs);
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

  function target(at: SettingsPlace, kind: SettingsTargetKind, add?: "add"): SettingsTarget {
    if (!Object.hasOwn(LABELS, kind)) throw invalid("This entry is not in a settings file Agetor can change");
    if (add && kind === "local-worktree") throw invalid("Unknown scope: use user, local or project");
    if (kind === "user") return { kind, harnessId: at.context.harnessId };
    if (!at.folders || (add && !at.context.scopes.includes(kind as ExtConfigScope))) throw noProject(at);
    const folder = kind === "local" ? at.folders.local : at.folders.top;
    if (folder === null) throw new ExtError("not-found", "Agetor could not find the main checkout of this repository. Nothing was changed; try again.");
    return { kind, folder };
  }

  async function edit(at: SettingsPlace, to: SettingsTarget, op: SettingsEditOp): Promise<ExtSettingsResult> {
    const user = to.kind === "user";
    // Before the edit: nothing may fail between a stored change and the answer that carries its undo.
    const path = await pathOf(user ? { kind: "user", harnessId: at.writeAccount } : to);
    const { backupId, changed } = await deps.settings.edit(to, op);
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
    return {
      ok: true,
      ...left,
      changed,
      backupId,
      path,
      mirrored: !(user && at.context.stack?.mirrorsSettings === false),
      writeAccount: user ? at.writeAccount : null,
    };
  }

  return { place, read, ask, target, edit };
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
  return first ? { source: first.source, label: first.label, path: unread.length === 1 ? first.path : null } : null;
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
