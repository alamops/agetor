// The copy of a 1.x database that is made before 2.0 changes it, so that the
// user can go back (docs/architecture/persistence.md#the-copy-of-1x).

import type { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/** The first migration of 2.0. */
const FIRST_OF_2 = "108_crews";
export const COPY_NAME = "agetor-1.x";

/** Whether `migrate` is about to turn a 1.x database with work in it into one of 2.0. */
function isWorkOf1x(conn: Database): boolean {
  if (!conn.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'`).get()) return false;
  if (conn.query(`SELECT 1 FROM _migrations WHERE id = ?`).get(FIRST_OF_2)) return false;
  return ["tasks", "agent_profiles", "pipelines"].some(
    (table) => conn.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) && conn.query(`SELECT 1 FROM ${table} LIMIT 1`).get(),
  );
}

/**
 * Call it before `migrate`. Answers where the copy is, or null when there was nothing to copy. A copy that can't be made,
 * with a full disk for one, does not keep the user out of the app: 2.0 only adds to the database, and 1.x can still open it.
 */
export function copy1xDatabase(conn: Database, dbPath: string): string | null {
  if (!isWorkOf1x(conn)) return null;
  const dir = path.dirname(dbPath);
  const partial = path.join(dir, `${COPY_NAME}.partial`);
  try {
    rmSync(partial, { force: true, recursive: true });
    // In a folder of its own, so nobody else can read it at any moment: the SQLite of macOS refuses a file that is there.
    mkdirSync(partial, { mode: 0o700 });
    const made = path.join(partial, "copy.sqlite");
    conn.query(`VACUUM INTO ?`).run(made);
    chmodSync(made, 0o600);
    // An earlier copy stays: the user may have gone back and is upgrading again.
    let n = 1;
    const target = (): string => path.join(dir, `${COPY_NAME}${n === 1 ? "" : `-${n}`}.sqlite`);
    while (existsSync(target())) n += 1;
    renameSync(made, target());
    rmSync(partial, { force: true, recursive: true });
    console.log(`[agetor] kept a copy of the 1.x database: ${target()}`);
    return target();
  } catch (err) {
    console.error(`[agetor] could not keep a copy of the 1.x database: ${err instanceof Error ? err.message : String(err)}`);
    rmSync(partial, { force: true, recursive: true });
    return null;
  }
}
