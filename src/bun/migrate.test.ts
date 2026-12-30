import { test, expect, describe } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { migrate, splitSqlStatements, type Migration } from "./migrate.ts";
import reseedBuiltins from "./migrations/024_reseed_harness_builtins.sql" with { type: "text" };
import retireGemini3ProPreview from "./migrations/049_retire_gemini_3_pro_preview.sql" with { type: "text" };
import normalizeCursorGrok47 from "./migrations/055_normalize_cursor_grok_4_7.sql" with { type: "text" };
import normalizeCursorOpus55 from "./migrations/056_normalize_cursor_opus_5_5.sql" with { type: "text" };
import normalizeCursorSonnet55 from "./migrations/060_normalize_cursor_sonnet_5_5.sql" with { type: "text" };
import normalizeCursorHaiku55 from "./migrations/062_normalize_cursor_haiku_5_5.sql" with { type: "text" };
import normalizeCursorGemini4Argon from "./migrations/064_normalize_cursor_gemini_4_argon.sql" with { type: "text" };
import antigravityEffortInModelId from "./migrations/065_antigravity_effort_in_model_id.sql" with { type: "text" };
import retireGemini37And35Flash from "./migrations/066_retire_gemini_3_7_and_3_5_flash.sql" with { type: "text" };
import retentionSweptTasks from "./migrations/067_retention_swept_tasks.sql" with { type: "text" };
import claudeSessionSeen from "./migrations/071_claude_session_seen.sql" with { type: "text" };
import taskSpeed from "./migrations/072_task_speed.sql" with { type: "text" };
import harnessProfileMcpServers from "./migrations/073_harness_profile_mcp_servers.sql" with { type: "text" };
import retireFxModels from "./migrations/074_retire_fx_models.sql" with { type: "text" };
import retireCodexGpt55 from "./migrations/075_retire_codex_gpt_5_5.sql" with { type: "text" };
import normalizeCursorNewFamilies from "./migrations/076_normalize_cursor_new_families.sql" with { type: "text" };
import copilotHarness from "./migrations/077_copilot_harness.sql" with { type: "text" };
import opencodeHarness from "./migrations/078_opencode_harness.sql" with { type: "text" };
import opencodeTaskFields from "./migrations/079_opencode_task_fields.sql" with { type: "text" };
import harnessAutoEnabled from "./migrations/080_harness_auto_enabled.sql" with { type: "text" };
import normalizeCursorFable52 from "./migrations/086_normalize_cursor_fable_5_2.sql" with { type: "text" };
import { migrations } from "./migrations/index.ts";
import { antigravityModelArg, cursorModelArg } from "../shared/types.ts";

// Minimal harnesses table matching the shape after 013 + 014 (adds `enabled`).
const HARNESSES_DDL = `
  CREATE TABLE harnesses (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('claude-code', 'codex')),
    label TEXT NOT NULL,
    is_builtin INTEGER NOT NULL DEFAULT 0,
    home TEXT, bin TEXT, env_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1
  );`;

test("applies pending migrations in order, skips already-applied ones", () => {
  const db = new Database(":memory:");
  const m: Migration[] = [
    { id: "001_init", sql: "CREATE TABLE foo (id INTEGER);" },
    { id: "002_add",  sql: "CREATE TABLE bar (id INTEGER);" },
  ];

  expect(migrate(db, m)).toEqual(["001_init", "002_add"]);
  expect(migrate(db, m)).toEqual([]); // idempotent

  const extra: Migration = { id: "003_extra", sql: "CREATE TABLE baz (id INTEGER);" };
  expect(migrate(db, [...m, extra])).toEqual(["003_extra"]);

  const tables = db.query<{ name: string }, []>(
    `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`,
  ).all().map((r) => r.name);
  expect(tables).toEqual(["_migrations", "bar", "baz", "foo"]);
});

test("skips a renamed migration when a legacy alias is already applied", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE runs (id TEXT PRIMARY KEY, cursor_session_id TEXT);
    CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
    INSERT INTO _migrations (id, applied_at) VALUES ('025_cursor_session_id', 1);
  `);

  const renamed: Migration = {
    id: "033_cursor_session_id",
    aliases: ["025_cursor_session_id"],
    sql: "ALTER TABLE runs ADD COLUMN cursor_session_id TEXT;",
  };

  expect(migrate(db, [renamed])).toEqual([]);
  expect(migrate(db, [renamed])).toEqual([]);

  const applied = db
    .query<{ id: string }, []>(`SELECT id FROM _migrations ORDER BY id`)
    .all()
    .map((r) => r.id);
  expect(applied).toEqual(["025_cursor_session_id", "033_cursor_session_id"]);
});

test("rolls back a failing migration so it can be retried", () => {
  const db = new Database(":memory:");
  const bad: Migration = {
    id: "001_bad",
    sql: "CREATE TABLE ok (id INTEGER); INSERT INTO missing VALUES (1);",
  };
  expect(() => migrate(db, [bad])).toThrow();

  const applied = db.query<{ id: string }, []>(`SELECT id FROM _migrations`).all();
  expect(applied).toEqual([]);

  const hasOk = db.query<{ name: string }, []>(
    `SELECT name FROM sqlite_master WHERE name='ok'`,
  ).all();
  expect(hasOk).toEqual([]);
});

test("a CHECK-constraint failure mid-migration rolls back statements that ran before AND after it", () => {
  // Regression: `Database.exec()`/`.run()` given a multi-statement string
  // does NOT stop at a failing statement the way the "rolls back a failing
  // migration" test above might suggest — that test's failure ("no such
  // table") is a different SQLite error class than a CHECK-constraint
  // violation, and only the former aborts the batch. Verified directly
  // against bun:sqlite: a 3-statement string where statement 2 violates a
  // CHECK constraint throws no error at all, and statement 3 (which would
  // succeed on its own) still runs. For the table-rebuild recipe several
  // migrations use (CREATE new / INSERT...SELECT / DROP old / RENAME), that
  // silently no-ops the row copy on a CHECK violation while the DROP and
  // RENAME after it still execute — permanently replacing the old table
  // with an empty one, with no thrown error to catch. This is why
  // `migrate()` runs each statement through its own `db.run()` call
  // (`splitSqlStatements`) instead of one `db.exec()` per file.
  const db = new Database(":memory:");
  const bad: Migration = {
    id: "001_bad_check",
    sql: `
      CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL CHECK (v IN ('a', 'b')));
      INSERT INTO t (id, v) VALUES (1, 'z');
      INSERT INTO t (id, v) VALUES (2, 'b');
    `,
  };
  expect(() => migrate(db, [bad])).toThrow(/CHECK constraint failed/);

  // Whole migration rolled back — not just the table create, but also the
  // second INSERT that would have succeeded on its own.
  const tables = db.query<{ name: string }, []>(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='t'`,
  ).all();
  expect(tables).toEqual([]);
  const applied = db.query<{ id: string }, []>(`SELECT id FROM _migrations`).all();
  expect(applied).toEqual([]);
});

test("splitSqlStatements respects semicolons inside string literals and comments", () => {
  const sql = `
    -- a comment; with a semicolon
    INSERT INTO t (v) VALUES ('has; a semicolon'' and '' quotes');
    /* block; comment */
    INSERT INTO t (v) VALUES ('second');
  `;
  const statements = splitSqlStatements(sql);
  expect(statements).toHaveLength(2);
  expect(statements[0]).toContain("has; a semicolon");
  expect(statements[1]).toContain("second");
});

test("024_reseed_harness_builtins restores wiped builtins, is idempotent, and preserves enabled", () => {
  const db = new Database(":memory:");
  db.exec(HARNESSES_DDL);

  // Simulate the damaged prod state: builtins wiped out by a bad table rebuild.
  expect(db.query(`SELECT COUNT(*) n FROM harnesses`).get() as { n: number }).toEqual({ n: 0 });

  db.exec(reseedBuiltins);
  const afterFirst = db
    .query<{ id: string; kind: string; enabled: number; is_builtin: number }, []>(
      `SELECT id, kind, enabled, is_builtin FROM harnesses ORDER BY id`,
    )
    .all();
  expect(afterFirst).toEqual([
    { id: "claude-code", kind: "claude-code", enabled: 1, is_builtin: 1 },
    { id: "codex", kind: "codex", enabled: 0, is_builtin: 1 },
  ]);

  // Idempotent: re-running does not duplicate or overwrite. Flip claude-code
  // off first to prove OR IGNORE leaves an existing row's enabled untouched.
  db.run(`UPDATE harnesses SET enabled = 0 WHERE id = 'claude-code'`);
  db.exec(reseedBuiltins);
  const afterSecond = db
    .query<{ id: string; enabled: number }, []>(`SELECT id, enabled FROM harnesses ORDER BY id`)
    .all();
  expect(afterSecond).toEqual([
    { id: "claude-code", enabled: 0 }, // preserved, not reset to 1
    { id: "codex", enabled: 0 },
  ]);
});

test("049_retire_gemini_3_pro_preview rewrites only tasks pinned to the shut-down id (any harness), clears the stale lastModel:gemini preference, normalizes suffixed Cursor Gemini Flash variants to base id + effort, idempotently", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    INSERT INTO harnesses (id, kind) VALUES
      ('gemini', 'gemini'), ('gemini-2', 'gemini'),
      ('cursor', 'cursor'), ('cursor-2', 'cursor'),
      ('fx', 'fx'), ('codex', 'codex');
  `);

  db.exec(`
    INSERT INTO tasks (id, agent, model, effort) VALUES
      ('t01', 'gemini', 'gemini-3-pro-preview', NULL),
      ('t02', 'gemini-2', 'gemini-3-pro-preview', NULL),
      ('t03', 'gemini', 'gemini-3.7-flash', NULL),
      ('t04', 'cursor', 'gemini-3.1-pro', 'high'),
      ('t05', 'fx', 'google/gemini-3.1-pro-preview', NULL),
      ('t06', 'codex', 'gpt-5.6-sol', 'high'),
      ('t07', 'gemini', NULL, NULL),
      ('t08', 'cursor', 'gemini-3.8-flash-high', NULL),
      ('t09', 'cursor-2', 'gemini-3.7-flash-low', 'high'),
      ('t10', 'cursor', 'gemini-3.8-flash-medium', 'medium'),
      ('t11', 'gemini', 'gemini-3.8-flash-medium', NULL),
      ('t12', 'cursor', 'gemini-3.6-flash', 'minimal');
  `);

  db.exec(`
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:gemini', 'gemini-3-pro-preview', 1),
      ('lastModel:codex', 'gpt-5.6-sol', 1),
      ('lastMode:gemini', 'auto', 1),
      ('lastModel:cursor', 'gemini-3.1-pro', 1);
  `);

  const readAll = () =>
    db
      .query<{ id: string; agent: string; model: string | null; effort: string | null }, []>(
        `SELECT id, agent, model, effort FROM tasks ORDER BY id`,
      )
      .all();

  const readPrefs = () =>
    db
      .query<{ key: string; value: string }, []>(
        `SELECT key, value FROM preferences ORDER BY key`,
      )
      .all();

  db.exec(retireGemini3ProPreview);
  expect(readAll()).toEqual([
    { id: "t01", agent: "gemini", model: "gemini-3.1-pro-preview", effort: null }, // rewritten
    { id: "t02", agent: "gemini-2", model: "gemini-3.1-pro-preview", effort: null }, // rewritten — additional-account harness, no join needed
    { id: "t03", agent: "gemini", model: "gemini-3.7-flash", effort: null }, // untouched
    { id: "t04", agent: "cursor", model: "gemini-3.1-pro", effort: "high" }, // untouched — different literal
    { id: "t05", agent: "fx", model: "google/gemini-3.1-pro-preview", effort: null }, // untouched — different literal
    { id: "t06", agent: "codex", model: "gpt-5.6-sol", effort: "high" }, // untouched — unrelated kind
    { id: "t07", agent: "gemini", model: null, effort: null }, // untouched — still NULL
    { id: "t08", agent: "cursor", model: "gemini-3.8-flash", effort: "high" }, // variant → base + effort
    { id: "t09", agent: "cursor-2", model: "gemini-3.7-flash", effort: "low" }, // variant wins over a stale effort; additional cursor harness via the kind join
    { id: "t10", agent: "cursor", model: "gemini-3.8-flash", effort: "medium" }, // variant → base, effort already matched
    { id: "t11", agent: "gemini", model: "gemini-3.8-flash-medium", effort: null }, // untouched — not a cursor-kind harness
    { id: "t12", agent: "cursor", model: "gemini-3.6-flash", effort: "minimal" }, // untouched — already base + effort
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:gemini", value: "auto" }, // untouched — not a lastModel key
    { key: "lastModel:codex", value: "gpt-5.6-sol" }, // untouched — other kind
    { key: "lastModel:cursor", value: "gemini-3.1-pro" }, // untouched — other kind
    // lastModel:gemini (the dead id) is gone
  ]);

  // Idempotent: re-applying against the already-rewritten rows is a no-op
  // for both tables.
  const tasksBeforeSecond = readAll();
  const prefsBeforeSecond = readPrefs();
  db.exec(retireGemini3ProPreview);
  expect(readAll()).toEqual(tasksBeforeSecond);
  expect(readPrefs()).toEqual(prefsBeforeSecond);
});

test("049 leaves a lastModel:gemini pref that already points at a live model alone", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:gemini', 'gemini-3.7-flash', 1);
  `);

  db.exec(retireGemini3ProPreview);

  const prefs = db
    .query<{ key: string; value: string }, []>(
      `SELECT key, value FROM preferences ORDER BY key`,
    )
    .all();
  expect(prefs).toEqual([{ key: "lastModel:gemini", value: "gemini-3.7-flash" }]);
});

test("054 is registered right after 053 in the migrations index", () => {
  // Located by id, not by distance from the end — 055 appended after it.
  const at = migrations.findIndex((m) => m.id === "054_account_usage");
  expect(at).toBeGreaterThan(0);
  const last = migrations[at];
  expect(last?.sql).toContain("CREATE TABLE usage_files");
  expect(last?.sql).toContain("CREATE TABLE usage_daily");
  expect(last?.sql).toContain("CREATE TABLE usage_seen");
  const prev = migrations[at - 1];
  expect(prev?.id).toBe("053_task_agent_profile");
  expect(prev?.sql).toContain("ADD COLUMN agent_profile_id TEXT");
  expect(prev?.sql).toContain("ADD COLUMN agent_profile TEXT");
});

test("055_normalize_cursor_grok_4_7 folds suffixed grok-4.7 variants into base id + effort + fast on cursor-kind tasks, agent profiles and the lastModel:cursor pref, idempotently", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_profiles (
      id TEXT PRIMARY KEY,
      harness_id TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    INSERT INTO harnesses (id, kind) VALUES
      ('cursor', 'cursor'), ('cursor-2', 'cursor'), ('fx', 'fx'), ('codex', 'codex');
  `);

  db.exec(`
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'cursor', 'grok-4.7-high', NULL, 0),
      ('t02', 'cursor-2', 'grok-4.7-xhigh-fast', 'low', 0),
      ('t03', 'cursor', 'grok-4.7-medium', 'medium', 1),
      ('t04', 'cursor', 'grok-4.7-low-fast', NULL, 1),
      ('t05', 'cursor', 'grok-4.7', 'high', 1),
      ('t06', 'cursor', 'cursor-grok-4.6', 'xhigh', 0),
      ('t07', 'cursor', 'cursor-grok-4.6-high', NULL, 0),
      ('t08', 'fx', 'spacexai/grok-4.7', NULL, 0),
      ('t09', 'codex', 'grok-4.7-high', 'high', 0),
      ('t10', 'cursor', NULL, NULL, 0),
      ('t11', 'cursor', 'grok-4.7-max', NULL, 0);
  `);

  db.exec(`
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'cursor', 'grok-4.7-xhigh', NULL, 0),
      ('p02', 'cursor-2', 'grok-4.7-high-fast', 'high', 0),
      ('p03', 'cursor', 'grok-4.7', 'medium', 0),
      ('p04', 'codex', 'grok-4.7-low', NULL, 0);
  `);

  db.exec(`
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'grok-4.7-high-fast', 1),
      ('lastModel:codex', 'grok-4.7-high', 1),
      ('lastMode:cursor', 'auto', 1);
  `);

  const readTasks = () =>
    db
      .query<{ id: string; model: string | null; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM tasks ORDER BY id`,
      )
      .all();
  const readProfiles = () =>
    db
      .query<{ id: string; model: string; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM agent_profiles ORDER BY id`,
      )
      .all();
  const readPrefs = () =>
    db
      .query<{ key: string; value: string; updated_at: number }, []>(
        `SELECT key, value, updated_at FROM preferences ORDER BY key`,
      )
      .all();

  db.exec(normalizeCursorGrok47);
  expect(readTasks()).toEqual([
    { id: "t01", model: "grok-4.7", effort: "high", fast: 0 }, // variant → base + effort
    { id: "t02", model: "grok-4.7", effort: "xhigh", fast: 1 }, // variant wins over a stale effort; -fast sets fast; additional cursor harness via the kind join
    { id: "t03", model: "grok-4.7", effort: "medium", fast: 0 }, // stale fast=1 cleared — the verbatim id ran the regular tier
    { id: "t04", model: "grok-4.7", effort: "low", fast: 1 },
    { id: "t05", model: "grok-4.7", effort: "high", fast: 1 }, // untouched — already base + effort + fast
    { id: "t06", model: "cursor-grok-4.6", effort: "xhigh", fast: 0 }, // untouched — other model
    { id: "t07", model: "cursor-grok-4.6-high", effort: null, fast: 0 }, // untouched — 4.6 variants are out of scope
    { id: "t08", model: "spacexai/grok-4.7", effort: null, fast: 0 }, // untouched — fx id
    { id: "t09", model: "grok-4.7-high", effort: "high", fast: 0 }, // untouched — not a cursor-kind harness
    { id: "t10", model: null, effort: null, fast: 0 }, // untouched — still NULL
    { id: "t11", model: "grok-4.7-max", effort: null, fast: 0 }, // untouched — not a real variant id
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "grok-4.7", effort: "xhigh", fast: 0 },
    { id: "p02", model: "grok-4.7", effort: "high", fast: 1 },
    { id: "p03", model: "grok-4.7", effort: "medium", fast: 0 }, // untouched
    { id: "p04", model: "grok-4.7-low", effort: null, fast: 0 }, // untouched — not a cursor-kind harness
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:cursor", value: "auto", updated_at: 1 }, // untouched — not a lastModel key
    { key: "lastModel:codex", value: "grok-4.7-high", updated_at: 1 }, // untouched — other kind
    { key: "lastModel:cursor", value: "grok-4.7", updated_at: 1 }, // variant → base
  ]);

  // Idempotent: re-applying against the already-normalized rows is a no-op.
  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorGrok47);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("056_normalize_cursor_opus_5_5 folds suffixed claude-opus-5-5 variants into base id + effort + fast on cursor-kind tasks, agent profiles and the lastModel:cursor pref, idempotently", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_profiles (
      id TEXT PRIMARY KEY,
      harness_id TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    INSERT INTO harnesses (id, kind) VALUES
      ('cursor', 'cursor'), ('cursor-2', 'cursor'), ('fx', 'fx'), ('codex', 'codex');
  `);

  db.exec(`
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'cursor', 'claude-opus-5-5-high', NULL, 0),
      ('t02', 'cursor-2', 'claude-opus-5-5-xhigh-fast', 'low', 0),
      ('t03', 'cursor', 'claude-opus-5-5-medium', 'medium', 1),
      ('t04', 'cursor', 'claude-opus-5-5-low-fast', NULL, 1),
      ('t05', 'cursor', 'claude-opus-5-5-max', NULL, 0),
      ('t06', 'cursor', 'claude-opus-5-5', 'high', 1),
      ('t07', 'cursor', 'claude-opus-5-thinking-high', NULL, 0),
      ('t08', 'cursor', 'claude-opus-5', NULL, 0),
      ('t09', 'fx', 'anthropic/claude-opus-5.5', NULL, 0),
      ('t10', 'codex', 'claude-opus-5-5-high', 'high', 0),
      ('t11', 'cursor', NULL, NULL, 0),
      ('t12', 'cursor', 'claude-opus-5-5-minimal', NULL, 0);
  `);

  db.exec(`
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'cursor', 'claude-opus-5-5-xhigh', NULL, 0),
      ('p02', 'cursor-2', 'claude-opus-5-5-high-fast', 'high', 0),
      ('p03', 'cursor', 'claude-opus-5-5', 'medium', 0),
      ('p04', 'codex', 'claude-opus-5-5-low', NULL, 0);
  `);

  db.exec(`
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'claude-opus-5-5-high-fast', 1),
      ('lastModel:codex', 'claude-opus-5-5-high', 1),
      ('lastMode:cursor', 'auto', 1);
  `);

  const readTasks = () =>
    db
      .query<{ id: string; model: string | null; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM tasks ORDER BY id`,
      )
      .all();
  const readProfiles = () =>
    db
      .query<{ id: string; model: string; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM agent_profiles ORDER BY id`,
      )
      .all();
  const readPrefs = () =>
    db
      .query<{ key: string; value: string; updated_at: number }, []>(
        `SELECT key, value, updated_at FROM preferences ORDER BY key`,
      )
      .all();

  db.exec(normalizeCursorOpus55);
  expect(readTasks()).toEqual([
    { id: "t01", model: "claude-opus-5-5", effort: "high", fast: 0 }, // variant → base + effort
    { id: "t02", model: "claude-opus-5-5", effort: "xhigh", fast: 1 }, // variant wins over a stale effort; -fast sets fast; additional cursor harness via the kind join
    { id: "t03", model: "claude-opus-5-5", effort: "medium", fast: 0 }, // stale fast=1 cleared — the verbatim id ran the regular tier
    { id: "t04", model: "claude-opus-5-5", effort: "low", fast: 1 },
    { id: "t05", model: "claude-opus-5-5", effort: "max", fast: 0 }, // variant → base + effort (max IS a real Opus 5.5 tier, unlike grok-4.7's)
    { id: "t06", model: "claude-opus-5-5", effort: "high", fast: 1 }, // untouched — already base + effort + fast
    { id: "t07", model: "claude-opus-5-thinking-high", effort: null, fast: 0 }, // untouched — Opus 5 variant, no `-5-5-`
    { id: "t08", model: "claude-opus-5", effort: null, fast: 0 }, // untouched — other model (Opus 5, not 5.5)
    { id: "t09", model: "anthropic/claude-opus-5.5", effort: null, fast: 0 }, // untouched — fx id
    { id: "t10", model: "claude-opus-5-5-high", effort: "high", fast: 0 }, // untouched — not a cursor-kind harness
    { id: "t11", model: null, effort: null, fast: 0 }, // untouched — still NULL
    { id: "t12", model: "claude-opus-5-5-minimal", effort: null, fast: 0 }, // untouched — not a real variant id
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "claude-opus-5-5", effort: "xhigh", fast: 0 },
    { id: "p02", model: "claude-opus-5-5", effort: "high", fast: 1 },
    { id: "p03", model: "claude-opus-5-5", effort: "medium", fast: 0 }, // untouched
    { id: "p04", model: "claude-opus-5-5-low", effort: null, fast: 0 }, // untouched — not a cursor-kind harness
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:cursor", value: "auto", updated_at: 1 }, // untouched — not a lastModel key
    { key: "lastModel:codex", value: "claude-opus-5-5-high", updated_at: 1 }, // untouched — other kind
    { key: "lastModel:cursor", value: "claude-opus-5-5", updated_at: 1 }, // variant → base
  ]);

  // Idempotent: re-applying against the already-normalized rows is a no-op.
  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorOpus55);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("056 (cursor Opus 5.5) sits right after 055, followed by the renumbered pipelines pair 057/058 with their pre-merge ids as aliases", () => {
  const at = migrations.findIndex((m) => m.id === "056_normalize_cursor_opus_5_5");
  expect(migrations[at - 1]?.id).toBe("055_normalize_cursor_grok_4_7");
  expect(migrations[at]?.sql).toContain("claude-opus-5-5");
  // Pipelines landed on a branch as 056/057 while `main` took 056 above —
  // renumbered on merge; a dev DB that already applied them under the old
  // ids must not re-run them, hence the aliases.
  expect(migrations[at + 1]?.id).toBe("057_pipelines");
  expect(migrations[at + 1]?.aliases).toEqual(["056_pipelines"]);
  expect(migrations[at + 2]?.id).toBe("058_task_pipeline");
  expect(migrations[at + 2]?.aliases).toEqual(["057_task_pipeline"]);
  // 059 (L-S8): the partial `tasks(pipeline_id)` index the pipeline-parent
  // lookups were missing — appended after the renumbered pair (060, the
  // cursor Sonnet 5.5 normalization, follows it — pinned by its own test).
  expect(migrations[at + 3]?.id).toBe("059_task_pipeline_id_index");
  expect(migrations[at + 3]?.aliases).toBeUndefined();
  expect(migrations[at + 3]?.sql).toContain("CREATE INDEX IF NOT EXISTS idx_tasks_pipeline_id ON tasks(pipeline_id) WHERE pipeline_id IS NOT NULL");
});

