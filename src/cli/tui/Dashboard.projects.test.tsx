import { afterEach, expect, test } from "bun:test";
import { render as inkRender } from "ink-testing-library";
import { Dashboard, dashboardRows } from "./Dashboard.tsx";
import { crewForDir, openCrews } from "./useCrews.ts";
import { toastFor } from "./useGlobalEvents.ts";
import type { AgetorClient, CoreInfo } from "../api-client.ts";
import type { Task } from "../../shared/types.ts";
import { type Crew, EARLIER_TASKS_ID } from "../../shared/crew.ts";

// One project at a time in the terminal app (docs/architecture/crews.md#the-terminal-app).

const core = { kind: "cli-daemon", port: 4317, token: "x", version: "0", pid: 1, startedAt: 0 } as unknown as CoreInfo;
const ENTER = "\r";
const TAB = "\t";
const SHIFT_TAB = "\u001b[Z";
const DOWN = "\u001b[B";

function crew(over: Partial<Crew> & { id: string }): Crew {
  return { name: over.id, folders: [{ path: `/src/${over.id}` }], leadOff: false, archivedAt: null, ...over } as unknown as Crew;
}
function task(over: Partial<Task>): Task {
  return { id: "t", title: "T", column: "backlog", runId: null, pendingInteractionCount: 0, archivedAt: null, hasOpenableRun: false, ...over } as unknown as Task;
}

const wait = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const flat = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ");
let unmount: (() => void) | null = null;
afterEach(() => {
  unmount?.();
  unmount = null;
});

/** The dashboard over these projects and tasks, and what it sent. */
async function open(crews: Crew[] | null, tasks: Task[]) {
  const said: { crewId: string; text: string }[] = [];
  const inputs: string[] = [];
  const client = {
    listTasks: async () => tasks,
    listTaskDelta: async () => tasks,
    listCrews: async () => {
      if (!crews) throw new Error("404");
      return crews;
    },
    getRuns: async () => [],
    getTask: async (id: string) => tasks.find((t) => t.id === id) ?? task({ id }),
    listProjectFiles: async () => ({ files: ["README.md"], truncated: false }),
    sendInput: async (_id: string, text: string) => {
      inputs.push(text);
      return { delivered: true };
    },
    sendCrewMessage: async (crewId: string, text: string) => {
      said.push({ crewId, text });
      return { taskId: "lead", runId: "run" };
    },
  } as unknown as AgetorClient;
  const app = inkRender(<Dashboard client={client} core={core} dataDir="/nonexistent-agetor-test" />);
  unmount = app.unmount;
  const shows = async (text: string, ms = 5000): Promise<string> => {
    const end = Date.now() + ms;
    while (!flat(app.lastFrame()).includes(text) && Date.now() < end) await wait(10);
    const frame = flat(app.lastFrame());
    expect(frame).toContain(text);
    return frame;
  };
  const press = async (keys: string): Promise<void> => {
    app.stdin.write(keys);
    await wait();
  };
  return { shows, press, said, inputs };
}

const shop = crew({ id: "shop", name: "Shop" });
const blog = crew({ id: "blog", name: "Blog" });
const earlier = crew({ id: EARLIER_TASKS_ID, name: "Earlier tasks", folders: [] });

test("it shows one project, and tab goes through the others", async () => {
  const { shows, press } = await open([earlier, shop, blog], [
    task({ id: "a", title: "Cart total", crewId: "shop" }),
    task({ id: "b", title: "New post", crewId: "blog" }),
    task({ id: "c", title: "Old thing", crewId: null }),
  ]);
  const first = await shows("Cart total");
  expect(first).toContain("Shop 1/3 (tab)");
  expect(first).toContain("1 task");
  expect(first).toContain("Orchestrator");
  expect(first).not.toContain("New post");
  expect(first).not.toContain("Old thing");
  await press(TAB);
  expect(await shows("New post")).not.toContain("Cart total");
  await press(TAB);
  // A task that names no project is one of Earlier tasks, which comes last.
  expect(await shows("Old thing")).toContain("Earlier tasks 3/3");
  await press(TAB);
  await shows("Cart total");
  await press(SHIFT_TAB);
  await shows("Old thing");
});

