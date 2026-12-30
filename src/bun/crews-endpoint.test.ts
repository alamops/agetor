// Route tests for v2 projects (docs/architecture/crews.md): what a write
// checks, that it is all or nothing, and what a delete elsewhere does to it.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Crew } from "../shared/crew.ts";
import type { TerminalTab } from "../shared/types.ts";
import { rmTestDataDir } from "./test-data-dir.ts";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-crews-endpoint-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;
process.env.AGETOR_API_PORT = "5497";
const BASE = "http://127.0.0.1:5497";

let server: { stop: () => void };
let appToken: string;
let cliToken: string;
let mod: typeof import("./db.ts");
let pipelineId: string;
let profileId: string;

beforeAll(async () => {
  mod = await import("./db.ts");
  const api = await import("./api-config.ts");
  const { startApiServer } = await import("./server.ts");
  server = startApiServer() as unknown as { stop: () => void };
  appToken = api.API_TOKEN;
  cliToken = api.CLI_TOKEN;
});

afterAll(() => {
  server?.stop?.();
  mod.db.run(`DELETE FROM crews`);
  mod.db.run(`DELETE FROM pipelines`);
  mod.db.run(`DELETE FROM agent_profiles`);
  rmTestDataDir(DATA_DIR);
});

beforeEach(() => {
  mod.db.run(`DELETE FROM crews`);
  mod.db.run(`DELETE FROM pipelines`);
  mod.db.run(`DELETE FROM agent_profiles`);
  mod.db.run(`DELETE FROM projects`);
  mod.projects.upsert("/repos/shop", "shop");
  mod.projects.upsert("/repos/api", "api");
  profileId = mod.agentProfiles.insert({
    name: "Builder", harness: "claude-code", model: "claude-opus-4-7", effort: null, mode: "auto",
    speed: "off", maxMode: false, instructions: "", skills: [],
  }).id;
  pipelineId = mod.pipelines.insert({
    name: "Bug fix",
    graph: { steps: [{ id: "s1", name: "Fix", instructions: "", agentProfileId: profileId, position: { x: 0, y: 0 } }], edges: [], startStepId: "s1" } as never,
  }).id;
});

