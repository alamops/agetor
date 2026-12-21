/** The `/claude-ext` methods of `api`, against a stubbed `fetch`: what each sends, what is sent twice, and how a refusal arrives. */
import { afterEach, describe, expect, test } from "bun:test";
import type { ClaudeExtRoute, ExtScope, PluginInstallResponse } from "../../shared/claude-ext.ts";
import { api, ApiError, ClaudeExtApiError, withClaudeExtAcceptReplace } from "./api.ts";
import { __forTest, createClaudeExtReader, getClaudeExtState, publishClaudeExtChanged, runClaudeExtAction, setClaudeExtStreamReady, watchClaudeExtOverview } from "./claude-ext-store.ts";
import { ApiTransitError } from "./net-retry.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  __forTest.reset();
});

interface Sent {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
}

/** Answers every request but `/health` with `answer`, and records it. */
function stubFetch(answer: () => Response | Promise<Response> = () => Response.json({ ok: true })): Sent[] {
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/health") return new Response("{}");
    sent.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    return answer();
  }) as unknown as typeof fetch;
  return sent;
}

const TASK: ExtScope = { task: "t 1" };
const ACCOUNT: ExtScope = { harness: "h/1" };
const NAME = "plugin:a/b:x y";
const ID = "p@m/k";
const DECISION = { folder: "/repo", fingerprint: "f" };
const HOOK = { event: "Stop", matcher: "", config: { type: "command", command: "true" } };

