// `GET /agent-discovery?task=<id>`: a Claude session of a task with several repositories runs at the task's workspace root,
// so the `/` picker offers what that session loads, not what a single repository's session would
// (docs/architecture/multi-repo-tasks.md). The root is looked up from the task's row; the caller names no extra path.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Task } from "../shared/types.ts";
import { rmTestDataDir, snapshotTestEnv, snapshotTestTasks } from "./test-data-dir.ts";

const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// Top-level: db.ts captures AGETOR_DATA_DIR at first import. Port unique across src/ and e2e/: grep before reusing.
const restoreEnv = snapshotTestEnv(["AGETOR_DATA_DIR", "AGETOR_API_PORT", "HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
const ROOT = mkdtempSync(path.join(tmpdir(), "agetor-discovery-task-"));
// Its own folder, never under ROOT: the database stays open for the next file of the run, and only rmTestDataDir may remove it.
const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-discovery-task-data-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.HOME = path.join(ROOT, "home");
process.env.CLAUDE_CONFIG_DIR = path.join(ROOT, "claude");
process.env.CODEX_HOME = path.join(ROOT, "codex");
mkdirSync(process.env.HOME, { recursive: true });
const PORT = 4791;

let server: { stop: () => void } | null = null;
let token: string;
let dropNewTasks: (() => void) | undefined;

beforeAll(async () => {
  process.env.AGETOR_API_PORT = String(PORT);
  dropNewTasks = snapshotTestTasks((await import("./db.ts")).db);
  const { startApiServer, API_TOKEN } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  token = API_TOKEN;
});

afterAll(async () => {
  server?.stop?.();
  dropNewTasks?.();
  (await import("./agent-discovery.ts")).__testing.resetForTests();
  (await import("./model-discovery.ts")).__testing.resetForTests();
  restoreEnv();
  rmTestDataDir(DATA_DIR);
  rmSync(ROOT, { recursive: true, force: true });
});

const call = (p: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`http://127.0.0.1:${PORT}${p}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers } });

async function git(args: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed`);
}

/** A repository whose working copy declares a server of its own. */
async function repoWithServer(name: string): Promise<string> {
  const repo = path.join(ROOT, name);
  mkdirSync(repo);
  await git(["init", "-q", "-b", "main"], repo);
  await git(["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], repo);
  writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { [`${name}-srv`]: { command: "x" } } }));
  return repo;
}

async function createTask(body: Record<string, unknown>): Promise<Task> {
  const res = await call("/tasks", { method: "POST", body: JSON.stringify({ title: "t", prompt: "p", agent: "claude-code", isolation: "worktree", ...body }) });
  expect(res.status).toBe(200);
  return (await res.json()) as Task;
}

async function servers(query: Record<string, string>): Promise<string[]> {
  const res = await call(`/agent-discovery?${new URLSearchParams({ agent: "claude-code", ...query }).toString()}`);
  expect(res.status).toBe(200);
  const { extensions } = (await res.json()) as { extensions: { kind: string; name: string }[] };
  return extensions.filter((e) => e.kind === "mcp").map((e) => e.name).sort();
}

