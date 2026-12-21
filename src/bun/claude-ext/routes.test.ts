/**
 * routes.ts (docs/plans/claude-mcp-plugins-parity.md §3.13): scope, the CLI caller's account gate, the response budget and its
 * jobs, error bodies and redaction, against recorded services and a clock the tests move; then the real server with the real
 * services, the Claude stub and a phone's call through the real router.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  EXT_MASK,
  type AccountResponse,
  type ClaudeExtRoute,
  type ClaudeExtRoutes,
  type ExtContext,
  type ExtJob,
  type ExtPending,
  type HooksResponse,
  type PluginOptionsResponse,
  type PluginsResponse,
  type ServersResponse,
} from "../../shared/claude-ext.ts";
import type { AppEvent, Harness, Task } from "../../shared/types.ts";
import type { SdkSessionView } from "../claude-sdk-driver.ts";
import { setupClaudeSdkSuite } from "../claude-sdk-driver-test-util.ts";
import { STUB_SHARED_MCP_URL, seedStubExt } from "../fixtures/claude/index.ts";

const WINDOWS_SKIP = process.platform === "win32";

const { ROOT, orchestrator, readStubLog, pidAlive, until, workdir } = await setupClaudeSdkSuite(() => import("../db.ts"));
const { db, harnesses, claudeExt: store, preferences } = await import("../db.ts");
const { snapshotHarnessState } = await import("../test-harness-state.ts");
const { snapshotTestTasks } = await import("../test-data-dir.ts");
const { API_TOKEN, CLI_TOKEN } = await import("../api-config.ts");
const { claudeExtCensusKey } = await import("../db-core/ops/claude-ext.ts");
const { HostRequestLostError, HostRequestTimeoutError, HostUnsupportedError } = await import("../host/client.ts");
const { ExtOpError } = await import("../host/mode.ts");
const { currentGitHelperAuthority, withGitHelperAuthority } = await import("../core-spawn.ts");
const { getClaudeExt } = await import("./index.ts");
const { makeClaudeExtRoutes } = await import("./routes.ts");
const { makeSessions } = await import("./session.ts");
const { ExtError } = await import("./types.ts");
type Deps = Parameters<typeof makeClaudeExtRoutes>[0];
type Services = ReturnType<Deps["ext"]>;

/* ── Against recorded services ──────────────────────────────────────────── */

const ACCOUNTS: Record<string, string[]> = { solo: ["solo"], first: ["first", "second"], second: ["first", "second"], other: ["other"] };
const TASK_ACCOUNT: Record<string, string> = { t1: "second" };

type Calls = unknown[][];

/** Every method of every service notes its call and answers `{ok: true}`, unless `real` has one at `service.method`. */
function recorded(calls: Calls, real: Record<string, (...args: never[]) => unknown> = {}): Services {
  const method = (name: string) => (...args: unknown[]): unknown => {
    calls.push([name, ...args]);
    const fn = real[name] as ((...a: unknown[]) => unknown) | undefined;
    // An undo answers what the copy after it did (`CopyOutcome`): here, none followed.
    return fn ? fn(...args) : name === "settings.undo" ? { copied: true, stacked: false, kept: [] } : { ok: true };
  };
  const top: Record<string, unknown> = {
    accountsOf: async (scope: { task: string } | { harness: string }) => {
      const id = "task" in scope ? TASK_ACCOUNT[scope.task] : scope.harness;
      if (id === undefined || !ACCOUNTS[id]) throw new ExtError("not-found", "gone");
      return { harnessId: id, accounts: ACCOUNTS[id] };
    },
    accountsOfBackup: (id: string) => (id === "of-other" ? ["other", "left-the-stack"] : []),
  };
  return new Proxy(top, {
    get: (_t, service: string) => top[service] ?? new Proxy({}, { get: (_s, name: string) => method(`${service}.${name}`) }),
  }) as unknown as Services;
}

interface Rig {
  calls: Calls;
  gated: string[][];
  told: AppEvent[];
  ask(route: ClaudeExtRoute, o?: { query?: string; param?: string; body?: unknown; given?: unknown }): Promise<{ status: number; body: Record<string, unknown>; text: string }>;
}

