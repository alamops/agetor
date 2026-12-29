// Tasks in a v2 project (docs/architecture/crews.md): which folders a new one
// may work on, and the queue of a project with a limit.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CREW_LIMITS, EARLIER_TASKS_ID, EARLIER_TASKS_NAME, type Crew } from "../shared/crew.ts";
import type { Task } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-crew-tasks-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "5518";
const BASE = "http://127.0.0.1:5518";

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-crew-tasks-dirs-")));
const SHOP = path.join(ROOT, "shop");
const API = path.join(ROOT, "api");
const NOTES = path.join(ROOT, "notes");
const OTHER = path.join(ROOT, "other");

const HANG = "__agetor_fake_helper_hang__";
const ENV_KEYS = ["AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN", "AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS"] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

let server: { stop: () => void };
let appToken: string;
let cliToken: string;
let mod: typeof import("./db.ts");
let queue: typeof import("./crew/queue.ts");
let orchestrator: typeof import("./orchestrator.ts");

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

beforeAll(async () => {
  for (const dir of [SHOP, API, NOTES, OTHER]) mkdirSync(dir);
  for (const dir of [SHOP, API, OTHER]) {
    git(dir, "init", "-q", "-b", "main");
    git(dir, "commit", "-q", "--allow-empty", "-m", "first");
  }
  git(SHOP, "checkout", "-q", "-b", "develop");
  git(SHOP, "commit", "-q", "--allow-empty", "-m", "on develop");
  git(SHOP, "checkout", "-q", "main");
  process.env.AGETOR_CLAUDE_DRIVER = "fake";
  process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
  mod = await import("./db.ts");
  queue = await import("./crew/queue.ts");
  orchestrator = await import("./orchestrator.ts");
  const api = await import("./api-config.ts");
  const { startApiServer } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  appToken = api.API_TOKEN;
  cliToken = api.CLI_TOKEN;
});

afterAll(() => {
  server?.stop?.();
  mod.db.run(`DELETE FROM projects`);
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTestDataDir(DATA_DIR);
});

beforeEach(async () => {
  for (const dir of [SHOP, API, NOTES, OTHER]) mod.projects.upsert(dir, path.basename(dir));
  await queue.initCrewQueue();
});

afterEach(async () => {
  queue.__resetCrewQueueForTest();
  for (const t of mod.tasks.list()) {
    if (t.runId) await orchestrator.cancelRun(t.runId);
    await orchestrator.deleteTask(t.id);
  }
  mod.db.run(`DELETE FROM crews`);
  delete process.env.AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS;
});

