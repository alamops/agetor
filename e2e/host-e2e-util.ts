import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { EXT_COMMANDS_FILE, EXT_EVENTS_FILE, EXT_STARTS_FILE } from "../src/bun/fixtures/claude/ext-state.ts";
import type { StubCommand, StubExtEvent, StubServerStart } from "../src/bun/fixtures/claude/index.ts";
import { expect, type APIRequestContext, type E2EBackend, type Locator, type Page } from "./fixtures";

/**
 * Helpers shared by the agent-host e2e specs (docs/plans/agent-host-claude-sdk.md T83): agent-host-restart, quit-choices,
 * claude-trust, stop-subagent. Every spec using them runs a backend in host mode (`backendEnv: { AGETOR_E2E_AGENT_HOST: "1" }`):
 * a REAL detached host driving the T24 `claude` stub. Nothing here touches a production file or a real `claude`.
 *
 * The rows a spec plants straight into the backend's SQLite file (a trusted folder, a subagent row, a queued message, a status
 * line) go through `plant`, the same way `e2e/remote-helpers.ts` seeds a device: the core reads its rows on every request.
 */

export const auth = (backend: E2EBackend) => ({ authorization: `Bearer ${backend.apiToken}` });

export interface RunRow {
  id: string;
  status: string;
  agent?: string;
  /** Set while the core follows a run an earlier build started (`GET /tasks/:id/runs`). */
  legacyNote?: string | null;
}

/** A real path (macOS `/var` is a link to `/private/var`): Claude's transcript folder and the trust key are named after the real one. */
export function realTempDir(prefix = "agetor-e2e-host-"): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
}