/** Every route has a line: `ClaudeExtRoutes` is the pinned list, and leaving one out does not compile. */
const ROUTES: Record<ClaudeExtRoute, { call: () => Promise<unknown>; param?: string; query: Record<string, string>; body?: unknown }> = {
  "GET /claude-ext/overview": { call: () => api.getClaudeExtOverview("t 1"), query: { task: "t 1" } },

  "GET /claude-ext/servers": { call: () => api.listClaudeExtServers(ACCOUNT), query: { harness: "h/1" } },
  "POST /claude-ext/servers": { call: () => api.addClaudeExtServer(TASK, { line: "claude mcp add x -- y" }), query: { task: "t 1" }, body: { line: "claude mcp add x -- y" } },
  "PUT /claude-ext/servers/:name": {
    call: () => api.editClaudeExtServer(TASK, NAME, { definition: { command: "y" }, scope: "local" }),
    param: NAME, query: { task: "t 1" }, body: { definition: { command: "y" }, scope: "local" },
  },
  "DELETE /claude-ext/servers/:name": { call: () => api.removeClaudeExtServer(TASK, NAME, "project"), param: NAME, query: { task: "t 1", scope: "project" } },
  "POST /claude-ext/servers/:name/toggle": { call: () => api.toggleClaudeExtServer("t 1", NAME, false), param: NAME, query: { task: "t 1" }, body: { enabled: false } },
  "POST /claude-ext/servers/:name/reconnect": { call: () => api.reconnectClaudeExtServer(TASK, NAME), param: NAME, query: { task: "t 1" } },
  "POST /claude-ext/servers/:name/sign-in": { call: () => api.startClaudeExtServerSignIn(ACCOUNT, NAME), param: NAME, query: { harness: "h/1" } },
  "POST /claude-ext/servers/:name/sign-in/callback": {
    call: () => api.submitClaudeExtServerCallback(ACCOUNT, NAME, "http://localhost:1/cb?code=c"),
    param: NAME, query: { harness: "h/1" }, body: { url: "http://localhost:1/cb?code=c" },
  },
  "POST /claude-ext/servers/:name/sign-in/cancel": { call: () => api.cancelClaudeExtServerSignIn(TASK, NAME), param: NAME, query: { task: "t 1" } },
  "POST /claude-ext/servers/:name/sign-out": { call: () => api.signOutClaudeExtServer(TASK, NAME), param: NAME, query: { task: "t 1" } },
  "POST /claude-ext/connectors": { call: () => api.addClaudeExtConnector(ACCOUNT, { name: "n", url: "https://x.test" }), query: { harness: "h/1" }, body: { name: "n", url: "https://x.test" } },
  "GET /claude-ext/census": { call: () => api.getClaudeExtCensus(ACCOUNT), query: { harness: "h/1" } },
  "POST /claude-ext/census": { call: () => api.checkClaudeExtCensus(ACCOUNT), query: { harness: "h/1" } },
  "PUT /claude-ext/census": { call: () => api.pickClaudeExtConnector(TASK, { server: "s", connector: "c" }), query: { task: "t 1" }, body: { server: "s", connector: "c" } },
  "POST /claude-ext/project-servers/:name/approve": { call: () => api.approveClaudeExtProjectServer(TASK, NAME, DECISION), param: NAME, query: { task: "t 1" }, body: DECISION },
  "POST /claude-ext/project-servers/:name/reject": { call: () => api.rejectClaudeExtProjectServer(TASK, NAME, DECISION), param: NAME, query: { task: "t 1" }, body: DECISION },
  "POST /claude-ext/asks/:id/answer": { call: () => api.answerClaudeExtAsk("t 1", ID, { action: "decline" }), param: ID, query: { task: "t 1" }, body: { action: "decline" } },

  "GET /claude-ext/plugins": { call: () => api.listClaudeExtPlugins(TASK), query: { task: "t 1" } },
  "POST /claude-ext/plugins/install": {
    call: () => api.installClaudeExtPlugin(TASK, { plugin: ID, scope: "user", acceptCommand: "h" }),
    query: { task: "t 1" }, body: { plugin: ID, scope: "user", acceptCommand: "h" },
  },
  "GET /claude-ext/plugins/:id": { call: () => api.getClaudeExtPluginDetails(TASK, ID), param: ID, query: { task: "t 1" } },
  "POST /claude-ext/plugins/:id/update": { call: () => api.updateClaudeExtPlugin(TASK, ID, { scope: "user" }), param: ID, query: { task: "t 1" }, body: { scope: "user" } },
  "POST /claude-ext/plugins/:id/turn-on": { call: () => api.enableClaudeExtPlugin(TASK, ID, { scope: "local" }), param: ID, query: { task: "t 1" }, body: { scope: "local" } },
  "POST /claude-ext/plugins/:id/turn-off": { call: () => api.disableClaudeExtPlugin(TASK, ID, { scope: "local" }), param: ID, query: { task: "t 1" }, body: { scope: "local" } },
  "POST /claude-ext/plugins/:id/uninstall": { call: () => api.uninstallClaudeExtPlugin(TASK, ID, { scope: "project" }), param: ID, query: { task: "t 1" }, body: { scope: "project" } },
  "GET /claude-ext/plugins/:id/options": { call: () => api.getClaudeExtPluginOptions(TASK, ID), param: ID, query: { task: "t 1" } },
  "PUT /claude-ext/plugins/:id/options": { call: () => api.saveClaudeExtPluginOptions(TASK, ID, { values: { n: 1 } }), param: ID, query: { task: "t 1" }, body: { values: { n: 1 } } },
  "POST /claude-ext/marketplaces": { call: () => api.addClaudeExtMarketplace(TASK, { source: "o/r", scope: "user" }), query: { task: "t 1" }, body: { source: "o/r", scope: "user" } },
  "DELETE /claude-ext/marketplaces/:name": { call: () => api.removeClaudeExtMarketplace(TASK, NAME), param: NAME, query: { task: "t 1" } },
  "POST /claude-ext/marketplaces/:name/update": { call: () => api.updateClaudeExtMarketplace(TASK, NAME), param: NAME, query: { task: "t 1" } },

  "GET /claude-ext/skills": { call: () => api.listClaudeExtSkills(TASK), query: { task: "t 1" } },
  "POST /claude-ext/skills": {
    call: () => api.createClaudeExtSkill(TASK, { name: "s", description: "d", body: "b", scope: "project" }),
    query: { task: "t 1" }, body: { name: "s", description: "d", body: "b", scope: "project" },
  },
  "POST /claude-ext/skills/reload": { call: () => api.reloadClaudeExtSkills(TASK), query: { task: "t 1" } },
  "PUT /claude-ext/skills/:name/state": {
    call: () => api.setClaudeExtSkillState(TASK, NAME, { state: "user-invocable-only", scope: "local" }),
    param: NAME, query: { task: "t 1" }, body: { state: "user-invocable-only", scope: "local" },
  },
  "POST /claude-ext/skills/import/preview": { call: () => api.previewClaudeExtSkillImport(TASK, { path: "/x" }), query: { task: "t 1" }, body: { path: "/x" } },
  "POST /claude-ext/skills/import": { call: () => api.importClaudeExtSkills(TASK, { previewId: "p", scope: "user" }), query: { task: "t 1" }, body: { previewId: "p", scope: "user" } },

  "GET /claude-ext/rules": { call: () => api.listClaudeExtRules(TASK), query: { task: "t 1" } },
  "POST /claude-ext/rules": { call: () => api.addClaudeExtRule(TASK, { behavior: "ask", rule: "Bash", scope: "user" }), query: { task: "t 1" }, body: { behavior: "ask", rule: "Bash", scope: "user" } },
  "POST /claude-ext/rules/remove": {
    call: () => api.removeClaudeExtRule(TASK, { behavior: "ask", rule: "Bash", source: "local-worktree" }),
    query: { task: "t 1" }, body: { behavior: "ask", rule: "Bash", source: "local-worktree" },
  },
  "POST /claude-ext/folders": { call: () => api.addClaudeExtFolder(TASK, { folder: "/d", scope: "local" }), query: { task: "t 1" }, body: { folder: "/d", scope: "local" } },
  "POST /claude-ext/folders/remove": { call: () => api.removeClaudeExtFolder(TASK, { folder: "/d", scope: "local" }), query: { task: "t 1" }, body: { folder: "/d", scope: "local" } },
  "GET /claude-ext/hooks": { call: () => api.listClaudeExtHooks(TASK), query: { task: "t 1" } },
  "POST /claude-ext/hooks": { call: () => api.addClaudeExtHook(TASK, { ...HOOK, scope: "user" }), query: { task: "t 1" }, body: { ...HOOK, scope: "user" } },
  "POST /claude-ext/hooks/update": {
    call: () => api.updateClaudeExtHook(TASK, { source: "user", expect: HOOK, next: { ...HOOK, event: "Setup" } }),
    query: { task: "t 1" }, body: { source: "user", expect: HOOK, next: { ...HOOK, event: "Setup" } },
  },
  "POST /claude-ext/hooks/remove": { call: () => api.removeClaudeExtHook(TASK, { source: "user", expect: HOOK }), query: { task: "t 1" }, body: { source: "user", expect: HOOK } },
  "POST /claude-ext/settings/undo": { call: () => api.undoClaudeExtSettings(TASK, "b1"), query: { task: "t 1" }, body: { backupId: "b1" } },

  "GET /claude-ext/account": { call: () => api.getClaudeExtAccount(ACCOUNT), query: { harness: "h/1" } },
  "POST /claude-ext/account/sign-in": { call: () => api.startClaudeExtAccountSignIn(ACCOUNT), query: { harness: "h/1" } },
  "POST /claude-ext/account/sign-in/code": { call: () => api.submitClaudeExtAccountCode(ACCOUNT, { code: "c" }), query: { harness: "h/1" }, body: { code: "c" } },

  "POST /claude-ext/reload": { call: () => api.reloadClaudeExt(TASK), query: { task: "t 1" } },
  "POST /claude-ext/session/apply": { call: () => api.applyClaudeExtChanges("t 1", "next-session"), query: { task: "t 1" }, body: { mode: "next-session" } },
  "POST /claude-ext/session/restart": { call: () => api.restartClaudeExtSession("t 1"), query: { task: "t 1" } },
  "GET /claude-ext/jobs/:id": { call: () => api.getClaudeExtJob(TASK, ID), param: ID, query: { task: "t 1" } },
};