test("059 creates the partial tasks(pipeline_id) index, is idempotent, and only indexes non-NULL pipeline_id rows", () => {
  const db = new Database(":memory:");
  migrate(db, migrations);
  const idx = db
    .query<{ name: string; sql: string }, []>(
      `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_pipeline_id'`,
    )
    .get();
  expect(idx?.sql).toContain("WHERE pipeline_id IS NOT NULL");
  // Re-running the migration set is a no-op (recorded in `_migrations`), and
  // the statement itself is `IF NOT EXISTS`, so applying it a second time
  // by hand doesn't throw either.
  migrate(db, migrations);
  db.exec(migrations.find((m) => m.id === "059_task_pipeline_id_index")!.sql);
  // The query planner actually uses the partial index for the parent lookup
  // `pipelines.taskCounts()` runs.
  const plan = db
    .query<{ detail: string }, []>(
      `EXPLAIN QUERY PLAN SELECT pipeline_id, COUNT(*) FROM tasks WHERE pipeline_id IS NOT NULL GROUP BY pipeline_id`,
    )
    .all();
  expect(plan.some((row) => row.detail.includes("idx_tasks_pipeline_id"))).toBe(true);
  db.close();
});

test("060_normalize_cursor_sonnet_5_5 folds suffixed claude-sonnet-5-5 variants into base id + effort (fast reset to 0) on cursor-kind tasks, agent profiles and the lastModel:cursor pref, idempotently", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_profiles (
      id TEXT PRIMARY KEY,
      harness_id TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    INSERT INTO harnesses (id, kind) VALUES
      ('cursor', 'cursor'), ('cursor-2', 'cursor'), ('fx', 'fx'), ('codex', 'codex');
  `);

  db.exec(`
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'cursor', 'claude-sonnet-5-5-high', NULL, 0),
      ('t02', 'cursor-2', 'claude-sonnet-5-5-xhigh', 'low', 0),
      ('t03', 'cursor', 'claude-sonnet-5-5-medium', 'medium', 1),
      ('t04', 'cursor', 'claude-sonnet-5-5-low', NULL, 1),
      ('t05', 'cursor', 'claude-sonnet-5-5-max', NULL, 0),
      ('t06', 'cursor', 'claude-sonnet-5-5', 'high', 1),
      ('t07', 'cursor', 'claude-sonnet-5-max', NULL, 0),
      ('t08', 'cursor', 'claude-opus-5-5-high', NULL, 0),
      ('t09', 'fx', 'anthropic/claude-sonnet-5.5', NULL, 0),
      ('t10', 'codex', 'claude-sonnet-5-5-high', 'high', 0),
      ('t11', 'cursor', NULL, NULL, 0),
      ('t12', 'cursor', 'claude-sonnet-5-5-minimal', NULL, 0);
  `);

  db.exec(`
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'cursor', 'claude-sonnet-5-5-xhigh', NULL, 0),
      ('p02', 'cursor-2', 'claude-sonnet-5-5-high', 'high', 1),
      ('p03', 'cursor', 'claude-sonnet-5-5', 'medium', 0),
      ('p04', 'codex', 'claude-sonnet-5-5-low', NULL, 0);
  `);

  db.exec(`
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'claude-sonnet-5-5-high', 1),
      ('lastModel:codex', 'claude-sonnet-5-5-high', 1),
      ('lastMode:cursor', 'auto', 1);
  `);

  const readTasks = () =>
    db
      .query<{ id: string; model: string | null; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM tasks ORDER BY id`,
      )
      .all();
  const readProfiles = () =>
    db
      .query<{ id: string; model: string; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM agent_profiles ORDER BY id`,
      )
      .all();
  const readPrefs = () =>
    db
      .query<{ key: string; value: string; updated_at: number }, []>(
        `SELECT key, value, updated_at FROM preferences ORDER BY key`,
      )
      .all();

  db.exec(normalizeCursorSonnet55);
  expect(readTasks()).toEqual([
    { id: "t01", model: "claude-sonnet-5-5", effort: "high", fast: 0 }, // variant → base + effort
    { id: "t02", model: "claude-sonnet-5-5", effort: "xhigh", fast: 0 }, // variant wins over a stale effort; additional cursor harness via the kind join
    { id: "t03", model: "claude-sonnet-5-5", effort: "medium", fast: 0 }, // stale fast=1 cleared — the verbatim id ran the regular tier
    { id: "t04", model: "claude-sonnet-5-5", effort: "low", fast: 0 }, // stale fast=1 cleared — no -fast forms exist for Sonnet 5.5
    { id: "t05", model: "claude-sonnet-5-5", effort: "max", fast: 0 }, // variant → base + effort (max IS a real Sonnet 5.5 tier)
    { id: "t06", model: "claude-sonnet-5-5", effort: "high", fast: 1 }, // untouched — already the base id (not in the variant list)
    { id: "t07", model: "claude-sonnet-5-max", effort: null, fast: 0 }, // untouched — Sonnet 5 variant, no `-5-5-`
    { id: "t08", model: "claude-opus-5-5-high", effort: null, fast: 0 }, // untouched — Opus 5.5 variant (056's territory)
    { id: "t09", model: "anthropic/claude-sonnet-5.5", effort: null, fast: 0 }, // untouched — fx id
    { id: "t10", model: "claude-sonnet-5-5-high", effort: "high", fast: 0 }, // untouched — not a cursor-kind harness
    { id: "t11", model: null, effort: null, fast: 0 }, // untouched — still NULL
    { id: "t12", model: "claude-sonnet-5-5-minimal", effort: null, fast: 0 }, // untouched — not a real variant id
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "claude-sonnet-5-5", effort: "xhigh", fast: 0 },
    { id: "p02", model: "claude-sonnet-5-5", effort: "high", fast: 0 }, // stale fast=1 cleared
    { id: "p03", model: "claude-sonnet-5-5", effort: "medium", fast: 0 }, // untouched
    { id: "p04", model: "claude-sonnet-5-5-low", effort: null, fast: 0 }, // untouched — not a cursor-kind harness
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:cursor", value: "auto", updated_at: 1 }, // untouched — not a lastModel key
    { key: "lastModel:codex", value: "claude-sonnet-5-5-high", updated_at: 1 }, // untouched — other kind
    { key: "lastModel:cursor", value: "claude-sonnet-5-5", updated_at: 1 }, // variant → base
  ]);

  // Idempotent: re-applying against the already-normalized rows is a no-op.
  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorSonnet55);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("060 (cursor Sonnet 5.5) sits right after 059, with its pre-rebase id as an alias", () => {
  const at = migrations.findIndex((m) => m.id === "060_normalize_cursor_sonnet_5_5");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("059_task_pipeline_id_index");
  // 061 still follows 060. 062 (Haiku 5.5) is what moved "last" off 061.
  expect(migrations[at + 1]?.id).toBe("061_antigravity_harness");
  // Written on its branch as 057 while `main` took 057–059 for pipelines —
  // renumbered on rebase; a dev DB that applied it under the old id must not
  // re-run it, hence the alias (the SQL is idempotent either way).
  expect(migrations[at]?.aliases).toEqual(["057_normalize_cursor_sonnet_5_5"]);
  expect(migrations[at]?.sql).toContain("claude-sonnet-5-5");
});

test("062_normalize_cursor_haiku_5_5 folds claude-haiku-5-5-thinking-* ids into base id + effort (fast reset to 0) on cursor-kind tasks, agent profiles and the lastModel:cursor pref, idempotently", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (id TEXT PRIMARY KEY, kind TEXT NOT NULL);
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE agent_profiles (
      id TEXT PRIMARY KEY,
      harness_id TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT,
      fast INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO harnesses (id, kind) VALUES
      ('cursor', 'cursor'), ('cursor-2', 'cursor'), ('fx', 'fx'), ('codex', 'codex');
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'cursor', 'claude-haiku-5-5-thinking-max', NULL, 0),
      ('t02', 'cursor-2', 'claude-haiku-5-5-thinking-xhigh', 'low', 0),
      ('t03', 'cursor', 'claude-haiku-5-5-thinking-high', NULL, 1),
      ('t04', 'cursor', 'claude-haiku-5-5-thinking-medium', 'high', 0),
      ('t05', 'cursor', 'claude-haiku-5-5-thinking-low', NULL, 0),
      ('t06', 'cursor', 'claude-haiku-5-5-low', NULL, 0),
      ('t07', 'cursor', 'claude-haiku-5-5-thinking-minimal', NULL, 0),
      ('t08', 'cursor', 'claude-sonnet-5-5-high', NULL, 0),
      ('t09', 'fx', 'anthropic/claude-haiku-5.5', NULL, 0),
      ('t10', 'cursor', NULL, NULL, 0),
      ('t11', 'codex', 'claude-haiku-5-5-thinking-high', 'high', 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'cursor', 'claude-haiku-5-5-thinking-xhigh', NULL, 0),
      ('p02', 'cursor-2', 'claude-haiku-5-5-thinking-high', 'low', 1),
      ('p03', 'codex', 'claude-haiku-5-5-thinking-low', NULL, 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'claude-haiku-5-5-thinking-medium', 1),
      ('lastModel:codex', 'claude-haiku-5-5-thinking-medium', 1),
      ('lastMode:cursor', 'auto', 1);
  `);

  const readTasks = () =>
    db
      .query<{ id: string; model: string | null; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM tasks ORDER BY id`,
      )
      .all();
  const readProfiles = () =>
    db
      .query<{ id: string; model: string; effort: string | null; fast: number }, []>(
        `SELECT id, model, effort, fast FROM agent_profiles ORDER BY id`,
      )
      .all();
  const readPrefs = () =>
    db
      .query<{ key: string; value: string; updated_at: number }, []>(
        `SELECT key, value, updated_at FROM preferences ORDER BY key`,
      )
      .all();

  db.exec(normalizeCursorHaiku55);
  expect(readTasks()).toEqual([
    { id: "t01", model: "claude-haiku-5-5", effort: "max", fast: 0 },
    { id: "t02", model: "claude-haiku-5-5", effort: "xhigh", fast: 0 }, // variant wins over stale effort; extra cursor harness via kind join
    { id: "t03", model: "claude-haiku-5-5", effort: "high", fast: 0 }, // stale fast=1 cleared
    { id: "t04", model: "claude-haiku-5-5", effort: "medium", fast: 0 },
    { id: "t05", model: "claude-haiku-5-5", effort: "low", fast: 0 },
    { id: "t06", model: "claude-haiku-5-5-low", effort: null, fast: 0 }, // untouched — No Thinking row
    { id: "t07", model: "claude-haiku-5-5-thinking-minimal", effort: null, fast: 0 }, // untouched — not a real tier
    { id: "t08", model: "claude-sonnet-5-5-high", effort: null, fast: 0 }, // untouched — Sonnet
    { id: "t09", model: "anthropic/claude-haiku-5.5", effort: null, fast: 0 }, // untouched — fx id
    { id: "t10", model: null, effort: null, fast: 0 }, // untouched — NULL
    { id: "t11", model: "claude-haiku-5-5-thinking-high", effort: "high", fast: 0 }, // untouched — not cursor-kind
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "claude-haiku-5-5", effort: "xhigh", fast: 0 },
    { id: "p02", model: "claude-haiku-5-5", effort: "high", fast: 0 },
    { id: "p03", model: "claude-haiku-5-5-thinking-low", effort: null, fast: 0 }, // untouched — not cursor-kind
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:cursor", value: "auto", updated_at: 1 },
    { key: "lastModel:codex", value: "claude-haiku-5-5-thinking-medium", updated_at: 1 },
    { key: "lastModel:cursor", value: "claude-haiku-5-5", updated_at: 1 },
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorHaiku55);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("062 (cursor Haiku 5.5) is registered right after 061_antigravity_harness", () => {
  const at = migrations.findIndex((m) => m.id === "062_normalize_cursor_haiku_5_5");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("061_antigravity_harness");
  expect(migrations[at]?.sql).toContain("claude-haiku-5-5");
});

test("063 (task checkout branch) is registered right after 062 and adds the column", () => {
  const at = migrations.findIndex((m) => m.id === "063_task_checkout_branch");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("062_normalize_cursor_haiku_5_5");
  expect(migrations[at]?.sql).toContain("ADD COLUMN checkout_branch TEXT");
});

// Shared in-memory schema + readers for the 064-066 tests (same table shapes
// as the 062 test above). `tierColumn` picks the tier column the seed schema
// carries: the pre-072 boolean `fast` (default, what the 064-074 tests seed)
// or the post-072 `speed` text column (the 076 test). The readers return that
// column under its own name.
function makeModelMigrationDb(
  harnessRows: Array<[string, string]>,
  seedSql: string,
  tierColumn: "fast" | "speed" = "fast",
) {
  const tierDdl =
    tierColumn === "fast" ? "fast INTEGER NOT NULL DEFAULT 0" : "speed TEXT NOT NULL DEFAULT 'off'";
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE harnesses (id TEXT PRIMARY KEY, kind TEXT NOT NULL);
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      ${tierDdl}
    );
    CREATE TABLE agent_profiles (
      id TEXT PRIMARY KEY,
      harness_id TEXT NOT NULL,
      model TEXT NOT NULL,
      effort TEXT,
      ${tierDdl}
    );
    CREATE TABLE preferences (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const ins = db.prepare(`INSERT INTO harnesses (id, kind) VALUES (?, ?)`);
  for (const [id, kind] of harnessRows) ins.run(id, kind);
  db.exec(seedSql);
  return {
    db,
    readTasks: () =>
      db
        .query<{ id: string; model: string | null; effort: string | null; fast?: number; speed?: string }, []>(
          `SELECT id, model, effort, ${tierColumn} FROM tasks ORDER BY id`,
        )
        .all(),
    readProfiles: () =>
      db
        .query<{ id: string; model: string; effort: string | null; fast?: number; speed?: string }, []>(
          `SELECT id, model, effort, ${tierColumn} FROM agent_profiles ORDER BY id`,
        )
        .all(),
    readPrefs: () =>
      db
        .query<{ key: string; value: string; updated_at: number }, []>(
          `SELECT key, value, updated_at FROM preferences ORDER BY key`,
        )
        .all(),
  };
}

test("064_normalize_cursor_gemini_4_argon folds gemini-4-argon-* ids into base id + effort (fast reset to 0) on cursor-kind rows only, leaving antigravity's identical curated ids verbatim, idempotently", () => {
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["cursor", "cursor"],
      ["cursor-2", "cursor"],
      ["antigravity", "antigravity"],
      ["fx", "fx"],
      ["codex", "codex"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'cursor', 'gemini-4-argon-high', NULL, 0),
      ('t02', 'cursor-2', 'gemini-4-argon-medium', 'low', 0),
      ('t03', 'cursor', 'gemini-4-argon-low', NULL, 1),
      ('t04', 'antigravity', 'gemini-4-argon-high', NULL, 0),
      ('t05', 'cursor', 'gemini-4-argon', 'high', 0),
      ('t06', 'cursor', 'gemini-3.8-flash-high', NULL, 0),
      ('t07', 'fx', 'google/gemini-4-argon', NULL, 0),
      ('t08', 'cursor', NULL, NULL, 0),
      ('t09', 'codex', 'gemini-4-argon-high', 'high', 0),
      ('t10', 'antigravity', 'gemini-4-argon-low', 'low', 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'cursor', 'gemini-4-argon-high', NULL, 0),
      ('p02', 'cursor-2', 'gemini-4-argon-low', 'high', 1),
      ('p03', 'antigravity', 'gemini-4-argon-medium', NULL, 0),
      ('p04', 'codex', 'gemini-4-argon-low', NULL, 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'gemini-4-argon-medium', 1),
      ('lastModel:antigravity', 'gemini-4-argon-high', 1),
      ('lastModel:codex', 'gemini-4-argon-medium', 1),
      ('lastMode:cursor', 'auto', 1);
    `,
  );

  db.exec(normalizeCursorGemini4Argon);
  expect(readTasks()).toEqual([
    { id: "t01", model: "gemini-4-argon", effort: "high", fast: 0 },
    { id: "t02", model: "gemini-4-argon", effort: "medium", fast: 0 }, // variant wins over stale effort; extra cursor harness via kind join
    { id: "t03", model: "gemini-4-argon", effort: "low", fast: 0 }, // stale fast=1 cleared
    { id: "t04", model: "gemini-4-argon-high", effort: null, fast: 0 }, // untouched — antigravity's curated id (the kind-join control)
    { id: "t05", model: "gemini-4-argon", effort: "high", fast: 0 }, // untouched — already a bare base id
    { id: "t06", model: "gemini-3.8-flash-high", effort: null, fast: 0 }, // untouched — other model
    { id: "t07", model: "google/gemini-4-argon", effort: null, fast: 0 }, // untouched — fx id
    { id: "t08", model: null, effort: null, fast: 0 }, // untouched — NULL
    { id: "t09", model: "gemini-4-argon-high", effort: "high", fast: 0 }, // untouched — not cursor-kind
    { id: "t10", model: "gemini-4-argon-low", effort: "low", fast: 0 }, // untouched — antigravity
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "gemini-4-argon", effort: "high", fast: 0 },
    { id: "p02", model: "gemini-4-argon", effort: "low", fast: 0 },
    { id: "p03", model: "gemini-4-argon-medium", effort: null, fast: 0 }, // untouched — antigravity
    { id: "p04", model: "gemini-4-argon-low", effort: null, fast: 0 }, // untouched — not cursor-kind
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:cursor", value: "auto", updated_at: 1 },
    { key: "lastModel:antigravity", value: "gemini-4-argon-high", updated_at: 1 }, // untouched
    { key: "lastModel:codex", value: "gemini-4-argon-medium", updated_at: 1 }, // untouched
    { key: "lastModel:cursor", value: "gemini-4-argon", updated_at: 1 },
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorGemini4Argon);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("065_antigravity_effort_in_model_id clears effort on antigravity-kind tasks and agent profiles (model untouched) and deletes lastEffort:antigravity, idempotently", () => {
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["antigravity", "antigravity"],
      ["antigravity-2", "antigravity"],
      ["gemini", "gemini"],
      ["cursor", "cursor"],
      ["codex", "codex"],
      ["fx", "fx"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'antigravity', 'gemini-4-argon-high', 'high', 0),
      ('t02', 'antigravity-2', 'gemini-3.8-flash-low', 'max', 0),
      ('t03', 'antigravity', 'gemini-4-argon-medium', 'xhigh', 0),
      ('t04', 'antigravity', 'gemini-4-argon-low', NULL, 0),
      ('t05', 'gemini', 'gemini-3.8-flash', 'high', 0),
      ('t06', 'cursor', 'gemini-4-argon', 'high', 0),
      ('t07', 'codex', 'gpt-6-sol', 'xhigh', 0),
      ('t08', 'fx', 'google/gemini-4-argon', 'max', 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'antigravity', 'gemini-4-argon-high', 'high', 0),
      ('p02', 'antigravity-2', 'gemini-3.8-flash-medium', 'max', 0),
      ('p03', 'antigravity', 'gemini-4-argon-low', NULL, 0),
      ('p04', 'cursor', 'gemini-4-argon', 'high', 0),
      ('p05', 'gemini', 'gemini-3.8-flash', 'xhigh', 0),
      ('p06', 'codex', 'gpt-6-sol', 'max', 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastEffort:antigravity', 'high', 1),
      ('lastEffort:cursor', 'high', 1),
      ('lastModel:antigravity', 'gemini-4-argon-high', 1);
    `,
  );

  db.exec(antigravityEffortInModelId);
  expect(readTasks()).toEqual([
    { id: "t01", model: "gemini-4-argon-high", effort: null, fast: 0 },
    { id: "t02", model: "gemini-3.8-flash-low", effort: null, fast: 0 }, // extra antigravity harness via kind join
    { id: "t03", model: "gemini-4-argon-medium", effort: null, fast: 0 },
    { id: "t04", model: "gemini-4-argon-low", effort: null, fast: 0 }, // already NULL
    { id: "t05", model: "gemini-3.8-flash", effort: "high", fast: 0 }, // untouched — gemini
    { id: "t06", model: "gemini-4-argon", effort: "high", fast: 0 }, // untouched — cursor keeps base id + effort
    { id: "t07", model: "gpt-6-sol", effort: "xhigh", fast: 0 }, // untouched — codex
    { id: "t08", model: "google/gemini-4-argon", effort: "max", fast: 0 }, // untouched — fx
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "gemini-4-argon-high", effort: null, fast: 0 },
    { id: "p02", model: "gemini-3.8-flash-medium", effort: null, fast: 0 },
    { id: "p03", model: "gemini-4-argon-low", effort: null, fast: 0 },
    { id: "p04", model: "gemini-4-argon", effort: "high", fast: 0 }, // untouched — cursor
    { id: "p05", model: "gemini-3.8-flash", effort: "xhigh", fast: 0 }, // untouched — gemini
    { id: "p06", model: "gpt-6-sol", effort: "max", fast: 0 }, // untouched — codex
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastEffort:cursor", value: "high", updated_at: 1 }, // untouched
    { key: "lastModel:antigravity", value: "gemini-4-argon-high", updated_at: 1 }, // untouched
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(antigravityEffortInModelId);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("066_retire_gemini_3_7_and_3_5_flash moves gemini-kind 3.7/3.5 Flash rows to gemini-3.8-flash and antigravity-kind gemini-3.7-flash-<effort> rows to gemini-3.8-flash-<effort>, leaving cursor and fx rows alone, idempotently", () => {
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["gemini", "gemini"],
      ["gemini-2", "gemini"],
      ["antigravity", "antigravity"],
      ["antigravity-2", "antigravity"],
      ["cursor", "cursor"],
      ["fx", "fx"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'gemini', 'gemini-3.7-flash', NULL, 0),
      ('t02', 'gemini-2', 'gemini-3.5-flash', NULL, 0),
      ('t03', 'antigravity', 'gemini-3.7-flash-high', NULL, 0),
      ('t04', 'antigravity-2', 'gemini-3.7-flash-medium', NULL, 0),
      ('t05', 'antigravity', 'gemini-3.7-flash-low', NULL, 0),
      ('t06', 'cursor', 'gemini-3.7-flash', 'low', 0),
      ('t07', 'cursor', 'gemini-3.7-flash-high', NULL, 0),
      ('t08', 'gemini', 'gemini-3.8-flash', NULL, 0),
      ('t09', 'gemini', 'gemini-2.5-flash', NULL, 0),
      ('t10', 'gemini', NULL, NULL, 0),
      ('t11', 'fx', 'google/gemini-3.7-flash', NULL, 0),
      ('t12', 'cursor', 'gemini-3.5-flash', NULL, 0),
      ('t13', 'antigravity', 'gemini-3.7-flash', NULL, 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'gemini', 'gemini-3.7-flash', NULL, 0),
      ('p02', 'gemini-2', 'gemini-3.5-flash', NULL, 0),
      ('p03', 'antigravity', 'gemini-3.7-flash-high', NULL, 0),
      ('p04', 'antigravity-2', 'gemini-3.7-flash-low', NULL, 0),
      ('p05', 'cursor', 'gemini-3.7-flash', 'low', 0),
      ('p06', 'cursor', 'gemini-3.7-flash-medium', NULL, 0),
      ('p07', 'gemini', 'gemini-3.8-flash', NULL, 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:gemini', 'gemini-3.5-flash', 1),
      ('lastModel:antigravity', 'gemini-3.7-flash-low', 1),
      ('lastModel:cursor', 'gemini-3.7-flash', 1),
      ('lastMode:gemini', 'auto', 1);
    `,
  );

  db.exec(retireGemini37And35Flash);
  expect(readTasks()).toEqual([
    { id: "t01", model: "gemini-3.8-flash", effort: null, fast: 0 },
    { id: "t02", model: "gemini-3.8-flash", effort: null, fast: 0 }, // extra gemini harness via kind join
    { id: "t03", model: "gemini-3.8-flash-high", effort: null, fast: 0 },
    { id: "t04", model: "gemini-3.8-flash-medium", effort: null, fast: 0 },
    { id: "t05", model: "gemini-3.8-flash-low", effort: null, fast: 0 },
    { id: "t06", model: "gemini-3.7-flash", effort: "low", fast: 0 }, // untouched — Cursor keeps 3.7 Flash (the kind-join control)
    { id: "t07", model: "gemini-3.7-flash-high", effort: null, fast: 0 }, // untouched — cursor
    { id: "t08", model: "gemini-3.8-flash", effort: null, fast: 0 }, // untouched — already the successor
    { id: "t09", model: "gemini-2.5-flash", effort: null, fast: 0 }, // untouched — other model
    { id: "t10", model: null, effort: null, fast: 0 }, // untouched — NULL
    { id: "t11", model: "google/gemini-3.7-flash", effort: null, fast: 0 }, // untouched — fx id
    { id: "t12", model: "gemini-3.5-flash", effort: null, fast: 0 }, // untouched — cursor
    { id: "t13", model: "gemini-3.7-flash", effort: null, fast: 0 }, // untouched — bare id is not an antigravity row
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "gemini-3.8-flash", effort: null, fast: 0 },
    { id: "p02", model: "gemini-3.8-flash", effort: null, fast: 0 },
    { id: "p03", model: "gemini-3.8-flash-high", effort: null, fast: 0 },
    { id: "p04", model: "gemini-3.8-flash-low", effort: null, fast: 0 },
    { id: "p05", model: "gemini-3.7-flash", effort: "low", fast: 0 }, // untouched — cursor
    { id: "p06", model: "gemini-3.7-flash-medium", effort: null, fast: 0 }, // untouched — cursor
    { id: "p07", model: "gemini-3.8-flash", effort: null, fast: 0 },
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastMode:gemini", value: "auto", updated_at: 1 },
    { key: "lastModel:antigravity", value: "gemini-3.8-flash-low", updated_at: 1 },
    { key: "lastModel:cursor", value: "gemini-3.7-flash", updated_at: 1 }, // untouched — Cursor keeps it
    { key: "lastModel:gemini", value: "gemini-3.8-flash", updated_at: 1 },
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(retireGemini37And35Flash);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
});

test("066 (retire gemini 3.7/3.5 Flash) is registered after 065, after 064, after 063 (task checkout branch)", () => {
  const at = migrations.findIndex((m) => m.id === "066_retire_gemini_3_7_and_3_5_flash");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("065_antigravity_effort_in_model_id");
  expect(migrations[at - 2]?.id).toBe("064_normalize_cursor_gemini_4_argon");
  expect(migrations[at - 3]?.id).toBe("063_task_checkout_branch");
  expect(migrations[at]?.sql).toContain("gemini-3.8-flash");
  expect(migrations[at - 1]?.sql).toContain("lastEffort:antigravity");
  expect(migrations[at - 2]?.sql).toContain("gemini-4-argon");
});

test("067 (retention swept tasks) is registered right after 066", () => {
  const at = migrations.findIndex((m) => m.id === "067_retention_swept_tasks");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("066_retire_gemini_3_7_and_3_5_flash");
  expect(migrations[at]?.sql).toBe(retentionSweptTasks);
});

test("070 (imported claude session backfill) is registered right after 069", () => {
  const at = migrations.findIndex((m) => m.id === "070_imported_claude_session_backfill");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("069_imported_claude_session_unique");
  expect(migrations[at - 2]?.id).toBe("068_imported_claude_session");
  expect(migrations[at - 3]?.id).toBe("067_retention_swept_tasks");
  expect(migrations[at - 1]?.sql).toContain("tasks_imported_claude_session_uidx");
  expect(migrations[at]?.sql).toContain("imported_claude_session_id");
});

test("071 (claude session seen) is registered right after 070", () => {
  const at = migrations.findIndex((m) => m.id === "071_claude_session_seen");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("070_imported_claude_session_backfill");
  expect(migrations[at]?.sql).toBe(claudeSessionSeen);
});

test("074 (retire fx models) sits right after 073 (harness profile MCP servers), after 072 (task speed), after 071", () => {
  const at = migrations.findIndex((m) => m.id === "074_retire_fx_models");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("073_harness_profile_mcp_servers");
  expect(migrations[at - 2]?.id).toBe("072_task_speed");
  expect(migrations[at - 3]?.id).toBe("071_claude_session_seen");
  expect(migrations[at]?.sql).toBe(retireFxModels);
  expect(migrations[at - 1]?.sql).toBe(harnessProfileMcpServers);
  expect(migrations[at - 2]?.sql).toBe(taskSpeed);
});

test("077 (copilot harness) sits right after 076 (normalize cursor new families), right after 075 (retire codex gpt-5.5), right after 074 (retire fx models)", () => {
  const at = migrations.findIndex((m) => m.id === "077_copilot_harness");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("076_normalize_cursor_new_families");
  expect(migrations[at - 2]?.id).toBe("075_retire_codex_gpt_5_5");
  expect(migrations[at - 3]?.id).toBe("074_retire_fx_models");
  expect(migrations[at]?.sql).toBe(copilotHarness);
  expect(migrations[at - 1]?.sql).toBe(normalizeCursorNewFamilies);
  expect(migrations[at - 2]?.sql).toBe(retireCodexGpt55);
  expect(migrations[at - 3]?.sql).toBe(retireFxModels);
  // Authored as 075 before main claimed 075/076; the old id stays an alias.
  expect(migrations[at]?.aliases).toEqual(["075_copilot_harness"]);
});

test("071 moves the seen-id preference into claude_session_seen in order and drops the preference", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('claudeSessions.seenIds', '["a","b",3,"","c","a"]', 1000),
      ('claudeSessions.launchScan', '0', 1);
  `);
  db.exec(claudeSessionSeen);
  expect(
    db.query<{ key: string }, []>(`SELECT key FROM preferences ORDER BY key`).all().map((r) => r.key),
  ).toEqual(["claudeSessions.launchScan"]);
  const rows = db.query<{ session_id: string; seen_at: number }, []>(
    `SELECT session_id, seen_at FROM claude_session_seen ORDER BY seen_at`,
  ).all();
  // Oldest first, ending at the preference's write time. Non-strings and
  // blanks are dropped; a repeated id keeps its first position.
  expect(rows.map((r) => r.session_id)).toEqual(["a", "b", "c"]);
  expect(rows.at(-1)?.seen_at).toBeLessThanOrEqual(1000);
});

test("071 reads a malformed seen-id preference as empty instead of failing", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO preferences (key, value, updated_at) VALUES ('claudeSessions.seenIds', '{not json', 1);
  `);
  expect(() => db.exec(claudeSessionSeen)).not.toThrow();
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM claude_session_seen`).get()?.n).toBe(0);
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM preferences`).get()?.n).toBe(0);
});