const call = (method: string, route: string, body?: unknown, token = appToken) =>
  fetch(`${BASE}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

async function create(body: Record<string, unknown> = {}): Promise<Crew> {
  const res = await call("POST", "/crews", { name: "Storefront", ...body });
  expect(res.status).toBe(201);
  return (await res.json()) as Crew;
}

test("a project comes back as it was saved, in the order it was sent", async () => {
  const crew = await create({
    instructions: "Small pull requests.",
    folders: [{ path: "/repos/shop", base: "main" }, { path: "/repos/api" }],
    skills: ["/zeta", "alpha"],
    pipelines: [{ pipelineId, purpose: "Bugs" }],
    agents: [{ profileId }],
  });
  expect(crew).toMatchObject({
    name: "Storefront",
    instructions: "Small pull requests.",
    folders: [{ path: "/repos/shop", base: "main" }, { path: "/repos/api", base: null }],
    skills: ["zeta", "alpha"],
    pipelines: [{ pipelineId, purpose: "Bugs" }],
    agents: [{ profileId, purpose: null }],
    archivedAt: null,
  });
  expect(await (await call("GET", `/crews/${crew.id}`)).json()).toEqual(crew);
  expect(await (await call("GET", "/crews")).json()).toEqual([crew]);
});

test("a new project starts with or without its orchestrator, as Settings says unless it says so itself", async () => {
  expect((await create()).leadOff).toBe(false);
  mod.preferences.set("newProjectOrchestrator", "off");
  try {
    expect((await create({ name: "Board" })).leadOff).toBe(true);
    expect((await create({ name: "Chat", leadOff: false })).leadOff).toBe(false);
  } finally {
    mod.preferences.delete("newProjectOrchestrator");
  }
  expect((await call("POST", "/crews", { name: "Bad", leadOff: "yes" })).status).toBe(400);
});

test("a patch changes only what it names, and a list replaces the whole list", async () => {
  const crew = await create({ instructions: "Keep", folders: [{ path: "/repos/shop" }], skills: ["a", "b"] });
  const res = await call("PATCH", `/crews/${crew.id}`, { skills: ["c"] });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ name: "Storefront", instructions: "Keep", folders: crew.folders, skills: ["c"] });
});

test("a refused write changes nothing, even when most of it is fine", async () => {
  const crew = await create({ skills: ["a"] });
  for (const bad of [{ pipelines: [{ pipelineId: "gone" }] }, { agents: [{ profileId: "gone" }] }, { folders: [{ path: "/repos/unsaved" }] }]) {
    const res = await call("PATCH", `/crews/${crew.id}`, { name: "Changed", skills: ["z"], ...bad });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "unknown-item" });
  }
  expect(await (await call("GET", `/crews/${crew.id}`)).json()).toEqual(crew);
  expect((await call("POST", "/crews", { name: "New", agents: [{ profileId: "gone" }] })).status).toBe(400);
  expect(((await (await call("GET", "/crews")).json()) as Crew[]).length).toBe(1);
});

test("names are unique in any case, and a project can change the case of its own", async () => {
  const first = await create();
  const taken = await call("POST", "/crews", { name: " STOREFRONT " });
  expect(taken.status).toBe(409);
  expect(await taken.json()).toMatchObject({ code: "name-taken" });
  const other = await create({ name: "Other" });
  expect((await call("PATCH", `/crews/${other.id}`, { name: "storefront" })).status).toBe(409);
  expect((await call("PATCH", `/crews/${first.id}`, { name: "StoreFront" })).status).toBe(200);
});

test("a folder that left the saved list stays selected, but can't be selected anew", async () => {
  const crew = await create({ folders: [{ path: "/repos/shop" }] });
  mod.projects.delete("/repos/shop");
  const same = await call("PATCH", `/crews/${crew.id}`, { folders: [{ path: "/repos/api" }, { path: "/repos/shop", base: "dev" }] });
  expect(same.status).toBe(200);
  expect(((await same.json()) as Crew).folders.map((f) => f.path)).toEqual(["/repos/api", "/repos/shop"]);
  expect((await call("POST", "/crews", { name: "Other", folders: [{ path: "/repos/shop" }] })).status).toBe(400);
});

test("deleting a pipeline or an Agent takes it off the project", async () => {
  const crew = await create({ pipelines: [{ pipelineId }], agents: [{ profileId }] });
  expect((await call("DELETE", `/pipelines/${pipelineId}`)).status).toBe(200);
  expect(mod.agentProfiles.delete(profileId)).toBeTruthy();
  expect(await (await call("GET", `/crews/${crew.id}`)).json()).toMatchObject({ pipelines: [], agents: [] });
});

test("an edited pipeline stays attached", async () => {
  const crew = await create({ pipelines: [{ pipelineId, purpose: "Bugs" }] });
  expect((await call("PATCH", `/pipelines/${pipelineId}`, { description: "New text" })).status).toBe(200);
  expect(mod.crews.get(crew.id)!.pipelines).toEqual([{ pipelineId, purpose: "Bugs", leadReviews: false }]);
});

test("archiving twice keeps the first date, and it can be undone", async () => {
  const crew = await create();
  const once = (await (await call("PATCH", `/crews/${crew.id}`, { archived: true })).json()) as Crew;
  expect(once.archivedAt).toBeGreaterThan(0);
  await Bun.sleep(3);
  const twice = (await (await call("PATCH", `/crews/${crew.id}`, { archived: true })).json()) as Crew;
  expect(twice.archivedAt).toBe(once.archivedAt);
  const back = (await (await call("PATCH", `/crews/${crew.id}`, { archived: false })).json()) as Crew;
  expect(back.archivedAt).toBeNull();
});

test("a delete takes the lists with it, and the saved things stay", async () => {
  const crew = await create({ folders: [{ path: "/repos/shop" }], skills: ["a"], pipelines: [{ pipelineId }], agents: [{ profileId }] });
  expect((await call("DELETE", `/crews/${crew.id}`)).status).toBe(200);
  expect((await call("DELETE", `/crews/${crew.id}`)).status).toBe(404);
  for (const table of ["crew_folders", "crew_skills", "crew_pipelines", "crew_agents"]) {
    expect(mod.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n).toBe(0);
  }
  expect(mod.pipelines.get(pipelineId)).not.toBeNull();
  expect(mod.agentProfiles.get(profileId)).not.toBeNull();
  expect(mod.projects.get("/repos/shop")).not.toBeNull();
});

test("the command line can use the routes, and an unknown project is a 404", async () => {
  const res = await call("POST", "/crews", { name: "From the CLI", folders: [{ path: "/repos/shop" }] }, cliToken);
  expect(res.status).toBe(201);
  expect((await call("GET", "/crews/nope", undefined, cliToken)).status).toBe(404);
  expect((await call("PATCH", "/crews/nope", { name: "x" }, cliToken)).status).toBe(404);
  expect((await call("POST", "/crews", "text")).status).toBe(400);
  expect((await fetch(`${BASE}/crews`)).status).toBe(401);
});

test("only the app connects an MCP server or lets agents do more with one", async () => {
  const { db } = await import("./db.ts");
  db.run(`INSERT INTO connections (id, name, name_key, url, auth, created_at) VALUES ('chat', 'Chat', 'chat', 'http://127.0.0.1:9/mcp', 'none', 1)`);
  const crew = await create();
  const patch = (more: object, token?: string) => call("PATCH", `/crews/${crew.id}`, { connections: [{ connectionId: "chat", read: "ask", change: "ask", ...more }] }, token);
  expect((await patch({}, cliToken)).status).toBe(403);
  expect((await patch({})).status).toBe(200);
  for (const more of [{ change: "allowed" }, { trusted: true }, { tools: { drop: "allowed" } }]) expect((await patch(more, cliToken)).status).toBe(403);
  expect(await (await patch({ read: "off", tools: { drop: "off" } }, cliToken)).json()).toMatchObject({ connections: [{ read: "off", change: "ask", tools: { drop: "off" }, trusted: false }] });
  expect((await call("PATCH", `/crews/${crew.id}`, { connections: [] }, cliToken)).status).toBe(200);
  for (const [method, route] of [["POST", ""], ["PATCH", "/chat"], ["POST", "/chat/sign-in"], ["DELETE", "/chat"]] as const) expect((await call(method, `/connections${route}`, method === "DELETE" ? undefined : {}, cliToken)).status).toBe(403);
  expect(await (await call("GET", "/connections", undefined, cliToken)).json()).toEqual([{ id: "chat", name: "Chat", state: "new" }]);
  db.run(`DELETE FROM connections`);
});

test("only the app opens a permission for Git, trusts an author or decides what waits", async () => {
  const crew = await create();
  expect(crew.git).toEqual({ read: "allowed", push: "allowed", comment: "public", issues: "public", merge: "ask", remove: "off" });
  const patch = (git: unknown, token?: string) => call("PATCH", `/crews/${crew.id}`, { git }, token);
  expect((await patch({ merge: "sometimes" })).status).toBe(400);
  expect((await patch({ merge: "allowed" }, cliToken)).status).toBe(403);
  // Stricter is fine from anywhere, and the others stay as they are.
  expect(await (await patch({ merge: "off" }, cliToken)).json()).toMatchObject({ git: { ...crew.git, merge: "off" } });
  expect((await patch({ merge: "ask" }, cliToken)).status).toBe(403);
  expect(await (await patch({ merge: "ask" })).json()).toMatchObject({ git: crew.git });
  // Somebody nobody read anything from can't be trusted, and a patch adds nobody.
  expect((await call("POST", `/crews/${crew.id}/trust`, { authors: ["github.com/eve"] })).status).toBe(200);
  expect(await (await call("PATCH", `/crews/${crew.id}`, { trustedAuthors: ["github.com/eve"] })).json()).toMatchObject({ trustedAuthors: [] });
  expect((await call("POST", `/crews/${crew.id}/trust`, { authors: "eve" })).status).toBe(400);
  for (const route of ["trust", "actions/a"]) expect((await call("POST", `/crews/${crew.id}/${route}`, { ids: [], allow: true }, cliToken)).status).toBe(403);
});

test("the command line gets no project with more permissions, no accounts for agents, and starts nothing that waits", async () => {
  expect((await call("POST", "/crews", { name: "Mine", git: { merge: "allowed" } }, cliToken)).status).toBe(403);
  expect((await call("POST", "/crews", { name: "Mine", git: { merge: "off" } }, cliToken)).status).toBe(201);
  expect((await call("PUT", "/preferences/agentBrowser", { value: "off" }, cliToken)).status).toBe(204);
  expect((await call("PUT", "/preferences/agentBrowser", { value: "on" }, cliToken)).status).toBe(403);
  expect((await call("PUT", "/preferences/agentBrowser", { value: "on" })).status).toBe(204);
  // Without its project nothing would hold the task any more.
  const crew = await create();
  mod.db.run(
    `INSERT INTO tasks (id, title, prompt, agent, "column", workdir, created_at, updated_at, crew_id, crew_reason, crew_held) VALUES ('held', 'T', 'p', 'claude-code', 'backlog', '/repos/shop', 1, 1, ?, 'why', 'outside')`,
    [crew.id],
  );
  try {
    // Nor may it become another task before the user's yes counts.
    for (const body of [{ prompt: "p2" }, { mode: "bypass" }, { title: "T", agent: "codex" }]) expect((await call("PATCH", "/tasks/held", body, cliToken)).status, JSON.stringify(body)).toBe(403);
    expect((await call("PATCH", "/tasks/held", { title: "T2" }, cliToken)).status).toBe(200);
    const refused = await call("DELETE", `/crews/${crew.id}`, undefined, cliToken);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "desktop-only" });
    expect((await call("DELETE", `/crews/${crew.id}`)).status).toBe(200);
  } finally {
    mod.db.run(`DELETE FROM tasks WHERE id = 'held'`);
  }
});

test("only the app has the tasks follow more, or one task follow or not", async () => {
  const crew = await create();
  expect(crew.follow).toBe("act");
  expect(crew.maxRounds).toBe(5);
  expect((await call("PATCH", `/crews/${crew.id}`, { maxRounds: null }, cliToken)).status).toBe(403);
  expect(((await (await call("PATCH", `/crews/${crew.id}`, { maxRounds: null })).json()) as Crew).maxRounds).toBeNull();
  const patch = async (follow: unknown, token?: string) => (await call("PATCH", `/crews/${crew.id}`, { follow }, token)).status;
  expect([await patch("always"), await patch("tell", cliToken), await patch("act", cliToken), await patch("off", cliToken), await patch("tell", cliToken), await patch("act")]).toEqual([400, 200, 403, 200, 403, 200]);
  const insert = mod.db.query(`INSERT INTO tasks (id, title, prompt, agent, "column", workdir, created_at, updated_at, crew_id) VALUES (?, 'T', 'p', 'claude-code', 'backlog', '/repos/shop', 1, 1, ?)`);
  insert.run("in", crew.id);
  insert.run("out", null);
  try {
    expect(await (await call("GET", "/tasks/in/follow", undefined, cliToken)).json()).toEqual({ on: true, project: "act", items: [] });
    expect((await call("PUT", "/tasks/in/follow", { on: false }, cliToken)).status).toBe(403);
    expect(await (await call("PUT", "/tasks/in/follow", { on: false })).json()).toEqual({ on: false, project: "act", items: [] });
    expect((await call("PUT", "/tasks/in/follow", { on: "yes" })).status).toBe(400);
    for (const id of ["out", "nobody"]) for (const [method, body] of [["GET", undefined], ["PUT", { on: true }]] as const) expect((await call(method, `/tasks/${id}/follow`, body)).status).toBe(404);
  } finally {
    mod.db.run(`DELETE FROM tasks WHERE id IN ('in', 'out')`);
  }
});

test("browser profiles are made, changed and thrown away in the app, and a project has a default one", async () => {
  type Profile = { id: string; name: string; color: string };
  const profiles = async () => (await (await call("GET", "/browser/profiles")).json()) as Profile[];
  expect((await profiles()).map((p) => p.name)).toEqual(["Main"]);
  for (const body of [{}, { name: " " }, { name: "Incognito" }, { name: "x", color: "beige" }]) expect((await call("POST", "/browser/profiles", body)).status).toBe(400);
  const made = await call("POST", "/browser/profiles", { name: " Store  owner " });
  expect(made.status).toBe(201);
  const owner = (await made.json()) as Profile;
  expect(owner).toMatchObject({ name: "Store owner" });
  expect(owner.color).not.toBe((await profiles())[0]!.color);
  expect((await call("POST", "/browser/profiles", { name: "store owner" })).status).toBe(409);
  expect(await (await call("PATCH", `/browser/profiles/${owner.id}`, { color: "red" })).json()).toEqual({ ...owner, color: "red" });
  expect((await call("PATCH", "/browser/profiles/nobody", { color: "red" })).status).toBe(404);

  const crew = (await (await call("POST", "/crews", { name: "Shop", browserProfile: owner.id })).json()) as Crew;
  expect(crew.browserProfile).toBe(owner.id);
  expect((await call("PATCH", `/crews/${crew.id}`, { browserProfile: "nobody" })).status).toBe(400);
  expect((await call("POST", `/browser/profiles/${owner.id}/sign-out`)).status).toBe(200);
  expect((await call("POST", "/browser/profiles/nobody/sign-out")).status).toBe(404);

  expect((await call("DELETE", "/browser/profiles/main")).status).toBe(409);
  expect((await call("DELETE", `/browser/profiles/${owner.id}`)).status).toBe(200);
  expect((await call("DELETE", `/browser/profiles/${owner.id}`)).status).toBe(404);
  expect(((await (await call("GET", `/crews/${crew.id}`)).json()) as Crew).browserProfile).toBeNull();
});

test("a project has a phone of its own for each system", async () => {
  const crew = (await (await call("POST", "/crews", { name: "Phones", devices: { android: "android:Pixel_9" } })).json()) as Crew;
  expect(crew.devices).toEqual({ android: "android:Pixel_9" });
  const patch = async (devices: unknown) => call("PATCH", `/crews/${crew.id}`, { devices });
  expect(((await (await patch({ ios: "ios:1234" })).json()) as Crew).devices).toEqual({ android: "android:Pixel_9", ios: "ios:1234" });
  expect(((await (await patch({ android: null })).json()) as Crew).devices).toEqual({ ios: "ios:1234" });
  for (const wrong of [{ ios: "android:Pixel_9" }, { tv: null }, { ios: "../x" }, [], "ios:1234"]) expect((await patch(wrong)).status).toBe(400);
  expect(((await (await call("PATCH", `/crews/${crew.id}`, { name: "Phone apps" })).json()) as Crew).devices).toEqual({ ios: "ios:1234" });
});

test.skipIf(process.platform === "win32")("a project opens terminals in its folders, only for the app, and they go when it is archived or deleted", async () => {
  // A path the system has under one name only, for the shell to print back.
  const dir = (name: string): string => realpathSync(mkdtempSync(path.join(tmpdir(), `agetor-crew-term-${name}-`)));
  const [shop, api] = [dir("shop"), dir("api")];
  const gone = path.join(shop, "gone");
  for (const folder of [shop, api, gone]) mod.projects.upsert(folder, path.basename(folder));
  const crew = await create({ folders: [{ path: shop }, { path: api }, { path: gone }] });
  const route = `/crews/${crew.id}/terminals`;
  const open = async (body: unknown): Promise<TerminalTab> => {
    const res = await call("POST", route, body);
    expect(res.status).toBe(201);
    return (await res.json()) as TerminalTab;
  };
  const refused = async (body: unknown, at = route): Promise<{ status: number; error: string }> => {
    const res = await call("POST", at, body);
    return { status: res.status, error: ((await res.json()) as { error: string }).error };
  };
  const { attachSocket, getTerminal, writeTerminal, ARCHIVED_CREW_TERMINAL_ERROR } = await import("./terminals.ts");
  const savedShell = process.env.SHELL;
  process.env.SHELL = "/bin/sh";
  try {
    const first = await open({});
    expect(first).toMatchObject({ taskId: null, crewId: crew.id, title: "Terminal 1", cwd: shop, repoName: path.basename(shop).toLowerCase() });
    const second = await open({ folder: api });
    expect(second).toMatchObject({ title: "Terminal 2", cwd: api });
    expect(await (await call("GET", route)).json()).toEqual([first, second]);

    // The shell really stands there.
    let said = "";
    const socket = { readyState: 1, sendBinary: (d: Uint8Array) => void (said += new TextDecoder().decode(d)), send: () => {}, close: () => {} };
    attachSocket(second.id, socket as never);
    writeTerminal(second.id, "echo at=$PWD\r");
    for (const until = Date.now() + 20_000; !said.includes(`at=${api}`) && Date.now() < until;) await Bun.sleep(50);
    expect(said).toContain(`at=${api}`);

    expect((await call("GET", route, undefined, cliToken)).status).toBe(403);
    expect((await call("POST", route, {}, cliToken)).status).toBe(403);
    expect(await refused({ folder: "/repos/api" })).toEqual({ status: 400, error: 'The project has no folder "/repos/api".' });
    expect(await refused({ folder: 7 })).toMatchObject({ status: 400 });
    expect(await refused({ folder: gone })).toEqual({ status: 400, error: `Could not open a terminal in ${gone}. Is the folder still there?` });
    expect(await refused({}, "/crews/nope/terminals")).toMatchObject({ status: 404 });
    const empty = await create({ name: "Empty" });
    expect(await refused({}, `/crews/${empty.id}/terminals`)).toMatchObject({ status: 400 });

    for (let i = 2; i < 8; i++) await open({});
    expect(await refused({})).toMatchObject({ status: 400, error: "terminal limit reached (8 per project)" });

    expect((await call("PATCH", `/crews/${crew.id}`, { archived: true })).status).toBe(200);
    expect(await (await call("GET", route)).json()).toEqual([]);
    expect(await refused({})).toEqual({ status: 400, error: ARCHIVED_CREW_TERMINAL_ERROR });

    expect((await call("PATCH", `/crews/${crew.id}`, { archived: false })).status).toBe(200);
    // The numbers start again when none is open.
    const last = await open({});
    expect(last.title).toBe("Terminal 1");
    expect((await call("DELETE", `/crews/${crew.id}`)).ok).toBe(true);
    expect(getTerminal(last.id)).toBeNull();
  } finally {
    if (savedShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = savedShell;
    const { closeTerminalsOfCrew } = await import("./terminals.ts");
    closeTerminalsOfCrew(crew.id);
  }
}, 40_000);