function rig(real: Record<string, (...args: never[]) => unknown> = {}, over: Partial<Deps> = {}): Rig {
  const calls: Calls = [];
  const gated: string[][] = [];
  const told: AppEvent[] = [];
  const router = makeClaudeExtRoutes({
    ext: () => recorded(calls, { "sessions.live": () => [], ...real }),
    gateAccounts: async (_req, ids) => (gated.push([...ids]), null),
    restartSession: async (taskId) => (calls.push(["restart", taskId]), { ok: true }),
    taskChanged: (taskId) => void calls.push(["taskChanged", taskId]),
    tell: (e) => void told.push(e),
    headers: () => ({ "x-cors": "1" }),
    ...over,
  });
  return {
    calls, gated, told,
    async ask(route, { query = "harness=solo", param = "x", body, given } = {}) {
      const method = route.slice(0, route.indexOf(" "));
      const req = new Request(`http://127.0.0.1/any?${query}`, { method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
      (req as unknown as { params: Record<string, string> }).params = { name: param, id: param };
      const res = await router.handle(route, req, given);
      const text = await res.text();
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("x-cors")).toBe("1");
      return { status: res.status, body: JSON.parse(text) as Record<string, unknown>, text };
    },
  };
}

const S = { harness: "solo" };
const T = { task: "t1" };
const FOLDER_AND_PRINT = { folder: "/repo", fingerprint: "f" };
const BODY = { some: "body" };
type Expected = { query?: string; param?: string; body?: unknown; calls: unknown[][] };
const SERVERS_EMPTY = { context: { harnessId: "solo" }, servers: [], censusAt: null };

/** What each route hands to which service. A route that is missing here does not compile. */
const EVERY_ROUTE: Record<Exclude<ClaudeExtRoute, "GET /claude-ext/jobs/:id">, Expected> = {
  "GET /claude-ext/overview": { query: "task=t1", calls: [["notices.overview", "t1"]] },
  "GET /claude-ext/servers": { calls: [["servers.list", S]] },
  "POST /claude-ext/servers": { body: BODY, calls: [["servers.add", S, BODY]] },
  "PUT /claude-ext/servers/:name": { param: "a b", body: BODY, calls: [["servers.edit", S, "a b", BODY]] },
  "DELETE /claude-ext/servers/:name": { query: "harness=solo&scope=user", calls: [["servers.remove", S, "x", "user", false]] },
  "POST /claude-ext/servers/:name/toggle": { query: "task=t1", body: { enabled: false }, calls: [["servers.toggle", T, "x", false]] },
  "POST /claude-ext/servers/:name/reconnect": { calls: [["servers.reconnect", S, "x"]] },
  "POST /claude-ext/servers/:name/sign-in": { calls: [["servers.startSignIn", S, "x"]] },
  "POST /claude-ext/servers/:name/sign-in/callback": { body: { url: "http://localhost:1/cb" }, calls: [["servers.submitCallback", S, "x", "http://localhost:1/cb"]] },
  "POST /claude-ext/servers/:name/sign-in/cancel": { calls: [["servers.cancelSignIn", S, "x"]] },
  "POST /claude-ext/servers/:name/sign-out": { calls: [["servers.signOut", S, "x"]] },
  "POST /claude-ext/connectors": { body: BODY, calls: [["servers.addConnector", S, BODY]] },
  "GET /claude-ext/census": { calls: [["census.stored", "solo"]] },
  "POST /claude-ext/census": { calls: [["census.run", "solo"], ["notices.changed", "solo"]] },
  "PUT /claude-ext/census": { body: { server: "plugin:p:s", connector: "Notes" }, calls: [["census.pick", "solo", "plugin:p:s", "Notes"], ["notices.changed", "solo"], ["census.stored", "solo"]] },
  "POST /claude-ext/project-servers/:name/approve": { body: FOLDER_AND_PRINT, calls: [["servers.approve", S, "x", FOLDER_AND_PRINT]] },
  "POST /claude-ext/project-servers/:name/reject": { body: FOLDER_AND_PRINT, calls: [["servers.reject", S, "x", FOLDER_AND_PRINT]] },
  "POST /claude-ext/asks/:id/answer": { query: "task=t1", param: "ask-1", body: { action: "decline" }, calls: [["asks.answerParkedAsk", "t1", "ask-1", { action: "decline" }], ["taskChanged", "t1"]] },
  "GET /claude-ext/plugins": { calls: [["plugins.list", S]] },
  "POST /claude-ext/plugins/install": { body: BODY, calls: [["plugins.install", S, BODY]] },
  "GET /claude-ext/plugins/:id": { calls: [["plugins.details", S, "x"]] },
  "POST /claude-ext/plugins/:id/update": { body: BODY, calls: [["plugins.update", S, "x", BODY]] },
  "POST /claude-ext/plugins/:id/turn-on": { body: BODY, calls: [["plugins.enable", S, "x", BODY]] },
  "POST /claude-ext/plugins/:id/turn-off": { body: BODY, calls: [["plugins.disable", S, "x", BODY]] },
  "POST /claude-ext/plugins/:id/uninstall": { body: BODY, calls: [["plugins.uninstall", S, "x", BODY]] },
  "GET /claude-ext/plugins/:id/options": { calls: [["plugins.options", S, "x"]] },
  "PUT /claude-ext/plugins/:id/options": { body: BODY, calls: [["plugins.setOptions", S, "x", BODY]] },
  "POST /claude-ext/marketplaces": { body: BODY, calls: [["plugins.addMarketplace", S, BODY]] },
  "DELETE /claude-ext/marketplaces/:name": { calls: [["plugins.removeMarketplace", S, "x"]] },
  "POST /claude-ext/marketplaces/:name/update": { calls: [["plugins.updateMarketplace", S, "x"]] },
  "GET /claude-ext/skills": { calls: [["skills.list", S]] },
  "POST /claude-ext/skills": { body: BODY, calls: [["skills.create", S, BODY]] },
  "POST /claude-ext/skills/reload": { calls: [["skills.reload", S]] },
  "PUT /claude-ext/skills/:name/state": { body: BODY, calls: [["skills.setState", S, "x", BODY]] },
  "POST /claude-ext/skills/import/preview": { body: BODY, calls: [["skills.previewImport", S, BODY]] },
  "POST /claude-ext/skills/import": { body: BODY, calls: [["skills.importPreviewed", S, BODY]] },
  "GET /claude-ext/rules": { calls: [["rules.list", S]] },
  "POST /claude-ext/rules": { body: BODY, calls: [["rules.add", S, BODY]] },
  "POST /claude-ext/rules/remove": { body: BODY, calls: [["rules.remove", S, BODY]] },
  "POST /claude-ext/folders": { body: BODY, calls: [["rules.addFolder", S, BODY]] },
  "POST /claude-ext/folders/remove": { body: BODY, calls: [["rules.removeFolder", S, BODY]] },
  "GET /claude-ext/hooks": { calls: [["hooks.list", S]] },
  "POST /claude-ext/hooks": { body: BODY, calls: [["hooks.add", S, BODY]] },
  "POST /claude-ext/hooks/update": { body: BODY, calls: [["hooks.update", S, BODY]] },
  "POST /claude-ext/hooks/remove": { body: BODY, calls: [["hooks.remove", S, BODY]] },
  "POST /claude-ext/settings/undo": { body: { backupId: "b" }, calls: [["settings.undo", "b"], ["propagate.afterChange", "solo", { kind: "settings" }]] },
  "GET /claude-ext/account": { calls: [["account.get", S]] },
  "POST /claude-ext/account/sign-in": { calls: [["account.startSignIn", S]] },
  "POST /claude-ext/account/sign-in/code": { body: { code: "c#s" }, calls: [["account.submitCode", S, { code: "c#s" }]] },
  "POST /claude-ext/reload": { calls: [["sessions.get", S], ["propagate.reload", { child: true }]] },
  "POST /claude-ext/session/apply": { query: "task=t1", body: { mode: "now" }, calls: [["sessions.live"], ["propagate.apply", { taskId: "t1" }, "now"]] },
  "POST /claude-ext/session/restart": { query: "task=t1", calls: [["restart", "t1"]] },
};
const ROUTES = Object.entries(EVERY_ROUTE) as [ClaudeExtRoute, Expected][];
/** Answers with the shape their route looks into. */
const SHAPES = {
  "servers.list": () => SERVERS_EMPTY,
  "servers.add": () => ({ ok: true, added: [], failed: [] }),
  "plugins.list": () => ({ installed: [] }),
  "plugins.options": () => ({ options: [] }),
  "hooks.list": () => ({ hooks: [] }),
  "sessions.live": () => [{ taskId: "t1" }],
  "sessions.get": () => ({ child: true }),
};

describe("every route", () => {
  test.each(ROUTES)("%s reaches its service and answers an object", async (route, { query, param, body, calls }) => {
    const r = rig(SHAPES);
    const { status, body: answer } = await r.ask(route, { query, param, body });
    expect([status, r.calls]).toEqual([200, calls]);
    expect(Array.isArray(answer)).toBe(false);
    expect(typeof answer).toBe("object");
  });

  test("each change asks for access to every account of the stack before any service does anything; a read does not", async () => {
    for (const [route, { query, param, body }] of ROUTES) {
      const scope = query?.startsWith("task=") ? query : (query ?? "harness=solo").replace("harness=solo", "harness=first");
      const allowed = rig(SHAPES);
      await allowed.ask(route, { query: scope, param, body });
      expect(allowed.gated, route).toEqual(route.startsWith("GET ") ? [] : [["first", "second"]]);
      if (route.startsWith("GET ")) continue;

      const r = rig(SHAPES, { gateAccounts: async () => new Response(JSON.stringify({ error: "no", code: "path-not-accessible" }), { status: 403, headers: { "content-type": "application/json", "x-cors": "1" } }) });
      const refused = await r.ask(route, { query: scope, param, body });
      expect([refused.status, refused.body.code, r.calls], route).toEqual([403, "path-not-accessible", []]);
    }
  });

  test("a body that is missing, no JSON, or no object is invalid, and reaches nothing", async () => {
    for (const [route, { query, body }] of ROUTES.filter(([, e]) => e.body !== undefined)) {
      expect(body).toBeDefined();
      for (const bad of [undefined, "{not json", "[]", '"text"', "null"]) {
        const r = rig(SHAPES);
        const res = await r.ask(route, { query, body: bad });
        expect([res.status, res.body.code, r.calls], `${route} ${bad}`).toEqual([400, "invalid", []]);
      }
    }
  });

  test("an undo also asks for the account whose file comes back and those that get an entry of their own back, and tells the first one's sessions", async () => {
    const r = rig();
    await r.ask("POST /claude-ext/settings/undo", { body: { backupId: "of-other" } });
    expect(r.gated).toEqual([["solo", "other", "left-the-stack"]]);
    expect(r.calls).toContainEqual(["propagate.afterChange", "other", { kind: "settings" }]);
  });

  test("an undo whose sessions could not be told is still an undo that was made (review 9, S22)", async () => {
    const log = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = rig({ "propagate.afterChange": () => Promise.reject(new Error("TOKEN=abc-123")) });
      expect(await r.ask("POST /claude-ext/settings/undo", { body: { backupId: "b" } })).toMatchObject({ status: 200, body: { ok: true } });
      expect(log.mock.calls.flat().join(" ")).toContain("an undo is stored");
      expect(JSON.stringify(log.mock.calls)).not.toContain("abc-123");
    } finally {
      log.mockRestore();
    }
  });

  test("an undo on a stack answers what the copy after it did, as every other change does (R2-S2)", async () => {
    const kept = [{ harnessId: "backup", label: "Backup", kind: "setting", text: "MCP server files" }];
    const answer = async (copy: object) => (await rig({ "settings.undo": async () => copy }).ask("POST /claude-ext/settings/undo", { body: { backupId: "b" } })).body;
    expect(await answer({ copied: false, stacked: true, kept, note: "Saved on First." })).toEqual({ ok: true, mirrored: false, kept, note: "Saved on First." });
    expect(await answer({ copied: true, stacked: true, kept: [] })).toEqual({ ok: true, mirrored: true });
    // An account in no stack, or a repository's file: no copy follows, and nothing is said about one.
    expect(await answer({ copied: true, stacked: false, kept: [] })).toEqual({ ok: true });
  });

  test("a removal says whether the person asked to remove the server where it is their own", async () => {
    const r = rig();
    await r.ask("DELETE /claude-ext/servers/:name", { query: "harness=solo&scope=user&own=1" });
    await r.ask("DELETE /claude-ext/servers/:name", { query: "harness=solo&scope=user&own=yes" });
    expect(r.calls).toEqual([["servers.remove", S, "x", "user", true], ["servers.remove", S, "x", "user", false]]);
  });

  test("a body server.ts has read is used as it is", async () => {
    const r = rig();
    await r.ask("POST /claude-ext/skills/import/preview", { given: { path: "/skills", git: undefined } });
    expect(r.calls).toEqual([["skills.previewImport", S, { path: "/skills", git: undefined }]]);
  });
});