describe("every route", () => {
  for (const [route, want] of Object.entries(ROUTES)) {
    test(route, async () => {
      const [method, pattern] = route.split(" ") as [string, string];
      const path = want.param === undefined ? pattern : pattern.replace(/:(name|id)/, () => encodeURIComponent(want.param!));
      expect(path).not.toContain(":");
      const sent = stubFetch();
      await want.call();
      expect(sent).toEqual([{ method, path, query: want.query, body: want.body }]);

      // The socket drops and the core is alive: a read is sent once more, a change never.
      const dropped = stubFetch(() => { throw new TypeError("Load failed"); });
      expect(await want.call().catch((e: unknown) => e)).toBeInstanceOf(ApiTransitError);
      expect(dropped).toHaveLength(method === "GET" ? 2 : 1);
    });
  }
});

describe("a refusal", () => {
  const refuse = (status: number, body: unknown) => stubFetch(() => Response.json(body, { status }));

  test("carries its code, and that code's fields only under that code", async () => {
    refuse(409, { error: "Confirm it", code: "ext-confirm-command", command: "make", hash: "h" });
    const e = (await api.installClaudeExtPlugin(TASK, { plugin: ID, scope: "user" }).catch((x: unknown) => x)) as ClaudeExtApiError;
    expect(e).toBeInstanceOf(ClaudeExtApiError);
    expect(e).toBeInstanceOf(ApiError);
    expect([e.message, e.status, e.code]).toEqual(["Confirm it", 409, "ext-confirm-command"]);
    expect(e.extra("ext-confirm-command")).toMatchObject({ command: "make", hash: "h" });
    expect(e.extra("ext-held")).toBeNull();
  });

  test("an answer with no code of ours has none", async () => {
    for (const body of [{ error: "database restarting", code: "db-restarting" }, null, "text"]) {
      refuse(503, body);
      const e = (await api.listClaudeExtServers(TASK).catch((x: unknown) => x)) as ClaudeExtApiError;
      expect([e.name, e.status, e.code]).toEqual(["ClaudeExtApiError", 503, null]);
    }
  });
});

