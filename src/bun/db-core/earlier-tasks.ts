// "Earlier tasks", the project of the tasks that name none: every task of 1.x
// at the upgrade, and later those of a deleted project, of an imported session
// and of `agetor add` outside of a project (docs/architecture/crews.md#earlier-tasks).

import type { Database } from "bun:sqlite";
import { CREW_LIMITS, crewNameKey, EARLIER_TASKS_ID, EARLIER_TASKS_NAME, NEW_PROJECT_LEAD_PREF } from "../../shared/crew.ts";
import { parseTaskRepositories } from "./task-parsers.ts";

/** A task that has to be in a project and is in none. Its orchestrator, steps and helpers are never in one. */
const HOMELESS = `crew_id IS NULL AND crew_lead_of IS NULL AND pipeline_parent_id IS NULL`;

/** Make the project if it isn't there, take it out of Archived, and select `folders` in it as well. A project that is
 *  full takes the task all the same. It follows no pull request until the user says so: old ones would wake old tasks.
 *  Answers whether anything changed. */
export function openEarlierTasks(conn: Database, folders: readonly string[]): boolean {
  const now = Date.now();
  const made = conn.run(
    `INSERT OR IGNORE INTO crews (id, name, name_key, lead_off, autonomy, follow, created_at, updated_at)
     VALUES (?, ?, ?, EXISTS (SELECT 1 FROM preferences WHERE key = ? AND value = 'off'), 'run', 'off', ?, ?)`,
    [EARLIER_TASKS_ID, EARLIER_TASKS_NAME, crewNameKey(EARLIER_TASKS_NAME), NEW_PROJECT_LEAD_PREF, now, now],
  ).changes;
  const restored = conn.run(`UPDATE crews SET archived_at = NULL WHERE id = ? AND archived_at IS NOT NULL`, [EARLIER_TASKS_ID]).changes;
  return made + restored + selectFolders(conn, EARLIER_TASKS_ID, folders) > 0;
}

/** Select folders in a project as well, as far as it has room. Answers how many are new. */
export function selectFolders(conn: Database, crewId: string, folders: readonly string[]): number {
  const has = conn.query(`SELECT 1 FROM crew_folders WHERE crew_id = ? AND path = ?`);
  const { n, next } = conn
    .query<{ n: number; next: number }, [string]>(`SELECT COUNT(*) AS n, COALESCE(MAX(pos) + 1, 0) AS next FROM crew_folders WHERE crew_id = ?`)
    .get(crewId)!;
  const added = [...new Set(folders)].filter((path) => !has.get(crewId, path)).slice(0, Math.max(0, CREW_LIMITS.folders - n));
  added.forEach((path, i) => conn.run(`INSERT INTO crew_folders (crew_id, path, base, pos) VALUES (?, ?, NULL, ?)`, [crewId, path, next + i]));
  return added.length;
}

/** The folders these tasks work on, the newest task first. */
export function foldersOf(conn: Database, where: string, args: string[]): string[] {
  return conn
    .query<{ workdir: string; repositories: string }, string[]>(`SELECT workdir, repositories FROM tasks WHERE ${where} ORDER BY created_at DESC`)
    .all(...args)
    .flatMap((t) => {
      const repositories = parseTaskRepositories(t.repositories);
      return repositories.length > 0 ? repositories.map((r) => r.path) : [t.workdir];
    });
}

/** Move the tasks of a project that goes away. One that waits leaves the line. */
export function moveToEarlierTasks(conn: Database, crewId: string): void {
  const tasks = `crew_id = ?`;
  if (!conn.query(`SELECT 1 FROM tasks WHERE ${tasks} LIMIT 1`).get(crewId)) return;
  openEarlierTasks(conn, foldersOf(conn, tasks, [crewId]));
  conn.run(`UPDATE tasks SET crew_id = ?, crew_queued_at = NULL, crew_start_error = NULL, crew_start_key = NULL, crew_held = NULL WHERE ${tasks}`, [EARLIER_TASKS_ID, crewId]);
}

/** Give every task without a project one. Runs each time the database is opened, after the migrations: that is the
 *  upgrade from 1.x, and it also finds what a 1.x that opened this database again made in it. Answers how many. */
export function adoptTasksWithoutProject(conn: Database): number {
  const waiting = conn.query(`SELECT 1 FROM tasks WHERE ${HOMELESS} LIMIT 1`);
  if (!waiting.get()) return 0;
  return conn
    .transaction((): number => {
      if (!waiting.get()) return 0;
      openEarlierTasks(conn, foldersOf(conn, HOMELESS, []));
      return conn.run(`UPDATE tasks SET crew_id = ? WHERE ${HOMELESS}`, [EARLIER_TASKS_ID]).changes;
    })
    .immediate();
}
