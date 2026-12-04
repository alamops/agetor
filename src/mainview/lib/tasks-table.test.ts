import { describe, expect, test } from "bun:test";
import { makeTask } from "../../cli/test-fixtures.ts";
import { DEFAULT_TASKS_QUERY, nextSort, projectLabel, relativeTime, tasksTableRows } from "./tasks-table.ts";
import { DEFAULT_NAV_TAB, NAV_TAB_KEY, readNavTab, writeNavTab } from "./nav-tab.ts";

const tasks = [
  makeTask({ id: "a", title: "Bravo", column: "running", updatedAt: 3, createdAt: 1 }),
  makeTask({ id: "b", title: "alpha", column: "backlog", updatedAt: 5, createdAt: 2 }),
  makeTask({ id: "c", title: "Charlie", column: "done", updatedAt: 1, createdAt: 3, archivedAt: 9 }),
  makeTask({ id: "chat", title: "A chat", homeChat: true, updatedAt: 9 }),
  makeTask({ id: "step", title: "A step", pipelineParentId: "a", updatedAt: 8 }),
];

describe("tasksTableRows", () => {
  test("hides chats, pipeline steps and archived tasks; newest first by default", () => {
    expect(tasksTableRows(tasks, DEFAULT_TASKS_QUERY).map((t) => t.id)).toEqual(["b", "a"]);
  });

  test("shows archived tasks on request", () => {
    expect(tasksTableRows(tasks, { ...DEFAULT_TASKS_QUERY, showArchived: true }).map((t) => t.id)).toEqual(["b", "a", "c"]);
  });

  test("filters by status and by text", () => {
    expect(tasksTableRows(tasks, { ...DEFAULT_TASKS_QUERY, statuses: ["running"] }).map((t) => t.id)).toEqual(["a"]);
    expect(tasksTableRows(tasks, { ...DEFAULT_TASKS_QUERY, text: "  ALPHA " }).map((t) => t.id)).toEqual(["b"]);
  });

  test("sorts by title case-insensitively and by status in board order", () => {
    const all = { ...DEFAULT_TASKS_QUERY, showArchived: true };
    expect(tasksTableRows(tasks, { ...all, sort: "title", dir: "asc" }).map((t) => t.id)).toEqual(["b", "a", "c"]);
    expect(tasksTableRows(tasks, { ...all, sort: "status", dir: "asc" }).map((t) => t.id)).toEqual(["b", "a", "c"]);
  });
});

describe("nextSort", () => {
  test("the same column flips; a new date column starts descending, a text one ascending", () => {
    expect(nextSort(DEFAULT_TASKS_QUERY, "updated")).toEqual({ sort: "updated", dir: "asc" });
    expect(nextSort(DEFAULT_TASKS_QUERY, "title")).toEqual({ sort: "title", dir: "asc" });
    expect(nextSort({ ...DEFAULT_TASKS_QUERY, sort: "title" }, "created")).toEqual({ sort: "created", dir: "desc" });
  });
});

describe("labels", () => {
  test("project is the workdir's last segment, or a multi task's repository names", () => {
    expect(projectLabel({ workdir: "/Users/x/code/api/", repositories: [], multiRepo: false })).toBe("api");
    expect(
      projectLabel({
        workdir: "/ws",
        multiRepo: true,
        repositories: [
          { path: "/a/web", name: "web" },
          { path: "/a/api", name: "api" },
        ] as never,
      }),
    ).toBe("web, api");
  });

  test("relative time", () => {
    const now = 10 * 86_400_000;
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe("2d ago");
  });
});

describe("nav tab storage", () => {
  const fake = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
  };

  test("defaults to Home, remembers a valid tab, ignores junk", () => {
    const s = fake();
    expect(readNavTab(s)).toBe(DEFAULT_NAV_TAB);
    writeNavTab("kanban", s);
    expect(readNavTab(s)).toBe("kanban");
    s.m.set(NAV_TAB_KEY, "pipelines");
    expect(readNavTab(s)).toBe("home");
  });

  test("throwing or missing storage falls back to Home", () => {
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    };
    expect(readNavTab(throwing)).toBe("home");
    expect(() => writeNavTab("tasks", throwing)).not.toThrow();
    expect(readNavTab(null)).toBe("home");
  });
});