test("067 creates retention_swept_tasks (cascading on task delete) and drops the old retention:sweptTasks preference only", () => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE tasks (id TEXT PRIMARY KEY);
    CREATE TABLE preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    INSERT INTO tasks (id) VALUES ('t1'), ('t2');
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('retention:sweptTasks', '{"t1":"1:4096:9"}', 1),
      ('retention:lastRunAt', '5', 1),
      ('theme', 'dark', 1);
  `);
  db.exec(retentionSweptTasks);
  expect(
    db.query<{ key: string }, []>(`SELECT key FROM preferences ORDER BY key`).all().map((r) => r.key),
  ).toEqual(["retention:lastRunAt", "theme"]);

  db.exec(`INSERT INTO retention_swept_tasks (task_id, sweep_key) VALUES ('t1', 'a'), ('t2', 'b')`);
  expect(() => db.exec(`INSERT INTO retention_swept_tasks (task_id, sweep_key) VALUES ('ghost', 'c')`)).toThrow();
  db.exec(`DELETE FROM tasks WHERE id = 't1'`);
  expect(
    db.query<{ task_id: string }, []>(`SELECT task_id FROM retention_swept_tasks`).all().map((r) => r.task_id),
  ).toEqual(["t2"]);
});

test("the Gemini 4 Argon migrations were renumbered 063-065 -> 064-066 when main took 063; their pre-merge ids stay as aliases so a DB that already applied them does not re-run them", () => {
  const renumbered = [
    ["064_normalize_cursor_gemini_4_argon", "063_normalize_cursor_gemini_4_argon"],
    ["065_antigravity_effort_in_model_id", "064_antigravity_effort_in_model_id"],
    ["066_retire_gemini_3_7_and_3_5_flash", "065_retire_gemini_3_7_and_3_5_flash"],
  ] as const;
  for (const [id, alias] of renumbered) {
    expect(migrations.find((m) => m.id === id)?.aliases).toEqual([alias]);
  }
  // Every id/alias is unique across the registry (an alias that equalled another
  // migration's id would silently mark that migration applied).
  const seen = new Set<string>();
  for (const m of migrations) {
    for (const key of [m.id, ...(m.aliases ?? [])]) {
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  }

  // A DB that applied the pre-merge ids (the branch's own dev data dir) gets
  // the renumbered rows recorded, not re-applied; main's 063 still runs.
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);
  `);
  const insert = db.prepare(`INSERT INTO _migrations (id, applied_at) VALUES (?, 1)`);
  for (const m of migrations) {
    if (m.id.startsWith("063_task_") || renumbered.some(([id]) => id === m.id)) continue;
    insert.run(m.id);
  }
  for (const [, alias] of renumbered) insert.run(alias);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, branch TEXT)`);
  const ran = migrate(db, migrations);
  expect(ran).toEqual(["063_task_checkout_branch"]);
  const ids = db.query<{ id: string }, []>(`SELECT id FROM _migrations`).all().map((r) => r.id);
  for (const [id] of renumbered) expect(ids).toContain(id);
});

function columnNames(db: Database, table: string): string[] {
  return db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map((r) => r.name);
}

test("072_task_speed turns fast 1/0 into speed fast/off on tasks and agent profiles, drops the fast column, and moves lastFast:<kind> prefs to lastSpeed:<kind>", () => {
  const { db } = makeModelMigrationDb(
    [
      ["cursor", "cursor"],
      ["codex", "codex"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t1', 'cursor', 'composer-2', NULL, 1),
      ('t2', 'cursor', 'composer-2', NULL, 0),
      ('t3', 'codex', 'gpt-6.1-sol', 'high', 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p1', 'cursor', 'composer-2', NULL, 1),
      ('p2', 'codex', 'gpt-6.1-sol', 'high', 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastFast:cursor', 'true', 7),
      ('lastFast:codex', 'false', 8),
      ('lastFast:fx', 'garbage', 9),
      ('lastSpeed:codex', 'fast', 1),
      ('lastModel:cursor', 'composer-2', 3);
    `,
  );

  db.exec(taskSpeed);

  expect(columnNames(db, "tasks")).not.toContain("fast");
  expect(columnNames(db, "tasks")).toContain("speed");
  expect(columnNames(db, "agent_profiles")).not.toContain("fast");
  expect(columnNames(db, "agent_profiles")).toContain("speed");

  expect(
    db.query<{ id: string; model: string; speed: string }, []>(`SELECT id, model, speed FROM tasks ORDER BY id`).all(),
  ).toEqual([
    { id: "t1", model: "composer-2", speed: "fast" },
    { id: "t2", model: "composer-2", speed: "off" },
    { id: "t3", model: "gpt-6.1-sol", speed: "off" },
  ]);
  expect(
    db.query<{ id: string; speed: string }, []>(`SELECT id, speed FROM agent_profiles ORDER BY id`).all(),
  ).toEqual([
    { id: "p1", speed: "fast" },
    { id: "p2", speed: "off" },
  ]);
  // The migrated value replaces a pre-existing lastSpeed key; a non-'true'
  // value reads as off; updated_at is carried over; every lastFast key goes.
  expect(
    db
      .query<{ key: string; value: string; updated_at: number }, []>(
        `SELECT key, value, updated_at FROM preferences ORDER BY key`,
      )
      .all(),
  ).toEqual([
    { key: "lastModel:cursor", value: "composer-2", updated_at: 3 },
    { key: "lastSpeed:codex", value: "off", updated_at: 8 },
    { key: "lastSpeed:cursor", value: "fast", updated_at: 7 },
    { key: "lastSpeed:fx", value: "off", updated_at: 9 },
  ]);

  // New rows default to off, and the CHECK rejects anything but the three ids.
  db.exec(`INSERT INTO tasks (id, agent) VALUES ('t4', 'cursor')`);
  expect(db.query<{ speed: string }, []>(`SELECT speed FROM tasks WHERE id = 't4'`).get()?.speed).toBe("off");
  db.exec(`UPDATE tasks SET speed = 'ultrafast' WHERE id = 't4'`);
  expect(db.query<{ speed: string }, []>(`SELECT speed FROM tasks WHERE id = 't4'`).get()?.speed).toBe("ultrafast");
  expect(() => db.exec(`UPDATE tasks SET speed = 'bogus' WHERE id = 't4'`)).toThrow();
  expect(() => db.exec(`INSERT INTO tasks (id, agent, speed) VALUES ('t5', 'cursor', 'bogus')`)).toThrow();
  expect(() =>
    db.exec(`INSERT INTO agent_profiles (id, harness_id, model, speed) VALUES ('p3', 'cursor', 'x', 'bogus')`),
  ).toThrow();
  expect(() => db.exec(`UPDATE agent_profiles SET speed = NULL WHERE id = 'p1'`)).toThrow();
  db.close();
});

