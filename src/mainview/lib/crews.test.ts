import { describe, expect, test } from "bun:test";
import type { Crew, CrewPatch } from "../../shared/crew.ts";
import type { AgentProfile, Harness, Pipeline, Task } from "../../shared/types.ts";
import { agentStops, crewActivity, crewCopy, crewFolderChoices, crewToOpen, leadDecides, listedFirst, openActions, pipelineStops, queuePlaces, remainingPatch, sendablePatch, startSelection } from "./crews.ts";

const task = (over: Partial<Task>): Task => ({ id: "t", column: "ready", pendingInteractionCount: 0, archivedAt: null, ...over }) as Task;
const harness = (over: Partial<Harness> = {}): Harness => ({ id: "claude-code", kind: "claude-code", label: "Claude Code", enabled: true, ...over }) as Harness;
const profile = (over: Partial<AgentProfile> = {}): AgentProfile => ({ id: "a", name: "Builder", harness: "claude-code", mode: null, ...over }) as AgentProfile;

describe("the Setup tab's saves", () => {
  test("an empty name waits, and holds nothing else back", () => {
    expect(sendablePatch({ name: "  ", instructions: "x" })).toEqual({ instructions: "x" });
    expect(sendablePatch({ name: "Shop" })).toEqual({ name: "Shop" });
    expect(sendablePatch({ name: "" })).toEqual({});
  });

  test("what was typed during a save stays to be saved", () => {
    const sent: CrewPatch = { name: "Sh", instructions: "x" };
    expect(remainingPatch({ name: "Shop", instructions: "x" }, sent, true)).toEqual({ name: "Shop" });
  });

  test("a refused list goes back to what is saved; refused text stays", () => {
    const folders = [{ path: "/gone" }];
    const sent: CrewPatch = { name: "Taken", folders };
    expect(remainingPatch({ name: "Taken", folders }, sent, false)).toEqual({ name: "Taken" });
  });
});

test("a duplicate has the setup and settings under a free name, and nothing that happened in the project", () => {
  const kept = { instructions: "Small steps.", folders: [{ path: "/shop", base: "release" }], pipelines: [{ pipelineId: "p", purpose: null, leadReviews: true }], leadOff: true, maxParallel: 2, git: { read: "off" }, follow: "tell" };
  const left = { id: "c", notes: [{}], leadNext: {}, leadStarts: 3, pausedAt: 1, outside: [{}], actions: [{}], trustedAuthors: [{}], createdAt: 1, updatedAt: 1, archivedAt: 1 };
  const crew = { ...kept, ...left, name: "Shop" } as unknown as Crew;
  expect(crewCopy(crew, ["Shop"])).toEqual({ ...kept, name: "Shop (copy)" } as never);
  expect(crewCopy(crew, ["Shop", "shop (COPY)"]).name).toBe("Shop (copy 2)");
});

test("the project to open is the last one, else the first that isn't archived", () => {
  const list = [{ id: "old", archivedAt: 1 }, { id: "a", archivedAt: null }, { id: "earlier-tasks", archivedAt: null }] as Crew[];
  expect(crewToOpen(list, "earlier-tasks")?.id).toBe("earlier-tasks");
  expect(crewToOpen(list, "old")?.id).toBe("old");
  expect(crewToOpen(list, "gone")?.id).toBe("a");
  expect(crewToOpen(list, undefined)?.id).toBe("a");
  expect(crewToOpen([], undefined)).toBeNull();
});

describe("crewActivity", () => {
  test("counts per project, leaves out steps and archived tasks, and marks what waits for the person", () => {
    const activity = crewActivity([
      task({ id: "1", crewId: "c", column: "running" }),
      task({ id: "2", crewId: "c", column: "running", pendingInteractionCount: 1 }),
      task({ id: "3", crewId: "c", column: "running", pipelineParentId: "1" }),
      task({ id: "4", crewId: "d", column: "blocked", archivedAt: 1 }),
    ]);
    expect(activity.get("c")).toEqual({ running: 2, attention: true, reply: false });
    expect(activity.has("d")).toBe(false);
  });

  test("an orchestrator is not a running task, but a question of it marks its project", () => {
    const lead = { crewLeadOf: "c", column: "running" } as const;
    expect(crewActivity([task(lead)]).get("c")).toEqual({ running: 0, attention: false, reply: false });
    expect(crewActivity([task({ ...lead, pendingInteractionCount: 1 })]).get("c")).toEqual({ running: 0, attention: true, reply: false });
  });

  test("a review marks its project, unless its orchestrator decides it", () => {
    const waits = task({ crewId: "c", column: "review", pipelineId: "p", pipelineRun: { history: [], humanSteps: [{ stepId: "s", seq: 1 }] } as unknown as Task["pipelineRun"] });
    const lead = task({ id: "lead", crewLeadOf: "c", hasOpenableRun: true });
    const crew = { id: "c", archivedAt: null, leadOff: false, pausedAt: null, outside: [], pipelines: [{ pipelineId: "p", leadReviews: true }] } as unknown as Crew;
    expect(crewActivity([lead, waits], null, [crew]).get("c")?.attention).toBe(false);
    expect(crewActivity([lead, waits], null, [{ ...crew, leadOff: true }]).get("c")?.attention).toBe(true);
    expect(crewActivity([lead, { ...waits, pendingInteractionCount: 1 }], null, [crew]).get("c")?.attention).toBe(true);
  });

  test("an unread reply marks its project, but not while its chat is on the screen", () => {
    const lead = task({ id: "lead", crewLeadOf: "c", unread: true });
    expect(crewActivity([lead]).get("c")?.reply).toBe(true);
    expect(crewActivity([lead], "lead").get("c")?.reply).toBe(false);
    expect(crewActivity([task({ crewId: "c", unread: true })]).get("c")?.reply).toBe(false);
  });
});