test("a message to the orchestrator goes to the project, before there is a conversation", async () => {
  const { shows, press, said } = await open([shop], [task({ id: "a", title: "Cart total", crewId: "shop" })]);
  await shows("say what you want done");
  await press("m");
  await shows("→ Shop");
  await press("Fix the cart");
  await press(ENTER);
  await shows("→ sent");
  expect(said).toEqual([{ crewId: "shop", text: "Fix the cart" }]);
});

test("o writes to the orchestrator from any row", async () => {
  const { shows, press, said, inputs } = await open([shop], [
    task({ id: "a", title: "Cart total", crewId: "shop", runId: "r", column: "review" }),
    task({ id: "lead", title: "Shop", crewLeadOf: "shop", runId: "l", column: "review" }),
  ]);
  await shows("Cart total");
  await press(DOWN);
  await press("o");
  await shows("→ Shop");
  await press("How is it going");
  await press(ENTER);
  await shows("→ sent");
  expect(said).toEqual([{ crewId: "shop", text: "How is it going" }]);
  expect(inputs).toEqual([]);
});

test("a question of the orchestrator is answered before the next message", async () => {
  const { shows, press } = await open([shop], [
    task({ id: "lead", title: "Shop", crewLeadOf: "shop", runId: "l", column: "running", pendingInteractionCount: 1 }),
  ]);
  await shows("Orchestrator !1");
  await press("m");
  await shows("answer it first (g)");
});

test("a project without its orchestrator has only its tasks", async () => {
  const { shows, press } = await open([crew({ id: "shop", name: "Shop", leadOff: true })], [task({ id: "a", title: "Cart total", crewId: "shop" })]);
  expect(await shows("Cart total")).not.toContain("Orchestrator");
  await press("o");
  await shows("no orchestrator here");
});

test("what waits in another project is counted beside the tasks", async () => {
  const { shows } = await open([shop, blog], [
    task({ id: "a", title: "Cart total", crewId: "shop", pendingInteractionCount: 1 }),
    task({ id: "b", title: "New post", crewId: "blog", pendingInteractionCount: 1 }),
    task({ id: "lead", title: "Blog", crewLeadOf: "blog", pendingInteractionCount: 1 }),
  ]);
  await shows("2 wait in other projects");
});

test("without projects, or with an older core, every task is listed", async () => {
  const tasks = [task({ id: "a", title: "Cart total", crewId: "shop" }), task({ id: "c", title: "Old thing" })];
  const older = await open(null, tasks);
  const frame = await older.shows("Old thing");
  expect(frame).toContain("Cart total");
  expect(frame).not.toContain("Orchestrator");
  unmount?.();
  const none = await open([], []);
  await none.shows("no projects");
});

test("dashboardRows keeps to one project and never lists an orchestrator", () => {
  const tasks = [
    task({ id: "a", crewId: "shop" }),
    task({ id: "b", crewId: "blog" }),
    task({ id: "c" }),
    task({ id: "lead", crewLeadOf: "shop" }),
  ];
  const ids = (crewId?: string | null) => dashboardRows(tasks, new Set(), crewId).map((r) => r.task.id).sort();
  expect(ids()).toEqual(["a", "b", "c"]);
  expect(ids("shop")).toEqual(["a"]);
  expect(ids(EARLIER_TASKS_ID)).toEqual(["c"]);
});

test("the first project is the one of the folder it was started in", () => {
  expect(openCrews([earlier, shop, crew({ id: "gone", archivedAt: 1 })]).map((c) => c.id)).toEqual(["shop", EARLIER_TASKS_ID]);
  expect(crewForDir([shop, blog], "/src/blog/posts")?.id).toBe("blog");
  expect(crewForDir([shop, blog], "/src/blogs")?.id).toBe("shop");
  expect(crewForDir([], "/src/blog")).toBeUndefined();
});

test("an orchestrator's turn is a reply, with the project's name", () => {
  const names = new Map([["lead", "Shop"]]);
  const run = { kind: "run-status", taskId: "lead", runId: "r", ts: 1 } as const;
  expect(toastFor({ ...run, status: "succeeded" }, undefined, names)?.text).toBe("◆ New reply · Shop");
  expect(toastFor({ ...run, status: "failed" }, undefined, names)?.color).toBe("red");
  expect(toastFor({ ...run, status: "cancelled" }, undefined, names)).toBeNull();
  expect(toastFor({ kind: "column", taskId: "lead", runId: "r", column: "blocked", prev: "running", ts: 1 }, undefined, names)?.text).toContain("Shop");
});
