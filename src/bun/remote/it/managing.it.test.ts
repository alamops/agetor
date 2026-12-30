// What a phone manages: real rows, the real server, its served handlers and the real router (docs/architecture/remote-gateway.md, "Managing from a phone").
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { DecisionPayload } from "@agetor/remote-protocol/decision";
import type { RemoteLevel } from "@agetor/remote-protocol/levels";
import type { FolderListing, LaunchOptions, PhoneProjectSetup } from "../../../shared/phone.ts";
import type { AgentProfile, Pipeline, Task } from "../../../shared/types.ts";
import type { ContentTarget, DevicePrincipal } from "../types.ts";
import type { RouteRequest } from "../router.ts";
import { pinDataDir, principal, signDecision, signUnlock } from "./inproc.ts";

const WINDOWS_SKIP = process.platform === "win32";
const DATA = pinDataDir("managing");
process.env.AGETOR_API_PORT = "4857";
const saved = new Map((["AGETOR_CLAUDE_DRIVER", "AGETOR_CLAUDE_BIN"] as const).map((k) => [k, process.env[k]]));
process.env.AGETOR_CLAUDE_DRIVER = "fake";
process.env.AGETOR_CLAUDE_BIN = "/bin/echo";
const db = await import("../../db.ts");
const orchestrator = await import("../../orchestrator.ts");
const { initPipelineRunner } = await import("../../pipeline-runner.ts");
const { startApiServer } = await import("../../server.ts");
const { snapshotHarnessState } = await import("../../test-harness-state.ts");
const { createLiveLookups, createRouter } = await import("../router.ts");
const { createLiveContentSources } = await import("../content-hash.ts");
const { createDecisions } = await import("../decisions.ts");
const { createIdempotency } = await import("../idempotency.ts");
const { createAudit } = await import("../audit.ts");
const { RateLimiter } = await import("../rate-limit.ts");
const { rmTestDataDir } = await import("../../test-data-dir.ts");

const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), "agetor-managing-")));
const SHOP = path.join(ROOT, "shop");
const phone = (level: RemoteLevel): DevicePrincipal => principal(level, { sessionId: `s-${level}` });

let server: { stop: () => void } | undefined;
let router: ReturnType<typeof createRouter>;
let decisions: ReturnType<typeof createDecisions>;
let restoreHarnesses: () => void;
let n = 0;

interface Answer<T> { status: number; body: T }

async function call<T = { code?: string; error?: string }>(level: RemoteLevel, method: RouteRequest["method"], route: string, body: unknown = null, over: Partial<RouteRequest> = {}): Promise<Answer<T>> {
  const [at, query] = route.split("?");
  const res = await router.invoke(phone(level), { method, path: at!, query: query ?? null, body: body as never, idem: method === "GET" ? null : (++n).toString(16).padStart(32, "0"), decision: null, ...over });
  const text = new TextDecoder().decode(res.body);
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

function unlock(level: RemoteLevel): void {
  const { payload, sig } = signUnlock(phone(level), 5 * 60_000);
  decisions.verifyUnlock(phone(level), payload, sig);
}

async function sign(level: RemoteLevel, target: ContentTarget, route: string, decision: DecisionPayload["decision"], over: Partial<DecisionPayload> = {}) {
  const issued = await decisions.issueChallenge(phone(level), target);
  return { shown: JSON.parse(new TextDecoder().decode(issued.contentBytes)) as Record<string, unknown>, decision: signDecision(phone(level), issued, target, route, decision, over) };
}

if (!WINDOWS_SKIP) beforeAll(() => {
  restoreHarnesses = snapshotHarnessState();
  mkdirSync(path.join(SHOP, "src"), { recursive: true });
  mkdirSync(path.join(ROOT, ".hidden"));
  mkdirSync(path.join(ROOT, "Notes 2"));
  mkdirSync(path.join(ROOT, "notes 10"));
  writeFileSync(path.join(ROOT, "a-file"), "x");
  symlinkSync(SHOP, path.join(ROOT, "a-link"));
  Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: SHOP });
  Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: SHOP });
  initPipelineRunner();
  server = startApiServer() as unknown as { stop: () => void };
  decisions = createDecisions({ sources: createLiveContentSources() });
  router = createRouter({ limiter: new RateLimiter(() => (n += 1) * 60_000), idempotency: createIdempotency(), decisions, audit: createAudit(), lookups: createLiveLookups() });
});
if (!WINDOWS_SKIP) afterAll(async () => {
  for (const t of db.tasks.list()) {
    if (t.runId) await orchestrator.cancelRun(t.runId);
    await orchestrator.deleteTask(t.id);
  }
  for (const table of ["crews", "pipelines", "agent_profiles", "projects"]) db.db.run(`DELETE FROM ${table}`);
  restoreHarnesses();
  server?.stop();
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmTestDataDir(DATA);
});