describe("scope", () => {
  test("exactly one of task and harness, once and with a value", async () => {
    for (const query of ["", "task=", "harness=", "task=t1&harness=solo", "task=t1&task=t1", "harness=solo&harness=first", "scope=user"]) {
      for (const route of ["GET /claude-ext/rules", "POST /claude-ext/rules"] as const) {
        const r = rig();
        const res = await r.ask(route, { query, ...(route.startsWith("POST") ? { body: BODY } : {}) });
        expect([res.status, res.body.code, r.calls, r.gated], `${route}?${query}`).toEqual([400, "invalid", [], []]);
      }
    }
  });

  test("a route about a session takes a task only", async () => {
    for (const route of ["GET /claude-ext/overview", "POST /claude-ext/servers/:name/toggle", "POST /claude-ext/asks/:id/answer", "POST /claude-ext/session/apply", "POST /claude-ext/session/restart"] as const) {
      const r = rig(SHAPES);
      const res = await r.ask(route, { query: "harness=solo", body: route.startsWith("GET") ? undefined : EVERY_ROUTE[route].body });
      expect([res.status, res.body.code, r.calls], route).toEqual([400, "invalid", []]);
    }
  });

  test("a value a route checks itself is refused before the service", async () => {
    for (const [route, o] of [
      ["DELETE /claude-ext/servers/:name", {}],
      ["DELETE /claude-ext/servers/:name", { query: "harness=solo&scope=managed" }],
      ["POST /claude-ext/servers/:name/toggle", { query: "task=t1", body: { enabled: "no" } }],
      ["POST /claude-ext/session/apply", { query: "task=t1", body: { mode: "later" } }],
      ["PUT /claude-ext/census", { body: { server: "s" } }],
    ] as const) {
      const r = rig(SHAPES);
      const res = await r.ask(route, o);
      expect([res.status, res.body.code, r.calls], route).toEqual([400, "invalid", []]);
    }
  });
});

describe("the census route", () => {
  test("a pick can be taken back: a null connector reaches the census as null", async () => {
    const r = rig(SHAPES);
    const res = await r.ask("PUT /claude-ext/census", { body: { server: "plugin:p:s", connector: null } });
    expect(res.status).toBe(200);
    expect(r.calls[0]).toEqual(["census.pick", "solo", "plugin:p:s", null]);
  });
});

describe("the session routes", () => {
  test("apply with no session starts none and says what happens instead", async () => {
    const r = rig();
    const { status, body } = await r.ask("POST /claude-ext/session/apply", { query: "task=t1", body: { mode: "now" } });
    expect([status, body.waiting, body.held]).toEqual([200, 0, false]);
    expect(body.note).toContain("no running session");
    expect(r.calls).toEqual([["sessions.live"]]);
  });

  test("a reload for a task goes to its own session, not to a helper's", async () => {
    const r = rig({ ...SHAPES, "propagate.reload": () => ({ errorCount: 2, waiting: 1, held: true }) });
    const { body } = await r.ask("POST /claude-ext/reload", { query: "task=t1" });
    expect(body).toEqual({ ok: true, errorCount: 2, waiting: 1, held: true });
    expect(r.calls).toEqual([["sessions.live"], ["propagate.reload", { taskId: "t1" }]]);
  });

  test("a restart that is refused says why", async () => {
    for (const [code, status] of [["ext-busy", 409], ["ext-not-confirmed", 504], ["not-found", 404]] as const) {
      const r = rig({}, { restartSession: async () => ({ ok: false, code }) });
      const res = await r.ask("POST /claude-ext/session/restart", { query: "task=t1" });
      expect([res.status, res.body.code]).toEqual([status, code]);
    }
  });

  test("R4-S23: only a restart refused because Claude works says that it does", async () => {
    const said = async (notReady: boolean) => {
      const r = rig({}, { restartSession: async () => ({ ok: false, code: "ext-busy", ...(notReady ? { notReady: true as const } : {}) }) });
      const res = await r.ask("POST /claude-ext/session/restart", { query: "task=t1" });
      expect([res.status, res.body.code]).toEqual([409, "ext-busy"]);
      return res.body.error as string;
    };
    expect(await said(false)).toBe("Claude is still working on this task. Restart the session when it is done.");
    const other = await said(true);
    expect(other).not.toContain("working");
    expect(other).toContain("Try again in a moment");
  });
});