describe("a read that is given up", () => {
  const READS: Record<string, (signal: AbortSignal) => Promise<unknown>> = {
    getClaudeExtOverview: (signal) => api.getClaudeExtOverview("t", { signal }),
    listClaudeExtServers: (signal) => api.listClaudeExtServers(TASK, { signal }),
    getClaudeExtCensus: (signal) => api.getClaudeExtCensus(TASK, { signal }),
    listClaudeExtPlugins: (signal) => api.listClaudeExtPlugins(TASK, { signal }),
    getClaudeExtPluginDetails: (signal) => api.getClaudeExtPluginDetails(TASK, ID, { signal }),
    getClaudeExtPluginOptions: (signal) => api.getClaudeExtPluginOptions(TASK, ID, { signal }),
    listClaudeExtSkills: (signal) => api.listClaudeExtSkills(TASK, { signal }),
    listClaudeExtRules: (signal) => api.listClaudeExtRules(TASK, { signal }),
    listClaudeExtHooks: (signal) => api.listClaudeExtHooks(TASK, { signal }),
    getClaudeExtAccount: (signal) => api.getClaudeExtAccount(TASK, { signal }),
    getClaudeExtJob: (signal) => api.getClaudeExtJob(TASK, "j", { signal }),
  };
  test("they are all the reads there are", () => {
    expect(Object.keys(READS)).toHaveLength(Object.keys(ROUTES).filter((r) => r.startsWith("GET ")).length);
  });
  for (const [name, read] of Object.entries(READS)) {
    test(name, async () => {
      const signals: (AbortSignal | null | undefined)[] = [];
      globalThis.fetch = ((_url: string, init?: RequestInit) => {
        signals.push(init?.signal);
        // As a browser does it: only the signal ends this request.
        return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason as Error)));
      }) as unknown as typeof fetch;
      const abort = new AbortController();
      const ended = read(abort.signal).catch((e: unknown) => e as Error);
      expect(signals).toEqual([abort.signal]);
      abort.abort();
      expect(((await ended) as Error).name).toBe("AbortError");
      expect(signals).toHaveLength(1);
    });
  }
});

describe("a 2xx whose body was cut off", () => {
  const cut = () => new Response('{"ok":tr', { headers: { "content-type": "application/json" } });
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  test("fails an action: it may have been done, and it is not a success", async () => {
    stubFetch(cut);
    const e = await runClaudeExtAction({ scope: TASK, key: "k", run: () => api.reloadClaudeExt(TASK) }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiTransitError);
  });

  test("is an error of the list, not an empty list", async () => {
    stubFetch(cut);
    const r = createClaudeExtReader((signal) => api.listClaudeExtServers(TASK, { signal }));
    const shown = new Promise<void>((resolve) => r.subscribe(resolve));
    const stop = r.start();
    await shown;
    stop();
    expect(r.get()).toMatchObject({ data: null, loading: false });
    expect(r.get().error).toBeInstanceOf(ApiTransitError);
  });

  test("leaves the overview that was read before", async () => {
    let answer = () => Response.json({ quiet: 3 });
    const sent = stubFetch(() => answer());
    setClaudeExtStreamReady(true);
    const stop = watchClaudeExtOverview("t 1");
    while (!getClaudeExtState().overviews.has("t 1")) await settle();
    answer = cut;
    publishClaudeExtChanged({ type: "claude_ext_changed", harnessId: "h" });
    while (sent.length < 2) await settle();
    // The failed read is over when the lane took another one.
    const r = createClaudeExtReader(async () => 1);
    const shown = new Promise<void>((resolve) => r.subscribe(resolve));
    const stopReader = r.start();
    await shown;
    stopReader();
    expect(getClaudeExtState().overviews.get("t 1")).toMatchObject({ quiet: 3 });
    stop();
  });
});

