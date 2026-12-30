import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { API_TOKEN, CLI_TOKEN } from "./api-config.ts";
import { currentGitHelperAuthority } from "./core-spawn.ts";
import {
  LEAD_MCP_ROUTE,
  PIPELINE_MCP_ROUTE,
  ROUTE_POLICY,
  applyRoutePolicy,
  callerOf,
  desktopOnlyResponse,
  resolveCaller,
  tokenMatches,
  type ApiCaller,
  type HttpMethod,
  type PathParam,
  type RoutePolicy,
  type RoutePolicyOptions,
} from "./route-policy.ts";

// ─────────────────────────────────────────────────────────────────────────────
// Source scan of server.ts. The route table is read from the AST (not run), so
// these tests see exactly the keys and methods the real `routes:` object has —
// including the ones that only exist behind `authed(...)`.
// ─────────────────────────────────────────────────────────────────────────────

const REPO = path.resolve(import.meta.dir, "..", "..");
const SERVER_SRC = readFileSync(path.join(import.meta.dir, "server.ts"), "utf8");

interface ScannedRoute {
  key: string;
  /** `"ALL"` for a function-valued route; else the method names. */
  methods: string[];
  /** Handler source per method (`ALL` for a function-valued route). */
  handlers: Record<string, string>;
}

/** The `routes:` object literal, through `applyRoutePolicy(...)`, casts and a `const routes = …` hop. */
function findRoutesObject(sf: ts.SourceFile): ts.ObjectLiteralExpression {
  const consts = new Map<string, ts.Expression>();
  let candidate: ts.Expression | undefined;
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      consts.set(n.name.text, n.initializer);
    }
    if (ts.isPropertyAssignment(n) && n.name.getText() === "routes") candidate = n.initializer;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const unwrap = (e: ts.Expression | undefined): ts.ObjectLiteralExpression => {
    if (!e) throw new Error("no `routes:` property found in server.ts");
    if (ts.isObjectLiteralExpression(e)) return e;
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) {
      return unwrap(e.expression);
    }
    if (ts.isCallExpression(e)) return unwrap(e.arguments[0]);
    if (ts.isIdentifier(e)) return unwrap(consts.get(e.text));
    throw new Error(`unrecognized routes initializer: ${e.getText().slice(0, 60)}`);
  };
  return unwrap(candidate);
}

function propName(p: ts.ObjectLiteralElementLike): string {
  const name = p.name;
  if (!name) throw new Error(`unnamed route property: ${p.getText().slice(0, 60)}`);
  return ts.isStringLiteralLike(name) ? name.text : name.getText();
}

function scanServerRoutes(): ScannedRoute[] {
  const sf = ts.createSourceFile("server.ts", SERVER_SRC, ts.ScriptTarget.Latest, true);
  const out: ScannedRoute[] = [];
  const collect = (p: ts.ObjectLiteralElementLike) => {
    if (ts.isSpreadAssignment(p)) {
      // A conditionally registered group: `...(flag ? { "/x": … } : {})`.
      const nested = (n: ts.Node) => {
        if (ts.isObjectLiteralExpression(n)) n.properties.forEach(collect);
        else ts.forEachChild(n, nested);
      };
      nested(p.expression);
      return;
    }
    const key = propName(p);
    if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)) {
      const handlers: Record<string, string> = {};
      for (const q of p.initializer.properties) {
        handlers[propName(q)] = ts.isPropertyAssignment(q) ? q.initializer.getText() : q.getText();
      }
      out.push({ key, methods: Object.keys(handlers), handlers });
    } else {
      const text = ts.isPropertyAssignment(p) ? p.initializer.getText() : p.getText();
      out.push({ key, methods: ["ALL"], handlers: { ALL: text } });
    }
  };
  findRoutesObject(sf).properties.forEach(collect);
  return out;
}

const SERVER_ROUTES = scanServerRoutes();

function policyFor(key: string, method: string): RoutePolicy | undefined {
  const entry = ROUTE_POLICY[key];
  if (!entry) return undefined;
  if (typeof (entry as RoutePolicy).callers === "string") return entry as RoutePolicy;
  return (entry as Partial<Record<HttpMethod, RoutePolicy>>)[method as HttpMethod];
}