test("073_harness_profile_mcp_servers adds profile_mcp_servers defaulting existing and new harness rows to 1", () => {
  const db = new Database(":memory:");
  db.exec(HARNESSES_DDL);
  db.exec(`
    INSERT INTO harnesses (id, kind, label, is_builtin, created_at, updated_at) VALUES
      ('claude-code', 'claude-code', 'Claude Code', 1, 1, 1),
      ('codex', 'codex', 'Codex', 1, 1, 1);
  `);
  db.exec(harnessProfileMcpServers);
  expect(columnNames(db, "harnesses")).toContain("profile_mcp_servers");
  db.exec(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('codex-2', 'codex', 'Codex 2', 2, 2)`);
  expect(
    db
      .query<{ id: string; profile_mcp_servers: number }, []>(
        `SELECT id, profile_mcp_servers FROM harnesses ORDER BY id`,
      )
      .all(),
  ).toEqual([
    { id: "claude-code", profile_mcp_servers: 1 },
    { id: "codex", profile_mcp_servers: 1 },
    { id: "codex-2", profile_mcp_servers: 1 },
  ]);
  db.exec(`UPDATE harnesses SET profile_mcp_servers = 0 WHERE id = 'codex'`);
  expect(
    db.query<{ v: number }, []>(`SELECT profile_mcp_servers AS v FROM harnesses WHERE id = 'codex'`).get()?.v,
  ).toBe(0);
  db.close();
});

test("074_retire_fx_models moves fx-kind rows on the 3 retired ids to deepseek/deepseek-v4-flash, leaves other kinds and zai/glm-5.3-flash rows alone, moves lastModel:fx off the retired ids and glm-5.3-flash, idempotently", () => {
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["fx", "fx"],
      ["fx-2", "fx"],
      ["cursor", "cursor"],
      ["codex", "codex"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'fx', 'alibaba/qwen3-coder-plus', NULL, 0),
      ('t02', 'fx', 'mistral/devstral-2', NULL, 0),
      ('t03', 'fx-2', 'anthropic/claude-3-haiku', NULL, 0),
      ('t04', 'fx', 'zai/glm-5.3-flash', 'auto', 0),
      ('t05', 'fx', 'openai/gpt-5.2', 'high', 0),
      ('t06', 'fx', NULL, NULL, 0),
      ('t07', 'cursor', 'anthropic/claude-3-haiku', NULL, 0),
      ('t08', 'codex', 'mistral/devstral-2', NULL, 0),
      ('t09', 'deleted-fx', 'alibaba/qwen3-coder-plus', NULL, 0),
      ('t10', 'fx', 'deepseek/deepseek-v4-flash', 'high', 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'fx', 'mistral/devstral-2', NULL, 0),
      ('p02', 'fx-2', 'alibaba/qwen3-coder-plus', NULL, 0),
      ('p03', 'fx', 'zai/glm-5.3-flash', NULL, 0),
      ('p04', 'cursor', 'alibaba/qwen3-coder-plus', NULL, 0),
      ('p05', 'codex', 'anthropic/claude-3-haiku', NULL, 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:fx', 'anthropic/claude-3-haiku', 5),
      ('lastModel:cursor', 'mistral/devstral-2', 5),
      ('lastModel:codex', 'zai/glm-5.3-flash', 5),
      ('lastEffort:fx', 'auto', 5);
    `,
  );

  db.exec(retireFxModels);
  expect(readTasks()).toEqual([
    { id: "t01", model: "deepseek/deepseek-v4-flash", effort: null, fast: 0 },
    { id: "t02", model: "deepseek/deepseek-v4-flash", effort: null, fast: 0 },
    { id: "t03", model: "deepseek/deepseek-v4-flash", effort: null, fast: 0 }, // extra fx harness via kind join
    { id: "t04", model: "zai/glm-5.3-flash", effort: "auto", fast: 0 }, // untouched — not retired
    { id: "t05", model: "openai/gpt-5.2", effort: "high", fast: 0 }, // untouched — other model
    { id: "t06", model: null, effort: null, fast: 0 }, // untouched — NULL
    { id: "t07", model: "anthropic/claude-3-haiku", effort: null, fast: 0 }, // untouched — cursor (kind-join control)
    { id: "t08", model: "mistral/devstral-2", effort: null, fast: 0 }, // untouched — codex
    { id: "t09", model: "alibaba/qwen3-coder-plus", effort: null, fast: 0 }, // untouched — orphan
    { id: "t10", model: "deepseek/deepseek-v4-flash", effort: "high", fast: 0 },
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "deepseek/deepseek-v4-flash", effort: null, fast: 0 },
    { id: "p02", model: "deepseek/deepseek-v4-flash", effort: null, fast: 0 },
    { id: "p03", model: "zai/glm-5.3-flash", effort: null, fast: 0 }, // untouched — not retired
    { id: "p04", model: "alibaba/qwen3-coder-plus", effort: null, fast: 0 }, // untouched — cursor
    { id: "p05", model: "anthropic/claude-3-haiku", effort: null, fast: 0 }, // untouched — codex
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastEffort:fx", value: "auto", updated_at: 5 },
    { key: "lastModel:codex", value: "zai/glm-5.3-flash", updated_at: 5 }, // untouched — other kind
    { key: "lastModel:cursor", value: "mistral/devstral-2", updated_at: 5 }, // untouched — other kind
    { key: "lastModel:fx", value: "deepseek/deepseek-v4-flash", updated_at: 5 },
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(retireFxModels);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
  db.close();
});

test("074 moves lastModel:fx off each retired id and off zai/glm-5.3-flash, and leaves a live fx pick alone", () => {
  const cases: Array<[string, string]> = [
    ["alibaba/qwen3-coder-plus", "deepseek/deepseek-v4-flash"],
    ["mistral/devstral-2", "deepseek/deepseek-v4-flash"],
    ["anthropic/claude-3-haiku", "deepseek/deepseek-v4-flash"],
    ["zai/glm-5.3-flash", "deepseek/deepseek-v4-flash"],
    ["openai/gpt-5.2", "openai/gpt-5.2"],
    ["spacexai/grok-4.7", "spacexai/grok-4.7"],
  ];
  for (const [before, after] of cases) {
    const { db, readPrefs } = makeModelMigrationDb(
      [["fx", "fx"]],
      `INSERT INTO preferences (key, value, updated_at) VALUES ('lastModel:fx', '${before}', 1);`,
    );
    db.exec(retireFxModels);
    expect(readPrefs()).toEqual([{ key: "lastModel:fx", value: after, updated_at: 1 }]);
    db.close();
  }
});

test("a fresh DB migrated through 074 has speed (no fast) on tasks and agent_profiles and profile_mcp_servers on harnesses; re-running is a no-op", () => {
  const db = new Database(":memory:");
  migrate(db, migrations);
  expect(columnNames(db, "tasks")).toContain("speed");
  expect(columnNames(db, "tasks")).not.toContain("fast");
  expect(columnNames(db, "agent_profiles")).toContain("speed");
  expect(columnNames(db, "agent_profiles")).not.toContain("fast");
  expect(columnNames(db, "harnesses")).toContain("profile_mcp_servers");
  // Seeded built-in harnesses picked up the default.
  const flags = db
    .query<{ v: number }, []>(`SELECT profile_mcp_servers AS v FROM harnesses`)
    .all()
    .map((r) => r.v);
  expect(flags.length).toBeGreaterThan(0);
  expect(flags.every((v) => v === 1)).toBe(true);
  // The CHECK survives in the stored schema.
  const tasksSql = db
    .query<{ sql: string }, []>(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'`)
    .get()?.sql;
  expect(tasksSql).toContain("'ultrafast'");
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("076 (normalize cursor new families) sits right after 075 (retire codex gpt-5.5), right after 074 (retire fx models)", () => {
  const at = migrations.findIndex((m) => m.id === "076_normalize_cursor_new_families");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("075_retire_codex_gpt_5_5");
  expect(migrations[at - 2]?.id).toBe("074_retire_fx_models");
  expect(migrations[at]?.sql).toBe(normalizeCursorNewFamilies);
  expect(migrations[at - 1]?.sql).toBe(retireCodexGpt55);
  expect(migrations[at - 2]?.sql).toBe(retireFxModels);
});

test("075_retire_codex_gpt_5_5 moves codex-kind gpt-5.5 rows to gpt-6.1-sol (effort kept when 6.1 Sol accepts it or NULL, else high), leaves cursor/fx/orphan rows, other codex models and lastEffort:codex alone, idempotently", () => {
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["codex", "codex"],
      ["codex-2", "codex"],
      ["cursor", "cursor"],
      ["fx", "fx"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, fast) VALUES
      ('t01', 'codex', 'gpt-5.5', 'none', 0),
      ('t02', 'codex', 'gpt-5.5', 'minimal', 0),
      ('t03', 'codex', 'gpt-5.5', 'xhigh', 0),
      ('t04', 'codex', 'gpt-5.5', 'medium', 0),
      ('t05', 'codex', 'gpt-5.5', NULL, 0),
      ('t06', 'codex-2', 'gpt-5.5', 'none', 0),
      ('t07', 'codex', 'gpt-5.5', 'ultra', 0),
      ('t08', 'codex', 'gpt-5.5', 'auto', 0),
      ('t09', 'codex', 'gpt-6-sol', 'none', 0),
      ('t10', 'cursor', 'gpt-5.5', 'none', 0),
      ('t11', 'fx', 'openai/gpt-5.5', 'none', 0),
      ('t12', 'fx', 'gpt-5.5', 'none', 0),
      ('t13', 'deleted-codex', 'gpt-5.5', 'none', 0),
      ('t14', 'codex', NULL, 'none', 0),
      ('t15', 'codex', 'gpt-6.1-sol', 'high', 0);
    INSERT INTO agent_profiles (id, harness_id, model, effort, fast) VALUES
      ('p01', 'codex', 'gpt-5.5', 'none', 0),
      ('p02', 'codex-2', 'gpt-5.5', 'minimal', 0),
      ('p03', 'codex', 'gpt-5.5', 'xhigh', 0),
      ('p04', 'codex', 'gpt-5.5', NULL, 0),
      ('p05', 'codex', 'gpt-6-sol', 'none', 0),
      ('p06', 'cursor', 'gpt-5.5', 'none', 0),
      ('p07', 'fx', 'openai/gpt-5.5', 'none', 0),
      ('p08', 'fx', 'gpt-5.5', 'none', 0),
      ('p09', 'deleted-codex', 'gpt-5.5', 'none', 0);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:codex', 'gpt-5.5', 5),
      ('lastModel:cursor', 'gpt-5.5', 5),
      ('lastModel:fx', 'openai/gpt-5.5', 5),
      ('lastEffort:codex', 'none', 5);
    `,
  );

  db.exec(retireCodexGpt55);
  expect(readTasks()).toEqual([
    { id: "t01", model: "gpt-6.1-sol", effort: "high", fast: 0 }, // none -> high (6.1 Sol rejects none)
    { id: "t02", model: "gpt-6.1-sol", effort: "high", fast: 0 }, // minimal -> high
    { id: "t03", model: "gpt-6.1-sol", effort: "xhigh", fast: 0 }, // kept
    { id: "t04", model: "gpt-6.1-sol", effort: "medium", fast: 0 }, // kept
    { id: "t05", model: "gpt-6.1-sol", effort: null, fast: 0 }, // NULL kept
    { id: "t06", model: "gpt-6.1-sol", effort: "high", fast: 0 }, // extra codex harness via kind join
    { id: "t07", model: "gpt-6.1-sol", effort: "ultra", fast: 0 }, // kept
    { id: "t08", model: "gpt-6.1-sol", effort: "high", fast: 0 }, // auto -> high
    { id: "t09", model: "gpt-6-sol", effort: "none", fast: 0 }, // untouched — none is legit on gpt-6-sol
    { id: "t10", model: "gpt-5.5", effort: "none", fast: 0 }, // untouched — cursor gpt-5.5 is live (kind-join control)
    { id: "t11", model: "openai/gpt-5.5", effort: "none", fast: 0 }, // untouched — fx gateway id
    { id: "t12", model: "gpt-5.5", effort: "none", fast: 0 }, // untouched — fx row carrying the bare literal (kind-join control)
    { id: "t13", model: "gpt-5.5", effort: "none", fast: 0 }, // untouched — orphan
    { id: "t14", model: null, effort: "none", fast: 0 }, // untouched — NULL model
    { id: "t15", model: "gpt-6.1-sol", effort: "high", fast: 0 }, // untouched — already moved
  ]);
  expect(readProfiles()).toEqual([
    { id: "p01", model: "gpt-6.1-sol", effort: "high", fast: 0 },
    { id: "p02", model: "gpt-6.1-sol", effort: "high", fast: 0 }, // extra codex harness
    { id: "p03", model: "gpt-6.1-sol", effort: "xhigh", fast: 0 },
    { id: "p04", model: "gpt-6.1-sol", effort: null, fast: 0 },
    { id: "p05", model: "gpt-6-sol", effort: "none", fast: 0 }, // untouched
    { id: "p06", model: "gpt-5.5", effort: "none", fast: 0 }, // untouched — cursor
    { id: "p07", model: "openai/gpt-5.5", effort: "none", fast: 0 }, // untouched — fx
    { id: "p08", model: "gpt-5.5", effort: "none", fast: 0 }, // untouched — fx literal
    { id: "p09", model: "gpt-5.5", effort: "none", fast: 0 }, // untouched — orphan
  ]);
  expect(readPrefs()).toEqual([
    { key: "lastEffort:codex", value: "none", updated_at: 5 }, // untouched
    { key: "lastModel:codex", value: "gpt-6.1-sol", updated_at: 5 },
    { key: "lastModel:cursor", value: "gpt-5.5", updated_at: 5 }, // untouched — other kind
    { key: "lastModel:fx", value: "openai/gpt-5.5", updated_at: 5 }, // untouched — other kind
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(retireCodexGpt55);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
  db.close();
});

test("075 leaves a lastModel:codex pick on any other model alone", () => {
  for (const live of ["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"]) {
    const { db, readPrefs } = makeModelMigrationDb(
      [["codex", "codex"]],
      `INSERT INTO preferences (key, value, updated_at) VALUES ('lastModel:codex', '${live}', 1);`,
    );
    db.exec(retireCodexGpt55);
    expect(readPrefs()).toEqual([{ key: "lastModel:codex", value: live, updated_at: 1 }]);
    db.close();
  }
});

const NEW_CURSOR_FAMILY_VARIANTS: Array<[string, string[]]> = [
  ["muse-wonder-1.0", ["max", "xhigh", "high", "medium", "low", "minimal"]],
  ["muse-spark-1.3", ["max", "xhigh", "high", "medium", "low", "minimal"]],
  ["deepseek-v41-flash-1017", ["max", "high", "medium", "low", "none"]],
];

test("076_normalize_cursor_new_families folds all 17 variant ids into base id + effort (speed reset to off) on cursor-kind tasks and profiles and lastModel:cursor, leaving base ids, other kinds, unknown suffixes and orphans alone, idempotently", () => {
  const variants = NEW_CURSOR_FAMILY_VARIANTS.flatMap(([base, efforts]) =>
    efforts.map((e) => ({ base, effort: e, id: `${base}-${e}` })),
  );
  expect(variants).toHaveLength(17);

  const taskRows = variants.map(
    (v, i) => `('v${String(i).padStart(2, "0")}', 'cursor', '${v.id}', NULL, 'fast')`,
  );
  const profileRows = variants.map(
    (v, i) => `('pv${String(i).padStart(2, "0")}', 'cursor-2', '${v.id}', 'low', 'fast')`,
  );
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["cursor", "cursor"],
      ["cursor-2", "cursor"],
      ["fx", "fx"],
      ["codex", "codex"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, speed) VALUES
      ${taskRows.join(",\n      ")},
      ('u01', 'cursor', 'muse-wonder-1.0', 'high', 'fast'),
      ('u02', 'cursor', 'muse-spark-1.3', 'low', 'off'),
      ('u03', 'cursor', 'deepseek-v41-flash-1017', 'none', 'off'),
      ('u04', 'fx', 'meta/muse-wonder-1.0', NULL, 'off'),
      ('u05', 'codex', 'muse-spark-1.3-high', 'low', 'off'),
      ('u06', 'fx', 'muse-wonder-1.0-high', 'low', 'fast'),
      ('u07', 'cursor', 'muse-wonder-1.0-ultra', 'low', 'fast'),
      ('u08', 'cursor', 'deepseek-v41-flash-1017-xhigh', 'low', 'fast'),
      ('u09', 'deleted-cursor', 'muse-wonder-1.0-high', 'low', 'fast'),
      ('u10', 'cursor', NULL, 'low', 'off'),
      ('u11', 'cursor', 'gpt-5.5', 'high', 'off');
    INSERT INTO agent_profiles (id, harness_id, model, effort, speed) VALUES
      ${profileRows.join(",\n      ")},
      ('pu01', 'cursor', 'muse-spark-1.3', 'high', 'off'),
      ('pu02', 'fx', 'muse-wonder-1.0-low', 'low', 'fast'),
      ('pu03', 'codex', 'deepseek-v41-flash-1017-none', 'low', 'fast'),
      ('pu04', 'cursor', 'muse-spark-1.3-ultra', 'low', 'fast'),
      ('pu05', 'deleted-cursor', 'muse-wonder-1.0-high', 'low', 'fast');
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'deepseek-v41-flash-1017-none', 5),
      ('lastModel:fx', 'muse-wonder-1.0-high', 5),
      ('lastModel:codex', 'muse-spark-1.3-high', 5),
      ('lastEffort:cursor', 'none', 5);
    `,
    "speed",
  );

  db.exec(normalizeCursorNewFamilies);

  const tasks = readTasks();
  variants.forEach((v, i) => {
    expect(tasks.find((t) => t.id === `v${String(i).padStart(2, "0")}`)).toEqual({
      id: `v${String(i).padStart(2, "0")}`,
      model: v.base,
      effort: v.effort,
      speed: "off",
    });
  });
  expect(tasks.filter((t) => !t.id.startsWith("v"))).toEqual([
    { id: "u01", model: "muse-wonder-1.0", effort: "high", speed: "fast" }, // untouched — already a base id
    { id: "u02", model: "muse-spark-1.3", effort: "low", speed: "off" },
    { id: "u03", model: "deepseek-v41-flash-1017", effort: "none", speed: "off" },
    { id: "u04", model: "meta/muse-wonder-1.0", effort: null, speed: "off" }, // untouched — fx gateway id
    { id: "u05", model: "muse-spark-1.3-high", effort: "low", speed: "off" }, // untouched — codex (kind-join control)
    { id: "u06", model: "muse-wonder-1.0-high", effort: "low", speed: "fast" }, // untouched — fx (kind-join control)
    { id: "u07", model: "muse-wonder-1.0-ultra", effort: "low", speed: "fast" }, // untouched — unknown suffix
    { id: "u08", model: "deepseek-v41-flash-1017-xhigh", effort: "low", speed: "fast" }, // untouched — not a listed deepseek tier
    { id: "u09", model: "muse-wonder-1.0-high", effort: "low", speed: "fast" }, // untouched — orphan
    { id: "u10", model: null, effort: "low", speed: "off" }, // untouched — NULL model
    { id: "u11", model: "gpt-5.5", effort: "high", speed: "off" }, // untouched — live cursor pick
  ]);

  const profiles = readProfiles();
  variants.forEach((v, i) => {
    expect(profiles.find((p) => p.id === `pv${String(i).padStart(2, "0")}`)).toEqual({
      id: `pv${String(i).padStart(2, "0")}`,
      model: v.base,
      effort: v.effort,
      speed: "off",
    }); // extra cursor harness via kind join
  });
  expect(profiles.filter((p) => !p.id.startsWith("pv"))).toEqual([
    { id: "pu01", model: "muse-spark-1.3", effort: "high", speed: "off" },
    { id: "pu02", model: "muse-wonder-1.0-low", effort: "low", speed: "fast" }, // untouched — fx
    { id: "pu03", model: "deepseek-v41-flash-1017-none", effort: "low", speed: "fast" }, // untouched — codex
    { id: "pu04", model: "muse-spark-1.3-ultra", effort: "low", speed: "fast" }, // untouched — unknown suffix
    { id: "pu05", model: "muse-wonder-1.0-high", effort: "low", speed: "fast" }, // untouched — orphan
  ]);

  expect(readPrefs()).toEqual([
    { key: "lastEffort:cursor", value: "none", updated_at: 5 }, // untouched
    { key: "lastModel:codex", value: "muse-spark-1.3-high", updated_at: 5 }, // untouched — other kind
    { key: "lastModel:cursor", value: "deepseek-v41-flash-1017", updated_at: 5 },
    { key: "lastModel:fx", value: "muse-wonder-1.0-high", updated_at: 5 }, // untouched — other kind
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorNewFamilies);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
  db.close();
});

test("076 moves lastModel:cursor off every one of the 17 variant ids and leaves a live cursor pick alone", () => {
  for (const [base, efforts] of NEW_CURSOR_FAMILY_VARIANTS) {
    for (const e of efforts) {
      const { db, readPrefs } = makeModelMigrationDb(
        [["cursor", "cursor"]],
        `INSERT INTO preferences (key, value, updated_at) VALUES ('lastModel:cursor', '${base}-${e}', 1);`,
        "speed",
      );
      db.exec(normalizeCursorNewFamilies);
      expect(readPrefs()).toEqual([{ key: "lastModel:cursor", value: base, updated_at: 1 }]);
      db.close();
    }
  }
  for (const live of ["muse-wonder-1.0", "muse-wonder-1.0-ultra", "gpt-5.5"]) {
    const { db, readPrefs } = makeModelMigrationDb(
      [["cursor", "cursor"]],
      `INSERT INTO preferences (key, value, updated_at) VALUES ('lastModel:cursor', '${live}', 1);`,
      "speed",
    );
    db.exec(normalizeCursorNewFamilies);
    expect(readPrefs()).toEqual([{ key: "lastModel:cursor", value: live, updated_at: 1 }]);
    db.close();
  }
});

const CURSOR_FABLE_VARIANTS: Array<[string, string[]]> = [
  ["claude-fable-5-2", ["max", "xhigh", "high", "medium", "low"]],
  ["claude-fable-5-1", ["max", "xhigh", "high", "medium", "low"]],
];

test("086_normalize_cursor_fable_5_2 folds all ten plain variant ids into base id + effort (speed reset to off) on cursor-kind tasks and profiles and lastModel:cursor, leaving base ids, thinking variants, other kinds, unknown suffixes and orphans alone, idempotently", () => {
  const variants = CURSOR_FABLE_VARIANTS.flatMap(([base, efforts]) =>
    efforts.map((e) => ({ base, effort: e, id: `${base}-${e}` })),
  );
  expect(variants).toHaveLength(10);

  const taskRows = variants.map(
    (v, i) => `('v${String(i).padStart(2, "0")}', 'cursor', '${v.id}', NULL, 'fast')`,
  );
  const profileRows = variants.map(
    (v, i) => `('pv${String(i).padStart(2, "0")}', 'cursor-2', '${v.id}', 'low', 'fast')`,
  );
  const { db, readTasks, readProfiles, readPrefs } = makeModelMigrationDb(
    [
      ["cursor", "cursor"],
      ["cursor-2", "cursor"],
      ["fx", "fx"],
      ["codex", "codex"],
    ],
    `
    INSERT INTO tasks (id, agent, model, effort, speed) VALUES
      ${taskRows.join(",\n      ")},
      ('u01', 'cursor', 'claude-fable-5-2', 'high', 'fast'),
      ('u02', 'cursor', 'claude-fable-5-1', 'low', 'off'),
      ('u03', 'cursor', 'claude-fable-5-2-thinking-high', 'low', 'fast'),
      ('u04', 'cursor', 'claude-fable-5-1-thinking-max', 'low', 'fast'),
      ('u05', 'fx', 'anthropic/claude-fable-5.2', NULL, 'off'),
      ('u06', 'codex', 'claude-fable-5-2-high', 'low', 'off'),
      ('u07', 'fx', 'claude-fable-5-2-high', 'low', 'fast'),
      ('u08', 'cursor', 'claude-fable-5-2-ultra', 'low', 'fast'),
      ('u09', 'deleted-cursor', 'claude-fable-5-1-high', 'low', 'fast'),
      ('u10', 'cursor', NULL, 'low', 'off'),
      ('u11', 'cursor', 'gpt-5.5', 'high', 'off');
    INSERT INTO agent_profiles (id, harness_id, model, effort, speed) VALUES
      ${profileRows.join(",\n      ")},
      ('pu01', 'cursor', 'claude-fable-5-2', 'high', 'off'),
      ('pu02', 'fx', 'anthropic/claude-fable-5.2', 'low', 'fast'),
      ('pu03', 'codex', 'claude-fable-5-1-low', 'low', 'fast'),
      ('pu04', 'cursor', 'claude-fable-5-2-thinking-high', 'low', 'fast'),
      ('pu05', 'deleted-cursor', 'claude-fable-5-2-high', 'low', 'fast');
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:cursor', 'claude-fable-5-2-medium', 5),
      ('lastModel:fx', 'claude-fable-5-2-high', 5),
      ('lastModel:codex', 'claude-fable-5-1-low', 5),
      ('lastEffort:cursor', 'max', 5);
    `,
    "speed",
  );

  db.exec(normalizeCursorFable52);

  const tasks = readTasks();
  variants.forEach((v, i) => {
    const row = tasks.find((t) => t.id === `v${String(i).padStart(2, "0")}`)!;
    expect(row).toEqual({
      id: `v${String(i).padStart(2, "0")}`,
      model: v.base,
      effort: v.effort,
      speed: "off",
    });
    // The folded row launches exactly the variant it was pinned to —
    // `cursorModelArg` re-composes the same --model (the 076 invariant).
    expect(cursorModelArg(row.model!, row.effort, row.speed === "fast"), v.id).toBe(v.id);
  });
  expect(tasks.filter((t) => !t.id.startsWith("v"))).toEqual([
    { id: "u01", model: "claude-fable-5-2", effort: "high", speed: "fast" }, // untouched — already a base id
    { id: "u02", model: "claude-fable-5-1", effort: "low", speed: "off" },
    { id: "u03", model: "claude-fable-5-2-thinking-high", effort: "low", speed: "fast" }, // untouched — -thinking- is not spec-covered
    { id: "u04", model: "claude-fable-5-1-thinking-max", effort: "low", speed: "fast" }, // untouched — -thinking- is not spec-covered
    { id: "u05", model: "anthropic/claude-fable-5.2", effort: null, speed: "off" }, // untouched — fx gateway id
    { id: "u06", model: "claude-fable-5-2-high", effort: "low", speed: "off" }, // untouched — codex (kind-join control)
    { id: "u07", model: "claude-fable-5-2-high", effort: "low", speed: "fast" }, // untouched — fx (kind-join control)
    { id: "u08", model: "claude-fable-5-2-ultra", effort: "low", speed: "fast" }, // untouched — unknown suffix
    { id: "u09", model: "claude-fable-5-1-high", effort: "low", speed: "fast" }, // untouched — orphan
    { id: "u10", model: null, effort: "low", speed: "off" }, // untouched — NULL model
    { id: "u11", model: "gpt-5.5", effort: "high", speed: "off" }, // untouched — live cursor pick
  ]);

  const profiles = readProfiles();
  variants.forEach((v, i) => {
    const row = profiles.find((p) => p.id === `pv${String(i).padStart(2, "0")}`)!;
    expect(row).toEqual({
      id: `pv${String(i).padStart(2, "0")}`,
      model: v.base,
      effort: v.effort,
      speed: "off",
    }); // extra cursor harness via kind join
    expect(cursorModelArg(row.model!, row.effort, row.speed === "fast"), v.id).toBe(v.id);
  });
  expect(profiles.filter((p) => !p.id.startsWith("pv"))).toEqual([
    { id: "pu01", model: "claude-fable-5-2", effort: "high", speed: "off" },
    { id: "pu02", model: "anthropic/claude-fable-5.2", effort: "low", speed: "fast" }, // untouched — fx
    { id: "pu03", model: "claude-fable-5-1-low", effort: "low", speed: "fast" }, // untouched — codex
    { id: "pu04", model: "claude-fable-5-2-thinking-high", effort: "low", speed: "fast" }, // untouched — -thinking-
    { id: "pu05", model: "claude-fable-5-2-high", effort: "low", speed: "fast" }, // untouched — orphan
  ]);

  expect(readPrefs()).toEqual([
    { key: "lastEffort:cursor", value: "max", updated_at: 5 }, // untouched
    { key: "lastModel:codex", value: "claude-fable-5-1-low", updated_at: 5 }, // untouched — other kind
    { key: "lastModel:cursor", value: "claude-fable-5-2", updated_at: 5 },
    { key: "lastModel:fx", value: "claude-fable-5-2-high", updated_at: 5 }, // untouched — other kind
  ]);

  const tasksBefore = readTasks();
  const profilesBefore = readProfiles();
  const prefsBefore = readPrefs();
  db.exec(normalizeCursorFable52);
  expect(readTasks()).toEqual(tasksBefore);
  expect(readProfiles()).toEqual(profilesBefore);
  expect(readPrefs()).toEqual(prefsBefore);
  db.close();
});

test("084 moves lastModel:cursor off every one of the ten plain Fable variant ids and leaves a live cursor pick alone", () => {
  for (const [base, efforts] of CURSOR_FABLE_VARIANTS) {
    for (const e of efforts) {
      const { db, readPrefs } = makeModelMigrationDb(
        [["cursor", "cursor"]],
        `INSERT INTO preferences (key, value, updated_at) VALUES ('lastModel:cursor', '${base}-${e}', 1);`,
        "speed",
      );
      db.exec(normalizeCursorFable52);
      expect(readPrefs()).toEqual([{ key: "lastModel:cursor", value: base, updated_at: 1 }]);
      db.close();
    }
  }
  for (const live of ["claude-fable-5-2", "claude-fable-5-1", "claude-fable-5-2-thinking-high", "claude-fable-5-2-ultra", "gpt-5.5"]) {
    const { db, readPrefs } = makeModelMigrationDb(
      [["cursor", "cursor"]],
      `INSERT INTO preferences (key, value, updated_at) VALUES ('lastModel:cursor', '${live}', 1);`,
      "speed",
    );
    db.exec(normalizeCursorFable52);
    expect(readPrefs()).toEqual([{ key: "lastModel:cursor", value: live, updated_at: 1 }]);
    db.close();
  }
});

test("a fresh DB applies 075, 076 and 077 cleanly and re-running is a no-op", () => {
  const db = new Database(":memory:");
  const applied = migrate(db, migrations);
  expect(applied).toContain("075_retire_codex_gpt_5_5");
  expect(applied).toContain("076_normalize_cursor_new_families");
  expect(applied).toContain("077_copilot_harness");
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("077_copilot_harness self-heals wiped built-ins with their original enabled defaults and never overwrites an existing row", () => {
  const db = new Database(":memory:");
  const at = migrations.findIndex((m) => m.id === "077_copilot_harness");
  migrate(db, migrations.slice(0, at));
  db.exec(`DELETE FROM harnesses WHERE id IN ('codex', 'fx', 'antigravity')`);
  db.exec(`UPDATE harnesses SET enabled = 0, label = 'My Claude' WHERE id = 'claude-code'`);
  migrate(db, migrations);
  const byId = Object.fromEntries(
    db
      .query<{ id: string; label: string; enabled: number }, []>(`SELECT id, label, enabled FROM harnesses WHERE is_builtin = 1`)
      .all()
      .map((r) => [r.id, r]),
  );
  expect(byId["codex"]?.enabled).toBe(0);
  expect(byId["fx"]?.enabled).toBe(0);
  // Re-seeded on, then 098 switches it off: no Antigravity task or run exists.
  expect(byId["antigravity"]?.enabled).toBe(0);
  expect(byId["copilot"]?.enabled).toBe(1);
  expect(byId["cursor"]?.enabled).toBe(0);
  expect(byId["gemini"]?.enabled).toBe(0);
  // An existing row the user customised is left alone.
  expect(byId["claude-code"]).toMatchObject({ label: "My Claude", enabled: 0 });
  db.close();
});

// End to end on the REAL schema (the tests above use a minimal hand-built one):
// a DB migrated through 074 with real task/profile/preference rows, then the
// pending 075 + 076 applied by the runner the app itself uses at boot.
test("075 + 076 on the real schema: codex gpt-5.5 rows move, cursor variants fold to a base id that re-composes the same --model, and updated_at plus frozen snapshots are left alone", () => {
  const db = new Database(":memory:");
  const i074 = migrations.findIndex((m) => m.id === "074_retire_fx_models");
  expect(i074).toBeGreaterThan(0);
  migrate(db, migrations.slice(0, i074 + 1));

  db.run(
    `INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('codex-2', 'codex', 'Codex (secondary)', 1, 1)`,
  );
  const snapshot = JSON.stringify({ name: "Old", harness: "codex", model: "gpt-5.5", effort: "none" });
  const pipelineRun = JSON.stringify({ status: "done", snapshot: { profiles: { p: { model: "gpt-5.5" } } } });
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, title, prompt, "column", agent, workdir, model, effort, speed, agent_profile, pipeline_run, created_at, updated_at)
     VALUES (?, 't', 'p', 'backlog', ?, '/tmp', ?, ?, ?, ?, ?, 100, ?)`,
  );
  insertTask.run("codex-none", "codex", "gpt-5.5", "none", "off", snapshot, pipelineRun, 111);
  insertTask.run("codex2-xhigh", "codex-2", "gpt-5.5", "xhigh", "off", null, null, 112);
  insertTask.run("cursor-gpt55", "cursor", "gpt-5.5", "none", "off", null, null, 113);
  insertTask.run("fx-gpt55", "fx", "openai/gpt-5.5", "none", "off", null, null, 114);
  insertTask.run("fx-muse", "fx", "meta/muse-wonder-1.0", "auto", "off", null, null, 115);

  // Every variant id cursor-agent lists for the three new families, on a
  // cursor task with a stale `fast` speed (the migration resets it).
  const variantIds = Object.entries({
    "muse-wonder-1.0": ["max", "xhigh", "high", "medium", "low", "minimal"],
    "muse-spark-1.3": ["max", "xhigh", "high", "medium", "low", "minimal"],
    "deepseek-v41-flash-1017": ["max", "high", "medium", "low", "none"],
  }).flatMap(([base, tiers]) => tiers.map((t) => `${base}-${t}`));
  expect(variantIds).toHaveLength(17);
  variantIds.forEach((id, i) => insertTask.run(`cursor-v${i}`, "cursor", id, null, "fast", null, null, 200 + i));

  const insertProfile = db.prepare(
    `INSERT INTO agent_profiles (id, name, name_key, harness_id, model, effort, speed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 100, ?)`,
  );
  insertProfile.run("p-codex", "Codex", "codex", "codex", "gpt-5.5", "minimal", "off", 311);
  insertProfile.run("p-cursor", "Cursor", "cursor", "cursor", "deepseek-v41-flash-1017-none", "high", "fast", 312);
  insertProfile.run("p-cursor-gpt55", "Cursor 5.5", "cursor 5.5", "cursor", "gpt-5.5", "xhigh", "fast", 313);

  db.run(
    `INSERT INTO preferences (key, value, updated_at) VALUES
       ('lastModel:codex', 'gpt-5.5', 7),
       ('lastEffort:codex', 'none', 7),
       ('lastModel:cursor', 'muse-spark-1.3-minimal', 7),
       ('lastModel:fx', 'openai/gpt-5.5', 7)`,
  );

  expect(migrate(db, migrations.slice(0, i074 + 3))).toEqual(["075_retire_codex_gpt_5_5", "076_normalize_cursor_new_families"]);

  type Row = {
    id: string;
    model: string | null;
    effort: string | null;
    speed: string;
    agent_profile: string | null;
    pipeline_run: string | null;
    updated_at: number;
  };
  const task = (id: string) =>
    db
      .query<Row, [string]>(
        `SELECT id, model, effort, speed, agent_profile, pipeline_run, updated_at FROM tasks WHERE id = ?`,
      )
      .get(id)!;

  expect(task("codex-none")).toEqual({
    id: "codex-none",
    model: "gpt-6.1-sol",
    effort: "high", // GPT-6.1 Sol rejects none
    speed: "off",
    agent_profile: snapshot, // frozen snapshot still names gpt-5.5
    pipeline_run: pipelineRun,
    updated_at: 111,
  });
  expect(task("codex2-xhigh")).toMatchObject({ model: "gpt-6.1-sol", effort: "xhigh", updated_at: 112 });
  expect(task("cursor-gpt55")).toMatchObject({ model: "gpt-5.5", effort: "none", updated_at: 113 });
  expect(task("fx-gpt55")).toMatchObject({ model: "openai/gpt-5.5", effort: "none", updated_at: 114 });
  expect(task("fx-muse")).toMatchObject({ model: "meta/muse-wonder-1.0", effort: "auto", updated_at: 115 });

  variantIds.forEach((id, i) => {
    const row = task(`cursor-v${i}`);
    expect(row.model, id).not.toBe(id);
    expect(row.speed, id).toBe("off");
    expect(row.updated_at, id).toBe(200 + i);
    // The folded row launches exactly the variant it was pinned to.
    expect(cursorModelArg(row.model!, row.effort, row.speed === "fast"), id).toBe(id);
  });

  const profile = (id: string) =>
    db
      .query<{ model: string; effort: string | null; speed: string; updated_at: number }, [string]>(
        `SELECT model, effort, speed, updated_at FROM agent_profiles WHERE id = ?`,
      )
      .get(id)!;
  expect(profile("p-codex")).toEqual({ model: "gpt-6.1-sol", effort: "high", speed: "off", updated_at: 311 });
  expect(profile("p-cursor")).toEqual({ model: "deepseek-v41-flash-1017", effort: "none", speed: "off", updated_at: 312 });
  expect(profile("p-cursor-gpt55")).toEqual({ model: "gpt-5.5", effort: "xhigh", speed: "fast", updated_at: 313 });

  const prefs = db
    .query<{ key: string; value: string; updated_at: number }, []>(
      `SELECT key, value, updated_at FROM preferences WHERE key IN ('lastModel:codex', 'lastEffort:codex', 'lastModel:cursor', 'lastModel:fx') ORDER BY key`,
    )
    .all();
  expect(prefs).toEqual([
    { key: "lastEffort:codex", value: "none", updated_at: 7 },
    { key: "lastModel:codex", value: "gpt-6.1-sol", updated_at: 7 },
    { key: "lastModel:cursor", value: "muse-spark-1.3", updated_at: 7 },
    { key: "lastModel:fx", value: "openai/gpt-5.5", updated_at: 7 },
  ]);

  // The runner records both and never re-applies them.
  const recorded = db
    .query<{ id: string }, []>(`SELECT id FROM _migrations ORDER BY id DESC LIMIT 2`)
    .all()
    .map((r) => r.id);
  expect(recorded).toEqual(["076_normalize_cursor_new_families", "075_retire_codex_gpt_5_5"]);
  expect(migrate(db, migrations.slice(0, i074 + 3))).toEqual([]);
  db.close();
});

// End to end on the REAL schema (the tests above use a minimal hand-built
// one): a DB migrated through 085 (main's harness-stacks pair, which landed
// ahead of this one on merge) with real task/profile/preference rows, then
// 086 applied by the runner the app itself uses at boot. Pins the 076
// properties 086 must also hold — the folded row re-composes the same
// `--model`, `updated_at` and the frozen snapshots are untouched, and the
// migration is one-way.
test("086 on the real schema: cursor Fable 5.2/5.1 variants fold to a base id that re-composes the same --model, and updated_at plus frozen snapshots are left alone", () => {
  const db = new Database(":memory:");
  const i085 = migrations.findIndex((m) => m.id === "085_harness_stack_members_no_harness_fk");
  expect(i085).toBeGreaterThan(0);
  migrate(db, migrations.slice(0, i085 + 1));

  const snapshot = JSON.stringify({ name: "Fable", harness: "cursor", model: "claude-fable-5-2-high", effort: "high" });
  const pipelineRun = JSON.stringify({ status: "done", snapshot: { model: "claude-fable-5-2-high" } });
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, title, prompt, "column", agent, workdir, model, effort, speed, agent_profile, pipeline_run, created_at, updated_at)
     VALUES (?, 't', 'p', 'backlog', ?, '/tmp', ?, ?, ?, ?, ?, 100, ?)`,
  );

  const variants = CURSOR_FABLE_VARIANTS.flatMap(([base, efforts]) =>
    efforts.map((e) => ({ base, effort: e, id: `${base}-${e}` })),
  );
  expect(variants).toHaveLength(10);
  variants.forEach((v, i) =>
    insertTask.run(
      `cursor-v${i}`,
      "cursor",
      v.id,
      null,
      "fast",
      i === 0 ? snapshot : null,
      i === 0 ? pipelineRun : null,
      200 + i,
    ),
  );

  // Controls: a base id, a -thinking- sibling (never spec-covered), a
  // non-cursor row carrying the same literal (the kind join), and a live pick.
  insertTask.run("cursor-base", "cursor", "claude-fable-5-2", "high", "off", null, null, 300);
  insertTask.run("cursor-thinking", "cursor", "claude-fable-5-1-thinking-high", "low", "fast", null, null, 301);
  insertTask.run("fx-literal", "fx", "claude-fable-5-2-high", "low", "fast", null, null, 302);
  insertTask.run("cursor-live", "cursor", "gpt-5.5", "xhigh", "fast", null, null, 303);

  const insertProfile = db.prepare(
    `INSERT INTO agent_profiles (id, name, name_key, harness_id, model, effort, speed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 100, ?)`,
  );
  insertProfile.run("p-cursor52", "Fable 52", "fable 52", "cursor", "claude-fable-5-2-xhigh", null, "fast", 311);
  insertProfile.run("p-cursor51", "Fable 51", "fable 51", "cursor", "claude-fable-5-1-low", null, "fast", 312);

  db.run(
    `INSERT INTO preferences (key, value, updated_at) VALUES
       ('lastModel:cursor', 'claude-fable-5-1-max', 7),
       ('lastEffort:cursor', 'max', 7),
       ('lastModel:fx', 'claude-fable-5-2-high', 7)`,
  );

  expect(migrate(db, migrations)).toEqual(["086_normalize_cursor_fable_5_2", "087_harness_stacks_fix_round", "088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);

  type TaskRow = {
    id: string;
    model: string | null;
    effort: string | null;
    speed: string;
    agent_profile: string | null;
    pipeline_run: string | null;
    updated_at: number;
  };
  const task = (id: string) =>
    db
      .query<TaskRow, [string]>(
        `SELECT id, model, effort, speed, agent_profile, pipeline_run, updated_at FROM tasks WHERE id = ?`,
      )
      .get(id)!;

  variants.forEach((v, i) => {
    const row = task(`cursor-v${i}`);
    expect(row).toMatchObject({ model: v.base, effort: v.effort, speed: "off", updated_at: 200 + i });
    // The folded row launches exactly the variant it was pinned to.
    expect(cursorModelArg(row.model!, row.effort, row.speed === "fast"), v.id).toBe(v.id);
    if (i === 0) {
      // Frozen snapshots are never rewritten by a normalizing migration.
      expect(row.agent_profile).toBe(snapshot);
      expect(row.pipeline_run).toBe(pipelineRun);
    }
  });

  expect(task("cursor-base")).toMatchObject({ model: "claude-fable-5-2", effort: "high", speed: "off", updated_at: 300 });
  expect(task("cursor-thinking")).toMatchObject({
    model: "claude-fable-5-1-thinking-high",
    effort: "low",
    speed: "fast",
    updated_at: 301,
  });
  expect(task("fx-literal")).toMatchObject({ model: "claude-fable-5-2-high", effort: "low", speed: "fast", updated_at: 302 });
  expect(task("cursor-live")).toMatchObject({ model: "gpt-5.5", effort: "xhigh", speed: "fast", updated_at: 303 });

  const profile = (id: string) =>
    db
      .query<{ model: string; effort: string | null; speed: string; updated_at: number }, [string]>(
        `SELECT model, effort, speed, updated_at FROM agent_profiles WHERE id = ?`,
      )
      .get(id)!;
  expect(profile("p-cursor52")).toEqual({ model: "claude-fable-5-2", effort: "xhigh", speed: "off", updated_at: 311 });
  expect(profile("p-cursor51")).toEqual({ model: "claude-fable-5-1", effort: "low", speed: "off", updated_at: 312 });

  const prefs = db
    .query<{ key: string; value: string; updated_at: number }, []>(
      `SELECT key, value, updated_at FROM preferences ORDER BY key`,
    )
    .all();
  expect(prefs).toEqual([
    { key: "lastEffort:cursor", value: "max", updated_at: 7 },
    { key: "lastModel:cursor", value: "claude-fable-5-1", updated_at: 7 },
    { key: "lastModel:fx", value: "claude-fable-5-2-high", updated_at: 7 },
  ]);

  // One-way: a second runner pass applies nothing.
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("077_copilot_harness rebuilds harnesses keeping every row and column, seeds copilot enabled, adds runs.copilot_session_id; re-running is a no-op", () => {
  const db = new Database(":memory:");
  const at = migrations.findIndex((m) => m.id === "077_copilot_harness");
  expect(at).toBeGreaterThan(0);
  // A real 076-state database: every migration up to (not including) 077.
  expect(migrate(db, migrations.slice(0, at)).length).toBe(at);
  expect(columnNames(db, "runs")).not.toContain("copilot_session_id");

  db.exec(`
    INSERT INTO harnesses (id, kind, label, is_builtin, home, bin, env_json, created_at, updated_at, enabled, profile_mcp_servers) VALUES
      ('claude-work', 'claude-code', 'Claude (work)', 0, '/tmp/agetor-test-home', '/opt/bin/claude', '{"FOO":"bar"}', 11, 12, 1, 1),
      ('fx-off', 'fx', 'fx off', 0, NULL, NULL, '{}', 21, 22, 0, 0),
      ('grok-legacy', 'grok', 'Grok', 0, '/tmp/grok-home', NULL, '{"A":"b"}', 31, 32, 1, 1);
    UPDATE harnesses SET enabled = 0, updated_at = 99 WHERE id = 'codex';
  `);
  type Row = Record<string, unknown>;
  const snapshot = () => db.query<Row, []>(`SELECT * FROM harnesses ORDER BY id`).all();
  const before = snapshot();
  const beforeColumns = columnNames(db, "harnesses");
  expect(beforeColumns).toContain("profile_mcp_servers");

  // Apply only through 077: the OpenCode migrations that follow it add their own
  // built-in row and are covered by the 078-080 tests below.
  expect(migrate(db, migrations.slice(0, at + 1))).toEqual(["077_copilot_harness"]);

  // Same columns, same order.
  expect(columnNames(db, "harnesses")).toEqual(beforeColumns);
  const after = snapshot();
  // Every pre-existing row survives byte-for-byte (incl. the user's disabled
  // codex, the alias home/bin/env, profile_mcp_servers=0 and the legacy grok row).
  for (const row of before) {
    expect(after.find((r) => r.id === row.id)).toEqual(row);
  }
  expect(after.find((r) => r.id === "fx-off")?.profile_mcp_servers).toBe(0);
  expect(after.find((r) => r.id === "codex")?.enabled).toBe(0);
  expect(after.find((r) => r.id === "grok-legacy")?.kind).toBe("grok");

  // Exactly one new row: the built-in copilot, enabled, default profile_mcp_servers.
  expect(after.length).toBe(before.length + 1);
  const copilot = after.find((r) => r.id === "copilot")!;
  expect(copilot).toMatchObject({
    kind: "copilot",
    label: "GitHub Copilot",
    is_builtin: 1,
    home: null,
    bin: null,
    env_json: "{}",
    enabled: 1,
    profile_mcp_servers: 1,
  });

  // The widened CHECK admits copilot (and opencode), still refuses garbage.
  db.exec(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('copilot-2', 'copilot', 'Copilot 2', 1, 1)`);
  db.exec(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('oc', 'opencode', 'OC', 1, 1)`);
  expect(() =>
    db.exec(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('bad', 'nope', 'Bad', 1, 1)`),
  ).toThrow();

  expect(columnNames(db, "runs")).toContain("copilot_session_id");

  // Re-running is a no-op.
  expect(migrate(db, migrations.slice(0, at + 1))).toEqual([]);
  db.close();
});

test("077_copilot_harness is only backfilled, never re-run, on a DB that already applied it as 075_copilot_harness", () => {
  const db = new Database(":memory:");
  const at = migrations.findIndex((m) => m.id === "077_copilot_harness");
  migrate(db, migrations.slice(0, at));
  // The dev-DB shape: the SQL ran under the branch's original id.
  migrate(db, [{ id: "075_copilot_harness", sql: copilotHarness }]);
  db.exec(`UPDATE harnesses SET label = 'My Copilot' WHERE id = 'copilot'`);
  expect(migrate(db, migrations.slice(0, at + 1))).toEqual([]);
  expect(
    db.query<{ id: string }, []>(`SELECT id FROM _migrations WHERE id IN ('075_copilot_harness', '077_copilot_harness') ORDER BY id`).all().map((r) => r.id),
  ).toEqual(["075_copilot_harness", "077_copilot_harness"]);
  // Not re-seeded over the user's edit.
  expect(db.query<{ label: string }, []>(`SELECT label FROM harnesses WHERE id = 'copilot'`).get()?.label).toBe("My Copilot");
  db.close();
});

test("082 (opencode child bookkeeping) follows 081 (cursor asks)", () => {
  const at = migrations.findIndex((m) => m.id === "082_opencode_child_bookkeeping");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("081_cursor_asks");
  expect(migrations[at]?.aliases).toBeUndefined();
  expect(migrations[at]?.sql).toContain("CREATE TABLE opencode_stopped_children");
  expect(migrations[at]?.sql).toContain("CREATE INDEX idx_subagents_opencode_status");
});

test("082 adds opencode_stopped_children (no foreign key) and the partial OpenCode subagent status index, keeping existing subagents rows", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "081_cursor_asks");
  db.exec(`
    INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 't', 'p', 'backlog', 'opencode', '/w', 1, 1);
    INSERT INTO subagents (id, task_id, parent_kind, source_path, status, started_at, ended_at)
      VALUES ('opencode-ses_1', 't1', 'opencode_subagent', 'opencode-session:ses_1', 'orphaned', 1, 2);
  `);
  expect(migrate(db, migrations)).toEqual(["082_opencode_child_bookkeeping", "083_opencode_watch_tombstones", "084_harness_stacks", "085_harness_stack_members_no_harness_fk", "086_normalize_cursor_fable_5_2", "087_harness_stacks_fix_round", "088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(columnNames(db, "opencode_stopped_children")).toEqual(["child_session_id", "task_id", "stopped_at"]);
  expect(db.query<unknown, []>(`PRAGMA foreign_key_list(opencode_stopped_children)`).all()).toEqual([]);
  // A note for a task id that doesn't exist (or no longer does) is accepted.
  db.exec(`PRAGMA foreign_keys = ON`);
  db.run(`INSERT INTO opencode_stopped_children (child_session_id, task_id, stopped_at) VALUES ('ses_x', 'gone-task', 5)`);
  expect(() => db.run(`INSERT INTO opencode_stopped_children (child_session_id, task_id, stopped_at) VALUES ('ses_x', 't1', 6)`)).toThrow();
  const indexes = db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'index'`).all().map((r) => r.name);
  expect(indexes).toEqual(expect.arrayContaining(["idx_subagents_opencode_status", "opencode_stopped_children_at_idx"]));
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM subagents INDEXED BY idx_subagents_opencode_status WHERE status = 'orphaned' AND parent_kind = 'opencode_subagent'`).get()?.n).toBe(1);
  db.close();
});

test("083 (opencode watch tombstones) sits right after 082 (opencode child bookkeeping) and adds its table + index", () => {
  const at = migrations.findIndex((m) => m.id === "083_opencode_watch_tombstones");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("082_opencode_child_bookkeeping");
  expect(migrations[at]?.aliases).toBeUndefined();
  expect(migrations[at]?.sql).toContain("CREATE TABLE opencode_watch_tombstones");
  expect(migrations[at]?.sql).toContain("CREATE INDEX opencode_watch_tombstones_expires_idx");
});

test("084 (harness stacks) follows 083 (opencode watch tombstones)", () => {
  const at = migrations.findIndex((m) => m.id === "084_harness_stacks");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("083_opencode_watch_tombstones");
  expect(migrations[at]?.sql).toContain("CREATE TABLE harness_stacks");
  expect(migrations[at]?.sql).toContain("CREATE TABLE harness_session_handoffs");
  expect(migrations[at]?.sql).toContain("ALTER TABLE tasks ADD COLUMN harness_state");
});

test("091 (task repositories) follows 090 (harness mirror backup folder) and precedes 092", () => {
  const at = migrations.findIndex((m) => m.id === "091_task_repositories");
  expect(migrations[at - 1]?.id).toBe("090_harness_mirror_backup_folder");
  expect(migrations[at + 1]?.id).toBe("092_task_base_branch_and_prs");
  expect(migrations[at]?.aliases).toEqual(["087_task_repositories"]);
  expect(migrations[at]?.sql).toContain("ALTER TABLE tasks ADD COLUMN repositories");
  expect(migrations[at]?.sql).toContain("ALTER TABLE tasks ADD COLUMN issue_repo_path");
  expect(migrations[at]?.sql).toContain("DEFAULT '[]'");
});

test("095-097 (Companion) follow 094 (antigravity efforts), keep their branch ids 094-096 as aliases, and a DB that ran the old ids only gets 094 and 098", () => {
  const ids = migrations.map((m) => m.id);
  const at = ids.indexOf("094_normalize_antigravity_efforts");
  expect(ids.slice(at - 1)).toEqual(["093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  const companion = migrations.slice(at + 1, at + 4);
  expect(companion.map((m) => m.aliases)).toEqual([["094_remote_devices"], ["095_remote_audit"], ["096_remote_idempotency"]]);
  // 098 (Antigravity ACP) was authored as 095 on its own branch.
  expect(migrations[at + 4]?.aliases).toEqual(["095_antigravity_acp"]);
  // No alias may shadow another migration's id or alias.
  const all = migrations.flatMap((m) => [m.id, ...(m.aliases ?? [])]);
  expect(new Set(all).size).toBe(all.length);

  // A dev DB that ran the branch build applied the Companion SQL under 094-096.
  const db = new Database(":memory:");
  migrateThrough(db, "093_task_revs");
  const renamed = companion.map((m) => ({ id: m.aliases![0]!, sql: m.sql }));
  expect(migrate(db, renamed)).toEqual(["094_remote_devices", "095_remote_audit", "096_remote_idempotency"]);
  // The merged list runs main's 094 (and the later 098) and never re-creates the Companion tables.
  expect(migrate(db, migrations)).toEqual(["094_normalize_antigravity_efforts", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("086 (normalize cursor fable 5.2) follows 085, before 087, and folds both families", () => {
  const at = migrations.findIndex((m) => m.id === "086_normalize_cursor_fable_5_2");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at + 1]?.id).toBe("087_harness_stacks_fix_round");
  expect(migrations[at - 1]?.id).toBe("085_harness_stack_members_no_harness_fk");
  expect(migrations[at]?.aliases).toBeUndefined();
  expect(migrations[at]?.sql).toBe(normalizeCursorFable52);
  // Both families are folded: the new 5.2 spec's ids and the pre-existing
  // Fable 5.1 plain-variant backfill.
  expect(migrations[at]?.sql).toContain("claude-fable-5-2");
  expect(migrations[at]?.sql).toContain("claude-fable-5-1");
  expect(migrations[at]?.sql).toContain("speed = 'off'");
  expect(migrations[at]?.sql).toContain("WHERE kind = 'cursor'");
});

test("083 adds opencode_watch_tombstones (no foreign key, session id primary key, expiry index) on an 082 DB", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "082_opencode_child_bookkeeping");
  db.exec(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 't', 'p', 'backlog', 'opencode', '/w', 1, 1)`);
  expect(migrate(db, migrations)).toEqual(["083_opencode_watch_tombstones", "084_harness_stacks", "085_harness_stack_members_no_harness_fk", "086_normalize_cursor_fable_5_2", "087_harness_stacks_fix_round", "088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(columnNames(db, "opencode_watch_tombstones")).toEqual(["session_id", "harness_id", "task_id", "expires_at"]);
  expect(db.query<unknown, []>(`PRAGMA foreign_key_list(opencode_watch_tombstones)`).all()).toEqual([]);
  // A tombstone outlives its task: a task id that doesn't exist is accepted.
  db.exec(`PRAGMA foreign_keys = ON`);
  db.run(`INSERT INTO opencode_watch_tombstones (session_id, harness_id, task_id, expires_at) VALUES ('ses_x', 'opencode', 'gone-task', 5)`);
  expect(() => db.run(`INSERT INTO opencode_watch_tombstones (session_id, harness_id, task_id, expires_at) VALUES ('ses_x', 'opencode', 't1', 6)`)).toThrow();
  const indexes = db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'opencode_watch_tombstones'`).all().map((r) => r.name);
  expect(indexes).toEqual(expect.arrayContaining(["opencode_watch_tombstones_expires_idx"]));
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("081 (cursor asks) follows 080 (harness auto-enabled), after 079 (opencode task fields), after 078 (opencode harness), after 077 (copilot harness)", () => {
  const at = migrations.findIndex((m) => m.id === "081_cursor_asks");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("080_harness_auto_enabled");
  expect(migrations[at - 2]?.id).toBe("079_opencode_task_fields");
  expect(migrations[at - 3]?.id).toBe("078_opencode_harness");
  expect(migrations[at - 4]?.id).toBe("077_copilot_harness");
  expect(migrations[at]?.sql).toContain("CREATE TABLE cursor_asks");
  expect(migrations[at - 1]?.sql).toBe(harnessAutoEnabled);
  expect(migrations[at - 2]?.sql).toBe(opencodeTaskFields);
  expect(migrations[at - 3]?.sql).toBe(opencodeHarness);
});

/** Migrate a fresh DB up to (and including) `lastId`. */
function migrateThrough(db: Database, lastId: string): void {
  const at = migrations.findIndex((m) => m.id === lastId);
  expect(at).toBeGreaterThanOrEqual(0);
  migrate(db, migrations.slice(0, at + 1));
}

test("078-080 on a 077-era DB keep every harnesses row and column, seed a disabled opencode built-in, and keep admitting opencode/copilot kinds (N-1 recipe)", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "077_copilot_harness");
  // A user alias with every column off its default, plus a disabled built-in
  // flipped on by the user, so the explicit-column copy is load-bearing.
  db.exec(`
    INSERT INTO harnesses (id, kind, label, is_builtin, home, bin, env_json, created_at, updated_at, enabled, profile_mcp_servers)
    VALUES ('fx-2', 'fx', 'fx second', 0, '/tmp/agetor-home/fx-2', '/opt/fx/bin/fx', '{"FX_REVIEW_MODEL":"x/y"}', 11, 22, 0, 0);
    UPDATE harnesses SET enabled = 1 WHERE id = 'codex';
    INSERT INTO runs (id, task_id, agent, status, started_at) VALUES ('r1', 't-missing', 'fx', 'succeeded', 5);
  `);
  const before = db.query<Record<string, unknown>, []>(`SELECT * FROM harnesses ORDER BY id`).all();
  // 077 (copilot) already widened the CHECK to admit opencode, but seeds no
  // opencode built-in: that row arrives with 078.
  expect(db.query(`SELECT 1 FROM harnesses WHERE id = 'opencode'`).get()).toBeNull();

  expect(migrate(db, migrations)).toEqual([
    "078_opencode_harness",
    "079_opencode_task_fields",
    "080_harness_auto_enabled",
    "081_cursor_asks",
    "082_opencode_child_bookkeeping",
    "083_opencode_watch_tombstones",
    "084_harness_stacks",
    "085_harness_stack_members_no_harness_fk",
    "086_normalize_cursor_fable_5_2",
    "087_harness_stacks_fix_round",
    "088_harness_orphaned_copies",
    "089_harness_mirror_sources",
    "090_harness_mirror_backup_folder",
    "091_task_repositories",
    "092_task_base_branch_and_prs",
    "093_task_revs",
    "094_normalize_antigravity_efforts",
    "095_remote_devices",
    "096_remote_audit",
    "097_remote_idempotency",
    "098_antigravity_acp",
    "099_pipeline_helpers",
    "100_agent_host",
    "101_queued_inputs",
    "102_trusted_repositories",
    "103_trusted_repositories_not_imported",
    "104_message_authorship",
    "105_rovo_harness",
    "106_claude_ext",
    "107_claude_mcp_approvals_by_definition",
    "108_crews",
    "109_purpose",
    "110_crew_tasks",
    "111_crew_lead",
    "112_crew_work",
    "113_crew_notes",
    "114_crew_lead_next",
    "115_crew_lead_off",
    "116_crew_run",
    "117_crew_actions",
    "118_crew_custom_pipelines",
    "119_crew_git",
    "120_crew_follow",
    "121_browser",
    "122_browser_profiles",
    "123_browser_agents",
    "124_agent_browser_off",
    "125_page_comments",
    "126_devices", "127_connections",
  ]);
  expect(db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cursor_asks'`).get()).toBeTruthy();

  const after = db.query<Record<string, unknown>, []>(`SELECT * FROM harnesses WHERE id NOT IN ('opencode', 'rovo') ORDER BY id`).all();
  // 098 (a later migration) switches the built-in Antigravity row off on an
  // install with no Antigravity task or run; every other column is unchanged.
  expect(after).toEqual(
    before.map((r) => (r["id"] === "antigravity" ? { ...r, enabled: 0 } : r)).filter((r) => r["id"] !== "opencode"),
  );
  expect(columnNames(db, "harnesses")).toEqual([
    "id", "kind", "label", "is_builtin", "home", "bin", "env_json", "created_at", "updated_at", "enabled", "profile_mcp_servers",
  ]);
  const oc = db.query<Record<string, unknown>, []>(`SELECT * FROM harnesses WHERE id = 'opencode'`).get();
  expect(oc).toMatchObject({ kind: "opencode", label: "OpenCode", is_builtin: 1, home: null, bin: null, env_json: "{}", enabled: 0, profile_mcp_servers: 1 });

  // The widened CHECK keeps admitting copilot and additional opencode harnesses;
  // junk is still refused.
  db.run(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('cp', 'copilot', 'Copilot', 1, 1)`);
  db.run(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('opencode-2', 'opencode', 'OC 2', 1, 1)`);
  expect(() =>
    db.run(`INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('bad', 'nope', 'x', 1, 1)`),
  ).toThrow();

  // runs gains opencode_session_id; the pre-existing row reads NULL.
  expect(columnNames(db, "runs")).toContain("opencode_session_id");
  expect(db.query<{ v: string | null }, []>(`SELECT opencode_session_id AS v FROM runs WHERE id = 'r1'`).get()?.v).toBeNull();
  db.close();
});

test("078 self-heal re-seeds a deleted built-in with its own enabled default", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "077_copilot_harness");
  db.exec(`DELETE FROM harnesses WHERE id IN ('claude-code', 'cursor', 'antigravity')`);
  migrate(db, migrations);
  const enabled = Object.fromEntries(
    db.query<{ id: string; enabled: number }, []>(`SELECT id, enabled FROM harnesses WHERE is_builtin = 1`).all().map((r) => [r.id, r.enabled]),
  );
  expect(enabled).toEqual({
    "claude-code": 1, codex: 0, cursor: 0, gemini: 0, fx: 0, antigravity: 0, opencode: 0, copilot: 1, rovo: 0,
  });
  db.close();
});

test("079 adds opencode_server (default shared, CHECK-guarded) to tasks and agent_profiles, the imported-opencode pair with a unique claim, and the runs session-id index", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "077_copilot_harness");
  db.exec(`
    INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 't', 'p', 'backlog', 'codex', '/w', 1, 1);
    INSERT INTO agent_profiles (id, name, name_key, harness_id, model, instructions, skills_json, created_at, updated_at)
      VALUES ('p1', 'P', 'p', 'codex', 'm', '', '[]', 1, 1);
  `);
  migrate(db, migrations);
  expect(db.query<{ v: string }, []>(`SELECT opencode_server AS v FROM tasks WHERE id = 't1'`).get()?.v).toBe("shared");
  expect(db.query<{ v: string }, []>(`SELECT opencode_server AS v FROM agent_profiles WHERE id = 'p1'`).get()?.v).toBe("shared");
  db.run(`UPDATE tasks SET opencode_server = 'standalone' WHERE id = 't1'`);
  expect(() => db.run(`UPDATE tasks SET opencode_server = 'junk' WHERE id = 't1'`)).toThrow();
  expect(() => db.run(`UPDATE agent_profiles SET opencode_server = 'junk' WHERE id = 'p1'`)).toThrow();
  expect(columnNames(db, "tasks")).toEqual(expect.arrayContaining(["imported_opencode", "imported_opencode_session_id"]));

  db.exec(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t2', 't', 'p', 'backlog', 'codex', '/w', 1, 1)`);
  db.run(`UPDATE tasks SET imported_opencode_session_id = 'ses_abc' WHERE id = 't1'`);
  expect(() => db.run(`UPDATE tasks SET imported_opencode_session_id = 'ses_abc' WHERE id = 't2'`)).toThrow();
  // NULL claims never collide.
  db.run(`UPDATE tasks SET imported_opencode_session_id = NULL WHERE id = 't2'`);

  const indexes = db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'index'`).all().map((r) => r.name);
  expect(indexes).toEqual(expect.arrayContaining(["tasks_imported_opencode_session_uidx", "runs_opencode_session_id_idx"]));
  db.close();
});

test("080 creates harness_auto_enabled with no foreign key, surviving a harnesses rebuild", () => {
  const db = new Database(":memory:");
  migrate(db, migrations);
  expect(columnNames(db, "harness_auto_enabled")).toEqual(["harness_id", "enabled_at", "notified"]);
  expect(db.query<unknown, []>(`PRAGMA foreign_key_list(harness_auto_enabled)`).all()).toEqual([]);
  db.run(`INSERT INTO harness_auto_enabled (harness_id, enabled_at) VALUES ('codex', 5)`);
  expect(db.query<{ n: number }, []>(`SELECT notified AS n FROM harness_auto_enabled`).get()?.n).toBe(0);
  // A later rebuild (the recipe 077 uses) leaves the bookkeeping intact.
  db.exec(`PRAGMA foreign_keys = ON`);
  db.exec(`CREATE TABLE h2 AS SELECT * FROM harnesses; DROP TABLE harnesses; ALTER TABLE h2 RENAME TO harnesses;`);
  expect(db.query<{ id: string }, []>(`SELECT harness_id AS id FROM harness_auto_enabled`).all()).toEqual([{ id: "codex" }]);
  db.close();
});

test("085 (stack members without the harnesses FK) follows 084 (harness stacks) and precedes 086 (cursor Fable 5.2 normalization)", () => {
  const at = migrations.findIndex((m) => m.id === "085_harness_stack_members_no_harness_fk");
  expect(at).toBeGreaterThan(0);
  expect(migrations[at - 1]?.id).toBe("084_harness_stacks");
  expect(migrations[at + 1]?.id).toBe("086_normalize_cursor_fable_5_2");
  expect(migrations[at]?.aliases).toBeUndefined();
});

test("085 rebuilds harness_stack_members without the harnesses FK, keeping rows, the stack cascade, the PK and both UNIQUEs; a later harnesses rebuild with foreign keys on keeps every membership", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "084_harness_stacks");
  db.exec(`
    INSERT INTO harnesses (id, kind, label, created_at, updated_at) VALUES ('cc-b', 'claude-code', 'Backup', 1, 1);
    INSERT INTO harness_stacks (id, label, kind, created_at, updated_at) VALUES ('s1', 'Claude', 'claude-code', 1, 1);
    INSERT INTO harness_stack_members (stack_id, harness_id, position) VALUES ('s1', 'claude-code', 0), ('s1', 'cc-b', 1);
  `);
  expect(migrate(db, migrations)).toEqual(["085_harness_stack_members_no_harness_fk", "086_normalize_cursor_fable_5_2", "087_harness_stacks_fix_round", "088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(columnNames(db, "harness_stack_members")).toEqual(["stack_id", "harness_id", "position"]);
  const fks = db.query<{ table: string; on_delete: string }, []>(`PRAGMA foreign_key_list(harness_stack_members)`).all();
  expect(fks.map((f) => [f.table, f.on_delete])).toEqual([["harness_stacks", "CASCADE"]]);
  const members = () =>
    db.query<{ stack_id: string; harness_id: string; position: number }, []>(
      `SELECT stack_id, harness_id, position FROM harness_stack_members ORDER BY position`,
    ).all();
  expect(members()).toEqual([
    { stack_id: "s1", harness_id: "claude-code", position: 0 },
    { stack_id: "s1", harness_id: "cc-b", position: 1 },
  ]);

  // The documented harnesses rebuild recipe (078's), inside one transaction,
  // with foreign keys ON as db.ts runs every migration.
  db.exec(`PRAGMA foreign_keys = ON`);
  db.transaction(() => {
    db.run(`CREATE TABLE harnesses_new (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, is_builtin INTEGER NOT NULL DEFAULT 0,
      home TEXT, bin TEXT, env_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, profile_mcp_servers INTEGER NOT NULL DEFAULT 1)`);
    db.run(`INSERT INTO harnesses_new SELECT id, kind, label, is_builtin, home, bin, env_json, created_at, updated_at, enabled, profile_mcp_servers FROM harnesses`);
    db.run(`DROP TABLE harnesses`);
    db.run(`ALTER TABLE harnesses_new RENAME TO harnesses`);
  })();
  expect(members()).toHaveLength(2);

  // The stack cascade, the PK and both UNIQUEs still hold.
  expect(() => db.run(`INSERT INTO harness_stack_members (stack_id, harness_id, position) VALUES ('s1', 'cc-c', 1)`)).toThrow();
  db.run(`INSERT INTO harness_stacks (id, label, kind, created_at, updated_at) VALUES ('s2', 'Other', 'claude-code', 1, 1)`);
  expect(() => db.run(`INSERT INTO harness_stack_members (stack_id, harness_id, position) VALUES ('s2', 'cc-b', 0)`)).toThrow();
  expect(() => db.run(`INSERT INTO harness_stack_members (stack_id, harness_id, position) VALUES ('missing', 'cc-z', 0)`)).toThrow();
  db.run(`DELETE FROM harness_stacks WHERE id = 's1'`);
  expect(members()).toEqual([]);
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("084's harnesses FK on its own would wipe memberships on a harnesses rebuild (the defect 085 removes)", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "084_harness_stacks");
  db.exec(`
    INSERT INTO harness_stacks (id, label, kind, created_at, updated_at) VALUES ('s1', 'Claude', 'claude-code', 1, 1);
    INSERT INTO harness_stack_members (stack_id, harness_id, position) VALUES ('s1', 'claude-code', 0);
    PRAGMA foreign_keys = ON;
  `);
  db.transaction(() => {
    db.run(`CREATE TABLE harnesses_new AS SELECT * FROM harnesses`);
    db.run(`DROP TABLE harnesses`);
    db.run(`ALTER TABLE harnesses_new RENAME TO harnesses`);
  })();
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM harness_stack_members`).get()?.n).toBe(0);
  db.close();
});

test("087 keeps cooldown rows as whole-account (model ''), keys by (harness, model), and adds the history and provenance tables (N-1 recipe)", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "086_normalize_cursor_fable_5_2");
  db.exec(`INSERT INTO harness_limit_state (harness_id, reason, source, message, exhausted_until_ms, updated_at)
           VALUES ('cc-a', 'quota', 'claude-pane', 'usage limit', 9000, 100)`);
  expect(migrate(db, migrations)).toEqual(["087_harness_stacks_fix_round", "088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(columnNames(db, "harness_limit_state")).toEqual(
    ["harness_id", "model", "reason", "source", "message", "exhausted_until_ms", "updated_at"],
  );
  expect(db.query(`SELECT * FROM harness_limit_state`).all()).toEqual([
    { harness_id: "cc-a", model: "", reason: "quota", source: "claude-pane", message: "usage limit", exhausted_until_ms: 9000, updated_at: 100 },
  ]);
  // PK is (harness_id, model): a second model row coexists, a duplicate does not.
  db.run(`INSERT INTO harness_limit_state (harness_id, model, reason, source, exhausted_until_ms, updated_at) VALUES ('cc-a', 'm1', 'quota', 'codex-error', 5, 1)`);
  expect(() => db.run(`INSERT INTO harness_limit_state (harness_id, model, reason, source, exhausted_until_ms, updated_at) VALUES ('cc-a', 'm1', 'quota', 'codex-error', 5, 1)`)).toThrow();
  expect(db.query<{ name: string }, []>(`PRAGMA foreign_key_list(harness_limit_state)`).all()).toEqual([]);
  expect(db.query(`SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_harness_limit_state_until'`).get()).toBeTruthy();

  // History cascades with the stack; provenance has no foreign key.
  db.exec(`PRAGMA foreign_keys = ON`);
  db.run(`INSERT INTO harness_stacks (id, label, kind, created_at, updated_at) VALUES ('s1', 'S', 'claude-code', 1, 1)`);
  db.run(`INSERT INTO harness_swap_events (id, stack_id, trigger, at) VALUES ('e1', 's1', 'limit', 1)`);
  db.run(`DELETE FROM harness_stacks WHERE id = 's1'`);
  expect(db.query(`SELECT * FROM harness_swap_events`).all()).toEqual([]);
  expect(() => db.run(`INSERT INTO harness_swap_events (id, stack_id, trigger, at) VALUES ('e2', 'missing', 'limit', 1)`)).toThrow();
  expect(() => db.run(`INSERT INTO harness_mirror_provenance (harness_id, scope, path, updated_at) VALUES ('h', 'bogus', '/p', 1)`)).toThrow();
  db.run(`INSERT INTO harness_mirror_provenance (harness_id, scope, path, updated_at) VALUES ('gone', 'file', '/p', 1)`);
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("087 N-1: several real cooldown rows survive byte-for-byte as whole-account rows, a per-model row coexists, and history references no task or harness", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "086_normalize_cursor_fable_5_2");
  const seeded = [
    ["cc-a", "quota", "claude-pane", "5-hour limit reached", 9_000, 100],
    ["cc-b", "rate_limit", "claude-api-error", null, 7_500, 90],
    ["cx-1", "insufficient_credits", "codex-error", "out of credits", 12_345, 80],
  ] as const;
  for (const [id, reason, source, message, until, at] of seeded) {
    db.run(
      `INSERT INTO harness_limit_state (harness_id, reason, source, message, exhausted_until_ms, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, reason, source, message, until, at],
    );
  }
  expect(migrate(db, migrations)).toEqual(["087_harness_stacks_fix_round", "088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  const rows = db.query(`SELECT * FROM harness_limit_state ORDER BY harness_id`).all();
  expect(rows).toEqual(
    seeded.map(([harness_id, reason, source, message, exhausted_until_ms, updated_at]) => ({
      harness_id, model: "", reason, source, message, exhausted_until_ms, updated_at,
    })),
  );
  // The account-wide row and a per-model row of the same account coexist.
  db.run(
    `INSERT INTO harness_limit_state (harness_id, model, reason, source, exhausted_until_ms, updated_at) VALUES ('cc-a', 'opus', 'quota', 'codex-error', 1, 1)`,
  );
  expect(db.query(`SELECT model FROM harness_limit_state WHERE harness_id = 'cc-a' ORDER BY model`).all()).toEqual([
    { model: "" },
    { model: "opus" },
  ]);

  // History: the only foreign key is to the stack, so a task or account that
  // is gone (or never existed) cannot take the row with it, and the stack can.
  expect(db.query<{ table: string; on_delete: string }, []>(`PRAGMA foreign_key_list(harness_swap_events)`).all()).toEqual([
    expect.objectContaining({ table: "harness_stacks", on_delete: "CASCADE" }),
  ]);
  db.exec(`PRAGMA foreign_keys = ON`);
  db.run(`INSERT INTO harness_stacks (id, label, kind, created_at, updated_at) VALUES ('s1', 'S', 'claude-code', 1, 1)`);
  db.run(
    `INSERT INTO harness_swap_events (id, stack_id, task_id, from_harness_id, to_harness_id, trigger, at) VALUES ('e1', 's1', 'no-such-task', 'no-such-a', 'no-such-b', 'limit', 1)`,
  );
  db.run(`DELETE FROM harnesses WHERE id = 'cc-a'`);
  expect(db.query(`SELECT id FROM harness_swap_events`).all()).toEqual([{ id: "e1" }]);
  // continuation is the one CHECKed column.
  expect(() => db.run(`INSERT INTO harness_swap_events (id, stack_id, trigger, continuation, at) VALUES ('e2', 's1', 'limit', 'bogus', 1)`)).toThrow();
  db.run(`INSERT INTO harness_swap_events (id, stack_id, trigger, continuation, at) VALUES ('e3', 's1', 'future-trigger', 'restarted', 2)`);
  db.run(`DELETE FROM harness_stacks WHERE id = 's1'`);
  expect(db.query(`SELECT id FROM harness_swap_events`).all()).toEqual([]);
  expect(db.query<{ name: string }, []>(`PRAGMA foreign_key_list(harness_mirror_provenance)`).all()).toEqual([]);
  db.close();
});

test("088 adds harness_orphaned_copies (no foreign key, (harness, column, path) key) on an 087 DB and leaves handoff rows alone (N-1 recipe)", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "087_harness_stacks_fix_round");
  db.run(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 't', 'p', 'backlog', 'claude-code', '/w', 1, 1)`);
  db.run(
    `INSERT INTO harness_session_handoffs (task_id, harness_id, column_name, session_id, copied_paths_json, created_at)
     VALUES ('t1', 'cc-b', 'claude_session_id', 's-new', '["/r/projects/e/s-old.jsonl","/r/projects/e/s-new.jsonl"]', 5)`,
  );
  const before = db.query(`SELECT * FROM harness_session_handoffs`).all();
  expect(migrate(db, migrations)).toEqual(["088_harness_orphaned_copies", "089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(db.query(`SELECT * FROM harness_session_handoffs`).all()).toEqual(before);
  expect(columnNames(db, "harness_orphaned_copies")).toEqual(["harness_id", "column_name", "session_id", "path", "created_at"]);
  expect(db.query<{ name: string }, []>(`PRAGMA foreign_key_list(harness_orphaned_copies)`).all()).toEqual([]);
  db.exec(`PRAGMA foreign_keys = ON`);
  // Rows outlive any task or account: nothing references them.
  db.run(`INSERT INTO harness_orphaned_copies VALUES ('no-such-account', 'claude_session_id', 's-old', '/r/projects/e/s-old.jsonl', 1)`);
  db.run(`DELETE FROM tasks WHERE id = 't1'`);
  expect(db.query(`SELECT COUNT(*) AS n FROM harness_orphaned_copies`).get()).toEqual({ n: 1 });
  // One record per (account, column, path).
  expect(() => db.run(`INSERT INTO harness_orphaned_copies VALUES ('no-such-account', 'claude_session_id', 's-x', '/r/projects/e/s-old.jsonl', 2)`)).toThrow();
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("089 adds harness_mirror_sources (one row per backup account, no foreign key) on an 088 DB", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "088_harness_orphaned_copies");
  expect(migrate(db, migrations)).toEqual(["089_harness_mirror_sources", "090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(columnNames(db, "harness_mirror_sources")).toEqual([
    "harness_id", "primary_id", "primary_root", "primary_config", "updated_at", "backup_root", "backup_config",
  ]);
  expect(db.query<{ name: string }, []>(`PRAGMA foreign_key_list(harness_mirror_sources)`).all()).toEqual([]);
  db.run(`INSERT INTO harness_mirror_sources (harness_id, primary_id, primary_root, primary_config, updated_at) VALUES ('backup', 'primary', '/a', '{}', 1)`);
  expect(() => db.run(`INSERT INTO harness_mirror_sources (harness_id, primary_id, primary_root, primary_config, updated_at) VALUES ('backup', 'primary', '/b', '{}', 2)`)).toThrow();
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

test("090 adds the backup's own folder and fingerprint to harness_mirror_sources; an 089 row reads as not recorded", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "089_harness_mirror_sources");
  db.run(`INSERT INTO harness_mirror_sources VALUES ('backup', 'primary', '/a', '{"home":null,"env":{}}', 7)`);
  expect(migrate(db, migrations)).toEqual(["090_harness_mirror_backup_folder", "091_task_repositories", "092_task_base_branch_and_prs", "093_task_revs", "094_normalize_antigravity_efforts", "095_remote_devices", "096_remote_audit", "097_remote_idempotency", "098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(columnNames(db, "harness_mirror_sources")).toEqual([
    "harness_id", "primary_id", "primary_root", "primary_config", "updated_at", "backup_root", "backup_config",
  ]);
  // The existing row keeps every value and gets the "not recorded" default.
  expect(db.query(`SELECT * FROM harness_mirror_sources`).all()).toEqual([
    {
      harness_id: "backup", primary_id: "primary", primary_root: "/a", primary_config: '{"home":null,"env":{}}',
      updated_at: 7, backup_root: "", backup_config: "",
    },
  ]);
  expect(db.query<{ name: string }, []>(`PRAGMA foreign_key_list(harness_mirror_sources)`).all()).toEqual([]);
  expect(() => db.run(`UPDATE harness_mirror_sources SET backup_root = NULL`)).toThrow();
  // The leftover-copy sweep's "which tasks still use this session" lookup
  // SEARCHes for both kinds a stack hands sessions between (claude's index is
  // 068's; codex's arrives here).
  for (const column of ["claude_session_id", "codex_session_id"]) {
    const plan = db
      .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN SELECT DISTINCT task_id FROM runs WHERE ${column} = ?`)
      .all("s")
      .map((r) => r.detail)
      .join("\n");
    expect(plan).toContain(`SEARCH runs USING INDEX runs_${column}_idx (${column}=?)`);
    expect(plan).not.toContain("SCAN runs");
  }
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});

// ---------------------------------------------------------------------------
// splitSqlStatements and CREATE TRIGGER bodies
// ---------------------------------------------------------------------------

/** Frozen copy of `splitSqlStatements` as it was before it learned about trigger
 *  bodies. The regression test below proves every migration that existed then
 *  still splits into exactly the statements this produces. Never edit it. */
function frozenSplitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      // Consume the whole string literal, including any '' escapes, so a
      // semicolon or comment-opener inside it is never mistaken for one.
      current += ch;
      i++;
      while (i < sql.length) {
        current += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { current += sql[i + 1]; i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      current += sql.slice(i, nl === -1 ? sql.length : nl);
      i = nl === -1 ? sql.length : nl;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      current += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === ";") {
      statements.push(current);
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (current.trim()) statements.push(current);
  // Drop statements that are empty once comments/whitespace are stripped —
  // a trailing `-- comment\n` after the last `;` would otherwise become a
  // bogus "empty" statement that `db.run()` rejects.
  return statements
    .map((s) => s.trim())
    .filter((s) => s.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim().length > 0);
}

test("splitSqlStatements keeps a trigger with two statements whole", () => {
  const sql = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
  UPDATE m SET n = n + 1;
  INSERT INTO b (x) VALUES (NEW.id);
END;`;
  const out = splitSqlStatements(sql);
  expect(out).toHaveLength(1);
  expect(out[0]).toContain("UPDATE m SET n = n + 1;");
  expect(out[0]).toMatch(/END$/);
});

test("splitSqlStatements nests a CASE ... END expression inside a trigger body", () => {
  const sql = `CREATE TRIGGER t AFTER UPDATE ON a BEGIN
  UPDATE b SET x = CASE WHEN NEW.y > 0 THEN 1 ELSE 0 END;
  UPDATE c SET z = 2;
END;
SELECT 1;`;
  const out = splitSqlStatements(sql);
  expect(out).toHaveLength(2);
  expect(out[0]).toContain("UPDATE c SET z = 2;");
  expect(out[0]).toMatch(/END$/);
  expect(out[1]).toBe("SELECT 1");
});

test("splitSqlStatements splits a normal statement that follows a trigger", () => {
  const sql = `CREATE TABLE t (id INTEGER);
CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE t SET id = id; END;
CREATE INDEX i ON t(id);
INSERT INTO t VALUES (1);`;
  expect(splitSqlStatements(sql).map((s) => s.split("\n")[0]!.slice(0, 20))).toEqual([
    "CREATE TABLE t (id I",
    "CREATE TRIGGER g AFT",
    "CREATE INDEX i ON t(",
    "INSERT INTO t VALUES",
  ]);
});

test("splitSqlStatements ignores semicolons and BEGIN/CASE/END words in strings and comments inside a trigger", () => {
  const sql = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
  -- a ; and an END in a comment, plus BEGIN
  INSERT INTO b (x) VALUES ('end; begin; case');
  /* ; END ; */
  UPDATE c SET y = 'it''s; END';
END;
SELECT 2;`;
  const out = splitSqlStatements(sql);
  expect(out).toHaveLength(2);
  expect(out[0]).toContain("'end; begin; case'");
  expect(out[0]).toContain("'it''s; END'");
  expect(out[1]).toBe("SELECT 2");
});

test("splitSqlStatements treats a TEMP trigger and lower-case keywords the same way", () => {
  const sql = "create temp trigger t after insert on a begin select 1; select case when 1 then 2 end; end; select 3;";
  expect(splitSqlStatements(sql)).toHaveLength(2);
});

test("splitSqlStatements leaves a non-trigger statement with BEGIN/END words alone", () => {
  expect(splitSqlStatements("BEGIN; SELECT 1; COMMIT;")).toEqual(["BEGIN", "SELECT 1", "COMMIT"]);
  expect(splitSqlStatements("SELECT CASE WHEN 1 THEN 2 END; SELECT 4;")).toEqual(["SELECT CASE WHEN 1 THEN 2 END", "SELECT 4"]);
});

test("splitSqlStatements does not count a quoted identifier named end as a keyword", () => {
  const sql = `CREATE TRIGGER t AFTER INSERT ON a BEGIN
  UPDATE b SET "end" = 1;
  UPDATE c SET y = 2;
END;`;
  expect(splitSqlStatements(sql)).toHaveLength(1);
});

test("splitSqlStatements splits every migration through 092 exactly as it did before trigger support", () => {
  const legacy = migrations.filter((m) => m.id < "093");
  expect(legacy.length).toBeGreaterThanOrEqual(92);
  for (const m of legacy) {
    expect({ id: m.id, statements: splitSqlStatements(m.sql) }).toEqual({
      id: m.id,
      statements: frozenSplitSqlStatements(m.sql),
    });
  }
});

test("migration 093 splits into whole trigger statements and applies", () => {
  const m093 = migrations.find((m) => m.id === "093_task_revs")!;
  const statements = splitSqlStatements(m093.sql);
  const triggers = statements.filter((s) => /^CREATE TRIGGER/.test(s));
  expect(triggers).toHaveLength(7);
  for (const t of triggers) expect(t).toMatch(/\bEND$/);
});

test("a token after a dot is a column name, not a block keyword", () => {
  const sql = `CREATE TRIGGER t AFTER UPDATE ON x BEGIN
    UPDATE y SET a = NEW.end, b = OLD.case WHERE id = NEW.begin;
    INSERT INTO z VALUES (CASE WHEN NEW.end > 1 THEN 1 ELSE 0 END);
  END;
  SELECT 1;`;
  const statements = splitSqlStatements(sql);
  expect(statements).toHaveLength(2);
  expect(statements[0]).toMatch(/^CREATE TRIGGER[\s\S]*END$/);
  expect(statements[1]).toBe("SELECT 1");
});

describe("two connections migrating one database", () => {
  function pair() {
    const dir = mkdtempSync(path.join(tmpdir(), "agetor-migrate-"));
    const file = path.join(dir, "m.sqlite");
    const open = () => {
      const c = new Database(file);
      c.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      return c;
    };
    return { dir, a: open(), b: open() };
  }
  const list: Migration[] = [
    { id: "001_a", sql: "CREATE TABLE a (x INTEGER);" },
    { id: "002_b", sql: "CREATE TABLE b (x INTEGER); INSERT INTO b VALUES (1);" },
  ];

  /** Run the second connection's whole migrate() once the first has read
   *  `_migrations` but applied nothing: the second `id` read of the racing
   *  migration is the pending filter, after the alias loop. */
  function interleaved(runB: () => string[]): { list: Migration[]; bRan: () => string[] } {
    let reads = 0;
    let bRan: string[] = [];
    let busy = false;
    const target = list[1]!;
    const racing: Migration = {
      get id() {
        reads++;
        if (reads === 2 && !busy) {
          busy = true;
          bRan = runB();
        }
        return target.id;
      },
      sql: target.sql,
    };
    return { list: [list[0]!, racing], bRan: () => bRan };
  }

  test("a migration the other connection applied after the read is skipped, never applied twice", () => {
    const { dir, a, b } = pair();
    const race = interleaved(() => migrate(b, list));
    const ran = migrate(a, race.list);
    expect(race.bRan()).toEqual(["001_a", "002_b"]);
    expect(ran).toEqual([]);
    expect(a.query(`SELECT COUNT(*) AS n FROM b`).get()).toEqual({ n: 1 });
    expect(a.query(`SELECT COUNT(*) AS n FROM _migrations`).get()).toEqual({ n: 2 });
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("red proof: the old read-outside-the-transaction shape re-applies and throws", () => {
    const { dir, a, b } = pair();
    const oldMigrate = (db: Database, ms: Migration[]) => {
      db.exec(`CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`);
      const applied = new Set(db.query<{ id: string }, []>(`SELECT id FROM _migrations`).all().map((r) => r.id));
      migrate(b, list); // the other connection finishes first
      const apply = db.transaction((m: Migration) => {
        for (const s of splitSqlStatements(m.sql)) db.run(s);
        db.run(`INSERT INTO _migrations (id, applied_at) VALUES (?, ?)`, [m.id, Date.now()]);
      });
      for (const m of ms.filter((x) => !applied.has(x.id))) apply(m);
    };
    expect(() => oldMigrate(a, list)).toThrow(/already exists/);
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("an alias already applied by the other connection is not re-run either", () => {
    const { dir, a, b } = pair();
    const aliased: Migration[] = [{ id: "001_a", sql: "CREATE TABLE a (x INTEGER);", aliases: ["001_old"] }];
    expect(migrate(a, aliased)).toEqual(["001_a"]);
    b.run(`DELETE FROM _migrations`);
    b.run(`INSERT INTO _migrations (id, applied_at) VALUES ('001_old', 1)`);
    expect(migrate(b, aliased)).toEqual([]);
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

test("094_normalize_antigravity_efforts folds curated flat antigravity models into base + effort on antigravity-kind rows only, leaving discovered-only/-extra-high/effort-less models and other kinds untouched, idempotently", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "093_task_revs");
  db.exec(`
    INSERT INTO harnesses (id, kind, label, is_builtin, created_at, updated_at)
      VALUES ('antigravity-2', 'antigravity', 'Antigravity 2', 0, 1, 1);
    INSERT INTO tasks (id, title, prompt, "column", agent, workdir, model, effort, created_at, updated_at) VALUES
      ('t1', 't', 'p', 'backlog', 'antigravity', '/w', 'gemini-4-argon-high', NULL, 1, 10),
      ('t2', 't', 'p', 'backlog', 'antigravity-2', '/w', 'gemini-3.8-flash-high', NULL, 1, 10),
      ('t3', 't', 'p', 'backlog', 'antigravity', '/w', 'gpt-oss-120b-medium', NULL, 1, 10),
      ('t4', 't', 'p', 'backlog', 'antigravity', '/w', 'gemini-pro-orchestrator-neon', NULL, 1, 10),
      ('t5', 't', 'p', 'backlog', 'antigravity', '/w', 'custom-model-extra-high', NULL, 1, 10),
      ('t6', 't', 'p', 'backlog', 'antigravity', '/w', 'gemini-4-neon-xhigh', NULL, 1, 10),
      ('t7', 't', 'p', 'backlog', 'claude-code', '/w', 'gemini-4-argon-high', 'max', 1, 10);
    INSERT INTO agent_profiles (id, name, name_key, harness_id, model, effort, instructions, skills_json, created_at, updated_at) VALUES
      ('p1', 'P1', 'p1', 'antigravity', 'gemini-4-argon-low', NULL, '', '[]', 1, 10),
      ('p2', 'P2', 'p2', 'antigravity-2', 'claude-opus-5-5-medium', NULL, '', '[]', 1, 10),
      ('p3', 'P3', 'p3', 'antigravity', 'custom-model-extra-high', NULL, '', '[]', 1, 10),
      ('p4', 'P4', 'p4', 'claude-code', 'gemini-4-argon-high', 'max', '', '[]', 1, 10);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:antigravity', 'gemini-3.8-flash-low', 42),
      ('lastModel:claude-code', 'gemini-4-argon-high', 42);
  `);

  // Only through 094: this test pins 094's own contract; 098 has its own test below.
  expect(migrate(db, migrations.filter((m) => m.id <= "094_normalize_antigravity_efforts"))).toEqual([
    "094_normalize_antigravity_efforts",
  ]);

  const taskRows = db
    .query<{ id: string; model: string | null; effort: string | null; updated_at: number }, []>(
      `SELECT id, model, effort, updated_at FROM tasks ORDER BY id`,
    )
    .all();
  expect(taskRows).toEqual([
    { id: "t1", model: "gemini-4-argon", effort: "high", updated_at: 10 },
    { id: "t2", model: "gemini-3.8-flash", effort: "high", updated_at: 10 },
    { id: "t3", model: "gpt-oss-120b", effort: "medium", updated_at: 10 },
    { id: "t4", model: "gemini-pro-orchestrator-neon", effort: null, updated_at: 10 },
    { id: "t5", model: "custom-model-extra-high", effort: null, updated_at: 10 },
    { id: "t6", model: "gemini-4-neon-xhigh", effort: null, updated_at: 10 },
    { id: "t7", model: "gemini-4-argon-high", effort: "max", updated_at: 10 },
  ]);
  // Every migrated AND unmigrated row still resolves to its exact original CLI id with zero discovery.
  expect(antigravityModelArg(taskRows[0]!.model!, taskRows[0]!.effort)).toBe("gemini-4-argon-high");
  expect(antigravityModelArg(taskRows[1]!.model!, taskRows[1]!.effort)).toBe("gemini-3.8-flash-high");
  // gpt-oss left the curated table (migration 098 / the Gemini-only rows), so it round-trips through
  // its discovered effort ids, which is how a live `agy models` catalog attaches them.
  expect(antigravityModelArg(taskRows[2]!.model!, taskRows[2]!.effort, { effortIds: { medium: "gpt-oss-120b-medium" } })).toBe("gpt-oss-120b-medium");
  expect(antigravityModelArg(taskRows[3]!.model!, taskRows[3]!.effort)).toBe("gemini-pro-orchestrator-neon");
  expect(antigravityModelArg(taskRows[4]!.model!, taskRows[4]!.effort)).toBe("custom-model-extra-high");
  expect(antigravityModelArg(taskRows[5]!.model!, taskRows[5]!.effort)).toBe("gemini-4-neon-xhigh");

  const profileRows = db
    .query<{ id: string; model: string | null; effort: string | null }, []>(
      `SELECT id, model, effort FROM agent_profiles ORDER BY id`,
    )
    .all();
  expect(profileRows).toEqual([
    { id: "p1", model: "gemini-4-argon", effort: "low" },
    { id: "p2", model: "claude-opus-5-5", effort: "medium" },
    { id: "p3", model: "custom-model-extra-high", effort: null },
    { id: "p4", model: "gemini-4-argon-high", effort: "max" },
  ]);

  const prefs = db
    .query<{ key: string; value: string }, []>(`SELECT key, value FROM preferences ORDER BY key`)
    .all();
  expect(prefs).toEqual([
    { key: "lastEffort:antigravity", value: "low" },
    { key: "lastModel:antigravity", value: "gemini-3.8-flash" },
    { key: "lastModel:claude-code", value: "gemini-4-argon-high" },
  ]);

  // Idempotent: re-running migration SQL is a no-op.
  const m094 = migrations.find((m) => m.id === "094_normalize_antigravity_efforts")!;
  db.exec(m094.sql);
  expect(
    db.query<{ id: string; model: string | null; effort: string | null; updated_at: number }, []>(
      `SELECT id, model, effort, updated_at FROM tasks ORDER BY id`,
    ).all(),
  ).toEqual(taskRows);
  db.close();
});

test("098_antigravity_acp clears non-Gemini models and `auto` on antigravity-kind rows only, folds gemini-4-neon-<effort> into base + effort, leaves updated_at and frozen snapshots alone, and is idempotent (real schema)", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "097_remote_idempotency");
  const snapshot = JSON.stringify({ name: "Old", harness: "antigravity", model: "claude-opus-5-5", mode: "auto" });
  const pipelineRun = JSON.stringify({ status: "done", snapshot: { profiles: { p: { model: "gpt-oss-120b" } } } });
  db.exec(`
    INSERT INTO harnesses (id, kind, label, is_builtin, created_at, updated_at)
      VALUES ('antigravity-2', 'antigravity', 'Antigravity 2', 0, 1, 1);
  `);
  const insertTask = db.prepare(
    `INSERT INTO tasks (id, title, prompt, "column", agent, workdir, mode, model, effort, agent_profile, pipeline_run, created_at, updated_at)
     VALUES (?, 't', 'p', 'backlog', ?, '/w', ?, ?, ?, ?, ?, 1, ?)`,
  );
  insertTask.run("t1", "antigravity", "auto", "claude-opus-5-5", "high", snapshot, pipelineRun, 10);
  insertTask.run("t2", "antigravity-2", "ask", "gpt-oss-120b", "medium", null, null, 11);
  insertTask.run("t3", "antigravity", "plan", "gemini-4-neon-high", null, null, null, 12);
  insertTask.run("t4", "antigravity", null, "gemini-4-neon-xhigh", null, null, null, 13);
  insertTask.run("t5", "antigravity", null, "gemini-pro-orchestrator-neon", null, null, null, 14);
  insertTask.run("t6", "antigravity", null, null, null, null, null, 15);
  // Another kind with the same values is never touched.
  insertTask.run("t7", "cursor", "auto", "claude-x", "high", null, null, 16);
  insertTask.run("t8", "claude-code", "auto", "gemini-4-neon-high", "max", null, null, 17);
  db.exec(`
    INSERT INTO agent_profiles (id, name, name_key, harness_id, model, effort, mode, instructions, skills_json, created_at, updated_at) VALUES
      ('p1', 'P1', 'p1', 'antigravity', 'claude-opus-5-5', 'high', 'auto', '', '[]', 1, 10),
      ('p2', 'P2', 'p2', 'antigravity-2', 'gemini-4-neon-medium', NULL, 'ask', '', '[]', 1, 11),
      ('p3', 'P3', 'p3', 'cursor', 'claude-x', 'high', 'auto', '', '[]', 1, 12);
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:antigravity', 'claude-sonnet-5-5', 42),
      ('lastEffort:antigravity', 'medium', 42),
      ('lastMode:antigravity', 'auto', 42),
      ('lastModel:cursor', 'claude-x', 42),
      ('lastMode:cursor', 'auto', 42);
  `);

  expect(migrate(db, migrations)).toEqual(["098_antigravity_acp", "099_pipeline_helpers", "100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);

  const tasks = db
    .query<{ id: string; mode: string | null; model: string | null; effort: string | null; updated_at: number }, []>(
      `SELECT id, mode, model, effort, updated_at FROM tasks ORDER BY id`,
    )
    .all();
  expect(tasks).toEqual([
    { id: "t1", mode: "ask", model: null, effort: null, updated_at: 10 },
    { id: "t2", mode: "ask", model: null, effort: null, updated_at: 11 },
    { id: "t3", mode: "plan", model: "gemini-4-neon", effort: "high", updated_at: 12 },
    { id: "t4", mode: null, model: "gemini-4-neon", effort: "xhigh", updated_at: 13 },
    { id: "t5", mode: null, model: "gemini-pro-orchestrator-neon", effort: null, updated_at: 14 },
    { id: "t6", mode: null, model: null, effort: null, updated_at: 15 },
    { id: "t7", mode: "auto", model: "claude-x", effort: "high", updated_at: 16 },
    { id: "t8", mode: "auto", model: "gemini-4-neon-high", effort: "max", updated_at: 17 },
  ]);
  // Frozen snapshots are untouched.
  const t1 = db.query<{ agent_profile: string; pipeline_run: string }, []>(`SELECT agent_profile, pipeline_run FROM tasks WHERE id = 't1'`).get()!;
  expect(t1.agent_profile).toBe(snapshot);
  expect(t1.pipeline_run).toBe(pipelineRun);
  // The folded neon ids still compose back to the exact CLI id.
  expect(antigravityModelArg("gemini-4-neon", "high")).toBe("gemini-4-neon-high");
  expect(antigravityModelArg("gemini-4-neon", "xhigh")).toBe("gemini-4-neon-xhigh");

  const profiles = db
    .query<{ id: string; mode: string | null; model: string; effort: string | null }, []>(
      `SELECT id, mode, model, effort FROM agent_profiles ORDER BY id`,
    )
    .all();
  expect(profiles).toEqual([
    { id: "p1", mode: "ask", model: "gemini-4-neon", effort: null },
    { id: "p2", mode: "ask", model: "gemini-4-neon", effort: "medium" },
    { id: "p3", mode: "auto", model: "claude-x", effort: "high" },
  ]);

  const prefs = db
    .query<{ key: string; value: string }, []>(`SELECT key, value FROM preferences WHERE key != 'antigravityAcpNotice' ORDER BY key`)
    .all();
  expect(prefs).toEqual([
    { key: "lastMode:cursor", value: "auto" },
    { key: "lastModel:cursor", value: "claude-x" },
  ]);

  // An install with Antigravity history keeps the row on and gets the notice.
  expect(db.query<{ enabled: number }, []>(`SELECT enabled FROM harnesses WHERE id = 'antigravity'`).get()!.enabled).toBe(1);
  expect(db.query<{ value: string }, []>(`SELECT value FROM preferences WHERE key = 'antigravityAcpNotice'`).get()!.value).toBe("pending");

  // Idempotent: a second pass changes nothing.
  const m095 = migrations.find((m) => m.id === "098_antigravity_acp")!;
  const snap = () => ({
    tasks: db.query(`SELECT * FROM tasks ORDER BY id`).all(),
    profiles: db.query(`SELECT * FROM agent_profiles ORDER BY id`).all(),
    prefs: db.query(`SELECT key, value FROM preferences ORDER BY key`).all(),
    harnesses: db.query(`SELECT id, enabled FROM harnesses ORDER BY id`).all(),
  });
  const before = snap();
  db.exec(m095.sql);
  expect(snap()).toEqual(before);
  db.close();
});

test("098_antigravity_acp: lastModel/lastEffort fold for a neon id; a Gemini pick survives; the effort pref goes with a non-Gemini model", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "094_normalize_antigravity_efforts");
  db.exec(`
    INSERT INTO preferences (key, value, updated_at) VALUES
      ('lastModel:antigravity', 'gemini-4-neon-high', 42);
  `);
  migrate(db, migrations);
  const prefs = Object.fromEntries(
    db.query<{ key: string; value: string }, []>(`SELECT key, value FROM preferences WHERE key LIKE '%antigravity'`).all().map((r) => [r.key, r.value]),
  );
  expect(prefs).toEqual({ "lastModel:antigravity": "gemini-4-neon", "lastEffort:antigravity": "high" });
  db.close();
});

test("098_antigravity_acp: a new install (no Antigravity task, run or extra account) gets the built-in row off and no notice; an additional account or a run keeps it on with the notice", () => {
  // New install.
  const fresh = new Database(":memory:");
  migrate(fresh, migrations);
  expect(fresh.query<{ enabled: number }, []>(`SELECT enabled FROM harnesses WHERE id = 'antigravity'`).get()!.enabled).toBe(0);
  expect(fresh.query(`SELECT 1 FROM preferences WHERE key = 'antigravityAcpNotice'`).get()).toBeNull();
  // Other built-ins keep their seeded values.
  expect(fresh.query<{ enabled: number }, []>(`SELECT enabled FROM harnesses WHERE id = 'claude-code'`).get()!.enabled).toBe(1);
  expect(fresh.query<{ enabled: number }, []>(`SELECT enabled FROM harnesses WHERE id = 'copilot'`).get()!.enabled).toBe(1);
  fresh.close();

  // An additional account counts as history.
  const extra = new Database(":memory:");
  migrateThrough(extra, "094_normalize_antigravity_efforts");
  extra.exec(`INSERT INTO harnesses (id, kind, label, is_builtin, created_at, updated_at) VALUES ('antigravity-2', 'antigravity', 'A2', 0, 1, 1)`);
  migrate(extra, migrations);
  expect(extra.query<{ enabled: number }, []>(`SELECT enabled FROM harnesses WHERE id = 'antigravity'`).get()!.enabled).toBe(1);
  expect(extra.query<{ value: string }, []>(`SELECT value FROM preferences WHERE key = 'antigravityAcpNotice'`).get()!.value).toBe("pending");
  extra.close();

  // A run on the built-in row counts too (the task may be deleted since).
  const ran = new Database(":memory:");
  migrateThrough(ran, "094_normalize_antigravity_efforts");
  ran.exec(`PRAGMA foreign_keys = OFF; INSERT INTO runs (id, task_id, agent, status, started_at) VALUES ('r1', 't-gone', 'antigravity', 'succeeded', 5)`);
  migrate(ran, migrations);
  expect(ran.query<{ enabled: number }, []>(`SELECT enabled FROM harnesses WHERE id = 'antigravity'`).get()!.enabled).toBe(1);
  ran.close();
});

// ---- 100-102: the agent host (docs/plans/agent-host-claude-sdk.md, 3.7) ----

/** A populated 099 database: Claude tasks (single and multi-repository, one on
 *  an extra Claude account, one with a repositories value that is not JSON),
 *  a Codex-only task, a Claude task that never ran, a task that ran Codex and
 *  then Claude, and Cursor usage rows next to the other harnesses' rows. */
function seedPre100(db: Database): void {
  const multi = (...paths: string[]) => JSON.stringify(paths.map((p) => ({ path: p, name: path.basename(p) })));
  db.exec(`
    INSERT INTO harnesses (id, kind, label, is_builtin, created_at, updated_at) VALUES
      ('claude-2', 'claude-code', 'Claude two', 0, 1, 1),
      ('cursor-2', 'cursor', 'Cursor two', 0, 1, 1);
    INSERT INTO harness_usage (harness_id, snapshot_json, updated_at) VALUES
      ('cursor', '{"harnessId":"cursor"}', 5),
      ('cursor-2', '{"harnessId":"cursor-2"}', 5),
      ('codex', '{"harnessId":"codex"}', 5),
      ('claude-code', '{"harnessId":"claude-code"}', 5),
      ('claude-2', '{"harnessId":"claude-2"}', 5);
  `);
  const task = db.prepare(
    `INSERT INTO tasks (id, title, prompt, "column", agent, workdir, repositories, created_at, updated_at)
     VALUES (?, 't', 'p', 'review', ?, ?, ?, 1, 1)`,
  );
  const run = db.prepare(`INSERT INTO runs (id, task_id, agent, status, started_at) VALUES (?, ?, ?, 'succeeded', ?)`);
  task.run("single", "claude-code", "/repos/single", "[]");
  run.run("r-single", "single", "claude-code", 10);
  task.run("multi", "claude-code", "/data/worktrees/multi", multi("/repos/m1", "/repos/m2"));
  run.run("r-multi", "multi", "claude-code", 10);
  task.run("acct", "claude-2", "/repos/acct", "[]");
  run.run("r-acct", "acct", "claude-2", 10);
  task.run("codex", "codex", "/repos/codex", multi("/repos/codex-b"));
  run.run("r-codex", "codex", "codex", 10);
  task.run("cursor", "cursor", "/repos/cursor", "[]");
  run.run("r-cursor", "cursor", "cursor", 10);
  task.run("never", "claude-code", "/repos/never", multi("/repos/never-b"));
  task.run("switched", "claude-code", "/repos/switched", "[]");
  run.run("r-sw-1", "switched", "codex", 10);
  run.run("r-sw-2", "switched", "claude-code", 20);
  task.run("junk", "claude-code", "/repos/junk", "not json");
  run.run("r-junk", "junk", "claude-code", 10);
  task.run("shared", "claude-code", "/repos/single", "[]");
  run.run("r-shared", "shared", "claude-code", 10);
}

test("100-102 upgrade a populated 099 database: host columns, Cursor usage cleared, trusted list filled from Claude tasks only", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "099_pipeline_helpers");
  seedPre100(db);

  expect(migrate(db, migrations)).toEqual(["100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);

  // 100: both columns exist, every older run is host-less and not waiting for trust.
  const run = db.query<{ host_id: string | null; awaiting_trust: number }, []>(`SELECT host_id, awaiting_trust FROM runs WHERE id = 'r-single'`).get()!;
  expect(run).toEqual({ host_id: null, awaiting_trust: 0 });
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM runs WHERE host_id IS NOT NULL OR awaiting_trust != 0`).get()!.n).toBe(0);
  // Cursor harness rows (built-in and extra account) lose their usage snapshot; the others keep theirs.
  expect(db.query<{ harness_id: string }, []>(`SELECT harness_id FROM harness_usage ORDER BY harness_id`).all().map((r) => r.harness_id))
    .toEqual(["claude-2", "claude-code", "codex"]);

  // 102: workdir and every repositories[].path of each task with a Claude run, as stored.
  const trusted = db
    .query<{ path: string; source: string; created_at: number }, []>(`SELECT path, source, created_at FROM trusted_repositories ORDER BY path`)
    .all();
  expect(trusted.map((r) => r.path)).toEqual([
    "/data/worktrees/multi", // a multi-repository task's workspace root is stored as given
    "/repos/acct",
    "/repos/junk", // a repositories value that is not JSON adds nothing but must not fail the run
    "/repos/m1",
    "/repos/m2",
    "/repos/single", // two tasks, one row
    "/repos/switched",
  ]);
  expect(new Set(trusted.map((r) => r.source))).toEqual(new Set(["migration"]));
  expect(trusted.every((r) => r.created_at > 1_000_000_000_000)).toBe(true);
  // Codex-only, Cursor-only and never-ran Claude tasks contribute nothing.
  for (const p of ["/repos/codex", "/repos/codex-b", "/repos/cursor", "/repos/never", "/repos/never-b"]) {
    expect(trusted.some((r) => r.path === p)).toBe(false);
  }

  // Re-running is a no-op: nothing pending, and the backfill's INSERT OR IGNORE adds no row.
  expect(migrate(db, migrations)).toEqual([]);
  const m102 = migrations.find((m) => m.id === "102_trusted_repositories")!;
  const insert = splitSqlStatements(m102.sql).filter((s) => /^\s*INSERT/i.test(s));
  expect(insert.length).toBe(1);
  db.run(insert[0]!);
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM trusted_repositories`).get()!.n).toBe(7);
  db.close();
});

test("103: a session imported from outside Agetor is not trusted by migration 102; one Agetor launched (or that also has its own run) stays", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "099_pipeline_helpers");
  const task = db.prepare(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, repositories, created_at, updated_at) VALUES (?, 't', 'p', 'review', 'claude-code', ?, ?, 1, 1)`);
  const run = db.prepare(`INSERT INTO runs (id, task_id, agent, status, started_at, origin) VALUES (?, ?, 'claude-code', 'succeeded', 10, ?)`);
  const repos = (...paths: string[]) => JSON.stringify(paths.map((p) => ({ path: p, name: p })));
  task.run("launched", "/repos/launched", "[]");
  run.run("r-launched", "launched", null);
  task.run("imported", "/repos/imported", repos("/repos/imported-b"));
  run.run("r-imported", "imported", "imported"); // the import's seed run only
  task.run("resumed", "/repos/resumed", "[]");
  run.run("r-resumed-seed", "resumed", "imported");
  run.run("r-resumed-own", "resumed", null); // Agetor launched Claude there afterwards
  task.run("overlap", "/repos/launched", "[]"); // an imported task in a folder Agetor also launched Claude in
  run.run("r-overlap", "overlap", "imported");
  // Applying 100-102 only (as an upgrading database would have), then everything after.
  expect(migrate(db, migrations.filter((m) => m.id <= "102_trusted_repositories"))).toEqual(["100_agent_host", "101_queued_inputs", "102_trusted_repositories"]);
  db.run(`INSERT INTO trusted_repositories (path, source, created_at) VALUES ('/repos/by-card', 'card', 1), ('/repos/ran-here', 'ran-here', 1)`);
  const before = db.query<{ path: string }, []>(`SELECT path FROM trusted_repositories ORDER BY path`).all().map((r) => r.path);
  expect(before).toContain("/repos/imported"); // the old 102 trusted it
  expect(migrate(db, migrations)).toEqual(["103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(db.query<{ path: string }, []>(`SELECT path FROM trusted_repositories ORDER BY path`).all().map((r) => r.path)).toEqual([
    "/repos/by-card",
    "/repos/launched",
    "/repos/ran-here",
    "/repos/resumed",
  ]);
  db.close();
});

test("102 on an empty database and on a fresh install fills nothing and does not fail", () => {
  const fresh = new Database(":memory:");
  migrate(fresh, migrations);
  expect(fresh.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM trusted_repositories`).get()!.n).toBe(0);
  expect(fresh.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM queued_inputs`).get()!.n).toBe(0);
  fresh.close();
  // An old (086) database upgrades in one pass through 102.
  const old = new Database(":memory:");
  migrateThrough(old, "086_normalize_cursor_fable_5_2");
  expect(migrate(old, migrations).slice(-28)).toEqual(["100_agent_host", "101_queued_inputs", "102_trusted_repositories", "103_trusted_repositories_not_imported", "104_message_authorship", "105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  old.close();
});

test("101 queued_inputs: the state and source checks, the indexes, and the cascade with the task", () => {
  const db = new Database(":memory:");
  migrate(db, migrations);
  db.exec(`PRAGMA foreign_keys = ON`);
  db.exec(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 't', 'p', 'ready', 'claude-code', '/w', 1, 1)`);
  const ins = (id: string, state: string, source: string, taskId = "t1") =>
    db.run(
      `INSERT INTO queued_inputs (id, task_id, pos, state, source, raw, expanded, created_at) VALUES (?, ?, 0, ?, ?, 'r', 'e', 1)`,
      [id, taskId, state, source],
    );
  for (const state of ["queued", "sending", "delivered", "uncertain"]) ins(`s-${state}`, state, "turn");
  for (const source of ["launch", "turn", "swap-hold", "behind-queue", "steer"]) ins(`o-${source}`, "queued", source);
  expect(() => ins("bad-state", "done", "turn")).toThrow();
  expect(() => ins("bad-source", "queued", "api")).toThrow();
  expect(() => ins("orphan", "queued", "turn", "no-such-task")).toThrow();
  const defaults = db.query<{ hidden: number; attempts: number; echoed_run_id: string | null; delivered_run_id: string | null }, []>(
    `SELECT hidden, attempts, echoed_run_id, delivered_run_id FROM queued_inputs WHERE id = 's-queued'`,
  ).get()!;
  expect(defaults).toEqual({ hidden: 0, attempts: 0, echoed_run_id: null, delivered_run_id: null });
  const indexes = db.query<{ name: string }, []>(`SELECT name FROM pragma_index_list('queued_inputs')`).all().map((r) => r.name);
  expect(indexes).toContain("idx_queued_inputs_task_pos");
  expect(indexes).toContain("idx_queued_inputs_state");
  // A task-scoped, position-ordered read is served by the (task_id, pos) index.
  const plan = db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN SELECT * FROM queued_inputs WHERE task_id = 't1' ORDER BY pos`).all().map((r) => r.detail).join(" | ");
  expect(plan).toContain("idx_queued_inputs_task_pos");
  db.run(`DELETE FROM tasks WHERE id = 't1'`);
  expect(db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM queued_inputs`).get()!.n).toBe(0);
  db.close();
});

test("104: every message and prompt already stored counts as not typed by the person", () => {
  const db = new Database(":memory:");
  const before = migrations.filter((m) => m.id < "104");
  migrate(db, before);
  db.run(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 'T', 'P', 'backlog', 'claude-code', '/w', 1, 1)`);
  db.run(`INSERT INTO queued_inputs (id, task_id, harness_id, pos, state, source, raw, expanded, hidden, attempts, created_at) VALUES ('q1', 't1', 'claude-code', 1, 'queued', 'turn', 'hi', 'hi', 0, 0, 1)`);
  expect(migrate(db, migrations.filter((m) => m.id <= "104_message_authorship"))).toEqual(["104_message_authorship"]);
  expect(db.query(`SELECT prompt_typed FROM tasks WHERE id = 't1'`).get()).toEqual({ prompt_typed: 0 });
  expect(db.query(`SELECT typed FROM queued_inputs WHERE id = 'q1'`).get()).toEqual({ typed: 0 });
  db.close();
});

test("104 marks every draft with text or references saved before the inserted flag as inserted, and keeps them", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "103_trusted_repositories_not_imported");
  const insert = db.prepare(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, draft, created_at, updated_at) VALUES (?, 't', 'p', 'ready', 'claude-code', '/w', ?, 1, 1)`);
  const refs = [{ path: "/w/a.ts", kind: "file" }];
  insert.run("legacy", JSON.stringify({ text: "from a script", references: refs }));
  insert.run("refs-only", JSON.stringify({ text: "", references: refs }));
  insert.run("empty", JSON.stringify({ text: "", references: [] }));
  insert.run("none", null);
  insert.run("broken", "not json");
  migrate(db, migrations);
  const draft = (id: string) => db.query<{ d: string | null }, [string]>(`SELECT draft AS d FROM tasks WHERE id = ?`).get(id)?.d ?? null;
  expect(JSON.parse(draft("legacy") ?? "null")).toEqual({ text: "from a script", references: refs, inserted: true });
  expect(JSON.parse(draft("refs-only") ?? "null")).toEqual({ text: "", references: refs, inserted: true });
  expect(JSON.parse(draft("empty") ?? "null")).toEqual({ text: "", references: [] });
  expect(draft("none")).toBeNull();
  expect(draft("broken")).toBe("not json");
  db.close();
});

test("105 adds Rovo CLI without altering existing harness settings or losing prior sessions", () => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateThrough(db, "104_message_authorship");
  db.exec(`
    INSERT INTO harnesses (id, kind, label, home, bin, env_json, created_at, updated_at, enabled, profile_mcp_servers)
    VALUES ('alias', 'fx', 'Custom', '/home/a', '/opt/fx', '{"OTHER":"kept"}', 11, 22, 0, 0);
    INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at)
    VALUES ('task', 'Existing', 'original', 'review', 'alias', '/work', 12, 23);
    INSERT INTO runs (id, task_id, agent, status, started_at, fx_session_id)
    VALUES ('run', 'task', 'alias', 'succeeded', 13, 'original-session');
    UPDATE harnesses SET enabled = 1 WHERE id = 'codex';
    DELETE FROM harnesses WHERE id = 'cursor';
  `);
  const previous = () => db.query("SELECT * FROM harnesses WHERE id NOT IN ('rovo','cursor') ORDER BY id").all();
  const saved = previous();
  expect(migrate(db, migrations)).toEqual(["105_rovo_harness", "106_claude_ext", "107_claude_mcp_approvals_by_definition", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(previous()).toEqual(saved);
  expect(db.query("SELECT kind, label, enabled, is_builtin FROM harnesses WHERE id = 'rovo'").get())
    .toEqual({ kind: "rovo", label: "Rovo CLI", enabled: 0, is_builtin: 1 });
  expect(db.query("SELECT enabled FROM harnesses WHERE id = 'cursor'").get()).toEqual({ enabled: 0 });
  expect(columnNames(db, "runs")).toContain("rovo_session_id");
  expect(db.query("SELECT fx_session_id, rovo_session_id FROM runs WHERE id = 'run'").get())
    .toEqual({ fx_session_id: "original-session", rovo_session_id: null });
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  db.close();
});

test("106 on a populated 105 database adds two empty tables, changes nothing that was there, and a second run is a no-op", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "105_rovo_harness");
  db.run(`INSERT INTO tasks (id, title, prompt, "column", agent, workdir, created_at, updated_at) VALUES ('t1', 'T', 'P', 'ready', 'claude-code', '/repos/a', 1, 1)`);
  db.run(`INSERT INTO trusted_repositories (path, source, created_at) VALUES ('/repos/a', 'card', 1)`);
  db.run(`INSERT INTO preferences (key, value, updated_at) VALUES ('theme', 'dark', 1)`);
  // The upgrade runs on a copy of the file, as a user's database would be opened by the new build.
  const copy = Database.deserialize(db.serialize());
  db.close();
  const schema = () => copy.query<{ name: string; sql: string | null }, []>(`SELECT name, sql FROM sqlite_master ORDER BY name`).all();
  const rows = () => ["tasks", "trusted_repositories", "preferences", "harnesses"].map((t) => copy.query(`SELECT * FROM ${t} ORDER BY 1`).all());
  const [schemaBefore, rowsBefore] = [schema(), rows()];

  expect(migrate(copy, migrations.filter((m) => m.id <= "106_claude_ext"))).toEqual(["106_claude_ext"]);
  const added = new Set(["claude_mcp_approvals", "claude_ext_seen_servers"]);
  const isNew = (name: string) => added.has(name) || [...added].some((t) => name.startsWith(`sqlite_autoindex_${t}_`));
  expect(schema().filter((s) => !isNew(s.name))).toEqual(schemaBefore);
  expect(schema().filter((s) => added.has(s.name))).toHaveLength(2);
  expect(rows()).toEqual(rowsBefore);
  for (const t of added) expect(copy.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${t}`).get()!.n).toBe(0);

  expect(migrate(copy, migrations.filter((m) => m.id <= "106_claude_ext"))).toEqual([]);
  copy.close();
});