test("while the orchestrator is off, only what its tasks ask in Git waits for an OK", () => {
  const actions = [
    { id: "lead's", byLead: true, git: {} }, { id: "message", byLead: true }, { id: "task's", byLead: false, git: {} }, { id: "comments", byLead: false, comments: [] },
  ];
  const ids = (leadOff: boolean) => openActions({ leadOff, actions } as unknown as Crew).map((a) => a.id);
  expect(ids(false)).toEqual(["lead's", "message", "task's", "comments"]);
  expect(ids(true)).toEqual(["task's", "comments"]);
});

test("a review that was handed over is the orchestrator's only while it can decide", () => {
  const crew = { id: "c", archivedAt: null, leadOff: false, pausedAt: null, outside: [], pipelines: [{ pipelineId: "p", leadReviews: true }, { pipelineId: "mine", leadReviews: false }] } as unknown as Crew;
  const lead = task({ id: "lead", crewLeadOf: "c", hasOpenableRun: true });
  const waits = task({ pipelineId: "p" });
  expect(leadDecides(crew, lead, waits)).toBe(true);
  expect(leadDecides(crew, lead, task({ pipelineId: "mine" }))).toBe(false);
  // Nobody has written to it yet, so it hears of nothing.
  expect(leadDecides(crew, { ...lead, hasOpenableRun: false }, waits)).toBe(false);
  expect(leadDecides(crew, null, waits)).toBe(false);
  for (const over of [{ archivedAt: 1 }, { leadOff: true }, { pausedAt: 1 }, { outside: [{}] }] as Partial<Crew>[]) expect(leadDecides({ ...crew, ...over } as Crew, lead, waits)).toBe(false);
});

test("queuePlaces numbers each project's line on its own, in the core's order", () => {
  const places = queuePlaces([
    task({ id: "b", crewId: "c", crewQueuedAt: 5 }),
    task({ id: "a", crewId: "c", crewQueuedAt: 5 }),
    task({ id: "z", crewId: "c", crewQueuedAt: 2 }),
    task({ id: "other", crewId: "d", crewQueuedAt: 9 }),
    task({ id: "not waiting", crewId: "c" }),
  ]);
  expect([...places].sort()).toEqual([["a", 2], ["b", 3], ["other", 1], ["z", 1]]);
});

test("a folder's base travels to the New task form, and none stays absent", () => {
  const crew = { folders: [{ path: "/a", base: "release" }, { path: "/b", base: null }] } as Crew;
  expect(crewFolderChoices(crew)).toEqual([{ path: "/a", root: null, baseRef: "release" }, { path: "/b", root: null }]);
});

test("a form opens again on the folders it was left on, as far as the project still has them", () => {
  const crew = { folders: [{ path: "/a", base: "release" }, { path: "/b", base: null }] } as Crew;
  const left = [{ path: "/b", root: "/b", baseRef: "dev" }, { path: "/gone", root: null }];
  expect(startSelection(crew, left)).toEqual([left[0]!]);
  expect(startSelection(crew, [])).toEqual([{ path: "/a", root: null, baseRef: "release" }]);
  expect(startSelection(null, left)).toEqual(left);
});

test("listedFirst keeps the order inside both parts", () => {
  expect(listedFirst([1, 2, 3, 4], (n) => n % 2 === 0)).toEqual([2, 4, 1, 3]);
});

describe("stops for you", () => {
  const none = new Set<string>();

  test("an Agent asks only in Ask mode, and can't run without a usable harness", () => {
    expect(agentStops(profile({ mode: "ask" }), [harness()], none)).toEqual({ asks: true, cannotRun: false });
    expect(agentStops(profile(), [harness()], none)).toEqual({ asks: false, cannotRun: false });
    expect(agentStops(profile(), [harness({ enabled: false })], none).cannotRun).toBe(true);
    expect(agentStops(profile(), [], none).cannotRun).toBe(true);
    expect(agentStops(profile(), [harness()], new Set(["claude-code"])).cannotRun).toBe(true);
  });

  test("a pipeline names its steps", () => {
    const steps = [
      { id: "1", name: "Plan", type: "agent", agentProfileId: "a" },
      { id: "2", name: "Review", type: "human", agentProfileId: null },
      { id: "3", name: "Ship", type: "agent", agentProfileId: "asks" },
      { id: "4", name: "Notes", type: "agent", agentProfileId: null },
    ];
    const pipeline = { graph: { steps } } as unknown as Pipeline;
    expect(pipelineStops(pipeline, [profile(), profile({ id: "asks", mode: "ask" })], [harness()], none))
      .toEqual({ human: ["Review"], asks: ["Ship"], cannotRun: ["Notes"] });
  });
});
