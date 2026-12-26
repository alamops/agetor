import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CREW_LIMITS, EARLIER_TASKS_ID, EARLIER_TASKS_NAME } from "../shared/crew.ts";

// The upgrade from 1.x (docs/architecture/crews.md#earlier-tasks,
// docs/architecture/persistence.md#the-copy-of-1x): a copy of the old database,
// then every task in one project.

process.env.AGETOR_DATA_DIR ??= mkdtempSync(path.join(tmpdir(), "agetor-upgrade-"));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A data folder with the database of the last 1.x, filled by `fill`. */
async function folderOf1x(fill: (conn: Database) => void): Promise<{ dir: string; dbPath: string }> {
  const { migrate } = await import("./migrate.ts");
  const { migrations } = await import("./migrations/index.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "agetor-1x-"));
  dirs.push(dir);
  const dbPath = path.join(dir, "agetor.sqlite");
  const conn = new Database(dbPath);
  conn.exec("PRAGMA journal_mode = WAL;");
  migrate(conn, migrations.filter((m) => m.id < "108"));
  fill(conn);
  conn.close();
  return { dir, dbPath };
}

function task(conn: Database, id: string, workdir: string, more: Record<string, string | number | null> = {}): void {
  const row = { id, title: id, prompt: "p", column: "done", agent: "claude-code", workdir, created_at: 1, updated_at: 7, ...more };
  const keys = Object.keys(row);
  conn.run(`INSERT INTO tasks (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, Object.values(row));
}

const open = async (dbPath: string) => (await import("./workers/db-handler.ts")).openWorkerDb(dbPath);
const copies = (dir: string): string[] => readdirSync(dir).filter((f) => f.startsWith("agetor-1.x")).sort();

test("every task of 1.x moves to Earlier tasks, which selects their folders", async () => {
  const { dbPath } = await folderOf1x((conn) => {
    task(conn, "old", "/repo/shop", { created_at: 1, column: "review", branch: "agetor/old", worktree_path: "/w/old" });
    task(conn, "new", "/repo/api", { created_at: 2, archived_at: 5 });
    task(conn, "both", "/w/both", { created_at: 3, repositories: JSON.stringify([{ path: "/repo/web", name: "web" }, { path: "/repo/shop", name: "shop" }]) });
    task(conn, "parent", "/repo/api");
    task(conn, "step", "/w/parent", { pipeline_parent_id: "parent", pipeline_step_id: "s1" });
  });
  const db = await open(dbPath);
  const crew = db.modules.crews.get(EARLIER_TASKS_ID)!;
  expect(crew).toMatchObject({ name: EARLIER_TASKS_NAME, leadOff: false, autonomy: "run", follow: "off", archivedAt: null });
  expect(crew.folders).toEqual(["/repo/web", "/repo/shop", "/repo/api"].map((p) => ({ path: p, base: null })));
  const rows = db.conn.query<{ id: string; crew_id: string | null; updated_at: number }, []>(`SELECT id, crew_id, updated_at FROM tasks ORDER BY id`).all();
  expect(rows.map((r) => [r.id, r.crew_id])).toEqual([["both", EARLIER_TASKS_ID], ["new", EARLIER_TASKS_ID], ["old", EARLIER_TASKS_ID], ["parent", EARLIER_TASKS_ID], ["step", null]]);
  expect(new Set(rows.map((r) => r.updated_at))).toEqual(new Set([7]));
  expect(db.modules.tasks.get("old")).toMatchObject({ column: "review", branch: "agetor/old", worktreePath: "/w/old" });
  db.close();
});

test("a copy of the 1.x database is kept, only for the user, and once", async () => {
  const { dir, dbPath } = await folderOf1x((conn) => task(conn, "a", "/repo"));
  (await open(dbPath)).close();
  expect(copies(dir)).toEqual(["agetor-1.x.sqlite"]);
  const copy = path.join(dir, "agetor-1.x.sqlite");
  if (process.platform !== "win32") expect(statSync(copy).mode & 0o777).toBe(0o600);
  const old = new Database(copy, { readonly: true });
  expect(old.query(`SELECT id FROM tasks`).all()).toEqual([{ id: "a" }]);
  expect(old.query(`SELECT 1 FROM _migrations WHERE id >= '108'`).get()).toBeNull();
  old.close();
  (await open(dbPath)).close();
  expect(copies(dir)).toEqual(["agetor-1.x.sqlite"]);
});

test("upgrading again after going back keeps both copies", async () => {
  const { dir, dbPath } = await folderOf1x((conn) => task(conn, "a", "/repo"));
  await Bun.write(path.join(dir, "agetor-1.x.sqlite"), "the first copy");
  await Bun.write(path.join(dir, "agetor-1.x.partial"), "half of one");
  (await open(dbPath)).close();
  expect(copies(dir)).toEqual(["agetor-1.x-2.sqlite", "agetor-1.x.sqlite"]);
  expect(await Bun.file(path.join(dir, "agetor-1.x.sqlite")).text()).toBe("the first copy");
});

test("a new user gets neither a copy nor the project", async () => {
  const { dir, dbPath } = await folderOf1x(() => {});
  const db = await open(dbPath);
  expect(db.modules.crews.list()).toEqual([]);
  expect(copies(dir)).toEqual([]);
  db.close();
});

test("a copy that can't be made keeps nobody out", async () => {
  const { dir, dbPath } = await folderOf1x((conn) => task(conn, "a", "/repo"));
  const { copy1xDatabase } = await import("./db-core/upgrade-copy.ts");
  const said = spyOn(console, "error").mockImplementation(() => {});
  const conn = new Database(dbPath);
  try {
    expect(copy1xDatabase(conn, path.join(dir, "gone", "agetor.sqlite"))).toBeNull();
    expect(String(said.mock.calls[0]?.[0])).toContain("could not keep a copy");
  } finally {
    said.mockRestore();
    conn.close();
  }
});

test("a task a 1.x made in this database later is taken in too, and an archived project comes back for it", async () => {
  const { dbPath } = await folderOf1x((conn) => task(conn, "a", "/repo/a"));
  let db = await open(dbPath);
  db.conn.run(`UPDATE crews SET archived_at = 1, follow = 'act', lead_off = 1`);
  task(db.conn, "b", "/repo/b");
  db.close();
  db = await open(dbPath);
  expect(db.modules.crews.get(EARLIER_TASKS_ID)).toMatchObject({ archivedAt: null, follow: "act", leadOff: true, folders: [{ path: "/repo/a" }, { path: "/repo/b" }] });
  expect(db.modules.tasks.get("b")?.crewId).toBe(EARLIER_TASKS_ID);
  db.close();
});

test("more folders than a project can have: the newest are selected, and every task moves", async () => {
  const many = CREW_LIMITS.folders + 5;
  const { dbPath } = await folderOf1x((conn) => {
    for (let i = 0; i < many; i++) task(conn, `t${i}`, `/repo/${i}`, { created_at: i });
  });
  const db = await open(dbPath);
  const { folders } = db.modules.crews.get(EARLIER_TASKS_ID)!;
  expect(folders).toHaveLength(CREW_LIMITS.folders);
  expect(folders[0]!.path).toBe(`/repo/${many - 1}`);
  expect(db.conn.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM tasks WHERE crew_id IS NULL`).get()!.n).toBe(0);
  db.close();
});