test("106: one answer per file and name, one seen row per account, scope and name, and only known decisions and sources", () => {
  const db = new Database(":memory:");
  // 106's own shape; 107 widens the answer's key to the definition, tested below.
  migrateThrough(db, "106_claude_ext");
  const answer = (file: string, name: string, decision = "approved", source = "agetor") =>
    db.run(`INSERT INTO claude_mcp_approvals (file_key, server_name, fingerprint, decision, source, decided_at) VALUES (?, ?, 'fp', ?, ?, 1)`, [file, name, decision, source]);
  answer("/repos/a", "docs");
  answer("/repos/a", "db", "rejected", "terminal");
  answer("/repos/b", "docs");
  expect(() => answer("/repos/a", "docs", "rejected")).toThrow(/UNIQUE/);
  expect(() => answer("/repos/c", "docs", "pending")).toThrow(/CHECK/);
  expect(() => answer("/repos/c", "docs", "approved", "api")).toThrow(/CHECK/);
  const seen = (harness: string, scope: string) =>
    db.run(`INSERT INTO claude_ext_seen_servers (harness_id, scope_key, server_name, last_connected_at) VALUES (?, ?, 'docs', 1)`, [harness, scope]);
  seen("claude-code", "");
  seen("claude-code", "/repos/a");
  seen("claude-2", "");
  expect(() => seen("claude-code", "")).toThrow(/UNIQUE/);
  db.close();
});