test("a name the URL parser would resolve away is refused and nothing is sent", async () => {
  const sent = stubFetch();
  for (const name of [".", "..", ""]) {
    const e = (await api.reconnectClaudeExtServer(TASK, name).catch((x: unknown) => x)) as ClaudeExtApiError;
    expect(e).toBeInstanceOf(ClaudeExtApiError);
    expect([e.status, e.code]).toEqual([400, "invalid"]);
  }
  expect(sent).toEqual([]);
  await api.reconnectClaudeExtServer(TASK, "...");
  expect(sent.map((r) => r.path)).toEqual(["/claude-ext/servers/.../reconnect"]);
});

test("a census pick can be taken back", async () => {
  const sent = stubFetch(() => Response.json({ rows: [] }));
  await api.pickClaudeExtConnector(TASK, { server: "docs", connector: null });
  expect(sent.map((r) => [r.method, r.path, r.body])).toEqual([["PUT", "/claude-ext/census", { server: "docs", connector: null }]]);
});

test("a backup account's own server is removed with own=1, and another one without it", async () => {
  const sent = stubFetch();
  await api.removeClaudeExtServer(TASK, NAME, "user", true);
  await api.removeClaudeExtServer(TASK, NAME, "user", false);
  await api.removeClaudeExtServer(TASK, NAME, "user");
  expect(sent.map((r) => [r.method, r.query])).toEqual([
    ["DELETE", { task: "t 1", scope: "user", own: "1" }],
    ["DELETE", { task: "t 1", scope: "user" }],
    ["DELETE", { task: "t 1", scope: "user" }],
  ]);
});

test("the answer to what a change would replace rides the change made inside it, and nothing else", async () => {
  const sent = stubFetch();
  await withClaudeExtAcceptReplace("A1", () => Promise.all([api.reloadClaudeExt(TASK), api.listClaudeExtServers(TASK)]));
  await api.reloadClaudeExt(TASK);
  expect(sent.map((r) => [r.method, r.path, r.query.acceptReplace])).toEqual([
    ["POST", "/claude-ext/reload", "A1"],
    ["GET", "/claude-ext/servers", undefined],
    ["POST", "/claude-ext/reload", undefined],
  ]);
});

test("a method that may answer with a job resolves through runClaudeExtAction as its plain result", async () => {
  stubFetch(() => Response.json({ ok: true, waiting: 0, held: false, id: ID, needsOptions: true }));
  // The annotation is the test of the type: no `ExtPending` is left in it.
  const done: PluginInstallResponse = await runClaudeExtAction({
    scope: TASK, key: "install", run: () => api.installClaudeExtPlugin(TASK, { plugin: ID, scope: "user" }),
  });
  expect(done.needsOptions).toBe(true);
});

test("subscribeAppEvents tells when its stream opened and ended", async () => {
  const states: boolean[] = [];
  let stop = (): void => {};
  let end = (): void => {};
  const ended = new Promise<void>((resolve) => { end = resolve; });
  stubFetch(() => new Response(new ReadableStream({ start: (c) => c.close() }), { headers: { "content-type": "text/event-stream" } }));
  stop = api.subscribeAppEvents(() => {}, (connected) => {
    states.push(connected);
    if (!connected) end();
  });
  await ended;
  stop();
  expect(states).toEqual([true, false]);
});

test("unsubscribing from the app events says the stream is down, once, so the next subscription's return counts", async () => {
  // A stream that stays open until it is aborted.
  globalThis.fetch = (async (_url: string, init?: RequestInit) =>
    new Response(new ReadableStream({ start: (c) => init?.signal?.addEventListener("abort", () => c.error(init.signal!.reason)) }))) as unknown as typeof fetch;
  const states: boolean[] = [];
  const subscribe = () => {
    let stop = (): void => {};
    const opened = new Promise<void>((resolve) => {
      stop = api.subscribeAppEvents(() => {}, (connected) => {
        states.push(connected);
        setClaudeExtStreamReady(connected);
        if (connected) resolve();
      });
    });
    return { opened, stop };
  };
  const first = subscribe();
  await first.opened;
  first.stop();
  first.stop();
  expect(states).toEqual([true, false]);
  const before = getClaudeExtState().version;
  const second = subscribe();
  await second.opened;
  expect(getClaudeExtState().version).toBe(before + 1);
  second.stop();
  // One that never opened has nothing to say.
  subscribe().stop();
  expect(states).toEqual([true, false, true, false]);
});
