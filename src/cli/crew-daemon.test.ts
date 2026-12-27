// POSIX-only test suite (shell stubs, POSIX paths).
const AGETOR_WINDOWS_SKIP = process.platform === "win32";

// `agetor projects`, `agetor folders` and a project's tasks from the command
// line (docs/architecture/crews.md#the-command-line), against an in-process
// `startApiServer()` with the CLI token. Same setup as `bundle-daemon.test.ts`.
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgetorClient } from "./api-client.ts";
import type { Flags } from "./context.ts";
import { rmTestDataDir } from "../bun/test-data-dir.ts";
import { EARLIER_TASKS_ID, type Crew } from "../shared/crew.ts";
import type { Task } from "../shared/types.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-cli-crew-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "4577";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
process.env.AGETOR_CLAUDE_DRIVER = "fake";

import * as realContext from "./context.ts";
import * as realOutput from "./output.ts";

const realContextSnapshot = { ...realContext };
const realOutputSnapshot = { ...realOutput };

let client: AgetorClient;
let lines: string[] = [];
let notes: string[] = [];
let json: unknown[] = [];

if (!AGETOR_WINDOWS_SKIP) {
  void mock.module("./context.ts", () => ({ ...realContextSnapshot, getClient: async () => client }));
  const plain = (s: string) => s;
  void mock.module("./output.ts", () => ({
    ...realOutputSnapshot,
    isTTY: false,
    c: { dim: plain, bold: plain, red: plain, green: plain, yellow: plain, cyan: plain, gray: plain, magenta: plain, blue: plain },
    out: (msg = "") => void lines.push(msg),
    errln: (msg = "") => void notes.push(msg),
    printJson: (data: unknown) => void json.push(data),
  }));
  afterAll(() => {
    void mock.module("./context.ts", () => realContextSnapshot);
    void mock.module("./output.ts", () => realOutputSnapshot);
  });
}

const { cmdProjects, looksLikePath } = await import("./commands/projects.ts");
const { cmdFolders } = await import("./commands/folders.ts");
const { cmdAgentProfile } = await import("./commands/agent-profile.ts");
const { cmdAdd } = await import("./commands/add.ts");
const { cmdCancel, cmdStart } = await import("./commands/lifecycle.ts");
const { cmdShow } = await import("./commands/show.ts");

const flags = (over: Partial<Flags> = {}): Flags => ({ json: false, plain: true, noDaemon: true, ...over });
const words = (line: string) => line.split(" ");

function repo(name: string): string {
  const dir = path.join(realpathSync(DATA_DIR), "code", name);
  mkdirSync(dir, { recursive: true });
  Bun.spawnSync(["git", "init", "-q", "-b", "main", dir]);
  Bun.spawnSync(["git", "-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-q", "-m", "init"]);
  Bun.spawnSync(["git", "-C", dir, "branch", "develop"]);
  return dir;
}

let server: { stop: () => void };
let db: typeof import("../bun/db.ts").db;
let api: string;
let web: string;

if (!AGETOR_WINDOWS_SKIP) beforeAll(async () => {
  ({ db } = await import("../bun/db.ts"));
  const { startApiServer } = await import("../bun/server.ts");
  const { CLI_TOKEN } = await import("../bun/api-config.ts");
  const { AgetorClient: RealAgetorClient } = await import("./api-client.ts");
  server = startApiServer() as unknown as { stop: () => void };
  client = new RealAgetorClient({ port: 4577, token: CLI_TOKEN });
  api = repo("api");
  web = repo("web");
});

if (!AGETOR_WINDOWS_SKIP) afterAll(async () => {
  for (const crew of await client.listCrews()) if (crew.id !== EARLIER_TASKS_ID) await client.deleteCrew(crew.id);
  for (const task of await client.listTasks()) await client.deleteTask(task.id).catch(() => {});
  server?.stop?.();
  rmTestDataDir(DATA_DIR);
});

