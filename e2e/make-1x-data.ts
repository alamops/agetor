import { Database } from "bun:sqlite";
import path from "node:path";
import { migrate } from "../src/bun/migrate.ts";
import { migrations } from "../src/bun/migrations/index.ts";

/**
 * `bun e2e/make-1x-data.ts <data folder> <repository>`: makes the database of the
 * last 1.x, as a user has it who worked in one repository (`e2e/upgrade.spec.ts`).
 */
const [dataDir, repo] = process.argv.slice(2);
if (!dataDir || !repo) throw new Error("usage: bun e2e/make-1x-data.ts <data folder> <repository>");

const db = new Database(path.join(dataDir, "agetor.sqlite"));
db.exec("PRAGMA journal_mode = WAL;");
migrate(db, migrations.filter((m) => m.id < "108")); // 108 is the first of 2.0

const insert = (table: string, row: Record<string, string | number | null>): void => {
  const keys = Object.keys(row);
  db.run(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, Object.values(row));
};
const now = Date.now();
insert("projects", { path: repo, name: path.basename(repo), added_at: now });
const task = (id: string, title: string, column: string, more: Record<string, string | number | null> = {}): void =>
  insert("tasks", { id, title, prompt: title, column, agent: "claude-code", workdir: repo, isolation: "none", created_at: now, updated_at: now, ...more });
task("task-review", "Fix the total", "review");
task("task-done", "Add a footer", "done");
task("task-archived", "Old idea", "done", { archived_at: now });
insert("runs", { id: "run-1", task_id: "task-review", agent: "claude-code", status: "succeeded", started_at: now, ended_at: now });
insert("run_events", { run_id: "run-1", stream: "assistant", data: "The total counts the discount once now.", ts: now });
insert("preferences", { key: "onboardingDismissed", value: "dismissed", updated_at: now });
db.close();
