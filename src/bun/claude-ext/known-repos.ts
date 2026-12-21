/**
 * What git said before about the folders Agetor starts Claude in, for when git cannot say it now.
 *
 * Why it is kept: macOS lets Git into a protected folder or an external volume only for what the user does in the app. A queued
 * message, a pipeline step, the switch to the next account or a launch at boot asks outside of that, and without the repository
 * its stored answers (which servers may start) cannot be found, so the session would start with no MCP server at all. No other
 * record of Agetor names a repository's main checkout: a task has the folder it was made with, which may be a sub-folder or
 * another worktree, and where its own worktree is. The `.git` in the worktree is never read for it, for an agent can write it.
 *
 * It only finds answers again. An approval is bound to the exact definition as before, and a definition nobody approved is held.
 *
 * Kept: at most `MAX_KNOWN` folders, the ones used last. What git says later about a folder replaces its entry, and takes it away
 * when the folder is in no repository any more, or in one it is no checkout of. A `.git` that names nothing takes nothing away: a
 * worktree's does so while the volume its repository is on is not there.
 */

import { isMultiRepoTask } from "../../shared/multi-repo.ts";
import type { Task } from "../../shared/types.ts";
import { isRepository, type lookupRepoRoots, type RepoLookup, type RepoRoots } from "../claude-trust.ts";
import { preferences, tasks } from "../db-async.ts";
import type { taskDirRealpath } from "../task-dir-fs.ts";

/** Server-managed, like every `claudeExt:` preference: no route answers it or writes it. */
const KNOWN_KEY = "claudeExt:repos";
const MAX_KNOWN = 200;

type KnownTask = Pick<Task, "workdir" | "worktreePath" | "multiRepo" | "repositories">;

export interface KnownReposDeps {
  lookupRepoRoots: typeof lookupRepoRoots;
  taskDirRealpath: typeof taskDirRealpath;
  preferences: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<unknown> };
  getTask(id: string): Promise<KnownTask | null | undefined>;
}

interface Known extends RepoRoots {
  dir: string;
}

const isKnown = (v: unknown): v is Known => {
  if (typeof v !== "object" || v === null) return false;
  const k = v as Record<string, unknown>;
  return typeof k.dir === "string" && typeof k.top === "string" && typeof k.main === "string" && typeof k.bare === "boolean";
};

/** One edit of the list at a time, over every reader of this process: each writes the whole list. */
let tail: Promise<unknown> = Promise.resolve();

export function makeKnownRepos(deps: Pick<KnownReposDeps, "lookupRepoRoots" | "taskDirRealpath"> & Partial<KnownReposDeps>) {
  const prefs = deps.preferences ?? preferences;
  const getTask = deps.getTask ?? ((id: string) => tasks.get(id));

  /** Throws when the database could not be read: an edit of the list would then write it without the entries it has. */
  async function read(): Promise<Known[]> {
    const text = (await prefs.get(KNOWN_KEY)) ?? "[]";
    try {
      const list: unknown = JSON.parse(text);
      return Array.isArray(list) ? list.filter(isKnown) : [];
    } catch {
      return [];
    }
  }

  function edit(change: (list: Known[]) => Known[]): Promise<void> {
    const run = tail.then(async () => {
      const before = await read();
      const after = change(before).slice(-MAX_KNOWN);
      if (JSON.stringify(after) !== JSON.stringify(before)) await prefs.set(KNOWN_KEY, JSON.stringify(after));
    });
    tail = run.catch(() => {});
    return run;
  }

  /**
   * An entry that was used goes to the end, so the folders nobody asks about go first. Only one of the older half: that is one
   * write for every hundred folders noted after it, not one at each question. Never throws: what the entry says stands without it.
   */
  async function used(list: Known[], dir: string | null): Promise<void> {
    const at = list.findIndex((k) => k.dir === dir);
    if (at < 0 || at >= list.length - MAX_KNOWN / 2) return;
    await edit((now) => [...now.filter((k) => k.dir !== dir), ...now.filter((k) => k.dir === dir)]).catch(() => {});
  }

  /** The folder a task was made with, when `cwd` is the worktree Agetor cut from its repository. */
  async function sourceOf(cwd: string, taskId: string | undefined): Promise<string | null> {
    const task = taskId === undefined ? null : await getTask(taskId);
    // The folder of a task over several repositories is in none of them.
    return task && task.worktreePath === cwd && !isMultiRepoTask(task) ? task.workdir : null;
  }

  async function note(cwd: string, taskId: string | undefined, said: RepoRoots | null): Promise<void> {
    const source = said === null ? null : await sourceOf(cwd, taskId);
    let list = await read();
    // A task's next worktree is a folder nobody has asked about, so what is kept for one is what git says of its source folder.
    if (source !== null && list.find((k) => k.dir === source)?.main !== said?.main) {
      const of = await deps.lookupRepoRoots(source);
      if (isRepository(of)) {
        await edit((now) => [...now.filter((k) => k.dir !== source), { dir: source, ...of }]);
        list = await read();
      }
    }
    // Where the source's entry says it already, the worktree needs none of its own.
    const keep = said !== null && list.find((k) => k.dir === source)?.main !== said.main ? { dir: cwd, ...said } : null;
    const now = list.find((k) => k.dir === cwd) ?? null;
    if (JSON.stringify(now) === JSON.stringify(keep)) return await used(list, keep === null ? source : cwd);
    await edit((all) => [...all.filter((k) => k.dir !== cwd), ...(keep ? [keep] : [])]);
  }

  async function recall(cwd: string, taskId: string | undefined): Promise<RepoRoots | null> {
    const list = await read();
    const own = list.find((k) => k.dir === cwd);
    const source = own ? cwd : await sourceOf(cwd, taskId);
    const of = own ?? list.find((k) => k.dir === source);
    if (of === undefined) return null;
    // git names a worktree by its real path.
    const top = own ? own.top : await deps.taskDirRealpath(cwd);
    if (top === null) return null;
    await used(list, source);
    return { top, main: of.main, bare: of.bare };
  }

  /**
   * What git says of `cwd`, and where it cannot say it, what it said before. `taskId`: the task whose folder it is. `evenBroken`:
   * also what it said before where the folder's `.git` names nothing now.
   */
  return async (cwd: string, taskId?: string, evenBroken = false): Promise<RepoLookup> => {
    const said = await deps.lookupRepoRoots(cwd);
    try {
      if (said === "unknown" || (said === "broken" && evenBroken)) {
        const before = await recall(cwd, taskId);
        return before === null ? said : { ...before, recalled: said };
      }
      // Nothing to note, and nothing is taken away: the volume its repository is on may only be gone for now.
      if (said === "broken") return said;
      await note(cwd, taskId, isRepository(said) ? said : null);
    } catch (err) {
      // The database's own trouble: git's answer stands, and the next one is noted.
      console.warn(`[claude-ext] could not keep which repository a folder is in: ${err instanceof Error ? err.name : "unknown error"}`);
    }
    return said;
  };
}