/** Every (method, key) the table classifies; a flat entry counts as `ALL`. */
function policyEntries(): Array<{ method: string; key: string; policy: RoutePolicy }> {
  const out: Array<{ method: string; key: string; policy: RoutePolicy }> = [];
  for (const [key, entry] of Object.entries(ROUTE_POLICY)) {
    if (typeof (entry as RoutePolicy).callers === "string") {
      out.push({ method: "ALL", key, policy: entry as RoutePolicy });
    } else {
      for (const [method, policy] of Object.entries(entry)) {
        out.push({ method, key, policy: policy as RoutePolicy });
      }
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// (a) coverage
// ─────────────────────────────────────────────────────────────────────────────

describe("route coverage (server.ts ↔ ROUTE_POLICY)", () => {
  it("scans a plausible route table out of server.ts", () => {
    expect(SERVER_ROUTES.length).toBeGreaterThan(150);
    expect(SERVER_ROUTES.some((r) => r.key === "/health")).toBe(true);
    expect(new Set(SERVER_ROUTES.map((r) => r.key)).size).toBe(SERVER_ROUTES.length);
  });

  it("every route key in server.ts has a policy entry", () => {
    const missing = SERVER_ROUTES.filter((r) => !ROUTE_POLICY[r.key]).map((r) => r.key);
    expect(missing).toEqual([]);
  });

  it("every method of every route is classified, and a flat entry matches only function-valued routes", () => {
    const problems: string[] = [];
    for (const r of SERVER_ROUTES) {
      const entry = ROUTE_POLICY[r.key];
      if (!entry) continue; // reported by the test above
      const flat = typeof (entry as RoutePolicy).callers === "string";
      if (r.methods[0] === "ALL") {
        if (!flat) problems.push(`${r.key}: function-valued route needs a flat policy`);
        continue;
      }
      if (flat) {
        problems.push(`${r.key}: per-method route needs one policy per method`);
        continue;
      }
      const have = Object.keys(entry).sort().join();
      const want = [...r.methods].sort().join();
      if (have !== want) problems.push(`${r.key}: routes [${want}] vs policy [${have}]`);
    }
    expect(problems).toEqual([]);
  });

  // Strict on purpose. `POST /terminals/:id/ws-ticket` (P7) is classified here
  // ahead of the route itself: it is the one entry expected to fail this until
  // task T7 adds the route to server.ts in wave 2. Nothing else may.
  it("every policy entry has a route in server.ts, unless it is flagged conditional", () => {
    const routeKeys = new Set(SERVER_ROUTES.map((r) => r.key));
    const orphans = Object.entries(ROUTE_POLICY)
      .filter(([key]) => !routeKeys.has(key))
      .filter(([, entry]) => {
        const policies = typeof (entry as RoutePolicy).callers === "string"
          ? [entry as RoutePolicy]
          : Object.values(entry as Record<string, RoutePolicy>);
        return !policies.every((p) => p.conditional);
      })
      .map(([key]) => key);
    expect(orphans).toEqual([]);
  });

  it("the terminal WebSocket upgrade path is not in the table (P11: it lives in fetch() and takes a ticket)", () => {
    expect(ROUTE_POLICY["/terminals/:id/ws"]).toBeUndefined();
    expect(policyFor("/terminals/:id/ws-ticket", "POST")?.callers).toBe("app");
  });

  it("/health is the only public route", () => {
    const pub = policyEntries().filter((e) => e.policy.callers === "public").map((e) => e.key);
    expect(pub).toEqual(["/health"]);
  });

  it("a remote policy only sits on an app+cli route, and conditional is only used on the test-only routes", () => {
    // The exact set of remote routes and their levels is pinned in route-policy-remote.test.ts.
    for (const { policy } of policyEntries()) if (policy.remote !== "none") expect(policy.callers).toBe("app+cli");
    const conditional = policyEntries().filter((e) => e.policy.conditional).map((e) => `${e.method} ${e.key}`);
    expect(conditional).toEqual(["POST /test/block-event-loop", "POST /test/drop-task-streams"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (b) the desktop-only set
// ─────────────────────────────────────────────────────────────────────────────

// Plan §3 "Desktop-only set" (D9, P7). Keep this list literal: it is the
// reviewable statement of what the CLI token cannot reach.
const DESKTOP_ONLY = [
  "PUT /tasks/:id/follow",
  "DELETE /dictation/models/:id",
  "DELETE /dictation/models/:id/download",
  "DELETE /dictation/transcribe/:requestId",
  "GET /dictation",
  "POST /dictation/detect",
  "POST /dictation/models/:id/download",
  "POST /dictation/open-mic-settings",
  "POST /dictation/transcribe",
  "POST /dictation/warm",
  "POST /tasks/:id/draft/append",
  "DELETE /tasks/:id/draft",
  "PUT /tasks/:id/draft",
  "PUT /dictation/settings",
  "DELETE /terminals/:id",
  "GET /files/preview",
  "GET /tasks/:id/diff/blob",
  "GET /tasks/:id/terminals",
  "GET /updates/status",
  "POST /app/force-quit",
  "POST /attachments",
  "POST /background",
  "POST /background/open-settings",
  "POST /bundle/export/save",
  "POST /bundle/pick-file",
  "POST /connections",
  "POST /connections/:id/check",
  "POST /connections/:id/sign-in",
  "POST /crews/:id/lead/retry",
  "POST /crews/:id/terminals",
  "POST /harnesses/:id/open-terminal",
  "POST /harnesses/:id/usage/refresh",
  "POST /open-external",
  "POST /open-path",
  "GET /projects/repo-root",
  "POST /projects/pick",
  "POST /refs/drag",
  "POST /refs/pick",
  "POST /reveal-path",
  "POST /screenshots",
  "POST /tasks/:id/terminals",
  "POST /terminals/:id/ws-ticket",
  "GET /tasks/:id/tests",
  "POST /tasks/:id/tests/run",
  "POST /tasks/:id/tests/stop",
  "GET /browser",
  "POST /browser/ticket",
  "GET /browser/profiles",
  "GET /crews/:id/terminals",
  "POST /browser/profiles",
  "PATCH /browser/profiles/:id",
  "PATCH /connections/:id",
  "DELETE /browser/profiles/:id",
  "DELETE /connections/:id",
  "DELETE /connections/:id/sign-in",
  "POST /browser/profiles/:id/sign-out",
  "POST /test/block-event-loop",
  "POST /test/drop-task-streams",
  "POST /updates/apply",
  "POST /updates/check",
  "POST /window/focus",
  "POST /window/toggle-zoom",
  "POST /window/minimize",
  "POST /window/close",
  "PUT /app/presence",
].sort();

// Desktop-only routes whose handler answers 501 first when `native` is absent
// (verified against server.ts: each does `if (!native) return
// notAvailableHeadless(req)` before any other outcome that matters to a real
// request). NOT in this list, though desktop-only: /bundle/export/save (the
// downloads target works headless), /window/toggle-zoom (503 "no main window"),
// and everything that works headless (terminals, previews, screenshots…).
// POST /background and POST /background/open-settings are in the list: their
// handlers 501 headless unless the AGETOR_FAKE_LOGIN_ITEM seam is on, and the
// flag only changes the CLI token's answer, so the seam stays reachable for the
// master.
const HEADLESS_501 = [
  "POST /dictation/open-mic-settings",
  "GET /updates/status",
  "POST /app/force-quit",
  "POST /background",
  "POST /background/open-settings",
  "POST /bundle/pick-file",
  "POST /open-external",
  "POST /open-path",
  "POST /projects/pick",
  "POST /refs/pick",
  "POST /reveal-path",
  "POST /updates/apply",
  "POST /updates/check",
  "POST /window/focus",
].sort();

describe("repository removal route (issue #291)", () => {
  it("DELETE /tasks/:id/repositories/:name is app+cli with no path gate (`:name` is a workspace name, not a path)", () => {
    const policy = policyFor("/tasks/:id/repositories/:name", "DELETE");
    expect(policy?.callers).toBe("app+cli");
    expect(policy?.pathParams).toBeUndefined();
    expect(policy?.pathParamsExempt).toBeUndefined();
    expect(SERVER_ROUTES.find((r) => r.key === "/tasks/:id/repositories/:name")?.handlers.DELETE).toContain(
      "removeTaskRepository(",
    );
  });
});

describe("harness-stack routes", () => {
  it("are CLI-managed (the CLI creates/edits stacks, the app may read them)", () => {
    expect(ROUTE_POLICY["/harness-stacks"]).toEqual({ GET: CLI_POLICY, POST: CLI_POLICY });
    expect(ROUTE_POLICY["/harness-stacks/:id"]).toEqual({
      GET: CLI_POLICY,
      PATCH: CLI_POLICY,
      DELETE: CLI_POLICY,
    });
    // A CLI bearer token resolves to "cli" for the table entry (the gate's
    // actual answer), not just an equal-looking policy object.
    const entry = ROUTE_POLICY["/harness-stacks"] as Record<string, RoutePolicy>;
    expect(resolveCaller(req("http://x/harness-stacks", { token: CLI_TOKEN }), entry.GET!)).toBe("cli");
  });
});

// Fix round (TT-E): every route the round added is classified app+cli, the three
// that reach an account's config root probe it in the handler BEFORE doing
// anything else, and the deny-by-default startup checks hold for them.
describe("harness-stack fix-round routes", () => {
  const NEW_ROUTES: Array<{ key: string; methods: string[] }> = [
    { key: "/harness-stacks/:id/history", methods: ["GET"] },
    { key: "/harness-stacks/mirror-preview", methods: ["POST"] },
    { key: "/harnesses/:id/limit-state", methods: ["DELETE"] },
    { key: "/harnesses/:id/mirror-restore", methods: ["POST"] },
    { key: "/tasks/:id/switch-account", methods: ["POST", "DELETE"] },
  ];
  const scanned = (key: string) => {
    const route = SERVER_ROUTES.find((r) => r.key === key);
    expect(route, `server.ts has ${key}`).toBeDefined();
    return route!;
  };

  it("each is registered in server.ts and classified app+cli (CLI token resolves to cli) with exactly its methods", () => {
    for (const { key, methods } of NEW_ROUTES) {
      expect(scanned(key).methods.sort()).toEqual([...methods].sort());
      const entry = ROUTE_POLICY[key] as Record<string, RoutePolicy>;
      expect(Object.keys(entry).sort()).toEqual([...methods].sort());
      for (const m of methods) {
        // switch-account POST is one of the five operate routes of the v1 remote set (grill D12); everything else here is CLI-only.
        expect(entry[m]).toEqual(key === "/tasks/:id/switch-account" && m === "POST"
          ? { ...CLI_POLICY, remote: { level: "operate", stepUp: "none", rate: "normal", since: 1 } }
          : CLI_POLICY);
        expect(resolveCaller(req(`http://x${key}`, { token: CLI_TOKEN }), entry[m]!)).toBe("cli");
        expect(resolveCaller(req(`http://x${key}`, { token: API_TOKEN }), entry[m]!)).toBe("app");
        expect(resolveCaller(req(`http://x${key}`), entry[m]!)).toBeNull();
      }
    }
  });

  it("no harness-stack, limit-state, mirror or switch-account route is desktop-only or carries a pathParams entry (they take ids; the handler gates the roots)", () => {
    for (const { method, key, policy } of policyEntries()) {
      if (!/harness-stacks|limit-state|mirror|switch-account/.test(key)) continue;
      expect(policy.callers, `${method} ${key}`).toBe("app+cli");
      expect(policy.pathParams, `${method} ${key}`).toBeUndefined();
    }
  });

  it("preview, restore and switch-account probe the account roots in the handler for the CLI token", () => {
    for (const [key, method] of [
      ["/harness-stacks/mirror-preview", "POST"],
      ["/harnesses/:id/mirror-restore", "POST"],
      ["/tasks/:id/switch-account", "POST"],
    ] as const) {
      expect(scanned(key).handlers[method], `${method} ${key}`).toContain("gateStackMemberRoots(");
    }
    // The cooldown clear, history read and cancel touch no files.
    for (const [key, method] of [
      ["/harnesses/:id/limit-state", "DELETE"],
      ["/harness-stacks/:id/history", "GET"],
      ["/tasks/:id/switch-account", "DELETE"],
    ] as const) {
      expect(scanned(key).handlers[method], `${method} ${key}`).not.toContain("gateStackMemberRoots(");
    }
  });

  it("security M1: the preview handler gates the roots BEFORE it validates the draft (validation realpaths account roots)", () => {
    const src = scanned("/harness-stacks/mirror-preview").handlers.POST!;
    const gate = src.indexOf("gateStackMemberRoots(");
    const validate = src.indexOf("validateStackInput(");
    expect(gate).toBeGreaterThan(-1);
    expect(validate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(validate);
    // ...and before the dry run itself.
    expect(gate).toBeLessThan(src.indexOf("previewMirror("));
  });

  it("startup validation still denies by default for them: a missing route, a missing method, an extra method and an unclassified sibling all throw", () => {
    const standIn = (): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(ROUTE_POLICY)) {
        if (typeof (entry as RoutePolicy).callers === "string") out[key] = ok(key);
        else out[key] = Object.fromEntries(Object.keys(entry).map((m) => [m, ok(`${m} ${key}`)]));
      }
      return out;
    };
    const opts = {
      headless: false,
      cors: () => ({}),
      gate: async () => null,
      notAvailableHeadless: () => new Response(null, { status: 501 }),
      verifyStepToken: () => false,
      verifyLeadToken: () => false,
    };
    expect(() => applyRoutePolicy(standIn(), opts)).not.toThrow();
    for (const { key } of NEW_ROUTES) {
      const without = standIn();
      delete without[key];
      expect(() => applyRoutePolicy(without, opts), `without ${key}`).toThrow(new RegExp(`policy entry ${key.replace(/[/:]/g, "\\$&")} has no route`));
    }
    const noDelete = standIn();
    noDelete["/tasks/:id/switch-account"] = { POST: ok("p") };
    expect(() => applyRoutePolicy(noDelete, opts)).toThrow(/route \/tasks\/:id\/switch-account handles \[POST\] but its policy entry lists \[DELETE, POST\]/);
    const extra = standIn();
    extra["/harnesses/:id/limit-state"] = { DELETE: ok("d"), POST: ok("p") };
    expect(() => applyRoutePolicy(extra, opts)).toThrow(/limit-state handles \[DELETE, POST\]/);
    const sibling = standIn();
    sibling["/harness-stacks/:id/restore"] = { POST: ok("x") };
    expect(() => applyRoutePolicy(sibling, opts)).toThrow(/route \/harness-stacks\/:id\/restore has no policy entry/);
  });
});

// docs/plans/claude-mcp-plugins-parity.md §3.13. Literal on purpose: what an agent that reads the CLI token can reach.
const CLAUDE_EXT: Record<string, string[]> = {
  "/claude-ext/overview": ["GET"],
  "/claude-ext/servers": ["GET", "POST"],
  "/claude-ext/servers/:name": ["PUT", "DELETE"],
  "/claude-ext/servers/:name/toggle": ["POST"],
  "/claude-ext/servers/:name/reconnect": ["POST"],
  "/claude-ext/servers/:name/sign-in": ["POST"],
  "/claude-ext/servers/:name/sign-in/callback": ["POST"],
  "/claude-ext/servers/:name/sign-in/cancel": ["POST"],
  "/claude-ext/servers/:name/sign-out": ["POST"],
  "/claude-ext/connectors": ["POST"],
  "/claude-ext/census": ["GET", "POST", "PUT"],
  "/claude-ext/project-servers/:name/approve": ["POST"],
  "/claude-ext/project-servers/:name/reject": ["POST"],
  "/claude-ext/asks/:id/answer": ["POST"],
  "/claude-ext/plugins": ["GET"],
  "/claude-ext/plugins/install": ["POST"],
  "/claude-ext/plugins/:id": ["GET"],
  "/claude-ext/plugins/:id/update": ["POST"],
  "/claude-ext/plugins/:id/turn-on": ["POST"],
  "/claude-ext/plugins/:id/turn-off": ["POST"],
  "/claude-ext/plugins/:id/uninstall": ["POST"],
  "/claude-ext/plugins/:id/options": ["GET", "PUT"],
  "/claude-ext/marketplaces": ["POST"],
  "/claude-ext/marketplaces/:name": ["DELETE"],
  "/claude-ext/marketplaces/:name/update": ["POST"],
  "/claude-ext/skills": ["GET", "POST"],
  "/claude-ext/skills/reload": ["POST"],
  "/claude-ext/skills/:name/state": ["PUT"],
  "/claude-ext/skills/import/preview": ["POST"],
  "/claude-ext/skills/import": ["POST"],
  "/claude-ext/rules": ["GET", "POST"],
  "/claude-ext/rules/remove": ["POST"],
  "/claude-ext/folders": ["POST"],
  "/claude-ext/folders/remove": ["POST"],
  "/claude-ext/hooks": ["GET", "POST"],
  "/claude-ext/hooks/update": ["POST"],
  "/claude-ext/hooks/remove": ["POST"],
  "/claude-ext/settings/undo": ["POST"],
  "/claude-ext/account": ["GET"],
  "/claude-ext/account/sign-in": ["POST"],
  "/claude-ext/account/sign-in/code": ["POST"],
  "/claude-ext/reload": ["POST"],
  "/claude-ext/session/apply": ["POST"],
  "/claude-ext/session/restart": ["POST"],
  "/claude-ext/jobs/:id": ["GET"],
};

describe("Claude extensions routes", () => {
  const routes = Object.entries(CLAUDE_EXT).flatMap(([key, methods]) => methods.map((method) => `${method} ${key}`)).sort();

  it("server.ts and the table hold exactly the pinned keys and methods, each for the app and the CLI and never for a phone", () => {
    const served = SERVER_ROUTES.filter((r) => r.key.startsWith("/claude-ext"));
    expect(served.flatMap((r) => r.methods.map((m) => `${m} ${r.key}`)).sort()).toEqual(routes);
    const entries = policyEntries().filter((e) => e.key.startsWith("/claude-ext"));
    expect(entries.map((e) => `${e.method} ${e.key}`).sort()).toEqual(routes);
    for (const { method, key, policy } of entries) {
      const { pathParams: _gated, pathParamsExempt: _why, ...access } = policy;
      expect(access, `${method} ${key}`).toEqual({ callers: "app+cli", remote: "none" });
    }
  });

  it("the shared contract names the same routes", () => {
    const shared = readFileSync(path.join(import.meta.dir, "../shared/claude-ext.ts"), "utf8");
    const contract = shared.slice(shared.indexOf("export interface ClaudeExtRoutes {"), shared.indexOf("export type ClaudeExtRoute ="));
    expect([...contract.matchAll(/^ {2}"([A-Z]+ \/claude-ext\/[^"]+)":/gm)].map((m) => m[1]!).sort()).toEqual(routes);
  });

  it("each key delegates to its own route name", () => {
    for (const r of SERVER_ROUTES.filter((s) => s.key.startsWith("/claude-ext"))) {
      for (const [method, text] of Object.entries(r.handlers)) expect(text.match(/"[A-Z]+ \/claude-ext[^"]*"/g), `${method} ${r.key}`).toEqual([`"${method} ${r.key}"`]);
    }
  });

  it("an exemption says why, and no path segment ends in permission(s)", () => {
    expect(policyFor("/claude-ext/project-servers/:name/approve", "POST")?.pathParamsExempt).toBe("compared with the chain as text, never opened");
    expect(policyFor("/claude-ext/project-servers/:name/reject", "POST")?.pathParamsExempt).toBe("compared with the chain as text, never opened");
    expect(policyFor("/claude-ext/marketplaces", "POST")?.pathParamsExempt).toContain("read only by the `claude` child");
    for (const key of ["/claude-ext/folders", "/claude-ext/folders/remove"]) expect(policyFor(key, "POST")?.pathParamsExempt, key).toContain("stored as text");
    for (const key of Object.keys(CLAUDE_EXT)) expect(key.split("/").filter((s) => /permissions?$/.test(s)), key).toEqual([]);
  });
});

describe("desktop-only set", () => {
  it("callers: app is exactly plan §3's set", () => {
    const actual = policyEntries()
      .filter((e) => e.policy.callers === "app")
      .map((e) => `${e.method} ${e.key}`)
      .sort();
    expect(actual).toEqual(DESKTOP_ONLY);
  });

  it("headless501 is exactly the desktop-only routes whose handler 501s first without native", () => {
    const actual = policyEntries()
      .filter((e) => e.policy.headless501)
      .map((e) => `${e.method} ${e.key}`)
      .sort();
    expect(actual).toEqual(HEADLESS_501);
    for (const e of policyEntries().filter((x) => x.policy.headless501)) {
      expect(e.policy.callers).toBe("app");
    }
  });

  it("every headless501 route's handler really does answer notAvailableHeadless", () => {
    for (const line of HEADLESS_501) {
      const [method, ...rest] = line.split(" ");
      const key = rest.join(" ");
      const route = SERVER_ROUTES.find((r) => r.key === key);
      expect(route, line).toBeDefined();
      expect(route!.handlers[method!], line).toContain("notAvailableHeadless(req)");
    }
  });

  it("the value rule, not a route, guards disclaimSpawnedAgents = false (PUT /preferences/:key stays app+cli)", () => {
    expect(policyFor("/preferences/:key", "PUT")?.callers).toBe("app+cli");
    expect(policyFor("/preferences", "GET")?.callers).toBe("app+cli");
  });

  it("D9's stay-CLI-scoped list is app+cli", () => {
    const cliRoutes: Array<[string, string]> = [
      ["POST", "/notifications"],
      ["PATCH", "/harnesses/:id"],
      ["POST", "/harnesses"],
      ["DELETE", "/harnesses/:id"],
      ["GET", "/harnesses/:id/shell-env"],
      ["GET", "/db/stats"],
      ["POST", "/db/compact"],
      ["POST", "/db/retention/run"],
      ["POST", "/bundle/export"],
      ["POST", "/bundle/import/preview"],
      ["POST", "/bundle/import"],
      ["POST", "/daemon/shutdown"],
      ["GET", "/background"],
      ["DELETE", "/background"],
      ["POST", "/background/start"],
      ["GET", "/remote-access"],
      ["DELETE", "/remote-access"],
      ["GET", "/remote-access/devices"],
      ["DELETE", "/remote-access/devices"],
      ["DELETE", "/remote-access/devices/:id"],
      ["GET", "/remote-access/log"],
      ["GET", "/info"],
      ["GET", "/github/issue-thread"],
      ["POST", "/refs/resolve"],
      ["GET", "/files/index"],
    ];
    for (const [method, key] of cliRoutes) {
      expect(policyFor(key, method)?.callers, `${method} ${key}`).toBe("app+cli");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (c) vocabulary: nothing pairs, enables remote access or raises permissions
// ─────────────────────────────────────────────────────────────────────────────

describe("route vocabulary", () => {
  const BANNED_SEGMENT = /^(pair|pairing|device|devices|remote|remote-access)$/i;
  // Read-only routes whose name merely mentions permissions:
  //  - answering an fx tool-permission card for a run, which grants nothing to a client;
  //  - the GitHub repo-permissions lookup (what the signed-in user may do on a repo).
  const PERMISSION_ALLOWLIST = new Set(["/fx-permissions/:id/answer", "/github/repo-permissions"]);

  // Remote access (preview, docs/plans/always-on-host.md D11): the one route
  // family whose name may contain "remote-access", and only to READ or turn it
  // OFF. Turning it on is the native box's job, so no POST/PUT/PATCH may ever
  // sit under it (asserted below).
  const REMOTE_ACCESS_ALLOWLIST: Record<string, string[]> = {
    "/remote-access": ["GET", "DELETE"],
    "/remote-access/devices": ["GET", "DELETE"],
    "/remote-access/devices/:id": ["DELETE"],
    "/remote-access/log": ["GET"],
  };

  it("no path segment looks like pairing, devices or remote access, except the allowlisted read/off routes", () => {
    const bad: string[] = [];
    for (const key of Object.keys(ROUTE_POLICY)) {
      if (key in REMOTE_ACCESS_ALLOWLIST) continue;
      for (const segment of key.split("/").filter(Boolean)) {
        if (BANNED_SEGMENT.test(segment)) bad.push(`${key} (${segment})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("D19: under /remote-access only GET (read) and DELETE (revoke, off) exist; no POST, PUT or PATCH, so nothing pairs, turns it on or raises a level over HTTP", () => {
    expect(Object.keys(REMOTE_ACCESS_ALLOWLIST).sort()).toEqual(["/remote-access", "/remote-access/devices", "/remote-access/devices/:id", "/remote-access/log"]);
    for (const [key, methods] of Object.entries(REMOTE_ACCESS_ALLOWLIST)) {
      const entry = ROUTE_POLICY[key];
      expect(entry, key).toBeDefined();
      expect(Object.keys(entry as Record<string, unknown>).sort(), key).toEqual([...methods].sort());
    }
    // No method that writes may sit under /remote-access, whatever its depth.
    const writes = Object.entries(ROUTE_POLICY).flatMap(([key, entry]) =>
      key === "/remote-access" || key.startsWith("/remote-access/")
        ? Object.keys(entry as Record<string, unknown>).filter((m) => ["POST", "PUT", "PATCH"].includes(m)).map((m) => `${m} ${key}`)
        : [],
    );
    expect(writes).toEqual([]);
    // No other key may carry a remote segment either.
    const remoteKeys = Object.keys(ROUTE_POLICY).filter((k) => k.split("/").some((seg) => /^(remote|remote-access)$/i.test(seg)));
    expect(remoteKeys.sort()).toEqual(Object.keys(REMOTE_ACCESS_ALLOWLIST).sort());
  });

  it("the presence report is not a pairing route: its name passes the vocabulary rule", () => {
    for (const key of ["/app/presence"]) {
      expect(ROUTE_POLICY[key], key).toBeDefined();
      for (const segment of key.split("/").filter(Boolean)) expect(BANNED_SEGMENT.test(segment), `${key} (${segment})`).toBe(false);
    }
  });

  it("no route is named for permissions, except the allowlisted read-only ones", () => {
    const bad = Object.keys(ROUTE_POLICY).filter((key) => {
      if (PERMISSION_ALLOWLIST.has(key)) return false;
      return key.split("/").some((s) => /permissions?$/i.test(s));
    });
    expect(bad).toEqual([]);
  });

  it("the allowlisted permission routes exist (a stale allowlist hides nothing)", () => {
    for (const key of PERMISSION_ALLOWLIST) expect(ROUTE_POLICY[key], key).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (d) every route the CLI calls is app+cli
// ─────────────────────────────────────────────────────────────────────────────

interface CliCall {
  method: string;
  /** Template path with `${…}` collapsed to `:p`, query string removed. */
  route: string;
  where: string;
}

function normalizeTemplate(raw: string): string {
  const noQuery = raw.split("?")[0]!;
  // `/${id}` → a param segment; a trailing `${qs}` suffix is dropped.
  return noQuery.replace(/\/\$\{[^}]*\}/g, "/:p").replace(/\$\{[^}]*\}/g, "");
}

function extractCliCalls(): CliCall[] {
  const calls: CliCall[] = [];
  const read = (rel: string) => readFileSync(path.join(REPO, rel), "utf8");

  const client = read("src/cli/api-client.ts");
  const reqRe = /this\.req(?:<[^>]*>)?\(\s*"(GET|POST|PUT|PATCH|DELETE)"\s*,\s*(["`])((?:\\.|(?!\2)[^\\])*)\2/g;
  for (const m of client.matchAll(reqRe)) {
    calls.push({ method: m[1]!, route: normalizeTemplate(m[3]!), where: "api-client.ts this.req" });
  }
  const bundleRe = /this\.bundleReq(?:<[^>]*>)?\(\s*"([^"]+)"/g;
  for (const m of client.matchAll(bundleRe)) {
    calls.push({ method: "POST", route: m[1]!, where: "api-client.ts bundleReq" });
  }

  // SSE readers: every `streamSse<T>("<path>" | `<path>`, …)` under src/cli.
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = path.join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") || p.endsWith(".tsx") ? [p] : [];
    });
  const sseRe = /streamSse(?:<[^>]*>)?\(\s*(["`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const file of walk(path.join(REPO, "src/cli"))) {
    if (/\.test\.tsx?$/.test(file)) continue;
    for (const m of readFileSync(file, "utf8").matchAll(sseRe)) {
      calls.push({ method: "GET", route: normalizeTemplate(m[2]!), where: `${path.relative(REPO, file)} streamSse` });
    }
  }

  // supervisor `stopDaemon` and the app's handoff both POST /daemon/shutdown;
  // the creds probe GETs /health and /info.
  if (!read("src/cli/daemon/supervisor.ts").includes("/daemon/shutdown")) {
    throw new Error("supervisor.ts no longer calls /daemon/shutdown — update this test");
  }
  calls.push({ method: "POST", route: "/daemon/shutdown", where: "supervisor.ts" });
  // The app's handoff lives in app-takeover.ts (`acquireApiPort`, called by index.ts).
  if (!read("src/bun/app-takeover.ts").includes("/daemon/shutdown")) {
    throw new Error("app-takeover.ts no longer calls /daemon/shutdown — update this test");
  }
  calls.push({ method: "POST", route: "/daemon/shutdown", where: "app-takeover.ts handoff" });
  const creds = read("src/bun/core-creds.ts");
  if (!creds.includes("`${base}/info`")) throw new Error("core-creds.ts no longer probes /info — update this test");
  calls.push({ method: "GET", route: "/info", where: "core-creds.ts probeLiveCore" });
  calls.push({ method: "GET", route: "/health", where: "core-creds.ts probeLiveCore" });
  return calls;
}

/** The table key a client-side path hits: literal segments win over `:param` ones. */
function matchRouteKey(route: string): string | undefined {
  const want = route.split("/").filter(Boolean);
  let best: { key: string; score: number } | undefined;
  for (const key of Object.keys(ROUTE_POLICY)) {
    const have = key.split("/").filter(Boolean);
    if (have.length !== want.length) continue;
    let score = 0;
    let ok = true;
    for (let i = 0; i < have.length; i++) {
      const h = have[i]!;
      const w = want[i]!;
      if (h === w) score += 2;
      // `GET /claude-ext/plugins/:p` is `/plugins/:id`, not the literal sibling `/plugins/install`.
      else if (h.startsWith(":") && w.startsWith(":")) score += 1;
      else if (h.startsWith(":") || w.startsWith(":")) score += 0;
      else {
        ok = false;
        break;
      }
    }
    if (ok && (!best || score > best.score)) best = { key, score };
  }
  return best?.key;
}

describe("routes the CLI (and the daemon handoff) call", () => {
  const calls = extractCliCalls();

  it("extracts a healthy number of calls (a refactor can't silently empty this test)", () => {
    expect(calls.length).toBeGreaterThanOrEqual(65);
  });

  it("every one resolves to a table entry that lets the CLI token in for that method", () => {
    const problems: string[] = [];
    for (const c of calls) {
      const key = matchRouteKey(c.route);
      if (!key) {
        problems.push(`${c.method} ${c.route} (${c.where}): no route`);
        continue;
      }
      const policy = policyFor(key, c.method);
      if (!policy) {
        problems.push(`${c.method} ${c.route} (${c.where}): ${key} has no ${c.method} entry`);
        continue;
      }
      // /health is public, which the CLI token trivially satisfies.
      if (policy.callers === "app") problems.push(`${c.method} ${key} (${c.where}) is desktop-only`);
    }
    expect(problems).toEqual([]);
  });

  it("resolves the multi-line and template calls it is meant to see", () => {
    const seen = new Set(calls.map((c) => `${c.method} ${matchRouteKey(c.route)}`));
    for (const expected of [
      "POST /tasks/:id/start",
      "POST /agent-profiles/:id/duplicate", // multi-line this.req(
      "POST /tasks/:id/pipeline/retry", // multi-line this.req(
      "POST /bundle/import/preview", // bundleReq
      "POST /bundle/import",
      "POST /bundle/export",
      "GET /projects/branches", // template with a query string
      "POST /agent-models", // trailing ${qs}
      "GET /tasks/:id/events", // streamSse template
      "GET /events",
      "GET /app/events",
      "POST /daemon/shutdown",
      "GET /info",
      // These five wait on the parallel CLI api-client methods (getBackground,
      // turnOffBackground, startBackground, getRemoteAccess, turnOffRemoteAccess).
      "GET /background",
      "DELETE /background",
      "POST /background/start",
      "GET /remote-access",
      "DELETE /remote-access",
      "GET /remote-access/devices",
      "DELETE /remote-access/devices",
      "DELETE /remote-access/devices/:id",
      "GET /remote-access/log", // trailing ${qs}
      // `agetor` repository removal (AgetorClient.removeTaskRepository).
      "DELETE /tasks/:id/repositories/:name",
    ]) {
      expect(seen.has(expected), expected).toBe(true);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (e) legacy query token
// ─────────────────────────────────────────────────────────────────────────────

describe("legacyQueryToken", () => {
  it("is set on exactly the three SSE GETs old CLIs open with ?token=", () => {
    const keys = policyEntries().filter((e) => e.policy.legacyQueryToken).map((e) => e.key).sort();
    expect(keys).toEqual(["/app/events", "/events", "/tasks/:id/events"]);
  });

  it("those are function-valued routes in server.ts and app+cli", () => {
    for (const key of ["/events", "/app/events", "/tasks/:id/events"]) {
      const route = SERVER_ROUTES.find((r) => r.key === key);
      expect(route?.methods, key).toEqual(["ALL"]);
      expect(policyFor(key, "GET")?.callers).toBe("app+cli");
    }
  });

  it("the run-scoped stream is not a legacy query route", () => {
    expect(policyFor("/runs/:id/events", "GET")?.legacyQueryToken).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (f) path-valued request fields are gated or explained
// ─────────────────────────────────────────────────────────────────────────────

/** Request fields that name a filesystem location. */
const PATH_FIELDS = ["path", "paths", "dir", "workdir", "cwd", "dest", "home", "bin"];

/** Path-looking fields a handler's source reads from the query string or the body. */
function pathFieldsRead(handler: string): Set<string> {
  const found = new Set<string>();
  const names = PATH_FIELDS.join("|");
  // ?name=
  for (const m of handler.matchAll(new RegExp(`searchParams\\.get\\(\\s*["'](${names})["']`, "g"))) found.add(m[1]!);
  // body.name / body?.name
  for (const m of handler.matchAll(new RegExp(`\\bbody\\??\\.(${names})\\b`, "g"))) found.add(m[1]!);
  // `as { …; name?: unknown; … }` request-shape casts
  for (const cast of handler.matchAll(/\bas\s*\{([^{}]*)\}/g)) {
    for (const m of cast[1]!.matchAll(new RegExp(`(?:^|[;,\\s])(${names})\\??\\s*:`, "g"))) found.add(m[1]!);
  }
  // `const { name, other: x } = await req.json()`
  for (const d of handler.matchAll(/\{([^{}]*)\}\s*(?::\s*\{[^{}]*\})?\s*=\s*\(?\s*(?:await\s+)?req\.json\(/g)) {
    for (const part of d[1]!.split(",")) {
      const name = part.trim().split(/[\s:]/)[0]!;
      if (PATH_FIELDS.includes(name)) found.add(name);
    }
  }
  return found;
}

// A path-looking name the source scan finds that the core never touches:
//  - POST /tasks sanitizes `references[].path` — stored and inlined into the
//    prompt as plain text, never stat'ed. The task's real directory is `workdir`
//    (declared; it travels through `Partial<Task>` where the scan can't see it).
const NOT_TOUCHED = new Set(["POST /tasks path"]);

describe("path-valued fields (D24)", () => {
  it("every app+cli handler that reads a path-looking field declares pathParams or pathParamsExempt for it", () => {
    const problems: string[] = [];
    let checked = 0;
    for (const r of SERVER_ROUTES) {
      for (const [method, text] of Object.entries(r.handlers)) {
        const policy = policyFor(r.key, method === "ALL" ? "GET" : method);
        if (!policy || policy.callers !== "app+cli") continue;
        const fields = pathFieldsRead(text);
        if (fields.size === 0) continue;
        checked++;
        const declared = new Set((policy.pathParams ?? []).map((p) => p.name));
        for (const field of fields) {
          if (declared.has(field)) continue;
          if (policy.pathParamsExempt) continue;
          if (NOT_TOUCHED.has(`${method} ${r.key} ${field}`)) continue;
          problems.push(`${method} ${r.key} reads "${field}" with no pathParams/pathParamsExempt`);
        }
      }
    }
    expect(checked).toBeGreaterThan(80); // the ~86 /github routes alone
    expect(problems).toEqual([]);
  });

  it("every exemption states a reason, and never sits beside the pathParams it would excuse", () => {
    for (const { method, key, policy } of policyEntries()) {
      if (policy.pathParamsExempt !== undefined) {
        expect(policy.pathParamsExempt.length, `${method} ${key}`).toBeGreaterThan(15);
        expect(policy.pathParams, `${method} ${key}`).toBeUndefined();
      }
    }
  });

  it("pathParams only appear on app+cli routes (a desktop-only route never reaches the gate)", () => {
    for (const { method, key, policy } of policyEntries()) {
      if (policy.pathParams) expect(policy.callers, `${method} ${key}`).toBe("app+cli");
    }
  });

  // The handlers below take their path through shapes the source scan above
  // can't see (`Partial<Task>` + a rest spread, a shared `dir` variable…), so
  // they are pinned here by name. Full list of declared gates. An `itemField`
  // param renders as `name[].field`: without the field the walker reads the
  // array of objects as no strings at all, so dropping it must change this list.
  it("pins the declared pathParams", () => {
    const declared = policyEntries()
      .filter((e) => e.policy.pathParams)
      .map((e) => `${e.method} ${e.key}: ${e.policy.pathParams!.map((p: PathParam) => `${p.in}.${p.name}${p.itemField ? `[].${p.itemField}` : ""}(${p.mode})`).join(", ")}`)
      .sort();
    const nonGithub = declared.filter((d) => !d.includes(" /github/"));
    expect([...nonGithub].sort()).toEqual([
      "GET /agent-discovery: query.workdir(exists)",
      "GET /files/index: query.dir(exists)",
      "GET /projects/branches: query.path(exists)",
      "GET /projects/browse: query.path(exists)",
      "GET /tasks/:id/files/preview: query.path(exists)",
      "PATCH /harnesses/:id: body.home(nearest-ancestor), body.bin(exists)",
      "PATCH /tasks/:id: body.workdir(exists)",
      "POST /claude-ext/skills/import/preview: body.path(exists)",
      "POST /harnesses: body.home(nearest-ancestor), body.bin(exists)",
      "POST /projects: body.path(exists)",
      "POST /projects/clone: body.dest(nearest-ancestor)",
      "POST /projects/fetch: body.path(exists)",
      "POST /projects/pull: body.path(exists)",
      "POST /projects/push: body.path(exists)",
      "POST /tasks: body.workdir(exists), body.repositories[].path(exists)",
    ].sort());
    // Every /github/* route except the token store takes a repo directory.
    const github = declared.filter((d) => d.includes(" /github/"));
    const githubRoutes = policyEntries().filter((e) => e.key.startsWith("/github/"));
    expect(github.length).toBe(githubRoutes.length - 3); // GET/PUT /github/tokens, DELETE /github/tokens/:host
    for (const g of github) {
      expect(g.endsWith("query.path(exists)") || g.endsWith("body.path(exists)") || g.endsWith("body.paths(exists)"), g).toBe(true);
    }
    expect(github).toContain("POST /github/items-aggregate: body.paths(exists)");
    expect(github).toContain("GET /github/pull-blob: query.path(exists)");
  });

  it("pins the exemptions", () => {
    const exempt = policyEntries()
      .filter((e) => e.policy.pathParamsExempt)
      .map((e) => `${e.method} ${e.key}`)
      .sort();
    expect(exempt).toEqual([
      "DELETE /projects",
      "GET /projects/settings",
      "PATCH /crews/:id",
      "POST /claude-ext/folders",
      "POST /claude-ext/folders/remove",
      "POST /claude-ext/marketplaces",
      "POST /claude-ext/project-servers/:name/approve",
      "POST /claude-ext/project-servers/:name/reject",
      "POST /claude-sessions/import",
      "POST /crews",
      "POST /opencode-sessions/import",
      "POST /refs/resolve",
      "PUT /projects/settings",
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveCaller
// ─────────────────────────────────────────────────────────────────────────────

const APP_POLICY: RoutePolicy = { callers: "app", remote: "none" };
const CLI_POLICY: RoutePolicy = { callers: "app+cli", remote: "none" };
const SSE_POLICY: RoutePolicy = { callers: "app+cli", remote: "none", legacyQueryToken: true };

function req(url: string, init?: RequestInit & { token?: string }): Request {
  const headers = new Headers(init?.headers);
  if (init?.token) headers.set("authorization", `Bearer ${init.token}`);
  return new Request(url, { ...init, headers });
}

describe("resolveCaller", () => {
  it("Bearer master → app, Bearer CLI token → cli", () => {
    expect(resolveCaller(req("http://x/a", { token: API_TOKEN }), CLI_POLICY)).toBe("app");
    expect(resolveCaller(req("http://x/a", { token: CLI_TOKEN }), CLI_POLICY)).toBe("cli");
  });

  it("no credential, a wrong credential and a wrong scheme → null", () => {
    expect(resolveCaller(req("http://x/a"), CLI_POLICY)).toBeNull();
    expect(resolveCaller(req("http://x/a", { token: "nope" }), CLI_POLICY)).toBeNull();
    expect(resolveCaller(req("http://x/a", { token: API_TOKEN.slice(0, -1) }), CLI_POLICY)).toBeNull();
    expect(resolveCaller(req("http://x/a", { headers: { authorization: `Basic ${API_TOKEN}` } }), CLI_POLICY)).toBeNull();
  });

  it("?token=<CLI token> counts only where legacyQueryToken is set", () => {
    expect(resolveCaller(req(`http://x/events?token=${CLI_TOKEN}`), SSE_POLICY)).toBe("cli");
    expect(resolveCaller(req(`http://x/a?token=${CLI_TOKEN}`), CLI_POLICY)).toBeNull();
    expect(resolveCaller(req(`http://x/a?token=${CLI_TOKEN}`), APP_POLICY)).toBeNull();
  });

  it("?token=<master> is never accepted, flagged route or not", () => {
    expect(resolveCaller(req(`http://x/events?token=${API_TOKEN}`), SSE_POLICY)).toBeNull();
    expect(resolveCaller(req(`http://x/a?token=${API_TOKEN}`), CLI_POLICY)).toBeNull();
  });

  it("a Bearer header wins over a query token", () => {
    expect(resolveCaller(req(`http://x/events?token=${CLI_TOKEN}`, { token: API_TOKEN }), SSE_POLICY)).toBe("app");
  });
});

describe("desktopOnlyResponse", () => {
  it("is 403 with the desktop-only code and the cors headers", async () => {
    const res = desktopOnlyResponse(req("http://x/a"), () => ({ "x-cors": "1" }));
    expect(res.status).toBe(403);
    expect(res.headers.get("x-cors")).toBe("1");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ error: "only available in the Agetor app", code: "desktop-only" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (g) the walker, against fake routes and a fake table
// ─────────────────────────────────────────────────────────────────────────────

const ok = (tag: string) => (r: Request) => new Response(JSON.stringify({ tag, caller: callerOf(r) }), { status: 200 });

const FAKE_TABLE: Record<string, RoutePolicy | Partial<Record<HttpMethod, RoutePolicy>>> = {
  "/open": { callers: "public", remote: "none" },
  "/both": { GET: CLI_POLICY, POST: CLI_POLICY },
  "/desk": { POST: APP_POLICY },
  "/desk501": { POST: { ...APP_POLICY, headless501: true } },
  "/stream": SSE_POLICY,
  "/files": {
    GET: { ...CLI_POLICY, pathParams: [{ in: "query", name: "dir", mode: "exists" }] },
    POST: {
      ...CLI_POLICY,
      pathParams: [
        { in: "body", name: "path", mode: "exists" },
        { in: "body", name: "paths", mode: "exists" },
        { in: "body", name: "dest", mode: "nearest-ancestor" },
      ],
    },
  },
  "/maybe": { POST: { ...APP_POLICY, conditional: true } },
};

function fakeRoutes() {
  return {
    "/open": ok("open"),
    "/both": { GET: ok("both-get"), POST: ok("both-post") },
    "/desk": { POST: ok("desk") },
    "/desk501": { POST: ok("desk501") },
    "/stream": ok("stream"),
    "/files": { GET: ok("files-get"), POST: ok("files-post") },
  };
}

interface GateCall { p: string; caller: ApiCaller; mode: PathParam["mode"] }

function makeOpts(over: Partial<RoutePolicyOptions> & { calls?: GateCall[]; refuse?: (p: string) => boolean } = {}): RoutePolicyOptions {
  const { calls, refuse, ...rest } = over;
  return {
    headless: false,
    cors: () => ({ "x-cors": "1" }),
    gate: async (p, caller, mode) => {
      calls?.push({ p, caller, mode });
      return refuse?.(p)
        ? { status: 403, error: `blocked ${p}`, code: "path-not-accessible" }
        : null;
    },
    notAvailableHeadless: () => new Response(JSON.stringify({ error: "not available in headless mode" }), { status: 501 }),
    policy: FAKE_TABLE,
    ...rest,
  };
}

type FakeHandler = (r: Request) => Response | Promise<Response>;
const wrapFake = (opts: RoutePolicyOptions = makeOpts()) => applyRoutePolicy(fakeRoutes(), opts);
const call = (fn: unknown, r: Request) => (fn as FakeHandler)(r);

describe("applyRoutePolicy: request handling", () => {
  it("passes OPTIONS through to a per-method handler untouched, with no credential", async () => {
    const w = wrapFake();
    const res = await call(w["/desk"].POST, req("http://x/desk", { method: "OPTIONS" }));
    expect(res.status).toBe(200);
    expect((await res.json()).caller).toBeNull();
  });

  it("answers OPTIONS on a function-valued route itself: 200 + cors, no token, handler never called", async () => {
    let calls = 0;
    const routes = {
      ...fakeRoutes(),
      "/stream": (r: Request) => { calls++; return ok("stream")(r); },
      "/open": (r: Request) => { calls++; return ok("open")(r); },
    };
    const w = applyRoutePolicy(routes, makeOpts());
    for (const key of ["/stream", "/open"] as const) {
      const res = await call(w[key], req(`http://x${key}`, { method: "OPTIONS" }));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-cors")).toBe("1");
      expect(await res.text()).toBe("");
    }
    // …also when a (wrong) token rides along: the preflight never reaches auth.
    const withBadToken = await call(w["/stream"], req("http://x/stream", { method: "OPTIONS", token: "nope" }));
    expect(withBadToken.status).toBe(200);
    expect(calls).toBe(0);
  });

  it("lets a public route through with no credential (callerOf stays null)", async () => {
    const res = await call(wrapFake()["/open"], req("http://x/open"));
    expect(res.status).toBe(200);
    expect((await res.json()).caller).toBeNull();
  });

  it("401s a request with no valid credential, with the cors headers", async () => {
    const res = await call(wrapFake()["/both"].GET, req("http://x/both"));
    expect(res.status).toBe(401);
    expect(res.headers.get("x-cors")).toBe("1");
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("401s the master token in a query string", async () => {
    const w = wrapFake();
    expect((await call(w["/both"].GET, req(`http://x/both?token=${API_TOKEN}`))).status).toBe(401);
    expect((await call(w["/stream"], req(`http://x/stream?token=${API_TOKEN}`))).status).toBe(401);
  });

  it("accepts ?token=<CLI token> only on the flagged route", async () => {
    const w = wrapFake();
    const flagged = await call(w["/stream"], req(`http://x/stream?token=${CLI_TOKEN}`));
    expect(flagged.status).toBe(200);
    expect((await flagged.json()).caller).toBe("cli");
    expect((await call(w["/both"].GET, req(`http://x/both?token=${CLI_TOKEN}`))).status).toBe(401);
  });

  it("sets callerOf for the handler: app for the master, cli for the CLI token", async () => {
    const w = wrapFake();
    expect((await (await call(w["/both"].GET, req("http://x/both", { token: API_TOKEN }))).json()).caller).toBe("app");
    expect((await (await call(w["/both"].POST, req("http://x/both", { method: "POST", token: CLI_TOKEN }))).json()).caller).toBe("cli");
  });

  it("callerOf is null for a request the walker never saw", () => {
    expect(callerOf(req("http://x/both", { token: CLI_TOKEN }))).toBeNull();
  });

  it("gives Git-helper authority only to app handlers, across awaits, and never outside a request", async () => {
    const routes = {
      "/probe": async (_r: Request) => {
        await Promise.resolve();
        return Response.json({ authority: currentGitHelperAuthority() });
      },
    };
    const policy: Record<string, RoutePolicy> = { "/probe": { callers: "app+cli", remote: "none" } };
    const w = applyRoutePolicy(routes, makeOpts({ policy })) as { "/probe": FakeHandler };
    expect(currentGitHelperAuthority()).toBe(false);
    const app = await call(w["/probe"], req("http://x/probe", { token: API_TOKEN }));
    expect(app.status).toBe(200);
    expect(await app.json()).toEqual({ authority: true });
    expect(await (await call(w["/probe"], req("http://x/probe", { token: CLI_TOKEN }))).json()).toEqual({ authority: false });
    expect(currentGitHelperAuthority()).toBe(false);
  });

  it("403 desktop-only for the CLI token on a desktop-only route; the master passes", async () => {
    const w = wrapFake();
    const refused = await call(w["/desk"].POST, req("http://x/desk", { method: "POST", token: CLI_TOKEN }));
    expect(refused.status).toBe(403);
    expect(refused.headers.get("x-cors")).toBe("1");
    expect(await refused.json()).toEqual({ error: "only available in the Agetor app", code: "desktop-only" });
    const allowed = await call(w["/desk"].POST, req("http://x/desk", { method: "POST", token: API_TOKEN }));
    expect(allowed.status).toBe(200);
  });

  it("headless: a headless501 route answers the CLI token with the 501, others keep the 403", async () => {
    const w = wrapFake(makeOpts({ headless: true }));
    expect((await call(w["/desk501"].POST, req("http://x/desk501", { method: "POST", token: CLI_TOKEN }))).status).toBe(501);
    expect((await call(w["/desk"].POST, req("http://x/desk", { method: "POST", token: CLI_TOKEN }))).status).toBe(403);
    // …and on the app (not headless) the same flagged route is the plain 403.
    const app = wrapFake(makeOpts({ headless: false }));
    expect((await call(app["/desk501"].POST, req("http://x/desk501", { method: "POST", token: CLI_TOKEN }))).status).toBe(403);
    // The master still reaches the handler (which would 501 on its own when headless).
    expect((await call(w["/desk501"].POST, req("http://x/desk501", { method: "POST", token: API_TOKEN }))).status).toBe(200);
  });

  it("never calls the path gate for a refused or unauthenticated request", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls }));
    await call(w["/files"].GET, req("http://x/files?dir=/a"));
    await call(w["/desk"].POST, req("http://x/desk", { method: "POST", token: CLI_TOKEN }));
    expect(calls).toEqual([]);
  });
});

describe("applyRoutePolicy: path gate (D24)", () => {
  const post = (body: unknown, token = CLI_TOKEN) =>
    req("http://x/files", {
      method: "POST",
      token,
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("gates a query path for the CLI token and lets the handler run when it passes", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls }));
    const res = await call(w["/files"].GET, req("http://x/files?dir=%2Ftmp%2Fa%20b", { token: CLI_TOKEN }));
    expect(res.status).toBe(200);
    expect(calls).toEqual([{ p: "/tmp/a b", caller: "cli", mode: "exists" }]);
  });

  it("refuses with the gate's status and body (and the cors headers) and does not run the handler", async () => {
    const w = wrapFake(makeOpts({ refuse: (p) => p === "/protected" }));
    const res = await call(w["/files"].GET, req("http://x/files?dir=/protected", { token: CLI_TOKEN }));
    expect(res.status).toBe(403);
    expect(res.headers.get("x-cors")).toBe("1");
    expect(await res.json()).toEqual({ error: "blocked /protected", code: "path-not-accessible" });
  });

  it("gates body fields with their own modes, arrays element by element, and dedupes", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls }));
    const res = await call(
      w["/files"].POST,
      post({ path: "/p", paths: ["/a", "/b", "/a", 7, ""], dest: "/d/new", other: "/not-a-gated-field" }),
    );
    expect(res.status).toBe(200);
    expect(calls.map((c) => `${c.mode}:${c.p}`).sort()).toEqual([
      "exists:/a",
      "exists:/b",
      "exists:/p",
      "nearest-ancestor:/d/new",
    ]);
  });

  it("gates an array of objects through itemField (POST /tasks repositories[].path)", async () => {
    const calls: GateCall[] = [];
    const table = {
      "/tasks": {
        POST: {
          ...CLI_POLICY,
          pathParams: [
            { in: "body", name: "workdir", mode: "exists" },
            { in: "body", name: "repositories", mode: "exists", itemField: "path" },
          ] as PathParam[],
        },
      },
    };
    const routes = { "/tasks": { POST: ok("created") } };
    const w = applyRoutePolicy(routes, makeOpts({ calls, policy: table }));
    const res = await call(
      w["/tasks"].POST,
      req("http://x/tasks", {
        method: "POST",
        token: CLI_TOKEN,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workdir: "/w",
          repositories: [{ path: "/a", baseRef: "main" }, { path: "/b" }, { nope: 1 }, null],
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.p).sort()).toEqual(["/a", "/b", "/w"]);
  });

  it("refuses a CLI POST /tasks whose repository path is protected", async () => {
    const table = {
      "/tasks": {
        POST: {
          ...CLI_POLICY,
          pathParams: [{ in: "body", name: "repositories", mode: "exists", itemField: "path" }] as PathParam[],
        },
      },
    };
    const w = applyRoutePolicy({ "/tasks": { POST: ok("created") } }, makeOpts({
      refuse: (p) => p === "/protected",
      policy: table,
    }));
    const res = await call(
      w["/tasks"].POST,
      req("http://x/tasks", {
        method: "POST",
        token: CLI_TOKEN,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repositories: [{ path: "/protected" }] }),
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "blocked /protected", code: "path-not-accessible" });
  });

  it("the handler still reads the body after the gate (the walker only reads a clone)", async () => {
    const seen: unknown[] = [];
    const routes = { "/files": { GET: ok("x"), POST: async (r: Request) => { seen.push(await r.json()); return new Response("ok"); } } };
    const w = applyRoutePolicy(routes, makeOpts({ policy: { "/files": FAKE_TABLE["/files"]! } }));
    const res = await call(w["/files"].POST, post({ path: "/p" }));
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ path: "/p" }]);
  });

  it("an unparseable or non-object body skips the gate and leaves the 400 to the handler", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls }));
    expect((await call(w["/files"].POST, post("{not json"))).status).toBe(200);
    expect((await call(w["/files"].POST, post("[1,2]"))).status).toBe(200);
    expect((await call(w["/files"].POST, post("null"))).status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("does not gate the app caller", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls, refuse: () => true }));
    const res = await call(w["/files"].GET, req("http://x/files?dir=/protected", { token: API_TOKEN }));
    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
  });

  it("skips absent and empty values", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls }));
    await call(w["/files"].GET, req("http://x/files", { token: CLI_TOKEN }));
    await call(w["/files"].GET, req("http://x/files?dir=", { token: CLI_TOKEN }));
    expect(calls).toEqual([]);
  });

  it("refuses an absurd number of paths instead of spawning a probe for each", async () => {
    const calls: GateCall[] = [];
    const w = wrapFake(makeOpts({ calls }));
    const paths = Array.from({ length: 300 }, (_, i) => `/p${i}`);
    const res = await call(w["/files"].POST, post({ paths }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("too-many-paths");
    expect(calls).toEqual([]);
  });

  it("fails closed when the gate throws", async () => {
    const w = wrapFake(makeOpts({ gate: async () => { throw new Error("probe died"); } }));
    const res = await call(w["/files"].GET, req("http://x/files?dir=/a", { token: CLI_TOKEN }));
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBe("path-check-failed");
  });

  it("stops at the first refusal among several paths", async () => {
    const w = wrapFake(makeOpts({ refuse: (p) => p === "/b" }));
    const res = await call(w["/files"].POST, post({ paths: ["/a", "/b", "/c"] }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("blocked /b");
  });
});

describe("applyRoutePolicy: startup validation", () => {
  const expectThrows = (routes: unknown, table: typeof FAKE_TABLE, message: RegExp) => {
    expect(() => applyRoutePolicy(routes, makeOpts({ policy: table }))).toThrow(message);
  };

  it("throws when a route has no policy entry", () => {
    expectThrows({ ...fakeRoutes(), "/extra": ok("x") }, FAKE_TABLE, /route \/extra has no policy entry/);
  });

  it("throws when a policy entry has no route (unless every method is conditional)", () => {
    const { "/desk": _desk, ...withoutDesk } = fakeRoutes();
    expectThrows(withoutDesk, FAKE_TABLE, /policy entry \/desk has no route/);
    // /maybe is conditional: absent is fine, present is classified like any route.
    expect(() => applyRoutePolicy(fakeRoutes(), makeOpts())).not.toThrow();
    const withMaybe = { ...fakeRoutes(), "/maybe": { POST: ok("maybe") } };
    const w = applyRoutePolicy(withMaybe, makeOpts());
    expect(typeof w["/maybe"].POST).toBe("function");
  });

  it("throws when a per-method entry lists other methods than the route handles", () => {
    expectThrows(
      { ...fakeRoutes(), "/both": { GET: ok("g"), POST: ok("p"), DELETE: ok("d") } },
      FAKE_TABLE,
      /route \/both handles \[DELETE, GET, POST\] but its policy entry lists \[GET, POST\]/,
    );
    expectThrows(
      { ...fakeRoutes(), "/both": { GET: ok("g") } },
      FAKE_TABLE,
      /route \/both handles \[GET\] but its policy entry lists \[GET, POST\]/,
    );
  });

  it("throws when a function-valued route has a per-method entry, or the reverse", () => {
    expectThrows({ ...fakeRoutes(), "/both": ok("fn") }, FAKE_TABLE, /function-valued/);
    expectThrows({ ...fakeRoutes(), "/stream": { GET: ok("g") } }, FAKE_TABLE, /flat policy entry/);
  });

  it("reports every problem at once", () => {
    let message = "";
    try {
      applyRoutePolicy({ "/a": ok("a"), "/b": ok("b") }, makeOpts({ policy: { "/c": CLI_POLICY } }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("route /a has no policy entry");
    expect(message).toContain("route /b has no policy entry");
    expect(message).toContain("policy entry /c has no route");
  });
});

describe("applyRoutePolicy: the real table", () => {
  it("accepts a stand-in routes object with exactly the table's shape (and wraps every handler)", () => {
    const standIn: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(ROUTE_POLICY)) {
      if (typeof (entry as RoutePolicy).callers === "string") standIn[key] = ok(key);
      else standIn[key] = Object.fromEntries(Object.keys(entry).map((m) => [m, ok(`${m} ${key}`)]));
    }
    const wrapped = applyRoutePolicy(standIn, {
      headless: false,
      cors: () => ({}),
      gate: async () => null,
      notAvailableHeadless: () => new Response(null, { status: 501 }),
      verifyStepToken: () => false,
      verifyLeadToken: () => false,
    });
    expect(Object.keys(wrapped)).toEqual(Object.keys(standIn));
    for (const [key, entry] of Object.entries(ROUTE_POLICY)) {
      const value = wrapped[key];
      if (typeof (entry as RoutePolicy).callers === "string") expect(typeof value).toBe("function");
      else expect(Object.keys(value as object).sort()).toEqual(Object.keys(entry).sort());
    }
  });

  it("denies the CLI token on every desktop-only route in the real table", async () => {
    const standIn: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(ROUTE_POLICY)) {
      if (typeof (entry as RoutePolicy).callers === "string") standIn[key] = ok(key);
      else standIn[key] = Object.fromEntries(Object.keys(entry).map((m) => [m, ok(`${m} ${key}`)]));
    }
    const mk = (headless: boolean) =>
      applyRoutePolicy(standIn, {
        headless,
        cors: () => ({}),
        gate: async () => null,
        notAvailableHeadless: () => new Response(null, { status: 501 }),
        verifyStepToken: () => false,
        verifyLeadToken: () => false,
      });
    const onApp = mk(false);
    const onHeadless = mk(true);
    for (const line of DESKTOP_ONLY) {
      const [method, ...rest] = line.split(" ");
      const key = rest.join(" ");
      const url = `http://x${key.replace(/:\w+/g, "abc")}`;
      const send = (routes: typeof onApp, token: string) =>
        call((routes[key] as Record<string, unknown>)[method!], req(url, { method, token }));
      expect((await send(onApp, CLI_TOKEN)).status, `${line} on the app`).toBe(403);
      const headlessStatus = (await send(onHeadless, CLI_TOKEN)).status;
      expect(headlessStatus, `${line} headless`).toBe(HEADLESS_501.includes(line) ? 501 : 403);
      expect((await send(onApp, API_TOKEN)).status, `${line} master`).toBe(200);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (h) the `step` caller kind: one token, one step, one route
// ─────────────────────────────────────────────────────────────────────────────

const STEP_POLICY: RoutePolicy = { callers: "step", remote: "none" };
const STEP_TABLE: typeof FAKE_TABLE = {
  ...FAKE_TABLE,
  [PIPELINE_MCP_ROUTE]: { POST: STEP_POLICY, GET: STEP_POLICY, DELETE: STEP_POLICY },
};
/** A stand-in for `verifyStepToken`: the token of step `x` is `token-of-x`. */
const stepToken = (id: string) => `token-of-${id}`;
const stepRoutes = () => ({
  ...fakeRoutes(),
  [PIPELINE_MCP_ROUTE]: { POST: ok("mcp-post"), GET: ok("mcp-get"), DELETE: ok("mcp-delete") },
});

/** A request as Bun hands it to a `:stepTaskId` route: with `params` filled. */
function stepReq(stepTaskId: string | null, init: RequestInit & { token?: string } = {}, query = ""): Request {
  const r = req(`http://x/mcp/pipeline/${stepTaskId ?? ""}${query}`, { method: "POST", ...init });
  if (stepTaskId !== null) Object.assign(r, { params: { stepTaskId } });
  return r;
}

describe("tokenMatches", () => {
  const expected = Buffer.from("abcdef");

  it("is true for the same bytes only: not a prefix, an extension, a same-length other, or nothing", () => {
    expect(tokenMatches("abcdef", expected)).toBe(true);
    for (const wrong of ["abcde", "abcdefg", "abcdeg", "", null, undefined]) {
      expect(tokenMatches(wrong, expected), String(wrong)).toBe(false);
    }
  });
});

describe("applyRoutePolicy: the step caller kind", () => {
  const asked: Array<[string, string]> = [];
  const wrap = (verify: (id: string, presented: string) => boolean = (id, t) => t === stepToken(id)) => {
    asked.length = 0;
    return applyRoutePolicy(stepRoutes(), makeOpts({
      policy: STEP_TABLE,
      verifyStepToken: (id, t) => {
        asked.push([id, t]);
        return verify(id, t);
      },
    }));
  };
  const mcp = (w: ReturnType<typeof wrap>) => w[PIPELINE_MCP_ROUTE];

  it("runs the handler for the step's own token, with callerOf = step, on every method", async () => {
    const w = wrap();
    for (const method of ["POST", "GET", "DELETE"] as const) {
      const res = await call(mcp(w)[method], stepReq("a", { method, token: stepToken("a") }));
      expect(res.status, method).toBe(200);
      expect((await res.json()).caller, method).toBe("step");
    }
  });

  it("verifies against the id in the path: another step's token is 401", async () => {
    const w = wrap();
    const res = await call(mcp(w).POST, stepReq("b", { token: stepToken("a") }));
    expect(res.status).toBe(401);
    expect(res.headers.get("x-cors")).toBe("1");
    expect(await res.json()).toEqual({ error: "unauthorized" });
    expect(asked).toEqual([["b", stepToken("a")]]);
  });

  it("401s the master and the CLI token without asking the verifier, even one that would accept them", async () => {
    const w = wrap(() => true);
    for (const token of [API_TOKEN, CLI_TOKEN]) {
      expect((await call(mcp(w).POST, stepReq("a", { token }))).status).toBe(401);
    }
    expect(asked).toEqual([]);
    // Positive control: the same route and verifier let another token in.
    expect((await call(mcp(w).POST, stepReq("a", { token: "other" }))).status).toBe(200);
  });

  it("401s no credential, another scheme, a query token and a request with no step id", async () => {
    const w = wrap(() => true);
    const refused = [
      stepReq("a"),
      stepReq("a", { headers: { authorization: `Basic ${stepToken("a")}` } }),
      stepReq("a", { headers: { authorization: "Bearer " } }),
      stepReq("a", {}, `?token=${stepToken("a")}`),
      stepReq("a", {}, `?token=${CLI_TOKEN}`),
      stepReq(null, { token: stepToken("a") }),
    ];
    for (const r of refused) expect((await call(mcp(w).POST, r)).status, r.url).toBe(401);
    expect(asked).toEqual([]);
  });

  it("a step token opens no other route of the table: 401 everywhere, and the public route gives it no caller", async () => {
    const w = wrap();
    const token = stepToken("a");
    const others: Array<[string, unknown, string]> = [
      ["GET /both", w["/both"].GET, "GET"],
      ["POST /both", w["/both"].POST, "POST"],
      ["POST /desk", w["/desk"].POST, "POST"],
      ["POST /desk501", w["/desk501"].POST, "POST"],
      ["/stream", w["/stream"], "GET"],
      ["GET /files", w["/files"].GET, "GET"],
      ["POST /files", w["/files"].POST, "POST"],
    ];
    for (const [label, handler, method] of others) {
      const r = req(`http://x/p?token=${token}`, { method, token });
      Object.assign(r, { params: { stepTaskId: "a" } });
      expect((await call(handler, r)).status, label).toBe(401);
    }
    expect((await (await call(w["/open"], req("http://x/open", { token }))).json()).caller).toBeNull();
    expect(asked).toEqual([]);
  });

  it("resolveCaller never yields a caller for a step token", () => {
    for (const policy of [APP_POLICY, CLI_POLICY, SSE_POLICY, STEP_POLICY]) {
      expect(resolveCaller(req("http://x/a", { token: stepToken("a") }), policy)).toBeNull();
    }
  });

  it("startup: a remote policy on a step route throws", () => {
    const bad: RoutePolicy = { callers: "step", remote: { level: "observe", stepUp: "none", rate: "normal", since: 1 } };
    expect(() => applyRoutePolicy(stepRoutes(), makeOpts({
      policy: { ...STEP_TABLE, [PIPELINE_MCP_ROUTE]: { POST: bad, GET: STEP_POLICY, DELETE: STEP_POLICY } },
      verifyStepToken: () => false,
    }))).toThrow(`POST ${PIPELINE_MCP_ROUTE} has a remote policy but is not an app+cli route`);
  });

  it("startup: a step policy on any other route throws", () => {
    for (const [key, routes] of [["/stream", ok("s")], ["/tasks/:stepTaskId", { POST: ok("t") }]] as const) {
      const entry = typeof routes === "function" ? STEP_POLICY : { POST: STEP_POLICY };
      expect(() => applyRoutePolicy({ [key]: routes }, makeOpts({ policy: { [key]: entry }, verifyStepToken: () => true })), key)
        .toThrow(`only ${PIPELINE_MCP_ROUTE} may take a step token`);
    }
  });

  it("startup: a step route with no verifier throws", () => {
    expect(() => applyRoutePolicy(stepRoutes(), makeOpts({ policy: STEP_TABLE }))).toThrow("no verifyStepToken was given");
  });

  it("startup: a step route can't carry a field the step branch would ignore", () => {
    const extras: Array<Partial<RoutePolicy>> = [
      { headless501: true },
      { legacyQueryToken: true },
      { pathParams: [{ in: "body", name: "path", mode: "exists" }] },
      { pathParamsExempt: "no path in this request at all" },
    ];
    for (const extra of extras) {
      expect(() => applyRoutePolicy(stepRoutes(), makeOpts({
        policy: { ...STEP_TABLE, [PIPELINE_MCP_ROUTE]: { POST: { ...STEP_POLICY, ...extra }, GET: STEP_POLICY, DELETE: STEP_POLICY } },
        verifyStepToken: () => false,
      }))).toThrow(`a step route can't set ${Object.keys(extra)[0]}`);
    }
  });
});

describe("the step caller kind in the real table", () => {
  const stepKeys = (table: Record<string, unknown>) =>
    Object.entries(table)
      .filter(([, entry]) => {
        const e = entry as RoutePolicy | Record<string, RoutePolicy>;
        const each = typeof (e as RoutePolicy).callers === "string" ? [e as RoutePolicy] : Object.values(e as Record<string, RoutePolicy>);
        return each.some((p) => p.callers === "step");
      })
      .map(([key]) => key);

  it(`only ${PIPELINE_MCP_ROUTE} may declare it`, () => {
    // Positive control: the filter does see a step policy, flat or per-method.
    expect(stepKeys({ "/rogue": STEP_POLICY, "/mixed": { GET: CLI_POLICY, POST: STEP_POLICY }, "/fine": CLI_POLICY }))
      .toEqual(["/rogue", "/mixed"]);
    expect(stepKeys(ROUTE_POLICY).filter((k) => k !== PIPELINE_MCP_ROUTE)).toEqual([]);
  });

  it(`the real ${PIPELINE_MCP_ROUTE} entry takes only the step token on POST, GET and DELETE, never from a phone`, () => {
    const step = { callers: "step", remote: "none" };
    expect(ROUTE_POLICY[PIPELINE_MCP_ROUTE]).toEqual({ POST: step, GET: step, DELETE: step } as never);
    expect(SERVER_ROUTES.find((r) => r.key === PIPELINE_MCP_ROUTE)?.methods.sort()).toEqual(["DELETE", "GET", "POST"]);
  });

  it(`the real ${LEAD_MCP_ROUTE} entry takes only an orchestrator's token, never from a phone, and no other route does`, () => {
    const lead = { callers: "lead", remote: "none" };
    expect(ROUTE_POLICY[LEAD_MCP_ROUTE]).toEqual({ POST: lead, GET: lead, DELETE: lead } as never);
    expect(policyEntries().filter((e) => e.policy.callers === "lead").map((e) => e.key as string)).toEqual(Array(3).fill(LEAD_MCP_ROUTE));
    expect(() => applyRoutePolicy({ "/rogue": { POST: ok("rogue") } }, makeOpts({ policy: { "/rogue": { POST: lead } as never }, verifyLeadToken: () => true })))
      .toThrow(/may take a lead token/);
  });

  it("no other route of the real table lets a step or lead token in, whatever the verifier says", async () => {
    const standIn: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(ROUTE_POLICY)) {
      if (typeof (entry as RoutePolicy).callers === "string") standIn[key] = ok(key);
      else standIn[key] = Object.fromEntries(Object.keys(entry).map((m) => [m, ok(`${m} ${key}`)]));
    }
    const wrapped = applyRoutePolicy(standIn, {
      headless: false,
      cors: () => ({}),
      gate: async () => null,
      notAvailableHeadless: () => new Response(null, { status: 501 }),
      verifyStepToken: () => true,
      verifyLeadToken: () => true,
    });
    let checked = 0;
    for (const { method, key, policy } of policyEntries()) {
      if (policy.callers === "public" || policy.callers === "step" || policy.callers === "lead") continue;
      const verb = method === "ALL" ? "GET" : method;
      const value = wrapped[key];
      const handler = method === "ALL" ? value : (value as Record<string, unknown>)[method];
      const r = req(`http://x${key.replace(/:\w+/g, "abc")}?token=a-step-token`, { method: verb, token: "a-step-token" });
      Object.assign(r, { params: { stepTaskId: "abc", id: "abc" } });
      expect((await call(handler, r)).status, `${method} ${key}`).toBe(401);
      checked++;
    }
    expect(checked).toBeGreaterThan(150);
  });
});

// A CLI token may not smuggle the master through anything: sanity on the two
// constants the table's compares are built from.
describe("tokens", () => {
  it("the two tokens differ", () => {
    expect(CLI_TOKEN).not.toBe(API_TOKEN);
  });
});

describe("the background-task routes of an agent host (T42)", () => {
  it("list and stop one subagent or command: app and CLI, never a phone", () => {
    const list = ROUTE_POLICY["/tasks/:id/background-tasks"] as Record<string, RoutePolicy>;
    const stop = ROUTE_POLICY["/tasks/:id/background-tasks/:bgId/stop"] as Record<string, RoutePolicy>;
    expect(Object.keys(list)).toEqual(["GET"]);
    expect(Object.keys(stop)).toEqual(["POST"]);
    expect(list.GET!.callers).toBe("app+cli");
    expect(stop.POST!.callers).toBe("app+cli");
    expect(list.GET!.remote ?? "none").toBe("none");
    expect(stop.POST!.remote ?? "none").toBe("none");
  });

  it("server.ts serves exactly those methods on both routes", () => {
    expect(SERVER_ROUTES.find((r) => r.key === "/tasks/:id/background-tasks")?.methods).toEqual(["GET"]);
    expect(SERVER_ROUTES.find((r) => r.key === "/tasks/:id/background-tasks/:bgId/stop")?.methods).toEqual(["POST"]);
  });
});
