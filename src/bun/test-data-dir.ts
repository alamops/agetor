// Test-only helper (imported only from *.test.ts; tree-shaken out of the bundle like github-test-util.ts).
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

/** Remove a per-test-file AGETOR_DATA_DIR — unless it holds the live sqlite. `bun test` runs every
 *  file in ONE process with a shared module cache, so `db.ts` opens `agetor.sqlite` exactly once, in
 *  whichever file's AGETOR_DATA_DIR was set at first import; a later file that rm -rf's that dir yanks
 *  the database out from under every remaining test file (opaque SQLITE_IOERR_VNODE). Returns true
 *  when the dir was removed, false when it was kept because `agetor.sqlite` lives there. */
export function rmTestDataDir(dir: string): boolean {
  // A test whose fixture setup failed can leave the variable empty; `path.join("", …)`
  // resolves against the cwd, and on Windows `rmSync("")` removes the cwd itself.
  if (!dir) return false;
  const abs = path.resolve(dir);
  if (abs === path.resolve(process.cwd()) || abs === path.parse(abs).root) return false;
  if (existsSync(path.join(dir, "agetor.sqlite"))) return false;
  // db-path.ts freezes the data dir at first import, before db.ts opens the
  // sqlite. A file that only loaded db-path (via any module needing `dataDir`)
  // must not delete that dir: a later db.ts import would fail SQLITE_CANTOPEN.
  const pinned = (globalThis as { __agetorPinnedDataDir?: string }).__agetorPinnedDataDir;
  if (pinned && pinned === path.resolve(dir)) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Remove a per-test-file root directory that CONTAINS the data dir (`<root>/data`, `<root>/home`, …).
 *  When `rmTestDataDir` keeps the data dir because the shared `db.ts` singleton lives there, everything
 *  else under `root` is still removed but the data dir (and so `root`) stays; otherwise `root` goes whole. */
export function rmTestRoot(root: string, dataDir: string): void {
  if (!root) return;
  const removed = rmTestDataDir(dataDir);
  if (removed) {
    rmSync(root, { recursive: true, force: true });
    return;
  }
  const kept = path.resolve(dataDir);
  const abs = path.resolve(root);
  if (abs === path.resolve(process.cwd()) || abs === path.parse(abs).root) return;
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(abs, entry);
    // Keep the live data dir; every other entry (HOME, claude/codex config, fixtures) is the file's own.
    if (full === kept) continue;
    rmSync(full, { recursive: true, force: true });
  }
}

/** Capture the named environment variables now; the returned function puts each back exactly (deleting
 *  the ones that were unset). `bun test` runs every file in one process, so the HOME / CLAUDE_CONFIG_DIR /
 *  CODEX_HOME / AGETOR_* pins a file sets at its top level would otherwise leak into every later file
 *  (the orchestrator's claude login probe reads HOME, for one). Call it BEFORE assigning the variables
 *  and run the returned function in `afterAll`. */
export function snapshotTestEnv(keys: readonly string[]): () => void {
  const saved = new Map<string, string | undefined>();
  for (const k of keys) saved.set(k, process.env[k]);
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** One database serves every file of a `bun test` process, and a row a file leaves behind is read by the
 *  files after it (the boot reconcile counts every `running` run). Call once `db.ts` is imported and before
 *  the file's first insert; run the returned function in `afterAll`: it deletes the tasks added since, and
 *  their runs, events, subagents and queued messages cascade with them. */
export function snapshotTestTasks(db: Pick<Database, "query" | "run">): () => void {
  const ids = () => (db.query("SELECT id FROM tasks").all() as Array<{ id: string }>).map((r) => r.id);
  const before = new Set(ids());
  return () => {
    for (const id of ids()) if (!before.has(id)) db.run("DELETE FROM tasks WHERE id = ?", [id]);
  };
}