describe("the response budget", () => {
  const LONG = ROUTES.filter(([, e]) => e.calls.some(([name]) => ["servers.add", "plugins.install", "census.run", "propagate.reload"].includes(name as string)));
  const job = (r: Rig, id: unknown) => r.ask("GET /claude-ext/jobs/:id", { param: String(id) });

  test("a slow change answers 202 within 1.5 s, the job its result, and ten minutes after its end nothing", async () => {
    let at = 1_000;
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const r = rig({ "plugins.install": () => promise }, { now: () => at });
    const before = performance.now();
    const first = await r.ask("POST /claude-ext/plugins/install", { query: "task=t1", body: BODY });
    const took = performance.now() - before;
    expect(took).toBeGreaterThan(1_300);
    expect(took).toBeLessThan(1_800);
    expect([first.status, first.body.pending]).toEqual([202, true]);
    const id = first.body.jobId;
    expect(await job(r, id)).toMatchObject({ status: 200, body: { state: "running" } });
    expect(r.told).toEqual([]);

    // A job that runs longer than one is kept is still there when it ends.
    at += 60 * 60_000;
    expect((await job(r, id)).body).toEqual({ state: "running" });
    resolve({ ok: true, id: "notes@market", waiting: 0, held: false, needsOptions: false, note: "left to know" });
    await until(async () => r.told.length > 0, 5_000, "the app to be told");
    expect(r.told).toEqual([{ type: "claude_ext_changed", harnessId: "second", taskId: "t1" }]);
    const ended = { state: "done", result: { ok: true, id: "notes@market", waiting: 0, held: false, needsOptions: false, note: "left to know" } };
    expect((await job(r, id)).body).toEqual(ended);
    at += 10 * 60_000 - 1;
    expect((await job(r, id)).body).toEqual(ended);
    at += 1;
    expect(await job(r, id)).toMatchObject({ status: 404, body: { code: "not-found" } });
  }, 20_000);

  test("a job that fails keeps its status, code and fields", async () => {
    const { promise, reject } = Promise.withResolvers<unknown>();
    const r = rig({ "plugins.install": () => promise }, { budgetMs: 1 });
    const { body } = await r.ask("POST /claude-ext/plugins/install", { body: BODY });
    reject(new ExtError("ext-confirm-command", "Confirm it.", { command: "npx thing", hash: "h" }));
    await until(async () => r.told.length > 0, 5_000, "the app to be told");
    expect(r.told).toEqual([{ type: "claude_ext_changed", harnessId: "solo" }]);
    expect((await job(r, body.jobId)).body).toEqual({ state: "failed", status: 409, error: { error: "Confirm it.", code: "ext-confirm-command", command: "npx thing", hash: "h" } });
  });

  test("a command to confirm is shown with what would hide or turn its text written out; its hash is as Claude gave it (review 9, S7)", async () => {
    const command = "npx thing\n\u001b[2Ksafe \u202egnp.sj\u0007";
    const r = rig({ "plugins.install": () => { throw new ExtError("ext-confirm-command", "Confirm it.", { command, hash: "h\u0007" }); } });
    const { status, body } = await r.ask("POST /claude-ext/plugins/install", { body: BODY });
    expect([status, body.hash]).toEqual([409, "h\u0007"]);
    const shown = body.command as string;
    expect(shown.split("\n")).toHaveLength(2);
    expect(shown.split("\n")[0]).toBe("npx thing");
    expect(shown).toContain("safe ");
    expect(shown).not.toMatch(/[\u001b\u0007\u202e]/);
  });

  test("a job that fails with anything else says nothing of it, and a database failure is told as the routes layer does", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const [err, status, error] of [
        [new Error("stdout: TOKEN=abc-123-secret"), 500, { error: "Something went wrong in Agetor. Try again." }],
        [Object.assign(new Error("x"), { name: "DbRestartingError" }), 503, { error: "database restarting", code: "db-restarting" }],
        [Object.assign(new Error("x"), { name: "DbUnavailableError" }), 503, { error: "database unavailable", code: "db-unavailable" }],
      ] as const) {
        const { promise, reject } = Promise.withResolvers<unknown>();
        const r = rig({ "plugins.install": () => promise }, { budgetMs: 1 });
        const { body } = await r.ask("POST /claude-ext/plugins/install", { body: BODY });
        reject(err);
        await until(async () => r.told.length > 0, 5_000, "the app to be told");
        expect((await job(r, body.jobId)).body).toEqual({ state: "failed", status, error });
      }
      expect(JSON.stringify(log.mock.calls)).not.toContain("abc-123");
    } finally {
      log.mockRestore();
    }
  });

  test("exactly the routes whose type says so answer pending", async () => {
    expect(LONG).toHaveLength(4);
    const contract = readFileSync(path.join(import.meta.dir, "../../shared/claude-ext.ts"), "utf8");
    const ends = Promise.withResolvers<unknown>();
    const control = rig({ "plugins.install": () => ends.promise }, { budgetMs: 1 });
    for (const [route, { query, param, body, calls }] of ROUTES) {
      if (route.startsWith("GET ") || route.endsWith("/cancel")) continue;
      const line = contract.split("\n").find((l) => l.startsWith(`  "${route}":`))!;
      const { promise, resolve } = Promise.withResolvers<unknown>();
      const real = Object.fromEntries(calls.filter(([n]) => !String(n).startsWith("sessions.") && n !== "restart" && n !== "taskChanged").map(([n]) => [String(n), () => promise]));
      const r: Rig = rig({ ...SHAPES, ...real }, { budgetMs: 1, restartSession: (id) => (r.calls.push(["restart", id]), promise as Promise<{ ok: true }>) });
      const asked = r.ask(route, { query, param, body });
      const pending = line.includes("ExtReply<");
      if (pending) expect((await asked).status, route).toBe(202);
      else {
        await until(async () => r.calls.length > 0, 5_000, `${route} to be asked`);
        // One with a budget, asked after it: once that one's budget is over, so would this one's be. It answers 200 below only
        // when it has none.
        expect((await control.ask("POST /claude-ext/plugins/install", { body: BODY })).status).toBe(202);
      }
      resolve({ ok: true, failed: [], options: [] });
      if (!pending) expect((await asked).status, route).toBe(200);
      else await until(async () => r.told.length > 0, 5_000, route);
    }
    ends.resolve({ ok: true });
    await until(async () => control.told.length === control.calls.length, 5_000, "the controls to end");
  }, 30_000);

  test("a change of a skill, a rule, a folder, a hook or an undo answers within the budget and goes on as a job", async () => {
    const routes = ["POST /claude-ext/skills", "POST /claude-ext/skills/reload", "PUT /claude-ext/skills/:name/state", "POST /claude-ext/rules", "POST /claude-ext/rules/remove", "POST /claude-ext/folders", "POST /claude-ext/folders/remove", "POST /claude-ext/hooks", "POST /claude-ext/hooks/update", "POST /claude-ext/hooks/remove", "POST /claude-ext/settings/undo"] as const;
    for (const route of routes) {
      const { query, param, body, calls } = EVERY_ROUTE[route];
      const { promise, resolve } = Promise.withResolvers<unknown>();
      const name = String(calls.find(([n]) => !String(n).startsWith("sessions.") && !String(n).startsWith("propagate."))![0]);
      const r = rig({ ...SHAPES, [name]: () => promise }, { budgetMs: 1 });
      const asked = await Promise.race([r.ask(route, { query, param, body }), Bun.sleep(1_000).then(() => null)]);
      expect(asked?.status, route).toBe(202);
      // An undo answers what its copy to the stack did.
      resolve(route === "POST /claude-ext/settings/undo" ? { copied: true, stacked: false, kept: [] } : { ok: true });
      await until(async () => r.told.length > 0, 5_000, route);
      expect((await job(r, asked!.body.jobId)).body, route).toMatchObject({ state: "done" });
    }
  }, 30_000);

  test("a change accepts the replacements its request names, also as a job, and says which ones without a secret", async () => {
    const { acceptToken, assertReplacements } = await import("./account-write.ts");
    const { ACCEPT_REPLACE_PARAM } = await import("../../shared/claude-ext.ts");
    const secret = "sk-not-a-real-0123456789";
    const replaced = { harnessId: "second", label: "\u001b[31mWork\u001b[0m", kind: "rule" as const, text: `Bash(curl -H "x: ${secret}" https://u:${secret}@h.example.invalid)` };
    const body = { definition: { type: "http", url: "https://h.example.invalid", headers: { Authorization: `Bearer ${secret}` } } };
    for (const budgetMs of [60_000, 1]) {
      const r = rig({ "servers.add": async () => (assertReplacements([replaced]), { ok: true, added: ["x"], failed: [], waiting: 0, held: false }) }, { budgetMs });
      const outcome = async (query: string) => {
        const res = await r.ask("POST /claude-ext/servers", { query, body });
        if (res.status !== 202) return res;
        await until(async () => (await job(r, res.body.jobId)).body.state !== "running", 5_000, "the job to end");
        const ended = (await job(r, res.body.jobId)).body as { state: string; status?: number; error?: Record<string, unknown>; result?: unknown };
        return ended.state === "failed" ? { status: ended.status, body: ended.error!, text: JSON.stringify(ended) } : { status: 200, body: ended.result as Record<string, unknown>, text: JSON.stringify(ended) };
      };
      const refused = await outcome("harness=solo");
      expect([refused.status, refused.body.code, refused.body.accept], String(budgetMs)).toEqual([409, "ext-stack-replaces", acceptToken([replaced])]);
      expect(refused.body.replaces, String(budgetMs)).toEqual([{ harnessId: "second", kind: "rule", label: "Work", text: `Bash(curl -H "x: ${EXT_MASK}" https://${EXT_MASK}@h.example.invalid)` }]);
      expect(refused.text).not.toContain(secret);
      const accepted = await outcome(`harness=solo&${ACCEPT_REPLACE_PARAM}=${refused.body.accept as string}`);
      expect([accepted.status, accepted.body.ok], String(budgetMs)).toEqual([200, true]);
    }
  }, 30_000);

  test("a change holds the sessions it uses until it ends, however it ends", async () => {
    const { changesUnderWay } = await import("./session.ts");
    const seen: boolean[] = [];
    for (const end of ["answer", "throw"] as const) {
      const r = rig({ "rules.add": async () => {
        seen.push(changesUnderWay());
        await Bun.sleep(5);
        if (end === "throw") throw new ExtError("invalid", "no");
        return { ok: true };
      } });
      await r.ask("POST /claude-ext/rules", { body: BODY });
      seen.push(changesUnderWay());
    }
    expect(seen).toEqual([true, false, true, false]);
  });

  test("a job nobody knows is not-found, with or without a scope", async () => {
    for (const query of ["", "harness=solo", "task=gone"]) expect(await rig().ask("GET /claude-ext/jobs/:id", { query, param: "nope" })).toMatchObject({ status: 404, body: { code: "not-found" } });
  });
});