beforeEach(async () => {
  lines = [];
  notes = [];
  json = [];
  if (AGETOR_WINDOWS_SKIP) return;
  for (const crew of await client.listCrews()) if (crew.id !== EARLIER_TASKS_ID) await client.deleteCrew(crew.id);
  // Nobody can delete it, so it goes by hand.
  (await import("../bun/db.ts")).db.run(`DELETE FROM crews WHERE id = ?`, [EARLIER_TASKS_ID]);
  for (const dir of [api, web]) await client.addProject(dir);
});

async function addTask(...args: string[]): Promise<Task> {
  json = [];
  await cmdAdd(["--title", "T", "--prompt", "do it", "--agent", "claude-code", ...args], flags({ json: true }));
  return (json[0] as { task: Task }).task;
}

test("an argument is a path only when it is written like one", () => {
  for (const arg of [".", "..", "./shop", "~", "~/shop", path.resolve("shop")]) expect(looksLikePath(arg)).toBe(true);
  for (const arg of ["shop", "Web shop", "api/web that does not exist", ".net"]) expect(looksLikePath(arg)).toBe(false);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a project named like a folder that is here says how it gets that folder", async () => {
  mkdirSync("src", { recursive: true });
  await cmdProjects(["add", "src"], flags());
  expect(lines.join("\n")).toContain(`--folder .${path.sep}src`);
  lines = [];
  await cmdProjects(["add", "nothing-here"], flags());
  expect(lines.join("\n")).toContain("--folder <path>");
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a project is created, shown, changed, archived and deleted from the command line", async () => {
  await cmdAgentProfile(["add", "Reviewer", "--harness", "claude-code", "--model", "opus-5.5", "--purpose", "Reviews changes"], flags());
  await cmdProjects(["add", "Shop", "--folder", `${api}=develop`, "--folder", web, "--skill", "/release", "--profile", "reviewer", "--instructions", "Small steps."], flags());
  expect(lines.join("\n")).toContain("created project Shop");
  let [crew] = await client.listCrews();
  expect(crew!.folders).toEqual([{ path: api, base: "develop" }, { path: web, base: null }]);
  expect(crew!.skills).toEqual(["release"]);
  expect(crew!.agents).toHaveLength(1);

  lines = [];
  await cmdProjects(["show", crew!.id.slice(0, 8)], flags());
  const shown = lines.join("\n");
  for (const part of ["Small steps.", `${api} from develop`, "Reviewer: Reviews changes", "tasks at once: no limit"]) expect(shown).toContain(part);

  // Adding again keeps the branch, and --no- takes out.
  await cmdProjects(["edit", "shop", "--name", "Store", "--folder", api, "--no-folder", web, "--no-skill", "release", "--no-profile", "Reviewer"], flags());
  [crew] = await client.listCrews();
  expect(crew).toMatchObject({ name: "Store", folders: [{ path: api, base: "develop" }], skills: [], agents: [], instructions: "Small steps." });
  await expect(cmdProjects(["edit", "store", "--no-folder", web], flags())).rejects.toThrow(/not in this project/);
  await expect(cmdProjects(["edit", "store", "--agent", "x"], flags())).rejects.toThrow(/usage: agetor projects edit/);
  await expect(cmdProjects(["show", "nope"], flags())).rejects.toThrow(/projects: Store/);

  await cmdProjects(["archive", "store"], flags());
  lines = [];
  await cmdProjects(["ls"], flags());
  expect(lines.join("\n")).toContain("no projects yet");
  await cmdProjects(["ls", "--all"], flags());
  expect(lines.join("\n")).toContain("Store (archived)");
  await cmdProjects(["unarchive", "store"], flags());

  lines = [];
  await cmdProjects(["rm", "store"], flags());
  expect(lines.join("\n")).toContain("refusing to delete without --yes");
  process.exitCode = 0;
  expect(await client.listCrews()).toHaveLength(1);
  await cmdProjects(["rm", "store", "--yes"], flags());
  expect(await client.listCrews()).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the old 'projects' spellings still reach the folders, except the one that would delete", async () => {
  await cmdFolders(["rm", web], flags());
  await cmdProjects(["add", web], flags());
  expect(notes.join("\n")).toContain("agetor folders add");
  expect((await client.listProjects()).map((p) => p.path)).toContain(web);
  await cmdProjects(["branches", web], flags());
  expect(lines.join("\n")).toContain("develop");
  await expect(cmdProjects(["rm", web], flags())).rejects.toThrow(/agetor folders rm/);
  expect((await client.listProjects()).map((p) => p.path)).toContain(web);
  expect(await client.listCrews()).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a new task goes to its project", async () => {
  await cmdProjects(["add", "Shop", "--folder", `${api}=develop`, "--folder", web], flags());
  const shop = (await client.listCrews())[0]!;

  // The only project that has the folder, and the project's branch.
  const found = await addTask("--workdir", api);
  expect(found).toMatchObject({ crewId: shop.id, baseBranch: "develop" });
  expect((await addTask("--workdir", api, "--no-project")).crewId).toBe(EARLIER_TASKS_ID);
  expect((await addTask("--repo", api, "--repo", web, "--project", "shop")).repositories?.map((r) => r.path)).toEqual([api, web]);

  // No folder named, and the command doesn't run in one of them.
  await expect(addTask("--project", "shop")).rejects.toThrow(/several folders/);
  // As when a script's variable is empty: that is not `--no-project`.
  await expect(addTask("--project", "", "--workdir", web)).rejects.toThrow(/unknown project/);
  await cmdProjects(["edit", "shop", "--no-folder", web], flags());
  expect((await addTask("--project", "shop")).workdir).toBe(api);
  await expect(addTask("--project", "shop", "--workdir", web)).rejects.toThrow(web);

  // Two projects have it: Earlier tasks rather than a guess.
  await cmdProjects(["add", "Other", "--folder", api], flags());
  expect((await addTask("--workdir", api)).crewId).toBe(EARLIER_TASKS_ID);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a start over the limit says it waits, and cancel leaves the line", async () => {
  await cmdProjects(["add", "Shop", "--folder", api], flags());
  const shop: Crew = (await client.listCrews())[0]!;
  // A place that is taken: a running task of the project. The limit is set in the app only.
  const busy = await addTask("--project", "shop");
  db.run(`UPDATE tasks SET "column" = 'running' WHERE id = ?`, [busy.id]);
  db.run(`UPDATE crews SET max_parallel = 1 WHERE id = ?`, [shop.id]);
  await expect(cmdProjects(words("edit shop --max 3"), flags())).rejects.toThrow(/usage/);

  lines = [];
  await cmdAdd(["--title", "Second", "--prompt", "x", "--project", "shop", "--start"], flags());
  expect(lines.join("\n")).toContain("next in line");
  const waiting = (await client.listTasks()).find((t) => t.title === "Second")!;
  expect(waiting.crewQueuedAt).not.toBeNull();

  lines = [];
  await cmdShow([waiting.id], flags());
  expect(lines.join("\n")).toMatch(/Shop\s+waiting for a free place/);

  lines = [];
  await cmdStart([waiting.id], flags());
  expect(lines.join("\n")).toContain("next in line");
  await cmdCancel([waiting.id], flags());
  expect(lines.join("\n")).toContain("no longer waits");
  expect((await client.getTask(waiting.id)).crewQueuedAt).toBeNull();
  db.run(`UPDATE tasks SET "column" = 'ready' WHERE id = ?`, [busy.id]);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a project's orchestrator is written to and read from the command line", async () => {
  await cmdProjects(["add", "Shop", "--folder", api], flags());
  await expect(cmdProjects(["chat", "shop"], flags())).rejects.toThrow(/nothing was said in "Shop" yet/);
  await expect(cmdProjects(["say", "shop"], flags())).rejects.toThrow(/usage: agetor projects say/);

  await cmdProjects(["say", "shop", "How", "is", "it", "going?"], flags({ json: true }));
  const sent = json.at(-1) as { taskId: string };
  const [crew] = await client.listCrews();
  const lead = await client.getTask(sent.taskId);
  expect(lead).toMatchObject({ crewLeadOf: crew!.id, prompt: "How is it going?" });

  lines = [];
  await cmdProjects(["say", "shop", "And", "the", "tests?"], flags());
  expect(lines[0]).toContain("sent to the orchestrator of Shop");
  expect(lines[1]).toContain(`agetor projects chat ${crew!.id.slice(0, 8)}`);
  // The same task goes on, and it is in no list of tasks.
  expect((await client.listTasks()).filter((t) => t.crewLeadOf === crew!.id)).toHaveLength(1);

  await cmdProjects(["say", "shop", '__agetor_fake_claude_tool__[ask_question:{"questions":[{"question":"Which one?"}]}]'], flags());
  while ((await client.pendingInteractions(lead.id)).length === 0) await Bun.sleep(20);
  lines = [];
  await cmdProjects(["chat", "shop", "--no-follow"], flags());
  expect(lines.at(-1)).toContain(`it asked you something: agetor projects answer ${crew!.id.slice(0, 8)}`);
  await cmdProjects(["answer", "shop", "--skip"], flags());
  expect(await client.pendingInteractions(lead.id)).toHaveLength(0);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("the harness, model and effort of an orchestrator are shown and changed", async () => {
  await client.createCrew({ name: "Atelier", folders: [] });
  await expect(cmdProjects(["lead", "atelier"], flags())).rejects.toThrow(/nothing was said in "Atelier" yet/);
  await cmdProjects(["lead", "atelier", "--model", "opus-5.5", "--effort", "low"], flags());
  expect(lines.at(-1)).toBe("✓ claude-code · opus-5.5 · low");
  await cmdProjects(["lead", "atelier"], flags({ json: true }));
  expect(json.at(-1)).toEqual({ agent: "claude-code", model: "opus-5.5", effort: "low", next: null });
  await expect(cmdProjects(["lead", "atelier", "--mode", "auto"], flags())).rejects.toThrow(/usage: agetor projects lead/);
  await expect(cmdProjects(["lead", "atelier", "--agent", "nope"], flags())).rejects.toThrow(/unknown harness "nope"/);
});

test.skipIf(AGETOR_WINDOWS_SKIP)("a project's notes are listed, added, changed and taken away", async () => {
  const crew = await client.createCrew({ name: "Notebook", folders: [] });
  await cmdProjects(["notes", "notebook"], flags());
  expect(lines.at(-1)).toContain("no notes yet");
  await cmdProjects(["notes", "notebook", "add", "Prices", "are", "in", "cents."], flags({ json: true }));
  const { id } = json.at(-1) as { id: string };
  await cmdProjects(["notes", "notebook", "edit", id, "Prices", "are", "in", "euro", "cents."], flags());
  await cmdProjects(["show", "notebook"], flags());
  expect(lines.join("\n")).toContain("Prices are in euro cents.");
  await expect(cmdProjects(["notes", "notebook", "rm", "nope"], flags())).rejects.toThrow(/is no note of "Notebook"/);
  await expect(cmdProjects(["notes", "notebook", "add"], flags())).rejects.toThrow(/usage: agetor projects notes/);
  await cmdProjects(["notes", "notebook", "rm", id], flags());
  expect((await client.listCrews()).find((c) => c.id === crew.id)!.notes).toEqual([]);
});

test("how far the orchestrator goes by itself: shown, taken back and stopped from the command line, never allowed more", async () => {
  await cmdProjects(["add", "Pace", "--folder", api, "--autonomy", "propose"], flags());
  const crew = (await client.listCrews()).find((c) => c.name === "Pace")!;
  expect(crew.autonomy).toBe("propose");
  await expect(cmdProjects(["edit", "pace", "--autonomy", "run"], flags())).rejects.toThrow(/app/);
  await expect(cmdProjects(["edit", "pace", "--autonomy", "always"], flags())).rejects.toThrow(/usage: agetor projects edit/);

  lines = [];
  await cmdProjects(["stop", "pace"], flags());
  await cmdProjects(["show", "pace"], flags());
  const shown = lines.join("\n");
  for (const part of ["stopped 0 tasks of Pace", "wait for you to start them", "its orchestrator waits for you to write to it"]) expect(shown).toContain(part);
});