/** Opens the backend's database for a write that stands in for state the core would have written. Closed by the callback's end. */
export function plant<T>(backend: E2EBackend, fn: (db: Database) => T): T {
  const db = new Database(path.join(backend.dataDir, "agetor.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

/** Remembers `dir` as a trusted folder, as a user's "Trust" would (migration 102, source `card`). */
export function trustFolder(backend: E2EBackend, dir: string): void {
  plant(backend, (db) => db.run("INSERT OR IGNORE INTO trusted_repositories (path, source, created_at) VALUES (?, 'card', ?)", [dir, Date.now()]));
}

export function trustedFolders(backend: E2EBackend): string[] {
  return plant(backend, (db) => db.query<{ path: string }, []>("SELECT path FROM trusted_repositories ORDER BY path").all().map((r) => r.path));
}

/** `/health` answers before the database is open and migrated; every other route waits for the boot gate. A plant needs the tables. */
export async function untilBooted(request: APIRequestContext, backend: E2EBackend): Promise<void> {
  const res = await request.get(`${backend.apiBase}/tasks`, { headers: auth(backend), timeout: 60_000 });
  expect(res.ok(), `GET /tasks -> ${res.status()}`).toBeTruthy();
}

/** Creates a Claude task in a fresh folder (trusted unless `trust: false`) and starts it. Returns its id and folder. */
export async function createAndStart(
  request: APIRequestContext,
  backend: E2EBackend,
  title: string,
  prompt: string,
  opts: { mode?: string; trust?: boolean; start?: boolean; dir?: string } = {},
): Promise<{ id: string; dir: string }> {
  const dir = opts.dir ?? realTempDir();
  await untilBooted(request, backend);
  if (opts.trust !== false) trustFolder(backend, dir);
  const create = await request.post(`${backend.apiBase}/tasks`, {
    headers: auth(backend),
    data: { title, prompt, agent: "claude-code", model: "haiku-4.5", effort: "low", mode: opts.mode ?? "bypass", isolation: "none", workdir: dir },
  });
  expect(create.ok(), `POST /tasks -> ${create.status()}: ${await create.text()}`).toBeTruthy();
  const task = (await create.json()) as { id: string };
  if (opts.start !== false) await startTask(request, backend, task.id);
  return { id: task.id, dir };
}

export async function startTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<void> {
  const start = await request.post(`${backend.apiBase}/tasks/${id}/start`, { headers: auth(backend) });
  expect(start.ok(), `POST /tasks/${id}/start -> ${start.status()}: ${await start.text()}`).toBeTruthy();
}

export async function column(request: APIRequestContext, backend: E2EBackend, id: string): Promise<string> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  return ((await res.json()) as { column: string }).column;
}

export async function runs(request: APIRequestContext, backend: E2EBackend, id: string): Promise<RunRow[]> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}/runs`, { headers: auth(backend) });
  return (await res.json()) as RunRow[];
}

export async function deleteTask(request: APIRequestContext, backend: E2EBackend, id: string): Promise<void> {
  const res = await request.delete(`${backend.apiBase}/tasks/${id}`, { headers: auth(backend) });
  expect([200, 204], `DELETE /tasks/${id} -> ${res.status()}`).toContain(res.status());
}

export interface HostInfo {
  id: string;
  hostPid: number;
  agentPid: number | null;
}

/** The host(s) of this backend's data folder, from `hosts/<id>.json`: pids of the host and of its agent. */
export function hostsOf(backend: E2EBackend): HostInfo[] {
  const dir = path.join(backend.dataDir, "hosts");
  if (!existsSync(dir)) return [];
  const out: HostInfo[] = [];
  for (const name of readdirSync(dir).filter((n) => /^[0-9a-f]{12}\.json$/.test(n))) {
    try {
      const state = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { host: { pid: number }; agent: { pid: number } | null };
      out.push({ id: name.slice(0, 12), hostPid: state.host.pid, agentPid: state.agent?.pid ?? null });
    } catch {
      /* being written */
    }
  }
  return out;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function untilAgentRunning(backend: E2EBackend): Promise<{ id: string; hostPid: number; agentPid: number }> {
  let found: { id: string; hostPid: number; agentPid: number } | undefined;
  await expect
    .poll(
      () => {
        const h = hostsOf(backend).find((x) => x.agentPid !== null);
        found = h ? { id: h.id, hostPid: h.hostPid, agentPid: h.agentPid! } : undefined;
        return found !== undefined;
      },
      { timeout: 30_000, message: "the host's state file with its agent" },
    )
    .toBe(true);
  return found!;
}

export async function untilGone(host: { hostPid: number; agentPid: number }): Promise<void> {
  await expect.poll(() => alive(host.hostPid) || alive(host.agentPid), { timeout: 30_000, message: "the host and its agent to end" }).toBe(false);
}

/**
 * How many Claude sessions the stub was started for in `cwd`: one per launch of the agent. It reads the stub's own log
 * (`CLAUDE_STUB_LOG`, `<dataDir>/claude-stub.log`, set by `writeAgentHostEnv`), whose first line of each process is its
 * argv and cwd. A session is `--input-format stream-json`; the model probe uses the same flags but runs in an empty
 * folder of its own, so filtering by the task's folder counts only that task's launches. A line still being written
 * is skipped.
 */
export function claudeLaunches(backend: E2EBackend, cwd: string): number {
  const file = path.join(backend.dataDir, "claude-stub.log");
  if (!existsSync(file)) return 0;
  let n = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const e = JSON.parse(line) as { dir?: string; argv?: unknown; cwd?: string };
      if (e.dir === "argv" && Array.isArray(e.argv) && e.argv.includes("--input-format") && e.cwd === cwd) n++;
    } catch {
      /* being written */
    }
  }
  return n;
}

/** The JSON lines of a file another process appends to; a line still being written is skipped. */
function jsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      return line.trim() === "" ? [] : [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

/**
 * What the Claude stub did on an account (default: the built-in one), oldest first: the MCP servers it started, each with
 * its folder and the definition it ran; the `claude mcp|plugin|auth …` commands; sessions, prompts and answers to
 * `backend.claude.ask`. `src/bun/fixtures/claude/ext-state.ts` describes the rows.
 */
export const serversStarted = (backend: E2EBackend, configDir = backend.claude.configDir): StubServerStart[] => jsonLines(path.join(configDir, EXT_STARTS_FILE));
export const claudeCommands = (backend: E2EBackend, configDir = backend.claude.configDir): StubCommand[] => jsonLines(path.join(configDir, EXT_COMMANDS_FILE));
export const claudeEvents = (backend: E2EBackend, configDir = backend.claude.configDir): StubExtEvent[] => jsonLines(path.join(configDir, EXT_EVENTS_FILE));

export function taskCard(page: Page, id: string): Locator {
  return page.locator(`[data-task-id="${id}"]`);
}

export function runPanel(page: Page): Locator {
  return page.locator("aside").last();
}

export async function openTask(page: Page, id: string): Promise<Locator> {
  await taskCard(page, id).click();
  return runPanel(page);
}

/**
 * The text of a `.mcp.json` with these servers. Hand it to `initRepo` (a worktree holds what is committed) or write it
 * into a running task's folder. The stub really starts an absolute `command` and contacts a loopback `url`; any other
 * definition counts as connected unless `backend.claude.seed` says otherwise.
 */
export function mcpJson(servers: Record<string, Record<string, unknown>>): string {
  return `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`;
}

/** A git repository with one commit, the way a project looks. `name` only makes the folder easy to read in a card; `files`
 *  (path in the repository → content) are part of the commit. */
export function initRepo(name: string, files: Record<string, string> = {}): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `agetor-e2e-${name}-`)));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", ...args], { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  for (const [file, content] of Object.entries({ "README.md": `# ${name}\n`, ...files })) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}

/** What is waiting for an answer on a task (`GET /tasks/:id/interactions/pending`). */
export async function pendingCards(request: APIRequestContext, backend: E2EBackend, id: string): Promise<Array<{ id: string; kind: string; paneText?: string }>> {
  const res = await request.get(`${backend.apiBase}/tasks/${id}/interactions/pending`, { headers: auth(backend) });
  return (await res.json()) as Array<{ id: string; kind: string; paneText?: string }>;
}