describe("shared reads", () => {
  test("equal reads that run `claude` share one answer while it is on its way; another scope or plugin does not", async () => {
    const waiting: ((v: unknown) => void)[] = [];
    const r = rig({ "plugins.list": () => new Promise((resolve) => waiting.push(resolve)), "plugins.details": () => ({ id: "p" }) });
    const asked = [r.ask("GET /claude-ext/plugins"), r.ask("GET /claude-ext/plugins"), r.ask("GET /claude-ext/plugins", { query: "harness=other" })];
    await until(async () => waiting.length === 2, 5_000, "both scopes to be read");
    for (const [i, resolve] of waiting.entries()) resolve({ installed: [], n: i });
    expect((await Promise.all(asked)).map((a) => a.body.n)).toEqual([0, 0, 1]);
    await Promise.all(["p1", "p2"].map((param) => r.ask("GET /claude-ext/plugins/:id", { param })));
    expect(r.calls.filter(([n]) => n === "plugins.details")).toHaveLength(2);
    // Nothing is kept once it was answered.
    const again = r.ask("GET /claude-ext/plugins");
    await until(async () => waiting.length === 3, 5_000, "a new read");
    waiting[2]!({ installed: [], n: 2 });
    expect((await again).body.n).toBe(2);
  });

  test("a read that may use the app's Git permission and one that may not never share an answer", async () => {
    // The plugin list, details and options ask Git about the task's folder, and a CLI caller must not hear what only the app may see.
    for (const [route, service] of [
      ["GET /claude-ext/plugins", "plugins.list"], ["GET /claude-ext/plugins/:id", "plugins.details"], ["GET /claude-ext/plugins/:id/options", "plugins.options"],
    ] as [ClaudeExtRoute, string][]) {
      const waiting: (() => void)[] = [];
      const r = rig({ [service]: () => {
        const seen = currentGitHelperAuthority() ? "the app's" : "a CLI caller's";
        return new Promise((resolve) => waiting.push(() => resolve({ installed: [], options: [], seen })));
      } });
      const asked = [true, false, true].map((app) => withGitHelperAuthority(app, () => r.ask(route)));
      await until(async () => waiting.length === 2, 5_000, "one read for each permission");
      for (const answer of waiting) answer();
      expect((await Promise.all(asked)).map((a) => a.body.seen)).toEqual(["the app's", "a CLI caller's", "the app's"]);
      expect(waiting).toHaveLength(2);
    }
  });

  test("a read after a change never joins one from before it, and a failed read is shared as a failure and then forgotten", async () => {
    const waiting: PromiseWithResolvers<unknown>[] = [];
    const r = rig({ "plugins.list": () => (waiting.push(Promise.withResolvers()), waiting.at(-1)!.promise) });
    const old = r.ask("GET /claude-ext/plugins");
    await until(async () => waiting.length === 1, 5_000, "the first read");
    await r.ask("POST /claude-ext/plugins/install", { body: BODY });
    const fresh = r.ask("GET /claude-ext/plugins");
    await until(async () => waiting.length === 2, 5_000, "a read of its own");
    waiting[0]!.reject(new ExtError("ext-claude-failed", "no"));
    expect((await old).status).toBe(502);
    // The old one's end does not take the new one out of reach.
    const joined = r.ask("GET /claude-ext/plugins");
    // No step of a read but the service itself needs more than the microtasks that run before this.
    await new Promise((resolve) => setImmediate(resolve));
    expect(waiting).toHaveLength(2);
    waiting[1]!.resolve({ installed: [] });
    expect([(await fresh).status, (await joined).status]).toEqual([200, 200]);
  });
});

