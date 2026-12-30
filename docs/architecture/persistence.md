# Persistence: SQLite, server-managed columns, retention, migrations

> Moved from `CLAUDE.md`, where this was “Persistence”. Index of all subsystem docs: the [Topic map in CLAUDE.md](../../CLAUDE.md#topic-map).

`bun:sqlite` at `$AGETOR_DATA_DIR/agetor.sqlite`.
The packaged .app defaults to `~/.agetor/`; the dev scripts (`bun run dev` / `bun run dev:hmr`) set `AGETOR_DATA_DIR=$HOME/.agetor-dev` in `package.json` so an in-progress migration, a fixture, or a corrupt seed can't poison the release build's state.
Wipe the dev dir with `bun run wipe:dev` (only ever touches `~/.agetor-dev`).
WAL with `synchronous = NORMAL` (crash-consistent, but no fsync per commit — every streamed `run_events` row used to pay one) + foreign keys on.

**The database worker owns the only production connection** (`docs/plans/non-blocking-core.md`, [core-responsiveness.md](core-responsiveness.md)). The `db` role of `src/bun/core-worker.ts` opens `agetor.sqlite`, runs the migrations and serves every query; the main thread opens none. Production code imports `src/bun/db-async.ts` (same module names as `db.ts`, every method a Promise), never `db.ts` (`src/bun/db-import-guard.test.ts`). The SQL lives in `src/bun/db-core/*.ts` as factories over a connection (`makeTasks(conn)`, …), which both the worker and `db.ts` instantiate.

**Pragmas** (`applyConnectionPragmas`, `src/bun/db-core/connection.ts`, one definition, no per-role split; `SQLITE_CACHE_KIB` and `DB_MMAP_SIZE_BYTES` there, pinned by `src/bun/db-pragmas.test.ts` and `db-rpc-worker.test.ts`). On a 4.6 GB DB the 3,363-row task list went from ~1 s at SQLite's defaults to ~0.22 s with the cache and map:

| Pragma | Value | Why |
|---|---|---|
| `journal_mode` | `WAL` | readers do not block the writer |
| `synchronous` | `NORMAL` | no fsync per commit (above) |
| `foreign_keys` | `ON` | before `migrate()` runs |
| `cache_size` | `-65536` (64 MB) | the board's projection and run-events reads stay in memory |
| `mmap_size` | `268435456` (256 MB) | the same, for a multi-GB file: reads come from the OS file cache without a copy (a disk read error surfaces as SIGBUS instead of `SQLITE_IOERR`) |
| `temp_store` | `MEMORY` | GROUP BY / ORDER BY scratch b-trees stay off disk; set before anything else on the connection, because changing it drops every TEMP object |
| `busy_timeout` | `5000` ms, every connection | one production connection exists (the worker's), so this only covers the rare external one: the `sqlite3` CLI, a backup, or Compact's `wal_checkpoint(TRUNCATE)` waiting on a reader. It runs on the worker thread, so waiting never blocks the event loop. The `db.ts` singleton (tests, in-process mode) uses the same value |

Write transactions are `BEGIN IMMEDIATE` (`.immediate()` on the transaction, and `tx: true` for a named op), so a writer takes the lock up front instead of failing on a later upgrade. The migration runner checks `_migrations` again inside its own `BEGIN IMMEDIATE`, so two cores starting at once apply each migration once.

**Named ops.** A multi-statement write that must be atomic is a named op in `src/bun/db-core/ops/` and runs whole inside the worker; no transaction is held across a thread hop. The ops and the three read-modify-write patterns are in [core-responsiveness.md](core-responsiveness.md#named-ops).

**Test mode.** Under `bun test` the database client runs in-process (`AGETOR_DB_MODE` defaults to `inprocess` when `NODE_ENV=test`): `db-async.ts` calls the same db-core code on the `db.ts` singleton, on the calling thread. Tests keep the synchronous `db.ts` singleton, so the fixture calls in the ~200 test files are unchanged. A test that calls a production helper that became async `await`s it. `src/bun/db-rpc-worker.test.ts` and the other `*-worker.test.ts` files run the real Worker thread.
Tests set `AGETOR_DATA_DIR` to a `mkdtemp` directory at the top level of the file, never in `beforeAll` — keep doing that for any new test that imports `./db.ts` or `./orchestrator.ts`, since the db opens (and migrates) on module load and `bun test` runs every file in one process, where the first import of `db.ts` wins (the `NODE_ENV=test` guard comment in `db.ts` has the history).
Never `rmSync` a test data dir in `afterAll` — if it's still the process-wide `db.ts` singleton's open directory (or just happens to hold a live `agetor.sqlite`), that yanks the file out from under it; use `rmTestDataDir` (`src/bun/test-data-dir.ts`) instead, which refuses (returns `false`) whenever `agetor.sqlite` exists in the target dir and only `rmSync`s otherwise.
**Discovered model catalogs** (no migration, dynamic-model-catalog #16) live in the generic `preferences` table: `modelCatalog:kind:<kind>` for kinds that share one list and `modelCatalog:harness:<harnessId>` for fx, codex and opencode (the per-harness catalogs; the built-in harness's row also seeds its kind-level slot), each `{"v":1,"cliVersion":string|null,"savedAt":number,"models":DiscoveredModel[]}` holding only the whitelisted model fields — never a raw CLI response (the claude `initialize` answer carries the account email and organization). `model-discovery.ts` writes a row when a probe finds models and the snapshot or CLI version changed (an identical sweep writes nothing), hydrates the in-memory caches from them synchronously before the first sweep's first probe (so a restart or an offline start still has rows), keeps the previous catalog across a transient empty probe, and drops it when the harness is known unavailable or its CLI version differs from the stored one. The rows are **server-managed**: `GET /preferences` omits every `modelCatalog:*` key and `PUT /preferences/modelCatalog:*` answers `403 {code: "server-managed"}` for both tokens (the CLI token is readable by agents). They are inert for an older build (opaque keys nothing reads), so rolling back needs no cleanup.

`tasks.sent_files` (migration 050) joins `last_assistant_event_id`/`last_seen_event_id` as a third column the generic `tasks.update` SET clause deliberately skips — it's written only by `tasks.mergeSentFiles`'s own targeted UPDATE, and like the watermarks that write never bumps `updated_at`.
`tasks.fx_recovery` (migration 051) joins the same skipped-columns list, written only by `tasks.setFxRecovery`'s own targeted UPDATE and likewise never bumping `updated_at`.
`tasks.agent_profile_id`/`tasks.agent_profile` (migration 053) join the same skipped-columns list too, written only by `tasks.setAgentProfile`'s own targeted UPDATE (and by `tasks.insert`) and likewise never bumping `updated_at` — see [agent-profiles.md](agent-profiles.md) and `docs/plans/agent-profiles.md`.
`tasks.pipeline_id`/`tasks.pipeline_run`/`tasks.pipeline_parent_id`/`tasks.pipeline_step_id` (migration 058) join the same skipped-columns list too — the first pair written by `tasks.insert` (create time) and `tasks.setPipelineRun`'s own targeted UPDATE (never bumping `updated_at`), the second pair written only once, by `tasks.insert`, at a step row's creation — see [pipelines.md](pipelines.md) and `docs/plans/pipelines.md`.
`tasks.checkout_branch` (migration 063) joins the same skipped-columns list too — the last-seen worktree checkout, written only by `tasks.insert` and `tasks.setCheckoutBranch`'s own targeted, compare-then-write UPDATE (never bumping `updated_at`; a step row's write also updates its pipeline parent) — see `startTask`'s pre-flight 2 in [task-lifecycle.md](task-lifecycle.md) and `docs/plans/codex-terminal-worktree-error.md`.
`tasks.repositories`/`tasks.issue_repo_path` (migration 091) join the same skipped-columns list too — see [Multiple repositories in one task](#multiple-repositories-in-one-task-migration-091) below.
`tasks.base_branch`/`tasks.prs` (migration 092) join it as well — see [Pull requests and the base branch](#pull-requests-and-the-base-branch-migration-092) below.
`tasks.prompt_typed` (migration 104) is the one column the generic `tasks.update` does touch without being asked: it clears it when the same UPDATE changes the prompt or its references. Only `tasks.insert` (`typedPrompt`), `tasks.update` (`keepPromptTyped`, which keeps the flag the row holds and never sets one it lacks) and `tasks.markPromptTyped` set it, it is never on the `Task` object, and `queued_inputs.typed` is its per-message twin. The column holds a mark of the prompt and its stored references (`promptTypedMark` in `db-core/tasks.ts`, a 48-bit hash, 0 for not typed), not a bare flag, and `tasks.promptTyped` compares it with the row: an older build run on the same database after migration 104 does not know the column and can change a prompt or its references without clearing it, and that change voids the mark instead of passing for the person's. A row marked with a bare `1` reads as not typed. Migration 104 also marks every composer draft saved before it that holds text or references (`tasks.draft` with no `inserted` key) as `inserted`, keeping its text and references; the flag covers a draft of references alone too, since such a draft is sendable. `tasks.created_by_cli` (same migration) is written only by `tasks.insert` and read only by `tasks.attended` — see [Who typed a message](agent-host.md#who-typed-a-message).

**Migration 072 (`072_task_speed.sql`) is the repo's first `DROP COLUMN`**: it adds `tasks.speed`/`agent_profiles.speed` (`TEXT NOT NULL DEFAULT 'off' CHECK (speed IN ('off','fast','ultrafast'))`), backfills them from the boolean `fast`, drops `fast` from both tables (safe: no index, trigger or view names it, bun's SQLite is 3.51.0, and the older migrations that write `fast` run before 072 on a fresh DB), and rewrites every `lastFast:<kind>` preference to `lastSpeed:<kind>` (`true` → `fast`, else `off`).
It is one-way: an older agetor build can't write tasks or agent profiles against a migrated database (its `INSERT`/`UPDATE` statements still name `fast` and fail), so a rollback is a new migration re-adding `fast` from `speed`, never an edit to 072.
Stored JSON that still carries `fast` — a task's frozen `agent_profile` snapshot, a pipeline run's `snapshot.profiles`, a bundle file — reads leniently: `speed`, else `fast` via `speedFromFast`, else `off`.
`harnesses.profile_mcp_servers` (migration 073, `INTEGER NOT NULL DEFAULT 1`, exposed as `Harness.profileMcpServers`, absent ⇒ on) is the fx-only profile-MCP toggle described in [harness-fx.md](harness-fx.md); migration 074 retires three fx model ids ([harness-fx.md](harness-fx.md)); migration 077 widens the `harnesses.kind` CHECK for `copilot`, seeds it enabled and adds `runs.copilot_session_id` ([harness-copilot.md](harness-copilot.md)).

**Migrations 078–080 (the OpenCode harness; authored as 077–079 while the Copilot branch was still planning 075/076, then renumbered when Copilot merged first as 077 — the old ids stay as `aliases` in `index.ts` so a dev DB that already applied them is not re-migrated):** 078 (`078_opencode_harness.sql`) is a `harnesses` table rebuild (the 061 recipe: create `harnesses_new`, **copy all 11 columns explicitly**
— `profile_mcp_servers` (073) included, which 061's copy predates —, drop, rename) whose `kind` CHECK admits `opencode` **and `copilot`** so it and the Copilot migration's rebuild (077) copy cleanly in either order (neither adds a `harnesses` column, because the other's explicit-column copy would silently drop it), seeds the built-in `opencode` row **disabled**, re-seeds the built-ins' `enabled` defaults (claude-code 1, antigravity 1, copilot 1, the rest 0), and adds `runs.opencode_session_id`; 079 adds `tasks.opencode_server` and `agent_profiles.opencode_server` (`TEXT NOT NULL DEFAULT 'shared' CHECK (… IN ('shared','standalone'))`, in the generic `tasks.update` SET clause), `tasks.imported_opencode`/`imported_opencode_session_id` with the unique partial index `tasks_imported_opencode_session_uidx` (the ownership claim;
**both columns are skipped by the generic SET clause**, written only by `tasks.setImportedOpencode`'s targeted UPDATE, never bumping `updated_at`) and the partial index `runs_opencode_session_id_idx` for the scanner's ownership filter; 080 adds `harness_auto_enabled(harness_id PRIMARY KEY, enabled_at, notified)`
— **deliberately no foreign key to `harnesses` and no column on `harnesses`**: any FK would make the next harnesses rebuild (create/drop/rename) cascade-delete the rows that make a manual Off stick, and a `harnesses` column would be dropped by a parallel branch's explicit-column rebuild.
**Migrations 082 and 083 are the OpenCode server driver's only migrations** ([harness-opencode.md](harness-opencode.md)); 082 is `082_opencode_child_bookkeeping.sql`.
It adds `opencode_stopped_children(child_session_id PRIMARY KEY, task_id, stopped_at)` with an index on `stopped_at`: the child sessions agetor itself interrupted, so the parent's “subagent cancelled” wake that follows reads as the tail of agetor's Stop (decision R4) also after a core restart.
Only `opencode-subagents.ts` touches it, through `opencodeStoppedChildren` in `db.ts` (`noteOpencodeChildStoppedByAgetor` writes, `wasOpencodeChildStoppedByAgetor` reads by primary key); a note counts for 24 h (`OPENCODE_STOPPED_CHILD_TTL_MS`), and older rows are deleted in the same transaction as each write.
It is a table of its own, not a `subagents` column, because the note can come before the child's subagent row exists and a placeholder row would show up as a tab, and it has **no foreign key to `tasks`**: the note must never fail, and a deleted task's rows age out like any other.
082 also adds the partial index `idx_subagents_opencode_status ON subagents(status, task_id) WHERE parent_kind = 'opencode_subagent'`, which the boot linger's `subagents.opencodeOrphanedTaskIdsSince` and the driver's relist (`subagents.settledOpencodeChildSessionIds`) use (both pin it with `INDEXED BY`) instead of scanning `subagents` or loading every row of the task.
083 (`083_opencode_watch_tombstones.sql`, no alias) adds `opencode_watch_tombstones(session_id PRIMARY KEY, harness_id, task_id, expires_at)` with the index `opencode_watch_tombstones_expires_idx` on `expires_at`: the OpenCode sessions a task let go of (delete, archive, harness switch), still watched for 24 h so an execution the server starts on one is interrupted, also after a core restart and after a deleted task's runs are gone.
Only `orchestrator-opencode-server.ts` touches it, through `opencodeWatchTombstones` in `db.ts`: `put` (from `tombstoneOpencodeSessionsOfTask`) upserts one row per session, keeping the later expiry, and in the same transaction deletes expired rows and caps the table at 500 rows (the ones expiring last stay); `live` is read by every watch refresh.
Like 082's table it has **no foreign key to `tasks`**: a deleted task's sessions are the point, and a row ages out like any other.
`tasks.opencode_server` and `agent_profiles.opencode_server` (079) are **retired but kept**: dropping them would need a one-way migration for no user gain, bundles still export and import the field, and routes still accept it, but no UI or CLI surface sets it any more: task create and PATCH, agent-profile routes and bundle import still write the value they are given (validated, stored), and the server driver ignores it (only the `run` driver on v2 reads it through `effectiveOpencodeServer`).
`runs.origin` gains the value `"agent"`: a run the orchestrator minted because OpenCode started an execution on the task's session by itself (a server wake); it is the same text column, so nothing is migrated, and rows before the change read back as before.
The server state is not in SQLite: each harness's URL, password and launch fingerprint are in `dataDir/opencode-servers/<harnessId>.json` (0600), because the server and its state must survive a core and the DB is owned by the core.
Open permission and question cards are not persisted either; the OpenCode server is their source of truth and the driver re-registers them after a restart.
The turn's `server=agetor` breadcrumb is an ordinary status event, not a column.

`harnessAutoEnabled` (`db.ts`: `has`/`record` — INSERT OR IGNORE, keeps the first `enabled_at` —/`pending`/`markNotified`/`all`) is its only accessor.

**Test hygiene for harness rows:** `bun test` runs every file in one process and `db.ts` is a process-wide singleton, so a test that inserts or disables a harness (or records an auto-enable) leaves it for every file that runs after it.
Such a test must `const restoreHarnesses = snapshotHarnessState()` (`src/bun/test-harness-state.ts`, imported after `db.ts`) and call it in `afterAll` — built-ins get their previous `enabled` back, test-only rows and new `harness_auto_enabled` records are removed. `snapshotTestTasks(db)` (`src/bun/test-data-dir.ts`) does the same for tasks, their runs and their queued messages, which a later file's `reconcileOrphans` would otherwise act on.

**Archived-history retention** (`src/bun/retention.ts`, `docs/plans/non-blocking-session-restore.md` decisions F–H): `tool_result` payloads over `RETENTION_TRIM_BYTES` (4 KB) on tasks archived at least `archivedHistoryRetentionDays` days (preference, default 30 only when unset or blank, `"off"` disables;
Settings → General → "Archived task history" or `agetor config archivedHistoryRetentionDays <off|1-3650>`; the preference fails closed because the trim is one-way — `PUT /preferences/archivedHistoryRetentionDays` stores an off-word (`off`/`0`/`false`/`no`/`none`/`disabled`, any case) as `"off"` and a day count as its plain integer string (`normalizeArchivedHistoryRetentionValue`), refuses anything else with a 400 naming the accepted values (nothing stored, no pass scheduled), and `parseArchivedHistoryRetentionDays` reads any stored value that is neither as off, never as the default;
`AGETOR_ARCHIVED_HISTORY_RETENTION=0` disables the scheduler outright) are trimmed in place — the **only** in-place rewrite of event history in the codebase, one-way.
A trimmed row stays valid JSON with the marker FIRST — `{"retention":{"trimmed":true,"originalBytes":N,"trimmedAt":ms},"toolUseId":…,"content":<trimmed>,"isError":…,"attachments":…}` (`trimToolResultData` in `src/shared/tool-result-trim.ts`: a string is cut on a code-point boundary + `…`; a block array keeps text blocks in order until the 4 KB budget and replaces image/document/unknown blocks with a `[<type> block removed by retention]` text block;
a plain object is stringified and cut) — so the SQL prefilter `substr(data,1,13) != '{"retention":'` (`TOOL_RESULT_TRIM_SQL`, walking `idx_run_events_run`) skips trimmed rows without parsing (idempotent, crash-resumable); a task whose sweep completed is recorded in the `retention_swept_tasks` table (migration 067, `retentionSweeps` in `db.ts`: `task_id → "<archived_at>:<maxBytes>:<max event id>"`, written per task as its sweep completes
— never after an abort or unarchive — rows for non-candidates pruned each pass, a deleted task's row cascading; its own table rather than a `preferences` blob so it never rides `GET /preferences` / `agetor config ls`) and skipped while that key matches — and the skip path still yields at the top of every task iteration, since a steady-state daily pass skips almost every task (a skip loop with no yield ran ~600 ms cold over 1.2k archived tasks), so untrimmable big rows (non-JSON, envelope-only) aren't re-read daily forever
— a JSONL rebuild (new events) or a re-archive re-sweeps it; the lookup is `runs.maxEventIdForRun` (`INDEXED BY idx_run_events_run`).
`id`, `run_id`, `stream`, `ts`, `subagent_id`, `line_uuid`, `toolUseId`, `isError` and `attachments` are never touched, so unarchive + resume never re-imports a row and the sent-files / TODO parsers keep working.
The pass runs per run in keyset pages sized from the previous page's average row to ~2 MB of data (≤ 200 rows; the first fetch is 8 rows — a fixed 200-row page held the thread for 130 ms on the owner's 4.5 GB DB, the sized pages peak at ~39 ms), one transaction per ~2 MB chunk (which re-checks inside the transaction that the task is still archived past the cutoff — an unarchived task is never trimmed after the fact), yielding every 20 ms;
the paging and trimming run on the main thread through the async API, and everything that touches the connection beyond one db-core method is a named op on the database worker (`db-core/ops/retention-ops.ts`: `retention.writeChunk` is the chunk's check-and-write transaction, `retention.taskSweepInputs` a candidate's run ids and newest event id in one hop, `retention.stillEligible`, `retention.fileStats`); scheduled 90 s after the API is up and then daily (`.unref()`'d, single-flight, `AGETOR_RETENTION_BOOT_DELAY_MS` / `AGETOR_RETENTION_INTERVAL_MS` seams), re-requested 5 s after the preference changes (`requestRetentionPass`, `AGETOR_RETENTION_DEBOUNCE_MS` seam), stopped on shutdown; bookkeeping rides the generic `preferences` store as `retention:lastRunAt` / `retention:lastFreedBytes` / `retention:lastTrimmedRows`.
RunPanel shows a muted `trimmed by retention (original 1.2 MB)` line (`tool-result-trimmed`), as do `agetor logs` and the TUI.

**Compact** (`compactDatabase`: `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)`) is manual only — Settings' "Compact database" (confirm with the `(page_count − freelist_count) × page_size × DB_COMPACT_SEC_PER_GB` estimate, then a blocking modal) or `agetor compact [--yes] [--json]` — and is refused (409) while `activeRunCount()` (`active` + `startingTaskIds`) is non-zero or a retention pass runs, because a VACUUM holds the one database connection for its whole duration (≈ 7 s/GB).
It is one op, `retention.compact`, on the database worker: the main thread keeps serving, but every database call (so nearly every request) waits behind it; the file sizes it reports are read from the worker connection's own file (`conn.filename`).
Routes: `GET /db/stats` (`DbStats`), `POST /db/compact`, `POST /db/retention/run` (400 when the preference is off, 409 while a pass runs).

**A byte length is `octet_length`, not a cast.** The history windows add up the byte length of each row's `data`. `LENGTH(CAST(data AS BLOB))` loads every value, overflow pages included, to count it; `octet_length(data)` (SQLite 3.43+) reads it from the record header. `sqlByteLength(conn, column)` (`db-core/connection.ts`) returns the `octet_length` expression when the connection has it, else the cast, and probes each connection once. Use it for a new byte-length sum. The retention trim (`TOOL_RESULT_TRIM_SQL`) still uses the cast: it reads `data` anyway.

**Every `run_events` query must SEARCH.** `src/bun/db-run-events-plans.test.ts` runs `EXPLAIN QUERY PLAN` over every `runs.*` / `tasks.*` method that mentions `run_events` (plus the retention SQL) and fails on a `SCAN run_events` or a run-scoped query planned onto `idx_run_events_user_history`; without `sqlite_stat1` SQLite picked that `(stream, id)` index for `lastToolUseData` and the claude API-error probe (`runs.hasPriorApiErrorStatus`) and walked the whole table, so both pin `INDEXED BY idx_run_events_run`.
A new `run_events` method that isn't exercised by that test fails it by name.
The `runs.*` / `tasks.*` methods now live in `src/bun/db-core/` and `db.ts` re-exports them, so the sweep still finds them through `db.ts`'s modules. The test does not discover a `run_events` statement inside a named op (`db-core/ops/orchestrator-ops.ts`, `retention-ops.ts`). Keep such SQL to the SEARCH shapes above and check its plan with `EXPLAIN QUERY PLAN` when you add one.

**Migration 093 (`093_task_revs.sql`) is the board's revision log** ([core-responsiveness.md](core-responsiveness.md#delta-and-push-the-boards-task-list)). It is additive: two tables, one index and seven triggers, no `ALTER` or `DROP`.

- `task_rev_meta(id = 1, epoch, rev)` is a single row. `epoch` is a random id of this database (a cursor minted against another or a wiped database carries another epoch and is answered with a full snapshot), and `rev` is the monotonic counter.
- `task_revs(task_id PRIMARY KEY, rev, deleted)` has one row per task, indexed on `rev` (`idx_task_revs_rev`). There is **no foreign key to `tasks`**, so the row survives the task's deletion as a tombstone (`deleted = 1`). Tombstones are never pruned: the rows are tiny, and pruning would need a "cursor too old" path.
- The triggers bump `rev` and upsert the affected task on: insert, update (any column, server-managed ones included) and delete of `tasks`; insert and `status` change of `runs`; insert and `status` change of `subagents`. A change to another column of a run (`ended_at` alone) does not bump. Because the log is kept by the database, no write path can forget it.
- The triggers write only `task_revs` and `task_rev_meta`, never `tasks`, so they cannot bump `updated_at` and cannot recurse.
- **Rebuilding `tasks`, `runs` or `subagents` drops these triggers.** SQLite removes a table's triggers with the table, so a later migration that rebuilds one of the three (create a copy, copy the rows, `DROP TABLE`, rename) silently stops the revision log: the board would never see a change to that table again. Such a migration must `CREATE TRIGGER` all of that table's 093 triggers again in the same migration (copy the statements from `093_task_revs.sql`). `task-revs-triggers.test.ts` ("all seven triggers survive the FULL migration list") fails when any of the seven is missing after the whole list has run.
- **Don't use bun's `.changes` as a row count on `tasks`, `runs` or `subagents`.** It also counts the rows the triggers write (updating one task row reports 3), so an `=== 1` check or a reported count is wrong. Count with `RETURNING` (as `subagents.settleRunningForRun` does) or test `> 0`.
- There is no backfill: no cursor means a snapshot, and `rev` 0 means nothing changed since the database was created. An older build ignores the tables; its writes still fire the triggers, which is harmless. Rollback is a revert.
- **The migration splitter is trigger-aware.** `splitSqlStatements` (`src/bun/migrate.ts`) used to split on every top-level `;`. A `CREATE TRIGGER` body holds `;`-terminated statements between `BEGIN` and `END`, so inside a trigger it tracks `BEGIN`/`CASE`/`END` depth and only a `;` at depth 0 ends the statement. A name such as `NEW.end` is not an `END`. `migrate.test.ts` runs the splitter over every existing migration, and `task-revs-triggers.test.ts` asserts all seven triggers.

**Adding a migration** (numbered `.sql` files, the `migrations/index.ts` entry, never editing an applied one, and why the SQL is inlined at bundle time) is described once, in [CLAUDE.md § Persistence, in brief](../../CLAUDE.md#persistence-in-brief).

## Harness stack tables (migrations 084, 085, 087, 088, 089, 090)

`harness_stacks`, `harness_stack_members`, `harness_limit_state` and
`harness_session_handoffs` are additive; `tasks.harness_state` is another
server-managed column (targeted UPDATE only, no `updated_at`, skipped by the
generic PATCH clause — same rule as `fx_recovery`). `UNIQUE(harness_stack_members.harness_id)`
is the "one stack per account" invariant and `UNIQUE(stack_id, position)` the
order. **No table references `harnesses` by FK**: 084 shipped
`harness_stack_members.harness_id REFERENCES harnesses(id) ON DELETE CASCADE`,
and because `db.ts` turns `foreign_keys` on before `migrate()` (it cannot be
turned off inside a migration's transaction), the documented `harnesses`
rebuild (`DROP TABLE harnesses` = an implicit `DELETE`) would have cascaded
every membership away. Migration 085 rebuilds `harness_stack_members` without
that FK (the cascade from `harness_stacks` stays), and `harnesses.delete`
removes the account's membership row explicitly and re-packs the ranks.
`harness_limit_state` has no FK on purpose: it is account-global and
survives a stack delete. `harness_session_handoffs` cascades with the task; its
`copied_paths_json` is the only allowlist cleanup may remove.

**Migration 087** (`087_harness_stacks_fix_round.sql`):

- **`harness_limit_state` is rebuilt** with a `model` column and the primary key
  `(harness_id, model)`; `model = ''` is the whole-account cooldown every earlier
  row was, so existing cooldowns keep their meaning (the rows are copied with
  `model = ''`; the `exhausted_until_ms` index is recreated). It is safe to
  rebuild because nothing references it by FK, and it still has none.
  `harnesses.delete` clears the account's rows explicitly. The rebuild is
  **one-way**, like 072: an agetor build from before 087 upserts with
  `ON CONFLICT(harness_id)`, which no longer matches a constraint, so its
  cooldown writes fail against a migrated database. A rollback is a new
  migration, never an edit to 087.
- **`harness_swap_events`** (the per-stack swap history). Its **only FK is
  `stack_id REFERENCES harness_stacks(id) ON DELETE CASCADE`**; task and account
  ids are plain columns and the labels and task title are denormalized, so a row
  outlives the task and the account. `trigger` has no `CHECK` (the set may grow
  without a table rebuild; the store validates on insert and drops unknown
  triggers on read), `continuation` is `CHECK`-ed to `transferred`/`restarted`
  or `NULL`. The page index is `(stack_id, at DESC, id DESC)`. There is no cap
  and no pruning.
- **`harness_mirror_provenance`**, primary key `(harness_id, path, key)`, **no
  FK** (the same 085 reasoning), `scope` `CHECK`-ed to `file`/`key`/`link`. A merged file the mirror created carries one extra `file` row keyed `(created by the mirror)` (no schema change).
  `harnesses.delete` removes the account's rows inline in its transaction (the
  store module imports `db.ts`, so it cannot be called from there).

**Migration 088** (`088_harness_orphaned_copies.sql`) adds
`harness_orphaned_copies`, primary key `(harness_id, column_name, path)`, with
the session each copied file belongs to. **No FK** on purpose: rows must
outlive the task whose handoff rows cascade away (`tasks.delete` adopts the
task's remaining handoff paths into it in the same transaction), and an FK to
`harnesses` would be wiped by a rebuild of that table; `harnesses.delete`
removes the account's rows explicitly. Rows written before 088 need no SQL
backfill: the boot sweep moves a re-keyed handoff row's old-session paths into
the new table ([harness-stacks.md](harness-stacks.md#leftover-handoff-copies)).

**Migration 089** (`089_harness_mirror_sources.sql`) adds
`harness_mirror_sources`, one row per backup account (primary key
`harness_id`): the primary id, its resolved folder(s) and a fingerprint of its
root settings from the last real mirror run. When the same primary with the
same settings resolves to another folder while the recorded one still exists,
the mirror skips that backup's **whole run** (nothing copied, merged or
removed), not only deletion propagation
([harness-stacks.md](harness-stacks.md#mirror-provenance-backups-preview-and-restore),
"The primary's and the backup's folders are pinned").
**No FK** (the 085 reasoning); `harnesses.delete` removes the row inline and
account cleanup removes it too. No backfill: the first run after upgrade
records it.

**Migration 090** (`090_harness_mirror_backup_folder.sql`) adds
`backup_root` and `backup_config` to `harness_mirror_sources` (`TEXT NOT NULL
DEFAULT ''`): the backup's own resolved folder(s) and settings fingerprint, so
the same skip rule pins a backup whose folder comes from the environment, and
Restore refuses the rows of a recorded folder the account no longer resolves
to while that folder exists (and drops them once it is gone). `''` means not recorded
yet: a row from before 090 counts as not recorded until the next real mirror
run fills it. It also adds the partial index `runs_codex_session_id_idx` on
`runs(codex_session_id) WHERE codex_session_id IS NOT NULL`, for the
leftover-copy sweep's live-session check (`runs.taskIdsWithSession`); the
`claude_session_id` column is already covered by 068's
`runs_claude_session_id_idx`. 089's statements are never changed: databases
already applied it (its header comment was corrected before it reached `main`;
`_migrations` tracks ids only, so a comment edit changes nothing applied).

`harness_orphaned_copies.created_at` is a monotonic stamp written by
`harnessOrphanedCopies.add` (never below the wall clock, always above every
earlier stamp and sweep mark, seeded on first use from the largest integer
`created_at`, clamped to a day past the wall clock, so a planted REAL, TEXT or
2^53-and-above value cannot freeze it); a sweep forgets only records stamped
at or before the mark it took before listing
([harness-stacks.md](harness-stacks.md#leftover-handoff-copies)). A
`column_name` other than `claude_session_id`/`codex_session_id` is never
returned by the store and is deleted by the next sweep
(`forgetForeignColumns`).

**A future `harness_stacks` rebuild must turn foreign keys off first.**
`harness_swap_events` cascades on `harness_stacks`, so the documented SQLite
rebuild (`DROP TABLE harness_stacks` is an implicit `DELETE` with foreign keys
on, and `db.ts` turns them on before `migrate()`) would delete every stack's
history, exactly as the 084 `harness_stack_members` FK would have deleted every
membership on a `harnesses` rebuild. `harness_stack_members` also cascades on
`harness_stacks`. Such a migration must run with foreign keys off, or copy the
dependent tables out and back around the rebuild: the runner applies each file
in one transaction, where `PRAGMA foreign_keys` is a no-op, so there is no hook
for that today.

`runs.mainUserRows(runId)` (`db.ts`) returns a run's main-stream `user` rows,
oldest first, each tagged `twin` when the row carries a `line_uuid` (the Claude
JSONL copy of a send). It is a `run_events` query (the old `mainUserTexts` is gone), pinned
`INDEXED BY idx_run_events_run` and listed in `db-run-events-plans.test.ts`.
Clean retries and the persisted `allExhausted.cleanRetryOf` chain read it.

Snapshot/restore for tests (`test-harness-state.ts`) covers stacks, members,
limit rows (with their `model`) and `harness_mirror_provenance`, and restores
`harness_orphaned_copies` and `harness_mirror_sources` whole-row (every column
SQLite reports, so a column a later migration adds round-trips too). It restores
stacks with an upsert, not `INSERT OR REPLACE`, because REPLACE deletes the row
first and would fire the `ON DELETE CASCADE` on `harness_swap_events` and the
members. It does not snapshot `harness_swap_events` itself (a test that writes
history should clean up after itself). Model:
[harness-stacks.md](harness-stacks.md).

## Pipeline helpers (migration 099)

`099_pipeline_helpers.sql` adds three `tasks` columns and the partial index `idx_tasks_helper_of`; the feature is [pipelines.md](pipelines.md#delegation).

- `helper_of_task_id` (the step task served), `helper_round` (the delegation round) and `helper_profile_id` (the snapshot profile it runs as). A helper also carries `pipeline_parent_id`, with `pipeline_step_id` NULL.
- All three are **server-managed**: written only by `tasks.insert`, skipped by the generic `tasks.update`, not in `ALLOWED_PATCH_FIELDS`, never bumping `updated_at`. Additive, no backfill, and no new revision trigger (093's `tasks` triggers fire on any column).
- The rounds themselves are not columns: they live in the parent's `pipeline_run` JSON, as `history[].delegations` (absent on an execution that never delegated). The parser (`db-core/task-parsers.ts`) drops a round without a `seq` or a `nonce` and reads an unknown helper status as `failed`, so one bad field never loses track of launched helpers. `responseKind` gains `delegate`.
- No schema change goes with Antigravity's subagent tabs: they are `subagents` rows with parent kind `antigravity_subagent`.

## Projects of v2 (migration 108)

`108_crews.sql` adds `crews` and its four lists, `crew_folders`, `crew_skills`, `crew_pipelines` and `crew_agents`; the feature is [crews.md](crews.md). The lists go with their crew, and with the pipeline or Agent they point at (`ON DELETE CASCADE`). `crew_folders.path` has no foreign key to `projects`, so taking a folder off the saved list changes no project. Additive, with no change to `tasks` and no revision trigger.

`109_purpose.sql` adds `purpose TEXT NOT NULL DEFAULT ''` to `pipelines` and `agent_profiles`: "What it's for" ([crews.md](crews.md)). Additive. An older Agetor ignores the column and keeps its text, because its statements name their columns.

`110_crew_tasks.sql` adds `max_parallel` to `crews`, and `crew_id`, `crew_queued_at` and `crew_start_error` to `tasks`: a task's project and its place in the project's line ([crews.md](crews.md#the-queue)). All three are server-managed: `crew_id` is written at insert, by `crew.delete`, by [`crew.moveTask`](crews.md#moving-a-task) and by the [move at the upgrade](crews.md#earlier-tasks), the other two only by the `crew.*` ops. `crew_id` has no foreign key. The revision triggers cover them like any task column. Additive. An older Agetor ignores them, and starts a waiting task only when it is asked to.

`111_crew_lead.sql` adds `crew_lead_of` to `tasks`, the project this task is the orchestrator of ([crew-lead.md](crew-lead.md)), with a unique index over the rows that have one. Server-managed, written only at insert. Additive. An older Agetor ignores it and shows the orchestrator as an ordinary task.

`112_crew_work.sql` adds what an orchestrator does with tasks ([crew-lead.md](crew-lead.md#starting-tasks)): `crew_reason` and `crew_start_key` on `tasks`, both server-managed and written only at insert, with a unique index over `(crew_id, crew_start_key)` (so `crew.delete` clears the key of the tasks it moves to Earlier tasks, and `crew.moveTask` that of the task it moves); `crew_events`, what the orchestrator has to be told; and `crew_asks`, its questions. The rows of both tables go with their project. Additive.

`113_crew_notes.sql` adds `crew_notes`, the notes of a project ([crew-lead.md](crew-lead.md#notes)), keyed by project and id. They go with their project. Additive.

`114_crew_lead_next.sql` adds `crews.lead_next`: the harness, model and effort that lead a project once the turn of its orchestrator that is under way has ended ([crew-lead.md](crew-lead.md#who-leads-it)), as JSON. Server-managed. Additive.

`120_crew_follow.sql` adds what tasks follow on their Git hosts ([crew-lead.md](crew-lead.md#following)): `crews.follow`, `crews.max_rounds`, `tasks.crew_follow_off` and `tasks.crew_bot_rounds` (both server-managed, written only by the ops in `crew-follow-ops.ts`), and the tables `crew_follows` (one row for each pull request or issue of a task, with how it stood at the last look), `crew_heard` (what happened there, once for each key) and `crew_posted` (digests of what the agents posted). The rows go with their task or project. Additive.

`127_connections.sql` adds the MCP servers of projects ([connections.md](connections.md)): `connections`, without anything secret, and `crew_connections`, what each project allows. The second goes with its project or connection. Additive.

### The copy of 1.x

Before the first migration of 2.0 (`108_crews`) runs on a database with work in it, `copy1xDatabase` (`db-core/upgrade-copy.ts`) keeps a copy beside it, `agetor-1.x.sqlite`. Both openers call it, the worker's and `db.ts`. It is written with `VACUUM INTO`, so it is whole whatever the `-wal` file holds, under another name until it is finished, and with mode 0600. An earlier copy is never overwritten: the next one is `agetor-1.x-2.sqlite`. A database without a task, an Agent or a pipeline gets none.

A copy that can't be made (a full disk) is logged and doesn't stop the start. All migrations of 2.0 are additive, so 1.x can still open the upgraded database. It then shows orchestrators as ordinary tasks.

**Going back to 1.x** with the copy: quit Agetor, put the copy in the place of `agetor.sqlite`, delete `agetor.sqlite-wal` and `agetor.sqlite-shm`, and start 1.x. What was done in 2.0 is then only in the database that was replaced.

## Agent host (migrations 100, 101, 102)

The three migrations behind [agent-host.md](agent-host.md); all are additive, so an older Agetor still opens the database (it cannot see agent hosts, see the downgrade note in agent-host.md).

- **`100_agent_host.sql`** adds `runs.host_id` (the agent host that serves the run; NULL for a run no host owns, including every run that started before the migration) and `runs.awaiting_trust` (`INTEGER NOT NULL DEFAULT 0`, 1 while the run waits for the folder-trust card, so a restart shows the same card again). Each has one writer after the insert: `runs.setHostId` and `runs.setAwaitingTrust` (`db-core/runs.ts`). The same migration deletes the saved usage snapshots of every Cursor harness (`harness_usage`), because the Cursor meter is gone. `runs.tmux_session` stays: an old row that has it and no `host_id` is followed by `legacy-tmux/` ([agent-host.md](agent-host.md#legacy-tmux-sessions)).
- **`101_queued_inputs.sql`** creates `queued_inputs` (`id`, `task_id` with `ON DELETE CASCADE`, `harness_id`, `pos`, `state` in `queued | sending | delivered | uncertain`, `source` in `launch | turn | swap-hold | behind-queue | steer`, `raw`, `expanded`, `hidden`, `attempts`, `echoed_run_id`, `delivered_run_id`, `created_at`) and the indexes `idx_queued_inputs_task_pos` and `idx_queued_inputs_state`. `pos` orders a task's queue and is not unique (readers break ties by `created_at`, `id`). The only writer of `state` is `db-core/ops/queued-inputs.ts`, which checks a transition table; the row id is also the message id the agent receives (the SDK `uuid` for Claude).
- **`102_trusted_repositories.sql`** creates `trusted_repositories` (`path` primary key, `source`, `created_at`) and backfills it, with `source = 'migration'`, from the `workdir` and every `repositories[].path` (migration 091) of each task that has a run on a Claude harness, so a repository Claude already ran in needs no trust card. **`103_trusted_repositories_not_imported.sql`** then removes the `migration` rows that only an imported session's seed run (`runs.origin = 'imported'`) vouched for: Claude ran there outside Agetor, so an imported session asks once. A migration row also is the only kind that may match a folder by its stored (not normalised) form; a row the user's answer or a run wrote holds a real path, and a folder that resolves to another repository now asks (`trust.migrated`, `decideTrust`'s `isStoredForm`). The writer is the `trust.add` op (`db-core/ops/trust.ts`; the user's answer writes `source = 'card'`); `claude-trust.ts` normalises paths at read time.

## Claude extensions (migrations 106 and 107)

The tables behind [claude-extensions.md](claude-extensions.md). 106 is additive, with no backfill; 107 widens the key of `claude_mcp_approvals` to the definition. They were authored as 105 and 106 and keep those ids as aliases. Both tables are written only by the ops in `db-core/ops/claude-ext.ts`.

- **`claude_mcp_approvals`** (`file_key`, `server_name`, `fingerprint` as the primary key, `decision` in `approved | rejected`, `source` in `agetor | terminal`, `decided_at`): the user's answer about one definition of one server of one `.mcp.json`. `file_key` is the file's folder, named by the repository's main checkout, so one answer holds in every task's worktree (a folder whose `.git` is broken is keyed `folder:` and its real path); `fingerprint` is the SHA-256 of the whole entry, so a changed entry is asked about again. **`106_claude_mcp_approvals_by_definition.sql`** moved the fingerprint into the key, copying every row: under 105 an answer about a new definition replaced the answer about the old one, which another worktree of the same repository may still run. Now an answer replaces only an answer about the same definition. There is no cap and no pruning: a row is a person's consent. A row belongs to the file, so it outlives tasks and accounts. One taken over from Claude's own record (`terminal`) is written only when no row exists for the file and name.
- **`claude_ext_seen_servers`** (`harness_id`, `scope_key`, `server_name` as the primary key, `last_connected_at`): the servers that have connected on an account, per repository (`''` outside one), so that only a server that worked before is reported as broken. It has no foreign key: `claudeExt.forgetHarness` deletes an account's rows, with its connector check, after the harness row is gone.
- **Server-managed preferences** (no migration): `claudeExt:census:<harnessId>`, the last check for duplicate connectors, and `claudeExt:asks`, the approvals and rejections given during a turn that a running session still has to take (200 at most), kept so a core restart does not lose them; and `claudeExt:repos`, which repository git last said a folder is in (200 at most, the ones used last). Like the model catalogs, keys with the `claudeExt:` prefix are left out of `GET /preferences` and refused by `PUT /preferences/:key` (403 `server-managed`).

Three things of the manager are files, not rows: the backups of Claude's settings files in `<dataDir>/claude-ext-backups/`, the previews of a skill import in `<dataDir>/claude-ext-imports/`, and the old entry of an MCP server while an edit replaces it, in `<dataDir>/claude-ext-server-edits/` ([security.md](security.md#claude-extensions), [claude-extensions.md](claude-extensions.md)).

## Antigravity over ACP (migration 098)

**Migration 098 (`098_antigravity_acp.sql`, authored as 095 and kept as an alias) is one-way and changes data only (no schema)** ([harness-antigravity.md](harness-antigravity.md)). Kind-joined on `harnesses.kind = 'antigravity'`, it clears a non-Gemini model on tasks (a profile's `model` is NOT NULL, so a profile takes `gemini-4-neon`), turns a stored `auto` mode into `ask` on tasks and profiles, deletes the matching `lastModel` / `lastEffort` / `lastMode` preferences, folds flat `gemini-4-neon-<effort>` ids into base + effort (the 094 contract), switches the built-in `antigravity` harness row **off** on an install with no Antigravity task, run or additional account, and otherwise inserts the one-time `antigravityAcpNotice = 'pending'` preference. It never touches `tasks.updated_at` or the frozen `agent_profile` / `pipeline_run` snapshots, and is idempotent (`INSERT OR IGNORE`, predicates no row matches after the first pass). An older build reads `ask` and a null model fine, and would run them as accept-edits on the default model.
The current build offers every mode and model again, and auto-enable turns a switched-off built-in row on once `agy` is found ([harnesses.md](harnesses.md)); the rewrites are not undone, and nothing reads the notice preference.

## Pull requests and the base branch (migration 092)

Migration 092 (`092_task_base_branch_and_prs.sql`) adds two `tasks` columns; the feature is [multi-repo-tasks.md](multi-repo-tasks.md#pull-requests-titles-bodies-and-bases).

- `tasks.prs` (`TEXT NOT NULL DEFAULT '[]'`) is `TaskPr[]` JSON, oldest first: every pull request opened for the task's branch (`{url, head, base, number, createdAt}`). A multi-repository task keeps its PRs inside `repositories[].prs`; its task-level list stays `[]`. The migration **backfills** each row with a non-empty `pr_url` into a one-entry list (`head` is `COALESCE(checkout_branch, branch)`, `base` and `number` are null, `createdAt` is `updated_at`). Entries inside `repositories` that still carry a single `prUrl` convert **on read** (`parseTaskRepositories`, `createdAt` 0), because they live in a JSON column.
- `tasks.base_branch` is the branch NAME `base_ref` (the pinned sha) was resolved from at creation (`resolveBaseRefAndBranch` / `resolveBaseBranchName`: `develop`, `release/1.2`); NULL for a tag or sha pick, isolation `none`, `existingBranch`, a non-git directory, and every task created before the migration (not reliably recoverable: one sha can match several refs). A multi row stores each entry's own `baseBranch` inside `repositories`.
- **`pr_url` is retired.** The column stays so an older build still opens a migrated database (it just won't see PRs opened after the upgrade, nor a multi-repository PR link of any age once a post-upgrade write has rewritten that row's `repositories` JSON, because `serializeRepositories` drops the `prUrl` key), but nothing writes it: `tasks.insert` leaves it NULL and the generic `tasks.update` SET clause no longer names it. `Task.prUrl` and `TaskRepository.prUrl` are deprecated **derived** fields: `toTask` and `parseTaskRepositories` set them to `prs[0]?.url`. Stored `repositories` JSON never carries a `prUrl` key (`serializeRepositories` strips it).
- **Both columns are server-managed**: skipped by the generic `tasks.update` SET clause, not in `ALLOWED_PATCH_FIELDS` (a PATCH naming `prs`, `baseBranch` or `prUrl` is ignored), and never bumping `updated_at`. `base_branch` is written only by `tasks.insert` and never changes; `prs` only by `tasks.appendPr(taskId, entry)`, a targeted read-modify-write with no await between the get and the UPDATE (two concurrent stamps serialize on the JS turn), deduped by URL and a no-op on a multi row. `POST /github/pull-create` is the only caller. `tasks.insert` also accepts a caller still on the older shape (a `prUrl` and no `prs`) and converts it.

## Multiple repositories in one task (migration 091)

Migration 091 (`091_task_repositories.sql`) adds two `tasks` columns; the feature is [multi-repo-tasks.md](multi-repo-tasks.md).

- `tasks.repositories` (`TEXT NOT NULL DEFAULT '[]'`) holds the pinned repository set as `TaskRepository[]` JSON. A **single-repository row stores `'[]'`** on purpose: its scalar columns (`branch`, `worktree_path`, `base_ref`, `checkout_branch`, `pr_url`) stay its one source of truth as they update, and `toTask` derives its one-entry array through the shared `repositoriesForTask` (`src/shared/multi-repo.ts`), the same derivation the webview and CLI use. A **multi row stores its entries**: two or more at creation, at least one after repositories are removed (`DELETE /tasks/:id/repositories/:name`, [multi-repo-tasks.md](multi-repo-tasks.md)); its scalars are the workspace mirror: `workdir` is `<dataDir>/worktrees/<task-id>` from creation, `worktree_path` is null until the first start and that root afterwards, and `branch`/`base_ref`/`pr_url`/`checkout_branch` are null. `parseTaskRepositories` validates the stored JSON on read. No backfill.
- `Task.multiRepo` is **derived, never stored**: `toTask` sets it to `true` exactly when the stored set is non-empty (only a multi row stores one), so a one-repository multi row stays multi and keeps its stored entry instead of deriving one from the scalars. It has no column, is not patchable and never bumps `updated_at`. Every multi/single decision reads it through `isMultiRepoTask` (`src/shared/multi-repo.ts`, with a count fallback for an older core's JSON), never `repositories.length`. `tasks.insert` stores the set when `isMultiRepoTask(t)` holds, so a pipeline step copying a one-repository multi parent (`multiRepo: true` on the insert) stores its one entry and stays multi.
- `tasks.issue_repo_path` names the `repositories[].path` whose remote matches `issue_url`; only that repository's PR body gets `Closes #N`.
- **Both columns are server-managed**: skipped by the generic `tasks.update` SET clause, not in `ALLOWED_PATCH_FIELDS`, and never bumping `updated_at`. Their writers are `tasks.insert` (create time, and a pipeline step row copying its parent's set) and four targeted UPDATEs:
  - `tasks.setRepositories(taskId, repos)` persists the materialized paths and branches after a prepare, and the remaining set after a repository removal. On a single row a set of one stores `'[]'`. A multi row is never demoted and never regrows: only incoming entries whose workspace name the row still stores are kept (so a prepare snapshot taken before a removal can't write the removed entry back), any non-empty result is stored, one entry included, and an empty one leaves the row untouched. The caller's array is a snapshot taken before awaits, so stored `prs`, `baseBranch` and `checkoutBranch` win over the incoming ones (the incoming value is used only when nothing is stored).
  - `tasks.appendRepositoryPr(taskId, selector, entry)` appends one `TaskPr` to one entry (matched by name, selected path or worktree path), deduped by URL; a no-op on a single row (decided by `multiRepo`). `tasks.appendPr` is its single-repository counterpart ([below](#pull-requests-and-the-base-branch-migration-092)).
  - `tasks.setRepositoryCheckout(taskId, name, value)` records one entry's last-seen checkout, compare-then-write, and like `setCheckoutBranch` mirrors a pipeline step's write onto its parent's same-named entry in the same transaction. An empty stored set is left alone (a single row's checkout is the scalar column); a one-entry stored set is a multi row and is written.
  - `tasks.clearIssueRepoPath(taskId, repoPath)` sets `issue_repo_path` to NULL only while it still equals `repoPath` (compare-then-write); `removeTaskRepository` calls it for the removed repository, on the task and on each pipeline step row that names it, so no remaining repository's PR claims `Closes #N`.
- `PATCH /tasks/:id` refuses `repositories` (400, pointing at the removal route) and any change to a multi row's `workdir` (400), even before its first start: the workspace root is derived from the set, which can lose entries but never gain them.

## Companion tables (migrations 095, 096, 097)

Spec: `docs/specs/remote-readiness-spec.md` ("Device registry", "Audit log", "Idempotency"). All three are additive with no backfill: an older build ignores them, and no later migration may drop them without a plan. Reads are modules (`remoteDevices`, `remoteAudit`, `remoteIdempotency`, `src/bun/db-core/remote.ts`, reached through `db-async.ts`); every multi-statement write is a named op in `src/bun/db-core/ops/remote-ops.ts`, run whole in the worker.

- **095 `remote_devices`.** One row per paired phone: id (32 hex), cleaned name, platform, app version, the three public keys and the link secret as BLOBs, `level` (CHECK: `observe|respond|operate|configure`), `status` (CHECK: `active|revoked`, a convenience copy), `enrolled_at`, `last_seen_at`, the push address (`push_ref`, `push_send_key`, `push_dead`) and `sig`, the key helper's registry-key signature over the canonical entry. **A row is a cache, never an authority**: `remote/registry.ts` trusts it only when `sig` verifies and the helper has not revoked the id, so an agent that writes a row gains nothing. `remote.addDevice` writes the row and its `pair` audit entry in one transaction, only after the helper signed.
- **096 `remote_audit`.** Append-only, hash-chained: `hash = SHA-256(prev_hash ‖ canonical JSON of the row without hash)`, computed inside the op, in the same transaction as the action's own writes (`remote.addDevice`, `remote.revokeDevices`) or on its own (`remote.auditAppend`). Bodies are never stored (only `body_hash`); a decision's ES256 signature is. `UPDATE` and `DELETE` raise through triggers (`remote_audit_no_update`, `remote_audit_no_delete`). The one deleter is `remote.auditTrim`: inside one `BEGIN IMMEDIATE` it drops the DELETE trigger, deletes the oldest rows (older than a year or beyond 50,000, never the head), recreates the trigger and appends an `anchor` row recording the hash of the last dropped entry, so the chain verifies from the oldest remaining row. `remote.auditVerify` walks the chain in the worker in chunks (never `.iterate()`: bun:sqlite caches prepared statements, and an iterator abandoned by an early return leaves the cached statement half-read for the next caller) and names the first bad seq. An agent can drop the triggers and edit rows; the chain and the phone's saved heads still reveal it, which is accepted.
- **097 `remote_idempotency`.** (`device_id`, `idem_key`) → body hash, status, content type, response BLOB (≤ 64 KB, else NULL = status only), `created_at`. Persisted rather than in memory so a retry that crosses a port handoff or a restart gets the stored result instead of applying a mutation twice. `remote.idempotencyPut` is `INSERT OR IGNORE` (the first result wins); `remote.idempotencyPrune` drops rows older than 10 minutes.

Tests: `db-remote.test.ts` (in-process: triggers, chain, trim, forged rows, idempotency) and `db-remote-worker.test.ts` (the same ops on the real worker thread).
