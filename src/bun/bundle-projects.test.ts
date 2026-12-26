// Projects in a bundle (docs/architecture/bundle.md#projects): what of one goes
// into the file, and what comes out of it on another machine.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseBundleText } from "../shared/bundle.ts";
import type { Crew } from "../shared/crew.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-bundle-projects-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

let bundle: typeof import("./bundle.ts");
let db: typeof import("./db-async.ts");
let shop: Crew;
let restoreHarnesses: () => void;

const make = async (input: Record<string, unknown>): Promise<Crew> => {
  const made = await db.op("crew.create", [input as never]);
  if (!made.ok) throw new Error(made.error);
  return made.crew;
};

beforeAll(async () => {
  db = await import("./db-async.ts");
  bundle = await import("./bundle.ts");
  restoreHarnesses = (await import("./test-harness-state.ts")).snapshotHarnessState();
  const { projects } = await import("./db.ts");
  const agent = (name: string) => db.agentProfiles.insert({ name, harness: "claude-code", model: "opus-5.5", instructions: `You are ${name}.` } as never);
  const [writer, reviewer] = [await agent("Writer"), await agent("Reviewer")];
  const step = (id: string, profileId: string) => ({ id, name: id, instructions: "", agentProfileId: profileId, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null } });
  const pipeline = await db.pipelines.insert({ name: "Feature", graph: { steps: [step("build", writer.id)], edges: [], startStepId: "build" } } as never);
  projects.upsert(DATA_DIR, "shop");
  shop = await make({
    name: "Shop",
    instructions: "Small steps.",
    folders: [{ path: DATA_DIR, base: null }],
    skills: ["release"],
    pipelines: [{ pipelineId: pipeline.id, purpose: "Anything a buyer sees", leadReviews: true }],
    agents: [{ profileId: reviewer.id, purpose: null }],
    maxParallel: 3,
    autonomy: "propose",
  });
});

afterAll(() => {
  restoreHarnesses();
  rmTestDataDir(DATA_DIR);
});

const exported = async () => {
  const out = await bundle.exportBundleFor({ agentIds: [], pipelineIds: [], projectIds: [shop.id], all: false });
  if (!out.ok) throw new Error(out.error);
  return out;
};

describe("export", () => {
  test("a project brings its Pipelines and Agents, and leaves out what is this machine's", async () => {
    const out = await exported();
    expect(out.counts).toEqual({ agents: 2, pipelines: 1, projects: 1 });
    expect(out.filename).toBe("shop.agetor.json");
    const file = JSON.parse(out.text);
    expect(file.version).toBe(4);
    expect(file.projects).toEqual([
      {
        name: "Shop",
        instructions: "Small steps.",
        skills: ["release"],
        pipelines: [{ pipeline: 0, purpose: "Anything a buyer sees" }],
        agents: [{ agent: "reviewer" }],
      },
    ]);
    expect(out.text).not.toContain(DATA_DIR);
  });

  test("Earlier tasks and an unknown project are refused", async () => {
    await db.op("crew.openEarlier", [[]]);
    for (const [id, why] of [["earlier-tasks", "can't be exported"], ["nope", "unknown project"]] as const) {
      const out = await bundle.exportBundleFor({ agentIds: [], pipelineIds: [], projectIds: [id], all: false });
      expect(out.ok ? "" : out.error).toContain(why);
    }
  });
});

describe("import", () => {
  test("it is made with new copies of what it selects, no folder, and the settings of a new project", async () => {
    const { text } = await exported();
    const preview = await bundle.previewBundleImport(text, {});
    if (!preview.ok) throw new Error(preview.error);
    expect(preview.plan.projects?.map((p) => [p.name, p.pipelines.map((x) => x.name), p.agents.map((x) => x.name)])).toEqual([
      ["Shop (imported)", ["Feature (imported)"], ["Reviewer (imported)"]],
    ]);
    const done = await bundle.commitBundleImport(text, {}, preview.plan.fingerprint);
    if (!done.ok) throw new Error(done.error);
    const { pipelines, agents, projects } = done.result;
    const crew = (await db.crews.get(projects![0]!.id))!;
    expect(crew).toMatchObject({
      name: "Shop (imported)", instructions: "Small steps.", folders: [], skills: ["release"], notes: [],
      pipelines: [{ pipelineId: pipelines[0]!.id, purpose: "Anything a buyer sees", leadReviews: false }],
      agents: [{ profileId: agents.find((a) => a.name === "Reviewer (imported)")!.id, purpose: null }],
      maxParallel: null, autonomy: "run", leadOff: false,
    });
  });

  test("a name for it: --name goes to the project, and one that is taken blocks", async () => {
    const { text } = await exported();
    const named = await bundle.previewBundleImport(text, { singleName: "Store" });
    expect(named.ok && named.plan.projects?.[0]?.name).toBe("Store");
    for (const name of ["shop", "Earlier tasks"]) {
      const taken = await bundle.previewBundleImport(text, { projectNames: { "0": name } });
      expect(taken.ok && taken.plan.blocking.map((b) => b.code)).toEqual(["name-in-use"]);
    }
  });

  test("what doesn't fit together is refused, and an older version's file has no projects", async () => {
    const file = JSON.parse((await exported()).text);
    const errorOf = (project: Record<string, unknown>) => {
      const parsed = parseBundleText(JSON.stringify({ ...file, projects: [{ name: "X", ...project }] }));
      return parsed.ok ? "" : parsed.error;
    };
    expect(errorOf({ pipelines: [{ pipeline: 1 }] })).toContain("names a pipeline that isn't in the file");
    expect(errorOf({ agents: [{ agent: "nobody" }] })).toContain("names an Agent that isn't in the file");
    expect(errorOf({ agents: [{ agent: "writer" }, { agent: "writer" }] })).toContain("twice");
    expect(errorOf({ name: "" })).toContain("required");
    const old = parseBundleText(JSON.stringify({ ...file, version: 3 }));
    expect(old.ok && old.bundle.projects).toEqual([]);
  });
});