describe("errors", () => {
  test("an ExtError answers its status, code and own fields; its text has no secret of the request and no control character", async () => {
    const secret = "sk-not-a-real-0123456789";
    const r = rig({ "servers.add": () => {
      throw new ExtError("ext-claude-failed", `\u001b[31mserver said ${secret}\u001b[0m\u0007 at https://u:${secret}@h.example.invalid/x?k=${secret}\nsecond line`, { link: "https://example.invalid/connectors" });
    } });
    const res = await r.ask("POST /claude-ext/servers", { body: { definition: { type: "http", url: "https://h.example.invalid", headers: { Authorization: `Bearer ${secret}` } } } });
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ code: "ext-claude-failed", link: "https://example.invalid/connectors", error: `server said ${EXT_MASK} at https://${EXT_MASK}@h.example.invalid/x?k=${EXT_MASK}\nsecond line` });
  });

  test.each([
    ["a pasted line", "POST /claude-ext/servers", "servers.add", { line: "claude mcp add x -e API_KEY=v4lue-of-9 -- npx x" }, "v4lue-of-9"],
    ["pasted JSON", "POST /claude-ext/servers", "servers.add", { json: '{"x":{"command":"npx","env":{"PLAIN":"v4lue-of-9"}}}' }, "v4lue-of-9"],
    ["a client secret", "POST /claude-ext/servers", "servers.add", { clientSecret: "v4lue-of-9" }, "v4lue-of-9"],
    ["a plugin option", "PUT /claude-ext/plugins/:id/options", "plugins.setOptions", { values: { a: "v4lue-of-9", b: ["w0rd-of-8"] } }, "v4lue-of-9 w0rd-of-8"],
    ["a sign-in code", "POST /claude-ext/account/sign-in/code", "account.submitCode", { code: "c0de-of-7#st4te-of-7" }, "c0de-of-7 st4te-of-7"],
    ["a callback", "POST /claude-ext/servers/:name/sign-in/callback", "servers.submitCallback", { url: "http://localhost:1/cb?code=v4lue-of-9" }, "v4lue-of-9"],
  ] as const)("%s is never repeated in an error", async (_what, route, service, body, secret) => {
    const r = rig({ [service]: () => {
      throw new ExtError("ext-claude-failed", `refused: ${secret} end`);
    } });
    const res = await r.ask(route, { body });
    expect(res.status).toBe(502);
    for (const part of secret.split(" ")) expect(res.text).not.toContain(part);
    expect(res.body.error).toStartWith("refused: ");
    expect(res.body.error).toEndWith(" end");
  });

  test("anything else is a 500 that says nothing of it, in the answer and in the log", async () => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      const r = rig({ "servers.list": () => {
        throw new TypeError("claude printed: sk-raw-output");
      } });
      const res = await r.ask("GET /claude-ext/servers");
      expect([res.status, res.body]).toEqual([500, { error: "Something went wrong in Agetor. Try again." }]);
      expect(log.mock.calls).toEqual([["[agetor:claude-ext] GET /claude-ext/servers failed: TypeError"]]);
    } finally {
      log.mockRestore();
    }
  });

  test("a database worker error goes to the routes layer, which answers it", async () => {
    for (const name of ["DbRestartingError", "DbUnavailableError"]) {
      const err = Object.assign(new Error("x"), { name });
      const r = rig({ "rules.list": () => Promise.reject(err) });
      expect(await r.ask("GET /claude-ext/rules").then(() => null, (e: unknown) => e)).toBe(err);
    }
  });

  test("what the host says about a request becomes its code", async () => {
    const harness = { id: "a", kind: "claude-code", label: "A", home: null, bin: null, env: {} } as unknown as Harness;
    const ask = async (failure: Error, op: "toggle" | "auth-start"): Promise<Record<string, unknown>> => {
      const row = { hostId: "h", taskId: "t1", harnessId: "a", cwd: ROOT, connected: true, turnOpen: false, finishedTurns: 0 } as unknown as SdkSessionView;
      const sessions = makeSessions({
        driver: { view: () => [row], request: () => Promise.reject(failure), setBusy: () => {} },
        launchHold: async () => ({ settings: {}, strict: false, pending: [] }),
        config: { resolveRepoRoots: async () => "outside" as const } as never,
        getTask: async () => ({ id: "t1", agent: "a" }) as Task,
        getHarness: async () => harness,
        isTrusted: async () => true,
        claudeVersion: () => "2.1.200",
      });
      const r = rig({ "servers.toggle": async () => (await sessions.get({ task: "t1" })).call(op, { name: "x", enabled: true }) });
      const { status, body } = await r.ask("POST /claude-ext/servers/:name/toggle", { query: "task=t1", body: { enabled: true } });
      return { status, ...body, error: typeof body.error };
    };
    expect(await ask(new HostRequestLostError(), "toggle")).toEqual({ status: 504, code: "ext-not-confirmed", error: "string" });
    expect(await ask(new HostRequestTimeoutError("toggle", 5), "toggle")).toEqual({ status: 504, code: "ext-not-confirmed", error: "string" });
    expect(await ask(new HostUnsupportedError("old"), "toggle")).toEqual({ status: 409, code: "ext-unsupported", error: "string" });
    expect(await ask(new ExtOpError("unsupported", "no"), "toggle")).toEqual({ status: 409, code: "ext-cli-too-old", needs: "2.1.348", version: "2.1.200", error: "string" });
    expect(await ask(new ExtOpError("unsupported", "no"), "auth-start")).toEqual({ status: 409, code: "ext-signin-unsupported", terminal: true, error: "string" });
  });
});

describe("what leaves the core", () => {
  const context = { harnessId: "solo" } as ExtContext;
  const SECRET = "v4lue-nobody-may-see";

  test("no header or environment value is in a list, even when a service forgot to mask it; a project server's own text is", async () => {
    const config = { type: "http", url: `https://h.example.invalid/mcp?token=${SECRET}`, headers: { Authorization: `Bearer ${SECRET}`, "X-Plain": SECRET } };
    const answers: Record<string, unknown> = {
      "servers.list": { context, strict: null, holdOff: false, censusAt: null, servers: [
        { name: "a", config, error: `refused ${SECRET}`, actions: [], tools: ["t"] },
        { name: "b", config: { command: "npx", args: ["--api-key", SECRET], env: { PLAIN: SECRET } }, actions: [] },
        { name: "c", config: null, actions: [], project: { folder: "/r", entry: { env: { SHOWN: "by-design" } } } },
      ] } as unknown as ServersResponse,
      "hooks.list": { context, hooks: [{ event: "Stop", matcher: "", config: { type: "http", url: "https://h.example.invalid", headers: { A: SECRET } } }] } as unknown as HooksResponse,
      "plugins.list": { context, installed: [{ id: "p@m", error: `failed with TOKEN=${SECRET}` }] } as unknown as PluginsResponse,
      "plugins.options": { id: "p@m", options: [{ key: "k", sensitive: true, configured: true, value: SECRET, default: SECRET }, { key: "n", sensitive: false, value: "kept" }] } as unknown as PluginOptionsResponse,
      "account.get": { harnessId: "solo", signInError: `bad code=1 --token ${SECRET}` } as unknown as AccountResponse,
    };
    for (const [route, service] of [
      ["GET /claude-ext/servers", "servers.list"], ["GET /claude-ext/hooks", "hooks.list"], ["GET /claude-ext/plugins", "plugins.list"],
      ["GET /claude-ext/plugins/:id/options", "plugins.options"], ["GET /claude-ext/account", "account.get"],
    ] as const) {
      const r = rig({ [service]: () => answers[service] });
      expect(JSON.stringify(answers[service])).toContain(SECRET);
      const { status, text } = await r.ask(route);
      expect(status, route).toBe(200);
      expect(text, route).not.toContain(SECRET);
    }
    const { body } = await rig({ "servers.list": () => answers["servers.list"] }).ask("GET /claude-ext/servers");
    const servers = body.servers as ServersResponse["servers"];
    expect(servers[0]!.config).toMatchObject({ type: "http", headers: { Authorization: EXT_MASK, "X-Plain": EXT_MASK } });
    expect(servers[0]!.error).toBe(`refused ${EXT_MASK}`);
    expect(servers[2]).toMatchObject({ config: null, project: { entry: { env: { SHOWN: "by-design" } } } });
    const options = (await rig({ "plugins.options": () => answers["plugins.options"] }).ask("GET /claude-ext/plugins/:id/options")).body.options;
    expect(options).toEqual([{ key: "k", sensitive: true, configured: true }, { key: "n", sensitive: false, value: "kept" }]);
  });

  test("nor is one in the answer of a change, also when a job gives it", async () => {
    const body = { definition: { command: "npx", env: { PLAIN: SECRET } } };
    const answer = { ok: true, added: ["a"], failed: [{ name: "b", error: `cannot use ${SECRET}` }], waiting: 0, held: false };
    expect((await rig({ "servers.add": () => answer }).ask("POST /claude-ext/servers", { body })).body.failed).toEqual([{ name: "b", error: `cannot use ${EXT_MASK}` }]);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const r = rig({ "servers.add": () => promise }, { budgetMs: 1 });
    const { jobId } = (await r.ask("POST /claude-ext/servers", { body })).body as unknown as ExtPending;
    resolve(answer);
    await until(async () => r.told.length > 0, 5_000, "the job to end");
    expect((await r.ask("GET /claude-ext/jobs/:id", { param: jobId })).text).not.toContain(SECRET);
  });
});