test.skipIf(AGETOR_WINDOWS_SKIP)("a task with several repositories: the root session's servers, not a single repository's; a single repository and an unknown id are as without one", async () => {
  const [a, b] = [await repoWithServer("a"), await repoWithServer("b")];
  const multi = await createTask({ workdir: a, repositories: [{ path: a }, { path: b }] });
  expect(multi.multiRepo).toBe(true);
  // What the session at the workspace root loads of its own.
  const root = multi.worktreePath ?? multi.workdir;
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { "root-srv": { command: "y" } } }));

  // The repository on its own: its server.
  expect(await servers({ workdir: a })).toEqual(["a-srv"]);
  // The task's session runs at the root, for each repository it asks about.
  expect(await servers({ workdir: a, task: multi.id })).toEqual(["root-srv"]);
  expect(await servers({ workdir: b, task: multi.id })).toEqual(["root-srv"]);

  // A task with one repository runs in it: unchanged.
  const single = await createTask({ workdir: a, isolation: "none" });
  expect(single.multiRepo).toBe(false);
  expect(await servers({ workdir: a, task: single.id })).toEqual(["a-srv"]);
  // An id no task has is ignored: the answer is the one without it.
  expect(await servers({ workdir: a, task: "no-such-task" })).toEqual(["a-srv"]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("R4-S27c: multiRepo=1 gives, before there is a task, what a task with several repositories gets", async () => {
  const [c, d] = [await repoWithServer("c"), await repoWithServer("d")];
  for (const repo of [c, d]) {
    for (const [file, text] of [["commands/ship.md", "Ship it"], ["skills/lint/SKILL.md", "---\nname: lint\ndescription: Lint it\n---\n"]] as const) {
      mkdirSync(path.dirname(path.join(repo, ".claude", file)), { recursive: true });
      writeFileSync(path.join(repo, ".claude", file), text);
    }
    await git(["add", ".claude"], repo);
    await git(["-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "-m", "more"], repo);
  }
  const answer = async (agent: string, query: Record<string, string>): Promise<{ commands: { name: string }[]; extensions: { kind: string; name: string }[] }> =>
    await (await call(`/agent-discovery?${new URLSearchParams({ agent, workdir: c, ...query }).toString()}`)).json() as never;
  // A folder above every workspace root: its servers belong to the session there.
  // The core's own, which an earlier file of the same test process may have set.
  const { dataDir } = await import("./db-path.ts");
  writeFileSync(path.join(dataDir, ".mcp.json"), JSON.stringify({ mcpServers: { "above-srv": { command: "z" } } }));
  try {
    // Asked first: no task has made the folder of the workspace roots yet, or it may be there already.
    const before = { live: await answer("claude-code", { multiRepo: "1" }), atRef: await answer("claude-code", { multiRepo: "1", branch: "main" }) };
    const multi = await createTask({ workdir: c, repositories: [{ path: c }, { path: d }] });
    mkdirSync(multi.worktreePath ?? multi.workdir, { recursive: true });
    expect(before.live).toEqual(await answer("claude-code", { task: multi.id }));
    expect(before.atRef).toEqual(await answer("claude-code", { task: multi.id, branch: "main" }));
    expect(before.atRef).toEqual(before.live);
    const names = (a: typeof before.live) => [a.commands.map((e) => e.name).filter((n) => n === "/ship" || n === "/lint"), a.extensions.filter((e) => e.kind === "mcp").map((e) => e.name)];
    expect(names(before.live)).toEqual([["/lint"], ["above-srv"]]);
    expect(names(await answer("claude-code", {}))).toEqual([["/lint", "/ship"], ["c-srv"]]);

    // The same for a command-line caller, whose folders the core does not read itself.
    const { CLI_TOKEN } = await import("./api-config.ts");
    const fromCli = await call(`/agent-discovery?${new URLSearchParams({ agent: "claude-code", workdir: c, multiRepo: "1" }).toString()}`, { headers: { authorization: `Bearer ${CLI_TOKEN}` } });
    expect(await fromCli.json()).toEqual(before.live);

    // The task's own row comes first, and another kind's agent is not told apart.
    const single = await createTask({ workdir: c, isolation: "none" });
    expect(await answer("claude-code", { task: single.id, multiRepo: "1" })).toEqual(await answer("claude-code", {}));
    expect(await answer("codex", { multiRepo: "1" })).toEqual(await answer("codex", { task: multi.id }));
    // Nor does any other value say it.
    expect(await answer("claude-code", { multiRepo: "0" })).toEqual(await answer("claude-code", {}));
  } finally {
    rmSync(path.join(dataDir, ".mcp.json"));
  }
});