test("107 on a populated 106 database copies every answer as it was, and a second run is a no-op", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "106_claude_ext");
  const insert = db.prepare(`INSERT INTO claude_mcp_approvals (file_key, server_name, fingerprint, decision, source, decided_at) VALUES (?, ?, ?, ?, ?, ?)`);
  insert.run("/repos/a", "docs", "fp1", "approved", "agetor", 10);
  insert.run("/repos/a", "db", "fp2", "rejected", "terminal", 20);
  insert.run("/repos/b", "docs", "fp3", "approved", "terminal", 30);
  db.run(`INSERT INTO claude_ext_seen_servers (harness_id, scope_key, server_name, last_connected_at) VALUES ('claude-code', '', 'docs', 5)`);
  const all = (t: string) => db.query(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).all();
  const [answers, seen] = [all("claude_mcp_approvals"), all("claude_ext_seen_servers")];

  expect(migrate(db, migrations.filter((m) => m.id <= "107_claude_mcp_approvals_by_definition"))).toEqual(["107_claude_mcp_approvals_by_definition"]);
  expect(all("claude_mcp_approvals")).toEqual(answers);
  expect(all("claude_ext_seen_servers")).toEqual(seen);
  expect(db.query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE name LIKE 'claude_mcp_approvals%' ORDER BY name`).all().map((r) => r.name))
    .toEqual(["claude_mcp_approvals"]);
  expect(migrate(db, migrations.filter((m) => m.id <= "107_claude_mcp_approvals_by_definition"))).toEqual([]);
  db.close();
});

test("107: one answer per file, name and definition, so answers about two definitions of one server stand side by side", () => {
  const db = new Database(":memory:");
  migrate(db, migrations);
  const answer = (name: string, fingerprint: string, decision = "approved") =>
    db.run(`INSERT INTO claude_mcp_approvals (file_key, server_name, fingerprint, decision, source, decided_at) VALUES ('/repos/a', ?, ?, ?, 'agetor', 1)`, [name, fingerprint, decision]);
  answer("docs", "v1");
  answer("docs", "v2", "rejected");
  expect(() => answer("docs", "v1", "rejected")).toThrow(/UNIQUE/);
  expect(() => answer("docs", "v3", "pending")).toThrow(/CHECK/);
  expect(db.query(`SELECT fingerprint, decision FROM claude_mcp_approvals ORDER BY fingerprint`).all())
    .toEqual([{ fingerprint: "v1", decision: "approved" }, { fingerprint: "v2", decision: "rejected" }]);
  db.close();
});

test("a DB that ran 106 and 107 under their branch ids 105 and 106 only gets Rovo's 105, and keeps its answers", () => {
  const db = new Database(":memory:");
  migrateThrough(db, "104_message_authorship");
  const own = migrations.filter((m) => m.id === "106_claude_ext" || m.id === "107_claude_mcp_approvals_by_definition");
  expect(own.map((m) => m.aliases)).toEqual([["105_claude_ext"], ["106_claude_mcp_approvals_by_definition"]]);
  expect(migrate(db, own.map((m) => ({ id: m.aliases![0]!, sql: m.sql })))).toEqual(["105_claude_ext", "106_claude_mcp_approvals_by_definition"]);
  db.run(`INSERT INTO claude_mcp_approvals (file_key, server_name, fingerprint, decision, source, decided_at) VALUES ('/repos/a', 'alpha', 'f1', 'approved', 'agetor', 1)`);
  expect(migrate(db, migrations)).toEqual(["105_rovo_harness", "108_crews", "109_purpose", "110_crew_tasks", "111_crew_lead", "112_crew_work", "113_crew_notes", "114_crew_lead_next", "115_crew_lead_off", "116_crew_run", "117_crew_actions", "118_crew_custom_pipelines", "119_crew_git", "120_crew_follow", "121_browser", "122_browser_profiles", "123_browser_agents", "124_agent_browser_off", "125_page_comments", "126_devices", "127_connections"]);
  expect(db.query(`SELECT server_name, decision FROM claude_mcp_approvals`).all()).toEqual([{ server_name: "alpha", decision: "approved" }]);
  expect(migrate(db, migrations)).toEqual([]);
  db.close();
});