describe("an old check for duplicate connectors", () => {
  test("is renewed when the manager opens and it is over a day old, not at every read, and tried again after an hour", async () => {
    const DAY = 24 * 60 * 60_000;
    let at = 10 * DAY;
    let censusAt: number | null = at - DAY + 1;
    const r = rig({ "servers.list": () => ({ ...SERVERS_EMPTY, censusAt }) }, { now: () => at });
    const refreshes = () => r.calls.filter(([n]) => n === "census.scheduleRefresh").length;
    await r.ask("GET /claude-ext/servers");
    censusAt = null;
    await r.ask("GET /claude-ext/servers");
    expect(refreshes()).toBe(0);
    censusAt = at - DAY;
    for (let i = 0; i < 3; i += 1) await r.ask("GET /claude-ext/servers");
    expect(r.calls.filter(([n]) => n === "census.scheduleRefresh")).toEqual([["census.scheduleRefresh", "solo"]]);
    at += 60 * 60_000;
    await r.ask("GET /claude-ext/servers");
    expect(refreshes()).toBe(2);
  });

  test("an account asked for over an hour ago is not kept, so one that was removed is not either", async () => {
    let at = 1_000 * 60 * 60_000;
    const asked = new Map<string, number>();
    const r = rig({ "servers.list": (scope: { harness: string }) => ({ ...SERVERS_EMPTY, context: { ...SERVERS_EMPTY.context, harnessId: scope.harness }, censusAt: 0 }) }, { now: () => at, censusAskedAt: asked });
    await r.ask("GET /claude-ext/servers", { query: "harness=solo" });
    at += 60 * 60_000;
    await r.ask("GET /claude-ext/servers", { query: "harness=other" });
    expect([...asked.keys()]).toEqual(["other"]);
  });
});

/* ── Who may write (§7.0 invariant 4) ───────────────────────────────────── */