const call = (method: string, route: string, body?: unknown, token = appToken) =>
  fetch(`${BASE}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function ok<T>(res: Response | Promise<Response>): Promise<T> {
  const got = await res;
  const body = await got.json();
  if (!got.ok) throw new Error(`${got.status}: ${JSON.stringify(body)}`);
  return body as T;
}

const makeCrew = (body: Record<string, unknown> = {}) =>
  ok<Crew>(call("POST", "/crews", { name: "Storefront", folders: [{ path: SHOP }, { path: API }, { path: NOTES }], ...body }));

const makeTask = (crew: Crew | null, body: Record<string, unknown> = {}) =>
  ok<Task>(call("POST", "/tasks", { title: "t", prompt: HANG, workdir: SHOP, isolation: "none", crewId: crew?.id, ...body }));

type Start = { runId?: string; queued?: boolean; position?: number };
const start = (t: Task) => ok<Start>(call("POST", `/tasks/${t.id}/start`));
const row = (t: Task) => mod.tasks.get(t.id)!;
const running = () => mod.tasks.list().filter((t) => t.column === "running").map((t) => t.id);

async function until(what: string, check: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error(`never happened: ${what}`);
}

/** End the running turn, as Stop does. */
const stop = async (t: Task) => ok(call("POST", `/runs/${row(t).runId}/cancel`));

// ── what a task works on ────────────────────────────────────────────────────

test("a task belongs to its project, and starts from the project's branch", async () => {
  const crew = await makeCrew({ folders: [{ path: SHOP, base: "develop" }, { path: API }] });
  const task = await makeTask(crew, { isolation: "worktree" });
  expect(task).toMatchObject({ crewId: crew.id, crewQueuedAt: null, workdir: SHOP, baseBranch: "develop", multiRepo: false });
  expect(task.baseRef).toBe(git(SHOP, "rev-parse", "develop"));
  // The task's own base wins over the project's.
  expect((await makeTask(crew, { isolation: "worktree", baseRef: "main" })).baseBranch).toBe("main");
});

test("two repositories become one task on both, and a folder without Git a reference", async () => {
  const crew = await makeCrew({ folders: [{ path: SHOP, base: "develop" }, { path: API }, { path: NOTES }] });
  const task = await makeTask(crew, {
    workdir: undefined,
    isolation: "worktree",
    repositories: [{ path: SHOP }, { path: NOTES }, { path: API }],
  });
  expect(task.repositories?.map((r) => [r.path, r.baseBranch])).toEqual([[SHOP, "develop"], [API, null]]);
  expect(task.references).toEqual([{ path: NOTES, isDirectory: true }]);
});

test("with no repository among them, the first folder is where the agent works", async () => {
  const task = await makeTask(await makeCrew(), { workdir: NOTES, isolation: "worktree" });
  expect(task).toMatchObject({ workdir: NOTES, references: [], branch: null });
});

test("a folder outside the project, no folder, and an unknown or archived project are refused", async () => {
  const crew = await makeCrew();
  const refused = async (body: Record<string, unknown>) => {
    const res = await call("POST", "/tasks", { title: "t", prompt: "p", isolation: "none", crewId: crew.id, ...body });
    expect(res.status).toBe(400);
    return ((await res.json()) as { error: string }).error;
  };
  expect(await refused({ workdir: OTHER })).toContain(SHOP);
  expect(await refused({ workdir: undefined, repositories: [{ path: SHOP }, { path: OTHER }] })).toContain(OTHER);
  expect(await refused({})).toContain(SHOP);
  expect(await refused({ workdir: SHOP, crewId: "gone" })).toBe("unknown project");
  expect(await refused({ workdir: SHOP, crewId: 7 })).toContain("crewId");
  await ok(call("PATCH", `/crews/${crew.id}`, { archived: true }));
  expect(await refused({ workdir: SHOP })).toContain("archived");
  expect(mod.tasks.list()).toEqual([]);
});

test("a task's project can't be patched, and deleting the project keeps the task", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const [first, second] = [await makeTask(crew), await makeTask(crew)];
  await call("PATCH", `/tasks/${first.id}`, { crewId: null, crewQueuedAt: 5 });
  expect(row(first)).toMatchObject({ crewId: crew.id, crewQueuedAt: null });
  await start(first);
  await start(second);
  await ok(call("DELETE", `/crews/${crew.id}`));
  expect(row(first)).toMatchObject({ crewId: EARLIER_TASKS_ID, column: "running" });
  expect(row(second)).toMatchObject({ crewId: EARLIER_TASKS_ID, crewQueuedAt: null, column: "ready" });
});

test("a task whose project was deleted while it was made goes to Earlier tasks as well", async () => {
  const crew = await makeCrew();
  const made = await makeTask(crew);
  await ok(call("DELETE", `/crews/${crew.id}`));
  mod.tasks.insert({ ...row(made), id: "late", crewId: crew.id });
  expect(row({ ...made, id: "late" }).crewId).toBe(EARLIER_TASKS_ID);
});

// ── the queue ───────────────────────────────────────────────────────────────

test("no limit is the default, and then nothing waits", async () => {
  const crew = await makeCrew();
  expect(crew.maxParallel).toBeNull();
  const tasks = [await makeTask(crew), await makeTask(crew), await makeTask(crew)];
  for (const t of tasks) expect((await start(t)).runId).toBeString();
  expect(running().sort()).toEqual(tasks.map((t) => t.id).sort());
});

test("with a limit of one, tasks run one after another in the order they were started", async () => {
  process.env.AGETOR_FAKE_CLAUDE_RESOLVE_DELAY_MS = "120";
  const crew = await makeCrew({ maxParallel: 1 });
  const made = [await makeTask(crew, { prompt: "a" }), await makeTask(crew, { prompt: "b" }), await makeTask(crew)];
  const order = [made[2]!, made[0]!, made[1]!];
  const answers = [];
  for (const t of order) answers.push(await start(t));
  expect(answers[0]!.runId).toBeString();
  expect(answers.slice(1)).toEqual([{ queued: true, position: 1 }, { queued: true, position: 2 }]);
  expect(row(order[1]!)).toMatchObject({ column: "ready" });
  // Starting one that waits keeps its place.
  expect(await start(order[1]!)).toEqual({ queued: true, position: 1 });

  // The first one works until it is stopped, however slow the starts are.
  await stop(order[0]!);
  let most = 0;
  await until("the others finished", () => {
    most = Math.max(most, running().length);
    return order.slice(1).every((t) => row(t).column === "review");
  });
  expect(most).toBe(1);
  const runs = order.map((t) => mod.runs.listForTask(t.id));
  expect(runs.map((r) => r.length)).toEqual([1, 1, 1]);
  for (let i = 1; i < 3; i++) expect(runs[i]![0]!.startedAt).toBeGreaterThanOrEqual(runs[i - 1]![0]!.endedAt!);
  for (const t of order) expect(row(t).crewQueuedAt).toBeNull();
});

test("starts at the same moment don't pass the limit", async () => {
  const crew = await makeCrew({ maxParallel: 2 });
  const tasks = [];
  for (let i = 0; i < 6; i++) tasks.push(await makeTask(crew));
  const answers = await Promise.all(tasks.map(start));
  expect(answers.filter((a) => a.runId).length).toBe(2);
  expect(answers.filter((a) => a.queued).map((a) => a.position).sort()).toEqual([1, 2, 3, 4]);
  expect(running().length).toBe(2);
});

test("a waiting task that is taken out, deleted or archived isn't started, and the next one is", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const [first, out, deleted, archived, last] = [
    await makeTask(crew), await makeTask(crew), await makeTask(crew), await makeTask(crew), await makeTask(crew),
  ];
  for (const t of [first, out, deleted, archived, last]) await start(t);
  expect(await ok<{ removed: boolean }>(call("POST", `/tasks/${out.id}/unqueue`, undefined, cliToken))).toEqual({ removed: true });
  expect(await ok<{ removed: boolean }>(call("POST", `/tasks/${out.id}/unqueue`))).toEqual({ removed: false });
  expect(await ok<{ removed: boolean }>(call("POST", `/tasks/${first.id}/unqueue`))).toEqual({ removed: false });
  expect((await call("DELETE", `/tasks/${deleted.id}`)).ok).toBe(true);
  await ok(call("POST", `/tasks/${archived.id}/archive`, { force: true }));
  await stop(first);
  await until("the last one runs", () => row(last).column === "running");
  for (const t of [out, archived]) expect(mod.runs.listForTask(t.id)).toEqual([]);
  expect(row(out)).toMatchObject({ column: "ready", crewQueuedAt: null });
});

test("a task that can't start leaves with its error and doesn't hold the others", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const [first, broken, last] = [await makeTask(crew), await makeTask(crew), await makeTask(crew)];
  for (const t of [first, broken, last]) await start(t);
  mod.db.run(`UPDATE tasks SET agent = 'no-such-harness' WHERE id = ?`, [broken.id]);
  await stop(first);
  await until("the last one runs", () => row(last).column === "running");
  expect(row(broken).crewQueuedAt).toBeNull();
  expect(row(broken).crewStartError).toContain("no-such-harness");
  // Waiting again forgets the old error.
  await start(broken);
  expect(row(broken)).toMatchObject({ crewStartError: null, column: "ready" });
});

test("a finished pipeline is not restarted while the project is full", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const agentProfileId = mod.agentProfiles.insert({ name: "Builder", harness: "claude-code", model: "opus-5.5", effort: null, mode: "auto", speed: "off", maxMode: false, instructions: "", skills: [] }).id;
  const { id: pipelineId } = mod.pipelines.insert({ name: "Fix", graph: { steps: [{ id: "s1", name: "Fix", instructions: "", agentProfileId, position: { x: 0, y: 0 } }], edges: [], startStepId: "s1" } as never });
  const [done, busy] = [await makeTask(crew, { pipelineId }), await makeTask(crew)];
  await start(done);
  await ok(call("POST", `/tasks/${done.id}/pipeline/cancel`));
  await until("it stopped", () => row(done).pipelineRun?.status === "cancelled");
  await start(busy);
  const res = await call("POST", `/tasks/${done.id}/pipeline/restart`);
  expect(res.status).toBe(409);
  expect((await res.json()).error).toContain("as many tasks at once as it may, 1.");
  await stop(busy);
  await until("there is room", () => running().length === 0);
  await ok(call("POST", `/tasks/${done.id}/pipeline/restart`));
});

test("a higher limit, and no limit, start what now fits in order", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const tasks = [];
  for (let i = 0; i < 4; i++) tasks.push(await makeTask(crew));
  for (const t of tasks) await start(t);
  await ok(call("PATCH", `/crews/${crew.id}`, { maxParallel: 2 }));
  await until("two run", () => running().length === 2);
  expect(running().sort()).toEqual([tasks[0]!.id, tasks[1]!.id].sort());
  await ok(call("PATCH", `/crews/${crew.id}`, { maxParallel: null }));
  await until("all run", () => running().length === 4);
});

test("only the app sets the limit", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  for (const res of [
    await call("PATCH", `/crews/${crew.id}`, { maxParallel: null }, cliToken),
    await call("POST", "/crews", { name: "Mine", maxParallel: 5 }, cliToken),
  ]) {
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "desktop-only" });
  }
  // The rest of the project stays theirs to change.
  expect((await ok<Crew>(call("PATCH", `/crews/${crew.id}`, { instructions: "x" }, cliToken))).maxParallel).toBe(1);
  for (const bad of [0, -1, 1.5, "2", 101]) expect((await call("PATCH", `/crews/${crew.id}`, { maxParallel: bad })).status).toBe(400);
});

test("a project with a running or waiting task isn't archived", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const task = await makeTask(crew);
  await start(task);
  const res = await call("PATCH", `/crews/${crew.id}`, { archived: true });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "busy" });
  await stop(task);
  await until("it stopped", () => row(task).column !== "running");
  expect((await ok<Crew>(call("PATCH", `/crews/${crew.id}`, { archived: true }))).archivedAt).toBeNumber();
});

test("a task without a project goes to Earlier tasks, from any folder", async () => {
  const earlier = () => ok<Crew>(call("GET", `/crews/${EARLIER_TASKS_ID}`));
  expect((await makeTask(null)).crewId).toBe(EARLIER_TASKS_ID);
  expect(await earlier()).toMatchObject({ name: EARLIER_TASKS_NAME, folders: [{ path: SHOP, base: null }], follow: "off", leadOff: false });
  // Naming it is the same, and it comes back from Archived.
  await ok(call("PATCH", `/crews/${EARLIER_TASKS_ID}`, { archived: true }));
  await makeTask(null, { crewId: EARLIER_TASKS_ID, workdir: OTHER });
  expect(await earlier()).toMatchObject({ archivedAt: null, folders: [{ path: SHOP }, { path: OTHER }] });
  // It is there to stay, under its name, after the others.
  expect((await call("DELETE", `/crews/${EARLIER_TASKS_ID}`)).status).toBe(409);
  expect((await call("PATCH", `/crews/${EARLIER_TASKS_ID}`, { name: "Mine" })).status).toBe(409);
  await makeCrew({ name: "Zoo" });
  expect((await ok<Crew[]>(call("GET", "/crews"))).map((c) => c.name)).toEqual(["Zoo", EARLIER_TASKS_NAME]);
});

test("Settings says whether it starts with its orchestrator, as for any new project", async () => {
  mod.preferences.set("newProjectOrchestrator", "off");
  try {
    await makeTask(null);
    expect((await ok<Crew>(call("GET", `/crews/${EARLIER_TASKS_ID}`))).leadOff).toBe(true);
  } finally {
    mod.preferences.delete("newProjectOrchestrator");
  }
});

test("tasks of another project, or of none, don't take a place", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const other = await makeCrew({ name: "Other", maxParallel: 1 });
  for (const t of [await makeTask(other), await makeTask(null), await makeTask(crew)]) expect((await start(t)).runId).toBeString();
  expect((await call("POST", "/crews", { name: EARLIER_TASKS_NAME })).status).toBe(400);
});

test("a new process picks the line up in the same order", async () => {
  const crew = await makeCrew({ maxParallel: 1 });
  const tasks = [await makeTask(crew), await makeTask(crew), await makeTask(crew)];
  for (const t of [tasks[0]!, tasks[2]!, tasks[1]!]) await start(t);
  queue.__resetCrewQueueForTest();
  await stop(tasks[0]!);
  await until("it stopped", () => running().length === 0);
  await Bun.sleep(50);
  expect(running()).toEqual([]);
  await queue.initCrewQueue();
  await until("the first in line runs", () => running().length === 1);
  expect(running()).toEqual([tasks[2]!.id]);
  await stop(tasks[2]!);
  await until("the second runs", () => running()[0] === tasks[1]!.id);
});

// ── moving a task to another project ────────────────────────────────────────

const move = (t: Task, to: string, token = appToken) => call("PUT", `/tasks/${t.id}/project`, { crewId: to }, token);
const moved = (t: Task, to: string) => ok<{ task: Task; addedFolders: string[] }>(move(t, to));

test("the command line moves no task", async () => {
  const from = await makeCrew();
  const task = await makeTask(from, { prompt: "hi" });
  expect((await move(task, (await makeCrew({ name: "Backend" })).id, cliToken)).status).toBe(403);
  expect(row(task).crewId).toBe(from.id);
});

test("a task moves with its worktree and runs, and its folder comes along when the project lacks it", async () => {
  const from = await makeCrew();
  const to = await makeCrew({ name: "Backend", folders: [{ path: API, base: "main" }] });
  const task = await makeTask(from, { isolation: "worktree", prompt: "hi" });
  await start(task);
  await until("it is done", () => row(task).column === "review");
  const before = row(task);
  const answer = await moved(task, to.id);
  expect(answer.addedFolders).toEqual([SHOP]);
  expect(answer.task).toEqual({ ...before, crewId: to.id });
  expect(mod.runs.listForTask(task.id)).toHaveLength(1);
  expect((await ok<Crew>(call("GET", `/crews/${to.id}`))).folders).toEqual([{ path: API, base: "main" }, { path: SHOP, base: null }]);
  // The project it left keeps its folders, and going back adds none.
  expect(await moved(task, from.id)).toMatchObject({ addedFolders: [], task: { crewId: from.id } });
  // Where it is already is no move.
  expect(await moved(task, from.id)).toMatchObject({ addedFolders: [], task: { crewId: from.id } });
});

test("a task on two repositories brings those that are missing, and one from a folder inside brings none", async () => {
  const from = await makeCrew();
  const to = await makeCrew({ name: "Backend", folders: [{ path: API }] });
  const both = await makeTask(from, { workdir: undefined, isolation: "worktree", repositories: [{ path: SHOP }, { path: API }] });
  expect((await moved(both, to.id)).addedFolders).toEqual([SHOP]);
  const inside = await makeTask(from);
  mod.db.run(`UPDATE tasks SET workdir = ? WHERE id = ?`, [path.join(API, "src"), inside.id]);
  expect((await moved(inside, to.id)).addedFolders).toEqual([]);
});

test("where a task can't move to is refused, and only the app moves one", async () => {
  const from = await makeCrew();
  const task = await makeTask(from);
  const old = await makeCrew({ name: "Old", folders: [] });
  await ok(call("PATCH", `/crews/${old.id}`, { archived: true }));
  const full = await makeCrew({ name: "Full", folders: [] });
  for (let i = 0; i < CREW_LIMITS.folders; i++) mod.db.run(`INSERT INTO crew_folders (crew_id, path, base, pos) VALUES (?, ?, NULL, ?)`, [full.id, `/f/${i}`, i]);
  const lead = await ok<Task>(call("POST", `/crews/${from.id}/lead`, {}));
  const refusals: [Promise<Response>, number, string | undefined][] = [
    [move(task, "nope"), 404, "not-found"],
    [move({ id: "nope" } as Task, from.id), 404, "not-found"],
    [move(task, ""), 400, undefined],
    [move(task, old.id), 409, "archived"],
    [move(task, full.id), 409, "full"],
    [move(lead, full.id), 409, "crew-lead"],
    [move(task, full.id, cliToken), 403, "desktop-only"],
  ];
  for (const [asked, status, code] of refusals) {
    const res = await asked;
    expect([res.status, ((await res.json()) as { code?: string }).code]).toEqual([status, code]);
  }
  expect(row(task).crewId).toBe(from.id);
});

test("a task that waits goes on waiting in the other project's line, by when it got in line", async () => {
  const from = await makeCrew({ maxParallel: 1 });
  const to = await makeCrew({ name: "Backend", maxParallel: 1 });
  const [works, waits] = [await makeTask(from), await makeTask(from)];
  const [busy, later] = [await makeTask(to), await makeTask(to)];
  for (const t of [works, waits, busy, later]) await start(t);
  const { crewQueuedAt } = row(waits);
  expect((await moved(waits, to.id)).task).toMatchObject({ column: "ready", crewQueuedAt });
  await stop(works);
  await Bun.sleep(100);
  expect(row(waits).column).toBe("ready");
  await stop(busy);
  await until("it runs there", () => row(waits).column === "running");
  expect(row(later).column).toBe("ready");
  // Where there is no limit, one that waits starts at once.
  const open = await makeCrew({ name: "Open" });
  await moved(later, open.id);
  await until("it runs at once", () => row(later).column === "running");
});

test("a task at work takes its place along: the next one starts where it was", async () => {
  const from = await makeCrew({ maxParallel: 1 });
  const to = await makeCrew({ name: "Backend", maxParallel: 1 });
  const [works, next, there] = [await makeTask(from), await makeTask(from), await makeTask(to)];
  await start(works);
  await start(next);
  const { runId } = row(works);
  await moved(works, to.id);
  expect(row(works)).toMatchObject({ column: "running", runId });
  await until("the next one runs", () => row(next).column === "running");
  expect(await start(there)).toMatchObject({ queued: true, position: 1 });
});

test("a start that waited for the line while its task moved waits in the new one", async () => {
  const from = await makeCrew();
  const to = await makeCrew({ name: "Backend", maxParallel: 1 });
  const [busy, task] = [await makeTask(to), await makeTask(from)];
  await start(busy);
  let free!: () => void;
  const held = queue.withCrewLock(from.id, () => new Promise<void>((resolve) => { free = resolve; }));
  const moving = moved(task, to.id);
  await Bun.sleep(30);
  const starting = start(task);
  await Bun.sleep(30);
  free();
  await held;
  await moving;
  expect(await starting).toMatchObject({ queued: true, position: 1 });
  await stop(busy);
  await until("it runs", () => row(task).column === "running");
});