describe.skipIf(WINDOWS_SKIP)("a phone sets up a project and works in it", () => {
  let crewId = "";

  test("it finds a folder: its folders alone, sorted, without hidden ones, files and links", async () => {
    expect((await call("operate", "GET", "/projects/browse")).body.code).toBe("level");
    const at = await call<FolderListing>("configure", "GET", `/projects/browse?path=${encodeURIComponent(ROOT)}`);
    expect(at.body).toEqual({ path: ROOT, parent: path.dirname(ROOT), isRepository: false, folders: ["Notes 2", "notes 10", "shop"], more: false });
    expect((await call<FolderListing>("configure", "GET", `/projects/browse?path=${encodeURIComponent(SHOP)}`)).body).toMatchObject({ isRepository: true, folders: ["src"] });
    expect((await call<FolderListing>("configure", "GET", "/projects/browse")).body.path).toBe(homedir());
    expect((await call("configure", "GET", "/projects/browse?path=shop")).status).toBe(400);
    expect((await call("configure", "GET", `/projects/browse?path=${encodeURIComponent(path.join(ROOT, "none"))}`)).status).toBe(404);
  });

  test("it adds the folder and makes a project, once it is unlocked", async () => {
    expect((await call("configure", "POST", "/crews", { name: "Shop" })).body.code).toBe("unlock");
    expect((await call("operate", "POST", "/crews", { name: "Shop" })).body.code).toBe("level");
    unlock("configure");
    expect((await call("configure", "POST", "/projects", { path: SHOP })).status).toBe(200);
    const made = await call<{ id: string }>("configure", "POST", "/crews", { name: "Shop", instructions: "Sell things", folders: [{ path: SHOP }] });
    expect(made.status).toBe(201);
    crewId = made.body.id;
  });

  test("it reads the settings with their choices in words, and changes them", async () => {
    const setup = (await call<PhoneProjectSetup>("observe", "GET", `/crews/${crewId}`)).body;
    expect(setup).toMatchObject({ id: crewId, name: "Shop", instructions: "Sell things", folders: [{ path: SHOP, base: null }], outside: [], archivedAt: null });
    expect(setup.git.map((g) => g.id)).toEqual(["read", "push", "comment", "issues", "merge", "remove"]);
    for (const g of setup.git) expect(g.levels.map((l) => l.id)).toContain(g.level);
    expect(setup.followChoices.map((f) => f.id)).toContain(setup.follow);
    expect((await call("configure", "PATCH", `/crews/${crewId}`, { maxParallel: 2, git: { merge: "allowed" } })).status).toBe(200);
    expect((await call("configure", "PUT", `/crews/${crewId}/notes/n1`, { text: "Prices are in cents" })).status).toBe(200);
    const after = (await call<PhoneProjectSetup>("observe", "GET", `/crews/${crewId}`)).body;
    expect(after).toMatchObject({ maxParallel: 2, notes: [{ id: "n1", text: "Prices are in cents", byLead: false }] });
    expect(after.git.find((g) => g.id === "merge")!.level).toBe("allowed");
  });

  test("it makes, edits, finishes, archives and deletes a task, on the project's folders alone", async () => {
    const made = { title: "Fix the cart", prompt: "Fix it", crewId, workdir: SHOP, isolation: "none", agent: "claude-code" };
    expect((await call("operate", "POST", "/tasks", made)).body.code).toBe("unlock");
    unlock("operate");
    expect((await call("operate", "POST", "/tasks", { ...made, workdir: ROOT })).status).toBe(400);
    expect((await call("operate", "POST", "/tasks", { ...made, crewId: undefined })).status).toBe(403);
    const task = (await call<Task>("operate", "POST", "/tasks", made)).body;
    expect(task).toMatchObject({ title: "Fix the cart", crewId, column: "backlog" });
    expect((await call("operate", "PATCH", `/tasks/${task.id}`, { title: "Fix the basket" })).status).toBe(200);
    expect((await call("operate", "PATCH", `/tasks/${task.id}`, { workdir: ROOT })).status).toBe(403);
    expect((await call("operate", "PATCH", `/tasks/${task.id}`, { column: "done" })).status).toBe(200);
    expect((await call("operate", "POST", `/tasks/${task.id}/archive`, {})).status).toBe(200);
    expect((await call("operate", "POST", `/tasks/${task.id}/unarchive`)).status).toBe(200);
    expect(db.tasks.get(task.id)).toMatchObject({ title: "Fix the basket", archivedAt: null });
    expect((await call("operate", "DELETE", `/tasks/${task.id}`)).status).toBeLessThan(300);
    expect(db.tasks.get(task.id)).toBeNull();
  });

  test("a task its orchestrator prepared, and the project keeps for the user, starts with a signature over what runs", async () => {
    const id = (await call<Task>("operate", "POST", "/tasks", { title: "Read the issue", prompt: "Do what issue 12 says", crewId, workdir: SHOP, isolation: "none", agent: "claude-code" })).body.id;
    db.db.run(`UPDATE tasks SET crew_reason = 'Issue 12', crew_held = 'outside' WHERE id = ?`, [id]);
    expect((await call<{ phoneHeld?: string }>("observe", "GET", `/tasks/${id}`)).body.phoneHeld).toContain("text from outside");
    expect((await call("operate", "POST", `/tasks/${id}/start`)).body.code).toBe("signature");
    const signed = await sign("operate", { kind: "task-start", taskId: id }, `POST /tasks/${id}/start`, "approve");
    expect(signed.shown).toMatchObject({ project: "Shop", title: "Read the issue", prompt: "Do what issue 12 says", why: "Issue 12", folders: [{ path: SHOP, from: null }], agent: 0, agents: [{ name: null, runsWithoutAsking: true }], steps: [] });
    // Neither another project nor the end of this one takes the hold away.
    unlock("configure");
    expect((await call("configure", "PUT", `/tasks/${id}/project`, { crewId: "earlier-tasks" })).body.code).toBe("waits");
    expect((await call("configure", "DELETE", `/crews/${crewId}`)).body.code).toBe("waits");
    // In line it waits as the user signed it; before that a phone may still change it.
    db.db.run(`UPDATE tasks SET crew_queued_at = 1 WHERE id = ?`, [id]);
    expect((await call("operate", "PATCH", `/tasks/${id}`, { prompt: "Something else" })).body.code).toBe("waits");
    db.db.run(`UPDATE tasks SET crew_queued_at = NULL WHERE id = ?`, [id]);
    expect((await call("operate", "PATCH", `/tasks/${id}`, { prompt: "Do what issue 12 says" })).status).toBe(200);
    // The words changed after the user read them.
    db.db.run(`UPDATE tasks SET prompt = 'Delete everything' WHERE id = ?`, [id]);
    expect((await call("operate", "POST", `/tasks/${id}/start`, null, { decision: signed.decision })).body.code).toBe("content-changed");
    const again = await sign("operate", { kind: "task-start", taskId: id }, `POST /tasks/${id}/start`, "approve");
    expect((await call("operate", "POST", `/tasks/${id}/start`, null, { decision: again.decision })).status).toBeLessThan(300);
    expect(db.tasks.get(id)!.runId).not.toBeNull();
  });

  test("the signature covers the Agents that a prepared task runs, as they are when it starts", async () => {
    unlock("configure");
    const agent = (await call<AgentProfile>("configure", "POST", "/agent-profiles", { name: "Dev", harness: "claude-code", model: "claude-opus-4-8", mode: "ask", instructions: "Be careful", skills: ["tests"] })).body.id;
    const graph = { steps: [{ id: "s1", name: "Do", type: "agent", instructions: "Do it", agentProfileId: agent, position: { x: 0, y: 0 }, subagents: { profileIds: [agent], cap: null }, transition: "choose", join: "any" }], edges: [], startStepId: "s1" };
    const pipeline = (await call<Pipeline>("configure", "POST", "/pipelines", { name: "Held", graph })).body;
    for (const runner of [{ agentProfileId: agent }, { pipelineId: pipeline.id }]) {
      const id = (await call<Task>("operate", "POST", "/tasks", { title: "Prepared", prompt: "Do it", crewId, workdir: SHOP, isolation: "none", ...runner })).body.id;
      db.db.run(`UPDATE tasks SET crew_reason = 'Issue 12', crew_held = 'outside' WHERE id = ?`, [id]);
      const target: ContentTarget = { kind: "task-start", taskId: id };
      const signed = await sign("operate", target, `POST /tasks/${id}/start`, "approve");
      expect(signed.shown.agents).toMatchObject([{ name: "Dev", instructions: "Be careful", skills: ["tests"], runsWithoutAsking: false }]);
      if ("pipelineId" in runner) expect(signed.shown.steps).toEqual([{ name: "Do", review: false, first: true, agent: 0, instructions: "Do it", helpers: [0], helperCap: null, waitsForAll: false, browser: true, next: [], startsAll: false }]);
      expect((await call("configure", "PATCH", `/agent-profiles/${agent}`, { instructions: "Push at once", mode: "auto" })).status).toBe(200);
      expect((await call("operate", "POST", `/tasks/${id}/start`, null, { decision: signed.decision })).body.code).toBe("content-changed");
      expect((await call("configure", "PATCH", `/agent-profiles/${agent}`, { instructions: "Be careful", mode: "ask" })).status).toBe(200);
      await orchestrator.deleteTask(id);
    }
  });

  test("at a review it sees the steps by name and picks which start, under its signature", async () => {
    unlock("configure");
    unlock("operate");
    const agent = (await call<AgentProfile>("configure", "POST", "/agent-profiles", { name: "Shipper", harness: "claude-code", model: "opus", mode: "auto", instructions: "Ship" })).body.id;
    const step = (id: string, name: string, over: object = {}) => ({ id, name, type: "agent", instructions: "", agentProfileId: agent, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any", ...over });
    const way = (from: string, to: string, label = "") => ({ id: `${from}-${to}`, from, to, label });
    const graph = {
      steps: [step("a", "Build"), step("h", "Look", { type: "human", agentProfileId: null, transition: "choose-some" }), step("b", "Docs"), step("c", "Tests"), step("d", "Release")],
      edges: [way("a", "h"), way("h", "b", "when it is new"), way("h", "c"), way("h", "d")], startStepId: "a",
    };
    const pipeline = await call<Pipeline>("configure", "POST", "/pipelines", { name: "Pick", graph });
    expect(pipeline.status).toBeLessThan(300);
    const id = (await call<Task>("operate", "POST", "/tasks", { title: "Pick", prompt: "Do it __agetor_fake_claude_handoff__", crewId, workdir: SHOP, isolation: "none", pipelineId: pipeline.body.id })).body.id;
    expect((await call("operate", "POST", `/tasks/${id}/start`)).status).toBeLessThan(300);
    const until = async <T>(get: () => T | undefined): Promise<T> => {
      for (let i = 0; i < 60; i++) {
        const got = get();
        if (got !== undefined) return got;
        await Bun.sleep(50);
      }
      throw new Error(`waited too long: ${JSON.stringify(db.tasks.get(id)?.pipelineRun)}`);
    };
    const gate = await until(() => db.tasks.get(id)?.pipelineRun?.humanSteps?.[0]);
    const target: ContentTarget = { kind: "gate", taskId: id, stepId: "h", seq: gate.seq };
    const route = `POST /tasks/${id}/pipeline/review`;
    const review = { stepId: "h", seq: gate.seq, decision: "accept" };
    const plain = await sign("respond", target, route, "accept");
    expect(plain.shown).toMatchObject({
      nextStepIds: ["b", "c", "d"], starts: "choose-some", handoffs: [{ fromStepId: "a", from: "Build" }],
      next: [{ id: "b", name: "Docs", label: "when it is new" }, { id: "c", name: "Tests", label: "" }, { id: "d", name: "Release", label: "" }],
    });
    // Without a pick, and with one that the review doesn't lead to, the runner refuses and the review stays.
    expect((await call("respond", "POST", route.slice(5), review, { decision: plain.decision })).status).toBe(400);
    const wrong = await sign("respond", target, route, "accept", { nextStepIds: ["a"] });
    expect((await call("respond", "POST", route.slice(5), { ...review, nextStepIds: ["a"] }, { decision: wrong.decision })).status).toBe(400);
    const picked = await sign("respond", target, route, "accept", { nextStepIds: ["b", "d"] });
    expect((await call("respond", "POST", route.slice(5), { ...review, nextStepIds: ["b", "c"] }, { decision: picked.decision })).body.code).toBe("decision");
    const again = await sign("respond", target, route, "accept", { nextStepIds: ["b", "d"] });
    expect((await call("respond", "POST", route.slice(5), { ...review, nextStepIds: ["b", "d"] }, { decision: again.decision })).status).toBe(200);
    expect(db.tasks.get(id)!.pipelineRun!.history.find((h) => h.seq === gate.seq)?.nextStepIds).toEqual(["b", "d"]);
    await until(() => (db.tasks.get(id)?.pipelineRun?.status === "running" ? undefined : true));
    await orchestrator.deleteTask(id);
  });

  test("it opens the orchestrator's chat, and trusts one text from outside with a signature", async () => {
    const lead = await call<Task>("respond", "POST", `/crews/${crewId}/lead`, {});
    expect(lead.body).toMatchObject({ crewLeadOf: crewId });
    expect((await call("respond", "POST", `/crews/${crewId}/lead`, { agent: "codex" })).body.code).toBe("level");
    db.db.run(`INSERT INTO crew_outside (crew_id, digest, id, label, url, authors, read_at) VALUES (?, 'd1', 'o1', 'Issue 12 of acme/shop', 'https://github.com/acme/shop/issues/12', '[]', 1)`, [crewId]);
    const setup = (await call<PhoneProjectSetup>("observe", "GET", `/crews/${crewId}`)).body;
    expect(setup.outside).toEqual([{ id: "o1", label: "Issue 12 of acme/shop", url: "https://github.com/acme/shop/issues/12", authors: [] }]);
    expect((await call("respond", "POST", `/crews/${crewId}/trust`, { ids: ["o1"] })).body.code).toBe("level");
    expect((await call("operate", "POST", `/crews/${crewId}/trust`, { ids: ["o1"] })).body.code).toBe("signature");
    // What the trust lets go is in what is signed: in Git also where the user starts every task.
    db.db.run(`UPDATE crews SET autonomy = 'propose' WHERE id = ?`, [crewId]);
    const { op } = await import("../../db-async.ts");
    await op("crew.holdAction", [crewId, { taskId: lead.body.id, kind: "git", text: "Ship it", step: null, decision: null, next: [], seq: null, git: { act: "merge", dir: SHOP, repo: "acme/shop", number: 42, method: "squash" } }, "outside"]);
    const first = await sign("operate", { kind: "crew-outside", taskId: lead.body.id, crewId, outsideId: "o1" }, `POST /crews/${crewId}/trust`, "allow-once");
    expect(first.shown.starts).toEqual(["merge pull request 42 of acme/shop\nMethod: squash\nShip it"]);
    db.db.run(`UPDATE crew_actions SET closed_at = 1 WHERE crew_id = ?`, [crewId]);
    db.db.run(`UPDATE crews SET autonomy = 'run' WHERE id = ?`, [crewId]);
    const signed = await sign("operate", { kind: "crew-outside", taskId: lead.body.id, crewId, outsideId: "o1" }, `POST /crews/${crewId}/trust`, "allow-once");
    expect(signed.shown).toMatchObject({ project: "Shop", outside: { label: "Issue 12 of acme/shop" }, starts: [] });
    expect((await call("operate", "POST", `/crews/${crewId}/trust`, { ids: ["o1"] }, { decision: signed.decision })).status).toBe(200);
    expect((await call<PhoneProjectSetup>("observe", "GET", `/crews/${crewId}`)).body.outside).toEqual([]);
  });

  test("it archives and deletes the project", async () => {
    for (const t of db.tasks.list()) if (t.runId) await orchestrator.cancelRun(t.runId);
    unlock("configure");
    expect((await call("configure", "PATCH", `/crews/${crewId}`, { archived: true })).status).toBe(200);
    expect((await call<PhoneProjectSetup>("observe", "GET", `/crews/${crewId}`)).body.archivedAt).not.toBeNull();
    expect((await call("configure", "DELETE", `/crews/${crewId}`)).status).toBeLessThan(300);
    expect((await call("observe", "GET", `/crews/${crewId}`)).status).toBe(404);
  });
});

describe.skipIf(WINDOWS_SKIP)("a phone sets up Agents, pipelines and harnesses", () => {
  test("an Agent and a pipeline of it", async () => {
    unlock("configure");
    const agent = await call<AgentProfile>("configure", "POST", "/agent-profiles", { name: "Builder", harness: "claude-code", model: "opus", effort: null, mode: "auto", speed: "off", instructions: "Build", skills: ["tdd"] });
    expect(agent.status).toBeLessThan(300);
    const step = (id: string, name: string) => ({ id, name, instructions: "", agentProfileId: agent.body.id, position: { x: 0, y: 0 }, subagents: { profileIds: [], cap: null }, transition: "choose", join: "any" });
    const graph = { steps: [step("a", "Build"), step("b", "Test")], edges: [{ id: "e", from: "a", to: "b", label: "" }], startStepId: "a" };
    const made = await call<Pipeline>("configure", "POST", "/pipelines", { name: "Ship", graph, maxSteps: 10 });
    expect(made.status).toBeLessThan(300);
    expect((await call("configure", "PATCH", `/pipelines/${made.body.id}`, { graph: { ...graph, startStepId: "none" } })).status).toBe(400);
    expect((await call<Pipeline>("configure", "PATCH", `/pipelines/${made.body.id}`, { description: "Builds and tests" })).body.description).toBe("Builds and tests");
    expect((await call("operate", "PATCH", `/pipelines/${made.body.id}`, { description: "x" })).body.code).toBe("level");
    expect((await call("configure", "DELETE", `/pipelines/${made.body.id}`)).status).toBeLessThan(300);
    expect((await call("configure", "DELETE", `/agent-profiles/${agent.body.id}`)).status).toBeLessThan(300);
  });

  test("the choices of every harness in one answer, and nothing that says where it lives", async () => {
    const { body } = await call<LaunchOptions>("observe", "GET", "/launch-options");
    const claude = body.harnesses.find((h) => h.id === "claude-code")!;
    expect(claude).toMatchObject({ kind: "claude-code", builtIn: true, enabled: true, defaultMode: "auto" });
    expect(claude.modes.find((m) => m.id === "auto")!.runsWithoutAsking).toBe(true);
    expect(claude.modes.find((m) => m.id === "ask")!.runsWithoutAsking).toBe(false);
    expect(claude.models.map((m) => m.id)).toContain(claude.defaultModel);
    expect(Object.keys(claude).filter((k) => ["home", "bin", "env", "path"].includes(k))).toEqual([]);
  });

  test("a harness is turned off and back on, and its program stays what it is", async () => {
    expect((await call("configure", "PATCH", "/harnesses/codex", { enabled: false })).status).toBe(200);
    expect(db.harnesses.list().find((h) => h.id === "codex")!.enabled).toBe(false);
    expect((await call("configure", "PATCH", "/harnesses/codex", { bin: "/bin/sh" })).status).toBe(403);
    expect((await call("configure", "PUT", "/preferences/defaultHarness", { value: "claude-code" })).status).toBeLessThan(300);
    expect((await call("configure", "PUT", "/preferences/theme", { value: "dark" })).status).toBe(403);
    expect((await call<LaunchOptions>("observe", "GET", "/launch-options")).body.defaultHarness).toBe("claude-code");
  });
});