test("only the named modules write a file or start a program", () => {
  const allowed = ["claude-cli.ts", "config-read.ts", "server-edit-journal.ts", "session.ts", "settings-edit.ts", "settings-files.ts", "skills.ts"];
  const files = readdirSync(import.meta.dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  for (const name of ["atomicWriteFile", "writeTaskDirFileAtomic", "coreSpawn"]) {
    const users = files.filter((f) => readFileSync(path.join(import.meta.dir, f), "utf8").includes(name));
    expect(users.length, name).toBeGreaterThan(0);
    expect(users.filter((f) => !allowed.includes(f)), name).toEqual([]);
  }
});

/* ── The real server ────────────────────────────────────────────────────── */

describe.skipIf(WINDOWS_SKIP)("the real server", () => {
  const PORT = 4783;
  const restoreHarnesses = snapshotHarnessState();
  const restoreTasks = snapshotTestTasks(db);
  const locked: string[] = [];
  let server: { stop: (force?: boolean) => void };

  beforeAll(async () => {
    const before = process.env.AGETOR_API_PORT;
    process.env.AGETOR_API_PORT = String(PORT);
    server = (await import("../server.ts")).startApiServer() as unknown as typeof server;
    if (before === undefined) delete process.env.AGETOR_API_PORT;
    else process.env.AGETOR_API_PORT = before;
  });
  afterAll(async () => {
    for (const dir of locked) chmodSync(dir, 0o700);
    for (const h of harnesses.list()) if (h.id.startsWith("rt-")) await getClaudeExt().sessions.closeForHarness(h.id);
    server.stop(true);
    restoreTasks();
    restoreHarnesses();
  });

  async function call(method: string, url: string, o: { token?: string | null; body?: unknown } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = o.token === undefined ? CLI_TOKEN : o.token;
    const res = await fetch(`http://127.0.0.1:${PORT}${url}`, {
      method,
      headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(o.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
  }

  function account(id: string, o: { home?: string; seed?: Parameters<typeof seedStubExt>[1] } = {}): { home: string; claudePids: () => number[] } {
    const home = o.home ?? path.join(ROOT, id);
    const log = path.join(ROOT, `${id}.log`);
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, ".claude.json"), "{}");
    seedStubExt(home, o.seed ?? {});
    harnesses.insert({ id, kind: "claude-code", label: `Account ${id}`, home, env: { CLAUDE_STUB_LOG: log } });
    return { home, claudePids: () => readStubLog(log).flatMap((e) => (e.dir === "argv" && e.argv.includes("--input-format") ? [e.pid] : [])) };
  }

  async function taskOn(agent: string): Promise<string> {
    const made = await orchestrator.createTask({ title: "t", prompt: "p", agent, workdir: workdir("rt"), isolation: "none" });
    if ("error" in made) throw new Error(made.error);
    return made.task.id;
  }

  const concrete = (route: string): [string, string] => {
    const [method, key] = route.split(" ") as [string, string];
    return [method, key.replace(/:(name|id)/, "x1")];
  };

  test("the app and the CLI may call every route, nobody else, a step token included", async () => {
    const { stepTokenFor } = await import("../pipeline-mcp.ts");
    const step = stepTokenFor("some-step");
    const all: string[] = [...ROUTES.map(([r]) => r), "GET /claude-ext/jobs/:id"];
    for (const route of all) {
      const [method, url] = concrete(route);
      for (const token of [null, "wrong", step]) expect((await call(method, url, { token })).status, `${route} ${token}`).toBe(401);
      for (const token of [API_TOKEN, CLI_TOKEN]) {
        // No scope: the request reaches the handler, which refuses it.
        const { status, body } = await call(method, url, { token, body: method === "GET" ? undefined : {} });
        expect([status, body.code], route).toEqual(route.includes("/jobs/") ? [404, "not-found"] : [400, "invalid"]);
      }
    }
  }, 60_000);

  test("a phone is refused at every level, on every route", async () => {
    const { createRouter, createLiveLookups } = await import("../remote/router.ts");
    const { createAudit } = await import("../remote/audit.ts");
    const { createDecisions } = await import("../remote/decisions.ts");
    const { createIdempotency } = await import("../remote/idempotency.ts");
    const { RateLimiter } = await import("../remote/rate-limit.ts");
    const { body, principal } = await import("../remote/it/inproc.ts");
    for (const route of [...ROUTES.map(([r]) => r), "GET /claude-ext/jobs/:id"]) {
      const [method, url] = concrete(route);
      const router = createRouter({ limiter: new RateLimiter(), idempotency: createIdempotency(), decisions: createDecisions(), audit: createAudit(), lookups: createLiveLookups() });
      const res = await router.invoke(principal("configure"), {
        method: method as "GET", path: url, query: "harness=claude-code", body: method === "GET" ? null : {},
        idem: method === "GET" ? null : crypto.randomUUID().replaceAll("-", ""), decision: null,
      });
      expect([res.status, (await body(res)).code], route).toEqual([403, "not-remote"]);
    }
  }, 60_000);

  test("a scope that names nothing, or no Claude account", async () => {
    const codex = await taskOn("codex");
    for (const [query, status, code] of [
      ["", 400, "invalid"], ["task=a&harness=b", 400, "invalid"], [`task=${codex}`, 400, "invalid"], ["harness=codex", 400, "invalid"],
      ["task=gone", 404, "not-found"], ["harness=gone", 404, "not-found"],
    ] as const) {
      for (const [method, url, body] of [["GET", "/claude-ext/rules"], ["GET", "/claude-ext/census"], ["POST", "/claude-ext/rules", {}]] as const) {
        const res = await call(method, `${url}?${query}`, { body });
        expect([res.status, res.body.code], `${method} ${url}?${query}`).toEqual([status, code]);
      }
    }
  });

  test("a body of the wrong shape is refused by every route, never a 500", async () => {
    const { home } = account("rt-shapes");
    const task = await taskOn("rt-shapes");
    const before = readFileSync(path.join(home, ".claude.json"), "utf8");
    for (const [route, { body, query }] of ROUTES) {
      if (body === undefined) continue;
      const [method, url] = concrete(route);
      const keys = ["definition", "json", "line", "name", "scope", "url", "folder", "fingerprint", "action", "plugin", "values", "source", "description", "body", "state", "path", "git", "previewId", "behavior", "rule", "event", "config", "expect", "next", "backupId", "code", "mode", "enabled", "server", "connector", "clientSecret"];
      for (const bad of [{}, ...[7, null, ["x"], { a: 1 }].map((v) => Object.fromEntries(keys.map((k) => [k, v])))]) {
        const res = await call(method, `${url}?${query?.startsWith("task=") ? `task=${task}` : "harness=rt-shapes"}`, { body: bad });
        const what = `${route} ${JSON.stringify(bad).slice(0, 60)} ${JSON.stringify(res.body)}`;
        // 502: a shape that can be right is refused by `claude`, which knows no plugin of that name.
        expect([400, 404, 409, ...(route.includes("/plugins/:id") ? [502] : [])], what).toContain(res.status);
        expect(typeof res.body.code, what).toBe("string");
      }
    }
    expect(readFileSync(path.join(home, ".claude.json"), "utf8")).toBe(before);
  }, 120_000);

  test("an account in a folder the CLI may not reach: it changes nothing there, the app may", async () => {
    const parent = path.join(ROOT, "locked");
    const { home } = account("rt-locked", { home: path.join(parent, "home") });
    account("rt-open");
    const rule = { behavior: "allow", rule: "Bash(ls)", scope: "user" };
    const settings = path.join(home, "settings.json");
    chmodSync(parent, 0o000);
    locked.push(parent);
    const refused = await call("POST", "/claude-ext/rules?harness=rt-locked", { body: rule });
    expect([refused.status, refused.body.code]).toEqual([403, "path-not-accessible"]);
    expect((await call("POST", "/claude-ext/rules?harness=rt-open", { body: rule })).status).toBe(200);
    chmodSync(parent, 0o700);
    expect(() => readFileSync(settings)).toThrow();

    const added = await call("POST", "/claude-ext/rules?harness=rt-locked", { token: API_TOKEN, body: rule });
    expect([added.status, added.body.changed, added.body.writeAccount]).toEqual([200, true, "rt-locked"]);
    expect(readFileSync(settings, "utf8")).toContain("Bash(ls)");
    // The id of a change on that account, sent in another one's name.
    chmodSync(parent, 0o000);
    const undo = { backupId: added.body.backupId };
    expect((await call("POST", "/claude-ext/settings/undo?harness=rt-open", { body: undo })).body.code).toBe("path-not-accessible");
    chmodSync(parent, 0o700);
    expect((await call("POST", "/claude-ext/settings/undo?harness=rt-open", { body: undo })).body).toEqual({ ok: true });
    expect(() => readFileSync(settings)).toThrow();
  }, 60_000);

  test("a skill folder the CLI may not reach is refused before it is read", async () => {
    account("rt-skill");
    const parent = path.join(ROOT, "locked-skill");
    const folder = path.join(parent, "tidy");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "SKILL.md"), "---\nname: tidy\ndescription: Tidies\n---\nDo it.\n");
    const preview = () => call("POST", "/claude-ext/skills/import/preview?harness=rt-skill", { body: { path: folder } });
    const shown = await preview();
    expect(shown.status).toBe(200);
    expect(shown.body.skills).toMatchObject([{ name: "tidy", description: "Tidies" }]);
    chmodSync(parent, 0o000);
    locked.push(parent);
    const refused = await preview();
    expect([refused.status, refused.body.code]).toEqual([403, "path-not-accessible"]);
    expect((await call("POST", "/claude-ext/skills/import?harness=rt-skill", { body: { previewId: shown.body.previewId, scope: "user" } })).body).toMatchObject({ ok: true, names: ["tidy"] });
  }, 60_000);

  test("a name that is also a route is a name where a name is expected", async () => {
    account("rt-names");
    for (const name of ["import", "reload"]) {
      const res = await call("PUT", `/claude-ext/skills/${name}/state?harness=rt-names`, { body: { state: "on", scope: "user" } });
      expect([res.status, res.body.changed], name).toEqual([200, false]);
    }
  });

  test("a check for duplicate connectors, the overview and a restart, as the CLI asks for them", async () => {
    account("rt-census", { seed: { connectors: [{ name: "Tickets", url: STUB_SHARED_MCP_URL }] } as never });
    const task = await taskOn("rt-census");
    expect(await call("GET", `/claude-ext/census?task=${task}`)).toEqual({ status: 200, body: { census: null } });
    const asked = await call("POST", `/claude-ext/census?task=${task}`);
    if (asked.status === 202) {
      let job = {} as ExtJob;
      await until(async () => (job = (await call("GET", `/claude-ext/jobs/${(asked.body as unknown as ExtPending).jobId}?task=${task}`)).body as unknown as ExtJob).state !== "running", 30_000, "the check to end");
      asked.body = (job as Extract<ExtJob, { state: "done" }>).result as Record<string, unknown>;
    }
    const { census } = asked.body as unknown as Extract<ClaudeExtRoutes["POST /claude-ext/census"]["response"], { census: unknown }>;
    expect(census!.checkedAt).toBeGreaterThan(0);
    expect((await call("GET", "/claude-ext/census?harness=rt-census")).body).toEqual({ census });
    expect((await call("GET", `/claude-ext/overview?task=${task}`)).body).toMatchObject({ session: "none", supported: true });
    expect(await call("POST", `/claude-ext/session/restart?task=${task}`)).toEqual({ status: 200, body: { ok: true } });
  }, 60_000);

  test("claudeExt: preferences are neither listed nor written, for the app and the CLI", async () => {
    preferences.set(claudeExtCensusKey("rt-x"), "{}");
    preferences.set("claudeExt:asks", "{}");
    preferences.set("lastModel:rt", "m");
    for (const token of [API_TOKEN, CLI_TOKEN]) {
      const { body } = await call("GET", "/preferences", { token });
      expect(body["lastModel:rt"]).toBe("m");
      expect(Object.keys(body).filter((k) => k.startsWith("claudeExt"))).toEqual([]);
      for (const key of ["claudeExt:asks", "claudeExt:anything"]) {
        const res = await call("PUT", `/preferences/${encodeURIComponent(key)}`, { token, body: { value: "planted" } });
        expect([res.status, res.body.code], key).toEqual([403, "server-managed"]);
      }
    }
    expect([preferences.get("claudeExt:asks"), preferences.get("claudeExt:anything")]).toEqual(["{}", null]);
    for (const key of [claudeExtCensusKey("rt-x"), "claudeExt:asks", "lastModel:rt"]) db.run("DELETE FROM preferences WHERE key = ?", [key]);
  });

  test("an account that is switched off loses its helper session once; a deleted one also its records", async () => {
    const { claudePids } = account("rt-gone");
    const running = () => claudePids().filter(pidAlive).length;
    const open = () => call("GET", "/claude-ext/servers?harness=rt-gone");
    const enabled = (on: boolean) => call("PATCH", "/harnesses/rt-gone", { body: { enabled: on } });
    expect((await open()).status).toBe(200);
    expect(running()).toBe(1);
    expect((await enabled(false)).status).toBe(200);
    await until(async () => running() === 0, 15_000, "the helper session to leave");
    // Opened again on purpose: the same answer sent once more does not close it.
    expect((await open()).status).toBe(200);
    const close = spyOn(getClaudeExt().sessions, "closeForHarness");
    try {
      await enabled(false);
      expect(close).not.toHaveBeenCalled();
      expect(running()).toBe(1);

      store.markSeen("rt-gone", "", ["notes"], 1);
      preferences.set(claudeExtCensusKey("rt-gone"), "{}");
      // What it waits for does not hold the answer.
      const { promise, resolve } = Promise.withResolvers<void>();
      close.mockImplementationOnce(() => promise);
      expect((await call("DELETE", "/harnesses/rt-gone")).status).toBe(204);
      expect(harnesses.get("rt-gone")).toBeNull();
      expect(preferences.get(claudeExtCensusKey("rt-gone"))).toBe("{}");
      resolve();
      await until(async () => preferences.get(claudeExtCensusKey("rt-gone")) === null && store.seen("rt-gone").length === 0, 15_000, "its records to go");
    } finally {
      close.mockRestore();
      await getClaudeExt().sessions.closeForHarness("rt-gone");
    }
    expect(running()).toBe(0);
  }, 60_000);
});
